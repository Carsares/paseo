import { Command, Option } from "commander";
import { MentionOperatorInputSchema } from "@getpaseo/protocol/entity-mentions";
import { connectToDaemon } from "../../utils/client.js";
import {
  addJsonAndDaemonHostOptions,
  collectMultiple,
  withGlobalOptions,
} from "../../utils/command-options.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";

interface ExecOptions {
  daemonTarget: DaemonTarget;
  grant: string;
  text?: string;
  image: string[];
  arg: string[];
  input?: string;
  dryRun?: boolean;
  confirm?: boolean;
  identity?: "user" | "bot";
}

export function parseOperatorArguments(
  options: Pick<ExecOptions, "input" | "text" | "image" | "arg">,
) {
  if (options.input !== undefined) {
    if (options.text !== undefined || options.image.length || options.arg.length)
      throw new Error("--input must be used on its own");
    try {
      return JSON.parse(options.input) as unknown;
    } catch {
      throw new Error("--input must contain valid JSON");
    }
  }
  const entries: Array<[string, unknown]> = [];
  if (options.text !== undefined) entries.push(["text", options.text]);
  if (options.image.length) {
    const images = options.image.flatMap((value) => value.split(",").map((path) => path.trim()));
    if (images.some((image) => !image)) throw new Error("--image requires a path");
    entries.push(["images", images]);
  }
  for (const argument of options.arg) {
    const separator = argument.indexOf("=");
    if (separator < 1) throw new Error("--arg requires key=value");
    const key = argument.slice(0, separator);
    if (entries.some(([existing]) => existing === key)) throw new Error("Duplicate input key");
    entries.push([key, argument.slice(separator + 1)]);
  }
  return Object.fromEntries(entries);
}

async function execute(pluginId: string, operator: string, options: ExecOptions) {
  try {
    const agentId = process.env.PASEO_AGENT_ID?.trim();
    if (!agentId) throw new Error("PASEO_AGENT_ID is required");
    const input = MentionOperatorInputSchema.safeParse({
      pluginId,
      operator,
      grantToken: options.grant,
      agentId,
      dryRun: options.dryRun === true,
      confirm: options.confirm === true,
      identity: options.identity,
      input: parseOperatorArguments(options),
    });
    if (!input.success) throw new Error("Invalid plugin operator request");
    const client = await connectToDaemon({ target: options.daemonTarget });
    try {
      const result = await client.executePluginOperator(input.data);
      process.stdout.write(JSON.stringify(result) + "\n");
    } finally {
      await client.close().catch(() => undefined);
    }
  } catch (error) {
    const reason = error && typeof error === "object" && "message" in error ? error.message : null;
    const message =
      typeof reason === "string"
        ? reason.replaceAll(options.grant, "[redacted]")
        : "Plugin operator failed";
    process.stdout.write(JSON.stringify({ status: "error", error: message }) + "\n");
    process.exitCode = 1;
  }
}

export function createPluginExecCommand(): Command {
  return addJsonAndDaemonHostOptions(
    new Command("exec")
      .description("Execute a plugin operator with a contact grant")
      .argument("<pluginId>")
      .argument("<operator>")
      .requiredOption("--grant <token>", "Contact grant token")
      .option("--text <text>", "Message text")
      .option("--image <paths>", "Image paths, repeatable or comma-separated", collectMultiple, [])
      .option("--arg <key=value>", "Operator input, repeatable", collectMultiple, [])
      .option("--input <json>", "Complete operator input as JSON")
      .option("--dry-run", "Preview the operation")
      .option("--confirm", "Confirm delivery")
      .addOption(new Option("--identity <identity>").choices(["user", "bot"])),
  ).action(
    withGlobalOptions(
      (pluginId: string, operator: string, options: ExecOptions, _command: Command) =>
        execute(pluginId, operator, options),
    ),
  );
}

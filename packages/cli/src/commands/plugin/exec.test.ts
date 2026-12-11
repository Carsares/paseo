import { afterEach, expect, test, vi } from "vitest";

const { executePluginOperator, close } = vi.hoisted(() => ({
  executePluginOperator: vi.fn(async () => ({ status: "preview", data: {} })),
  close: vi.fn(async () => undefined),
}));

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    getLastServerInfoMessage: () => ({ features: { entityMentions: true } }),
    executePluginOperator,
    close,
  })),
}));

import { createPluginExecCommand, parseOperatorArguments } from "./exec.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  process.exitCode = undefined;
});

test("keeps caller scope in the environment and sends arguments as structured input", async () => {
  vi.stubEnv("PASEO_AGENT_ID", " agent ");
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await createPluginExecCommand().parseAsync(
    [
      "contacts",
      "send",
      "--home",
      "/tmp/paseo-mention-cli",
      "--grant",
      "token",
      "--text",
      "hi",
      "--image",
      "/tmp/a.png,/tmp/b.png",
      "--image",
      "/tmp/c.png",
      "--identity",
      "bot",
      "--arg",
      "note=a=b",
      "--dry-run",
      "--json",
    ],
    { from: "user" },
  );
  expect(executePluginOperator).toHaveBeenCalledWith({
    agentId: "agent",
    pluginId: "contacts",
    operator: "send",
    grantToken: "token",
    dryRun: true,
    confirm: false,
    identity: "bot",
    input: { text: "hi", images: ["/tmp/a.png", "/tmp/b.png", "/tmp/c.png"], note: "a=b" },
  });
  expect(output).toHaveBeenCalledWith('{"status":"preview","data":{}}\n');
  expect(close).toHaveBeenCalledOnce();
});

test("rejects missing agent context with JSON and failure status", async () => {
  vi.stubEnv("PASEO_AGENT_ID", undefined);
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await createPluginExecCommand().parseAsync(["contacts", "send", "--grant", "secret"], {
    from: "user",
  });
  expect(executePluginOperator).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(output).toHaveBeenCalledWith('{"status":"error","error":"PASEO_AGENT_ID is required"}\n');
});

test("rejects ambiguous input and preserves JSON operator values", () => {
  expect(parseOperatorArguments({ input: '{"qty":2}', image: [], arg: [] })).toEqual({ qty: 2 });
  expect(() => parseOperatorArguments({ input: "{}", text: "hi", image: [], arg: [] })).toThrow(
    "--input",
  );
  expect(() => parseOperatorArguments({ text: "hi", image: [], arg: ["text=other"] })).toThrow(
    "Duplicate",
  );
});

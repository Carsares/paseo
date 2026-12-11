import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ProviderEvent, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravityProvider } from "./provider.js";

const directories: string[] = [];
const historyConnections: Awaited<
  ReturnType<ReturnType<typeof createAntigravityProvider>["connect"]>
>[] = [];

afterEach(async () => {
  await Promise.all(historyConnections.splice(0).map((connection) => connection.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    launch: {
      command: process.execPath,
      args: [executable, "acp", "--disable-telemetry"],
      env: { CAPTURE: path.join(directory, "requests.ndjson") },
    },
  };
}

it("reports a CLI without the acp subcommand as unavailable", async () => {
  const { launch } = await launchAgent(`
    process.stderr.write("Unknown command: acp");
    process.exitCode = 1;
  `);
  const provider = createAntigravityProvider();
  expect(provider.command?.slice(0, 2)).toEqual(["agy", "acp"]);
  expect(await provider.status!({ launch })).toMatchObject({
    available: false,
    diagnostic: expect.stringContaining("1.5.0"),
  });
});

const minimalAcpAgent = `
  const { createInterface } = require("node:readline");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (method === "initialize")
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
  });
`;

describe("diagnostic", () => {
  it("says agy runs outside an SSH session when the daemon has no SSH variables", async () => {
    const { launch } = await launchAgent(minimalAcpAgent);
    expect(await createAntigravityProvider().status!({ launch })).toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });
  });

  it.each(["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])(
    "says agy runs in an SSH session when the daemon has %s",
    async (variable) => {
      const { launch } = await launchAgent(minimalAcpAgent);
      const env = { ...launch.env, [variable]: "set" };
      expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
        available: true,
        diagnostic: `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`,
      });
    },
  );

  it("says whether agy runs in an SSH session when ACP does not start", async () => {
    const { launch } = await launchAgent(`process.exit(1);`);
    const env = { ...launch.env, SSH_CONNECTION: "set" };
    expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
      available: false,
      diagnostic: [
        "Antigravity ACP did not start. Install Antigravity 1.5.0 or later. If you override the command, include the acp subcommand.",
        "SSH session: yes (SSH_CONNECTION)",
        "Sign-in: can differ from agy outside SSH",
      ].join("\n"),
    });
  });
});

it("publishes Antigravity skills separately from built-in commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      }
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update",
          availableCommands: ["goal", "compact", "schedule", "browser", "plan", "grill-me",
            "teamwork", "learn", "boost", "agy-customizations", "antigravity-guide", "diagnose"]
            .map(name => ({ name, description: name })),
        } } });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: [],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find(
          (event) => event.type === "session.commands" || event.type === "request.failed",
        ),
      )
      .toMatchObject({ type: "session.commands" });
    await expect
      .poll(() => events.find((event) => event.type === "session.commands")?.commands)
      .toEqual([
        ...[
          "goal",
          "compact",
          "schedule",
          "browser",
          "plan",
          "grill-me",
          "teamwork",
          "learn",
          "boost",
        ].map((name) => ({ name, description: name, kind: "command" })),
        ...["agy-customizations", "antigravity-guide", "diagnose"].map((name) => ({
          name,
          description: name,
          kind: "skill",
        })),
      ]);
  } finally {
    await connection.close();
  }
});

it.each([
  {
    supportsSystemPrompt: true,
    savedModel: "gemini-3.8-flash-high",
    model: "gemini-3.8-flash",
    thinkingOption: "high",
  },
  {
    supportsSystemPrompt: false,
    savedModel: "gemini-3.8-flash-high",
    model: "gemini-3.8-flash",
    thinkingOption: "high",
  },
  {
    supportsSystemPrompt: true,
    savedModel: "gpt-oss-120b-medium",
    model: "gpt-oss-120b-medium",
    thinkingOption: "low",
  },
  {
    supportsSystemPrompt: true,
    savedModel: "gemini-3.8-flash-high",
    model: "gemini-3.8-flash",
    explicitThinking: "low",
    thinkingOption: "low",
  },
])(
  "loads saved model $savedModel with ACP system prompt support $supportsSystemPrompt",
  async ({ supportsSystemPrompt, savedModel, model, thinkingOption, explicitThinking }) => {
    const { directory, launch } = await launchAgent(`
      if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(2);
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
            { value: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
            { value: "gpt-oss-120b", name: "GPT OSS 120B" },
            { value: "gpt-oss-120b-medium", name: "GPT OSS 120B Medium" },
          ] },
        { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
          options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits",
          options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }] },
      ];
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        appendFileSync(process.env.CAPTURE, line + "\\n");
        const { id, method, params } = JSON.parse(line);
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1, agentCapabilities: {
              loadSession: true,
              _meta: { antigravity: { systemPrompt: { append: ${supportsSystemPrompt} } } },
            } } });
            break;
          case "session/load":
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", title: "File notes.txt",
              status: "completed", kind: "edit", rawInput: { Path: "/repo/notes.txt", Content: "hello" },
            } } });
            send({ id, result: { configOptions } });
            break;
          case "session/set_config_option":
            configOptions.find(option => option.id === params.configId).currentValue = params.value;
            send({ id, result: { configOptions } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "available_commands_update", availableCommands: [],
            } } });
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
    const connection = await provider.connect({
      launch,
      versions: [1],
      capabilities: ["session.configure", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "restore",
        sessionId: "test",
        history: "replay",
        persistence: { version: 1, data: { conversationId: "saved-conversation" } },
        config: {
          cwd: directory,
          model: savedModel,
          thinkingOption: explicitThinking,
          mode: "full-access",
          systemPrompt: "A test system instruction",
          env: { AGY_CLI_DISABLE_AUTO_UPDATE: "false" },
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          persistence: { version: 1, data: { sessionId: "saved-conversation" } },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "Saved reply" }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({
            mode: "full-access",
            modes: expect.arrayContaining([
              expect.objectContaining({ id: "full-access", isUnattended: true }),
            ]),
            model,
            thinkingOption,
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "tool_call",
            detail: { type: "write", filePath: "/repo/notes.txt", content: "hello" },
          }),
        }),
      );
      await connection.send({
        type: "session.configure",
        requestId: "native-model",
        sessionId: "test",
        changes: { model: "gemini-4-neon-high" },
      });
      await expect
        .poll(
          () => events.find((event) => "requestId" in event && event.requestId === "native-model"),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "request.completed" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({ model: "gemini-4-neon-high" }),
        }),
      );
      const requests = (await readFile(launch.env.CAPTURE, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const load = requests.find((request) => request.method === "session/load");
      expect(load.params.sessionId).toBe("saved-conversation");
      expect(load.params._meta.antigravity).toEqual(
        supportsSystemPrompt
          ? { systemPrompt: { append: "A test system instruction" } }
          : undefined,
      );
    } finally {
      await connection.close();
    }
  },
);

async function launchConfigurableAgent() {
  return launchAgent(`
    const { createInterface } = require("node:readline");
    const model = {
      id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-oss-120b",
      options: ["gemini-3.8-flash", "gpt-oss-120b", "gpt-oss-120b-medium", "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-preview", "gemini-pro-orchestratorish"].map(value => ({ value, name: value })),
    };
    const thought = {
      id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
      options: ["low", "medium"].map(value => ({ value, name: value })),
    };
    let configOptions = [model, thought];
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "new", configOptions } });
          break;
        case "session/set_config_option": {
          const option = configOptions.find(option => option.id === params.configId);
          if (!option?.options.some(option => option.value === params.value)) {
            send({ id, error: { code: -32602, message: "Unsupported value: " + params.value } });
            break;
          }
          option.currentValue = params.value;
          if (option === model) {
            configOptions = ["gemini-pro-orchestrator", "gemini-pro-orchestrator-preview"].includes(params.value)
              ? [model] : [model, thought];
          }
          if (option === model) {
            thought.options = (model.currentValue === "gemini-3.8-flash" ? ["low", "high"] : ["low", "medium"])
              .map(value => ({ value, name: value }));
            thought.currentValue = "low";
          }
          send({ id, result: { configOptions } });
          send({ method: "session/update", params: { sessionId: params.sessionId, update: {
            sessionUpdate: "available_commands_update", availableCommands: [],
          } } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
}

it.each([
  ["gemini-3.8-flash-high", undefined, "gemini-3.8-flash", "high"],
  ["gemini-3.8-flash-high", "low", "gemini-3.8-flash", "low"],
  ["gpt-oss-120b-medium", undefined, "gpt-oss-120b-medium", "low"],
  ["gemini-pro-orchestrator", "high", "gemini-pro-orchestrator", undefined],
  ["gemini-3.8-flash-xhigh", undefined, undefined, undefined],
  ["gemini-3.8-flash-ultra", undefined, undefined, undefined],
  ["gemini-3.8-flash-high", "removed-tier", undefined, undefined],
])("opens model %s with explicit thinking %s", async (requested, explicit, model, thinking) => {
  const { directory, launch } = await launchConfigurableAgent();
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      sessionId: "test",
      requestId: "open",
      history: "skip",
      config: {
        cwd: directory,
        persist: true,
        model: requested,
        thinkingOption: explicit,
        env: {},
        mcpServers: {},
        settings: {},
        mode: "",
      },
    });
    const outcome = () =>
      events.find((event) => event.type === "session.ready" || event.type === "request.failed");
    if (model) {
      await expect.poll(outcome, { timeout: 3_000 }).toMatchObject({ type: "session.ready" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({ model, thinkingOption: thinking }),
        }),
      );
    } else {
      await expect.poll(outcome, { timeout: 3_000 }).toMatchObject({
        type: "request.failed",
        error: { message: expect.stringContaining(`Unsupported value: ${explicit ?? requested}`) },
      });
    }
  } finally {
    await connection.close();
  }
});

it("limits empty catalog tiers to orchestrators and drops the stale tier on a live switch", async () => {
  const { directory, launch } = await launchConfigurableAgent();
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", cwd: directory, requestId: "catalog" });
    await expect
      .poll(() => events.find((event) => event.type === "catalog"))
      .toMatchObject({
        catalog: {
          models: expect.arrayContaining([
            expect.objectContaining({
              id: "gemini-pro-orchestrator",
              label: "gemini-pro-orchestrator",
              thinkingOptions: [],
            }),
            expect.objectContaining({
              id: "gemini-pro-orchestrator-preview",
              label: "gemini-pro-orchestrator-preview",
              thinkingOptions: [],
            }),
            {
              id: "gemini-pro-orchestratorish",
              label: "gemini-pro-orchestratorish",
              thinkingOptions: [
                { id: "low", label: "low" },
                { id: "medium", label: "medium" },
              ],
              defaultThinkingOptionId: "low",
            },
          ]),
          thinkingOptions: [
            { id: "low", label: "low" },
            { id: "medium", label: "medium" },
          ],
          defaultThinkingOption: "low",
        },
      });
    await connection.send({
      type: "session.open",
      sessionId: "test",
      requestId: "open",
      history: "skip",
      config: {
        cwd: directory,
        persist: true,
        mode: "",
        thinkingOption: "medium",
        env: {},
        mcpServers: {},
        settings: {},
      },
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
    await connection.send({
      type: "session.configure",
      sessionId: "test",
      requestId: "switch",
      changes: { model: "gemini-pro-orchestrator-preview", thinkingOption: "medium" },
    });
    await expect
      .poll(() => events.find((event) => "requestId" in event && event.requestId === "switch"))
      .toMatchObject({ type: "request.completed" });
    expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
      config: {
        model: "gemini-pro-orchestrator-preview",
        thinkingOptions: [],
        thinkingOption: undefined,
      },
    });
  } finally {
    await connection.close();
  }
});

const completedToolCalls = [
  {
    toolCallId: "shell",
    name: "run_command",
    kind: "execute",
    rawInput: {
      CommandLine: "printf test; exit 7",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Run exit code test",
    },
    rawOutput: { output: "Command exited with code 7.\n\nCommand output:\ntest", exit_code: 7 },
  },
  {
    toolCallId: "read",
    name: "read_file",
    kind: "read",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", StartLine: 2, EndLine: 2 },
  },
  {
    toolCallId: "write",
    name: "write_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Content: "alpha\nbeta\ngamma\n", Overwrite: true },
    rawOutput: {},
    content: [{ type: "diff", path: "/repo/probe.txt", newText: "alpha\nbeta\ngamma\n" }],
  },
  {
    toolCallId: "edit",
    name: "edit_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Target: "beta", Replacement: "delta" },
    rawOutput: {},
    content: [
      {
        type: "diff",
        path: "/repo/probe.txt",
        oldText: "alpha\nbeta\ngamma\n",
        newText: "alpha\ndelta\ngamma\n",
      },
    ],
  },
  {
    toolCallId: "web",
    name: "search_web",
    kind: "search",
    rawInput: { query: "IANA example domains" },
  },
  {
    toolCallId: "paseo",
    name: "mcp_paseo_send_agent_prompt",
    kind: "other",
    rawInput: { agentId: "agent-1", prompt: "Hello", toolSummary: "Send message" },
  },
  {
    toolCallId: "mcp",
    name: "mcp_local_tools_echo_message",
    kind: "other",
    rawInput: { message: "hello", toolSummary: "Echo message hello" },
  },
  {
    toolCallId: "ambiguous",
    name: "mcp_paseo_get_agent_status",
    kind: "other",
    rawInput: { agentId: "agent-1", toolSummary: "Get agent status" },
  },
];

it.each(["live", "replay"] as const)(
  "maps Antigravity tool calls in %s timelines",
  async (source) => {
    const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const tools = ${JSON.stringify(completedToolCalls)};
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId ?? "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/load":
        case "session/prompt":
          for (const { rawOutput, content, ...tool } of tools) {
            const completed = { status: "completed", rawOutput, content };
            if (method === "session/load") {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, ...completed });
            } else {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, status: "in_progress" });
              update({ sessionUpdate: "tool_call_update", toolCallId: tool.toolCallId, ...completed });
            }
          }
          send({ id, result: method === "session/load" ? { modes } : { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: source === "replay" ? "replay" : "skip",
        persistence:
          source === "replay" ? { version: 1, data: { sessionId: "agy-session" } } : undefined,
        config: {
          cwd: directory,
          env: {},
          mcpServers: {
            paseo_get: { type: "stdio", command: "other-server" },
            local_tools: { type: "stdio", command: "echo-mcp" },
          },
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 4_000 },
        )
        .toMatchObject({ type: "session.ready" });
      if (source === "live") {
        await connection.send({
          type: "session.prompt",
          sessionId: "test",
          prompt: {
            clientMessageId: "exercise-tools",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Exercise tools" }] },
          },
        });
      }
      const calls = () =>
        events.flatMap((event) =>
          event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
        );
      await expect
        .poll(() => calls().filter((call) => call.status === "completed").length)
        .toBe(completedToolCalls.length);
      const completed = Object.fromEntries(calls().map((call) => [call.id, call]));
      expect(completed.shell.detail).toEqual({
        type: "shell",
        command: "printf test; exit 7",
        output: "Command exited with code 7.\n\nCommand output:\ntest",
        exitCode: 7,
      });
      expect(completed.read.detail).toEqual({
        type: "read",
        filePath: "/repo/probe.txt",
        offset: 2,
        limit: 1,
      });
      expect(completed.write.detail).toEqual({
        type: "write",
        filePath: "/repo/probe.txt",
        content: "alpha\nbeta\ngamma\n",
      });
      expect(completed.edit.detail).toEqual({
        type: "edit",
        filePath: "/repo/probe.txt",
        oldString: "alpha\nbeta\ngamma\n",
        newString: "alpha\ndelta\ngamma\n",
      });
      expect(completed.web.detail).toEqual({
        type: "search",
        toolName: "web_search",
        query: "IANA example domains",
      });
      expect(completed.paseo).toMatchObject({
        name: "paseo.send_agent_prompt",
        detail: { type: "unknown", input: { agentId: "agent-1", prompt: "Hello" }, output: null },
      });
      expect(completed.paseo.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.mcp).toMatchObject({
        name: "local_tools.echo_message",
        detail: { type: "unknown", input: { message: "hello" }, output: null },
      });
      expect(completed.mcp.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.ambiguous).toMatchObject({
        name: "mcp_paseo_get_agent_status",
        detail: { type: "unknown", input: { agentId: "agent-1" }, output: null },
      });
      if (source === "live") {
        expect(calls()).toContainEqual(
          expect.objectContaining({
            id: "shell",
            status: "running",
            detail: { type: "shell", command: "printf test; exit 7" },
          }),
        );
      }
    } finally {
      await connection.close();
    }
  },
);

// agy 1.5.14 lists `thought_level` only for the selected model and omits it for Orchestrator.
it("offers each model its own thinking options and opens Orchestrator with its default", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const levels = (...values) => values.map((value) => ({ value, name: value }));
    const thinking = {
      "gemini-4-neon": { currentValue: "high", options: levels("low", "medium", "high", "xhigh") },
      "gemini-4-carbon": { currentValue: "high", options: levels("low", "medium", "high") },
      "claude-opus-5-5": { currentValue: "medium", options: levels("low", "medium", "high") },
    };
    let model = "gemini-4-neon";
    const configOptions = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ] },
      ...(thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : []),
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
    ];
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        model = "gemini-4-neon";
        send({ id, result: { sessionId: "native", configOptions: configOptions() } });
      }
      if (method === "session/set_config_option") {
        if (params.configId === "thought_level" && !thinking[model]) {
          send({ id, error: { code: -32602, message: "unknown config option" } });
          return;
        }
        if (params.configId === "model") model = params.value;
        else if (params.configId === "thought_level") thinking[model].currentValue = params.value;
        send({ id, result: { configOptions: configOptions() } });
      }
      if (method === "session/close") send({ id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("Expected a catalog");
    const thinkingByModel = Object.fromEntries(
      catalog.catalog.models.map((model) => [
        model.id,
        {
          options: model.thinkingOptions?.map((option) => option.id),
          default: model.defaultThinkingOptionId,
        },
      ]),
    );
    expect(thinkingByModel).toEqual({
      "gemini-4-neon": { options: ["low", "medium", "high", "xhigh"], default: "high" },
      "gemini-4-carbon": { options: ["low", "medium", "high"], default: "high" },
      "gemini-pro-orchestrator-neon": { options: [], default: undefined },
      "claude-opus-5-5": { options: ["low", "medium", "high"], default: "medium" },
    });

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "orchestrator",
      history: "skip",
      config: {
        cwd: directory,
        model: "gemini-pro-orchestrator-neon",
        mode: "full-access",
        thinkingOption: thinkingByModel["gemini-pro-orchestrator-neon"]!.default,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              (event.type === "session.ready" && event.sessionId === "orchestrator") ||
              (event.type === "request.failed" && event.requestId === "open"),
          ),
        { timeout: 3_000 },
      )
      .toMatchObject({ type: "session.ready" });
  } finally {
    await connection.close();
  }
});

describe("installation", () => {
  const signal = new AbortController().signal;

  it("disables automatic updates for the ACP status connection", async () => {
    const { launch } = await launchAgent(`
      if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(2);
      const { createInterface } = require("node:readline");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize")
          console.log(JSON.stringify({
            jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} },
          }));
      });
    `);
    await expect(
      createAntigravityProvider().status!({
        launch: { ...launch, env: { ...launch.env, AGY_CLI_DISABLE_AUTO_UPDATE: "false" } },
      }),
    ).resolves.toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });
  });

  it("disables automatic updates in capability and catalog processes from a normal connection", async () => {
    const { directory, launch } = await launchAgent(`
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(2);
      appendFileSync(process.env.CAPTURE, process.env.AGY_CLI_DISABLE_AUTO_UPDATE + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        const result = method === "initialize"
          ? { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } }
          : { sessionId: "catalog", configOptions: [{ id: "model", name: "Model", category: "model",
              type: "select", currentValue: "test-model", options: [{ value: "test-model", name: "Test model" }] }] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    `);
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, env: { ...launch.env, AGY_CLI_DISABLE_AUTO_UPDATE: "false" } },
      versions: [1],
      capabilities: ["prompt.image"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      expect(connection.capabilities).toContain("prompt.image");
      await connection.send({ type: "catalog", cwd: directory, requestId: "catalog" });
      await expect
        .poll(() => events[0])
        .toMatchObject({
          type: "catalog",
          catalog: { models: [{ id: "test-model", label: "Test model" }] },
        });
      await expect(readFile(launch.env.CAPTURE, "utf8")).resolves.toBe("true\ntrue\n");
    } finally {
      await connection.close();
    }
  });

  it("reports the version without starting auto-update and links the updater guide", async () => {
    // A real `agy acp --version` starts the ACP server, so the fake refuses it.
    const { launch } = await launchAgent(`
      const args = process.argv.slice(2);
      if (args.includes("acp")) process.exit(1);
      if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(2);
      if (args[0] === "--version") console.log("Antigravity CLI 1.6.2");
    `);
    const installation = createAntigravityProvider().installation!;
    expect(installation.installUrl).toBe("https://antigravity.google/docs/getting-started?tab=cli");
    expect(installation.updateUrl).toContain("antigravity.google/docs/cli/troubleshooting");
    expect(installation.maintenance).toMatchObject({ kind: "automatic" });
    expect(installation.update).toBeUndefined();
    await expect(
      installation.inspect!({ launch: { ...launch, resolved: true }, signal }),
    ).resolves.toEqual({
      status: "installed",
      version: "1.6.2",
    });
  });

  it("is not installed when the executable does not resolve", async () => {
    const launch = { command: "agy", args: ["acp"], env: {}, resolved: false };
    await expect(
      createAntigravityProvider().installation!.inspect!({ launch, signal }),
    ).resolves.toEqual({ status: "not_installed" });
  });
});

it("completes the turn when a recurring schedule stays in progress after end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          const args = { CronExpression: "*/15 * * * *", Prompt: "ping" };
          update({ sessionUpdate: "usage_update", used: 12725, size: 1048576 });
          update({
            sessionUpdate: "tool_call", toolCallId: "cron", name: "schedule",
            args, status: "in_progress", kind: "other", title: "Run schedule", rawInput: args,
          });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "schedule-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Schedule a recurring ping" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "tool_call", id: "cron", status: "running" }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test",
        turnId: "acp:schedule-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("keeps a turn open for backgrounded run_command calls but not IsDaemon commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command",
              title: "Dev server", status: "in_progress", rawInput: { CommandLine: "npm run dev", IsDaemon: true },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "bg-1", name: "run_command",
              title: "Background build", status: "in_progress", rawInput: { CommandLine: "sleep 1" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            setTimeout(() => {
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed",
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished." },
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "usage_update", used: 50, size: 1000,
              } } });
            }, 80);
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agy-test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: IsDaemon: true completes immediately on end_turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "daemon-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:daemon-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();

    // Turn 2: non-daemon background command keeps turn open until completion + reply + usage_update.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "bg-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "tool_call" &&
              event.item.id === "bg-1" &&
              event.item.status === "running",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:bg-turn" &&
          event.state === "completed",
      ),
    ).toBe(false);
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:bg-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({ type: "assistant_message", text: "Build finished." }),
      }),
    );
  } finally {
    await connection.close();
  }
});

async function historyHarness(protocolReplay = false) {
  const { directory: cwd, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (method === "session/load") {
        send({ id, result: { modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        setTimeout(() => {
          const update = (data) => send({
            method: "session/update", params: { sessionId: params.sessionId, update: data },
          });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          if (${protocolReplay}) {
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" } });
          }
        }, 35);
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch: { ...launch, env: { ...launch.env, HOME: cwd, USERPROFILE: cwd } },
    versions: [1],
    capabilities: ["session.persistence"],
  });
  historyConnections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return {
    cwd,
    events,
    async open(
      persistence: ProviderPersistence,
      sessionId = "s",
      history: "replay" | "skip" = "replay",
    ) {
      await connection.send({
        type: "session.open",
        requestId: sessionId,
        sessionId,
        persistence,
        history,
        config: {
          cwd,
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          systemPrompt: "SYSTEM PREFIX",
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) =>
                "requestId" in event &&
                event.requestId === sessionId &&
                (event.type === "session.ready" || event.type === "request.failed"),
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
    },
  };
}

it("replays local transcript history before session.ready on resume and skips replay when requested", async () => {
  const conversationId = "e5cf1e2d-c715-4328-8e67-4a85c8dc3cda";
  const persistence: ProviderPersistence = { version: 1, data: { conversationId } };
  const h = await historyHarness();
  const logsDir = path.join(
    h.cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  await mkdir(logsDir, { recursive: true });
  const steps = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-20T15:18:52Z",
      content: [
        "<USER_REQUEST>",
        "SYSTEM PREFIX",
        "",
        "Inspect docs/design.md and explain </USER_REQUEST> handling.",
        "Attached image: /tmp/paseo-antigravity-images-abc123/shot.png",
        "</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        "The current local time is: 2026-11-20T23:18:52+08:00.",
        "</ADDITIONAL_METADATA>",
        "<USER_SETTINGS_CHANGE>",
        "Model changed.",
        "</USER_SETTINGS_CHANGE>",
      ].join("\n"),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-20T15:18:55Z",
      thinking: "Checking design docs and running a shell check.\n",
      tool_calls: [
        {
          name: "read_file",
          args: { Path: "/repo/docs/design.md", StartLine: 10, EndLine: 29 },
        },
        {
          name: "edit_file",
          args: { Path: "/repo/src/a.ts", Target: "oldVal", Replacement: "newVal" },
        },
        {
          name: "run_command",
          args: { CommandLine: "npm test", Cwd: "/repo" },
        },
        {
          name: "invoke_subagent",
          args: { TypeName: "research", Prompt: "Survey icons" },
        },
      ],
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-20T15:18:56Z",
      content:
        "Created At: 2026-11-20T23:18:56+08:00\nCompleted At: 2026-11-20T23:18:57+08:00\n10: token rules",
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      error: "Target not found",
      created_at: "2026-11-20T15:18:57Z",
      content: "Created At: 2026-11-20T23:18:57+08:00\nEncountered error: Target not found",
    },
    {
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-20T15:18:58Z",
      content:
        "Created At: 2026-11-20T23:18:58+08:00\nCompleted At: 2026-11-20T23:18:59+08:00\nCommand exited with code 1.\n\nFAIL test",
    },
    {
      step_index: 5,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-20T15:19:00Z",
      content: [
        "Created At: 2026-11-20T23:19:00+08:00",
        "Created the following subagent:",
        "{",
        '  "conversationId": "child-conv-1",',
        '  "logAbsoluteUri": "file:///tmp/child.jsonl"',
        "}",
      ].join("\n"),
    },
    {
      step_index: 6,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-20T15:19:05Z",
      content: "Here is the summary.",
    },
    {
      step_index: 7,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-20T15:20:00Z",
      content:
        "<USER_REQUEST>\nAttached image: /tmp/paseo-antigravity-images-abc123/only.webp\n</USER_REQUEST>",
    },
    {
      step_index: 8,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-20T15:20:02Z",
      tool_calls: [{ name: "write_file", args: { Path: "/repo/out.md", Content: "# Out" } }],
    },
  ];
  await writeFile(
    path.join(logsDir, "transcript_full.jsonl"),
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
  );

  await h.open(persistence);
  const openedIdx = h.events.findIndex((event) => event.type === "session.opened");
  const readyIdx = h.events.findIndex((event) => event.type === "session.ready");
  const timelineIndices = h.events
    .map((event, idx) => (event.type === "timeline.item" ? idx : -1))
    .filter((idx) => idx >= 0);
  expect(timelineIndices.length).toBe(9);
  expect(timelineIndices.every((idx) => idx > openedIdx && idx < readyIdx)).toBe(true);

  const replayed = h.events.filter((event) => event.type === "timeline.item");
  expect(replayed).toEqual([
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:18:52Z",
      item: {
        type: "user_message",
        id: "history:user:0",
        messageId: "history:user:0",
        text: "Inspect docs/design.md and explain </USER_REQUEST> handling.",
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:18:55Z",
      item: {
        type: "reasoning",
        id: "history:reasoning:1",
        text: "Checking design docs and running a shell check.",
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:18:56Z",
      item: {
        type: "tool_call",
        id: "history:tool:1:0",
        callId: "history:tool:1:0",
        name: "read_file",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "/repo/docs/design.md",
          content: "10: token rules",
          offset: 10,
          limit: 20,
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:18:57Z",
      item: {
        type: "tool_call",
        id: "history:tool:1:1",
        callId: "history:tool:1:1",
        name: "edit_file",
        status: "failed",
        error: "Target not found",
        detail: {
          type: "edit",
          filePath: "/repo/src/a.ts",
          oldString: "oldVal",
          newString: "newVal",
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:18:58Z",
      item: {
        type: "tool_call",
        id: "history:tool:1:2",
        callId: "history:tool:1:2",
        name: "run_command",
        status: "failed",
        error: "Command exited with code 1",
        detail: {
          type: "shell",
          command: "npm test",
          cwd: "/repo",
          output: "Command exited with code 1.\n\nFAIL test",
          exitCode: 1,
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:19:00Z",
      item: {
        type: "tool_call",
        id: "history:tool:1:3",
        callId: "history:tool:1:3",
        name: "invoke_subagent",
        status: "completed",
        error: null,
        detail: {
          type: "sub_agent",
          subAgentType: "research",
          description: "Survey icons",
          childSessionId: "child-conv-1",
          log: "file:///tmp/child.jsonl",
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:19:05Z",
      item: {
        type: "assistant_message",
        id: "history:assistant:6",
        messageId: "history:assistant:6",
        text: "Here is the summary.",
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:20:00Z",
      item: {
        type: "user_message",
        id: "history:user:7",
        messageId: "history:user:7",
        text: "[Attached image]",
      },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T15:20:02Z",
      item: {
        type: "tool_call",
        id: "history:tool:8:0",
        callId: "history:tool:8:0",
        name: "write_file",
        status: "canceled",
        error: null,
        detail: {
          type: "write",
          filePath: "/repo/out.md",
          content: "# Out",
        },
      },
    },
  ]);

  await h.open(persistence, "skip-session", "skip");
  expect(
    h.events.filter(
      (event) => event.type === "timeline.item" && event.sessionId === "skip-session",
    ),
  ).toEqual([]);
});

it("falls back to compact transcript.jsonl and decodes stringified tool arguments", async () => {
  const conversationId = "e5cf1e2d-c715-4328-8e67-4a85c8dc3cda";
  const persistence: ProviderPersistence = { version: 1, data: { conversationId } };
  const h = await historyHarness();
  const logsDir = path.join(
    h.cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  await mkdir(logsDir, { recursive: true });
  const compactSteps = [
    {
      step_index: 0,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-20T16:00:00Z",
      tool_calls: [
        {
          name: "read_file",
          args: {
            Path: JSON.stringify("/repo/README.md"),
            StartLine: "1",
            EndLine: "50",
          },
        },
      ],
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-20T16:00:01Z",
      content: "Created At: 2026-11-20T16:00:01Z\n1: # Readme",
    },
  ];
  await writeFile(
    path.join(logsDir, "transcript.jsonl"),
    `${compactSteps.map((step) => JSON.stringify(step)).join("\n")}\n`,
  );

  await h.open(persistence);
  expect(h.events.filter((event) => event.type === "timeline.item")).toEqual([
    {
      type: "timeline.item",
      sessionId: "s",
      timestamp: "2026-11-20T16:00:01Z",
      item: {
        type: "tool_call",
        id: "history:tool:0:0",
        callId: "history:tool:0:0",
        name: "read_file",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "/repo/README.md",
          content: "1: # Readme",
          offset: 1,
          limit: 50,
        },
      },
    },
  ]);
});

it("uses delayed protocol history once when the same saved reply is in the local transcript", async () => {
  const h = await historyHarness(true);
  const sessionId = "saved-conversation";
  const logsDir = path.join(
    h.cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    path.join(logsDir, "transcript_full.jsonl"),
    JSON.stringify({
      step_index: 0,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: "Saved reply",
    }) + "\n",
  );

  const persistence = { version: 1, data: { sessionId } };
  await h.open(persistence);
  const history = h.events.filter((event) => event.type === "timeline.item");
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ item: { type: "assistant_message", text: "Saved reply" } });
  expect(history[0].item.id).not.toBe("history:assistant:0");

  await h.open(persistence, "skip-session", "skip");
  expect(
    h.events.filter(
      (event) => event.type === "timeline.item" && event.sessionId === "skip-session",
    ),
  ).toEqual([]);
});

it("recovers local transcript media for identical prompts and pure-image inputs without text", async () => {
  const conversationId = "4d71cf8d-02f4-48f1-8c47-0a57859cd44b";
  const persistence: ProviderPersistence = { version: 1, data: { sessionId: conversationId } };
  const h = await historyHarness();
  const logsDir = path.join(
    h.cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  const uploadedDir = path.join(
    h.cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".user_uploaded",
  );
  await mkdir(logsDir, { recursive: true });
  const imgA = path.join(uploadedDir, "uploaded_media_1.jpg");
  const imgB = path.join(uploadedDir, "uploaded_media_2.jpg");
  const imgPure = path.join(uploadedDir, "uploaded_media_3.png");
  const steps = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-11T07:43:23Z",
      content: "<USER_REQUEST>\nSYSTEM PREFIX\n\n看看这张图\n</USER_REQUEST>",
      media: [
        { mime_type: "image/jpeg", uri: imgA },
        { mime_type: "application/pdf", uri: path.join(uploadedDir, "ignored.pdf") },
      ],
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-11T07:43:30Z",
      content: "第一张图已收到。",
    },
    {
      step_index: 11,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-11T07:45:04Z",
      content: "<USER_REQUEST>\n看看这张图\n</USER_REQUEST>",
      media: [{ mime_type: "image/jpeg", uri: `file://${imgB}` }],
    },
    {
      step_index: 12,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-11T07:45:10Z",
      content: "第二张图已收到。",
    },
    {
      step_index: 20,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-11T07:46:00Z",
      content: "<USER_REQUEST>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>",
      media: [{ mime_type: "image/png", uri: imgPure }],
    },
  ];
  await writeFile(
    path.join(logsDir, "transcript_full.jsonl"),
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
  );

  await h.open(persistence);
  const userItems = h.events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "user_message" ? [event.item] : [],
  );
  expect(userItems).toEqual([
    {
      type: "user_message",
      id: "history:user:0",
      messageId: "history:user:0",
      text: "看看这张图",
      images: [{ path: imgA, mimeType: "image/jpeg", fileName: "uploaded_media_1.jpg" }],
    },
    {
      type: "user_message",
      id: "history:user:11",
      messageId: "history:user:11",
      text: "看看这张图",
      images: [{ path: imgB, mimeType: "image/jpeg", fileName: "uploaded_media_2.jpg" }],
    },
    {
      type: "user_message",
      id: "history:user:20",
      messageId: "history:user:20",
      text: "",
      images: [{ path: imgPure, mimeType: "image/png", fileName: "uploaded_media_3.png" }],
    },
  ]);
});

it("merges local transcript media onto text-only session/load user messages without duplicating bubbles", async () => {
  const sessionId = "merge-replay-conversation";
  const { directory: cwd, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (method === "session/load") {
        const update = (data) => send({
          method: "session/update", params: { sessionId: params.sessionId, update: data },
        });
        update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "看看这张图" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一条回复" } });
        update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "看看这张图" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第二条回复" } });
        send({ id, result: { modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const logsDir = path.join(
    cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  const uploadedDir = path.join(
    cwd,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".user_uploaded",
  );
  await mkdir(logsDir, { recursive: true });
  const img1 = path.join(uploadedDir, "uploaded_media_first.jpg");
  const img2 = path.join(uploadedDir, "uploaded_media_second.jpg");
  await writeFile(
    path.join(logsDir, "transcript_full.jsonl"),
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n看看这张图\n</USER_REQUEST>",
        media: [{ mime_type: "image/jpeg", uri: img1 }],
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "第一条回复",
      },
      {
        step_index: 11,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n看看这张图\n</USER_REQUEST>",
        media: [{ mime_type: "image/jpeg", uri: img2 }],
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "第二条回复",
      },
    ]
      .map((step) => JSON.stringify(step))
      .join("\n") + "\n",
  );

  const connection = await createAntigravityProvider().connect({
    launch: { ...launch, env: { ...launch.env, HOME: cwd, USERPROFILE: cwd } },
    versions: [1],
    capabilities: ["session.persistence"],
  });
  historyConnections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "merge-open",
    sessionId: "merge-session",
    persistence: { version: 1, data: { sessionId } },
    history: "replay",
    config: { cwd, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await expect
    .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
    .toBeDefined();

  const userItems = events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "user_message" ? [event.item] : [],
  );
  expect(userItems).toHaveLength(2);
  expect(userItems[0]).toMatchObject({
    type: "user_message",
    id: "user_message_chunk:1",
    text: "看看这张图",
    images: [{ path: img1, mimeType: "image/jpeg", fileName: "uploaded_media_first.jpg" }],
  });
  expect(userItems[1]).toMatchObject({
    type: "user_message",
    id: "user_message_chunk:3",
    text: "看看这张图",
    images: [{ path: img2, mimeType: "image/jpeg", fileName: "uploaded_media_second.jpg" }],
  });
});

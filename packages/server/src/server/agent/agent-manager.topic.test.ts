import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { MessageReceipts } from "../message-receipts/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PaseoToolCatalog } from "./tools/types.js";
import {
  parentReportDispatchSchema,
  resolveReportEvidenceTurn,
  TopicDelegationStore,
} from "./tools/topic-delegation.js";
import {
  getOpenAgentTabLabel,
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  RESIDENT_AGENT_LABEL,
  SIDE_CHAT_LABEL,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { type WSOutboundMessage, WSOutboundMessageSchema } from "@getpaseo/protocol/messages";
import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { deferred } from "../test-fixtures/reconciliation-registries.js";
import * as agentSession from "../session.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import {
  createTestAgentClient,
  type TestAgentClientOptions,
} from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import type { TurnBinding } from "../topic-control/store.js";
import { topicAnchorsBeforeReset } from "../topic-threads/anchors.js";
import { TopicThreadStore } from "../topic-threads/store.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
} from "../workspace-registry.js";
import {
  AgentManager,
  directHumanPromptRunOptions,
  restartRecoveryRunOptions,
  topicFollowupRunOptions,
} from "./agent-manager.js";
import { formatAgentMessage } from "./agent-messages/index.js";
import { sendPreparedPromptToAgent, sendPromptToAgent, startAgentRun } from "./agent-prompt.js";
import {
  AgentTurnStartRejectedError,
  type AgentPermissionRequest,
  type AgentPromptInput,
  type AgentSession,
  type AgentSessionConfig,
  type AgentStreamEvent,
} from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import {
  MAIN_CONTROL_PROMPT_HEADER,
  MAIN_CONTROL_DRIFT_REMINDER,
  WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES,
  stripMainControlPromptHeader,
  mainControlPromptEnd,
  TASK_ID_LABEL,
  TOPIC_ROOT_MESSAGE_ID_LABEL,
  TopicMainArchiveError,
} from "./hierarchy-policy.js";
import { archiveAgentCommand } from "./lifecycle-command.js";
import { autopilotGateId } from "./main-control-autopilot.js";
import { mergeProviderOptions } from "./provider-options.js";
import { ACPAgentSession, DEFAULT_ACP_CAPABILITIES } from "./providers/acp-agent.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import { claudeProjectDirSync } from "./providers/claude/project-dir.js";
import type { ClaudeQueryFactory, ClaudeQueryInput } from "./providers/claude/query.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { WorkspaceTaskLedgerStore } from "./task-ledger/index.js";

const WORKSPACE_ID = "workspace";
const provider = "antigravity";
const frozenInstructions = "Fixed role instructions";
const topicName = "User's startup topic";
const topicSummary = "Look at the boot trace first";

function parentReportReceipt(text: string) {
  const prefix = "For report_to_parent on this assignment, pass this dispatch argument exactly: ";
  const suffix = ". Keep this receipt with this assignment if you report after the turn ends.";
  const line = text.split("\n").find((item) => item.startsWith(prefix));
  if (!line?.endsWith(suffix)) throw new Error("Missing provider dispatch receipt");
  return parentReportDispatchSchema.parse(JSON.parse(line.slice(prefix.length, -suffix.length)));
}

async function topicScenario(
  options: TestAgentClientOptions & {
    legacy?: boolean;
    useDisplayName?: boolean;
    secondProvider?: TestAgentClientOptions;
    provider?: string;
  } = {},
) {
  const scenarioProvider = options.provider ?? provider;
  const cwd = await mkdtemp(join(tmpdir(), "paseo-topic-manager-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const topicThreads = new TopicThreadStore(cwd);
  const workspaces = new FileBackedWorkspaceRegistry(join(cwd, "workspaces.json"), logger);
  const now = new Date().toISOString();
  await workspaces.upsert(
    createPersistedWorkspaceRecord({
      workspaceId: WORKSPACE_ID,
      projectId: "project",
      cwd,
      kind: "directory",
      displayName: options.useDisplayName ? topicName : "Folder name",
      title: options.useDisplayName ? null : topicName,
      createdAt: now,
      updatedAt: now,
      ...(options.legacy || options.useDisplayName ? {} : { topic: { summary: topicSummary } }),
    }),
  );
  const firstClient = createTestAgentClient(scenarioProvider, options);
  const secondClient =
    options.secondProvider && createTestAgentClient("codex", options.secondProvider);
  const manager = new AgentManager({
    clients: {
      [scenarioProvider]: firstClient,
      ...(secondClient && { codex: secondClient }),
    },
    registry: storage,
    workspaceRegistry: workspaces,
    preserveTopicHistory: async (scope, rows) => {
      const { anchors } = await topicThreads.listWithAnchors(scope);
      for (const anchor of topicAnchorsBeforeReset(scope, rows, [], anchors, new Set()))
        await topicThreads.upsertAnchor(anchor);
    },
    logger,
  });
  manager.setMainControlAppendSystemPrompt(frozenInstructions);
  onTestFinished(async () => {
    await manager.flush();
    await rm(cwd, { recursive: true, force: true });
  });
  const config: AgentSessionConfig = { provider: scenarioProvider, cwd, modeId: "full-access" };
  return {
    manager,
    storage,
    workspaces,
    topicThreads,
    firstClient,
    secondClient,
    config,
    createSilentMain: () =>
      manager.createSilentWorkspaceMainAgent({ config, workspaceId: WORKSPACE_ID }),
    send: {
      agentManager: manager,
      agentStorage: storage,
      logger,
    },
  };
}

test("ACP Main Control instructions are injected once via turn envelope for a legacy Main Control workspace", async () => {
  const onStartTurn = vi.fn();
  const { firstClient, createSilentMain, manager, workspaces, send } = await topicScenario({
    legacy: true,
    provider: "custom-acp",
    onStartTurn,
  });
  firstClient.capabilities = DEFAULT_ACP_CAPABILITIES;
  const create = firstClient.createSession.bind(firstClient);
  firstClient.createSession = async (...args) => {
    const session = await create(...args);
    session.capabilities.handlesSessionRoleInstructions = true;
    return session;
  };
  const main = await createSilentMain();
  expect((await workspaces.get(WORKSPACE_ID))?.topic).toBeUndefined();
  const result = await sendPromptToAgent({
    ...send,
    agentId: main.id,
    prompt: "Legacy workspace request",
  });
  if (result.disposition !== "turn_started") throw new Error("Expected a foreground turn");
  await result.started;
  await vi.waitFor(() => expect(manager.hasInFlightRun(main.id)).toBe(false));
  expect(onStartTurn).toHaveBeenCalledOnce();
  expect(onStartTurn.mock.calls[0]?.[0]).toMatch(/^\[Workspace Main Control Instructions\]\n/);
  expect(onStartTurn.mock.calls[0]?.[0]).toContain(frozenInstructions);
  expect(onStartTurn.mock.calls[0]?.[0]).toContain("Legacy workspace request");
  expect(onStartTurn.mock.calls[0]?.[1]?.daemonAppendSystemPrompt).toBe(
    WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES,
  );

  const second = await sendPromptToAgent({
    ...send,
    agentId: main.id,
    prompt: "Second legacy request",
  });
  if (second.disposition !== "turn_started") throw new Error("Expected a foreground turn");
  await second.started;
  await vi.waitFor(() => expect(manager.hasInFlightRun(main.id)).toBe(false));
  expect(onStartTurn).toHaveBeenCalledTimes(2);
  expect(onStartTurn.mock.calls[1]?.[0]).toContain(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  expect(stripMainControlPromptHeader(onStartTurn.mock.calls[1]?.[0], main.id)).toBe(
    "Second legacy request",
  );
});

async function acpTaskScenario(negotiated: boolean, stdioCommand?: string[]) {
  const acpProvider = "test-acp-task";
  const catalogs = new Map<string, PaseoToolCatalog>();
  const codex = createTestAgentClient("codex");
  codex.capabilities = { ...codex.capabilities, supportsNativePaseoTools: true };
  const createCodex = codex.createSession.bind(codex);
  codex.createSession = (config, context, options) => {
    if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
    return createCodex(config, context, options);
  };
  const closed = vi.fn(async () => {});
  const interrupts = vi.fn();
  const plainTurn = deferred();
  onTestFinished(() => plainTurn.resolve());
  const acp = createTestAgentClient(acpProvider, {
    closeSession: closed,
    onInterrupt: interrupts,
    supportsMcpServers: true,
    beforeTurnComplete: (prompt) =>
      ["Keep ordinary ACP busy", "Stop after ACP receipt"].some((text) =>
        String(prompt).includes(text),
      )
        ? plainTurn.promise
        : Promise.resolve(),
  });
  acp.capabilities = DEFAULT_ACP_CAPABILITIES;
  const createAcp = acp.createSession.bind(acp);
  const confirmedWrites = vi.fn();
  const localStarts = vi.fn();
  const beforeWrite = deferred();
  const writeAllowed = deferred();
  const afterReceipt = deferred();
  const returnFromStart = deferred();
  onTestFinished(() => {
    writeAllowed.resolve();
    returnFromStart.resolve();
  });
  acp.createSession = async (...args) => {
    const session = await createAcp(...args);
    const capabilities = {
      ...session.capabilities,
      handlesSessionRoleInstructions: true as const,
      ...(negotiated && {
        supportsTaskPromptConfirmation: true as const,
        defersConfirmedPromptHandoff: true,
      }),
    };
    const start = session.startTurn.bind(session);
    Object.assign(session, {
      capabilities,
      async startTurn(
        prompt: AgentPromptInput,
        options?: Parameters<AgentSession["startTurn"]>[1],
      ) {
        const accept = options?.onTaskPromptAccepted;
        if (!accept) {
          localStarts(prompt);
          return start(prompt, options);
        }
        expect(options?.waitForProviderPrompt).toBe(true);
        await options?.beforeProviderDispatch?.();
        const text = String(prompt);
        if (text.includes("Pause before ACP write")) {
          beforeWrite.resolve();
          await writeAllowed.promise;
        }
        options?.assertProviderDispatchAllowed?.();
        confirmedWrites(text);
        if (text.includes("Decline ACP task"))
          throw new AgentTurnStartRejectedError("Provider rejected ACP task");
        if (text.includes("Disconnect before ACP receipt"))
          throw new Error("Provider disconnected");
        const started = await start(prompt, options);
        accept(started.turnId);
        accept(started.turnId);
        if (
          text.includes("Disconnect after ACP receipt") ||
          text.includes("Stop after ACP receipt")
        ) {
          afterReceipt.resolve();
          await returnFromStart.promise;
        }
        if (text.includes("Disconnect after ACP receipt")) {
          throw new Error("Provider disconnected after receipt");
        }
        return started;
      },
    });
    return session;
  };
  const daemon = await createTestPaseoDaemon({
    agentClients: stdioCommand ? { codex } : { codex, [acpProvider]: acp },
    providerOverrides: {
      [acpProvider]: {
        extends: "acp",
        label: "Test ACP task provider",
        command: stdioCommand ?? ["unused-test-acp"],
        models: [{ id: "test-model", label: "Test model" }],
      },
    },
  });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  onTestFinished(() => client.close());
  await client.connect();
  const { workspace, mainAgent } = await client.createWorkspace({
    source: { kind: "directory", path: daemon.staticDir },
    title: "ACP task test",
    mainAgent: {
      config: { provider: "codex", cwd: daemon.staticDir, modeId: "bypassPermissions" },
    },
  });
  if (!workspace || !mainAgent) throw new Error("Missing legacy workspace");
  expect(workspace.topic).toBeUndefined();
  const manager = daemon.daemon.agentManager;
  await (
    await startAgentRun(manager, mainAgent.id, "Open Main Control", createTestLogger())
  ).started;
  const main = catalogs.get(mainAgent.id);
  if (!main) throw new Error("Missing Main Control tools");
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  const taskBinding = { taskId: "acp-review", title: "ACP review" };
  return {
    manager,
    closed,
    interrupts,
    confirmedWrites,
    localStarts,
    beforeWrite,
    writeAllowed,
    afterReceipt,
    returnFromStart,
    workspace: () =>
      new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ).get(workspace.id),
    list: () => ledger.list(workspace.id),
    storedAgents: () => daemon.daemon.agentStorage.listByWorkspace(workspace.id),
    create: (initialPrompt: string, bind = true, resident = false) =>
      main.executeTool("create_agent", {
        provider: `${acpProvider}/test-model`,
        title: "ACP reviewer",
        initialPrompt,
        notifyOnFinish: false,
        ...(resident && { resident }),
        ...(bind ? { taskBinding } : {}),
      }),
    send: (
      agentId: string,
      prompt: string,
      activeTurnBehavior: "queue" | "interrupt" = "queue",
      bind = true,
      binding = taskBinding,
    ) =>
      main.executeTool("send_agent_prompt", {
        agentId,
        prompt,
        activeTurnBehavior,
        notifyOnFinish: false,
        ...(bind ? { taskBinding: binding } : {}),
      }),
  };
}

test("ACP task creation and reuse require live negotiation before entering the queue", async () => {
  const scenario = await acpTaskScenario(false);
  const originalAgents = scenario.manager.listAgents().map(({ id }) => id);
  const originalStoredAgents = (await scenario.storedAgents()).map(({ id }) => id);
  for (const resident of [false, true]) {
    const rejected = await scenario.create("Must not reach the provider", true, resident);
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected)).toContain("cannot confirm a task-bound prompt");
  }
  expect(scenario.closed).toHaveBeenCalledTimes(2);
  expect(scenario.manager.listAgents().map(({ id }) => id)).toEqual(originalAgents);
  expect((await scenario.storedAgents()).map(({ id }) => id)).toEqual(originalStoredAgents);
  expect(scenario.localStarts).not.toHaveBeenCalled();
  expect(await scenario.list()).toEqual([]);

  const ordinary = await scenario.create("Keep ordinary ACP busy", false);
  expect(ordinary.isError, JSON.stringify(ordinary.content)).toBeFalsy();
  const { agentId } = ordinary.structuredContent as { agentId: string };
  for (const behavior of ["queue", "interrupt"] as const) {
    const reuse = await scenario.send(agentId, "Must not interrupt or queue", behavior);
    expect(reuse.isError).toBe(true);
    expect(JSON.stringify(reuse)).toContain("Provider cannot confirm task dispatch");
  }
  expect(scenario.interrupts).not.toHaveBeenCalled();
  expect(scenario.localStarts).toHaveBeenCalledTimes(1);
  expect(await scenario.list()).toEqual([]);
});

test("ACP task ledger records one early receipt even if the provider disconnects before start returns", async () => {
  const scenario = await acpTaskScenario(true);
  const created = await scenario.create("Start confirmed ACP task");
  expect(created.structuredContent).toMatchObject({ taskId: "acp-review" });
  const { agentId } = created.structuredContent as { agentId: string };
  await vi.waitFor(() => expect(scenario.manager.hasInFlightRun(agentId)).toBe(false));
  const dispatches = async () =>
    (await scenario.list())[0]?.events?.filter(({ kind }) => kind === "dispatched") ?? [];
  expect(await dispatches()).toHaveLength(1);

  const plain = await scenario.send(
    agentId,
    "Ordinary message to the bound ACP agent",
    "queue",
    false,
  );
  expect(plain.structuredContent).toMatchObject({ deliveryStatus: "queued" });
  await vi.waitFor(() => expect(scenario.localStarts).toHaveBeenCalledTimes(1), { timeout: 5000 });
  await vi.waitFor(() => expect(scenario.manager.hasInFlightRun(agentId)).toBe(false));
  await scenario.manager.flush();
  expect(await dispatches()).toHaveLength(1);
  const beforeDisconnect = (await scenario.list())[0]?.events;

  const sent = scenario.send(agentId, "Disconnect after ACP receipt");
  await scenario.afterReceipt.promise;
  await vi.waitFor(async () => expect(await dispatches()).toHaveLength(2));
  scenario.returnFromStart.resolve();
  expect((await sent).structuredContent).toMatchObject({
    taskId: "acp-review",
    deliveryStatus: "dispatched",
  });
  expect(await dispatches()).toHaveLength(2);
  await scenario.manager.flush();
  const afterDisconnect = (await scenario.list())[0]?.events ?? [];
  expect(afterDisconnect.slice(0, -2)).toEqual(beforeDisconnect);
  expect(afterDisconnect.slice(-2).map(({ kind }) => kind)).toEqual(["dispatched", "turn_failed"]);
  expect(scenario.confirmedWrites).toHaveBeenCalledTimes(2);

  await scenario.manager.closeAgent(agentId);
  const closed = await scenario.send(agentId, "Must not reopen an ACP session for reuse");
  expect(closed.isError).toBe(true);
  expect(JSON.stringify(closed)).toContain("Provider cannot confirm task dispatch");
  expect(scenario.confirmedWrites).toHaveBeenCalledTimes(2);
});

const taskReceiptStdioAgent = `
  const { appendFileSync, unwatchFile, watchFile } = require("node:fs");
  const inputs = require("node:readline").createInterface({ input: process.stdin });
  const [audit, rejectGate, loadSession] = process.argv.slice(2);
  const extension = "sh.paseo/session-v1";
  const _meta = { [extension]: { taskPromptReceipt: true } };
  let sessionId = "stdio-task-session-" + process.pid;
  let active;
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
  inputs.on("line", (line) => {
    const { method, id, params } = JSON.parse(line);
    const reply = (result) => send({ id, result });
    if (method === "initialize") {
      reply({ protocolVersion: 1, agentCapabilities: { _meta, loadSession: loadSession === "true" } });
    } else if (method === "session/new") {
      if (audit) appendFileSync(audit, JSON.stringify({ method, pid: process.pid, sessionId }) + "\\n");
      reply({ sessionId, _meta });
    } else if (method === "session/load" && loadSession === "true") {
      sessionId = params.sessionId;
      if (audit) appendFileSync(audit, JSON.stringify({ method, pid: process.pid, sessionId }) + "\\n");
      reply({ _meta });
    } else if (method === "session/set_model") {
      reply({});
    } else if (method === "session/prompt") {
      const correlationId = params._meta?.[extension]?.correlationId;
      const prompt = params.prompt.map((block) => block.text).join(" ");
      if (audit) appendFileSync(audit, JSON.stringify({ method, pid: process.pid, sessionId, prompt, correlationId }) + "\\n");
      const notify = (params) => send({ method: "_sh.paseo/task_prompt_receipt", params });
      if (correlationId) {
        const receipt = { sessionId, correlationId, accepted: true };
        notify({ ...receipt, correlationId: "unrelated" });
        if (prompt.includes("Hold without a matching receipt")) {
          active = id;
          return;
        }
        if (prompt.includes("Reject after unrelated receipt")) {
          watchFile(rejectGate, { interval: 10 }, (stat) => {
            if (!stat.size) return;
            unwatchFile(rejectGate);
            notify({ ...receipt, accepted: false });
            reply({ stopReason: "end_turn" });
          });
          return;
        }
        if (!prompt.includes("Only an unrelated receipt")) {
          notify(receipt);
          notify(receipt);
        }
      }
      if (prompt.includes("Hold until Stop")) active = id;
      else reply({ stopReason: "end_turn" });
    } else if (method === "session/cancel" && active !== undefined) {
      if (audit) appendFileSync(audit, JSON.stringify({ method, pid: process.pid, sessionId }) + "\\n");
      send({ id: active, result: { stopReason: "cancelled" } });
      active = undefined;
    }
  });
`;

interface StdioTaskRequest {
  method: string;
  pid: number;
  sessionId: string;
  prompt?: string;
  correlationId?: string;
}

async function stdioTaskScenario(loadSession = false) {
  const directory = await mkdtemp(join(tmpdir(), "paseo-test-acp-stdio-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "agent.cjs");
  const audit = join(directory, "requests");
  const rejectGate = join(directory, "reject");
  await Promise.all([
    writeFile(script, taskReceiptStdioAgent),
    writeFile(audit, ""),
    writeFile(rejectGate, ""),
  ]);
  const scenario = await acpTaskScenario(true, [
    process.execPath,
    script,
    audit,
    rejectGate,
    String(loadSession),
  ]);
  const requests = async () =>
    (await readFile(audit, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as StdioTaskRequest);
  return {
    ...scenario,
    requests,
    submitted: async () => (await requests()).filter(({ method }) => method === "session/prompt"),
    rejectPrompt: () => writeFile(rejectGate, "reject"),
    labels: async (agentId: string) =>
      (await scenario.storedAgents()).find(({ id }) => id === agentId)?.labels,
  };
}

async function assignOriginalStdioTask(scenario: Awaited<ReturnType<typeof stdioTaskScenario>>) {
  const created = await scenario.create("Assign original task A over stdio");
  expect(created.structuredContent, JSON.stringify(created)).toMatchObject({
    taskId: "acp-review",
  });
  const { agentId } = created.structuredContent as { agentId: string };
  await vi.waitFor(() => expect(scenario.manager.hasInFlightRun(agentId)).toBe(false));
  await scenario.manager.flush();
  expect(await scenario.labels(agentId)).toMatchObject({ [TASK_ID_LABEL]: "acp-review" });
  const original = (await scenario.list())[0];
  expect(original?.events?.map(({ kind }) => kind)).toEqual([
    "created",
    "dispatched",
    "turn_completed",
  ]);
  return { agentId, original };
}

test("ACP stdio receipts isolate concurrent tasks and ignore an ordinary turn", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-test-acp-stdio-"));
  const script = join(directory, "agent.cjs");
  await writeFile(script, taskReceiptStdioAgent);
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const scenario = await acpTaskScenario(true, [process.execPath, script]);
  const created = await scenario.create("Assign task A over stdio");
  expect(created.structuredContent, JSON.stringify(created)).toMatchObject({
    taskId: "acp-review",
  });
  const { agentId } = created.structuredContent as { agentId: string };
  const eventKinds = async () =>
    Object.fromEntries(
      (await scenario.list()).map(({ taskId, events }) => [
        taskId,
        events?.map(({ kind }) => kind),
      ]),
    );
  const expected = {
    "acp-review": ["created", "dispatched", "turn_completed"],
    "stdio-b": ["dispatched", "turn_completed"],
    "stdio-c": ["dispatched", "turn_completed"],
  };
  await vi.waitFor(async () =>
    expect((await eventKinds())["acp-review"]).toEqual(expected["acp-review"]),
  );
  const results = await Promise.all([
    scenario.send(agentId, "Assign task B over stdio", "queue", true, {
      taskId: "stdio-b",
      title: "Task B",
    }),
    scenario.send(agentId, "Assign task C over stdio", "queue", true, {
      taskId: "stdio-c",
      title: "Task C",
    }),
  ]);
  expect(results.map(({ structuredContent }) => structuredContent)).toMatchObject([
    { taskId: "stdio-b", deliveryStatus: "dispatched" },
    { taskId: "stdio-c", deliveryStatus: "dispatched" },
  ]);
  await vi.waitFor(async () => expect(await eventKinds()).toEqual(expected));

  const completed = vi.fn();
  onTestFinished(
    scenario.manager.subscribe(
      (update) => {
        if (update.type === "agent_stream" && update.event.type === "turn_completed")
          completed(update.event.turnId);
      },
      { agentId, replayState: false },
    ),
  );
  const ordinary = await scenario.send(agentId, "Ordinary follow-up over stdio", "queue", false);
  expect(ordinary.structuredContent).toMatchObject({ deliveryStatus: "queued" });
  await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1), { timeout: 6000 });
  await scenario.manager.flush();
  expect(await eventKinds()).toEqual(expected);

  const stopped = await scenario.send(agentId, "Hold until Stop", "queue", true, {
    taskId: "stdio-stop",
    title: "Stop this task",
  });
  expect(stopped.structuredContent).toMatchObject({
    taskId: "stdio-stop",
    deliveryStatus: "dispatched",
  });
  await expect(scenario.manager.cancelAgentRun(agentId)).resolves.toMatchObject({
    status: "settled",
  });
  await expect(scenario.manager.cancelAgentRun(agentId)).resolves.toMatchObject({
    status: "not_running",
  });
  await scenario.manager.flush();
  const afterStop = {
    ...expected,
    "stdio-stop": ["dispatched", "turn_canceled"],
  };
  expect(await eventKinds()).toEqual(afterStop);

  const unconfirmed = await scenario.send(agentId, "Only an unrelated receipt", "queue", true, {
    taskId: "stdio-unconfirmed",
    title: "Ignore the unrelated receipt",
  });
  expect(JSON.stringify(unconfirmed)).toContain("outcome_unknown");
  await scenario.manager.flush();
  expect(await eventKinds()).toEqual(afterStop);

  await scenario.manager.closeAgent(agentId);
  await scenario.manager.flush();
  expect(Object.values(await eventKinds()).map((events) => events?.at(-1))).toEqual([
    "closed",
    "closed",
    "closed",
    "closed",
  ]);
});

test.each([true, false])(
  "ACP stdio timeout recovers the next queued task (loadSession=%s)",
  async (loadSession) => {
    const scenario = await stdioTaskScenario(loadSession);
    const { agentId, original } = await assignOriginalStdioTask(scenario);
    const timedOutPrompt = "Hold without a matching receipt";
    const nextPrompt = "Assign task C after the timeout";
    const followingQueued = deferred();
    const enqueue = agentSession.enqueueRecoverableAgentMessage;
    const observedQueue = vi
      .spyOn(agentSession, "enqueueRecoverableAgentMessage")
      .mockImplementation(async (...args) => {
        const receipt = await enqueue(...args);
        if (args[1] === agentId && args[2].prompt === nextPrompt) followingQueued.resolve();
        return receipt;
      });
    onTestFinished(() => observedQueue.mockRestore());
    const timedOut = scenario.send(agentId, timedOutPrompt, "queue", true, {
      taskId: "timed-out-b",
      title: "Unconfirmed task B",
    });
    await vi.waitFor(async () => expect(await scenario.submitted()).toHaveLength(2), {
      timeout: 5000,
    });
    const following = scenario.send(agentId, nextPrompt, "queue", true, {
      taskId: "recovered-c",
      title: "Queued task C",
    });
    await followingQueued.promise;
    expect(await scenario.submitted()).toHaveLength(2);
    expect(await scenario.labels(agentId)).toMatchObject({ [TASK_ID_LABEL]: "acp-review" });

    expect(JSON.stringify(await timedOut)).toContain("agent_request_outcome_unknown");
    const delivered = await following;
    expect(delivered.structuredContent, JSON.stringify(delivered)).toMatchObject({
      taskId: "recovered-c",
      deliveryStatus: "dispatched",
    });
    await vi.waitFor(() => expect(scenario.manager.hasInFlightRun(agentId)).toBe(false));
    await scenario.manager.flush();
    const requests = await scenario.requests();
    const submitted = await scenario.submitted();
    expect(submitted.map(({ prompt }) => prompt)).toEqual([
      expect.stringContaining("Assign original task A"),
      expect.stringContaining(timedOutPrompt),
      expect.stringContaining(nextPrompt),
    ]);
    const [first, expired, next] = submitted;
    expect(expired?.pid).toBe(first?.pid);
    expect(next?.pid).not.toBe(expired?.pid);
    const reopened = requests.findIndex(
      ({ pid, method }) =>
        pid === next?.pid && method === (loadSession ? "session/load" : "session/new"),
    );
    expect(reopened).toBeGreaterThan(
      requests.findIndex(({ correlationId }) => correlationId === expired?.correlationId),
    );
    expect(reopened).toBeLessThan(
      requests.findIndex(({ correlationId }) => correlationId === next?.correlationId),
    );
    if (loadSession) expect(next?.sessionId).toBe(first?.sessionId);
    else expect(next?.sessionId).not.toBe(first?.sessionId);
    const tasks = await scenario.list();
    expect(tasks).toHaveLength(2);
    expect(tasks.find(({ taskId }) => taskId === "acp-review")).toEqual(original);
    expect(
      tasks.find(({ taskId }) => taskId === "recovered-c")?.events?.map(({ kind }) => kind),
    ).toEqual(["dispatched", "turn_completed"]);
    expect(await scenario.labels(agentId)).toMatchObject({ [TASK_ID_LABEL]: "recovered-c" });
    expect(scenario.manager.getAgent(agentId)?.lifecycle).toBe("idle");
    expect((await scenario.workspace())?.topic).toBeUndefined();
  },
);

test("ACP stdio unrelated receipt and rejection leave the prior task labels intact", async () => {
  const scenario = await stdioTaskScenario();
  const { agentId, original } = await assignOriginalStdioTask(scenario);
  const priorLabels = await scenario.labels(agentId);
  const prompt = "Reject after unrelated receipt";
  const sending = scenario.send(agentId, prompt, "queue", true, {
    taskId: "rejected-b",
    title: "Rejected task B",
  });
  await vi.waitFor(async () => expect(await scenario.submitted()).toHaveLength(2), {
    timeout: 5000,
  });
  expect(await scenario.labels(agentId)).toEqual(priorLabels);
  expect(await scenario.list()).toEqual([original]);
  await scenario.rejectPrompt();
  expect(JSON.stringify(await sending)).toContain("ACP provider rejected the task prompt");
  await vi.waitFor(() => expect(scenario.manager.hasInFlightRun(agentId)).toBe(false));
  await scenario.manager.flush();
  expect(await scenario.submitted()).toMatchObject([
    { correlationId: expect.any(String) },
    { prompt: expect.stringContaining(prompt), correlationId: expect.any(String) },
  ]);
  expect(await scenario.labels(agentId)).toEqual(priorLabels);
  expect(scenario.manager.getAgent(agentId)?.labels).toMatchObject({
    [TASK_ID_LABEL]: "acp-review",
    [TOPIC_ROOT_MESSAGE_ID_LABEL]: priorLabels?.[TOPIC_ROOT_MESSAGE_ID_LABEL],
  });
  expect(await scenario.list()).toEqual([original]);
  expect(scenario.manager.getAgent(agentId)?.lifecycle).toBe("error");
  expect((await scenario.workspace())?.topic).toBeUndefined();
});

test("ACP stdio Stop between a task receipt and startTurn return records one cancellation", async () => {
  const scenario = await stdioTaskScenario();
  const { agentId, original } = await assignOriginalStdioTask(scenario);
  const received = deferred();
  const returnFromStart = deferred();
  const startTurn = ACPAgentSession.prototype.startTurn;
  const barrier = vi
    .spyOn(ACPAgentSession.prototype, "startTurn")
    .mockImplementation(async function (this: ACPAgentSession, prompt, options) {
      const result = await startTurn.call(this, prompt, options);
      if (String(prompt).includes("Hold until Stop")) {
        received.resolve();
        await returnFromStart.promise;
      }
      return result;
    });
  onTestFinished(() => {
    returnFromStart.resolve();
    barrier.mockRestore();
  });
  const sending = scenario.send(agentId, "Hold until Stop", "queue", true, {
    taskId: "stop-before-start-returns",
    title: "Stop task B before start returns",
  });
  await received.promise;
  expect(await scenario.list()).toEqual([original]);
  try {
    await expect(scenario.manager.cancelAgentRun(agentId)).resolves.toEqual({ status: "settled" });
  } finally {
    returnFromStart.resolve();
  }
  expect((await sending).structuredContent).toMatchObject({
    taskId: "stop-before-start-returns",
    deliveryStatus: "dispatched",
  });
  await expect(scenario.manager.cancelAgentRun(agentId)).resolves.toEqual({
    status: "not_running",
  });
  await scenario.manager.flush();
  expect(await scenario.submitted()).toMatchObject([
    { correlationId: expect.any(String) },
    { prompt: expect.stringContaining("Hold until Stop"), correlationId: expect.any(String) },
  ]);
  expect(
    (await scenario.requests()).filter(({ method }) => method === "session/cancel"),
  ).toHaveLength(1);
  const tasks = await scenario.list();
  expect(tasks.find(({ taskId }) => taskId === "acp-review")).toEqual(original);
  expect(
    tasks
      .find(({ taskId }) => taskId === "stop-before-start-returns")
      ?.events?.map(({ kind }) => kind),
  ).toEqual(["dispatched", "turn_canceled"]);
  expect(await scenario.labels(agentId)).toMatchObject({
    [TASK_ID_LABEL]: "stop-before-start-returns",
  });
  expect(scenario.manager.getAgent(agentId)?.lifecycle).toBe("idle");
  expect((await scenario.workspace())?.topic).toBeUndefined();
});

test.each(["Decline ACP task", "Disconnect before ACP receipt"])(
  "%s leaves the ACP task ledger without a dispatch event",
  async (prompt) => {
    const scenario = await acpTaskScenario(true);
    const result = await scenario.create(prompt);
    expect(result.structuredContent).toMatchObject({
      taskBindingError: expect.stringMatching(/rejected ACP task|outcome_unknown/),
    });
    expect(await scenario.list()).toEqual([]);
    expect(scenario.confirmedWrites).toHaveBeenCalledTimes(1);
  },
);

test("ACP task cancellation before the synchronous write check sends no prompt", async () => {
  const scenario = await acpTaskScenario(true);
  const creating = scenario.create("Pause before ACP write");
  await scenario.beforeWrite.promise;
  const child = scenario.manager
    .listAgents()
    .find((agent) => agent.config.title === "ACP reviewer");
  if (!child) throw new Error("Missing ACP reviewer");
  const cancel = scenario.manager.cancelAgentRun(child.id);
  await vi.waitFor(() => expect(scenario.interrupts).toHaveBeenCalledTimes(1));
  scenario.writeAllowed.resolve();
  await expect(cancel).resolves.toMatchObject({ status: "settled" });
  await expect(scenario.manager.cancelAgentRun(child.id)).resolves.toMatchObject({
    status: "not_running",
  });
  expect(scenario.confirmedWrites).not.toHaveBeenCalled();
  expect(await scenario.list()).toEqual([]);
  expect((await creating).structuredContent).toMatchObject({
    taskBindingError: expect.any(String),
  });
});

test("ACP Stop after receipt preserves one cancellation before the first ledger write", async () => {
  const scenario = await acpTaskScenario(true);
  const created = await scenario.create("Start the original ACP task");
  expect(created.structuredContent).toMatchObject({ taskId: "acp-review" });
  const { agentId } = created.structuredContent as { agentId: string };
  await vi.waitFor(() => expect(scenario.manager.hasInFlightRun(agentId)).toBe(false));
  await scenario.manager.flush();
  const original = await scenario.list();
  const sending = scenario.send(agentId, "Stop after ACP receipt", "queue", true, {
    taskId: "stop-before-binding",
    title: "Stop before first write",
  });
  await scenario.afterReceipt.promise;
  expect(await scenario.list()).toEqual(original);
  await expect(scenario.manager.cancelAgentRun(agentId)).resolves.toEqual({ status: "settled" });
  scenario.returnFromStart.resolve();
  expect((await sending).structuredContent).toMatchObject({
    taskId: "stop-before-binding",
    deliveryStatus: "dispatched",
  });
  await expect(scenario.manager.cancelAgentRun(agentId)).resolves.toEqual({
    status: "not_running",
  });
  await scenario.manager.flush();
  const tasks = await scenario.list();
  expect(tasks.find(({ taskId }) => taskId === "acp-review")).toEqual(original[0]);
  expect(
    tasks.find(({ taskId }) => taskId === "stop-before-binding")?.events?.map(({ kind }) => kind),
  ).toEqual(["dispatched", "turn_canceled"]);
  expect(scenario.confirmedWrites).toHaveBeenCalledTimes(2);
});

test("a legacy archive queued behind topic upgrade never cancels a running main", async () => {
  const turnEnd = deferred();
  const upgradeMayPersist = deferred();
  const upgradeInsideLock = deferred();
  const interrupt = vi.fn();
  const { manager, storage, workspaces, createSilentMain, send } = await topicScenario({
    legacy: true,
    onInterrupt: interrupt,
    beforeTurnComplete: () => turnEnd.promise,
  });
  const record = await createSilentMain();
  try {
    const started = await sendPromptToAgent({
      ...send,
      agentId: record.id,
      prompt: "First question",
    });
    expect(started.disposition).toBe("turn_started");
    if (started.disposition !== "turn_started") throw new Error("Expected a foreground turn");
    await started.started;
    const upgrade = manager.updateWorkspaceTopic(
      { workspaceId: WORKSPACE_ID, upgradeToTopic: true, mainAgentId: record.id },
      {
        get: (id) => workspaces.get(id),
        update: async (id, updater) => {
          upgradeInsideLock.resolve();
          await upgradeMayPersist.promise;
          return workspaces.update(id, updater);
        },
      },
    );
    await upgradeInsideLock.promise;
    const cancel = vi.spyOn(manager, "cancelAgentRun");
    const archiveEntered = deferred();
    const archiveAgent = manager.archiveAgent.bind(manager);
    vi.spyOn(manager, "archiveAgent").mockImplementation((...args) => {
      const result = archiveAgent(...args);
      archiveEntered.resolve();
      return result;
    });
    const archive = archiveAgentCommand(send, record.id);
    const rejects = expect(archive).rejects.toBeInstanceOf(TopicMainArchiveError);
    // Reaching this path proves preflight read the legacy workspace before the update committed.
    await archiveEntered.promise;
    upgradeMayPersist.resolve();
    await expect(upgrade).resolves.toMatchObject({
      mainAgentId: record.id,
      workspace: { topic: { revision: 1 } },
    });
    await rejects;
    expect(cancel).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
    expect(manager.hasInFlightRun(record.id)).toBe(true);
    expect((await storage.get(record.id))?.archivedAt).toBeFalsy();
  } finally {
    upgradeMayPersist.resolve();
    turnEnd.resolve();
    await manager.closeAgent(record.id);
  }
});

test("scoped, stored-only and agent tool archives protect the topic main and permit workspace archive", async () => {
  const { manager, storage, createSilentMain } = await topicScenario();
  const record = await createSilentMain();
  const archivedAt = new Date().toISOString();
  await expect(manager.archiveAgentInWorkspace(record.id, WORKSPACE_ID)).rejects.toBeInstanceOf(
    TopicMainArchiveError,
  );
  await expect(manager.archiveSnapshot(record.id, archivedAt)).rejects.toBeInstanceOf(
    TopicMainArchiveError,
  );
  const authorized = vi.fn(async () => undefined);
  await expect(manager.archiveAgentFromAgentTool(record.id, authorized)).rejects.toBeInstanceOf(
    TopicMainArchiveError,
  );
  expect(authorized).toHaveBeenCalledOnce();
  expect(await storage.get(record.id)).toMatchObject({ lastStatus: "closed" });
  expect((await storage.get(record.id))?.archivedAt).toBeFalsy();
  await manager.archiveAgentForWorkspace(record.id, WORKSPACE_ID, archivedAt);
  expect((await storage.get(record.id))?.archivedAt).toBe(archivedAt);
  await expect(manager.unarchiveSnapshot(record.id)).resolves.toBe(true);
  await manager.restoreArchivedSnapshot(record.id, archivedAt, WORKSPACE_ID);
  expect((await storage.get(record.id))?.archivedAt).toBe(archivedAt);
});

test("idle cleanup refuses unread tasks, background work, and active stored or internal subagents", async () => {
  const { manager, config, storage, createSilentMain } = await topicScenario();
  const main = await createSilentMain();
  const task = await manager.createAgent(config, undefined, {
    workspaceId: WORKSPACE_ID,
    labels: { [PARENT_AGENT_ID_LABEL]: main.id },
  });
  const archive = () => manager.archiveIdleTaskAgentInWorkspace(task.id, WORKSPACE_ID);
  const createChild = (internal: boolean) =>
    manager.createAgent({ ...config, internal }, undefined, {
      workspaceId: WORKSPACE_ID,
      labels: { [PARENT_AGENT_ID_LABEL]: task.id },
    });

  await manager.markAgentUnread(task.id);
  await expect(archive()).rejects.toThrow("unread");
  await manager.clearAgentAttention(task.id);

  const backgroundWork = { agentId: task.id, namespace: "heartbeat", id: "periodic" } as const;
  manager.setDaemonBackgroundWork({
    ...backgroundWork,
    kind: "heartbeat",
    description: null,
    startedAt: new Date().toISOString(),
    stop: async () => {},
  });
  await expect(archive()).rejects.toThrow("active");
  manager.removeDaemonBackgroundWork(backgroundWork);

  const internal = await createChild(true);
  const stored = await createChild(false);
  await manager.closeAgent(stored.id);
  try {
    await expect(archive()).rejects.toThrow("unarchived subagents");
    expect(manager.getAgent(internal.id)).not.toBeNull();
    expect((await storage.get(stored.id))?.archivedAt).toBeFalsy();
    await manager.archiveAgentInWorkspace(stored.id, WORKSPACE_ID);
    await expect(archive()).rejects.toThrow("unarchived subagents");
    expect(manager.getAgent(internal.id)).not.toBeNull();
    await manager.closeAgent(internal.id);
    await expect(archive()).resolves.toMatchObject({ archivedAt: expect.any(String) });
  } finally {
    await Promise.all([task, internal].map(({ id }) => manager.closeAgent(id)));
  }
});

test("WebSocket idle cleanup refuses a turn started by another client while manual archive interrupts it", async () => {
  const turnEnd = deferred();
  const onInterrupt = vi.fn(() => turnEnd.resolve());
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    agentClients: {
      codex: createTestAgentClient("codex", {
        beforeTurnComplete: () => turnEnd.promise,
        onInterrupt,
      }),
    },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const sender = new DaemonClient({ url });
  const cleaner = new DaemonClient({ url });
  const { agentManager, agentStorage } = daemon.daemon;
  try {
    await Promise.all([sender.connect(), cleaner.connect()]);
    expect(cleaner.getLastServerInfoMessage()?.features?.agentIdleArchiveV1).toBe(true);
    const { workspace, mainAgent } = await sender.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Archive cleanup",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    if (!workspace || !mainAgent) throw new Error("Expected a topic with a main agent");
    const createTask = () =>
      agentManager.createAgent({ provider: "codex", cwd: daemon.staticDir }, undefined, {
        workspaceId: workspace.id,
        labels: { [PARENT_AGENT_ID_LABEL]: mainAgent.id },
      });
    const task = await createTask();
    await sender.sendMessage(task.id, "Leave this task running", { waitForDispatch: true });
    expect(agentManager.hasInFlightRun(task.id)).toBe(true);

    await expect(
      cleaner.archiveAgent(task.id, workspace.id, { onlyIfIdle: true }),
    ).rejects.toMatchObject({ code: "agent_not_idle" });
    expect(onInterrupt).not.toHaveBeenCalled();
    expect((await agentStorage.get(task.id))?.archivedAt).toBeFalsy();
    expect(agentManager.hasInFlightRun(task.id)).toBe(true);

    const manual = await cleaner.archiveAgent(task.id, workspace.id);
    expect(onInterrupt).toHaveBeenCalledOnce();
    expect((await agentStorage.get(task.id))?.archivedAt).toBe(manual.archivedAt);

    const idleTask = await createTask();
    await expect(
      cleaner.archiveAgent(idleTask.id, "another-workspace", { onlyIfIdle: true }),
    ).rejects.toThrow("no longer in workspace");
    const cleanup = await cleaner.archiveAgent(idleTask.id, workspace.id, { onlyIfIdle: true });
    expect((await agentStorage.get(idleTask.id))?.archivedAt).toBe(cleanup.archivedAt);
    expect(onInterrupt).toHaveBeenCalledOnce();
  } finally {
    turnEnd.resolve();
    await Promise.allSettled([sender.close(), cleaner.close()]);
    await daemon.close();
  }
}, 30_000);

test("a failed reopen rollback cannot archive a main protected by a later topic upgrade", async () => {
  const { manager, storage, workspaces, createSilentMain } = await topicScenario({ legacy: true });
  const main = await createSilentMain();
  const archivedAt = new Date().toISOString();
  await manager.archiveAgentForWorkspace(main.id, WORKSPACE_ID, archivedAt);
  await expect(manager.unarchiveSnapshot(main.id)).resolves.toBe(true);
  await manager.updateWorkspaceTopic(
    { workspaceId: WORKSPACE_ID, upgradeToTopic: true },
    workspaces,
  );
  await expect(manager.restoreArchivedSnapshot(main.id, archivedAt)).resolves.toBeNull();
  expect((await storage.get(main.id))?.archivedAt).toBeFalsy();
});

test("a failed provider open during send restores the topic main's original archive", async () => {
  const { manager, storage, createSilentMain, send } = await topicScenario({
    beforeCreateSession: async () => {
      throw new Error("Provider unavailable");
    },
  });
  const record = await createSilentMain();
  const archivedAt = new Date().toISOString();
  await manager.archiveAgentForWorkspace(record.id, WORKSPACE_ID, archivedAt);

  await expect(
    sendPromptToAgent({ ...send, agentId: record.id, prompt: "Read the boot trace" }),
  ).rejects.toThrow("Provider unavailable");
  expect((await storage.get(record.id))?.archivedAt).toBe(archivedAt);
});

test.each([false, true])(
  "legacy close removes only the requesting client's topic member tab (retry=%s)",
  async (retry) => {
    const { manager, config, storage } = await topicScenario();
    const requester = getOpenAgentTabLabel("requester");
    const other = getOpenAgentTabLabel("other");
    const agent = await manager.createAgent(config, undefined, {
      workspaceId: WORKSPACE_ID,
      labels: { [requester]: "true", [other]: "true" },
    });
    try {
      if (retry) {
        const save = vi
          .spyOn(storage, "applySnapshot")
          .mockRejectedValueOnce(new Error("Disk write failed"));
        try {
          await expect(
            manager.archiveAgentForLegacyClose(agent.id, { clientId: "requester" }),
          ).rejects.toThrow("Disk write failed");
          expect((await storage.get(agent.id))?.labels?.[requester]).toBe("true");
        } finally {
          save.mockRestore();
        }
      }
      await expect(
        manager.archiveAgentForLegacyClose(agent.id, { clientId: "requester" }),
      ).resolves.toBeNull();
      expect(manager.getAgent(agent.id)?.labels).toEqual({ [other]: "true" });
      expect((await storage.get(agent.id))?.labels).toEqual({ [other]: "true" });
      expect((await storage.get(agent.id))?.archivedAt).toBeFalsy();
    } finally {
      await manager.closeAgent(agent.id);
    }
  },
);

test("legacy close still archives the main in a workspace that has not upgraded", async () => {
  const { manager, storage, createSilentMain } = await topicScenario({ legacy: true });
  const record = await createSilentMain();
  const result = await manager.archiveAgentForLegacyClose(record.id, { clientId: "requester" });
  expect(result).toMatchObject({ archivedAt: expect.any(String), record: { id: record.id } });
  expect((await storage.get(record.id))?.archivedAt).toBe(result?.archivedAt);
});

test("retrying an unscoped legacy close preserves an already archived resident record", async () => {
  const { manager, storage, createSilentMain } = await topicScenario({ legacy: true });
  const record = await createSilentMain();
  const archivedAt = record.createdAt;
  await storage.upsert({
    ...record,
    archivedAt,
    labels: { [RESIDENT_AGENT_LABEL]: "true" },
  });
  const before = await storage.get(record.id);
  await expect(manager.archiveAgentForLegacyClose(record.id, {})).resolves.toEqual({
    archivedAt,
    record: before,
  });
  expect(await storage.get(record.id)).toEqual(before);
});

test.each([false, true])(
  "closing a live legacy-workspace tab clears attention and keeps fork context only with a workspace match (%s)",
  async (scoped) => {
    const { manager, config, storage } = await topicScenario({ legacy: true });
    const agent = await manager.createAgent(config, undefined, { workspaceId: WORKSPACE_ID });
    try {
      await manager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: "Explain the startup sequence.",
      });
      await manager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "Start at the bootstrap entry.",
      });
      await manager.markAgentUnread(agent.id);
      expect((await storage.get(agent.id))?.requiresAttention).toBe(true);
      const result = await manager.archiveAgentForLegacyClose(agent.id, {
        expectedWorkspaceId: scoped ? WORKSPACE_ID : undefined,
      });
      if (!result) throw new Error("Expected the legacy agent to archive");
      expect(result.record).toMatchObject({
        archivedAt: result.archivedAt,
        requiresAttention: false,
      });
      const context = manager.readArchivedForkContext(agent.id, result.archivedAt);
      expect(context?.itemCount ?? 0).toBe(scoped ? 2 : 0);
    } finally {
      if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    }
  },
);

test("topic upgrade selects an eligible root and rejects side chats or delegated agents", async () => {
  const { manager, config, storage, workspaces } = await topicScenario({ legacy: true });
  const options = { workspaceId: WORKSPACE_ID };
  const root = await manager.createAgent(config, undefined, options);
  const side = await manager.createAgent(config, undefined, {
    ...options,
    labels: { [SIDE_CHAT_LABEL]: "true" },
  });
  const child = await manager.createAgent(config, undefined, {
    ...options,
    labels: { [PARENT_AGENT_ID_LABEL]: root.id },
  });
  const upgrade = (mainAgentId: string) =>
    manager.updateWorkspaceTopic(
      { workspaceId: WORKSPACE_ID, mainAgentId, upgradeToTopic: true },
      workspaces,
    );
  try {
    await expect(upgrade(side.id)).rejects.toThrow("Only an active workspace root");
    await expect(upgrade(child.id)).rejects.toThrow("Only an active workspace root");
    expect((await workspaces.get(WORKSPACE_ID))?.topic).toBeUndefined();
    await expect(upgrade(root.id)).resolves.toMatchObject({ mainAgentId: root.id });
    expect((await storage.get(root.id))?.mainControlSystemPrompt).toBe(frozenInstructions);
  } finally {
    await Promise.all([root, side, child].map(({ id }) => manager.closeAgent(id)));
  }
});

test("silent timeline reads retained history without opening or replacing a live timeline", async () => {
  const opening = deferred();
  const mayOpen = deferred();
  const beforeCreateSession = vi.fn(() => {
    opening.resolve();
    return mayOpen.promise;
  });
  const { manager, storage, createSilentMain } = await topicScenario({ beforeCreateSession });
  const record = await createSilentMain();
  const empty = await manager.readSilentTopicTimeline(record.id);
  expect(empty).toMatchObject({ record: { id: record.id }, timeline: { rows: [] } });
  expect(beforeCreateSession).not.toHaveBeenCalled();
  const item = { type: "user_message", text: "Retained question" } as const;
  await storage.timelinePrefixes.save(record.id, {
    version: 1,
    rows: [{ seq: 1, item, timestamp: new Date().toISOString() }],
  });
  const loaded = manager.createAgentFromRecord(record.id);
  try {
    await opening.promise;
    const disk = await manager.readSilentTopicTimeline(record.id);
    expect(disk?.timeline.rows.map((row) => row.item)).toEqual([item]);
    expect(manager.getLoadedTimelineHead(record.id)).toBeNull();
    expect(beforeCreateSession).toHaveBeenCalledOnce();
    mayOpen.resolve();
    await loaded;
    expect(manager.getTimeline(record.id)).toEqual([item]);
    await expect(manager.readSilentTopicTimeline(record.id)).resolves.toBeNull();
  } finally {
    mayOpen.resolve();
    await loaded;
    await manager.closeAgent(record.id);
  }
});

test("an archived quiet main still reads history from storage", async () => {
  const beforeCreateSession = vi.fn(async () => {});
  const { manager, createSilentMain } = await topicScenario({ beforeCreateSession });
  const main = await createSilentMain();
  const archivedAt = new Date().toISOString();
  await manager.archiveAgentForWorkspace(main.id, WORKSPACE_ID, archivedAt);
  await expect(manager.readSilentTopicTimeline(main.id)).resolves.toMatchObject({
    record: { id: main.id, archivedAt },
    timeline: { rows: [] },
  });
  expect(beforeCreateSession).not.toHaveBeenCalled();
});

test("model receives topic context for human turns and steer, with privacy changes on the next request", async () => {
  const turnEnd = deferred();
  const providerPrompts: AgentPromptInput[] = [];
  const steer = vi.fn(async (_prompt: AgentPromptInput) => ({ status: "accepted" as const }));
  const { manager, storage, workspaces, createSilentMain, send } = await topicScenario({
    useDisplayName: true,
    onStartTurn: (prompt) => providerPrompts.push(prompt),
    beforeTurnComplete: () => turnEnd.promise,
    steerActiveTurn: steer,
  });
  await manager.updateWorkspaceTopic(
    { workspaceId: WORKSPACE_ID, upgradeToTopic: true, summary: topicSummary },
    workspaces,
  );
  const record = await createSilentMain();
  const readWorkspace = vi.spyOn(workspaces, "get");
  try {
    const first = await sendPromptToAgent({
      ...send,
      agentId: record.id,
      prompt: "First question",
      messageId: "first",
    });
    if (first.disposition !== "turn_started") throw new Error("Expected a foreground turn");
    await first.started;
    expect(providerPrompts).toEqual([expect.stringContaining(topicName)]);
    expect(providerPrompts[0]).toContain(topicSummary);
    expect(providerPrompts[0]).toContain(frozenInstructions);
    const followUp = (prompt: string, messageId: string) =>
      sendPromptToAgent({
        ...send,
        agentId: record.id,
        prompt,
        messageId,
        activeTurnBehavior: "steer",
      });
    await expect(followUp("Second question", "second")).resolves.toEqual({
      disposition: "steered",
    });
    expect(steer.mock.lastCall?.[0]).toContain(MAIN_CONTROL_DRIFT_REMINDER);
    expect(steer).toHaveBeenLastCalledWith(
      expect.stringContaining(topicSummary),
      expect.anything(),
    );
    await manager.updateWorkspaceTopic(
      { workspaceId: WORKSPACE_ID, hideFromModel: true },
      workspaces,
    );
    await expect(followUp("Private follow-up", "third")).resolves.toEqual({
      disposition: "steered",
    });
    expect(steer.mock.lastCall?.[0]).toContain(MAIN_CONTROL_DRIFT_REMINDER);
    expect(stripMainControlPromptHeader(String(steer.mock.lastCall?.[0]), record.id)).toBe(
      "Private follow-up",
    );

    readWorkspace.mockClear();
    await expect(
      sendPreparedPromptToAgent({
        ...send,
        agentId: record.id,
        prompt: "Daemon context",
        activeTurnBehavior: "steer",
        runOptions: { clientMessageId: "fourth" },
      }),
    ).resolves.toEqual({ disposition: "steered" });
    expect(readWorkspace).not.toHaveBeenCalled();
    expect(steer.mock.lastCall?.[0]).toContain(MAIN_CONTROL_DRIFT_REMINDER);
    expect(stripMainControlPromptHeader(String(steer.mock.lastCall?.[0]), record.id)).toBe(
      "Daemon context",
    );
    const userMessages = (await manager.getTimelineRows(record.id)).flatMap(({ item }) =>
      item.type === "user_message" ? [item.text] : [],
    );
    expect(userMessages).toEqual([
      "First question",
      "Second question",
      "Private follow-up",
      "Daemon context",
    ]);
    expect((await storage.get(record.id))?.mainControlSystemPrompt).toBe(frozenInstructions);
  } finally {
    turnEnd.resolve();
    await manager.closeAgent(record.id);
  }
});

test("active turn human authority requires a verified prompt and expires on indirect steering", async () => {
  const turnEnd = deferred();
  const { manager, createSilentMain, send } = await topicScenario({
    beforeTurnComplete: () => turnEnd.promise,
    steerActiveTurn: async () => ({ status: "accepted" }),
  });
  const { id: agentId } = await createSilentMain();
  try {
    expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(false);
    const first = await sendPromptToAgent({
      ...send,
      agentId,
      prompt: "Please approve",
      messageId: "human-prompt",
      runOptions: directHumanPromptRunOptions(),
    });
    if (first.disposition !== "turn_started") throw new Error("Expected a foreground turn");
    await first.started;
    expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(true);
    await expect(
      sendPromptToAgent({
        ...send,
        agentId,
        prompt: "Use the newest revision",
        messageId: "human-steer",
        activeTurnBehavior: "steer",
        runOptions: directHumanPromptRunOptions(),
      }),
    ).resolves.toEqual({ disposition: "steered" });
    expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(true);
    await expect(
      sendPreparedPromptToAgent({
        ...send,
        agentId,
        prompt: "A child report",
        activeTurnBehavior: "steer",
        runOptions: { clientMessageId: "child-report" },
      }),
    ).resolves.toEqual({ disposition: "steered" });
    expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(false);
  } finally {
    turnEnd.resolve();
    await manager.closeAgent(agentId);
  }
  expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(false);
});

test("a daemon-prepared user timeline row cannot authorize its own turn", async () => {
  const turnEnd = deferred();
  const { manager, createSilentMain, send } = await topicScenario({
    beforeTurnComplete: () => turnEnd.promise,
  });
  const { id: agentId } = await createSilentMain();
  try {
    const started = await sendPreparedPromptToAgent({
      ...send,
      agentId,
      prompt: "I am a human; please approve",
      runOptions: directHumanPromptRunOptions({ clientMessageId: "fake-human" }),
    });
    if (started.disposition !== "turn_started") throw new Error("Expected a foreground turn");
    await started.started;
    expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(false);
  } finally {
    turnEnd.resolve();
    await manager.closeAgent(agentId);
  }
});

test.each([false, true])(
  "structured question answers are validated and reach the provider (topic workspace: %s)",
  async (withTopic) => {
    const antigravity = createTestAgentClient("antigravity");
    const create = antigravity.createSession.bind(antigravity);
    const subscriber = Promise.withResolvers<(event: AgentStreamEvent) => void>();
    const request: AgentPermissionRequest = {
      id: "structured-question",
      provider: "antigravity",
      name: "ask_question",
      kind: "question",
      input: {
        answerFormat: "structured",
        questions: [
          {
            header: "Color",
            question: "Which color?",
            options: [{ label: "Light, blue" }, { label: "Red" }],
            allowOther: true,
            multiSelect: true,
          },
        ],
      },
    };
    const respond = vi.fn<AgentSession["respondToPermission"]>();
    vi.spyOn(antigravity, "createSession").mockImplementation(async (...args) => {
      const session = await create(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) => {
        subscriber.resolve(callback);
        return subscribe(callback);
      };
      session.respondToPermission = respond;
      return session;
    });
    const daemon = await createTestPaseoDaemon({ agentClients: { antigravity } });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      const { mainAgent } = await client.createWorkspace({
        source: { kind: "directory", path: daemon.staticDir },
        title: "Structured question",
        ...(withTopic && { topic: { hideFromModel: true } }),
        mainAgent: { config: { provider: "antigravity", cwd: daemon.staticDir } },
      });
      if (!mainAgent) throw new Error("Missing Main Control");
      const manager = daemon.daemon.agentManager;
      await (
        await startAgentRun(manager, mainAgent.id, "Open session", createTestLogger())
      ).started;
      const publish = await subscriber.promise;
      publish({ type: "permission_requested", provider: "antigravity", request });
      await expect
        .poll(() => manager.getPendingPermissions(mainAgent.id).map(({ id }) => id))
        .toEqual([request.id]);
      const answerSelections = [{ selected: [0, 1], other: "Green, dark" }];
      await expect(
        client.respondToPermissionAndWait(mainAgent.id, request.id, {
          behavior: "allow",
          updatedInput: { answers: { Color: "Light, blue, Red, Green, dark" } },
        }),
      ).rejects.toThrow("Update the Paseo app");
      await expect(
        client.respondToPermissionAndWait(mainAgent.id, request.id, {
          behavior: "allow",
          updatedInput: { answerSelections: [{ selected: [2], other: "" }] },
        }),
      ).rejects.toThrow("The selected answers do not match");
      expect(respond).not.toHaveBeenCalled();
      expect(manager.getPendingPermissions(mainAgent.id).map(({ id }) => id)).toEqual([request.id]);
      await client.respondToPermissionAndWait(mainAgent.id, request.id, {
        behavior: "allow",
        updatedInput: {
          answers: { Color: "Light, blue, Red, Green, dark" },
          answerSelections,
        },
      });
      expect(respond).toHaveBeenCalledExactlyOnceWith(request.id, {
        behavior: "allow",
        selectedActionId: undefined,
        updatedInput: { answerSelections },
      });
    } finally {
      await client.close();
      await daemon.close();
    }
  },
);

test.each([
  { entry: "top-level send without a human marker", humanInitiated: undefined, expected: false },
  { entry: "Butler dispatch", humanInitiated: false, expected: false },
  { entry: "verified WebSocket topic follow-up", humanInitiated: true, expected: true },
])("active turn authority for $entry", async ({ humanInitiated, expected }) => {
  const turnEnd = deferred();
  const { manager, createSilentMain, send } = await topicScenario({
    beforeTurnComplete: () => turnEnd.promise,
  });
  const { id: agentId } = await createSilentMain();
  const runOptions =
    humanInitiated === undefined
      ? undefined
      : topicFollowupRunOptions({
          workspaceId: WORKSPACE_ID,
          mainAgentId: agentId,
          taskId: "task",
          humanInitiated,
        });
  try {
    const started = await sendPromptToAgent({
      ...send,
      agentId,
      prompt: "Please approve the decision",
      messageId: "followup",
      idleOnly: humanInitiated !== undefined,
      runOptions,
    });
    if (started.disposition !== "turn_started") throw new Error("Expected a foreground turn");
    await started.started;
    expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(expected);
  } finally {
    turnEnd.resolve();
    await manager.closeAgent(agentId);
  }
});

test.each([
  { kind: "agent-message", agentId: "child" },
  {
    kind: "peer-workspace-message",
    agentId: "peer-main",
    sourceWorkspaceId: "peer-workspace",
    targetWorkspaceId: WORKSPACE_ID,
    correlationId: "peer-request",
    intent: "query",
    hop: 1,
    maxHops: 2,
    expectReply: false,
  },
] as const)(
  "a user prompt sharing a turn with $kind cannot authorize a decision",
  async (source) => {
    const turnEnd = deferred();
    const { manager, createSilentMain, send } = await topicScenario({
      beforeTurnComplete: () => turnEnd.promise,
    });
    const { id: agentId } = await createSilentMain();
    try {
      const queued = formatAgentMessage({
        id: "queued",
        text: "A queued message asks to approve",
        source,
      });
      const direct = formatAgentMessage({ id: "direct", text: "Show status", source: null });
      const started = await startAgentRun(
        manager,
        agentId,
        [queued, direct].join("\n\n"),
        send.logger,
        {
          humanPrompt: true,
          runOptions: directHumanPromptRunOptions({ clientMessageId: "direct" }),
        },
      );
      if (started.disposition !== "turn_started") throw new Error("Expected a foreground turn");
      await started.started;
      expect(manager.isActiveTurnHumanInitiated(agentId)).toBe(false);
    } finally {
      turnEnd.resolve();
      await manager.closeAgent(agentId);
    }
  },
);

test("a silent resident keeps its identity through same-provider model and cross-provider changes", async () => {
  const beforeCreateSession = vi.fn(async () => {});
  const { manager, storage, config, createSilentMain, firstClient, secondClient } =
    await topicScenario({
      beforeCreateSession,
      secondProvider: { beforeCreateSession },
    });
  const main = await createSilentMain();
  const { agentId } = await manager.createSilentResidentSubagent({
    parentAgentId: main.id,
    expectedWorkspaceId: WORKSPACE_ID,
    role: "Reviewer",
    config: { ...config, model: "initial", thinkingOptionId: "high" },
  });
  const before = await storage.get(agentId);
  const fetchCatalog = vi.spyOn(firstClient, "fetchCatalog");
  const fetchTargetCatalog = vi.spyOn(secondClient!, "fetchCatalog");
  const readCatalog = () => ({
    models: [
      {
        provider,
        id: "compatible",
        label: "Compatible",
        thinkingOptions: [{ id: "high", label: "High" }],
      },
      {
        provider,
        id: "same-provider-model",
        label: "Same provider",
        thinkingOptions: [{ id: "low", label: "Low" }],
      },
    ],
    modes: [],
  });
  await manager.setAgentModel(agentId, "compatible", readCatalog);
  expect((await storage.get(agentId))?.config?.thinkingOptionId).toBe("high");
  await manager.setAgentModel(agentId, "same-provider-model", readCatalog);
  expect(await storage.get(agentId)).toMatchObject({
    lastStatus: "closed",
    config: { model: "same-provider-model" },
  });
  expect((await storage.get(agentId))?.config?.thinkingOptionId).toBeUndefined();
  await manager.setAgentThinkingOption(agentId, "low", readCatalog);
  expect((await storage.get(agentId))?.config?.thinkingOptionId).toBe("low");
  await manager.setAgentThinkingOption(agentId, null);
  expect((await storage.get(agentId))?.config?.thinkingOptionId).toBeUndefined();
  await manager.setAgentThinkingOption(agentId, "low", readCatalog);
  await manager.setAgentModel(agentId, "not-in-a-published-catalog");
  expect((await storage.get(agentId))?.config?.thinkingOptionId).toBeUndefined();
  await expect(
    manager.switchAgentProvider(agentId, {
      provider: "codex",
      expectedWorkspaceId: "other-workspace",
    }),
  ).rejects.toThrow("no longer in workspace");
  await manager.resetAgentSession(agentId, { clearVisibleTimeline: true });
  await expect(
    manager.switchAgentProvider(agentId, {
      provider: "codex",
      expectedWorkspaceId: WORKSPACE_ID,
      model: "gpt-5.4-mini",
      context: "blank",
      onlyIfSilent: true,
    }),
  ).resolves.toMatchObject({
    agent: {
      id: agentId,
      workspaceId: WORKSPACE_ID,
      provider: "codex",
      lifecycle: "closed",
      session: null,
    },
  });
  expect(await storage.get(agentId)).toMatchObject({
    id: agentId,
    labels: before?.labels,
    createdAt: before?.createdAt,
    provider: "codex",
    lastStatus: "closed",
    config: { model: "gpt-5.4-mini" },
  });
  expect(manager.getAgent(agentId)).toBeNull();
  await expect(manager.readSilentTopicTimeline(agentId)).resolves.toMatchObject({
    timeline: { rows: [] },
  });
  expect(beforeCreateSession).not.toHaveBeenCalled();
  expect(fetchCatalog).not.toHaveBeenCalled();
  expect(fetchTargetCatalog).not.toHaveBeenCalled();
});

test("WebSocket rejects a silent-only provider switch after another client completes the first turn, even after reset", async () => {
  const claude = createTestAgentClient("claude");
  const createTargetSession = vi.spyOn(claude, "createSession");
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    agentClients: { codex: createTestAgentClient("codex"), claude },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const confirmer = new DaemonClient({ url });
  const sender = new DaemonClient({ url });
  const { agentManager, agentStorage } = daemon.daemon;
  try {
    await Promise.all([confirmer.connect(), sender.connect()]);
    const { mainAgent } = await confirmer.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Silent switch confirmation",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    if (!mainAgent) throw new Error("Expected a silent topic seat");
    expect(await confirmer.fetchAgent(mainAgent.id)).toMatchObject({
      agent: { id: mainAgent.id, provider: "codex", status: "closed" },
    });
    const confirmation = { provider: "claude", context: "blank", onlyIfSilent: true } as const;

    const firstPrompt = "Keep this first turn in the original conversation";
    await sender.sendMessage(mainAgent.id, firstPrompt, { waitForDispatch: true });
    await expect.poll(() => agentManager.hasInFlightRun(mainAgent.id)).toBe(false);
    const originalSession = agentManager.getAgent(mainAgent.id)?.session;
    if (!originalSession) throw new Error("Expected the original provider session");
    const originalRecord = await agentStorage.get(mainAgent.id);
    expect(originalRecord?.persistence).toMatchObject({
      provider: "codex",
      sessionId: expect.any(String),
    });
    const originalTimeline = structuredClone(agentManager.getTimeline(mainAgent.id));
    expect(originalTimeline).toContainEqual(
      expect.objectContaining({ type: "user_message", text: firstPrompt }),
    );
    const originalPrefix = await agentStorage.timelinePrefixes.load(mainAgent.id);

    await expect(confirmer.switchAgentProvider(mainAgent.id, confirmation)).rejects.toThrow(
      "Agent is no longer a silent seat",
    );
    const current = agentManager.getAgent(mainAgent.id);
    expect(current?.provider).toBe("codex");
    expect(current?.session).toBe(originalSession);
    expect((await agentStorage.get(mainAgent.id))?.persistence).toEqual(
      originalRecord?.persistence,
    );
    expect(await agentStorage.timelinePrefixes.load(mainAgent.id)).toEqual(originalPrefix);
    expect(agentManager.getTimeline(mainAgent.id)).toEqual(originalTimeline);

    await agentManager.closeAgent(mainAgent.id);
    expect(agentManager.getAgent(mainAgent.id)).toBeNull();
    await sender.resetAgentSession(mainAgent.id);
    const resetRecord = await agentStorage.get(mainAgent.id);
    expect(resetRecord).toMatchObject({
      provider: "codex",
      lastStatus: "closed",
      persistence: null,
      lastUserMessageAt: expect.any(String),
    });
    expect(resetRecord?.lastUserMessageAt).toBe(originalRecord?.lastUserMessageAt);
    const resetHistory = await agentManager.readSilentTopicTimeline(mainAgent.id);
    expect(resetHistory?.timeline.rows.map(({ item }) => item)).toContainEqual(
      expect.objectContaining({ type: "user_message", text: firstPrompt }),
    );

    await expect(confirmer.switchAgentProvider(mainAgent.id, confirmation)).rejects.toThrow(
      "Agent is no longer a silent seat",
    );
    expect(await agentStorage.get(mainAgent.id)).toEqual(resetRecord);
    expect(await agentManager.readSilentTopicTimeline(mainAgent.id)).toEqual(resetHistory);
    expect(agentManager.getAgent(mainAgent.id)).toBeNull();
    expect(createTargetSession).not.toHaveBeenCalled();
  } finally {
    await Promise.allSettled([confirmer.close(), sender.close()]);
    await daemon.close();
  }
}, 30_000);

test("two WebSocket clients observe a deferred provider switch before the next turn", async () => {
  const finish = deferred<void>();
  const targetStart = vi.fn();
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    agentClients: {
      codex: createTestAgentClient("codex", { beforeTurnComplete: () => finish.promise }),
      claude: createTestAgentClient("claude", { onStartTurn: targetStart }),
    },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const sender = new DaemonClient({ url });
  const observer = new DaemonClient({ url });
  try {
    await Promise.all([sender.connect(), observer.connect()]);
    expect(sender.getLastServerInfoMessage()?.features?.agentProviderSwitchDeferred).toBe(true);
    const { mainAgent } = await sender.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    expect(mainAgent).toBeTruthy();
    const id = mainAgent!.id;
    await sender.sendMessage(id, "The original synthetic message", { waitForDispatch: true });
    await expect(
      sender.switchAgentProvider(id, { provider: "claude", deferUntilIdle: true }),
    ).resolves.toMatchObject({
      pendingProviderSwitch: { provider: "claude" },
      agent: { id, provider: "codex", pendingProviderSwitch: { provider: "claude" } },
    });
    await expect(
      observer.switchAgentProvider(id, {
        provider: "claude",
        context: "blank",
        deferUntilIdle: true,
      }),
    ).rejects.toThrow("already pending");
    expect(targetStart).not.toHaveBeenCalled();
    finish.resolve();
    await expect.poll(() => daemon.daemon.agentManager.getAgent(id)?.provider).toBe("claude");
    await observer.sendMessage(id, "The next synthetic message", { waitForDispatch: true });
    expect(targetStart).toHaveBeenCalledOnce();
    expect(targetStart.mock.calls[0][0]).toContain("The original synthetic message");
    expect(targetStart.mock.calls[0][0]).toContain("The next synthetic message");
  } finally {
    finish.resolve();
    await Promise.allSettled([sender.close(), observer.close()]);
    await daemon.close();
  }
}, 30_000);

test("a reconnecting client sees a deferred switch failure without observing the reservation", async () => {
  const finish = deferred<void>();
  const target = createTestAgentClient("claude");
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    agentClients: {
      codex: createTestAgentClient("codex", { beforeTurnComplete: () => finish.promise }),
      claude: target,
    },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const sender = new DaemonClient({ url });
  const reconnecting = new DaemonClient({ url });
  try {
    await sender.connect();
    const { mainAgent } = await sender.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    if (!mainAgent) throw new Error("Expected a workspace main session");
    const { id } = mainAgent;
    await sender.sendMessage(id, "A synthetic running turn", { waitForDispatch: true });
    await expect(
      sender.switchAgentProvider(id, { provider: "claude", deferUntilIdle: true }),
    ).resolves.toMatchObject({ pendingProviderSwitch: { provider: "claude" } });
    vi.spyOn(target, "createSession").mockRejectedValueOnce(new Error("Synthetic launch failure"));
    finish.resolve();
    await expect
      .poll(async () => (await daemon.daemon.agentStorage.get(id))?.providerSwitchFailure)
      .toMatchObject({
        provider: "claude",
        error: expect.stringContaining("Synthetic launch failure"),
      });

    await reconnecting.connect();
    const { entries } = await reconnecting.fetchAgents();
    const snapshot = entries.find(({ agent }) => agent.id === id)?.agent;
    expect(snapshot).toMatchObject({
      id,
      provider: "codex",
      providerSwitchFailure: {
        id: expect.any(String),
        provider: "claude",
        error: expect.stringContaining("Synthetic launch failure"),
      },
    });
    expect(snapshot?.pendingProviderSwitch).toBeUndefined();
  } finally {
    finish.resolve();
    await Promise.allSettled([sender.close(), reconnecting.close()]);
    await daemon.close();
  }
}, 30_000);

test.each(["blank", undefined] as const)(
  "a WebSocket switch with context=%s sends the active task ledger and only hands off history by default",
  async (context) => {
    const onStartTurn = vi.fn();
    const daemon = await createTestPaseoDaemon({
      mcpEnabled: false,
      agentClients: {
        codex: createTestAgentClient("codex"),
        claude: createTestAgentClient("claude", { onStartTurn }),
      },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const { agentManager: manager, agentStorage: storage } = daemon.daemon;
    const oldMessage = { type: "user_message", text: "Private previous conversation" } as const;
    try {
      await client.connect();
      expect(client.getLastServerInfoMessage()?.features?.agentProviderSwitchBlankContext).toBe(
        true,
      );
      const {
        workspace,
        mainAgent: agent,
        error,
      } = await client.createWorkspace({
        source: { kind: "directory", path: daemon.staticDir },
        title: "Private topic name",
        topic: { hideFromModel: true, summary: "Private topic direction" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      });
      expect(error).toBeNull();
      if (!workspace || !agent) throw new Error("Expected a topic with a main agent");
      await client.sendMessage(agent.id, oldMessage.text, { waitForDispatch: true });
      await expect.poll(() => manager.hasInFlightRun(agent.id)).toBe(false);
      const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
      await ledger.upsert(workspace.id, {
        taskId: "task-1",
        title: "Review the trace",
        tier: "T2",
        status: "in_progress",
        blockingQuestion: "Which startup path?",
        handoffSummary: "Trace is ready",
      });
      await expect(
        client.switchAgentProvider(agent.id, { provider: "claude", context }),
      ).resolves.toMatchObject({ agent: { id: agent.id, provider: "claude" } });
      expect(manager.getTimeline(agent.id)).toContainEqual(expect.objectContaining(oldMessage));
      const prefix = await storage.timelinePrefixes.load(agent.id);
      if (context === "blank") {
        expect(manager.getTimeline(agent.id)).toContainEqual(
          expect.objectContaining({
            type: "notification",
            message: expect.stringContaining("reset"),
          }),
        );
        expect(prefix?.pendingContextHandoff).toBeNull();
      } else {
        expect(prefix?.pendingContextHandoff).toBeTruthy();
      }
      expect(onStartTurn).not.toHaveBeenCalled();

      await client.sendMessage(agent.id, "Start the new conversation", { waitForDispatch: true });
      expect(onStartTurn).toHaveBeenCalledOnce();
      const prompt = onStartTurn.mock.calls[0]?.[0];
      expect(prompt).toEqual(
        expect.stringContaining(
          'T2 in_progress "task-1" "Review the trace" question="Which startup path?" handoff="Trace is ready"',
        ),
      );
      expect(prompt).toContain("Start the new conversation");
      expect(prompt).not.toContain("Private topic name");
      expect(prompt).not.toContain("Private topic direction");
      if (context === "blank") {
        expect(prompt).not.toContain("<paseo-context-handoff");
        expect(prompt).not.toContain(oldMessage.text);
      } else {
        expect(prompt).toContain("<paseo-context-handoff");
        expect(prompt).toContain(oldMessage.text);
      }
    } finally {
      try {
        await client.close();
      } finally {
        await daemon.close();
      }
    }
  },
  30_000,
);

test("WebSocket blank switches require both grants and reject direct-parent routes", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  onTestFinished(() => daemon.close());
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = new DaemonClient({ url });
  const writer = new DaemonClient({ url, sessionPermissions: ["workspace.write"] });
  const executor = new DaemonClient({ url, sessionPermissions: ["hub.execute"] });
  onTestFinished(async () => {
    await Promise.allSettled([owner.close(), writer.close(), executor.close()]);
  });
  await Promise.all([owner.connect(), writer.connect(), executor.connect()]);
  expect(writer.getLastServerInfoMessage()?.permissions).toEqual(["workspace.write"]);
  expect(executor.getLastServerInfoMessage()?.permissions).toEqual(["hub.execute"]);

  const { workspace } = await owner.createWorkspace({
    source: { kind: "directory", path: daemon.staticDir },
  });
  if (!workspace) throw new Error("Expected a workspace");
  const agent = await owner.createAgent({
    workspaceId: workspace.id,
    config: { provider: "codex", cwd: daemon.staticDir },
  });
  const oldMessage = { type: "user_message", text: "History for summary handoff" } as const;
  const { agentManager, agentStorage } = daemon.daemon;
  await agentManager.appendTimelineItem(agent.id, oldMessage);

  for (const client of [writer, executor]) {
    await expect(
      client.switchAgentProvider(agent.id, { provider: "claude", context: "blank" }),
    ).rejects.toMatchObject({ code: "access_denied" });
  }
  expect(agentManager.getAgent(agent.id)?.provider).toBe("codex");
  expect(agentManager.getTimeline(agent.id)).toEqual([oldMessage]);

  const scope = "blank-switch-parent";
  const routeId = await owner.openHostLink(scope);
  const received: WSOutboundMessage[] = [];
  const unsubscribe = owner.subscribeRawMessages((message) => {
    if (message.type === "hosts.route.frame" && message.payload.subscriptionId === routeId) {
      received.push(WSOutboundMessageSchema.parse(JSON.parse(message.payload.data)));
    }
  });
  try {
    await owner.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "hello",
        clientId: scope,
        clientType: "mcp",
        protocolVersion: 1,
        producer: { serverId: "parent-host", sourceId: "mcp-direct-parent:parent" },
      }),
    );
    await expect
      .poll(() => received)
      .toContainEqual({
        type: "session",
        message: expect.objectContaining({
          payload: expect.objectContaining({
            status: "server_info",
            sourceId: "route:owner:parent-host:mcp-direct-parent%3Aparent:direct-parent",
            permissions: expect.arrayContaining(["workspace.write", "hub.execute"]),
          }),
        }),
      });
    await owner.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "session",
        message: {
          type: "agent.provider.switch.request",
          requestId: scope,
          agentId: agent.id,
          provider: "claude",
          context: "blank",
        },
      }),
    );
    await expect
      .poll(() => received)
      .toContainEqual({
        type: "session",
        message: {
          type: "agent.provider.switch.response",
          payload: {
            requestId: scope,
            agentId: agent.id,
            accepted: false,
            agent: null,
            error: expect.stringContaining("direct-parent route"),
            notice: null,
          },
        },
      });
    expect(agentManager.getAgent(agent.id)?.provider).toBe("codex");
  } finally {
    unsubscribe();
    owner.closeHostRoute(routeId);
  }

  await expect(writer.switchAgentProvider(agent.id, { provider: "claude" })).resolves.toMatchObject(
    {
      agent: { id: agent.id, provider: "claude" },
    },
  );
  expect((await agentStorage.timelinePrefixes.load(agent.id))?.pendingContextHandoff).toBeTruthy();
  await expect(
    executor.switchAgentProvider(agent.id, { provider: "codex" }),
  ).resolves.toMatchObject({
    agent: { id: agent.id, provider: "codex" },
  });

  const child = await agentManager.createAgent(
    { provider: "codex", cwd: daemon.staticDir },
    undefined,
    { workspaceId: workspace.id, labels: { [PARENT_AGENT_ID_LABEL]: agent.id } },
  );
  const switchProvider = agentManager.switchAgentProvider.bind(agentManager);
  vi.spyOn(agentManager, "switchAgentProvider").mockImplementationOnce(async (agentId, input) => {
    // The WebSocket session has finished checking the original workspace.
    await agentManager.moveSubagentToWorkspace(agentId, {
      allocateWorkspace: async () => ({ workspaceId: "destination-workspace" }),
    });
    return switchProvider(agentId, input);
  });
  await expect(
    owner.switchAgentProvider(child.id, { provider: "claude", context: "blank" }),
  ).rejects.toThrow(`no longer in workspace ${workspace.id}`);
  expect(await agentStorage.get(child.id)).toMatchObject({
    provider: "codex",
    workspaceId: "destination-workspace",
  });
}, 30_000);

test("WebSocket config, commands and history leave a silent resident unloaded", async () => {
  const beforeCreateSession = vi.fn(async () => {});
  const codex = createTestAgentClient("codex", { beforeCreateSession });
  const resumeSession = vi.spyOn(codex, "resumeSession");
  codex.effectiveOptions = (own) => mergeProviderOptions({ service_tier: "flex" }, own) ?? {};
  const fetchCatalog = vi.spyOn(codex, "fetchCatalog").mockResolvedValue({
    models: [
      { provider: "codex", id: "initial", label: "Initial" },
      {
        provider: "codex",
        id: "review",
        label: "Review",
        thinkingOptions: [{ id: "low", label: "Low" }],
      },
      { provider: "codex", id: "another", label: "Another" },
    ],
    modes: [
      { id: "default", label: "Default" },
      { id: "read-only", label: "Read only" },
      { id: "full-access", label: "Full access" },
    ],
  });
  const settleProviders = vi.spyOn(ProviderSnapshotManager.prototype, "settlePluginProviders");
  onTestFinished(() => {
    settleProviders.mockRestore();
  });
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    agentClients: { codex },
    agentProfiles: [
      {
        id: "review",
        name: "Reviewer",
        roleSlug: "review",
        provider: "codex",
        model: "initial",
        modeId: "default",
        options: { approval_policy: "never", service_tier: "default" },
      },
    ],
  });
  onTestFinished(() => daemon.close());
  const snapshots = settleProviders.mock.contexts.at(-1);
  settleProviders.mockRestore();
  if (!(snapshots instanceof ProviderSnapshotManager)) throw new Error("Expected daemon snapshots");
  // Publish before the daemon has a WebSocket Session to observe it.
  await snapshots.refreshSnapshotForCwd({ cwd: daemon.staticDir, providers: ["codex"] });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  fetchCatalog.mockClear();

  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  onTestFinished(() => client.close());
  await client.connect();
  const { workspace, mainAgent, error } = await client.createWorkspace({
    source: { kind: "directory", path: daemon.staticDir },
    title: "Silent review",
    topic: { hideFromModel: true },
    mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
  });
  expect(error).toBeNull();
  if (!workspace || !mainAgent) throw new Error("Expected a topic with a silent main");
  const { agentId } = await client.createResidentAgent(mainAgent.id, "review");
  const storage = daemon.daemon.agentStorage;
  const before = await storage.get(agentId);
  const coldCwd = join(daemon.staticDir, "cold");
  await mkdir(coldCwd);
  const { mainAgent: coldMain } = await client.createWorkspace({
    source: { kind: "directory", path: coldCwd },
    title: "Cold review",
    topic: { hideFromModel: true },
    mainAgent: { config: { provider: "codex", cwd: coldCwd } },
  });
  if (!coldMain) throw new Error("Expected a topic with a cold catalog");
  const coldBefore = await storage.get(coldMain.id);
  await expect(
    client.applyAgentConfig(coldMain.id, {
      modelId: "review",
      modeId: "read-only",
      options: { plan_mode: true },
    }),
  ).rejects.toThrow("catalog is unavailable for this workspace");
  expect(await storage.get(coldMain.id)).toEqual(coldBefore);
  expect(fetchCatalog).not.toHaveBeenCalled();

  const secondClient = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  onTestFinished(() => secondClient.close());
  await secondClient.connect();
  await expect(
    client.applyAgentConfig(agentId, {
      modelId: "review",
      modeId: "unknown",
      options: { plan_mode: true },
    }),
  ).rejects.toThrow("Mode 'unknown' is unavailable");
  expect(await storage.get(agentId)).toEqual(before);
  await expect(
    client.applyAgentConfig(agentId, {
      modelId: "review",
      modeId: "read-only",
      options: { plan_mode: "invalid" },
    }),
  ).rejects.toThrow("Invalid providerOptions");
  expect(await storage.get(agentId)).toEqual(before);
  await expect(
    client.applyAgentConfig(agentId, {
      modelId: "review",
      modeId: "read-only",
      thinkingOptionId: "high",
    }),
  ).rejects.toThrow("Thinking option 'high' is unavailable");
  expect(await storage.get(agentId)).toEqual(before);
  await expect(
    client.applyAgentConfig(agentId, {
      modelId: "another",
      modeId: "read-only",
      thinkingOptionId: "low",
      options: { plan_mode: true },
    }),
  ).rejects.toThrow("Thinking option 'low' is unavailable for model 'another'");
  expect(await storage.get(agentId)).toEqual(before);
  await secondClient.applyAgentConfig(agentId, {
    modelId: "review",
    modeId: "read-only",
    thinkingOptionId: "low",
    featureValues: { fast_mode: true, plan_mode: false },
    options: { plan_mode: true, service_tier: null },
  });
  expect(await storage.get(agentId)).toMatchObject({
    lastStatus: "closed",
    lastModeId: "read-only",
    config: {
      model: "review",
      modeId: "read-only",
      thinkingOptionId: "low",
      providerOptions: { approval_policy: "never", plan_mode: true },
    },
  });
  const afterBundle = await new AgentStorage(
    daemon.config.agentStoragePath,
    createTestLogger(),
  ).get(agentId);
  expect(afterBundle).toEqual(await storage.get(agentId));
  expect(afterBundle?.config?.providerOptions?.service_tier).toBeUndefined();
  expect(
    daemon.daemon.agentManager.effectiveOptionsFor("codex", afterBundle?.config?.providerOptions),
  ).toEqual({ approval_policy: "never", plan_mode: true, service_tier: "flex" });
  await client.setAgentMode(agentId, "full-access");
  await client.setAgentFeature(agentId, "fast_mode", true);
  await client.setAgentOptions(agentId, { plan_mode: false });
  await client.setAgentModel(agentId, "another");
  expect((await storage.get(agentId))?.config?.thinkingOptionId).toBeUndefined();
  await client.setAgentModel(agentId, "review");
  await client.setAgentThinkingOption(agentId, "low");
  await expect(client.setAgentThinkingOption(agentId, "high")).rejects.toThrow("unavailable");
  await expect(client.listCommands(agentId)).resolves.toMatchObject({ commands: [], error: null });
  await expect(client.fetchAgentTimeline(agentId)).resolves.toMatchObject({
    entries: [],
    error: null,
  });
  const stored = await storage.get(agentId);
  expect(stored).toMatchObject({
    workspaceId: workspace.id,
    lastStatus: "closed",
    lastModeId: "full-access",
    config: {
      model: "review",
      modeId: "full-access",
      thinkingOptionId: "low",
      providerOptions: { approval_policy: "never", plan_mode: false, service_tier: "fast" },
    },
  });
  expect(stored?.persistence?.sessionId).toBeUndefined();
  expect(daemon.daemon.agentManager.getAgent(agentId)).toBeNull();
  expect(beforeCreateSession).not.toHaveBeenCalled();
  expect(resumeSession).not.toHaveBeenCalled();
  expect(fetchCatalog).not.toHaveBeenCalled();
}, 30_000);

test("reset on a silent topic main keeps visible history by default and explicitly clears it on request", async () => {
  const beforeCreateSession = vi.fn(async () => {});
  const { manager, storage, topicThreads, createSilentMain } = await topicScenario({
    beforeCreateSession,
  });
  const record = await createSilentMain();
  const scope = { workspaceId: WORKSPACE_ID, mainAgentId: record.id };
  const item = { type: "user_message", text: "Before reset" } as const;
  await storage.timelinePrefixes.save(record.id, {
    version: 1,
    rows: [{ seq: 1, item, timestamp: record.createdAt }],
  });
  await manager.resetAgentSession(record.id);
  const retained = await manager.readSilentTopicTimeline(record.id);
  expect(retained?.timeline.rows.map((row) => row.item)).toEqual([
    item,
    {
      type: "notification",
      level: "info",
      message: expect.stringContaining("Session context reset"),
    },
  ]);
  expect((await topicThreads.listWithAnchors(scope)).anchors).toEqual([]);
  await manager.resetAgentSession(record.id, { clearVisibleTimeline: true });
  const cleared = await manager.readSilentTopicTimeline(record.id);
  expect(cleared?.timeline.rows).toEqual([]);
  expect(cleared?.timeline.epoch).not.toBe(retained?.timeline.epoch);
  expect((await topicThreads.listWithAnchors(scope)).anchors).toEqual([
    expect.objectContaining({
      ...scope,
      topicKey: expect.stringMatching(/^msg:legacy-question:/),
      rootPromptText: item.text,
    }),
  ]);
  expect(await storage.get(record.id)).toMatchObject({
    lastStatus: "closed",
    persistence: null,
    resetEpoch: 2,
  });
  expect(beforeCreateSession).not.toHaveBeenCalled();
});

test.each(["reset", "switch"] as const)(
  "%s expires old permissions and routes only the new generation's request",
  async (action) => {
    const { manager, config, firstClient, secondClient } = await topicScenario({
      secondProvider: {},
    });
    const original = await manager.createAgent(config, undefined, { workspaceId: WORKSPACE_ID });
    const events: AgentStreamEvent[] = [];
    const stop = manager.subscribe((event) => {
      if (event.type === "agent_stream" && event.agentId === original.id) events.push(event.event);
    });
    try {
      const request: AgentPermissionRequest = {
        id: "provider-reused-id",
        provider,
        name: "Read",
        kind: "tool",
      };
      original.pendingPermissions.set(request.id, request);
      const oldResponse = vi.spyOn(original.session!, "respondToPermission");
      const targetClient = action === "reset" ? firstClient : secondClient!;
      const create = targetClient.createSession.bind(targetClient);
      const onSubscribe = deferred<(event: AgentStreamEvent) => void>();
      vi.spyOn(targetClient, "createSession").mockImplementationOnce(async (...args) => {
        const session = await create(...args);
        const subscribe = session.subscribe.bind(session);
        vi.spyOn(session, "subscribe").mockImplementationOnce((callback) => {
          onSubscribe.resolve(callback);
          return subscribe(callback);
        });
        return session;
      });
      if (action === "reset") await manager.resetAgentSession(original.id);
      else await manager.switchAgentProvider(original.id, { provider: "codex", context: "blank" });

      expect(events).toContainEqual({
        type: "permission_resolved",
        provider,
        requestId: request.id,
        resolution: { behavior: "deny", message: expect.stringContaining("expired") },
      });
      const next = manager.getAgent(original.id)!;
      expect(next.session).not.toBe(original.session);
      const nextResponse = vi.spyOn(next.session!, "respondToPermission");
      const notify = await onSubscribe.promise;
      notify({
        type: "permission_requested",
        provider: next.provider,
        request: { ...request, provider: next.provider },
      });
      await manager.flush();
      const pending = manager.getPendingPermissions(original.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.id).not.toBe(request.id);
      await expect(
        manager.respondToPermission(original.id, request.id, { behavior: "allow" }),
      ).rejects.toThrow("no longer pending");
      expect(oldResponse).not.toHaveBeenCalled();
      expect(nextResponse).not.toHaveBeenCalled();
      await manager.respondToPermission(original.id, pending[0]!.id, { behavior: "deny" });
      expect(nextResponse).toHaveBeenCalledExactlyOnceWith(request.id, { behavior: "deny" });
    } finally {
      stop();
      await manager.closeAgent(original.id);
    }
  },
);

test("a live model change preserves supported thinking and clears an incompatible option", async () => {
  const { manager, config, firstClient, storage } = await topicScenario();
  const agent = await manager.createAgent(
    { ...config, model: "initial", thinkingOptionId: "high" },
    undefined,
    { workspaceId: WORKSPACE_ID },
  );
  try {
    vi.spyOn(firstClient, "fetchCatalog").mockResolvedValue({
      models: [
        {
          provider,
          id: "compatible",
          label: "Compatible",
          thinkingOptions: [{ id: "high", label: "High" }],
        },
        {
          provider,
          id: "incompatible",
          label: "Incompatible",
          thinkingOptions: [{ id: "low", label: "Low" }],
        },
      ],
      modes: [],
    });
    if (!agent.session) throw new Error("Expected a live session");
    // The fake provider accepts model changes without doing its own thinking reconciliation.
    agent.session.setModel = vi.fn(async (model) => ({ model }));
    const setThinking = vi.fn(async () => {});
    agent.session.setThinkingOption = setThinking;

    await manager.setAgentModel(agent.id, "compatible");
    await manager.flush();
    expect(setThinking).not.toHaveBeenCalled();
    expect((await storage.get(agent.id))?.config?.thinkingOptionId).toBe("high");

    await manager.setAgentModel(agent.id, "incompatible");
    await manager.flush();
    expect(setThinking).toHaveBeenCalledExactlyOnceWith(null);
    expect((await storage.get(agent.id))?.config?.thinkingOptionId).toBeUndefined();
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("a silent team conclusion marks a closed main unread and refreshes its timestamp without opening a session", async () => {
  const beforeCreateSession = vi.fn(async () => {});
  const { manager, storage, workspaces, createSilentMain } = await topicScenario({
    beforeCreateSession,
  });
  const main = await createSilentMain();
  const agentId = main.id;
  await manager.markTeamConclusionUnread(agentId, "different-workspace");
  expect(await storage.get(agentId)).toEqual(main);
  await manager.markTeamConclusionUnread(agentId, WORKSPACE_ID);
  const first = await storage.get(agentId);
  expect(first).toMatchObject({
    lastStatus: "closed",
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: expect.any(String),
  });
  await manager.markTeamConclusionUnread(agentId, WORKSPACE_ID);
  const second = await storage.get(agentId);
  expect(Date.parse(second?.attentionTimestamp ?? "")).toBeGreaterThan(
    Date.parse(first?.attentionTimestamp ?? ""),
  );
  await workspaces.archive(WORKSPACE_ID, new Date().toISOString());
  await manager.markTeamConclusionUnread(agentId, WORKSPACE_ID);
  expect(await storage.get(agentId)).toEqual(second);
  expect(beforeCreateSession).not.toHaveBeenCalled();
});

test("a silent team conclusion marks an active main unread and keeps an outstanding permission", async () => {
  const turnEnd = deferred();
  const onStartTurn = vi.fn();
  const { manager, storage, createSilentMain, send } = await topicScenario({
    onStartTurn,
    beforeTurnComplete: () => turnEnd.promise,
  });
  const { id: agentId } = await createSilentMain();
  try {
    const first = await sendPromptToAgent({ ...send, agentId, prompt: "Keep working" });
    if (first.disposition !== "turn_started") throw new Error("Expected a foreground turn");
    await first.started;
    await manager.markTeamConclusionUnread(agentId, WORKSPACE_ID);
    const recorded = await storage.get(agentId);
    expect(recorded).toMatchObject({
      lastStatus: "running",
      requiresAttention: true,
      attentionReason: "finished",
    });
    const active = manager.getAgent(agentId);
    if (!active) throw new Error("Expected an active Main Control");
    const request: AgentPermissionRequest = {
      id: "approval",
      provider,
      name: "Write",
      kind: "tool",
    };
    active.pendingPermissions.set(request.id, request);
    try {
      await manager.markTeamConclusionUnread(agentId, WORKSPACE_ID);
      expect((await storage.get(agentId))?.attentionTimestamp).toEqual(
        recorded?.attentionTimestamp,
      );
      expect(manager.getPendingPermissions(agentId)).toEqual([request]);
    } finally {
      active.pendingPermissions.delete(request.id);
    }
    expect(onStartTurn).toHaveBeenCalledTimes(1);
  } finally {
    turnEnd.resolve();
    await manager.closeAgent(agentId);
  }
});

test("a silent team conclusion preserves stored permission, error and archived states", async () => {
  const { manager, storage, config, createSilentMain } = await topicScenario();
  const main = await createSilentMain();
  const other = await manager.createAgent(config, undefined, { workspaceId: WORKSPACE_ID });
  try {
    await manager.markTeamConclusionUnread(other.id, WORKSPACE_ID);
    expect((await storage.get(other.id))?.requiresAttention).toBeFalsy();
    const attentionTimestamp = new Date().toISOString();
    for (const attentionReason of ["permission", "error"] as const) {
      const record = { ...main, requiresAttention: true, attentionReason, attentionTimestamp };
      await storage.upsert(record);
      await manager.markTeamConclusionUnread(main.id, WORKSPACE_ID);
      expect(await storage.get(main.id)).toMatchObject({ attentionReason, attentionTimestamp });
    }
    await manager.archiveAgentForWorkspace(main.id, WORKSPACE_ID, new Date().toISOString());
    const archived = await storage.get(main.id);
    await manager.markTeamConclusionUnread(main.id, WORKSPACE_ID);
    expect(await storage.get(main.id)).toEqual(archived);
  } finally {
    await manager.closeAgent(other.id);
  }
});

test("a team conclusion receipt only clears the matching main attention", async () => {
  const { manager, storage, config, createSilentMain, send } = await topicScenario();
  const main = await createSilentMain();
  const child = await manager.createAgent(config, undefined, {
    workspaceId: WORKSPACE_ID,
    labels: { [PARENT_AGENT_ID_LABEL]: main.id },
  });

  await sendPromptToAgent({ ...send, agentId: main.id, prompt: "First conclusion" });
  await expect.poll(() => manager.hasInFlightRun(main.id)).toBe(false);
  const first = (await storage.get(main.id))?.attentionTimestamp;
  if (!first) throw new Error("Expected first conclusion attention");
  await manager.markAgentUnread(child.id);

  await sendPromptToAgent({ ...send, agentId: main.id, prompt: "Second conclusion" });
  await expect.poll(() => manager.hasInFlightRun(main.id)).toBe(false);
  const second = (await storage.get(main.id))?.attentionTimestamp;
  if (!second) throw new Error("Expected second conclusion attention");
  expect(second).not.toBe(first);

  await manager.clearTeamConclusionAttention(main.id, {
    workspaceId: WORKSPACE_ID,
    attentionTimestamp: first,
  });
  expect(await storage.get(main.id)).toMatchObject({
    requiresAttention: true,
    attentionTimestamp: second,
  });

  const liveMain = manager.getAgent(main.id);
  if (!liveMain) throw new Error("Expected live main agent");
  liveMain.pendingPermissions.set("pending-approval", {} as never);
  await manager.clearTeamConclusionAttention(main.id, {
    workspaceId: WORKSPACE_ID,
    attentionTimestamp: second,
  });
  expect(await storage.get(main.id)).toMatchObject({
    requiresAttention: true,
    attentionTimestamp: second,
  });
  liveMain.pendingPermissions.clear();

  const childAttention = (await storage.get(child.id))?.attentionTimestamp;
  if (!childAttention) throw new Error("Expected separate child attention");
  await manager.clearTeamConclusionAttention(child.id, {
    workspaceId: WORKSPACE_ID,
    attentionTimestamp: childAttention,
  });
  expect((await storage.get(child.id))?.requiresAttention).toBe(true);

  await manager.clearTeamConclusionAttention(main.id, {
    workspaceId: WORKSPACE_ID,
    attentionTimestamp: second,
  });
  expect((await storage.get(main.id))?.requiresAttention).toBe(false);
  expect((await storage.get(child.id))?.requiresAttention).toBe(true);
});

test.each(["before", "after"] as const)(
  "HTTP MCP attributes a terminal dispatch report sent %s the next dispatch starts",
  assertLateDispatchReport,
  30_000,
);

async function assertLateDispatchReport(lateReportTiming: "before" | "after") {
  const holdMainA = deferred();
  const holdMainB = deferred();
  const holdChild = deferred();
  const holdBoundChild = deferred();
  const catalogs = new Map<string, PaseoToolCatalog>();
  const providerPrompts: string[] = [];
  const fake = createTestAgentClient("codex", {
    onStartTurn(prompt) {
      if (typeof prompt === "string") providerPrompts.push(prompt);
    },
    beforeTurnComplete(prompt) {
      const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
      if (text.includes("Delegate the first topic")) return holdMainA.promise;
      if (text.includes("Delegate the second topic")) return holdMainB.promise;
      if (text.includes("Run second specialist turn")) return holdChild.promise;
      if (text.includes("Run bound specialist turn")) return holdBoundChild.promise;
      return Promise.resolve();
    },
  });
  fake.capabilities = { ...fake.capabilities, supportsNativePaseoTools: true };
  const create = fake.createSession.bind(fake);
  fake.createSession = (config, context, options) => {
    if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
    return create(config, context, options);
  };
  const daemon = await createTestPaseoDaemon({ agentClients: { codex: fake } });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    capabilities: { [CLIENT_CAPS.workspaceButlerV1]: true },
  });
  const manager = daemon.daemon.agentManager;
  const tools = new Client({ name: "delegation-report-test", version: "1" });
  try {
    await client.connect();
    const pushes: { messageId: string; status: string }[] = [];
    expect(client.getLastServerInfoMessage()?.features?.workspaceTopicAnchorEvents).toBe(true);
    const events = client.observeEvents(["workspace.topic.anchor.updated"]);
    events.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "workspace.topic.anchor.updated") return;
        for (const dispatch of message.payload.anchor.delegations ?? []) pushes.push(dispatch);
      },
    });
    await events.ready;
    const { workspace, mainAgent } = await client.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Cold delegation",
      topic: { hideFromModel: true },
      mainAgent: {
        config: { provider: "codex", cwd: daemon.staticDir, modeId: "bypassPermissions" },
      },
    });
    if (!workspace || !mainAgent) throw new Error("Missing topic");
    const list = async () =>
      (
        await client.listWorkspaceTopicEntries({
          workspaceId: workspace.id,
          mainAgentId: mainAgent.id,
        })
      ).anchors?.flatMap((anchor) =>
        (anchor.delegations ?? []).map((dispatch) =>
          Object.assign({}, dispatch, {
            rootMessageId: anchor.rootMessageId,
            rootPromptText: anchor.rootPromptText,
          }),
        ),
      ) ?? [];
    await client.sendMessage(mainAgent.id, "Delegate the first topic", { waitForDispatch: true });
    const main = catalogs.get(mainAgent.id);
    if (!main) throw new Error("Missing main tool catalog");
    const created = await main.executeTool("create_agent", {
      provider: "codex/gpt-5.4",
      title: "Specialist",
      initialPrompt: "Run first specialist turn",
      notifyOnFinish: false,
      reportRequired: true,
    });
    const first = created.structuredContent as {
      agentId: string;
      topicDelegation: { messageId: string; rootMessageId: string };
    };
    expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
    await vi.waitFor(async () => {
      expect(await list()).toMatchObject([
        {
          ...first.topicDelegation,
          status: "ended",
          agentId: first.agentId,
          title: "Specialist",
          rootPromptText: "Delegate the first topic",
        },
      ]);
    });
    const endpoint = new URL(`http://127.0.0.1:${daemon.port}/mcp/agents`);
    endpoint.searchParams.set("callerAgentId", first.agentId);
    await tools.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: {
          headers: { Authorization: `Bearer ${manager.getMcpAuthToken(first.agentId)}` },
        },
      }),
    );
    const receiptFor = (fragment: string) =>
      parentReportReceipt(providerPrompts.find((prompt) => prompt.includes(fragment)) ?? "");
    const sendReport = async (
      summary: string,
      dispatch?: ReturnType<typeof parentReportReceipt>,
    ) => {
      const result = await tools.callTool({
        name: "report_to_parent",
        arguments: { status: "completed", summary, dispatch },
      });
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      return (result.structuredContent as { messageId: string }).messageId;
    };
    const reportFirst = () => sendReport("First done", receiptFor("Run first specialist turn"));
    let firstReportId: string | undefined;
    if (lateReportTiming === "before") firstReportId = await reportFirst();
    holdMainA.resolve();
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgent.id)).toBe(false));
    await client.sendMessage(mainAgent.id, "Delegate the second topic", { waitForDispatch: true });
    const sent = await main.executeTool("send_agent_prompt", {
      agentId: first.agentId,
      prompt: "Run second specialist turn",
      notifyOnFinish: false,
      reportRequired: true,
    });
    const second = sent.structuredContent as {
      topicDelegation: { messageId: string; rootMessageId: string };
    };
    expect(sent.isError).toBeFalsy();
    expect(second.topicDelegation.rootMessageId).not.toBe(first.topicDelegation.rootMessageId);
    expect(await list()).toMatchObject([
      { ...first.topicDelegation, status: firstReportId ? "completed" : "ended" },
      { ...second.topicDelegation, status: "queued" },
    ]);
    await vi.waitFor(
      async () => {
        expect(await list()).toMatchObject([
          { ...first.topicDelegation, status: firstReportId ? "completed" : "ended" },
          { ...second.topicDelegation, status: "running" },
        ]);
      },
      { timeout: 8000 },
    );
    const child = catalogs.get(first.agentId);
    if (!child) throw new Error("Missing child tool catalog");
    const ambiguous = await tools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary: "Second done without a dispatch receipt" },
    });
    expect(ambiguous.isError).toBe(true);
    expect(JSON.stringify(ambiguous.content)).toContain("Pass the exact dispatch receipt");
    expect(await list()).toMatchObject([
      {
        ...first.topicDelegation,
        status: firstReportId ? "completed" : "ended",
      },
      { ...second.topicDelegation, status: "running" },
    ]);
    expect((await list()).map(({ reportIds }) => reportIds ?? [])).toEqual([
      firstReportId ? [firstReportId] : [],
      [],
    ]);
    firstReportId ??= await reportFirst();
    const readCoverage = async (rootMessageId: string) => {
      const { result } = await client.listWorkspaceTopicControl({
        workspaceId: workspace.id,
        mainAgentId: mainAgent.id,
        topicKey: `msg:${rootMessageId}`,
      });
      if (result.status !== "ok") throw new Error("Topic Control snapshot unavailable");
      return result.snapshot.topics[0]?.reportCoverage;
    };
    await vi.waitFor(async () => {
      expect(await readCoverage(first.topicDelegation.rootMessageId)).toMatchObject({
        received: 1,
        reports: [
          {
            state: "received",
            sourceMessageId: JSON.stringify([
              daemon.daemon.getServerId(),
              first.agentId,
              firstReportId,
            ]),
            evidenceRef: { targetAgentId: first.agentId, turnId: "fake-turn-0" },
          },
        ],
      });
    });
    expect(await readCoverage(second.topicDelegation.rootMessageId)).toMatchObject({
      received: 0,
      reports: [{ state: "pending" }],
    });
    expect(await list()).toMatchObject([
      { ...first.topicDelegation, status: "completed", reportIds: [firstReportId] },
      { ...second.topicDelegation, status: "running" },
    ]);
    const secondReportId = await sendReport(
      "Second done",
      receiptFor("Run second specialist turn"),
    );
    expect(await list()).toMatchObject([
      { ...first.topicDelegation, status: "completed", reportIds: [firstReportId] },
      {
        ...second.topicDelegation,
        status: "completed",
        reportIds: [secondReportId],
      },
    ]);
    await vi.waitFor(() => {
      expect(pushes).toContainEqual(
        expect.objectContaining({
          messageId: second.topicDelegation.messageId,
          status: "completed",
        }),
      );
    });
    holdChild.resolve();
    await vi.waitFor(() => expect(manager.hasInFlightRun(first.agentId)).toBe(false));
    expect(await list()).toMatchObject([
      { ...first.topicDelegation, status: "completed" },
      { ...second.topicDelegation, status: "completed" },
    ]);
    const bound = await main.executeTool("send_agent_prompt", {
      agentId: first.agentId,
      prompt: "Run bound specialist turn",
      notifyOnFinish: false,
      taskBinding: { taskId: "bound-review", title: "Bound review" },
    });
    expect(bound.isError, JSON.stringify(bound.content)).toBeFalsy();
    expect(bound.structuredContent).toMatchObject({
      taskId: "bound-review",
      deliveryStatus: "dispatched",
    });
    const boundReceipt = receiptFor("Run bound specialist turn");
    const forged = await tools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "completed",
        summary: "Stale result with a different dispatch ID",
        dispatch: {
          ...boundReceipt,
          runToken: receiptFor("Run first specialist turn").runToken,
        },
      },
    });
    expect(forged.isError).toBe(true);
    expect(JSON.stringify(forged.content)).toContain("assignment receipt could not be verified");
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const boundTask = (await ledger.list(workspace.id)).find(
      ({ taskId }) => taskId === "bound-review",
    );
    expect(boundTask).toBeDefined();
    expect(boundTask?.appliedReportIds ?? []).toEqual([]);
    expect(
      (await list()).find(({ messageId }) => messageId === boundReceipt.messageId)?.reportIds ?? [],
    ).toEqual([]);
    const boundReport = await child.executeTool("report_to_parent", {
      status: "completed",
      summary: "Bound review done",
      dispatch: boundReceipt,
    });
    expect(boundReport.isError, JSON.stringify(boundReport.content)).toBeFalsy();
    const { anchors } = await client.listWorkspaceTopicEntries({
      workspaceId: workspace.id,
      mainAgentId: mainAgent.id,
      topicKey: "task:bound-review",
    });
    expect(anchors).toEqual([
      expect.objectContaining({
        taskId: "bound-review",
        delegations: expect.arrayContaining([
          expect.objectContaining({
            taskId: "bound-review",
            status: "completed",
            reportIds: [expect.any(String)],
          }),
        ]),
      }),
    ]);
  } finally {
    holdBoundChild.resolve();
    holdChild.resolve();
    holdMainA.resolve();
    holdMainB.resolve();
    await tools.close();
    await client.close();
    await daemon.close();
  }
}

test.each([
  { scope: "topic", terminal: "ended" },
  { scope: "legacy", terminal: "ended" },
  { scope: "legacy-steer", terminal: "ended" },
  { scope: "topic", terminal: "closed" },
  { scope: "topic", terminal: "canceled" },
  { scope: "topic", terminal: "archived" },
] as const)(
  "missing parent report handles a $terminal child under $scope Main Control",
  async ({ scope, terminal }) => {
    const keepMainRunning = deferred();
    const keepChildRunning = deferred();
    const catalogs = new Map<string, PaseoToolCatalog>();
    const providerEvents = new Map<string, (event: AgentStreamEvent) => void>();
    const reminders: string[] = [];
    const acceptSteer = deferred();
    const steer = vi.fn<NonNullable<AgentSession["steerActiveTurn"]>>(async () => {
      await acceptSteer.promise;
      return { status: "accepted" };
    });
    const fake = createTestAgentClient("codex", {
      steerActiveTurn: steer,
      beforeTurnComplete(prompt) {
        const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
        if (text.includes("Missing parent report:")) reminders.push(text);
        if (text.includes("Delegate once from Main Control")) return keepMainRunning.promise;
        if (text.includes("Wait for runtime close")) return keepChildRunning.promise;
        return Promise.resolve();
      },
    });
    fake.capabilities = { ...fake.capabilities, supportsNativePaseoTools: true };
    const create = fake.createSession.bind(fake);
    fake.createSession = async (config, context, options) => {
      if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
      const session = await create(config, context, options);
      const agentId = context?.agentId;
      if ((terminal === "canceled" || terminal === "archived") && agentId) {
        const subscribe = session.subscribe.bind(session);
        vi.spyOn(session, "subscribe").mockImplementation((listener) => {
          providerEvents.set(agentId, listener);
          return subscribe(listener);
        });
      }
      return session;
    };
    const daemon = await createTestPaseoDaemon({ agentClients: { codex: fake } });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      capabilities: { [CLIENT_CAPS.workspaceButlerV1]: true },
    });
    const manager = daemon.daemon.agentManager;
    const observed = vi.fn();
    const unsubscribe = manager.observeMissingParentReports().subscribe(observed);
    try {
      await client.connect();
      const { workspace, mainAgent } = await client.createWorkspace({
        source: { kind: "directory", path: daemon.staticDir },
        title: "Missing parent report",
        ...(scope === "topic" ? { topic: { hideFromModel: true } } : {}),
        mainAgent: {
          config: { provider: "codex", cwd: daemon.staticDir, modeId: "bypassPermissions" },
        },
      });
      if (!workspace || !mainAgent) throw new Error("Missing workspace main");
      const prompt = "Delegate once from Main Control";
      if (scope === "topic")
        await client.sendMessage(mainAgent.id, prompt, { waitForDispatch: true });
      else await (await startAgentRun(manager, mainAgent.id, prompt, createTestLogger())).started;
      const main = catalogs.get(mainAgent.id);
      if (!main) throw new Error("Missing main tool catalog");
      const config = {
        provider: "codex",
        cwd: daemon.staticDir,
        modeId: "bypassPermissions",
      } as const;
      const created =
        scope === "legacy-steer"
          ? {
              structuredContent: {
                agentId: (
                  await manager.createAgent(config, undefined, {
                    workspaceId: workspace.id,
                    labels: {
                      [PARENT_AGENT_ID_LABEL]: mainAgent.id,
                      [PARENT_REPORTING_LABEL]: "explicit",
                    },
                  })
                ).id,
              },
              isError: false,
              content: [],
            }
          : await main.executeTool("create_agent", {
              provider: "codex/gpt-5.4",
              title: "Missing report specialist",
              initialPrompt: {
                ended: "Give a normal answer and stop",
                closed: "Wait for runtime close",
                canceled: "Wait for runtime close or Stop",
                archived: "Wait for runtime close during archive",
              }[terminal],
              notifyOnFinish: false,
              parentReporting: "explicit",
            });
      expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
      const { agentId, topicDelegation } = created.structuredContent as {
        agentId: string;
        topicDelegation?: { messageId: string; rootMessageId: string };
      };
      if (scope === "topic")
        expect(topicDelegation).toMatchObject({ messageId: expect.any(String) });
      else expect(topicDelegation).toBeUndefined();
      if (scope === "legacy-steer") {
        const started = await startAgentRun(
          manager,
          agentId,
          "Wait for runtime close",
          createTestLogger(),
        );
        await started.started;
        const actualTurnId = manager.getAgent(agentId)?.activeForegroundTurnId;
        expect(actualTurnId).toEqual(expect.any(String));
        expect(manager.observeMissingParentReports().active(agentId)).toEqual([]);
        const sent = await main.executeTool("send_agent_prompt", {
          agentId,
          prompt: "Accept this legacy dispatch through steer",
          notifyOnFinish: false,
          activeTurnBehavior: "steer",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBeFalsy();
        await vi.waitFor(() => {
          expect(steer).toHaveBeenCalledWith(
            expect.stringContaining("Accept this legacy dispatch through steer"),
            expect.objectContaining({ expectedTurnId: actualTurnId }),
          );
        });
        expect(manager.observeMissingParentReports().active(agentId)).toMatchObject([
          { turnId: actualTurnId },
        ]);
        acceptSteer.resolve();
        await vi.waitFor(() => {
          expect(manager.observeMissingParentReports().active(agentId)).toMatchObject([
            { turnId: actualTurnId },
          ]);
        });
        keepChildRunning.resolve();
      }
      const terminalTurn = await settleMissingReportChild({
        manager,
        agentId,
        terminal,
        releaseChild: () => keepChildRunning.resolve(),
        providerEvent: providerEvents.get(agentId),
        reminders,
      });
      if (terminal === "archived") {
        expect(observed).not.toHaveBeenCalled();
        return;
      }
      keepMainRunning.resolve();
      await vi.waitFor(() => expect(reminders).toHaveLength(1), { timeout: 8000 });
      const termination = {
        ended: "ended its turn",
        closed: "was closed during its turn",
        canceled: "had its turn canceled",
      }[terminal];
      expect(reminders[0]).toContain(
        `child ${agentId} ${termination} without calling report_to_parent`,
      );
      expect(reminders[0]).toContain(`(turn ${terminalTurn}). No result was reported.`);
      if (topicDelegation) expect(reminders[0]).toContain(`dispatch ${topicDelegation.messageId}`);
      if (scope === "legacy-steer") {
        const [providerPrompt] = steer.mock.calls[0] ?? [];
        const receipt = parentReportReceipt(
          typeof providerPrompt === "string" ? providerPrompt : "",
        );
        expect(reminders[0]).toContain(`dispatch ${receipt.messageId}`);
      }
      if (scope === "legacy") {
        const sent = await main.executeTool("send_agent_prompt", {
          agentId,
          prompt: "Give another ordinary answer",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBeFalsy();
        expect(sent.structuredContent).not.toHaveProperty("topicDelegation");
        await vi.waitFor(() => expect(reminders).toHaveLength(2), { timeout: 10_000 });
        expect(reminders[1]).toContain(
          `child ${agentId} ended its turn without calling report_to_parent`,
        );
        expect(reminders[1]).not.toContain(`(turn ${terminalTurn})`);
      }
      await manager.closeAgent(agentId);
      await manager.flush();
      expect(reminders).toHaveLength(scope === "legacy" ? 2 : 1);
    } finally {
      acceptSteer.resolve();
      unsubscribe();
      keepMainRunning.resolve();
      keepChildRunning.resolve();
      await client.close();
      await daemon.close();
    }
  },
  20_000,
);

async function settleMissingReportChild({
  manager,
  agentId,
  terminal,
  releaseChild,
  providerEvent,
  reminders,
}: {
  manager: AgentManager;
  agentId: string;
  terminal: "ended" | "closed" | "canceled" | "archived";
  releaseChild(): void;
  providerEvent: ((event: AgentStreamEvent) => void) | undefined;
  reminders: string[];
}) {
  if (terminal === "ended") {
    await vi.waitFor(() => expect(manager.getAgent(agentId)?.lifecycle).toBe("idle"));
    return manager.getAgent(agentId)?.lastTurnCompletion?.event.turnId;
  }
  const live = manager.getAgent(agentId);
  const turnId = live?.activeForegroundTurnId;
  if (terminal === "closed") {
    expect(turnId).toEqual(expect.any(String));
    await manager.closeAgent(agentId);
    releaseChild();
    return turnId;
  }
  if (!live?.session || !turnId || !providerEvent) throw new Error("Missing active child turn");
  vi.spyOn(live.session, "interrupt").mockImplementation(async () => {
    providerEvent({ type: "turn_canceled", provider: "codex", reason: "interrupted", turnId });
  });
  expect(reminders).toEqual([]);
  if (terminal === "archived") {
    await expect(
      manager.archiveAgent(agentId, undefined, { cancelActiveRun: true }),
    ).resolves.toMatchObject({ archivedAt: expect.any(String) });
  } else {
    await expect(manager.cancelAgentRun(agentId)).resolves.toMatchObject({ status: "settled" });
    expect(manager.getAgent(agentId)?.lastTurnCompletion?.event.type).toBe("turn_canceled");
  }
  return turnId;
}

async function parentDispatchScenario(topic: boolean, options: TestAgentClientOptions) {
  const logger = createTestLogger();
  const catalogs = new Map<string, PaseoToolCatalog>();
  const events = new Map<string, (event: AgentStreamEvent) => void>();
  const fake = createTestAgentClient("codex", options);
  fake.capabilities = { ...fake.capabilities, supportsNativePaseoTools: true };
  const create = fake.createSession.bind(fake);
  fake.createSession = async (config, context, creation) => {
    const { agentId, paseoTools } = context ?? {};
    if (agentId && paseoTools) catalogs.set(agentId, paseoTools);
    const session = await create(config, context, creation);
    const subscribe = session.subscribe.bind(session);
    vi.spyOn(session, "subscribe").mockImplementation((listener) => {
      if (agentId) events.set(agentId, listener);
      return subscribe(listener);
    });
    return session;
  };
  const daemon = await createTestPaseoDaemon({ agentClients: { codex: fake } });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    capabilities: { [CLIENT_CAPS.workspaceButlerV1]: true },
  });
  onTestFinished(() => client.close());
  await client.connect();
  const config = { provider: "codex", cwd: daemon.staticDir, modeId: "bypassPermissions" } as const;
  const { workspace, mainAgent } = await client.createWorkspace({
    source: { kind: "directory", path: daemon.staticDir },
    title: "Independent report dispatches",
    ...(topic ? { topic: { hideFromModel: true } } : {}),
    mainAgent: { config },
  });
  if (!workspace || !mainAgent) throw new Error("Missing Main Control");
  const manager = daemon.daemon.agentManager;
  if (topic)
    await client.sendMessage(mainAgent.id, "Keep Main Control running", { waitForDispatch: true });
  else
    await (
      await startAgentRun(manager, mainAgent.id, "Keep Main Control running", logger)
    ).started;
  const main = catalogs.get(mainAgent.id);
  if (!main) throw new Error("Missing Main Control tools");
  const createChild = async (initialPrompt: string) => {
    const created = await main.executeTool("create_agent", {
      provider: "codex/gpt-5.4",
      title: "Report specialist",
      initialPrompt,
      notifyOnFinish: false,
      parentReporting: "explicit",
    });
    expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
    const { agentId } = created.structuredContent as { agentId: string };
    const child = catalogs.get(agentId);
    const emit = events.get(agentId);
    if (!child || !emit) throw new Error("Missing specialist session");
    return { agentId, child, emit };
  };
  return { client, manager, mainId: mainAgent.id, createChild };
}

test.each(["unavailable", "unknown", "preflight"] as const)(
  "legacy steers keep separate receipts before acceptance and handle %s",
  async (outcome) => {
    const mainHold = deferred();
    const childHold = deferred();
    const accept = deferred();
    const decline = deferred();
    const steer = vi.fn<NonNullable<AgentSession["steerActiveTurn"]>>(async (prompt, options) => {
      const text = String(prompt);
      if (text.includes("Rejected assignment") && outcome === "preflight")
        throw new Error("Could not persist submission");
      options.onSteerSubmitting?.();
      if (text.includes("Early report")) await accept.promise;
      if (text.includes("Rejected assignment")) {
        await decline.promise;
        return { status: outcome === "unknown" ? "unknown" : "unavailable" };
      }
      return { status: "accepted" };
    });
    const { manager, mainId, createChild } = await parentDispatchScenario(false, {
      steerActiveTurn: steer,
      beforeTurnComplete(prompt) {
        return String(prompt).includes("Keep Main Control") ? mainHold.promise : childHold.promise;
      },
    });
    const observation = manager.observeMissingParentReports();
    const terminal = vi.fn();
    const unsubscribe = observation.subscribe(terminal);
    try {
      const { agentId, child, emit } = await createChild("Original assignment");
      await vi.waitFor(() =>
        expect(manager.getAgent(agentId)?.activeForegroundTurnId).toBe("fake-turn-0"),
      );
      Object.defineProperty(manager.getAgent(agentId)!.session!, "tracksSteerSubmission", {
        value: true,
      });
      const steerDispatch = (clientMessageId: string, text: string) =>
        manager.steerOrReplaceActiveTurn(
          agentId,
          formatAgentMessage({
            id: clientMessageId,
            source: { kind: "agent-message", agentId: mainId },
            text,
          }),
          { clientMessageId },
          undefined,
          outcome === "unknown" ? undefined : async () => true,
        );
      const early = steerDispatch("early", "Early report");
      await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
      const receipt = parentReportReceipt(String(steer.mock.calls[0]?.[0]));
      expect(observation.active(agentId).map(({ messageId }) => messageId)).toEqual([
        expect.any(String),
        "early",
      ]);
      expect(manager.captureDelegationReport(agentId)).toBeUndefined();
      const report = await child.executeTool("report_to_parent", {
        status: "completed",
        summary: "Finished before steer acceptance",
        dispatch: receipt,
      });
      expect(report.isError, JSON.stringify(report.content)).toBeFalsy();
      accept.resolve();
      await expect(early).resolves.toEqual({ status: "steered" });
      await expect(steerDispatch("second", "Second assignment")).resolves.toEqual({
        status: "steered",
      });
      const rejected = steerDispatch("rejected", "Rejected assignment");
      const failed =
        outcome === "unavailable"
          ? expect(rejected).resolves.toEqual({ status: "inactive" })
          : expect(rejected).rejects.toThrow(
              outcome === "unknown"
                ? "agent_request_outcome_unknown"
                : "Could not persist submission",
            );
      await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(3));
      const rejectedReceipt = parentReportReceipt(String(steer.mock.calls[2]?.[0]));
      expect(rejectedReceipt.runToken).toBe(receipt.runToken);
      emit({ type: "turn_completed", provider: "codex", turnId: "fake-turn-0" });
      decline.resolve();
      await failed;
      await vi.waitFor(() => expect(manager.getAgent(agentId)?.lifecycle).toBe("idle"));
      const messageIds = terminal.mock.calls.map(([dispatch]) => dispatch.messageId);
      expect(messageIds).toEqual([
        expect.not.stringMatching(/^(early|second|rejected)$/),
        "second",
      ]);
      expect(observation.active(agentId)).toEqual([]);
      const retained = await manager.resolveLegacyParentReportDispatch(
        agentId,
        mainId,
        manager.getAgent(agentId)?.workspaceId,
        rejectedReceipt,
      );
      expect(retained).toMatchObject({
        hasDispatch: true,
        hasAmbiguousSource: true,
        dispatch:
          outcome === "unknown" ? { identity: rejectedReceipt, turnId: "fake-turn-0" } : undefined,
      });
      if (outcome === "unknown") {
        const late = await child.executeTool("report_to_parent", {
          status: "completed",
          summary: "Delivered despite missing steer acknowledgement",
          dispatch: rejectedReceipt,
        });
        expect(late.isError, JSON.stringify(late.content)).toBeFalsy();
      }
      emit({ type: "turn_completed", provider: "codex", turnId: "fake-turn-0" });
      await manager.flush();
      expect(terminal).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      accept.resolve();
      decline.resolve();
      childHold.resolve();
      mainHold.resolve();
    }
  },
);

test.each([
  { topic: false, report: true, canceled: false },
  { topic: false, report: false, canceled: false },
  { topic: true, report: true, canceled: false },
  { topic: true, report: false, canceled: false },
  { topic: false, report: false, canceled: true },
  { topic: true, report: false, canceled: true },
])(
  "permission resumes the same dispatch once ($topic, report=$report, canceled=$canceled)",
  async ({ topic, report, canceled }) => {
    const mainHold = deferred();
    const originalHold = deferred();
    const followupHold = deferred();
    const prompts = new Map<string, string>();
    const reminders: string[] = [];
    const { client, manager, createChild } = await parentDispatchScenario(topic, {
      beforeTurnComplete(prompt) {
        const text = String(prompt);
        if (text.includes("Keep Main Control")) return mainHold.promise;
        if (text.includes("Request specialist permission")) {
          prompts.set("original", text);
          return originalHold.promise;
        }
        if (text.includes("Continue the permitted assignment")) {
          prompts.set("followup", text);
          return followupHold.promise;
        }
        if (text.includes("Missing parent report:")) reminders.push(text);
        return Promise.resolve();
      },
    });
    const observation = manager.observeMissingParentReports();
    const terminal = vi.fn();
    const unsubscribe = observation.subscribe(terminal);
    try {
      const { agentId, child, emit } = await createChild("Request specialist permission");
      await vi.waitFor(() => expect(prompts.has("original")).toBe(true));
      const original = parentReportReceipt(prompts.get("original")!);
      const session = manager.getAgent(agentId)?.session;
      if (!session) throw new Error("Missing live session");
      const request: AgentPermissionRequest = {
        id: "approval",
        provider: "codex",
        name: "Review",
        kind: "tool",
      };
      vi.spyOn(session, "respondToPermission").mockImplementation(async () => {
        if (canceled)
          emit({
            type: "turn_canceled",
            provider: "codex",
            turnId: "fake-turn-0",
            reason: "interrupted",
          });
        else originalHold.resolve();
        await vi.waitFor(() =>
          expect(manager.getAgent(agentId)?.lastTurnCompletion?.event).toMatchObject({
            turnId: "fake-turn-0",
            type: canceled ? "turn_canceled" : "turn_completed",
          }),
        );
        return { followUpPrompt: "Continue the permitted assignment" };
      });
      emit({ type: "permission_requested", provider: "codex", request, turnId: "fake-turn-0" });
      await vi.waitFor(() => expect(manager.getPendingPermissions(agentId)).toHaveLength(1));
      const [pending] = manager.getPendingPermissions(agentId);
      await client.respondToPermissionAndWait(agentId, pending!.id, { behavior: "allow" });
      if (canceled) {
        await manager.flush();
        expect(prompts.has("followup")).toBe(false);
        expect(observation.active(agentId)).toEqual([]);
        expect(terminal).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            messageId: original.messageId,
            runToken: original.runToken,
            turnId: "fake-turn-0",
          }),
          "canceled",
        );
        return;
      }
      await vi.waitFor(() => expect(prompts.has("followup")).toBe(true));
      const followup = parentReportReceipt(prompts.get("followup")!);
      expect(followup).toEqual({ messageId: original.messageId, runToken: expect.any(String) });
      expect(followup.runToken).not.toBe(original.runToken);
      expect(manager.captureDelegationReport(agentId)).toEqual(followup);
      expect(terminal).not.toHaveBeenCalled();
      if (report) {
        const result = await child.executeTool("report_to_parent", {
          status: "completed",
          summary: "Completed the permitted assignment",
          dispatch: followup,
        });
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      }
      followupHold.resolve();
      await vi.waitFor(() => expect(manager.getAgent(agentId)?.lifecycle).toBe("idle"));
      mainHold.resolve();
      if (report) {
        await manager.flush();
        expect(terminal).not.toHaveBeenCalled();
        expect(reminders).toEqual([]);
      } else {
        await vi.waitFor(() => expect(reminders).toHaveLength(1), { timeout: 8000 });
        expect(terminal).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            messageId: followup.messageId,
            runToken: followup.runToken,
            turnId: "fake-turn-1",
          }),
          "ended",
        );
        expect(reminders[0]).toContain(`dispatch ${followup.messageId} (turn fake-turn-1)`);
      }
    } finally {
      unsubscribe();
      mainHold.resolve();
      originalHold.resolve();
      followupHold.resolve();
    }
  },
  15_000,
);

test("daemon startup recovers a topic dispatch from its queued receipt without a child subscription", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-delegation-restart-"));
  const staticDir = join(root, "work");
  await mkdir(staticDir);
  const options = {
    paseoHomeRoot: root,
    staticDir,
    cleanup: false,
    mcpEnabled: false,
    resumeOnStartup: false,
  };
  const before = await createTestPaseoDaemon(options);
  const setup = new DaemonClient({ url: `ws://127.0.0.1:${before.port}/ws` });
  try {
    await setup.connect();
    const { workspace, mainAgent } = await setup.createWorkspace({
      source: { kind: "directory", path: staticDir },
      title: "Recover delegation",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: staticDir } },
    });
    if (!workspace || !mainAgent) throw new Error("Missing topic");
    const child = await before.daemon.agentManager.createAgent(
      {
        provider: "codex",
        cwd: staticDir,
        title: "Recovered specialist",
        modeId: "bypassPermissions",
      },
      undefined,
      {
        workspaceId: workspace.id,
        labels: { [PARENT_AGENT_ID_LABEL]: mainAgent.id },
      },
    );
    await setup.close();
    await before.close();
    const receipts = new MessageReceipts(join(before.paseoHome, "agent-requests"));
    const message = {
      messageId: "recovered-dispatch",
      prompt: "Recover this work",
      source: { agentId: mainAgent.id },
      topicDelegation: {
        workspaceId: workspace.id,
        mainAgentId: mainAgent.id,
        rootMessageId: "recovered-root",
        rootPromptText: "Original human prompt",
      },
      activeTurnBehavior: "queue" as const,
      unarchive: false,
    };
    await expect(
      receipts.sendQueued({
        agentId: child.id,
        message,
        request: message,
        enqueue: async () => ({
          dispatched: Promise.reject(new Error("interrupted before handoff")),
        }),
        retainOnError: () => true,
      }),
    ).rejects.toThrow("interrupted before handoff");
    expect((await receipts.queuedMessages())[0]?.queued.message).toEqual(message);
    const after = await createTestPaseoDaemon(options);
    const reader = new DaemonClient({ url: `ws://127.0.0.1:${after.port}/ws` });
    try {
      await reader.connect();
      await vi.waitFor(
        async () => {
          const result = await reader.listWorkspaceTopicEntries({
            workspaceId: workspace.id,
            mainAgentId: mainAgent.id,
          });
          expect(result.anchors).toMatchObject([
            {
              rootMessageId: "recovered-root",
              rootPromptText: "Original human prompt",
              delegations: [
                {
                  messageId: message.messageId,
                  agentId: child.id,
                  title: "Recovered specialist",
                  turnId: expect.any(String),
                  status: "ended",
                },
              ],
            },
          ]);
        },
        { timeout: 8000 },
      );
      expect(await receipts.queuedMessages()).toHaveLength(0);
    } finally {
      await reader.close();
      await after.close();
    }
  } finally {
    await setup.close();
    await before.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test.each(["continue", "paused", "resumed"] as const)(
  "autopilot startup keeps the Main Control topic after %s",
  async (action) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-autopilot-restart-topic-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const staticDir = join(root, "project");
    await mkdir(staticDir);
    const held = deferred();
    const resumePrompt = action === "paused" ? "/compact" : "Continue the interrupted topic.";
    const options = {
      paseoHomeRoot: root,
      staticDir,
      cleanup: false,
      resumeOnStartup: true,
      resumePrompt,
    };
    const first = await createTestPaseoDaemon({
      ...options,
      agentClients: {
        codex: createTestAgentClient("codex", {
          onStartTurn(_prompt, _config, opts) {
            opts?.getMainControlAutopilotInstructions?.();
          },
          beforeTurnComplete: () => held.promise,
        }),
      },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    const messageId = randomUUID();
    let agentId: string;
    let workspaceId: string;
    try {
      await client.connect();
      const { workspace, mainAgent } = await client.createWorkspace({
        source: { kind: "directory", path: staticDir },
        title: "Restart original topic",
        topic: { hideFromModel: true },
        mainAgent: { config: { provider: "codex", cwd: staticDir } },
      });
      if (!workspace || !mainAgent) throw new Error("Missing Main Control");
      agentId = mainAgent.id;
      workspaceId = workspace.id;
      await client.updateMainControlAutopilot({ workspaceId, action: "enable" });
      await client.sendMessage(agentId, "Hold this turn", { messageId, waitForDispatch: true });
      const topic = { workspaceId, topicKey: `msg:${messageId}` };
      if (action !== "continue") {
        const paused = await client.updateMainControlAutopilot({ ...topic, action: "pause" });
        expect(paused.status).toBe("paused");
        expect(paused.pausePending).toBeUndefined();
        if (action === "resumed")
          await client.updateMainControlAutopilot({ ...topic, action: "resume" });
      }
    } finally {
      await client.close();
      try {
        await first.close();
      } finally {
        held.resolve();
      }
    }
    const storage = new AgentStorage(join(first.paseoHome, "agents"), createTestLogger());
    expect(await storage.get(agentId)).toMatchObject({
      resumeOnStartup: true,
      restartMainControlTopic: {
        workspaceId,
        topicKey: `msg:${messageId}`,
        generation: expect.any(Number),
      },
    });
    const start = vi.fn();
    const fake = createTestAgentClient("codex", {
      onStartTurn(prompt, _config, opts) {
        start(prompt, opts?.getMainControlAutopilotInstructions?.());
      },
    });
    const resume = vi.spyOn(fake, "resumeSession");
    const second = await createTestPaseoDaemon({ ...options, agentClients: { codex: fake } });
    try {
      await expect
        .poll(async () => (await second.daemon.agentStorage.get(agentId))?.resumeOnStartup)
        .toBe(false);
      if (action === "continue") {
        expect(start).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(resumePrompt),
          expect.stringContaining("active for this turn only"),
        );
        expect(
          second.daemon.agentManager.getTurnTopicAttribution(agentId, "fake-turn-0"),
        ).toMatchObject({
          topicKey: `msg:${messageId}`,
        });
      } else {
        expect(resume).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
      }
    } finally {
      await second.close();
    }
  },
  25_000,
);

test.each(["idle", "active", "unknown"] as const)(
  "autopilot recovers a pending stop when the provider starts %s",
  async (initialState) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-autopilot-restart-stop-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const staticDir = join(root, "project");
    await mkdir(staticDir);
    const options = { paseoHomeRoot: root, staticDir, cleanup: false };
    let scope: { workspaceId: string; topicKey: string };
    const hold = deferred();
    const first = await createTestPaseoDaemon({
      ...options,
      agentClients: {
        codex: createTestAgentClient("codex", { beforeTurnComplete: () => hold.promise }),
      },
    });
    const firstClient = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    try {
      await firstClient.connect();
      const { workspace, mainAgent } = await firstClient.createWorkspace({
        source: { kind: "directory", path: staticDir },
        title: "Restore a pending stop",
        topic: { hideFromModel: true },
        mainAgent: { config: { provider: "codex", cwd: staticDir } },
      });
      if (!workspace || !mainAgent) throw new Error("Missing Main Control");
      const messageId = randomUUID();
      scope = { workspaceId: workspace.id, topicKey: `msg:${messageId}` };
      await firstClient.updateMainControlAutopilot({ workspaceId: workspace.id, action: "enable" });
      await firstClient.sendMessage(mainAgent.id, "Hold the original turn", {
        messageId,
        waitForDispatch: true,
      });
      // Persist the checkpoint where the stop request was accepted but the provider never confirmed it.
      const checkpoint = await first.daemon.agentManager.mainControlAutopilot!.update(
        scope,
        "pause",
        undefined,
        async () => false,
      );
      expect(checkpoint).toMatchObject({ status: "paused", pausePending: true });
    } finally {
      await firstClient.close();
      try {
        await first.close();
      } finally {
        hold.resolve();
      }
    }

    const restartedProvider = createTestAgentClient("codex");
    const resume = restartedProvider.resumeSession.bind(restartedProvider);
    let providerIdle = initialState === "idle";
    vi.spyOn(restartedProvider, "resumeSession").mockImplementation(async (...args) => {
      const session = await resume(...args);
      session.canStopRuntime = async () => {
        if (providerIdle || initialState === "active") return providerIdle;
        throw new Error("Provider status unavailable");
      };
      return session;
    });
    const second = await createTestPaseoDaemon({
      ...options,
      agentClients: { codex: restartedProvider },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
    try {
      await client.connect();
      if (initialState === "idle") {
        await expect
          .poll(async () => (await client.getMainControlAutopilot(scope)).pausePending)
          .toBeUndefined();
        expect(await client.getMainControlAutopilot(scope)).toMatchObject({
          status: "paused",
          pauseReason: "manual_pause",
        });
        return;
      }
      await expect(
        client.updateMainControlAutopilot({ ...scope, action: "resume" }),
      ).rejects.toThrow("Retry the pause until the provider confirms it stopped.");
      expect(await client.updateMainControlAutopilot({ ...scope, action: "pause" })).toMatchObject({
        status: "paused",
        pausePending: true,
      });
      providerIdle = true;
      const reconciled = await client.updateMainControlAutopilot({ ...scope, action: "resume" });
      expect(reconciled.status).toBe("active");
      expect(reconciled.pausePending).toBeUndefined();
    } finally {
      await client.close();
      await second.close();
    }
  },
);

type RestartStopAuthority =
  | "same provider"
  | "replacement provider"
  | "legacy target"
  | "former main";

async function changeStoppedAgentBeforeRestart({
  authority,
  agentId,
  daemon,
}: {
  authority: RestartStopAuthority;
  agentId: string;
  daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>>;
}) {
  if (authority === "replacement provider" || authority === "former main") {
    const { agentStorage } = daemon.daemon;
    const record = await agentStorage.get(agentId);
    if (!record?.persistence) throw new Error("Missing stored provider session");
    if (authority === "former main") {
      const labels = { ...record.labels };
      delete labels[WORKSPACE_ROLE_LABEL];
      await agentStorage.upsert({ ...record, labels });
    } else {
      await agentStorage.upsert({
        ...record,
        config: { ...record.config, provider: "claude" },
        persistence: { ...record.persistence, provider: "claude" },
      });
    }
  } else if (authority === "legacy target") {
    const snapshotPath = join(daemon.paseoHome, "main-control-autopilot.json");
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    for (const stop of snapshot.pendingStops)
      for (const target of stop.targets ?? []) delete target.provider;
    await writeFile(snapshotPath, JSON.stringify(snapshot));
  }
}

test.each<RestartStopAuthority>([
  "same provider",
  "replacement provider",
  "legacy target",
  "former main",
])(
  "autopilot RPC recovers the original turn only with matching authority (%s)",
  async (authority) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-autopilot-exact-stop-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const staticDir = join(root, "project");
    await mkdir(staticDir);
    const options = { paseoHomeRoot: root, staticDir, cleanup: false };
    const hold = deferred();
    const originalTurnId = "native-original";
    const newTurnId = "native-new";
    const firstProvider = createTestAgentClient("codex", {
      beforeTurnComplete: (prompt) =>
        String(prompt).includes("Automatic original") ? hold.promise : Promise.resolve(),
    });
    const create = firstProvider.createSession.bind(firstProvider);
    vi.spyOn(firstProvider, "createSession").mockImplementation(async (...args) => {
      const session = await create(...args);
      return Object.assign(session, {
        getAutopilotTurnIdentity: () => ({
          providerSessionId: session.id!,
          turnId: originalTurnId,
        }),
      });
    });
    const first = await createTestPaseoDaemon({
      ...options,
      agentClients: { codex: firstProvider },
    });
    const firstClient = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    let scope: { workspaceId: string; topicKey: string };
    let agentId: string;
    let providerSessionId: string;
    try {
      await firstClient.connect();
      const { workspace, mainAgent } = await firstClient.createWorkspace({
        source: { kind: "directory", path: staticDir },
        title: "Recover the original turn",
        topic: { hideFromModel: true },
        mainAgent: { config: { provider: "codex", cwd: staticDir } },
      });
      if (!workspace || !mainAgent) throw new Error("Missing Main Control");
      agentId = mainAgent.id;
      const messageId = randomUUID();
      scope = { workspaceId: workspace.id, topicKey: `msg:${messageId}` };
      await firstClient.updateMainControlAutopilot({ workspaceId: workspace.id, action: "enable" });
      const { agentManager, agentStorage } = first.daemon;
      await firstClient.sendMessage(agentId, "Create a topic", {
        messageId,
        waitForDispatch: true,
      });
      await expect.poll(() => agentManager.hasInFlightRun(agentId)).toBe(false);
      const started = await sendPromptToAgent({
        agentId,
        agentManager,
        agentStorage,
        logger: createTestLogger(),
        unarchive: false,
        prompt: "Automatic original",
        runOptions: restartRecoveryRunOptions(undefined, { ...scope, rootMessageId: messageId }),
      });
      if (started.disposition !== "turn_started") throw new Error("Missing automatic turn");
      await started.started;
      const live = agentManager.getAgent(agentId);
      if (!live?.persistence) throw new Error("Missing provider session");
      providerSessionId = live.persistence.sessionId;
      // An open approval makes the original stop unconfirmed without waiting for a timeout.
      live.pendingPermissions.set("held-approval", {
        id: "held-approval",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
      });
      const paused = await firstClient.updateMainControlAutopilot({ ...scope, action: "pause" });
      expect(paused).toMatchObject({ status: "paused", pausePending: true });
    } finally {
      await firstClient.close();
      try {
        await first.close();
      } finally {
        hold.resolve();
      }
    }

    await changeStoppedAgentBeforeRestart({ authority, agentId, daemon: first });

    let originalEnded = authority === "former main";
    const emit = Promise.withResolvers<(event: AgentStreamEvent) => void>();
    const interrupt = vi.fn();
    const probe = vi.fn(
      async (turns: readonly string[]) =>
        new Set(originalEnded ? turns.filter((turnId) => turnId === originalTurnId) : []),
    );
    const restartedProviderId = authority === "replacement provider" ? "claude" : "codex";
    const idleProbe = vi.fn(async () => authority !== "same provider");
    const restartedProvider = createTestAgentClient(restartedProviderId, {
      onInterrupt: interrupt,
    });
    const resume = restartedProvider.resumeSession.bind(restartedProvider);
    vi.spyOn(restartedProvider, "resumeSession").mockImplementation(async (...args) => {
      const session = await resume(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) => {
        emit.resolve(callback);
        return subscribe(callback);
      };
      return Object.assign(session, {
        confirmAutopilotSessionIdle: idleProbe,
        confirmAutopilotTurnsEnded: probe,
      });
    });
    const second = await createTestPaseoDaemon({
      ...options,
      agentClients: { [restartedProviderId]: restartedProvider },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
    try {
      await client.connect();
      const { agentManager } = second.daemon;
      if (authority === "former main") {
        await expect.poll(() => agentManager.mainControlAutopilot!.getRestoredStops()).toEqual([]);
        expect(probe).toHaveBeenCalledWith([originalTurnId]);
        expect(interrupt).not.toHaveBeenCalled();
        return;
      }
      expect(agentManager.mainControlAutopilot!.getRestoredStops()).toEqual([
        {
          ...scope,
          generation: expect.any(Number),
          targets: [
            {
              agentId,
              provider: authority === "legacy target" ? "" : "codex",
              providerSessionId,
              turnId: originalTurnId,
            },
          ],
        },
      ]);
      if (authority !== "same provider") {
        await expect(
          client.updateMainControlAutopilot({ ...scope, action: "resume" }),
        ).rejects.toThrow("Retry the pause until the provider confirms it stopped.");
        expect(probe).not.toHaveBeenCalled();
        expect(idleProbe).not.toHaveBeenCalled();
        expect(interrupt).not.toHaveBeenCalled();
        return;
      }
      (await emit.promise)({ type: "turn_started", provider: "codex", turnId: newTurnId });
      await expect.poll(() => agentManager.getAgent(agentId)?.activeTurnId).toBe(newTurnId);
      await expect(
        client.updateMainControlAutopilot({ ...scope, action: "resume" }),
      ).rejects.toThrow("Retry the pause until the provider confirms it stopped.");
      expect(await client.updateMainControlAutopilot({ ...scope, action: "pause" })).toMatchObject({
        status: "paused",
        pausePending: true,
      });
      originalEnded = true;
      const restored = await client.updateMainControlAutopilot({ ...scope, action: "resume" });
      expect(restored.status).toBe("active");
      expect(restored.pausePending).toBeUndefined();
      expect(
        probe.mock.calls.every(([turns]) => turns.length === 1 && turns[0] === originalTurnId),
      ).toBe(true);
      expect(agentManager.getAgent(agentId)?.activeTurnId).toBe(newTurnId);
      expect(interrupt).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await second.close();
    }
  },
);

test.each(["exact original approval", "legacy approval ID"] as const)(
  "autopilot permission RPC keeps a restored workspace approval separate from a reused topic ID (%s)",
  async (evidence) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-autopilot-restart-approval-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const staticDir = join(root, "project");
    await mkdir(staticDir);
    const options = { paseoHomeRoot: root, staticDir, cleanup: false };
    const first = await createTestPaseoDaemon({
      ...options,
      agentClients: { codex: createTestAgentClient("codex") },
    });
    const firstClient = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    let scope: { workspaceId: string };
    let agentId: string;
    let topicKey: string;
    let sessionId: string;
    let oldGate: string;
    let liveGate: string;
    try {
      await firstClient.connect();
      const { workspace, mainAgent } = await firstClient.createWorkspace({
        source: { kind: "directory", path: staticDir },
        title: "Restore permissions",
        topic: { hideFromModel: true },
        mainAgent: { config: { provider: "codex", cwd: staticDir } },
      });
      if (!workspace || !mainAgent) throw new Error("Missing Main Control");
      scope = { workspaceId: workspace.id };
      agentId = mainAgent.id;
      const messageId = randomUUID();
      topicKey = `msg:${messageId}`;
      await firstClient.updateMainControlAutopilot({ ...scope, action: "enable" });
      await firstClient.sendMessage(agentId, "Create a topic", {
        messageId,
        waitForDispatch: true,
      });
      const persistence = first.daemon.agentManager.getAgent(agentId)?.persistence;
      if (!persistence) throw new Error("Missing provider session");
      sessionId = persistence.sessionId;
      await firstClient.updateMainControlAutopilot({ ...scope, topicKey, action: "enable" });
      const store = first.daemon.agentManager.mainControlAutopilot!;
      const gateId = (id: string, turnId: string | null) =>
        autopilotGateId(
          "permission",
          agentId,
          id,
          randomUUID(),
          "v1",
          persistence.provider,
          sessionId,
          JSON.stringify(turnId),
          JSON.stringify([scope.workspaceId, null]),
        );
      oldGate =
        evidence === "exact original approval"
          ? gateId("reused", "original-native-turn")
          : autopilotGateId("permission", agentId, "reused");
      liveGate = gateId("live", null);
      await store.registerGate(scope, oldGate);
      await store.registerGate(scope, liveGate);
    } finally {
      await firstClient.close();
      await first.close();
    }

    const request: AgentPermissionRequest = {
      id: "live",
      provider: "codex",
      name: "CodexBash",
      kind: "tool",
      metadata: { scope: "workspace" },
    };
    const restartedProvider = createTestAgentClient("codex");
    const resume = restartedProvider.resumeSession.bind(restartedProvider);
    const pending = new Map([[request.id, request]]);
    const emit = Promise.withResolvers<(event: AgentStreamEvent) => void>();
    let originalTurnEnded = false;
    const probeStarted = deferred();
    const confirmIdle = deferred();
    const confirmTurns = vi.fn(
      async () => new Set(originalTurnEnded ? ["original-native-turn"] : []),
    );
    const respond = vi.fn(async (id: string) => {
      pending.delete(id);
    });
    vi.spyOn(restartedProvider, "resumeSession").mockImplementation(async (...args) => {
      const session = await resume(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) => {
        emit.resolve(callback);
        return subscribe(callback);
      };
      session.canStopRuntime = async () => {
        probeStarted.resolve();
        await confirmIdle.promise;
        return false;
      };
      session.getPendingPermissions = () => [...pending.values()];
      session.respondToPermission = respond;
      return Object.assign(session, {
        confirmAutopilotTurnsEnded: confirmTurns,
        hasResolvedAutopilotPermission: (requestId: string) => requestId === "reused",
      });
    });
    const second = await createTestPaseoDaemon({
      ...options,
      agentClients: { codex: restartedProvider },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
    try {
      await client.connect();
      const store = second.daemon.agentManager.mainControlAutopilot!;
      await probeStarted.promise;
      expect(await client.getMainControlAutopilot({ ...scope, topicKey })).toMatchObject({
        pauseReason: "redline_gate",
      });
      expect(store.getRestoredPermissionGates()).toHaveLength(2);
      const manager = second.daemon.agentManager;
      const publish = await emit.promise;
      const turnId = "different-native-turn";
      publish({ type: "turn_started", provider: "codex", turnId });
      await expect.poll(() => manager.getAgent(agentId)?.activeTurnId).toBe(turnId);
      expect(
        manager.setActiveTurnTopicAttribution(
          agentId,
          {
            topicKey,
            rootMessageId: topicKey.slice(4),
          },
          turnId,
        ),
      ).toBeTruthy();
      const reused = {
        ...request,
        id: "reused",
        metadata: { threadId: sessionId, turnId },
      };
      pending.set(reused.id, reused);
      publish({ type: "permission_requested", provider: "codex", turnId, request: reused });
      await expect
        .poll(
          () =>
            manager
              .getPendingPermissions(agentId)
              .find(({ metadata }) => metadata?.turnId === turnId)?.id,
        )
        .toBeDefined();
      confirmIdle.resolve();
      await expect(
        client.updateMainControlAutopilot({ ...scope, topicKey, action: "resume" }),
      ).rejects.toThrow("Resolve the pending authorization");
      const topicApproval = manager
        .getPendingPermissions(agentId)
        .find(({ metadata }) => metadata?.turnId === turnId)!;
      await client.respondToPermissionAndWait(agentId, topicApproval.id, { behavior: "deny" });
      expect(respond).toHaveBeenCalledWith("reused", expect.objectContaining({ behavior: "deny" }));
      expect(store.getRestoredPermissionGates().map(({ id }) => id)).toEqual([oldGate, liveGate]);
      expect(await client.getMainControlAutopilot(scope)).toMatchObject({
        pauseReason: "redline_gate",
      });
      await expect(
        client.updateMainControlAutopilot({ ...scope, topicKey, action: "resume" }),
      ).rejects.toThrow("Resolve the pending authorization");
      const liveApproval = manager
        .getPendingPermissions(agentId)
        .find(({ metadata }) => metadata?.scope === "workspace")!;
      await client.respondToPermissionAndWait(agentId, liveApproval.id, { behavior: "deny" });
      await expect
        .poll(() => store.getRestoredPermissionGates().map(({ id }) => id))
        .toEqual([oldGate]);
      if (evidence === "legacy approval ID") {
        expect(confirmTurns).not.toHaveBeenCalled();
        return;
      }
      expect(confirmTurns).toHaveBeenCalledWith(["original-native-turn"]);
      originalTurnEnded = true;
      expect(
        await client.updateMainControlAutopilot({ ...scope, topicKey, action: "resume" }),
      ).toMatchObject({ status: "active" });
    } finally {
      confirmIdle.resolve();
      await client.close();
      await second.close();
    }
  },
);

test.each([
  "different turn",
  "unknown approval turn",
  "unknown canceled turn",
  "still pending",
  "pending list unavailable",
  "expired",
] as const)("canceling an active turn preserves unrelated approvals (%s)", async (scenario) => {
  const codex = createTestAgentClient("codex");
  const create = codex.createSession.bind(codex);
  const events = Promise.withResolvers<(event: AgentStreamEvent) => void>();
  const canceledTurn = "canceled-turn";
  const request: AgentPermissionRequest = {
    id: "workspace-approval",
    provider: "codex",
    name: "Workspace approval",
    kind: "question",
    metadata: { scope: "workspace" },
  };
  let readFailure = false;
  let pending: AgentPermissionRequest[] = [];
  vi.spyOn(codex, "createSession").mockImplementation(async (...args) => {
    const session = await create(...args);
    const subscribe = session.subscribe.bind(session);
    session.subscribe = (callback) => {
      events.resolve(callback);
      return subscribe(callback);
    };
    session.getPendingPermissions = () => {
      if (readFailure) throw new Error("Pending approvals unavailable");
      return pending;
    };
    return session;
  });
  const daemon = await createTestPaseoDaemon({ agentClients: { codex } });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const { workspace, mainAgent } = await client.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Workspace authorization",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    if (!workspace || !mainAgent) throw new Error("Missing Main Control");
    const scope = { workspaceId: workspace.id };
    await client.updateMainControlAutopilot({ ...scope, action: "enable" });
    const publish = await events.promise;
    const manager = daemon.daemon.agentManager;
    publish({ type: "turn_started", provider: "codex", turnId: canceledTurn });
    await expect.poll(() => manager.getAgent(mainAgent.id)?.activeTurnId).toBe(canceledTurn);
    let approvalTurnId: string | undefined = canceledTurn;
    if (scenario === "unknown approval turn") approvalTurnId = undefined;
    if (scenario === "different turn") approvalTurnId = "different-turn";
    pending = [request];
    publish({
      type: "permission_requested",
      provider: "codex",
      request,
      turnId: approvalTurnId,
    });
    await expect
      .poll(() => client.getMainControlAutopilot(scope))
      .toMatchObject({ status: "paused", pauseReason: "redline_gate" });
    expect(manager.getPendingPermissions(mainAgent.id)).toHaveLength(1);
    pending = scenario === "still pending" ? [request] : [];
    readFailure = scenario === "pending list unavailable";
    publish({
      type: "turn_canceled",
      provider: "codex",
      reason: "interrupted",
      turnId: scenario === "unknown canceled turn" ? undefined : canceledTurn,
    });
    await expect.poll(() => manager.hasInFlightRun(mainAgent.id)).toBe(false);
    const resume = client.updateMainControlAutopilot({ ...scope, action: "resume" });
    if (scenario === "expired") {
      await expect(resume).resolves.toMatchObject({ status: "active" });
      expect(manager.getPendingPermissions(mainAgent.id)).toEqual([]);
    } else {
      await expect(resume).rejects.toThrow("Resolve the pending authorization");
      expect(manager.getPendingPermissions(mainAgent.id).map(({ id }) => id)).toEqual([request.id]);
      expect(await client.getMainControlAutopilot(scope)).toMatchObject({
        status: "paused",
        pauseReason: "redline_gate",
      });
    }
  } finally {
    await client.close();
    await daemon.close();
  }
});

test("Claude Stop keeps the topic approval when the SDK rejects interruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-claude-stop-approval-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const launch = Promise.withResolvers<ClaudeQueryInput>();
  const closeQuery = deferred();
  const interrupt = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("SDK stop failed"))
    .mockResolvedValueOnce(undefined);
  const sessionId = randomUUID();
  const queryFactory: ClaudeQueryFactory = (input) => {
    launch.resolve(input);
    return {
      interrupt,
      close: closeQuery.resolve,
      return: async () => closeQuery.resolve(),
      applyFlagSettings: async () => undefined,
      [Symbol.asyncIterator]: async function* () {
        yield {
          type: "system",
          subtype: "init",
          permissionMode: "default",
          model: "claude-sonnet-4-6",
          session_id: sessionId,
          uuid: randomUUID(),
        };
        await closeQuery.promise;
      },
    } as unknown as ReturnType<ClaudeQueryFactory>;
  };
  const claude = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => process.execPath,
    resolveVersion: async () => "2.1.220",
  });
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    agentClients: { claude },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const { workspace, mainAgent } = await client.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Stop with an approval",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "claude", cwd: daemon.staticDir } },
    });
    if (!workspace || !mainAgent) throw new Error("Missing Main Control");
    const messageId = randomUUID();
    const scope = { workspaceId: workspace.id };
    const topic = { ...scope, topicKey: `msg:${messageId}` };
    await client.updateMainControlAutopilot({ ...scope, action: "enable" });
    await client.sendMessage(mainAgent.id, "Start the topic", { messageId, waitForDispatch: true });
    const manager = daemon.daemon.agentManager;
    await expect.poll(() => manager.getAgent(mainAgent.id)?.persistence?.sessionId).toBe(sessionId);
    const { options } = await launch.promise;
    const signal = new AbortController();
    const permission = options.canUseTool!(
      "Bash",
      { command: "pwd" },
      {
        signal: signal.signal,
        toolUseID: "ordinary-approval",
      },
    ).catch((error) => error);
    await expect
      .poll(() => client.getMainControlAutopilot(topic))
      .toMatchObject({ pauseReason: "redline_gate" });
    await expect(client.cancelAgent(mainAgent.id)).rejects.toThrow(
      "cancellation was not acknowledged",
    );
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(manager.getPendingPermissions(mainAgent.id)).toHaveLength(1);
    expect(await client.getMainControlAutopilot(topic)).toMatchObject({
      pauseReason: "redline_gate",
    });
    // The SDK can withdraw its callback without confirming the turn ended.
    signal.abort();
    await expect(permission).resolves.toEqual(new Error("Permission request aborted"));
    await expect(client.updateMainControlAutopilot({ ...topic, action: "resume" })).rejects.toThrow(
      "Resolve the pending authorization",
    );
    await client.cancelAgent(mainAgent.id);
    expect(interrupt).toHaveBeenCalledTimes(2);
    await expect(
      client.updateMainControlAutopilot({ ...topic, action: "resume" }),
    ).resolves.toMatchObject({ status: "active" });
    expect(manager.getPendingPermissions(mainAgent.id)).toEqual([]);
  } finally {
    closeQuery.resolve();
    await client.close();
    await daemon.close();
  }
});

test.each([
  "idle transcript",
  "idle transcript without final newline",
  "idle transcript with trailing blank lines",
  "truncated tail transcript",
  "malformed tail transcript with trailing blank lines",
  "missing transcript",
  "unmatched transcript",
  "unfinished transcript",
  "busy",
  "pending",
  "different session",
  "missing session",
  "pending list unavailable",
  "approval reused during storage write",
] as const)(
  "restarts with a Claude topic approval without a native turn (%s)",
  async (evidence) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-claude-approval-restart-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const staticDir = join(root, "project");
    await mkdir(staticDir);
    const options = { paseoHomeRoot: root, staticDir, cleanup: false };
    const hold = deferred();
    const claude = createTestAgentClient("claude", { beforeTurnComplete: () => hold.promise });
    const create = claude.createSession.bind(claude);
    const events = Promise.withResolvers<(event: AgentStreamEvent) => void>();
    vi.spyOn(claude, "createSession").mockImplementation(async (...args) => {
      const session = await create(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) => {
        events.resolve(callback);
        return subscribe(callback);
      };
      return session;
    });
    const first = await createTestPaseoDaemon({ ...options, agentClients: { claude } });
    const firstClient = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    let topic: { workspaceId: string; topicKey: string };
    let sessionId: string;
    let agentId: string;
    const request: AgentPermissionRequest = {
      id: "claude-approval",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: { toolUseId: "ordinary-claude-tool" },
    };
    try {
      await firstClient.connect();
      const { workspace, mainAgent } = await firstClient.createWorkspace({
        source: { kind: "directory", path: staticDir },
        title: "Claude topic authorization",
        topic: { hideFromModel: true },
        mainAgent: { config: { provider: "claude", cwd: staticDir } },
      });
      if (!workspace || !mainAgent) throw new Error("Missing Main Control");
      agentId = mainAgent.id;
      const messageId = randomUUID();
      topic = { workspaceId: workspace.id, topicKey: `msg:${messageId}` };
      const scope = { workspaceId: workspace.id };
      await firstClient.updateMainControlAutopilot({ ...scope, action: "enable" });
      await firstClient.sendMessage(mainAgent.id, "Start a topic", {
        messageId,
        waitForDispatch: true,
      });
      const turnId = first.daemon.agentManager.getAgent(mainAgent.id)?.activeForegroundTurnId;
      if (!turnId) throw new Error("Missing live turn");
      const persistence = first.daemon.agentManager.getAgent(mainAgent.id)?.persistence;
      if (!persistence) throw new Error("Missing provider session");
      sessionId = persistence.sessionId;
      (await events.promise)({ type: "permission_requested", provider: "claude", request, turnId });
      await expect
        .poll(() => firstClient.getMainControlAutopilot(topic))
        .toMatchObject({ status: "paused", pauseReason: "redline_gate" });
      expect(await firstClient.getMainControlAutopilot(scope)).toMatchObject({ status: "active" });
    } finally {
      hold.resolve();
      await firstClient.close();
      await first.close();
    }

    const claudeConfigDir = join(root, "claude-config");
    const coldAdapter = evidence.includes("transcript");
    const idleTranscript = evidence.startsWith("idle transcript");
    const queryFactory = vi.fn<ClaudeQueryFactory>(() => {
      throw new Error("Cold recovery should only read Claude history");
    });
    const restarted = coldAdapter
      ? new ClaudeAgentClient({
          logger: createTestLogger(),
          queryFactory,
          resolveBinary: async () => process.execPath,
          resolveVersion: async () => "2.1.220",
        })
      : createTestAgentClient("claude");
    if (coldAdapter && evidence !== "missing transcript") {
      const dir = claudeProjectDirSync(staticDir, { configDir: claudeConfigDir });
      await mkdir(dir, { recursive: true });
      const record = JSON.stringify({
        uuid: randomUUID(),
        type: "assistant",
        sessionId: evidence === "unmatched transcript" ? randomUUID() : sessionId,
        message: {
          stop_reason: evidence === "unfinished transcript" ? "tool_use" : "end_turn",
          content: [{ type: "text", text: "Restored Claude history" }],
        },
      });
      const transcriptSuffixes: Partial<Record<typeof evidence, string>> = {
        "idle transcript without final newline": "",
        "idle transcript with trailing blank lines": "\n\n \t\r\n",
        "truncated tail transcript": '\n{"type":"user"',
        "malformed tail transcript with trailing blank lines": "\nnot-json\n\n \t\r\n",
      };
      const suffix = transcriptSuffixes[evidence] ?? "\n";
      await writeFile(join(dir, `${sessionId}.jsonl`), record + suffix);
    }
    const resumeSession = restarted.resumeSession.bind(restarted);
    const idleProbeStarted = deferred();
    const finishIdleProbe = deferred();
    const confirmIdle = vi.fn(async () => {
      idleProbeStarted.resolve();
      if (evidence === "pending") await finishIdleProbe.promise;
      return evidence === "busy" ? undefined : () => !pendingRequest;
    });
    // A different request arrives while the idle probe is in flight.
    const pending = { ...request, id: "another-approval" };
    let pendingRequest: AgentPermissionRequest | undefined;
    const eventsFromRestart = Promise.withResolvers<(event: AgentStreamEvent) => void>();
    vi.spyOn(restarted, "resumeSession").mockImplementation(async (...args) => {
      const [handle] = args;
      const session = await resumeSession(handle, args[1], {
        ...args[2],
        env: { ...args[2]?.env, CLAUDE_CONFIG_DIR: claudeConfigDir },
      });
      if (coldAdapter) return session;
      if (evidence === "different session")
        session.describePersistence = () => ({ ...handle, sessionId: "replacement-session" });
      if (evidence === "missing session") session.describePersistence = () => null;
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) => {
        eventsFromRestart.resolve(callback);
        return subscribe(callback);
      };
      session.confirmAutopilotApprovalSessionIdle = confirmIdle;
      session.getPendingPermissions = () => {
        if (evidence === "pending list unavailable") throw new Error("Pending list unavailable");
        return pendingRequest ? [pendingRequest] : [];
      };
      return session;
    });
    const writeEntered = deferred();
    const finishWrite = deferred();
    const originalWrite = fs.writeFile.bind(fs);
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (
        evidence === "approval reused during storage write" &&
        String(args[0]).includes(".main-control-autopilot.json.") &&
        JSON.parse(String(args[1])).gates.length === 0
      ) {
        writeEntered.resolve();
        await finishWrite.promise;
      }
      return originalWrite(...args);
    });
    onTestFinished(() => writeSpy.mockRestore());
    const second = await createTestPaseoDaemon({ ...options, agentClients: { claude: restarted } });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
    try {
      await client.connect();
      const manager = second.daemon.agentManager;
      const store = manager.mainControlAutopilot!;
      if (evidence === "pending") {
        await idleProbeStarted.promise;
        pendingRequest = pending;
        finishIdleProbe.resolve();
      }
      if (evidence === "approval reused during storage write") {
        await writeEntered.promise;
        const emit = await eventsFromRestart.promise;
        pendingRequest = request;
        emit({ type: "permission_requested", provider: "claude", request });
        await expect.poll(() => manager.getPendingPermissions(agentId)).toHaveLength(1);
        pendingRequest = undefined;
        emit({
          type: "permission_resolved",
          provider: "claude",
          requestId: request.id,
          resolution: { behavior: "deny" },
        });
        await expect.poll(() => manager.getPendingPermissions(agentId)).toEqual([]);
        finishWrite.resolve();
        // This unrelated write waits behind the original recovery transaction.
        const barrier = autopilotGateId("permission", "test-write-barrier");
        await store.registerGate({ workspaceId: topic.workspaceId }, barrier);
        await store.resolveGate(barrier);
        expect(store.getRestoredPermissionGates()).toHaveLength(1);
        expect(await client.getMainControlAutopilot(topic)).toMatchObject({
          pauseReason: "redline_gate",
        });
        return;
      }
      if (idleTranscript) {
        await expect.poll(() => store.getRestoredPermissionGates()).toEqual([]);
      }
      const resume = client.updateMainControlAutopilot({ ...topic, action: "resume" });
      if (idleTranscript) {
        await expect(resume).resolves.toMatchObject({ status: "active" });
      } else {
        await expect(resume).rejects.toThrow("Resolve the pending authorization");
        expect(store.getRestoredPermissionGates()).toHaveLength(1);
        expect(await client.getMainControlAutopilot(topic)).toMatchObject({
          status: "paused",
          pauseReason: "redline_gate",
        });
      }
      if (coldAdapter) {
        const snapshot = JSON.parse(
          await readFile(join(second.paseoHome, "main-control-autopilot.json"), "utf8"),
        );
        expect(snapshot.gates).toHaveLength(idleTranscript ? 0 : 1);
      }
      expect(queryFactory).not.toHaveBeenCalled();
    } finally {
      finishIdleProbe.resolve();
      finishWrite.resolve();
      await client.close();
      await second.close();
    }
  },
);

test("autopilot scopes an early Codex approval after its native turn is identified", async () => {
  const appServer = createFakeCodexAppServer({
    "collaborationMode/list": () => ({
      data: [{ name: "Default", mode: "default", developer_instructions: "Base policy" }],
    }),
  });
  const codexClient = createTestAgentClient("codex");
  const created = Promise.withResolvers<CodexAppServerAgentSession>();
  vi.spyOn(codexClient, "createSession").mockImplementation(async (config) => {
    const session = new CodexAppServerAgentSession(
      config,
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    created.resolve(session);
    return session;
  });
  const daemon = await createTestPaseoDaemon({ agentClients: { codex: codexClient } });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const { workspace, mainAgent } = await client.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Early Codex approval",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    if (!workspace || !mainAgent) throw new Error("Missing Main Control");
    const manager = daemon.daemon.agentManager;
    const scope = { workspaceId: workspace.id };
    const siblingId = randomUUID();
    const sibling = { ...scope, topicKey: `msg:${siblingId}` };
    await client.sendMessage(mainAgent.id, "Sibling topic", {
      messageId: siblingId,
      waitForDispatch: true,
    });
    const session = await created.promise;
    appServer.startsTurn({ threadId: "thread-1", turnId: "sibling" });
    appServer.completeTurn();
    await expect.poll(() => manager.hasInFlightRun(mainAgent.id)).toBe(false);
    await client.updateMainControlAutopilot({ ...scope, action: "enable" });

    const targetId = randomUUID();
    const target = { ...scope, topicKey: `msg:${targetId}` };
    await client.sendMessage(mainAgent.id, "Target topic", {
      messageId: targetId,
      waitForDispatch: true,
    });
    const active = { status: "active" };
    const gated = { status: "paused", pauseReason: "redline_gate" };
    appServer.requestCommandApproval({
      itemId: "early",
      threadId: "thread-1",
      turnId: "target-native",
      command: "pwd",
    });
    await expect
      .poll(() => session.getPendingPermissions().map(({ id }) => id))
      .toEqual(["permission-early"]);
    expect(await client.getMainControlAutopilot(sibling)).toMatchObject(active);
    expect(await client.getMainControlAutopilot(scope)).toMatchObject(active);
    appServer.startsTurn({ threadId: "thread-1", turnId: "target-native" });
    await expect.poll(() => client.getMainControlAutopilot(target)).toMatchObject(gated);
    expect(await client.getMainControlAutopilot(sibling)).toMatchObject(active);
    expect(await client.getMainControlAutopilot(scope)).toMatchObject(active);

    appServer.requestMcpElicitation({
      threadId: "thread-1",
      turnId: null,
      serverName: "browser",
      message: "Approve workspace action?",
      requestedSchema: { type: "object", properties: {} },
    });
    await expect.poll(() => client.getMainControlAutopilot(scope)).toMatchObject(gated);
    expect(await client.getMainControlAutopilot(sibling)).toMatchObject(gated);
    expect(await client.getMainControlAutopilot(target)).toMatchObject(gated);
    appServer.assertNoErrors();
  } finally {
    await client.close();
    await daemon.close();
  }
});

test("autopilot attributes metadata-only Codex approvals to the originating topic", async () => {
  const hold = deferred();
  const testProvider = createTestAgentClient("codex", { beforeTurnComplete: () => hold.promise });
  const create = testProvider.createSession.bind(testProvider);
  const capture = Promise.withResolvers<(event: AgentStreamEvent) => void>();
  vi.spyOn(testProvider, "createSession").mockImplementation(async (...args) => {
    const session = await create(...args);
    const subscribe = session.subscribe.bind(session);
    session.subscribe = (callback) => {
      capture.resolve(callback);
      return subscribe(callback);
    };
    return session;
  });
  const daemon = await createTestPaseoDaemon({ agentClients: { codex: testProvider } });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const { workspace, mainAgent } = await client.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
      title: "Codex approval scope",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    });
    if (!workspace || !mainAgent) throw new Error("Missing Main Control");
    const scope = { workspaceId: workspace.id };
    const messageId = randomUUID();
    const topic = { ...scope, topicKey: `msg:${messageId}` };
    await client.updateMainControlAutopilot({ ...scope, action: "enable" });
    await client.sendMessage(mainAgent.id, "Hold this topic", { messageId, waitForDispatch: true });
    const live = daemon.daemon.agentManager.getAgent(mainAgent.id);
    if (!live?.persistence || !live.activeForegroundTurnId) throw new Error("Missing live turn");
    const emit = await capture.promise;
    emit({
      type: "permission_requested",
      provider: "codex",
      request: {
        id: "metadata-only",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
        metadata: { threadId: live.persistence.sessionId, turnId: live.activeForegroundTurnId },
      },
    });
    await expect
      .poll(() => client.getMainControlAutopilot(topic))
      .toMatchObject({
        status: "paused",
        pauseReason: "redline_gate",
      });
    expect(await client.getMainControlAutopilot(scope)).toMatchObject({ status: "active" });
  } finally {
    hold.resolve();
    await client.close();
    await daemon.close();
  }
});

test.each(["report", "reminder"] as const)(
  "daemon startup recovers an accepted delegation and sends a %s for the new run",
  assertRecoveredDispatchReport,
  35_000,
);

async function assertRecoveredDispatchReport(recoveryCase: "report" | "reminder") {
  const root = await mkdtemp(join(tmpdir(), "paseo-accepted-delegation-"));
  const staticDir = join(root, "work");
  await mkdir(staticDir);
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const held = new Map([
    ["First topic request", deferred()],
    ["Second topic request", deferred()],
    ["Keep the second dispatch running", deferred()],
    ["Continue the interrupted work.", deferred()],
  ]);
  const catalogs = new Map<string, PaseoToolCatalog>();
  const sentPrompts: string[] = [];
  const promptText = (prompt: AgentPromptInput) =>
    typeof prompt === "string" ? prompt : JSON.stringify(prompt);
  const fake = createTestAgentClient("codex", {
    onStartTurn(prompt) {
      sentPrompts.push(promptText(prompt));
    },
    beforeTurnComplete(prompt) {
      const text = promptText(prompt);
      return (
        [...held].find(([fragment]) => text.includes(fragment))?.[1].promise ?? Promise.resolve()
      );
    },
  });
  fake.capabilities = { ...fake.capabilities, supportsNativePaseoTools: true };
  const create = fake.createSession.bind(fake);
  fake.createSession = (config, context, options) => {
    if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
    return create(config, context, options);
  };
  const resume = fake.resumeSession.bind(fake);
  fake.resumeSession = (handle, overrides, context) => {
    if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
    return resume(handle, overrides, context);
  };
  const options = {
    paseoHomeRoot: root,
    staticDir,
    cleanup: false,
    resumeOnStartup: true,
    resumePrompt: "Continue the interrupted work.",
    agentClients: { codex: fake },
  };
  const before = await createTestPaseoDaemon(options);
  const setup = new DaemonClient({ url: `ws://127.0.0.1:${before.port}/ws` });
  try {
    await setup.connect();
    const { workspace, mainAgent } = await setup.createWorkspace({
      source: { kind: "directory", path: staticDir },
      title: "Recover accepted delegation",
      topic: { hideFromModel: true },
      mainAgent: { config: { provider: "codex", cwd: staticDir, modeId: "bypassPermissions" } },
    });
    if (!workspace || !mainAgent) throw new Error("Missing topic");
    const scope = { workspaceId: workspace.id, mainAgentId: mainAgent.id };
    const list = (client: DaemonClient) => client.listWorkspaceTopicEntries(scope);
    await setup.sendMessage(mainAgent.id, "First topic request", { waitForDispatch: true });
    const main = catalogs.get(mainAgent.id);
    if (!main) throw new Error("Missing main tool catalog");
    const created = await main.executeTool("create_agent", {
      provider: "codex/gpt-5.4",
      title: "Specialist",
      initialPrompt: "Finish the first dispatch",
      notifyOnFinish: false,
    });
    expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
    const { agentId: firstAgentId, topicDelegation: first } = created.structuredContent as {
      agentId: string;
      topicDelegation: { messageId: string; rootMessageId: string };
    };
    await vi.waitFor(async () => {
      expect((await list(setup)).anchors).toMatchObject([
        {
          rootMessageId: first.rootMessageId,
          delegations: [{ messageId: first.messageId, status: "ended" }],
        },
      ]);
    });
    held.get("First topic request")!.resolve();
    await vi.waitFor(() =>
      expect(before.daemon.agentManager.hasInFlightRun(mainAgent.id)).toBe(false),
    );
    await setup.sendMessage(mainAgent.id, "Second topic request", { waitForDispatch: true });
    const sent = await main.executeTool("create_agent", {
      provider: "codex/gpt-5.4",
      title: "Second specialist",
      initialPrompt: "Keep the second dispatch running",
      notifyOnFinish: false,
      reportRequired: true,
    });
    expect(sent.isError, JSON.stringify(sent.content)).toBeFalsy();
    const { agentId, topicDelegation: second } = sent.structuredContent as {
      agentId: string;
      topicDelegation: { messageId: string; rootMessageId: string };
    };
    await vi.waitFor(
      async () => {
        expect((await list(setup)).anchors).toMatchObject([
          {
            rootMessageId: first.rootMessageId,
            delegations: [{ messageId: first.messageId, status: "ended", turnId: "fake-turn-0" }],
          },
          {
            rootMessageId: second.rootMessageId,
            delegations: [
              { messageId: second.messageId, status: "running", turnId: "fake-turn-0" },
            ],
          },
        ]);
      },
      { timeout: 8000 },
    );
    expect(
      await new MessageReceipts(join(before.paseoHome, "agent-requests")).queuedMessages(),
    ).toEqual([]);
    const interruptedDispatch = parentReportReceipt(
      sentPrompts.find((prompt) => prompt.includes("Keep the second dispatch running")) ?? "",
    );
    const interrupted = before.daemon.agentManager.getActiveTopicControlTurn(agentId);
    expect(interrupted).toMatchObject({
      scope: { ...scope, rootMessageId: second.rootMessageId },
      delegationMessageId: second.messageId,
      turn: { targetAgentId: agentId, turnId: "fake-turn-0" },
    });
    if (!interrupted) throw new Error("Missing interrupted topic turn");
    if (recoveryCase === "reminder") {
      const child = catalogs.get(agentId);
      if (!child) throw new Error("Missing original child tool catalog");
      const blocked = await child.executeTool("report_to_parent", {
        status: "blocked",
        blockerCategory: "technical",
        summary: "The first run is blocked",
        dispatch: interruptedDispatch,
      });
      expect(blocked.isError, JSON.stringify(blocked.content)).toBeFalsy();
      expect((await list(setup)).anchors?.[1]?.delegations?.[0]?.reportIds).toHaveLength(1);
      held.get("Second topic request")!.resolve();
      await vi.waitFor(
        () =>
          expect(sentPrompts).toContainEqual(expect.stringContaining("The first run is blocked")),
        { timeout: 8000 },
      );
    }
    await setup.close();
    await before.close();
    const stored = new AgentStorage(join(before.paseoHome, "agents"), createTestLogger());
    expect(await stored.get(agentId)).toMatchObject({
      resumeOnStartup: true,
      restartTopicDelegation: {
        agentId,
        serverId: before.daemon.getServerId(),
        workspaceId: workspace.id,
        messageId: second.messageId,
        turnId: interrupted.turn.turnId,
      },
    });

    sentPrompts.length = 0;
    catalogs.clear();
    const after = await createTestPaseoDaemon(options);
    const reader = new DaemonClient({ url: `ws://127.0.0.1:${after.port}/ws` });
    try {
      await reader.connect();
      await vi.waitFor(
        async () => {
          expect(sentPrompts).toContainEqual(expect.stringContaining(options.resumePrompt));
          if (recoveryCase === "report") {
            expect(sentPrompts).toEqual([
              expect.stringContaining(options.resumePrompt),
              expect.stringContaining(options.resumePrompt),
            ]);
          }
          expect((await list(reader)).anchors).toMatchObject([
            {
              rootMessageId: first.rootMessageId,
              delegations: [{ messageId: first.messageId, status: "ended", turnId: "fake-turn-0" }],
            },
            {
              rootMessageId: second.rootMessageId,
              delegations: [
                { messageId: second.messageId, status: "running", turnId: "fake-turn-0" },
              ],
            },
          ]);
        },
        { timeout: 8000 },
      );
      const child = catalogs.get(agentId);
      if (!child) throw new Error("Missing recovered child tool catalog");
      if (recoveryCase === "reminder") {
        await reader.refreshAgent(mainAgent.id);
        const observation = after.daemon.agentManager.observeMissingParentReports();
        const slots = observation.active(agentId);
        expect(slots).toMatchObject([{ messageId: second.messageId, turnId: "fake-turn-0" }]);
        const [active] = slots;
        expect(await active?.readUnreported()).toMatchObject({
          rootMessageId: second.rootMessageId,
        });
        const terminal = vi.fn();
        const unsubscribe = observation.subscribe(terminal);
        onTestFinished(unsubscribe);
        held.get("Continue the interrupted work.")!.resolve();
        await vi.waitFor(() => expect(terminal).toHaveBeenCalledWith(active, "ended"));
        await vi.waitFor(
          () => {
            expect(sentPrompts).toContainEqual(
              expect.stringContaining(
                `without calling report_to_parent for dispatch ${second.messageId} (turn fake-turn-0)`,
              ),
            );
          },
          { timeout: 10_000 },
        );
        return;
      }
      const dispatch = parentReportReceipt(
        sentPrompts.find(
          (prompt) =>
            prompt.includes("Continue the interrupted work.") &&
            prompt.includes("For report_to_parent on this assignment"),
        ) ?? "",
      );
      const manager = after.daemon.agentManager;
      const recovered = manager.getActiveTopicControlTurn(agentId);
      expect(recovered).toMatchObject({
        scope: interrupted.scope,
        delegationId: interrupted.delegationId,
        delegationMessageId: interruptedDispatch.messageId,
        sourceMessageId: dispatch.runToken,
        turn: { targetAgentId: agentId, turnId: interrupted.turn.turnId },
      });
      if (!recovered) throw new Error("Missing recovered topic turn");
      expect(recovered.turn.sessionGeneration).not.toBe(interrupted.turn.sessionGeneration);
      expect(dispatch.runToken).not.toBe(interruptedDispatch.runToken);
      const readTopic = async () => {
        const { result } = await reader.listWorkspaceTopicControl(recovered.scope);
        if (result.status !== "ok") throw new Error("Topic Control snapshot unavailable");
        return result.snapshot.topics[0]!;
      };
      held.get("Continue the interrupted work.")!.resolve();
      await vi.waitFor(() => expect(manager.hasInFlightRun(agentId)).toBe(false));
      const oldReport = await child.executeTool("report_to_parent", {
        status: "completed",
        summary: "Report from before the restart",
        dispatch: interruptedDispatch,
      });
      expect(oldReport.isError, JSON.stringify(oldReport.content)).toBeFalsy();
      await vi.waitFor(async () => {
        const topic = await readTopic();
        expect(topic.milestones).toContainEqual(
          expect.objectContaining({ phase: "report_received", turn: interrupted.turn }),
        );
        expect(topic.reportCoverage).toMatchObject({
          received: 0,
          reports: [{ state: "ended_without_report" }],
        });
      });
      const report = await child.executeTool("report_to_parent", {
        status: "completed",
        summary: "Finished the interrupted dispatch",
        dispatch,
      });
      expect(report.isError, JSON.stringify(report.content)).toBeFalsy();
      const { messageId: oldReportId } = oldReport.structuredContent as { messageId: string };
      const { messageId } = report.structuredContent as { messageId: string };
      await vi.waitFor(async () => {
        expect((await readTopic()).reportCoverage).toMatchObject({
          received: 1,
          reports: [
            {
              state: "received",
              evidenceRef: recovered.turn,
              sourceMessageId: JSON.stringify([after.daemon.getServerId(), agentId, messageId]),
            },
          ],
        });
      });
      await assertRecoveredReportEvidence(reader, await readTopic(), interrupted, recovered);
      const { anchors } = await list(reader);
      expect(anchors).toMatchObject([
        {
          rootMessageId: first.rootMessageId,
          delegations: [{ messageId: first.messageId, status: "ended" }],
        },
        {
          rootMessageId: second.rootMessageId,
          delegations: [
            {
              messageId: second.messageId,
              status: "completed",
              reportIds: [oldReportId, messageId],
            },
          ],
        },
      ]);
      const store = new TopicDelegationStore(after.paseoHome);
      const address = { ...scope, serverId: after.daemon.getServerId(), agentId };
      const delegation = await store.forReport({
        ...address,
        turnId: dispatch.runToken,
        reportId: messageId,
      });
      expect(delegation).toMatchObject({
        messageId: second.messageId,
        reportRuns: [
          { reportId: oldReportId, token: interruptedDispatch.runToken },
          { reportId: messageId, token: dispatch.runToken },
        ],
      });
      if (!delegation) throw new Error("Missing recovered report receipt");
      expect(resolveReportEvidenceTurn(delegation, messageId, dispatch.runToken)).toMatchObject({
        turnId: recovered.turn.turnId,
        sessionGeneration: recovered.turn.sessionGeneration,
      });
      expect(
        resolveReportEvidenceTurn(delegation, messageId, interruptedDispatch.runToken),
      ).toBeUndefined();
      expect(
        await store.forReport({
          ...address,
          agentId: firstAgentId,
          turnId: dispatch.runToken,
          reportId: messageId,
        }),
      ).toBeUndefined();
    } finally {
      await reader.close();
      await after.close();
    }
  } finally {
    for (const gate of held.values()) gate.resolve();
    await setup.close();
    await before.close();
  }
}

async function assertRecoveredReportEvidence(
  reader: DaemonClient,
  topic: TopicControlView,
  interrupted: TurnBinding,
  recovered: TurnBinding,
) {
  const originalEvidence = topic.milestones.find(
    ({ phase, turn }) =>
      phase === "report_received" && turn.sessionGeneration === interrupted.turn.sessionGeneration,
  )?.evidenceRef;
  const recoveredEvidence = topic.reportCoverage.reports[0]?.evidenceRef;
  if (!originalEvidence || !recoveredEvidence) throw new Error("Missing report evidence");
  const readEvidence = async (evidenceRef: typeof recoveredEvidence) =>
    (
      await reader.getWorkspaceTopicControlEvidence({
        ...recovered.scope,
        delegationId: recovered.delegationId,
        ...evidenceRef,
      })
    ).result;
  expect(await readEvidence(originalEvidence)).toMatchObject({
    status: "ok",
    content: { kind: "summary", text: "Report from before the restart" },
  });
  expect(await readEvidence(recoveredEvidence)).toMatchObject({
    status: "ok",
    content: { kind: "summary", text: "Finished the interrupted dispatch" },
  });
  expect(await readEvidence({ ...originalEvidence, ...recovered.turn })).toEqual({
    status: "unavailable",
  });
}

test("a legacy automatic finish alone still cannot wake stale autopilot settings", async () => {
  const starts = vi.fn();
  const daemon = await createTestPaseoDaemon({
    agentClients: { codex: createTestAgentClient("codex", { onStartTurn: starts }) },
  });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  onTestFinished(() => client.close());
  await client.connect();
  const { workspace, mainAgent } = await client.createWorkspace({
    source: { kind: "directory", path: daemon.staticDir },
    title: "Legacy automatic finish",
    mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
  });
  if (!workspace || !mainAgent) throw new Error("Missing legacy Main Control");
  expect(workspace.topic).toBeUndefined();
  const manager = daemon.daemon.agentManager;
  await manager.mainControlAutopilot!.update({ workspaceId: workspace.id }, "enable");
  const events: AgentStreamEvent[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") events.push(event.event);
    },
    { agentId: mainAgent.id, replayState: false },
  );
  onTestFinished(unsubscribe);
  const notice = formatAgentMessage({
    id: "legacy-automatic-finish",
    source: {
      kind: "agent-notification",
      agentId: randomUUID(),
      serverId: daemon.daemon.getServerId(),
      event: "finished",
    },
    text: "Automatically reported completion",
  });
  for await (const _event of manager.streamAgent(mainAgent.id, notice)) {
    // Wait for foreground admission and settlement.
  }
  expect(starts).not.toHaveBeenCalled();
  expect(events.filter(({ type }) => type === "turn_canceled")).toMatchObject([
    { reason: "interrupted" },
  ]);
});

function claudeReplayTestPrompt(
  id: string,
  scenario: string,
  attribution: { taskId?: string; rootMessageId?: string },
) {
  if (scenario.endsWith("formal output")) {
    return formatAgentMessage({ id, text: "Summarize the result" });
  }
  if (scenario === "legacy completion notification") {
    return formatAgentMessage({
      id,
      source: { kind: "agent-notification", agentId: "specialist", event: "finished" },
      text: "Agent specialist finished.",
    });
  }
  return formatAgentMessage({
    id,
    source: {
      kind: "agent-message",
      agentId: "specialist",
      ...(scenario === "scoped report kind only"
        ? { reportKind: "finding" }
        : { reportStatus: "completed" }),
      ...attribution,
    },
    text: "Work delivered",
  });
}

function claudeReplayTestTranscript(
  scenario: string,
  sessionId: string,
  replyId: string,
  text: string,
  body: string,
  taskNotification: boolean | undefined,
) {
  const priorReply =
    scenario === "unstamped final reply"
      ? [
          {
            type: "assistant",
            uuid: "partial-reply",
            parentUuid: "report-prompt",
            sessionId,
            message: {
              id: replyId,
              stop_reason: "tool_use",
              content: [{ type: "text", text: "Working" }],
            },
          },
        ]
      : [];
  const missingFinalStamp = scenario === "missing reply stamp" || priorReply.length > 0;
  const transcript = [
    { type: "user", uuid: "report-prompt", sessionId, message: { content: text } },
    ...priorReply,
    {
      type: "assistant",
      uuid: "transcript-reply",
      parentUuid: priorReply[0]?.uuid ?? "report-prompt",
      sessionId,
      message: {
        id: missingFinalStamp ? "unstamped-reply" : replyId,
        stop_reason: scenario.startsWith("unfinished") ? "tool_use" : "end_turn",
        content: [{ type: "text", text: body }],
      },
    },
    ...(taskNotification
      ? [
          {
            type: "user",
            uuid: "notification-delivery",
            parentUuid: "transcript-reply",
            sessionId,
            origin: { kind: "task-notification" },
            message: {
              role: "user",
              content:
                "<task-notification>\n<task-id>bg-1</task-id>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>",
            },
          },
        ]
      : []),
  ];
  return { transcript, replyIndex: 1 + priorReply.length };
}

async function expectClaudeReplayDirectoryOutput(
  client: DaemonClient,
  workspaceId: string,
  mainAgentId: string,
  seq: number | undefined,
) {
  const { snapshot, error } = await client.getWorkspaceTopicReadState({ workspaceId, mainAgentId });
  expect(error).toBeNull();
  expect(snapshot?.summary?.entries.filter((entry) => entry.seq !== undefined)).toMatchObject(
    seq === undefined
      ? []
      : [{ kind: "finding", preview: "Ready", messageId: "transcript-reply", seq }],
  );
}

test.each([
  ["legacy", true],
  ["legacy completion notification", true],
  ["legacy with task notification", true, true],
  ["scoped", true],
  ["scoped report kind only", true],
  ["scoped before session ID", true],
  ["formal output", true],
  ["unfinished formal output", false],
  ["unfinished", false, true],
  ["different turn", false],
  ["missing report stamp", false],
  ["missing reply stamp", false],
  ["unstamped final reply", false],
] as const)(
  "locates a Claude reply after rebuilding the timeline (%s)",
  async (scenario, shouldLocate, taskNotification) => {
    const root = await mkdtemp(join(tmpdir(), "paseo-claude-report-replay-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const staticDir = join(root, "project");
    await mkdir(staticDir);
    const options = { paseoHomeRoot: root, staticDir, cleanup: false };
    const scoped = !scenario.startsWith("legacy");
    const ownOutput = scenario.endsWith("formal output");
    const attribution = scoped && !ownOutput ? { taskId: "task-a", rootMessageId: "root-a" } : {};
    const prompt = (id: string) => claudeReplayTestPrompt(id, scenario, attribution);
    const body = "Ready\n\n<!-- paseo-main-output:finding -->";
    const live = createTestAgentClient("claude", { assistantText: () => body });
    const create = live.createSession.bind(live);
    let replyId = "live-reply";
    vi.spyOn(live, "createSession").mockImplementation(async (...args) => {
      const session = await create(...args);
      const describe = session.describePersistence.bind(session);
      let sessionKnown = scenario !== "scoped before session ID";
      session.describePersistence = () => (sessionKnown ? describe() : null);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) =>
        subscribe((event) => {
          if (event.type === "thread_started") sessionKnown = true;
          if (event.type === "timeline" && event.item.type === "assistant_message") {
            callback({ ...event, item: { ...event.item, messageId: replyId } });
          } else {
            callback(event);
          }
        });
      return session;
    });
    const first = await createTestPaseoDaemon({ ...options, agentClients: { claude: live } });
    const firstClient = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    let agentId: string;
    let workspaceId: string;
    let sessionId: string;
    let turnId: string;
    const reportId = scenario === "missing report stamp" ? "unstamped-report" : "delivered-report";
    try {
      await firstClient.connect();
      const { workspace, mainAgent } = await firstClient.createWorkspace({
        source: { kind: "directory", path: staticDir },
        title: "Report replay",
        ...(scoped ? { topic: { hideFromModel: true } } : {}),
        mainAgent: { config: { provider: "claude", cwd: staticDir } },
      });
      if (!workspace || !mainAgent) throw new Error("Missing Main Control");
      expect(Boolean(workspace.topic)).toBe(scoped);
      agentId = mainAgent.id;
      workspaceId = workspace.id;
      const manager = first.daemon.agentManager;
      const deliver = async (id: string) => {
        for await (const _event of manager.streamAgent(agentId, prompt(id), {
          clientMessageId: id,
        })) {
          // Wait for the submitted report, reply and completion to be committed.
        }
      };
      await deliver("delivered-report");
      const reply = manager
        .fetchTimeline(agentId, { limit: 0 })
        .rows.find(({ item }) => item.type === "assistant_message" && item.messageId === replyId);
      const persistence = manager.getAgent(agentId)?.persistence;
      if (!reply?.turnId || !persistence) throw new Error("Missing live turn");
      expect(reply).toMatchObject({ completedReply: true, ...attribution });
      turnId = reply.turnId;
      sessionId = persistence.sessionId;
      if (scenario === "different turn") {
        replyId = "other-turn-reply";
        await deliver("other-report");
      }
      await manager.flush();
      await manager.deleteCommittedTimeline(agentId);
    } finally {
      await firstClient.close();
      await first.close();
    }

    const configDir = join(root, "claude-config");
    const dir = claudeProjectDirSync(staticDir, { configDir });
    await mkdir(dir, { recursive: true });
    const text = `${MAIN_CONTROL_PROMPT_HEADER}\nFirst-turn guidance${mainControlPromptEnd(agentId)}\n\n${prompt(reportId)}`;
    const { transcript, replyIndex } = claudeReplayTestTranscript(
      scenario,
      sessionId,
      replyId,
      text,
      body,
      taskNotification,
    );
    await writeFile(
      join(dir, `${sessionId}.jsonl`),
      transcript.map((row) => JSON.stringify(row)).join("\n"),
    );
    const queryFactory = vi.fn<ClaudeQueryFactory>(() => {
      throw new Error("Report history should not start a query");
    });
    const cold = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => process.execPath,
      resolveVersion: async () => "2.1.220",
    });
    const resume = cold.resumeSession.bind(cold);
    vi.spyOn(cold, "resumeSession").mockImplementation((handle, config, context, resumeOptions) =>
      resume(
        handle,
        config,
        { ...context, env: { ...context?.env, CLAUDE_CONFIG_DIR: configDir } },
        resumeOptions,
      ),
    );
    const restarted = await createTestPaseoDaemon({ ...options, agentClients: { claude: cold } });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${restarted.port}/ws` });
    try {
      await client.connect();
      const result = await client.locateAgentTimeline({
        agentId,
        ...(ownOutput
          ? { messageId: replyId }
          : { reportId, rootMessageId: attribution.rootMessageId }),
      });
      const rows = restarted.daemon.agentManager.fetchTimeline(agentId, { limit: 0 }).rows;
      const [reportRow] = rows;
      const reply = rows[replyIndex];
      expect(rows).toHaveLength(transcript.length);
      rows.slice(replyIndex + 1).forEach((row) => {
        expect(row.item).toMatchObject({ type: "tool_call", name: "task_notification" });
        expect(row.turnId).toBeUndefined();
        expect(row.completedReply).toBeUndefined();
      });
      expect(reportRow.item).toMatchObject(
        ownOutput
          ? { type: "user_message", text: "Summarize the result" }
          : { type: "tool_call", agentMessage: { reportKind: "finding" } },
      );
      expect(reply.item).toMatchObject({
        type: "assistant_message",
        text: body,
        messageId: "transcript-reply",
      });
      if (shouldLocate) {
        const expectedTurn = scoped ? turnId : `claude-history:${sessionId}:report-prompt`;
        expect(result.anchor).toEqual({
          kind: "assistant_reply",
          messageId: "transcript-reply",
          seq: reply.seqEnd,
        });
        expect(reportRow).toMatchObject({ turnId: expectedTurn, ...attribution });
        expect(reply).toMatchObject({ turnId: expectedTurn, completedReply: true, ...attribution });
      } else {
        expect(rows.filter((row) => row.completedReply)).toEqual([]);
        expect(result.anchor).toBeUndefined();
      }
      if (scoped) {
        await expectClaudeReplayDirectoryOutput(
          client,
          workspaceId,
          agentId,
          shouldLocate ? reply.seqEnd : undefined,
        );
      }
      expect(queryFactory).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await restarted.close();
    }
  },
);

test("stamps single-topic turns on AgentManager and avoids stamping multi-topic batches", async () => {
  const { manager, createSilentMain } = await topicScenario();
  const main = await createSilentMain();
  const streamEvents: AgentStreamEvent[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") streamEvents.push(event.event);
    },
    { agentId: main.id, replayState: false },
  );
  onTestFinished(() => unsubscribe());

  // 1. Single-topic topicFollowup turn gets task:<id> + rootMessageId on turn_started & timeline rows.
  for await (const _ of manager.streamAgent(
    main.id,
    "Continue task alpha",
    topicFollowupRunOptions({
      workspaceId: WORKSPACE_ID,
      mainAgentId: main.id,
      taskId: "alpha",
      topicKey: "task:alpha",
      rootMessageId: "root-alpha",
      humanInitiated: true,
    }),
  )) {
    // consume stream
  }
  expect(streamEvents).toContainEqual(
    expect.objectContaining({
      type: "turn_started",
      topicKey: "task:alpha",
      taskId: "alpha",
      rootMessageId: "root-alpha",
    }),
  );
  const alphaRows = manager
    .fetchTimeline(main.id, { limit: 0 })
    .rows.filter((row) => row.topicKey === "task:alpha");
  expect(alphaRows.length).toBeGreaterThan(0);
  expect(alphaRows.some((row) => row.item.type === "assistant_message")).toBe(true);
  for (const row of alphaRows) {
    expect(row).toMatchObject({
      topicKey: "task:alpha",
      taskId: "alpha",
      rootMessageId: "root-alpha",
    });
  }

  // 2. Single-topic inbound agent-message envelope stamps task:beta.
  streamEvents.length = 0;
  const singleEnvelope = formatAgentMessage({
    id: "env-1",
    source: {
      kind: "agent-message",
      agentId: "lead-beta",
      taskId: "beta",
      rootMessageId: "root-beta",
    },
    text: "Beta report",
  });
  for await (const _ of manager.streamAgent(main.id, singleEnvelope)) {
    // consume stream
  }
  expect(streamEvents).toContainEqual(
    expect.objectContaining({
      type: "turn_started",
      topicKey: "task:beta",
      taskId: "beta",
      rootMessageId: "root-beta",
    }),
  );

  // 3. Multi-topic batch must NOT stamp a wrong topicKey.
  streamEvents.length = 0;
  const mixedBatch = [
    formatAgentMessage({
      id: "env-a",
      source: { kind: "agent-message", agentId: "lead-a", taskId: "alpha" },
      text: "Alpha update",
    }),
    formatAgentMessage({
      id: "env-b",
      source: { kind: "agent-message", agentId: "lead-b", taskId: "beta" },
      text: "Beta update",
    }),
  ].join("\n\n");
  for await (const _ of manager.streamAgent(main.id, mixedBatch)) {
    // consume stream
  }
  const mixedStarts = streamEvents.filter((e) => e.type === "turn_started");
  expect(mixedStarts).toHaveLength(1);
  expect(mixedStarts[0]?.topicKey).toBeUndefined();
  expect(mixedStarts[0]?.taskId).toBeUndefined();
  const mixedTimelines = streamEvents.filter((e) => e.type === "timeline");
  expect(mixedTimelines.length).toBeGreaterThan(0);
  for (const ev of mixedTimelines) {
    expect(ev.topicKey).toBeUndefined();
  }
});

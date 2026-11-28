import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, onTestFinished, vi } from "vitest";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PARENT_AGENT_ID_LABEL, PARENT_REPORTING_LABEL } from "@getpaseo/protocol/agent-labels";
import { DaemonConfigStore } from "./daemon-config-store.js";
import { loadPersistedConfig } from "./persisted-config.js";
import {
  createIdleRuntimeCleanup,
  type RuntimeCleanupCandidate,
} from "./agent/idle-runtime-cleanup/index.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { createDaemonTestContext } from "./test-utils/daemon-test-context.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import type { AgentStreamEvent } from "./agent/agent-sdk-types.js";
import { WorkspaceTaskLedgerStore } from "./agent/task-ledger/index.js";
import { TASK_ID_LABEL } from "./agent/hierarchy-policy.js";

import { fanOutReconciledWorkspaceUpdates, connectIdleRuntimeCleanupConfig } from "./bootstrap.js";

test("Main Control replays the complete asynchronous summary for a multi-track report after a daemon restart", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-report-replay-"));
  const options = { paseoHomeRoot: root, staticDir: root, cleanup: false };
  const historyFile = path.join(root, "provider-report.json");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const first = await createDaemonTestContext({
    ...options,
    agentClients: createTestAgentClients({
      // The test provider doesn't retain accepted prompts by default.
      onStartTurn: (prompt) => {
        const text =
          typeof prompt === "string"
            ? prompt
            : prompt
                .flatMap((block) =>
                  block.type === "text" && !("mimeType" in block) ? [block.text] : [],
                )
                .join("\n")
                .trim();
        if (!text.includes("Report to parent (completed):")) return;
        const event: AgentStreamEvent = {
          type: "timeline",
          provider: "codex",
          item: { type: "user_message", text },
        };
        writeFileSync(historyFile, JSON.stringify(event));
      },
    }),
  });
  let closeFirst: (() => Promise<void>) | undefined = first.cleanup;
  onTestFinished(() => closeFirst?.());
  const workspace = await first.client.createWorkspace({
    source: { kind: "directory", path: root },
    title: "Report tracks",
    topic: { summary: "Coordinate report tracks" },
    mainAgent: { config: { provider: "codex", cwd: root } },
  });
  const main = workspace.mainAgent;
  if (!main || !workspace.workspace) throw new Error("Expected a Main Control workspace");
  const workspaceId = workspace.workspace.id;
  const manager = first.daemon.daemon.agentManager;
  await first.client.refreshAgent(main.id);
  for await (const event of manager.streamAgent(main.id, "Coordinate both tracks."))
    if (event.type === "turn_failed") throw new Error(event.error);

  const taskId = "two-tracks";
  const spawn = (reporting: boolean) =>
    manager.createAgent({ provider: "codex", cwd: root }, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: main.id,
        [TASK_ID_LABEL]: taskId,
        ...(reporting ? { [PARENT_REPORTING_LABEL]: "explicit" } : {}),
      },
    });
  const lead = await spawn(true);
  const sibling = await spawn(false);
  await new WorkspaceTaskLedgerStore(first.daemon.paseoHome).upsert(workspaceId, {
    taskId,
    title: "Coordinate the two tracks",
    status: "in_progress",
    leadAgentId: lead.id,
    participants: [lead, sibling].map(({ id }) => ({ agentId: id, boundBy: main.id })),
  });
  const tools = new Client({ name: "test-report", version: "1" });
  onTestFinished(() => tools.close());
  await tools.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${first.daemon.port}/mcp/agents?callerAgentId=${lead.id}`),
    ),
  );

  vi.stubEnv("OPENAI_API_KEY", "local-test-key");
  onTestFinished(() => vi.unstubAllEnvs());
  const reply = Promise.withResolvers<Response>();
  onTestFinished(() => reply.resolve(new Response(null, { status: 503 })));
  const started = Promise.withResolvers<unknown>();
  const realFetch = globalThis.fetch;
  const intercepted = vi.spyOn(globalThis, "fetch").mockImplementation((url, request) => {
    if (String(url) !== "https://api.openai.com/v1/responses") return realFetch(url, request);
    started.resolve(JSON.parse(JSON.parse(String(request?.body)).input));
    return reply.promise;
  });
  onTestFinished(() => intercepted.mockRestore());
  await first.client.patchDaemonConfig({
    mainControlAuxiliaryModel: {
      provider: "openai",
      model: "test-summary-model",
      reportSummaryEnabled: true,
    },
  });

  const claim = "All 27 checks passed.";
  const report = `desired outcome\n\n${claim}`;
  const result = await tools.callTool({
    name: "report_to_parent",
    arguments: { summary: report, status: "completed" },
  });
  expect(result.isError).not.toBe(true);
  await expect(started.promise).resolves.toEqual({ report });
  const readReports = async (client: typeof first.client) => {
    const timeline = await client.fetchAgentTimeline(main.id);
    return timeline.entries.flatMap(({ item }) =>
      item.type === "tool_call" && item.agentMessage?.reportStatus === "completed"
        ? [{ callId: item.callId, message: item.agentMessage }]
        : [],
    );
  };
  const delivered = await readReports(first.client);
  expect(delivered.map(({ message }) => [message.text, message.reportSummary])).toEqual([
    [`Report to parent (completed):\n\n${report}`, undefined],
  ]);
  const summary = [{ text: report, evidence: report }];
  reply.resolve(
    Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({ points: [{ text: claim, evidence: report }] }),
            },
          ],
        },
      ],
    }),
  );
  const enriched = delivered.map(({ callId, message }) => ({
    callId,
    message: { ...message, reportSummary: summary },
  }));
  await vi.waitFor(async () => expect(await readReports(first.client)).toEqual(enriched));
  await tools.close();
  await first.cleanup();
  closeFirst = undefined;

  const history: AgentStreamEvent = JSON.parse(readFileSync(historyFile, "utf8"));
  const restarted = await createDaemonTestContext({
    ...options,
    agentClients: createTestAgentClients({ historyEvents: [history] }),
  });
  onTestFinished(restarted.cleanup);
  await restarted.client.refreshAgent(main.id);
  expect(await readReports(restarted.client)).toEqual(enriched);
  expect(
    intercepted.mock.calls.filter(([url]) => String(url) === "https://api.openai.com/v1/responses"),
  ).toHaveLength(1);
});

test("the connected client can save Main Control instructions for future sessions", async () => {
  const { client, daemon, cleanup } = await createDaemonTestContext();
  onTestFinished(cleanup);

  expect(client.getLastServerInfoMessage()?.features?.mainControlAppendSystemPrompt).toBe(true);
  expect((await client.getDaemonConfig()).config.mainControlAppendSystemPrompt).toBe("");

  const createMain = async (directory: string) => {
    const cwd = path.join(daemon.paseoHome, directory);
    mkdirSync(cwd);
    const result = await client.createWorkspace({
      source: { kind: "directory", path: cwd },
      mainAgent: { config: { provider: "codex", cwd } },
    });
    expect(result.error).toBeNull();
    if (!result.mainAgent) throw new Error("Workspace did not create a Main Control agent");
    expect(result.mainAgent.status).toBe("closed");
    const record = await daemon.daemon.agentStorage.get(result.mainAgent.id);
    expect(record?.persistence).toBeUndefined();
    return record;
  };
  const saved = await client.patchDaemonConfig({ mainControlAppendSystemPrompt: "Host policy" });
  expect(saved.config.mainControlAppendSystemPrompt).toBe("Host policy");
  const first = await createMain("first");

  const cleared = await client.patchDaemonConfig({ mainControlAppendSystemPrompt: "" });
  expect(cleared.config.mainControlAppendSystemPrompt).toBe("");
  expect((await createMain("second"))?.mainControlSystemPrompt).toBe("");
  if (!first) throw new Error("First Main Control record was not saved");
  expect((await daemon.daemon.agentStorage.get(first.id))?.mainControlSystemPrompt).toBe(
    "Host policy",
  );
});

test("reconciliation emits workspace updates when observer sync fails", async () => {
  const emittedWorkspaceIds: string[][] = [];
  const syncFailure = new Error("workspace observer unavailable");

  await fanOutReconciledWorkspaceUpdates({
    sessions: [
      {
        syncWorkspaceGitObserversForExternalWorkspaceIds: async () => {
          throw syncFailure;
        },
        emitWorkspaceUpdatesForExternalWorkspaceIds: async (workspaceIds) => {
          emittedWorkspaceIds.push(Array.from(workspaceIds));
        },
      },
    ],
    workspaceIds: ["ws-reclassified"],
    logger: { warn: () => {} },
  });

  expect(emittedWorkspaceIds).toEqual([["ws-reclassified"]]);
});

test("reconciliation isolates workspace update failures between sessions", async () => {
  const emittedWorkspaceIds: string[][] = [];
  const warnings: unknown[] = [];

  await fanOutReconciledWorkspaceUpdates({
    sessions: [
      {
        syncWorkspaceGitObserversForExternalWorkspaceIds: async () => {},
        emitWorkspaceUpdatesForExternalWorkspaceIds: async () => {
          throw new Error("session closed");
        },
      },
      {
        syncWorkspaceGitObserversForExternalWorkspaceIds: async () => {},
        emitWorkspaceUpdatesForExternalWorkspaceIds: async (workspaceIds) => {
          emittedWorkspaceIds.push(Array.from(workspaceIds));
        },
      },
    ],
    workspaceIds: ["ws-reclassified"],
    logger: {
      warn: (context) => {
        warnings.push(context);
      },
    },
  });

  expect(emittedWorkspaceIds).toEqual([["ws-reclassified"]]);
  expect(warnings).toHaveLength(1);
});

// Exercise bootstrap's actual live-config binding with the real collector and store.

function liveCleanupHost() {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-live-cleanup-"));
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1 }));
  const store = new DaemonConfigStore(
    home,
    MutableDaemonConfigSchema.parse({
      relay: { enabled: true },
      mcp: { injectIntoAgents: false },
      idleRuntimeCleanup: true,
    }),
    undefined,
    {
      reloadSource: {
        resolve: (persisted) => ({
          mutable: MutableDaemonConfigSchema.parse({
            relay: { enabled: true },
            mcp: { injectIntoAgents: false },
            idleRuntimeCleanup: persisted.agents?.idleRuntimeCleanup ?? true,
          }),
          overrideControlledPaths: [],
        }),
      },
    },
  );
  let minutes = 61;
  let closed = false;
  let protectedCaller = false;
  const runtime: RuntimeCleanupCandidate = {
    identity: {},
    agentId: "agent",
    provider: "test",
    sessionId: "session",
    parentAgentId: undefined,
    lastActivityAt: 0,
    isEligible: () => !closed,
    closeIfEligible: async (eligible) => {
      if (!eligible()) return false;
      closed = true;
      return true;
    },
  };
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    now: () => minutes * 60_000,
    runtimes: () => [runtime],
    isProtected: () => protectedCaller,
    logger: createTestLogger(),
    schedule: () => () => {},
  });
  const unsubscribe = connectIdleRuntimeCleanupConfig(store, cleanup);
  onTestFinished(async () => {
    unsubscribe();
    await cleanup.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    store,
    cleanup,
    unsubscribe,
    protect: (value: boolean) => {
      protectedCaller = value;
    },
    sweep: (at = minutes) => {
      minutes = at;
      return cleanup.sweep();
    },
  };
}

test("bootstrap's host toggle prevents collection live, persists, and leaves other hosts enabled", async () => {
  const host = liveCleanupHost();
  const other = liveCleanupHost();
  await host.store.patch({ idleRuntimeCleanup: false });
  expect(loadPersistedConfig(host.home).agents?.idleRuntimeCleanup).toBe(false);
  expect((await host.sweep()).collected).toEqual([]);
  expect((await other.sweep()).collected).toHaveLength(1);
  await host.store.patch({ idleRuntimeCleanup: true });
  host.protect(true);
  expect((await host.sweep()).collected).toEqual([]);
  host.protect(false);
  expect((await host.sweep(62)).collected).toEqual([]);
  expect((await host.sweep(122)).collected).toHaveLength(1);
});

test("bootstrap's config-file reload binding disables and enables eligible collection live", async () => {
  const host = liveCleanupHost();
  for (const enabled of [false, true]) {
    writeFileSync(
      path.join(host.home, "config.json"),
      JSON.stringify({ version: 1, agents: { idleRuntimeCleanup: enabled } }),
    );
    expect(await host.store.reload()).toEqual({
      appliedPaths: ["agents.idleRuntimeCleanup"],
      restartRequiredPaths: [],
      overrideControlledPaths: [],
    });
    expect((await host.sweep()).collected).toHaveLength(enabled ? 1 : 0);
  }
});

test.each([false, true])(
  "failed config apply restores prior idle cleanup behavior (previous: %s)",
  async (previous) => {
    const host = liveCleanupHost();
    await host.store.patch({ idleRuntimeCleanup: previous });
    const persistedBefore = loadPersistedConfig(host.home);
    const refuse = host.store.onApply(() => {
      throw new Error("Another live owner refused");
    });
    await expect(host.store.patch({ idleRuntimeCleanup: !previous })).rejects.toThrow(
      "Another live owner refused",
    );
    expect(host.store.get().idleRuntimeCleanup).toBe(previous);
    expect(loadPersistedConfig(host.home)).toEqual(persistedBefore);
    expect((await host.sweep()).collected).toHaveLength(previous ? 1 : 0);
    refuse();
  },
);

test("disposing bootstrap's binding stops configuration delivery", async () => {
  const host = liveCleanupHost();
  host.unsubscribe();
  await host.store.patch({ idleRuntimeCleanup: false });
  expect((await host.sweep()).collected).toHaveLength(1);
});

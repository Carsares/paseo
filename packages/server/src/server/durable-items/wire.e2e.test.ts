import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { taskEvent } from "../agent/task-ledger/events.js";
import { WorkspaceTaskLedgerStore } from "../agent/task-ledger/index.js";
import { parentReportDispatchSchema } from "../agent/tools/topic-delegation.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { FileBackedWorkspaceRegistry } from "../workspace-registry.js";
import { openDurableItemStore } from "./requests.js";

const workbenchFeatures = [
  "topicWorkbenchV1",
  "checkoutGitStagingV1",
  "checkoutGitGraphV1",
  "checkoutGitRebaseV1",
  "checkoutGitMultiRepoV1",
  "checkoutGitP2V1",
] as const;
const retiredTools = ["request_human_decision", "dispatch_topic_decision"] as const;
const retiredDurableError = "Workspace decisions and acceptances have been retired.";

async function connectMcp(port: number, agentId: string, token: string) {
  const client = new Client({ name: "durable-item-test", version: "1" });
  const url = new URL(`http://127.0.0.1:${port}/mcp/agents`);
  url.searchParams.set("callerAgentId", agentId);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

async function withCompatWorker(
  paseoHome: string,
  compat: boolean,
  run: (client: DaemonClient) => Promise<void>,
) {
  const worker = fork(fileURLToPath(new URL("../daemon-worker.ts", import.meta.url)), [], {
    execArgv: ["--conditions=source", "--import", "tsx"],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      PASEO_HOME: paseoHome,
      PASEO_LISTEN: "127.0.0.1:0",
      PASEO_RELAY_ENABLED: "0",
      PASEO_WEB_UI_ENABLED: "0",
      ...(compat && { PASEO_WORKBENCH_COMPAT: "1" }),
    },
  });
  let output = "";
  worker.stdout?.on("data", (data) => (output += String(data)));
  worker.stderr?.on("data", (data) => (output += String(data)));
  const deadline = AbortSignal.timeout(15_000);
  try {
    const ready = new Promise<string>((resolve) => {
      worker.on("message", (message) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "paseo:ready" &&
          "listen" in message &&
          typeof message.listen === "string"
        ) {
          resolve(message.listen);
        }
      });
    });
    const listen = await Promise.race([
      ready,
      once(worker, "exit", { signal: deadline }).then(([code]) => {
        throw new Error(`Daemon worker exited ${code} before becoming ready: ${output}`);
      }),
    ]);
    expect(listen).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
    const client = new DaemonClient({ url: `ws://${listen}/ws` });
    try {
      await client.connect();
      await run(client);
    } finally {
      await client.close();
    }
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, "exit");
      worker.kill("SIGTERM");
      const forceExit = setTimeout(() => worker.kill("SIGKILL"), 6000);
      try {
        expect(await exited).toEqual([0, null]);
      } finally {
        clearTimeout(forceExit);
      }
    }
  }
}

test.each([true, false])(
  "retires cached decision calls over MCP with topic workbench enabled=%s",
  async (topicWorkbenchV1) => {
    const turnStarted = Promise.withResolvers<void>();
    const finishTurn = Promise.withResolvers<void>();
    const host = await createTestPaseoDaemon({
      serverFeatureOverrides: { topicWorkbenchV1 },
      agentClients: {
        codex: createTestAgentClient("codex", {
          onStartTurn: () => turnStarted.resolve(),
          beforeTurnComplete: () => finishTurn.promise,
        }),
      },
    });
    const ws = new DaemonClient({ url: `ws://127.0.0.1:${host.port}/ws` });
    let mcp: Client | undefined;
    try {
      await ws.connect();
      const cwd = host.staticDir;
      const { workspace, mainAgent, error } = await ws.createWorkspace({
        source: { kind: "directory", path: cwd },
        title: "Review trace",
        ...(topicWorkbenchV1 && { topic: { hideFromModel: true } }),
        mainAgent: { config: { provider: "codex", cwd } },
      });
      expect(error).toBeNull();
      if (!workspace || !mainAgent) throw new Error("Expected a workspace with Main Control");
      const ledger = new WorkspaceTaskLedgerStore(host.paseoHome);
      await ledger.upsert(workspace.id, { taskId: "review", title: "Review trace" });
      await ws.sendMessage(mainAgent.id, "Review the trace.");
      await turnStarted.promise;
      const before = await ledger.readCommittedRecords(workspace.id);
      const token = host.daemon.agentManager.getMcpAuthToken(mainAgent.id);
      if (!token) throw new Error("Expected scoped Agent MCP credentials");
      mcp = await connectMcp(host.port, mainAgent.id, token);
      const names = (await mcp.listTools()).tools.map(({ name }) => name);
      expect(names).toContain("get_agent_status");
      const cachedArguments = [
        { kind: "decision", taskId: "review", title: "Choose a format", evidence: [] },
        { topicKey: "task:review", taskId: "review", decision: "approve" },
      ];
      for (const [index, name] of retiredTools.entries()) {
        expect(names).not.toContain(name);
        expect(await mcp.callTool({ name, arguments: cachedArguments[index] })).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(`${name} is retired. Ask the user directly`),
            },
          ],
        });
      }
      await expect(mcp.callTool({ name: "unknown_decision_tool" })).rejects.toThrow(
        "Tool unknown_decision_tool not found",
      );
      expect(await ws.listWorkspaceDurableItems({ workspaceId: workspace.id })).toMatchObject({
        error: null,
        items: [],
      });
      await expect(
        readFile(join(host.paseoHome, "durable-items", "items.json")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(ledger.readCommittedRecords(workspace.id)).resolves.toEqual(before);
    } finally {
      finishTurn.resolve();
      await Promise.allSettled([ws.close(), mcp?.close()]);
      await host.close();
    }
  },
);

test("compatibility mode keeps system authorization actionable and hides historical acceptances", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-durable-compat-wire-"));
  const cwd = join(root, "workspace");
  try {
    await mkdir(cwd);
    const host = await createTestPaseoDaemon({
      paseoHomeRoot: root,
      staticDir: cwd,
      cleanup: false,
    });
    const ws = new DaemonClient({ url: `ws://127.0.0.1:${host.port}/ws` });
    const store = openDurableItemStore({
      paseoHome: host.paseoHome,
      serverId: host.daemon.getServerId(),
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(host.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: host.daemon.agentStorage,
    });
    const persisted = await (async () => {
      try {
        await ws.connect();
        const { workspace, mainAgent } = await ws.createWorkspace({
          source: { kind: "directory", path: cwd },
          title: "Review trace",
          topic: { hideFromModel: true },
          mainAgent: { config: { provider: "codex", cwd } },
        });
        if (!workspace || !mainAgent) throw new Error("Expected a topic with Main Control");
        const base = {
          workspaceId: workspace.id,
          serverId: host.daemon.getServerId(),
          sourceAgentId: mainAgent.id,
          sourceTurnId: "trace-turn",
          evidence: [],
        };
        const acceptance = await store.create({
          ...base,
          requestId: "accept-trace",
          kind: "acceptance",
          title: "Accept trace",
        });
        const authorization = await store.create({
          ...base,
          requestId: "authorize-peer",
          kind: "authorization",
          title: "Authorize a peer",
        });
        return { workspaceId: workspace.id, acceptance, authorization };
      } finally {
        await ws.close();
        await host.close();
      }
    })();
    const { workspaceId, acceptance, authorization } = persisted;
    for (const compat of [false, true]) {
      await withCompatWorker(host.paseoHome, compat, async (client) => {
        const features = client.getLastServerInfoMessage()?.features;
        expect(features?.workspaceDurableItemsV1).toBe(true);
        for (const name of workbenchFeatures)
          expect(features?.[name]).toBe(compat ? undefined : true);
        if (compat) {
          expect(features?.diffSubscription).toBe(true);
          await expect(client.checkoutGitWorkingTreeGet({ cwd })).rejects.toThrow(
            "Update the host",
          );
        }
        expect(
          await client.listWorkspaceDurableItems({ workspaceId, statusFilter: "pending" }),
        ).toMatchObject({
          error: null,
          items: [authorization],
        });
        const input = { workspaceId, expectedRevision: 0, decision: "approve" } as const;
        expect(
          await client.decideWorkspaceDurableItem({
            ...input,
            durableItemRequestId: acceptance.requestId,
          }),
        ).toMatchObject({ item: null, error: retiredDurableError });
        if (compat) {
          expect(
            await client.decideWorkspaceDurableItem({
              ...input,
              durableItemRequestId: authorization.requestId,
            }),
          ).toMatchObject({
            error: null,
            item: { status: "decided", revision: 1, decision: "approve" },
          });
        }
      });
    }
    const disk = JSON.parse(
      await readFile(join(host.paseoHome, "durable-items", "items.json"), "utf8"),
    );
    expect(disk).toMatchObject({
      items: expect.arrayContaining([{ item: acceptance }]),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

function assignmentReceipt(prompt: string) {
  const prefix = "For report_to_parent on this assignment, pass this dispatch argument exactly: ";
  const suffix = ". Keep this receipt with this assignment if you report after the turn ends.";
  const line = prompt.split("\n").find((candidate) => candidate.startsWith(prefix));
  if (!line?.endsWith(suffix)) throw new Error("Expected a provider report receipt");
  return parentReportDispatchSchema.parse(JSON.parse(line.slice(prefix.length, -suffix.length)));
}

test("old local task receipts require reassignment before and after daemon restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-legacy-report-"));
  const cwd = join(root, "workspace");
  const prompts: string[] = [];
  const ordinaryPrompt = "Review dates without a task";
  const oldPrompt = "Check the original migration window";
  const newPrompt = "Reassign the original migration task";
  const summary = "This assignment requires human approval.";
  const task = { taskId: "original", title: "Original migration", status: "in_progress" } as const;
  type Dispatch = ReturnType<typeof assignmentReceipt>;
  type Host = Awaited<ReturnType<typeof createTestPaseoDaemon>>;

  const start = () =>
    createTestPaseoDaemon({
      paseoHomeRoot: root,
      staticDir: cwd,
      cleanup: false,
      agentClients: {
        codex: createTestAgentClient("codex", {
          onStartTurn: (prompt) => prompts.push(String(prompt)),
        }),
      },
    });
  const connectAgent = (host: Host, agentId: string) => {
    const token = host.daemon.agentManager.getMcpAuthToken(agentId);
    if (!token) throw new Error("Expected scoped Agent MCP credentials");
    return connectMcp(host.port, agentId, token);
  };
  const connectWs = async (host: Host) => {
    const ws = new DaemonClient({ url: `ws://127.0.0.1:${host.port}/ws` });
    await ws.connect();
    return ws;
  };
  const receiptFor = (marker: string) => {
    const prompt = prompts.find((candidate) => candidate.includes(marker));
    if (!prompt) throw new Error(`Expected the provider to receive ${marker}`);
    return assignmentReceipt(prompt);
  };
  const expectParentPrompt = (text: string) =>
    vi.waitFor(
      () =>
        expect(
          prompts.some((prompt) => prompt.includes(text)),
          `Missing parent prompt: ${text}`,
        ).toBe(true),
      { timeout: 10_000 },
    );
  const report = (client: Client, dispatch?: Dispatch) =>
    client.callTool({
      name: "report_to_parent",
      arguments: {
        status: "blocked",
        blockerCategory: "redline",
        summary,
        ...(dispatch && { dispatch }),
      },
    });
  const expectReassignment = async (client: Client, dispatch: Dispatch) => {
    expect(await report(client, dispatch)).toMatchObject({
      isError: true,
      content: [
        expect.objectContaining({
          text: expect.stringMatching(/send_agent_prompt.*taskBinding.*new dispatch receipt/),
        }),
      ],
    });
  };
  const assign = (main: Client, agentId: string, prompt: string) =>
    main.callTool({ name: "send_agent_prompt", arguments: { agentId, prompt, taskBinding: task } });

  try {
    await mkdir(cwd);
    const before = await start();
    const clients: Array<Client | DaemonClient> = [];
    const previous = await (async () => {
      try {
        const ws = await connectWs(before);
        clients.push(ws);
        const { workspace, mainAgent } = await ws.createWorkspace({
          source: { kind: "directory", path: cwd },
          title: "Legacy task reporting",
          mainAgent: { config: { provider: "codex", cwd } },
        });
        if (!workspace || !mainAgent) throw new Error("Expected workspace with Main Control");
        expect(workspace.topic).toBeUndefined();
        const workspaceId = workspace.id;
        const mainId = mainAgent.id;
        await ws.sendMessage(mainId, "Prepare the old assignment.", { waitForDispatch: true });
        await ws.waitForFinish(mainId, 5000);
        const main = await connectAgent(before, mainId);
        clients.push(main);
        const created = await main.callTool({
          name: "create_agent",
          arguments: {
            title: "Migration specialist",
            provider: "codex/gpt-5.4",
            initialPrompt: ordinaryPrompt,
            parentReporting: "explicit",
            notifyOnFinish: false,
          },
        });
        expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
        const childId = created.structuredContent?.agentId;
        if (typeof childId !== "string") throw new Error("Expected dispatched agent ID");
        await ws.waitForFinish(childId, 5000);
        const ordinary = receiptFor(ordinaryPrompt);
        const child = await connectAgent(before, childId);
        clients.push(child);

        const ledger = new WorkspaceTaskLedgerStore(before.paseoHome);
        const participant = { agentId: childId, boundBy: mainId };
        const sibling = await ledger.upsert(
          workspaceId,
          {
            taskId: "sibling",
            title: "Sibling task for the same agent",
            status: "in_progress",
            leadAgentId: childId,
            participants: [participant],
          },
          [taskEvent(childId, "dispatched", 0, "running", ordinary.messageId)],
        );
        const delivered = await child.callTool({
          name: "report_to_parent",
          arguments: {
            status: "completed",
            summary: "Ordinary report delivered",
            dispatch: ordinary,
          },
        });
        expect(delivered.structuredContent).toMatchObject({ success: true });
        await expectParentPrompt("Ordinary report delivered");
        await ws.waitForFinish(mainId, 5000);
        expect(
          (await ledger.readCommittedRecords(workspaceId))[0]?.localTaskDispatches,
        ).toBeUndefined();

        // Simulate the old writer that saved the task and dispatch events but no local binding.
        const upsert = WorkspaceTaskLedgerStore.prototype.upsert;
        const oldWriter = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "upsert");
        oldWriter.mockImplementation(
          function (this: WorkspaceTaskLedgerStore, id, input, events, binding) {
            return upsert.call(
              this,
              id,
              input,
              events,
              input.taskId === task.taskId ? undefined : binding,
            );
          },
        );
        try {
          expect((await assign(main, childId, oldPrompt)).structuredContent).toMatchObject({
            taskId: task.taskId,
            deliveryStatus: "dispatched",
          });
        } finally {
          oldWriter.mockRestore();
        }
        const old = receiptFor(oldPrompt);
        expect(
          await before.daemon.agentManager.resolveLegacyParentReportDispatch(
            childId,
            mainId,
            workspaceId,
            old,
          ),
        ).toMatchObject({ dispatch: { identity: old, assignment: "task" } });
        const original = (await ledger.readCommittedRecords(workspaceId)).find(
          ({ taskId }) => taskId === task.taskId,
        );
        expect(original).toMatchObject({ taskId: task.taskId });
        expect(original?.localTaskDispatches).toBeUndefined();
        await expectReassignment(child, old);
        await ws.waitForFinish(childId, 5000);
        await before.daemon.agentManager.flush();

        const ledgers = await ledger.readCommittedRecords(workspaceId);
        const currentSibling = ledgers.find(({ taskId }) => taskId === sibling.taskId)!;
        const originalEvent = original?.events?.find(({ kind }) => kind === "dispatched");
        if (!originalEvent) throw new Error("Expected retained original dispatch event");
        // Retention removed the original task. Its dispatch observation remains on the sibling.
        const siblingEvents = (currentSibling.events ?? []).filter(
          ({ id }) => id !== originalEvent.id,
        );
        await writeFile(
          join(before.paseoHome, "tasks", `${workspaceId}.json`),
          JSON.stringify([{ ...currentSibling, events: [...siblingEvents, originalEvent] }]),
        );
        await expectReassignment(child, old);
        expect(await ledger.list(workspaceId)).toMatchObject([
          { taskId: sibling.taskId, status: "in_progress" },
        ]);
        const [remaining] = await ledger.readCommittedRecords(workspaceId);
        expect(remaining?.localTaskDispatches).toBeUndefined();
        expect(remaining?.localTaskReports).toBeUndefined();
        return { workspaceId, mainId, childId, old, siblingId: sibling.taskId };
      } finally {
        await Promise.allSettled(clients.map((client) => client.close()));
        await before.close();
      }
    })();

    const after = await start();
    const afterClients: Array<Client | DaemonClient> = [];
    try {
      const ws = await connectWs(after);
      afterClients.push(ws);
      const { workspaceId, mainId, childId, old, siblingId } = previous;
      const ledger = new WorkspaceTaskLedgerStore(after.paseoHome);
      const child = await connectAgent(after, childId);
      afterClients.push(child);
      expect(
        await after.daemon.agentManager.resolveLegacyParentReportDispatch(
          childId,
          mainId,
          workspaceId,
          old,
        ),
      ).toMatchObject({ hasDispatch: false });
      await expectReassignment(child, old);
      expect(await ws.listWorkspaceDurableItems({ workspaceId })).toMatchObject({ items: [] });
      const generic = await child.callTool({
        name: "report_to_parent",
        arguments: { status: "completed", summary: "Ordinary report after restart" },
      });
      expect(generic.structuredContent).toMatchObject({ success: true });
      await expectParentPrompt("Ordinary report after restart");
      await ws.waitForFinish(mainId, 5000);
      const main = await connectAgent(after, mainId);
      afterClients.push(main);
      const dispatched = await assign(main, childId, newPrompt);
      expect(dispatched.structuredContent, JSON.stringify(dispatched.content)).toMatchObject({
        deliveryStatus: "dispatched",
        taskId: task.taskId,
      });
      const fresh = receiptFor(newPrompt);
      await expectReassignment(child, { ...fresh, runToken: old.runToken });
      expect(await ws.listWorkspaceDurableItems({ workspaceId })).toMatchObject({ items: [] });
      const reported = await report(child, fresh);
      expect(reported.structuredContent, JSON.stringify(reported.content)).toMatchObject({
        success: true,
        messageId: expect.any(String),
      });
      await expectParentPrompt(
        "Human approval required. Explain this to the user and wait for their explicit answer. Never approve or proceed on the user&apos;s behalf.\n\n" +
          `Report to parent (blocked):\n\n${summary}`,
      );
      const reportId = reported.structuredContent?.messageId;
      const binding = { messageId: fresh.messageId, agentId: childId, mainAgentId: mainId };
      await vi.waitFor(async () => {
        const records = await ledger.list(workspaceId);
        const original = records.find(({ taskId }) => taskId === task.taskId);
        expect(original).toMatchObject({
          status: "in_progress",
          localTaskDispatches: [binding],
          localTaskReports: [{ ...binding, reportId }],
        });
        expect(original).not.toHaveProperty("blockingQuestion");
        expect(original).not.toHaveProperty("decisionRef");
        expect(await ws.listWorkspaceDurableItems({ workspaceId })).toMatchObject({
          items: [],
        });
        const sibling = records.find(({ taskId }) => taskId === siblingId);
        expect(sibling).toMatchObject({ status: "in_progress" });
        expect(sibling?.localTaskDispatches).toBeUndefined();
        expect(sibling?.localTaskReports).toBeUndefined();
      });
    } finally {
      await Promise.allSettled(afterClients.map((client) => client.close()));
      await after.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("two connected clients can decide a system authorization once without restoring its workspace", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "paseo-durable-wire-"));
  try {
    const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
    try {
      const url = `ws://127.0.0.1:${daemon.port}/ws`;
      const first = new DaemonClient({ url });
      const second = new DaemonClient({ url });
      let subscription: ReturnType<DaemonClient["observeWorkspaceBlockerUpdates"]> | undefined;
      try {
        await Promise.all([first.connect(), second.connect()]);
        expect(first.getLastServerInfoMessage()?.features?.workspaceDurableItemsV1).toBe(true);
        subscription = second.observeWorkspaceBlockerUpdates();
        await subscription.ready;
        const { workspace, mainAgent, error } = await first.createWorkspace({
          source: { kind: "directory", path: cwd },
          title: "Review the trace",
          topic: { hideFromModel: true },
          mainAgent: { config: { provider: "codex", cwd } },
        });
        expect(error).toBeNull();
        if (!workspace || !mainAgent) throw new Error("Expected a topic with a silent main agent");

        const workspaceId = workspace.id;
        const serverId = daemon.daemon.getServerId();
        const openRegistry = () =>
          new FileBackedWorkspaceRegistry(
            join(daemon.paseoHome, "projects", "workspaces.json"),
            createTestLogger(),
          );
        const registry = openRegistry();
        const store = openDurableItemStore({
          paseoHome: daemon.paseoHome,
          serverId,
          workspaceRegistry: registry,
          agentStorage: daemon.daemon.agentStorage,
        });
        const tracePath = join(cwd, "trace.txt");
        await writeFile(tracePath, "Original trace\n");
        const updates: string[] = [];
        second.onWorkspaceDurableItemUpdated(({ item }) => updates.push(item.requestId));
        const base = {
          serverId,
          workspaceId,
          sourceAgentId: mainAgent.id,
          sourceTurnId: "trace-turn",
        };
        const historical = await Promise.all([
          store.create({
            ...base,
            requestId: "accept-trace",
            kind: "acceptance",
            title: "Accept trace",
            evidence: [],
          }),
          store.create({
            ...base,
            requestId: "choose-trace",
            kind: "decision",
            title: "Choose a format",
            evidence: [],
          }),
        ]);
        await store.create({
          ...base,
          requestId: "authorize-peer",
          kind: "authorization",
          title: "Authorize a peer",
          evidence: [{ type: "file", path: "trace.txt" }],
        });
        await vi.waitFor(() => expect(updates).toEqual(["authorize-peer"]));
        await first.setWorkspaceDeferral({ workspaceId, action: "park" });

        const list = await second.listWorkspaceDurableItems({
          workspaceId,
          statusFilter: "pending",
        });
        expect(list).toMatchObject({
          error: null,
          items: [{ requestId: "authorize-peer", status: "pending", revision: 0 }],
          nextCursor: null,
        });

        for (const item of historical) {
          const input = { workspaceId, durableItemRequestId: item.requestId, expectedRevision: 0 };
          expect(
            await first.decideWorkspaceDurableItem({ ...input, decision: "approve" }),
          ).toMatchObject({
            error: retiredDurableError,
            item: null,
          });
          expect(await second.dismissWorkspaceDurableItem(input)).toMatchObject({
            error: retiredDurableError,
            errorCode: "ineligible",
            item: null,
          });
          await expect(store.get({ ...base, requestId: item.requestId })).resolves.toEqual(item);
        }

        const input = { workspaceId, durableItemRequestId: "authorize-peer", expectedRevision: 0 };
        await writeFile(tracePath, "Replaced trace\n");
        const stale = await first.decideWorkspaceDurableItem({ ...input, decision: "approve" });
        expect(stale.errorCode).toBe("DURABLE_ITEM_STALE_EVIDENCE");
        await writeFile(tracePath, "Original trace\n");

        const outcomes = await Promise.all([
          first.decideWorkspaceDurableItem({ ...input, decision: "approve" }),
          second.decideWorkspaceDurableItem({ ...input, decision: "reject" }),
        ]);
        const successes = outcomes.filter(({ error: responseError }) => responseError === null);
        expect(successes).toHaveLength(1);
        expect(successes[0]?.item).toMatchObject({ status: "decided", revision: 1 });
        expect(await first.listWorkspaceDurableItems({ workspaceId })).toMatchObject({
          error: null,
          items: [successes[0]?.item],
        });
        await vi.waitFor(() => expect(updates).toEqual(["authorize-peer", "authorize-peer"]));
        expect((await openRegistry().get(workspaceId))?.parkedAt).toEqual(expect.any(String));
        expect((await daemon.daemon.agentStorage.get(mainAgent.id))?.lastStatus).toBe("closed");
      } finally {
        await Promise.allSettled([subscription?.release()]);
        await Promise.allSettled([first.close(), second.close()]);
      }
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30_000);

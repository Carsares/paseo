import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { taskEvent } from "./agent/task-ledger/events.js";
import { WorkspaceTaskLedgerStore } from "./agent/task-ledger/index.js";
import { openDurableItemStore } from "./durable-items/requests.js";
import { acquirePidLock, releasePidLock } from "./pid-lock.js";
import { DaemonClient, createTestPaseoDaemon } from "./test-utils/index.js";
import { FileBackedWorkspaceRegistry } from "./workspace-registry.js";

test("a legacy workspace can dispose of one blocking task and dismiss a separate durable item", async () => {
  const daemon = await createTestPaseoDaemon();
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = new DaemonClient({ url, clientId: "disposition-client" });
  const reader = new DaemonClient({
    url,
    clientId: "disposition-client",
    sessionPermissions: ["workspace.read"],
  });
  try {
    await owner.connect();
    await reader.connect();
    expect(owner.supportsWorkspaceBlockerDispositions()).toBe(true);
    const agent = await owner.createAgent({ provider: "codex", cwd: daemon.staticDir });
    const workspaceId = (await daemon.daemon.agentStorage.get(agent.id))?.workspaceId;
    if (!workspaceId) throw new Error("Agent workspace was not created");
    const workspace = (await owner.fetchWorkspaces()).entries.find(({ id }) => id === workspaceId);
    expect(workspace).toBeDefined();
    expect(workspace?.topic).toBeFalsy();

    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const serverId = daemon.daemon.getServerId();
    const items = openDurableItemStore({
      serverId,
      paseoHome: daemon.paseoHome,
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: daemon.daemon.agentStorage,
    });
    const blocked = await ledger.upsert(workspaceId, {
      taskId: "blocked",
      title: "Blocked",
      status: "awaiting_decision",
      blockingQuestion: "Wait for feedback?",
      participants: [{ agentId: agent.id }],
      closure: { verification: { state: "blocked" } },
    });
    const other = await ledger.upsert(workspaceId, {
      taskId: "other",
      title: "Other task",
      status: "in_progress",
    });
    const input = {
      serverId,
      workspaceId,
      sourceAgentId: agent.id,
      sourceTurnId: "turn",
      title: "Check results",
      kind: "decision" as const,
      evidence: [],
    };
    await items.create({ ...input, requestId: "bound", taskId: blocked.taskId });
    await items.create({ ...input, requestId: "separate" });
    await items.create({ ...input, requestId: "auth", kind: "authorization" });

    const prospective = {
      workspaceId,
      taskId: blocked.taskId,
      expectedUpdatedAt: blocked.updatedAt,
      status: "deferred",
    } as const;
    const dismiss = { workspaceId, durableItemRequestId: "separate", expectedRevision: 0 };
    await expect(reader.setWorkspaceTaskStatus(prospective)).rejects.toThrow("not authorized");
    await expect(reader.dismissWorkspaceDurableItem(dismiss)).rejects.toThrow("not authorized");
    await expect(
      owner.dismissWorkspaceDurableItem({ ...dismiss, durableItemRequestId: "auth" }),
    ).resolves.toMatchObject({ item: null, errorCode: "ineligible" });
    await expect(
      owner.setWorkspaceTaskStatus({
        ...prospective,
        taskId: other.taskId,
        expectedUpdatedAt: other.updatedAt,
      }),
    ).resolves.toMatchObject({ errorCode: "ineligible" });
    await expect(
      owner.setWorkspaceTaskStatus({
        ...prospective,
        expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).resolves.toMatchObject({ errorCode: "stale_task", task: { status: "awaiting_decision" } });

    let deferredObserved = false;
    let expirationObserved: unknown;
    reader.onWorkspaceTasksUpdated(({ workspaceId: id, tasks }) => {
      if (
        id === workspaceId &&
        tasks.some(({ taskId, status }) => taskId === blocked.taskId && status === "deferred")
      )
        deferredObserved = true;
    });
    reader.onWorkspaceDurableItemUpdated(({ item }) => {
      if (item.requestId === "bound" && item.status === "expired") {
        expirationObserved = item;
      }
    });
    const subscription = reader.observeWorkspaceBlockerUpdates();
    await subscription.ready;
    const result = await owner.setWorkspaceTaskStatus(prospective);
    expect(result).toMatchObject({
      error: null,
      task: {
        status: "deferred",
        blockingQuestion: blocked.blockingQuestion,
        verificationState: "blocked",
      },
    });
    await expect
      .poll(() => items.get({ ...input, requestId: "bound" }))
      .toMatchObject({
        revision: 1,
        resolutionReason: "task_deferred",
      });
    await expect
      .poll(() => expirationObserved)
      .toMatchObject({ revision: 1, resolutionReason: "task_deferred" });
    await expect.poll(() => deferredObserved).toBe(true);
    expect(await ledger.list(workspaceId)).toEqual([
      other,
      {
        ...blocked,
        status: "deferred",
        updatedAt: result.task?.updatedAt,
      },
    ]);
    await expect(
      owner.decideWorkspaceDurableItem({
        workspaceId,
        durableItemRequestId: "bound",
        expectedRevision: 0,
        decision: "approve",
      }),
    ).resolves.toMatchObject({
      item: { status: "expired", revision: 1 },
      error: expect.any(String),
    });
    await expect(owner.dismissWorkspaceDurableItem(dismiss)).resolves.toMatchObject({
      item: { status: "expired", revision: 1, resolutionReason: "dismissed" },
      error: null,
    });
    await expect(owner.dismissWorkspaceDurableItem(dismiss)).resolves.toMatchObject({
      item: { status: "expired", revision: 1 },
      errorCode: "stale_item",
    });
    expect((await items.get({ ...input, requestId: "auth" }))?.status).toBe("pending");
  } finally {
    await Promise.allSettled([owner.close(), reader.close()]);
    await daemon.close();
  }
});

test("workspace tasks reach the authorized requesting socket and CLI", async () => {
  const daemon = await createTestPaseoDaemon();
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const clientId = "workspace-task-reader";
  const setup = new DaemonClient({ url });
  const reader = new DaemonClient({ url, clientId, sessionPermissions: ["workspace.read"] });
  const sibling = new DaemonClient({ url, clientId, sessionPermissions: ["workspace.read"] });
  const denied = new DaemonClient({ url, clientId, sessionPermissions: ["daemon.read"] });

  try {
    await setup.connect();
    const agent = await setup.createAgent({ provider: "codex", cwd: daemon.staticDir });
    const workspaceId = (await daemon.daemon.agentStorage.get(agent.id))?.workspaceId;
    if (!workspaceId) throw new Error("Agent workspace was not created");

    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const saved = await ledger.upsert(workspaceId, {
      taskId: "check-build",
      title: "Check the build",
      status: "verifying",
      participants: [{ agentId: agent.id }],
    });
    const report = taskEvent(agent.id, "reported_blocked", 0);
    await ledger.recordAgentEvent(workspaceId, report, daemon.daemon.getServerId(), "main");

    await denied.connect();
    await reader.connect();
    await sibling.connect();
    const siblingReplies: string[] = [];
    sibling.on("workspace.tasks.list.response", (reply) => {
      siblingReplies.push(reply.payload.requestId);
    });

    expect(reader.supportsWorkspaceTaskLedger()).toBe(true);
    const summary = {
      taskId: "check-build",
      title: "Check the build",
      status: "verifying",
      tier: "T1",
      participants: [{ agentId: agent.id }],
      recentAgentStates: [],
      latestProgress: { agentId: agent.id, kind: "reported_blocked", at: report.at },
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
    };
    await expect(reader.listWorkspaceTasks(workspaceId)).resolves.toEqual([summary]);
    await sibling.fetchWorkspaces();
    expect(siblingReplies).toEqual([]);

    await expect(denied.listWorkspaceTasks(workspaceId)).rejects.toThrow(
      "Session is not authorized for workspace.tasks.list.request",
    );

    const cwd = join(daemon.staticDir, "src");
    await mkdir(cwd);
    await acquirePidLock(daemon.paseoHome, `127.0.0.1:${daemon.port}`);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../../../cli/src/index.ts", import.meta.url)),
        "--home",
        daemon.paseoHome,
        "task",
        "show",
        "check-build",
        "--json",
      ],
      {
        cwd,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
          ),
          PASEO_HOME: daemon.paseoHome,
        },
        timeout: 15_000,
      },
    );
    expect(JSON.parse(stdout)).toEqual(summary);
  } finally {
    await Promise.allSettled([setup.close(), reader.close(), sibling.close(), denied.close()]);
    await releasePidLock(daemon.paseoHome);
    await daemon.close();
  }
});

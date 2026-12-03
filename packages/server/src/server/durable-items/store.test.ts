import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { WorkspaceDeferral } from "../workspace-deferral/deferral.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
  updateWorkspaceTopic,
} from "../workspace-registry.js";
import { AgentStorage } from "../agent/agent-storage.js";
import * as atomicFile from "../atomic-file.js";
import { DurableItemEvidenceError } from "./evidence.js";
import {
  DurableItemConflictError,
  DurableItemStore,
  TOPIC_REPORT_DECISION_PREFIX,
} from "./store.js";
import { readDurableItemTurnMessageIds, resolveDurableItemTurnTopic } from "./agent-request.js";
import { taskEvent } from "../agent/task-ledger/events.js";
import { WorkspaceTaskLedgerStore } from "../agent/task-ledger/index.js";
import type { AgentManager } from "../agent/agent-manager.js";
import { TopicDelegationStore } from "../agent/tools/topic-delegation.js";
import { TopicControlService } from "../topic-control/service.js";
import { delegationIdentity, type TurnBinding } from "../topic-control/store.js";
import { TopicThreadStore } from "../topic-threads/store.js";

const serverId = "host";
const workspaceId = "topic";
const requestId = "accept-release";
const sourceAgentId = "lead";
const now = new Date("2026-11-01T00:00:00.000Z").toISOString();

test("retains exact task and source identity across reassignment and expired report replays", async () => {
  const { dir, openStore, create } = await scenario();
  const ledger = new WorkspaceTaskLedgerStore(dir);
  const store = openStore(serverId, ledger);
  const task = await ledger.upsert(workspaceId, {
    taskId: "same",
    title: "Task",
    rootMessageId: "old",
  });
  const input = {
    workspaceId,
    task,
    sourceAgentId,
    sourceTurnId: "turn",
    summary: "Check the result",
    source: {
      type: "task_report",
      serverId,
      token: "receipt",
      taskCreatedAt: task.createdAt,
      protection: "internal",
    },
    rootMessageId: "old",
  } as const;
  const [first, duplicate] = await Promise.all([
    store.createTaskDecision(input),
    store.createTaskDecision(input),
  ]);
  expect(duplicate).toEqual(first);
  const remote = await store.createTaskDecision({
    ...input,
    source: { ...input.source, serverId: "remote" },
  });
  const human = await store.createTaskDecision({
    ...input,
    source: { ...input.source, protection: "human", token: "redline" },
  });
  await ledger.upsert(workspaceId, { taskId: task.taskId, rootMessageId: "new" });
  const authorization = await store.create({
    ...create,
    requestId: "authorization",
    kind: "authorization",
    title: "Authorize a peer",
    evidence: [],
  });
  expect((await store.list({ serverId, workspaceId, statusFilter: "pending" })).items).toEqual([
    authorization,
  ]);
  expect(await store.readTaskDecisions(workspaceId)).toEqual(
    expect.arrayContaining([expect.objectContaining({ item: human })]),
  );
  const other = await store.createTaskDecision({
    ...input,
    source: { ...input.source, token: "independent-internal" },
  });
  await store.expireReassignedTaskDecisions(
    workspaceId,
    task,
    serverId,
    sourceAgentId,
    first.requestId,
  );
  expect(await store.createTaskDecision(input)).toMatchObject({
    requestId: first.requestId,
    status: "expired",
    resolutionReason: "superseded",
    revision: 1,
  });
  const restarted = openStore();
  for (const { requestId: itemId } of [remote, human, other])
    expect(await restarted.get({ serverId, workspaceId, requestId: itemId })).toMatchObject({
      status: "pending",
    });
  const later = new Date(Date.parse(task.createdAt) + 1).toISOString();
  const recreated = await restarted.createTaskDecision({
    ...input,
    task: { ...task, createdAt: later },
    source: { ...input.source, taskCreatedAt: later },
  });
  expect(recreated.status).toBe("pending");
  expect(recreated.requestId).not.toBe(first.requestId);
});

test("recovers an agent decision after its ledger write fails and preserves compatibility reads", async () => {
  const { dir, openStore, decide } = await scenario();
  const ledger = new WorkspaceTaskLedgerStore(dir);
  const durable = openStore(serverId, ledger);
  const bind = (reader: WorkspaceTaskLedgerStore, store: DurableItemStore) =>
    reader.bindTaskDecisions({
      serverId,
      list: (id) => store.readTaskDecisions(id),
      migrate: async () => undefined,
      expireReassigned: async () => {},
    });
  const unbind = bind(ledger, durable);
  onTestFinished(unbind);
  const taskId = "ship";
  const task = await ledger.upsert(workspaceId, { taskId, title: "Ship", status: "in_progress" });
  const evidencePath = join(dir, "proof.txt");
  await writeFile(evidencePath, "first version");
  const register = (token: string) => (current: typeof task) =>
    durable.createTaskDecision({
      workspaceId,
      task: current,
      sourceAgentId,
      sourceTurnId: "turn-1",
      title: "Choose the release date",
      summary: "Can we ship Friday?",
      evidence: [{ type: "file", path: "proof.txt" }],
      source: {
        type: "agent_request",
        serverId,
        token,
        taskCreatedAt: current.createdAt,
        protection: "human",
      },
    });
  const file = join(dir, "tasks", `${workspaceId}.json`);
  const originalWrite = atomicFile.writeJsonFileAtomic;
  const write = vi
    .spyOn(atomicFile, "writeJsonFileAtomic")
    .mockImplementation(async (path, ...args) => {
      if (path.endsWith(`/tasks/${workspaceId}.json`)) throw new Error("Lost ledger rename");
      await originalWrite(path, ...args);
    });
  try {
    await expect(
      ledger.bindAgentTaskDecision(workspaceId, taskId, register("first")),
    ).rejects.toThrow("Lost ledger rename");
    expect((await ledger.readCommitted(workspaceId))[0]).toEqual(task);
  } finally {
    write.mockRestore();
  }

  unbind();
  const reopened = new WorkspaceTaskLedgerStore(dir);
  const reopenedDurable = openStore(serverId, reopened);
  onTestFinished(bind(reopened, reopenedDurable));
  const [{ item }] = await reopenedDurable.readTaskDecisions(workspaceId);
  const compat = {
    status: "awaiting_decision",
    decisionRef: { requestId: item.requestId },
    blockingQuestion: "Can we ship Friday?",
    blockingQuestionGeneration: item.requestId,
  };
  expect((await reopened.list(workspaceId))[0]).toMatchObject(compat);
  expect((await reopened.readCommitted(workspaceId))[0]).toMatchObject(compat);
  await expect(
    reopened.setBlockingTaskStatus(
      workspaceId,
      {
        taskId,
        status: "canceled",
        expectedUpdatedAt: task.updatedAt,
      },
      () => {},
    ),
  ).resolves.toMatchObject({ status: "stale_task", task: compat });
  await expect(
    reopened.bindAgentTaskDecision(workspaceId, taskId, register("first")),
  ).resolves.toEqual(item);
  await expect(
    reopened.bindAgentTaskDecision(workspaceId, taskId, register("second")),
  ).rejects.toBeInstanceOf(DurableItemConflictError);
  await reopened.syncFromTurnOutcome(workspaceId, taskId, (current) => {
    expect(current).toMatchObject(compat);
    return { latestReplyPreview: "Updated from a report" };
  });
  const [stored] = JSON.parse(await readFile(file, "utf8"));
  expect(stored).toMatchObject({
    decisionRef: compat.decisionRef,
    latestReplyPreview: "Updated from a report",
  });
  expect(stored).not.toHaveProperty("blockingQuestion");
  expect(stored).not.toHaveProperty("blockingQuestionGeneration");
  expect(await reopenedDurable.readTaskDecisions(workspaceId)).toMatchObject([{ item }]);

  await writeFile(evidencePath, "modified after the request");
  await expect(
    reopenedDurable.decide({ ...decide, durableItemRequestId: item.requestId }),
  ).rejects.toBeInstanceOf(DurableItemEvidenceError);
  expect((await reopened.list(workspaceId))[0]).toMatchObject(compat);
  await reopenedDurable.decide({
    ...decide,
    decision: "reject",
    durableItemRequestId: item.requestId,
  });
  expect((await reopened.readCommitted(workspaceId))[0]?.blockingQuestion).toBeUndefined();
  expect((await reopened.list(workspaceId))[0]).toMatchObject({ status: "in_progress" });
});

test("replacing a dispatch on the same agent expires only the internal blocker from that dispatch", async () => {
  const { dir, openStore } = await scenario();
  const ledger = new WorkspaceTaskLedgerStore(dir);
  const durable = openStore(serverId, ledger);
  onTestFinished(
    ledger.bindTaskDecisions({
      serverId,
      list: (id) => durable.readTaskDecisions(id),
      migrate: async () => undefined,
      expireReassigned: (id, task, previous) =>
        durable.expireReassignedTaskDecisions(
          id,
          task,
          previous.serverId ?? serverId,
          previous.agentId,
          previous.requestId,
        ),
    }),
  );
  const taskId = "ship";
  const dispatch = { messageId: "old-message", agentId: sourceAgentId, mainAgentId: "main" };
  const update = { taskId, title: "Ship", leadAgentId: sourceAgentId, leadServerId: serverId };
  const task = await ledger.upsert(workspaceId, update, [], {
    ...dispatch,
    expectedTaskCreatedAt: null,
  });
  expect(
    await ledger.reserveLocalTaskReport(
      workspaceId,
      taskId,
      dispatch,
      "original-report",
      task.createdAt,
    ),
  ).toBe(true);
  const create = (reportId: string, protection: "internal" | "human") =>
    durable.createTaskDecision({
      workspaceId,
      task,
      sourceAgentId,
      sourceTurnId: "original-turn",
      source: {
        type: "task_report",
        token: JSON.stringify([serverId, sourceAgentId, reportId]),
        serverId,
        taskCreatedAt: task.createdAt,
        protection,
      },
    });
  const internal = await create("original-report", "internal");
  const human = await create("human-review", "human");
  const unrelated = await create("unrelated", "internal");

  await ledger.upsert(workspaceId, update, [], {
    ...dispatch,
    messageId: "replacement",
    replacesMessageId: dispatch.messageId,
    expectedTaskCreatedAt: task.createdAt,
  });
  await expect(
    durable.get({ workspaceId, serverId, requestId: internal.requestId }),
  ).resolves.toMatchObject({ status: "expired", resolutionReason: "superseded" });
  for (const item of [human, unrelated])
    await expect(
      durable.get({ workspaceId, serverId, requestId: item.requestId }),
    ).resolves.toEqual(item);
});

async function scenario(cwd?: string) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-durable-items-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const logger = createTestLogger();
  const registry = new FileBackedWorkspaceRegistry(join(dir, "workspaces.json"), logger);
  const agents = new AgentStorage(join(dir, "agents"), logger);
  const workspace = createPersistedWorkspaceRecord({
    workspaceId,
    projectId: "project",
    cwd: cwd ?? dir,
    kind: "directory",
    displayName: "Topic",
    createdAt: now,
    updatedAt: now,
  });
  await registry.upsert(workspace);
  await agents.upsert({
    id: sourceAgentId,
    workspaceId,
    cwd: workspace.cwd,
    provider: "claude",
    title: null,
    labels: {},
    metadata: {},
    createdAt: now,
    updatedAt: now,
    lastStatus: "closed",
  });
  const filePath = join(dir, "items.json");
  const openStore = (
    host = serverId,
    taskLedger?: WorkspaceTaskLedgerStore,
    proveHistoricalBlocker?: ConstructorParameters<
      typeof DurableItemStore
    >[0]["proveHistoricalBlocker"],
  ) =>
    new DurableItemStore({
      filePath,
      serverId: host,
      getWorkspace: (id) => registry.get(id),
      getSourceAgent: (id) => agents.get(id),
      taskLedger,
      proveHistoricalBlocker,
      logger,
      now: () => Date.parse(now),
    });
  return {
    dir,
    filePath,
    logger,
    registry,
    workspace,
    openStore,
    deferral: new WorkspaceDeferral(registry, logger),
    create: {
      serverId,
      workspaceId,
      requestId,
      sourceAgentId,
      sourceTurnId: "turn-1",
      kind: "acceptance",
      title: "Accept release",
    } as const,
    decide: {
      serverId,
      workspaceId,
      durableItemRequestId: requestId,
      expectedRevision: 0,
      principalId: "principal-a",
      decision: "approve",
    } as const,
  };
}

test("competing decisions commit once, preserve the real principal, and never restore a parked workspace", async () => {
  const { dir, filePath, registry, deferral, openStore, create, decide } = await scenario();
  await writeFile(join(dir, "trace.txt"), "Verified trace");
  await deferral.set({ workspaceId, action: "park" });
  const parked = await registry.get(workspaceId);
  const first = openStore();
  const second = openStore();
  await expect(
    first.create({ ...create, evidence: [{ type: "file", path: "trace.txt" }] }),
  ).resolves.toMatchObject({ status: "pending", revision: 0 });
  await expect(second.create({ ...create, evidence: [] })).rejects.toBeInstanceOf(
    DurableItemConflictError,
  );
  const recovered = openStore();
  await expect(recovered.list({ serverId, statusFilter: "pending" })).resolves.toMatchObject({
    items: [],
  });
  await expect(recovered.get(create)).resolves.toMatchObject({
    requestId,
    sourceTurnId: "turn-1",
    status: "pending",
  });
  const results = await Promise.allSettled([
    first.decide(decide),
    second.decide({ ...decide, principalId: "principal-b", decision: "reject" }),
  ]);
  expect(results).toEqual([
    {
      status: "fulfilled",
      value: expect.objectContaining({ status: "decided", decision: "approve", revision: 1 }),
    },
    { status: "rejected", reason: expect.any(DurableItemConflictError) },
  ]);
  await expect(openStore().list({ serverId })).resolves.toMatchObject({
    items: [{ status: "decided", decision: "approve", revision: 1 }],
  });
  expect(JSON.parse(await readFile(filePath, "utf8"))).toMatchObject({
    items: [{ decidedByPrincipalId: "principal-a" }],
  });
  expect(await registry.get(workspaceId)).toEqual(parked);
});

test("subscribers on another store receive only committed changes in revision order", async () => {
  const { filePath, openStore, create, decide } = await scenario();
  const observed: WorkspaceDurableItem[] = [];
  const snapshots: unknown[] = [];
  const unsubscribe = openStore().subscribe((item) => {
    observed.push(item);
    snapshots.push(JSON.parse(readFileSync(filePath, "utf8")));
  });
  onTestFinished(unsubscribe);

  const initial = { ...create, kind: "decision" as const, evidence: [] };
  const writer = openStore();
  await writer.create(initial);
  await expect(writer.create(initial)).rejects.toBeInstanceOf(DurableItemConflictError);
  const legacyDecision = await writer.decide(decide);
  await expect(writer.decide(decide)).rejects.toBeInstanceOf(DurableItemConflictError);

  const topicRequestId = "topic-decision";
  const action = {
    ...decide,
    durableItemRequestId: topicRequestId,
    topicDecisionOperationId: "topic-operation",
  };
  await writer.create({ ...initial, requestId: topicRequestId });
  const topicDecision = await writer.decide(action);
  await expect(openStore().decide(action)).resolves.toEqual(topicDecision);

  const expiringRequestId = "expiring";
  await writer.create({ ...initial, requestId: expiringRequestId });
  await writer.expire({ serverId, workspaceId, requestId: expiringRequestId, expectedRevision: 0 });
  unsubscribe();
  await writer.create({ ...initial, requestId: "after-unsubscribe" });

  expect(observed.map((item) => [item.requestId, item.status, item.revision])).toEqual([
    [requestId, "pending", 0],
    [requestId, "decided", 1],
    [topicRequestId, "pending", 0],
    [topicRequestId, "decided", 1],
    [expiringRequestId, "pending", 0],
    [expiringRequestId, "expired", 1],
  ]);
  expect(observed[1]).toEqual(legacyDecision);
  expect(observed[3]).toEqual(topicDecision);
  expect(observed[3]).not.toHaveProperty("topicDecisionOperationId");
  for (const [index, item] of observed.entries()) {
    expect(snapshots[index]).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({
            requestId: item.requestId,
            status: item.status,
            revision: item.revision,
          }),
        }),
      ]),
    });
  }
});

test("reconciles exact task closures on read and on late creation", async () => {
  const { dir, openStore, create, decide } = await scenario();
  const ledger = new WorkspaceTaskLedgerStore(dir);
  const oldStore = openStore();
  const current = openStore(serverId, ledger);
  const observed: WorkspaceDurableItem[] = [];
  onTestFinished(current.subscribe((item) => observed.push(item)));
  const base = { ...create, kind: "decision" as const, evidence: [] };
  const binding = { taskId: "ship", rootMessageId: "root", topicKey: "task:ship" };

  await oldStore.create({ ...create, ...binding, evidence: [] });
  await oldStore.create({ ...base, ...binding, requestId: "stale-dismiss" });
  await oldStore.create({
    ...base,
    requestId: "unrelated",
    rootMessageId: "root",
    topicKey: "msg:root",
  });
  await oldStore.create({ ...base, ...binding, requestId: "wrong-target", topicKey: "task:other" });
  await oldStore.create({ ...base, ...binding, requestId: "wrong-root", rootMessageId: "other" });
  await oldStore.create({ ...base, ...binding, requestId: "authorization", kind: "authorization" });
  await ledger.upsert(workspaceId, { ...binding, title: "Ship", status: "completed" });
  observed.length = 0;

  await expect(
    current.dismiss({ serverId, workspaceId, requestId: "stale-dismiss", expectedRevision: 0 }),
  ).rejects.toMatchObject({
    item: { status: "expired", revision: 1, resolutionReason: "task_completed" },
  });
  await expect(
    current.list({ serverId, workspaceId, statusFilter: "pending" }),
  ).resolves.toMatchObject({
    items: [{ requestId: "authorization" }],
  });
  await expect(current.decide(decide)).rejects.toMatchObject({
    item: { status: "expired", revision: 1, resolutionReason: "task_completed" },
  });
  await current.reconcileTaskClosures(workspaceId);
  expect(observed).toMatchObject([
    { requestId: "stale-dismiss", revision: 1, resolutionReason: "task_completed" },
    { requestId, revision: 1, resolutionReason: "task_completed" },
  ]);
  for (const status of ["canceled", "deferred"] as const) {
    await ledger.upsert(workspaceId, { taskId: status, title: status, status });
    await expect(
      current.create({ ...base, requestId: status, topicKey: `task:${status}` }),
    ).resolves.toMatchObject({
      status: "expired",
      resolutionReason: `task_${status}`,
      revision: 1,
    });
  }
});

test("expiry of an explicitly replaced item requires a committed decision for that target", async () => {
  const { openStore, create, decide } = await scenario();
  const store = openStore();
  const base = { ...create, kind: "decision" as const, evidence: [], taskId: "ship" };
  await store.create(base);
  await store.create({ ...base, requestId: "neighbor", sourceTurnId: "turn-2" });
  await expect(
    store.create({
      ...base,
      requestId: "wrong",
      taskId: "other",
      replacesRequestId: requestId,
    }),
  ).rejects.toThrow("same target");
  await store.create({
    ...base,
    requestId: "replacement",
    sourceTurnId: "turn-3",
    replacesRequestId: requestId,
  });
  expect(await store.get(create)).toMatchObject({ status: "pending", revision: 0 });
  await openStore().decide({ ...decide, durableItemRequestId: "replacement" });
  await expect(store.get(create)).resolves.toMatchObject({
    status: "expired",
    revision: 1,
    resolutionReason: "superseded",
  });
  await expect(store.get({ ...create, requestId: "neighbor" })).resolves.toMatchObject({
    status: "pending",
  });
});

test("recovers only acceptances superseded by an attributable topic delivery", async () => {
  const { dir, registry, filePath, openStore, create } = await scenario();
  const scope = { workspaceId, mainAgentId: "main", rootMessageId: "root" };
  const binding = (turnId: string, taskId?: string, messageId = "dispatch"): TurnBinding => ({
    scope: { ...scope, taskId, topicKey: taskId ? `task:${taskId}` : "msg:root" },
    delegationId: delegationIdentity(workspaceId, serverId, sourceAgentId, messageId),
    delegationMessageId: messageId,
    sourceMessageId: messageId,
    turn: {
      turnId,
      targetAgentId: sourceAgentId,
      targetServerId: serverId,
      sessionGeneration: "session",
    },
  });
  const delegations = new TopicDelegationStore(dir);
  for (const messageId of ["dispatch", "other-dispatch"]) {
    await delegations.admit({
      ...scope,
      rootPromptText: "Ship the release",
      messageId,
      agentId: sourceAgentId,
      serverId,
      reportRequired: true,
    });
  }
  const makeControl = (store?: DurableItemStore) =>
    new TopicControlService({
      paseoHome: dir,
      serverId,
      manager: {
        topicDelegations: delegations,
        setTopicControlObserver() {},
        subscribe: () => () => {},
        getCurrentTopicControlBody: () => undefined,
      } as unknown as AgentManager,
      storage: new AgentStorage(join(dir, "agents"), createTestLogger()),
      threads: new TopicThreadStore(dir),
      requireMain: async () => {},
      listTasks: async () => [],
      listItems: async () => [],
      available: async () => true,
      logger: createTestLogger(),
      publish: () => {},
      expireSupersededAcceptances: store?.expireSupersededAcceptances.bind(store),
    });
  const history = makeControl();
  const finish = async (turn: TurnBinding, text?: string) => {
    history.observe({ kind: "started", binding: turn });
    history.observe({
      kind: "completed",
      binding: turn,
      body:
        text === undefined ? undefined : { sourceMessageId: `answer-${turn.turn.turnId}`, text },
    });
    await history.revision(workspaceId);
  };
  try {
    await finish(binding("older", "ship"), "Older delivery");
    await finish(binding("turn-1"), "Original delivery before task binding");
    await finish(binding("empty", "ship"), "   ");
    await finish(binding("other", "ship", "other-dispatch"), "A more recent delivery");
    const unrelated = binding("undispatched", "ship");
    await finish(
      { ...unrelated, delegationMessageId: undefined },
      "Just a reply in the same topic",
    );
    const otherSource = binding("other-source", "ship");
    await finish(
      { ...otherSource, turn: { ...otherSource.turn, targetAgentId: "another-agent" } },
      "A reply from another agent",
    );

    const writer = openStore();
    const item = {
      ...create,
      taskId: "ship",
      rootMessageId: "root",
      topicKey: "task:ship",
      evidence: [],
    };
    for (const fields of [
      {},
      { requestId: "wrong-task", taskId: "other", topicKey: "task:other" },
      { requestId: "wrong-root", rootMessageId: "other" },
      { requestId: "wrong-source-turn", sourceTurnId: "unobserved" },
      { requestId: "wrong-source-agent", sourceTurnId: "other-source" },
      { requestId: "neighbor", sourceTurnId: "other" },
      { requestId: "decision", kind: "decision" },
    ] as const) {
      await writer.create({ ...item, ...fields });
    }

    const current = openStore();
    const recovered = makeControl(current);
    onTestFinished(() => recovered.close());
    onTestFinished(
      current.registerAcceptanceHandling({
        capture: (source, commit) => recovered.captureAcceptance(source, commit),
        reconcile: (id) => recovered.reconcileSupersededAcceptances(id),
      }),
    );
    const read = () => current.list({ serverId, workspaceId, statusFilter: "pending" });
    expect((await read()).items).toEqual([]);

    const replacement = binding("replacement", "ship");
    await finish(replacement);
    await history.recordReport({
      scope: replacement.scope,
      delegationId: replacement.delegationId,
      turnId: replacement.turn.turnId,
      targetAgentId: sourceAgentId,
      sourceMessageId: "report",
      text: "Verified replacement delivery",
      status: "completed",
    });
    // A legacy workspace has no topic even if it has durable items.
    expect((await read()).items).toEqual([]);
    await updateWorkspaceTopic(registry, { workspaceId, updatedAt: now, upgradeToTopic: true });

    const changes: WorkspaceDurableItem[] = [];
    onTestFinished(current.subscribe((changed) => changes.push(changed)));
    const remaining = [
      "wrong-task",
      "wrong-root",
      "wrong-source-turn",
      "wrong-source-agent",
      "neighbor",
      "decision",
    ];
    const beforeRead = await readFile(filePath, "utf8");
    expect((await read()).items).toEqual([]);
    expect(changes).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(beforeRead);
    await current.reconcileAcceptanceReplacements(workspaceId);
    for (const itemId of remaining) {
      await expect(
        current.get({ serverId, workspaceId, requestId: itemId }),
      ).resolves.toMatchObject({
        status: "pending",
        revision: 0,
      });
    }
    const expired = { requestId, status: "expired", revision: 1, resolutionReason: "superseded" };
    expect(changes).toMatchObject([expired]);
    expect(changes[0]).not.toHaveProperty("decision");
    expect(JSON.parse(await readFile(filePath, "utf8"))).toMatchObject({
      items: expect.arrayContaining([{ item: expect.objectContaining(expired) }]),
    });
    await expect(current.create({ ...item, requestId: "late" })).resolves.toMatchObject({
      ...expired,
      requestId: "late",
    });
  } finally {
    history.close();
  }
});

test("does not notify subscribers if the atomic file replacement fails", async () => {
  const { filePath, openStore, create } = await scenario();
  const observed: WorkspaceDurableItem[] = [];
  onTestFinished(openStore().subscribe((item) => observed.push(item)));
  await expect(
    openStore().create({ ...create, kind: "decision", evidence: [] }, () => mkdirSync(filePath)),
  ).rejects.toThrow();
  expect(observed).toEqual([]);
});

test("a disconnected source cannot dismiss an item while its write waits in the durable lane", async () => {
  const { openStore, create } = await scenario();
  const store = openStore();
  await store.create({ ...create, kind: "decision", evidence: [] });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = store.withPendingWorkspaceItems(create, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const controller = new AbortController();
  const dismiss = store.dismiss({ ...create, expectedRevision: 0 }, () =>
    controller.signal.throwIfAborted(),
  );
  const rejected = expect(dismiss).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  release.resolve();
  await held;
  await rejected;
  await expect(store.get(create)).resolves.toMatchObject({ status: "pending", revision: 0 });
});

test("a bulk dismissal cannot prove a redline after reopening the store", async () => {
  const { openStore, create } = await scenario();
  const base = {
    ...create,
    rootMessageId: "root",
    topicKey: "msg:root",
    kind: "decision",
    evidence: [],
  } as const;
  const bulk = { ...base, requestId: TOPIC_REPORT_DECISION_PREFIX + "bulk" };
  const manual = { ...base, requestId: TOPIC_REPORT_DECISION_PREFIX + "manual" };
  const store = openStore(serverId, undefined, async (item) => item.requestId === bulk.requestId);
  await store.create(bulk);
  await store.create(manual);
  await store.dismiss({ ...bulk, bulk: true, expectedRevision: 0 });
  await store.dismiss({ ...manual, expectedRevision: 0 });

  const reopened = openStore();
  await expect(reopened.readUntaskedRedlineDecision(bulk)).resolves.toBe("mismatch");
  await expect(reopened.readUntaskedRedlineDecision(manual)).resolves.toBe("recorded");
  const { items } = await reopened.list({ serverId, workspaceId });
  expect(items).toHaveLength(2);
  for (const item of items) {
    expect(item).toMatchObject({ status: "expired", resolutionReason: "dismissed", revision: 1 });
    expect(item).not.toHaveProperty("dismissedInBulk");
  }
});

test("listing ignores historical proofs and an unreadable proof preserves the pending record", async () => {
  const { filePath, logger, openStore, create } = await scenario();
  const warn = vi.spyOn(logger, "warn");
  const base = {
    ...create,
    rootMessageId: "root",
    topicKey: "msg:root",
    kind: "decision",
    evidence: [],
  } as const;
  const unreadable = { ...base, requestId: TOPIC_REPORT_DECISION_PREFIX + "unreadable" };
  const noMatch = { ...base, requestId: TOPIC_REPORT_DECISION_PREFIX + "no-match" };
  const verified = { ...base, requestId: TOPIC_REPORT_DECISION_PREFIX + "verified" };
  const store = openStore(serverId, undefined, async (item) => {
    if (item.requestId === unreadable.requestId) {
      throw Object.assign(new Error("private receipt content"), { code: "EIO", errno: -5 });
    }
    return item.requestId === verified.requestId;
  });
  await store.create(unreadable);
  await store.create(noMatch);
  const third = await store.create(verified);
  const persisted = await readFile(filePath, "utf8");
  await expect(store.list({ serverId, workspaceId })).resolves.toEqual({
    items: [],
    nextCursor: null,
  });
  expect(warn).not.toHaveBeenCalled();
  await expect(store.get(verified)).resolves.toEqual(third);
  for (const item of [unreadable, noMatch]) {
    await expect(store.dismiss({ ...item, bulk: true, expectedRevision: 0 })).rejects.toMatchObject(
      { code: "ineligible" },
    );
    await expect(store.get(item)).resolves.toMatchObject({ status: "pending", revision: 0 });
    await expect(store.readUntaskedRedlineDecision(item)).resolves.toBe("recorded");
  }
  await expect(readFile(filePath, "utf8")).resolves.toBe(persisted);
  const diagnostic = [
    { workspaceId, durableItemRequestId: unreadable.requestId, reason: "read_failed" },
    "Could not verify historical parent report",
  ];
  expect(warn.mock.calls).toEqual([diagnostic]);
});

test("preserves topic attribution on disk and replays only the same topic decision operation", async () => {
  const { filePath, openStore, create, decide } = await scenario();
  const topic = { taskId: "release", topicKey: "task:release", rootMessageId: "first-prompt" };
  await openStore().create({ ...create, ...topic, kind: "decision", evidence: [] });
  await expect(openStore().listPendingWorkspaceItems(create)).resolves.toEqual([]);
  await expect(openStore().get(create)).resolves.toMatchObject({ ...topic, status: "pending" });
  const action = {
    ...decide,
    topicDecisionOperationId: "topic-decision-operation",
    note: "  Ship the release.\n",
  };
  const first = await openStore().decide(action);
  expect(first).toMatchObject({ ...topic, revision: 1, decision: "approve", note: action.note });
  expect(first).not.toHaveProperty("topicDecisionOperationId");
  expect(JSON.parse(await readFile(filePath, "utf8"))).toMatchObject({
    items: [
      {
        item: first,
        decidedByPrincipalId: action.principalId,
        topicDecisionOperationId: action.topicDecisionOperationId,
      },
    ],
  });

  const reopened = openStore();
  await expect(reopened.decide(action)).resolves.toEqual(first);
  await expect(reopened.decide({ ...action, note: "Ship the release." })).resolves.toEqual(first);
  for (const patch of [
    { topicDecisionOperationId: "another-operation" },
    { topicDecisionOperationId: undefined },
    { principalId: "another-principal" },
    { expectedRevision: 1 },
    { decision: "reject" },
    { note: "Hold the release." },
  ] as const) {
    await expect(reopened.decide({ ...action, ...patch })).rejects.toMatchObject({
      name: "DurableItemConflictError",
      item: first,
    });
  }
  await expect(openStore().listPendingWorkspaceItems(create)).resolves.toEqual([]);
});

test("treats a blank topic decision note as absent after reopening the store", async () => {
  const { openStore, create, decide } = await scenario();
  await openStore().create({ ...create, kind: "decision", evidence: [] });
  const action = { ...decide, topicDecisionOperationId: "operation-without-note" };
  const first = await openStore().decide(action);

  await expect(openStore().decide({ ...action, note: " \t\n " })).resolves.toEqual(first);
});

test("requires the existing authorization path even with a topic operation ID", async () => {
  const { openStore, create, decide } = await scenario();
  await openStore().create({ ...create, kind: "authorization", evidence: [] });
  const action = { ...decide, note: "  Keep the legacy note.  " };
  const topicAction = { ...action, topicDecisionOperationId: "authorization-operation" };
  await expect(openStore().decide(topicAction)).rejects.toThrow(
    /cannot be decided through a topic/,
  );
  await expect(openStore().get(create)).resolves.toMatchObject({ status: "pending", revision: 0 });
  const decided = await openStore().decide(action);
  expect(decided).toMatchObject({ status: "decided", revision: 1, note: action.note });
  await expect(openStore().decide(action)).rejects.toBeInstanceOf(DurableItemConflictError);
  await expect(openStore().decide(topicAction)).rejects.toThrow(
    /cannot be decided through a topic/,
  );
});

test("rechecks the initiating turn before committing an evidence-backed topic decision", async () => {
  const { dir, openStore, create, decide } = await scenario();
  await writeFile(join(dir, "trace.txt"), "Verified trace");
  await openStore().create({ ...create, evidence: [{ type: "file", path: "trace.txt" }] });
  let checks = 0;
  const action = { ...decide, topicDecisionOperationId: "topic-decision-operation" };
  await expect(
    openStore().decide(action, () => {
      if (++checks === 2) throw new Error("The initiating turn has ended.");
    }),
  ).rejects.toThrow("The initiating turn has ended.");
  await expect(openStore().get(create)).resolves.toMatchObject({ status: "pending", revision: 0 });
});

test("only assigns a reused specialist's request to the task that dispatched its current turn", () => {
  const task = {
    taskId: "release",
    rootMessageId: "root",
    status: "in_progress",
    tier: "T1",
    title: "Release",
    participants: [{ agentId: "resident" }],
    createdAt: now,
    updatedAt: now,
    events: [taskEvent("resident", "dispatched", 0, "running", "previous-prompt")],
  } as const;
  const input = {
    agentId: "resident",
    resetEpoch: 0,
    tasks: [{ ...task, participants: [...task.participants], events: [...task.events] }],
    entries: [],
  };
  expect(
    resolveDurableItemTurnTopic({ ...input, messageIds: new Set(["independent-prompt"]) }),
  ).toBeUndefined();
  const messageIds = readDurableItemTurnMessageIds(
    [
      {
        seq: 1,
        timestamp: now,
        turnId: "dispatch-turn",
        item: {
          type: "tool_call",
          callId: "paseo-agent-message:previous-prompt",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Do the work" },
          agentMessage: { event: "message", sender: { id: "main" }, text: "Do the work" },
        },
      },
    ],
    "dispatch-turn",
  );
  expect(resolveDurableItemTurnTopic({ ...input, messageIds })).toEqual({
    taskId: "release",
    topicKey: "task:release",
    rootMessageId: "root",
  });
  expect(
    resolveDurableItemTurnTopic({
      ...input,
      messageIds: new Set(["next-prompt"]),
      pendingBindings: [
        {
          agentId: "resident",
          workspaceId,
          messageId: "next-prompt",
          taskId: "new-task",
        },
      ],
    }),
  ).toEqual({ taskId: "new-task", topicKey: "task:new-task", rootMessageId: undefined });
});

test("rejects missing, changed, expired and foreign-host evidence on approval", async () => {
  const { dir, openStore, create, decide } = await scenario();
  const store = openStore();
  const path = join(dir, "trace.txt");
  await writeFile(path, "Original trace");
  await store.create({ ...create, evidence: [{ type: "file", path: "trace.txt" }] });
  await writeFile(path, "Edited trace");
  const stale = { errorCode: "DURABLE_ITEM_STALE_EVIDENCE" };
  await expect(store.decide(decide)).rejects.toMatchObject(stale);
  await rm(path);
  await expect(store.decide(decide)).rejects.toMatchObject(stale);
  await expect(openStore("other").decide(decide)).rejects.toMatchObject(stale);
  await expect(openStore("other").decide({ ...decide, serverId: "other" })).rejects.toMatchObject(
    stale,
  );
  await store.expire({ serverId, workspaceId, requestId, expectedRevision: 0 });
  await expect(store.decide({ ...decide, expectedRevision: 1 })).rejects.toMatchObject({
    item: { status: "expired", revision: 1 },
  });
  await store.create({ ...create, requestId: "empty", evidence: [] });
  await expect(store.decide({ ...decide, durableItemRequestId: "empty" })).rejects.toMatchObject(
    stale,
  );
  await expect(
    store.decide({
      ...decide,
      durableItemRequestId: "empty",
      decision: "request_changes",
    }),
  ).resolves.toMatchObject({ status: "decided", decision: "request_changes" });
});

test("binds Git file evidence to the current checkout HEAD and worktree fingerprint", async () => {
  const repoRoot = await realpath(fileURLToPath(new URL("../../../../..", import.meta.url)));
  const { openStore, create, decide, filePath } = await scenario(repoRoot);
  const store = openStore();
  const item = await store.create({
    ...create,
    evidence: [{ type: "git", repoRoot, path: "packages/server/CLAUDE.md" }],
  });
  expect(item.evidence).toEqual([
    {
      type: "git",
      path: "packages/server/CLAUDE.md",
      repoRoot,
      headSha: expect.stringMatching(/^[a-f0-9]{40,64}$/),
      blobOrIndexFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  ]);
  const expected = item.evidence[0];
  if (expected?.type !== "git") throw new Error("Expected Git evidence");
  for (const stale of [
    { ...expected, headSha: "outdated-head" },
    { ...expected, blobOrIndexFingerprint: "outdated-worktree" },
  ]) {
    await writeFile(
      filePath,
      JSON.stringify({ version: 1, serverId, items: [{ item: { ...item, evidence: [stale] } }] }),
    );
    await expect(store.decide(decide)).rejects.toMatchObject({
      errorCode: "DURABLE_ITEM_STALE_EVIDENCE",
    });
  }
  await writeFile(filePath, JSON.stringify({ version: 1, serverId, items: [{ item }] }));
  await expect(store.decide(decide)).resolves.toMatchObject({ status: "decided" });
});

test("isolates workspaces sharing a directory and pages only visible items", async () => {
  const { workspace, registry, openStore, create, decide } = await scenario();
  const other = "other-workspace";
  await registry.upsert({ ...workspace, workspaceId: other });
  const store = openStore();
  await expect(store.create({ ...create, workspaceId: other, evidence: [] })).rejects.toThrow(
    "source is unavailable",
  );
  await store.create({ ...create, kind: "authorization", evidence: [] });
  await store.create({ ...create, requestId: "historical", evidence: [] });
  await store.create({ ...create, kind: "authorization", requestId: "second", evidence: [] });
  await expect(store.decide({ ...decide, workspaceId: other })).rejects.toThrow("does not exist");
  const first = await store.list({ serverId, workspaceId, limit: 1 });
  expect(first).toMatchObject({ items: [{ requestId }], nextCursor: expect.any(String) });
  await expect(
    store.list({ serverId, workspaceId, cursor: first.nextCursor! }),
  ).resolves.toMatchObject({
    items: [{ requestId: "second" }],
    nextCursor: null,
  });
  await registry.update(workspaceId, (entry) => ({ ...entry, archivedAt: now }));
  await expect(store.list({ serverId, workspaceId })).resolves.toEqual({
    items: [],
    nextCursor: null,
  });
  await expect(store.decide(decide)).rejects.toThrow("Workspace is unavailable");
});

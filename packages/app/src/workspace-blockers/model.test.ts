import { describe, expect, it } from "vitest";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { PendingPermission } from "@/types/shared";
import {
  buildWorkspaceBlockers,
  canDismissDurableItem,
  createBulkDismissSnapshot,
  groupWorkspacePermissions,
  isBlockingWorkspaceTask,
  isBulkDismissEligibleBlocker,
  isBulkDismissEligibleDurableItem,
  isBulkDismissSnapshotItemCurrent,
  workspaceBlockerScopeKey,
} from "./model";

const timestamp = "2026-11-25T08:00:00.000Z";
const scope = { serverId: "host", workspaceId: "workspace" };
const first = { ...scope, workspaceLabel: "Workspace", agentLabel: () => undefined };
const durable: WorkspaceDurableItem = {
  workspaceId: scope.workspaceId,
  requestId: "same",
  sourceAgentId: "main",
  sourceTurnId: "turn",
  kind: "decision",
  title: "Approve export",
  status: "pending",
  revision: 1,
  evidence: [],
  createdAt: timestamp,
};
const task: WorkspaceTaskSummary = {
  taskId: "same",
  title: "Export",
  status: "in_progress",
  tier: "T1",
  participants: [],
  createdAt: timestamp,
  updatedAt: timestamp,
};

function pending(agentId: string, key: string): PendingPermission {
  return { key, agentId, request: { id: "same", name: "Export", provider: "codex", kind: "tool" } };
}

describe("workspace blockers", () => {
  it("uses the pending queue and exact host, workspace, agent, and request identities", () => {
    const agent = {
      id: "main",
      title: "Main Control",
      workspaceId: scope.workspaceId,
      archivedAt: null,
      background: false,
      attentionReason: "permission",
      pendingPermissions: [pending("main", "old").request],
    };
    const peer = { ...agent, id: "peer" };
    const other = { ...agent, id: "other", workspaceId: "other-workspace" };
    const archived = { ...agent, id: "archived", archivedAt: new Date(timestamp) };
    const agents = new Map([agent, peer, other, archived].map((entry) => [entry.id, entry]));
    const permissions = ["main", "main", "peer", "archived", "other"].map((id, index) =>
      pending(id, String(index)),
    );
    const pendingByKey = new Map(permissions.map((entry) => [entry.key, entry]));
    const hostIds = ["host", "other-host"];
    const directories = hostIds.map((serverId) => ({
      serverId,
      agents,
      agentDetails: undefined,
      permissions: pendingByKey,
    }));
    const grouped = groupWorkspacePermissions(directories);
    const all = [
      scope,
      { ...scope, serverId: "other-host" },
      { ...scope, workspaceId: "other-workspace" },
    ];
    const ids = all.flatMap((address) =>
      buildWorkspaceBlockers({
        ...first,
        ...address,
        permissions: grouped.get(workspaceBlockerScopeKey(address)),
        durableItems: undefined,
        tasks: undefined,
      }),
    );
    expect(ids).toHaveLength(5);
    expect(new Set(ids.map(({ id }) => id)).size).toBe(5);
    expect(ids.every(({ timestamp: time }) => time === null)).toBe(true);
    pendingByKey.clear();
    expect(groupWorkspacePermissions(directories).size).toBe(0);
  });

  it("keeps all three durable kinds actionable without a topic and ignores older revisions", () => {
    const items = [
      durable,
      { ...durable, kind: "acceptance", requestId: "acceptance" },
      { ...durable, kind: "authorization", requestId: "authorization" },
      { ...durable, workspaceId: "elsewhere", requestId: "foreign" },
      { ...durable, requestId: "closed" },
      { ...durable, requestId: "closed", status: "expired", expiredAt: timestamp, revision: 2 },
      { ...durable, requestId: "closed" },
    ] satisfies WorkspaceDurableItem[];
    const result = buildWorkspaceBlockers({
      ...first,
      durableItems: items,
      tasks: undefined,
      permissions: undefined,
    });
    expect(result.map(({ kind }) => kind)).toEqual(["decision", "decision", "decision"]);
    expect(result.map(({ decisionKind }) => decisionKind)).toEqual([
      "acceptance",
      "authorization",
      "decision",
    ]);
    expect(result.map(({ target }) => target)).toContainEqual({
      kind: "decision",
      requestId: "same",
      agentId: "main",
      topicId: null,
    });
    expect(result.every(({ timestamp: time }) => time === timestamp)).toBe(true);
  });

  it("discards terminal task residue, ordinary failures and empty questions", () => {
    const blocked = { ...task, blockingQuestion: "Ready to ship?" };
    const result = buildWorkspaceBlockers({
      ...first,
      durableItems: [durable],
      permissions: undefined,
      tasks: [
        blocked,
        { ...blocked, taskId: "complete", status: "completed", verificationState: "blocked" },
        { ...blocked, taskId: "deferred", status: "deferred" },
        { ...blocked, taskId: "canceled", status: "canceled" },
        { ...task, taskId: "failed", verificationState: "failed" },
        { ...task, taskId: "empty", blockingQuestion: " " },
        { ...task, taskId: "awaiting", status: "awaiting_decision" },
        {
          ...task,
          taskId: "blocked",
          verificationState: "blocked",
          leadAgentId: "remote",
          leadServerId: "other",
        },
        { ...blocked, taskId: "already-cleared" },
        { ...task, taskId: "already-cleared", updatedAt: "2026-11-25T09:00:00.000Z" },
      ],
    });
    expect(result).toHaveLength(4);
    expect(result.map(({ target }) => target)).toContainEqual({
      kind: "task",
      agentId: null,
      taskId: "blocked",
    });
    expect(result.map(({ target }) => target)).toContainEqual({
      kind: "task",
      agentId: null,
      taskId: "same",
    });
  });

  it("marks only current-workspace pending decisions with explicit bulkDismissEligible:true as bulk eligible", () => {
    const permissionAgent = {
      id: "main",
      title: "Main Control",
      workspaceId: scope.workspaceId,
      archivedAt: null,
      background: false,
    };
    const eligibleNoTopic: WorkspaceDurableItem = {
      ...durable,
      requestId: "eligible-no-topic",
      title: "Eligible legacy main control decision",
      revision: 3,
      bulkDismissEligible: true,
    };
    const eligibleWithTopic: WorkspaceDurableItem = {
      ...durable,
      requestId: "eligible-topic",
      title: "Eligible topic decision",
      topicKey: "topic-1",
      revision: 2,
      bulkDismissEligible: true,
    };
    const missingEligibility: WorkspaceDurableItem = {
      ...durable,
      requestId: "legacy-host-omitted",
      title: "Legacy host decision",
    };
    const explicitlyIneligible: WorkspaceDurableItem = {
      ...durable,
      requestId: "redline-protected",
      title: "Redline decision",
      bulkDismissEligible: false,
    };
    const acceptanceFlagged: WorkspaceDurableItem = {
      ...durable,
      kind: "acceptance",
      requestId: "acceptance-flagged",
      title: "Acceptance",
      bulkDismissEligible: true,
    };
    const authorizationFlagged: WorkspaceDurableItem = {
      ...durable,
      kind: "authorization",
      requestId: "authorization-flagged",
      title: "Authorization",
      bulkDismissEligible: true,
    };
    const foreignWorkspace: WorkspaceDurableItem = {
      ...durable,
      workspaceId: "other-workspace",
      requestId: "foreign-eligible",
      title: "Foreign decision",
      bulkDismissEligible: true,
    };
    const downgradedOlder: WorkspaceDurableItem = {
      ...durable,
      requestId: "downgraded",
      revision: 1,
      bulkDismissEligible: true,
    };
    const downgradedNewer: WorkspaceDurableItem = {
      ...durable,
      requestId: "downgraded",
      revision: 2,
      bulkDismissEligible: false,
    };
    const expiredEligible: WorkspaceDurableItem = {
      ...durable,
      requestId: "expired-eligible",
      status: "expired",
      expiredAt: timestamp,
      revision: 2,
      bulkDismissEligible: true,
    };

    const durableItems: WorkspaceDurableItem[] = [
      eligibleNoTopic,
      eligibleWithTopic,
      missingEligibility,
      explicitlyIneligible,
      acceptanceFlagged,
      authorizationFlagged,
      foreignWorkspace,
      downgradedOlder,
      downgradedNewer,
      expiredEligible,
    ];

    const blockers = buildWorkspaceBlockers({
      ...first,
      permissions: [{ ...pending("main", "perm-1"), agent: permissionAgent }],
      tasks: [{ ...task, taskId: "blocked-task", status: "awaiting_decision" }],
      durableItems,
    });

    const eligible = blockers.filter((blocker) => isBulkDismissEligibleBlocker(blocker, scope));
    expect(eligible.map((blocker) => blocker.target)).toEqual([
      { kind: "decision", agentId: "main", requestId: "eligible-no-topic", topicId: null },
      { kind: "decision", agentId: "main", requestId: "eligible-topic", topicId: "topic-1" },
    ]);

    // Single-item disposition remains intact for non-authorization durable items without bulk eligibility.
    const omittedBlocker = blockers.find(
      (blocker) =>
        blocker.target.kind === "decision" && blocker.target.requestId === "legacy-host-omitted",
    );
    expect(omittedBlocker?.disposition).toEqual({ kind: "dismiss", expectedRevision: 1 });
    expect(omittedBlocker?.bulkDismissEligible).toBeUndefined();

    // Cross-workspace and non-decision checks fail directly.
    expect(isBulkDismissEligibleDurableItem(foreignWorkspace, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(acceptanceFlagged, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(authorizationFlagged, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(missingEligibility, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(explicitlyIneligible, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(expiredEligible, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(eligibleNoTopic, scope.workspaceId)).toBe(true);

    // Snapshot captures only selected eligible entries in current workspace scope and re-verifies against cache.
    const allIds = new Set(blockers.map((blocker) => blocker.id));
    const snapshot = createBulkDismissSnapshot(scope, blockers, allIds);
    expect(
      snapshot.items.map(({ requestId, expectedRevision }) => [requestId, expectedRevision]),
    ).toEqual([
      ["eligible-no-topic", 3],
      ["eligible-topic", 2],
    ]);

    const [noTopicEntry] = snapshot.items;
    expect(isBulkDismissSnapshotItemCurrent(durableItems, scope, noTopicEntry)).toBe(true);
    expect(
      isBulkDismissSnapshotItemCurrent(
        durableItems,
        { serverId: scope.serverId, workspaceId: "other-workspace" },
        noTopicEntry,
      ),
    ).toBe(false);
    expect(
      isBulkDismissSnapshotItemCurrent([{ ...eligibleNoTopic, revision: 4 }], scope, noTopicEntry),
    ).toBe(false);
    expect(
      isBulkDismissSnapshotItemCurrent(
        [{ ...eligibleNoTopic, bulkDismissEligible: false }],
        scope,
        noTopicEntry,
      ),
    ).toBe(false);
    expect(
      isBulkDismissSnapshotItemCurrent(
        [{ ...eligibleNoTopic, status: "expired", expiredAt: timestamp }],
        scope,
        noTopicEntry,
      ),
    ).toBe(false);
  });

  it("deduplicates task and durable decision projections by workspace + decisionRef.requestId across arrival orders without resurrecting decided or expired items", () => {
    const decisionRef = { requestId: "req-single" };
    const projectedTask: WorkspaceTaskSummary = {
      ...task,
      taskId: "task-single",
      title: "Approve rollout",
      status: "awaiting_decision",
      blockingQuestion: "Approve rollout?",
      blockingQuestionGeneration: "11111111-1111-4111-8111-111111111111",
      decisionRef,
    };
    const pendingDecision: WorkspaceDurableItem = {
      ...durable,
      requestId: "req-single",
      taskId: "task-single",
      title: "Approve rollout",
      status: "pending",
      revision: 1,
    };
    const decidedDecision: WorkspaceDurableItem = {
      ...pendingDecision,
      status: "decided",
      decision: "approve",
      decidedAt: "2026-11-25T08:05:00.000Z",
      revision: 2,
    };
    const expiredDecision: WorkspaceDurableItem = {
      ...pendingDecision,
      status: "expired",
      expiredAt: "2026-11-25T08:05:00.000Z",
      resolutionReason: "superseded",
      revision: 2,
    };

    // Both projections present: single decision blocker, no duplicate task blocker.
    const both = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [pendingDecision],
      tasks: [projectedTask],
    });
    expect(both).toHaveLength(1);
    expect(both[0]?.target).toEqual({
      kind: "decision",
      agentId: "main",
      requestId: "req-single",
      topicId: null,
    });

    // Arrival order: task arrives before durable items -> no premature task blocker.
    expect(
      buildWorkspaceBlockers({
        ...first,
        permissions: undefined,
        durableItems: undefined,
        tasks: [projectedTask],
      }),
    ).toEqual([]);

    // Arrival order: durable item arrives before task -> decision blocker is already visible.
    const durableFirst = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [pendingDecision],
      tasks: undefined,
    });
    expect(durableFirst).toHaveLength(1);
    expect(durableFirst[0]?.target).toMatchObject({ kind: "decision", requestId: "req-single" });

    // Decided or expired durable item (even alongside stale pending revision in either order or
    // omitted from pending-only pagination/refresh) must not resurrect the stale task question.
    for (const durableItems of [
      [decidedDecision],
      [pendingDecision, decidedDecision],
      [decidedDecision, pendingDecision],
      [expiredDecision],
      [expiredDecision, pendingDecision],
      [],
    ] as const) {
      expect(
        buildWorkspaceBlockers({
          ...first,
          permissions: undefined,
          durableItems,
          tasks: [projectedTask],
        }),
      ).toEqual([]);
    }

    // Task becoming terminal does not by itself clear a still-pending durable decision.
    const pendingUntilDurableUpdates = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [pendingDecision],
      tasks: [{ ...projectedTask, status: "completed" }],
    });
    expect(pendingUntilDurableUpdates).toHaveLength(1);
    expect(pendingUntilDurableUpdates[0]?.target).toMatchObject({
      kind: "decision",
      requestId: "req-single",
    });
  });

  it("never merges distinct requestIds or legacy tasks without decisionRef, and preserves independent verification-blocked tasks", () => {
    const decisionA: WorkspaceDurableItem = {
      ...durable,
      requestId: "req-a",
      taskId: "shared-task",
      title: "Same title",
      summary: "Same summary",
      revision: 1,
    };
    const decisionB: WorkspaceDurableItem = {
      ...decisionA,
      requestId: "req-b",
    };
    const otherWorkspaceSameRequestId: WorkspaceDurableItem = {
      ...decisionA,
      workspaceId: "other-workspace",
    };
    const legacyTaskWithoutRef: WorkspaceTaskSummary = {
      ...task,
      taskId: "shared-task",
      title: "Same title",
      status: "awaiting_decision",
      blockingQuestion: "Same summary",
    };
    const verificationBlockedWithRef: WorkspaceTaskSummary = {
      ...task,
      taskId: "verified-blocked",
      title: "Deploy checks",
      status: "awaiting_decision",
      blockingQuestion: "Stale question that belongs to decisionRef",
      handoffSummary: "Staging smoke verification blocked",
      verificationState: "blocked",
      decisionRef: { requestId: "req-a" },
    };

    const withAll = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [decisionA, decisionB, otherWorkspaceSameRequestId],
      tasks: [legacyTaskWithoutRef, verificationBlockedWithRef],
    });
    expect(withAll.map(({ target }) => target)).toEqual(
      expect.arrayContaining([
        { kind: "decision", agentId: "main", requestId: "req-a", topicId: null },
        { kind: "decision", agentId: "main", requestId: "req-b", topicId: null },
        { kind: "task", agentId: null, taskId: "shared-task" },
        { kind: "task", agentId: null, taskId: "verified-blocked" },
      ]),
    );
    expect(withAll).toHaveLength(4);

    // Verification-blocked task keeps its own task disposition without leaking decisionRef's blockingQuestion.
    const verifyBlocker = withAll.find(
      (blocker) => blocker.target.kind === "task" && blocker.target.taskId === "verified-blocked",
    );
    expect(verifyBlocker?.disposition).toEqual({
      kind: "task",
      expectedUpdatedAt: verificationBlockedWithRef.updatedAt,
    });
    expect(verifyBlocker?.summary).toBe("Staging smoke verification blocked");

    // Once req-a is decided, the independent verification-blocked task stays visible.
    const afterDecision = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [
        { ...decisionA, status: "decided", decision: "approve", decidedAt: timestamp, revision: 2 },
      ],
      tasks: [verificationBlockedWithRef],
    });
    expect(afterDecision).toHaveLength(1);
    expect(afterDecision[0]?.target).toEqual({
      kind: "task",
      agentId: null,
      taskId: "verified-blocked",
    });
  });

  it("blocks source.protection=human items from bulk dismissal even when bulkDismissEligible is true", () => {
    const humanTaskReport: WorkspaceDurableItem = {
      ...durable,
      requestId: "human-report",
      title: "Human-protected task report decision",
      revision: 2,
      bulkDismissEligible: true,
      source: {
        type: "task_report",
        serverId: scope.serverId,
        token: "report-msg-1",
        taskCreatedAt: timestamp,
        protection: "human",
      },
    };
    const humanLegacyQuestion: WorkspaceDurableItem = {
      ...durable,
      requestId: "human-legacy-question",
      title: "Human-protected legacy question",
      revision: 1,
      bulkDismissEligible: true,
      source: {
        type: "legacy_task_question",
        serverId: scope.serverId,
        token: "11111111-1111-4111-8111-111111111111",
        taskCreatedAt: timestamp,
        protection: "human",
      },
    };
    const internalTaskReport: WorkspaceDurableItem = {
      ...durable,
      requestId: "internal-report",
      title: "Internal replaceable report decision",
      revision: 3,
      bulkDismissEligible: true,
      source: {
        type: "task_report",
        serverId: scope.serverId,
        token: "report-msg-2",
        taskCreatedAt: timestamp,
        protection: "internal",
      },
    };
    const legacyNoSource: WorkspaceDurableItem = {
      ...durable,
      requestId: "legacy-no-source",
      title: "Batch 1 item without source",
      revision: 1,
      bulkDismissEligible: true,
    };

    const durableItems = [humanTaskReport, humanLegacyQuestion, internalTaskReport, legacyNoSource];
    const blockers = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      tasks: undefined,
      durableItems,
    });

    expect(canDismissDurableItem(humanTaskReport)).toBe(false);
    expect(canDismissDurableItem(humanLegacyQuestion)).toBe(false);
    expect(canDismissDurableItem(internalTaskReport)).toBe(true);
    expect(canDismissDurableItem(legacyNoSource)).toBe(true);
    expect(isBulkDismissEligibleDurableItem(humanTaskReport, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(humanLegacyQuestion, scope.workspaceId)).toBe(false);
    expect(isBulkDismissEligibleDurableItem(internalTaskReport, scope.workspaceId)).toBe(true);
    expect(isBulkDismissEligibleDurableItem(legacyNoSource, scope.workspaceId)).toBe(true);

    const eligible = blockers.filter((blocker) => isBulkDismissEligibleBlocker(blocker, scope));
    expect(
      eligible.map((blocker) =>
        blocker.target.kind === "decision" ? blocker.target.requestId : "",
      ),
    ).toEqual(["internal-report", "legacy-no-source"]);

    // Human-protected items omit dismiss disposition (matching backend rejection) while keeping
    // the normal workspace decision target entry intact.
    const humanBlocker = blockers.find(
      (blocker) =>
        blocker.target.kind === "decision" && blocker.target.requestId === "human-report",
    );
    expect(humanBlocker?.disposition).toBeUndefined();
    expect(humanBlocker?.bulkDismissEligible).toBeUndefined();
    expect(humanBlocker?.target).toEqual({
      kind: "decision",
      agentId: "main",
      requestId: "human-report",
      topicId: null,
    });
    const humanLegacyBlocker = blockers.find(
      (blocker) =>
        blocker.target.kind === "decision" && blocker.target.requestId === "human-legacy-question",
    );
    expect(humanLegacyBlocker?.disposition).toBeUndefined();
    const internalBlocker = blockers.find(
      (blocker) =>
        blocker.target.kind === "decision" && blocker.target.requestId === "internal-report",
    );
    expect(internalBlocker?.disposition).toEqual({ kind: "dismiss", expectedRevision: 3 });

    // Snapshot excludes human-protected items and rejects cached items upgraded to human protection.
    const snapshot = createBulkDismissSnapshot(
      scope,
      blockers,
      new Set(blockers.map((blocker) => blocker.id)),
    );
    expect(snapshot.items.map((entry) => entry.requestId)).toEqual([
      "internal-report",
      "legacy-no-source",
    ]);
    const internalEntry = snapshot.items[0]!;
    expect(isBulkDismissSnapshotItemCurrent(durableItems, scope, internalEntry)).toBe(true);
    expect(
      isBulkDismissSnapshotItemCurrent(
        [
          {
            ...internalTaskReport,
            source: { ...internalTaskReport.source!, protection: "human" },
          },
        ],
        scope,
        internalEntry,
      ),
    ).toBe(false);
  });

  it("deduplicates legacy_task_question migration race before task.decisionRef arrives without hiding genuine legacy or verification-blocked tasks", () => {
    const gen = "22222222-2222-4222-8222-222222222222";
    const preMigrationTask: WorkspaceTaskSummary = {
      ...task,
      taskId: "legacy-mig",
      title: "Approve migration",
      status: "awaiting_decision",
      blockingQuestion: "Approve migration?",
      blockingQuestionGeneration: gen,
    };
    const migratedPending: WorkspaceDurableItem = {
      ...durable,
      requestId: "req-migrated",
      taskId: "legacy-mig",
      title: "Approve migration",
      status: "pending",
      revision: 0,
      source: {
        type: "legacy_task_question",
        serverId: scope.serverId,
        token: gen,
        taskCreatedAt: preMigrationTask.createdAt,
        protection: "human",
      },
    };
    const migratedDecided: WorkspaceDurableItem = {
      ...migratedPending,
      status: "decided",
      decision: "approve",
      decidedAt: "2026-11-25T08:05:00.000Z",
      revision: 1,
    };
    const migratedExpired: WorkspaceDurableItem = {
      ...migratedPending,
      status: "expired",
      expiredAt: "2026-11-25T08:05:00.000Z",
      resolutionReason: "task_completed",
      revision: 1,
    };

    // Pending migrated item arrived before workspace.tasks.updated added decisionRef:
    // single decision blocker, no duplicate task blocker.
    const duringPendingRace = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [migratedPending],
      tasks: [preMigrationTask],
    });
    expect(duringPendingRace).toHaveLength(1);
    expect(duringPendingRace[0]?.target).toEqual({
      kind: "decision",
      agentId: "main",
      requestId: "req-migrated",
      topicId: null,
    });
    expect(isBlockingWorkspaceTask(preMigrationTask, [migratedPending], scope.workspaceId)).toBe(
      false,
    );

    // Decided or expired migrated item (even with stale pending revision in either order)
    // must not resurrect the stale pre-migration task question.
    for (const durableItems of [
      [migratedDecided],
      [migratedPending, migratedDecided],
      [migratedDecided, migratedPending],
      [migratedExpired],
      [migratedExpired, migratedPending],
    ] as const) {
      expect(
        buildWorkspaceBlockers({
          ...first,
          permissions: undefined,
          durableItems,
          tasks: [preMigrationTask],
        }),
      ).toEqual([]);
    }

    // Independent verification-blocked task stays visible with handoffSummary instead of blockingQuestion.
    const verificationBlockedPreMig: WorkspaceTaskSummary = {
      ...preMigrationTask,
      verificationState: "blocked",
      handoffSummary: "Canary check blocked",
    };
    const withVerifyBlocked = buildWorkspaceBlockers({
      ...first,
      permissions: undefined,
      durableItems: [migratedPending],
      tasks: [verificationBlockedPreMig],
    });
    expect(withVerifyBlocked).toHaveLength(2);
    const verifyBlocker = withVerifyBlocked.find((entry) => entry.kind === "task");
    expect(verifyBlocker?.summary).toBe("Canary check blocked");

    // Cross-workspace, mismatched token, mismatched taskCreatedAt, or unmigrated legacy tasks
    // stay visible and are never suppressed.
    const foreignMigrated: WorkspaceDurableItem = {
      ...migratedPending,
      workspaceId: "other-workspace",
    };
    const wrongToken: WorkspaceDurableItem = {
      ...migratedPending,
      requestId: "req-other-token",
      source: { ...migratedPending.source!, token: "33333333-3333-4333-8333-333333333333" },
    };
    const wrongCreatedAt: WorkspaceDurableItem = {
      ...migratedPending,
      requestId: "req-other-created",
      source: { ...migratedPending.source!, taskCreatedAt: "2026-11-25T09:00:00.000Z" },
    };
    expect(isBlockingWorkspaceTask(preMigrationTask, [foreignMigrated], scope.workspaceId)).toBe(
      true,
    );
    expect(
      buildWorkspaceBlockers({
        ...first,
        permissions: undefined,
        durableItems: [foreignMigrated],
        tasks: [preMigrationTask],
      }).map(({ target }) => target),
    ).toEqual([{ kind: "task", agentId: null, taskId: "legacy-mig" }]);
    expect(
      buildWorkspaceBlockers({
        ...first,
        permissions: undefined,
        durableItems: [wrongToken, wrongCreatedAt],
        tasks: [preMigrationTask],
      }).map(({ kind }) => kind),
    ).toEqual(expect.arrayContaining(["decision", "decision", "task"]));
  });
});

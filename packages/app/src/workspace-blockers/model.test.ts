import { describe, expect, it } from "vitest";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { PendingPermission } from "@/types/shared";
import {
  buildWorkspaceBlockers,
  createBulkDismissSnapshot,
  groupWorkspacePermissions,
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
});

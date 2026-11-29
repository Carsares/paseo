import { describe, expect, it } from "vitest";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { PendingPermission } from "@/types/shared";
import {
  buildWorkspaceBlockers,
  groupWorkspacePermissions,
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
});

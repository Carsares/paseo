import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import type { PendingPermission } from "@/types/shared";
import {
  buildWorkspaceBlockers,
  EMPTY_WORKSPACE_BLOCKERS,
  groupWorkspacePermissions,
  isOpenWorkspaceTask,
  workspaceBlockerScopeKey,
} from "./model";

const scope = { serverId: "host", workspaceId: "ws-1" };
const timestamp = "2026-11-25T08:00:00.000Z";

function makePermission(agentId: string, requestId: string): PendingPermission {
  return {
    key: `${agentId}:${requestId}`,
    agentId,
    request: {
      id: requestId,
      provider: "codex",
      kind: "tool",
      name: "Run tool",
      title: `Approve ${requestId}`,
      description: "Needs runtime approval",
    },
  };
}

function makeDurable(
  kind: WorkspaceDurableItem["kind"],
  overrides: Partial<WorkspaceDurableItem> = {},
): WorkspaceDurableItem {
  return {
    workspaceId: scope.workspaceId,
    requestId: `${kind}-1`,
    sourceAgentId: "main",
    sourceTurnId: "turn-1",
    kind,
    title: `${kind} title`,
    summary: `${kind} summary`,
    evidence: [],
    revision: 0,
    createdAt: timestamp,
    status: "pending",
    ...overrides,
  } as WorkspaceDurableItem;
}

describe("workspace-blockers/model", () => {
  it("groups runtime permissions by workspace and excludes archived, background, and closed agents", () => {
    const groups = groupWorkspacePermissions([
      {
        serverId: scope.serverId,
        agents: new Map([
          [
            "live",
            {
              id: "live",
              title: "Worker",
              workspaceId: scope.workspaceId,
              archivedAt: null,
              background: false,
              status: "idle",
            },
          ],
          [
            "closed",
            {
              id: "closed",
              title: "Closed",
              workspaceId: scope.workspaceId,
              archivedAt: null,
              background: false,
              status: "closed",
            },
          ],
          [
            "archived",
            {
              id: "archived",
              title: "Archived",
              workspaceId: scope.workspaceId,
              archivedAt: new Date(timestamp),
              background: false,
              status: "idle",
            },
          ],
          [
            "bg",
            {
              id: "bg",
              title: "Background",
              workspaceId: scope.workspaceId,
              archivedAt: null,
              background: true,
              status: "idle",
            },
          ],
        ]),
        agentDetails: undefined,
        permissions: new Map([
          ["live:p1", makePermission("live", "p1")],
          ["closed:p2", makePermission("closed", "p2")],
          ["archived:p3", makePermission("archived", "p3")],
          ["bg:p4", makePermission("bg", "p4")],
        ]),
      },
    ]);

    expect(groups.get(workspaceBlockerScopeKey(scope))?.map((p) => p.request.id)).toEqual(["p1"]);
  });

  it("includes only pending runtime permissions and pending system authorizations, ignoring retired decision and acceptance items", () => {
    const permission = {
      ...makePermission("worker", "perm-1"),
      agent: {
        id: "worker",
        title: "Worker",
        workspaceId: scope.workspaceId,
        archivedAt: null,
        background: false,
        status: "idle" as const,
      },
    };
    const authorization = makeDurable("authorization", { requestId: "auth-1" });
    const retiredDecision = makeDurable("decision", { requestId: "dec-1" });
    const retiredAcceptance = makeDurable("acceptance", { requestId: "acc-1" });
    const foreignAuthorization = makeDurable("authorization", {
      workspaceId: "ws-other",
      requestId: "auth-other",
    });

    const blockers = buildWorkspaceBlockers({
      ...scope,
      workspaceLabel: "Planning",
      permissions: [permission],
      durableItems: [authorization, retiredDecision, retiredAcceptance, foreignAuthorization],
      agentLabel: (agentId) => (agentId === "main" ? "Main Control" : undefined),
    });

    expect(blockers.map((entry) => ({ kind: entry.kind, target: entry.target }))).toEqual([
      {
        kind: "authorization",
        target: { kind: "authorization", agentId: "main", requestId: "auth-1", topicId: null },
      },
      {
        kind: "permission",
        target: { kind: "permission", agentId: "worker", requestId: "perm-1" },
      },
    ]);
  });

  it("deduplicates authorization revisions without resurrecting decided or expired items", () => {
    const pendingV0 = makeDurable("authorization", { requestId: "auth-1", revision: 0 });
    const decidedV1: WorkspaceDurableItem = {
      ...pendingV0,
      status: "decided",
      decision: "approve",
      decidedAt: timestamp,
      revision: 1,
    };

    expect(
      buildWorkspaceBlockers({
        ...scope,
        workspaceLabel: "Planning",
        permissions: undefined,
        durableItems: [pendingV0, decidedV1],
        agentLabel: () => undefined,
      }),
    ).toBe(EMPTY_WORKSPACE_BLOCKERS);
  });

  it("classifies open vs terminal workspace tasks for failure tracking", () => {
    const base = {
      taskId: "t1",
      title: "Task",
      tier: "T1" as const,
      participants: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    expect(isOpenWorkspaceTask({ ...base, status: "in_progress" })).toBe(true);
    expect(isOpenWorkspaceTask({ ...base, status: "completed" })).toBe(false);
    expect(isOpenWorkspaceTask({ ...base, status: "deferred" })).toBe(false);
    expect(isOpenWorkspaceTask({ ...base, status: "canceled" })).toBe(false);
  });
});

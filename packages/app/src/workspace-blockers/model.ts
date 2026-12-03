import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { isAuthorizationDurableItem } from "@/durable-items/model";
import type { Agent } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";

type WorkspaceBlockerTarget =
  | { kind: "permission"; agentId: string; requestId: string }
  | { kind: "authorization"; agentId: string | null; requestId: string; topicId?: string | null };

export interface WorkspaceBlocker {
  id: string;
  kind: WorkspaceBlockerTarget["kind"];
  title: string;
  source: string;
  timestamp: string | null;
  summary: string | null;
  target: WorkspaceBlockerTarget;
}

export interface WorkspaceBlockerScope {
  serverId: string;
  workspaceId: string;
}

type PermissionAgent = Pick<Agent, "id" | "title" | "workspaceId" | "archivedAt" | "background"> & {
  status?: Agent["status"];
};

export interface WorkspacePermission extends PendingPermission {
  agent: PermissionAgent;
}

interface PermissionDirectory {
  serverId: string;
  agents: ReadonlyMap<string, PermissionAgent> | undefined;
  agentDetails: ReadonlyMap<string, PermissionAgent> | undefined;
  permissions: ReadonlyMap<string, PendingPermission> | undefined;
}

export const EMPTY_WORKSPACE_BLOCKERS: readonly WorkspaceBlocker[] = [];

export function workspaceBlockerScopeKey({ serverId, workspaceId }: WorkspaceBlockerScope): string {
  return JSON.stringify([serverId, workspaceId]);
}

export function groupWorkspacePermissions(
  directories: readonly PermissionDirectory[],
): ReadonlyMap<string, readonly WorkspacePermission[]> {
  const groups = new Map<string, WorkspacePermission[]>();
  for (const { serverId, permissions, agents, agentDetails } of directories) {
    for (const permission of permissions?.values() ?? []) {
      const agent = agents?.get(permission.agentId) ?? agentDetails?.get(permission.agentId);
      if (
        !agent?.workspaceId ||
        agent.archivedAt ||
        agent.background ||
        agent.status === "closed"
      ) {
        continue;
      }
      const key = workspaceBlockerScopeKey({ serverId, workspaceId: agent.workspaceId });
      const group = groups.get(key) ?? [];
      group.push({ ...permission, agent });
      groups.set(key, group);
    }
  }
  return groups;
}

export function isOpenWorkspaceTask(task: WorkspaceTaskSummary): boolean {
  return task.status !== "completed" && task.status !== "deferred" && task.status !== "canceled";
}

interface BlockerSources extends WorkspaceBlockerScope {
  workspaceLabel: string;
  permissions: readonly WorkspacePermission[] | undefined;
  durableItems: readonly WorkspaceDurableItem[] | undefined;
  agentLabel: (agentId: string) => string | undefined;
}

function sourceTime(value: string): string | null {
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function addPermissionBlockers(
  blockers: Map<string, WorkspaceBlocker>,
  { serverId, workspaceId, permissions }: BlockerSources,
): void {
  for (const { agentId, agent, request } of permissions ?? []) {
    if (agent.workspaceId !== workspaceId || !request.id) continue;
    const id = JSON.stringify([serverId, workspaceId, "permission", agentId, request.id]);
    blockers.set(id, {
      id,
      kind: "permission",
      title: request.title?.trim() || request.name || request.id,
      source: agent.title || agentId,
      timestamp: null,
      summary: request.description?.trim() || null,
      target: { kind: "permission", agentId, requestId: request.id },
    });
  }
}

function addAuthorizationBlockers(
  blockers: Map<string, WorkspaceBlocker>,
  { serverId, workspaceId, workspaceLabel, agentLabel, durableItems }: BlockerSources,
): void {
  const latestItems = new Map<string, WorkspaceDurableItem>();
  for (const item of durableItems ?? []) {
    if (item.workspaceId !== workspaceId || !item.requestId || !isAuthorizationDurableItem(item)) {
      continue;
    }
    const previous = latestItems.get(item.requestId);
    if (!previous || previous.revision <= item.revision) latestItems.set(item.requestId, item);
  }
  for (const item of latestItems.values()) {
    if (item.status !== "pending") continue;
    const id = JSON.stringify([serverId, workspaceId, "authorization", item.requestId]);
    const agentId = item.sourceAgentId || null;
    blockers.set(id, {
      id,
      kind: "authorization",
      title: item.title,
      source: (agentId && (agentLabel(agentId) || agentId)) || workspaceLabel,
      timestamp: sourceTime(item.createdAt),
      summary: item.summary?.trim() || null,
      target: {
        kind: "authorization",
        agentId,
        requestId: item.requestId,
        topicId: item.topicKey ?? null,
      },
    });
  }
}

export function buildWorkspaceBlockers(input: BlockerSources): readonly WorkspaceBlocker[] {
  const blockers = new Map<string, WorkspaceBlocker>();
  addPermissionBlockers(blockers, input);
  addAuthorizationBlockers(blockers, input);
  if (blockers.size === 0) return EMPTY_WORKSPACE_BLOCKERS;
  return [...blockers.values()].sort((left, right) => {
    const leftTime = left.timestamp ? Date.parse(left.timestamp) : -Infinity;
    const rightTime = right.timestamp ? Date.parse(right.timestamp) : -Infinity;
    return rightTime - leftTime || left.id.localeCompare(right.id);
  });
}

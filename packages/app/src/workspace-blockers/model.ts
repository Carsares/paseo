import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { Agent } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";

type WorkspaceBlockerTarget =
  | { kind: "permission"; agentId: string; requestId: string }
  | { kind: "decision"; agentId: string | null; requestId: string; topicId?: string | null }
  | { kind: "task"; taskId: string; agentId: string | null };

export interface WorkspaceBlocker {
  id: string;
  kind: WorkspaceBlockerTarget["kind"];
  title: string;
  source: string;
  timestamp: string | null;
  summary: string | null;
  decisionKind?: WorkspaceDurableItem["kind"];
  disposition?:
    | { kind: "dismiss"; expectedRevision: number }
    | { kind: "task"; expectedUpdatedAt: string };
  target: WorkspaceBlockerTarget;
}

export interface WorkspaceBlockerScope {
  serverId: string;
  workspaceId: string;
}

type PermissionAgent = Pick<Agent, "id" | "title" | "workspaceId" | "archivedAt" | "background">;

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
      if (!agent?.workspaceId || agent.archivedAt || agent.background) continue;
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

export function isBlockingWorkspaceTask(task: WorkspaceTaskSummary): boolean {
  const requiresInput =
    task.status === "awaiting_decision" ||
    Boolean(task.blockingQuestion?.trim()) ||
    task.verificationState === "blocked";
  return isOpenWorkspaceTask(task) && requiresInput;
}

interface BlockerSources extends WorkspaceBlockerScope {
  workspaceLabel: string;
  permissions: readonly WorkspacePermission[] | undefined;
  durableItems: readonly WorkspaceDurableItem[] | undefined;
  tasks: readonly WorkspaceTaskSummary[] | undefined;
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

function addDecisionBlockers(
  blockers: Map<string, WorkspaceBlocker>,
  { serverId, workspaceId, workspaceLabel, agentLabel, durableItems }: BlockerSources,
): void {
  const latestItems = new Map<string, WorkspaceDurableItem>();
  for (const item of durableItems ?? []) {
    if (item.workspaceId !== workspaceId || !item.requestId) continue;
    const previous = latestItems.get(item.requestId);
    if (!previous || previous.revision <= item.revision) latestItems.set(item.requestId, item);
  }
  for (const item of latestItems.values()) {
    if (item.status !== "pending") continue;
    const id = JSON.stringify([serverId, workspaceId, "decision", item.requestId]);
    const agentId = item.sourceAgentId || null;
    blockers.set(id, {
      id,
      kind: "decision",
      decisionKind: item.kind,
      ...(item.kind !== "authorization"
        ? { disposition: { kind: "dismiss", expectedRevision: item.revision } }
        : {}),
      title: item.title,
      source: (agentId && (agentLabel(agentId) || agentId)) || workspaceLabel,
      timestamp: sourceTime(item.createdAt),
      summary: item.summary?.trim() || null,
      target: {
        kind: "decision",
        agentId,
        requestId: item.requestId,
        topicId: item.topicKey ?? null,
      },
    });
  }
}

function addTaskBlockers(
  blockers: Map<string, WorkspaceBlocker>,
  { serverId, workspaceId, workspaceLabel, agentLabel, tasks }: BlockerSources,
): void {
  const latestTasks = new Map<string, WorkspaceTaskSummary>();
  for (const task of tasks ?? []) {
    const previous = latestTasks.get(task.taskId);
    if (!previous || Date.parse(previous.updatedAt) <= Date.parse(task.updatedAt)) {
      latestTasks.set(task.taskId, task);
    }
  }
  for (const task of latestTasks.values()) {
    if (!isBlockingWorkspaceTask(task)) continue;
    const id = JSON.stringify([serverId, workspaceId, "task", task.taskId]);
    const leadIsLocal = !task.leadServerId || task.leadServerId === serverId;
    const agentId = leadIsLocal ? (task.leadAgentId ?? null) : null;
    blockers.set(id, {
      id,
      kind: "task",
      title: task.title,
      source: (agentId && (agentLabel(agentId) || agentId)) || workspaceLabel,
      timestamp: sourceTime(task.updatedAt),
      summary: task.blockingQuestion?.trim() || task.handoffSummary?.trim() || null,
      disposition: { kind: "task", expectedUpdatedAt: task.updatedAt },
      target: { kind: "task", taskId: task.taskId, agentId },
    });
  }
}

export function buildWorkspaceBlockers(input: BlockerSources): readonly WorkspaceBlocker[] {
  const blockers = new Map<string, WorkspaceBlocker>();
  addPermissionBlockers(blockers, input);
  addDecisionBlockers(blockers, input);
  addTaskBlockers(blockers, input);
  if (blockers.size === 0) return EMPTY_WORKSPACE_BLOCKERS;
  return [...blockers.values()].sort((left, right) => {
    const leftTime = left.timestamp ? Date.parse(left.timestamp) : -Infinity;
    const rightTime = right.timestamp ? Date.parse(right.timestamp) : -Infinity;
    return rightTime - leftTime || left.id.localeCompare(right.id);
  });
}

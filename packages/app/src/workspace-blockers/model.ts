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
  bulkDismissEligible?: boolean;
  target: WorkspaceBlockerTarget;
}

export interface BulkDismissSelectionEntry {
  blockerId: string;
  serverId: string;
  workspaceId: string;
  requestId: string;
  expectedRevision: number;
  title: string;
  source: string;
  timestamp: string | null;
}

export interface BulkDismissSnapshot {
  serverId: string;
  workspaceId: string;
  items: readonly BulkDismissSelectionEntry[];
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

export function getTaskDecisionRequestId(
  task: Pick<WorkspaceTaskSummary, "decisionRef"> | null | undefined,
): string | undefined {
  const requestId = task?.decisionRef?.requestId?.trim();
  return requestId ? requestId : undefined;
}

export function matchesMigratedLegacyTaskQuestion(
  item: Pick<WorkspaceDurableItem, "taskId" | "source">,
  task:
    | (Pick<WorkspaceTaskSummary, "taskId" | "createdAt" | "decisionRef"> &
        Partial<Pick<WorkspaceTaskSummary, "blockingQuestionGeneration">>)
    | null
    | undefined,
): boolean {
  if (!task || getTaskDecisionRequestId(task)) return false;
  const generation = task.blockingQuestionGeneration?.trim();
  return Boolean(
    generation &&
    item.source?.type === "legacy_task_question" &&
    item.taskId === task.taskId &&
    item.source.taskCreatedAt === task.createdAt &&
    item.source.token === generation,
  );
}

function hasMigratedLegacyTaskQuestion(
  task: WorkspaceTaskSummary,
  durableItems: readonly WorkspaceDurableItem[] | undefined,
  workspaceId: string | undefined,
): boolean {
  if (
    !durableItems?.length ||
    getTaskDecisionRequestId(task) ||
    !task.blockingQuestionGeneration?.trim()
  ) {
    return false;
  }
  return durableItems.some(
    (item) =>
      (workspaceId === undefined || item.workspaceId === workspaceId) &&
      matchesMigratedLegacyTaskQuestion(item, task),
  );
}

export function isOpenWorkspaceTask(task: WorkspaceTaskSummary): boolean {
  return task.status !== "completed" && task.status !== "deferred" && task.status !== "canceled";
}

export function isBlockingWorkspaceTask(
  task: WorkspaceTaskSummary,
  durableItems?: readonly WorkspaceDurableItem[],
  workspaceId?: string,
): boolean {
  if (!isOpenWorkspaceTask(task)) return false;
  if (task.verificationState === "blocked") return true;
  if (getTaskDecisionRequestId(task)) return false;
  if (hasMigratedLegacyTaskQuestion(task, durableItems, workspaceId)) return false;
  // COMPAT(taskDecisionRef): added in v0.20.0, remove after 2027-06-01 once daemon floor emits decisionRef on tasks.
  return task.status === "awaiting_decision" || Boolean(task.blockingQuestion?.trim());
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

export function canDismissDurableItem(item: WorkspaceDurableItem): boolean {
  return item.kind !== "authorization" && item.source?.protection !== "human";
}

export function isBulkDismissEligibleDurableItem(
  item: WorkspaceDurableItem,
  workspaceId: string,
): boolean {
  return (
    item.workspaceId === workspaceId &&
    Boolean(item.requestId) &&
    item.status === "pending" &&
    item.kind === "decision" &&
    item.bulkDismissEligible === true &&
    canDismissDurableItem(item) &&
    (item.source === undefined || item.source.protection === "internal") &&
    Number.isInteger(item.revision) &&
    item.revision >= 0
  );
}

export function isBulkDismissEligibleBlocker(
  blocker: WorkspaceBlocker,
  scope?: WorkspaceBlockerScope,
): boolean {
  if (
    blocker.kind !== "decision" ||
    blocker.decisionKind !== "decision" ||
    blocker.target.kind !== "decision" ||
    !blocker.target.requestId ||
    blocker.disposition?.kind !== "dismiss" ||
    blocker.bulkDismissEligible !== true ||
    !Number.isInteger(blocker.disposition.expectedRevision) ||
    blocker.disposition.expectedRevision < 0
  ) {
    return false;
  }
  if (scope) {
    const expectedId = JSON.stringify([
      scope.serverId,
      scope.workspaceId,
      "decision",
      blocker.target.requestId,
    ]);
    if (blocker.id !== expectedId) return false;
  }
  return true;
}

export function createBulkDismissSnapshot(
  scope: WorkspaceBlockerScope,
  blockers: readonly WorkspaceBlocker[],
  selectedIds: ReadonlySet<string>,
): BulkDismissSnapshot {
  const items: BulkDismissSelectionEntry[] = [];
  const seenRequestIds = new Set<string>();
  for (const blocker of blockers) {
    if (!selectedIds.has(blocker.id)) continue;
    if (!isBulkDismissEligibleBlocker(blocker, scope)) continue;
    if (blocker.target.kind !== "decision" || blocker.disposition?.kind !== "dismiss") continue;
    if (seenRequestIds.has(blocker.target.requestId)) continue;
    seenRequestIds.add(blocker.target.requestId);
    items.push({
      blockerId: blocker.id,
      serverId: scope.serverId,
      workspaceId: scope.workspaceId,
      requestId: blocker.target.requestId,
      expectedRevision: blocker.disposition.expectedRevision,
      title: blocker.title,
      source: blocker.source,
      timestamp: blocker.timestamp,
    });
  }
  return {
    serverId: scope.serverId,
    workspaceId: scope.workspaceId,
    items,
  };
}

export function findLatestWorkspaceDurableItem(
  items: readonly WorkspaceDurableItem[] | undefined,
  workspaceId: string,
  requestId: string,
): WorkspaceDurableItem | undefined {
  let latest: WorkspaceDurableItem | undefined;
  for (const item of items ?? []) {
    if (item.workspaceId !== workspaceId || item.requestId !== requestId) continue;
    if (!latest || latest.revision <= item.revision) latest = item;
  }
  return latest;
}

export function isBulkDismissSnapshotItemCurrent(
  items: readonly WorkspaceDurableItem[] | undefined,
  scope: WorkspaceBlockerScope,
  entry: BulkDismissSelectionEntry,
): boolean {
  if (entry.serverId !== scope.serverId || entry.workspaceId !== scope.workspaceId) return false;
  const current = findLatestWorkspaceDurableItem(items, scope.workspaceId, entry.requestId);
  if (!current) return false;
  return (
    isBulkDismissEligibleDurableItem(current, scope.workspaceId) &&
    current.revision === entry.expectedRevision
  );
}

function addDecisionBlockers(
  blockers: Map<string, WorkspaceBlocker>,
  { serverId, workspaceId, workspaceLabel, agentLabel, durableItems }: BlockerSources,
): readonly WorkspaceDurableItem[] {
  const latestItems = new Map<string, WorkspaceDurableItem>();
  for (const item of durableItems ?? []) {
    if (item.workspaceId !== workspaceId || !item.requestId) continue;
    const previous = latestItems.get(item.requestId);
    if (!previous || previous.revision <= item.revision) latestItems.set(item.requestId, item);
  }
  const latest = [...latestItems.values()];
  for (const item of latest) {
    if (item.status !== "pending") continue;
    const id = JSON.stringify([serverId, workspaceId, "decision", item.requestId]);
    const agentId = item.sourceAgentId || null;
    const bulkDismissEligible = isBulkDismissEligibleDurableItem(item, workspaceId);
    blockers.set(id, {
      id,
      kind: "decision",
      decisionKind: item.kind,
      ...(canDismissDurableItem(item)
        ? { disposition: { kind: "dismiss", expectedRevision: item.revision } }
        : {}),
      ...(bulkDismissEligible ? { bulkDismissEligible: true } : {}),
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
  return latest;
}

function taskBlockerSummary(
  task: WorkspaceTaskSummary,
  latestDurableItems: readonly WorkspaceDurableItem[],
  workspaceId: string,
): string | null {
  const decisionOwned =
    Boolean(getTaskDecisionRequestId(task)) ||
    hasMigratedLegacyTaskQuestion(task, latestDurableItems, workspaceId);
  return decisionOwned
    ? task.handoffSummary?.trim() || null
    : task.blockingQuestion?.trim() || task.handoffSummary?.trim() || null;
}

function addTaskBlockers(
  blockers: Map<string, WorkspaceBlocker>,
  { serverId, workspaceId, workspaceLabel, agentLabel, tasks }: BlockerSources,
  latestDurableItems: readonly WorkspaceDurableItem[],
): void {
  const latestTasks = new Map<string, WorkspaceTaskSummary>();
  for (const task of tasks ?? []) {
    const previous = latestTasks.get(task.taskId);
    if (!previous || Date.parse(previous.updatedAt) <= Date.parse(task.updatedAt)) {
      latestTasks.set(task.taskId, task);
    }
  }
  for (const task of latestTasks.values()) {
    if (!isBlockingWorkspaceTask(task, latestDurableItems, workspaceId)) continue;
    const id = JSON.stringify([serverId, workspaceId, "task", task.taskId]);
    const leadIsLocal = !task.leadServerId || task.leadServerId === serverId;
    const agentId = leadIsLocal ? (task.leadAgentId ?? null) : null;
    blockers.set(id, {
      id,
      kind: "task",
      title: task.title,
      source: (agentId && (agentLabel(agentId) || agentId)) || workspaceLabel,
      timestamp: sourceTime(task.updatedAt),
      summary: taskBlockerSummary(task, latestDurableItems, workspaceId),
      disposition: { kind: "task", expectedUpdatedAt: task.updatedAt },
      target: { kind: "task", taskId: task.taskId, agentId },
    });
  }
}

export function buildWorkspaceBlockers(input: BlockerSources): readonly WorkspaceBlocker[] {
  const blockers = new Map<string, WorkspaceBlocker>();
  addPermissionBlockers(blockers, input);
  const latestDurableItems = addDecisionBlockers(blockers, input);
  addTaskBlockers(blockers, input, latestDurableItems);
  if (blockers.size === 0) return EMPTY_WORKSPACE_BLOCKERS;
  return [...blockers.values()].sort((left, right) => {
    const leftTime = left.timestamp ? Date.parse(left.timestamp) : -Infinity;
    const rightTime = right.timestamp ? Date.parse(right.timestamp) : -Infinity;
    return rightTime - leftTime || left.id.localeCompare(right.id);
  });
}

import type { QueryClient } from "@tanstack/react-query";
import {
  getParentAddressFromLabels,
  isExplicitParentReportingLabels,
  isMainControlAgent,
  isResidentAgent,
} from "@getpaseo/protocol/agent-labels";
import type {
  TopicAnchorSummary,
  TopicThreadEntry,
  WorkspaceTaskSummary,
  WorkspaceTopicReadOutput,
  WorkspaceTopicReadSnapshot,
} from "@getpaseo/protocol/messages";
import {
  classifyTopicCardReplies,
  projectTopicUnits,
  type TopicReplyItem,
  type TopicUnit,
} from "@/agent-stream/topic-card/model";
import { hasActiveMessageSubmission } from "@/composer/submission/model";
import { workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { queryClient } from "@/data/query-client";
import { hostSupportsFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import {
  useSessionStore,
  type Agent,
  type ProjectDescriptor,
  type SessionState,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { readWatermarkForConclusion } from "@/topic-read/attention";
import type { AssistantMessageItem } from "@/types/stream";
import type { SeenTopicWatermark } from "@/agent-stream/topic-card/use-topic-viewport-read";
import {
  TOPIC_READ_ENTRIES_FEATURE,
  type WorkspaceTopicReadObservationScope,
} from "@/topic-read/observation";
import {
  applyTopicReadSnapshotToCache,
  markTopicReadOnHost,
  markWorkspaceTopicReadEntryOnHost,
  workspaceTopicReadQueryKey,
} from "@/topic-read/queries";
import {
  workspaceTopicAnchorsQueryKey,
  workspaceTopicEntriesQueryKey,
} from "@/topic-threads/queries";
import {
  normalizeWorkspaceOpaqueId,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import { isWorkspaceDeferred } from "@/workspace-deferral/model";

/**
 * Why a conversation is asking the user to look at it. Phase 1 only surfaces `finished`; the
 * other kinds exist so permission and error rows can join the same section without reshaping it.
 */
export type SidebarAttentionKind = "permission" | "error" | "finished";

/** Also a `SidebarGroupItem`, so the list can go straight into `useLimitedSidebarGroup`. */
export interface SidebarAttentionItem {
  kind: SidebarAttentionKind;
  serverId: string;
  workspaceId: string;
  workspaceKey: string;
  agentId: string;
  title: string;
  workspaceName: string;
  projectName: string | null;
  timestampMs: number;
  topic?: {
    topicKey: string;
    taskId?: string;
    rootMessageId?: string;
    itemId: string;
    entryId?: string;
    entryKind?: WorkspaceTopicReadOutput["kind"];
    revision?: number;
    preview?: string;
    epoch: string | null;
    markRead: SeenTopicWatermark | null;
    /** Watermark covering all currently unread replies in this topic for workspace-entry auto-read. */
    entryMarkRead?: SeenTopicWatermark | null;
  };
  /** A topic conversation with no authoritative, loaded conclusion to mark. */
  navigationOnly?: boolean;
}

type AttentionAgent = Pick<
  Agent,
  | "id"
  | "status"
  | "title"
  | "workspaceId"
  | "parentAgentId"
  | "archivedAt"
  | "background"
  | "backgroundWork"
  | "pendingSubagentInbox"
  | "requiresAttention"
  | "attentionReason"
  | "attentionTimestamp"
  | "updatedAt"
> &
  Partial<Pick<Agent, "turn" | "pendingPermissions">> & {
    labels?: Agent["labels"];
  };

export interface SidebarAttentionSession {
  agents: ReadonlyMap<string, AttentionAgent>;
  workspaces: Map<string, WorkspaceDescriptor>;
  projects?: ReadonlyMap<string, ProjectDescriptor>;
  hasHydratedWorkspaces?: boolean;
  hasWorkspaceDirectorySnapshot?: boolean;
  serverInfo?: SessionState["serverInfo"];
  agentStreamTail?: SessionState["agentStreamTail"];
  agentStreamHead?: SessionState["agentStreamHead"];
  agentAuthoritativeHistoryApplied?: SessionState["agentAuthoritativeHistoryApplied"];
  agentTimelineUnsettledTurn?: SessionState["agentTimelineUnsettledTurn"];
  clientGeneration?: SessionState["clientGeneration"];
  queuedMessages?: SessionState["queuedMessages"];
  initializingAgents?: SessionState["initializingAgents"];
  messageSubmissions?: SessionState["messageSubmissions"];
}

export interface SidebarUnreadConclusionsOptions {
  /** Include unread conclusions from background workspaces while Show background is on. */
  showBackground?: boolean;
  /** Restrict unread conclusions to workspaces visible in the current sidebar projection. */
  visibleWorkspaceKeys?: ReadonlySet<string>;
  /** Optional query client override (defaults to the app's shared query client). */
  queryClient?: QueryClient;
}

interface ScopedChildEntry {
  serverId: string;
  agent: AttentionAgent;
}

function addressKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

function resolveParentAddress(
  agent: AttentionAgent,
  serverId: string,
): { serverId: string; agentId: string } | null {
  const fromLabels = getParentAddressFromLabels(agent.labels, serverId);
  if (fromLabels) return fromLabels;
  if (agent.parentAgentId) return { serverId, agentId: agent.parentAgentId };
  return null;
}

function isActiveStatus(status: Agent["status"]): boolean {
  return status === "running" || status === "initializing";
}

function hasActiveBackgroundWork(agent: AttentionAgent): boolean {
  const work = agent.backgroundWork;
  if (!work) return false;
  return (work.runningCount ?? work.count) > 0;
}

function hasPendingInbox(agent: AttentionAgent): boolean {
  return (agent.pendingSubagentInbox?.count ?? 0) > 0;
}

/**
 * Children indexed by `<parentServerId>:<parentAgentId>` across every host, built once when a
 * candidate needs the tree so remote subagents whose normalized `parentAgentId` is null still
 * block their parent's conclusion while running.
 */
function indexChildrenAcrossHosts(
  sessions: Readonly<Record<string, SidebarAttentionSession | undefined>>,
): ReadonlyMap<string, ScopedChildEntry[]> {
  const children = new Map<string, ScopedChildEntry[]>();
  for (const [childServerId, session] of Object.entries(sessions)) {
    if (!session) continue;
    for (const agent of session.agents.values()) {
      if (agent.archivedAt || agent.status === "closed") continue;
      const parent = resolveParentAddress(agent, childServerId);
      if (!parent) continue;
      const key = addressKey(parent.serverId, parent.agentId);
      const siblings = children.get(key);
      const entry: ScopedChildEntry = { serverId: childServerId, agent };
      if (siblings) {
        siblings.push(entry);
      } else {
        children.set(key, [entry]);
      }
    }
  }
  return children;
}

/**
 * Whether the conversation is still mid-dispatch: a descendant (same workspace on the same host,
 * or any active remote child on another host) is working, or it is waiting on work or reports it
 * has not folded into its own answer yet. Its "finished" is a hand-off pause, not a conclusion
 * the user can read.
 */
function isDispatchInProgress(input: {
  rootServerId: string;
  root: AttentionAgent;
  childrenByParent: ReadonlyMap<string, ScopedChildEntry[]>;
}): boolean {
  const { rootServerId, root, childrenByParent } = input;
  if (hasActiveBackgroundWork(root) || hasPendingInbox(root)) return true;

  const rootKey = addressKey(rootServerId, root.id);
  const visited = new Set<string>([rootKey]);
  const pending: ScopedChildEntry[] = [{ serverId: rootServerId, agent: root }];
  while (pending.length > 0) {
    const current = pending.pop() as ScopedChildEntry;
    const currentWorkspaceId = normalizeWorkspaceOpaqueId(current.agent.workspaceId);
    for (const child of childrenByParent.get(addressKey(current.serverId, current.agent.id)) ??
      []) {
      const childKey = addressKey(child.serverId, child.agent.id);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      // A local subagent moved to another workspace is that workspace's root, not part of this tree.
      if (
        child.serverId === current.serverId &&
        normalizeWorkspaceOpaqueId(child.agent.workspaceId) !== currentWorkspaceId
      ) {
        continue;
      }
      if (
        isActiveStatus(child.agent.status) ||
        hasActiveBackgroundWork(child.agent) ||
        hasPendingInbox(child.agent)
      ) {
        return true;
      }
      pending.push(child);
    }
  }
  return false;
}

function trimmed(value: string | null | undefined): string {
  return value?.trim() ?? "";
}

function compareAttentionItems(left: SidebarAttentionItem, right: SidebarAttentionItem): number {
  if (left.timestampMs !== right.timestampMs) return right.timestampMs - left.timestampMs;
  const leftKey = sidebarAttentionKey(left);
  const rightKey = sidebarAttentionKey(right);
  if (leftKey === rightKey) return 0;
  return leftKey < rightKey ? -1 : 1;
}

function isRootCandidateInSession(
  agent: AttentionAgent,
  serverId: string,
  session: SidebarAttentionSession,
): boolean {
  const parentAddress = resolveParentAddress(agent, serverId);
  if (!parentAddress) return true;
  if (parentAddress.serverId !== serverId) return false;
  const parent = session.agents.get(parentAddress.agentId);
  return isWorkspaceRootAgent(
    { parentAgentId: parentAddress.agentId, workspaceId: agent.workspaceId },
    parent,
  );
}

function isFinishedChildInWorkspace(
  agent: AttentionAgent,
  serverId: string,
  session: SidebarAttentionSession,
): boolean {
  if (isMainControlAgent(agent) || isResidentAgent(agent)) {
    return false;
  }
  const address = resolveParentAddress(agent, serverId);
  if (address?.serverId !== serverId) return false;
  const parent = session.agents.get(address.agentId);
  const workspaceId = normalizeWorkspaceOpaqueId(agent.workspaceId);
  return Boolean(
    parent &&
    !parent.archivedAt &&
    workspaceId &&
    normalizeWorkspaceOpaqueId(parent.workspaceId) === workspaceId,
  );
}

function hasUnfinishedInput(agent: AttentionAgent, session: SidebarAttentionSession): boolean {
  return (
    agent.turn?.phase === "open" ||
    agent.turn?.cancellationRequestId != null ||
    session.agentTimelineUnsettledTurn?.has(agent.id) === true ||
    (agent.pendingPermissions?.length ?? 0) > 0 ||
    session.initializingAgents?.get(agent.id) === true ||
    (session.queuedMessages?.get(agent.id)?.length ?? 0) > 0 ||
    hasActiveMessageSubmission(session.messageSubmissions?.get(agent.id))
  );
}

function isSettledFinished(agent: AttentionAgent, session: SidebarAttentionSession): boolean {
  return (
    agent.status === "idle" &&
    agent.requiresAttention === true &&
    agent.attentionReason === "finished" &&
    !hasUnfinishedInput(agent, session)
  );
}

function topicInboxTaskKey(item: SidebarAttentionItem): string {
  return JSON.stringify([
    item.serverId,
    item.workspaceId,
    item.topic?.taskId
      ? ["task", item.topic.taskId]
      : ["topic", item.agentId, item.topic?.topicKey],
  ]);
}

function topicSourceKey(
  parent: SidebarAttentionItem,
  serverId: string,
  agentId: string,
  id: string,
) {
  return JSON.stringify([parent.serverId, parent.agentId, serverId, agentId, id]);
}

function latestChildConclusion(session: SidebarAttentionSession, agentId: string) {
  let latest: AssistantMessageItem | undefined;
  for (const items of [
    session.agentStreamTail?.get(agentId),
    session.agentStreamHead?.get(agentId),
  ]) {
    for (const item of items ?? []) {
      if (item.kind !== "assistant_message") continue;
      if (!latest || item.timestamp >= latest.timestamp) latest = item;
    }
  }
  return latest && !latest.turnCanceled ? latest : undefined;
}

function retainNewestTopicRows(
  rows: Map<string, SidebarAttentionItem>,
  projected: readonly SidebarAttentionItem[],
) {
  for (const item of projected) {
    const key = topicInboxTaskKey(item);
    const existing = rows.get(key);
    if (!existing || compareAttentionItems(item, existing) < 0) rows.set(key, item);
  }
}

function isStandaloneConclusion(
  item: SidebarAttentionItem,
  sessions: Readonly<Record<string, SidebarAttentionSession | undefined>>,
  mirroredSources: ReadonlySet<string>,
): boolean {
  const session = sessions[item.serverId];
  const agent = session?.agents.get(item.agentId);
  if (!agent || !session) return false;
  const parent = resolveParentAddress(agent, item.serverId);
  const parentSession = parent && sessions[parent.serverId];
  const parentAgent = parent && parentSession?.agents.get(parent.agentId);
  if (
    !parent ||
    !parentAgent ||
    !isMainControlAgent(parentAgent) ||
    parentAgent.archivedAt ||
    (parent.serverId === item.serverId && parentAgent.workspaceId !== agent.workspaceId)
  )
    return true;

  // An explicit-report child can finish many intermediate turns before delivering its result.
  if (isExplicitParentReportingLabels(agent.labels)) return false;
  if (!hostSupportsFeature(parentSession?.serverInfo, "workspaceTopicReadState")) return true;
  const conclusion = latestChildConclusion(session, item.agentId);
  return ![conclusion?.messageId, conclusion?.id].some(
    (id) =>
      id &&
      mirroredSources.has(
        JSON.stringify([parent.serverId, parent.agentId, item.serverId, item.agentId, id]),
      ),
  );
}

/**
 * Finished workspace conversations and their settled subagents across every host.
 * Newest first.
 */
type MainControlUnreadMode = "ordinary" | "topic" | "excluded";

function resolveMainControlUnreadMode(input: {
  serverId: string;
  agent: AttentionAgent;
  session: SidebarAttentionSession;
  supportsTopicReadState: boolean;
  supportsTeamConclusionAttention: boolean;
  targetQueryClient: QueryClient;
}): MainControlUnreadMode {
  const { serverId, agent, session } = input;
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId: agent.workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  if (workspace?.topic) {
    return workspace.topic.mainAgentId === agent.id || isMainControlAgent(agent)
      ? "topic"
      : "ordinary";
  }
  if (!isMainControlAgent(agent)) return "ordinary";
  if (
    workspace &&
    input.supportsTopicReadState &&
    input.targetQueryClient.getQueryData(
      workspaceTopicReadQueryKey(serverId, workspace.id, agent.id),
    )
  ) {
    return "topic";
  }
  // Legacy Main Control workspace without `workspace.topic`: only surface as an ordinary finished
  // conclusion on hosts with current workspace metadata or guarded attention support, never on
  // ancient hosts that only emit unverified bare finished flags.
  return input.supportsTopicReadState || input.supportsTeamConclusionAttention
    ? "ordinary"
    : "excluded";
}

function isEligibleUnreadAgentCandidate(
  agent: AttentionAgent,
  serverId: string,
  session: SidebarAttentionSession,
  finished: boolean,
  mainControlMode: MainControlUnreadMode,
  supportsTopicReadState: boolean,
): boolean {
  if (agent.archivedAt || agent.background || mainControlMode === "excluded") return false;
  if (!finished && !(mainControlMode === "topic" && supportsTopicReadState)) return false;
  return (
    isRootCandidateInSession(agent, serverId, session) ||
    (finished && isFinishedChildInWorkspace(agent, serverId, session))
  );
}

function isEligibleSidebarWorkspace(
  serverId: string,
  session: SidebarAttentionSession,
  workspace: WorkspaceDescriptor,
  options: Pick<SidebarUnreadConclusionsOptions, "showBackground" | "visibleWorkspaceKeys">,
): boolean {
  if (
    workspace.archivingAt ||
    isWorkspaceDeferred(workspace) ||
    (workspace.background && !options.showBackground) ||
    !hasActiveProjectForWorkspace(session, workspace)
  ) {
    return false;
  }
  const compositeKey = `${serverId}:${workspace.id}`;
  return !options.visibleWorkspaceKeys || options.visibleWorkspaceKeys.has(compositeKey);
}

function compareObservationScopes(
  left: WorkspaceTopicReadObservationScope,
  right: WorkspaceTopicReadObservationScope,
): number {
  if (left.serverId !== right.serverId) return left.serverId < right.serverId ? -1 : 1;
  if (left.workspaceId !== right.workspaceId) return left.workspaceId < right.workspaceId ? -1 : 1;
  if (left.mainAgentId !== right.mainAgentId) return left.mainAgentId < right.mainAgentId ? -1 : 1;
  return 0;
}

export function selectSidebarTopicReadObservationScopes(
  sessions: Readonly<Record<string, SidebarAttentionSession | undefined>>,
  options: Pick<SidebarUnreadConclusionsOptions, "showBackground" | "visibleWorkspaceKeys"> = {},
): WorkspaceTopicReadObservationScope[] {
  const seen = new Set<string>();
  const scopes: WorkspaceTopicReadObservationScope[] = [];
  for (const [serverId, session] of Object.entries(sessions)) {
    if (!session || !hostSupportsFeature(session.serverInfo, TOPIC_READ_ENTRIES_FEATURE)) {
      continue;
    }
    for (const workspace of session.workspaces.values()) {
      const mainAgentId = workspace.topic?.mainAgentId;
      if (!mainAgentId) continue;
      if (!isEligibleSidebarWorkspace(serverId, session, workspace, options)) continue;
      const mainAgent = session.agents.get(mainAgentId);
      if (mainAgent && (mainAgent.archivedAt || mainAgent.background)) continue;
      const key = JSON.stringify([serverId, workspace.id, mainAgentId]);
      if (seen.has(key)) continue;
      seen.add(key);
      scopes.push({ serverId, workspaceId: workspace.id, mainAgentId });
    }
  }
  return scopes.sort(compareObservationScopes);
}

export function areTopicReadObservationScopesEqual(
  left: readonly WorkspaceTopicReadObservationScope[],
  right: readonly WorkspaceTopicReadObservationScope[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a.serverId !== b.serverId ||
      a.workspaceId !== b.workspaceId ||
      a.mainAgentId !== b.mainAgentId
    ) {
      return false;
    }
  }
  return true;
}

function projectAuthoritativeTopicReadEntries(input: {
  serverId: string;
  session: SidebarAttentionSession;
  workspace: WorkspaceDescriptor;
  mainAgentId: string;
  targetQueryClient: QueryClient;
}): SidebarAttentionItem[] {
  const { serverId, session, workspace, mainAgentId, targetQueryClient } = input;
  const readSnapshot = targetQueryClient.getQueryData<WorkspaceTopicReadSnapshot | null>(
    workspaceTopicReadQueryKey(serverId, workspace.id, mainAgentId),
  );
  const summary = readSnapshot?.summary;
  if (!readSnapshot || !summary || summary.unreadEntryIds.length === 0) {
    return [];
  }

  const entriesById = new Map<string, WorkspaceTopicReadOutput>();
  for (const entry of summary.entries) {
    entriesById.set(entry.entryId, entry);
  }
  const mainAgent = session.agents.get(mainAgentId);
  const workspaceName = trimmed(workspace.title) || trimmed(workspace.name);
  const title = trimmed(mainAgent?.title) || workspaceName;
  const projectName =
    trimmed(workspace.projectCustomName) || trimmed(workspace.projectDisplayName) || null;
  const compositeKey = `${serverId}:${workspace.id}`;
  const seenEntryIds = new Set<string>();
  const rows: SidebarAttentionItem[] = [];

  for (const entryId of summary.unreadEntryIds) {
    if (seenEntryIds.has(entryId)) continue;
    const entry = entriesById.get(entryId);
    if (!entry) continue;
    seenEntryIds.add(entryId);
    rows.push({
      kind: "finished",
      serverId,
      workspaceId: workspace.id,
      workspaceKey: compositeKey,
      agentId: mainAgentId,
      title,
      workspaceName,
      projectName,
      timestampMs:
        Number.isFinite(entry.timestampMs) && entry.timestampMs > 0 ? entry.timestampMs : 0,
      topic: {
        topicKey: entry.topicKey ?? entry.entryId,
        itemId: entry.entryId,
        entryId: entry.entryId,
        entryKind: entry.kind,
        revision: readSnapshot.revision,
        preview: entry.preview,
        epoch: summary.epoch,
        markRead: null,
        entryMarkRead: null,
      },
    });
  }
  return rows;
}

function collectAuthoritativeTopicEntriesForSession(input: {
  serverId: string;
  session: SidebarAttentionSession;
  options: SidebarUnreadConclusionsOptions;
  targetQueryClient: QueryClient;
  entryRows: SidebarAttentionItem[];
}): Set<string> {
  const { serverId, session, options, targetQueryClient, entryRows } = input;
  const authoritativeTopicWorkspaceIds = new Set<string>();
  const seenWorkspaceIds = new Set<string>();
  for (const workspace of session.workspaces.values()) {
    const mainAgentId = workspace.topic?.mainAgentId;
    if (!mainAgentId) continue;
    const normalizedWsId = normalizeWorkspaceOpaqueId(workspace.id);
    if (normalizedWsId) authoritativeTopicWorkspaceIds.add(normalizedWsId);
    if (seenWorkspaceIds.has(workspace.id)) continue;
    seenWorkspaceIds.add(workspace.id);
    if (!isEligibleSidebarWorkspace(serverId, session, workspace, options)) continue;
    const mainAgent = session.agents.get(mainAgentId);
    if (mainAgent && (mainAgent.archivedAt || mainAgent.background)) continue;
    entryRows.push(
      ...projectAuthoritativeTopicReadEntries({
        serverId,
        session,
        workspace,
        mainAgentId,
        targetQueryClient,
      }),
    );
  }
  return authoritativeTopicWorkspaceIds;
}

export function selectSidebarUnreadConclusions(
  sessions: Readonly<Record<string, SidebarAttentionSession | undefined>>,
  options: SidebarUnreadConclusionsOptions = {},
): SidebarAttentionItem[] {
  const entryRows: SidebarAttentionItem[] = [];
  const topicRows = new Map<string, SidebarAttentionItem>();
  const finishedRows: SidebarAttentionItem[] = [];
  const mirroredSources = new Set<string>();
  let childrenByParent: ReadonlyMap<string, ScopedChildEntry[]> | null = null;
  const targetQueryClient = options.queryClient ?? queryClient;

  for (const [serverId, session] of Object.entries(sessions)) {
    if (!session) continue;
    const supportsTopicReadEntries = hostSupportsFeature(
      session.serverInfo,
      TOPIC_READ_ENTRIES_FEATURE,
    );
    const supportsTopicReadState = hostSupportsFeature(
      session.serverInfo,
      "workspaceTopicReadState",
    );
    const supportsTeamConclusionAttention = hostSupportsFeature(
      session.serverInfo,
      "teamConclusionAttention",
    );

    // Authoritative entry-backed hosts derive Main Control workspace unread state solely from
    // `summary.unreadEntryIds`, even in cold history and never falling back to local timeline heuristics.
    const authoritativeTopicWorkspaceIds = supportsTopicReadEntries
      ? collectAuthoritativeTopicEntriesForSession({
          serverId,
          session,
          options,
          targetQueryClient,
          entryRows,
        })
      : null;

    for (const agent of session.agents.values()) {
      if (authoritativeTopicWorkspaceIds) {
        const agentWorkspaceId = normalizeWorkspaceOpaqueId(agent.workspaceId);
        if (agentWorkspaceId && authoritativeTopicWorkspaceIds.has(agentWorkspaceId)) {
          continue;
        }
      }
      const finished = isSettledFinished(agent, session);
      const mainControlMode = resolveMainControlUnreadMode({
        serverId,
        agent,
        session,
        supportsTopicReadState,
        supportsTeamConclusionAttention,
        targetQueryClient,
      });
      if (
        !isEligibleUnreadAgentCandidate(
          agent,
          serverId,
          session,
          finished,
          mainControlMode,
          supportsTopicReadState,
        )
      ) {
        continue;
      }

      const base = createAttentionRow(serverId, session, agent, options);
      if (!base) continue;
      if (mainControlMode === "topic") {
        if (!supportsTopicReadState) continue;
        const projected = projectSidebarConclusions(
          session,
          base,
          mirroredSources,
          targetQueryClient,
        );
        if (projected) retainNewestTopicRows(topicRows, projected);
        continue;
      }
      if (!finished || !Number.isFinite(base.timestampMs) || base.timestampMs <= 0) continue;
      childrenByParent ??= indexChildrenAcrossHosts(sessions);
      if (isDispatchInProgress({ rootServerId: serverId, root: agent, childrenByParent })) continue;
      finishedRows.push(base);
    }
  }

  const standalone = finishedRows.filter((item) =>
    isStandaloneConclusion(item, sessions, mirroredSources),
  );
  return [...entryRows, ...topicRows.values(), ...standalone].sort(compareAttentionItems);
}

function hasActiveProjectForWorkspace(
  session: SidebarAttentionSession,
  workspace: WorkspaceDescriptor,
): boolean {
  const projects = session.projects;
  if (!projects) return true;
  const projectsAuthoritative =
    projects.size > 0 ||
    session.hasHydratedWorkspaces === true ||
    session.hasWorkspaceDirectorySnapshot === true;
  if (!projectsAuthoritative) return true;
  return projects.has(workspace.projectId);
}

function createAttentionRow(
  serverId: string,
  session: SidebarAttentionSession,
  agent: AttentionAgent,
  options: SidebarUnreadConclusionsOptions,
): SidebarAttentionItem | null {
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId: agent.workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  if (!workspace || !isEligibleSidebarWorkspace(serverId, session, workspace, options)) {
    return null;
  }

  const compositeKey = `${serverId}:${workspace.id}`;

  const workspaceName = trimmed(workspace.title) || trimmed(workspace.name);
  return {
    kind: "finished",
    serverId,
    workspaceId: workspace.id,
    workspaceKey: compositeKey,
    agentId: agent.id,
    title: trimmed(agent.title) || workspaceName,
    workspaceName,
    projectName:
      trimmed(workspace.projectCustomName) || trimmed(workspace.projectDisplayName) || null,
    timestampMs: (agent.attentionTimestamp ?? agent.updatedAt).getTime(),
  };
}

export function areSidebarAttentionItemsEqual(
  left: readonly SidebarAttentionItem[],
  right: readonly SidebarAttentionItem[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return (
      item.kind === other.kind &&
      item.serverId === other.serverId &&
      item.workspaceId === other.workspaceId &&
      item.agentId === other.agentId &&
      item.title === other.title &&
      item.workspaceName === other.workspaceName &&
      item.projectName === other.projectName &&
      item.timestampMs === other.timestampMs &&
      item.navigationOnly === other.navigationOnly &&
      equalTopicTargets(item.topic, other.topic)
    );
  });
}

function equalTopicWatermark(
  left: SeenTopicWatermark | null | undefined,
  right: SeenTopicWatermark | null | undefined,
): boolean {
  return left?.seq === right?.seq && left?.timestampMs === right?.timestampMs;
}

function equalTopicTargets(
  left: SidebarAttentionItem["topic"],
  right: SidebarAttentionItem["topic"],
) {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.topicKey === right.topicKey &&
    left.taskId === right.taskId &&
    left.rootMessageId === right.rootMessageId &&
    left.itemId === right.itemId &&
    left.entryId === right.entryId &&
    left.entryKind === right.entryKind &&
    left.revision === right.revision &&
    left.preview === right.preview &&
    left.epoch === right.epoch &&
    equalTopicWatermark(left.markRead, right.markRead) &&
    equalTopicWatermark(left.entryMarkRead, right.entryMarkRead)
  );
}

export function sidebarAttentionKey(item: SidebarAttentionItem): string {
  if (item.topic?.entryId) {
    return JSON.stringify([
      item.serverId,
      item.workspaceId,
      item.agentId,
      "entry",
      item.topic.entryId,
    ]);
  }
  return JSON.stringify([item.serverId, item.workspaceId, item.agentId, item.topic?.topicKey]);
}

export interface WorkspaceEntryTopicUpperBound {
  timelineKnown: boolean;
  timelineItemIds: ReadonlySet<string>;
  timelineMaxSeqByEpoch: ReadonlyMap<string, number>;
  timelineMaxTimestampMs: number;
  threadEntriesKnown: boolean;
  threadEntryIds: ReadonlySet<string>;
  threadEntriesMaxTimestampMs: number;
}

function isReplyWithinEntryUpperBound(
  reply: TopicReplyItem,
  epoch: string | null,
  bound: WorkspaceEntryTopicUpperBound | null | undefined,
): boolean {
  if (!bound) return true;
  if (reply.kind === "thread_entry") {
    return (
      bound.threadEntriesKnown &&
      bound.threadEntryIds.has(reply.entry.entryId) &&
      reply.timestampMs <= bound.threadEntriesMaxTimestampMs
    );
  }
  if (!bound.timelineKnown) return false;
  if (reply.seq !== null && epoch && reply.epoch === epoch) {
    const maxSeq = bound.timelineMaxSeqByEpoch.get(epoch);
    return maxSeq !== undefined && reply.seq <= maxSeq;
  }
  return bound.timelineItemIds.has(reply.id) && reply.timestampMs <= bound.timelineMaxTimestampMs;
}

function collectTopicWatermark(
  replies: readonly TopicReplyItem[],
  epoch: string | null,
  entryUpperBound?: WorkspaceEntryTopicUpperBound | null,
): SeenTopicWatermark | null {
  let maxSeq: number | null = null;
  let maxNonSeqTimestampMs = 0;
  const fallbackItemIds: string[] = [];

  for (const reply of replies) {
    if (!reply.isUnread) continue;
    if (!isReplyWithinEntryUpperBound(reply, epoch, entryUpperBound)) continue;
    if (reply.kind !== "thread_entry" && reply.epoch && reply.epoch !== epoch) {
      continue;
    }
    const seq = reply.kind !== "thread_entry" && epoch && reply.epoch === epoch ? reply.seq : null;
    if (seq !== null) {
      maxSeq = maxSeq === null ? seq : Math.max(maxSeq, seq);
      fallbackItemIds.push(reply.id);
      continue;
    }
    if (Number.isFinite(reply.timestampMs) && reply.timestampMs > 0) {
      maxNonSeqTimestampMs = Math.max(maxNonSeqTimestampMs, reply.timestampMs);
      fallbackItemIds.push(reply.id);
    }
  }

  if (maxSeq === null && maxNonSeqTimestampMs <= 0) return null;
  return {
    seq: maxSeq,
    timestampMs: maxNonSeqTimestampMs,
    fallbackItemIds,
  };
}

export function readWatermarkForTopicEntry(
  topic: TopicUnit,
  epoch: string | null,
  entryUpperBound?: WorkspaceEntryTopicUpperBound | null,
): SeenTopicWatermark | null {
  const boundedReplies = entryUpperBound
    ? topic.replies.filter((reply) => isReplyWithinEntryUpperBound(reply, epoch, entryUpperBound))
    : topic.replies;
  const { conclusions, reports } = classifyTopicCardReplies(boundedReplies);
  const readableReplies: TopicReplyItem[] = [...conclusions, ...reports.filter(isReadableReport)];
  return collectTopicWatermark(readableReplies, epoch, entryUpperBound);
}

function projectSidebarConclusions(
  session: SidebarAttentionSession,
  base: SidebarAttentionItem,
  mirroredSources: Set<string>,
  targetQueryClient: QueryClient = queryClient,
) {
  const projection = projectSidebarTopics(session, base, targetQueryClient);
  if (!projection) return null;
  // Read state can arrive before history. Until there is something to inspect, keep the address.
  if (
    projection.topics.length === 0 &&
    !session.agentAuthoritativeHistoryApplied?.get(base.agentId)
  ) {
    return null;
  }
  const rows: SidebarAttentionItem[] = [];
  for (const topic of projection.topics) {
    if (topic.redirectedTo) continue;
    const { conclusions, reports } = classifyTopicCardReplies(topic.replies);
    const readableReports = reports.filter(isReadableReport);
    for (const reply of readableReports) recordMirroredReport(mirroredSources, base, topic, reply);
    if (!topic.hasUnread || !canNotifyTopicConclusion(topic)) continue;
    const conclusion =
      conclusions.find((reply) => reply.isUnread) ??
      readableReports.find((reply) => reply.isUnread);
    if (!conclusion) continue;
    const entryMarkRead = readWatermarkForTopicEntry(topic, projection.watermark.epoch);
    if (!entryMarkRead) continue;
    rows.push({
      ...base,
      title: trimmed(topic.rootPrompt.text) || base.title,
      timestampMs: conclusion.timestampMs,
      topic: {
        topicKey: topic.topicKey,
        taskId: topic.taskId,
        rootMessageId: topic.rootMessageId,
        itemId: conclusion.id,
        preview: conclusion.kind === "thread_entry" ? conclusion.entry.text : conclusion.text,
        epoch: projection.watermark.epoch,
        markRead: readWatermarkForConclusion(topic, conclusion.id, projection.watermark.epoch),
        entryMarkRead,
      },
    });
  }
  return rows;
}

type SidebarReport = Extract<TopicReplyItem, { kind: "subagent_report" | "thread_entry" }>;

function isReadableReport(reply: TopicReplyItem): reply is SidebarReport {
  if (reply.kind === "subagent_report")
    return reply.status === "completed" && Boolean(reply.text.trim());
  return (
    reply.kind === "thread_entry" &&
    reply.entry.role === "agent_reply" &&
    reply.entry.status === "completed" &&
    reply.entry.reportStatus === "completed" &&
    Boolean(reply.entry.text.trim())
  );
}

function canNotifyTopicConclusion(topic: TopicUnit): boolean {
  return (
    topic.lifecycleStatus !== "dispatching" &&
    topic.lifecycleStatus !== "aggregating" &&
    topic.lifecycleStatus !== "awaitingReport" &&
    topic.lifecycleStatus !== "blocked" &&
    topic.lifecycleStatus !== "interrupted" &&
    topic.lifecycleStatus !== "error" &&
    topic.task?.status !== "deferred" &&
    topic.task?.status !== "canceled"
  );
}

function recordMirroredReport(
  sources: Set<string>,
  base: SidebarAttentionItem,
  topic: TopicUnit,
  report: SidebarReport,
) {
  if (report.kind === "subagent_report") {
    if (report.reportMessageId)
      sources.add(
        topicSourceKey(
          base,
          report.senderServerId ?? base.serverId,
          report.senderId,
          report.reportMessageId,
        ),
      );
    return;
  }
  const { sourceMessageId, authorAgentId } = report.entry;
  if (!sourceMessageId || !authorAgentId) return;
  if (sourceMessageId.startsWith("[")) {
    try {
      const address: unknown = JSON.parse(sourceMessageId);
      if (
        Array.isArray(address) &&
        address.length === 3 &&
        typeof address[0] === "string" &&
        address[1] === authorAgentId &&
        typeof address[2] === "string"
      ) {
        sources.add(topicSourceKey(base, address[0], authorAgentId, address[2]));
      }
    } catch {
      return;
    }
  } else if (authorAgentId === topic.leadAgentId && topic.leadServerId) {
    sources.add(topicSourceKey(base, topic.leadServerId, authorAgentId, sourceMessageId));
  }
}

function projectSidebarTopics(
  session: SidebarAttentionSession,
  item: SidebarAttentionItem,
  targetQueryClient: QueryClient = queryClient,
) {
  const { serverId, workspaceId, agentId } = item;
  const readSnapshot = targetQueryClient.getQueryData<WorkspaceTopicReadSnapshot>(
    workspaceTopicReadQueryKey(serverId, workspaceId, agentId),
  );
  if (!readSnapshot) return null;
  const agent = session.agents.get(agentId);
  const source = getHostRuntimeStore().getSnapshot(serverId);
  return projectTopicUnits({
    items: [
      ...(session.agentStreamTail?.get(agentId) ?? []),
      ...(session.agentStreamHead?.get(agentId) ?? []),
    ],
    tasks: targetQueryClient.getQueryData<WorkspaceTaskSummary[]>(
      workspaceTasksQueryKey(
        serverId,
        workspaceId,
        source?.clientGeneration,
        source?.connectionEpoch,
      ),
    ),
    threadEntries: targetQueryClient.getQueryData<TopicThreadEntry[]>(
      workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId),
    ),
    topicAnchors: targetQueryClient.getQueryData<TopicAnchorSummary[]>(
      workspaceTopicAnchorsQueryKey(serverId, workspaceId, agentId),
    ),
    readSnapshot,
    localServerId: serverId,
    pendingInboxItems: agent?.pendingSubagentInbox?.items,
    isTurnActive: Boolean(agent && (isActiveStatus(agent.status) || agent.turn?.phase === "open")),
  });
}

export function isConfirmedUnreadConclusion(
  item: Pick<SidebarAttentionItem, "navigationOnly">,
): boolean {
  return item.navigationOnly !== true;
}

/**
 * Whether an unread conclusion item is confirmed and carries valid mark-read coordinates.
 * Both Dock badge counts and sidebar unread indicators filter through this predicate.
 */
export function hasUnreadConclusionCoordinates(item: SidebarAttentionItem): boolean {
  if (item.kind !== "finished" || !isConfirmedUnreadConclusion(item)) return false;
  if (item.topic) {
    if (item.topic.entryId) return true;
    const watermark = item.topic.entryMarkRead ?? item.topic.markRead;
    return Boolean(watermark && (watermark.seq !== null || watermark.timestampMs > 0));
  }
  return Boolean(item.agentId && Number.isFinite(item.timestampMs) && item.timestampMs > 0);
}

export function canMarkSidebarAttentionRead(item: SidebarAttentionItem): boolean {
  return (
    item.kind === "finished" &&
    isConfirmedUnreadConclusion(item) &&
    (!item.topic || Boolean(item.topic.entryId) || !!item.topic.markRead)
  );
}

export interface WorkspaceEntryTopicReadTarget {
  key: string;
  mainAgentId: string;
  topicKey: string;
  epoch: string | null;
  seq: number | null;
  timestampMs: number;
  fallbackItemIds: readonly string[];
}

export interface WorkspaceEntryAgentReadTarget {
  key: string;
  agentId: string;
  attentionTimestampMs: number;
  attentionTimestampIso: string | null;
  isMainControl: boolean;
}

export interface WorkspaceEntryReadSnapshot {
  serverId: string;
  workspaceId: string;
  workspaceHasTopic: boolean;
  topicMainAgentId: string | null;
  topicReadSnapshotLoaded: boolean;
  entryUpperBound: WorkspaceEntryTopicUpperBound | null;
  topicTargets: readonly WorkspaceEntryTopicReadTarget[];
  agentTargets: readonly WorkspaceEntryAgentReadTarget[];
}

export type WorkspaceEntryReadClient = Pick<
  NonNullable<SessionState["client"]>,
  "markWorkspaceTopicRead" | "clearAgentAttention"
>;

export interface WorkspaceEntryReadSession extends SidebarAttentionSession {
  agentDetails?: ReadonlyMap<string, AttentionAgent>;
}

function parseThreadEntryTimestampMs(entry: TopicThreadEntry): number {
  const updated = Date.parse(entry.updatedAt);
  if (Number.isFinite(updated) && updated > 0) return updated;
  const created = Date.parse(entry.createdAt);
  return Number.isFinite(created) && created > 0 ? created : 0;
}

function captureWorkspaceEntryTopicUpperBound(input: {
  serverId: string;
  workspaceId: string;
  topicMainAgentId: string;
  session: WorkspaceEntryReadSession;
  targetQueryClient: QueryClient;
  isAgentDataReady?: boolean;
}): WorkspaceEntryTopicUpperBound {
  const items = [
    ...(input.session.agentStreamTail?.get(input.topicMainAgentId) ?? []),
    ...(input.session.agentStreamHead?.get(input.topicMainAgentId) ?? []),
  ];
  const timelineItemIds = new Set<string>();
  const timelineMaxSeqByEpoch = new Map<string, number>();
  let timelineMaxTimestampMs = 0;

  for (const item of items) {
    timelineItemIds.add(item.id);
    const ts = item.timestamp.getTime();
    if (Number.isFinite(ts) && ts > timelineMaxTimestampMs) {
      timelineMaxTimestampMs = ts;
    }
    const cursor = item.timelineCursor;
    if (cursor && typeof cursor.epoch === "string" && typeof cursor.seq === "number") {
      const prev = timelineMaxSeqByEpoch.get(cursor.epoch);
      if (prev === undefined || cursor.seq > prev) {
        timelineMaxSeqByEpoch.set(cursor.epoch, cursor.seq);
      }
    }
  }

  const timelineKnown =
    items.length > 0 ||
    input.isAgentDataReady === true ||
    input.session.agentAuthoritativeHistoryApplied?.get(input.topicMainAgentId) === true;

  const cachedEntries = input.targetQueryClient.getQueryData<TopicThreadEntry[]>(
    workspaceTopicEntriesQueryKey(input.serverId, input.workspaceId, input.topicMainAgentId),
  );
  const threadEntryIds = new Set<string>();
  let threadEntriesMaxTimestampMs = 0;
  for (const entry of cachedEntries ?? []) {
    threadEntryIds.add(entry.entryId);
    const ts = parseThreadEntryTimestampMs(entry);
    if (ts > threadEntriesMaxTimestampMs) {
      threadEntriesMaxTimestampMs = ts;
    }
  }

  return {
    timelineKnown,
    timelineItemIds,
    timelineMaxSeqByEpoch,
    timelineMaxTimestampMs,
    threadEntriesKnown: cachedEntries !== undefined,
    threadEntryIds,
    threadEntriesMaxTimestampMs,
  };
}

function collectWorkspaceCandidateAgents(
  session: WorkspaceEntryReadSession,
  workspaceId: string,
  activeAgentId?: string,
): Map<string, AttentionAgent> {
  const normalizedTargetWsId = normalizeWorkspaceOpaqueId(workspaceId);
  const candidatesById = new Map<string, AttentionAgent>();
  const maybeAdd = (agent: AttentionAgent | undefined) => {
    if (!agent || agent.archivedAt || agent.background) return;
    if (normalizeWorkspaceOpaqueId(agent.workspaceId) !== normalizedTargetWsId) return;
    candidatesById.set(agent.id, agent);
  };
  for (const agent of session.agents.values()) {
    maybeAdd(agent);
  }
  if (activeAgentId && !candidatesById.has(activeAgentId)) {
    maybeAdd(session.agentDetails?.get(activeAgentId));
  }
  return candidatesById;
}

function resolveWorkspaceTopicMainAgentId(input: {
  useTopicRead: boolean;
  workspace: WorkspaceDescriptor | undefined;
  candidatesById: ReadonlyMap<string, AttentionAgent>;
  serverId: string;
  session: WorkspaceEntryReadSession;
}): string | null {
  if (!input.useTopicRead) return null;
  const declaredMainId = input.workspace?.topic?.mainAgentId;
  if (declaredMainId && input.candidatesById.has(declaredMainId)) {
    return declaredMainId;
  }
  for (const agent of input.candidatesById.values()) {
    if (
      isMainControlAgent(agent) &&
      isRootCandidateInSession(agent, input.serverId, input.session)
    ) {
      return agent.id;
    }
  }
  return null;
}

function collectTopicEntryTargets(input: {
  serverId: string;
  workspaceId: string;
  workspace: WorkspaceDescriptor | undefined;
  session: WorkspaceEntryReadSession;
  candidatesById: ReadonlyMap<string, AttentionAgent>;
  topicMainAgentId: string;
  targetQueryClient: QueryClient;
  mirroredSources: Set<string>;
  entryUpperBound: WorkspaceEntryTopicUpperBound | null;
}): {
  topicReadSnapshotLoaded: boolean;
  topicTargets: WorkspaceEntryTopicReadTarget[];
} {
  const { serverId, workspaceId, topicMainAgentId, targetQueryClient } = input;
  const readSnapshot = targetQueryClient.getQueryData<WorkspaceTopicReadSnapshot>(
    workspaceTopicReadQueryKey(serverId, workspaceId, topicMainAgentId),
  );
  const topicTargets: WorkspaceEntryTopicReadTarget[] = [];
  if (!readSnapshot) {
    return { topicReadSnapshotLoaded: false, topicTargets };
  }

  const mainAgent = input.candidatesById.get(topicMainAgentId);
  const base: SidebarAttentionItem = {
    kind: "finished",
    serverId,
    workspaceId,
    workspaceKey: `${serverId}:${workspaceId}`,
    agentId: topicMainAgentId,
    title: trimmed(mainAgent?.title),
    workspaceName: trimmed(input.workspace?.title) || trimmed(input.workspace?.name),
    projectName: null,
    timestampMs: 0,
  };
  const projection = projectSidebarTopics(input.session, base, targetQueryClient);
  if (!projection) {
    return { topicReadSnapshotLoaded: true, topicTargets };
  }

  for (const topic of projection.topics) {
    if (topic.redirectedTo) continue;
    const { conclusions, reports } = classifyTopicCardReplies(topic.replies);
    const readableReports = reports.filter(isReadableReport);
    for (const reply of readableReports) {
      recordMirroredReport(input.mirroredSources, base, topic, reply);
    }
    if (!topic.hasUnread || !canNotifyTopicConclusion(topic)) continue;
    const conclusion =
      conclusions.find((reply) => reply.isUnread) ??
      readableReports.find((reply) => reply.isUnread);
    if (!conclusion) continue;
    const watermark = readWatermarkForTopicEntry(
      topic,
      projection.watermark.epoch,
      input.entryUpperBound,
    );
    if (!watermark) continue;
    topicTargets.push({
      key: JSON.stringify(["topic", topicMainAgentId, topic.topicKey]),
      mainAgentId: topicMainAgentId,
      topicKey: topic.topicKey,
      epoch: projection.watermark.epoch,
      seq: watermark.seq,
      timestampMs: watermark.timestampMs,
      fallbackItemIds: watermark.fallbackItemIds,
    });
  }

  return { topicReadSnapshotLoaded: true, topicTargets };
}

function readRealAttentionTimestampIso(agent: AttentionAgent): string | null {
  if (!agent.attentionTimestamp) return null;
  const ms = agent.attentionTimestamp.getTime();
  return Number.isFinite(ms) && ms > 0 ? agent.attentionTimestamp.toISOString() : null;
}

function collectAgentEntryTargets(input: {
  serverId: string;
  workspaceId: string;
  workspace: WorkspaceDescriptor | undefined;
  session: WorkspaceEntryReadSession;
  sessions: Readonly<Record<string, WorkspaceEntryReadSession | undefined>>;
  candidatesById: ReadonlyMap<string, AttentionAgent>;
  excludedAgentId: string | null;
  mirroredSources: ReadonlySet<string>;
}): WorkspaceEntryAgentReadTarget[] {
  const { serverId, workspaceId, session, sessions } = input;
  const workspaceName = trimmed(input.workspace?.title) || trimmed(input.workspace?.name);
  const agentTargets: WorkspaceEntryAgentReadTarget[] = [];
  let childrenByParent: ReadonlyMap<string, ScopedChildEntry[]> | null = null;

  for (const agent of input.candidatesById.values()) {
    if (agent.id === input.excludedAgentId || !isSettledFinished(agent, session)) continue;
    const eligible =
      isRootCandidateInSession(agent, serverId, session) ||
      isFinishedChildInWorkspace(agent, serverId, session);
    if (!eligible) continue;

    const timestampMs = (agent.attentionTimestamp ?? agent.updatedAt).getTime();
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) continue;
    childrenByParent ??= indexChildrenAcrossHosts(sessions);
    if (isDispatchInProgress({ rootServerId: serverId, root: agent, childrenByParent })) continue;

    const item: SidebarAttentionItem = {
      kind: "finished",
      serverId,
      workspaceId,
      workspaceKey: `${serverId}:${workspaceId}`,
      agentId: agent.id,
      title: trimmed(agent.title),
      workspaceName,
      projectName: null,
      timestampMs,
    };
    if (!isStandaloneConclusion(item, sessions, input.mirroredSources)) continue;
    agentTargets.push({
      key: JSON.stringify(["agent", agent.id]),
      agentId: agent.id,
      attentionTimestampMs: timestampMs,
      attentionTimestampIso: readRealAttentionTimestampIso(agent),
      isMainControl: isMainControlAgent(agent),
    });
  }

  return agentTargets;
}

export function captureWorkspaceEntryReadSnapshot(input: {
  serverId: string;
  workspaceId: string;
  sessions?: Readonly<Record<string, WorkspaceEntryReadSession | undefined>>;
  queryClient?: QueryClient;
  activeAgentId?: string;
  isAgentDataReady?: boolean;
}): WorkspaceEntryReadSnapshot {
  const { serverId, workspaceId } = input;
  const sessions = input.sessions ?? useSessionStore.getState().sessions;
  const targetQueryClient = input.queryClient ?? queryClient;
  const session = sessions[serverId];
  if (!session) {
    return {
      serverId,
      workspaceId,
      workspaceHasTopic: false,
      topicMainAgentId: null,
      topicReadSnapshotLoaded: true,
      entryUpperBound: null,
      topicTargets: [],
      agentTargets: [],
    };
  }

  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  const workspaceHasTopic = Boolean(workspace?.topic);
  const useTopicReadEntries =
    workspaceHasTopic && hostSupportsFeature(session.serverInfo, TOPIC_READ_ENTRIES_FEATURE);
  if (useTopicReadEntries) {
    // Entry-backed Main Control workspaces require explicit per-entry or mark-all read actions.
    // Focusing the workspace in the sidebar must never auto-clear remaining unread entries.
    return {
      serverId,
      workspaceId,
      workspaceHasTopic: true,
      topicMainAgentId: workspace?.topic?.mainAgentId ?? null,
      topicReadSnapshotLoaded: true,
      entryUpperBound: null,
      topicTargets: [],
      agentTargets: [],
    };
  }
  const useTopicRead =
    workspaceHasTopic && hostSupportsFeature(session.serverInfo, "workspaceTopicReadState");
  const candidatesById = collectWorkspaceCandidateAgents(session, workspaceId, input.activeAgentId);
  const topicMainAgentId = resolveWorkspaceTopicMainAgentId({
    useTopicRead,
    workspace,
    candidatesById,
    serverId,
    session,
  });
  const entryUpperBound =
    useTopicRead && topicMainAgentId
      ? captureWorkspaceEntryTopicUpperBound({
          serverId,
          workspaceId,
          topicMainAgentId,
          session,
          targetQueryClient,
          isAgentDataReady: input.isAgentDataReady,
        })
      : null;

  const mirroredSources = new Set<string>();
  const topicResult =
    useTopicRead && topicMainAgentId
      ? collectTopicEntryTargets({
          serverId,
          workspaceId,
          workspace,
          session,
          candidatesById,
          topicMainAgentId,
          targetQueryClient,
          mirroredSources,
          entryUpperBound,
        })
      : { topicReadSnapshotLoaded: true, topicTargets: [] };

  const agentTargets = collectAgentEntryTargets({
    serverId,
    workspaceId,
    workspace,
    session,
    sessions,
    candidatesById,
    excludedAgentId: useTopicRead ? topicMainAgentId : null,
    mirroredSources,
  });

  return {
    serverId,
    workspaceId,
    workspaceHasTopic,
    topicMainAgentId,
    topicReadSnapshotLoaded: topicResult.topicReadSnapshotLoaded,
    entryUpperBound,
    topicTargets: topicResult.topicTargets,
    agentTargets,
  };
}

/**
 * Hydrates topic targets once a cold topic-read snapshot arrives, strictly bounded by the
 * upper bound frozen at workspace entry so arrivals during loading are never swallowed.
 */
export function hydrateWorkspaceEntryReadSnapshot(
  existing: WorkspaceEntryReadSnapshot,
  input: {
    sessions?: Readonly<Record<string, WorkspaceEntryReadSession | undefined>>;
    queryClient?: QueryClient;
    activeAgentId?: string;
  } = {},
): WorkspaceEntryReadSnapshot {
  const { serverId, workspaceId } = existing;
  if (!existing.workspaceHasTopic || !existing.topicMainAgentId) {
    return { ...existing, topicReadSnapshotLoaded: true };
  }
  const sessions = input.sessions ?? useSessionStore.getState().sessions;
  const targetQueryClient = input.queryClient ?? queryClient;
  const session = sessions[serverId];
  if (!session) {
    return { ...existing, topicReadSnapshotLoaded: true, topicTargets: [] };
  }
  if (hostSupportsFeature(session.serverInfo, TOPIC_READ_ENTRIES_FEATURE)) {
    return { ...existing, topicReadSnapshotLoaded: true, topicTargets: [] };
  }
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  const candidatesById = collectWorkspaceCandidateAgents(session, workspaceId, input.activeAgentId);
  const mirroredSources = new Set<string>();
  const topicResult = collectTopicEntryTargets({
    serverId,
    workspaceId,
    workspace,
    session,
    candidatesById,
    topicMainAgentId: existing.topicMainAgentId,
    targetQueryClient,
    mirroredSources,
    entryUpperBound: existing.entryUpperBound,
  });
  return {
    ...existing,
    topicReadSnapshotLoaded: topicResult.topicReadSnapshotLoaded,
    topicTargets: topicResult.topicTargets,
  };
}

export interface ClearWorkspaceEntryReadResult {
  clearedKeys: string[];
  failedKeys: string[];
  skippedKeys: string[];
}

export async function clearWorkspaceEntryReadSnapshot(input: {
  snapshot: WorkspaceEntryReadSnapshot;
  queryClient?: QueryClient;
  alreadyClearedKeys?: ReadonlySet<string>;
  getSessions?: () => Readonly<Record<string, WorkspaceEntryReadSession | undefined>>;
  getOnlineClient?: (serverId: string) => WorkspaceEntryReadClient | null;
}): Promise<ClearWorkspaceEntryReadResult> {
  const { snapshot, alreadyClearedKeys } = input;
  const targetQueryClient = input.queryClient ?? queryClient;
  const getSessions = input.getSessions ?? (() => useSessionStore.getState().sessions);
  const getOnlineClient =
    input.getOnlineClient ??
    ((serverId: string) => {
      const runtimeSnapshot = getHostRuntimeStore().getSnapshot(serverId);
      return runtimeSnapshot?.connectionStatus === "online" ? runtimeSnapshot.client : null;
    });

  const clearedKeys: string[] = [];
  const failedKeys: string[] = [];
  const skippedKeys: string[] = [];

  const topicTasks = snapshot.topicTargets
    .filter((target) => !alreadyClearedKeys?.has(target.key))
    .map(async (target) => {
      const client = getOnlineClient(snapshot.serverId);
      if (!client) {
        failedKeys.push(target.key);
        return;
      }
      try {
        const response = await client.markWorkspaceTopicRead({
          workspaceId: snapshot.workspaceId,
          mainAgentId: target.mainAgentId,
          topicKey: target.topicKey,
          mode: "read",
          ...(target.epoch !== undefined ? { epoch: target.epoch } : {}),
          ...(target.seq !== null ? { seq: target.seq } : {}),
          ...(target.timestampMs > 0 ? { timestampMs: target.timestampMs } : {}),
        });
        if (response.error || !response.snapshot) {
          failedKeys.push(target.key);
          return;
        }
        applyTopicReadSnapshotToCache(targetQueryClient, snapshot.serverId, response.snapshot);
        clearedKeys.push(target.key);
      } catch {
        failedKeys.push(target.key);
      }
    });

  const agentTasks = snapshot.agentTargets
    .filter((target) => !alreadyClearedKeys?.has(target.key))
    .map(async (target) => {
      const sessions = getSessions();
      const session = sessions[snapshot.serverId];
      const agent =
        session?.agents.get(target.agentId) ?? session?.agentDetails?.get(target.agentId);
      if (!session || !agent || !isSettledFinished(agent, session)) {
        skippedKeys.push(target.key);
        return;
      }
      const currentTimestampIso = readRealAttentionTimestampIso(agent);
      if (
        !hostSupportsFeature(session.serverInfo, "teamConclusionAttention") ||
        !target.attentionTimestampIso ||
        currentTimestampIso !== target.attentionTimestampIso
      ) {
        // Guarded automatic entry clear requires server support and a matching real ISO timestamp.
        // Never fall back to unconditional clearing or optimistic mutation on legacy hosts.
        skippedKeys.push(target.key);
        return;
      }
      const client = getOnlineClient(snapshot.serverId);
      if (!client) {
        failedKeys.push(target.key);
        return;
      }
      try {
        await client.clearAgentAttention(target.agentId, {
          workspaceId: snapshot.workspaceId,
          attentionTimestamp: target.attentionTimestampIso,
        });
        clearedKeys.push(target.key);
      } catch {
        failedKeys.push(target.key);
      }
    });

  await Promise.allSettled([...topicTasks, ...agentTasks]);
  return { clearedKeys, failedKeys, skippedKeys };
}

function shouldSkipSidebarAgentClear(
  session: SessionState,
  workspaceId: string,
  agent: AttentionAgent,
): boolean {
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  return Boolean(
    workspace?.topic &&
    (hostSupportsFeature(session.serverInfo, TOPIC_READ_ENTRIES_FEATURE) ||
      (isMainControlAgent(agent) &&
        hostSupportsFeature(session.serverInfo, "workspaceTopicReadState"))),
  );
}

/** Use the watermarks captured when the eligible sidebar rows were rendered. */
export async function clearSidebarAttention(items: readonly SidebarAttentionItem[]): Promise<void> {
  const runtime = getHostRuntimeStore();
  const sessions = useSessionStore.getState().sessions;
  const distinct = new Map(items.map((item) => [sidebarAttentionKey(item), item]));
  await Promise.allSettled(
    [...distinct.values()].filter(canMarkSidebarAttentionRead).map(async (item) => {
      const { serverId, workspaceId, agentId, topic } = item;
      if (topic?.entryId) {
        await markWorkspaceTopicReadEntryOnHost({
          queryClient,
          serverId,
          workspaceId,
          mainAgentId: agentId,
          entryId: topic.entryId,
          topicKey: topic.topicKey,
          epoch: topic.epoch,
        });
        return;
      }
      if (topic?.markRead) {
        await markTopicReadOnHost({
          queryClient,
          serverId,
          workspaceId,
          mainAgentId: agentId,
          topicKey: topic.topicKey,
          mode: "read",
          epoch: topic.epoch,
          seq: topic.markRead.seq ?? undefined,
          timestampMs: topic.markRead.timestampMs || undefined,
          fallbackItemIds: topic.markRead.fallbackItemIds,
        });
        return;
      }
      const session = sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails?.get(agentId);
      if (!session || !agent || !isSettledFinished(agent, session)) return;
      if ((agent.attentionTimestamp ?? agent.updatedAt).getTime() !== item.timestampMs) return;
      if (shouldSkipSidebarAgentClear(session, workspaceId, agent)) return;
      const client = runtime.getSnapshot(serverId)?.client;
      if (client) await client.clearAgentAttention(agentId);
    }),
  );
}

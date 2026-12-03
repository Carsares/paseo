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
import { markTopicReadOnHost, workspaceTopicReadQueryKey } from "@/topic-read/queries";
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
    preview?: string;
    epoch: string | null;
    markRead: SeenTopicWatermark | null;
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
function isWorkspaceMainControlAgent(
  agent: AttentionAgent,
  session: SidebarAttentionSession,
): boolean {
  if (isMainControlAgent(agent)) return true;
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId: agent.workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  return workspace?.topic?.mainAgentId === agent.id;
}

export function selectSidebarUnreadConclusions(
  sessions: Readonly<Record<string, SidebarAttentionSession | undefined>>,
  options: SidebarUnreadConclusionsOptions = {},
): SidebarAttentionItem[] {
  const topicRows = new Map<string, SidebarAttentionItem>();
  const finishedRows: SidebarAttentionItem[] = [];
  const mirroredSources = new Set<string>();
  let childrenByParent: ReadonlyMap<string, ScopedChildEntry[]> | null = null;

  for (const [serverId, session] of Object.entries(sessions)) {
    if (!session) continue;
    const supportsTopicReadState = hostSupportsFeature(
      session.serverInfo,
      "workspaceTopicReadState",
    );

    for (const agent of session.agents.values()) {
      if (agent.archivedAt || agent.background) continue;
      const finished = isSettledFinished(agent, session);
      const isTopicMainAgent = isWorkspaceMainControlAgent(agent, session);
      if (!finished && !(isTopicMainAgent && supportsTopicReadState)) continue;
      if (
        !isRootCandidateInSession(agent, serverId, session) &&
        !(finished && isFinishedChildInWorkspace(agent, serverId, session))
      ) {
        continue;
      }

      const base = createAttentionRow(serverId, session, agent, options);
      if (!base) continue;
      if (isTopicMainAgent) {
        if (!supportsTopicReadState) continue;
        const projected = projectSidebarConclusions(session, base, mirroredSources);
        if (projected) retainNewestTopicRows(topicRows, projected);
        continue;
      }
      if (!finished) continue;
      childrenByParent ??= indexChildrenAcrossHosts(sessions);
      if (isDispatchInProgress({ rootServerId: serverId, root: agent, childrenByParent })) continue;
      finishedRows.push(base);
    }
  }

  const standalone = finishedRows.filter((item) =>
    isStandaloneConclusion(item, sessions, mirroredSources),
  );
  return [...topicRows.values(), ...standalone].sort(compareAttentionItems);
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
  if (
    !workspace ||
    workspace.archivingAt ||
    isWorkspaceDeferred(workspace) ||
    (workspace.background && !options.showBackground) ||
    !hasActiveProjectForWorkspace(session, workspace)
  ) {
    return null;
  }

  const compositeKey = `${serverId}:${workspace.id}`;
  if (options.visibleWorkspaceKeys && !options.visibleWorkspaceKeys.has(compositeKey)) {
    return null;
  }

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

function equalTopicTargets(
  left: SidebarAttentionItem["topic"],
  right: SidebarAttentionItem["topic"],
) {
  return (
    left === right ||
    Boolean(
      left &&
      right &&
      left.topicKey === right.topicKey &&
      left.taskId === right.taskId &&
      left.rootMessageId === right.rootMessageId &&
      left.itemId === right.itemId &&
      left.preview === right.preview &&
      left.epoch === right.epoch &&
      left.markRead?.seq === right.markRead?.seq &&
      left.markRead?.timestampMs === right.markRead?.timestampMs,
    )
  );
}

export function sidebarAttentionKey(item: SidebarAttentionItem): string {
  return JSON.stringify([item.serverId, item.workspaceId, item.agentId, item.topic?.topicKey]);
}

function projectSidebarConclusions(
  session: SidebarAttentionSession,
  base: SidebarAttentionItem,
  mirroredSources: Set<string>,
) {
  const projection = projectSidebarTopics(session, base);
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

function projectSidebarTopics(session: SidebarAttentionSession, item: SidebarAttentionItem) {
  const { serverId, workspaceId, agentId } = item;
  const readSnapshot = queryClient.getQueryData<WorkspaceTopicReadSnapshot>(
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
    tasks: queryClient.getQueryData<WorkspaceTaskSummary[]>(
      workspaceTasksQueryKey(
        serverId,
        workspaceId,
        source?.clientGeneration,
        source?.connectionEpoch,
      ),
    ),
    threadEntries: queryClient.getQueryData<TopicThreadEntry[]>(
      workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId),
    ),
    topicAnchors: queryClient.getQueryData<TopicAnchorSummary[]>(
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

export function canMarkSidebarAttentionRead(item: SidebarAttentionItem): boolean {
  return (
    item.kind === "finished" &&
    isConfirmedUnreadConclusion(item) &&
    (!item.topic || !!item.topic.markRead)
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
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      if (!session || !agent || !isSettledFinished(agent, session)) return;
      if ((agent.attentionTimestamp ?? agent.updatedAt).getTime() !== item.timestampMs) return;
      if (
        isMainControlAgent(agent) &&
        hostSupportsFeature(session.serverInfo, "workspaceTopicReadState")
      )
        return;
      const client = runtime.getSnapshot(serverId)?.client;
      if (client) await client.clearAgentAttention(agentId);
    }),
  );
}

import {
  getParentAddressFromLabels,
  isMainControlAgent,
  isResidentAgent,
} from "@getpaseo/protocol/agent-labels";
import type {
  TopicAnchorSummary,
  TopicThreadEntry,
  WorkspaceTaskSummary,
  WorkspaceTopicReadSnapshot,
} from "@getpaseo/protocol/messages";
import { classifyTopicCardReplies, projectTopicUnits } from "@/agent-stream/topic-card/model";
import { hasActiveMessageSubmission } from "@/composer/submission/model";
import { workspaceTasksQueryPrefix } from "@/composer/workspace-task-ledger/query";
import { queryClient } from "@/data/query-client";
import { hostSupportsFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import {
  useSessionStore,
  type Agent,
  type SessionState,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { readWatermarkForConclusion } from "@/topic-read/attention";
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
  serverInfo?: SessionState["serverInfo"];
  agentStreamTail?: SessionState["agentStreamTail"];
  agentStreamHead?: SessionState["agentStreamHead"];
  clientGeneration?: SessionState["clientGeneration"];
  queuedMessages?: SessionState["queuedMessages"];
  initializingAgents?: SessionState["initializingAgents"];
  messageSubmissions?: SessionState["messageSubmissions"];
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
      if (agent.archivedAt) continue;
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
  if (
    agent.status !== "idle" ||
    isMainControlAgent(agent) ||
    isResidentAgent(agent) ||
    hasUnfinishedChildInput(agent, session)
  ) {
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

function hasUnfinishedChildInput(agent: AttentionAgent, session: SidebarAttentionSession): boolean {
  return (
    agent.turn?.phase === "open" ||
    agent.turn?.cancellationRequestId != null ||
    (agent.pendingPermissions?.length ?? 0) > 0 ||
    session.initializingAgents?.get(agent.id) === true ||
    (session.queuedMessages?.get(agent.id)?.length ?? 0) > 0 ||
    hasActiveMessageSubmission(session.messageSubmissions?.get(agent.id))
  );
}

/**
 * Finished workspace conversations and their settled subagents across every host.
 * Newest first.
 */
export function selectSidebarUnreadConclusions(
  sessions: Readonly<Record<string, SidebarAttentionSession | undefined>>,
): SidebarAttentionItem[] {
  const items: SidebarAttentionItem[] = [];
  let childrenByParent: ReadonlyMap<string, ScopedChildEntry[]> | null = null;

  for (const [serverId, session] of Object.entries(sessions)) {
    if (!session) continue;

    for (const agent of session.agents.values()) {
      if (agent.archivedAt || agent.background) continue;
      const finished = agent.requiresAttention === true && agent.attentionReason === "finished";
      const topicMain =
        isMainControlAgent(agent) &&
        hostSupportsFeature(session.serverInfo, "workspaceTopicReadState");
      if (!finished && !topicMain) continue;
      if (
        !isRootCandidateInSession(agent, serverId, session) &&
        !(finished && isFinishedChildInWorkspace(agent, serverId, session))
      ) {
        continue;
      }

      const base = createAttentionRow(serverId, session, agent);
      if (!base) continue;
      const projected = topicMain ? projectSidebarConclusions(session, base) : null;
      if (projected) {
        items.push(...projected);
        continue;
      }
      if (!finished) continue;
      childrenByParent ??= indexChildrenAcrossHosts(sessions);
      if (isDispatchInProgress({ rootServerId: serverId, root: agent, childrenByParent })) continue;
      items.push(topicMain ? { ...base, navigationOnly: true } : base);
    }
  }

  return items.sort(compareAttentionItems);
}

function createAttentionRow(
  serverId: string,
  session: SidebarAttentionSession,
  agent: AttentionAgent,
): SidebarAttentionItem | null {
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId: agent.workspaceId,
  });
  const workspace = workspaceKey === null ? undefined : session.workspaces.get(workspaceKey);
  if (!workspace || workspace.archivingAt || workspace.background) return null;

  const workspaceName = trimmed(workspace.title) || trimmed(workspace.name);
  return {
    kind: "finished",
    serverId,
    workspaceId: workspace.id,
    workspaceKey: `${serverId}:${workspace.id}`,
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

function projectSidebarConclusions(session: SidebarAttentionSession, base: SidebarAttentionItem) {
  const projection = projectSidebarTopics(session, base);
  if (!projection || projection.topics.length === 0) return null;
  const rows: SidebarAttentionItem[] = [];
  for (const topic of projection.topics) {
    if (topic.redirectedTo || !topic.hasUnread) continue;
    const { conclusions, reports } = classifyTopicCardReplies(topic.replies);
    const conclusion =
      conclusions.find((reply) => reply.isUnread) ?? reports.find((reply) => reply.isUnread);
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
  return rows.length > 0 || projection.watermark.maxTimestampMs >= base.timestampMs ? rows : null;
}

function projectSidebarTopics(session: SidebarAttentionSession, item: SidebarAttentionItem) {
  const { serverId, workspaceId, agentId } = item;
  const readSnapshot = queryClient.getQueryData<WorkspaceTopicReadSnapshot>(
    workspaceTopicReadQueryKey(serverId, workspaceId, agentId),
  );
  if (!readSnapshot) return null;
  return projectTopicUnits({
    items: [
      ...(session.agentStreamTail?.get(agentId) ?? []),
      ...(session.agentStreamHead?.get(agentId) ?? []),
    ],
    tasks: queryClient.getQueryData<WorkspaceTaskSummary[]>([
      ...workspaceTasksQueryPrefix(serverId, workspaceId),
      session.clientGeneration,
    ]),
    threadEntries: queryClient.getQueryData<TopicThreadEntry[]>(
      workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId),
    ),
    topicAnchors: queryClient.getQueryData<TopicAnchorSummary[]>(
      workspaceTopicAnchorsQueryKey(serverId, workspaceId, agentId),
    ),
    readSnapshot,
    localServerId: serverId,
  });
}

export function canMarkSidebarAttentionRead(item: SidebarAttentionItem): boolean {
  return item.kind === "finished" && !item.navigationOnly && (!item.topic || !!item.topic.markRead);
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
      if (
        agent &&
        isMainControlAgent(agent) &&
        hostSupportsFeature(session?.serverInfo, "workspaceTopicReadState")
      )
        return;
      const client = runtime.getSnapshot(serverId)?.client;
      if (client) await client.clearAgentAttention(agentId);
    }),
  );
}

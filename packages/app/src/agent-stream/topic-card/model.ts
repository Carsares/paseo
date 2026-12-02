import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import type { MessageImageAttachment } from "@getpaseo/protocol/agent-types";
import type {
  PendingSubagentInboxItem,
  TopicAnchorSummary,
  TopicDelegationSummary,
  TopicMessageAttribution,
  TopicMessageAttributionMode,
  TopicThreadEntry,
  WorkspaceDurableItem,
  WorkspaceTaskFileConflict,
  WorkspaceTaskSummary,
  WorkspaceTodoItem,
  WorkspaceTopicReadSnapshot,
} from "@getpaseo/protocol/messages";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import { getPaseoToolLeafName } from "@getpaseo/protocol/tool-name-normalization";
import type { PendingPermission } from "@/types/shared";
import type { TurnLiveness } from "@/timeline/turn-liveness";
import { isTopicInboxItemRead, type TopicInboxReadScope } from "@/stores/topic-inbox-read-store";
import {
  getTaskDecisionRequestId,
  matchesMigratedLegacyTaskQuestion,
} from "@/workspace-blockers/model";
import {
  type AssistantMessageItem,
  type StreamItem,
  type ThoughtItem,
  type ToolCallItem,
  type UserMessageItem,
  type UserMessageImageAttachment,
} from "@/types/stream";
import { isTurnTrigger, startsNewTurn } from "../turn-membership";
import {
  getAgentMessage,
  getAgentSourcePresentation,
  resolveAgentSourceStatus,
  type AgentSourceStatus,
} from "../agent-interactions";

export type TopicLifecycleStatus =
  | "dispatching"
  | "aggregating"
  | "unread"
  | "blocked"
  | "interrupted"
  | "error"
  | "completed"
  | "awaitingReport"
  | "replied";

export interface TopicAgentRuntime {
  title: string | null;
  status: AgentLifecycleStatus;
  turn: TurnLiveness;
  timeline?: readonly StreamItem[];
}

interface TopicDelegation {
  agentId: string;
  serverId: string;
  messageId: string;
  rootMessageId: string;
  taskId?: string;
}

interface ObservedDelegation extends TopicDelegation {
  runtime?: TopicAgentRuntime;
  turnId?: string;
  explicitReportIds: ReadonlySet<string>;
  persisted?: TopicDelegationSummary;
}

export type TopicProcessStep =
  | {
      kind: "tool_call";
      id: string;
      toolName: string;
      status: string;
      timestampMs: number;
      item: ToolCallItem;
    }
  | {
      kind: "thought";
      id: string;
      text: string;
      status: ThoughtItem["status"];
      timestampMs: number;
      item: ThoughtItem;
    };

export type TopicReplyItem =
  | {
      kind: "subagent_report";
      id: string;
      senderId: string;
      senderServerId?: string;
      senderTitle: string;
      reportMessageId?: string;
      reportSummary?: AgentMessage["reportSummary"];
      status: AgentSourceStatus;
      text: string;
      taskId?: string;
      rootMessageId?: string;
      epoch: string | null;
      /** Main timeline sequence number (null when unavailable). */
      seq: number | null;
      timestampMs: number;
      isUnread: boolean;
    }
  | TopicMainReply
  | {
      kind: "thread_entry";
      id: string;
      entry: TopicThreadEntry;
      images?: readonly UserMessageImageAttachment[];
      /** Separate topic-thread sequence domain; never compared against main timeline seq. */
      threadSeq: number;
      /** Always null for thread entries so main timeline watermarks stay unpolluted. */
      seq: null;
      timestampMs: number;
      isUnread: boolean;
    }
  | {
      kind: "attributed_user_message";
      id: string;
      sourceMessageId: string;
      mode: TopicMessageAttributionMode;
      attributedFromTopicKey?: string;
      text: string;
      images?: readonly UserMessageImageAttachment[];
      epoch: string | null;
      /** Main timeline sequence number (null when unavailable). */
      seq: number | null;
      timestampMs: number;
      isUnread: boolean;
      item: UserMessageItem;
    };

type TopicMainReply = (
  | { kind: "main_conclusion" }
  | { kind: "main_progress"; dispatched: boolean }
) & {
  id: string;
  messageId?: string;
  text: string;
  epoch: string | null;
  /** Main timeline sequence number (null when unavailable). */
  seq: number | null;
  timestampMs: number;
  isUnread: boolean;
  item: AssistantMessageItem;
  cardTurnKey?: string;
};

function topicReplyTurnKey(reply: TopicMainReply) {
  return reply.item.turnId ?? reply.cardTurnKey ?? reply.id;
}

export function classifyTopicCardReplies(
  replies: readonly TopicReplyItem[],
  streamingId?: string,
  suppressedTurnId?: string,
  control?: TopicControlView,
  serverId?: string,
  controlEnabled = Boolean(control),
) {
  const latestByTurn = new Map<string, TopicMainReply>();
  for (const reply of replies) {
    if (reply.kind === "main_conclusion" || reply.kind === "main_progress") {
      latestByTurn.set(topicReplyTurnKey(reply), reply);
    }
  }
  const currentTurn = replies.findLast(
    (reply) => reply.kind === "main_conclusion" || reply.kind === "main_progress",
  );
  const conclusions: Extract<TopicMainReply, { kind: "main_conclusion" }>[] = [];
  const reports: TopicReplyItem[] = [];
  const activity: TopicReplyItem[] = [];
  const reportSection = controlEnabled ? activity : reports;
  const requiredReports =
    controlEnabled && control
      ? matchRequiredReportReplies(replies, control, serverId)
      : new Map<string, RequiredReportReply>();
  const requiredReportReplyIds = new Set(
    [...requiredReports.values()].flatMap(({ replyIds }) => replyIds),
  );
  for (const reply of replies) {
    if (
      reply.kind === "main_conclusion" &&
      latestByTurn.get(topicReplyTurnKey(reply)) === reply &&
      reply.item.id !== streamingId &&
      (!suppressedTurnId || reply.item.turnId !== suppressedTurnId) &&
      !reply.item.turnCanceled &&
      reply.text.trim()
    ) {
      conclusions.push(reply);
    } else if (!requiredReportReplyIds.has(reply.id)) {
      (isReportReply(reply) ? reportSection : activity).push(reply);
    }
  }
  return { conclusions, reports, activity, currentTurn, requiredReports };
}

type ReportReply = Extract<TopicReplyItem, { kind: "subagent_report" | "thread_entry" }>;

function isReportReply(reply: TopicReplyItem): reply is ReportReply {
  return (
    reply.kind === "subagent_report" ||
    (reply.kind === "thread_entry" && reply.entry.origin === "subagent_report")
  );
}

export interface RequiredReportReply {
  reply: ReportReply;
  replyIds: string[];
  sourceKey: string;
}

function matchRequiredReportReplies(
  replies: readonly TopicReplyItem[],
  control: TopicControlView,
  serverId?: string,
): Map<string, RequiredReportReply> {
  const delegationBySource = new Map<string, string | null>();
  for (const { delegationId, recipient, sourceMessageId, state } of control.reportCoverage
    .reports) {
    if (state !== "received" || !recipient) continue;
    const { targetServerId, targetAgentId } = recipient;
    const id = localReportId(sourceMessageId, targetServerId, targetAgentId);
    if (!id) continue;
    const key = reportSourceKey(targetServerId, targetAgentId, id);
    delegationBySource.set(key, delegationBySource.has(key) ? null : delegationId);
  }

  const matches = new Map<string, RequiredReportReply>();
  for (const reply of replies) {
    if (!isReportReply(reply)) continue;
    const sourceKey = rawReportSourceKey(reply, control.scope, serverId);
    const delegationId = sourceKey && delegationBySource.get(sourceKey);
    if (!delegationId || !reportReplyText(reply).trim()) continue;
    const existing = matches.get(delegationId);
    if (existing) {
      existing.replyIds.push(reply.id);
      if (reply.kind === "thread_entry") existing.reply = reply;
    } else {
      matches.set(delegationId, { reply, replyIds: [reply.id], sourceKey });
    }
  }
  return matches;
}

function reportReplyText(reply: ReportReply) {
  return reply.kind === "thread_entry" ? reply.entry.text : reply.text;
}

function reportSourceKey(serverId: string, agentId: string, messageId: string) {
  return JSON.stringify([serverId, agentId, messageId]);
}

function rawReportSourceKey(
  reply: Extract<TopicReplyItem, { kind: "subagent_report" | "thread_entry" }>,
  scope: TopicControlView["scope"],
  serverId?: string,
) {
  if (reply.kind === "subagent_report") {
    const host = reply.senderServerId ?? serverId;
    if (
      host &&
      reply.reportMessageId &&
      (!reply.taskId || reply.taskId === scope.taskId) &&
      (!reply.rootMessageId || reply.rootMessageId === scope.rootMessageId)
    )
      return reportSourceKey(host, reply.senderId, reply.reportMessageId);
    return;
  }
  const entry = reply.entry;
  if (
    entry.workspaceId !== scope.workspaceId ||
    entry.mainAgentId !== scope.mainAgentId ||
    (entry.taskId && entry.taskId !== scope.taskId) ||
    (entry.rootMessageId && entry.rootMessageId !== scope.rootMessageId) ||
    (entry.topicKey !== scope.topicKey &&
      !(scope.rootMessageId && entry.topicKey === `msg:${scope.rootMessageId}`))
  )
    return;
  // Thread entries do not otherwise carry the source host. Explicit reports encode it in the ID.
  const address = explicitReportAddress(entry.sourceMessageId);
  if (address && address[1] === entry.authorAgentId) return reportSourceKey(...address);
}

export interface TopicRetryCandidate {
  text: string;
  entryId: string;
}

export interface TopicUnmatchedRef {
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
}

export type TopicBlockingPrompt =
  | {
      kind: "durable_item";
      item: WorkspaceDurableItem;
      /**
       * True only when the item is a non-authorization item with an exact task binding for this
       * topic card so `workspace.topic.decide.*` will accept it. Legacy items without exact task
       * binding use the durable-item decision RPC directly.
       */
      canDecideInTopic: boolean;
    }
  | {
      kind: "task_blocking_question";
      taskId: string;
      question: string;
      blockingQuestionGeneration?: string;
      options: string[];
    };

export function hasExactDurableItemTaskBinding(
  item: WorkspaceDurableItem,
  topicTaskId: string | undefined,
): boolean {
  if (!topicTaskId) return false;
  return item.taskId === topicTaskId || item.topicKey === `task:${topicTaskId}`;
}

type TaskDecisionIdentity = Pick<WorkspaceTaskSummary, "taskId" | "createdAt" | "decisionRef"> &
  Partial<Pick<WorkspaceTaskSummary, "status" | "blockingQuestion" | "blockingQuestionGeneration">>;

function isMigratedCurrentLegacyQuestion(
  item: WorkspaceDurableItem,
  task: TaskDecisionIdentity,
): boolean {
  return (
    matchesMigratedLegacyTaskQuestion(item, task) &&
    Boolean(task.blockingQuestion?.trim()) &&
    (task.status === undefined || !TERMINAL_TASK_STATUSES.has(task.status))
  );
}

export function isNonCurrentTaskDecision(
  item: WorkspaceDurableItem,
  task: TaskDecisionIdentity | null | undefined,
): boolean {
  if (!item.source) return false;
  if (!task) return true;
  if (isMigratedCurrentLegacyQuestion(item, task)) return false;
  return (
    item.taskId !== task.taskId ||
    item.source.taskCreatedAt !== task.createdAt ||
    getTaskDecisionRequestId(task) !== item.requestId
  );
}

export function canDecideDurableItemInTopic(
  item: WorkspaceDurableItem,
  topicTaskId: string | undefined,
  task?: TaskDecisionIdentity | null,
): boolean {
  if (item.kind === "authorization") return false;
  if (!hasExactDurableItemTaskBinding(item, topicTaskId)) return false;
  if (task !== undefined && isNonCurrentTaskDecision(item, task)) return false;
  return true;
}

function findConfirmedTopicAcceptance(topic: TopicUnit, control?: TopicControlView) {
  if (!control || control.acceptance.state !== "awaiting_acceptance") return;
  const { acceptance, scope } = control;
  return topic.linkedDurableItems.find(
    (item) =>
      item.kind === "acceptance" &&
      item.status === "pending" &&
      item.workspaceId === scope.workspaceId &&
      item.requestId === acceptance.decisionItemId &&
      item.revision === acceptance.decisionRevision &&
      item.sourceAgentId === acceptance.delivery.targetAgentId &&
      item.sourceTurnId === acceptance.delivery.turnId,
  );
}

function toTopicDurablePrompt(
  item: WorkspaceDurableItem,
  topic: Pick<TopicUnit, "taskId" | "task">,
): Extract<TopicBlockingPrompt, { kind: "durable_item" }> {
  return {
    kind: "durable_item",
    item,
    canDecideInTopic: canDecideDurableItemInTopic(item, topic.taskId, topic.task),
  };
}

function resolveInitialTopicPrompt(
  topic: TopicUnit,
  controlEnabled: boolean,
  hasLegacyAcceptancePrompt: boolean,
): TopicBlockingPrompt | null {
  const prompt = topic.activeBlockingPrompt;
  if (!prompt || (controlEnabled && hasLegacyAcceptancePrompt)) return null;
  if (prompt.kind !== "durable_item") return prompt;
  if (isNonCurrentTaskDecision(prompt.item, topic.task)) return null;
  return toTopicDurablePrompt(prompt.item, topic);
}

export function selectTopicDecisionPrompts(
  topic: TopicUnit,
  controlEnabled: boolean,
  control?: TopicControlView,
) {
  const prompt = topic.activeBlockingPrompt;
  const currentAcceptance = controlEnabled
    ? findConfirmedTopicAcceptance(topic, control)
    : undefined;
  const hasLegacyAcceptancePrompt =
    prompt?.kind === "durable_item" && prompt.item.kind === "acceptance";
  const preferred = prompt?.kind === "durable_item" ? prompt.item.requestId : undefined;
  const prompts: TopicBlockingPrompt[] = [];
  const initialPrompt = resolveInitialTopicPrompt(topic, controlEnabled, hasLegacyAcceptancePrompt);
  if (initialPrompt) prompts.push(initialPrompt);
  for (const item of topic.linkedDurableItems) {
    if (item.status !== "pending" || item.requestId === preferred) continue;
    if (controlEnabled && item.kind === "acceptance") continue;
    if (isNonCurrentTaskDecision(item, topic.task)) continue;
    prompts.push(toTopicDurablePrompt(item, topic));
  }
  if (currentAcceptance) {
    prompts.push(toTopicDurablePrompt(currentAcceptance, topic));
  }
  const unconfirmedAcceptance =
    controlEnabled &&
    !currentAcceptance &&
    (hasLegacyAcceptancePrompt || control?.acceptance.state === "awaiting_acceptance");
  return { prompts, unconfirmedAcceptance };
}

export interface TopicRedirectTarget {
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
  title: string;
  mode: TopicMessageAttributionMode;
}

export interface TopicUnit {
  topicKey: string;
  taskId?: string;
  rootItemId: string;
  rootMessageId?: string;
  rootPrompt: {
    id: string;
    messageId?: string;
    text: string;
    timestampMs: number;
    seq: number | null;
    epoch: string | null;
    item: UserMessageItem | null;
    imageAttachments?: readonly MessageImageAttachment[];
  };
  task: WorkspaceTaskSummary | null;
  leadAgentId?: string;
  leadServerId?: string;
  leadTitle?: string;
  processSteps: TopicProcessStep[];
  replies: TopicReplyItem[];
  pendingInboxItems: PendingSubagentInboxItem[];
  linkedTodos: WorkspaceTodoItem[];
  linkedDurableItems: WorkspaceDurableItem[];
  linkedPermissions: PendingPermission[];
  fileConflicts: WorkspaceTaskFileConflict[];
  activeBlockingPrompt: TopicBlockingPrompt | null;
  unreadReplyCount: number;
  firstUnreadReplyIndex: number | null;
  isMarkedUnread: boolean;
  hasUnread: boolean;
  /** Highest main-timeline seq inside this topic (never polluted by thread-entry seq). */
  latestSeq: number | null;
  latestTimestampMs: number;
  latestEpoch: string | null;
  lifecycleStatus: TopicLifecycleStatus | null;
  retryCandidate: TopicRetryCandidate | null;
  /** Set on lightweight redirect placeholders when a main-bar prompt was attributed to another topic. */
  redirectedTo?: TopicRedirectTarget;
}

export interface TopicWatermarkSnapshot {
  epoch: string | null;
  /** Highest main-timeline seq across projected topics. */
  maxSeq: number | null;
  /** Highest timestamp (ms) across both main-timeline items and mirrored thread entries. */
  maxTimestampMs: number;
  fallbackItemIds: string[];
}

export interface TopicProjectionResult {
  topics: TopicUnit[];
  totalUnreadTopics: number;
  totalUnreadReplies: number;
  watermark: TopicWatermarkSnapshot;
  unmatchedExplicitRefs: TopicUnmatchedRef[];
}

export interface ProjectTopicUnitsInput {
  items: readonly StreamItem[];
  tasks?: readonly WorkspaceTaskSummary[];
  threadEntries?: readonly TopicThreadEntry[];
  topicAnchors?: readonly TopicAnchorSummary[];
  pendingInboxItems?: readonly PendingSubagentInboxItem[];
  todos?: readonly WorkspaceTodoItem[];
  durableItems?: readonly WorkspaceDurableItem[];
  readSnapshot?: WorkspaceTopicReadSnapshot | null;
  legacyReadScope?: TopicInboxReadScope;
  isTurnActive?: boolean;
  agentRequiresAttention?: boolean;
  fallbackSenderTitle?: string;
  agentTitleById?: ReadonlyMap<string, string>;
  localServerId?: string;
  readAgentRuntime?: (serverId: string, agentId: string) => TopicAgentRuntime | undefined;
}

interface MutableTopicUnit {
  topicKey: string;
  taskId?: string;
  rootItemId: string;
  rootMessageId?: string;
  rootPrompt: TopicUnit["rootPrompt"];
  task: WorkspaceTaskSummary | null;
  leadAgentId?: string;
  leadServerId?: string;
  leadTitle?: string;
  processSteps: TopicProcessStep[];
  replies: TopicReplyItem[];
  mirroredReplySlots?: ProjectedMirroredReply[];
  pendingInboxItems: PendingSubagentInboxItem[];
  linkedTodos: WorkspaceTodoItem[];
  linkedDurableItems: WorkspaceDurableItem[];
  linkedPermissions: PendingPermission[];
  /** Timestamp of the latest canceled main-timeline item belonging to this topic (for taskless turns). */
  latestCanceledTurnTimestampMs: number | null;
  redirectedTargetUnit?: MutableTopicUnit;
  redirectedMode?: TopicMessageAttributionMode;
}

interface AnchorAttributionRecord {
  anchor: TopicAnchorSummary;
  attribution: TopicMessageAttribution;
}

interface ProjectedMirroredReply {
  beforeIndex: number;
  reply: TopicMainReply;
}

interface TopicBuilderState {
  topics: MutableTopicUnit[];
  byTaskId: Map<string, MutableTopicUnit>;
  unitsByRootMessageId: Map<string, MutableTopicUnit[]>;
  byTopicKey: Map<string, MutableTopicUnit>;
  attributedBySourceMessageId: Map<string, AnchorAttributionRecord>;
  attributedFromTopicKeys: Set<string>;
  redirectedToUnit: Map<string, MutableTopicUnit>;
  taskById: Map<string, WorkspaceTaskSummary>;
  tasksByRootMessageId: Map<string, WorkspaceTaskSummary[]>;
  userFollowupBySourceMessageId: Map<string, TopicThreadEntry>;
  mirroredReplyBySourceMessageId: Map<string, TopicThreadEntry>;
  projectedMirroredReplies: Map<string, ProjectedMirroredReply>;
  projectedAgentMessageIds: Set<string>;
  unmatchedUserFollowups: TopicThreadEntry[];
  unmatchedAgentReplies: TopicThreadEntry[];
  consumedFollowupEntryIds: Set<string>;
  followupImages: Map<string, readonly UserMessageImageAttachment[]>;
  sameTimeFollowupByReply: Map<TopicReplyItem, string>;
  pendingDispatches: Map<MutableTopicUnit, Map<string, ObservedDelegation>>;
  settledDispatches: Set<string>;
  consumedReplyEntryIds: Set<string>;
  unmatchedExplicitRefs: TopicUnmatchedRef[];
  activeTopic: MutableTopicUnit | undefined;
  activeMainFollowup: TopicThreadEntry | undefined;
  lastTurn: TopicTurn | undefined;
  fallbackSenderTitle: string;
  agentTitleById?: ReadonlyMap<string, string>;
  localServerId?: string;
  readAgentRuntime?: ProjectTopicUnitsInput["readAgentRuntime"];
  delegations: ObservedDelegation[];
}

const FALLBACK_MIRROR_WINDOW_MS = 120_000;
const TERMINAL_TASK_STATUSES = new Set(["completed", "canceled", "deferred"]);
const MAX_QUICK_REPLY_OPTIONS = 4;
const OPTION_LINE_PATTERN =
  /^(?:(?:[1-9][0-9]?|[A-Da-d])[.)、:：]|[①②③④]|[-*•]|(?:方案|选项|Option)\s*[A-D1-4][.)、:：]?)\s*(.+)$/;

/**
 * Extracts up to 4 concise quick-reply options from numbered, lettered, or bulleted lines inside a
 * task blocking question. Requires at least 2 candidates so ordinary notes are not misread as choices.
 */
export function extractQuickReplyOptions(question: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of question.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = OPTION_LINE_PATTERN.exec(trimmed);
    if (!match) continue;
    const label = (match[1] ?? "").trim();
    if (label.length < 2 || label.length > 72) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(label);
    if (candidates.length >= MAX_QUICK_REPLY_OPTIONS) break;
  }
  return candidates.length >= 2 ? candidates : [];
}

function normalizeDedupeText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function isRealHumanPrompt(item: UserMessageItem): boolean {
  return item.sender === undefined && getAgentSourcePresentation(item) === undefined;
}

function resolveToolCallName(item: ToolCallItem): string {
  return item.payload.source === "agent" ? item.payload.data.name : item.payload.data.toolName;
}

function resolveToolCallStatus(item: ToolCallItem): string {
  return item.payload.source === "agent" ? item.payload.data.status : item.payload.data.status;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readPaseoToolResult(item: StreamItem, tools: readonly string[]) {
  if (item.kind !== "tool_call" || resolveToolCallStatus(item) !== "completed") return;
  const name = resolveToolCallName(item);
  const leaf = getPaseoToolLeafName(name) ?? name.replace(/^paseo_/, "");
  if (!tools.includes(leaf)) return;
  const { payload } = item;
  let output: unknown;
  if (payload.source === "orchestrator") output = payload.data.result;
  else if (payload.data.detail.type === "unknown") output = payload.data.detail.output;
  const result = asRecord(output);
  if (!result || result.isError === true) return;
  const structured = asRecord(result.structuredContent) ?? result;
  if (structured.ok === false) return;
  return asRecord(structured.result) ?? structured;
}

function readTopicDelegation(item: StreamItem): TopicDelegation | undefined {
  const result = readPaseoToolResult(item, ["create_agent", "send_agent_prompt"]);
  if (result?.success === false) return;
  const delegation = asRecord(result?.topicDelegation);
  if (!delegation) return;
  const { agentId, serverId, messageId, rootMessageId } = delegation;
  if (
    typeof agentId !== "string" ||
    !agentId ||
    typeof serverId !== "string" ||
    !serverId ||
    typeof messageId !== "string" ||
    !messageId ||
    typeof rootMessageId !== "string" ||
    !rootMessageId
  )
    return;
  return {
    agentId,
    serverId,
    messageId,
    rootMessageId,
    taskId:
      typeof result?.taskId === "string" ? result.taskId : optionalDelegationTaskId(delegation),
  };
}

function optionalDelegationTaskId(delegation: Record<string, unknown>) {
  return typeof delegation.taskId === "string" ? delegation.taskId : undefined;
}

function projectedAgentMessageId(item: StreamItem): string | undefined {
  const prefix = "paseo-agent-message:";
  if (item.kind !== "tool_call" || item.payload.source !== "agent") return;
  const { callId } = item.payload.data;
  return callId.startsWith(prefix) ? callId.slice(prefix.length) : undefined;
}

export function getTopicProjectionAgentAddresses(
  input: Pick<
    ProjectTopicUnitsInput,
    "items" | "topicAnchors" | "tasks" | "threadEntries" | "pendingInboxItems"
  >,
  localServerId: string,
): { serverId: string; agentId: string }[] {
  const addresses = new Map<string, { serverId: string; agentId: string }>();
  function add(agentId?: string, serverId = localServerId) {
    if (agentId) addresses.set(JSON.stringify([serverId, agentId]), { serverId, agentId });
  }
  for (const task of input.tasks ?? []) {
    add(task.leadAgentId, task.leadServerId);
    for (const participant of task.participants) add(participant.agentId, participant.serverId);
  }
  for (const anchor of input.topicAnchors ?? []) {
    add(anchor.leadAgentId, anchor.leadServerId);
    for (const dispatch of anchor.delegations ?? []) add(dispatch.agentId, dispatch.serverId);
  }
  for (const entry of input.threadEntries ?? []) add(entry.authorAgentId);
  for (const inboxItem of input.pendingInboxItems ?? []) add(inboxItem.agentId, inboxItem.serverId);
  for (const row of input.items) {
    const dispatch = readTopicDelegation(row);
    if (dispatch) add(dispatch.agentId, dispatch.serverId);
    const report = getAgentMessage(row);
    if (report) add(report.sender.id, report.sender.serverId);
    if (row.kind !== "user_message") continue;
    const sender = row.sender ?? getAgentSourcePresentation(row)?.group.sources[0]?.sender;
    if (sender) add(sender.id);
  }
  return [...addresses.values()];
}

function indexDelegations(input: ProjectTopicUnitsInput): ObservedDelegation[] {
  const byAgent = new Map<
    string,
    {
      runtime?: TopicAgentRuntime;
      turns: Map<string, string>;
      reports: Map<string, Set<string>>;
    }
  >();
  const persisted = new Map<string, ObservedDelegation>();
  for (const anchor of input.topicAnchors ?? []) {
    if (!anchor.rootMessageId) continue;
    for (const dispatch of anchor.delegations ?? []) {
      const key = JSON.stringify([dispatch.serverId, dispatch.agentId, dispatch.messageId]);
      const existing = persisted.get(key)?.persisted;
      if (existing && existing.updatedAt >= dispatch.updatedAt) continue;
      persisted.set(key, {
        ...dispatch,
        rootMessageId: anchor.rootMessageId,
        runtime: input.readAgentRuntime?.(dispatch.serverId, dispatch.agentId),
        explicitReportIds: new Set(dispatch.reportIds),
        persisted: dispatch,
      });
    }
  }
  const legacy = input.items.flatMap((item) => {
    const delegation = readTopicDelegation(item);
    if (!delegation) return [];
    if (
      persisted.has(JSON.stringify([delegation.serverId, delegation.agentId, delegation.messageId]))
    )
      return [];
    const address = JSON.stringify([delegation.serverId, delegation.agentId]);
    let evidence = byAgent.get(address);
    if (!evidence) {
      const runtime = input.readAgentRuntime?.(delegation.serverId, delegation.agentId);
      evidence = { runtime, turns: new Map(), reports: new Map() };
      for (const row of runtime?.timeline ?? []) {
        if (!row.turnId) continue;
        const ids =
          row.kind === "user_message"
            ? [row.messageId, row.clientMessageId]
            : [projectedAgentMessageId(row)];
        for (const id of ids) {
          if (id) evidence.turns.set(id, row.turnId);
        }
        const result = readPaseoToolResult(row, ["report_to_parent"]);
        if (result?.success === true && typeof result.messageId === "string") {
          const reports = evidence.reports.get(row.turnId) ?? new Set<string>();
          reports.add(result.messageId);
          evidence.reports.set(row.turnId, reports);
        }
      }
      byAgent.set(address, evidence);
    }
    const turnId = evidence.turns.get(delegation.messageId);
    return [
      {
        ...delegation,
        runtime: evidence.runtime,
        turnId,
        explicitReportIds: (turnId && evidence.reports.get(turnId)) || new Set<string>(),
      },
    ];
  });
  return [...persisted.values(), ...legacy];
}

function sameChild(
  delegation: ObservedDelegation,
  agentId: string,
  serverId: string | undefined,
  localServerId: string | undefined,
): boolean {
  return delegation.agentId === agentId && delegation.serverId === (serverId ?? localServerId);
}

function explicitReportAddress(id: string | undefined): [string, string, string] | undefined {
  if (!id?.startsWith("[")) return;
  try {
    const address: unknown = JSON.parse(id);
    if (
      Array.isArray(address) &&
      address.length === 3 &&
      typeof address[0] === "string" &&
      typeof address[1] === "string" &&
      typeof address[2] === "string" &&
      address[0] &&
      address[1] &&
      address[2]
    )
      return [address[0], address[1], address[2]];
  } catch {
    return undefined;
  }
}

function localReportId(id: string | undefined, serverId?: string, agentId?: string) {
  if (!id?.startsWith("[")) return id;
  const address = explicitReportAddress(id);
  if (address && address[0] === serverId && address[1] === agentId) return address[2];
}

function findDelegationTopic(state: TopicBuilderState, delegation: TopicDelegation) {
  const unit = findMatchingTopic(state, delegation);
  if (unit?.rootMessageId === delegation.rootMessageId) return unit;
}

function parseIsoMs(iso: string | null | undefined, fallback = 0): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isStreamItemTurnCanceled(item: StreamItem): boolean {
  return (
    (item.kind === "user_message" ||
      item.kind === "assistant_message" ||
      item.kind === "thought" ||
      item.kind === "tool_call") &&
    item.turnCanceled === true
  );
}

function markTopicCanceledIfStamped(unit: MutableTopicUnit, item: StreamItem): void {
  if (!isStreamItemTurnCanceled(item)) return;
  const ts = item.timestamp.getTime();
  unit.latestCanceledTurnTimestampMs =
    unit.latestCanceledTurnTimestampMs === null
      ? ts
      : Math.max(unit.latestCanceledTurnTimestampMs, ts);
}

function addUnitToRootIndex(
  state: TopicBuilderState,
  key: string | undefined,
  unit: MutableTopicUnit,
): void {
  if (!key) return;
  const list = state.unitsByRootMessageId.get(key);
  if (!list) {
    state.unitsByRootMessageId.set(key, [unit]);
    return;
  }
  if (!list.includes(unit)) {
    list.push(unit);
  }
}

function findUnboundUnitByRoot(
  state: TopicBuilderState,
  rootId: string | undefined,
): MutableTopicUnit | undefined {
  if (!rootId) return undefined;
  return state.unitsByRootMessageId.get(rootId)?.find((unit) => !unit.taskId);
}

function registerTopic(state: TopicBuilderState, unit: MutableTopicUnit): void {
  state.topics.push(unit);
  state.byTopicKey.set(unit.topicKey, unit);
  if (unit.taskId) state.byTaskId.set(unit.taskId, unit);
  addUnitToRootIndex(state, unit.rootMessageId, unit);
  addUnitToRootIndex(state, unit.rootItemId, unit);
}

function readItemTopicStamp(
  item: StreamItem,
): { topicKey?: string; taskId?: string; rootMessageId?: string } | undefined {
  if (!item.topicKey && !item.taskId && !item.rootMessageId) return undefined;
  return {
    ...(item.topicKey ? { topicKey: item.topicKey } : {}),
    ...(item.taskId ? { taskId: item.taskId } : {}),
    ...(item.rootMessageId ? { rootMessageId: item.rootMessageId } : {}),
  };
}

function recordUnmatchedRef(
  state: TopicBuilderState,
  { topicKey, taskId, rootMessageId }: TopicUnmatchedRef,
): void {
  if (!topicKey && !taskId && !rootMessageId) return;
  const alreadyRecorded = state.unmatchedExplicitRefs.some(
    (existing) =>
      existing.topicKey === topicKey &&
      existing.taskId === taskId &&
      existing.rootMessageId === rootMessageId,
  );
  if (!alreadyRecorded) {
    state.unmatchedExplicitRefs.push({ topicKey, taskId, rootMessageId });
  }
}

function extractHintTaskId(hint: { taskId?: string; topicKey?: string }): string | undefined {
  if (hint.taskId) return hint.taskId;
  return hint.topicKey?.startsWith("task:") ? hint.topicKey.slice(5) : undefined;
}

function extractHintRootId(hint: {
  rootMessageId?: string;
  topicKey?: string;
}): string | undefined {
  if (hint.rootMessageId) return hint.rootMessageId;
  return hint.topicKey?.startsWith("msg:") ? hint.topicKey.slice(4) : undefined;
}

function findUnitByRootFallback(
  state: TopicBuilderState,
  rootId: string | undefined,
): MutableTopicUnit | undefined {
  if (!rootId) return undefined;
  const units = state.unitsByRootMessageId.get(rootId);
  return units?.length === 1 ? units[0] : undefined;
}

/**
 * Matches a topic unit by explicit references (`topicKey`, `taskId`, `rootMessageId`).
 * When an explicit `taskId` (or `task:` topicKey) is supplied, strictly isolates sibling tasks
 * sharing the same `rootMessageId` — only matching that exact task or an unbound `msg:` placeholder.
 */
function findMatchingTopic(
  state: TopicBuilderState,
  hint: { taskId?: string; rootMessageId?: string; topicKey?: string },
): MutableTopicUnit | undefined {
  const explicitTaskId = extractHintTaskId(hint);
  const explicitRootId = extractHintRootId(hint);

  if (explicitTaskId) {
    return (
      state.byTaskId.get(explicitTaskId) ??
      state.byTopicKey.get(`task:${explicitTaskId}`) ??
      findUnboundUnitByRoot(state, explicitRootId) ??
      (explicitRootId ? state.redirectedToUnit.get(explicitRootId) : undefined)
    );
  }
  if (hint.topicKey) {
    const exact = state.byTopicKey.get(hint.topicKey) ?? state.redirectedToUnit.get(hint.topicKey);
    if (exact) return exact;
  }
  return (
    findUnitByRootFallback(state, explicitRootId) ??
    (explicitRootId ? state.redirectedToUnit.get(explicitRootId) : undefined)
  );
}

function entryBelongsToUnit(entry: TopicThreadEntry, unit: MutableTopicUnit): boolean {
  const entryTaskId = extractHintTaskId(entry);
  if (entryTaskId && unit.taskId && entryTaskId !== unit.taskId) return false;
  if (entry.topicKey === unit.topicKey) return true;
  if (entryTaskId && unit.taskId && entryTaskId === unit.taskId) return true;
  if (
    entry.rootMessageId &&
    (entry.rootMessageId === unit.rootMessageId || entry.rootMessageId === unit.rootItemId)
  ) {
    return true;
  }
  if (entry.topicKey.startsWith("msg:")) {
    const rawMsg = entry.topicKey.slice(4);
    if (rawMsg === unit.rootMessageId || rawMsg === unit.rootItemId) return true;
  }
  return false;
}

function bindTaskToTopic(state: TopicBuilderState, target: MutableTopicUnit, taskId: string): void {
  if (target.taskId) return;
  const previousTopicKey = target.topicKey;
  target.taskId = taskId;
  target.topicKey = `task:${taskId}`;
  if (previousTopicKey.startsWith("msg:") && state.byTopicKey.get(previousTopicKey) === target) {
    state.byTopicKey.delete(previousTopicKey);
  }
  state.byTaskId.set(taskId, target);
  state.byTopicKey.set(target.topicKey, target);
  const linkedTask = state.taskById.get(taskId);
  if (!linkedTask) return;
  target.task = linkedTask;
  if (!target.leadAgentId) {
    target.leadAgentId = linkedTask.leadAgentId ?? linkedTask.participants[0]?.agentId;
  }
}

export function getHumanPromptRootIdentity({ messageId, clientMessageId, id }: UserMessageItem) {
  return {
    preferredId: messageId ?? clientMessageId ?? id,
    ids: [messageId, clientMessageId, id],
  };
}

function findTasksForHumanPrompt(
  state: TopicBuilderState,
  item: UserMessageItem,
  keys: readonly (string | undefined)[],
): WorkspaceTaskSummary[] {
  const found: WorkspaceTaskSummary[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key) continue;
    for (const task of state.tasksByRootMessageId.get(key) ?? []) {
      if (seen.has(task.taskId)) continue;
      seen.add(task.taskId);
      found.push(task);
    }
  }
  if (item.taskId && !seen.has(item.taskId)) {
    const stampedTask = state.taskById.get(item.taskId);
    if (stampedTask && (!stampedTask.rootMessageId || keys.includes(stampedTask.rootMessageId))) {
      seen.add(stampedTask.taskId);
      found.push(stampedTask);
    }
  }
  return found;
}

function findMirroredUserFollowup(
  state: TopicBuilderState,
  item: UserMessageItem,
): TopicThreadEntry | undefined {
  if (item.messageId) {
    const byMsg = state.userFollowupBySourceMessageId.get(item.messageId);
    if (byMsg) {
      state.consumedFollowupEntryIds.add(byMsg.entryId);
      return byMsg;
    }
  }
  if (item.clientMessageId) {
    const byClient = state.userFollowupBySourceMessageId.get(item.clientMessageId);
    if (byClient) {
      state.consumedFollowupEntryIds.add(byClient.entryId);
      return byClient;
    }
  }
  const byId = state.userFollowupBySourceMessageId.get(item.id);
  if (byId) {
    state.consumedFollowupEntryIds.add(byId.entryId);
    return byId;
  }

  // Deterministic fallback when provider omits messageId or entry lacks sourceMessageId:
  // match 1-to-1 against an unconsumed user_followup routed to main with identical normalized text
  // within a bounded time window around the entry timestamp.
  const normalizedPrompt = normalizeDedupeText(item.text);
  if (!normalizedPrompt) return undefined;
  const itemTs = item.timestamp.getTime();
  for (const candidate of state.unmatchedUserFollowups) {
    if (state.consumedFollowupEntryIds.has(candidate.entryId)) continue;
    if (candidate.routedAgentId !== candidate.mainAgentId) continue;
    if (candidate.sourceMessageId && (item.messageId || item.clientMessageId)) continue;
    if (normalizeDedupeText(candidate.text) !== normalizedPrompt) continue;
    const entryTs = parseIsoMs(candidate.createdAt, itemTs);
    if (Math.abs(itemTs - entryTs) > FALLBACK_MIRROR_WINDOW_MS) continue;
    const originating = findMatchingTopic(state, {
      topicKey: candidate.topicKey,
      taskId: candidate.taskId,
      rootMessageId: candidate.rootMessageId,
    });
    if (!originating) continue;
    state.consumedFollowupEntryIds.add(candidate.entryId);
    return candidate;
  }
  return undefined;
}

function findExactMirroredReply(state: TopicBuilderState, item: StreamItem) {
  const byId = state.mirroredReplyBySourceMessageId.get(item.id);
  if (byId) return byId;
  if ("messageId" in item && item.messageId) {
    return state.mirroredReplyBySourceMessageId.get(item.messageId);
  }
}

function findMirroredReply(
  state: TopicBuilderState,
  item: AssistantMessageItem,
  target: MutableTopicUnit,
): TopicThreadEntry | undefined {
  const exact = findExactMirroredReply(state, item);
  if (exact) return exact;
  const followup = state.activeMainFollowup;
  if (!followup) return;

  // Deterministic 1-to-1 fallback deduplication when provider lacks optional messageId
  // or mirrored main reply lacks sourceMessageId.
  const normalizedReply = normalizeDedupeText(item.text);
  if (!normalizedReply) return undefined;
  const itemTs = item.timestamp.getTime();
  for (const candidate of state.unmatchedAgentReplies) {
    if (state.consumedReplyEntryIds.has(candidate.entryId)) continue;
    if (candidate.routedAgentId !== candidate.mainAgentId) continue;
    if (!entryBelongsToUnit(candidate, target)) continue;
    if (candidate.seq <= followup.seq) continue;
    if (
      candidate.sourceMessageId?.startsWith("topic-reply:") &&
      candidate.sourceMessageId !== `topic-reply:${followup.entryId}`
    )
      continue;
    if (normalizeDedupeText(candidate.text) !== normalizedReply) continue;
    const entryTs = parseIsoMs(candidate.updatedAt || candidate.createdAt, itemTs);
    if (Math.abs(itemTs - entryTs) > FALLBACK_MIRROR_WINDOW_MS) continue;
    state.consumedReplyEntryIds.add(candidate.entryId);
    return candidate;
  }
  return undefined;
}

function registerRedirectAliases(
  state: TopicBuilderState,
  target: MutableTopicUnit,
  keys: readonly (string | undefined)[],
): void {
  for (const key of keys) {
    if (!key) continue;
    state.redirectedToUnit.set(key, target);
    if (!key.startsWith("msg:") && !key.startsWith("task:")) {
      state.redirectedToUnit.set(`msg:${key}`, target);
    }
  }
}

function appendRedirectPlaceholder(
  state: TopicBuilderState,
  item: UserMessageItem,
  target: MutableTopicUnit,
  mode: TopicMessageAttributionMode,
): void {
  const sourceMessageId = item.messageId ?? item.clientMessageId ?? item.id;
  const cursor = item.timelineCursor;
  const placeholder: MutableTopicUnit = {
    topicKey: `msg:${sourceMessageId}`,
    rootItemId: item.id,
    rootMessageId: sourceMessageId,
    rootPrompt: {
      id: item.id,
      messageId: item.messageId,
      text: item.text,
      timestampMs: item.timestamp.getTime(),
      seq: cursor?.seq ?? null,
      epoch: cursor?.epoch ?? null,
      item,
    },
    task: null,
    processSteps: [],
    replies: [],
    pendingInboxItems: [],
    linkedTodos: [],
    linkedDurableItems: [],
    linkedPermissions: [],
    latestCanceledTurnTimestampMs: null,
    redirectedTargetUnit: target,
    redirectedMode: mode,
  };
  state.topics.push(placeholder);
}

function ingestMirroredPrompt(
  state: TopicBuilderState,
  item: UserMessageItem,
  turn: TopicTurn,
): boolean {
  // Keep the provider's turn on the original card instead of creating a second topic.
  const followup = findMirroredUserFollowup(state, item);
  state.activeMainFollowup = undefined;
  if (!followup) return false;
  if (followup.routedAgentId === followup.mainAgentId) state.activeMainFollowup = followup;
  turn.mainFollowup = state.activeMainFollowup;
  if (item.images?.length) state.followupImages.set(followup.entryId, item.images);
  const topic = findMatchingTopic(state, followup);
  if (topic) {
    markTopicCanceledIfStamped(topic, item);
    if (followup.attributedFromTopicKey) {
      registerRedirectAliases(state, topic, [
        followup.attributedFromTopicKey,
        followup.sourceMessageId,
        item.messageId,
        item.clientMessageId,
        item.id,
      ]);
      appendRedirectPlaceholder(state, item, topic, "attach");
    }
  } else {
    recordUnmatchedRef(state, followup);
  }
  state.activeTopic = topic;
  turn.humanTriggerTopic = topic;
  return true;
}

function resolveAnchorTask(
  state: TopicBuilderState,
  anchor: TopicAnchorSummary,
): WorkspaceTaskSummary | null {
  const anchorTaskId = extractHintTaskId(anchor);
  if (anchorTaskId) {
    return state.taskById.get(anchorTaskId) ?? null;
  }
  if (anchor.rootMessageId) {
    const rootTasks = state.tasksByRootMessageId.get(anchor.rootMessageId);
    return rootTasks?.length === 1 ? rootTasks[0]! : null;
  }
  return null;
}

function resolveAnchorLead(
  state: TopicBuilderState,
  anchor: TopicAnchorSummary,
  linkedTask: WorkspaceTaskSummary | null,
) {
  const leadAgentId =
    linkedTask?.leadAgentId ?? anchor.leadAgentId ?? linkedTask?.participants[0]?.agentId;
  const leadServerId = linkedTask?.leadServerId ?? anchor.leadServerId;
  const leadTitle =
    (leadAgentId ? state.agentTitleById?.get(leadAgentId) : undefined) ?? anchor.leadTitle;
  return { leadAgentId, leadServerId, leadTitle };
}

function resolveAnchorPromptText(
  anchor: TopicAnchorSummary,
  linkedTask: WorkspaceTaskSummary | null,
): string {
  if (anchor.rootPromptText.trim()) return anchor.rootPromptText.trim();
  if (anchor.title?.trim()) return anchor.title.trim();
  return linkedTask?.title?.trim() ?? "";
}

function createUnitFromAnchor(
  state: TopicBuilderState,
  anchor: TopicAnchorSummary,
): MutableTopicUnit {
  const linkedTask = resolveAnchorTask(state, anchor);
  const taskId = anchor.taskId ?? linkedTask?.taskId;
  const topicKey = taskId ? `task:${taskId}` : anchor.topicKey;
  const rootMessageId = anchor.rootMessageId ?? linkedTask?.rootMessageId;
  const rootItemId = rootMessageId ?? `anchor:${topicKey}`;
  const { leadAgentId, leadServerId, leadTitle } = resolveAnchorLead(state, anchor, linkedTask);

  return {
    topicKey,
    taskId,
    rootItemId,
    rootMessageId,
    rootPrompt: {
      id: rootItemId,
      messageId: rootMessageId,
      text: resolveAnchorPromptText(anchor, linkedTask),
      imageAttachments: anchor.imageAttachments,
      timestampMs: parseIsoMs(anchor.createdAt, parseIsoMs(linkedTask?.createdAt, 0)),
      seq: null,
      epoch: null,
      item: null,
    },
    task: linkedTask,
    leadAgentId,
    leadServerId,
    leadTitle,
    processSteps: [],
    replies: [],
    pendingInboxItems: [],
    linkedTodos: [],
    linkedDurableItems: [],
    linkedPermissions: [],
    latestCanceledTurnTimestampMs: null,
  };
}

function migrateUnboundUnitToAnchor(
  state: TopicBuilderState,
  unit: MutableTopicUnit,
  anchor: TopicAnchorSummary,
  anchorTaskId: string,
): void {
  const previousKey = unit.topicKey;
  if (previousKey.startsWith("msg:") && state.byTopicKey.get(previousKey) === unit) {
    state.byTopicKey.delete(previousKey);
  }
  const linkedTask = resolveAnchorTask(state, anchor);
  unit.taskId = anchorTaskId;
  unit.topicKey = `task:${anchorTaskId}`;
  if (linkedTask) unit.task = linkedTask;
  const lead = resolveAnchorLead(state, anchor, linkedTask);
  unit.leadAgentId = unit.leadAgentId ?? lead.leadAgentId;
  unit.leadServerId = unit.leadServerId ?? lead.leadServerId;
  unit.leadTitle = unit.leadTitle ?? lead.leadTitle;
  if (!unit.rootPrompt.text.trim()) {
    unit.rootPrompt.text = resolveAnchorPromptText(anchor, linkedTask);
  }
  unit.rootPrompt.imageAttachments ??= anchor.imageAttachments;
  state.byTaskId.set(anchorTaskId, unit);
  state.byTopicKey.set(unit.topicKey, unit);
  addUnitToRootIndex(state, anchor.rootMessageId, unit);
}

function backfillBoundUnitsPrompt(
  state: TopicBuilderState,
  rootMessageId: string,
  promptText: string,
  imageAttachments: TopicAnchorSummary["imageAttachments"],
): boolean {
  const boundUnits = (state.unitsByRootMessageId.get(rootMessageId) ?? []).filter((u) => u.taskId);
  if (boundUnits.length === 0) return false;
  const trimmed = promptText.trim();
  for (const unit of boundUnits) {
    if (trimmed && !unit.rootPrompt.text.trim()) unit.rootPrompt.text = trimmed;
    unit.rootPrompt.imageAttachments ??= imageAttachments;
  }
  return true;
}

function indexAnchorAttributions(
  anchors: readonly TopicAnchorSummary[],
): Map<string, AnchorAttributionRecord> {
  const attributed = new Map<string, AnchorAttributionRecord>();
  const ordered = [...anchors].sort((left, right) => {
    const diff = parseIsoMs(left.updatedAt) - parseIsoMs(right.updatedAt);
    return diff !== 0 ? diff : left.topicKey.localeCompare(right.topicKey);
  });
  for (const anchor of ordered) {
    for (const attribution of anchor.attributedMessages ?? []) {
      const sourceId = attribution.sourceMessageId.trim();
      if (!sourceId) continue;
      if (anchor.rootMessageId === sourceId || anchor.topicKey === `msg:${sourceId}`) continue;
      attributed.set(sourceId, { anchor, attribution });
    }
  }
  return attributed;
}

function isAnchorClaimedByOtherTopic(
  state: TopicBuilderState,
  anchor: TopicAnchorSummary,
): boolean {
  if (anchor.rootMessageId) {
    const claimed = state.attributedBySourceMessageId.get(anchor.rootMessageId);
    if (claimed && claimed.anchor.topicKey !== anchor.topicKey) return true;
  }
  if (anchor.topicKey.startsWith("msg:")) {
    const rawMsgId = anchor.topicKey.slice(4);
    const claimed = state.attributedBySourceMessageId.get(rawMsgId);
    if (claimed && claimed.anchor.topicKey !== anchor.topicKey) return true;
    if (state.attributedFromTopicKeys.has(anchor.topicKey)) return true;
  }
  return false;
}

function seedTopicsFromAnchors(
  state: TopicBuilderState,
  anchors: readonly TopicAnchorSummary[],
): void {
  const ordered = [...anchors].sort((left, right) => {
    const diff = parseIsoMs(left.createdAt) - parseIsoMs(right.createdAt);
    return diff !== 0 ? diff : left.topicKey.localeCompare(right.topicKey);
  });

  for (const anchor of ordered) {
    const anchorTaskId = extractHintTaskId(anchor);
    if (!anchorTaskId) {
      if (isAnchorClaimedByOtherTopic(state, anchor)) {
        continue;
      }
      if (
        anchor.rootMessageId &&
        backfillBoundUnitsPrompt(
          state,
          anchor.rootMessageId,
          anchor.rootPromptText,
          anchor.imageAttachments,
        )
      ) {
        continue;
      }
      if (state.byTopicKey.has(anchor.topicKey)) continue;
      registerTopic(state, createUnitFromAnchor(state, anchor));
      continue;
    }

    if (state.byTaskId.has(anchorTaskId)) continue;
    const unbound = findUnboundUnitByRoot(state, anchor.rootMessageId);
    if (unbound) {
      migrateUnboundUnitToAnchor(state, unbound, anchor, anchorTaskId);
      continue;
    }
    registerTopic(state, createUnitFromAnchor(state, anchor));
  }

  for (const [sourceMessageId, { anchor }] of state.attributedBySourceMessageId) {
    const target = findMatchingTopic(state, {
      topicKey: anchor.topicKey,
      taskId: anchor.taskId,
      rootMessageId: anchor.rootMessageId,
    });
    if (target) {
      registerRedirectAliases(state, target, [sourceMessageId]);
    }
  }
}

function syncHydratedUnitTask(
  state: TopicBuilderState,
  existing: MutableTopicUnit,
  matchedTask: WorkspaceTaskSummary | null,
): void {
  if (!matchedTask) return;
  if (!existing.task) existing.task = matchedTask;
  if (!existing.taskId) {
    const previousKey = existing.topicKey;
    if (previousKey.startsWith("msg:") && state.byTopicKey.get(previousKey) === existing) {
      state.byTopicKey.delete(previousKey);
    }
    existing.taskId = matchedTask.taskId;
    existing.topicKey = `task:${matchedTask.taskId}`;
    state.byTaskId.set(matchedTask.taskId, existing);
    state.byTopicKey.set(existing.topicKey, existing);
  }
  const leadAgentId =
    existing.leadAgentId ?? matchedTask.leadAgentId ?? matchedTask.participants[0]?.agentId;
  if (leadAgentId) {
    existing.leadAgentId = leadAgentId;
    existing.leadServerId = existing.leadServerId ?? matchedTask.leadServerId;
    existing.leadTitle = existing.leadTitle ?? state.agentTitleById?.get(leadAgentId);
  }
}

function hydrateAnchorUnitWithHumanPrompt(
  state: TopicBuilderState,
  existing: MutableTopicUnit,
  item: UserMessageItem,
  matchedTask: WorkspaceTaskSummary | null,
  rootItemIdOverride?: string,
): void {
  const cursor = item.timelineCursor;
  existing.rootItemId = rootItemIdOverride ?? item.id;
  existing.rootMessageId = item.messageId ?? item.id;
  existing.rootPrompt = {
    id: item.id,
    messageId: item.messageId,
    text: item.text || existing.rootPrompt.text,
    imageAttachments: existing.rootPrompt.imageAttachments,
    timestampMs: item.timestamp.getTime(),
    seq: cursor?.seq ?? null,
    epoch: cursor?.epoch ?? null,
    item,
  };
  syncHydratedUnitTask(state, existing, matchedTask);
  addUnitToRootIndex(state, existing.rootItemId, existing);
  addUnitToRootIndex(state, existing.rootMessageId, existing);
  addUnitToRootIndex(state, item.clientMessageId, existing);
  markTopicCanceledIfStamped(existing, item);
  state.activeTopic = existing;
}

function createUnitFromHumanPrompt(
  state: TopicBuilderState,
  item: UserMessageItem,
  matchedTask: WorkspaceTaskSummary | null,
  topicKey: string,
  rootItemIdOverride?: string,
): MutableTopicUnit {
  const leadAgentId = matchedTask?.leadAgentId ?? matchedTask?.participants[0]?.agentId;
  const cursor = item.timelineCursor;
  return {
    topicKey,
    taskId: matchedTask?.taskId,
    rootItemId: rootItemIdOverride ?? item.id,
    rootMessageId: item.messageId ?? item.id,
    rootPrompt: {
      id: item.id,
      messageId: item.messageId,
      text: item.text,
      timestampMs: item.timestamp.getTime(),
      seq: cursor?.seq ?? null,
      epoch: cursor?.epoch ?? null,
      item,
    },
    task: matchedTask,
    leadAgentId,
    leadServerId: matchedTask?.leadServerId,
    leadTitle: leadAgentId ? state.agentTitleById?.get(leadAgentId) : undefined,
    processSteps: [],
    replies: [],
    pendingInboxItems: [],
    linkedTodos: [],
    linkedDurableItems: [],
    linkedPermissions: [],
    latestCanceledTurnTimestampMs: null,
  };
}

function hydrateRemainingAnchorUnitsForRoot(
  state: TopicBuilderState,
  item: UserMessageItem,
  messageId: string,
): MutableTopicUnit | undefined {
  const existingUnits = [
    ...(state.unitsByRootMessageId.get(messageId) ?? []),
    ...(item.clientMessageId && item.clientMessageId !== messageId
      ? (state.unitsByRootMessageId.get(item.clientMessageId) ?? [])
      : []),
  ];
  const seen = new Set<MutableTopicUnit>();
  let lastUnit: MutableTopicUnit | undefined;
  for (const unit of existingUnits) {
    if (seen.has(unit)) continue;
    seen.add(unit);
    if (unit.rootPrompt.item === null) {
      const unitTask = unit.taskId ? (state.taskById.get(unit.taskId) ?? unit.task) : unit.task;
      const rootItemId = unit.taskId ? `${item.id}:${unit.taskId}` : item.id;
      hydrateAnchorUnitWithHumanPrompt(state, unit, item, unitTask, rootItemId);
    }
    lastUnit = unit;
  }
  return lastUnit;
}

function findAnchorAttributionForPrompt(
  state: TopicBuilderState,
  item: UserMessageItem,
): AnchorAttributionRecord | undefined {
  for (const key of [item.messageId, item.clientMessageId, item.id]) {
    if (!key) continue;
    const record = state.attributedBySourceMessageId.get(key);
    if (record) return record;
  }
  return undefined;
}

function ingestAttributedPrompt(
  state: TopicBuilderState,
  item: UserMessageItem,
  turn: TopicTurn,
): boolean {
  const record = findAnchorAttributionForPrompt(state, item);
  if (!record) return false;
  const { anchor, attribution } = record;
  let target = findMatchingTopic(state, {
    topicKey: anchor.topicKey,
    taskId: anchor.taskId,
    rootMessageId: anchor.rootMessageId,
  });
  if (!target) {
    target = createUnitFromAnchor(state, anchor);
    registerTopic(state, target);
  }
  const sourceMessageId = item.messageId ?? item.clientMessageId ?? item.id;
  if (
    target.rootMessageId === sourceMessageId ||
    target.rootItemId === item.id ||
    target.topicKey === `msg:${sourceMessageId}`
  ) {
    return false;
  }

  const mode: TopicMessageAttributionMode = attribution.mode ?? "attach";
  registerRedirectAliases(state, target, [
    attribution.sourceMessageId,
    item.messageId,
    item.clientMessageId,
    item.id,
  ]);

  const mirroredFollowup = findMirroredUserFollowup(state, item);
  state.activeMainFollowup = undefined;
  if (mirroredFollowup) {
    if (mirroredFollowup.routedAgentId === mirroredFollowup.mainAgentId) {
      state.activeMainFollowup = mirroredFollowup;
    }
    turn.mainFollowup = state.activeMainFollowup;
    if (item.images?.length) {
      state.followupImages.set(mirroredFollowup.entryId, item.images);
    }
  } else {
    target.replies.push({
      kind: "attributed_user_message",
      id: `attributed:${item.id}`,
      sourceMessageId,
      mode,
      attributedFromTopicKey: `msg:${sourceMessageId}`,
      text: item.text,
      ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
      epoch: item.timelineCursor?.epoch ?? null,
      seq: item.timelineCursor?.seq ?? null,
      timestampMs: item.timestamp.getTime(),
      isUnread: false,
      item,
    });
  }

  markTopicCanceledIfStamped(target, item);
  appendRedirectPlaceholder(state, item, target, mode);
  state.activeTopic = target;
  turn.humanTriggerTopic = target;
  if (readItemTopicStamp(item)) {
    turn.hasAuthoritativeStamp = true;
    turn.stampedTopics.add(target);
  }
  return true;
}

function ingestHumanPrompt(state: TopicBuilderState, item: UserMessageItem, turn: TopicTurn): void {
  turn.mainFollowup = undefined;
  if (ingestAttributedPrompt(state, item, turn)) return;
  if (ingestMirroredPrompt(state, item, turn)) return;

  const { preferredId: messageId, ids } = getHumanPromptRootIdentity(item);
  const matchedTasks = findTasksForHumanPrompt(state, item, ids);

  if (matchedTasks.length > 0) {
    const multiTask = matchedTasks.length > 1;
    let lastUnit: MutableTopicUnit | undefined;
    for (const task of matchedTasks) {
      const rootItemId = multiTask ? `${item.id}:${task.taskId}` : item.id;
      const existing = state.byTaskId.get(task.taskId) ?? findUnboundUnitByRoot(state, messageId);
      if (existing && existing.rootPrompt.item === null) {
        hydrateAnchorUnitWithHumanPrompt(state, existing, item, task, rootItemId);
        lastUnit = existing;
        continue;
      }
      if (existing) {
        lastUnit = existing;
        continue;
      }
      const unit = createUnitFromHumanPrompt(state, item, task, `task:${task.taskId}`, rootItemId);
      markTopicCanceledIfStamped(unit, item);
      registerTopic(state, unit);
      lastUnit = unit;
    }
    const extraHydrated = hydrateRemainingAnchorUnitsForRoot(state, item, messageId);
    const active = extraHydrated ?? lastUnit;
    state.activeTopic = active;
    turn.humanTriggerTopic = active;
    if (active) {
      turn.initialPromptUnits.add(active);
      if (readItemTopicStamp(item)) {
        turn.hasAuthoritativeStamp = true;
        turn.stampedTopics.add(active);
      }
    }
    return;
  }

  const hydratedAnchor = hydrateRemainingAnchorUnitsForRoot(state, item, messageId);
  if (hydratedAnchor) {
    state.activeTopic = hydratedAnchor;
    turn.humanTriggerTopic = hydratedAnchor;
    turn.initialPromptUnits.add(hydratedAnchor);
    if (readItemTopicStamp(item)) {
      turn.hasAuthoritativeStamp = true;
      turn.stampedTopics.add(hydratedAnchor);
    }
    return;
  }

  const unit = createUnitFromHumanPrompt(state, item, null, `msg:${messageId}`);
  markTopicCanceledIfStamped(unit, item);
  registerTopic(state, unit);
  state.activeTopic = unit;
  turn.humanTriggerTopic = unit;
  turn.initialPromptUnits.add(unit);
  if (readItemTopicStamp(item)) {
    turn.hasAuthoritativeStamp = true;
    turn.stampedTopics.add(unit);
  }
}

function updateTopicReportSender(
  state: TopicBuilderState,
  target: MutableTopicUnit,
  report: TopicReport,
): string {
  if (report.hint.taskId) {
    bindTaskToTopic(state, target, report.hint.taskId);
  }
  const { sender } = report;
  if (!target.leadAgentId && sender) {
    target.leadAgentId = sender.id;
    target.leadServerId = sender.serverId;
  }

  const senderTitle = sender
    ? (state
        .readAgentRuntime?.(sender.serverId ?? state.localServerId ?? "", sender.id)
        ?.title?.trim() ??
      (sender.serverId === undefined || sender.serverId === state.localServerId
        ? state.agentTitleById?.get(sender.id)
        : undefined) ??
      sender.title?.trim() ??
      state.fallbackSenderTitle)
    : state.fallbackSenderTitle;
  if (sender && !target.leadTitle && target.leadAgentId === sender.id) {
    target.leadTitle = senderTitle;
  }

  return senderTitle;
}

interface TopicReport {
  reportSummary?: AgentMessage["reportSummary"];
  sender?: NonNullable<ReturnType<typeof getAgentMessage>>["sender"];
  text: string;
  status: AgentSourceStatus;
  hint: TopicUnmatchedRef;
  messageId?: string;
}

function readProjectedReportSource(item: StreamItem) {
  const group = getAgentSourcePresentation(item)?.group;
  return group?.sourcesByItemId?.get(item.id) ?? group?.sources[0];
}

function readTopicReport(item: StreamItem): TopicReport | undefined {
  const message = getAgentMessage(item);
  if (message) {
    return {
      sender: message.sender,
      reportSummary: message.reportSummary,
      text: message.text,
      status: resolveAgentSourceStatus(message),
      hint: {
        topicKey: item.topicKey,
        taskId: message.taskId ?? item.taskId,
        rootMessageId: message.rootMessageId ?? item.rootMessageId,
      },
      messageId: projectedAgentMessageId(item),
    };
  }
  if (item.kind === "user_message" && !isRealHumanPrompt(item)) {
    const source = readProjectedReportSource(item);
    return {
      sender: item.sender ?? source?.sender,
      reportSummary: source?.reportSummary,
      text: item.text,
      status: source?.status ?? "completed",
      hint: {
        topicKey: item.topicKey,
        taskId: item.taskId ?? source?.taskId,
        rootMessageId: item.rootMessageId ?? source?.rootMessageId,
      },
      messageId: item.messageId ?? item.id,
    };
  }
}

function matchReportHint(state: TopicBuilderState, hint: TopicUnmatchedRef) {
  const taskId = extractHintTaskId(hint);
  const rootId = extractHintRootId(hint);
  const target = findMatchingTopic(state, hint);
  if (
    !target ||
    (taskId && target.taskId !== taskId) ||
    (rootId && target.rootMessageId !== rootId)
  )
    return;
  if (hint.topicKey && !reportTopicKeyMatches(hint.topicKey, target)) return;
  if (taskId) return target;
  if (!rootId || hasUniqueReportRoot(state, rootId)) return target;
}

function hasUniqueReportRoot(state: TopicBuilderState, rootId: string) {
  // Tasks are known before timeline ingestion has created all of the sibling cards.
  return (
    (state.tasksByRootMessageId.get(rootId)?.length ?? 0) <= 1 &&
    (state.unitsByRootMessageId.get(rootId)?.length ?? 0) <= 1
  );
}

function reportTopicKeyMatches(topicKey: string, target: MutableTopicUnit) {
  return topicKey === target.topicKey || topicKey === `msg:${target.rootMessageId}`;
}

function matchTopicReport(state: TopicBuilderState, report: TopicReport, recordUnmatched = true) {
  const { sender, hint } = report;
  const reportMessageId = localReportId(
    report.messageId,
    sender?.serverId ?? state.localServerId,
    sender?.id,
  );
  const linkedDelegations =
    sender && reportMessageId
      ? state.delegations.filter(
          (delegation) =>
            delegation.explicitReportIds.has(reportMessageId) &&
            sameChild(delegation, sender.id, sender.serverId, state.localServerId),
        )
      : [];
  if (linkedDelegations.length > 1) return;
  const dispatch = linkedDelegations[0];
  if (dispatch) {
    const matched = findDelegationTopic(state, dispatch);
    if (
      !matched ||
      (hint.rootMessageId && hint.rootMessageId !== dispatch.rootMessageId) ||
      (hint.taskId && hint.taskId !== dispatch.taskId) ||
      (hint.topicKey && !reportTopicKeyMatches(hint.topicKey, matched))
    )
      return;
    return { matched, reportMessageId, exactDispatch: true };
  }
  const matched = matchReportHint(state, hint);
  if (!matched) {
    if (recordUnmatched) recordUnmatchedRef(state, hint);
    return;
  }
  return { matched, reportMessageId, exactDispatch: false };
}

function dispatchKey(delegation: TopicDelegation): string {
  return JSON.stringify([delegation.serverId, delegation.agentId, delegation.messageId]);
}

function rememberDispatch(state: TopicBuilderState, item: ToolCallItem, current: MutableTopicUnit) {
  const sent = readTopicDelegation(item);
  if (!sent) return;
  const target = findDelegationTopic(state, sent);
  if (!target) return;
  const key = dispatchKey(sent);
  const observed = state.delegations.find((delegation) => dispatchKey(delegation) === key);
  const pending = state.pendingDispatches.get(target) ?? new Map<string, ObservedDelegation>();
  pending.set(key, observed ?? { ...sent, explicitReportIds: new Set() });
  state.pendingDispatches.set(target, pending);
  return target === current;
}

function acceptFormalReport(
  state: TopicBuilderState,
  target: MutableTopicUnit,
  report: TopicReport,
  reportMessageId: string | undefined,
) {
  const { sender } = report;
  if (!sender || report.status !== "completed") return;
  const pending = state.pendingDispatches.get(target);
  if (!pending?.size) return;
  const candidates = [...pending].filter(([, delegation]) =>
    sameChild(delegation, sender.id, sender.serverId, state.localServerId),
  );
  const exact = reportMessageId
    ? candidates.filter(([, delegation]) => delegation.explicitReportIds.has(reportMessageId))
    : [];
  const only = candidates.length === 1 ? candidates[0] : undefined;
  let matched = exact.length === 1 ? exact[0] : undefined;
  if (exact.length === 0 && only?.[1].explicitReportIds.size === 0) matched = only;
  if (matched) {
    pending.delete(matched[0]);
    state.settledDispatches.add(matched[0]);
  }
}

function ingestTopicReport(
  state: TopicBuilderState,
  item: StreamItem,
  report: TopicReport,
  turn: TopicTurn,
): void {
  if (findExactMirroredReply(state, item)) return;
  const match = matchTopicReport(state, report);
  if (!match) return;
  const { matched: target, reportMessageId } = match;
  if (readItemTopicStamp(item)) {
    turn.hasAuthoritativeStamp = true;
    turn.stampedTopics.add(target);
  }

  const senderTitle = updateTopicReportSender(state, target, report);
  if (item.kind !== "user_message" || match.exactDispatch) {
    acceptFormalReport(state, target, report, reportMessageId);
  }

  if (state.activeTopic === target) markTopicCanceledIfStamped(target, item);
  target.replies.push({
    kind: "subagent_report",
    id: item.id,
    senderId: report.sender?.id ?? "subagent",
    senderServerId: report.sender?.serverId,
    senderTitle,
    reportMessageId,
    ...(report.reportSummary?.length ? { reportSummary: report.reportSummary } : {}),
    status: report.status,
    text: report.text,
    taskId: report.hint.taskId,
    rootMessageId: report.hint.rootMessageId,
    epoch: item.timelineCursor?.epoch ?? null,
    seq: item.timelineCursor?.seq ?? null,
    timestampMs: item.timestamp.getTime(),
    isUnread: false,
  });
  state.projectedAgentMessageIds.add(item.id);
  if (item.kind === "user_message" && item.messageId) {
    state.projectedAgentMessageIds.add(item.messageId);
  }
  if (item.kind === "tool_call" && item.payload.source === "agent") {
    state.projectedAgentMessageIds.add(item.payload.data.callId);
  }
}

interface TopicTurn {
  cardTurnKey: string;
  reportOnly: boolean;
  reportTopic?: MutableTopicUnit;
  hasAuthoritativeStamp: boolean;
  stampedTopics: Set<MutableTopicUnit>;
  humanTriggerTopic?: MutableTopicUnit;
  mainFollowup?: TopicThreadEntry;
  initialPromptUnits: Set<MutableTopicUnit>;
  hasConclusion: boolean;
  hasDelegation: boolean;
  unresolvedReports: Set<string>;
  dispatchAttempt: boolean;
  dispatched: boolean;
}

function uniqueReportTopic(
  state: TopicBuilderState,
  report: TopicReport,
): MutableTopicUnit | undefined {
  return matchTopicReport(state, report, false)?.matched;
}

function startTopicTurn(
  state: TopicBuilderState,
  items: readonly StreamItem[],
  first: number,
  end: number,
): TopicTurn {
  let startedByReport = false;
  let firstTrigger = true;
  let humanInput = false;
  let reportTopic: MutableTopicUnit | undefined;
  let ambiguous = false;
  let hasAuthoritativeStamp = false;
  const stampedTopics = new Set<MutableTopicUnit>();

  for (let index = first; index < end; index += 1) {
    const item = items[index]!;
    const stamp = readItemTopicStamp(item);
    if (stamp) {
      hasAuthoritativeStamp = true;
      const stamped = findMatchingTopic(state, stamp);
      if (stamped) stampedTopics.add(stamped);
    }
    const report = readTopicReport(item);
    if (item.kind === "user_message" && !report) humanInput = true;
    if (firstTrigger && isTurnTrigger(item)) {
      startedByReport = Boolean(report);
      firstTrigger = false;
    }
    if (!report) continue;
    const match = uniqueReportTopic(state, report);
    if (!match || (reportTopic && reportTopic !== match)) ambiguous = true;
    else reportTopic = match;
  }

  const reportOnly = startedByReport && !humanInput;
  return {
    cardTurnKey: items[first]!.id,
    reportOnly,
    reportTopic: reportOnly && !ambiguous ? reportTopic : undefined,
    hasAuthoritativeStamp,
    stampedTopics,
    initialPromptUnits: new Set(),
    hasConclusion: false,
    hasDelegation: false,
    unresolvedReports: new Set(),
    dispatchAttempt: false,
    dispatched: false,
  };
}

function isDispatchTool(item: ToolCallItem): boolean {
  const name = resolveToolCallName(item);
  const leaf = getPaseoToolLeafName(name) ?? name.replace(/^paseo_/, "");
  return leaf === "create_agent" || leaf === "send_agent_prompt";
}

function placeMirroredReply(
  state: TopicBuilderState,
  { entryId, unit, reply }: { entryId: string; unit: MutableTopicUnit; reply: TopicMainReply },
): void {
  const previous = state.projectedMirroredReplies.get(entryId);
  if (previous) {
    // Replayed source rows can advance the payload and cursor without changing the displayed turn.
    const followupId = state.sameTimeFollowupByReply.get(previous.reply);
    if (followupId && previous.reply.timestampMs === reply.timestampMs) {
      state.sameTimeFollowupByReply.set(reply, followupId);
    }
    state.sameTimeFollowupByReply.delete(previous.reply);
    previous.reply = reply;
    return;
  }
  const slot = { beforeIndex: unit.replies.length, reply };
  state.projectedMirroredReplies.set(entryId, slot);
  (unit.mirroredReplySlots ??= []).push(slot);
}

function ingestMainReply(
  state: TopicBuilderState,
  target: MutableTopicUnit,
  item: AssistantMessageItem,
  turn: TopicTurn,
): void {
  const timestampMs = item.timestamp.getTime();
  const hasPendingDispatch = [...(state.pendingDispatches.get(target)?.values() ?? [])].some(
    ({ persisted }) =>
      !persisted ||
      parseIsoMs(persisted.updatedAt, Infinity) > timestampMs ||
      !["error", "interrupted"].includes(persisted.status),
  );
  const hasObservedPendingDispatch = state.delegations.some((delegation) => {
    const snapshot = delegation.persisted;
    return (
      snapshot &&
      !state.settledDispatches.has(dispatchKey(delegation)) &&
      ["queued", "running", "ended"].includes(snapshot.status) &&
      parseIsoMs(snapshot.updatedAt, Infinity) <= timestampMs &&
      findDelegationTopic(state, delegation) === target
    );
  });
  const dispatched = hasPendingDispatch || hasObservedPendingDispatch;
  const progress =
    dispatched || turn.unresolvedReports.size > 0 || (turn.dispatchAttempt && !turn.dispatched);
  const reply: TopicMainReply = {
    ...(progress
      ? ({ kind: "main_progress", dispatched } as const)
      : ({ kind: "main_conclusion" } as const)),
    id: item.id,
    messageId: item.messageId,
    text: item.text,
    epoch: item.timelineCursor?.epoch ?? null,
    seq: item.timelineCursor?.seq ?? null,
    timestampMs,
    isUnread: false,
    item,
    cardTurnKey: turn.cardTurnKey,
  };
  if (reply.kind === "main_conclusion") {
    turn.hasConclusion = true;
  }
  const mirror = findMirroredReply(state, item, target);
  if (mirror && !entryBelongsToUnit(mirror, target)) return;
  let projectedReply = reply;
  if (mirror) projectedReply = { ...reply, id: `thread:${mirror.entryId}` };

  const followup = turn.mainFollowup;
  if (
    followup &&
    turn.humanTriggerTopic === target &&
    parseIsoMs(followup.createdAt, NaN) === timestampMs
  ) {
    state.sameTimeFollowupByReply.set(projectedReply, followup.entryId);
  }

  if (mirror) {
    placeMirroredReply(state, { entryId: mirror.entryId, unit: target, reply: projectedReply });
  } else {
    target.replies.push(projectedReply);
  }
}

function resolveSingleTurnStampedTopic(turn: TopicTurn): MutableTopicUnit | undefined {
  if (turn.stampedTopics.size !== 1) return undefined;
  return turn.stampedTopics.values().next().value;
}

function resolveStreamItemTarget(
  state: TopicBuilderState,
  item: StreamItem,
  turn: TopicTurn,
): MutableTopicUnit | undefined {
  const authoritativeStamp = readItemTopicStamp(item);
  if (authoritativeStamp) {
    const target = findMatchingTopic(state, authoritativeStamp);
    if (!target) {
      recordUnmatchedRef(state, authoritativeStamp);
      return undefined;
    }
    turn.hasAuthoritativeStamp = true;
    turn.stampedTopics.add(target);
    return target;
  }
  // COMPAT(timelineTopicAttribution): added in v0.19.0, remove fallback after 2027-06-01
  // once the daemon floor stamps authoritative topicKey/taskId/rootMessageId on timeline items.
  const turnStampedTopic = resolveSingleTurnStampedTopic(turn);
  if (turn.reportOnly) {
    if (turn.stampedTopics.size > 1) return undefined;
    if (turnStampedTopic && turnStampedTopic !== turn.reportTopic) return undefined;
    return turn.reportTopic;
  }
  return turn.humanTriggerTopic;
}

function ingestStreamItem(state: TopicBuilderState, item: StreamItem, turn: TopicTurn): void {
  const report = readTopicReport(item);
  if (report) {
    ingestTopicReport(state, item, report, turn);
    if (turn.reportOnly && report.sender) {
      const source = JSON.stringify([
        report.sender.serverId ?? state.localServerId,
        report.sender.id,
      ]);
      if (report.status === "completed") turn.unresolvedReports.delete(source);
      else turn.unresolvedReports.add(source);
    }
    return;
  }
  if (item.kind === "user_message") {
    ingestHumanPrompt(state, item, turn);
    return;
  }

  const target = resolveStreamItemTarget(state, item, turn);
  if (!target) return;

  markTopicCanceledIfStamped(target, item);

  if (item.kind === "tool_call") {
    if (isDispatchTool(item)) {
      turn.dispatchAttempt = true;
      if (rememberDispatch(state, item, target)) {
        turn.dispatched = true;
        turn.hasDelegation = true;
      }
    }
    target.processSteps.push({
      kind: "tool_call",
      id: item.id,
      toolName: resolveToolCallName(item),
      status: resolveToolCallStatus(item),
      timestampMs: item.timestamp.getTime(),
      item,
    });
  } else if (item.kind === "thought") {
    target.processSteps.push({
      kind: "thought",
      id: item.id,
      text: item.text,
      status: item.status,
      timestampMs: item.timestamp.getTime(),
      item,
    });
  } else if (item.kind === "assistant_message" && item.text.trim().length > 0) {
    ingestMainReply(state, target, item, turn);
  }
}

function matchesTodoTarget(todo: WorkspaceTodoItem, target: MutableTopicUnit): boolean {
  if (!todo.source) return false;
  const sourceTaskId = extractHintTaskId(todo.source);
  if (sourceTaskId && target.taskId && sourceTaskId !== target.taskId) return false;
  if (todo.source.topicKey === target.topicKey) return true;
  if (sourceTaskId && sourceTaskId === target.taskId) return true;
  if (todo.source.rootMessageId && todo.source.rootMessageId === target.rootMessageId) return true;
  if (todo.source.topicKey.startsWith("msg:")) {
    const rawMsg = todo.source.topicKey.slice(4);
    if (rawMsg === target.rootMessageId || rawMsg === target.rootItemId) return true;
  }
  return false;
}

function matchHistoricalUserFollowup(state: TopicBuilderState, entry: TopicThreadEntry) {
  if (entry.role !== "user_followup" || entry.taskId || !entry.rootMessageId) return;
  if (entry.topicKey !== `msg:${entry.rootMessageId}`) return;
  // Preserve the existing placement of a user's pre-split follow-up. It cannot authorize a report.
  return state.unitsByRootMessageId.get(entry.rootMessageId)?.[0];
}

function attachThreadEntries(state: TopicBuilderState, entries: readonly TopicThreadEntry[]): void {
  for (const entry of entries) {
    // Only hide the thread copy when its timeline copy was actually assigned to a topic.
    if (
      entry.origin === "subagent_report" &&
      entry.sourceMessageId &&
      state.projectedAgentMessageIds.has(entry.sourceMessageId)
    ) {
      continue;
    }

    const target =
      entry.origin === "subagent_report"
        ? matchReportHint(state, entry)
        : (findMatchingTopic(state, entry) ?? matchHistoricalUserFollowup(state, entry));
    if (!target) {
      recordUnmatchedRef(state, {
        topicKey: entry.topicKey,
        taskId: entry.taskId,
        rootMessageId: entry.rootMessageId,
      });
      continue;
    }
    if (entry.origin === "subagent_report" && entry.authorAgentId && !target.leadAgentId) {
      target.leadAgentId = entry.authorAgentId;
      target.leadTitle =
        state.agentTitleById?.get(entry.authorAgentId) ?? entry.authorTitle?.trim();
    }
    const mirror = state.projectedMirroredReplies.get(entry.entryId);
    if (mirror) {
      target.replies.push(mirror.reply);
      continue;
    }
    target.replies.push({
      kind: "thread_entry",
      id: `thread:${entry.entryId}`,
      entry,
      images: state.followupImages.get(entry.entryId),
      threadSeq: entry.seq,
      seq: null,
      timestampMs: parseIsoMs(entry.updatedAt || entry.createdAt),
      isUnread: false,
    });
  }
}

function attachPendingInboxItems(
  state: TopicBuilderState,
  inboxItems: readonly PendingSubagentInboxItem[],
): void {
  for (const inboxItem of inboxItems) {
    const hasExplicitRef = Boolean(inboxItem.taskId || inboxItem.rootMessageId);
    if (
      !hasExplicitRef &&
      state.delegations.some((delegation) =>
        sameChild(delegation, inboxItem.agentId, inboxItem.serverId, state.localServerId),
      )
    )
      continue;
    const target = hasExplicitRef ? matchReportHint(state, inboxItem) : undefined;
    if (target) {
      target.pendingInboxItems.push(inboxItem);
    } else if (hasExplicitRef) {
      recordUnmatchedRef(state, {
        taskId: inboxItem.taskId,
        rootMessageId: inboxItem.rootMessageId,
      });
    }
  }
}

function attachLinkedTodos(state: TopicBuilderState, todos: readonly WorkspaceTodoItem[]): void {
  for (const todo of todos) {
    if (!todo.source) continue;
    const target = findMatchingTopic(state, {
      topicKey: todo.source.topicKey,
      taskId: todo.source.taskId,
      rootMessageId: todo.source.rootMessageId,
    });
    if (target && matchesTodoTarget(todo, target)) {
      target.linkedTodos.push(todo);
    }
  }
}

function deduplicateDurableItems(
  durableItems: readonly WorkspaceDurableItem[],
): WorkspaceDurableItem[] {
  const latestByAddress = new Map<string, WorkspaceDurableItem>();
  for (const durable of durableItems) {
    if (!durable.requestId) continue;
    const key = JSON.stringify([durable.workspaceId, durable.requestId]);
    const previous = latestByAddress.get(key);
    if (!previous || previous.revision <= durable.revision) {
      latestByAddress.set(key, durable);
    }
  }
  return [...latestByAddress.values()];
}

function isDurableCompatibleWithTopic(
  durable: WorkspaceDurableItem,
  unit: MutableTopicUnit,
): boolean {
  const explicitTaskId = extractHintTaskId(durable);
  if (explicitTaskId && unit.taskId && explicitTaskId !== unit.taskId) return false;
  if (
    durable.topicKey &&
    durable.topicKey.startsWith("task:") &&
    durable.topicKey !== unit.topicKey
  ) {
    return false;
  }
  if (durable.rootMessageId && unit.rootMessageId && durable.rootMessageId !== unit.rootMessageId) {
    return false;
  }
  return true;
}

function attachDurableItems(
  state: TopicBuilderState,
  durableItems: readonly WorkspaceDurableItem[],
): void {
  const unitByDecisionRequestId = new Map<string, MutableTopicUnit | null>();
  for (const unit of state.topics) {
    if (unit.redirectedTargetUnit) continue;
    const refRequestId = getTaskDecisionRequestId(unit.task);
    if (!refRequestId) continue;
    unitByDecisionRequestId.set(
      refRequestId,
      unitByDecisionRequestId.has(refRequestId) ? null : unit,
    );
  }

  for (const durable of deduplicateDurableItems(durableItems)) {
    const hasExplicitRef = Boolean(durable.topicKey || durable.taskId || durable.rootMessageId);
    const refTarget = unitByDecisionRequestId.get(durable.requestId) ?? undefined;
    let target: MutableTopicUnit | undefined;
    if (hasExplicitRef) {
      target = findMatchingTopic(state, {
        topicKey: durable.topicKey,
        taskId: durable.taskId,
        rootMessageId: durable.rootMessageId,
      });
      if (!target && refTarget && isDurableCompatibleWithTopic(durable, refTarget)) {
        target = refTarget;
      }
    } else if (refTarget) {
      target = refTarget;
    }
    if (target) {
      target.linkedDurableItems.push(durable);
    } else if (hasExplicitRef) {
      recordUnmatchedRef(state, {
        topicKey: durable.topicKey,
        taskId: durable.taskId,
        rootMessageId: durable.rootMessageId,
      });
    }
  }
}

function attachExternalCollections(state: TopicBuilderState, input: ProjectTopicUnitsInput): void {
  attachThreadEntries(state, input.threadEntries ?? []);
  attachPendingInboxItems(state, input.pendingInboxItems ?? []);
  attachLinkedTodos(state, input.todos ?? []);
  attachDurableItems(state, input.durableItems ?? []);
}

function isManuallyUnreadReply(
  topicRead: WorkspaceTopicReadSnapshot["topics"][number],
  markedUnreadAtMs: number,
  seq: number | null,
  sameEpoch: boolean,
  timestampMs: number,
): boolean {
  if (seq === null) {
    return timestampMs > topicRead.readUpToTimestampMs || timestampMs >= markedUnreadAtMs;
  }
  if (sameEpoch && topicRead.readUpToSeq >= 0) return seq > topicRead.readUpToSeq;
  return timestampMs >= topicRead.readUpToTimestampMs;
}

/**
 * Evaluates unread status for a single reply while keeping the main-timeline `seq` domain strictly
 * isolated from mirrored `thread_entry` items (which always carry `seq: null` and compare by
 * `timestampMs` against `watermarkTimestampMs` / `topicRead.readUpToTimestampMs`).
 */
function computeReplyUnread(input: {
  id: string;
  epoch: string | null;
  seq: number | null;
  timestampMs: number;
  topicKey: string;
  readSnapshot: WorkspaceTopicReadSnapshot | null | undefined;
  legacyReadScope: TopicInboxReadScope | undefined;
  agentRequiresAttention: boolean;
  isLatestTopic: boolean;
}): boolean {
  const { readSnapshot, legacyReadScope, topicKey, seq, timestampMs, epoch, id } = input;
  if (readSnapshot) {
    const topicRead = readSnapshot.topics.find((entry) => entry.topicKey === topicKey);
    const sameEpoch = epoch !== null && readSnapshot.watermarkEpoch === epoch;
    if (topicRead && topicRead.markedUnreadAtMs !== null) {
      return isManuallyUnreadReply(
        topicRead,
        topicRead.markedUnreadAtMs,
        seq,
        sameEpoch,
        timestampMs,
      );
    }
    if (seq !== null) {
      const effectiveReadSeq = Math.max(readSnapshot.watermarkSeq, topicRead?.readUpToSeq ?? -1);
      const timelineReadAt = Math.max(
        readSnapshot.watermarkTimelineTimestampMs ?? 0,
        topicRead?.readUpToTimelineTimestampMs ?? 0,
      );
      return (
        !(sameEpoch && seq <= effectiveReadSeq) &&
        !(timelineReadAt > 0 && timestampMs <= timelineReadAt)
      );
    }
    const effectiveReadTs = Math.max(
      readSnapshot.watermarkTimestampMs,
      topicRead?.readUpToTimestampMs ?? 0,
    );
    return effectiveReadTs > 0 ? timestampMs > effectiveReadTs : true;
  }

  if (legacyReadScope) {
    return !isTopicInboxItemRead(legacyReadScope, { id, epoch, seq, timestampMs });
  }

  return input.agentRequiresAttention && input.isLatestTopic;
}

function hasMigratedLegacyTaskQuestion(unit: MutableTopicUnit): boolean {
  return Boolean(
    unit.task &&
    unit.linkedDurableItems.some((item) => matchesMigratedLegacyTaskQuestion(item, unit.task)),
  );
}

function resolveActiveBlockingPrompt(unit: MutableTopicUnit): TopicBlockingPrompt | null {
  const pendingDurables = unit.linkedDurableItems.filter((item) => item.status === "pending");
  const taskDecisionRequestId = getTaskDecisionRequestId(unit.task);
  const preferredDurable =
    (taskDecisionRequestId
      ? pendingDurables.find(
          (item) =>
            item.requestId === taskDecisionRequestId &&
            canDecideDurableItemInTopic(item, unit.taskId, unit.task),
        )
      : undefined) ??
    pendingDurables.find((item) => canDecideDurableItemInTopic(item, unit.taskId, unit.task)) ??
    (taskDecisionRequestId
      ? pendingDurables.find((item) => item.requestId === taskDecisionRequestId)
      : undefined) ??
    pendingDurables.find((item) => item.kind === "decision" || item.kind === "acceptance") ??
    pendingDurables[0];
  if (preferredDurable) {
    return {
      kind: "durable_item",
      item: preferredDurable,
      canDecideInTopic: canDecideDurableItemInTopic(preferredDurable, unit.taskId, unit.task),
    };
  }
  // When a task carries decisionRef (or a migrated legacy_task_question durable item already arrived),
  // the durable item is the single source of truth; never fall back to the legacy blockingQuestion projection.
  if (taskDecisionRequestId || hasMigratedLegacyTaskQuestion(unit)) {
    return null;
  }
  // COMPAT(taskDecisionRef): added in v0.20.0, remove legacy blockingQuestion fallback
  // after 2027-06-01 once daemon floor emits decisionRef on tasks.
  const blockingQuestion = unit.task?.blockingQuestion?.trim();
  if (unit.task && blockingQuestion && !TERMINAL_TASK_STATUSES.has(unit.task.status)) {
    return {
      kind: "task_blocking_question",
      taskId: unit.task.taskId,
      question: blockingQuestion,
      blockingQuestionGeneration: unit.task.blockingQuestionGeneration,
      options: extractQuickReplyOptions(blockingQuestion),
    };
  }
  return null;
}

function resolveTopicFileConflicts(unit: MutableTopicUnit): WorkspaceTaskFileConflict[] {
  if (!unit.task || TERMINAL_TASK_STATUSES.has(unit.task.status)) return [];
  return unit.task.fileConflicts ? [...unit.task.fileConflicts] : [];
}

function isTopicBlocked(
  unit: MutableTopicUnit,
  latestReport: Extract<TopicReplyItem, { kind: "subagent_report" }> | undefined,
  latestOutcome: TopicReplyItem | undefined,
  activeBlockingPrompt: TopicBlockingPrompt | null,
): boolean {
  if (unit.linkedPermissions.length > 0) return true;
  if (activeBlockingPrompt !== null) return true;
  if (latestReport?.status === "blocked" || latestReport?.status === "permission-required") {
    return true;
  }
  if (
    latestOutcome?.kind === "thread_entry" &&
    latestOutcome.entry.origin === "subagent_report" &&
    latestOutcome.entry.reportStatus === "blocked"
  ) {
    return true;
  }
  // COMPAT(taskDecisionRef): added in v0.20.0, remove after 2027-06-01 once daemon floor emits decisionRef on tasks.
  return (
    unit.task?.status === "awaiting_decision" &&
    !getTaskDecisionRequestId(unit.task) &&
    !hasMigratedLegacyTaskQuestion(unit)
  );
}

function isOutcomeReply(reply: TopicReplyItem): boolean {
  if (reply.kind === "main_progress" || reply.kind === "attributed_user_message") return false;
  if (reply.kind === "main_conclusion" || reply.kind === "subagent_report") return true;
  if (reply.entry.role === "agent_reply") return true;
  return (
    reply.entry.status === "error" ||
    reply.entry.status === "running" ||
    reply.entry.status === "queued"
  );
}

function isCompletedOutcome(reply: TopicReplyItem | undefined): boolean {
  if (!reply || reply.kind === "main_progress" || reply.kind === "attributed_user_message") {
    return false;
  }
  if (reply.kind === "main_conclusion") return true;
  if (reply.kind === "subagent_report") {
    return reply.status === "completed" || reply.status === "finished";
  }
  return reply.entry.role === "agent_reply" && reply.entry.status === "completed";
}

function isActiveDispatchOutcome(reply: TopicReplyItem | undefined): boolean {
  return Boolean(
    reply &&
    reply.kind === "thread_entry" &&
    (reply.entry.status === "running" || reply.entry.status === "queued"),
  );
}

function resolveUnitActiveTurnOwnership(input: {
  unit: MutableTopicUnit;
  lastTurn: TopicTurn | undefined;
  isLatestTopic: boolean;
  hasStreamItems: boolean;
}): { ownsActiveTurn: boolean; activeTurnSettled: boolean; isInitialTurn: boolean } {
  const { unit, lastTurn, isLatestTopic, hasStreamItems } = input;
  if (!hasStreamItems || !lastTurn) {
    return {
      ownsActiveTurn: isLatestTopic,
      activeTurnSettled: unit.replies.some(
        (reply) => reply.kind === "main_conclusion" || reply.kind === "subagent_report",
      ),
      isInitialTurn: true,
    };
  }
  const activeTurnSettled = lastTurn.hasConclusion || lastTurn.hasDelegation;
  const isInitialTurn = lastTurn.initialPromptUnits.has(unit);
  if (lastTurn.hasAuthoritativeStamp) {
    return {
      ownsActiveTurn: lastTurn.stampedTopics.has(unit),
      activeTurnSettled,
      isInitialTurn,
    };
  }
  // COMPAT(timelineTopicAttribution): added in v0.19.0, remove trigger/report turn-ownership
  // inference after 2027-06-01 once daemon floor emits authoritative topic stamps.
  if (lastTurn.reportOnly) {
    return {
      ownsActiveTurn: lastTurn.reportTopic === unit,
      activeTurnSettled,
      isInitialTurn: false,
    };
  }
  if (lastTurn.humanTriggerTopic) {
    return {
      ownsActiveTurn: lastTurn.humanTriggerTopic === unit,
      activeTurnSettled,
      isInitialTurn,
    };
  }
  return {
    ownsActiveTurn: false,
    activeTurnSettled,
    isInitialTurn,
  };
}

function isTopicDispatching(input: {
  unit: MutableTopicUnit;
  delegations: readonly ObservedDelegation[];
  latestOutcome: TopicReplyItem | undefined;
  lastTurn: TopicTurn | undefined;
  hasStreamItems: boolean;
  isLatestTopic: boolean;
  isTurnActive: boolean;
}): boolean {
  const taskStatus = input.unit.task?.status;
  if (taskStatus === "in_progress" || taskStatus === "analyzing" || taskStatus === "verifying") {
    return true;
  }
  if (isActiveDispatchOutcome(input.latestOutcome)) {
    return true;
  }
  if (!input.isTurnActive) return false;
  const ownership = resolveUnitActiveTurnOwnership({
    unit: input.unit,
    lastTurn: input.lastTurn,
    isLatestTopic: input.isLatestTopic,
    hasStreamItems: input.hasStreamItems,
  });
  if (!ownership.ownsActiveTurn || ownership.activeTurnSettled) return false;
  if (ownership.isInitialTurn && input.delegations.length > 0) return false;
  return true;
}

function hasUnrecoveredError(
  unit: MutableTopicUnit,
  latestOutcome: TopicReplyItem | undefined,
): boolean {
  if (latestOutcome) {
    if (latestOutcome.kind === "thread_entry") {
      return latestOutcome.entry.status === "error";
    }
    if (latestOutcome.kind === "subagent_report") {
      return latestOutcome.status === "error";
    }
    // A newer main_conclusion supersedes earlier failed attempts.
    return false;
  }
  return unit.task?.verificationState === "failed";
}

function isTopicInterrupted(
  unit: MutableTopicUnit,
  latestOutcome: TopicReplyItem | undefined,
): boolean {
  // Any active retry or subsequent completed reply clears a historical interruption.
  if (isActiveDispatchOutcome(latestOutcome)) return false;

  if (unit.latestCanceledTurnTimestampMs !== null) {
    const canceledTs = unit.latestCanceledTurnTimestampMs;
    const supersededByLaterCompletion =
      isCompletedOutcome(latestOutcome) &&
      latestOutcome !== undefined &&
      latestOutcome.timestampMs > canceledTs;
    if (!supersededByLaterCompletion) return true;
  }

  if (latestOutcome) {
    if (latestOutcome.kind === "subagent_report" && latestOutcome.status === "closed") {
      return true;
    }
    if (isCompletedOutcome(latestOutcome)) {
      const taskCanceledAtMs = unit.task ? parseIsoMs(unit.task.updatedAt, 0) : 0;
      if (unit.task?.status === "canceled" && taskCanceledAtMs > latestOutcome.timestampMs) {
        return true;
      }
      return false;
    }
  }

  if (unit.task?.status === "canceled") return true;
  if (unit.task?.latestProgress?.kind === "turn_canceled") return true;
  return false;
}

function findLatestReplyByActivity(
  replies: readonly TopicReplyItem[],
  matches: (reply: TopicReplyItem) => boolean,
): TopicReplyItem | undefined {
  let latest: TopicReplyItem | undefined;
  for (const reply of replies) {
    if (!matches(reply)) continue;
    if (!latest || reply.timestampMs >= latest.timestampMs) latest = reply;
  }
  return latest;
}

function resolveTopicLifecycleStatus(input: {
  unit: MutableTopicUnit;
  delegations: readonly ObservedDelegation[];
  localServerId?: string;
  replies: readonly TopicReplyItem[];
  activeBlockingPrompt: TopicBlockingPrompt | null;
  hasUnread: boolean;
  lastTurn: TopicTurn | undefined;
  hasStreamItems: boolean;
  isLatestTopic: boolean;
  isTurnActive: boolean;
}): TopicLifecycleStatus | null {
  const { unit, replies, activeBlockingPrompt, hasUnread, delegations, localServerId } = input;
  const latestReport = replies
    .toReversed()
    .find(
      (reply): reply is Extract<TopicReplyItem, { kind: "subagent_report" }> =>
        reply.kind === "subagent_report",
    );
  const latestOutcome = findLatestReplyByActivity(unit.replies, isOutcomeReply);

  if (isTopicBlocked(unit, latestReport, latestOutcome, activeBlockingPrompt)) return "blocked";
  if (
    isTopicDispatching({
      unit,
      delegations,
      latestOutcome,
      lastTurn: input.lastTurn,
      hasStreamItems: input.hasStreamItems,
      isLatestTopic: input.isLatestTopic,
      isTurnActive: input.isTurnActive,
    })
  ) {
    return "dispatching";
  }
  if (hasUnrecoveredError(unit, latestOutcome)) return "error";
  if (isTopicInterrupted(unit, latestOutcome)) return "interrupted";
  if (unit.pendingInboxItems.length > 0) return "aggregating";
  if (unit.task?.status === "completed") return hasUnread ? "unread" : "completed";

  const dispatchStates = delegations.map((delegation) => {
    const { runtime, turnId } = delegation;
    const reported = replies.some(
      (reply) =>
        reply.kind === "subagent_report" &&
        reply.status === "completed" &&
        reply.reportMessageId !== undefined &&
        delegation.explicitReportIds.has(reply.reportMessageId) &&
        sameChild(delegation, reply.senderId, reply.senderServerId, localServerId),
    );
    if (delegation.persisted) return delegation.persisted.status;
    if (reported) return "completed";
    // The accepted tool result identifies this exact queued request. A child's
    // running status only applies after its timeline links the request to a turn.
    if (!turnId || !runtime) return "queued";
    if (runtime.turn.phase === "open") {
      if (!runtime.turn.turnId) return "unknown";
      return runtime.turn.turnId === turnId ? "running" : "ended";
    }
    return runtime.status === "idle" || runtime.status === "closed" ? "ended" : "unknown";
  });
  if (dispatchStates.some((status) => status === "queued" || status === "running"))
    return "dispatching";
  if (hasUnread) return "unread";
  if (dispatchStates.length > 0) {
    if (dispatchStates.every((status) => status === "completed")) return "completed";
    if (dispatchStates.some((status) => status === "error")) return "error";
    if (dispatchStates.some((status) => status === "interrupted")) return "interrupted";
    if (dispatchStates.every((status) => status === "ended" || status === "completed"))
      return "awaitingReport";
    return null;
  }
  if (
    replies.some(
      (reply) =>
        reply.kind === "main_conclusion" ||
        (reply.kind === "thread_entry" &&
          reply.entry.role === "agent_reply" &&
          reply.entry.routedAgentId === reply.entry.mainAgentId &&
          reply.entry.status === "completed"),
    )
  )
    return "replied";
  return null;
}

function resolveRetryCandidate(
  replies: readonly TopicReplyItem[],
  lifecycleStatus: TopicLifecycleStatus | null,
): TopicRetryCandidate | null {
  if (lifecycleStatus !== "error" && lifecycleStatus !== "interrupted") return null;
  const latestFollowup = findLatestReplyByActivity(
    replies,
    (reply) => reply.kind === "thread_entry" && reply.entry.role === "user_followup",
  );
  if (latestFollowup?.kind !== "thread_entry" || latestFollowup.entry.retryable !== true) {
    return null;
  }
  return { entryId: latestFollowup.entry.entryId, text: latestFollowup.entry.text };
}

function maxSeqValue(current: number | null, candidate: number | null): number | null {
  if (typeof candidate !== "number") return current;
  return current === null ? candidate : Math.max(current, candidate);
}

function repliesInTimelineOrder(unit: MutableTopicUnit): readonly TopicReplyItem[] {
  if (!unit.mirroredReplySlots) return unit.replies;

  // Only restore positions for replies that resolved to this topic after all bindings were known.
  const attachedReplies = new Set(unit.replies);
  const slots = unit.mirroredReplySlots.filter(({ reply }) => attachedReplies.has(reply));
  if (slots.length === 0) return unit.replies;

  // Preserve the original attachment order in unit.replies for lifecycle and retry calculations.
  const movedReplies = new Set<TopicReplyItem>(slots.map(({ reply }) => reply));
  const remaining = unit.replies.filter((reply) => !movedReplies.has(reply));
  const ordered: TopicReplyItem[] = [];
  let index = 0;
  for (const { beforeIndex, reply } of slots) {
    for (; index < beforeIndex; index += 1) ordered.push(remaining[index]!);
    ordered.push(reply);
  }
  for (; index < remaining.length; index += 1) ordered.push(remaining[index]!);
  return ordered;
}

function sortRepliesChronologically(
  replies: readonly TopicReplyItem[],
  sameTimeFollowupByReply: ReadonlyMap<TopicReplyItem, string>,
): TopicReplyItem[] {
  const firstAnswerIndexByFollowup = new Map<string, number>();
  for (const [index, reply] of replies.entries()) {
    const followupId = sameTimeFollowupByReply.get(reply);
    if (followupId && !firstAnswerIndexByFollowup.has(followupId)) {
      firstAnswerIndexByFollowup.set(followupId, index);
    }
  }

  return replies
    .map((reply, index) => {
      let orderTimestampMs = reply.timestampMs;
      let orderIndex = index;
      // A follow-up's status updates count as activity but must not move the prompt in the conversation.
      if (reply.kind === "thread_entry" && reply.entry.role === "user_followup") {
        orderTimestampMs = parseIsoMs(reply.entry.createdAt, reply.timestampMs);
        const firstAnswerIndex = firstAnswerIndexByFollowup.get(reply.entry.entryId);
        if (firstAnswerIndex !== undefined && firstAnswerIndex < index) {
          // Make room before the first answer while keeping all other tie positions fixed.
          orderIndex = firstAnswerIndex - 0.5;
        }
      }
      return { reply, orderIndex, orderTimestampMs };
    })
    .sort((left, right) => {
      return left.orderTimestampMs - right.orderTimestampMs || left.orderIndex - right.orderIndex;
    })
    .map((entry) => entry.reply);
}

function getDelegationLead(
  unit: MutableTopicUnit,
  delegations: readonly ObservedDelegation[],
  localServerId?: string,
) {
  const lead =
    delegations.find(
      ({ agentId, serverId }) =>
        agentId === unit.leadAgentId && serverId === (unit.leadServerId ?? localServerId),
    ) ?? (unit.task?.leadAgentId ? undefined : delegations[0]);
  if (!lead) return;
  return {
    leadAgentId: lead.agentId,
    leadServerId: lead.serverId,
    leadTitle: lead.runtime?.title?.trim() || lead.persisted?.title?.trim() || unit.leadTitle,
  };
}

function formatRedirectTargetTitle(target: MutableTopicUnit): string {
  const raw = (target.task?.title?.trim() || target.rootPrompt.text.trim()).replace(/\s+/g, " ");
  if (!raw) return target.topicKey;
  return raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
}

function finalizeTopicUnit(input: {
  unit: MutableTopicUnit;
  delegations: readonly ObservedDelegation[];
  lastTurn: TopicTurn | undefined;
  isLatestTopic: boolean;
  projectionInput: ProjectTopicUnitsInput;
  watermark: TopicWatermarkSnapshot;
  sameTimeFollowupByReply: ReadonlyMap<TopicReplyItem, string>;
}): TopicUnit {
  const { unit, delegations, lastTurn, isLatestTopic, projectionInput, watermark } = input;

  watermark.maxSeq = maxSeqValue(watermark.maxSeq, unit.rootPrompt.seq);
  watermark.maxTimestampMs = Math.max(watermark.maxTimestampMs, unit.rootPrompt.timestampMs);
  if (unit.rootPrompt.epoch) {
    watermark.epoch = unit.rootPrompt.epoch;
  }

  if (unit.redirectedTargetUnit) {
    const target = unit.redirectedTargetUnit;
    return {
      topicKey: unit.topicKey,
      rootItemId: unit.rootItemId,
      rootMessageId: unit.rootMessageId,
      rootPrompt: unit.rootPrompt,
      task: null,
      processSteps: [],
      replies: [],
      pendingInboxItems: [],
      linkedTodos: [],
      linkedDurableItems: [],
      linkedPermissions: [],
      fileConflicts: [],
      activeBlockingPrompt: null,
      unreadReplyCount: 0,
      firstUnreadReplyIndex: null,
      isMarkedUnread: false,
      hasUnread: false,
      latestSeq: unit.rootPrompt.seq,
      latestTimestampMs: unit.rootPrompt.timestampMs,
      latestEpoch: unit.rootPrompt.epoch,
      lifecycleStatus: null,
      retryCandidate: null,
      redirectedTo: {
        topicKey: target.topicKey,
        ...(target.taskId ? { taskId: target.taskId } : {}),
        ...(target.rootMessageId ? { rootMessageId: target.rootMessageId } : {}),
        title: formatRedirectTargetTitle(target),
        mode: unit.redirectedMode ?? "attach",
      },
    };
  }

  const topicReadEntry = projectionInput.readSnapshot?.topics.find(
    (entry) => entry.topicKey === unit.topicKey,
  );
  const isMarkedUnread = Boolean(topicReadEntry && topicReadEntry.markedUnreadAtMs !== null);

  let unreadReplyCount = 0;
  let firstUnreadReplyIndex: number | null = null;
  let latestSeq: number | null = unit.rootPrompt.seq;
  let latestTimestampMs = unit.rootPrompt.timestampMs;
  let latestEpoch: string | null = unit.rootPrompt.epoch;

  const orderedReplies = sortRepliesChronologically(
    repliesInTimelineOrder(unit),
    input.sameTimeFollowupByReply,
  );

  const replies: TopicReplyItem[] = [];
  for (let replyIndex = 0; replyIndex < orderedReplies.length; replyIndex += 1) {
    const reply = orderedReplies[replyIndex]!;
    const replyEpoch = reply.kind === "thread_entry" ? null : reply.epoch;
    if (replyEpoch) {
      latestEpoch = replyEpoch;
      watermark.epoch = replyEpoch;
    }
    if (reply.kind !== "thread_entry") {
      latestSeq = maxSeqValue(latestSeq, reply.seq);
      watermark.maxSeq = maxSeqValue(watermark.maxSeq, reply.seq);
    }
    latestTimestampMs = Math.max(latestTimestampMs, reply.timestampMs);
    watermark.maxTimestampMs = Math.max(watermark.maxTimestampMs, reply.timestampMs);

    const isUserFollowup =
      reply.kind === "attributed_user_message" ||
      (reply.kind === "thread_entry" && reply.entry.role === "user_followup");
    const isUnread = isUserFollowup
      ? false
      : computeReplyUnread({
          id: reply.id,
          epoch: replyEpoch,
          seq: reply.seq,
          timestampMs: reply.timestampMs,
          topicKey: unit.topicKey,
          readSnapshot: projectionInput.readSnapshot,
          legacyReadScope: projectionInput.legacyReadScope,
          agentRequiresAttention: Boolean(projectionInput.agentRequiresAttention),
          isLatestTopic,
        });

    if (isUnread) {
      unreadReplyCount += 1;
      if (firstUnreadReplyIndex === null) firstUnreadReplyIndex = replyIndex;
      watermark.fallbackItemIds.push(reply.id);
    }
    replies.push(Object.assign({}, reply, { isUnread }));
  }

  const hasUnread = unreadReplyCount > 0 || isMarkedUnread;
  const fileConflicts = resolveTopicFileConflicts(unit);
  const activeBlockingPrompt = resolveActiveBlockingPrompt(unit);
  const lifecycleStatus = resolveTopicLifecycleStatus({
    unit,
    delegations,
    localServerId: projectionInput.localServerId,
    replies,
    activeBlockingPrompt,
    hasUnread,
    lastTurn,
    hasStreamItems: projectionInput.items.length > 0,
    isLatestTopic,
    isTurnActive: Boolean(projectionInput.isTurnActive),
  });
  const retryCandidate = resolveRetryCandidate(unit.replies, lifecycleStatus);
  return {
    ...unit,
    ...getDelegationLead(unit, delegations, projectionInput.localServerId),
    replies,
    fileConflicts,
    activeBlockingPrompt,
    unreadReplyCount,
    firstUnreadReplyIndex,
    isMarkedUnread,
    hasUnread,
    latestSeq,
    latestTimestampMs,
    latestEpoch,
    lifecycleStatus,
    retryCandidate,
  };
}

function loadedAssistantSourceIds(items: readonly StreamItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind !== "assistant_message") continue;
    ids.add(item.id);
    if (item.messageId) ids.add(item.messageId);
  }
  return ids;
}

function indexThreadEntries(
  entries: readonly TopicThreadEntry[],
  assistantIds: ReadonlySet<string> | null,
) {
  const userFollowupBySourceMessageId = new Map<string, TopicThreadEntry>();
  const mirroredReplyBySourceMessageId = new Map<string, TopicThreadEntry>();
  const attributedFromTopicKeys = new Set<string>();
  const unmatchedUserFollowups: TopicThreadEntry[] = [];
  const unmatchedAgentReplies: TopicThreadEntry[] = [];

  for (const entry of entries) {
    if (entry.attributedFromTopicKey && entry.attributedFromTopicKey !== entry.topicKey) {
      attributedFromTopicKeys.add(entry.attributedFromTopicKey);
    }
    if (entry.role === "user_followup") {
      if (entry.sourceMessageId) userFollowupBySourceMessageId.set(entry.sourceMessageId, entry);
      unmatchedUserFollowups.push(entry);
    } else if (entry.role === "agent_reply" && entry.routedAgentId === entry.mainAgentId) {
      if (entry.sourceMessageId) {
        mirroredReplyBySourceMessageId.set(entry.sourceMessageId, entry);
        if (assistantIds?.has(entry.sourceMessageId)) continue;
      }
      unmatchedAgentReplies.push(entry);
    }
  }

  return {
    userFollowupBySourceMessageId,
    mirroredReplyBySourceMessageId,
    attributedFromTopicKeys,
    unmatchedUserFollowups,
    unmatchedAgentReplies,
  };
}

function sortTopicsChronologically(topics: readonly MutableTopicUnit[]): MutableTopicUnit[] {
  return topics
    .map((unit, index) => ({ unit, index }))
    .sort((left, right) => {
      if (left.unit.rootPrompt.timestampMs !== right.unit.rootPrompt.timestampMs) {
        return left.unit.rootPrompt.timestampMs - right.unit.rootPrompt.timestampMs;
      }
      return left.index - right.index;
    })
    .map(({ unit }) => unit);
}

function indexTasksByRoot(tasks: readonly WorkspaceTaskSummary[]) {
  const taskById = new Map<string, WorkspaceTaskSummary>();
  for (const task of tasks) {
    const previous = taskById.get(task.taskId);
    if (!previous || Date.parse(previous.updatedAt) <= Date.parse(task.updatedAt)) {
      taskById.set(task.taskId, task);
    }
  }
  const tasksByRootMessageId = new Map<string, WorkspaceTaskSummary[]>();
  for (const task of taskById.values()) {
    if (!task.rootMessageId) continue;
    const list = tasksByRootMessageId.get(task.rootMessageId);
    if (list) list.push(task);
    else tasksByRootMessageId.set(task.rootMessageId, [task]);
  }
  return { taskById, tasksByRootMessageId };
}

function ingestTopicTurns(state: TopicBuilderState, items: readonly StreamItem[]): void {
  for (let first = 0; first < items.length; ) {
    let end = first + 1;
    while (end < items.length && !startsNewTurn(items[end]!, items[end - 1]!)) {
      end += 1;
    }
    const turn = startTopicTurn(state, items, first, end);
    if (turn.reportOnly) state.activeMainFollowup = undefined;
    for (let index = first; index < end; index += 1) {
      ingestStreamItem(state, items[index]!, turn);
    }
    state.lastTurn = turn;
    first = end;
  }
}

export function projectTopicUnits(input: ProjectTopicUnitsInput): TopicProjectionResult {
  const { taskById, tasksByRootMessageId } = indexTasksByRoot(input.tasks ?? []);

  const threadEntries = input.threadEntries ?? [];
  const assistantIds = threadEntries.length > 0 ? loadedAssistantSourceIds(input.items) : null;
  const indexed = indexThreadEntries(threadEntries, assistantIds);
  const attributedBySourceMessageId = indexAnchorAttributions(input.topicAnchors ?? []);

  const state: TopicBuilderState = {
    topics: [],
    byTaskId: new Map(),
    unitsByRootMessageId: new Map(),
    byTopicKey: new Map(),
    attributedBySourceMessageId,
    redirectedToUnit: new Map(),
    taskById,
    tasksByRootMessageId,
    ...indexed,
    projectedAgentMessageIds: new Set(),
    consumedFollowupEntryIds: new Set(),
    followupImages: new Map(),
    sameTimeFollowupByReply: new Map(),
    projectedMirroredReplies: new Map(),
    pendingDispatches: new Map(),
    settledDispatches: new Set(),
    consumedReplyEntryIds: new Set(),
    unmatchedExplicitRefs: [],
    activeTopic: undefined,
    activeMainFollowup: undefined,
    lastTurn: undefined,
    fallbackSenderTitle: input.fallbackSenderTitle ?? "Subagent",
    agentTitleById: input.agentTitleById,
    localServerId: input.localServerId,
    readAgentRuntime: input.readAgentRuntime,
    delegations: indexDelegations(input),
  };

  if (input.topicAnchors && input.topicAnchors.length > 0) {
    seedTopicsFromAnchors(state, input.topicAnchors);
  }
  ingestTopicTurns(state, input.items);
  attachExternalCollections(state, input);

  if (input.topicAnchors && input.topicAnchors.length > 0 && state.topics.length > 1) {
    state.topics = sortTopicsChronologically(state.topics);
  }

  const watermark: TopicWatermarkSnapshot = {
    epoch: input.readSnapshot?.watermarkEpoch ?? null,
    maxSeq: null,
    maxTimestampMs: 0,
    fallbackItemIds: [],
  };

  let totalUnreadTopics = 0;
  let totalUnreadReplies = 0;
  const delegationsByUnit = new Map<MutableTopicUnit, ObservedDelegation[]>();
  for (const delegation of state.delegations) {
    const unit = findDelegationTopic(state, delegation);
    if (!unit) continue;
    const existing = delegationsByUnit.get(unit);
    if (existing) existing.push(delegation);
    else delegationsByUnit.set(unit, [delegation]);
  }
  let lastRealTopicIndex = -1;
  for (let i = state.topics.length - 1; i >= 0; i -= 1) {
    if (!state.topics[i]?.redirectedTargetUnit) {
      lastRealTopicIndex = i;
      break;
    }
  }
  const topics = state.topics.map((unit, index) => {
    const finalized = finalizeTopicUnit({
      unit,
      delegations: delegationsByUnit.get(unit) ?? [],
      lastTurn: state.lastTurn,
      isLatestTopic: index === lastRealTopicIndex,
      projectionInput: input,
      watermark,
      sameTimeFollowupByReply: state.sameTimeFollowupByReply,
    });
    if (finalized.hasUnread) {
      totalUnreadTopics += 1;
      totalUnreadReplies += finalized.unreadReplyCount > 0 ? finalized.unreadReplyCount : 1;
    }
    return finalized;
  });

  return {
    topics,
    totalUnreadTopics,
    totalUnreadReplies,
    watermark,
    unmatchedExplicitRefs: state.unmatchedExplicitRefs,
  };
}

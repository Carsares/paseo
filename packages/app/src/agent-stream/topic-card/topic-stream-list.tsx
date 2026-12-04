import {
  matchTopicControl,
  originalPermissionKey,
  topicPermissions,
  topicWriteGuard,
  type UnlocatedPermission,
  type WatchUnlocatedPermission,
  useTopicControlObservation,
} from "./topic-control-observation";
import { useMessageImageReader } from "@/components/user-message/image-reader";
import type {
  AgentAttachment,
  TopicReplyRouteMode,
  WorkspaceTodoItem,
} from "@getpaseo/protocol/messages";
import { useQueryClient } from "@tanstack/react-query";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useShallow } from "zustand/react/shallow";
import type { ComposerAttachment } from "@/attachments/types";
import type { QuoteComposerAttachment } from "@/attachments/quote";
import { uploadFileAttachments } from "@/composer/actions";
import { isHandoffInputLocked } from "@/composer/handoff-input-lock";
import { useDraftStore } from "@/stores/draft-store";
import {
  isTopicComposerDraftSubmitting,
  resolveReplyComposerDraftKey,
  scopeCompactReplyDraftKey,
  submitActiveTopicReply,
  type TopicReplyControl,
} from "./submit-topic-reply";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useRegisterChatColumnLeftInset } from "@/chat-rail";
import { Button } from "@/components/ui/button";
import { useWorkspaceTasks } from "@/composer/workspace-task-ledger/query";
import { isNative, isWeb } from "@/constants/platform";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { useFilePicker } from "@/hooks/use-file-picker";
import { resolveContentMaxWidth, useAppSettings } from "@/hooks/use-settings";
import { useAppActivelyFocused, useAppVisible } from "@/hooks/use-app-visible";
import { getIsAppActivelyFocused, subscribeAppActiveFocus } from "@/utils/app-visibility";
import { usePaneContext } from "@/panels/pane-context";
import { useHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import {
  buildTopicInboxReadScopeKey,
  useTopicInboxReadStore,
} from "@/stores/topic-inbox-read-store";
import {
  buildTopicAgentKey,
  buildTopicDisclosureKey,
  useTopicStreamViewStore,
  type PendingTopicScrollTarget,
  type TopicAttentionTarget,
} from "@/stores/topic-stream-view-store";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import {
  useOptionalTopicMessageJumpStore,
  type TopicMessageJumpIntent,
  usePendingTopicMessageJump,
} from "@/agent-stream/topic-message-jump-store";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import { useSetWorkspaceTodoStatus, useWorkspaceTodos } from "@/todos/queries";
import {
  collectPendingTopicAttention,
  topicAttentionKey,
  type PendingTopicAttention,
} from "@/topic-read/attention";
import { TopicAttentionLayoutContext } from "@/topic-read/attention-layout";
import {
  markAllTopicsReadOnHost,
  markTopicReadOnHost,
  useWorkspaceTopicReadState,
} from "@/topic-read/queries";
import {
  applyTopicAnchorToCache,
  replyToWorkspaceTopic,
  TopicReplyRejectedError,
  useWorkspaceTopicEntries,
} from "@/topic-threads/queries";
import type { PendingPermission } from "@/types/shared";
import { generateMessageId, getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { DisclosureRow } from "../disclosure";
import { MIN_VISIBLE_ROW_OVERLAP_PX } from "../reading-anchor";
import type { DisclosureTriggerEdge, StreamViewportHandle } from "../strategy";
import { buildFullSubagentReportSourceKey } from "../subagent-reports/context";
import {
  HighlightedSubagentReportContext,
  SubagentReportDockedRail,
  SubagentReportDrawer,
  buildHighlightTargetForReport,
  buildSubagentReportCanonicalIdLookup,
  buildSubagentReportScopeKey,
  resolveSubagentReportContentGutters,
  useMeasuredPanelWidth,
  useSubagentReportsController,
  type HighlightedSubagentReportTarget,
  type SubagentReportCanonicalIdLookup,
  type SubagentReportEntry,
} from "../subagent-reports";
import {
  cancelPendingTopicReportHighlight,
  consumePendingTopicReportHighlight,
  registerPendingTopicReportHighlight,
} from "../subagent-reports/use-subagent-reports-controller";
import {
  classifyTopicCardReplies,
  getHumanPromptRootIdentity,
  isReportReply,
  projectTopicUnits,
  getTopicProjectionAgentAddresses,
  type TopicAgentRuntime,
  type TopicRedirectTarget,
  type TopicUnit,
} from "./model";
import { selectTopicCardConclusion } from "./topic-control-details";
import { useStreamTopOverlayInset } from "../top-overlay";
import { TOPIC_NAVIGATION_HEIGHT, TopicOverview } from "./topic-overview";
import {
  buildTopicOverviewItems,
  isOverviewItemVisible,
  type TopicOverviewItem,
} from "./topic-overview-model";
import {
  computeTopicReadSequence,
  isTopicElementVisibleInContainer,
  TopicThreadCard,
  type TopicLayoutRect,
  type TopicViewportBounds,
} from "./topic-thread-card";

const MAX_JUMP_HISTORY_FETCHES = 4;
// Keep the request ID if the topic view closes before the host acknowledges a retry.
const retryIntents = new Map<
  string,
  { clientMessageId: string; attachments?: AgentAttachment[] }
>();

const PENDING_FOLLOWUP_REFRESH_MS = 2_000;

function readRetryUploadNames(error: TopicReplyRejectedError): string[] | null {
  const prefix = "topic_attachments_reupload_required:";
  if (!error.message.startsWith(prefix)) return null;
  try {
    const names: unknown = JSON.parse(error.message.slice(prefix.length));
    if (Array.isArray(names) && names.length && names.every((name) => typeof name === "string"))
      return names;
  } catch {
    return null;
  }
  return null;
}

interface ActiveDisclosureHold {
  rowId: string;
  triggerEdge: DisclosureTriggerEdge;
  beforeY: number;
  beforeHeight: number;
  beforeScrollY: number;
}

function topicMatchesJumpIntent(topic: TopicUnit, jump: TopicMessageJumpIntent): boolean {
  if (topic.redirectedTo) return false;
  if (jump.itemId) {
    if (topic.rootItemId === jump.itemId) return true;
    if (topic.replies.some((reply) => reply.id === jump.itemId)) return true;
  }
  if (jump.messageId) {
    if (topic.rootMessageId === jump.messageId) return true;
    if (
      topic.replies.some(
        (reply) =>
          ((reply.kind === "main_conclusion" || reply.kind === "main_progress") &&
            reply.messageId === jump.messageId) ||
          (reply.kind === "thread_entry" && reply.entry.sourceMessageId === jump.messageId) ||
          (reply.kind === "attributed_user_message" && reply.sourceMessageId === jump.messageId),
      )
    ) {
      return true;
    }
  }
  if (jump.epoch && typeof jump.seq === "number") {
    if (topic.rootPrompt.epoch === jump.epoch && topic.rootPrompt.seq === jump.seq) return true;
    if (
      topic.replies.some(
        (reply) =>
          reply.kind !== "thread_entry" && reply.epoch === jump.epoch && reply.seq === jump.seq,
      )
    )
      return true;
  }
  return false;
}

/**
 * Matches a topic unit against a pending scroll target across `topicKey`, `taskId`, and
 * `rootMessageId` so targets recorded before a topic bound to a task (`msg:<root>` -> `task:<id>`)
 * still resolve cleanly to the upgraded topic card.
 */
export function compactTopicReplyDraftKey(
  key: string,
  target: Parameters<typeof scopeCompactReplyDraftKey>[1],
  control: Parameters<typeof scopeCompactReplyDraftKey>[2],
) {
  return control &&
    !target.decisionContext &&
    target.routeMode === "auto" &&
    !control.explicitDelegationId &&
    !control.route
    ? `${key}:unverified-recipient`
    : scopeCompactReplyDraftKey(key, target, control);
}

export function topicMatchesScrollTarget(
  topic: TopicUnit,
  target: Pick<PendingTopicScrollTarget, "topicKey" | "taskId" | "rootMessageId">,
): boolean {
  if (topic.redirectedTo) return false;
  if (topic.topicKey === target.topicKey) {
    return (
      compatibleTopicRef(target.taskId, topic.taskId) &&
      compatibleTopicRef(target.rootMessageId, topic.rootMessageId)
    );
  }
  const targetTaskId =
    target.taskId ?? (target.topicKey.startsWith("task:") ? target.topicKey.slice(5) : undefined);
  if (targetTaskId) {
    return (
      topic.taskId === targetTaskId && compatibleTopicRef(target.rootMessageId, topic.rootMessageId)
    );
  }
  if (
    target.rootMessageId &&
    (topic.rootMessageId === target.rootMessageId ||
      topic.rootItemId === target.rootMessageId ||
      topic.rootPrompt.messageId === target.rootMessageId)
  ) {
    return true;
  }
  if (target.topicKey.startsWith("msg:")) {
    const rawMsgId = target.topicKey.slice(4);
    if (
      topic.rootMessageId === rawMsgId ||
      topic.rootItemId === rawMsgId ||
      topic.rootPrompt.messageId === rawMsgId ||
      topic.rootPrompt.item?.clientMessageId === rawMsgId
    ) {
      return true;
    }
  }
  return false;
}

function compatibleTopicRef(expected?: string, actual?: string): boolean {
  return !expected || !actual || expected === actual;
}

function computeDisclosureScrollCompensation(
  hold: ActiveDisclosureHold,
  nextLayout: TopicLayoutRect,
): number | null {
  if (hold.triggerEdge === "bottom") {
    const beforeBottom = hold.beforeY + hold.beforeHeight;
    const nextBottom = nextLayout.y + nextLayout.height;
    const delta = nextBottom - beforeBottom;
    return Math.abs(delta) > 1 ? Math.max(0, hold.beforeScrollY + delta) : null;
  }
  const deltaY = nextLayout.y - hold.beforeY;
  return Math.abs(deltaY) > 1 ? Math.max(0, hold.beforeScrollY + deltaY) : null;
}

const TopicCardLayoutSlot = memo(function TopicCardLayoutSlot({
  topicKey,
  onRecordLayout,
  onClearLayout,
  children,
}: {
  topicKey: string;
  onRecordLayout: (topicKey: string, event: LayoutChangeEvent) => void;
  onClearLayout: (topicKey: string) => void;
  children: React.ReactNode;
}) {
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => onRecordLayout(topicKey, event),
    [onRecordLayout, topicKey],
  );
  useEffect(() => {
    return () => {
      onClearLayout(topicKey);
    };
  }, [onClearLayout, topicKey]);
  return <View onLayout={handleLayout}>{children}</View>;
});

export interface TopicStreamListProps {
  serverId: string;
  workspaceId: string;
  workspaceHasTopic: boolean;
  topicControl?: ReturnType<typeof useTopicControlObservation>;
  mainAgentId: string;
  streamItems: readonly StreamItem[];
  streamHead: readonly StreamItem[];
  pendingPermissions: readonly PendingPermission[];
  pendingPermissionsNode?: React.ReactNode;
  renderOriginalPermissions?: (permissions: readonly PendingPermission[]) => React.ReactNode;
  onOpenOriginalPermission?: (
    permission: UnlocatedPermission,
    watch: WatchUnlocatedPermission,
  ) => void;
  isTurnActive: boolean;
  isPaneFocused: boolean;
  /** Main Control hides raw subagent report rows inside topic cards while keeping raw TopicUnit data. */
  hideSubagentReportsInStream?: boolean;
  /** Main Control expands current topic conclusions by default instead of showing a collapsed summary preview. */
  expandConclusionsByDefault?: boolean;
  bottomClearance?: number;
  onFocusCompactComposer?: () => void;
  onErrorToast?: (message: string) => void;
}

export function parseFullSourceIdentityTuple(
  value: string,
): readonly [string, string, string] | null {
  if (!value.startsWith("[") || !value.endsWith("]")) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string" &&
      parsed[0].length > 0 &&
      parsed[1].length > 0 &&
      parsed[2].length > 0
    ) {
      return [parsed[0], parsed[1], parsed[2]];
    }
  } catch {
    return null;
  }
  return null;
}

function replyMatchesExactThreadEntryId(
  candidate: TopicUnit["replies"][number],
  threadEntryId: string,
): boolean {
  return (
    candidate.id === `thread:${threadEntryId}` ||
    (candidate.kind === "thread_entry" && candidate.entry.entryId === threadEntryId)
  );
}

function replyMatchesExactStreamItemId(
  candidate: TopicUnit["replies"][number],
  streamItemId: string,
): boolean {
  return candidate.id === streamItemId;
}

function replyMatchesFullSourceIdentity(
  candidate: TopicUnit["replies"][number],
  serverId: string,
  agentId: string,
  messageId: string,
  localServerId: string,
): boolean {
  const fullTuple = JSON.stringify([serverId, agentId, messageId]);
  if (candidate.kind === "subagent_report") {
    const host = candidate.senderServerId ?? localServerId;
    return (
      host === serverId &&
      candidate.senderId === agentId &&
      (candidate.reportMessageId === messageId || candidate.reportMessageId === fullTuple)
    );
  }
  if (candidate.kind !== "thread_entry" || candidate.entry.origin !== "subagent_report") {
    return false;
  }
  const entry = candidate.entry;
  if (entry.authorAgentId !== agentId) return false;
  if (entry.sourceMessageId === fullTuple) return true;
  if (!entry.sourceMessageId) return false;
  const entryTuple = parseFullSourceIdentityTuple(entry.sourceMessageId);
  if (entryTuple) {
    return entryTuple[0] === serverId && entryTuple[1] === agentId && entryTuple[2] === messageId;
  }
  const entryHost = entry.sourceServerId ?? localServerId;
  return entryHost === serverId && entry.sourceMessageId === messageId;
}

function extractCompleteReportIdentity(
  report: Pick<SubagentReportEntry, "sourceServerId" | "sourceAgentId" | "sourceMessageId">,
): readonly [string, string, string] | null {
  if (!report.sourceServerId || !report.sourceAgentId || !report.sourceMessageId) return null;
  const parsed = parseFullSourceIdentityTuple(report.sourceMessageId);
  if (parsed) {
    return parsed[0] === report.sourceServerId && parsed[1] === report.sourceAgentId
      ? parsed
      : null;
  }
  return [report.sourceServerId, report.sourceAgentId, report.sourceMessageId];
}

function replyConflictsWithReportExactIds(
  candidate: TopicUnit["replies"][number],
  report: Pick<SubagentReportEntry, "streamItemId" | "threadEntryId">,
): boolean {
  if (
    candidate.kind === "subagent_report" &&
    report.streamItemId !== undefined &&
    candidate.id !== report.streamItemId
  ) {
    return true;
  }
  if (
    candidate.kind === "thread_entry" &&
    report.threadEntryId !== undefined &&
    candidate.entry.entryId !== report.threadEntryId
  ) {
    return true;
  }
  return false;
}

function extractReportCorrelationId(
  report: Pick<SubagentReportEntry, "reportCorrelationId"> & { id?: string },
): string | null {
  const explicit = report.reportCorrelationId?.trim();
  if (explicit) return explicit;
  if (report.id?.startsWith("report:")) {
    const fromId = report.id.slice("report:".length).trim();
    if (fromId) return fromId;
  }
  return null;
}

function getReplyReportCorrelationId(candidate: TopicUnit["replies"][number]): string | null {
  if (candidate.kind === "subagent_report") {
    return candidate.reportCorrelationId?.trim() || null;
  }
  if (candidate.kind === "thread_entry" && candidate.entry.origin === "subagent_report") {
    return candidate.entry.reportCorrelationId?.trim() || null;
  }
  return null;
}

function replyMatchesReportSender(
  candidate: TopicUnit["replies"][number],
  report: Pick<SubagentReportEntry, "sourceServerId" | "sourceAgentId">,
  localServerId: string,
): boolean {
  if (!report.sourceAgentId) return true;
  if (candidate.kind === "subagent_report") {
    return (
      candidate.senderId === report.sourceAgentId &&
      (!report.sourceServerId ||
        (candidate.senderServerId ?? localServerId) === report.sourceServerId)
    );
  }
  if (candidate.kind === "thread_entry" && candidate.entry.origin === "subagent_report") {
    return (
      candidate.entry.authorAgentId === report.sourceAgentId &&
      (!report.sourceServerId ||
        (candidate.entry.sourceServerId ?? localServerId) === report.sourceServerId)
    );
  }
  return false;
}

function replyMatchesStrictReportCorrelation(
  candidate: TopicUnit["replies"][number],
  correlationId: string,
  report: Pick<
    SubagentReportEntry,
    "streamItemId" | "threadEntryId" | "sourceServerId" | "sourceAgentId"
  >,
  localServerId: string,
  expectedKind?: "thread_entry" | "subagent_report",
): boolean {
  if (expectedKind && candidate.kind !== expectedKind) return false;
  if (getReplyReportCorrelationId(candidate) !== correlationId) return false;
  if (!replyMatchesReportSender(candidate, report, localServerId)) return false;
  return !replyConflictsWithReportExactIds(candidate, report);
}

function findUniqueCorrelatedReply(
  replies: readonly TopicUnit["replies"][number][],
  correlationId: string,
  report: Pick<
    SubagentReportEntry,
    "streamItemId" | "threadEntryId" | "sourceServerId" | "sourceAgentId"
  >,
  localServerId: string,
): TopicUnit["replies"][number] | undefined {
  const threadMatches = replies.filter((candidate) =>
    replyMatchesStrictReportCorrelation(
      candidate,
      correlationId,
      report,
      localServerId,
      "thread_entry",
    ),
  );
  if (threadMatches.length === 1) return threadMatches[0];
  if (threadMatches.length > 1) return undefined;

  const streamMatches = replies.filter((candidate) =>
    replyMatchesStrictReportCorrelation(
      candidate,
      correlationId,
      report,
      localServerId,
      "subagent_report",
    ),
  );
  return streamMatches.length === 1 ? streamMatches[0] : undefined;
}

export function findUniqueReplyForSubagentReport(
  replies: readonly TopicUnit["replies"][number][],
  report: Pick<
    SubagentReportEntry,
    "streamItemId" | "threadEntryId" | "sourceServerId" | "sourceAgentId" | "sourceMessageId"
  > & { id?: string; reportCorrelationId?: string },
  localServerId: string,
): TopicUnit["replies"][number] | undefined {
  if (report.threadEntryId) {
    const threadMatches = replies.filter((candidate) =>
      replyMatchesExactThreadEntryId(candidate, report.threadEntryId!),
    );
    if (threadMatches.length === 1) return threadMatches[0];
    if (threadMatches.length > 1) return undefined;
  }

  if (report.streamItemId) {
    const streamMatches = replies.filter((candidate) =>
      replyMatchesExactStreamItemId(candidate, report.streamItemId!),
    );
    if (streamMatches.length === 1) return streamMatches[0];
    if (streamMatches.length > 1) return undefined;
  }

  const correlationId = extractReportCorrelationId(report);
  if (correlationId) {
    return findUniqueCorrelatedReply(replies, correlationId, report, localServerId);
  }

  const fullIdentity = extractCompleteReportIdentity(report);
  if (!fullIdentity) return undefined;
  const aliasMatches = replies.filter(
    (candidate) =>
      getReplyReportCorrelationId(candidate) === null &&
      replyMatchesFullSourceIdentity(
        candidate,
        fullIdentity[0],
        fullIdentity[1],
        fullIdentity[2],
        localServerId,
      ),
  );
  if (aliasMatches.length !== 1) return undefined;
  const matched = aliasMatches[0]!;
  return replyConflictsWithReportExactIds(matched, report) ? undefined : matched;
}

function findUniqueReplyHitAcrossTopics(
  topics: readonly TopicUnit[],
  predicate: (candidate: TopicUnit["replies"][number]) => boolean,
):
  | { status: "matched"; topic: TopicUnit; reply: TopicUnit["replies"][number] }
  | { status: "ambiguous" }
  | { status: "none" } {
  let matched: { topic: TopicUnit; reply: TopicUnit["replies"][number] } | null = null;
  for (const topic of topics) {
    for (const candidate of topic.replies) {
      if (!predicate(candidate)) continue;
      if (matched) return { status: "ambiguous" };
      matched = { topic, reply: candidate };
    }
  }
  return matched ? { status: "matched", ...matched } : { status: "none" };
}

function resolveOffscreenTopicFallbackTarget(
  topics: readonly TopicUnit[],
  report: SubagentReportEntry,
): {
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
  replyItemId?: string;
} | null {
  const exactReplyItemId =
    (report.threadEntryId ? `thread:${report.threadEntryId}` : undefined) ?? report.streamItemId;
  const fallbackTopicKey =
    report.topicKey ??
    (report.taskId ? `task:${report.taskId}` : undefined) ??
    (report.rootMessageId ? `msg:${report.rootMessageId}` : undefined);
  if (!fallbackTopicKey || !exactReplyItemId) return null;
  const matchedTopic = topics.find((topic) =>
    topicMatchesScrollTarget(topic, {
      topicKey: fallbackTopicKey,
      taskId: report.taskId,
      rootMessageId: report.rootMessageId,
    }),
  );
  return {
    topicKey: matchedTopic?.topicKey ?? fallbackTopicKey,
    taskId: matchedTopic?.taskId ?? report.taskId,
    rootMessageId: matchedTopic?.rootMessageId ?? report.rootMessageId,
    replyItemId: exactReplyItemId,
  };
}

function toResolvedTopicTarget(hit: { topic: TopicUnit; reply: TopicUnit["replies"][number] }): {
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
  replyItemId?: string;
} {
  return {
    topicKey: hit.topic.topicKey,
    taskId: hit.topic.taskId,
    rootMessageId: hit.topic.rootMessageId,
    replyItemId: hit.reply.id,
  };
}

function resolveStrictCorrelatedTopicTarget(
  activeTopics: readonly TopicUnit[],
  correlationId: string,
  report: SubagentReportEntry,
  localServerId: string,
):
  | { status: "matched"; target: ReturnType<typeof toResolvedTopicTarget> }
  | { status: "ambiguous" }
  | { status: "none" } {
  const threadHit = findUniqueReplyHitAcrossTopics(activeTopics, (candidate) =>
    replyMatchesStrictReportCorrelation(
      candidate,
      correlationId,
      report,
      localServerId,
      "thread_entry",
    ),
  );
  if (threadHit.status === "ambiguous") return { status: "ambiguous" };
  if (threadHit.status === "matched") {
    return { status: "matched", target: toResolvedTopicTarget(threadHit) };
  }

  const streamHit = findUniqueReplyHitAcrossTopics(activeTopics, (candidate) =>
    replyMatchesStrictReportCorrelation(
      candidate,
      correlationId,
      report,
      localServerId,
      "subagent_report",
    ),
  );
  if (streamHit.status === "ambiguous") return { status: "ambiguous" };
  if (streamHit.status === "matched") {
    return { status: "matched", target: toResolvedTopicTarget(streamHit) };
  }
  return { status: "none" };
}

export function resolveTopicTargetForSubagentReport(
  topics: readonly TopicUnit[],
  report: SubagentReportEntry,
  localServerId: string,
): {
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
  replyItemId?: string;
} | null {
  const activeTopics = topics.filter((topic) => !topic.redirectedTo);

  // Priority 1a: Exact mounted/projected Topic thread row (`threadEntryId`).
  // Check `threadEntryId` before `streamItemId` so a merged dual-written report never
  // self-collides when both rows are present, while preserving ambiguity protection within each ID.
  if (report.threadEntryId) {
    const threadHit = findUniqueReplyHitAcrossTopics(activeTopics, (candidate) =>
      replyMatchesExactThreadEntryId(candidate, report.threadEntryId!),
    );
    if (threadHit.status === "ambiguous") return null;
    if (threadHit.status === "matched") return toResolvedTopicTarget(threadHit);
  }

  // Priority 1b: Exact mounted/projected Timeline stream row (`streamItemId`).
  if (report.streamItemId) {
    const streamHit = findUniqueReplyHitAcrossTopics(activeTopics, (candidate) =>
      replyMatchesExactStreamItemId(candidate, report.streamItemId!),
    );
    if (streamHit.status === "ambiguous") return null;
    if (streamHit.status === "matched") return toResolvedTopicTarget(streamHit);
  }

  // Priority 1c: For explicitly correlated (`report:<corr>`) entries, ONLY match candidates with
  // the exact same `reportCorrelationId`. Never fall through to legacy `sourceMessageId` matching
  // where a sibling report with a different correlation ID could share an old source message ID.
  const correlationId = extractReportCorrelationId(report);
  if (correlationId) {
    const correlatedHit = resolveStrictCorrelatedTopicTarget(
      activeTopics,
      correlationId,
      report,
      localServerId,
    );
    if (correlatedHit.status === "ambiguous") return null;
    if (correlatedHit.status === "matched") return correlatedHit.target;
    return resolveOffscreenTopicFallbackTarget(topics, report);
  }

  // Priority 2: Legacy non-correlated reports only — unique complete source identity across
  // non-correlated candidates, guarded against same-lane row ID conflicts so offscreen colliding
  // siblings never hijack a loaded sibling and fall through to Priority 3 legal offscreen fallback.
  const fullIdentity = extractCompleteReportIdentity(report);
  if (fullIdentity) {
    const aliasHit = findUniqueReplyHitAcrossTopics(
      activeTopics,
      (candidate) =>
        getReplyReportCorrelationId(candidate) === null &&
        replyMatchesFullSourceIdentity(
          candidate,
          fullIdentity[0],
          fullIdentity[1],
          fullIdentity[2],
          localServerId,
        ),
    );
    if (aliasHit.status === "ambiguous") return null;
    if (
      aliasHit.status === "matched" &&
      !replyConflictsWithReportExactIds(aliasHit.reply, report)
    ) {
      return toResolvedTopicTarget(aliasHit);
    }
  }

  // Priority 3: Legal offscreen jump fallback when an exact reply row ID is known.
  return resolveOffscreenTopicFallbackTarget(topics, report);
}

export type HiddenReportTopicJumpTarget =
  | {
      kind: "main_conclusion";
      topicKey: string;
      taskId?: string;
      rootMessageId?: string;
      replyItemId: string;
    }
  | {
      kind: "topic_header";
      topicKey: string;
      taskId?: string;
      rootMessageId?: string;
    };

type TopicMainConclusionReply = Extract<TopicUnit["replies"][number], { kind: "main_conclusion" }>;

function toTopicHeaderTarget(target: {
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
}): HiddenReportTopicJumpTarget {
  return {
    kind: "topic_header",
    topicKey: target.topicKey,
    taskId: target.taskId,
    rootMessageId: target.rootMessageId,
  };
}

function isTopicUserFollowupReply(reply: TopicUnit["replies"][number]): boolean {
  return (
    reply.kind === "attributed_user_message" ||
    (reply.kind === "thread_entry" && reply.entry.role === "user_followup")
  );
}

function isFinishedTopicConclusionReply(
  reply: TopicUnit["replies"][number],
  options: {
    streamingConclusionId?: string;
    activeHeadIds: ReadonlySet<string> | null;
    suppressedTurnId?: string;
  },
): reply is TopicMainConclusionReply {
  if (reply.kind !== "main_conclusion") return false;
  if (reply.text.trim().length === 0 || reply.item.turnCanceled) return false;
  if (reply.item.id === options.streamingConclusionId) return false;
  if (options.activeHeadIds?.has(reply.item.id)) return false;
  return !options.suppressedTurnId || reply.item.turnId !== options.suppressedTurnId;
}

function findFinishedConclusionAfterReportInTurn(input: {
  replies: readonly TopicUnit["replies"][number][];
  reportIndex: number;
  reportTurnId: string;
  isFinishedConclusion: (reply: TopicUnit["replies"][number]) => reply is TopicMainConclusionReply;
}): TopicMainConclusionReply | null {
  const { replies, reportIndex, reportTurnId, isFinishedConclusion } = input;
  let resolvedConclusion: TopicMainConclusionReply | null = null;
  for (let index = reportIndex + 1; index < replies.length; index += 1) {
    const candidate = replies[index]!;
    if (isTopicUserFollowupReply(candidate)) break;
    if (candidate.kind !== "main_conclusion" && candidate.kind !== "main_progress") continue;
    if (candidate.item.turnId !== undefined && candidate.item.turnId !== reportTurnId) {
      if (resolvedConclusion) break;
      continue;
    }
    if (isFinishedConclusion(candidate)) {
      resolvedConclusion = candidate;
    }
  }
  return resolvedConclusion;
}

function findFinishedConclusionAfterReportWithoutTurn(input: {
  replies: readonly TopicUnit["replies"][number][];
  reportIndex: number;
  isFinishedConclusion: (reply: TopicUnit["replies"][number]) => reply is TopicMainConclusionReply;
}): TopicMainConclusionReply | null {
  const { replies, reportIndex, isFinishedConclusion } = input;
  let resolvedConclusion: TopicMainConclusionReply | null = null;
  let matchedTurnKey: string | undefined;
  for (let index = reportIndex + 1; index < replies.length; index += 1) {
    const candidate = replies[index]!;
    if (isTopicUserFollowupReply(candidate)) break;
    if (resolvedConclusion && isReportReply(candidate)) break;
    if (!isFinishedConclusion(candidate)) continue;
    const turnKey = candidate.item.turnId ?? candidate.cardTurnKey ?? candidate.id;
    if (matchedTurnKey !== undefined && matchedTurnKey !== turnKey) break;
    matchedTurnKey = turnKey;
    resolvedConclusion = candidate;
  }
  return resolvedConclusion;
}

function findMatchedReportReplyIndex(
  matchedTopic: TopicUnit,
  replyItemId: string | undefined,
  report: SubagentReportEntry,
  localServerId: string,
): { reply: TopicUnit["replies"][number]; index: number } | null {
  const matchedReply =
    (replyItemId ? matchedTopic.replies.find((reply) => reply.id === replyItemId) : undefined) ??
    findUniqueReplyForSubagentReport(matchedTopic.replies, report, localServerId);
  if (!matchedReply) return null;
  const index = matchedTopic.replies.indexOf(matchedReply);
  return index >= 0 ? { reply: matchedReply, index } : null;
}

function resolveReportStreamItemTurnId(
  items: readonly StreamItem[],
  replyId: string,
  streamItemId: string | undefined,
): string | undefined {
  const matchedItem =
    items.find((item) => item.id === replyId) ??
    (streamItemId ? items.find((item) => item.id === streamItemId) : undefined);
  return matchedItem?.turnId;
}

/**
 * Resolves the visible Topic-mode landing target for a Main Control directory click when raw
 * subagent reports are hidden inside topic cards:
 * 1. Resolves the exact report against the raw `TopicUnit` projection.
 * 2. Finds the last finished `main_conclusion` in the same turn after that report.
 * 3. Falls back to the confirmed topic card header (`topic_header`) when no reliable finished
 *    Main Control conclusion exists yet. Never returns a hidden subagent report reply ID.
 */
export function resolveHiddenReportTopicTarget(input: {
  topics: readonly TopicUnit[];
  report: SubagentReportEntry;
  localServerId: string;
  items?: readonly StreamItem[];
  streamHead?: readonly StreamItem[];
  isTurnActive?: boolean;
  streamingConclusionId?: string;
  controlTopics?: ReturnType<typeof useTopicControlObservation>["view"] extends infer V
    ? V extends { topics?: infer T }
      ? T
      : never
    : never;
}): HiddenReportTopicJumpTarget | null {
  const {
    topics,
    report,
    localServerId,
    items = [],
    streamHead = [],
    isTurnActive = false,
    streamingConclusionId,
    controlTopics,
  } = input;
  const rawTarget = resolveTopicTargetForSubagentReport(topics, report, localServerId);
  if (!rawTarget) return null;

  const matchedTopic = topics.find(
    (topic) => !topic.redirectedTo && topicMatchesScrollTarget(topic, rawTarget),
  );
  if (!matchedTopic) return toTopicHeaderTarget(rawTarget);

  const matched = findMatchedReportReplyIndex(
    matchedTopic,
    rawTarget.replyItemId,
    report,
    localServerId,
  );
  if (!matched) return toTopicHeaderTarget(matchedTopic);

  const control = matchTopicControl(controlTopics ?? null, matchedTopic);
  const { main, mainConclusion } = selectTopicCardConclusion(control, localServerId);
  const suppressedTurnId =
    mainConclusion?.resultKind === "final_body" ? undefined : main?.turn?.turnId;
  const activeHeadIds = isTurnActive ? new Set(streamHead.map((item) => item.id)) : null;

  const reportTurnId = resolveReportStreamItemTurnId(items, matched.reply.id, report.streamItemId);
  const isFinishedConclusion = (
    reply: TopicUnit["replies"][number],
  ): reply is TopicMainConclusionReply =>
    isFinishedTopicConclusionReply(reply, {
      streamingConclusionId,
      activeHeadIds,
      suppressedTurnId,
    });

  const resolvedConclusion =
    reportTurnId !== undefined
      ? findFinishedConclusionAfterReportInTurn({
          replies: matchedTopic.replies,
          reportIndex: matched.index,
          reportTurnId,
          isFinishedConclusion,
        })
      : findFinishedConclusionAfterReportWithoutTurn({
          replies: matchedTopic.replies,
          reportIndex: matched.index,
          isFinishedConclusion,
        });

  if (!resolvedConclusion) return toTopicHeaderTarget(matchedTopic);
  return {
    kind: "main_conclusion",
    topicKey: matchedTopic.topicKey,
    taskId: matchedTopic.taskId,
    rootMessageId: matchedTopic.rootMessageId,
    replyItemId: resolvedConclusion.id,
  };
}

function matchSubagentReportByReplyId(
  reports: readonly SubagentReportEntry[],
  replyId: string,
): string | null {
  const matches = reports.filter(
    (report) =>
      report.streamItemId === replyId ||
      report.threadEntryId === replyId ||
      (report.threadEntryId !== undefined && `thread:${report.threadEntryId}` === replyId) ||
      report.id === replyId,
  );
  return matches.length === 1 ? matches[0]!.id : null;
}

function renderTopicSubagentReportOverlay(
  controller: ReturnType<typeof useSubagentReportsController>,
  topOffset: number,
) {
  if (!controller.enabled) return null;
  return (
    <>
      <SubagentReportDockedRail
        docked={controller.isWideRailDocked}
        railLeft={controller.railLeft}
        railWidth={controller.railWidth}
        topOffset={topOffset}
        groups={controller.groups}
        totalCount={controller.totalCount}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
      />
      <SubagentReportDrawer
        open={controller.drawerOpen}
        onClose={controller.closeDrawer}
        groups={controller.groups}
        totalCount={controller.totalCount}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
      />
    </>
  );
}

function pendingConflictsWithResolvedReply(
  pending: HighlightedSubagentReportTarget,
  resolvedReplyId: string,
): boolean {
  if (resolvedReplyId.startsWith("thread:")) {
    return (
      pending.threadEntryId !== undefined && resolvedReplyId !== `thread:${pending.threadEntryId}`
    );
  }
  return pending.streamItemId !== undefined && resolvedReplyId !== pending.streamItemId;
}

function pendingMatchesExactReplyId(
  pending: HighlightedSubagentReportTarget,
  candidateId: string,
): boolean {
  return (
    candidateId === pending.reportId ||
    (pending.streamItemId !== undefined && candidateId === pending.streamItemId) ||
    (pending.threadEntryId !== undefined &&
      (candidateId === pending.threadEntryId || candidateId === `thread:${pending.threadEntryId}`))
  );
}

export function pendingHighlightMatchesTopicReveal(
  pending: HighlightedSubagentReportTarget,
  attention?: TopicAttentionTarget,
  resolvedReplyId?: string,
): boolean {
  if (!attention || attention.kind !== "reply") return false;
  const targetId = attention.itemId;
  const hasExactPendingRow =
    pending.streamItemId !== undefined || pending.threadEntryId !== undefined;
  const fullSourceKey = buildFullSubagentReportSourceKey(pending);
  const isAliasAttention =
    fullSourceKey !== undefined &&
    (targetId === fullSourceKey || targetId === `report:${fullSourceKey}`);

  if (resolvedReplyId !== undefined) {
    if (pendingMatchesExactReplyId(pending, resolvedReplyId)) return true;
    // Allow cross-representation unique alias landing (e.g. streamItemId -> thread:entryId)
    // only when the resolved row does not conflict with the pending target's same-lane row ID.
    if (isAliasAttention) {
      return !pendingConflictsWithResolvedReply(pending, resolvedReplyId);
    }
    if (hasExactPendingRow) return false;
  }
  if (pendingMatchesExactReplyId(pending, targetId)) return true;
  if (isAliasAttention) {
    return resolvedReplyId === undefined || !hasExactPendingRow;
  }
  return false;
}

/**
 * Normalizes a pending/landed highlight target to the verified actual row ID while preserving
 * the original directory `reportId` identity and dropping any stale cross-representation row ID.
 */
export function buildTopicJumpHighlightTarget(
  target: Pick<
    HighlightedSubagentReportTarget,
    "reportId" | "sourceServerId" | "sourceAgentId" | "sourceMessageId" | "requestId"
  >,
  resolvedReplyId: string,
): HighlightedSubagentReportTarget {
  const base: HighlightedSubagentReportTarget = {
    reportId: target.reportId,
    ...(target.sourceServerId ? { sourceServerId: target.sourceServerId } : {}),
    ...(target.sourceAgentId ? { sourceAgentId: target.sourceAgentId } : {}),
    ...(target.sourceMessageId ? { sourceMessageId: target.sourceMessageId } : {}),
    ...(target.requestId !== undefined ? { requestId: target.requestId } : {}),
  };
  if (resolvedReplyId.startsWith("thread:")) {
    return { ...base, threadEntryId: resolvedReplyId.slice("thread:".length) };
  }
  return { ...base, streamItemId: resolvedReplyId };
}

function enrichHighlightTargetWithResolvedReply(
  target: HighlightedSubagentReportTarget,
  resolvedReplyId: string,
): HighlightedSubagentReportTarget {
  return buildTopicJumpHighlightTarget(target, resolvedReplyId);
}

function mapReplyIdsToReportIds(
  reports: readonly SubagentReportEntry[],
  replyIds: readonly string[],
): string[] {
  const matchedIds: string[] = [];
  for (const replyId of replyIds) {
    const matched = matchSubagentReportByReplyId(reports, replyId);
    if (matched && !matchedIds.includes(matched)) {
      matchedIds.push(matched);
    }
  }
  return matchedIds;
}

export interface NativeWindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isNativeWindowRectVisibleInViewport(
  viewport: NativeWindowRect,
  body: NativeWindowRect,
): boolean {
  if (!(viewport.width > 0) || !(viewport.height > 0) || !(body.width > 0) || !(body.height > 0)) {
    return false;
  }
  const overlapX =
    Math.min(body.x + body.width, viewport.x + viewport.width) - Math.max(body.x, viewport.x);
  if (!(overlapX > 0)) return false;
  const overlapY =
    Math.min(body.y + body.height, viewport.y + viewport.height) - Math.max(body.y, viewport.y);
  return overlapY >= Math.min(MIN_VISIBLE_ROW_OVERLAP_PX, body.height);
}

function collectReportReplyIds(topic: TopicUnit | undefined): string[] {
  if (!topic) return [];
  const ids: string[] = [];
  for (const reply of topic.replies) {
    if (
      reply.kind === "subagent_report" ||
      (reply.kind === "thread_entry" && reply.entry.origin === "subagent_report")
    ) {
      ids.push(reply.id);
    }
  }
  return ids;
}

export function canHandoffUntopicedReportToTimeline(
  report: Pick<
    SubagentReportEntry,
    | "topicKey"
    | "taskId"
    | "rootMessageId"
    | "threadEntryId"
    | "streamItemId"
    | "streamMessageId"
    | "epoch"
    | "seq"
  >,
  items: readonly StreamItem[],
): boolean {
  // Topic-attributed reports must follow the topic path and never hijack to Timeline.
  if (report.topicKey || report.taskId || report.rootMessageId || report.threadEntryId) {
    return false;
  }
  if (report.epoch !== null && report.seq !== null) {
    return true;
  }
  if (report.streamItemId) {
    return items.some((item) => item.id === report.streamItemId);
  }
  if (report.streamMessageId) {
    return items.some((item) => getStreamItemMessageId(item) === report.streamMessageId);
  }
  return false;
}

function useTopicSubagentReportsSection(input: {
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  workspaceHasTopic: boolean;
  isPaneFocused: boolean;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  streamHead: readonly StreamItem[];
  streamingConclusionId: string | undefined;
  controlTopics: ReturnType<typeof useTopicControlObservation>["view"] extends infer V
    ? V extends { topics?: infer T }
      ? T
      : never
    : never;
  agentKey: string;
  tabId: string;
  detailTopic: TopicUnit | undefined;
  attentionLayoutVersion: number;
  attentionRowsRef: React.RefObject<Map<string, View>>;
  scrollViewRef: React.RefObject<ScrollView | null>;
  items: readonly StreamItem[];
  threadEntries: Parameters<typeof useSubagentReportsController>[0]["threadEntries"];
  topics: readonly TopicUnit[];
  panelWidth: number;
  contentMaxWidth: number | undefined;
  requestScrollToTopic: ReturnType<typeof useTopicStreamViewStore.getState>["requestScrollToTopic"];
}) {
  const {
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic,
    isPaneFocused,
    hideSubagentReportsInStream,
    isTurnActive,
    streamHead,
    streamingConclusionId,
    controlTopics,
    agentKey,
    tabId,
    detailTopic,
    attentionLayoutVersion,
    attentionRowsRef,
    scrollViewRef,
    items,
    threadEntries,
    topics,
    panelWidth,
    contentMaxWidth,
    requestScrollToTopic,
  } = input;

  const scopeKey = useMemo(
    () => buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId }),
    [mainAgentId, serverId, workspaceId],
  );
  const detailTopicRef = useRef(detailTopic);
  detailTopicRef.current = detailTopic;

  const handleJumpToSubagentReport = useCallback(
    (report: SubagentReportEntry): boolean => {
      if (hideSubagentReportsInStream) {
        const target = resolveHiddenReportTopicTarget({
          topics,
          report,
          localServerId: serverId,
          items,
          streamHead,
          isTurnActive,
          streamingConclusionId,
          controlTopics,
        });
        if (target?.kind === "main_conclusion") {
          const requestId = requestScrollToTopic(agentKey, target.topicKey, true, {
            workspaceId,
            tabId,
            taskId: target.taskId,
            rootMessageId: target.rootMessageId,
            attention: { kind: "reply", itemId: target.replyItemId },
          });
          registerPendingTopicReportHighlight(scopeKey, requestId, {
            reportId: report.id,
            streamItemId: target.replyItemId,
          });
          return true;
        }
        if (target?.kind === "topic_header") {
          cancelPendingTopicReportHighlight(scopeKey);
          requestScrollToTopic(agentKey, target.topicKey, true, {
            workspaceId,
            tabId,
            taskId: target.taskId,
            rootMessageId: target.rootMessageId,
          });
          return true;
        }
      } else {
        const target = resolveTopicTargetForSubagentReport(topics, report, serverId);
        if (target && target.replyItemId) {
          const requestId = requestScrollToTopic(agentKey, target.topicKey, true, {
            workspaceId,
            tabId,
            taskId: target.taskId,
            rootMessageId: target.rootMessageId,
            attention: { kind: "reply", itemId: target.replyItemId },
          });
          registerPendingTopicReportHighlight(
            scopeKey,
            requestId,
            buildTopicJumpHighlightTarget(
              buildHighlightTargetForReport(report),
              target.replyItemId,
            ),
          );
          return true;
        }
      }
      // Hand off un-topiced exact timeline reports to the linear timeline in this same pane.
      if (canHandoffUntopicedReportToTimeline(report, items)) {
        cancelPendingTopicReportHighlight(scopeKey);
        const topicViewStore = useTopicStreamViewStore.getState();
        topicViewStore.requestTimelineReportJump(agentKey, {
          workspaceId,
          tabId,
          report,
        });
        topicViewStore.setViewMode(agentKey, "timeline");
        return true;
      }
      // Target is unreachable: keep directory drawer open and confirmation warning intact.
      return false;
    },
    [
      agentKey,
      controlTopics,
      hideSubagentReportsInStream,
      isTurnActive,
      items,
      requestScrollToTopic,
      scopeKey,
      serverId,
      streamHead,
      streamingConclusionId,
      tabId,
      topics,
      workspaceId,
    ],
  );

  const subagentReports = useSubagentReportsController({
    enabled: true,
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic,
    isPaneFocused,
    items,
    threadEntries,
    panelWidth,
    contentMaxWidth,
    outlineInset: 0,
    onJumpToReport: handleJumpToSubagentReport,
  });

  const subagentReportsEnabled = subagentReports.enabled;
  const subagentReportsRef = useRef(subagentReports);
  subagentReportsRef.current = subagentReports;

  const syncWebDomReportVisibility = useCallback((): boolean => {
    if (!isWeb) return false;
    const current = subagentReportsRef.current;
    if (!current.enabled) return true;
    const currentDetail = detailTopicRef.current;
    const scroller: unknown = scrollViewRef.current?.getScrollableNode();
    if (!currentDetail || !(scroller instanceof HTMLElement) || !scroller.isConnected) {
      current.reportVisibleReportIds([]);
      return true;
    }
    const visibleReplyIds: string[] = [];
    for (const replyId of collectReportReplyIds(currentDetail)) {
      const key = topicAttentionKey(currentDetail.topicKey, { kind: "reply", itemId: replyId });
      const row: unknown = attentionRowsRef.current.get(key);
      if (!(row instanceof HTMLElement) || !row.isConnected) continue;
      if (isTopicElementVisibleInContainer(row, scroller)) {
        visibleReplyIds.push(replyId);
      }
    }
    current.reportVisibleReportIds(mapReplyIdsToReportIds(current.reports, visibleReplyIds));
    return true;
  }, [attentionRowsRef, scrollViewRef]);

  const handleTopicScrollLanded = useCallback(
    (
      _topic: TopicUnit,
      attention: TopicAttentionTarget | undefined,
      requestId: number,
      resolvedReplyId?: string,
    ) => {
      const current = subagentReportsRef.current;
      if (!current.enabled || !attention || attention.kind !== "reply") {
        cancelPendingTopicReportHighlight(scopeKey, requestId);
        return;
      }
      const consumed = consumePendingTopicReportHighlight(scopeKey, requestId, (pending) =>
        pendingHighlightMatchesTopicReveal(pending, attention, resolvedReplyId),
      );
      if (consumed) {
        if (getIsAppActivelyFocused()) {
          if (!hideSubagentReportsInStream) {
            const matchedReport = current.reports.find((item) => item.id === consumed.reportId);
            if (matchedReport?.hasWarning) {
              current.acknowledgeReport(consumed.reportId);
            }
          }
          current.triggerLandedHighlight(
            resolvedReplyId
              ? enrichHighlightTargetWithResolvedReply(consumed, resolvedReplyId)
              : consumed,
          );
        }
      } else {
        cancelPendingTopicReportHighlight(scopeKey, requestId);
      }
    },
    [hideSubagentReportsInStream, scopeKey],
  );

  const handleTopicScrollCancelledOrFailed = useCallback(
    (requestId: number) => {
      cancelPendingTopicReportHighlight(scopeKey, requestId);
    },
    [scopeKey],
  );

  const handleVisibleReportReplyIds = useCallback(
    (replyIds: readonly string[]) => {
      const current = subagentReportsRef.current;
      if (!current.enabled) return;
      if (isWeb && syncWebDomReportVisibility()) {
        return;
      }
      current.reportVisibleReportIds(mapReplyIdsToReportIds(current.reports, replyIds));
    },
    [syncWebDomReportVisibility],
  );

  // Listen to Web DOM scroll events to keep directory scroll-spy in sync during smooth scrolling.
  useEffect(() => {
    if (!isWeb || !subagentReportsEnabled) return;
    if (!detailTopic) {
      subagentReportsRef.current.reportVisibleReportIds([]);
      return;
    }
    syncWebDomReportVisibility();
    const scroller: unknown = scrollViewRef.current?.getScrollableNode();
    if (!(scroller instanceof HTMLElement)) return;
    const onScroll = () => {
      syncWebDomReportVisibility();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [
    attentionLayoutVersion,
    detailTopic,
    scrollViewRef,
    subagentReportsEnabled,
    syncWebDomReportVisibility,
  ]);

  return {
    scopeKey,
    subagentReports,
    handleTopicScrollLanded,
    handleTopicScrollCancelledOrFailed,
    onVisibleReportReplyIds: subagentReportsEnabled ? handleVisibleReportReplyIds : undefined,
  };
}

const EMPTY_SUBAGENT_REPORT_ID_LOOKUP: SubagentReportCanonicalIdLookup = {
  byStreamItemId: new Map(),
  byThreadEntryId: new Map(),
};

function serializeSubagentReportIdLookup(
  reports: readonly Pick<SubagentReportEntry, "id" | "streamItemId" | "threadEntryId">[],
): string {
  if (reports.length === 0) return "";
  return JSON.stringify(
    reports.map((report) => [report.id, report.streamItemId ?? null, report.threadEntryId ?? null]),
  );
}

function parseSubagentReportIdLookup(serialized: string): SubagentReportCanonicalIdLookup {
  if (!serialized) return EMPTY_SUBAGENT_REPORT_ID_LOOKUP;
  const entries = JSON.parse(serialized) as [string, string | null, string | null][];
  return buildSubagentReportCanonicalIdLookup(
    entries.map(([id, streamItemId, threadEntryId]) => ({
      id,
      streamItemId: streamItemId ?? undefined,
      threadEntryId: threadEntryId ?? undefined,
    })),
  );
}

function canHandleTopicScroll(workspaceId: string, requestedWorkspaceId?: string) {
  return requestedWorkspaceId === undefined || workspaceId === requestedWorkspaceId;
}

function matchScrollTopic(topics: readonly TopicUnit[], target: PendingTopicScrollTarget) {
  const candidates = topics.filter((topic) => topicMatchesScrollTarget(topic, target));
  return target.attention && candidates.length !== 1 ? undefined : candidates[0];
}

function canFetchOlderForJump(isLoadingOlder: boolean, attempts: number) {
  return !isLoadingOlder && attempts < MAX_JUMP_HISTORY_FETCHES;
}

function revealTopicTarget(
  topic: TopicUnit,
  attention: NonNullable<PendingTopicScrollTarget["attention"]>,
  revealReply: (topic: TopicUnit, itemId: string) => void,
) {
  if (attention.kind === "reply") revealReply(topic, attention.itemId);
}

export interface NativeScrollSignals {
  onProgress: Set<() => void>;
  onUserDrag: Set<() => void>;
  onMomentumEnd: Set<() => void>;
}

interface ActiveRevealSettle {
  requestId: number;
  row: View;
  abortOnly: () => void;
}

const SCROLL_INTERRUPT_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);
const WEB_ARRIVAL_TOLERANCE_PX = 2;
const WEB_STABLE_FRAMES_REQUIRED = 2;
const WEB_NO_PROGRESS_TIMEOUT_MS = 450;
const REVEAL_MAX_SETTLE_TIMEOUT_MS = 2500;
const NATIVE_SETTLE_QUIET_MS = 140;
const NATIVE_NO_PROGRESS_TIMEOUT_MS = 450;
const MISSING_ROW_WATCHDOG_FRAMES = 24;
const MISSING_ROW_WATCHDOG_MAX_MS = 600;
const CONTROL_EXPECTED_MISSING_ROW_TIMEOUT_MS = 650;
export const ATTENTION_JUMP_OVERALL_DEADLINE_MS = 4500;

export type AttentionReplyMatchResult =
  | { status: "matched"; reply: TopicUnit["replies"][number] }
  | { status: "ambiguous" }
  | { status: "missing" };

export function findTopicReplyForAttention(
  topic: TopicUnit,
  itemId: string,
  localServerId: string,
): AttentionReplyMatchResult {
  // Priority 1: Exact reply row identity (reply.id or thread entryId).
  const exactMatches = topic.replies.filter(
    (reply) =>
      reply.id === itemId || (reply.kind === "thread_entry" && reply.entry.entryId === itemId),
  );
  if (exactMatches.length === 1) return { status: "matched", reply: exactMatches[0]! };
  if (exactMatches.length > 1) return { status: "ambiguous" };

  // Priority 2: Historical alias ONLY when itemId encodes a complete (serverId, agentId, messageId)
  // source identity tuple (raw tuple or `report:<tuple>`) and matches a single unique reply.
  const tupleCandidate = itemId.startsWith("report:") ? itemId.slice("report:".length) : itemId;
  const fullTuple = parseFullSourceIdentityTuple(tupleCandidate);
  if (!fullTuple) return { status: "missing" };
  const aliasMatches = topic.replies.filter((reply) =>
    replyMatchesFullSourceIdentity(reply, fullTuple[0], fullTuple[1], fullTuple[2], localServerId),
  );
  if (aliasMatches.length === 1) return { status: "matched", reply: aliasMatches[0]! };
  if (aliasMatches.length > 1) return { status: "ambiguous" };
  return { status: "missing" };
}

function hasTopicReplyBody(reply: TopicUnit["replies"][number]): boolean {
  const text = reply.kind === "thread_entry" ? reply.entry.text : reply.text;
  return Boolean(text.trim());
}

function isReplyExpectedByControl(
  controlTopics: ReturnType<typeof useTopicControlObservation>["view"] extends infer V
    ? V extends { topics?: infer T }
      ? T
      : never
    : never,
  topic: TopicUnit,
  itemId: string,
  localServerId: string,
): boolean {
  const control = matchTopicControl(controlTopics ?? null, topic);
  if (!control) return false;
  const fullTuple = parseFullSourceIdentityTuple(itemId);
  return control.reportCoverage.reports.some((report) => {
    if (!report.sourceMessageId) return false;
    if (report.sourceMessageId === itemId || `thread:${report.sourceMessageId}` === itemId) {
      return true;
    }
    if (!fullTuple) return false;
    const recipientHost = report.recipient?.targetServerId ?? localServerId;
    return (
      report.sourceMessageId === fullTuple[2] &&
      report.recipient?.targetAgentId === fullTuple[1] &&
      recipientHost === fullTuple[0]
    );
  });
}

interface RevealMeasuredAttentionInput {
  viewport: View;
  row: View;
  scroll: ScrollView;
  viewportBoundsRef: React.RefObject<TopicViewportBounds>;
  viewportContentHeightRef: React.RefObject<number>;
  nativeScrollSignals: NativeScrollSignals;
  isCurrent: () => boolean;
  onLanded: () => void;
  onCancelledOrFailed: () => void;
}

function revealMeasuredAttention(input: RevealMeasuredAttentionInput): { abortOnly: () => void } {
  return isWeb ? revealMeasuredAttentionWeb(input) : revealMeasuredAttentionNative(input);
}

function revealMeasuredAttentionWeb({
  row,
  scroll,
  isCurrent,
  onLanded,
  onCancelledOrFailed,
}: RevealMeasuredAttentionInput): { abortOnly: () => void } {
  const scroller: unknown = scroll.getScrollableNode();
  if (
    !(scroller instanceof HTMLElement) ||
    !(row instanceof HTMLElement) ||
    !scroller.isConnected ||
    !row.isConnected
  ) {
    if (isCurrent()) onCancelledOrFailed();
    return { abortOnly: () => {} };
  }

  const measureWebState = () => {
    if (!scroller.isConnected || !row.isConnected) return null;
    const bounds = scroller.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    if (
      !(bounds.height > 0) ||
      !(bounds.width > 0) ||
      !(target.height > 0) ||
      !(target.width > 0)
    ) {
      return null;
    }
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const desiredY = Math.max(0, target.top - bounds.top + scroller.scrollTop - 12);
    const clampedTargetY = Math.min(maxScrollTop, desiredY);
    const visible = isTopicElementVisibleInContainer(row, scroller);
    const arrived = Math.abs(scroller.scrollTop - clampedTargetY) <= WEB_ARRIVAL_TOLERANCE_PX;
    return {
      clampedTargetY,
      maxScrollTop,
      scrollTop: scroller.scrollTop,
      visible,
      arrived,
    };
  };

  const initial = measureWebState();
  if (!initial || !isCurrent() || !getIsAppActivelyFocused()) {
    if (isCurrent()) onCancelledOrFailed();
    return { abortOnly: () => {} };
  }

  let finished = false;
  let rafId: number | null = null;
  let scrollEndSeen = false;
  let lastScrollTop = initial.scrollTop;
  const startTime = performance.now();
  let lastProgressTime = startTime;
  let stableArrivedFrames = 0;

  let unsubscribeFocus: (() => void) | null = null;
  const cleanup = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    scroller.removeEventListener("wheel", handleUserInterrupt);
    scroller.removeEventListener("touchstart", handleUserInterrupt);
    scroller.removeEventListener("pointerdown", handleUserInterrupt);
    scroller.removeEventListener("keydown", handleKeyDown);
    scroller.removeEventListener("scrollend", handleScrollEnd);
    unsubscribeFocus?.();
    unsubscribeFocus = null;
  };

  const failOrCancel = () => {
    if (finished) return;
    finished = true;
    cleanup();
    onCancelledOrFailed();
  };

  const succeed = () => {
    if (finished) return;
    finished = true;
    cleanup();
    onLanded();
  };

  const abortOnly = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };

  function handleUserInterrupt() {
    failOrCancel();
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (SCROLL_INTERRUPT_KEYS.has(event.key)) {
      failOrCancel();
    }
  }

  function handleScrollEnd() {
    scrollEndSeen = true;
  }

  scroller.addEventListener("wheel", handleUserInterrupt, { passive: true });
  scroller.addEventListener("touchstart", handleUserInterrupt, { passive: true });
  scroller.addEventListener("pointerdown", handleUserInterrupt, { passive: true });
  scroller.addEventListener("keydown", handleKeyDown, { passive: true });
  scroller.addEventListener("scrollend", handleScrollEnd, { passive: true });
  unsubscribeFocus = subscribeAppActiveFocus((focused) => {
    if (!focused) failOrCancel();
  });

  if (!(initial.arrived && initial.visible)) {
    // Scroll events are throttled, so read the offset with the row's current position.
    scroll.scrollTo({
      y: initial.clampedTargetY,
      animated: true,
    });
  }

  const tick = () => {
    rafId = null;
    if (finished) return;
    if (!isCurrent() || !getIsAppActivelyFocused()) {
      failOrCancel();
      return;
    }
    const state = measureWebState();
    if (!state) {
      failOrCancel();
      return;
    }
    const now = performance.now();
    if (Math.abs(state.scrollTop - lastScrollTop) > 0.5) {
      lastScrollTop = state.scrollTop;
      lastProgressTime = now;
      stableArrivedFrames = 0;
    }
    if (state.arrived && state.visible) {
      stableArrivedFrames += 1;
      if (scrollEndSeen || stableArrivedFrames >= WEB_STABLE_FRAMES_REQUIRED) {
        succeed();
        return;
      }
    } else if (scrollEndSeen) {
      scrollEndSeen = false;
      const atBoundary = Math.abs(state.scrollTop - state.maxScrollTop) <= WEB_ARRIVAL_TOLERANCE_PX;
      if (state.visible && (state.arrived || atBoundary)) {
        succeed();
        return;
      }
      if (now - startTime >= WEB_NO_PROGRESS_TIMEOUT_MS) {
        failOrCancel();
        return;
      }
    }
    if (
      now - startTime > REVEAL_MAX_SETTLE_TIMEOUT_MS ||
      (!state.arrived && now - lastProgressTime > WEB_NO_PROGRESS_TIMEOUT_MS)
    ) {
      failOrCancel();
      return;
    }
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
  return { abortOnly };
}

export interface NativeAttentionRevealMetrics {
  scrollY: number;
  viewportHeight: number;
  contentHeight: number;
}

export interface StartNativeAttentionRevealInput {
  measureViewport: (cb: (rect: NativeWindowRect | null) => void) => void;
  measureRow: (cb: (rect: NativeWindowRect | null) => void) => void;
  getScrollMetrics: () => NativeAttentionRevealMetrics;
  scrollTo: (y: number) => void;
  nativeScrollSignals: NativeScrollSignals;
  isCurrent: () => boolean;
  isAppFocused?: () => boolean;
  subscribeFocus?: (listener: (focused: boolean) => void) => () => void;
  onLanded: () => void;
  onCancelledOrFailed: () => void;
}

function computeNativeRevealTargetState(
  viewport: NativeWindowRect,
  row: NativeWindowRect,
  metrics: NativeAttentionRevealMetrics,
) {
  const effectiveViewportHeight = viewport.height > 0 ? viewport.height : metrics.viewportHeight;
  const desiredY = Math.max(0, row.y - viewport.y + metrics.scrollY - 12);
  const maxScrollY =
    metrics.contentHeight > 0
      ? Math.max(0, metrics.contentHeight - effectiveViewportHeight)
      : Number.POSITIVE_INFINITY;
  const clampedTargetY = Number.isFinite(maxScrollY) ? Math.min(maxScrollY, desiredY) : desiredY;
  const visible = isNativeWindowRectVisibleInViewport(viewport, row);
  const arrived = Math.abs(metrics.scrollY - clampedTargetY) <= WEB_ARRIVAL_TOLERANCE_PX;
  return { clampedTargetY, visible, arrived };
}

/**
 * Native animated-reveal settle controller: requires reaching the clamped target offset,
 * coming genuinely to rest (no further scroll offset motion), and re-measuring live row/viewport
 * visibility while still focused and current. A 450ms no-progress timeout strictly cancels/fails
 * and NEVER bypasses arrival or rest verification.
 */
export function startNativeAttentionReveal(input: StartNativeAttentionRevealInput): {
  abortOnly: () => void;
} {
  const {
    measureViewport,
    measureRow,
    getScrollMetrics,
    scrollTo,
    nativeScrollSignals,
    isCurrent,
    isAppFocused = getIsAppActivelyFocused,
    subscribeFocus = subscribeAppActiveFocus,
    onLanded,
    onCancelledOrFailed,
  } = input;

  let finished = false;
  let waitingAlreadyAlignedVerify = false;
  let measurementEpoch = 0;
  let lastObservedScrollY = getScrollMetrics().scrollY;
  let rafId: number | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let noProgressTimer: ReturnType<typeof setTimeout> | null = null;
  let hardTimeout: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeFocus: (() => void) | null = null;

  const clearTimers = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (quietTimer !== null) {
      clearTimeout(quietTimer);
      quietTimer = null;
    }
    if (noProgressTimer !== null) {
      clearTimeout(noProgressTimer);
      noProgressTimer = null;
    }
    if (hardTimeout !== null) {
      clearTimeout(hardTimeout);
      hardTimeout = null;
    }
  };

  const cleanup = () => {
    measurementEpoch += 1;
    clearTimers();
    nativeScrollSignals.onProgress.delete(handleNativeProgress);
    nativeScrollSignals.onUserDrag.delete(failOrCancel);
    nativeScrollSignals.onMomentumEnd.delete(handleNativeMomentumEnd);
    unsubscribeFocus?.();
    unsubscribeFocus = null;
  };

  function failOrCancel() {
    if (finished) return;
    finished = true;
    cleanup();
    onCancelledOrFailed();
  }

  function succeed() {
    if (finished) return;
    finished = true;
    cleanup();
    onLanded();
  }

  function abortOnly() {
    if (finished) return;
    finished = true;
    cleanup();
  }

  function armNoProgressTimer() {
    if (noProgressTimer !== null) clearTimeout(noProgressTimer);
    noProgressTimer = setTimeout(() => {
      noProgressTimer = null;
      // 450ms with no scroll progress strictly fails/cancels; never bypasses arrival+rest checks.
      failOrCancel();
    }, NATIVE_NO_PROGRESS_TIMEOUT_MS);
  }

  function verifySettled(expectedEpoch: number) {
    if (finished || measurementEpoch !== expectedEpoch) return;
    if (!isCurrent() || !isAppFocused()) {
      failOrCancel();
      return;
    }
    measureViewport((viewportRect) => {
      if (finished || measurementEpoch !== expectedEpoch) return;
      if (!viewportRect || !isCurrent() || !isAppFocused()) {
        failOrCancel();
        return;
      }
      measureRow((rowRect) => {
        if (finished || measurementEpoch !== expectedEpoch) return;
        if (!rowRect || !isCurrent() || !isAppFocused()) {
          failOrCancel();
          return;
        }
        const liveMetrics = getScrollMetrics();
        if (Math.abs(liveMetrics.scrollY - lastObservedScrollY) > 0.5) {
          // Scroll moved while native bridge measurement was in flight; discard and wait for rest.
          return;
        }
        const state = computeNativeRevealTargetState(viewportRect, rowRect, liveMetrics);
        if (state.arrived && state.visible) {
          succeed();
        } else if (waitingAlreadyAlignedVerify) {
          failOrCancel();
        }
      });
    });
  }

  function handleNativeProgress() {
    if (finished) return;
    if (!isCurrent() || !isAppFocused()) {
      failOrCancel();
      return;
    }
    const liveScrollY = getScrollMetrics().scrollY;
    if (Math.abs(liveScrollY - lastObservedScrollY) <= 0.5) return;
    waitingAlreadyAlignedVerify = false;
    lastObservedScrollY = liveScrollY;
    measurementEpoch += 1;
    const progressEpoch = measurementEpoch;
    armNoProgressTimer();
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietTimer = null;
      verifySettled(progressEpoch);
    }, NATIVE_SETTLE_QUIET_MS);
  }

  function handleNativeMomentumEnd() {
    if (finished) return;
    if (!isCurrent() || !isAppFocused()) {
      failOrCancel();
      return;
    }
    if (quietTimer !== null) {
      clearTimeout(quietTimer);
      quietTimer = null;
    }
    const settleEpoch = measurementEpoch;
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = null;
      verifySettled(settleEpoch);
    });
  }

  if (!isCurrent() || !isAppFocused()) {
    failOrCancel();
    return { abortOnly };
  }

  nativeScrollSignals.onUserDrag.add(failOrCancel);
  unsubscribeFocus = subscribeFocus((focused) => {
    if (!focused) failOrCancel();
  });
  // Arm bounded watchdogs immediately so dropped initial measureInWindow callbacks or stalled
  // already-aligned verification frames always exit and clean up cleanly.
  armNoProgressTimer();
  hardTimeout = setTimeout(() => {
    hardTimeout = null;
    failOrCancel();
  }, REVEAL_MAX_SETTLE_TIMEOUT_MS);

  const initialEpoch = measurementEpoch;
  measureViewport((viewportRect) => {
    if (finished || measurementEpoch !== initialEpoch) return;
    if (!viewportRect || !isCurrent() || !isAppFocused()) {
      failOrCancel();
      return;
    }
    measureRow((rowRect) => {
      if (finished || measurementEpoch !== initialEpoch) return;
      if (!rowRect || !isCurrent() || !isAppFocused()) {
        failOrCancel();
        return;
      }
      const metrics = getScrollMetrics();
      lastObservedScrollY = metrics.scrollY;
      const initial = computeNativeRevealTargetState(viewportRect, rowRect, metrics);
      if (initial.arrived && initial.visible) {
        waitingAlreadyAlignedVerify = true;
        nativeScrollSignals.onProgress.add(handleNativeProgress);
        armNoProgressTimer();
        rafId = requestAnimationFrame(() => {
          rafId = null;
          verifySettled(initialEpoch);
        });
        return;
      }

      nativeScrollSignals.onProgress.add(handleNativeProgress);
      nativeScrollSignals.onMomentumEnd.add(handleNativeMomentumEnd);
      scrollTo(initial.clampedTargetY);
      armNoProgressTimer();
    });
  });

  return { abortOnly };
}

function measureNativeNodeWithCallback(
  node: View | null,
  cb: (rect: NativeWindowRect | null) => void,
): void {
  if (!node || typeof node.measureInWindow !== "function") {
    cb(null);
    return;
  }
  node.measureInWindow((x, y, width, height) => {
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0
    ) {
      cb({ x, y, width, height });
    } else {
      cb(null);
    }
  });
}

function revealMeasuredAttentionNative({
  viewport,
  row,
  scroll,
  viewportBoundsRef,
  viewportContentHeightRef,
  nativeScrollSignals,
  isCurrent,
  onLanded,
  onCancelledOrFailed,
}: RevealMeasuredAttentionInput): { abortOnly: () => void } {
  return startNativeAttentionReveal({
    measureViewport: (cb) => measureNativeNodeWithCallback(viewport, cb),
    measureRow: (cb) => measureNativeNodeWithCallback(row, cb),
    getScrollMetrics: () => ({
      scrollY: viewportBoundsRef.current.scrollY,
      viewportHeight: viewportBoundsRef.current.height,
      contentHeight: viewportContentHeightRef.current,
    }),
    scrollTo: (y) => {
      scroll.scrollTo({ y, animated: true });
    },
    nativeScrollSignals,
    isCurrent,
    onLanded,
    onCancelledOrFailed,
  });
}

function useTopicAttentionState({
  pendingAttention,
  control,
}: {
  pendingAttention: readonly PendingTopicAttention[];
  control: ReturnType<typeof useTopicControlObservation>["view"];
}) {
  return useCallback(
    (target: TopicAttentionTarget, topic?: TopicUnit): "ready" | "waiting" | "gone" => {
      if (target.kind === "reply") return "ready";
      const authority = getAttentionAuthority(target, control);
      if (authority !== "ready") return authority;
      if (!topic || topic.redirectedTo) return "waiting";
      const identity = topicAttentionKey("", target);
      return pendingAttention.some(
        (item) => item.topic === topic && topicAttentionKey("", item.target) === identity,
      )
        ? "ready"
        : "waiting";
    },
    [control, pendingAttention],
  );
}

function getAttentionAuthority(
  target: Exclude<TopicAttentionTarget, { kind: "reply" }>,
  control: ReturnType<typeof useTopicControlObservation>["view"],
): TopicRequestState {
  if (target.kind === "durable_item" || target.kind === "blocking_question") {
    return "gone";
  }
  return permissionRequestState(control, target.requestKey);
}

function permissionRequestState(
  observation: ReturnType<typeof useTopicControlObservation>["view"],
  requestKey: string,
) {
  if (
    !observation?.topics ||
    observation.signal.aborted ||
    observation.transportFailed ||
    observation.pending.size ||
    observation.access === "none"
  )
    return "waiting";
  const isPending = [...observation.topics.values()].some((topic) =>
    topicPermissions(topic).some(
      (item) =>
        item.state === "pending" &&
        originalPermissionKey({ ...item.turn, sourceRequestId: item.sourceRequestId }) ===
          requestKey,
    ),
  );
  return isPending ? "ready" : "gone";
}

type TopicRequestState = "ready" | "waiting" | "gone";

function getScrollRequestState(
  request: PendingTopicScrollTarget,
  topic: TopicUnit | undefined,
  resolve: (target: TopicAttentionTarget, topic?: TopicUnit) => TopicRequestState,
): TopicRequestState {
  return request.attention ? resolve(request.attention, topic) : "ready";
}

function shouldDeferTopicJump(
  state: TopicRequestState,
  topic: TopicUnit | undefined,
  onGone: () => void,
) {
  if (state === "gone") {
    onGone();
    return true;
  }
  return state === "waiting" && Boolean(topic);
}

function canHandleTopicTab(tabId: string, requestedTabId: string | undefined) {
  return !requestedTabId || tabId === requestedTabId;
}

function startMissingRowWatchdog(
  requestId: number,
  mountWatchdogRef: React.RefObject<{ requestId: number; cancel: () => void } | null>,
  onTimeout: () => void,
  maxTimeoutMs: number = MISSING_ROW_WATCHDOG_MAX_MS,
): void {
  if (mountWatchdogRef.current?.requestId === requestId) return;
  mountWatchdogRef.current?.cancel();
  let cancelled = false;
  let remaining = MISSING_ROW_WATCHDOG_FRAMES;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const fire = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (mountWatchdogRef.current?.requestId === requestId) {
      mountWatchdogRef.current = null;
    }
    onTimeout();
  };

  const step = () => {
    rafId = null;
    if (cancelled) return;
    remaining -= 1;
    if (remaining <= 0) {
      fire();
      return;
    }
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  timerId = setTimeout(fire, maxTimeoutMs);
  mountWatchdogRef.current = {
    requestId,
    cancel: () => {
      cancelled = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    },
  };
}

interface RevealMatchedTopicScrollTargetInput {
  serverId: string;
  agentKey: string;
  hideSubagentReportsInStream: boolean;
  pendingScroll: PendingTopicScrollTarget;
  matchedTopic: TopicUnit;
  controlTopics: ReturnType<typeof useTopicControlObservation>["view"] extends infer V
    ? V extends { topics?: infer T }
      ? T
      : never
    : never;
  detailTopicKey: string | undefined;
  openDetail: (topicKey: string) => void;
  isTimelineSynced: boolean;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  entriesLoading: boolean;
  requestOlderPage: (attemptKey: string) => void;
  historyFetchAttemptsRef: React.RefObject<Map<string, number>>;
  cardLayoutsRef: React.RefObject<Map<string, TopicLayoutRect>>;
  scrollViewRef: React.RefObject<ScrollView | null>;
  setHighlightedTopicKey: (topicKey: string | null) => void;
  attentionRowsRef: React.RefObject<Map<string, View>>;
  viewportRef: React.RefObject<View | null>;
  viewportBoundsRef: React.RefObject<TopicViewportBounds>;
  viewportContentHeightRef: React.RefObject<number>;
  nativeScrollSignals: NativeScrollSignals;
  revealReply: (topic: TopicUnit, itemId: string) => void;
  revealedRequestRef: React.RefObject<number | null>;
  activeSettleRef: React.RefObject<ActiveRevealSettle | null>;
  mountWatchdogRef: React.RefObject<{ requestId: number; cancel: () => void } | null>;
  acknowledgeScroll: (agentKey: string, requestId: number) => void;
  markAttentionLanded: (
    topic: TopicUnit,
    attention: TopicAttentionTarget,
    requestId: number,
    highlight: boolean,
    resolvedReplyId?: string,
  ) => void;
  terminateAttentionRequest: (requestId: number) => void;
}

function startMountedAttentionReveal(
  input: RevealMatchedTopicScrollTargetInput,
  attention: TopicAttentionTarget,
  key: string,
  row: View,
  viewport: View,
  scroll: ScrollView,
  failRequest: () => void,
  resolvedReplyId?: string,
): void {
  const {
    agentKey,
    pendingScroll,
    matchedTopic,
    attentionRowsRef,
    viewportBoundsRef,
    viewportContentHeightRef,
    nativeScrollSignals,
    activeSettleRef,
    mountWatchdogRef,
    markAttentionLanded,
  } = input;

  if (mountWatchdogRef.current?.requestId === pendingScroll.requestId) {
    mountWatchdogRef.current.cancel();
    mountWatchdogRef.current = null;
  }
  // Keep an already-running settle for the same requestId and mounted row uninterrupted across re-renders.
  if (
    activeSettleRef.current?.requestId === pendingScroll.requestId &&
    activeSettleRef.current.row === row
  ) {
    return;
  }
  activeSettleRef.current?.abortOnly();
  let settledSynchronously = false;
  const handle = revealMeasuredAttention({
    viewport,
    row,
    scroll,
    viewportBoundsRef,
    viewportContentHeightRef,
    nativeScrollSignals,
    isCurrent: () =>
      attentionRowsRef.current.get(key) === row &&
      useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.requestId ===
        pendingScroll.requestId,
    onLanded: () => {
      settledSynchronously = true;
      markAttentionLanded(
        matchedTopic,
        attention,
        pendingScroll.requestId,
        Boolean(pendingScroll.highlight),
        resolvedReplyId,
      );
    },
    onCancelledOrFailed: () => {
      settledSynchronously = true;
      failRequest();
    },
  });
  if (!settledSynchronously) {
    activeSettleRef.current = {
      requestId: pendingScroll.requestId,
      row,
      abortOnly: handle.abortOnly,
    };
  }
}

/**
 * Handles an unmounted reply attention target: fetches older history up to MAX_JUMP_HISTORY_FETCHES,
 * terminates immediately once bounded pagination is exhausted without the exact row, and bounds
 * waiting when the control plane still expects late delivery.
 * Returns `true` when the request was already terminated or deferred to history loading.
 */
function resolveMissingReplyAttention(
  input: RevealMatchedTopicScrollTargetInput,
  itemId: string,
  failRequest: () => void,
): boolean {
  const {
    serverId,
    pendingScroll,
    matchedTopic,
    controlTopics,
    isTimelineSynced,
    hasOlder,
    isLoadingOlder,
    entriesLoading,
    requestOlderPage,
    historyFetchAttemptsRef,
    mountWatchdogRef,
  } = input;

  const attemptKey = `reply:${pendingScroll.requestId}`;
  const attempts = historyFetchAttemptsRef.current.get(attemptKey) ?? 0;
  if (hasOlder && canFetchOlderForJump(isLoadingOlder, attempts)) {
    requestOlderPage(attemptKey);
    return true;
  }

  const pagingExhausted = !hasOlder || attempts >= MAX_JUMP_HISTORY_FETCHES;

  if (isReplyExpectedByControl(controlTopics, matchedTopic, itemId, serverId)) {
    // Control plane records this report, so allow late delivery briefly, but NEVER hang forever:
    // once loading settles without the exact reply mounting, cancel cleanly by requestId.
    if (pagingExhausted && !isLoadingOlder && !entriesLoading) {
      startMissingRowWatchdog(
        pendingScroll.requestId,
        mountWatchdogRef,
        failRequest,
        CONTROL_EXPECTED_MISSING_ROW_TIMEOUT_MS,
      );
    }
    return false;
  }

  if (pagingExhausted && !isLoadingOlder && !entriesLoading) {
    if (isTimelineSynced || itemId.startsWith("thread:") || attempts >= MAX_JUMP_HISTORY_FETCHES) {
      failRequest();
      return true;
    }
    startMissingRowWatchdog(pendingScroll.requestId, mountWatchdogRef, failRequest);
  }
  return false;
}

function revealMatchedTopicScrollTarget(input: RevealMatchedTopicScrollTargetInput): void {
  const {
    serverId,
    agentKey,
    hideSubagentReportsInStream,
    pendingScroll,
    matchedTopic,
    detailTopicKey,
    openDetail,
    cardLayoutsRef,
    scrollViewRef,
    setHighlightedTopicKey,
    attentionRowsRef,
    viewportRef,
    revealReply,
    revealedRequestRef,
    mountWatchdogRef,
    acknowledgeScroll,
    terminateAttentionRequest,
  } = input;

  if (detailTopicKey !== matchedTopic.topicKey) {
    openDetail(matchedTopic.topicKey);
    return;
  }
  const layout = cardLayoutsRef.current.get(matchedTopic.topicKey);
  const scroll = scrollViewRef.current;
  if (!layout || !scroll) return;

  if (pendingScroll.attention) {
    const attention = pendingScroll.attention;
    const failRequest = () => terminateAttentionRequest(pendingScroll.requestId);
    const viewport = viewportRef.current;

    if (attention.kind === "reply") {
      // Resolve exact row or unique historical alias FIRST so colliding same-source aliases fail
      // closed and unique historical aliases resolve to their exact mounted row key.
      const matchResult = findTopicReplyForAttention(matchedTopic, attention.itemId, serverId);
      if (matchResult.status === "ambiguous") {
        failRequest();
        return;
      }
      if (matchResult.status === "matched") {
        if (hideSubagentReportsInStream && isReportReply(matchResult.reply)) {
          failRequest();
          return;
        }
        if (!hasTopicReplyBody(matchResult.reply)) {
          failRequest();
          return;
        }
        const resolvedReplyId = matchResult.reply.id;
        const rowKey = topicAttentionKey(matchedTopic.topicKey, {
          kind: "reply",
          itemId: resolvedReplyId,
        });
        const row = attentionRowsRef.current.get(rowKey);
        if (row && viewport) {
          startMountedAttentionReveal(
            input,
            attention,
            rowKey,
            row,
            viewport,
            scroll,
            failRequest,
            resolvedReplyId,
          );
          return;
        }
        revealReply(matchedTopic, resolvedReplyId);
        startMissingRowWatchdog(pendingScroll.requestId, mountWatchdogRef, failRequest);
        if (revealedRequestRef.current === pendingScroll.requestId) return;
        revealedRequestRef.current = pendingScroll.requestId;
        scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
        return;
      }

      revealTopicTarget(matchedTopic, attention, revealReply);
      if (resolveMissingReplyAttention(input, attention.itemId, failRequest)) {
        return;
      }
      if (revealedRequestRef.current === pendingScroll.requestId) return;
      revealedRequestRef.current = pendingScroll.requestId;
      scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
      return;
    }

    const key = topicAttentionKey(matchedTopic.topicKey, attention);
    const row = attentionRowsRef.current.get(key);
    if (row && viewport) {
      startMountedAttentionReveal(input, attention, key, row, viewport, scroll, failRequest);
      return;
    }
    if (revealedRequestRef.current === pendingScroll.requestId) return;
    revealedRequestRef.current = pendingScroll.requestId;
    scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
    // Only the exact settled row acknowledges the request.
    return;
  }

  // Plain topic jump (no exact attention target): preserve original topic-jump semantics without
  // touching any report highlight state.
  if (pendingScroll.highlight) {
    setHighlightedTopicKey(matchedTopic.topicKey);
  }
  scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
  acknowledgeScroll(agentKey, pendingScroll.requestId);
}

function canFinishUnmatchedJump(loading: boolean, state: TopicRequestState) {
  return !loading && state === "ready";
}

function resolveUnmatchedTopicScrollTarget(input: {
  agentKey: string;
  requestId: number;
  isAttentionJump: boolean;
  isTimelineSynced: boolean;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  entriesLoading: boolean;
  requestState: TopicRequestState;
  historyFetchAttemptsRef: React.RefObject<Map<string, number>>;
  requestOlderPage: (attemptKey: string) => void;
  terminateAttentionRequest: (requestId: number) => void;
  acknowledgeScroll: (agentKey: string, requestId: number) => void;
}): void {
  if (!input.isTimelineSynced) return;
  const attemptKey = `scroll:${input.requestId}`;
  const attempts = input.historyFetchAttemptsRef.current.get(attemptKey) ?? 0;
  if (input.hasOlder && canFetchOlderForJump(input.isLoadingOlder, attempts)) {
    input.requestOlderPage(attemptKey);
    return;
  }

  if (input.isAttentionJump) {
    const pagingExhausted = !input.hasOlder || attempts >= MAX_JUMP_HISTORY_FETCHES;
    if (
      pagingExhausted &&
      !input.isLoadingOlder &&
      !input.entriesLoading &&
      input.requestState === "ready"
    ) {
      input.terminateAttentionRequest(input.requestId);
    }
    return;
  }

  if (input.hasOlder) {
    return;
  }

  if (canFinishUnmatchedJump(input.isLoadingOlder, input.requestState)) {
    input.acknowledgeScroll(input.agentKey, input.requestId);
  }
}

function recordTerminatedRequestId(terminated: Set<number>, requestId: number): boolean {
  if (terminated.has(requestId)) return false;
  terminated.add(requestId);
  if (terminated.size > 64) {
    const oldest = terminated.values().next().value;
    if (oldest !== undefined) terminated.delete(oldest);
  }
  return true;
}

function useTopicStreamScrollTargets(input: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  mainAgentId: string;
  agentKey: string;
  hideSubagentReportsInStream: boolean;
  active: boolean;
  attentionActive: boolean;
  topics: readonly TopicUnit[];
  controlTopics: ReturnType<typeof useTopicControlObservation>["view"] extends infer V
    ? V extends { topics?: infer T }
      ? T
      : never
    : never;
  detailTopicKey: string | undefined;
  openDetail: (topicKey: string) => void;
  isTimelineSynced: boolean;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  entriesLoading: boolean;
  loadOlder: () => Promise<boolean>;
  cardLayoutsRef: React.RefObject<Map<string, TopicLayoutRect>>;
  layoutVersion: number;
  attentionRowsRef: React.RefObject<Map<string, View>>;
  attentionLayoutVersion: number;
  revealReply: (topic: TopicUnit, itemId: string) => void;
  viewportRef: React.RefObject<View | null>;
  viewportBoundsRef: React.RefObject<TopicViewportBounds>;
  viewportContentHeightRef: React.RefObject<number>;
  nativeScrollSignals: NativeScrollSignals;
  scrollViewRef: React.RefObject<ScrollView | null>;
  setHighlightedTopicKey: (topicKey: string | null) => void;
  attentionState: (target: TopicAttentionTarget, topic?: TopicUnit) => "ready" | "waiting" | "gone";
  onMissingRequest: () => void;
  onReplyAttentionRevealed?: (
    topic: TopicUnit,
    attention: TopicAttentionTarget | undefined,
    requestId: number,
    resolvedReplyId?: string,
  ) => void;
  onScrollCancelledOrFailed?: (requestId: number) => void;
}) {
  const {
    serverId,
    workspaceId,
    tabId,
    mainAgentId,
    agentKey,
    hideSubagentReportsInStream,
    active,
    attentionActive,
    topics,
    controlTopics,
    detailTopicKey,
    openDetail,
    isTimelineSynced,
    hasOlder,
    isLoadingOlder,
    entriesLoading,
    loadOlder,
    cardLayoutsRef,
    layoutVersion,
    attentionRowsRef,
    attentionLayoutVersion,
    revealReply,
    viewportRef,
    viewportBoundsRef,
    viewportContentHeightRef,
    nativeScrollSignals,
    scrollViewRef,
    setHighlightedTopicKey,
    attentionState,
    onMissingRequest,
    onReplyAttentionRevealed,
    onScrollCancelledOrFailed,
  } = input;

  const pendingScroll = useTopicStreamViewStore(
    (state) => state.pendingScrollTopicByAgentKey[agentKey] ?? null,
  );
  const acknowledgeScroll = useTopicStreamViewStore((state) => state.acknowledgeScrollToTopic);
  const jumpStore = useOptionalTopicMessageJumpStore();
  const pendingTopicJump = usePendingTopicMessageJump(serverId, mainAgentId, "topics");
  const historyFetchAttemptsRef = useRef<Map<string, number>>(new Map());
  const topicPromptJumpInFlightRef = useRef<number | null>(null);
  const [topicPromptJumpSettled, setTopicPromptJumpSettled] = useState(0);
  const [olderFetchSettledTick, setOlderFetchSettledTick] = useState(0);
  const revealedRequestRef = useRef<number | null>(null);
  // Tracks ONLY attention-bearing scroll requests (exact reply / permission locate).
  // Plain topic jumps (without attention) preserve original semantics across blur/deactivation.
  const ownedAttentionRequestIdRef = useRef<number | null>(null);
  const ownershipEpochRef = useRef(0);
  const terminatedRequestIdsRef = useRef<Set<number>>(new Set());
  const activeSettleRef = useRef<ActiveRevealSettle | null>(null);
  const mountWatchdogRef = useRef<{ requestId: number; cancel: () => void } | null>(null);
  const overallDeadlineRef = useRef<{
    requestId: number;
    token: number;
    cancel: () => void;
  } | null>(null);
  const wasAttentionActiveRef = useRef(attentionActive);
  const isMountedRef = useRef(false);
  const onReplyAttentionRevealedRef = useRef(onReplyAttentionRevealed);
  onReplyAttentionRevealedRef.current = onReplyAttentionRevealed;
  const onScrollCancelledOrFailedRef = useRef(onScrollCancelledOrFailed);
  onScrollCancelledOrFailedRef.current = onScrollCancelledOrFailed;

  const terminateAttentionRequestOnce = useCallback(
    (requestId: number, acknowledgeInStore = true) => {
      if (!recordTerminatedRequestId(terminatedRequestIdsRef.current, requestId)) return;
      if (overallDeadlineRef.current?.requestId === requestId) {
        overallDeadlineRef.current.cancel();
        overallDeadlineRef.current = null;
      }
      if (activeSettleRef.current?.requestId === requestId) {
        activeSettleRef.current.abortOnly();
        activeSettleRef.current = null;
      }
      if (mountWatchdogRef.current?.requestId === requestId) {
        mountWatchdogRef.current.cancel();
        mountWatchdogRef.current = null;
      }
      if (ownedAttentionRequestIdRef.current === requestId) {
        ownedAttentionRequestIdRef.current = null;
      }
      if (acknowledgeInStore) {
        useTopicStreamViewStore.getState().acknowledgeScrollToTopic(agentKey, requestId);
      }
      onScrollCancelledOrFailedRef.current?.(requestId);
    },
    [agentKey],
  );

  const armOverallDeadline = useCallback(
    (requestId: number) => {
      if (overallDeadlineRef.current?.requestId === requestId) return;
      overallDeadlineRef.current?.cancel();
      overallDeadlineRef.current = null;
      const token = ++ownershipEpochRef.current;
      let cancelled = false;
      const timerId = setTimeout(() => {
        if (
          cancelled ||
          !isMountedRef.current ||
          overallDeadlineRef.current?.requestId !== requestId ||
          overallDeadlineRef.current?.token !== token ||
          ownedAttentionRequestIdRef.current !== requestId
        ) {
          return;
        }
        const currentStoreReqId =
          useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.requestId;
        if (currentStoreReqId !== undefined && currentStoreReqId !== requestId) {
          overallDeadlineRef.current = null;
          return;
        }
        overallDeadlineRef.current = null;
        terminateAttentionRequestOnce(requestId, true);
      }, ATTENTION_JUMP_OVERALL_DEADLINE_MS);
      overallDeadlineRef.current = {
        requestId,
        token,
        cancel: () => {
          cancelled = true;
          clearTimeout(timerId);
        },
      };
    },
    [agentKey, terminateAttentionRequestOnce],
  );

  const requestOlderPage = useCallback(
    (attemptKey: string) => {
      const nextAttempt = (historyFetchAttemptsRef.current.get(attemptKey) ?? 0) + 1;
      historyFetchAttemptsRef.current.set(attemptKey, nextAttempt);
      const run = async () => {
        try {
          const loaded = await loadOlder();
          if (!loaded) {
            historyFetchAttemptsRef.current.set(attemptKey, MAX_JUMP_HISTORY_FETCHES);
          }
        } catch {
          historyFetchAttemptsRef.current.set(attemptKey, MAX_JUMP_HISTORY_FETCHES);
        } finally {
          if (isMountedRef.current) {
            setOlderFetchSettledTick((value) => value + 1);
          }
        }
      };
      void run();
    },
    [loadOlder],
  );

  const markAttentionLanded = useCallback(
    (
      topic: TopicUnit,
      attention: TopicAttentionTarget,
      requestId: number,
      highlight: boolean,
      resolvedReplyId?: string,
    ) => {
      if (!recordTerminatedRequestId(terminatedRequestIdsRef.current, requestId)) return;
      if (overallDeadlineRef.current?.requestId === requestId) {
        overallDeadlineRef.current.cancel();
        overallDeadlineRef.current = null;
      }
      if (activeSettleRef.current?.requestId === requestId) {
        activeSettleRef.current = null;
      }
      if (mountWatchdogRef.current?.requestId === requestId) {
        mountWatchdogRef.current.cancel();
        mountWatchdogRef.current = null;
      }
      if (ownedAttentionRequestIdRef.current === requestId) {
        ownedAttentionRequestIdRef.current = null;
      }
      if (highlight) {
        setHighlightedTopicKey(topic.topicKey);
      }
      useTopicStreamViewStore.getState().acknowledgeScrollToTopic(agentKey, requestId);
      onReplyAttentionRevealedRef.current?.(topic, attention, requestId, resolvedReplyId);
    },
    [agentKey, setHighlightedTopicKey],
  );

  // Cancel any in-flight attention request when losing active/focus/foreground state (including
  // Android AppState "blur"), without disturbing plain topic jumps.
  useEffect(() => {
    const wasActive = wasAttentionActiveRef.current;
    wasAttentionActiveRef.current = attentionActive;
    if (wasActive && !attentionActive) {
      const ownedId = ownedAttentionRequestIdRef.current;
      overallDeadlineRef.current?.cancel();
      overallDeadlineRef.current = null;
      activeSettleRef.current?.abortOnly();
      activeSettleRef.current = null;
      mountWatchdogRef.current?.cancel();
      mountWatchdogRef.current = null;
      if (ownedId !== null) {
        terminateAttentionRequestOnce(ownedId, true);
      }
    }
  }, [attentionActive, terminateAttentionRequestOnce]);

  useEffect(() => {
    return subscribeAppActiveFocus((focused) => {
      if (focused) return;
      const ownedId = ownedAttentionRequestIdRef.current;
      if (ownedId !== null) {
        terminateAttentionRequestOnce(ownedId, true);
      }
    });
  }, [terminateAttentionRequestOnce]);

  // Cancel superseded attention request watchers/highlights when a newer requestId replaces it.
  const currentPendingRequestId = pendingScroll?.requestId ?? null;
  useEffect(() => {
    const ownedId = ownedAttentionRequestIdRef.current;
    if (ownedId !== null && ownedId !== currentPendingRequestId) {
      terminateAttentionRequestOnce(ownedId, false);
    }
    if (
      overallDeadlineRef.current &&
      overallDeadlineRef.current.requestId !== currentPendingRequestId
    ) {
      overallDeadlineRef.current.cancel();
      overallDeadlineRef.current = null;
    }
  }, [currentPendingRequestId, terminateAttentionRequestOnce]);

  // Clean up owned attention requests on genuine unmount (StrictMode-safe).
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      ownershipEpochRef.current += 1;
      overallDeadlineRef.current?.cancel();
      overallDeadlineRef.current = null;
      activeSettleRef.current?.abortOnly();
      activeSettleRef.current = null;
      mountWatchdogRef.current?.cancel();
      mountWatchdogRef.current = null;
      const ownedId = ownedAttentionRequestIdRef.current;
      const unmountEpoch = ownershipEpochRef.current;
      if (ownedId !== null) {
        queueMicrotask(() => {
          if (isMountedRef.current || ownershipEpochRef.current !== unmountEpoch) return;
          terminateAttentionRequestOnce(ownedId, true);
        });
      }
    };
  }, [terminateAttentionRequestOnce]);

  // Timeline to topic jump consumption: only acknowledge once the target card is mounted & measured,
  // or after initial history sync finishes AND older history is genuinely exhausted.
  useEffect(() => {
    if (!active || !pendingTopicJump || !jumpStore) return;
    const candidates = topics.filter((topic) => topicMatchesJumpIntent(topic, pendingTopicJump));
    const matchedTopic = candidates.length === 1 ? candidates[0] : undefined;
    if (matchedTopic) {
      if (detailTopicKey !== matchedTopic.topicKey) {
        openDetail(matchedTopic.topicKey);
        return;
      }
      const layout = cardLayoutsRef.current.get(matchedTopic.topicKey);
      if (!layout) {
        return;
      }
      scrollViewRef.current?.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
      setHighlightedTopicKey(matchedTopic.topicKey);
      jumpStore.acknowledgeJump(pendingTopicJump.requestId);
      return;
    }

    // Never consume a jump during cold start before authoritative timeline sync has landed.
    if (!isTimelineSynced) return;

    const attemptKey = `timeline:${pendingTopicJump.requestId}`;
    const attempts = historyFetchAttemptsRef.current.get(attemptKey) ?? 0;
    if (
      pendingTopicJump.epoch &&
      typeof pendingTopicJump.seq === "number" &&
      attempts === 0 &&
      topicPromptJumpInFlightRef.current !== pendingTopicJump.requestId
    ) {
      historyFetchAttemptsRef.current.set(attemptKey, 1);
      topicPromptJumpInFlightRef.current = pendingTopicJump.requestId;
      void getHostRuntimeStore()
        .fetchAgentTimeline(
          serverId,
          mainAgentId,
          planTimelinePromptJump({ epoch: pendingTopicJump.epoch, seq: pendingTopicJump.seq }),
        )
        .catch(() => {
          // A failed targeted fetch leaves normal history paging available.
        })
        .finally(() => {
          if (topicPromptJumpInFlightRef.current === pendingTopicJump.requestId) {
            topicPromptJumpInFlightRef.current = null;
            setTopicPromptJumpSettled((revision) => revision + 1);
          }
        });
      return;
    }

    if (hasOlder) {
      if (canFetchOlderForJump(isLoadingOlder, attempts)) {
        historyFetchAttemptsRef.current.set(attemptKey, attempts + 1);
        void loadOlder();
      }
      // Keep the jump pending while older history still exists (even after auto-fetch cap).
      return;
    }

    if (!isLoadingOlder && topicPromptJumpInFlightRef.current !== pendingTopicJump.requestId) {
      jumpStore.acknowledgeJump(pendingTopicJump.requestId);
    }
  }, [
    active,
    cardLayoutsRef,
    detailTopicKey,
    hasOlder,
    isLoadingOlder,
    isTimelineSynced,
    jumpStore,
    layoutVersion,
    loadOlder,
    mainAgentId,
    openDetail,
    pendingTopicJump,
    scrollViewRef,
    serverId,
    setHighlightedTopicKey,
    topicPromptJumpSettled,
    topics,
  ]);

  // Direct topic scroll consumption:
  // - Attention jumps (exact reply / permission locate): require active focus, settle into real
  //   viewport with exact row visible before confirming, and clean up once by requestId on cancel/fail.
  // - Plain topic jumps (no attention): preserve original semantics across focus changes.
  useEffect(() => {
    if (
      !pendingScroll ||
      !canHandleTopicScroll(workspaceId, pendingScroll.workspaceId) ||
      !canHandleTopicTab(tabId, pendingScroll.tabId)
    ) {
      return;
    }
    const isAttentionJump = Boolean(pendingScroll.attention);
    if (isAttentionJump ? !attentionActive : !active) return;
    if (isAttentionJump) {
      if (terminatedRequestIdsRef.current.has(pendingScroll.requestId)) return;
      ownedAttentionRequestIdRef.current = pendingScroll.requestId;
      armOverallDeadline(pendingScroll.requestId);
    }
    const matchedTopic = matchScrollTopic(topics, pendingScroll);
    const requestState = getScrollRequestState(pendingScroll, matchedTopic, attentionState);
    if (
      shouldDeferTopicJump(requestState, matchedTopic, () => {
        if (isAttentionJump) {
          terminateAttentionRequestOnce(pendingScroll.requestId, true);
        } else {
          acknowledgeScroll(agentKey, pendingScroll.requestId);
        }
        onMissingRequest();
      })
    )
      return;
    if (matchedTopic) {
      revealMatchedTopicScrollTarget({
        serverId,
        agentKey,
        hideSubagentReportsInStream,
        pendingScroll,
        matchedTopic,
        controlTopics,
        detailTopicKey,
        openDetail,
        isTimelineSynced,
        hasOlder,
        isLoadingOlder,
        entriesLoading,
        requestOlderPage,
        historyFetchAttemptsRef,
        cardLayoutsRef,
        scrollViewRef,
        setHighlightedTopicKey,
        attentionRowsRef,
        viewportRef,
        viewportBoundsRef,
        viewportContentHeightRef,
        nativeScrollSignals,
        revealReply,
        revealedRequestRef,
        activeSettleRef,
        mountWatchdogRef,
        acknowledgeScroll,
        markAttentionLanded,
        terminateAttentionRequest: (reqId) => terminateAttentionRequestOnce(reqId, true),
      });
      return;
    }

    resolveUnmatchedTopicScrollTarget({
      agentKey,
      requestId: pendingScroll.requestId,
      isAttentionJump,
      isTimelineSynced,
      hasOlder,
      isLoadingOlder,
      entriesLoading,
      requestState,
      historyFetchAttemptsRef,
      requestOlderPage,
      terminateAttentionRequest: (reqId) => terminateAttentionRequestOnce(reqId, true),
      acknowledgeScroll,
    });
  }, [
    acknowledgeScroll,
    active,
    agentKey,
    armOverallDeadline,
    attentionActive,
    attentionLayoutVersion,
    attentionRowsRef,
    attentionState,
    cardLayoutsRef,
    controlTopics,
    detailTopicKey,
    entriesLoading,
    hasOlder,
    hideSubagentReportsInStream,
    isLoadingOlder,
    isTimelineSynced,
    layoutVersion,
    markAttentionLanded,
    nativeScrollSignals,
    olderFetchSettledTick,
    onMissingRequest,
    openDetail,
    pendingScroll,
    requestOlderPage,
    revealReply,
    scrollViewRef,
    serverId,
    setHighlightedTopicKey,
    tabId,
    terminateAttentionRequestOnce,
    topics,
    viewportBoundsRef,
    viewportContentHeightRef,
    viewportRef,
    workspaceId,
  ]);
}

function createNoopStreamViewportHandle(
  onHoldRow: (rowId: string, apply: () => void, triggerEdge?: DisclosureTriggerEdge) => void,
): StreamViewportHandle {
  return {
    scrollToBottom: () => undefined,
    scrollToMessage: () => false,
    prepareForViewportChange: () => undefined,
    holdRow: onHoldRow,
  };
}

function useNativeScrollSignals(): NativeScrollSignals {
  const ref = useRef<NativeScrollSignals | null>(null);
  ref.current ??= {
    onProgress: new Set(),
    onUserDrag: new Set(),
    onMomentumEnd: new Set(),
  };
  return ref.current;
}

function TopicDetailHeader({
  canArchiveDetail,
  detailArchived,
  contentGutters,
  onClose,
  onArchive,
}: {
  canArchiveDetail: boolean;
  detailArchived: boolean;
  contentGutters?: { paddingLeft: number; paddingRight: number };
  onClose: () => void;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={[styles.detailHeader, contentGutters && inlineUnistylesStyle(contentGutters)]}>
      <View style={styles.detailHeaderInner}>
        <Button
          variant="ghost"
          size="sm"
          style={styles.detailButton}
          onPress={onClose}
          testID="topic-detail-back"
        >
          ‹ {t("topicWorkbench.topicStream.modeTopics")}
        </Button>
        {canArchiveDetail ? (
          <Button
            variant="secondary"
            size="sm"
            style={styles.detailButton}
            onPress={onArchive}
            testID={detailArchived ? "topic-detail-restore" : "topic-detail-archive"}
          >
            {t(
              detailArchived
                ? "topicWorkbench.topicStream.overview.restore"
                : "topicWorkbench.topicStream.overview.archive",
            )}
          </Button>
        ) : null}
      </View>
    </View>
  );
}

function cancelPendingDetailTopicScroll(input: {
  agentKey: string;
  workspaceId: string;
  tabId: string;
  reportScopeKey: string;
  detailTopic: TopicUnit | undefined;
}): void {
  const { agentKey, workspaceId, tabId, reportScopeKey, detailTopic } = input;
  if (!detailTopic) return;
  const store = useTopicStreamViewStore.getState();
  const pending = store.pendingScrollTopicByAgentKey[agentKey];
  if (
    pending &&
    canHandleTopicScroll(workspaceId, pending.workspaceId) &&
    (!pending.tabId || pending.tabId === tabId) &&
    topicMatchesScrollTarget(detailTopic, pending)
  ) {
    store.acknowledgeScrollToTopic(agentKey, pending.requestId);
    cancelPendingTopicReportHighlight(reportScopeKey, pending.requestId);
  }
  const reply = store.activeReplyTopicByAgentKey[agentKey];
  if (reply && topicMatchesScrollTarget(detailTopic, reply)) {
    // The compact composer keeps its scoped draft, but the overview sends to Main.
    store.setActiveReplyTopic(agentKey, null);
  }
}

function resolveTopicDetailContentContainerStyle(
  dockedContentGutters: ReturnType<typeof resolveSubagentReportContentGutters> | undefined,
  bottomClearance: number,
) {
  return [
    styles.contentContainer,
    dockedContentGutters && inlineUnistylesStyle(dockedContentGutters),
    bottomClearance > 0 && inlineUnistylesStyle({ paddingBottom: bottomClearance + 24 }),
  ];
}

export const TopicStreamList = memo(function TopicStreamList({
  serverId,
  workspaceId,
  workspaceHasTopic,
  topicControl,
  mainAgentId,
  streamItems,
  streamHead,
  pendingPermissions,
  pendingPermissionsNode,
  renderOriginalPermissions,
  onOpenOriginalPermission,
  isTurnActive,
  isPaneFocused,
  hideSubagentReportsInStream,
  expandConclusionsByDefault,
  bottomClearance = 0,
  onFocusCompactComposer,
  onErrorToast,
}: TopicStreamListProps) {
  const hideSubagentReports = Boolean(hideSubagentReportsInStream);
  const expandConclusions = Boolean(expandConclusionsByDefault);
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const online = useHostRuntimeIsConnected(serverId);
  const imageReader = useMessageImageReader(client, serverId, workspaceId);
  const appVisible = useAppVisible();
  const appActivelyFocused = useAppActivelyFocused();
  const paneActive = useRetainedPanelActive();
  const { tabId } = usePaneContext();
  const topOverlayInset = useStreamTopOverlayInset();
  const contentMaxWidth = resolveContentMaxWidth(useAppSettings().settings);
  const rootRef = useRef<View | null>(null);
  const panelWidth = useMeasuredPanelWidth(rootRef, true);

  const agentKey = buildTopicAgentKey(serverId, mainAgentId);
  const streamingConclusionId = getStreamingConclusionId(streamHead, isTurnActive);
  const unreadOnly = useTopicStreamViewStore(
    (state) => state.unreadOnlyByAgentKey[agentKey] ?? false,
  );
  const [detailTopicKey, setDetailTopicKey] = useState<string>();
  const setUnreadOnly = useTopicStreamViewStore((state) => state.setUnreadOnly);
  const setActiveReplyTopic = useTopicStreamViewStore((state) => state.setActiveReplyTopic);
  const requestScrollToTopic = useTopicStreamViewStore((state) => state.requestScrollToTopic);
  const openTodoEditor = useTopicStreamViewStore((state) => state.openTodoEditor);

  const supportsTopicThreads = useHostFeature(serverId, "workspaceTopicThreads");
  const {
    view: controlObservation,
    refresh: refreshControl,
    supportsTopicControl,
    hostSupportsTopicControl,
  } = useTopicControlForPane(client, workspaceId, mainAgentId, {
    serverId,
    workspaceHasTopic,
    topicControl,
    paneActive,
    appVisible,
  });
  const controlTopics = controlObservation?.topics ?? null;
  const writeGuardFor = useCallback(
    (topic: Pick<TopicUnit, "topicKey" | "taskId" | "rootMessageId">) =>
      topicWriteGuard(
        supportsTopicControl,
        controlObservation,
        matchTopicControl(controlTopics, topic),
      ),
    [controlObservation, controlTopics, supportsTopicControl],
  );
  const supportsForgeAttachments = useHostFeature(serverId, "forgeSearch");
  const supportsTaskLedger = useHostFeature(serverId, "workspaceTaskLedger");

  const { query: tasksQuery } = useWorkspaceTasks(
    serverId,
    workspaceId,
    paneActive && supportsTaskLedger,
  );
  const { threadEntries, topicAnchors, entriesLoading } = useTopicStreamEntries({
    serverId,
    workspaceId,
    mainAgentId,
    paneActive,
    appVisible,
    online,
    client,
  });
  const { snapshot: readSnapshot } = useWorkspaceTopicReadState(
    serverId,
    workspaceId,
    mainAgentId,
    paneActive,
  );
  const { items: workspaceTodos } = useWorkspaceTodos(serverId, workspaceId, paneActive);
  const { mutate: setTodoStatus } = useSetWorkspaceTodoStatus(serverId);
  const { hasOlder, isLoadingOlder, loadOlder } = useLoadOlderAgentHistory({
    serverId,
    agentId: mainAgentId,
  });

  const readScopeKey = useMemo(
    () => buildTopicInboxReadScopeKey({ serverId, workspaceId, mainAgentId }),
    [mainAgentId, serverId, workspaceId],
  );
  const legacyReadScope = useTopicInboxReadStore((state) => state.scopes[readScopeKey]);

  // Individual primitive / reference-stable selectors for Zustand 5 + React 19 snapshot stability.
  const agentRequiresAttention = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(mainAgentId) ?? session?.agentDetails.get(mainAgentId);
    return agent?.requiresAttention === true;
  });
  const pendingInboxItems = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(mainAgentId) ?? session?.agentDetails.get(mainAgentId);
    return agent?.pendingSubagentInbox?.items;
  });
  const isTimelineSynced = useSessionStore(
    (state) => selectAgentTimelineState(state.sessions[serverId], mainAgentId).status === "synced",
  );
  const combinedItems = useMemo(
    () => (streamHead.length > 0 ? [...streamItems, ...streamHead] : [...streamItems]),
    [streamHead, streamItems],
  );
  const delegationAddresses = useMemo(
    () =>
      getTopicProjectionAgentAddresses(
        {
          items: combinedItems,
          topicAnchors,
          tasks: tasksQuery.data,
          threadEntries,
          pendingInboxItems,
        },
        serverId,
      ),
    [combinedItems, topicAnchors, tasksQuery.data, threadEntries, pendingInboxItems, serverId],
  );
  const delegationAgents = useSessionStore(
    useShallow((state) =>
      delegationAddresses.map(({ serverId: childServerId, agentId }) => {
        const session = state.sessions[childServerId];
        return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      }),
    ),
  );
  const runtimeByAddress = useMemo(() => {
    const runtimes = new Map<string, TopicAgentRuntime>();
    for (const [index, address] of delegationAddresses.entries()) {
      const agent = delegationAgents[index];
      if (agent)
        runtimes.set(JSON.stringify([address.serverId, address.agentId]), {
          title: agent.title,
          status: agent.status,
          turn: agent.turn,
        });
    }
    return runtimes;
  }, [delegationAddresses, delegationAgents]);
  const readAgentRuntime = useCallback(
    (childServerId: string, agentId: string) =>
      runtimeByAddress.get(JSON.stringify([childServerId, agentId])),
    [runtimeByAddress],
  );
  const agentTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [index, address] of delegationAddresses.entries()) {
      if (address.serverId !== serverId) continue;
      const title = delegationAgents[index]?.title?.trim();
      if (title) map.set(address.agentId, title);
    }
    return map;
  }, [delegationAddresses, delegationAgents, serverId]);

  const projection = useMemo(
    () =>
      projectTopicUnits({
        items: combinedItems,
        tasks: tasksQuery.data,
        threadEntries,
        topicAnchors,
        pendingInboxItems,
        todos: workspaceTodos,
        readSnapshot,
        legacyReadScope,
        isTurnActive,
        agentRequiresAttention,
        localServerId: serverId,
        readAgentRuntime,
        agentTitleById,
      }),
    [
      agentRequiresAttention,
      agentTitleById,
      combinedItems,
      isTurnActive,
      legacyReadScope,
      pendingInboxItems,
      readAgentRuntime,
      readSnapshot,
      serverId,
      tasksQuery.data,
      threadEntries,
      topicAnchors,
      workspaceTodos,
    ],
  );

  const pendingAttention = useMemo(
    () =>
      collectPendingTopicAttention(
        projection.topics,
        controlTopics,
        controlObservation?.isCurrentTopic,
        supportsTopicControl,
      ),
    [controlObservation, controlTopics, projection.topics, supportsTopicControl],
  );
  const overviewScope = JSON.stringify([serverId, workspaceId, mainAgentId]);
  const topicAliases = useTopicDraftAliases(overviewScope, projection.topics);
  const openDetail = useCallback(
    (key?: string) => {
      rememberOpenedRoot(overviewScope, projection.topics, key);
      setDetailTopicKey(key);
    },
    [overviewScope, projection.topics],
  );
  const revealReply = useCallback(
    (topic: TopicUnit, itemId: string) => {
      const disclosureKey = buildTopicDisclosureKey(
        agentKey,
        topicAliases.get(topic.topicKey) ?? topic.topicKey,
      );
      const control = matchTopicControl(controlTopics, topic);
      const { main, mainConclusion } = selectTopicCardConclusion(control, serverId);
      const suppressedTurnId =
        mainConclusion?.resultKind === "final_body" ? undefined : main?.turn?.turnId;
      const disclosure = classifyTopicCardReplies(
        topic.replies,
        streamingConclusionId,
        suppressedTurnId,
        control,
        serverId,
        supportsTopicControl,
        hideSubagentReports,
      );
      const store = useTopicStreamViewStore.getState();
      if (disclosure.conclusions.some((reply) => reply.id === itemId)) {
        const sectionKey = JSON.stringify([
          disclosureKey,
          "conclusions",
          main?.turn?.turnId ?? disclosure.currentTurn?.id,
        ]);
        store.setHistoryExpanded(sectionKey, true);
        store.setHistoryExpanded(JSON.stringify([sectionKey, itemId]), true);
      } else if (
        !hideSubagentReports &&
        [...disclosure.requiredReports.values()].some(
          ({ replyIds, sourceKey }) => replyIds.includes(itemId) || sourceKey === itemId,
        )
      ) {
        store.setHistoryExpanded(`${disclosureKey}:required-reports`, true);
      } else if (!hideSubagentReports && disclosure.reports.some((reply) => reply.id === itemId)) {
        store.setHistoryExpanded(
          `${disclosureKey}:${supportsTopicControl ? "required-reports" : "reports"}`,
          true,
        );
      } else if (disclosure.activity.some((reply) => reply.id === itemId)) {
        store.setHistoryExpanded(`${disclosureKey}:activity`, true);
      }
    },
    [
      agentKey,
      controlTopics,
      hideSubagentReports,
      serverId,
      streamingConclusionId,
      supportsTopicControl,
      topicAliases,
    ],
  );

  const {
    archivedOnly,
    detailTopic,
    detailArchived,
    canArchiveDetail,
    visibleItems,
    toggleArchivedOnly,
    toggleDetailArchive,
  } = useTopicOverviewState({
    overviewScope,
    topicAliases,
    detailTopicKey,
    unreadOnly,
    topics: projection.topics,
    pendingAttention,
  });
  const detailUiKey = localTopicKey(detailTopic, topicAliases);
  useRebindTopicReply(agentKey, detailTopic, detailUiKey, supportsTopicControl);

  const scrollViewRef = useRef<ScrollView>(null);
  const attentionViewportRef = useRef<View>(null);
  const attentionRowsRef = useRef(new Map<string, View>());
  const publishedAttentionRowsRef = useRef(new Map<string, View>());
  const scheduleAttentionLayoutRef = useRef<(() => void) | null>(null);
  const [attentionLayoutVersion, updateAttentionLayout] = useReducer(
    (version: number) => version + 1,
    0,
  );
  useLayoutEffect(() => {
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      // Unistyles can detach and reattach the same node during a single commit.
      queueMicrotask(() => {
        if (scheduleAttentionLayoutRef.current !== schedule) return;
        queued = false;
        const rows = attentionRowsRef.current;
        const published = publishedAttentionRowsRef.current;
        if (rows.size === published.size) {
          let unchanged = true;
          for (const [key, row] of rows) {
            if (published.get(key) !== row) {
              unchanged = false;
              break;
            }
          }
          if (unchanged) return;
        }
        publishedAttentionRowsRef.current = new Map(rows);
        updateAttentionLayout();
      });
    };
    scheduleAttentionLayoutRef.current = schedule;
    schedule(); // Include refs attached before setup, including after a StrictMode replay.
    return () => {
      scheduleAttentionLayoutRef.current = null;
    };
  }, []);
  const registerAttentionRow = useCallback((key: string, row: View | null) => {
    const rows = attentionRowsRef.current;
    if (row ? rows.get(key) === row : !rows.has(key)) return;
    if (row) rows.set(key, row);
    else rows.delete(key);
    scheduleAttentionLayoutRef.current?.();
  }, []);
  const cardLayoutsRef = useRef<Map<string, TopicLayoutRect>>(new Map());
  const viewportBoundsRef = useRef<TopicViewportBounds>({ scrollY: 0, height: 0, measured: false });
  const activeDisclosureHoldRef = useRef<ActiveDisclosureHold | null>(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [viewportBounds, setViewportBounds] = useState<TopicViewportBounds>({
    scrollY: 0,
    height: 0,
    measured: false,
  });
  const [highlightedTopicKey, setHighlightedTopicKey] = useState<string | null>(null);
  useEffect(() => {
    if (!highlightedTopicKey) return;
    const timer = setTimeout(() => setHighlightedTopicKey(null), 2400);
    return () => clearTimeout(timer);
  }, [highlightedTopicKey]);
  const [replyingTopics, setReplyingTopics] = useState<ReadonlySet<string>>(() => new Set());
  const [retryUploadNames, setRetryUploadNames] = useState<ReadonlyMap<string, string[]>>(
    () => new Map(),
  );
  const { pickFiles } = useFilePicker();

  const disclosureViewportRef = useRef<StreamViewportHandle | null>(null);
  if (disclosureViewportRef.current === null) {
    disclosureViewportRef.current = createNoopStreamViewportHandle(
      (rowId, apply, triggerEdge = "top") => {
        const beforeLayout = cardLayoutsRef.current.get(rowId);
        if (beforeLayout) {
          activeDisclosureHoldRef.current = {
            rowId,
            triggerEdge,
            beforeY: beforeLayout.y,
            beforeHeight: beforeLayout.height,
            beforeScrollY: viewportBoundsRef.current.scrollY,
          };
        }
        apply();
      },
    );
  }

  const nativeScrollSignals = useNativeScrollSignals();
  const viewportContentHeightRef = useRef(0);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
      if (contentSize && contentSize.height > 0) {
        viewportContentHeightRef.current = contentSize.height;
      }
      const height = layoutMeasurement.height;
      const next: TopicViewportBounds = {
        scrollY: contentOffset.y,
        height: height > 0 ? height : viewportBoundsRef.current.height,
        measured: height > 0 || viewportBoundsRef.current.measured,
      };
      viewportBoundsRef.current = next;
      setViewportBounds(next);
      for (const listener of nativeScrollSignals.onProgress) listener();
    },
    [nativeScrollSignals],
  );

  const handleContentSizeChange = useCallback((_width: number, height: number) => {
    if (height > 0) {
      viewportContentHeightRef.current = height;
    }
  }, []);

  const handleScrollBeginDrag = useCallback(() => {
    for (const listener of nativeScrollSignals.onUserDrag) listener();
  }, [nativeScrollSignals]);

  const handleMomentumScrollEnd = useCallback(() => {
    for (const listener of nativeScrollSignals.onMomentumEnd) listener();
  }, [nativeScrollSignals]);

  const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height;
    if (height <= 0) return;
    setViewportBounds((prev) => {
      if (prev.measured && prev.height === height) return prev;
      const next: TopicViewportBounds = { ...prev, height, measured: true };
      viewportBoundsRef.current = next;
      return next;
    });
  }, []);

  const recordCardLayout = useCallback((topicKey: string, event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    const prev = cardLayoutsRef.current.get(topicKey);
    const nextLayout: TopicLayoutRect = { y, height };
    cardLayoutsRef.current.set(topicKey, nextLayout);

    const activeHold = activeDisclosureHoldRef.current;
    if (activeHold && activeHold.rowId === topicKey) {
      activeDisclosureHoldRef.current = null;
      const compensatedY = computeDisclosureScrollCompensation(activeHold, nextLayout);
      if (compensatedY !== null) {
        scrollViewRef.current?.scrollTo({ y: compensatedY, animated: false });
      }
    }

    if (!prev || prev.y !== y || prev.height !== height) {
      setLayoutVersion((version) => version + 1);
    }
  }, []);

  const clearCardLayout = useCallback((topicKey: string) => {
    if (cardLayoutsRef.current.delete(topicKey)) {
      setLayoutVersion((version) => version + 1);
    }
  }, []);

  const {
    scopeKey: reportScopeKey,
    subagentReports,
    handleTopicScrollLanded,
    handleTopicScrollCancelledOrFailed,
    onVisibleReportReplyIds,
  } = useTopicSubagentReportsSection({
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic,
    isPaneFocused,
    hideSubagentReportsInStream: hideSubagentReports,
    isTurnActive,
    streamHead,
    streamingConclusionId,
    controlTopics,
    agentKey,
    tabId,
    detailTopic,
    attentionLayoutVersion,
    attentionRowsRef,
    scrollViewRef,
    items: combinedItems,
    threadEntries,
    topics: projection.topics,
    panelWidth,
    contentMaxWidth,
    requestScrollToTopic,
  });

  const dockedLeftRailInset = subagentReports.isWideRailDocked
    ? subagentReports.effectiveLeftInset
    : 0;
  useRegisterChatColumnLeftInset(dockedLeftRailInset);

  const dockedContentGutters = useMemo(
    () =>
      subagentReports.isWideRailDocked
        ? resolveSubagentReportContentGutters({
            docked: true,
            hasReports: subagentReports.totalCount > 0,
            panelWidth,
            contentMaxWidth,
            outlineInset: 0,
          })
        : undefined,
    [contentMaxWidth, panelWidth, subagentReports.isWideRailDocked, subagentReports.totalCount],
  );

  const subagentReportIdLookupKey = serializeSubagentReportIdLookup(subagentReports.reports);
  const subagentReportIdLookup = useMemo(
    () => parseSubagentReportIdLookup(subagentReportIdLookupKey),
    [subagentReportIdLookupKey],
  );

  const isPaneActive = paneActive && isPaneFocused && appVisible;
  const isAttentionJumpActive = paneActive && isPaneFocused && appActivelyFocused;
  const attentionState = useTopicAttentionState({
    pendingAttention,
    control: controlObservation,
  });
  const notifyMissingRequest = useCallback(
    () => onErrorToast?.(t("topicWorkbench.durableItems.unavailable")),
    [onErrorToast, t],
  );
  useTopicStreamScrollTargets({
    serverId,
    workspaceId,
    tabId,
    mainAgentId,
    agentKey,
    hideSubagentReportsInStream: hideSubagentReports,
    active: isPaneActive,
    attentionActive: isAttentionJumpActive,
    topics: projection.topics,
    controlTopics,
    detailTopicKey: detailCanonicalKey(detailTopic),
    openDetail,
    isTimelineSynced,
    hasOlder,
    isLoadingOlder,
    entriesLoading,
    loadOlder,
    cardLayoutsRef,
    layoutVersion,
    attentionRowsRef,
    attentionLayoutVersion,
    revealReply,
    viewportRef: attentionViewportRef,
    viewportBoundsRef,
    viewportContentHeightRef,
    nativeScrollSignals,
    scrollViewRef,
    setHighlightedTopicKey,
    attentionState,
    onMissingRequest: notifyMissingRequest,
    onReplyAttentionRevealed: handleTopicScrollLanded,
    onScrollCancelledOrFailed: handleTopicScrollCancelledOrFailed,
  });

  const handleAutoMarkRead = useCallback(
    (input: {
      topicKey: string;
      seq: number | null;
      epoch?: string | null;
      timestampMs: number;
      fallbackItemIds: string[];
    }) => {
      void markTopicReadOnHost({
        queryClient,
        serverId,
        workspaceId,
        mainAgentId,
        topicKey: input.topicKey,
        mode: "read",
        epoch: input.epoch,
        seq: input.epoch ? (input.seq ?? undefined) : undefined,
        timestampMs: input.timestampMs,
        fallbackItemIds: input.fallbackItemIds,
      }).catch(() => undefined);
    },
    [mainAgentId, queryClient, serverId, workspaceId],
  );

  const handleMarkTopicMode = useCallback(
    (topic: TopicUnit, mode: "read" | "unread") => {
      void markTopicReadOnHost({
        queryClient,
        serverId,
        workspaceId,
        mainAgentId,
        topicKey: topic.topicKey,
        mode,
        epoch: projection.watermark.epoch,
        seq: computeTopicReadSequence(topic, projection.watermark.epoch) ?? undefined,
        timestampMs: topic.latestTimestampMs,
        fallbackItemIds: topic.replies.map((reply) => reply.id),
      }).catch((err) => {
        onErrorToast?.(err instanceof Error ? err.message : String(err));
      });
    },
    [mainAgentId, onErrorToast, projection.watermark.epoch, queryClient, serverId, workspaceId],
  );

  const handleOpenAgentBeside = useCallback(
    (input: { targetAgentId: string; targetServerId?: string; topic: TopicUnit }) => {
      openSubagentFromTopic({
        serverId,
        workspaceId,
        targetServerId: input.targetServerId,
        targetAgentId: input.targetAgentId,
        mainAgentId,
        topicKey: input.topic.topicKey,
        taskId: input.topic.taskId,
        rootMessageId: input.topic.rootMessageId,
        promptPreview: input.topic.rootPrompt.text.slice(0, 60),
        parentTabId: tabId,
        location: "side",
      });
    },
    [mainAgentId, serverId, tabId, workspaceId],
  );

  const submitLocks = useRef(new Set<string>());
  const handleSubmitDesktopReply = useCallback(
    async (
      topic: TopicUnit,
      text: string,
      routeMode: TopicReplyRouteMode,
      clientMessageId?: string,
      attachments: ComposerAttachment[] = [],
      control?: TopicReplyControl,
    ): Promise<boolean> => {
      if (!writeGuardFor(topic)() || submitLocks.current.has(topic.topicKey)) return false;
      if (
        control?.expectedBurstRecipient &&
        (!supportsTopicControl || control.expectedBurstRecipient.kind === "legacy")
      ) {
        onErrorToast?.(t("topicWorkbench.control.targetChanged"));
        return false;
      }
      submitLocks.current.add(topic.topicKey);
      setReplyingTopics(new Set(submitLocks.current));
      try {
        const sent = await submitActiveTopicReply({
          queryClient,
          serverId,
          workspaceId,
          agentId: mainAgentId,
          activeReplyTopic: {
            topicKey: topic.topicKey,
            taskId: topic.taskId,
            rootMessageId: topic.rootMessageId,
            promptPreview: topic.rootPrompt.text.slice(0, 240),
            leadAgentId: topic.leadAgentId,
            leadServerId: topic.leadServerId,
            leadTitle: topic.leadTitle,
            routeMode,
          },
          payload: { text, attachments, cwd: "" },
          control,
          clientMessageId,
          supportsTopicThreads,
          supportsForgeAttachments,
          disconnectedMessage: t("workspace.terminal.hostDisconnected"),
        });
        return sent;
      } catch (err) {
        onErrorToast?.(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        submitLocks.current.delete(topic.topicKey);
        setReplyingTopics(new Set(submitLocks.current));
      }
    },
    [
      mainAgentId,
      onErrorToast,
      queryClient,
      serverId,
      supportsForgeAttachments,
      supportsTopicControl,
      supportsTopicThreads,
      t,
      workspaceId,
      writeGuardFor,
    ],
  );

  const pickRetryAttachments = useCallback(
    async (names: string[], canWrite: () => boolean) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      // The picker must start during the retry button's press on web.
      const files = await pickFiles();
      if (!files || !canWrite()) return;
      if (files.length !== names.length) {
        onErrorToast?.(
          t("topicWorkbench.topicStream.retryUploadFiles", { files: names.join(", ") }),
        );
        return;
      }
      return (await uploadFileAttachments({ client, files, canUpload: canWrite })).map(
        ({ attachment }) => attachment,
      );
    },
    [client, onErrorToast, pickFiles, t],
  );

  const handleRetryTopic = useCallback(
    async (topic: TopicUnit, retry: { entryId: string; text: string }) => {
      const canWrite = writeGuardFor(topic);
      if (!canWrite() || !supportsTopicThreads || submitLocks.current.has(topic.topicKey)) return;
      const key = JSON.stringify([
        serverId,
        workspaceId,
        mainAgentId,
        topic.topicKey,
        retry.entryId,
      ]);
      submitLocks.current.add(topic.topicKey);
      setReplyingTopics(new Set(submitLocks.current));
      let intent = retryIntents.get(key);
      let acknowledged = false;
      try {
        const names = retryUploadNames.get(retry.entryId);
        if (names && !intent?.attachments) {
          const attachments = await pickRetryAttachments(names, canWrite);
          if (!attachments) return;
          intent = {
            clientMessageId: intent?.clientMessageId ?? generateMessageId(),
            attachments,
          };
        }
        if (!canWrite()) return;
        intent ??= { clientMessageId: generateMessageId() };
        retryIntents.set(key, intent);
        await replyToWorkspaceTopic({
          queryClient,
          serverId,
          workspaceId,
          mainAgentId,
          topicKey: topic.topicKey,
          retryOfEntryId: retry.entryId,
          text: retry.text.trim() || "[attachment]",
          ...intent,
        });
        acknowledged = true;
        setRetryUploadNames((current) => {
          if (!current.has(retry.entryId)) return current;
          const next = new Map(current);
          next.delete(retry.entryId);
          return next;
        });
      } catch (err) {
        acknowledged = err instanceof TopicReplyRejectedError;
        const names = err instanceof TopicReplyRejectedError ? readRetryUploadNames(err) : null;
        if (names) {
          setRetryUploadNames((current) => new Map(current).set(retry.entryId, names));
          return;
        }
        onErrorToast?.(err instanceof Error ? err.message : String(err));
      } finally {
        if (acknowledged && retryIntents.get(key) === intent) retryIntents.delete(key);
        submitLocks.current.delete(topic.topicKey);
        setReplyingTopics(new Set(submitLocks.current));
      }
    },
    [
      mainAgentId,
      onErrorToast,
      pickRetryAttachments,
      queryClient,
      retryUploadNames,
      serverId,
      supportsTopicThreads,
      workspaceId,
      writeGuardFor,
    ],
  );

  const handleActivateCompactReply = useCallback(
    (
      topic: TopicUnit,
      routeMode: TopicReplyRouteMode,
      quote?: QuoteComposerAttachment,
      suggestedText?: string,
      control?: TopicReplyControl,
    ) => {
      if ((quote || suggestedText) && !writeGuardFor(topic)()) return;
      const active = useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey];
      const draftTopicKey = topicAliases.get(topic.topicKey);
      const target = {
        topicKey: topic.topicKey,
        draftTopicKey,
        taskId: topic.taskId,
        rootMessageId: topic.rootMessageId,
        leadAgentId: topic.leadAgentId,
        leadServerId: topic.leadServerId,
        leadTitle: topic.leadTitle,
        promptPreview: topic.rootPrompt.text,
        routeMode:
          quote && active?.topicKey === topic.topicKey && !active.decisionContext
            ? active.routeMode
            : compactReplyRouteForTopic(
                routeMode,
                Boolean(draftTopicKey),
                supportsTopicControl,
                control,
              ),
      };
      if ((quote || suggestedText) && isHandoffInputLocked(serverId, mainAgentId)) return;
      const draftKey =
        quote || suggestedText
          ? compactTopicReplyDraftKey(
              resolveReplyComposerDraftKey({ serverId, workspaceId, agentId: mainAgentId, target }),
              target,
              control,
            )
          : null;
      if (draftKey && isTopicComposerDraftSubmitting(draftKey)) {
        onErrorToast?.(t("topicWorkbench.topicStream.quoteAfterSending"));
        return;
      }
      setActiveReplyTopic(agentKey, target);
      if ((quote || suggestedText) && draftKey) {
        useDraftStore.getState().updateDraftInput({
          draftKey,
          update: (draft) => ({
            ...draft,
            text: draft.text || suggestedText || "",
            attachments: quote ? [...draft.attachments, quote] : draft.attachments,
          }),
        });
      }
      onFocusCompactComposer?.();
    },
    [
      agentKey,
      mainAgentId,
      onErrorToast,
      onFocusCompactComposer,
      serverId,
      setActiveReplyTopic,
      supportsTopicControl,
      t,
      topicAliases,
      workspaceId,
      writeGuardFor,
    ],
  );

  const timelineJumpStore = useOptionalTopicMessageJumpStore();
  const handleOpenTimeline = useCallback(
    (topic: TopicUnit) => {
      if (!timelineJumpStore) return;
      timelineJumpStore.requestJump({
        serverId,
        agentId: mainAgentId,
        destination: "timeline",
        itemId: topic.rootPrompt.item?.id ?? null,
        messageId: topic.rootMessageId ?? null,
        epoch: topic.rootPrompt.epoch,
        seq: topic.rootPrompt.seq,
      });
      useTopicStreamViewStore.getState().setViewMode(agentKey, "timeline");
    },
    [agentKey, mainAgentId, serverId, timelineJumpStore],
  );

  const handleJumpToPeerTopic = useCallback(
    (peerTaskId: string) => {
      requestScrollToTopic(agentKey, `task:${peerTaskId}`, true, { taskId: peerTaskId });
    },
    [agentKey, requestScrollToTopic],
  );

  const handleJumpToRedirectTarget = useCallback(
    (target: TopicRedirectTarget) => {
      requestScrollToTopic(agentKey, target.topicKey, true, {
        taskId: target.taskId,
        rootMessageId: target.rootMessageId,
      });
    },
    [agentKey, requestScrollToTopic],
  );

  const todoWriteScope = useCallback(
    ({ topicKey, taskId, rootMessageId }: TopicUnit) =>
      supportsTopicControl ? { mainAgentId, topicKey, taskId, rootMessageId } : undefined,
    [mainAgentId, supportsTopicControl],
  );
  const handleConvertToTodo = useCallback(
    (input: {
      topic: TopicUnit;
      title: string;
      note?: string;
      sourceMessageId?: string;
      authorAgentId?: string;
    }) => {
      if (!writeGuardFor(input.topic)()) return;
      openTodoEditor({
        serverId,
        workspaceId,
        topicWriteScope: todoWriteScope(input.topic),
        initialTitle: input.title,
        initialNote: input.note,
        source: {
          mainAgentId,
          topicKey: input.topic.topicKey,
          taskId: input.topic.taskId,
          rootMessageId: input.topic.rootMessageId,
          sourceMessageId: input.sourceMessageId,
          authorAgentId: input.authorAgentId,
          topicTitlePreview: input.topic.rootPrompt.text.slice(0, 80) || input.topic.topicKey,
        },
      });
    },
    [mainAgentId, openTodoEditor, serverId, todoWriteScope, workspaceId, writeGuardFor],
  );

  const handleToggleTodoStatus = useCallback(
    (todo: WorkspaceTodoItem, topic: TopicUnit) => {
      const canWrite = writeGuardFor(topic);
      if (!canWrite()) return;
      setTodoStatus({
        canWrite,
        workspaceId,
        todoId: todo.todoId,
        expectedRevision: todo.revision,
        status: todo.status === "completed" ? "pending" : "completed",
      });
    },
    [setTodoStatus, workspaceId, writeGuardFor],
  );

  const handleEditTodo = useCallback(
    (todo: WorkspaceTodoItem, topic: TopicUnit) => {
      if (!writeGuardFor(topic)()) return;
      openTodoEditor({
        topicWriteScope: todoWriteScope(topic),
        serverId,
        workspaceId,
        existingTodo: todo,
      });
    },
    [openTodoEditor, serverId, todoWriteScope, workspaceId, writeGuardFor],
  );

  const handleShowAllTopics = useCallback(() => {
    setUnreadOnly(agentKey, false);
  }, [agentKey, setUnreadOnly]);

  const handleLoadOlderPress = useCallback(() => {
    void loadOlder();
  }, [loadOlder]);

  // Read layoutVersion to ensure cards receive freshly measured cardLayout props after layout.
  const measuredLayoutSnapshot = useMemo(() => {
    void layoutVersion;
    return new Map(cardLayoutsRef.current);
  }, [layoutVersion]);

  const handleOpenOverviewItem = useCallback(
    ({ topic, attention }: TopicOverviewItem) => {
      if (topic.redirectedTo) {
        handleJumpToRedirectTarget(topic.redirectedTo);
        return;
      }
      openDetail(topic.topicKey);
      if (attention) {
        requestScrollToTopic(agentKey, topic.topicKey, true, {
          workspaceId,
          tabId,
          taskId: topic.taskId,
          rootMessageId: topic.rootMessageId,
          attention: attention.target,
        });
      }
    },
    [agentKey, handleJumpToRedirectTarget, openDetail, requestScrollToTopic, tabId, workspaceId],
  );
  const handleCloseDetail = useCallback(() => {
    cancelPendingDetailTopicScroll({
      agentKey,
      workspaceId,
      tabId,
      reportScopeKey,
      detailTopic,
    });
    openDetail(undefined);
  }, [agentKey, detailTopic, openDetail, reportScopeKey, tabId, workspaceId]);
  const handleArchiveDetail = useCallback(() => {
    if (toggleDetailArchive()) handleCloseDetail();
  }, [handleCloseDetail, toggleDetailArchive]);
  const originalPermissions = (
    <TopicOriginalPermissions
      controlObservation={controlObservation}
      onOpenOriginalPermission={onOpenOriginalPermission}
      pendingPermissions={pendingPermissions}
      serverId={serverId}
      online={online}
      supportsTopicControl={supportsTopicControl}
      agentKey={agentKey}
      refresh={refreshControl}
      renderOriginalPermissions={renderOriginalPermissions}
      pendingPermissionsNode={pendingPermissionsNode}
    />
  );
  const notice = (
    <TopicControlNotice
      workspaceHasTopic={workspaceHasTopic}
      online={online}
      hostSupportsTopicControl={hostSupportsTopicControl}
      observation={controlObservation}
      refresh={refreshControl}
    />
  );
  const overviewFooter = useMemo(
    () => (
      <LoadOlderTopicsButton
        hasOlder={hasOlder}
        loading={isLoadingOlder}
        onPress={handleLoadOlderPress}
      />
    ),
    [hasOlder, isLoadingOlder, handleLoadOlderPress],
  );
  const empty = useMemo(
    () => (
      <TopicOverviewEmpty isUnread={unreadOnly && !archivedOnly} onShowAll={handleShowAllTopics} />
    ),
    [archivedOnly, handleShowAllTopics, unreadOnly],
  );
  const overviewPaneKey = JSON.stringify([overviewScope, tabId, archivedOnly, unreadOnly]);
  const card = detailTopic && (
    <DisclosureRow
      key={detailUiKey}
      rowId={detailTopic.topicKey}
      viewportRef={disclosureViewportRef}
    >
      <TopicCardLayoutSlot
        topicKey={detailTopic.topicKey}
        onRecordLayout={recordCardLayout}
        onClearLayout={clearCardLayout}
      >
        <TopicAttentionLayoutContext.Provider value={registerAttentionRow}>
          <TopicThreadCard
            agentKey={agentKey}
            serverId={serverId}
            workspaceId={workspaceId}
            workspaceHasTopic={workspaceHasTopic}
            hideSubagentReportsInStream={hideSubagentReports}
            expandConclusionsByDefault={expandConclusions}
            subagentReportIdLookup={subagentReportIdLookup}
            topic={detailTopic}
            localTopicKey={detailUiKey}
            mainAgentId={mainAgentId}
            controlEnabled={supportsTopicControl}
            controlClient={online ? client : null}
            control={matchTopicControl(controlTopics, detailTopic)}
            controlObservation={controlObservation}
            refreshControl={refreshControl}
            imageReader={imageReader}
            isPaneFocused={isPaneFocused}
            viewportBounds={viewportBounds}
            cardLayout={measuredLayoutSnapshot.get(detailTopic.topicKey) ?? null}
            isHighlighted={highlightedTopicKey === detailTopic.topicKey}
            isReplying={replyingTopics.has(detailTopic.topicKey)}
            streamingConclusionId={streamingConclusionId}
            onOpenTimeline={timelineJumpStore ? handleOpenTimeline : undefined}
            onVisibleReportReplyIds={onVisibleReportReplyIds}
            onJumpToPeerTopic={handleJumpToPeerTopic}
            onJumpToTopic={handleJumpToRedirectTarget}
            readEpoch={projection.watermark.epoch}
            onAutoMarkRead={handleAutoMarkRead}
            onMarkTopicMode={handleMarkTopicMode}
            onOpenAgentBeside={handleOpenAgentBeside}
            onSubmitDesktopReply={handleSubmitDesktopReply}
            onRetryTopic={supportsTopicThreads ? handleRetryTopic : undefined}
            retryUploadNames={retryUploadNames}
            onActivateCompactReply={handleActivateCompactReply}
            onConvertToTodo={handleConvertToTodo}
            onToggleTodoStatus={handleToggleTodoStatus}
            onEditTodo={handleEditTodo}
          />
        </TopicAttentionLayoutContext.Provider>
      </TopicCardLayoutSlot>
    </DisclosureRow>
  );
  return (
    <View
      ref={rootRef}
      style={[
        styles.root,
        inlineUnistylesStyle({
          paddingTop: topOverlayInset,
        }),
      ]}
      testID="topic-stream-list"
    >
      <TopicOverview
        key={overviewPaneKey}
        paneKey={overviewPaneKey}
        items={visibleItems}
        topicAliases={topicAliases}
        archivedOnly={archivedOnly}
        hidden={Boolean(detailTopic)}
        active={isPaneActive}
        bottomClearance={bottomClearance}
        contentGutters={dockedContentGutters}
        historyComplete={historyIsComplete(
          isTimelineSynced,
          hasOlder,
          isLoadingOlder,
          tasksQuery.isFetching,
          entriesLoading,
        )}
        onArchivedOnlyChange={toggleArchivedOnly}
        onOpen={handleOpenOverviewItem}
        notice={
          <>
            {notice}
            {detailTopic ? null : originalPermissions}
          </>
        }
        footer={overviewFooter}
        empty={empty}
      />
      {detailTopic ? (
        <>
          <TopicDetailHeader
            canArchiveDetail={canArchiveDetail}
            detailArchived={detailArchived}
            contentGutters={dockedContentGutters}
            onClose={handleCloseDetail}
            onArchive={handleArchiveDetail}
          />
          <View
            ref={attentionViewportRef}
            collapsable={false}
            style={styles.scroll}
            onLayout={handleViewportLayout}
          >
            <HighlightedSubagentReportContext.Provider value={subagentReports.highlightedTarget}>
              <ScrollView
                key={detailUiKey}
                ref={scrollViewRef}
                style={styles.scroll}
                contentContainerStyle={resolveTopicDetailContentContainerStyle(
                  dockedContentGutters,
                  bottomClearance,
                )}
                keyboardShouldPersistTaps="handled"
                onScroll={handleScroll}
                onContentSizeChange={handleContentSizeChange}
                onScrollBeginDrag={handleScrollBeginDrag}
                onTouchStart={isNative ? handleScrollBeginDrag : undefined}
                onMomentumScrollEnd={handleMomentumScrollEnd}
                scrollEventThrottle={16}
                testID="topic-detail"
              >
                <TopicPendingAttentionList
                  items={pendingAttention.filter(({ topic }) => topic === detailTopic)}
                  agentKey={agentKey}
                  workspaceId={workspaceId}
                />
                {card}
                {originalPermissions}
              </ScrollView>
            </HighlightedSubagentReportContext.Provider>
          </View>
        </>
      ) : null}
      {renderTopicSubagentReportOverlay(subagentReports, topOverlayInset)}
    </View>
  );
});

function detailCanonicalKey(topic: TopicUnit | undefined) {
  return topic?.topicKey;
}

function localTopicKey(topic: TopicUnit | undefined, aliases: ReadonlyMap<string, string>) {
  return topic && (aliases.get(topic.topicKey) ?? topic.topicKey);
}

function historyIsComplete(
  timelineSynced: boolean,
  hasOlder: boolean,
  loading: boolean,
  fetchingTasks: boolean,
  entriesLoading: boolean,
) {
  return timelineSynced && !hasOlder && !loading && !fetchingTasks && !entriesLoading;
}

function getStreamingConclusionId(streamHead: readonly StreamItem[], isTurnActive: boolean) {
  if (!isTurnActive) return undefined;
  const lastLiveItem = streamHead.at(-1);
  return lastLiveItem?.kind === "assistant_message" ? lastLiveItem.id : undefined;
}

function useTopicStreamEntries({
  serverId,
  workspaceId,
  mainAgentId,
  paneActive,
  appVisible,
  online,
  client,
}: {
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  paneActive: boolean;
  appVisible: boolean;
  online: boolean;
  client: ReturnType<typeof useHostRuntimeClient>;
}) {
  const queryClient = useQueryClient();
  const {
    entries: threadEntries,
    anchors: topicAnchors,
    refetch: refetchTopicEntries,
    isLoading: entriesLoading,
  } = useWorkspaceTopicEntries(serverId, workspaceId, mainAgentId, paneActive);
  const hasPendingFollowup = threadEntries.some(
    (entry) =>
      entry.role === "user_followup" &&
      !entry.retryable &&
      (entry.status === "queued" || entry.status === "running"),
  );
  useEffect(() => {
    if (!online || !paneActive || !appVisible || !hasPendingFollowup) return;
    // The initial response is queued and later delivery updates can be missed.
    // Read the persisted entries so a different turn cannot settle this follow-up.
    const interval = setInterval(() => {
      void refetchTopicEntries({ cancelRefetch: false });
    }, PENDING_FOLLOWUP_REFRESH_MS);
    return () => clearInterval(interval);
  }, [appVisible, hasPendingFollowup, online, paneActive, refetchTopicEntries]);
  const supportsTopicAnchorEvents = useHostFeature(serverId, "workspaceTopicAnchorEvents");
  useEffect(() => {
    // COMPAT(workspaceTopicAnchorEvents): added in v0.18.0, remove gate after 2027-06-01.
    if (!supportsTopicAnchorEvents || !client || !paneActive) return;
    const observation = client.observeEvents(["workspace.topic.anchor.updated"]);
    const unsubscribe = observation.subscribe({
      snapshot: () => {
        void refetchTopicEntries().catch(() => undefined);
      },
      update: (message) => {
        if (message.type !== "workspace.topic.anchor.updated") return;
        const { payload } = message;
        if (payload.workspaceId !== workspaceId || payload.mainAgentId !== mainAgentId) return;
        applyTopicAnchorToCache(queryClient, serverId, payload);
      },
    });
    void observation.ready.catch(() => undefined);
    return () => {
      unsubscribe();
      void observation.release().catch(() => undefined);
    };
  }, [
    client,
    mainAgentId,
    paneActive,
    queryClient,
    refetchTopicEntries,
    serverId,
    supportsTopicAnchorEvents,
    workspaceId,
  ]);
  return { threadEntries, topicAnchors, entriesLoading };
}

function getTopicRootIdentity(topic: TopicUnit) {
  return topic.rootPrompt.item
    ? getHumanPromptRootIdentity(topic.rootPrompt.item)
    : { preferredId: topic.rootMessageId, ids: [topic.rootMessageId] };
}

function getUnambiguousRootAlias(
  topic: TopicUnit,
  root: ReturnType<typeof getTopicRootIdentity>,
  counts: ReadonlyMap<string, number>,
) {
  const taskRoot = topic.task?.rootMessageId;
  if (!topic.taskId || topic.redirectedTo || !root.preferredId || !taskRoot) return;
  if (!root.ids.includes(taskRoot)) return;
  if (counts.get(root.preferredId) === 1 && counts.get(taskRoot) === 1) {
    return `msg:${root.preferredId}`;
  }
}

function rememberOpenedRoot(scope: string, topics: readonly TopicUnit[], key?: string) {
  if (!key?.startsWith("msg:")) return;
  const root = key.slice(4);
  const roots = topics.filter((topic) => getTopicRootIdentity(topic).ids.includes(root));
  if (roots.length !== 1 || roots[0]?.topicKey !== key || roots[0].redirectedTo) return;
  const store = useTopicStreamViewStore.getState();
  if (store.topicDraftAliasesByScope[scope]?.[key] !== key) {
    store.rememberTopicDraftAliases(scope, { [key]: key });
  }
}

function compactReplyRouteForTopic(
  routeMode: TopicReplyRouteMode,
  promoted: boolean,
  supportsTopicControl: boolean,
  requestedControl?: TopicReplyControl,
): TopicReplyRouteMode {
  // An unbound legacy topic routed to Main. Keep that draft and an explicit
  // reply to the newly discovered lead in separate composer scopes.
  return promoted && !supportsTopicControl && !requestedControl ? "main" : routeMode;
}

function hasRememberedRoot(
  root: string,
  canonical: string,
  saved: Record<string, string> | undefined,
  previous: ReadonlySet<string> | undefined,
  archived: Record<string, true> | undefined,
) {
  return (
    saved?.[canonical] === root || saved?.[root] === root || previous?.has(root) || archived?.[root]
  );
}

function useTopicDraftAliases(scope: string, topics: readonly TopicUnit[]) {
  const saved = useTopicStreamViewStore((state) => state.topicDraftAliasesByScope[scope]);
  const archived = useTopicStreamViewStore((state) => state.archivedTopicsByScope[scope]);
  const previous = useRef<{ scope: string; keys: Set<string> }>(null);
  const resolved = useMemo(() => {
    const aliases = new Map<string, string>();
    const additions: Record<string, string> = {};
    const oldKeys = previous.current?.scope === scope ? previous.current.keys : undefined;
    const topicKeys = new Set(topics.map(({ topicKey }) => topicKey));
    const rootedTopics = topics.map((topic) => ({ topic, root: getTopicRootIdentity(topic) }));
    const rootCounts = new Map<string, number>();
    for (const { root } of rootedTopics) {
      for (const id of new Set(root.ids)) {
        if (id) rootCounts.set(id, (rootCounts.get(id) ?? 0) + 1);
      }
    }
    for (const { topic, root } of rootedTopics) {
      const { topicKey } = topic;
      const previousKey = getUnambiguousRootAlias(topic, root, rootCounts);
      if (!previousKey || topicKeys.has(previousKey)) continue;
      if (hasRememberedRoot(previousKey, topicKey, saved, oldKeys, archived)) {
        aliases.set(topicKey, previousKey);
        if (saved?.[topicKey] !== previousKey) additions[topicKey] = previousKey;
      }
    }
    return { aliases, additions };
  }, [archived, saved, scope, topics]);

  useLayoutEffect(() => {
    previous.current = { scope, keys: new Set(topics.map(({ topicKey }) => topicKey)) };
    if (Object.keys(resolved.additions).length) {
      useTopicStreamViewStore.getState().rememberTopicDraftAliases(scope, resolved.additions);
    }
  }, [resolved, scope, topics]);
  return resolved.aliases;
}

function useRebindTopicReply(
  agentKey: string,
  topic: TopicUnit | undefined,
  draftTopicKey: string | undefined,
  supportsTopicControl: boolean,
) {
  useLayoutEffect(() => {
    if (!topic || !draftTopicKey || topic.topicKey === draftTopicKey) return;
    const store = useTopicStreamViewStore.getState();
    const active = store.activeReplyTopicByAgentKey[agentKey];
    if (active?.topicKey !== draftTopicKey || active.decisionContext) return;
    store.setActiveReplyTopic(agentKey, {
      ...active,
      draftTopicKey,
      topicKey: topic.topicKey,
      taskId: topic.taskId,
      rootMessageId: topic.rootMessageId,
      routeMode: compactReplyRouteForTopic(active.routeMode, true, supportsTopicControl),
      leadAgentId: topic.leadAgentId,
      leadServerId: topic.leadServerId,
      leadTitle: topic.leadTitle,
      control: undefined,
    });
  }, [agentKey, draftTopicKey, supportsTopicControl, topic]);
}

function useTopicOverviewState({
  overviewScope,
  topicAliases,
  detailTopicKey,
  unreadOnly,
  topics,
  pendingAttention,
}: {
  overviewScope: string;
  topicAliases: ReadonlyMap<string, string>;
  detailTopicKey: string | undefined;
  unreadOnly: boolean;
  topics: readonly TopicUnit[];
  pendingAttention: readonly PendingTopicAttention[];
}) {
  const archived = useTopicStreamViewStore((state) => state.archivedTopicsByScope[overviewScope]);
  const archivedOnly = useTopicStreamViewStore(
    (state) => state.archivedOnlyByScope[overviewScope] ?? false,
  );
  const setArchivedOnly = useTopicStreamViewStore((state) => state.setArchivedOnly);
  const setTopicArchived = useTopicStreamViewStore((state) => state.setTopicArchived);
  const overviewItems = useMemo(
    () => buildTopicOverviewItems(topics, pendingAttention),
    [topics, pendingAttention],
  );
  const detailTopic = detailTopicKey
    ? (topics.find(({ topicKey }) => topicKey === detailTopicKey) ??
      topics.find(({ topicKey }) => topicAliases.get(topicKey) === detailTopicKey))
    : undefined;
  const archiveKeys = useCallback(
    (key: string) => [key, topicAliases.get(key)].filter((value) => value !== undefined),
    [topicAliases],
  );
  const isArchived = useCallback(
    (key: string) => archiveKeys(key).some((candidate) => archived?.[candidate]),
    [archiveKeys, archived],
  );
  const detailItem = overviewItems.find(({ topic }) => topic === detailTopic);
  const visibleItems = useMemo(
    () =>
      overviewItems.filter((item) =>
        isOverviewItemVisible(item, {
          archivedOnly,
          unreadOnly,
          archived: isArchived(item.topic.topicKey),
          hasUnconfirmedDecision: false,
        }),
      ),
    [isArchived, archivedOnly, overviewItems, unreadOnly],
  );
  useEffect(() => {
    const reopened = overviewItems
      .filter(({ topic, urgent }) => urgent && isArchived(topic.topicKey))
      .flatMap(({ topic }) => archiveKeys(topic.topicKey));
    if (reopened.length) setTopicArchived(overviewScope, reopened, false);
  }, [archiveKeys, isArchived, overviewItems, overviewScope, setTopicArchived]);

  const detailArchived = Boolean(
    detailItem && !detailItem.urgent && isArchived(detailItem.topic.topicKey),
  );
  const canArchiveDetail = Boolean(detailItem?.completed || detailArchived);
  const toggleDetailArchive = useCallback(() => {
    if (!detailItem || detailItem.urgent || !canArchiveDetail) return false;
    setTopicArchived(
      overviewScope,
      detailArchived ? archiveKeys(detailItem.topic.topicKey) : [detailItem.topic.topicKey],
      !detailArchived,
    );
    return true;
  }, [archiveKeys, canArchiveDetail, detailArchived, detailItem, overviewScope, setTopicArchived]);
  const toggleArchivedOnly = useCallback(
    () => setArchivedOnly(overviewScope, !archivedOnly),
    [archivedOnly, overviewScope, setArchivedOnly],
  );
  return {
    archivedOnly,
    detailTopic,
    detailArchived,
    canArchiveDetail,
    visibleItems,
    toggleArchivedOnly,
    toggleDetailArchive,
  };
}

function TopicOverviewEmpty({ isUnread, onShowAll }: { isUnread: boolean; onShowAll: () => void }) {
  const { t } = useTranslation();
  return (
    <View style={styles.emptyCard} testID="topic-stream-empty">
      <Text style={styles.emptyTitle}>
        {t(
          isUnread
            ? "topicWorkbench.topicStream.emptyUnreadTitle"
            : "topicWorkbench.topicStream.emptyQuietTitle",
        )}
      </Text>
      <Text style={styles.emptyDescription}>
        {t(
          isUnread
            ? "topicWorkbench.topicStream.emptyUnreadDescription"
            : "topicWorkbench.topicStream.emptyQuietDescription",
        )}
      </Text>
      {isUnread ? (
        <Button size="sm" variant="secondary" onPress={onShowAll} style={styles.detailButton}>
          {t("topicWorkbench.topicStream.showAllTopics")}
        </Button>
      ) : null}
    </View>
  );
}

function LoadOlderTopicsButton({
  hasOlder,
  loading,
  onPress,
}: {
  hasOlder: boolean;
  loading: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  if (!hasOlder) return null;
  return (
    <View style={styles.loadOlderBar}>
      <Button
        size="sm"
        variant="ghost"
        disabled={loading}
        style={styles.detailButton}
        onPress={onPress}
        testID="topic-stream-load-older"
      >
        {t(
          loading
            ? "topicWorkbench.directory.loadingHistory"
            : "topicWorkbench.directory.loadMoreHistory",
        )}
      </Button>
    </View>
  );
}

function TopicPendingAttentionList({
  items,
  agentKey,
  workspaceId,
}: {
  items: readonly PendingTopicAttention[];
  agentKey: string;
  workspaceId: string;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  return (
    <View style={styles.loadOlderBar} testID="topic-stream-pending-attention">
      <Text>{t("topicWorkbench.header.actionPending", { count: items.length })}</Text>
      {items.map((item) => (
        <TopicPendingAttentionRow
          key={topicAttentionKey(item.topic.topicKey, item.target)}
          item={item}
          agentKey={agentKey}
          workspaceId={workspaceId}
        />
      ))}
    </View>
  );
}

function TopicPendingAttentionRow({
  item,
  agentKey,
  workspaceId,
}: {
  item: PendingTopicAttention;
  agentKey: string;
  workspaceId: string;
}) {
  const { t } = useTranslation();
  const { topic, target, label } = item;
  const open = useCallback(() => {
    useTopicStreamViewStore.getState().requestScrollToTopic(agentKey, topic.topicKey, true, {
      workspaceId,
      taskId: topic.taskId,
      rootMessageId: topic.rootMessageId,
      attention: target,
    });
  }, [agentKey, target, topic, workspaceId]);
  return (
    <Button
      variant="ghost"
      size="sm"
      style={styles.detailButton}
      onPress={open}
      testID="topic-detail-locate-request"
    >
      {t("topicWorkbench.directory.permissionTag")} · {label}
    </Button>
  );
}

function UnlocatedPermissionLink({
  permission,
  open,
  watch,
}: {
  permission: UnlocatedPermission;
  open: NonNullable<TopicStreamListProps["onOpenOriginalPermission"]>;
  watch: WatchUnlocatedPermission;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    open(permission, watch);
  }, [open, permission, watch]);
  return (
    <Button variant="ghost" size="sm" onPress={handlePress}>
      {t("topicWorkbench.control.openUnlocatedPermission", {
        agent: permission.targetAgentId,
        host: permission.targetServerId,
        request: permission.sourceRequestId,
      })}
    </Button>
  );
}

function TopicOriginalPermissions({
  controlObservation,
  onOpenOriginalPermission,
  pendingPermissions,
  serverId,
  online,
  supportsTopicControl,
  agentKey,
  refresh,
  renderOriginalPermissions,
  pendingPermissionsNode,
}: Pick<
  TopicStreamListProps,
  | "serverId"
  | "pendingPermissions"
  | "renderOriginalPermissions"
  | "pendingPermissionsNode"
  | "onOpenOriginalPermission"
> & {
  controlObservation: ReturnType<typeof useTopicControlObservation>["view"];
  online: boolean;
  supportsTopicControl: boolean;
  agentKey: string;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  const setTopicStreamMode = useTopicStreamViewStore((state) => state.setViewMode);
  const openSource = useCallback(
    () => setTopicStreamMode(agentKey, "timeline"),
    [agentKey, setTopicStreamMode],
  );
  if (!online) return null;
  if (!supportsTopicControl) {
    return renderOriginalPermissions?.(pendingPermissions) ?? pendingPermissionsNode;
  }

  const located = new Set<string>();
  for (const control of controlObservation?.topics?.values() ?? []) {
    for (const { turn, sourceRequestId } of control.permissions) {
      located.add(originalPermissionKey({ ...turn, sourceRequestId }));
    }
  }
  const unlocated = new Map<string, UnlocatedPermission>();
  for (const permission of controlObservation?.unlocatedPermissions ?? []) {
    const key = originalPermissionKey(permission);
    if (!located.has(key)) unlocated.set(key, permission);
  }
  const hasUnlocatedMain = pendingPermissions.some(({ agentId, request }) => {
    const key = originalPermissionKey({
      targetAgentId: agentId,
      targetServerId: serverId,
      sourceRequestId: request.id,
    });
    return !located.has(key) && !unlocated.has(key);
  });
  const watch = controlObservation?.watchUnlocatedPermission;
  if (!hasUnlocatedMain && unlocated.size === 0) return null;
  return (
    <View style={styles.loadOlderBar} testID="topic-unlocated-permissions">
      <Text>{t("topicWorkbench.control.pendingLocation")}</Text>
      <Button variant="ghost" size="sm" onPress={refresh}>
        {t("topicWorkbench.control.refresh")}
      </Button>
      {hasUnlocatedMain ? (
        <Button variant="ghost" size="sm" onPress={openSource}>
          {t("topicWorkbench.control.openSource")}
        </Button>
      ) : null}
      {watch && onOpenOriginalPermission
        ? [...unlocated].map(([key, permission]) => (
            <UnlocatedPermissionLink
              key={key}
              permission={permission}
              open={onOpenOriginalPermission}
              watch={watch}
            />
          ))
        : null}
    </View>
  );
}

function TopicControlNotice({
  workspaceHasTopic,
  online,
  hostSupportsTopicControl,
  observation,
  refresh,
}: {
  workspaceHasTopic: boolean;
  online: boolean;
  hostSupportsTopicControl: boolean;
  observation: ReturnType<typeof useTopicControlObservation>["view"];
  refresh: () => void;
}) {
  const { t } = useTranslation();
  if (!workspaceHasTopic) return null;
  if (!hostSupportsTopicControl) {
    if (!online) return null;
    return (
      <View style={styles.loadOlderBar}>
        <Text>{t("topicWorkbench.control.updateHost")}</Text>
      </View>
    );
  }
  return <TopicControlTransportNotice observation={observation} refresh={refresh} />;
}

export function TopicControlTransportNotice({
  observation,
  refresh,
}: {
  observation: ReturnType<typeof useTopicControlObservation>["view"];
  refresh: () => void;
}) {
  const { t } = useTranslation();
  if (!observation?.transportFailed) return null;
  return (
    <View
      style={styles.loadOlderBar}
      accessibilityLiveRegion="polite"
      testID="topic-control-transport-error"
    >
      <Text>{t("topicWorkbench.control.reportStatusUnavailable")}</Text>
      {observation.access !== "none" ? (
        <Button variant="ghost" size="sm" onPress={refresh}>
          {t("mainControlAutopilot.retry")}
        </Button>
      ) : null}
    </View>
  );
}

function useTopicControlForPane(
  client: Parameters<typeof useTopicControlObservation>[0],
  workspaceId: string,
  mainAgentId: string,
  {
    serverId,
    workspaceHasTopic,
    topicControl,
    paneActive,
    appVisible,
  }: {
    serverId: string;
    workspaceHasTopic: boolean;
    topicControl?: ReturnType<typeof useTopicControlObservation>;
    paneActive: boolean;
    appVisible: boolean;
  },
) {
  // COMPAT(workspaceTopicControlV1): added in v0.18.0, remove gate after 2027-06-01.
  const hostSupportsTopicControl = useHostFeature(serverId, "workspaceTopicControlV1");
  const supportsTopicControl = workspaceHasTopic && hostSupportsTopicControl;
  const observation = useTopicControlObservation(
    client,
    workspaceId,
    mainAgentId,
    !topicControl && supportsTopicControl && paneActive && appVisible,
  );
  return { ...(topicControl ?? observation), supportsTopicControl, hostSupportsTopicControl };
}

export function useTopicStreamMarkAllRead(input: {
  serverId: string;
  workspaceId: string;
  mainAgentId: string | null;
  streamItems: readonly StreamItem[];
  streamHead: readonly StreamItem[];
}) {
  const queryClient = useQueryClient();
  const { serverId, workspaceId, mainAgentId, streamItems, streamHead } = input;
  const enabled = Boolean(mainAgentId);
  const supportsTaskLedger = useHostFeature(serverId, "workspaceTaskLedger");
  const { query: tasksQuery } = useWorkspaceTasks(
    serverId,
    workspaceId,
    enabled && supportsTaskLedger,
  );
  const { entries: threadEntries, anchors: topicAnchors } = useWorkspaceTopicEntries(
    serverId,
    workspaceId,
    mainAgentId,
    enabled,
  );
  const { snapshot: readSnapshot } = useWorkspaceTopicReadState(
    serverId,
    workspaceId,
    mainAgentId,
    enabled,
  );
  const readScopeKey = useMemo(
    () => buildTopicInboxReadScopeKey({ serverId, workspaceId, mainAgentId }),
    [mainAgentId, serverId, workspaceId],
  );
  const legacyReadScope = useTopicInboxReadStore((state) => state.scopes[readScopeKey]);
  const agentRequiresAttention = useSessionStore((state) => {
    if (!mainAgentId) return false;
    const session = state.sessions[serverId];
    const agent = session?.agents.get(mainAgentId) ?? session?.agentDetails.get(mainAgentId);
    return agent?.requiresAttention === true;
  });

  const projection = useMemo(() => {
    if (!mainAgentId) return null;
    const combined = streamHead.length > 0 ? [...streamItems, ...streamHead] : [...streamItems];
    return projectTopicUnits({
      items: combined,
      tasks: tasksQuery.data,
      threadEntries,
      topicAnchors,
      readSnapshot,
      legacyReadScope,
      agentRequiresAttention,
    });
  }, [
    agentRequiresAttention,
    legacyReadScope,
    mainAgentId,
    readSnapshot,
    streamHead,
    streamItems,
    tasksQuery.data,
    threadEntries,
    topicAnchors,
  ]);

  const markAllRead = useCallback(() => {
    if (!mainAgentId || !projection) return;
    void markAllTopicsReadOnHost({
      queryClient,
      serverId,
      workspaceId,
      mainAgentId,
      epoch: projection.watermark.epoch,
      maxSeq: projection.watermark.maxSeq,
      maxTimestampMs: projection.watermark.maxTimestampMs,
      fallbackItemIds: projection.watermark.fallbackItemIds,
    }).catch(() => undefined);
  }, [mainAgentId, projection, queryClient, serverId, workspaceId]);

  return {
    totalUnreadTopics: projection?.totalUnreadTopics ?? 0,
    markAllRead,
  };
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    position: "relative",
    backgroundColor: theme.colors.surface0,
  },
  scroll: {
    flex: 1,
    minWidth: 0,
  },
  contentContainer: {
    minWidth: 0,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    gap: theme.spacing[3],
  },
  detailHeader: {
    width: "100%",
    minWidth: 0,
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
  },
  detailHeaderInner: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    minWidth: 0,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  detailButton: { minHeight: TOPIC_NAVIGATION_HEIGHT },
  loadOlderBar: {
    alignItems: "center",
    paddingVertical: theme.spacing[1],
  },
  emptyCard: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[8],
    borderRadius: theme.borderRadius.xl,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  emptyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  emptyDescription: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
}));

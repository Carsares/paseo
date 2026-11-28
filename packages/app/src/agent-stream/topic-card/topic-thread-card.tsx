import {
  originalPermissionKey,
  topicPermissions,
  topicWriteGuard,
  type TopicControlObservation,
} from "./topic-control-observation";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlPermissionView,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { buildTopicControlSelectionKey } from "@/stores/topic-stream-view-store";
import { useVerifiedTopicRoute } from "./topic-control-actions";
import { selectTopicCardConclusion, TopicControlDetails } from "./topic-control-details";
import { TopicControlOperations } from "./topic-control-operations";
import { isActiveTopicRun } from "./topic-control-progress";
import { TopicControlPermission } from "./topic-control-permission";
import { MainControlAutopilot } from "@/panels/main-control-autopilot";
import type { ComposerAttachment } from "@/attachments/types";
import { createQuoteAttachment, type QuoteComposerAttachment } from "@/attachments/quote";
import { QuoteTopicProvider, type ComposerQuote } from "@/assistant-selection-copy/composer-quote";
import {
  canDecideDurableItemInTopic,
  classifyTopicCardReplies,
  type RequiredReportReply,
  type TopicRetryCandidate,
} from "./model";
import type { TopicReplyRouteMode, WorkspaceTodoItem } from "@getpaseo/protocol/messages";
import {
  ArrowUpRight,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  CornerDownRight,
  Inbox,
  Mail,
  MailOpen,
  MoreHorizontal,
  RotateCcw,
  Square,
} from "lucide-react-native";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { useTranslation } from "react-i18next";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import {
  buildDurableDecisionKey,
  buildTopicDisclosureKey,
  buildTopicReplyDraftKey,
  useTopicStreamViewStore,
  type TopicCorrectionRequest,
} from "@/stores/topic-stream-view-store";
import type { Theme } from "@/styles/theme";
import { formatTodoDueTimestamp, isTodoOverdue } from "@/todos/model";
import { useDisclosureHold } from "../disclosure";
import { extractSubagentPreviewText } from "../reply-quote";
import { HoverEnvelope } from "./hover-envelope";
import type {
  TopicBlockingPrompt,
  TopicLifecycleStatus,
  TopicRedirectTarget,
  TopicReplyItem,
  TopicUnit,
} from "./model";
import { TopicConflictBanner } from "./topic-conflict-banner";
import {
  TopicDecisionSlot,
  TopicDecisionResume,
  type TopicDecisionSubmitInput,
  type TopicDecisionSubmitResult,
} from "./topic-decision-slot";
import { TopicInlineComposer } from "./topic-inline-composer";
import {
  isTopicComposerDraftSubmitting,
  type TopicBurstRecipient,
  type TopicReplyControl,
} from "./submit-topic-reply";
import type { MessageImageReader } from "@/components/read-only-message-images";
import { TopicReplyRow, TopicUserMessage } from "./topic-reply-row";
import { useTopicAttentionRow } from "./use-topic-attention-row";
import { useReplyLayoutOffset } from "./topic-reply-layout-scope";
import { type SeenTopicWatermark, useTopicViewportRead } from "./use-topic-viewport-read";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const successIconMapping = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const dangerIconMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const ThemedColumns2 = withUnistyles(Columns2, mutedIconMapping);
const ThemedMore = withUnistyles(MoreHorizontal, mutedIconMapping);
const ThemedChevronDown = withUnistyles(ChevronDown, mutedIconMapping);
const ThemedChevronRight = withUnistyles(ChevronRight, mutedIconMapping);
const ThemedInbox = withUnistyles(Inbox, mutedIconMapping);
const ThemedMail = withUnistyles(Mail, mutedIconMapping);
const ThemedMailOpen = withUnistyles(MailOpen, mutedIconMapping);
const ThemedCheckSquare = withUnistyles(CheckSquare, mutedIconMapping);
const ThemedSquare = withUnistyles(Square, mutedIconMapping);
const ThemedCheck = withUnistyles(Check, successIconMapping);
const ThemedClock = withUnistyles(Clock, dangerIconMapping);
const ThemedRetry = withUnistyles(RotateCcw, mutedIconMapping);
const ThemedCornerDownRight = withUnistyles(CornerDownRight, mutedIconMapping);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight, mutedIconMapping);

const MAIL_ICON = <ThemedMail size={14} />;
const MAIL_OPEN_ICON = <ThemedMailOpen size={14} />;
const CHECK_SQUARE_ICON = <ThemedCheckSquare size={14} />;
const COLUMNS2_ICON = <ThemedColumns2 size={14} />;

const EXPANDED_STATE = { expanded: true } as const;
const COLLAPSED_STATE = { expanded: false } as const;
const CHECKED_STATE = { checked: true } as const;
const UNCHECKED_STATE = { checked: false } as const;

export interface TopicViewportBounds {
  scrollY: number;
  height: number;
  measured: boolean;
}

export interface TopicLayoutRect {
  y: number;
  height: number;
}

/**
 * Returns the single taskId that can be safely flushed locally for this topic card, or `null`
 * if the topic has no concrete taskId (preventing accidental global inbox flushes).
 */
export function resolveFlushableTaskId(topic: TopicUnit): string | null {
  if (topic.taskId) return topic.taskId;
  const distinctTaskIds = new Set(
    topic.pendingInboxItems
      .map((item) => item.taskId)
      .filter((taskId): taskId is string => typeof taskId === "string" && taskId.length > 0),
  );
  if (distinctTaskIds.size === 1) {
    return [...distinctTaskIds][0] ?? null;
  }
  return null;
}

function isRectMeaningfullySeen(
  absTop: number,
  height: number,
  viewTop: number,
  viewBottom: number,
  minPx: number,
): boolean {
  if (height <= 0) return false;
  const absBottom = absTop + height;
  const overlap = Math.min(absBottom, viewBottom) - Math.max(absTop, viewTop);
  if (overlap < Math.min(height, minPx)) return false;
  // For taller blocks, require either the bottom to be in view or at least half (capped at 160px) visible.
  if (height > minPx) {
    return absBottom <= viewBottom + 24 || overlap >= Math.min(height * 0.5, 160);
  }
  return true;
}

function computeSeenReplyPrefix(
  replies: TopicUnit["replies"],
  isVisible: (id: string) => boolean,
  epoch?: string | null,
): SeenTopicWatermark | null {
  let seenSeq: number | null = null;
  let seenTimestampMs = 0;
  let unseenSeq = Infinity;
  let unseenTimestampMs = Infinity;
  let reachedUnseenReply = false;
  const fallbackItemIds: string[] = [];

  for (const reply of replies) {
    if (!reply.isUnread) continue;
    const isSeen = !reachedUnseenReply && isVisible(reply.id);
    const seq =
      reply.kind === "thread_entry" || (epoch !== undefined && (!epoch || reply.epoch !== epoch))
        ? null
        : reply.seq;
    if (!isSeen) {
      reachedUnseenReply = true;
      if (seq !== null) unseenSeq = Math.min(unseenSeq, seq);
      unseenTimestampMs = Math.min(unseenTimestampMs, reply.timestampMs);
      continue;
    }
    if (seq !== null) seenSeq = Math.max(seenSeq ?? -1, seq);
    seenTimestampMs = Math.max(seenTimestampMs, reply.timestampMs);
    fallbackItemIds.push(reply.id);
  }

  if (fallbackItemIds.length === 0) return null;
  // Display order follows timestamps, which can differ from the daemon's sequence order.
  // Advance each watermark only if it cannot cover an unseen reply.
  return {
    seq: seenSeq !== null && seenSeq < unseenSeq ? seenSeq : null,
    timestampMs: seenTimestampMs < unseenTimestampMs ? seenTimestampMs : 0,
    fallbackItemIds,
  };
}

export function computeTopicReadSequence(topic: TopicUnit, epoch: string | null) {
  if (!epoch) return null;
  let seq = topic.rootPrompt.epoch === epoch ? topic.rootPrompt.seq : null;
  for (const reply of topic.replies) {
    if (reply.kind !== "thread_entry" && reply.epoch === epoch && reply.seq !== null) {
      seq = Math.max(seq ?? -1, reply.seq);
    }
  }
  return seq;
}

export function computeSeenTopicWatermark(input: {
  topic: TopicUnit;
  viewportBounds?: TopicViewportBounds;
  cardLayout?: TopicLayoutRect | null;
  railBodyOffsetY: number;
  replyLayouts: ReadonlyMap<string, TopicLayoutRect>;
  isVisibleInViewport?: boolean;
  epoch?: string | null;
}): SeenTopicWatermark | null {
  const {
    topic,
    viewportBounds,
    cardLayout,
    railBodyOffsetY,
    replyLayouts,
    isVisibleInViewport,
    epoch,
  } = input;
  if (!topic.hasUnread) return null;

  if (viewportBounds) {
    if (
      !viewportBounds.measured ||
      viewportBounds.height <= 0 ||
      !cardLayout ||
      cardLayout.height <= 0
    ) {
      return null;
    }
    const viewTop = viewportBounds.scrollY;
    const viewBottom = viewportBounds.scrollY + viewportBounds.height;

    if (topic.unreadReplyCount > 0) {
      return computeSeenReplyPrefix(
        topic.replies,
        (id) => {
          const rowLayout = replyLayouts.get(id);
          return Boolean(
            rowLayout &&
            isRectMeaningfullySeen(
              cardLayout.y + railBodyOffsetY + rowLayout.y,
              rowLayout.height,
              viewTop,
              viewBottom,
              48,
            ),
          );
        },
        epoch,
      );
    }

    if (isRectMeaningfullySeen(cardLayout.y, cardLayout.height, viewTop, viewBottom, 80)) {
      return {
        seq: epoch === undefined ? topic.latestSeq : computeTopicReadSequence(topic, epoch),
        timestampMs: topic.latestTimestampMs,
        fallbackItemIds: topic.replies.map((reply) => reply.id),
      };
    }
    return null;
  }

  // Fallback for direct component tests that pass explicit visibility without scroll viewport metrics.
  if (isVisibleInViewport === true) {
    return {
      seq: epoch === undefined ? topic.latestSeq : computeTopicReadSequence(topic, epoch),
      timestampMs: topic.latestTimestampMs,
      fallbackItemIds: topic.replies.filter((reply) => reply.isUnread).map((reply) => reply.id),
    };
  }
  return null;
}

function lifecycleBadgeVariant(status: TopicLifecycleStatus): StatusBadgeVariant {
  switch (status) {
    case "unread":
    case "completed":
      return "success";
    case "blocked":
    case "interrupted":
      return "warning";
    case "error":
      return "error";
    case "dispatching":
    case "aggregating":
    case "awaitingReport":
    case "replied":
      return "muted";
  }
}

function resolveAccentBarStyle(topic: TopicUnit) {
  if (topic.lifecycleStatus === "error") return styles.accentError;
  if (topic.lifecycleStatus === "blocked" || topic.lifecycleStatus === "interrupted") {
    return styles.accentWarning;
  }
  if (topic.hasUnread) return styles.accentUnread;
  return null;
}

const ReplyLayoutSlot = memo(function ReplyLayoutSlot({
  topicKey,
  replyId,
  requiredReport,
  hasBody,
  onRecordReplyLayout,
  children,
}: {
  topicKey: string;
  replyId: string;
  requiredReport?: RequiredReportReply;
  hasBody: boolean;
  onRecordReplyLayout: (replyIds: readonly string[], layout: TopicLayoutRect | null) => void;
  children: React.ReactNode;
}) {
  const idsKey = JSON.stringify(requiredReport?.replyIds ?? [replyId]);
  const replyIds = useMemo(() => JSON.parse(idsKey) as string[], [idsKey]);
  const aliases = useMemo(
    () => requiredReport && [...requiredReport.replyIds, requiredReport.sourceKey],
    [requiredReport],
  );
  const rowRef = useTopicAttentionRow(
    topicKey,
    hasBody ? { kind: "reply", itemId: replyId } : undefined,
    aliases,
  );
  const offset = useReplyLayoutOffset();
  const [layout, setLayout] = useState<TopicLayoutRect | null>(null);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    setLayout((previous) =>
      previous?.y === y && previous.height === height ? previous : { y, height },
    );
  }, []);
  useLayoutEffect(() => {
    if (hasBody && layout && offset !== null) {
      onRecordReplyLayout(replyIds, { y: offset + layout.y, height: layout.height });
    }
  }, [hasBody, layout, offset, onRecordReplyLayout, replyIds]);
  useLayoutEffect(() => () => onRecordReplyLayout(replyIds, null), [onRecordReplyLayout, replyIds]);
  return (
    <View ref={rowRef} collapsable={rowRef ? false : undefined} onLayout={handleLayout}>
      {children}
    </View>
  );
});

const TopicCardHeader = memo(function TopicCardHeader({
  topic,
  onOpenLeadBeside,
  onToggleReadMode,
  onOpenTimeline,
  onConvertPromptToTodo,
}: {
  topic: TopicUnit;
  onOpenLeadBeside: () => void;
  onToggleReadMode: () => void;
  onOpenTimeline?: () => void;
  onConvertPromptToTodo?: () => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [isHeaderHovered, setIsHeaderHovered] = useState(false);
  const { showKebab: showHeaderActions, menuProps } = useOpenKebabMenuVisibility(
    isHeaderHovered || isNative || isCompact,
  );

  return (
    <HoverEnvelope style={styles.headerEnvelope} onHoverChange={setIsHeaderHovered}>
      <View style={styles.headerRow}>
        <View style={styles.headerContent}>
          <View style={styles.headerMeta}>
            {topic.lifecycleStatus ? (
              <StatusBadge
                size="xs"
                variant={lifecycleBadgeVariant(topic.lifecycleStatus)}
                label={t(`topicWorkbench.topicStream.status.${topic.lifecycleStatus}`)}
              />
            ) : null}
            {topic.leadTitle ? (
              <Text style={styles.leadChip} numberOfLines={1}>
                {topic.leadTitle}
              </Text>
            ) : null}
          </View>
        </View>

        <View
          style={[
            styles.headerActions,
            showHeaderActions ? styles.actionsVisible : styles.actionsHidden,
          ]}
          pointerEvents={showHeaderActions ? "auto" : "none"}
        >
          {topic.leadAgentId ? (
            <ToolbarButton
              compact
              label={t("topicWorkbench.topicStream.openLeadBeside")}
              onPress={onOpenLeadBeside}
              testID={`topic-card-open-beside-${topic.topicKey}`}
            >
              <ThemedColumns2 size={14} />
            </ToolbarButton>
          ) : null}
          <DropdownMenu {...menuProps}>
            <ToolbarButton
              kind="menu"
              compact
              label={t("topicWorkbench.topicStream.moreActions")}
              testID={`topic-card-menu-${topic.topicKey}`}
            >
              <ThemedMore size={14} />
            </ToolbarButton>
            <DropdownMenuContent align="end">
              {onOpenTimeline ? (
                <DropdownMenuItem
                  onSelect={onOpenTimeline}
                  testID={`topic-card-open-timeline-${topic.topicKey}`}
                >
                  {t("topicWorkbench.topicStream.openInTimeline")}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                leading={topic.hasUnread ? MAIL_OPEN_ICON : MAIL_ICON}
                onSelect={onToggleReadMode}
                testID={`topic-card-toggle-read-${topic.topicKey}`}
              >
                {t(
                  topic.hasUnread
                    ? "topicWorkbench.topicStream.markRead"
                    : "topicWorkbench.topicStream.markUnread",
                )}
              </DropdownMenuItem>
              {onConvertPromptToTodo ? (
                <DropdownMenuItem
                  leading={CHECK_SQUARE_ICON}
                  onSelect={onConvertPromptToTodo}
                  testID={`topic-card-convert-todo-${topic.topicKey}`}
                >
                  {t("topicWorkbench.topicStream.convertToTodo")}
                </DropdownMenuItem>
              ) : null}
              {topic.leadAgentId ? (
                <DropdownMenuItem
                  leading={COLUMNS2_ICON}
                  onSelect={onOpenLeadBeside}
                  testID={`topic-card-menu-open-beside-${topic.topicKey}`}
                >
                  {t("topicWorkbench.topicStream.openLeadBeside")}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </View>
      </View>
    </HoverEnvelope>
  );
});

function TopicRootPrompt({
  topic,
  imageReader,
}: {
  topic: TopicUnit;
  imageReader?: MessageImageReader;
}) {
  return topic.rootPrompt.item ||
    topic.rootPrompt.text ||
    topic.rootPrompt.imageAttachments?.length ? (
    <TopicUserMessage
      text={topic.rootPrompt.text}
      textTestId="topic-card-root-prompt"
      images={topic.rootPrompt.item?.images}
      imageAttachments={topic.rootPrompt.imageAttachments}
      imageReader={imageReader}
    />
  ) : (
    <Text style={styles.rootPromptText} testID="topic-card-root-prompt">
      {topic.task?.title || topic.topicKey}
    </Text>
  );
}

function isStreamingMainReply(reply: TopicReplyItem, id: string | undefined) {
  return (
    (reply.kind === "main_conclusion" || reply.kind === "main_progress") && reply.item.id === id
  );
}

const TopicLinkedTodoRow = memo(function TopicLinkedTodoRow({
  todo,
  onToggleTodoStatus,
  onEditTodo,
}: {
  todo: WorkspaceTodoItem;
  onToggleTodoStatus?: (todo: WorkspaceTodoItem) => void;
  onEditTodo?: (todo: WorkspaceTodoItem) => void;
}) {
  const { i18n } = useTranslation();
  const overdue = isTodoOverdue(todo);
  const completed = todo.status === "completed";
  const handleToggle = useCallback(() => onToggleTodoStatus?.(todo), [onToggleTodoStatus, todo]);
  const handleEdit = useCallback(() => onEditTodo?.(todo), [onEditTodo, todo]);

  const title = (
    <>
      <Text style={[styles.todoTitle, completed && styles.todoTitleCompleted]} numberOfLines={1}>
        {todo.title}
      </Text>
      {todo.dueAt ? (
        <View style={styles.todoDueChip}>
          {overdue ? <ThemedClock size={12} /> : null}
          <Text style={[styles.todoDueText, overdue && styles.todoDueOverdueText]}>
            {formatTodoDueTimestamp(todo.dueAt, i18n.resolvedLanguage)}
          </Text>
        </View>
      ) : null}
    </>
  );

  return (
    <View
      style={[styles.todoRow, overdue && styles.todoRowOverdue]}
      testID={`topic-linked-todo-${todo.todoId}`}
    >
      {onToggleTodoStatus ? (
        <PressHighlight
          accessibilityRole="checkbox"
          accessibilityState={completed ? CHECKED_STATE : UNCHECKED_STATE}
          onPress={handleToggle}
          style={styles.todoCheckButton}
          testID={`topic-linked-todo-toggle-${todo.todoId}`}
        >
          {completed ? <ThemedCheck size={14} /> : <ThemedSquare size={14} />}
        </PressHighlight>
      ) : (
        <View style={styles.todoCheckButton}>
          {completed ? <ThemedCheck size={14} /> : <ThemedSquare size={14} />}
        </View>
      )}
      {onEditTodo ? (
        <PressHighlight
          accessibilityRole="button"
          onPress={handleEdit}
          style={styles.todoTextButton}
        >
          {title}
        </PressHighlight>
      ) : (
        <View style={styles.todoTextButton}>{title}</View>
      )}
    </View>
  );
});

const TopicProcessDisclosure = memo(function TopicProcessDisclosure({
  topicKey,
  kind,
  processSteps,
  expanded,
  onToggle,
}: {
  topicKey: string;
  kind: "thought" | "tool_call";
  processSteps: TopicUnit["processSteps"];
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  if (processSteps.length === 0) return null;
  const sectionKey = kind === "thought" ? topicKey : `${topicKey}:tools`;

  return (
    <View style={styles.processContainer} testID={`topic-process-card-${sectionKey}`}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityState={expanded ? EXPANDED_STATE : COLLAPSED_STATE}
        onPress={onToggle}
        style={styles.processToggle}
        testID={`topic-process-toggle-${sectionKey}`}
      >
        {expanded ? <ThemedChevronDown size={14} /> : <ThemedChevronRight size={14} />}
        <Text style={styles.processSummaryText} numberOfLines={1}>
          {t(`topicWorkbench.control.disclosure.${kind}`, { count: processSteps.length })}
        </Text>
      </PressHighlight>
      {expanded ? (
        <View style={styles.processList} testID={`topic-process-steps-${sectionKey}`}>
          {processSteps.map((step) => (
            <View key={step.id} style={styles.processStepRow}>
              <Text style={styles.processStepText}>
                {step.kind === "tool_call" ? `${step.toolName} (${step.status})` : step.text}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

export interface TopicThreadCardProps {
  localTopicKey?: string;
  imageReader?: MessageImageReader;
  agentKey: string;
  serverId?: string;
  workspaceId?: string;
  topic: TopicUnit;
  mainAgentId?: string;
  workspaceHasTopic?: boolean;
  controlEnabled?: boolean;
  controlClient?: DaemonClient | null;
  control?: TopicControlView;
  controlObservation?: TopicControlObservation | null;
  refreshControl?: () => void;
  isPaneFocused: boolean;
  /** Optional explicit override for isolated tests; production passes viewportBounds + cardLayout. */
  isVisibleInViewport?: boolean;
  viewportBounds?: TopicViewportBounds;
  cardLayout?: TopicLayoutRect | null;
  isHighlighted?: boolean;
  isReplying?: boolean;
  streamingConclusionId?: string;
  isFlushingInbox?: boolean;
  supportsButlerV1?: boolean;
  durableItemsOnline?: boolean;
  durableItemsConfirmed?: boolean;
  onRefreshDurableItems?: () => void;
  onOpenTimeline?: (topic: TopicUnit) => void;
  onJumpToPeerTopic?: (peerTaskId: string) => void;
  onJumpToTopic?: (target: TopicRedirectTarget) => void;
  onSubmitTopicDecision?: (input: TopicDecisionSubmitInput) => Promise<TopicDecisionSubmitResult>;
  onResumeTopicDecision?: (topicKey: string) => void;
  onActivateCompactDecision?: (
    topic: TopicUnit,
    question: string,
    blockingQuestionGeneration?: string,
  ) => void;
  readEpoch?: string | null;
  onAutoMarkRead: (input: {
    topicKey: string;
    seq: number | null;
    epoch?: string | null;
    timestampMs: number;
    fallbackItemIds: string[];
  }) => void;
  onMarkTopicMode: (topic: TopicUnit, mode: "read" | "unread") => void;
  onFlushTopicInbox: (topic: TopicUnit) => void;
  onOpenAgentBeside: (input: {
    targetAgentId: string;
    targetServerId?: string;
    topic: TopicUnit;
  }) => void;
  onSubmitDesktopReply: (
    topic: TopicUnit,
    text: string,
    routeMode: TopicReplyRouteMode,
    clientMessageId?: string,
    attachments?: ComposerAttachment[],
    control?: TopicReplyControl,
  ) => Promise<boolean> | boolean;
  onRetryTopic?: (topic: TopicUnit, retry: TopicRetryCandidate) => void;
  retryUploadNames?: ReadonlyMap<string, string[]>;
  onActivateCompactReply: (
    topic: TopicUnit,
    routeMode: TopicReplyRouteMode,
    quote?: QuoteComposerAttachment,
    suggestedText?: string,
    control?: TopicReplyControl,
  ) => void;
  onConvertToTodo: (input: {
    topic: TopicUnit;
    title: string;
    note?: string;
    sourceMessageId?: string;
    authorAgentId?: string;
  }) => void;
  onToggleTodoStatus?: (todo: WorkspaceTodoItem, topic: TopicUnit) => void;
  onEditTodo?: (todo: WorkspaceTodoItem, topic: TopicUnit) => void;
}

function findConfirmedAcceptance(topic: TopicUnit, control?: TopicControlView) {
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

export function selectDecisionPrompts(
  topic: TopicUnit,
  controlEnabled: boolean,
  control?: TopicControlView,
) {
  const prompt = topic.activeBlockingPrompt;
  const currentAcceptance = controlEnabled ? findConfirmedAcceptance(topic, control) : undefined;
  const hasLegacyAcceptancePrompt =
    prompt?.kind === "durable_item" && prompt.item.kind === "acceptance";
  const preferred = prompt?.kind === "durable_item" ? prompt.item.requestId : undefined;
  const prompts: TopicBlockingPrompt[] = [];
  if (prompt && !(controlEnabled && hasLegacyAcceptancePrompt)) prompts.push(prompt);
  for (const item of topic.linkedDurableItems) {
    if (item.status !== "pending" || item.requestId === preferred) continue;
    if (controlEnabled && item.kind === "acceptance") continue;
    prompts.push({
      kind: "durable_item",
      item,
      canDecideInTopic: canDecideDurableItemInTopic(item, topic.taskId),
    });
  }
  if (currentAcceptance) {
    prompts.push({
      kind: "durable_item",
      item: currentAcceptance,
      canDecideInTopic: canDecideDurableItemInTopic(currentAcceptance, topic.taskId),
    });
  }
  const unconfirmedAcceptance =
    controlEnabled &&
    !currentAcceptance &&
    (hasLegacyAcceptancePrompt || control?.acceptance.state === "awaiting_acceptance");
  return { prompts, unconfirmedAcceptance };
}

const TopicCardDecision = memo(function TopicCardDecision({
  agentKey,
  serverId,
  workspaceId,
  topic,
  controlEnabled = false,
  mayWrite,
  control,
  supportsButlerV1 = false,
  durableItemsOnline = true,
  durableItemsConfirmed,
  onRefreshDurableItems,
  onSubmitTopicDecision,
  onResumeTopicDecision,
  onActivateCompactDecision,
}: Pick<
  TopicThreadCardProps,
  | "agentKey"
  | "serverId"
  | "workspaceId"
  | "topic"
  | "controlEnabled"
  | "control"
  | "supportsButlerV1"
  | "durableItemsOnline"
  | "durableItemsConfirmed"
  | "onRefreshDurableItems"
  | "onSubmitTopicDecision"
  | "onResumeTopicDecision"
  | "onActivateCompactDecision"
> & { mayWrite: boolean }) {
  const { t } = useTranslation();
  const decisionKey = buildDurableDecisionKey(serverId, workspaceId, agentKey, topic.topicKey);
  const decisionIntent = useTopicStreamViewStore(
    (state) => state.durableDecisionIntents[decisionKey],
  );
  const { prompts, unconfirmedAcceptance } = selectDecisionPrompts(topic, controlEnabled, control);
  return (
    <>
      {mayWrite && supportsButlerV1 && decisionIntent && onResumeTopicDecision ? (
        <TopicDecisionResume
          intent={decisionIntent}
          online={durableItemsOnline}
          onResume={onResumeTopicDecision}
        />
      ) : null}
      {unconfirmedAcceptance ? (
        <Text style={styles.retryLabel} testID={`topic-acceptance-unconfirmed-${topic.topicKey}`}>
          {t("topicWorkbench.control.acceptanceUnconfirmed")}
        </Text>
      ) : null}
      {prompts.map((prompt) => (
        <TopicDecisionSlot
          key={prompt.kind === "durable_item" ? `durable:${prompt.item.requestId}` : "blocking"}
          agentKey={agentKey}
          serverId={serverId}
          workspaceId={workspaceId}
          topic={topic}
          prompt={prompt}
          readOnly={!mayWrite}
          supportsButlerV1={supportsButlerV1}
          durableItemsOnline={durableItemsOnline}
          durableItemsConfirmed={durableItemsConfirmed}
          hasPendingDurableDecision={supportsButlerV1 && Boolean(decisionIntent)}
          onRefreshDurableItems={onRefreshDurableItems}
          onSubmitDecision={onSubmitTopicDecision}
          onActivateCompactDecision={onActivateCompactDecision}
        />
      ))}
    </>
  );
});

function RetryUploadBar({
  names,
  reply,
  disabled,
  onRetry,
}: {
  names: string[];
  reply: Extract<TopicReplyItem, { kind: "thread_entry" }>;
  disabled: boolean;
  onRetry: (reply: TopicReplyItem) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onRetry(reply), [onRetry, reply]);
  return (
    <View style={styles.retryBar}>
      <Text style={styles.retryLabel}>
        {t("topicWorkbench.topicStream.retryUploadFiles", { files: names.join(", ") })}
      </Text>
      <Button
        size="sm"
        variant="secondary"
        disabled={disabled}
        onPress={handlePress}
        testID={`topic-reply-reupload-${reply.entry.entryId}`}
      >
        {t("topicWorkbench.topicStream.retryWithUpload")}
      </Button>
    </View>
  );
}

const TopicRedirectCard = memo(function TopicRedirectCard({
  topic,
  redirectedTo,
  onJumpToTopic,
}: {
  topic: TopicUnit;
  redirectedTo: TopicRedirectTarget;
  onJumpToTopic?: (target: TopicRedirectTarget) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    onJumpToTopic?.(redirectedTo);
  }, [onJumpToTopic, redirectedTo]);

  const label = t(
    redirectedTo.mode === "merge"
      ? "topicWorkbench.topicStream.mergedIntoTopic"
      : "topicWorkbench.topicStream.attributedToTopic",
    { target: redirectedTo.title },
  );

  return (
    <View style={styles.redirectCard} testID={`topic-redirect-card-${topic.topicKey}`}>
      <PressHighlight
        accessibilityRole="button"
        disabled={!onJumpToTopic}
        onPress={handlePress}
        style={styles.redirectRow}
        testID={`topic-redirect-jump-${topic.topicKey}`}
      >
        <ThemedCornerDownRight size={13} />
        <Text style={styles.redirectText} numberOfLines={1}>
          {label}
        </Text>
        <View style={styles.redirectAction}>
          <Text style={styles.redirectActionText} numberOfLines={1}>
            {t("topicWorkbench.topicStream.viewTargetTopic")}
          </Text>
          <ThemedArrowUpRight size={13} />
        </View>
      </PressHighlight>
    </View>
  );
});

type OpenTopicSource = (target: { targetAgentId: string; targetServerId: string }) => void;

function TopicPermissionRow({
  topicKey,
  permission,
  client,
  scope,
  refresh,
  openSource,
  controlSignal,
  active,
}: {
  topicKey: string;
  permission: TopicControlPermissionView;
  client: DaemonClient;
  scope: TopicControlView["scope"];
  refresh: () => void;
  openSource: OpenTopicSource;
  controlSignal?: AbortSignal;
  active: boolean;
}) {
  const rowRef = useTopicAttentionRow(
    topicKey,
    permission.state === "pending"
      ? {
          kind: "permission",
          requestKey: originalPermissionKey({
            ...permission.turn,
            sourceRequestId: permission.sourceRequestId,
          }),
        }
      : undefined,
  );
  const openOriginal = useCallback(
    () => openSource(permission.turn),
    [openSource, permission.turn],
  );
  return (
    <TopicControlPermission
      rowRef={rowRef}
      client={client}
      scope={scope}
      permission={permission}
      refresh={refresh}
      openSource={openOriginal}
      controlSignal={controlSignal}
      active={active}
    />
  );
}

function TopicRecipientButton({
  entry,
  selected,
  select,
}: {
  entry: TopicControlView["delegations"][number];
  selected: boolean;
  select: (delegationId?: string) => void;
}) {
  const { t } = useTranslation();
  const { delegationId, recipient, turn } = entry;
  const choose = useCallback(() => select(delegationId), [delegationId, select]);
  return (
    <Button size="sm" variant={selected ? "secondary" : "ghost"} onPress={choose}>
      {turn
        ? t("topicWorkbench.control.turnSource", {
            agent: recipient.targetAgentId,
            host: recipient.targetServerId,
            turn: turn.turnId,
          })
        : t("topicWorkbench.control.sourceRecipient", {
            agent: recipient.targetAgentId,
            host: recipient.targetServerId,
          })}
    </Button>
  );
}

function TopicCardControlFooter({
  topicKey,
  control,
  mayControl,
  client,
  enabled,
  refresh,
  topicTitle,
  active,
  openSource,
  selectedRecipient,
  selectRecipient,
  controlSignal,
}: {
  topicKey: string;
  control?: TopicControlView;
  mayControl: boolean;
  client: DaemonClient | null;
  enabled: boolean;
  refresh?: () => void;
  topicTitle: string;
  active: boolean;
  controlSignal?: AbortSignal;
  openSource: OpenTopicSource;
  selectedRecipient?: string;
  selectRecipient: (delegationId?: string) => void;
}) {
  const { t } = useTranslation();
  const automatic = useCallback(() => selectRecipient(), [selectRecipient]);
  const writable = mayControl ? control : undefined;
  const permissions = control
    ? topicPermissions(control).filter(
        ({ visibility }) => mayControl || visibility === "status_only",
      )
    : [];
  return (
    <>
      {control && client && refresh
        ? permissions.map((permission) => (
            <TopicPermissionRow
              key={JSON.stringify([
                permission.delegationId,
                permission.turn,
                permission.sourceRequestId,
                permission.revision,
                permission.visibility,
              ])}
              topicKey={topicKey}
              client={client}
              scope={control.scope}
              permission={permission}
              refresh={refresh}
              openSource={openSource}
              controlSignal={controlSignal}
              active={active}
            />
          ))
        : null}
      {enabled && refresh ? (
        <TopicControlOperations
          client={client}
          control={writable}
          observedControl={control}
          topicTitle={topicTitle}
          active={active}
          controlSignal={controlSignal}
          refresh={refresh}
        />
      ) : null}
      {writable && (writable.delegations.length > 1 || selectedRecipient) ? (
        <View style={styles.retryBar}>
          <Button size="sm" variant={selectedRecipient ? "ghost" : "secondary"} onPress={automatic}>
            {t("topicWorkbench.control.automatic")}
          </Button>
          {writable.delegations.map((entry) => (
            <TopicRecipientButton
              key={entry.delegationId}
              entry={entry}
              selected={entry.delegationId === selectedRecipient}
              select={selectRecipient}
            />
          ))}
        </View>
      ) : null}
    </>
  );
}

function TopicReplyDisclosure({
  topicKey,
  disclosureKey,
  kind,
  count,
  expanded,
}: {
  topicKey: string;
  disclosureKey: string;
  kind: "conclusions" | "reports" | "requiredReports" | "activity";
  count: number;
  expanded: boolean;
}) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const setExpanded = useTopicStreamViewStore((state) => state.setHistoryExpanded);
  const toggle = useCallback(
    () => hold(() => setExpanded(disclosureKey, !expanded)),
    [disclosureKey, expanded, hold, setExpanded],
  );
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-expanded={expanded}
      onPress={toggle}
      testID={`topic-${kind === "requiredReports" ? "reports" : kind}-toggle-${topicKey}`}
    >
      {t(`topicWorkbench.control.disclosure.${kind}`, { count })}
    </Button>
  );
}

type FinalReply = ReturnType<typeof classifyTopicCardReplies>["conclusions"][number];

function getCurrentSummaryReplyId(
  reply: FinalReply | undefined,
  summary: string,
  { conclusion, mainConclusion }: ReturnType<typeof selectTopicCardConclusion>,
) {
  if (conclusion && (conclusion !== mainConclusion || conclusion.resultKind !== "final_body"))
    return;
  // A preview can stand in for the reply only if it shows the complete observed body.
  if (reply && summary === reply.text.trim()) return reply.id;
}

function useSummaryAttentionRow(topicKey: string, replyId: string | undefined, expanded: boolean) {
  return useTopicAttentionRow(
    topicKey,
    replyId && !expanded ? { kind: "reply", itemId: replyId } : undefined,
  );
}

function historicalDisclosureKey(disclosureKey: string, id: string) {
  return JSON.stringify([disclosureKey, id]);
}

function HistoricalTopicConclusion({
  reply,
  disclosureKey,
  expanded,
  children,
}: {
  reply: FinalReply;
  disclosureKey: string;
  expanded: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const setExpanded = useTopicStreamViewStore((state) => state.setHistoryExpanded);
  const toggle = useCallback(
    () => hold(() => setExpanded(disclosureKey, !expanded)),
    [disclosureKey, expanded, hold, setExpanded],
  );
  const preview = extractSubagentPreviewText(reply.text, 100);
  // Reply layout coordinates must stay relative to the card's reply rail.
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-expanded={expanded}
        onPress={toggle}
        testID={`topic-historical-conclusion-${reply.id}`}
      >
        {reply.item.turnId
          ? t("topicWorkbench.control.historicalRun", { turn: reply.item.turnId, preview })
          : t("topicWorkbench.control.historicalPreview", { preview })}
      </Button>
      {expanded ? children : null}
    </>
  );
}

function TopicCardReplySections({
  topic,
  disclosure,
  visibleReplyIds,
  currentReply,
  currentSummary,
  currentSummaryReplyId,
  conclusionsExpanded,
  conclusionDisclosureKey,
  reportsExpanded,
  activityExpanded,
  reportDisclosureKey,
  activityDisclosureKey,
  controlEnabled,
  control,
  client,
  isPaneFocused,
  openSource,
  requestConclusion,
  controlSignal,
  serverId,
  canRequestConclusion,
  renderReply,
}: {
  topic: TopicUnit;
  disclosure: ReturnType<typeof classifyTopicCardReplies>;
  visibleReplyIds: ReadonlySet<string>;
  currentReply?: FinalReply;
  currentSummary?: string;
  currentSummaryReplyId?: string;
  conclusionsExpanded: boolean;
  conclusionDisclosureKey: string;
  reportsExpanded: boolean;
  activityExpanded: boolean;
  reportDisclosureKey: string;
  activityDisclosureKey: string;
  controlEnabled: boolean;
  control?: TopicControlView;
  client: DaemonClient | null;
  controlSignal?: AbortSignal;
  serverId?: string;
  canRequestConclusion: boolean;
  isPaneFocused: boolean;
  openSource: OpenTopicSource;
  requestConclusion: (delegationId: string) => void;
  renderReply: (reply: TopicReplyItem, index: number, report?: RequiredReportReply) => ReactNode;
}) {
  const { t } = useTranslation();
  const summaryRowRef = useSummaryAttentionRow(
    topic.topicKey,
    currentSummaryReplyId,
    conclusionsExpanded,
  );
  const conclusionIds = new Set(disclosure.conclusions.map(({ id }) => id));
  const requiredReportReplyIds = new Set(
    [...disclosure.requiredReports.values()].flatMap(({ replyIds }) => replyIds),
  );
  const hasHostConclusion = Boolean(
    client && selectTopicCardConclusion(control, serverId).conclusion,
  );
  const reportCount = controlEnabled
    ? (control?.reportCoverage.reports.length ?? 0)
    : disclosure.reports.length;
  const reportDisclosure =
    reportCount > 0 ? (
      <TopicReplyDisclosure
        topicKey={topic.topicKey}
        disclosureKey={reportDisclosureKey}
        kind={controlEnabled ? "requiredReports" : "reports"}
        count={reportCount}
        expanded={reportsExpanded}
      />
    ) : null;
  const renderReportBody = useCallback(
    (delegationId: string) => {
      const report = disclosure.requiredReports.get(delegationId);
      if (!report) return null;
      const unreadIndex = topic.firstUnreadReplyIndex;
      const hasUnreadDivider =
        unreadIndex !== null && report.replyIds.includes(topic.replies[unreadIndex]?.id ?? "");
      return renderReply(report.reply, hasUnreadDivider ? unreadIndex : -1, report);
    },
    [disclosure.requiredReports, renderReply, topic.firstUnreadReplyIndex, topic.replies],
  );
  return (
    <>
      {!hasHostConclusion && currentSummary ? (
        <View ref={summaryRowRef} collapsable={false}>
          <Text style={styles.retryLabel}>{t("topicWorkbench.control.currentConclusion")}</Text>
          <Text selectable style={styles.conclusionSummary}>
            {currentSummary}
          </Text>
        </View>
      ) : null}
      {control && client ? (
        <TopicControlDetails
          client={client}
          control={control}
          reportsExpanded={reportsExpanded}
          renderReportBody={renderReportBody}
          currentSummary={currentSummary}
          summaryRowRef={summaryRowRef}
          serverId={serverId}
          canOpenEvidence={isPaneFocused}
          openSource={openSource}
          requestConclusion={canRequestConclusion ? requestConclusion : undefined}
          controlSignal={controlSignal}
        >
          {reportDisclosure}
        </TopicControlDetails>
      ) : null}
      {disclosure.conclusions.length ? (
        <TopicReplyDisclosure
          topicKey={topic.topicKey}
          disclosureKey={conclusionDisclosureKey}
          kind="conclusions"
          count={disclosure.conclusions.length}
          expanded={conclusionsExpanded}
        />
      ) : null}
      {conclusionsExpanded && currentReply
        ? renderReply(currentReply, topic.replies.indexOf(currentReply))
        : null}
      {conclusionsExpanded
        ? disclosure.conclusions
            .filter((reply) => reply !== currentReply)
            .map((reply) => {
              const expanded = visibleReplyIds.has(reply.id);
              return (
                <HistoricalTopicConclusion
                  key={reply.id}
                  reply={reply}
                  expanded={expanded}
                  disclosureKey={historicalDisclosureKey(conclusionDisclosureKey, reply.id)}
                >
                  {expanded ? renderReply(reply, topic.replies.indexOf(reply)) : null}
                </HistoricalTopicConclusion>
              );
            })
        : null}
      {!controlEnabled ? reportDisclosure : null}
      {disclosure.activity.length ? (
        <TopicReplyDisclosure
          topicKey={topic.topicKey}
          disclosureKey={activityDisclosureKey}
          kind="activity"
          count={disclosure.activity.length}
          expanded={activityExpanded}
        />
      ) : null}
      {topic.replies.map((reply, index) =>
        visibleReplyIds.has(reply.id) &&
        !conclusionIds.has(reply.id) &&
        !requiredReportReplyIds.has(reply.id)
          ? renderReply(reply, index)
          : null,
      )}
    </>
  );
}

function TopicCardTaskIndicators({
  topic,
  mayRetry,
  retryUploadNames,
  isReplying,
  retry,
  flush,
  hasFlushTarget,
  isFlushingInbox,
  onToggleTodoStatus,
  onEditTodo,
  mayWrite,
}: Pick<TopicThreadCardProps, "topic"> & {
  onToggleTodoStatus?: (todo: WorkspaceTodoItem) => void;
  onEditTodo?: (todo: WorkspaceTodoItem) => void;
  mayWrite: boolean;
  mayRetry: boolean;
  retryUploadNames?: ReadonlyMap<string, string[]>;
  isReplying: boolean;
  retry: () => void;
  flush: () => void;
  hasFlushTarget: boolean;
  isFlushingInbox: boolean;
}) {
  const { t } = useTranslation();
  const showRetryBanner =
    mayWrite &&
    mayRetry &&
    (topic.lifecycleStatus === "error" || topic.lifecycleStatus === "interrupted") &&
    topic.retryCandidate !== null &&
    !retryUploadNames?.has(topic.retryCandidate.entryId);
  return (
    <>
      {showRetryBanner ? (
        <View style={styles.retryBar} testID={`topic-card-retry-bar-${topic.topicKey}`}>
          <Text style={styles.retryLabel} numberOfLines={1}>
            {t(`topicWorkbench.topicStream.status.${topic.lifecycleStatus}`)}
          </Text>
          <Button
            size="sm"
            variant="secondary"
            disabled={isReplying}
            onPress={retry}
            testID={`topic-card-retry-${topic.topicKey}`}
          >
            <ThemedRetry size={12} />
            {t("topicWorkbench.topicStream.retryInTopic")}
          </Button>
        </View>
      ) : null}

      {topic.pendingInboxItems.length > 0 ? (
        <View style={styles.aggregatingBar} testID={`topic-pending-inbox-${topic.topicKey}`}>
          <ThemedInbox size={14} />
          <Text style={styles.aggregatingText} numberOfLines={1}>
            {t("topicWorkbench.topicStream.aggregatingPending", {
              count: topic.pendingInboxItems.length,
            })}
          </Text>
          {mayWrite && hasFlushTarget ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={isFlushingInbox}
              onPress={flush}
              testID={`topic-flush-inbox-${topic.topicKey}`}
            >
              {t("topicWorkbench.topicStream.flushTopicNow")}
            </Button>
          ) : null}
        </View>
      ) : null}

      {topic.linkedTodos.length > 0 ? (
        <View style={styles.todoStrip} testID={`topic-linked-todos-${topic.topicKey}`}>
          {topic.linkedTodos.map((todo) => (
            <TopicLinkedTodoRow
              key={todo.todoId}
              todo={todo}
              onToggleTodoStatus={mayWrite ? onToggleTodoStatus : undefined}
              onEditTodo={mayWrite ? onEditTodo : undefined}
            />
          ))}
        </View>
      ) : null}
    </>
  );
}

function useTopicCardRoute({
  serverId,
  workspaceId,
  mainAgentId,
  topicKey,
  controlEnabled,
  controlClient,
  control,
  controlObservation,
  isPaneFocused,
}: Pick<
  TopicThreadCardProps,
  "serverId" | "workspaceId" | "mainAgentId" | "control" | "controlObservation" | "isPaneFocused"
> & {
  topicKey: string;
  controlEnabled: boolean;
  controlClient: DaemonClient | null;
}) {
  const selectionKey = buildTopicControlSelectionKey({
    serverId: serverId ?? "",
    workspaceId: workspaceId ?? "",
    mainAgentId: mainAgentId ?? "",
    topicKey,
  });
  const explicitDelegationId = useTopicStreamViewStore(
    (state) => state.explicitControlRecipientByTopic[selectionKey],
  );
  const selectRecipient = useTopicStreamViewStore((state) => state.setExplicitControlRecipient);
  const canWrite = useMemo(
    () => topicWriteGuard(controlEnabled, controlObservation, control),
    [controlEnabled, controlObservation, control],
  );
  const mayControl = canWrite();
  const controlSignal = controlObservation?.signal;
  const route = useVerifiedTopicRoute(
    controlClient,
    control?.scope ?? null,
    controlEnabled && isPaneFocused && mayControl,
    explicitDelegationId,
    control?.revision,
    control,
  );
  const queueRoute = useMemo(
    () =>
      controlEnabled ? { route, explicitDelegationId, signal: controlSignal, canWrite } : undefined,
    [canWrite, controlEnabled, controlSignal, explicitDelegationId, route],
  );

  const chooseRecipient = useCallback(
    (delegationId?: string) => {
      if (canWrite()) selectRecipient(selectionKey, delegationId);
    },
    [canWrite, selectRecipient, selectionKey],
  );
  return {
    explicitDelegationId,
    selectRecipient: chooseRecipient,
    mayControl,
    canWrite,
    controlSignal,
    route,
    queueRoute,
  };
}

function useTopicReplyDisclosure(
  disclosureKey: string,
  replies: TopicUnit["replies"],
  streamingConclusionId: string | undefined,
  control: TopicControlView | undefined,
  controlEnabled: boolean,
  serverId: string | undefined,
) {
  const reportDisclosureKey = `${disclosureKey}:${controlEnabled ? "required-reports" : "reports"}`;
  const activityDisclosureKey = `${disclosureKey}:activity`;
  const reportsExpanded = useTopicStreamViewStore(
    (state) => state.expandedHistoryByTopicKey[reportDisclosureKey] ?? false,
  );
  const activityExpanded = useTopicStreamViewStore(
    (state) => state.expandedHistoryByTopicKey[activityDisclosureKey] ?? false,
  );
  const selection = selectTopicCardConclusion(control, serverId);
  const { main: mainTurn, mainConclusion: mainTurnConclusion, conclusion } = selection;
  const suppressedTurnId =
    mainTurnConclusion?.resultKind === "final_body" ? undefined : mainTurn?.turn?.turnId;
  const disclosure = useMemo(
    () =>
      classifyTopicCardReplies(
        replies,
        streamingConclusionId,
        suppressedTurnId,
        control,
        serverId,
        controlEnabled,
      ),
    [control, controlEnabled, streamingConclusionId, suppressedTurnId, replies, serverId],
  );
  const currentReply = disclosure.conclusions.find((reply) =>
    mainTurn?.turn
      ? reply.item.turnId === mainTurn.turn.turnId
      : !controlEnabled && reply === disclosure.currentTurn,
  );
  const currentSummary = extractSubagentPreviewText(
    (conclusion && "preview" in conclusion && conclusion.preview?.trim()) ||
      (conclusion === mainTurnConclusion ? currentReply?.text : undefined) ||
      "",
    220,
  );
  const currentSummaryReplyId = getCurrentSummaryReplyId(currentReply, currentSummary, selection);
  const conclusionDisclosureKey = JSON.stringify([
    disclosureKey,
    "conclusions",
    mainTurn?.turn?.turnId ?? disclosure.currentTurn?.id,
  ]);
  const conclusionsExpanded = useTopicStreamViewStore(
    (state) => state.expandedHistoryByTopicKey[conclusionDisclosureKey] ?? false,
  );
  const visibleConclusions = useTopicStreamViewStore(
    useShallow((state) =>
      conclusionsExpanded
        ? disclosure.conclusions.filter(
            (reply) =>
              reply === currentReply ||
              state.expandedHistoryByTopicKey[
                historicalDisclosureKey(conclusionDisclosureKey, reply.id)
              ],
          )
        : [],
    ),
  );
  const visibleReplyIds = useMemo(
    () =>
      new Set(
        [
          ...visibleConclusions,
          ...(reportsExpanded ? disclosure.reports : []),
          ...(activityExpanded ? disclosure.activity : []),
        ]
          .map(({ id }) => id)
          .concat(
            reportsExpanded
              ? [...disclosure.requiredReports.values()].flatMap(({ replyIds }) => replyIds)
              : [],
          ),
      ),
    [activityExpanded, disclosure, reportsExpanded, visibleConclusions],
  );

  return {
    disclosure,
    visibleReplyIds,
    currentReply,
    currentSummary,
    currentSummaryReplyId,
    conclusionsExpanded,
    conclusionDisclosureKey,
    reportsExpanded,
    activityExpanded,
    reportDisclosureKey,
    activityDisclosureKey,
  };
}

function isActiveAutopilotTopic(topic: TopicUnit, control?: TopicControlView): boolean {
  const { topicKey, taskId, rootMessageId, lifecycleStatus } = topic;
  if (
    topicKey !== (taskId ? `task:${taskId}` : `msg:${rootMessageId}`) ||
    (!taskId && !rootMessageId)
  )
    return false;
  if (topic.task) {
    return (
      topic.task.status !== "completed" &&
      topic.task.status !== "deferred" &&
      topic.task.status !== "canceled"
    );
  }
  return (
    lifecycleStatus === "dispatching" ||
    lifecycleStatus === "aggregating" ||
    lifecycleStatus === "blocked" ||
    lifecycleStatus === "awaitingReport" ||
    (control?.delegations.some(isActiveTopicRun) ?? false)
  );
}

function TopicCardAutopilot({
  serverId,
  workspaceId,
  mainAgentId,
  workspaceHasTopic,
  isPaneFocused,
  mayControl,
  topic,
  control,
  controlAuthority,
}: Pick<
  TopicThreadCardProps,
  | "serverId"
  | "workspaceId"
  | "mainAgentId"
  | "topic"
  | "control"
  | "workspaceHasTopic"
  | "isPaneFocused"
> & { mayControl: boolean; controlAuthority?: TopicControlObservation | null }) {
  if (!workspaceHasTopic || !isPaneFocused || !mayControl) return null;
  if (!serverId || !workspaceId || !mainAgentId || !isActiveAutopilotTopic(topic, control))
    return null;
  return (
    <MainControlAutopilot
      serverId={serverId}
      workspaceId={workspaceId}
      topicKey={topic.topicKey}
      controlAuthority={controlAuthority}
    />
  );
}

function autopilotControlAuthority(
  controlEnabled: boolean,
  observation: TopicControlObservation | null | undefined,
) {
  return controlEnabled ? (observation ?? null) : undefined;
}

const TopicFullThreadCard = memo(function TopicFullThreadCard({
  agentKey,
  serverId,
  workspaceId,
  topic,
  mainAgentId,
  workspaceHasTopic = false,
  controlEnabled = false,
  controlClient = null,
  control,
  controlObservation,
  refreshControl,
  imageReader,
  isPaneFocused,
  isVisibleInViewport,
  viewportBounds,
  cardLayout,
  isHighlighted = false,
  isReplying = false,
  streamingConclusionId,
  isFlushingInbox = false,
  supportsButlerV1,
  durableItemsOnline,
  durableItemsConfirmed,
  onRefreshDurableItems,
  onOpenTimeline,
  onJumpToPeerTopic,
  onSubmitTopicDecision,
  onResumeTopicDecision,
  onActivateCompactDecision,
  readEpoch,
  onAutoMarkRead,
  onMarkTopicMode,
  onFlushTopicInbox,
  localTopicKey,
  onOpenAgentBeside,
  onSubmitDesktopReply,
  onRetryTopic,
  retryUploadNames,
  onActivateCompactReply,
  onConvertToTodo,
  onToggleTodoStatus,
  onEditTodo,
}: TopicThreadCardProps & { localTopicKey: string }) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const isCompact = useIsCompactFormFactor();
  const inlineReplyDraftKey = buildTopicReplyDraftKey({
    serverId: serverId ?? "",
    workspaceId: workspaceId ?? "",
    agentId: agentKey,
    topicKey: localTopicKey,
  });
  const [inlineQuote, setInlineQuote] = useState<QuoteComposerAttachment>();

  const [suggestion, setSuggestion] = useState<TopicCorrectionRequest>();
  const consumeCorrection = useCallback((accepted: TopicCorrectionRequest) => {
    setSuggestion((current) => (current === accepted ? undefined : current));
  }, []);
  const {
    explicitDelegationId,
    selectRecipient: chooseRecipient,
    mayControl,
    canWrite,
    controlSignal,
    route,
    queueRoute,
  } = useTopicCardRoute({
    serverId,
    workspaceId,
    mainAgentId,
    topicKey: topic.topicKey,
    controlEnabled,
    controlClient,
    control,
    controlObservation,
    isPaneFocused,
  });

  const disclosureKey = buildTopicDisclosureKey(agentKey, localTopicKey);
  const processExpanded = useTopicStreamViewStore(
    (state) => state.expandedProcessByTopicKey[disclosureKey] ?? false,
  );
  const setProcessExpanded = useTopicStreamViewStore((state) => state.setProcessExpanded);
  const toolsDisclosureKey = `${disclosureKey}:tools`;
  const toolsExpanded = useTopicStreamViewStore(
    (state) => state.expandedProcessByTopicKey[toolsDisclosureKey] ?? false,
  );
  const thoughtSteps = useMemo(
    () => topic.processSteps.filter((step) => step.kind === "thought"),
    [topic.processSteps],
  );
  const toolSteps = useMemo(
    () => topic.processSteps.filter((step) => step.kind === "tool_call"),
    [topic.processSteps],
  );
  const toggleTools = useCallback(() => {
    hold(() => setProcessExpanded(toolsDisclosureKey, !toolsExpanded));
  }, [hold, setProcessExpanded, toolsDisclosureKey, toolsExpanded]);

  const {
    disclosure,
    visibleReplyIds,
    currentReply,
    currentSummary,
    currentSummaryReplyId,
    conclusionsExpanded,
    conclusionDisclosureKey,
    reportsExpanded,
    activityExpanded,
    reportDisclosureKey,
    activityDisclosureKey,
  } = useTopicReplyDisclosure(
    disclosureKey,
    topic.replies,
    streamingConclusionId,
    control,
    controlEnabled,
    serverId,
  );

  const [railBodyOffsetY, setRailBodyOffsetY] = useState(0);
  const replyLayoutsRef = useRef<Map<string, TopicLayoutRect>>(new Map());
  const [replyLayoutVersion, setReplyLayoutVersion] = useState(0);

  const handleRailBodyLayout = useCallback((event: LayoutChangeEvent) => {
    const nextY = event.nativeEvent.layout.y;
    setRailBodyOffsetY((current) => (current === nextY ? current : nextY));
  }, []);

  const handleRecordReplyLayout = useCallback(
    (replyIds: readonly string[], layout: TopicLayoutRect | null) => {
      const rows = replyLayoutsRef.current;
      let changed = false;
      for (const id of replyIds) {
        if (!layout) {
          changed = rows.delete(id) || changed;
          continue;
        }
        const previous = rows.get(id);
        if (previous?.y === layout.y && previous.height === layout.height) continue;
        rows.set(id, layout);
        changed = true;
      }
      if (changed) setReplyLayoutVersion((v) => v + 1);
    },
    [],
  );

  const seenWatermark = useMemo(
    () =>
      computeSeenTopicWatermark({
        topic,
        viewportBounds,
        cardLayout,
        railBodyOffsetY,
        replyLayouts: new Map(
          [...replyLayoutsRef.current].filter(([id]) => visibleReplyIds.has(id)),
        ),
        isVisibleInViewport,
        epoch: readEpoch,
      }),
    // replyLayoutVersion intentionally triggers re-computation when reply rows finish measuring
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      cardLayout,
      isVisibleInViewport,
      railBodyOffsetY,
      readEpoch,
      replyLayoutVersion,
      topic,
      viewportBounds,
      visibleReplyIds,
    ],
  );

  useTopicViewportRead({
    enabled: true,
    isPaneFocused,
    hasUnread: topic.hasUnread,
    topicKey: topic.topicKey,
    seenWatermark,
    epoch: readEpoch,
    onAutoMarkRead,
  });

  const toggleProcess = useCallback(() => {
    hold(() => setProcessExpanded(disclosureKey, !processExpanded));
  }, [disclosureKey, hold, processExpanded, setProcessExpanded]);

  const handleOpenLeadBeside = useCallback(() => {
    if (!topic.leadAgentId) return;
    onOpenAgentBeside({
      targetAgentId: topic.leadAgentId,
      targetServerId: topic.leadServerId,
      topic,
    });
  }, [onOpenAgentBeside, topic]);

  const handleOpenTimeline = useCallback(() => onOpenTimeline?.(topic), [onOpenTimeline, topic]);

  const handleToggleReadMode = useCallback(() => {
    onMarkTopicMode(topic, topic.hasUnread ? "read" : "unread");
  }, [onMarkTopicMode, topic]);

  const handleOpenReplyAgentBeside = useCallback(
    (targetAgentId: string, targetServerId?: string) => {
      onOpenAgentBeside({ targetAgentId, targetServerId, topic });
    },
    [onOpenAgentBeside, topic],
  );

  const handleConvertPromptToTodo = useCallback(() => {
    if (!canWrite()) return;
    const raw = topic.rootPrompt.text.trim();
    const title = raw.length > 90 ? `${raw.slice(0, 89)}…` : raw;
    onConvertToTodo({
      topic,
      title,
      sourceMessageId: topic.rootMessageId,
    });
  }, [canWrite, onConvertToTodo, topic]);

  const handleConvertReplyToTodo = useCallback(
    (input: { title: string; note?: string; sourceMessageId?: string; authorAgentId?: string }) => {
      if (canWrite()) onConvertToTodo({ topic, ...input });
    },
    [canWrite, onConvertToTodo, topic],
  );

  const handleSubmitDesktop = useCallback(
    (
      text: string,
      routeMode: TopicReplyRouteMode,
      clientMessageId: string,
      attachments?: ComposerAttachment[],
      expectedBurstRecipient?: TopicBurstRecipient,
      burstQuotesInlined?: boolean,
    ) => {
      if (!canWrite()) return false;
      if (expectedBurstRecipient) {
        return onSubmitDesktopReply(topic, text, routeMode, clientMessageId, attachments, {
          ...(queueRoute ?? { route: null, canWrite }),
          expectedBurstRecipient,
          burstQuotesInlined,
        });
      }
      return queueRoute
        ? onSubmitDesktopReply(topic, text, routeMode, clientMessageId, attachments, queueRoute)
        : onSubmitDesktopReply(topic, text, routeMode, clientMessageId, attachments);
    },
    [canWrite, onSubmitDesktopReply, queueRoute, topic],
  );

  const handleRetryTopic = useCallback(() => {
    if (!canWrite() || !topic.retryCandidate || isReplying) return;
    onRetryTopic?.(topic, topic.retryCandidate);
  }, [canWrite, isReplying, onRetryTopic, topic]);

  const handleRetryReply = useCallback(
    (reply: TopicReplyItem) => {
      if (
        !canWrite() ||
        isReplying ||
        reply.kind !== "thread_entry" ||
        reply.entry.retryable !== true
      )
        return;
      onRetryTopic?.(topic, { entryId: reply.entry.entryId, text: reply.entry.text });
    },
    [canWrite, isReplying, onRetryTopic, topic],
  );

  const handleActivateCompact = useCallback(
    (routeMode: TopicReplyRouteMode) => {
      onActivateCompactReply(topic, routeMode);
    },
    [onActivateCompactReply, topic],
  );
  const handleQuote = useCallback(
    ({ quote, label, topicKey, rootMessageId, taskId, sourceMessageId }: ComposerQuote) => {
      if (isReplying) return;
      const attachment = createQuoteAttachment({
        text: quote,
        label,
        topicKey: topicKey ?? topic.topicKey,
        rootMessageId: rootMessageId ?? topic.rootMessageId,
        taskId: taskId ?? topic.taskId,
        sourceMessageId,
      });
      if (!attachment.text) return;
      if (isCompact) {
        if (controlEnabled) {
          onActivateCompactReply(topic, "auto", attachment, undefined, {
            route,
            explicitDelegationId,
          });
        } else {
          onActivateCompactReply(topic, "auto", attachment);
        }
        return;
      }
      if (isTopicComposerDraftSubmitting(inlineReplyDraftKey)) return;
      setInlineQuote(attachment);
    },
    [
      controlEnabled,
      inlineReplyDraftKey,
      isCompact,
      isReplying,
      explicitDelegationId,
      onActivateCompactReply,
      route,
      topic,
    ],
  );
  const topicQuoteContext = useMemo(
    () => ({
      topicKey: topic.topicKey,
      rootMessageId: topic.rootMessageId,
      taskId: topic.taskId,
    }),
    [topic.rootMessageId, topic.taskId, topic.topicKey],
  );

  const flushableTaskId = resolveFlushableTaskId(topic);
  const handleToggleTodoStatus = useCallback(
    (todo: WorkspaceTodoItem) => {
      if (canWrite()) onToggleTodoStatus?.(todo, topic);
    },
    [canWrite, onToggleTodoStatus, topic],
  );
  const handleEditTodo = useCallback(
    (todo: WorkspaceTodoItem) => {
      if (canWrite()) onEditTodo?.(todo, topic);
    },
    [canWrite, onEditTodo, topic],
  );

  const handleFlushInbox = useCallback(() => {
    if (!canWrite() || !flushableTaskId) return;
    onFlushTopicInbox(topic);
  }, [canWrite, flushableTaskId, onFlushTopicInbox, topic]);

  const openTopicSource = useCallback<OpenTopicSource>(
    ({ targetAgentId, targetServerId }) => {
      if (targetAgentId === mainAgentId && targetServerId === serverId) {
        useTopicStreamViewStore.getState().setViewMode(agentKey, "timeline");
        return;
      }
      handleOpenReplyAgentBeside(targetAgentId, targetServerId);
    },
    [agentKey, handleOpenReplyAgentBeside, mainAgentId, serverId],
  );
  const requestConclusion = useCallback(
    (delegationId: string) => {
      if (!canWrite()) return;
      const turn = control?.delegations.find(
        (delegation) => delegation.delegationId === delegationId,
      )?.turn;
      if (!turn) return;
      chooseRecipient(delegationId);
      const text = t("topicWorkbench.control.conclusionRequest", { turn: turn.turnId });
      if (isCompact) {
        onActivateCompactReply(topic, "auto", undefined, text, {
          route: null,
          explicitDelegationId: delegationId,
        });
        return;
      }
      const store = useTopicStreamViewStore.getState();
      if (store.inlineReplyDrafts[inlineReplyDraftKey]?.routeMode === "main") {
        store.updateInlineReplyDraft(inlineReplyDraftKey, (draft) => ({
          ...draft,
          routeMode: "auto",
        }));
      }
      setSuggestion({ text, delegationId });
    },
    [
      canWrite,
      chooseRecipient,
      control,
      inlineReplyDraftKey,
      isCompact,
      onActivateCompactReply,
      t,
      topic,
    ],
  );

  const accentBarStyle = resolveAccentBarStyle(topic);

  const renderReply = useCallback(
    (reply: TopicReplyItem, index: number, requiredReport?: RequiredReportReply) => {
      const uploadNames =
        reply.kind === "thread_entry" && reply.entry.retryable === true
          ? retryUploadNames?.get(reply.entry.entryId)
          : undefined;
      return (
        <ReplyLayoutSlot
          key={reply.id}
          topicKey={topic.topicKey}
          replyId={reply.id}
          requiredReport={requiredReport}
          hasBody={Boolean((reply.kind === "thread_entry" ? reply.entry.text : reply.text).trim())}
          onRecordReplyLayout={handleRecordReplyLayout}
        >
          <TopicReplyRow
            agentKey={agentKey}
            topicKey={topic.topicKey}
            reply={reply}
            showFullReport
            imageReader={imageReader}
            showNewDivider={topic.firstUnreadReplyIndex === index}
            unreadCountForDivider={topic.unreadReplyCount}
            isRetrying={isReplying}
            isStreaming={isStreamingMainReply(reply, streamingConclusionId) || undefined}
            onQuote={handleQuote}
            onOpenAgentBeside={handleOpenReplyAgentBeside}
            onConvertToTodo={mayControl ? handleConvertReplyToTodo : undefined}
            onRetryReply={
              mayControl &&
              onRetryTopic &&
              !uploadNames &&
              reply.kind === "thread_entry" &&
              reply.entry.retryable === true
                ? handleRetryReply
                : undefined
            }
          />
          {mayControl && uploadNames && onRetryTopic && reply.kind === "thread_entry" ? (
            <RetryUploadBar
              names={uploadNames}
              reply={reply}
              disabled={isReplying}
              onRetry={handleRetryReply}
            />
          ) : null}
        </ReplyLayoutSlot>
      );
    },
    [
      agentKey,
      handleConvertReplyToTodo,
      handleOpenReplyAgentBeside,
      handleQuote,
      handleRecordReplyLayout,
      handleRetryReply,
      imageReader,
      isReplying,
      mayControl,
      onRetryTopic,
      retryUploadNames,
      streamingConclusionId,
      topic,
    ],
  );

  return (
    <QuoteTopicProvider topic={topicQuoteContext}>
      <View
        style={[styles.card, isHighlighted && styles.cardHighlighted]}
        testID={`topic-thread-card-${topic.topicKey}`}
      >
        {accentBarStyle ? (
          <View style={[styles.accentBar, accentBarStyle]} testID="topic-card-accent-bar" />
        ) : null}

        <TopicCardHeader
          topic={topic}
          onOpenLeadBeside={handleOpenLeadBeside}
          onToggleReadMode={handleToggleReadMode}
          onOpenTimeline={onOpenTimeline ? handleOpenTimeline : undefined}
          onConvertPromptToTodo={mayControl ? handleConvertPromptToTodo : undefined}
        />

        <TopicCardAutopilot
          serverId={serverId}
          workspaceId={workspaceId}
          mainAgentId={mainAgentId}
          workspaceHasTopic={workspaceHasTopic}
          isPaneFocused={isPaneFocused}
          mayControl={mayControl}
          controlAuthority={autopilotControlAuthority(controlEnabled, controlObservation)}
          topic={topic}
          control={control}
        />

        <TopicRootPrompt topic={topic} imageReader={imageReader} />

        <View style={styles.railBody} onLayout={handleRailBodyLayout}>
          {topic.fileConflicts.length > 0 ? (
            <TopicConflictBanner
              agentKey={agentKey}
              topicKey={topic.topicKey}
              conflicts={topic.fileConflicts}
              onJumpToPeerTopic={onJumpToPeerTopic}
            />
          ) : null}

          <TopicCardReplySections
            topic={topic}
            disclosure={disclosure}
            visibleReplyIds={visibleReplyIds}
            currentReply={currentReply}
            currentSummary={currentSummary}
            currentSummaryReplyId={currentSummaryReplyId}
            conclusionsExpanded={conclusionsExpanded}
            conclusionDisclosureKey={conclusionDisclosureKey}
            reportsExpanded={reportsExpanded}
            activityExpanded={activityExpanded}
            reportDisclosureKey={reportDisclosureKey}
            activityDisclosureKey={activityDisclosureKey}
            controlEnabled={controlEnabled}
            control={control}
            client={controlClient}
            isPaneFocused={isPaneFocused}
            openSource={openTopicSource}
            requestConclusion={requestConclusion}
            controlSignal={controlSignal}
            serverId={serverId}
            canRequestConclusion={mayControl}
            renderReply={renderReply}
          />

          <TopicProcessDisclosure
            topicKey={topic.topicKey}
            kind="thought"
            processSteps={thoughtSteps}
            expanded={processExpanded}
            onToggle={toggleProcess}
          />
          <TopicProcessDisclosure
            topicKey={topic.topicKey}
            kind="tool_call"
            processSteps={toolSteps}
            expanded={toolsExpanded}
            onToggle={toggleTools}
          />

          <TopicCardTaskIndicators
            topic={topic}
            mayWrite={mayControl}
            mayRetry={Boolean(onRetryTopic)}
            retryUploadNames={retryUploadNames}
            isReplying={isReplying}
            retry={handleRetryTopic}
            flush={handleFlushInbox}
            hasFlushTarget={Boolean(flushableTaskId)}
            isFlushingInbox={isFlushingInbox}
            onToggleTodoStatus={onToggleTodoStatus ? handleToggleTodoStatus : undefined}
            onEditTodo={onEditTodo ? handleEditTodo : undefined}
          />

          <TopicCardDecision
            agentKey={agentKey}
            serverId={serverId}
            workspaceId={workspaceId}
            topic={topic}
            controlEnabled={controlEnabled}
            control={control}
            mayWrite={mayControl}
            supportsButlerV1={supportsButlerV1}
            durableItemsOnline={durableItemsOnline}
            durableItemsConfirmed={durableItemsConfirmed}
            onRefreshDurableItems={onRefreshDurableItems}
            onSubmitTopicDecision={onSubmitTopicDecision}
            onResumeTopicDecision={onResumeTopicDecision}
            onActivateCompactDecision={onActivateCompactDecision}
          />

          <TopicCardControlFooter
            key={topic.topicKey}
            topicKey={topic.topicKey}
            control={control}
            mayControl={mayControl}
            client={controlClient}
            enabled={controlEnabled}
            controlSignal={controlSignal}
            refresh={refreshControl}
            topicTitle={topic.rootPrompt.text.slice(0, 100)}
            active={
              isPaneFocused &&
              (controlObservation === undefined || controlObservation?.access === "write")
            }
            openSource={openTopicSource}
            selectedRecipient={explicitDelegationId}
            selectRecipient={chooseRecipient}
          />

          <TopicInlineComposer
            draftTopicKey={localTopicKey}
            agentKey={agentKey}
            serverId={serverId}
            workspaceId={workspaceId}
            mainAgentId={mainAgentId}
            topicKey={topic.topicKey}
            taskId={topic.taskId}
            rootMessageId={topic.rootMessageId}
            leadTitle={topic.leadTitle}
            leadAgentId={topic.leadAgentId}
            leadServerId={topic.leadServerId}
            hasLeadAgent={Boolean(topic.leadAgentId)}
            verifiedRecipient={controlEnabled ? route : undefined}
            explicitDelegationId={explicitDelegationId}
            requestedCorrection={suggestion}
            onCorrectionAccepted={consumeCorrection}
            isSubmitting={isReplying}
            canWrite={canWrite}
            quoteToAppend={inlineQuote}
            onSubmitDesktopReply={handleSubmitDesktop}
            onActivateCompactReply={handleActivateCompact}
          />
        </View>
      </View>
    </QuoteTopicProvider>
  );
});

export const TopicThreadCard = memo(function TopicThreadCard(props: TopicThreadCardProps) {
  if (props.topic.redirectedTo) {
    return (
      <TopicRedirectCard
        topic={props.topic}
        redirectedTo={props.topic.redirectedTo}
        onJumpToTopic={props.onJumpToTopic}
      />
    );
  }
  return (
    <TopicFullThreadCard {...props} localTopicKey={props.localTopicKey ?? props.topic.topicKey} />
  );
});

const styles = StyleSheet.create((theme) => ({
  card: {
    position: "relative",
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.xl,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    overflow: "hidden",
  },
  cardHighlighted: {
    borderColor: theme.colors.borderAccent,
  },
  accentBar: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  accentUnread: {
    backgroundColor: theme.colors.statusSuccess,
  },
  accentWarning: {
    backgroundColor: theme.colors.statusWarning,
  },
  accentError: {
    backgroundColor: theme.colors.statusDanger,
  },
  headerEnvelope: {
    position: "relative",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  headerContent: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  headerMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[1.5],
  },
  leadChip: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  rootPromptText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    lineHeight: theme.lineHeight.content,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    minHeight: 28,
  },
  actionsVisible: {
    opacity: 1,
  },
  actionsHidden: {
    opacity: 0,
  },
  railBody: {
    paddingLeft: theme.spacing[3],
    borderLeftWidth: 2,
    borderLeftColor: theme.colors.border,
    gap: theme.spacing[2],
  },
  processContainer: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface0,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  processToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
  },
  processSummaryText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  processList: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[1],
  },
  processStepRow: {
    paddingVertical: theme.spacing[0.5],
  },
  processStepText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  retryBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.statusWarning,
    backgroundColor: theme.colors.surface0,
  },
  conclusionSummary: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  retryLabel: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  aggregatingBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  aggregatingText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  todoStrip: {
    gap: theme.spacing[1],
  },
  todoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface0,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  todoRowOverdue: {
    borderColor: theme.colors.statusDanger,
  },
  todoCheckButton: {
    padding: theme.spacing[0.5],
  },
  todoTextButton: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  todoTitle: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  todoTitleCompleted: {
    color: theme.colors.foregroundMuted,
    textDecorationLine: "line-through",
  },
  todoDueChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  todoDueText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  todoDueOverdueText: {
    color: theme.colors.statusDanger,
    fontWeight: theme.fontWeight.medium,
  },
  redirectCard: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    backgroundColor: theme.colors.surface0,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
  },
  redirectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
  },
  redirectText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  redirectAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
  },
  redirectActionText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

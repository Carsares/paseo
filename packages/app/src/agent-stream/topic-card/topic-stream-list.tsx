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
  WorkspaceDurableItem,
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
import { Button } from "@/components/ui/button";
import { useWorkspaceTasks } from "@/composer/workspace-task-ledger/query";
import { isWeb } from "@/constants/platform";
import { submitDurableItemDecision } from "@/durable-items/model";
import {
  getOnlineDurableItemsClient,
  reconcileDurableItemDecision,
  useWorkspaceDurableItems,
} from "@/durable-items/queries";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { useFilePicker } from "@/hooks/use-file-picker";
import { useAppVisible } from "@/hooks/use-app-visible";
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
  buildDurableDecisionDraftKey,
  buildDurableDecisionKey,
  buildTopicAgentKey,
  buildTopicDisclosureKey,
  useTopicStreamViewStore,
  type DurableTopicDecisionRequest,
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
  decideWorkspaceTopicOnHost,
  replyToWorkspaceTopic,
  TopicReplyRejectedError,
  useWorkspaceTopicEntries,
} from "@/topic-threads/queries";
import type { PendingPermission } from "@/types/shared";
import { generateMessageId, type StreamItem } from "@/types/stream";
import { DisclosureRow } from "../disclosure";
import type { DisclosureTriggerEdge, StreamViewportHandle } from "../strategy";
import {
  canDecideDurableItemInTopic,
  classifyTopicCardReplies,
  getHumanPromptRootIdentity,
  projectTopicUnits,
  getTopicProjectionAgentAddresses,
  type TopicAgentRuntime,
  type TopicRedirectTarget,
  type TopicUnit,
} from "./model";
import { selectTopicCardConclusion } from "./topic-control-details";
import type { TopicDecisionSubmitInput, TopicDecisionSubmitResult } from "./topic-decision-slot";
import { useStreamTopOverlayInset } from "../top-overlay";
import { TOPIC_NAVIGATION_HEIGHT, TopicOverview } from "./topic-overview";
import {
  buildTopicOverviewItems,
  isOverviewItemVisible,
  type TopicOverviewItem,
} from "./topic-overview-model";
import {
  resolveFlushableTaskId,
  computeTopicReadSequence,
  selectDecisionPrompts,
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
  onClaimedDecisionIds?: (ids: readonly string[]) => void;
  isTurnActive: boolean;
  isPaneFocused: boolean;
  bottomClearance?: number;
  onFocusCompactComposer?: () => void;
  onErrorToast?: (message: string) => void;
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

function revealMeasuredAttention({
  viewport,
  row,
  scroll,
  viewportBoundsRef,
  isCurrent,
  onReveal,
}: {
  viewport: View;
  row: View;
  scroll: ScrollView;
  viewportBoundsRef: React.RefObject<TopicViewportBounds>;
  isCurrent: () => boolean;
  onReveal: () => void;
}) {
  if (isWeb) {
    const scroller: unknown = scroll.getScrollableNode();
    if (scroller instanceof HTMLElement && row instanceof HTMLElement) {
      const bounds = scroller.getBoundingClientRect();
      const target = row.getBoundingClientRect();
      if (bounds.height > 0 && target.height > 0 && isCurrent()) {
        // Scroll events are throttled, so read the offset with the row's current position.
        scroll.scrollTo({
          y: Math.max(0, target.top - bounds.top + scroller.scrollTop - 12),
          animated: true,
        });
        onReveal();
      }
      return;
    }
  }
  let cancelled = false;
  viewport.measureInWindow((_left, viewportY, _viewportWidth, viewportHeight) => {
    if (cancelled || !(viewportHeight > 0) || !isCurrent()) return;
    row.measureInWindow((_x, y, _width, height) => {
      if (cancelled || !(height > 0) || !isCurrent()) return;
      const offset = viewportBoundsRef.current.scrollY;
      scroll.scrollTo({ y: Math.max(0, y - viewportY + offset - 12), animated: true });
      onReveal();
    });
  });
  return () => {
    cancelled = true;
  };
}

function useTopicAttentionState({
  pendingAttention,
  control,
  supportsTopicControl,
  durableItemsOnline,
  durableResult,
  tasksQuery,
}: {
  pendingAttention: readonly PendingTopicAttention[];
  control: ReturnType<typeof useTopicControlObservation>["view"];
  supportsTopicControl: boolean;
  durableItemsOnline: boolean;
  durableResult: ReturnType<typeof useWorkspaceDurableItems>["result"];
  tasksQuery: ReturnType<typeof useWorkspaceTasks>["query"];
}) {
  const durableItems =
    durableItemsOnline && isDurableQueryConfirmed(durableResult) ? durableResult.data : undefined;
  const tasks =
    tasksQuery.isSuccess && tasksQuery.fetchStatus === "idle" ? tasksQuery.data : undefined;
  return useCallback(
    (target: TopicAttentionTarget, topic?: TopicUnit): "ready" | "waiting" | "gone" => {
      if (target.kind === "reply") return "ready";
      const authority = getAttentionAuthority(target, control, durableItems, tasks);
      if (authority !== "ready") return authority;
      if (!topic || topic.redirectedTo) return "waiting";
      if (target.kind === "durable_item") {
        // The authorization drawer also opens decisions beyond the overview's primary action.
        const { prompts } = selectDecisionPrompts(
          topic,
          supportsTopicControl,
          matchTopicControl(control?.topics ?? null, topic),
        );
        return prompts.some(
          (prompt) =>
            prompt.kind === "durable_item" &&
            prompt.item.requestId === target.requestId &&
            prompt.item.status === "pending" &&
            Boolean(prompt.item.topicKey || prompt.item.taskId || prompt.item.rootMessageId),
        )
          ? "ready"
          : "waiting";
      }
      const identity = topicAttentionKey("", target);
      return pendingAttention.some(
        (item) => item.topic === topic && topicAttentionKey("", item.target) === identity,
      )
        ? "ready"
        : "waiting";
    },
    [control, durableItems, pendingAttention, supportsTopicControl, tasks],
  );
}

function getAttentionAuthority(
  target: Exclude<TopicAttentionTarget, { kind: "reply" }>,
  control: ReturnType<typeof useTopicControlObservation>["view"],
  durableItems: readonly WorkspaceDurableItem[] | undefined,
  tasks: ReturnType<typeof useWorkspaceTasks>["query"]["data"],
): TopicRequestState {
  // A projected row can still be stale while its source refetches.
  if (target.kind === "durable_item") {
    if (!durableItems) return "waiting";
    return durableItems.some(
      ({ requestId, status }) => requestId === target.requestId && status === "pending",
    )
      ? "ready"
      : "gone";
  }
  if (target.kind === "blocking_question") {
    if (!tasks) return "waiting";
    return tasks.some(
      ({ taskId, status, blockingQuestionGeneration, blockingQuestion }) =>
        taskId === target.taskId &&
        blockingQuestionGeneration === target.generation &&
        !["completed", "canceled", "deferred"].includes(status) &&
        Boolean(blockingQuestion?.trim()),
    )
      ? "ready"
      : "gone";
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

function canFinishUnmatchedJump(loading: boolean, state: TopicRequestState) {
  return !loading && state === "ready";
}

function useTopicStreamScrollTargets(input: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  mainAgentId: string;
  agentKey: string;
  active: boolean;
  topics: readonly TopicUnit[];
  detailTopicKey: string | undefined;
  openDetail: (topicKey: string) => void;
  isTimelineSynced: boolean;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  loadOlder: () => Promise<boolean>;
  cardLayoutsRef: React.RefObject<Map<string, TopicLayoutRect>>;
  layoutVersion: number;
  attentionRowsRef: React.RefObject<Map<string, View>>;
  attentionLayoutVersion: number;
  revealReply: (topic: TopicUnit, itemId: string) => void;
  viewportRef: React.RefObject<View | null>;
  viewportBoundsRef: React.RefObject<TopicViewportBounds>;
  scrollViewRef: React.RefObject<ScrollView | null>;
  setHighlightedTopicKey: (topicKey: string | null) => void;
  attentionState: (target: TopicAttentionTarget, topic?: TopicUnit) => "ready" | "waiting" | "gone";
  onMissingRequest: () => void;
}) {
  const {
    serverId,
    workspaceId,
    tabId,
    mainAgentId,
    agentKey,
    active,
    topics,
    detailTopicKey,
    openDetail,
    isTimelineSynced,
    hasOlder,
    isLoadingOlder,
    loadOlder,
    cardLayoutsRef,
    layoutVersion,
    attentionRowsRef,
    attentionLayoutVersion,
    revealReply,
    viewportRef,
    viewportBoundsRef,
    scrollViewRef,
    setHighlightedTopicKey,
    attentionState,
    onMissingRequest,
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
  const revealedRequestRef = useRef<number | null>(null);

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

  // Direct topic scroll consumption (from Todo jump, Notification deep-link, Return-to-topic):
  // matches across topicKey / taskId / rootMessageId, waits for initial sync & layout, and never
  // discards the jump while older history still exists.
  useEffect(() => {
    if (
      !active ||
      !pendingScroll ||
      !canHandleTopicScroll(workspaceId, pendingScroll.workspaceId) ||
      !canHandleTopicTab(tabId, pendingScroll.tabId)
    )
      return;
    const matchedTopic = matchScrollTopic(topics, pendingScroll);
    const requestState = getScrollRequestState(pendingScroll, matchedTopic, attentionState);
    if (
      shouldDeferTopicJump(requestState, matchedTopic, () => {
        acknowledgeScroll(agentKey, pendingScroll.requestId);
        onMissingRequest();
      })
    )
      return;
    if (matchedTopic) {
      if (detailTopicKey !== matchedTopic.topicKey) {
        openDetail(matchedTopic.topicKey);
        return;
      }
      const layout = cardLayoutsRef.current.get(matchedTopic.topicKey);
      const scroll = scrollViewRef.current;
      if (!layout || !scroll) return;
      if (pendingScroll.highlight) {
        setHighlightedTopicKey(matchedTopic.topicKey);
      }
      if (pendingScroll.attention) {
        const key = topicAttentionKey(matchedTopic.topicKey, pendingScroll.attention);
        const row = attentionRowsRef.current.get(key);
        const viewport = viewportRef.current;
        if (row && viewport) {
          return revealMeasuredAttention({
            viewport,
            row,
            scroll,
            viewportBoundsRef,
            isCurrent: () =>
              attentionRowsRef.current.get(key) === row &&
              useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]
                ?.requestId === pendingScroll.requestId,
            onReveal: () => acknowledgeScroll(agentKey, pendingScroll.requestId),
          });
        }
        revealTopicTarget(matchedTopic, pendingScroll.attention, revealReply);
        if (revealedRequestRef.current === pendingScroll.requestId) return;
        revealedRequestRef.current = pendingScroll.requestId;
        scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
        // Only the exact row acknowledges the request.
        return;
      }
      scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: true });
      acknowledgeScroll(agentKey, pendingScroll.requestId);
      return;
    }

    if (!isTimelineSynced) return;

    const attemptKey = `scroll:${pendingScroll.requestId}`;
    const attempts = historyFetchAttemptsRef.current.get(attemptKey) ?? 0;
    if (hasOlder) {
      if (canFetchOlderForJump(isLoadingOlder, attempts)) {
        historyFetchAttemptsRef.current.set(attemptKey, attempts + 1);
        void loadOlder();
      }
      return;
    }

    if (canFinishUnmatchedJump(isLoadingOlder, requestState)) {
      acknowledgeScroll(agentKey, pendingScroll.requestId);
    }
  }, [
    acknowledgeScroll,
    active,
    agentKey,
    attentionLayoutVersion,
    attentionRowsRef,
    attentionState,
    cardLayoutsRef,
    detailTopicKey,
    hasOlder,
    isLoadingOlder,
    isTimelineSynced,
    layoutVersion,
    loadOlder,
    onMissingRequest,
    openDetail,
    pendingScroll,
    revealReply,
    scrollViewRef,
    setHighlightedTopicKey,
    tabId,
    topics,
    viewportBoundsRef,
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

async function submitLegacyDurableDecisionResult(input: {
  queryClient: ReturnType<typeof useQueryClient>;
  serverId: string;
  workspaceId: string;
  durableItem: WorkspaceDurableItem;
  decision: NonNullable<TopicDecisionSubmitInput["decision"]>;
  note?: string;
  disconnectedMessage: string;
  unconfirmedMessage: string;
}): Promise<TopicDecisionSubmitResult> {
  const onlineClient = getOnlineDurableItemsClient(input.serverId);
  if (!onlineClient) {
    return { outcome: "error", message: input.disconnectedMessage };
  }
  const legacyResult = await submitDurableItemDecision(
    {
      decideWorkspaceDurableItem: (request) =>
        onlineClient.decideWorkspaceDurableItem({
          ...request,
          ...(input.note !== undefined ? { note: input.note } : {}),
        }),
    },
    input.durableItem,
    input.decision,
  );
  await reconcileDurableItemDecision(
    input.queryClient,
    input.serverId,
    input.workspaceId,
    legacyResult.item,
  );
  if (legacyResult.outcome === "saved") return { outcome: "saved" };
  if (legacyResult.outcome === "evidenceStale") return { outcome: "evidenceStale" };
  if (legacyResult.outcome === "conflict") return { outcome: "conflict" };
  return { outcome: "error", message: input.unconfirmedMessage };
}

function mapTopicDurableDecideResponse(
  response: Awaited<ReturnType<typeof decideWorkspaceTopicOnHost>>,
  expectedRevision: number,
  conflictMessage: string,
  unconfirmedMessage: string,
): TopicDecisionSubmitResult {
  if (response.errorCode === "topic_decision_resume_required") {
    return { outcome: "resumeRequired", message: response.error ?? undefined };
  }
  // A recorded decision can carry a warning when a changed task prevented follow-up.
  if (response.entry) return { outcome: "saved", message: response.error ?? undefined };
  if (
    response.errorCode === "durable_item_evidence_stale" ||
    response.errorCode === "DURABLE_ITEM_STALE_EVIDENCE"
  ) {
    return { outcome: "evidenceStale", message: response.error ?? undefined };
  }
  if (response.accepted === false || response.error) {
    if (response.durableItem && response.durableItem.revision > expectedRevision) {
      return { outcome: "conflict", message: response.error ?? conflictMessage };
    }
    return { outcome: "error", message: response.error ?? unconfirmedMessage };
  }
  return { outcome: "saved" };
}

async function sendDurableTopicDecision(input: {
  queryClient: ReturnType<typeof useQueryClient>;
  serverId: string;
  scopeKey: string;
  request: DurableTopicDecisionRequest;
  conflictMessage: string;
  unconfirmedMessage: string;
}): Promise<TopicDecisionSubmitResult> {
  const { serverId, scopeKey, request, queryClient } = input;
  const { durableDecisionIntents, setDurableDecisionIntent } = useTopicStreamViewStore.getState();
  const previouslyConfirmed = durableDecisionIntents[scopeKey]?.status === "resumeRequired";
  setDurableDecisionIntent(scopeKey, { request, status: "sending" });
  let response;
  try {
    response = await decideWorkspaceTopicOnHost({ ...request, queryClient, serverId });
  } catch {
    setDurableDecisionIntent(scopeKey, {
      request,
      status: previouslyConfirmed ? "resumeRequired" : "unconfirmed",
    });
    return { outcome: "resumeRequired" };
  }
  const result = mapTopicDurableDecideResponse(
    response,
    request.expectedRevision,
    input.conflictMessage,
    input.unconfirmedMessage,
  );
  if (result.outcome === "resumeRequired") {
    setDurableDecisionIntent(scopeKey, { request, status: "resumeRequired" });
  } else {
    setDurableDecisionIntent(scopeKey, null);
    if (result.outcome === "saved") {
      const drafts = useTopicStreamViewStore.getState();
      const draftKey = buildDurableDecisionDraftKey(scopeKey, request.durableItemRequestId);
      if (drafts.decisionDraftByTopicKey[draftKey]?.trim() === (request.note ?? "")) {
        drafts.setDecisionDraft(draftKey, "");
      }
    }
  }
  return result;
}

function mapTopicBlockingDecideResponse(
  response: Awaited<ReturnType<typeof decideWorkspaceTopicOnHost>>,
  unconfirmedMessage: string,
): TopicDecisionSubmitResult {
  if (response.errorCode === "stale_blocking_question") {
    return {
      outcome: "staleBlockingQuestion",
      message: response.error ?? undefined,
      latestBlockingQuestionGeneration: response.task?.blockingQuestionGeneration,
      hasLatestTask: true,
    };
  }
  if (response.accepted === false || response.error) {
    return { outcome: "error", message: response.error ?? unconfirmedMessage };
  }
  return { outcome: "saved" };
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
  onClaimedDecisionIds,
  isTurnActive,
  isPaneFocused,
  bottomClearance = 0,
  onFocusCompactComposer,
  onErrorToast,
}: TopicStreamListProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const online = useHostRuntimeIsConnected(serverId);
  const imageReader = useMessageImageReader(client, serverId, workspaceId);
  const appVisible = useAppVisible();
  const paneActive = useRetainedPanelActive();
  const { tabId } = usePaneContext();
  const topOverlayInset = useStreamTopOverlayInset();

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
  // COMPAT(workspaceButlerV1): added in v0.18.0, remove gate after 2027-06-01.
  const supportsButlerV1 = useHostFeature(serverId, "workspaceButlerV1");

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
  const { result: durableResult, online: durableItemsOnline } = useWorkspaceDurableItems(
    serverId,
    workspaceId,
    isPaneFocused,
  );
  const durableItemsConfirmed = isDurableQueryConfirmed(durableResult);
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
        durableItems: durableResult.data,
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
      durableResult.data,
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
        [...disclosure.requiredReports.values()].some(
          ({ replyIds, sourceKey }) => replyIds.includes(itemId) || sourceKey === itemId,
        )
      ) {
        store.setHistoryExpanded(`${disclosureKey}:required-reports`, true);
      } else if (disclosure.reports.some((reply) => reply.id === itemId)) {
        store.setHistoryExpanded(
          `${disclosureKey}:${supportsTopicControl ? "required-reports" : "reports"}`,
          true,
        );
      } else if (disclosure.activity.some((reply) => reply.id === itemId)) {
        store.setHistoryExpanded(`${disclosureKey}:activity`, true);
      }
    },
    [agentKey, controlTopics, serverId, streamingConclusionId, supportsTopicControl, topicAliases],
  );

  const {
    archivedOnly,
    detailTopic,
    detailArchived,
    canArchiveDetail,
    visibleTopics,
    visibleItems,
    toggleArchivedOnly,
    toggleDetailArchive,
  } = useTopicOverviewState({
    overviewScope,
    topicAliases,
    serverId,
    workspaceId,
    agentKey,
    detailTopicKey,
    supportsButlerV1,
    unreadOnly,
    topics: projection.topics,
    pendingAttention,
  });
  const detailUiKey = localTopicKey(detailTopic, topicAliases);
  useRebindTopicReply(agentKey, detailTopic, detailUiKey, supportsTopicControl);
  useReportClaimedDecisions({
    supportsButlerV1,
    durableItemsOnline,
    durableItemsConfirmed,
    paneActive,
    pendingAttention,
    visibleTopics: detailTopic ? [detailTopic] : visibleTopics,
    writeGuardFor,
    onClaimedDecisionIds,
  });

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
  const [flushingTopicKey, setFlushingTopicKey] = useState<string | null>(null);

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

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement } = event.nativeEvent;
    const height = layoutMeasurement.height;
    const next: TopicViewportBounds = {
      scrollY: contentOffset.y,
      height: height > 0 ? height : viewportBoundsRef.current.height,
      measured: height > 0 || viewportBoundsRef.current.measured,
    };
    viewportBoundsRef.current = next;
    setViewportBounds(next);
  }, []);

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

  const isPaneActive = paneActive && isPaneFocused && appVisible;
  const attentionState = useTopicAttentionState({
    pendingAttention,
    control: controlObservation,
    supportsTopicControl,
    durableItemsOnline,
    durableResult,
    tasksQuery,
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
    active: isPaneActive,
    topics: projection.topics,
    detailTopicKey: detailCanonicalKey(detailTopic),
    openDetail,
    isTimelineSynced,
    hasOlder,
    isLoadingOlder,
    loadOlder,
    cardLayoutsRef,
    layoutVersion,
    attentionRowsRef,
    attentionLayoutVersion,
    revealReply,
    viewportRef: attentionViewportRef,
    viewportBoundsRef,
    scrollViewRef,
    setHighlightedTopicKey,
    attentionState,
    onMissingRequest: notifyMissingRequest,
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

  const handleFlushTopicInbox = useCallback(
    (topic: TopicUnit) => {
      const taskId = resolveFlushableTaskId(topic);
      if (!writeGuardFor(topic)() || !client || !taskId || flushingTopicKey) return;
      setFlushingTopicKey(topic.topicKey);
      void client
        .flushAgentInbox(mainAgentId, { taskId })
        .catch((err) => {
          onErrorToast?.(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          setFlushingTopicKey(null);
        });
    },
    [client, flushingTopicKey, mainAgentId, onErrorToast, writeGuardFor],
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
        return await submitActiveTopicReply({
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

  const handleActivateCompactDecision = useCallback(
    (topic: TopicUnit, question: string, blockingQuestionGeneration?: string) => {
      if (!writeGuardFor(topic)()) return;
      setActiveReplyTopic(agentKey, {
        topicKey: topic.topicKey,
        taskId: topic.taskId,
        rootMessageId: topic.rootMessageId,
        leadAgentId: topic.leadAgentId,
        leadTitle: topic.leadTitle,
        promptPreview: topic.rootPrompt.text.slice(0, 120),
        routeMode: "auto",
        decisionContext: {
          kind: "task_blocking_question",
          taskId: topic.taskId,
          question,
          blockingQuestionGeneration,
        },
      });
      onFocusCompactComposer?.();
    },
    [agentKey, onFocusCompactComposer, setActiveReplyTopic, writeGuardFor],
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

  const { refetch: refetchDurableItems } = durableResult;
  const handleRefreshDurableItems = useCallback(() => {
    void refetchDurableItems?.();
  }, [refetchDurableItems]);

  const sendDurableDecision = useCallback(
    (scopeKey: string, request: DurableTopicDecisionRequest) =>
      sendDurableTopicDecision({
        queryClient,
        serverId,
        scopeKey,
        request,
        conflictMessage: t("topicWorkbench.durableItems.conflict"),
        unconfirmedMessage: t("topicWorkbench.durableItems.unconfirmed"),
      }),
    [queryClient, serverId, t],
  );

  const handleResumeTopicDecision = useCallback(
    (topicKey: string) => {
      if (!writeGuardFor({ topicKey })()) return;
      const scopeKey = buildDurableDecisionKey(serverId, workspaceId, agentKey, topicKey);
      const intent = useTopicStreamViewStore.getState().durableDecisionIntents[scopeKey];
      if (!supportsButlerV1 || !intent || intent.status === "sending") return;
      void sendDurableDecision(scopeKey, intent.request).then((result) => {
        if (result.outcome !== "resumeRequired" && result.message) onErrorToast?.(result.message);
        return undefined;
      });
    },
    [
      agentKey,
      onErrorToast,
      sendDurableDecision,
      serverId,
      supportsButlerV1,
      workspaceId,
      writeGuardFor,
    ],
  );

  const handleSubmitTopicDecision = useCallback(
    async (input: TopicDecisionSubmitInput): Promise<TopicDecisionSubmitResult> => {
      if (!writeGuardFor(input.topic)()) {
        return { outcome: "error", message: t("topicWorkbench.control.targetChanged") };
      }
      const unconfirmedMessage = t("topicWorkbench.durableItems.unconfirmed");
      if (input.resolutionKind === "durable_item" && input.durableItem && input.decision) {
        if (
          !supportsButlerV1 ||
          !canDecideDurableItemInTopic(input.durableItem, input.topic.taskId)
        ) {
          return submitLegacyDurableDecisionResult({
            queryClient,
            serverId,
            workspaceId,
            durableItem: input.durableItem,
            decision: input.decision,
            note: input.note,
            disconnectedMessage: t("workspace.terminal.hostDisconnected"),
            unconfirmedMessage,
          });
        }
        const scopeKey = buildDurableDecisionKey(
          serverId,
          workspaceId,
          agentKey,
          input.topic.topicKey,
        );
        if (useTopicStreamViewStore.getState().durableDecisionIntents[scopeKey]) {
          return { outcome: "resumeRequired" };
        }
        const result = await sendDurableDecision(scopeKey, {
          workspaceId,
          mainAgentId,
          topicKey: input.topic.topicKey,
          taskId: input.topic.taskId,
          rootMessageId: input.topic.rootMessageId,
          clientMessageId: input.clientMessageId,
          resolutionKind: "durable_item",
          durableItemRequestId: input.durableItem.requestId,
          expectedRevision: input.durableItem.revision,
          decision: input.decision,
          note: input.note,
        });
        if (result.outcome === "saved" && result.message) onErrorToast?.(result.message);
        return result;
      }

      if (!supportsButlerV1) {
        return {
          outcome: "error",
          message: t("topicWorkbench.topicStream.decisionLegacyHostNotice"),
        };
      }

      const response = await decideWorkspaceTopicOnHost({
        queryClient,
        serverId,
        workspaceId,
        mainAgentId,
        topicKey: input.topic.topicKey,
        taskId: input.topic.taskId,
        rootMessageId: input.topic.rootMessageId,
        clientMessageId: input.clientMessageId,
        resolutionKind: "task_blocking_question",
        expectedBlockingQuestionGeneration: input.expectedBlockingQuestionGeneration,
        note: input.note,
      });
      return mapTopicBlockingDecideResponse(response, unconfirmedMessage);
    },
    [
      agentKey,
      mainAgentId,
      onErrorToast,
      queryClient,
      sendDurableDecision,
      serverId,
      supportsButlerV1,
      t,
      workspaceId,
      writeGuardFor,
    ],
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
    const store = useTopicStreamViewStore.getState();
    const pending = store.pendingScrollTopicByAgentKey[agentKey];
    if (
      pending &&
      detailTopic &&
      canHandleTopicScroll(workspaceId, pending.workspaceId) &&
      (!pending.tabId || pending.tabId === tabId) &&
      topicMatchesScrollTarget(detailTopic, pending)
    ) {
      store.acknowledgeScrollToTopic(agentKey, pending.requestId);
    }
    const reply = store.activeReplyTopicByAgentKey[agentKey];
    if (reply && detailTopic && topicMatchesScrollTarget(detailTopic, reply)) {
      // The compact composer keeps its scoped draft, but the overview sends to Main.
      store.setActiveReplyTopic(agentKey, null);
    }
    openDetail(undefined);
  }, [agentKey, detailTopic, openDetail, tabId, workspaceId]);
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
            isFlushingInbox={flushingTopicKey === detailTopic.topicKey}
            supportsButlerV1={supportsButlerV1}
            durableItemsOnline={durableItemsOnline}
            durableItemsConfirmed={durableItemsConfirmed}
            onRefreshDurableItems={handleRefreshDurableItems}
            onOpenTimeline={timelineJumpStore ? handleOpenTimeline : undefined}
            onJumpToPeerTopic={handleJumpToPeerTopic}
            onJumpToTopic={handleJumpToRedirectTarget}
            onSubmitTopicDecision={handleSubmitTopicDecision}
            onResumeTopicDecision={handleResumeTopicDecision}
            onActivateCompactDecision={handleActivateCompactDecision}
            readEpoch={projection.watermark.epoch}
            onAutoMarkRead={handleAutoMarkRead}
            onMarkTopicMode={handleMarkTopicMode}
            onFlushTopicInbox={handleFlushTopicInbox}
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
      style={[styles.root, inlineUnistylesStyle({ paddingTop: topOverlayInset })]}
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
          <View style={styles.detailHeader}>
            <Button
              variant="ghost"
              size="sm"
              style={styles.detailButton}
              onPress={handleCloseDetail}
              testID="topic-detail-back"
            >
              ‹ {t("topicWorkbench.topicStream.modeTopics")}
            </Button>
            {canArchiveDetail ? (
              <Button
                variant="secondary"
                size="sm"
                style={styles.detailButton}
                onPress={handleArchiveDetail}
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
          <View
            ref={attentionViewportRef}
            collapsable={false}
            style={styles.scroll}
            onLayout={handleViewportLayout}
          >
            <ScrollView
              key={detailUiKey}
              ref={scrollViewRef}
              style={styles.scroll}
              contentContainerStyle={[
                styles.contentContainer,
                bottomClearance > 0 &&
                  inlineUnistylesStyle({ paddingBottom: bottomClearance + 24 }),
              ]}
              keyboardShouldPersistTaps="handled"
              onScroll={handleScroll}
              scrollEventThrottle={120}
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
          </View>
        </>
      ) : null}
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

function isDurableQueryConfirmed(result: ReturnType<typeof useWorkspaceDurableItems>["result"]) {
  return result.isSuccess === undefined || (result.isSuccess && result.fetchStatus === "idle");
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
  serverId,
  workspaceId,
  agentKey,
  detailTopicKey,
  supportsButlerV1,
  unreadOnly,
  topics,
  pendingAttention,
}: {
  overviewScope: string;
  topicAliases: ReadonlyMap<string, string>;
  serverId: string;
  workspaceId: string;
  agentKey: string;
  detailTopicKey: string | undefined;
  supportsButlerV1: boolean;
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
  const durableDecisionIntents = useTopicStreamViewStore((state) => state.durableDecisionIntents);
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
          hasUnconfirmedDecision: Boolean(
            supportsButlerV1 &&
            durableDecisionIntents[
              buildDurableDecisionKey(serverId, workspaceId, agentKey, item.topic.topicKey)
            ],
          ),
        }),
      ),
    [
      agentKey,
      isArchived,
      archivedOnly,
      durableDecisionIntents,
      overviewItems,
      serverId,
      supportsButlerV1,
      unreadOnly,
      workspaceId,
    ],
  );
  useEffect(() => {
    const reopened = overviewItems
      .filter(({ topic, urgent }) => urgent && isArchived(topic.topicKey))
      .flatMap(({ topic }) => archiveKeys(topic.topicKey));
    if (reopened.length) setTopicArchived(overviewScope, reopened, false);
  }, [archiveKeys, isArchived, overviewItems, overviewScope, setTopicArchived]);

  const visibleTopics = useMemo(() => visibleItems.map(({ topic }) => topic), [visibleItems]);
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
    visibleTopics,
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

function useReportClaimedDecisions({
  supportsButlerV1,
  durableItemsOnline,
  durableItemsConfirmed,
  paneActive,
  pendingAttention,
  visibleTopics,
  writeGuardFor,
  onClaimedDecisionIds,
}: {
  supportsButlerV1: boolean;
  durableItemsOnline: boolean;
  durableItemsConfirmed: boolean;
  paneActive: boolean;
  pendingAttention: readonly PendingTopicAttention[];
  visibleTopics: readonly TopicUnit[];
  writeGuardFor: (topic: TopicUnit) => () => boolean;
  onClaimedDecisionIds?: (ids: readonly string[]) => void;
}) {
  const claimedDecisionIds = useMemo(() => {
    if (!supportsButlerV1 || !durableItemsOnline || !durableItemsConfirmed || !paneActive)
      return [];
    const visibleKeys = new Set(visibleTopics.map(({ topicKey }) => topicKey));
    return pendingAttention.flatMap(({ topic, target }) =>
      target.kind === "durable_item" && visibleKeys.has(topic.topicKey) && writeGuardFor(topic)()
        ? [target.requestId]
        : [],
    );
  }, [
    durableItemsConfirmed,
    durableItemsOnline,
    paneActive,
    pendingAttention,
    supportsButlerV1,
    visibleTopics,
    writeGuardFor,
  ]);
  useEffect(() => {
    onClaimedDecisionIds?.(claimedDecisionIds);
  }, [claimedDecisionIds, onClaimedDecisionIds]);
  useEffect(() => () => onClaimedDecisionIds?.([]), [onClaimedDecisionIds]);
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
  const { topic, target, kind, label } = item;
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
      {t(
        kind === "permission"
          ? "topicWorkbench.directory.permissionTag"
          : "topicWorkbench.topicStream.decisionNeedsInputBadge",
      )}{" "}
      · {label}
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
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  scroll: {
    flex: 1,
  },
  contentContainer: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    gap: theme.spacing[3],
  },
  detailHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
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

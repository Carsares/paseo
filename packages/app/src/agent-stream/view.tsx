import { PermissionRequestCard } from "./permission-request-card";
import { NativeReadingEpochContext } from "@/agent-stream/native-reading-position";
import { getAssistantQuoteTopic } from "@/assistant-selection-copy/composer-quote";
import { ChatFind, ChatFindExpansion } from "@/agent-stream/chat-find";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { shallow, useShallow } from "zustand/shallow";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { View, Text, Pressable, Platform, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { ChevronDown } from "lucide-react-native";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { AllowSubagentForkContext } from "@/components/assistant-fork-menu";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import {
  AssistantMessage,
  SpeakMessage,
  UserMessage,
  Notification,
  ToolCall,
  TodoListCard,
  CompactionMarker,
  MessageOuterSpacingProvider,
  type InlinePathTarget,
} from "@/components/message";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import type { PendingMessageSubmission } from "@/composer/submission/model";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import {
  selectAgentTurnPresentation,
  selectAgentUnsettledTurn,
  useSessionStore,
} from "@/stores/session-store";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { resolveContentMaxWidth, useSettings, type ChatDisplay } from "@/hooks/use-settings";
import type { ToastApi } from "@/components/toast-host";
import { returnToTimelineTail } from "./timeline-tail-navigation";
import { createUnreadTimelineReplies } from "./timeline-navigation-state";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  ToolCallExpansionContext,
  useAgentToolCallExpansion,
  useExpandedToolCallGroups,
} from "@/tool-calls/expansion-context";
import {
  UserMessageExpansionContext,
  useAgentUserMessageExpansion,
} from "@/components/user-message/expansion-context";
import {
  AssistantMessageExpansionContext,
  useAgentAssistantMessageExpansion,
} from "@/components/assistant-message-expansion/expansion-context";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { createStreamPresentation } from "./presentation";
import { OverviewToolCallGroupView } from "@/tool-calls/detail-level/overview/view";
import { IndentRail } from "@/components/indent-rail";
import { isTimelineConclusionPreview } from "./turn-collapse/model";
import { TurnSummaryLine } from "./turn-collapse/summary-line";
import {
  createScopedZenTurnObserver,
  createZenBoundaryStorage,
  createZenTurnObserver,
  getResultVisibilitySummary,
} from "./result-visibility/model";
import {
  findLatestAgentSourceGroupId,
  getAgentMessage,
  getAgentSourcePresentation,
  isSubagentReportStreamItem,
} from "./agent-interactions";
import { isTurnBoundary, isTurnTrigger } from "./turn-membership";
import { UnreadAgentSourceContext } from "./source-header";
import { AgentSourceMessageRow } from "./source-message-row";
import {
  type AgentStreamRenderModel,
  buildAgentStreamRenderModel,
  withVisibleStreamHistory,
} from "./model";
import { MainHistoryFoldControl } from "./history-fold/control";
import { keepsMainTimelineDetailVisible } from "./history-fold/model";
import { useMainHistoryFold } from "./history-fold/use-history-fold";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import type {
  StreamMessageScrollCompletion,
  StreamSegmentRenderers,
  StreamViewportHandle,
} from "./strategy";
import { renderStreamRow, type RenderStreamItem } from "./stream-row";
import { type NearBottom, useIsNearBottom, useNearBottom } from "./near-bottom";
import { InlinePromptDirectory } from "@/agent-stream/chat-outline/prompt-directory";
import { ActivePromptBar } from "@/agent-stream/chat-outline/active-prompt-bar";
import { ChatOutlineRail } from "@/agent-stream/chat-outline/rail";
import {
  shouldTrackChatOutline,
  useChatOutline,
} from "@/agent-stream/chat-outline/use-chat-outline";
import {
  CHAT_COLUMN_RAIL_DATASET,
  useChatOutlineRail,
  useRegisterChatColumnLeftInset,
} from "@/chat-rail";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump, planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import {
  useOptionalTopicMessageJumpStore,
  usePendingTopicMessageJump,
} from "@/agent-stream/topic-message-jump-store";
import {
  CompletedTurnFooterRow,
  TurnFooter,
  TURN_FOOTER_BOTTOM_SPACING,
  type AssistantTurnForkHandler,
  type InFlightTurnForkHandler,
  type TurnContentStrategy,
} from "./turn-footer";
import { resolveBottomOverlayTailInset } from "./bottom-overlay-inset";
import { layoutStream, type StreamLayoutItem } from "./layout";
import {
  type BottomAnchorLocalRequest,
  type BottomAnchorRouteRequest,
} from "./bottom-anchor-controller";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import {
  AssistantSelectionCopySurface,
  type SelectionSubagentSpawnContext,
} from "@/assistant-selection-copy/surface";
import { AssistantFileLinkResolverProvider, createInlinePathOpener } from "@/assistant-file-links";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import {
  createWorkspaceFileTabTarget,
  type WorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useAppActivelyFocused } from "@/hooks/use-app-visible";
import { getIsAppActivelyFocused, subscribeAppActiveFocus } from "@/utils/app-visibility";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useForkAgent } from "@/hooks/use-fork-agent";
import { useOptionalPaneContext } from "@/panels/pane-context";
import { isWeb } from "@/constants/platform";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useStreamHistoryWindow } from "./use-stream-history-window";
import { resolveSelectionForkBoundary, resolveSubagentSpawnTarget } from "./turn-boundary";
import { PluginTimelineItemView, useInstalledTimelineTransform } from "@/plugins/timeline";
import { TimelineSubagentPrompt } from "./timeline-subagent-action";
import { resolveTimelineSubagentAction, useTimelineSubagentIndex } from "./timeline-subagents";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import {
  HighlightedSubagentReportContext,
  SubagentReportDockedRail,
  SubagentReportDrawer,
  buildHighlightTargetForReport,
  buildSubagentReportScopeKey,
  resolveSubagentReportContentGutters,
  resolveVisibleReportIds,
  useIsSubagentReportHighlighted,
  useMeasuredPanelWidth,
  useSubagentReportsController,
  type SubagentReportEntry,
  type SubagentReportJumpLanding,
} from "./subagent-reports";
import {
  extractSubagentReportCorrelationId,
  planUnloadedTimelineSubagentReportJump,
} from "./subagent-reports/model";
import { registerPendingTopicReportHighlight } from "./subagent-reports/use-subagent-reports-controller";

function useTimelineCoverage(serverId: string, agentId: string) {
  const coverage = useSessionStore((state) =>
    state.sessions[serverId]?.agentTimelineCursor.get(agentId),
  );
  return { coverage, epoch: coverage?.epoch ?? null };
}

const zenBoundaryStorage = createZenBoundaryStorage(AsyncStorage);

function subscribeZenTurnBoundaries(
  scope: { serverId: string; agentId: string; timelineEpoch: string | null },
  observer: ReturnType<typeof createScopedZenTurnObserver>,
) {
  const { serverId, agentId, timelineEpoch } = scope;
  return useSessionStore.subscribe(
    (state) => {
      const session = state.sessions[serverId];
      if (!session || session.agentTimelineCursor.get(agentId)?.epoch !== timelineEpoch)
        return null;
      return {
        sourceTail: session.agentStreamTail.get(agentId) ?? EMPTY_STREAM_HEAD,
        sourceHead: session.agentStreamHead.get(agentId) ?? EMPTY_STREAM_HEAD,
        detached: session.agentTimelineHasNewer.get(agentId) === true,
        startedAt: selectAgentUnsettledTurn(session, agentId)?.startedAt ?? null,
      };
    },
    (snapshot) => {
      if (!snapshot) return;
      observer.observe({
        // A detached history page and the live head do not form adjacent rows.
        sourceTail: snapshot.detached ? EMPTY_STREAM_HEAD : snapshot.sourceTail,
        sourceHead: snapshot.sourceHead,
        isTurnActive: snapshot.startedAt !== null,
        activeTurnStartedAt: snapshot.startedAt,
      });
    },
    { equalityFn: shallow, fireImmediately: true },
  );
}

function renderLiveAuxiliaryNode(input: {
  pendingPermissions: ReactNode;
  turnFooter: ReactNode;
  bottomOverlayInset: number;
}): ReactNode {
  if (!input.pendingPermissions && !input.turnFooter && input.bottomOverlayInset === 0) {
    return null;
  }
  return (
    <>
      {input.turnFooter}
      {input.pendingPermissions ? (
        <View style={stylesheet.contentWrapper}>
          <View style={stylesheet.listHeaderContent}>{input.pendingPermissions}</View>
        </View>
      ) : null}
      {input.bottomOverlayInset > 0 ? (
        <BottomOverlayInset height={input.bottomOverlayInset} />
      ) : null}
    </>
  );
}

function BottomOverlayInset({ height }: { height: number }) {
  const style = useMemo(() => ({ height }), [height]);
  return <View style={style} />;
}

export function renderPendingPermissionsNode(input: {
  pendingPermissions: readonly PendingPermission[];
  client: DaemonClient | null;
}): ReactNode {
  if (input.pendingPermissions.length === 0) {
    return null;
  }
  return (
    <View style={stylesheet.permissionsContainer}>
      {input.pendingPermissions.map((permission) => (
        <PermissionRequestCard key={permission.key} permission={permission} client={input.client} />
      ))}
    </View>
  );
}

/**
 * Where a row sits in an opened turn: its summary line's row, a row inside the turn, or the
 * turn's last row. The rail runs through the gaps between them so the turn reads as one block.
 */
type TurnIndent = "none" | "openedHost" | "nested" | "lastNested";

function renderStreamItemWithTurnFooter(input: {
  content: ReactNode;
  layoutItem: StreamLayoutItem;
  turnIndent: TurnIndent;
  strategy: TurnContentStrategy;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
}): ReactNode {
  if (!input.content) {
    return null;
  }

  const footerHost = input.layoutItem.completedFooter;
  const footer = footerHost ? (
    <CompletedTurnFooterRow
      strategy={input.strategy}
      items={footerHost.items}
      timing={footerHost.timing}
      startIndex={footerHost.startIndex}
      turnMetrics={footerHost.turnMetrics}
      supportsTimelineCursor={input.supportsTimelineCursor}
      onForkAssistantTurn={input.onForkAssistantTurn}
    />
  ) : null;
  const content = (
    <StreamItemWrapper gapBelow={input.layoutItem.gapBelow} turnIndent={input.turnIndent}>
      {input.content}
    </StreamItemWrapper>
  );

  if (input.layoutItem.frameOrder === "footer-then-content") {
    return (
      <>
        {footer}
        {content}
      </>
    );
  }

  return (
    <>
      {content}
      {footer}
    </>
  );
}

function renderListEmptyComponent(input: {
  renderModel: AgentStreamRenderModel;
  emptyStateStyle: StyleProp<ViewStyle>;
  emptyText: string;
}): ReactNode {
  if (
    input.renderModel.boundary.hasVirtualizedHistory ||
    input.renderModel.boundary.hasMountedHistory ||
    input.renderModel.boundary.hasLiveHead ||
    input.renderModel.auxiliary.pendingPermissions ||
    input.renderModel.auxiliary.turnFooter
  ) {
    return null;
  }

  return (
    <View style={input.emptyStateStyle}>
      <Text style={stylesheet.emptyStateText}>{input.emptyText}</Text>
    </View>
  );
}

export interface AgentStreamViewHandle {
  scrollToBottom(reason?: BottomAnchorLocalRequest["reason"]): void;
  prepareForViewportChange(): void;
}

type StreamPresentationResult = ReturnType<ReturnType<typeof createStreamPresentation>>;

function findLoadedTopicJumpItem(
  presentation: StreamPresentationResult,
  jump: NonNullable<ReturnType<typeof usePendingTopicMessageJump>>,
  canOpenTimelineTopic: boolean | undefined,
): StreamItem | undefined {
  const find = (matches: (item: StreamItem) => boolean) =>
    presentation.sourceTail.find(matches) ??
    presentation.sourceHead.find(matches) ??
    presentation.tail.find(matches) ??
    presentation.head.find(matches);
  return (
    (jump.itemId !== null ? find((item) => item.id === jump.itemId) : undefined) ??
    (jump.epoch !== null && jump.seq !== null
      ? find(
          (item) =>
            item.timelineCursor?.epoch === jump.epoch && item.timelineCursor?.seq === jump.seq,
        )
      : undefined) ??
    (jump.messageId !== null
      ? (find((item) => getStreamItemMessageId(item) === jump.messageId) ??
        (canOpenTimelineTopic
          ? find((item) => matchesMainMessageReference(item, jump.messageId))
          : undefined))
      : undefined)
  );
}

function matchesMainMessageReference(item: StreamItem, messageId: string | null): boolean {
  if (messageId === null) return false;
  if (item.kind === "assistant_message") return item.messageId === messageId;
  if (item.kind !== "user_message") return false;
  return item.messageId === messageId || item.clientMessageId === messageId;
}

function resolveLoadedTopicJumpRowId(
  loadedItem: StreamItem,
  presentation: StreamPresentationResult,
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void,
): string {
  const displayedRows = [...presentation.tail, ...presentation.head];
  const exactRow = displayedRows.find((row) => row.id === loadedItem.id);
  if (exactRow && !presentation.groupsByHostId.get(exactRow.id)) {
    return getStreamItemMessageId(exactRow);
  }
  for (const row of displayedRows) {
    const group = presentation.groupsByHostId.get(row.id);
    if (!group?.run.calls.some((call) => call.id === loadedItem.id)) continue;
    setToolCallGroupExpanded(group.run.id, true);
    return getStreamItemMessageId(row);
  }
  const replacementRowId = presentation.readingRowReplacements.getExplicit(loadedItem.id);
  if (replacementRowId) {
    const replacementRow = displayedRows.find((row) => row.id === replacementRowId);
    if (replacementRow) {
      const group = presentation.groupsByHostId.get(replacementRow.id);
      if (group) setToolCallGroupExpanded(group.run.id, true);
      return getStreamItemMessageId(replacementRow);
    }
  }
  return getStreamItemMessageId(loadedItem);
}

async function runTopicJumpTimelineFetch(input: {
  resolvedServerId: string;
  agentId: string;
  epoch: string;
  seq: number;
  requestId: number;
  isCurrentRequest: () => boolean;
  inFlightRef: React.MutableRefObject<number | null>;
  settledRef: React.MutableRefObject<number | null>;
  onSettledSuccess: () => void;
  onError: () => void;
}): Promise<void> {
  const {
    resolvedServerId,
    agentId,
    epoch,
    seq,
    requestId,
    isCurrentRequest,
    inFlightRef,
    settledRef,
    onSettledSuccess,
    onError,
  } = input;
  inFlightRef.current = requestId;
  try {
    await getHostRuntimeStore().fetchAgentTimeline(
      resolvedServerId,
      agentId,
      planTimelinePromptJump({ epoch, seq }),
      { canApply: isCurrentRequest },
    );
    if (inFlightRef.current === requestId) inFlightRef.current = null;
    if (!isCurrentRequest()) return;
    settledRef.current = requestId;
    onSettledSuccess();
  } catch {
    if (inFlightRef.current === requestId) inFlightRef.current = null;
    if (!isCurrentRequest()) return;
    settledRef.current = requestId;
    onError();
  }
}

function useTopicMessageJumpEffect(input: {
  isActive: boolean;
  canOpenTimelineTopic: boolean | undefined;
  resolvedServerId: string;
  agentId: string;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollToBottom: () => void;
  scrollToMessage: (messageId: string, completion: StreamMessageScrollCompletion) => boolean;
  handleTimelineHistoryLoadError: () => void;
}): void {
  const {
    isActive,
    canOpenTimelineTopic,
    resolvedServerId,
    agentId,
    presentation,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollToBottom,
    scrollToMessage,
    handleTimelineHistoryLoadError,
  } = input;
  const topicMessageJumpStore = useOptionalTopicMessageJumpStore();
  const pendingTopicMessageJump = usePendingTopicMessageJump(resolvedServerId, agentId, "timeline");
  const inFlightJumpRequestIdRef = useRef<number | null>(null);
  const settledJumpRequestIdRef = useRef<number | null>(null);
  const [jumpFetchTick, setJumpFetchTick] = useState(0);
  const scrollAbort = useRef<AbortController | null>(null);
  const activeJumpId = pendingTopicMessageJump?.requestId;
  useEffect(
    () => () => {
      const request = scrollAbort.current;
      scrollAbort.current = null;
      request?.abort();
    },
    [isActive, activeJumpId],
  );

  useEffect(() => {
    if (!pendingTopicMessageJump || !isActive) return;
    const { requestId, itemId, messageId, epoch, seq } = pendingTopicMessageJump;

    if (!itemId && !messageId && seq === null) {
      scrollToBottom();
      topicMessageJumpStore?.acknowledgeJump(requestId);
      return;
    }

    const loadedItem = findLoadedTopicJumpItem(
      presentation,
      pendingTopicMessageJump,
      canOpenTimelineTopic,
    );
    if (loadedItem) {
      if (scrollAbort.current) return;
      const loadedMessageId = getStreamItemMessageId(loadedItem);
      if (
        presentation.turns.hostIdByFoldedMessageId.has(loadedMessageId) &&
        revealLoadedMessage(loadedMessageId)
      )
        return;

      const scrollRowMessageId = resolveLoadedTopicJumpRowId(
        loadedItem,
        presentation,
        setToolCallGroupExpanded,
      );
      if (!mountedMessageIds.has(scrollRowMessageId) && revealLoadedMessage(scrollRowMessageId)) {
        return;
      }
      const request = new AbortController();
      scrollAbort.current = request;
      let retryFrame: number | undefined;
      let attempts = 0;
      const onSettled = (landed: boolean) => {
        if (request.signal.aborted || topicMessageJumpStore?.getIntent()?.requestId !== requestId)
          return;
        if (landed) topicMessageJumpStore.acknowledgeJump(requestId);
        else topicMessageJumpStore.discardJump(requestId);
      };
      function startScroll() {
        if (request.signal.aborted) return;
        if (scrollToMessage(scrollRowMessageId, { signal: request.signal, onSettled })) return;
        if (++attempts < 24) retryFrame = requestAnimationFrame(startScroll);
        else {
          handleTimelineHistoryLoadError();
          onSettled(false);
        }
      }
      request.signal.addEventListener(
        "abort",
        () => {
          if (retryFrame !== undefined) cancelAnimationFrame(retryFrame);
        },
        { once: true },
      );
      startScroll();
      return;
    }

    if (!epoch || seq === null || settledJumpRequestIdRef.current === requestId) {
      handleTimelineHistoryLoadError();
      topicMessageJumpStore?.discardJump(requestId);
      return;
    }

    if (inFlightJumpRequestIdRef.current !== requestId) {
      const isCurrentRequest = () => topicMessageJumpStore?.getIntent()?.requestId === requestId;
      void runTopicJumpTimelineFetch({
        resolvedServerId,
        agentId,
        epoch,
        seq,
        requestId,
        isCurrentRequest,
        inFlightRef: inFlightJumpRequestIdRef,
        settledRef: settledJumpRequestIdRef,
        onSettledSuccess: () => setJumpFetchTick((v) => v + 1),
        onError: () => {
          handleTimelineHistoryLoadError();
          topicMessageJumpStore?.discardJump(requestId);
        },
      });
    }
  }, [
    agentId,
    canOpenTimelineTopic,
    handleTimelineHistoryLoadError,
    isActive,
    jumpFetchTick,
    mountedMessageIds,
    pendingTopicMessageJump,
    presentation,
    resolvedServerId,
    revealLoadedMessage,
    scrollToBottom,
    scrollToMessage,
    setToolCallGroupExpanded,
    topicMessageJumpStore,
  ]);
}

export interface AgentStreamViewProps {
  agentId: string;
  serverId?: string;
  context: AgentScreenAgent;
  streamItems: StreamItem[];
  streamHead?: StreamItem[];
  pendingPermissions: Map<string, PendingPermission>;
  pendingMessageSubmissions?: readonly PendingMessageSubmission[];
  turnPresentation: TurnPresentation;
  routeBottomAnchorRequest?: BottomAnchorRouteRequest | null;
  isAuthoritativeHistoryReady?: boolean;
  isInitialHistoryLoading?: boolean;
  revealInitialHistory?: boolean;
  /** Tail space required by a transparent overlay rendered at the bottom edge. */
  bottomOverlayTailClearance?: number;
  /** Bottom offset required for controls floating above that overlay. */
  bottomOverlayControlClearance?: number;
  toast?: ToastApi | null;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  readOnly?: boolean;
  canSubmitSelection?: (agentId: string, workspaceId: string) => boolean;
  /** Detail panes opt into the complete interaction transcript. */
  showAgentInteractions?: boolean;
  /** Main Control hides raw subagent report rows from the stream while preserving the directory. */
  hideSubagentReportsInStream?: boolean;
  /** Main Control renders completed assistant conclusions in full instead of clipping behind ConclusionPreview. */
  expandConclusionsByDefault?: boolean;
  canOpenTimelineTopic?: boolean;
  timelineSubagentAnchors?: Parameters<typeof useTimelineSubagentIndex>[0]["anchors"];
  timelineSubagentTasks?: Parameters<typeof useTimelineSubagentIndex>[0]["tasks"];
  /** Enabled only for the current workspace's Main Session (both topic and legacy non-topic). */
  subagentReportsConfig?: {
    workspaceId: string;
    workspaceHasTopic: boolean;
    isPaneFocused: boolean;
  };
  historyPagination?: {
    hasOlder: boolean;
    isLoadingOlder: boolean;
    progressKey: string | null;
    onLoadOlder: () => boolean | Promise<boolean>;
  };
}

const AGENT_CAPABILITY_FLAG_KEYS: (keyof AgentCapabilityFlags)[] = [
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
  "supportsRewindConversation",
  "supportsRewindFiles",
  "supportsRewindBoth",
];

const EMPTY_STREAM_HEAD: StreamItem[] = [];

function useRetainedValue<T>(value: T, active: boolean, scope: object): T {
  const retainedRef = useRef({ scope, value });
  if (active || retainedRef.current.scope !== scope) {
    retainedRef.current = { scope, value };
  }
  return retainedRef.current.value;
}
const EMPTY_PENDING_MESSAGE_SUBMISSIONS: readonly PendingMessageSubmission[] = [];
const GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT = 200;

function resolveBottomOverlayControlOffset(clearance: number | undefined): number {
  return Math.max(16, clearance ?? 0);
}

// Keep entry/exit animations off on Android due to RN dispatchDraw crashes
// tracked in react-native-reanimated#8422.
const shouldDisableEntryExitAnimations = Platform.OS === "android";
const scrollIndicatorFadeIn = shouldDisableEntryExitAnimations ? undefined : FadeIn.duration(200);
const scrollIndicatorFadeOut = shouldDisableEntryExitAnimations ? undefined : FadeOut.duration(200);

function ScrollToBottomButton({
  nearBottom,
  isTimelineDetached,
  bottomOffset,
  onPress,
  client,
  serverId,
  agentId,
  timelineEpoch,
  isActive,
}: {
  nearBottom: NearBottom;
  isTimelineDetached: boolean;
  bottomOffset: number;
  onPress: () => void;
  client: DaemonClient | null;
  serverId: string;
  agentId: string;
  timelineEpoch: string | null;
  isActive: boolean;
}) {
  const { t } = useTranslation();
  const isNearBottom = useIsNearBottom(nearBottom);
  const [unreadCount, setUnreadCount] = useState(0);
  const [replies] = useState(createUnreadTimelineReplies);
  const isReadingHistory = useStableEvent(() => isTimelineDetached || !nearBottom.get());
  useLayoutEffect(() => {
    replies.reset();
    setUnreadCount(0);
    if (!client || !timelineEpoch || !isActive) return;
    const reset = () => {
      if (isReadingHistory()) return;
      replies.reset();
      setUnreadCount(0);
    };
    const unsubscribeFromViewport = nearBottom.subscribe(reset);
    const unsubscribeFromConnection = client.subscribeConnectionStatus((state) => {
      if (state.status === "connected" || !isReadingHistory()) return;
      replies.interrupt();
      setUnreadCount(0);
    });
    // Read the existing live delivery. Page hydration cannot distinguish new
    // replies, and the transcript reducer may skip live rows in a detached window.
    const unsubscribeFromStream = client.on("agent_stream", ({ payload }) => {
      if (payload.agentId !== agentId || !isReadingHistory()) return;
      const session = useSessionStore.getState().sessions[serverId];
      const cursor = session?.agentTimelineCursor.get(agentId);
      if (!session || cursor?.epoch !== timelineEpoch) return;
      const existingTurnId = selectAgentTurnPresentation(session, agentId).turnId;
      const previous = replies.count;
      replies.receive(payload, {
        epoch: timelineEpoch,
        knownEndSeq: cursor.endSeq,
        existingTurnId,
      });
      if (replies.count !== previous) setUnreadCount(replies.count);
    });
    return () => {
      unsubscribeFromViewport();
      unsubscribeFromConnection();
      unsubscribeFromStream();
    };
  }, [agentId, client, isActive, isReadingHistory, nearBottom, replies, serverId, timelineEpoch]);
  useLayoutEffect(() => {
    if (isNearBottom && !isTimelineDetached) {
      replies.reset();
      setUnreadCount(0);
    }
  }, [isNearBottom, isTimelineDetached, replies]);
  const label = unreadCount
    ? t("agentStream.newReplies", { count: unreadCount })
    : t("agentStream.scrollToBottom");
  const containerStyle = useMemo(
    () => [stylesheet.scrollToBottomContainer, { bottom: bottomOffset }],
    [bottomOffset],
  );
  if (isNearBottom && !isTimelineDetached) return null;
  return (
    <View style={containerStyle} dataSet={CHAT_COLUMN_RAIL_DATASET} pointerEvents="box-none">
      <Animated.View entering={scrollIndicatorFadeIn} exiting={scrollIndicatorFadeOut}>
        <Pressable
          style={unreadCount ? stylesheet.newRepliesButton : stylesheet.scrollToBottomButton}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID="scroll-to-bottom-button"
        >
          <ChevronDown size={unreadCount ? 18 : 24} color={stylesheet.scrollToBottomIcon.color} />
          {unreadCount ? <Text style={stylesheet.newRepliesLabel}>{label}</Text> : null}
        </Pressable>
      </Animated.View>
    </View>
  );
}

function useStreamSubagentActions({
  serverId,
  agentId,
  context,
  toast,
  readOnly,
  selectionBoundary,
}: {
  serverId: string;
  agentId: string;
  context: AgentScreenAgent;
  toast?: ToastApi | null;
  readOnly: boolean;
  selectionBoundary: Omit<Parameters<typeof resolveSelectionForkBoundary>[0], "messageRowId">;
}) {
  const { t } = useTranslation();
  const forkAgent = useForkAgent({ serverId, toast, readOnly });
  const tabId = useOptionalPaneContext()?.tabId;
  const sourceAgentLabels = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return session?.agents.get(agentId)?.labels ?? session?.agentDetails.get(agentId)?.labels;
  });
  const spawnTarget = useSessionStore(
    useShallow((state) => {
      if (readOnly || !context.workspaceId || !context.provider) return null;
      const session = state.sessions[serverId];
      return resolveSubagentSpawnTarget({
        agentId,
        serverId,
        features: session?.serverInfo?.features,
        getAgent: (id) => session?.agents.get(id) ?? session?.agentDetails.get(id),
      });
    }),
  );
  const handleForkAssistantTurn: AssistantTurnForkHandler = useStableEvent(
    async ({ target, boundary }) => {
      if (target === "subagent" && !spawnTarget) return;
      await forkAgent({
        agentId,
        agent: { ...context, labels: sourceAgentLabels },
        workspaceId: context.workspaceId,
        parentTabId: tabId,
        target,
        ...(target === "subagent" && spawnTarget
          ? { parentAgentId: spawnTarget.parentAgentId }
          : {}),
        boundary,
      });
    },
  );

  // The in-flight turn forks with no boundary at all: `selectForkContextRows`
  // projects the whole timeline when neither boundary field is given, so the
  // fork carries everything up to now, including the response still streaming
  // in front of the user.
  const handleForkInFlightTurn: InFlightTurnForkHandler = useStableEvent(async (target) => {
    if (target === "subagent" && !spawnTarget) return;
    await forkAgent({
      agentId,
      agent: { ...context, labels: sourceAgentLabels },
      workspaceId: context.workspaceId,
      parentTabId: tabId,
      target,
      ...(target === "subagent" && spawnTarget ? { parentAgentId: spawnTarget.parentAgentId } : {}),
    });
  });
  const handleSpawnSubagentFromSelection = useStableEvent(
    (selectedMarkdown: string, selectionContext?: SelectionSubagentSpawnContext) => {
      if (!spawnTarget || !context.workspaceId) return;
      const boundary = resolveSelectionForkBoundary({
        ...selectionBoundary,
        messageRowId: selectionContext?.messageRowId,
      });
      if (boundary === null) {
        toast?.error(
          t("agentStream.quote.reselectToFork", {
            defaultValue: "The selected reply is unavailable. Select the text again to fork.",
          }),
        );
        return;
      }
      void forkAgent({
        agentId,
        agent: { ...context, labels: sourceAgentLabels },
        workspaceId: context.workspaceId,
        parentTabId: tabId,
        target: "subagent",
        parentAgentId: spawnTarget.parentAgentId,
        quoteText: selectedMarkdown,
        boundary,
      });
    },
  );
  return {
    spawnTarget,
    handleForkAssistantTurn,
    handleForkInFlightTurn,
    onSpawnSubagentFromSelection: spawnTarget ? handleSpawnSubagentFromSelection : undefined,
  };
}

interface StreamExpansionProvidersProps {
  toolCallExpansion: ReturnType<typeof useAgentToolCallExpansion>;
  userMessageExpansion: ReturnType<typeof useAgentUserMessageExpansion>;
  assistantMessageExpansion: ReturnType<typeof useAgentAssistantMessageExpansion>;
  unreadSourceGroupId: string | null;
  highlightedSubagentReport: ReturnType<typeof useSubagentReportsController>["highlightedTarget"];
  children: ReactNode;
}

function StreamExpansionProviders({
  toolCallExpansion,
  userMessageExpansion,
  assistantMessageExpansion,
  unreadSourceGroupId,
  highlightedSubagentReport,
  children,
}: StreamExpansionProvidersProps) {
  return (
    <MessageOuterSpacingProvider disableOuterSpacing>
      <HighlightedSubagentReportContext.Provider value={highlightedSubagentReport}>
        <ToolCallExpansionContext.Provider value={toolCallExpansion}>
          <UserMessageExpansionContext.Provider value={userMessageExpansion}>
            <AssistantMessageExpansionContext.Provider value={assistantMessageExpansion}>
              <UnreadAgentSourceContext.Provider value={unreadSourceGroupId}>
                {children}
              </UnreadAgentSourceContext.Provider>
            </AssistantMessageExpansionContext.Provider>
          </UserMessageExpansionContext.Provider>
        </ToolCallExpansionContext.Provider>
      </HighlightedSubagentReportContext.Provider>
    </MessageOuterSpacingProvider>
  );
}

const HIGHLIGHTED_REPORT_DATASET = { subagentReportHighlighted: "true" };
const MAX_SUBAGENT_REPORT_HISTORY_FETCHES = 4;

function streamItemMatchesReportSourceIdentity(
  item: StreamItem,
  report: SubagentReportEntry,
  resolvedServerId: string,
): boolean {
  const message = getAgentMessage(item);
  if (!message) return false;
  const senderServerId = message.sender.serverId ?? resolvedServerId;
  return senderServerId === report.sourceServerId && message.sender.id === report.sourceAgentId;
}

function findUniqueStreamItem(
  presentation: StreamPresentationResult,
  predicate: (item: StreamItem) => boolean,
): StreamItem | undefined {
  const seen = new Set<string>();
  const matches: StreamItem[] = [];
  for (const list of [
    presentation.sourceTail,
    presentation.sourceHead,
    presentation.tail,
    presentation.head,
  ]) {
    for (const item of list) {
      if (seen.has(item.id) || !predicate(item)) continue;
      seen.add(item.id);
      matches.push(item);
      if (matches.length > 1) return undefined;
    }
  }
  return matches[0];
}

function findLoadedSubagentReportItem(
  presentation: StreamPresentationResult,
  report: SubagentReportEntry,
  resolvedServerId: string,
): StreamItem | undefined {
  if (report.streamItemId) {
    const exact = findUniqueStreamItem(presentation, (item) => item.id === report.streamItemId);
    if (exact) return exact;
    // When an exact streamItemId is known, never map an offscreen report onto a different
    // loaded same-source row.
    return undefined;
  }
  if (report.streamMessageId) {
    const byMessage = findUniqueStreamItem(
      presentation,
      (item) =>
        getStreamItemMessageId(item) === report.streamMessageId &&
        streamItemMatchesReportSourceIdentity(item, report, resolvedServerId),
    );
    if (byMessage) return byMessage;
  }
  const correlationId = extractSubagentReportCorrelationId(report);
  if (correlationId) {
    const byCorrelation = findUniqueStreamItem(presentation, (item) => {
      const message = getAgentMessage(item);
      if (!message?.reportKind) return false;
      return (
        message.reportCorrelationId?.trim() === correlationId &&
        streamItemMatchesReportSourceIdentity(item, report, resolvedServerId)
      );
    });
    if (byCorrelation) return byCorrelation;
  }
  if (report.epoch !== null && report.seq !== null) {
    return findUniqueStreamItem(
      presentation,
      (item) =>
        item.timelineCursor?.epoch === report.epoch &&
        item.timelineCursor?.seq === report.seq &&
        streamItemMatchesReportSourceIdentity(item, report, resolvedServerId),
    );
  }
  return undefined;
}

export type HiddenReportTimelineJumpTarget =
  | { kind: "main_reply"; item: StreamItem }
  | { kind: "user_prompt"; item: StreamItem };

function isPlainHumanPromptItem(item: StreamItem): boolean {
  return (
    item.kind === "user_message" &&
    !item.sender &&
    !getAgentSourcePresentation(item) &&
    !isSubagentReportStreamItem(item)
  );
}

function isFinishedMainAssistantItem(input: {
  item: StreamItem;
  index: number;
  tailLength: number;
  isTurnActive: boolean;
  activeTurnId: string | null;
  lastTurnStartIndex: number;
}): boolean {
  const { item, index, tailLength, isTurnActive, activeTurnId, lastTurnStartIndex } = input;
  if (item.kind !== "assistant_message") return false;
  if (item.turnCanceled) return false;
  if (!item.text.trim()) return false;
  if (isTurnActive) {
    if (index >= tailLength) return false;
    if (activeTurnId !== null && item.turnId !== undefined && item.turnId === activeTurnId) {
      return false;
    }
    if (activeTurnId === null && index >= lastTurnStartIndex) {
      return false;
    }
  }
  return true;
}

function findLastTurnStartIndex(sourceTimeline: readonly StreamItem[]): number {
  let index = sourceTimeline.length - 1;
  while (index > 0 && !isTurnBoundary(sourceTimeline[index - 1]!, sourceTimeline[index]!)) {
    index -= 1;
  }
  return index;
}

function findFinishedMainReplyAfterReport(input: {
  sourceTimeline: readonly StreamItem[];
  reportIndex: number;
  reportTurnId: string | undefined;
  tailLength: number;
  isTurnActive: boolean;
  activeTurnId: string | null;
  lastTurnStartIndex: number;
  isDisplayable: (item: StreamItem) => boolean;
}): StreamItem | null {
  const {
    sourceTimeline,
    reportIndex,
    reportTurnId,
    tailLength,
    isTurnActive,
    activeTurnId,
    lastTurnStartIndex,
    isDisplayable,
  } = input;
  let mainReply: StreamItem | null = null;
  for (let index = reportIndex + 1; index < sourceTimeline.length; index += 1) {
    const candidate = sourceTimeline[index]!;
    if (reportTurnId !== undefined) {
      if (candidate.turnId !== reportTurnId) break;
    } else if (
      candidate.turnId !== undefined ||
      isPlainHumanPromptItem(candidate) ||
      (mainReply !== null && isTurnTrigger(candidate))
    ) {
      break;
    }
    const isFinished = isFinishedMainAssistantItem({
      item: candidate,
      index,
      tailLength,
      isTurnActive,
      activeTurnId,
      lastTurnStartIndex,
    });
    if (isFinished && isDisplayable(candidate)) {
      mainReply = candidate;
    }
  }
  return mainReply;
}

function findConfirmedFallbackPrompt(input: {
  sourceTimeline: readonly StreamItem[];
  loadedReportItem: StreamItem;
  reportIndex: number;
  rootMessageId: string | undefined;
  isDisplayable: (item: StreamItem) => boolean;
}): StreamItem | null {
  const { sourceTimeline, loadedReportItem, reportIndex, rootMessageId, isDisplayable } = input;
  if (rootMessageId) {
    const rootMatches = sourceTimeline.filter(
      (item) =>
        isPlainHumanPromptItem(item) &&
        (matchesMainMessageReference(item, rootMessageId) ||
          item.id === rootMessageId ||
          getStreamItemMessageId(item) === rootMessageId),
    );
    if (rootMatches.length === 1 && isDisplayable(rootMatches[0]!)) {
      return rootMatches[0]!;
    }
  }
  const reportTurnId = loadedReportItem.turnId;
  if (reportTurnId === undefined) return null;
  for (let index = reportIndex - 1; index >= 0; index -= 1) {
    const candidate = sourceTimeline[index]!;
    if (candidate.turnId !== reportTurnId) break;
    if (isPlainHumanPromptItem(candidate) && isDisplayable(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolves the visible landing target for a Main Control directory click when raw subagent
 * reports are hidden in the linear timeline:
 * 1. The last finished Main Control assistant reply in the same turn after the exact report.
 * 2. Otherwise, the confirmed human user prompt (`rootMessageId` match or same-turn human row).
 * Never returns the hidden report row itself.
 */
export function resolveHiddenReportTimelineTarget(input: {
  loadedReportItem: StreamItem;
  report: Pick<SubagentReportEntry, "rootMessageId">;
  presentation: Pick<StreamPresentationResult, "sourceTail" | "sourceHead" | "tail" | "head">;
  isTurnActive: boolean;
  activeTurnId: string | null;
}): HiddenReportTimelineJumpTarget | null {
  const { loadedReportItem, report, presentation, isTurnActive, activeTurnId } = input;
  const sourceTimeline = [...presentation.sourceTail, ...presentation.sourceHead];
  const reportIndex = sourceTimeline.findIndex((item) => item.id === loadedReportItem.id);
  if (reportIndex < 0) return null;

  const displayedMessageIds = new Set(
    [...presentation.tail, ...presentation.head].map(getStreamItemMessageId),
  );
  const isDisplayable = (item: StreamItem) => displayedMessageIds.has(getStreamItemMessageId(item));

  const mainReply = findFinishedMainReplyAfterReport({
    sourceTimeline,
    reportIndex,
    reportTurnId: loadedReportItem.turnId,
    tailLength: presentation.sourceTail.length,
    isTurnActive,
    activeTurnId,
    lastTurnStartIndex: findLastTurnStartIndex(sourceTimeline),
    isDisplayable,
  });
  if (mainReply) {
    return { kind: "main_reply", item: mainReply };
  }

  const rootMessageId =
    report.rootMessageId ??
    getAgentMessage(loadedReportItem)?.rootMessageId ??
    loadedReportItem.rootMessageId;
  const fallbackPrompt = findConfirmedFallbackPrompt({
    sourceTimeline,
    loadedReportItem,
    reportIndex,
    rootMessageId,
    isDisplayable,
  });
  return fallbackPrompt ? { kind: "user_prompt", item: fallbackPrompt } : null;
}

function resolveReportTopicKey(report: SubagentReportEntry): string | undefined {
  if (report.topicKey) return report.topicKey;
  if (report.taskId) return `task:${report.taskId}`;
  if (report.rootMessageId) return `msg:${report.rootMessageId}`;
  return undefined;
}

function canOpenTopicForSubagentReport(input: {
  workspaceId: string;
  workspaceHasTopic: boolean;
  report: SubagentReportEntry;
  hideSubagentReportsInStream?: boolean;
}): boolean {
  const { workspaceId, workspaceHasTopic, report, hideSubagentReportsInStream } = input;
  if (!workspaceHasTopic || !workspaceId) return false;
  if (!resolveReportTopicKey(report)) return false;
  if (hideSubagentReportsInStream) return true;
  const replyItemId = report.threadEntryId ? `thread:${report.threadEntryId}` : report.streamItemId;
  return Boolean(replyItemId);
}

function openTopicForSubagentReport(input: {
  resolvedServerId: string;
  workspaceId: string;
  agentId: string;
  tabId: string | undefined;
  workspaceHasTopic: boolean;
  report: SubagentReportEntry;
  hideSubagentReportsInStream?: boolean;
}): boolean {
  const {
    resolvedServerId,
    workspaceId,
    agentId,
    tabId,
    workspaceHasTopic,
    report,
    hideSubagentReportsInStream,
  } = input;
  if (!workspaceHasTopic || !workspaceId) return false;
  const targetTopicKey = resolveReportTopicKey(report);
  if (!targetTopicKey) return false;
  const agentKey = buildTopicAgentKey(resolvedServerId, agentId);
  const topicViewStore = useTopicStreamViewStore.getState();
  if (hideSubagentReportsInStream) {
    topicViewStore.requestScrollToTopic(agentKey, targetTopicKey, true, {
      workspaceId,
      tabId,
      taskId: report.taskId,
      rootMessageId: report.rootMessageId,
    });
    topicViewStore.setViewMode(agentKey, "topics");
    return true;
  }
  const replyItemId = report.threadEntryId ? `thread:${report.threadEntryId}` : report.streamItemId;
  // Require an exact reply target so cross-mode jumps never confirm or highlight without it.
  if (!replyItemId) return false;
  const scopeKey = buildSubagentReportScopeKey({
    serverId: resolvedServerId,
    workspaceId,
    mainAgentId: agentId,
  });
  const requestId = topicViewStore.requestScrollToTopic(agentKey, targetTopicKey, true, {
    workspaceId,
    tabId,
    taskId: report.taskId,
    rootMessageId: report.rootMessageId,
    attention: { kind: "reply", itemId: replyItemId },
  });
  registerPendingTopicReportHighlight(scopeKey, requestId, buildHighlightTargetForReport(report));
  topicViewStore.setViewMode(agentKey, "topics");
  return true;
}

function scrollLoadedTimelineSubagentReport(input: {
  loadedItem: StreamItem;
  requestId: number;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  abortRef: React.MutableRefObject<AbortController | null>;
  counterRef: React.MutableRefObject<number>;
  onLanded: () => void;
  onFinished?: (landed: boolean) => void;
  clearIfCurrent: () => void;
}): void {
  const {
    loadedItem,
    requestId,
    presentation,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollViewportToMessage,
    abortRef,
    counterRef,
    onLanded,
    onFinished,
    clearIfCurrent,
  } = input;
  if (abortRef.current) return;
  const loadedMessageId = getStreamItemMessageId(loadedItem);
  if (
    presentation.turns.hostIdByFoldedMessageId.has(loadedMessageId) &&
    revealLoadedMessage(loadedMessageId)
  ) {
    return;
  }
  const scrollRowMessageId = resolveLoadedTopicJumpRowId(
    loadedItem,
    presentation,
    setToolCallGroupExpanded,
  );
  if (!mountedMessageIds.has(scrollRowMessageId) && revealLoadedMessage(scrollRowMessageId)) {
    return;
  }
  const request = new AbortController();
  abortRef.current = request;
  let retryFrame: number | undefined;
  let attempts = 0;
  const finish = (landed: boolean) => {
    if (abortRef.current === request) {
      abortRef.current = null;
    }
    if (!request.signal.aborted && counterRef.current === requestId && getIsAppActivelyFocused()) {
      if (landed) onLanded();
      onFinished?.(landed);
      clearIfCurrent();
    } else if (counterRef.current === requestId) {
      onFinished?.(false);
      clearIfCurrent();
    }
  };
  const attemptScroll = () => {
    if (request.signal.aborted) return;
    if (
      scrollViewportToMessage(scrollRowMessageId, {
        signal: request.signal,
        onSettled: finish,
      })
    ) {
      return;
    }
    if (++attempts < 24) retryFrame = requestAnimationFrame(attemptScroll);
    else finish(false);
  };
  request.signal.addEventListener(
    "abort",
    () => {
      if (retryFrame !== undefined) cancelAnimationFrame(retryFrame);
    },
    { once: true },
  );
  attemptScroll();
}

function useSubagentReportTimelineJump(input: {
  isActive: boolean;
  resolvedServerId: string;
  workspaceId: string;
  workspaceHasTopic: boolean;
  tabId: string | undefined;
  agentId: string;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  cancelTailRequest: () => void;
  handleTimelineHistoryLoadError: () => void;
  hasOlderTimeline: boolean;
  isLoadingOlderTimeline: boolean;
  loadOlderTimeline: () => boolean | Promise<boolean>;
}) {
  const {
    isActive,
    resolvedServerId,
    workspaceId,
    workspaceHasTopic,
    tabId,
    agentId,
    hideSubagentReportsInStream,
    isTurnActive,
    activeTurnId,
    presentation,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollViewportToMessage,
    cancelTailRequest,
    handleTimelineHistoryLoadError,
    hasOlderTimeline,
    isLoadingOlderTimeline,
    loadOlderTimeline,
  } = input;
  const [pendingJump, setPendingJump] = useState<{
    requestId: number;
    report: SubagentReportEntry;
    onLanded: (landing?: SubagentReportJumpLanding) => void;
    onFinished?: (landed: boolean) => void;
  } | null>(null);
  const counterRef = useRef(0);
  const inFlightRef = useRef<number | null>(null);
  const settledRef = useRef<number | null>(null);
  const olderFetchRef = useRef<{
    requestId: number;
    attempts: number;
    inFlight: boolean;
    exhausted: boolean;
  }>({ requestId: 0, attempts: 0, inFlight: false, exhausted: false });
  const abortRef = useRef<AbortController | null>(null);
  const pendingJumpRef = useRef(pendingJump);
  pendingJumpRef.current = pendingJump;
  const [fetchTick, setFetchTick] = useState(0);
  const runLoadOlderTimeline = useStableEvent(loadOlderTimeline);

  const requestJump = useStableEvent(
    (
      report: SubagentReportEntry,
      onLanded: (landing?: SubagentReportJumpLanding) => void,
      onFinished?: (landed: boolean) => void,
    ): boolean | "pending" => {
      const loadedItem = findLoadedSubagentReportItem(presentation, report, resolvedServerId);
      let needsHistory = false;
      if (loadedItem) {
        if (hideSubagentReportsInStream) {
          const target = resolveHiddenReportTimelineTarget({
            loadedReportItem: loadedItem,
            report,
            presentation,
            isTurnActive,
            activeTurnId,
          });
          if (!target) {
            return false;
          }
        }
      } else {
        const planned = planUnloadedTimelineSubagentReportJump({
          report,
          workspaceHasTopic,
          hasOlderTimeline,
          cursorFetchSettled: false,
          olderHistoryExhausted: false,
        });
        if (planned.kind === "stay_timeline") {
          return false;
        }
        if (
          planned.kind === "open_topic" &&
          !canOpenTopicForSubagentReport({
            workspaceId,
            workspaceHasTopic,
            report,
            hideSubagentReportsInStream,
          })
        ) {
          return false;
        }
        needsHistory = planned.kind !== "open_topic";
      }
      const superseded = pendingJumpRef.current;
      cancelTailRequest();
      counterRef.current += 1;
      setPendingJump({ requestId: counterRef.current, report, onLanded, onFinished });
      superseded?.onFinished?.(false);
      return needsHistory ? "pending" : true;
    },
  );

  const activeJumpId = pendingJump?.requestId;
  useEffect(
    () => () => {
      const abort = abortRef.current;
      abortRef.current = null;
      abort?.abort();
    },
    [isActive, activeJumpId],
  );

  useEffect(() => {
    if (!isActive) {
      const cancelled = pendingJumpRef.current;
      counterRef.current += 1;
      setPendingJump(null);
      cancelled?.onFinished?.(false);
    }
  }, [isActive]);

  useEffect(() => {
    if (!pendingJump) return;
    return subscribeAppActiveFocus((focused) => {
      if (focused) return;
      const cancelled = pendingJumpRef.current;
      counterRef.current += 1;
      const abort = abortRef.current;
      abortRef.current = null;
      abort?.abort();
      setPendingJump(null);
      cancelled?.onFinished?.(false);
    });
  }, [pendingJump]);

  useEffect(() => {
    if (!pendingJump || !isActive) return;
    const { requestId, report, onLanded, onFinished } = pendingJump;
    const clearIfCurrent = () => {
      setPendingJump((current) => (current?.requestId === requestId ? null : current));
    };
    const loadedItem = findLoadedSubagentReportItem(presentation, report, resolvedServerId);
    if (loadedItem) {
      if (hideSubagentReportsInStream) {
        const target = resolveHiddenReportTimelineTarget({
          loadedReportItem: loadedItem,
          report,
          presentation,
          isTurnActive,
          activeTurnId,
        });
        if (!target) {
          onFinished?.(false);
          clearIfCurrent();
          return;
        }
        scrollLoadedTimelineSubagentReport({
          loadedItem: target.item,
          requestId,
          presentation,
          mountedMessageIds,
          revealLoadedMessage,
          setToolCallGroupExpanded,
          scrollViewportToMessage,
          abortRef,
          counterRef,
          onLanded: () =>
            onLanded({
              highlightTarget: {
                reportId: report.id,
                streamItemId: target.item.id,
              },
              markRead: false,
            }),
          onFinished,
          clearIfCurrent,
        });
        return;
      }
      scrollLoadedTimelineSubagentReport({
        loadedItem,
        requestId,
        presentation,
        mountedMessageIds,
        revealLoadedMessage,
        setToolCallGroupExpanded,
        scrollViewportToMessage,
        abortRef,
        counterRef,
        onLanded,
        onFinished,
        clearIfCurrent,
      });
      return;
    }

    if (olderFetchRef.current.requestId !== requestId) {
      olderFetchRef.current = { requestId, attempts: 0, inFlight: false, exhausted: false };
    }
    const olderFetch = olderFetchRef.current;
    const action = planUnloadedTimelineSubagentReportJump({
      report,
      workspaceHasTopic,
      hasOlderTimeline,
      cursorFetchSettled: settledRef.current === requestId,
      olderHistoryExhausted:
        olderFetch.exhausted || olderFetch.attempts >= MAX_SUBAGENT_REPORT_HISTORY_FETCHES,
    });

    if (action.kind === "fetch_cursor") {
      if (inFlightRef.current !== requestId) {
        void runTopicJumpTimelineFetch({
          resolvedServerId,
          agentId,
          epoch: action.epoch,
          seq: action.seq,
          requestId,
          isCurrentRequest: () => counterRef.current === requestId,
          inFlightRef,
          settledRef,
          onSettledSuccess: () => setFetchTick((value) => value + 1),
          onError: () => {
            handleTimelineHistoryLoadError();
            onFinished?.(false);
            clearIfCurrent();
          },
        });
      }
      return;
    }

    if (action.kind === "load_older_for_correlation") {
      if (olderFetch.inFlight || isLoadingOlderTimeline) return;
      olderFetch.attempts += 1;
      olderFetch.inFlight = true;
      void (async () => {
        let loaded = false;
        try {
          loaded = Boolean(await runLoadOlderTimeline());
        } catch {
          loaded = false;
        }
        if (olderFetch.requestId === requestId) {
          olderFetch.inFlight = false;
          if (!loaded) {
            olderFetch.exhausted = true;
          }
        }
        if (counterRef.current !== requestId) return;
        setFetchTick((value) => value + 1);
      })();
      return;
    }

    if (action.kind === "open_topic") {
      openTopicForSubagentReport({
        resolvedServerId,
        workspaceId,
        agentId,
        tabId,
        workspaceHasTopic,
        report,
        hideSubagentReportsInStream,
      });
      onFinished?.(false);
      clearIfCurrent();
      return;
    }

    if (report.epoch !== null && report.seq !== null && settledRef.current === requestId) {
      handleTimelineHistoryLoadError();
    }
    onFinished?.(false);
    clearIfCurrent();
  }, [
    activeTurnId,
    agentId,
    fetchTick,
    handleTimelineHistoryLoadError,
    hasOlderTimeline,
    hideSubagentReportsInStream,
    isActive,
    isLoadingOlderTimeline,
    isTurnActive,
    mountedMessageIds,
    pendingJump,
    presentation,
    resolvedServerId,
    revealLoadedMessage,
    runLoadOlderTimeline,
    scrollViewportToMessage,
    setToolCallGroupExpanded,
    tabId,
    workspaceHasTopic,
    workspaceId,
  ]);

  return requestJump;
}

function useTimelineSubagentReportsSection(input: {
  subagentReportsConfig: AgentStreamViewProps["subagentReportsConfig"];
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
  isActive: boolean;
  resolvedServerId: string;
  agentId: string;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  cancelTailRequest: () => void;
  handleTimelineHistoryLoadError: () => void;
  hasOlderTimeline: boolean;
  isLoadingOlderTimeline: boolean;
  loadOlderTimeline: () => boolean | Promise<boolean>;
  reportItems: readonly StreamItem[];
  displayedRows: readonly StreamItem[];
  streamViewportHostRef: React.RefObject<View | null>;
  contentMaxWidth: number | undefined;
  outlineInset: number;
}) {
  const paneContext = useOptionalPaneContext();
  const isAppActivelyFocused = useAppActivelyFocused();

  const workspaceId = input.subagentReportsConfig?.workspaceId ?? "";
  const workspaceHasTopic = input.subagentReportsConfig?.workspaceHasTopic ?? false;
  const isPaneFocused = input.subagentReportsConfig?.isPaneFocused ?? false;
  const panelWidth = useMeasuredPanelWidth(input.streamViewportHostRef, Boolean(workspaceId));
  const isActivelyFocused = input.isActive && isPaneFocused && isAppActivelyFocused;
  const agentKey = buildTopicAgentKey(input.resolvedServerId, input.agentId);
  const pendingTimelineReportJump = useTopicStreamViewStore((state) =>
    workspaceId ? (state.pendingTimelineReportJumpByAgentKey[agentKey] ?? null) : null,
  );
  const ownedCrossModeJumpRef = useRef<number | null>(null);
  const isMountedRef = useRef(false);

  const startTimelineReportJump = useSubagentReportTimelineJump({
    isActive: isActivelyFocused,
    resolvedServerId: input.resolvedServerId,
    workspaceId,
    workspaceHasTopic,
    tabId: paneContext?.tabId,
    agentId: input.agentId,
    hideSubagentReportsInStream: input.hideSubagentReportsInStream,
    isTurnActive: input.isTurnActive,
    activeTurnId: input.activeTurnId,
    presentation: input.presentation,
    mountedMessageIds: input.mountedMessageIds,
    revealLoadedMessage: input.revealLoadedMessage,
    setToolCallGroupExpanded: input.setToolCallGroupExpanded,
    scrollViewportToMessage: input.scrollViewportToMessage,
    cancelTailRequest: input.cancelTailRequest,
    handleTimelineHistoryLoadError: input.handleTimelineHistoryLoadError,
    hasOlderTimeline: input.hasOlderTimeline,
    isLoadingOlderTimeline: input.isLoadingOlderTimeline,
    loadOlderTimeline: input.loadOlderTimeline,
  });

  const handleJumpToSubagentReport = useStableEvent(
    (report: SubagentReportEntry, onLanded: (landing?: SubagentReportJumpLanding) => void) => {
      const started = startTimelineReportJump(report, onLanded);
      if (started && ownedCrossModeJumpRef.current !== null) {
        const supersededReqId = ownedCrossModeJumpRef.current;
        ownedCrossModeJumpRef.current = null;
        useTopicStreamViewStore.getState().acknowledgeTimelineReportJump(agentKey, supersededReqId);
      }
      return started;
    },
  );

  const subagentReports = useSubagentReportsController({
    enabled: Boolean(workspaceId),
    serverId: input.resolvedServerId,
    workspaceId,
    mainAgentId: input.agentId,
    workspaceHasTopic,
    isPaneFocused,
    items: input.reportItems,
    panelWidth,
    contentMaxWidth: input.contentMaxWidth,
    outlineInset: input.outlineInset,
    onJumpToReport: handleJumpToSubagentReport,
  });
  const subagentReportsRef = useRef(subagentReports);
  subagentReportsRef.current = subagentReports;

  // Consume cross-mode Topics -> Timeline handoff strictly within the originating main control & pane.
  useEffect(() => {
    if (!pendingTimelineReportJump || !workspaceId || !subagentReports.enabled) return;
    if (pendingTimelineReportJump.workspaceId !== workspaceId) return;
    if (pendingTimelineReportJump.tabId && pendingTimelineReportJump.tabId !== paneContext?.tabId) {
      return;
    }
    const crossModeReqId = pendingTimelineReportJump.requestId;
    if (!isActivelyFocused) {
      if (ownedCrossModeJumpRef.current === crossModeReqId) {
        ownedCrossModeJumpRef.current = null;
      }
      useTopicStreamViewStore.getState().acknowledgeTimelineReportJump(agentKey, crossModeReqId);
      return;
    }
    if (ownedCrossModeJumpRef.current === crossModeReqId) return;
    ownedCrossModeJumpRef.current = crossModeReqId;

    let finished = false;
    const finishCrossMode = () => {
      if (finished) return;
      finished = true;
      if (ownedCrossModeJumpRef.current === crossModeReqId) {
        ownedCrossModeJumpRef.current = null;
      }
      useTopicStreamViewStore.getState().acknowledgeTimelineReportJump(agentKey, crossModeReqId);
    };

    const report = pendingTimelineReportJump.report;
    const started = startTimelineReportJump(
      report,
      (landing) => {
        if (ownedCrossModeJumpRef.current !== crossModeReqId || !getIsAppActivelyFocused()) {
          finishCrossMode();
          return;
        }
        const current = subagentReportsRef.current;
        const projected = current.reports.find((item) => item.id === report.id);
        if (landing?.markRead !== false && (projected ? projected.hasWarning : report.hasWarning)) {
          current.acknowledgeReport(report.id);
        }
        current.triggerLandedHighlight(
          landing?.highlightTarget ?? buildHighlightTargetForReport(report),
        );
        finishCrossMode();
      },
      () => {
        finishCrossMode();
      },
    );
    if (!started) {
      finishCrossMode();
    }
  }, [
    agentKey,
    isActivelyFocused,
    paneContext?.tabId,
    pendingTimelineReportJump,
    startTimelineReportJump,
    subagentReports.enabled,
    workspaceId,
  ]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const ownedReqId = ownedCrossModeJumpRef.current;
      if (ownedReqId !== null) {
        queueMicrotask(() => {
          if (isMountedRef.current) return;
          if (ownedCrossModeJumpRef.current === ownedReqId) {
            ownedCrossModeJumpRef.current = null;
          }
          useTopicStreamViewStore.getState().acknowledgeTimelineReportJump(agentKey, ownedReqId);
        });
      }
    };
  }, [agentKey]);

  // When a correlated report was clicked while only its Topic copy was loaded, its Timeline row
  // ID arrives only after older history loads. Enrich the transient highlight target from the
  // refreshed report projection so the landed Timeline row receives the highlight cleanly.
  const highlightedSubagentReport = useMemo(() => {
    const target = subagentReports.highlightedTarget;
    if (!target || target.streamItemId) return target;
    const matched = subagentReports.reports.find((report) => report.id === target.reportId);
    if (!matched?.streamItemId) return target;
    return { ...target, streamItemId: matched.streamItemId };
  }, [subagentReports.highlightedTarget, subagentReports.reports]);

  const onVisibleRowIdsChange = useStableEvent((visibleRowIds: readonly string[]) => {
    if (!subagentReports.enabled) return;
    const visibleReportIds = resolveVisibleReportIds({
      visibleRowIds,
      displayedRows: input.displayedRows,
      reports: subagentReports.reports,
    });
    subagentReports.reportVisibleReportIds(visibleReportIds);
  });

  const dockedLeftRailInset = subagentReports.isWideRailDocked
    ? subagentReports.effectiveLeftInset
    : 0;
  useRegisterChatColumnLeftInset(dockedLeftRailInset);

  const activePromptBarGutters = useMemo(
    () =>
      subagentReports.isWideRailDocked || input.outlineInset > 0
        ? resolveSubagentReportContentGutters({
            docked: subagentReports.isWideRailDocked,
            hasReports: subagentReports.totalCount > 0,
            panelWidth,
            contentMaxWidth: input.contentMaxWidth,
            outlineInset: input.outlineInset,
          })
        : undefined,
    [
      input.contentMaxWidth,
      input.outlineInset,
      panelWidth,
      subagentReports.isWideRailDocked,
      subagentReports.totalCount,
    ],
  );

  return {
    subagentReports,
    highlightedSubagentReport,
    dockedLeftRailInset,
    activePromptBarGutters,
    activePromptBarBackdropLeft: subagentReports.isWideRailDocked ? subagentReports.railEnd : 0,
    onVisibleRowIdsChange: subagentReports.enabled ? onVisibleRowIdsChange : undefined,
  };
}

function renderSubagentReportsOverlay(controller: ReturnType<typeof useSubagentReportsController>) {
  if (!controller.enabled) return null;
  return (
    <>
      <SubagentReportDockedRail
        docked={controller.isWideRailDocked}
        railLeft={controller.railLeft}
        railWidth={controller.railWidth}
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

function renderChatOutlineRail(
  outlineInset: number,
  outline: ReturnType<typeof useChatOutline>,
  onJumpToPrompt: (seq: number) => void,
) {
  if (outlineInset <= 0 || outline.prompts.length < 2) return null;
  return (
    <ChatOutlineRail
      prompts={outline.prompts}
      activePrompt={outline.activePrompt}
      onJumpToPrompt={onJumpToPrompt}
    />
  );
}

function createActivePromptBarSlots(props: ComponentProps<typeof ActivePromptBar>) {
  const bar = <ActivePromptBar {...props} />;
  // Web mounts beside the find widget. Native mounts inside the transcript's own viewport.
  return isWeb ? { web: bar, native: null } : { web: null, native: bar };
}

const EMPTY_EXPANDED_TURNS: ReadonlySet<string> = new Set();

function useStreamExpansion({
  agentId,
  serverId,
  timelineEpoch,
}: {
  agentId: string;
  serverId: string;
  timelineEpoch: string | null;
}) {
  const paneContext = useOptionalPaneContext();
  const panelId = paneContext?.tabId;
  const readingScope = useMemo(
    () => ({
      agentId,
      serverId,
      timelineEpoch,
      panelId,
      panelRevision: paneContext?.panelRevision,
    }),
    [agentId, serverId, timelineEpoch, panelId, paneContext?.panelRevision],
  );
  const expansionOwner = JSON.stringify(readingScope);
  const toolCallExpansion = useAgentToolCallExpansion(expansionOwner);
  const userMessageExpansion = useAgentUserMessageExpansion(expansionOwner);
  const assistantMessageExpansion = useAgentAssistantMessageExpansion(expansionOwner);
  const expandedToolCallGroups = useExpandedToolCallGroups(toolCallExpansion);
  const [openedTurns, setOpenedTurns] = useState<{
    scope: typeof readingScope;
    ids: ReadonlySet<string>;
  }>();
  const expandedTurnHostIds =
    openedTurns?.scope === readingScope ? openedTurns.ids : EMPTY_EXPANDED_TURNS;
  // The summary line holds its row around this; chat find opens a turn without a hold.
  const setTurnExpanded = useCallback(
    (hostId: string, expanded: boolean) => {
      setOpenedTurns((previous) => {
        const previousIds = previous?.scope === readingScope ? previous.ids : EMPTY_EXPANDED_TURNS;
        if (previousIds.has(hostId) === expanded) return previous;
        const next = new Set(previousIds);
        if (expanded) {
          next.add(hostId);
        } else {
          next.delete(hostId);
        }
        return { scope: readingScope, ids: next };
      });
    },
    [readingScope],
  );
  return {
    toolCallExpansion,
    userMessageExpansion,
    assistantMessageExpansion,
    expandedToolCallGroups,
    expandedTurnHostIds,
    setTurnExpanded,
    scope: readingScope,
    expansionOwner,
  };
}

function useStreamTailNavigation({
  readingScope,
  isActive,
  isTimelineDetached,
  viewportRef,
  cancelJump,
  onError,
}: {
  readingScope: ReturnType<typeof useStreamExpansion>["scope"];
  isActive: boolean;
  isTimelineDetached: boolean;
  viewportRef: React.RefObject<StreamViewportHandle | null>;
  cancelJump: () => void;
  onError: () => void;
}) {
  const tailRequestRef = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      tailRequestRef.current?.abort();
      tailRequestRef.current = null;
    },
    [readingScope, isActive],
  );
  const cancelTailRequest = useCallback(() => {
    tailRequestRef.current?.abort();
    tailRequestRef.current = null;
  }, []);
  const scrollToBottom = useStableEvent(() => {
    if (!isActive) return;
    cancelJump();
    cancelTailRequest();
    if (!isTimelineDetached) {
      viewportRef.current?.scrollToBottom("jump-to-bottom");
      return;
    }
    const abort = new AbortController();
    tailRequestRef.current = abort;
    void returnToTimelineTail({
      fetchTail: async () => {
        const page = await getHostRuntimeStore().fetchAgentTimeline(
          readingScope.serverId,
          readingScope.agentId,
          planTimelineTailFetch(),
          { canApply: (result) => !abort.signal.aborted && !result.error },
        );
        if (page.error) throw new Error(page.error);
      },
      scrollToBottom: () => viewportRef.current?.scrollToBottom("jump-to-bottom"),
      onError,
      signal: abort.signal,
    }).finally(() => {
      if (tailRequestRef.current === abort) tailRequestRef.current = null;
    });
  });

  return { scrollToBottom, cancelTailRequest };
}

function useChatFindReveal({
  serverId,
  agentId,
  epoch,
  isActive,
  display,
}: {
  serverId: string;
  agentId: string;
  epoch: string | null;
  isActive: boolean;
  display: ChatDisplay;
}) {
  const scope = useMemo(
    () => ({ serverId, agentId, epoch, isActive }),
    [serverId, agentId, epoch, isActive],
  );
  const [reveal, setReveal] = useState<{ scope: typeof scope; messageId: string } | null>(null);
  const onRevealedMessageChange = useCallback(
    (messageId: string | null) => {
      setReveal(messageId && isActive ? { scope, messageId } : null);
    },
    [isActive, scope],
  );
  return {
    revealedMessageId:
      (display === "zen" || display === "hideSuccessful") && reveal?.scope === scope
        ? reveal.messageId
        : null,
    webFindProps: isWeb ? { onRevealedMessageChange } : {},
  };
}

function useFindVisibleHistory(
  history: StreamItem[],
  fold: Pick<ReturnType<typeof useMainHistoryFold>, "visibleHistory" | "replacements">,
  revealedMessageId: string | null,
) {
  const { visibleHistory, replacements } = fold;
  return useMemo(() => {
    if (revealedMessageId === null || visibleHistory === history) {
      return { visibleHistory, replacements };
    }
    const visibleIds = new Set(visibleHistory.map((row) => row.id));
    const revealedIds = new Set<string>();
    const rows = history.filter((row) => {
      if (visibleIds.has(row.id)) return true;
      if (getStreamItemMessageId(row) !== revealedMessageId) return false;
      revealedIds.add(row.id);
      return true;
    });
    if (revealedIds.size === 0) return { visibleHistory, replacements };
    return {
      visibleHistory: rows,
      replacements: {
        get: (id: string) => (revealedIds.has(id) ? undefined : replacements.get(id)),
      },
    };
  }, [history, replacements, revealedMessageId, visibleHistory]);
}

function collectHiddenFindSeqs(
  hiddenSubagentReportIds: { readonly size: number; has(id: string): boolean },
  reportItems: readonly StreamItem[],
  timelineEpoch: string | null,
): ReadonlySet<number> | undefined {
  if (hiddenSubagentReportIds.size === 0 || timelineEpoch === null) {
    return undefined;
  }
  const seqs = new Set<number>();
  for (const item of reportItems) {
    if (hiddenSubagentReportIds.has(item.id) && item.timelineCursor?.epoch === timelineEpoch) {
      seqs.add(item.timelineCursor.seq);
    }
  }
  return seqs.size > 0 ? seqs : undefined;
}

const AgentStreamViewComponent = forwardRef<AgentStreamViewHandle, AgentStreamViewProps>(
  function AgentStreamView(
    {
      agentId,
      serverId,
      context,
      streamItems,
      streamHead: providedStreamHead,
      pendingPermissions,
      pendingMessageSubmissions = EMPTY_PENDING_MESSAGE_SUBMISSIONS,
      turnPresentation,
      routeBottomAnchorRequest = null,
      isAuthoritativeHistoryReady = true,
      isInitialHistoryLoading,
      revealInitialHistory,
      bottomOverlayTailClearance = 0,
      bottomOverlayControlClearance,
      toast,
      onOpenWorkspaceFile,
      readOnly = false,
      canSubmitSelection,
      showAgentInteractions: showAgentInteractionsOverride,
      hideSubagentReportsInStream,
      expandConclusionsByDefault,
      canOpenTimelineTopic,
      timelineSubagentAnchors,
      timelineSubagentTasks,
      subagentReportsConfig,
      historyPagination,
    },
    ref,
  ) {
    const hideSubagentReports = Boolean(hideSubagentReportsInStream);
    const expandConclusions = Boolean(expandConclusionsByDefault);
    const { t } = useTranslation();
    const autoExpandReasoning = useSettings((settings) => settings.autoExpandReasoning);
    const configuredShowAgentInteractions = useSettings(
      (settings) => settings.showAgentInteractions,
    );
    const showAgentInteractions = showAgentInteractionsOverride ?? configuredShowAgentInteractions;
    const chatDisplay = useSettings((settings) => settings.chatDisplay);
    const contentMaxWidth = useSettings(resolveContentMaxWidth);
    const viewportRef = useRef<StreamViewportHandle | null>(null);
    const pendingClientMessageIds = useMemo(
      () => new Set(pendingMessageSubmissions.map((submission) => submission.clientMessageId)),
      [pendingMessageSubmissions],
    );
    const isMobile = useIsCompactFormFactor();
    const streamRenderStrategy = useMemo(
      () =>
        resolveStreamRenderStrategy({
          platform: Platform.OS,
          isMobileBreakpoint: isMobile,
        }),
      [isMobile],
    );
    const nearBottom = useNearBottom(agentId);
    const [expandedInlineToolCallIds, setExpandedInlineToolCallIds] = useState<Set<string>>(
      new Set(),
    );

    // Get serverId (fallback to agent's serverId if not provided)
    const resolvedServerId = serverId ?? context.serverId ?? "";
    const transformTimelineItem = useInstalledTimelineTransform(resolvedServerId);

    const client = useSessionStore((state) => state.sessions[resolvedServerId]?.client ?? null);
    const sessionStreamHead = useSessionStore((state) =>
      state.sessions[resolvedServerId]?.agentStreamHead?.get(agentId),
    );
    const streamHead = providedStreamHead ?? sessionStreamHead;
    const supportsAgentForkContextCursor = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentForkContextCursor === true,
    );
    const { coverage: timelineCoverage, epoch: timelineEpoch } = useTimelineCoverage(
      resolvedServerId,
      agentId,
    );
    const {
      toolCallExpansion,
      userMessageExpansion,
      assistantMessageExpansion,
      expandedToolCallGroups,
      expandedTurnHostIds,
      setTurnExpanded,
      scope: readingScope,
      expansionOwner,
    } = useStreamExpansion({ agentId, serverId: resolvedServerId, timelineEpoch });
    const hasUnreadFinished = useSessionStore((state) => {
      const session = state.sessions[resolvedServerId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      return agent?.requiresAttention === true && agent.attentionReason === "finished";
    });
    const isTimelineDetached = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineHasNewer.get(agentId) === true,
    );
    const pendingPermissionItems = useMemo(
      () => Array.from(pendingPermissions.values()).filter((perm) => perm.agentId === agentId),
      [pendingPermissions, agentId],
    );

    const workspaceRoot = context.cwd?.trim() || "";
    const { revealDirectory } = useFileExplorerActions({
      serverId: resolvedServerId,
      workspaceId: context.workspaceId,
      workspaceRoot,
    });
    const agentHistoryPagination = useLoadOlderAgentHistory({
      serverId: resolvedServerId,
      agentId,
      toast,
    });
    const {
      isLoadingOlder: remoteIsLoadingOlder,
      hasOlder: remoteHasOlder,
      progressKey: remoteProgressKey,
      loadOlder: loadRemoteOlder,
    } = historyPagination
      ? {
          isLoadingOlder: historyPagination.isLoadingOlder,
          hasOlder: historyPagination.hasOlder,
          progressKey: historyPagination.progressKey,
          loadOlder: historyPagination.onLoadOlder,
        }
      : agentHistoryPagination;

    const isActive = useRetainedPanelActive();
    const openInlineFile = useStableEvent(
      (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
        if (onOpenWorkspaceFile) {
          onOpenWorkspaceFile({ location, disposition });
        } else if (context.workspaceId) {
          navigateToWorkspace({
            serverId: resolvedServerId,
            workspaceId: context.workspaceId,
            target: createWorkspaceFileTabTarget(location),
          });
        }
      },
    );
    const openInlineDirectory = useStableEvent((directoryPath: string) => {
      void revealDirectory(directoryPath);
      openExplorerSidebarView({
        isCompact: isMobile,
        workspaceKey: buildWorkspaceTabPersistenceKey({
          serverId: resolvedServerId,
          workspaceId: context.workspaceId ?? "",
        }),
        view: "files",
      });
    });
    const openInlineOutsideDirectory = useOpenOutsideWorkspaceFolder(resolvedServerId);
    const inlinePathOpener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot,
          resolveRelativeFiles: true,
          client,
          openFile: openInlineFile,
          openDirectory: openInlineDirectory,
          openOutsideDirectory: openInlineOutsideDirectory,
        }),
      [workspaceRoot, client, openInlineFile, openInlineDirectory, openInlineOutsideDirectory],
    );
    useEffect(() => {
      if (!isActive) inlinePathOpener.cancel();
      return () => inlinePathOpener.cancel();
    }, [inlinePathOpener, isActive]);
    const handleInlinePathPress = useStableEvent(
      (target: InlinePathTarget, disposition: OpenFileDisposition) => {
        if (isActive) void inlinePathOpener.open(target, disposition);
      },
    );

    const handleToolCallOpenFile = useStableEvent((filePath: string) => {
      handleInlinePathPress({ raw: filePath, path: filePath }, "preferred");
    });

    const usesSessionTimeline = providedStreamHead === undefined;
    const presenters = useMemo(() => {
      const storageKey =
        resolvedServerId && timelineEpoch && usesSessionTimeline
          ? JSON.stringify([resolvedServerId, agentId, timelineEpoch])
          : null;
      const observer = storageKey
        ? createScopedZenTurnObserver((boundary) => {
            void zenBoundaryStorage.remember(storageKey, boundary);
          })
        : null;
      const observeTurn = observer?.read ?? createZenTurnObserver();
      return {
        scope: { serverId: resolvedServerId, agentId, timelineEpoch },
        storageKey,
        observer,
        current: createStreamPresentation(observeTurn),
        withoutFind: createStreamPresentation(observeTurn),
      };
    }, [resolvedServerId, agentId, timelineEpoch, usesSessionTimeline]);
    const [zenRestoration, setZenRestoration] = useState<{
      observer: NonNullable<typeof presenters.observer>;
      boundaries: Awaited<ReturnType<typeof zenBoundaryStorage.read>>;
    }>();
    useEffect(() => {
      const { scope, observer } = presenters;
      if (observer) return subscribeZenTurnBoundaries(scope, observer);
    }, [presenters]);
    useEffect(() => {
      const { storageKey, observer } = presenters;
      if (!isActive || chatDisplay !== "zen" || !storageKey || !observer) return;
      let disposed = false;
      const restore = async () => {
        const boundaries = await zenBoundaryStorage.read(storageKey);
        if (!disposed && boundaries.length > 0) setZenRestoration({ observer, boundaries });
      };
      void restore();
      return () => {
        disposed = true;
      };
    }, [presenters, isActive, chatDisplay]);
    // Freeze stream presentation while this tab slot is hidden to prevent offscreen
    // cell-window and turn-lifecycle renders from background agents.
    // When isActive flips back to true, the context change triggers a re-render and
    // the component reads the current (fresh) streamItems/streamHead from props.
    const effectiveStreamItems = useRetainedValue(streamItems, isActive, presenters.scope);
    const effectiveStreamHead = useRetainedValue(streamHead, isActive, presenters.scope);
    const effectiveTurnPresentation = useRetainedValue(
      turnPresentation,
      isActive,
      presenters.scope,
    );
    const subagentsByRootMessageId = useTimelineSubagentIndex({
      active: isActive,
      enabled: canOpenTimelineTopic,
      serverId: resolvedServerId,
      workspaceId: context.workspaceId,
      mainAgentId: agentId,
      anchors: timelineSubagentAnchors,
      tasks: timelineSubagentTasks,
      coverage: timelineCoverage,
      tail: effectiveStreamItems,
      head: effectiveStreamHead,
    });
    const isTurnActive = effectiveTurnPresentation.isActive;
    const { revealedMessageId, webFindProps } = useChatFindReveal({
      serverId: resolvedServerId,
      agentId,
      epoch: timelineEpoch,
      isActive,
      display: chatDisplay,
    });
    const { presentation, persistentHistory, findHistory } = useMemo(() => {
      if (zenRestoration?.observer === presenters.observer) {
        zenRestoration.observer.restore(zenRestoration.boundaries);
      }
      const input = {
        tail: effectiveStreamItems,
        head: effectiveStreamHead ?? EMPTY_STREAM_HEAD,
        transform: transformTimelineItem,
        display: chatDisplay,
        autoExpandReasoning,
        expandedTurnHostIds,
        isTurnActive,
        activeTurnId: effectiveTurnPresentation.turnId,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        keepTurnDetailVisible: canOpenTimelineTopic ? keepsMainTimelineDetailVisible : undefined,
        showAgentInteractions,
        hideSubagentReportsInStream: hideSubagentReports,
        revealedMessageId,
      };
      const current = presenters.current(input);
      // Keep a separate projection so Find cannot split the rows we page through,
      // and the viewport still reconciles against its actual previous rows.
      if (revealedMessageId === null) {
        return { presentation: current, persistentHistory: current };
      }
      return {
        presentation: current,
        persistentHistory: presenters.withoutFind({ ...input, revealedMessageId: null }),
        findHistory: {
          items: current.tail,
          replacements: current.readingRowReplacements,
          messageId: revealedMessageId,
        },
      };
    }, [
      presenters,
      zenRestoration,
      effectiveStreamItems,
      effectiveStreamHead,
      transformTimelineItem,
      chatDisplay,
      autoExpandReasoning,
      expandedTurnHostIds,
      isTurnActive,
      effectiveTurnPresentation.turnId,
      effectiveTurnPresentation.startedAt,
      canOpenTimelineTopic,
      showAgentInteractions,
      hideSubagentReports,
      revealedMessageId,
    ]);
    const unreadSourceGroupId = useMemo(
      () =>
        hasUnreadFinished && !isTimelineDetached
          ? findLatestAgentSourceGroupId(presentation.head, presentation.tail)
          : null,
      [hasUnreadFinished, isTimelineDetached, presentation.head, presentation.tail],
    );
    const {
      start: historyWindowStart,
      persistentStart: persistentHistoryStart,
      hasLocalHistory,
      revealLoadedHistory,
      loadOlder,
    } = useStreamHistoryWindow({
      items: persistentHistory.tail,
      sourceItems: effectiveStreamItems,
      scope: presenters.scope,
      replacements: persistentHistory.readingRowReplacements,
      loadRemoteOlder,
      find: findHistory,
    });
    const isLoadingOlder = remoteIsLoadingOlder;
    const hasOlder = hasLocalHistory || remoteHasOlder;
    const progressKey = `${remoteProgressKey ?? "local"}:${persistentHistoryStart}`;

    const baseRenderModel = useMemo(() => {
      return buildAgentStreamRenderModel({
        isTurnActive,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        tail: presentation.tail,
        head: presentation.head,
        platform: isWeb ? "web" : "native",
        isMobileBreakpoint: isMobile,
        historyStart: historyWindowStart,
      });
    }, [
      isMobile,
      isTurnActive,
      presentation.head,
      presentation.tail,
      effectiveTurnPresentation.startedAt,
      historyWindowStart,
    ]);
    const historyFold = useMainHistoryFold({
      enabled: canOpenTimelineTopic,
      serverId: resolvedServerId,
      agentId,
      epoch: timelineEpoch,
      source: effectiveStreamItems,
      history: baseRenderModel.history,
      presentation,
      turn: effectiveTurnPresentation,
      hasPendingPermission: pendingPermissionItems.length > 0,
      onCollapse: nearBottom.preserveReadingOnLayout,
    });
    const {
      control: foldControl,
      toggle: toggleHistoryFold,
      revealMessage: revealHistoryFold,
    } = historyFold;
    const { visibleHistory, replacements: readingRowReplacements } = useFindVisibleHistory(
      baseRenderModel.history,
      historyFold,
      revealedMessageId,
    );
    useEffect(() => {
      if (!canOpenTimelineTopic || !isActive) return;
      return viewportRef.current?.subscribeToScrollIntent?.(nearBottom.confirmReadingIntent);
    }, [canOpenTimelineTopic, isActive, nearBottom]);
    const streamLayout = useMemo(
      () =>
        layoutStream({
          strategy: streamRenderStrategy,
          isTurnActive,
          history: baseRenderModel.history,
          liveHead: baseRenderModel.segments.liveHead,
          timingByItemId: baseRenderModel.turnTiming.byItemId,
        }),
      [
        baseRenderModel.history,
        baseRenderModel.segments.liveHead,
        baseRenderModel.turnTiming.byItemId,
        isTurnActive,
        streamRenderStrategy,
      ],
    );
    const handleTimelineHistoryLoadError = useCallback(() => {
      toast?.error(t("agentStream.historyLoadFailed"));
    }, [t, toast]);
    // Chat find and the chat outline address messages, and an assistant message is a
    // group of block rows, so these hold message ids and never row ids. Only the head
    // changes per streamed delta, so the history set is keyed on mounted history alone.
    const mountedHistoryMessageIds = useMemo(
      () => new Set(visibleHistory.map(getStreamItemMessageId)),
      [visibleHistory],
    );
    const mountedMessageIds = useMemo(() => {
      const liveHeadMessageIds = new Set(
        baseRenderModel.segments.liveHead.map(getStreamItemMessageId),
      );
      return {
        has: (messageId: string) =>
          mountedHistoryMessageIds.has(messageId) || liveHeadMessageIds.has(messageId),
      };
    }, [baseRenderModel.segments.liveHead, mountedHistoryMessageIds]);
    const revealOutlineMessage = useStableEvent(
      (messageId: string) => revealHistoryFold(messageId) || revealLoadedHistory(messageId),
    );
    const outlineRail = useChatOutlineRail();
    const supportsPromptIndex = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentTimelinePromptIndex === true,
    );
    const outlineInset = outlineRail.inset;
    const chatOutline = useChatOutline({
      agentId,
      serverId: resolvedServerId,
      timelineEpoch,
      tail: presentation.sourceTail,
      head: presentation.sourceHead,
      enabled: shouldTrackChatOutline({
        isNative: !isWeb,
        railEnabled: outlineRail.enabled,
        supportsPromptIndex,
      }),
      isActive,
      panelId: expansionOwner,
      viewportRef,
      onJumpError: handleTimelineHistoryLoadError,
      mountedHistoryMessageIds,
      revealLoadedMessage: revealOutlineMessage,
    });
    const { activePrompt, prompts, jumpToPrompt, isPromptLoaded, cancelJump } = chatOutline;
    const { scrollToBottom: navigateToTail, cancelTailRequest } = useStreamTailNavigation({
      readingScope,
      isActive,
      isTimelineDetached,
      viewportRef,
      cancelJump,
      onError: handleTimelineHistoryLoadError,
    });
    const scrollToBottom = useStableEvent(() => {
      nearBottom.confirmReadingIntent();
      navigateToTail();
    });
    const jumpToOutlinePrompt = useStableEvent((seq: number) => {
      cancelTailRequest();
      jumpToPrompt(seq);
    });
    const returnToOutlinePosition = useStableEvent(() => {
      cancelTailRequest();
      chatOutline.returnToReadingPosition();
    });

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(reason = "jump-to-bottom") {
          viewportRef.current?.scrollToBottom(reason);
        },
        prepareForViewportChange() {
          viewportRef.current?.prepareForViewportChange();
        },
      }),
      [],
    );

    const setInlineDetailsExpanded = useCallback(
      (itemId: string, expanded: boolean) => {
        if (!streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion()) {
          return;
        }
        setExpandedInlineToolCallIds((previous) => {
          const next = new Set(previous);
          if (expanded) {
            next.add(itemId);
          } else {
            next.delete(itemId);
          }
          return next;
        });
      },
      [streamRenderStrategy],
    );

    // Reveal the history fold before opening a built-in turn disclosure or paging.
    const revealLoadedMessage = useStableEvent((messageId: string): boolean => {
      if (revealHistoryFold(messageId)) return true;
      const hostId = presentation.turns.hostIdByFoldedMessageId.get(messageId);
      if (hostId && presentation.turns.summaryRowsByHostId.get(hostId)?.expanded === false) {
        setTurnExpanded(hostId, true);
        return true;
      }
      return revealLoadedHistory(messageId);
    });
    const revealFindMessage = useStableEvent((messageId: string) => {
      if (chatDisplay === "hideSuccessful" || chatDisplay === "zen") {
        // Projection restores this hit once committed. While waiting, let Find
        // page older history without opening any of the user's saved folds.
        return revealLoadedHistory(messageId);
      }
      return revealLoadedMessage(messageId);
    });
    // Read through a stable event so a collapse rerun does not change the renderer identity;
    // nested rows are revised through `historyRowRevision`.
    const getTurnIndent = useStableEvent((layoutItem: StreamLayoutItem): TurnIndent => {
      const { nestedItemIds } = presentation.turns;
      const { item } = layoutItem;
      if (nestedItemIds.has(item.id)) {
        const below = layoutItem.belowItem;
        return below && nestedItemIds.has(below.id) ? "nested" : "lastNested";
      }
      return item.kind === "turn_summary" && item.expanded ? "openedHost" : "none";
    });

    const setToolCallGroupExpanded = toolCallExpansion.setGroupExpanded;
    const scrollViewportToMessage = useStableEvent(
      (messageId: string, completion: StreamMessageScrollCompletion) =>
        viewportRef.current?.scrollToMessage?.(messageId, undefined, completion) === true,
    );
    useTopicMessageJumpEffect({
      isActive,
      canOpenTimelineTopic,
      resolvedServerId,
      agentId,
      presentation,
      mountedMessageIds,
      revealLoadedMessage,
      setToolCallGroupExpanded,
      scrollToBottom,
      scrollToMessage: scrollViewportToMessage,
      handleTimelineHistoryLoadError,
    });

    const renderUserMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "user_message" }>) => {
        const sourcePresentation = getAgentSourcePresentation(item);
        if (sourcePresentation || item.sender) {
          return (
            <AgentSourceMessageRow
              item={item}
              serverId={resolvedServerId}
              agentId={agentId}
              workspaceId={context.workspaceId ?? undefined}
              showHeader={
                sourcePresentation?.isGroupStart === true &&
                !presentation.turns.summaryRowsByHostId.has(sourcePresentation.group.firstItemId)
              }
            />
          );
        }
        const message = (
          <UserMessage
            itemId={item.id}
            serverId={resolvedServerId}
            workspaceId={context.workspaceId ?? undefined}
            agentId={agentId}
            messageId={item.messageId}
            message={item.text}
            sender={item.sender}
            images={item.images}
            imageAttachments={item.imageAttachments}
            topicAttribution={item}
            attachments={item.attachments}
            timestamp={item.timestamp.getTime()}
            capabilities={context.capabilities}
            client={client}
            isFirstInGroup={layoutItem.isFirstInUserGroup}
            isLastInGroup={layoutItem.isLastInUserGroup}
            isPending={
              item.clientMessageId !== undefined &&
              pendingClientMessageIds.has(item.clientMessageId)
            }
          />
        );
        const cursor = item.timelineCursor;
        const subagentAction =
          subagentsByRootMessageId && resolveTimelineSubagentAction(subagentsByRootMessageId, item);
        const showPromptDirectory =
          isMobile && cursor && cursor.epoch === timelineEpoch && prompts.length > 0;
        const prompt = (
          <SubagentReportHighlightWrapper itemId={item.id}>
            {subagentsByRootMessageId ? (
              <TimelineSubagentPrompt itemId={item.id} action={subagentAction}>
                {message}
              </TimelineSubagentPrompt>
            ) : (
              message
            )}
          </SubagentReportHighlightWrapper>
        );
        if (!showPromptDirectory) return prompt;
        return (
          <>
            {prompt}
            <InlinePromptDirectory
              seq={cursor.seq}
              activePrompt={activePrompt}
              prompts={prompts}
              isPromptLoaded={isPromptLoaded}
              onJumpToPrompt={jumpToOutlinePrompt}
            />
          </>
        );
      },
      [
        context.capabilities,
        context.workspaceId,
        subagentsByRootMessageId,
        agentId,
        client,
        pendingClientMessageIds,
        presentation.turns.summaryRowsByHostId,
        activePrompt,
        isMobile,
        isPromptLoaded,
        jumpToOutlinePrompt,
        prompts,
        timelineEpoch,
        resolvedServerId,
      ],
    );

    const renderAssistantMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "assistant_message" }>) => {
        return (
          <SubagentReportHighlightWrapper itemId={item.id}>
            <AssistantFileLinkResolverProvider
              client={client}
              serverId={resolvedServerId}
              workspaceRoot={workspaceRoot}
              onOpenWorkspaceFile={handleInlinePathPress}
              toast={toast}
            >
              <ChatFindExpansion messageId={getStreamItemMessageId(item)}>
                {(renderFullContent) => (
                  <AssistantMessage
                    itemId={item.id}
                    renderFullContent={
                      renderFullContent || (expandConclusions && layoutItem.phase === "complete")
                    }
                    conclusionPreview={!expandConclusions && isTimelineConclusionPreview(item)}
                    occurrenceKey={createAssistantImageOccurrenceKey({ agentId, itemId: item.id })}
                    message={item.text}
                    timestamp={item.timestamp.getTime()}
                    workspaceRoot={workspaceRoot}
                    serverId={resolvedServerId}
                    client={client}
                    spacing={layoutItem.assistantSpacing}
                    phase={layoutItem.phase}
                  />
                )}
              </ChatFindExpansion>
            </AssistantFileLinkResolverProvider>
          </SubagentReportHighlightWrapper>
        );
      },
      [
        agentId,
        client,
        expandConclusions,
        handleInlinePathPress,
        resolvedServerId,
        toast,
        workspaceRoot,
      ],
    );

    const renderThoughtItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "thought" }>) => {
        return (
          <ThoughtSlot
            itemId={item.id}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            text={item.text}
            status={item.status}
            isLastInSequence={layoutItem.isLastInToolSequence}
            defaultExpanded={autoExpandReasoning}
          />
        );
      },
      [autoExpandReasoning, setInlineDetailsExpanded],
    );

    const renderSingleToolCallItem = useCallback(
      (
        item: Extract<StreamItem, { kind: "tool_call" }>,
        isLastInSequence: boolean,
        options: { maxDetailHeight?: number; standalone?: boolean } = {},
      ) => {
        const { payload } = item;

        if (payload.source === "agent") {
          const data = payload.data;

          if (
            data.name === "speak" &&
            data.detail.type === "unknown" &&
            typeof data.detail.input === "string" &&
            data.detail.input.trim()
          ) {
            return (
              <SpeakMessage message={data.detail.input} timestamp={item.timestamp.getTime()} />
            );
          }

          return (
            <ToolCallSlot
              itemId={item.id}
              onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
              toolName={data.name}
              error={data.error}
              status={data.status}
              detail={data.detail}
              cwd={context.cwd}
              serverId={resolvedServerId}
              metadata={data.metadata}
              agentMessage={data.agentMessage}
              isLastInSequence={isLastInSequence}
              onOpenFilePath={handleToolCallOpenFile}
              standalone={options.standalone}
              maxDetailHeight={options.maxDetailHeight}
            />
          );
        }

        const data = payload.data;
        return (
          <ToolCallSlot
            itemId={item.id}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            toolName={data.toolName}
            args={data.arguments}
            result={data.result}
            status={data.status}
            isLastInSequence={isLastInSequence}
            onOpenFilePath={handleToolCallOpenFile}
            standalone={options.standalone}
            maxDetailHeight={options.maxDetailHeight}
          />
        );
      },
      [context.cwd, resolvedServerId, setInlineDetailsExpanded, handleToolCallOpenFile],
    );

    // Read through a stable event so live group updates do not change the renderer identity
    // every tick; history hosts whose group changed are revised through `historyRowRevision`.
    const getToolCallGroup = useStableEvent((hostId: string) =>
      presentation.groupsByHostId.get(hostId),
    );
    const renderToolCallItem = useCallback(
      (
        layoutItem: StreamLayoutItem,
        item: Extract<StreamItem, { kind: "tool_call" | "thought" }>,
      ) => {
        const group = getToolCallGroup(item.id);
        if (!group) {
          return item.kind === "thought"
            ? renderThoughtItem(layoutItem, item)
            : renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        const expanded = expandedToolCallGroups.has(group.run.id);
        return (
          <OverviewToolCallGroupView
            group={group}
            expanded={expanded}
            isLastInSequence={layoutItem.isLastInToolSequence}
            onExpandedChange={setToolCallGroupExpanded}
          >
            {expanded
              ? group.run.calls.map((call, index) => (
                  <React.Fragment key={call.id}>
                    {call.kind === "thought" ? (
                      // Reasoning is grouped only while Expand thinking is off, so an opened
                      // group shows each thought as a closed row like any other call.
                      <ThoughtSlot
                        itemId={call.id}
                        text={call.text}
                        status={call.status}
                        isLastInSequence={index === group.run.calls.length - 1}
                        defaultExpanded={false}
                        maxDetailHeight={GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT}
                        standalone={false}
                        onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
                      />
                    ) : (
                      renderSingleToolCallItem(call, index === group.run.calls.length - 1, {
                        maxDetailHeight: GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT,
                        standalone: false,
                      })
                    )}
                  </React.Fragment>
                ))
              : null}
          </OverviewToolCallGroupView>
        );
      },
      [
        expandedToolCallGroups,
        renderThoughtItem,
        setInlineDetailsExpanded,
        getToolCallGroup,
        renderSingleToolCallItem,
        setToolCallGroupExpanded,
      ],
    );

    const renderStreamItemContent = useCallback(
      (row: StreamItem, layoutItem: StreamLayoutItem) => {
        // The viewport revises row identities. The summary belongs to the original layout item.
        const item = getResultVisibilitySummary(layoutItem.item) ?? row;
        switch (item.kind) {
          case "user_message":
            return renderUserMessageItem(layoutItem, item);

          case "assistant_message":
            return renderAssistantMessageItem(layoutItem, item);

          case "thought":
            return renderToolCallItem(layoutItem, item);

          case "tool_call":
            return renderToolCallItem(layoutItem, item);

          case "turn_summary":
            return (
              <TurnSummaryLine
                item={item}
                serverId={resolvedServerId}
                onExpandedChange={setTurnExpanded}
              />
            );

          case "notification":
            return <Notification level={item.level} message={item.message} />;

          case "todo_list":
            return <TodoListCard items={item.items} activity={item.activity} />;

          case "compaction":
            return (
              <CompactionMarker
                status={item.status}
                trigger={item.trigger}
                preTokens={item.preTokens}
              />
            );

          case "plugin":
            return (
              <PluginTimelineItemView agentId={agentId} item={item} serverId={resolvedServerId} />
            );

          default:
            return null;
        }
      },
      [
        agentId,
        renderUserMessageItem,
        renderAssistantMessageItem,
        renderToolCallItem,
        setTurnExpanded,
        resolvedServerId,
      ],
    );

    const layoutHistoryItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.history) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.history]);

    const layoutLiveHeadItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.liveHead) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.liveHead]);

    const resolveQuoteTopicByRowId = useStableEvent((rowId: string) =>
      getAssistantQuoteTopic(
        (layoutHistoryItemById.get(rowId) ?? layoutLiveHeadItemById.get(rowId))?.item,
      ),
    );
    const webSelectionProps = { resolveQuoteTopicByRowId };

    const {
      spawnTarget,
      handleForkAssistantTurn,
      handleForkInFlightTurn,
      onSpawnSubagentFromSelection,
    } = useStreamSubagentActions({
      serverId: resolvedServerId,
      agentId,
      context,
      toast,
      readOnly,
      selectionBoundary: {
        isTurnActive,
        historyItemById: layoutHistoryItemById,
        liveHeadItemById: layoutLiveHeadItemById,
        supportsTimelineCursor: supportsAgentForkContextCursor,
      },
    });
    const allowSubagentFork = spawnTarget?.mode ?? false;
    const bottomTurnFooterHost = streamLayout.auxiliaryTurnFooter;

    const renderStreamItem = useCallback<RenderStreamItem>(
      (item, layoutItem) => {
        const content = renderStreamItemContent(item, layoutItem);
        const row = renderStreamItemWithTurnFooter({
          content,
          layoutItem,
          turnIndent: getTurnIndent(layoutItem),
          strategy: streamRenderStrategy,
          supportsTimelineCursor: supportsAgentForkContextCursor,
          onForkAssistantTurn: readOnly ? undefined : handleForkAssistantTurn,
        });
        if (foldControl?.rowId !== item.id) return row;
        return (
          <>
            <MainHistoryFoldControl
              count={foldControl.count}
              collapsed={foldControl.collapsed}
              onToggle={toggleHistoryFold}
            />
            {row}
          </>
        );
      },
      [
        foldControl,
        getTurnIndent,
        handleForkAssistantTurn,
        readOnly,
        renderStreamItemContent,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
        toggleHistoryFold,
      ],
    );

    const pendingPermissionsNode = useMemo(
      () =>
        renderPendingPermissionsNode({
          pendingPermissions: pendingPermissionItems,
          client,
        }),
      [client, pendingPermissionItems],
    );
    const turnFooterNode = useMemo(
      () =>
        isTurnActive || bottomTurnFooterHost ? (
          <TurnFooter
            isRunning={isTurnActive}
            inFlightTurnStartedAt={baseRenderModel.turnTiming.runningStartedAt}
            host={bottomTurnFooterHost}
            strategy={streamRenderStrategy}
            supportsTimelineCursor={supportsAgentForkContextCursor}
            onForkAssistantTurn={readOnly ? undefined : handleForkAssistantTurn}
            onForkInFlightTurn={readOnly ? undefined : handleForkInFlightTurn}
          />
        ) : null,
      [
        handleForkAssistantTurn,
        handleForkInFlightTurn,
        readOnly,
        isTurnActive,
        baseRenderModel.turnTiming.runningStartedAt,
        bottomTurnFooterHost,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );
    const renderModel = useMemo<AgentStreamRenderModel>(() => {
      const visibleModel = withVisibleStreamHistory(baseRenderModel, visibleHistory, {
        platform: isWeb ? "web" : "native",
        isMobileBreakpoint: isMobile,
      });
      return {
        ...visibleModel,
        auxiliary: {
          pendingPermissions: pendingPermissionsNode,
          turnFooter: turnFooterNode,
        },
      };
    }, [baseRenderModel, isMobile, pendingPermissionsNode, turnFooterNode, visibleHistory]);

    const emptyStateStyle = useMemo(() => [stylesheet.emptyState, stylesheet.contentWrapper], []);
    const scrollToBottomOffset = resolveBottomOverlayControlOffset(bottomOverlayControlClearance);
    const listEmptyComponent = useMemo(
      () =>
        renderListEmptyComponent({
          renderModel,
          emptyStateStyle,
          emptyText: t("agentStream.empty"),
        }),
      [renderModel, emptyStateStyle, t],
    );

    const { boundary, auxiliary } = renderModel;

    const renderHistoryRow = useCallback(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutHistoryItemById,
          renderStreamItem,
          viewportRef,
        }),
      [layoutHistoryItemById, renderStreamItem],
    );

    const renderHistoryVirtualizedRow = useCallback<
      StreamSegmentRenderers["renderHistoryVirtualizedRow"]
    >((item) => renderHistoryRow(item), [renderHistoryRow]);
    const renderHistoryMountedRow = useCallback<StreamSegmentRenderers["renderHistoryMountedRow"]>(
      (item) => renderHistoryRow(item),
      [renderHistoryRow],
    );
    // useStableEvent keeps the function reference stable across flushes.
    // layoutLiveHeadItemById and renderStreamItem are read from the ref at call time,
    // so the live-head render always uses the latest layout without causing renderers
    // to be a new object on every text-chunk flush.
    const renderLiveHeadRow: StreamSegmentRenderers["renderLiveHeadRow"] = useStableEvent(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutLiveHeadItemById,
          renderStreamItem,
          viewportRef,
        }),
    );
    const renderLiveAuxiliary = useCallback<StreamSegmentRenderers["renderLiveAuxiliary"]>(() => {
      const existingTailSpacing =
        auxiliary.turnFooter && !auxiliary.pendingPermissions ? TURN_FOOTER_BOTTOM_SPACING : 0;
      const bottomOverlayInset = resolveBottomOverlayTailInset({
        requiredTailClearance: bottomOverlayTailClearance,
        existingTailSpacing,
      });
      return renderLiveAuxiliaryNode({
        pendingPermissions: auxiliary.pendingPermissions,
        turnFooter: auxiliary.turnFooter,
        bottomOverlayInset,
      });
    }, [auxiliary.pendingPermissions, auxiliary.turnFooter, bottomOverlayTailClearance]);

    const renderers = useMemo<StreamSegmentRenderers>(
      () => ({
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      }),
      [
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      ],
    );

    const streamScrollEnabled =
      !streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion() ||
      expandedInlineToolCallIds.size === 0;
    const { nestedItemIds } = presentation.turns;
    const historyRowRevision = useMemo(
      () => ({
        contentById: {
          has: (id: string) => presentation.historyGroupUpdatesByHostId.has(id),
        },
        displayStateById: {
          // An opened lone call also marks its future group open; that row stays unrevised
          // until a group actually forms there.
          has: (id: string) =>
            (expandedToolCallGroups.has(id) && getToolCallGroup(id) !== undefined) ||
            nestedItemIds.has(id),
        },
        globalDisplayState: isMobile,
      }),
      [
        expandedToolCallGroups,
        getToolCallGroup,
        isMobile,
        nestedItemIds,
        presentation.historyGroupUpdatesByHostId,
      ],
    );

    const reportItems = useMemo(
      () => [...presentation.sourceTail, ...presentation.sourceHead],
      [presentation.sourceHead, presentation.sourceTail],
    );
    const findItems = useMemo(
      () => [...presentation.searchableTail, ...presentation.searchableHead],
      [presentation.searchableHead, presentation.searchableTail],
    );
    const hiddenFindSeqs = useMemo(
      () => collectHiddenFindSeqs(presentation.hiddenSubagentReportIds, reportItems, timelineEpoch),
      [presentation.hiddenSubagentReportIds, reportItems, timelineEpoch],
    );
    const displayedRows = useMemo(
      () => [...visibleHistory, ...renderModel.segments.liveHead],
      [renderModel.segments.liveHead, visibleHistory],
    );
    const streamViewportHostRef = useRef<View | null>(null);
    const {
      subagentReports,
      highlightedSubagentReport,
      dockedLeftRailInset,
      activePromptBarGutters,
      activePromptBarBackdropLeft,
      onVisibleRowIdsChange: handleVisibleRowIdsChange,
    } = useTimelineSubagentReportsSection({
      subagentReportsConfig,
      hideSubagentReportsInStream: hideSubagentReports,
      isTurnActive,
      activeTurnId: effectiveTurnPresentation.turnId,
      isActive,
      resolvedServerId,
      agentId,
      presentation,
      mountedMessageIds,
      revealLoadedMessage,
      setToolCallGroupExpanded,
      scrollViewportToMessage,
      cancelTailRequest,
      handleTimelineHistoryLoadError,
      hasOlderTimeline: remoteHasOlder,
      isLoadingOlderTimeline: remoteIsLoadingOlder,
      loadOlderTimeline: loadRemoteOlder,
      reportItems,
      displayedRows,
      streamViewportHostRef,
      contentMaxWidth,
      outlineInset,
    });
    const handleReadingPositionChange = useStableEvent((rowId: string | null) => {
      const row =
        rowId === null
          ? undefined
          : (layoutHistoryItemById.get(rowId) ?? layoutLiveHeadItemById.get(rowId));
      chatOutline.reportReadingPosition(
        row?.item.timelineCursor?.seq ?? null,
        row?.item.kind === "user_message" &&
          !row.item.sender &&
          !getAgentSourcePresentation(row.item),
      );
    });

    const activePromptBar = createActivePromptBarSlots({
      prompts: chatOutline.prompts,
      activePrompt: chatOutline.activePrompt,
      contentMaxWidth,
      contentGutters: activePromptBarGutters,
      backdropLeft: activePromptBarBackdropLeft,
      isPromptLoaded,
      onJumpToPrompt: jumpToOutlinePrompt,
      canReturn: chatOutline.canReturn,
      returnPromptOrdinal: chatOutline.returnPromptOrdinal,
      onReturn: returnToOutlinePosition,
    });
    return (
      <ChatFind
        {...webFindProps}
        agentId={agentId}
        serverId={resolvedServerId}
        epoch={timelineEpoch}
        items={findItems}
        showAgentInteractions={showAgentInteractions}
        hideSubagentReportsInStream={hideSubagentReports}
        excludedSeqs={hiddenFindSeqs}
        viewportRef={viewportRef}
        revealLoadedMessage={revealFindMessage}
        visibleMessageIds={mountedMessageIds}
      >
        <ToolCallSheetProvider>
          <AllowSubagentForkContext.Provider value={allowSubagentFork}>
            <AssistantSelectionCopySurface
              {...webSelectionProps}
              style={stylesheet.container}
              serverId={resolvedServerId}
              workspaceId={context.workspaceId}
              agentId={agentId}
              canSubmitSelection={readOnly ? undefined : canSubmitSelection}
              subagentSpawnMode={spawnTarget?.mode}
              onSpawnSubagentFromSelection={onSpawnSubagentFromSelection}
            >
              <View ref={streamViewportHostRef} style={stylesheet.streamViewportHost}>
                <StreamExpansionProviders
                  toolCallExpansion={toolCallExpansion}
                  userMessageExpansion={userMessageExpansion}
                  assistantMessageExpansion={assistantMessageExpansion}
                  unreadSourceGroupId={unreadSourceGroupId}
                  highlightedSubagentReport={highlightedSubagentReport}
                >
                  <NativeReadingEpochContext.Provider value={timelineEpoch}>
                    {streamRenderStrategy.render({
                      readingRowReplacements,
                      agentId,
                      segments: renderModel.segments,
                      historyRowRevision,
                      liveHeadRowRevision: expandedToolCallGroups,
                      boundary,
                      renderers,
                      listEmptyComponent,
                      viewportRef,
                      routeBottomAnchorRequest,
                      isAuthoritativeHistoryReady,
                      isInitialHistoryLoading,
                      revealInitialHistory,
                      onNearBottomChange: nearBottom.set,
                      onReadingPositionChange: handleReadingPositionChange,
                      onVisibleRowIdsChange: handleVisibleRowIdsChange,
                      onNearHistoryStart: loadOlder,
                      isLoadingOlderHistory: isLoadingOlder,
                      hasOlderHistory: hasOlder,
                      olderHistoryProgressKey: progressKey,
                      scrollEnabled: streamScrollEnabled,
                      listStyle: stylesheet.list,
                      baseListContentContainerStyle: stylesheet.listContentContainer,
                      forwardListContentContainerStyle: stylesheet.forwardListContentContainer,
                      contentMaxWidth,
                      leftRailInset: dockedLeftRailInset,
                      outlineInset,
                    })}
                  </NativeReadingEpochContext.Provider>
                </StreamExpansionProviders>
                {renderSubagentReportsOverlay(subagentReports)}
                {renderChatOutlineRail(outlineInset, chatOutline, jumpToOutlinePrompt)}
                {activePromptBar.native}
                <ScrollToBottomButton
                  nearBottom={nearBottom}
                  isTimelineDetached={isTimelineDetached}
                  bottomOffset={scrollToBottomOffset}
                  onPress={scrollToBottom}
                  client={client}
                  serverId={resolvedServerId}
                  agentId={agentId}
                  timelineEpoch={timelineEpoch}
                  isActive={isActive}
                />
              </View>
            </AssistantSelectionCopySurface>
          </AllowSubagentForkContext.Provider>
        </ToolCallSheetProvider>
        {activePromptBar.web}
      </ChatFind>
    );
  },
);

function agentCapabilityFlagsEqual(
  left: AgentCapabilityFlags | undefined,
  right: AgentCapabilityFlags | undefined,
): boolean {
  return AGENT_CAPABILITY_FLAG_KEYS.every((key) => left?.[key] === right?.[key]);
}

function collectAgentProjectPlacementDiffs(
  left: AgentScreenAgent["projectPlacement"],
  right: AgentScreenAgent["projectPlacement"],
): string[] {
  const reasons: string[] = [];
  if (left?.checkout?.cwd !== right?.checkout?.cwd) {
    reasons.push("agent.projectPlacement.checkout.cwd");
  }
  if (left?.checkout?.isGit !== right?.checkout?.isGit) {
    reasons.push("agent.projectPlacement.checkout.isGit");
  }
  if (left?.projectName !== right?.projectName) {
    reasons.push("agent.projectPlacement.projectName");
  }
  if (left?.projectKey !== right?.projectKey) {
    reasons.push("agent.projectPlacement.projectKey");
  }
  return reasons;
}

function collectAgentSetupDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.provider !== right.provider) reasons.push("agent.provider");
  if (left.currentModeId !== right.currentModeId) reasons.push("agent.currentModeId");
  if (left.model !== right.model) reasons.push("agent.model");
  if (left.thinkingOptionId !== right.thinkingOptionId) {
    reasons.push("agent.thinkingOptionId");
  }
  if (left.runtimeInfo?.modeId !== right.runtimeInfo?.modeId) {
    reasons.push("agent.runtimeInfo.modeId");
  }
  if (left.runtimeInfo?.model !== right.runtimeInfo?.model) {
    reasons.push("agent.runtimeInfo.model");
  }
  if (left.runtimeInfo?.thinkingOptionId !== right.runtimeInfo?.thinkingOptionId) {
    reasons.push("agent.runtimeInfo.thinkingOptionId");
  }
  if (left.options !== right.options) reasons.push("agent.options");
  if (left.subagentDraftOptions !== right.subagentDraftOptions) {
    reasons.push("agent.subagentDraftOptions");
  }
  if (left.controls !== right.controls) reasons.push("agent.controls");
  return reasons;
}

function collectAgentScreenAgentDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.serverId !== right.serverId) reasons.push("agent.serverId");
  if (left.id !== right.id) reasons.push("agent.id");
  if (left.workspaceId !== right.workspaceId) reasons.push("agent.workspaceId");
  if (left.status !== right.status) reasons.push("agent.status");
  if (left.cwd !== right.cwd) reasons.push("agent.cwd");
  if (!agentCapabilityFlagsEqual(left.capabilities, right.capabilities)) {
    reasons.push("agent.capabilities");
  }
  if (left.lastError !== right.lastError) reasons.push("agent.lastError");
  reasons.push(...collectAgentSetupDiffs(left, right));
  reasons.push(...collectAgentProjectPlacementDiffs(left.projectPlacement, right.projectPlacement));
  return reasons;
}

function bottomAnchorRouteRequestsEqual(
  left: BottomAnchorRouteRequest | null | undefined,
  right: BottomAnchorRouteRequest | null | undefined,
): boolean {
  return (
    left?.agentId === right?.agentId &&
    left?.reason === right?.reason &&
    left?.requestKey === right?.requestKey
  );
}

function historyPaginationPropsEqual(
  left: AgentStreamViewProps["historyPagination"],
  right: AgentStreamViewProps["historyPagination"],
): boolean {
  return (
    left?.hasOlder === right?.hasOlder &&
    left?.isLoadingOlder === right?.isLoadingOlder &&
    left?.progressKey === right?.progressKey &&
    left?.onLoadOlder === right?.onLoadOlder
  );
}

function collectStreamDisplayDiffs(left: AgentStreamViewProps, right: AgentStreamViewProps) {
  const reasons: string[] = [];
  if (left.canOpenTimelineTopic !== right.canOpenTimelineTopic)
    reasons.push("canOpenTimelineTopic");
  if (left.showAgentInteractions !== right.showAgentInteractions)
    reasons.push("showAgentInteractions");
  if (left.hideSubagentReportsInStream !== right.hideSubagentReportsInStream)
    reasons.push("hideSubagentReportsInStream");
  if (left.timelineSubagentAnchors !== right.timelineSubagentAnchors)
    reasons.push("timelineSubagentAnchors");
  if (left.timelineSubagentTasks !== right.timelineSubagentTasks)
    reasons.push("timelineSubagentTasks");
  if (
    left.subagentReportsConfig?.workspaceId !== right.subagentReportsConfig?.workspaceId ||
    left.subagentReportsConfig?.workspaceHasTopic !==
      right.subagentReportsConfig?.workspaceHasTopic ||
    left.subagentReportsConfig?.isPaneFocused !== right.subagentReportsConfig?.isPaneFocused
  ) {
    reasons.push("subagentReportsConfig");
  }
  return reasons;
}

function agentStreamViewPropsEqual(
  left: AgentStreamViewProps,
  right: AgentStreamViewProps,
): boolean {
  const reasons: string[] = [];
  if (left.agentId !== right.agentId) reasons.push("agentId");
  if (left.serverId !== right.serverId) reasons.push("serverId");
  reasons.push(...collectAgentScreenAgentDiffs(left.context, right.context));
  if (left.streamItems !== right.streamItems) reasons.push("streamItems");
  if (left.streamHead !== right.streamHead) reasons.push("streamHead");
  if (left.pendingPermissions !== right.pendingPermissions) reasons.push("pendingPermissions");
  if (left.pendingMessageSubmissions !== right.pendingMessageSubmissions) {
    reasons.push("pendingMessageSubmissions");
  }
  if (left.turnPresentation !== right.turnPresentation) reasons.push("turnPresentation");
  if (
    !bottomAnchorRouteRequestsEqual(left.routeBottomAnchorRequest, right.routeBottomAnchorRequest)
  ) {
    reasons.push("routeBottomAnchorRequest");
  }
  if (left.isAuthoritativeHistoryReady !== right.isAuthoritativeHistoryReady) {
    reasons.push("isAuthoritativeHistoryReady");
  }
  if (left.isInitialHistoryLoading !== right.isInitialHistoryLoading) {
    reasons.push("isInitialHistoryLoading");
  }
  if (left.revealInitialHistory !== right.revealInitialHistory) {
    reasons.push("revealInitialHistory");
  }
  if (left.bottomOverlayTailClearance !== right.bottomOverlayTailClearance) {
    reasons.push("bottomOverlayTailClearance");
  }
  if (left.bottomOverlayControlClearance !== right.bottomOverlayControlClearance) {
    reasons.push("bottomOverlayControlClearance");
  }
  if (left.toast !== right.toast) reasons.push("toast");
  if (left.onOpenWorkspaceFile !== right.onOpenWorkspaceFile) reasons.push("onOpenWorkspaceFile");
  if (left.readOnly !== right.readOnly) reasons.push("readOnly");
  if (left.canSubmitSelection !== right.canSubmitSelection) reasons.push("canSubmitSelection");
  if (left.canOpenTimelineTopic !== right.canOpenTimelineTopic)
    reasons.push("canOpenTimelineTopic");
  reasons.push(...collectStreamDisplayDiffs(left, right));
  if (!historyPaginationPropsEqual(left.historyPagination, right.historyPagination)) {
    reasons.push("historyPagination");
  }
  recordRenderProfileReasons(`AgentStreamView:${right.agentId}`, reasons);
  return reasons.length === 0;
}

export const AgentStreamView = memo(AgentStreamViewComponent, agentStreamViewPropsEqual);
AgentStreamView.displayName = "AgentStreamView";

interface ToolCallSlotProps extends Omit<
  ComponentProps<typeof ToolCall>,
  "onInlineDetailsExpandedChange"
> {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
}

interface ThoughtSlotProps {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
  text: string;
  status: Extract<StreamItem, { kind: "thought" }>["status"];
  isLastInSequence: boolean;
  defaultExpanded: boolean;
  standalone?: boolean;
  maxDetailHeight?: number;
}

// Reasoning text is paced the same way assistant text is; see @/hooks/use-revealed-text.
function ThoughtSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  text,
  status,
  isLastInSequence,
  defaultExpanded,
  standalone,
  maxDetailHeight,
}: ThoughtSlotProps) {
  const revealedText = useRevealedText(text, status === "ready" ? "complete" : "streaming");
  return (
    <ToolCallSlot
      itemId={itemId}
      onInlineDetailsExpandedChangeByItemId={onInlineDetailsExpandedChangeByItemId}
      toolName="thinking"
      args={revealedText}
      status={status === "ready" ? "completed" : "executing"}
      isLastInSequence={isLastInSequence}
      defaultExpanded={defaultExpanded}
      standalone={standalone}
      maxDetailHeight={maxDetailHeight}
      forceInline={defaultExpanded}
    />
  );
}

function SubagentReportHighlightWrapper({
  itemId,
  children,
}: {
  itemId: string;
  children: ReactNode;
}) {
  const isHighlighted = useIsSubagentReportHighlighted(itemId);
  if (!isHighlighted) return children;
  return (
    <View style={stylesheet.highlightedSubagentReportRow} dataSet={HIGHLIGHTED_REPORT_DATASET}>
      {children}
    </View>
  );
}

function ToolCallSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  ...rest
}: ToolCallSlotProps) {
  const isHighlighted = useIsSubagentReportHighlighted(itemId);
  const handleExpandedChange = useCallback(
    (expanded: boolean) => onInlineDetailsExpandedChangeByItemId(itemId, expanded),
    [onInlineDetailsExpandedChangeByItemId, itemId],
  );
  const call = (
    <ToolCall {...rest} itemId={itemId} onInlineDetailsExpandedChange={handleExpandedChange} />
  );
  if (!isHighlighted) return call;
  return (
    <View style={stylesheet.highlightedSubagentReportRow} dataSet={HIGHLIGHTED_REPORT_DATASET}>
      {call}
    </View>
  );
}

const stylesheet = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minWidth: 0,
    backgroundColor: theme.colors.surface0,
  },
  streamViewportHost: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    position: "relative",
  },
  highlightedSubagentReportRow: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    marginHorizontal: -theme.spacing[2],
  },
  contentWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    minWidth: 0,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  listContentContainer: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
  },
  forwardListContentContainer: {
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  list: {
    flex: 1,
  },
  streamItemWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    minWidth: 0,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[12],
  },
  permissionsContainer: {
    gap: theme.spacing[2],
    minWidth: 0,
  },
  listHeaderContent: {
    gap: theme.spacing[3],
    minWidth: 0,
  },
  syncingIndicator: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
  },
  syncingIndicatorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  scrollToBottomContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  scrollToBottomButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
  },
  scrollToBottomIcon: {
    color: theme.colors.foreground,
  },
  newRepliesButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 42,
    borderRadius: theme.borderRadius.full,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface2,
    paddingHorizontal: theme.spacing[3],
    ...theme.shadow.sm,
  },
  newRepliesLabel: {
    color: theme.colors.accentBright,
    fontWeight: theme.fontWeight.medium,
    fontSize: theme.fontSize.sm,
  },
}));

interface StreamItemWrapperProps {
  gapBelow: number;
  turnIndent: TurnIndent;
  children: ReactNode;
}

function StreamItemWrapper({ gapBelow, turnIndent, children }: StreamItemWrapperProps) {
  const wrapperStyle = useMemo(
    () => [
      stylesheet.streamItemWrapper,
      { marginBottom: turnIndent === "nested" || turnIndent === "openedHost" ? 0 : gapBelow },
    ],
    [gapBelow, turnIndent],
  );
  const gapStyle = useMemo(() => ({ paddingBottom: gapBelow }), [gapBelow]);
  switch (turnIndent) {
    case "none":
    case "openedHost":
      return (
        <View style={wrapperStyle}>
          {children}
          {turnIndent === "openedHost" ? <IndentRail style={gapStyle} /> : null}
        </View>
      );
    case "nested":
      return (
        <View style={wrapperStyle}>
          <IndentRail style={gapStyle}>{children}</IndentRail>
        </View>
      );
    case "lastNested":
      return (
        <View style={wrapperStyle}>
          <IndentRail>{children}</IndentRail>
        </View>
      );
  }
}

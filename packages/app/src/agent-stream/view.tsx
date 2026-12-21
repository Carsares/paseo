import { PermissionRequestCard } from "./permission-request-card";
import { NativeReadingEpochContext } from "@/agent-stream/native-reading-position";
import { getAssistantQuoteTopic } from "@/assistant-selection-copy/composer-quote";
import { ChatFind, ChatFindExpansion } from "@/agent-stream/chat-find";
import React, {
  forwardRef,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";
import { shallow, useShallow } from "zustand/shallow";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  View,
  Text,
  Pressable,
  Platform,
  type LayoutChangeEvent,
  type LayoutRectangle,
  type StyleProp,
  type ViewStyle,
} from "react-native";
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
import { createStreamPresentation, keepsMainTimelineDetailVisible } from "./presentation";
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
} from "./agent-interactions";
import { TimelineQuoteTargetContext, UnreadAgentSourceContext } from "./source-header";
import { AgentSourceMessageRow } from "./source-message-row";
import { type AgentStreamRenderModel, buildAgentStreamRenderModel } from "./model";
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
import { cancelPendingFileLinkLookup } from "@/assistant-file-links/use-file-link";
import { useInlinePathFileManager } from "@/workspace/open-in-file-manager/outside-folder";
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
import { useQueryClient } from "@tanstack/react-query";
import { useHostFeature } from "@/runtime/host-features";
import type {
  TopicAnchorSummary,
  TopicThreadEntry,
  WorkspaceTaskSummary,
  WorkspaceTopicReadOutput,
  WorkspaceTopicReadSnapshot,
  WorkspaceTopicReadSummary,
} from "@getpaseo/protocol/messages";
import { classifyTopicCardReplies, projectTopicUnits, type TopicUnit } from "./topic-card/model";
import {
  ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES,
  ENTRY_VIEWPORT_AUTO_READ_RETRY_BACKOFF_MS,
  TOPIC_VIEWPORT_AUTO_READ_MS,
  TopicViewportReadCapContext,
  clampSeenTopicWatermark,
  type SeenTopicWatermark,
  type TopicViewportReadCap,
} from "./topic-card/use-topic-viewport-read";
import {
  markTopicReadOnHost,
  markWorkspaceTopicReadEntryOnHost,
  useWorkspaceTopicReadState,
} from "@/topic-read/queries";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type PendingTopicScrollTarget,
} from "@/stores/topic-stream-view-store";
import {
  parseNotificationTopicCoordinates,
  parsePermissionAttentionKey,
} from "@/notification-open/model";
import { getSubagentReportsCopy } from "@/i18n/domains/subagent-reports";
import {
  HighlightedSubagentReportContext,
  SubagentReportDockedRail,
  SubagentReportDrawer,
  resolveSubagentReportContentGutters,
  resolveVisibleReportIds,
  useIsSubagentReportHighlighted,
  useMeasuredPanelWidth,
  useResolvedSubagentReportsController,
  useSubagentReportsDirectoryEnabled,
  type SubagentReportEntry,
  type SubagentReportJumpLanding,
  type SubagentReportsController,
} from "./subagent-reports";
import { SubagentReportSavedSummary } from "./subagent-reports/directory-view";
import {
  extractSubagentReportCorrelationId,
  mergeThreadOnlyMainOutputs,
  planMainOutputReportJump,
  resolveVisibleUnreadMainOutputEntries,
} from "./subagent-reports/model";
import {
  buildSubagentReportLocatePlan,
  findLoadedAnchorItem,
  findLoadedQuestionByRootMessageId,
  findUniqueTimelineStreamItem,
  isPlainHumanPromptItem,
  locateAndMergeTimelineAnchor,
  matchesLocateAnchorEntryType,
  matchesMainMessageReference,
  planTimelineLocateWindowFetch,
  readSessionAppliedTimeline,
  type ResolvedTimelineLocateAnchor,
  type SubagentReportLocatePlan,
} from "./main-timeline-locate";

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

const PERMISSION_HIGHLIGHT_DURATION_MS = 1600;

function buildPermissionCardDataSet(
  permissionAgentId: string,
  isHighlighted: boolean,
): Record<string, string> {
  return isHighlighted
    ? { permissionHighlighted: "true", permissionAgentId }
    : { permissionAgentId };
}

export function renderPendingPermissionsNode(input: {
  pendingPermissions: readonly PendingPermission[];
  client: DaemonClient | null;
  agentId?: string;
  highlightedPermissionRequestId?: string | null;
}): ReactNode {
  if (input.pendingPermissions.length === 0) {
    return null;
  }
  return (
    <View style={stylesheet.permissionsContainer}>
      {input.pendingPermissions.map((permission) => {
        const isHighlighted =
          Boolean(input.highlightedPermissionRequestId) &&
          (!input.agentId || permission.agentId === input.agentId) &&
          permission.request.id === input.highlightedPermissionRequestId;
        const cardDataSet = buildPermissionCardDataSet(permission.agentId, isHighlighted);
        return (
          <View
            key={permission.key}
            testID={`permission-request-card-${permission.request.id}`}
            dataSet={cardDataSet}
            style={isHighlighted ? stylesheet.highlightedPermissionCard : undefined}
          >
            <PermissionRequestCard permission={permission} client={input.client} />
          </View>
        );
      })}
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
  notifyComposerUserEngagement(): void;
  beginMessageSubmit(): (() => void) | undefined;
}

type StreamPresentationResult = ReturnType<ReturnType<typeof createStreamPresentation>>;

function findLoadedTopicJumpItem(
  presentation: StreamPresentationResult,
  jump: NonNullable<ReturnType<typeof usePendingTopicMessageJump>>,
  isMainControl: boolean | undefined,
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
        (isMainControl
          ? find((item) => matchesMainMessageReference(item, jump.messageId))
          : undefined))
      : undefined)
  );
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
  onProgrammaticJump: () => void;
  isActive: boolean;
  isMainControl: boolean | undefined;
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
    isMainControl,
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
  const { onProgrammaticJump } = input;
  useLayoutEffect(() => {
    if (isActive && activeJumpId !== undefined) onProgrammaticJump();
  }, [activeJumpId, isActive, onProgrammaticJump]);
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
      isMainControl,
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
    isMainControl,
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
  /** Skips the height-limited preview for completed assistant conclusions. */
  expandConclusionsByDefault?: boolean;
  /** True when rendering the workspace's Main Control session timeline. */
  isMainControl?: boolean;
  timelineSubagentAnchors?: Parameters<typeof useTimelineSubagentIndex>[0]["anchors"];
  timelineSubagentTasks?: Parameters<typeof useTimelineSubagentIndex>[0]["tasks"];
  /** Enabled only for the current workspace's Main Session (both topic and legacy non-topic). */
  subagentReportsConfig?: {
    workspaceId: string;
    workspaceHasTopic: boolean;
    isPaneFocused: boolean;
    onFocusPane?: () => void;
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
  highlightedSubagentReport: SubagentReportsController["highlightedTarget"];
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

function findLoadedSubagentReportItem(
  presentation: StreamPresentationResult,
  report: SubagentReportEntry,
  resolvedServerId: string,
): StreamItem | undefined {
  if (report.streamItemId) {
    const exact = findUniqueTimelineStreamItem(
      presentation,
      (item) => item.id === report.streamItemId,
    );
    if (exact) return exact;
    // When an exact streamItemId is known, never map an offscreen report onto a different
    // loaded same-source row.
    return undefined;
  }
  if (report.streamMessageId) {
    const byMessage = findUniqueTimelineStreamItem(
      presentation,
      (item) =>
        getStreamItemMessageId(item) === report.streamMessageId &&
        streamItemMatchesReportSourceIdentity(item, report, resolvedServerId),
    );
    if (byMessage) return byMessage;
  }
  const correlationId = extractSubagentReportCorrelationId(report);
  if (correlationId) {
    const byCorrelation = findUniqueTimelineStreamItem(presentation, (item) => {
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
    return findUniqueTimelineStreamItem(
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

function resolveLoadedFallbackPromptItem(input: {
  loadedReportItem: StreamItem;
  report: Pick<SubagentReportEntry, "rootMessageId">;
  presentation: Pick<StreamPresentationResult, "sourceTail" | "sourceHead" | "tail" | "head">;
}): StreamItem | null {
  const { loadedReportItem, report, presentation } = input;
  const sourceTimeline = [...presentation.sourceTail, ...presentation.sourceHead];
  const reportIndex = sourceTimeline.findIndex((item) => item.id === loadedReportItem.id);
  if (reportIndex < 0) return null;
  const displayedMessageIds = new Set(
    [...presentation.tail, ...presentation.head].map(getStreamItemMessageId),
  );
  const rootMessageId =
    report.rootMessageId ??
    getAgentMessage(loadedReportItem)?.rootMessageId ??
    loadedReportItem.rootMessageId;
  return findConfirmedFallbackPrompt({
    sourceTimeline,
    loadedReportItem,
    reportIndex,
    rootMessageId,
    isDisplayable: (item) => displayedMessageIds.has(getStreamItemMessageId(item)),
  });
}

/**
 * Fallback landing target when raw subagent reports are hidden in the linear timeline and
 * authoritative server `completedReply` confirmation is unavailable (e.g. older hosts without
 * `agentTimelineLocate` or reports lacking a server-queryable identity).
 * Never guesses that a loaded assistant message is completed from client idle state alone;
 * lands explicitly on the confirmed human root prompt instead.
 */
export function resolveHiddenReportTimelineTarget(input: {
  loadedReportItem: StreamItem;
  report: Pick<SubagentReportEntry, "rootMessageId">;
  presentation: Pick<StreamPresentationResult, "sourceTail" | "sourceHead" | "tail" | "head">;
  isTurnActive: boolean;
  activeTurnId: string | null;
}): HiddenReportTimelineJumpTarget | null {
  const fallbackPrompt = resolveLoadedFallbackPromptItem({
    loadedReportItem: input.loadedReportItem,
    report: input.report,
    presentation: input.presentation,
  });
  return fallbackPrompt ? { kind: "user_prompt", item: fallbackPrompt } : null;
}

interface SubagentReportJumpCoords {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly agentId: string;
}

interface SubagentReportJumpEpochState {
  expectedEpoch: string | null;
  pendingOwnedEpoch: string | null;
  settled: boolean;
}

function readLiveTimelineEpoch(serverId: string, agentId: string): string | null {
  return (
    useSessionStore.getState().sessions[serverId]?.agentTimelineCursor.get(agentId)?.epoch ?? null
  );
}

function isJumpEpochAligned(
  state: SubagentReportJumpEpochState,
  liveEpoch: string | null,
): boolean {
  return (
    liveEpoch === state.expectedEpoch ||
    (state.pendingOwnedEpoch !== null && liveEpoch === state.pendingOwnedEpoch)
  );
}

function matchesJumpExpectedEpoch(
  epochState: SubagentReportJumpEpochState,
  candidateEpoch: string | undefined,
): boolean {
  return (
    epochState.expectedEpoch === null ||
    !candidateEpoch ||
    candidateEpoch === epochState.expectedEpoch
  );
}

function resolvePendingJumpTargetItem(input: {
  pendingJump: PendingSubagentReportJump;
  presentation: StreamPresentationResult;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
}): StreamItem | undefined {
  const { pendingJump, presentation, hideSubagentReportsInStream, isTurnActive, activeTurnId } =
    input;
  if (pendingJump.resolvedAnchor) {
    return findLoadedAnchorItem(presentation, pendingJump.resolvedAnchor);
  }
  if (pendingJump.resolvedLocalItemId) {
    return findUniqueTimelineStreamItem(
      presentation,
      (item) => item.id === pendingJump.resolvedLocalItemId,
    );
  }
  if (pendingJump.locatePlan) return undefined;
  const loadedItem = findLoadedSubagentReportItem(
    presentation,
    pendingJump.report,
    pendingJump.coords.serverId,
  );
  if (!loadedItem) return undefined;
  if (!hideSubagentReportsInStream) return loadedItem;
  return (
    resolveHiddenReportTimelineTarget({
      loadedReportItem: loadedItem,
      report: pendingJump.report,
      presentation,
      isTurnActive,
      activeTurnId,
    })?.item ?? undefined
  );
}

function scrollLoadedTimelineSubagentReport(input: {
  loadedItem: StreamItem;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  abortRef: React.MutableRefObject<AbortController | null>;
  isCurrentRequest: () => boolean;
  onOutcome: (outcome: "success" | "failed" | "cancelled") => void;
}): void {
  const {
    loadedItem,
    presentation,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollViewportToMessage,
    abortRef,
    isCurrentRequest,
    onOutcome,
  } = input;
  if (abortRef.current) return;
  if (!isCurrentRequest()) {
    onOutcome("cancelled");
    return;
  }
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
    if (request.signal.aborted || !isCurrentRequest() || !getIsAppActivelyFocused()) {
      onOutcome("cancelled");
      return;
    }
    onOutcome(landed ? "success" : "failed");
  };
  const attemptScroll = () => {
    if (request.signal.aborted) return;
    if (!isCurrentRequest()) {
      finish(false);
      return;
    }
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

function doesHostSupportTimelineLocate(serverId: string): boolean {
  const session = useSessionStore.getState().sessions[serverId];
  if (session?.serverInfo?.features?.agentTimelineLocate === true) return true;
  const client = getHostRuntimeStore().getClient(serverId);
  return client?.getLastServerInfoMessage?.()?.features?.agentTimelineLocate === true;
}

function isExactMainOutputFormalReply(item: StreamItem): boolean {
  return item.kind === "assistant_message" && !item.turnCanceled;
}

function hasDirectAnchorInEntries(
  entries: ReadonlyArray<{ seqEnd: number; item: { type: string } }>,
  located: ResolvedTimelineLocateAnchor,
): boolean {
  return entries.some(
    (entry) =>
      entry.seqEnd === located.anchor.seq &&
      matchesLocateAnchorEntryType(entry.item.type, located.anchor.kind),
  );
}

async function alignDirectAnchorEpoch(input: {
  serverId: string;
  agentId: string;
  located: ResolvedTimelineLocateAnchor;
  runtime: ReturnType<typeof getHostRuntimeStore>;
  isCurrentRequest: () => boolean;
  epochGuard: {
    onBeginOwnedEpochSwitch: (nextEpoch: string) => void;
    onCommitOwnedEpochSwitch: (nextEpoch: string) => void;
    onAbortOwnedEpochSwitch: () => void;
  };
}): Promise<"ready" | "aligned" | "error" | "cancelled"> {
  const { serverId, agentId, located, runtime, isCurrentRequest, epochGuard } = input;
  const beforeSnapshot = readSessionAppliedTimeline(serverId, agentId);
  if (!beforeSnapshot || beforeSnapshot.cursor?.epoch === located.epoch) return "aligned";

  let switched = false;
  try {
    const tailPage = await runtime.fetchAgentTimeline(serverId, agentId, planTimelineTailFetch(), {
      canApply: (candidate) => {
        const ok =
          isCurrentRequest() &&
          !candidate.error &&
          !candidate.staleCursor &&
          candidate.epoch === located.epoch;
        if (ok) {
          switched = true;
          epochGuard.onBeginOwnedEpochSwitch(located.epoch);
        }
        return ok;
      },
    });
    if (!isCurrentRequest()) {
      if (switched) epochGuard.onAbortOwnedEpochSwitch();
      return "cancelled";
    }
    if (!switched || tailPage.error || tailPage.epoch !== located.epoch) return "error";
    epochGuard.onCommitOwnedEpochSwitch(located.epoch);
  } catch {
    if (switched) epochGuard.onAbortOwnedEpochSwitch();
    return isCurrentRequest() ? "error" : "cancelled";
  }

  const afterSwitch = readSessionAppliedTimeline(serverId, agentId);
  const alreadyLoaded =
    afterSwitch?.cursor?.epoch === located.epoch &&
    Boolean(
      findLoadedAnchorItem(
        {
          sourceTail: afterSwitch.tail,
          sourceHead: afterSwitch.head,
          tail: afterSwitch.tail,
          head: afterSwitch.head,
        },
        located,
      ),
    );
  return alreadyLoaded ? "ready" : "aligned";
}

async function fetchAndMergeDirectTimelineAnchor(input: {
  serverId: string;
  agentId: string;
  located: ResolvedTimelineLocateAnchor;
  runtime: ReturnType<typeof getHostRuntimeStore>;
  isCurrentRequest: () => boolean;
  epochGuard: {
    onBeginOwnedEpochSwitch: (nextEpoch: string) => void;
    onCommitOwnedEpochSwitch: (nextEpoch: string) => void;
    onAbortOwnedEpochSwitch: () => void;
  };
}): Promise<"ready" | "not_found" | "error" | "cancelled"> {
  const { serverId, agentId, located, runtime, isCurrentRequest } = input;
  if (!isCurrentRequest()) return "cancelled";

  const aligned = await alignDirectAnchorEpoch(input);
  if (aligned !== "aligned") return aligned;
  if (!isCurrentRequest()) return "cancelled";

  let applied = false;
  let page: Awaited<ReturnType<typeof runtime.fetchAgentTimeline>>;
  try {
    page = await runtime.fetchAgentTimeline(
      serverId,
      agentId,
      planTimelineLocateWindowFetch(located),
      {
        canApply: (candidate) => {
          const snapshot = readSessionAppliedTimeline(serverId, agentId);
          const epochAligned = snapshot === null || snapshot.cursor?.epoch === located.epoch;
          const ok =
            isCurrentRequest() &&
            epochAligned &&
            !candidate.error &&
            !candidate.staleCursor &&
            !candidate.reset &&
            candidate.epoch === located.epoch &&
            hasDirectAnchorInEntries(candidate.entries, located);
          if (ok) applied = true;
          return ok;
        },
      },
    );
  } catch {
    return isCurrentRequest() ? "error" : "cancelled";
  }
  if (!isCurrentRequest()) return "cancelled";
  if (page.error || page.epoch !== located.epoch || page.staleCursor || page.reset) {
    return "error";
  }
  if (applied) return "ready";
  return hasDirectAnchorInEntries(page.entries, located) ? "error" : "not_found";
}

interface PendingSubagentReportJump {
  readonly requestId: number;
  readonly coords: SubagentReportJumpCoords;
  readonly epochState: SubagentReportJumpEpochState;
  readonly report: SubagentReportEntry;
  readonly onLanded: (landing?: SubagentReportJumpLanding) => void;
  readonly onUnavailable: () => boolean;
  readonly locatePlan: SubagentReportLocatePlan | null;
  readonly directAnchor: ResolvedTimelineLocateAnchor | null;
  readonly resolvedAnchor: ResolvedTimelineLocateAnchor | null;
  readonly resolvedLocalItemId: string | null;
  readonly landAsMainTarget: boolean;
  readonly markReadOnLand: boolean;
}

export type ReportJumpPlanDecision =
  | { status: "reject" }
  | { status: "update_host" }
  | {
      status: "run";
      needsRemoteLocate: boolean;
      locatePlan: SubagentReportLocatePlan | null;
      directAnchor: ResolvedTimelineLocateAnchor | null;
      resolvedLocalItemId: string | null;
      landAsMainTarget: boolean;
      markReadOnLand: boolean;
    };

function planMainOutputTimelineJumpDecision(input: {
  report: SubagentReportEntry;
  presentation: StreamPresentationResult;
  resolvedServerId: string;
  timelineEpoch: string | null;
  isFetchingThreadEntries: boolean;
}): ReportJumpPlanDecision {
  const { report, presentation, resolvedServerId, timelineEpoch } = input;
  const decision = planMainOutputReportJump({
    report,
    items: [
      ...presentation.sourceTail,
      ...presentation.sourceHead,
      ...presentation.tail,
      ...presentation.head,
    ],
    timelineEpoch,
    supportsTimelineLocate: doesHostSupportTimelineLocate(resolvedServerId),
    isFetchingThreadEntries: input.isFetchingThreadEntries,
  });
  if (decision.status !== "run") return decision;
  const reportIdentity = decision.locateReportId
    ? { reportId: decision.locateReportId }
    : { messageId: decision.locateMessageId ?? undefined };
  return {
    status: "run",
    needsRemoteLocate: decision.needsRemoteLocate,
    locatePlan:
      decision.locateReportId || decision.locateMessageId
        ? { reportIdentity, questionRootMessageId: null }
        : null,
    directAnchor: decision.directAnchor,
    resolvedLocalItemId: decision.resolvedLocalItemId,
    landAsMainTarget: true,
    markReadOnLand: decision.markReadOnLand,
  };
}

function planSubagentReportJump(input: {
  report: SubagentReportEntry;
  presentation: StreamPresentationResult;
  resolvedServerId: string;
  timelineEpoch: string | null;
  isFetchingThreadEntries: boolean;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
}): ReportJumpPlanDecision {
  const {
    report,
    presentation,
    resolvedServerId,
    timelineEpoch,
    hideSubagentReportsInStream,
    isTurnActive,
    activeTurnId,
  } = input;
  if (report.entrySource === "main_output") {
    return planMainOutputTimelineJumpDecision({
      report,
      presentation,
      resolvedServerId,
      timelineEpoch,
      isFetchingThreadEntries: input.isFetchingThreadEntries,
    });
  }
  const loadedItem = findLoadedSubagentReportItem(presentation, report, resolvedServerId);
  const supportsLocate = doesHostSupportTimelineLocate(resolvedServerId);

  if (loadedItem) {
    if (!hideSubagentReportsInStream) {
      return {
        status: "run",
        needsRemoteLocate: false,
        locatePlan: null,
        directAnchor: null,
        resolvedLocalItemId: loadedItem.id,
        landAsMainTarget: false,
        markReadOnLand: true,
      };
    }
    const plan = buildSubagentReportLocatePlan(report);
    if (supportsLocate && plan.reportIdentity) {
      // Loaded history entries do not carry server-side `completedReply` on the wire.
      // Ask `agent.timeline.locate` so an interrupted/refreshed partial assistant message
      // is never mistaken for a completed reply; already-loaded anchors skip window fetch.
      return {
        status: "run",
        needsRemoteLocate: true,
        locatePlan: plan,
        directAnchor: null,
        resolvedLocalItemId: null,
        landAsMainTarget: true,
        markReadOnLand: false,
      };
    }
    const target = resolveHiddenReportTimelineTarget({
      loadedReportItem: loadedItem,
      report,
      presentation,
      isTurnActive,
      activeTurnId,
    });
    if (target) {
      return {
        status: "run",
        needsRemoteLocate: false,
        locatePlan: null,
        directAnchor: null,
        resolvedLocalItemId: target.item.id,
        landAsMainTarget: true,
        markReadOnLand: false,
      };
    }
    const rootMessageId = report.rootMessageId?.trim() || null;
    if (!rootMessageId) return { status: "reject" };
    if (!supportsLocate) return { status: "update_host" };
    return {
      status: "run",
      needsRemoteLocate: true,
      locatePlan: { reportIdentity: null, questionRootMessageId: rootMessageId },
      directAnchor: null,
      resolvedLocalItemId: null,
      landAsMainTarget: true,
      markReadOnLand: false,
    };
  }

  const plan = buildSubagentReportLocatePlan(report);
  if (!plan.reportIdentity && !plan.questionRootMessageId) {
    return { status: "reject" };
  }
  if (!plan.reportIdentity && plan.questionRootMessageId) {
    const localQuestion = findLoadedQuestionByRootMessageId(
      presentation,
      plan.questionRootMessageId,
    );
    if (localQuestion) {
      return {
        status: "run",
        needsRemoteLocate: false,
        locatePlan: null,
        directAnchor: null,
        resolvedLocalItemId: localQuestion.id,
        landAsMainTarget: true,
        markReadOnLand: false,
      };
    }
  }
  if (!supportsLocate) return { status: "update_host" };
  return {
    status: "run",
    needsRemoteLocate: true,
    locatePlan: plan,
    directAnchor: null,
    resolvedLocalItemId: null,
    landAsMainTarget: true,
    markReadOnLand: false,
  };
}

function resolveHiddenReportFallbackPromptId(input: {
  report: SubagentReportEntry;
  serverId: string;
  presentation: StreamPresentationResult;
  expectedEpoch: string | null;
}): string | null {
  const { report, serverId, presentation, expectedEpoch } = input;
  if (report.entrySource === "main_output") return null;
  const loadedReport = findLoadedSubagentReportItem(presentation, report, serverId);
  const fallbackPrompt = loadedReport
    ? resolveLoadedFallbackPromptItem({
        loadedReportItem: loadedReport,
        report,
        presentation,
      })
    : null;
  if (
    !fallbackPrompt ||
    (expectedEpoch !== null &&
      fallbackPrompt.timelineCursor?.epoch &&
      fallbackPrompt.timelineCursor.epoch !== expectedEpoch)
  ) {
    return null;
  }
  return fallbackPrompt.id;
}

function useSubagentReportTimelineJump(input: {
  isActive: boolean;
  resolvedServerId: string;
  workspaceId: string;
  agentId: string;
  timelineEpoch: string | null;
  isFetchingThreadEntries: boolean;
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
  subscribeToScrollIntent: (listener: () => void) => () => void;
  cancelTailRequest: () => void;
  handleTimelineHistoryLoadError: () => void;
  handleUpdateHostForLocate: () => void;
  handleReportJumpNoTarget: () => void;
  handleReportJumpScrollFailed: () => void;
}) {
  const {
    isActive,
    resolvedServerId,
    workspaceId,
    agentId,
    timelineEpoch,
    hideSubagentReportsInStream,
    isTurnActive,
    activeTurnId,
    presentation,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollViewportToMessage,
    subscribeToScrollIntent,
    cancelTailRequest,
    handleTimelineHistoryLoadError,
    handleUpdateHostForLocate,
    handleReportJumpNoTarget,
    handleReportJumpScrollFailed,
  } = input;
  const [pendingJump, setPendingJump] = useState<PendingSubagentReportJump | null>(null);
  const counterRef = useRef(0);
  const inFlightRef = useRef<number | null>(null);
  const settledRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pendingJumpRef = useRef(pendingJump);
  pendingJumpRef.current = pendingJump;
  const presentationRef = useRef(presentation);
  presentationRef.current = presentation;
  const currentCoordsRef = useRef<SubagentReportJumpCoords>({
    serverId: resolvedServerId,
    workspaceId,
    agentId,
  });
  currentCoordsRef.current = { serverId: resolvedServerId, workspaceId, agentId };
  const [fetchTick, setFetchTick] = useState(0);

  const isJumpContextCurrent = useStableEvent((jump: PendingSubagentReportJump): boolean => {
    if (jump.epochState.settled || counterRef.current !== jump.requestId) return false;
    const coords = currentCoordsRef.current;
    if (
      coords.serverId !== jump.coords.serverId ||
      coords.workspaceId !== jump.coords.workspaceId ||
      coords.agentId !== jump.coords.agentId
    ) {
      return false;
    }
    return isJumpEpochAligned(
      jump.epochState,
      readLiveTimelineEpoch(jump.coords.serverId, jump.coords.agentId),
    );
  });

  const finishJump = useStableEvent(
    (
      jump: PendingSubagentReportJump,
      outcome: "success" | "no_target" | "failed" | "cancelled",
      onBeforeFinish?: () => void,
    ) => {
      if (jump.epochState.settled) return;
      jump.epochState.settled = true;
      jump.epochState.pendingOwnedEpoch = null;
      if (pendingJumpRef.current?.requestId === jump.requestId) {
        pendingJumpRef.current = null;
      }
      if (inFlightRef.current === jump.requestId) {
        inFlightRef.current = null;
      }
      if (counterRef.current === jump.requestId) {
        counterRef.current += 1;
      }
      setPendingJump((current) => (current?.requestId === jump.requestId ? null : current));
      if (outcome === "cancelled") return;
      if (outcome === "success" || !jump.onUnavailable()) onBeforeFinish?.();
    },
  );

  const cancelCurrentJump = useStableEvent(() => {
    const cancelled = pendingJumpRef.current;
    pendingJumpRef.current = null;
    counterRef.current += 1;
    inFlightRef.current = null;
    settledRef.current = null;
    const abort = abortRef.current;
    abortRef.current = null;
    abort?.abort();
    setPendingJump(null);
    if (cancelled && !cancelled.epochState.settled) {
      cancelled.epochState.settled = true;
      cancelled.epochState.pendingOwnedEpoch = null;
    }
  });

  const requestJump = useStableEvent(
    (
      report: SubagentReportEntry,
      onLanded: (landing?: SubagentReportJumpLanding) => void,
      onUnavailable: () => boolean,
    ): boolean | "pending" => {
      const superseded = pendingJumpRef.current;
      pendingJumpRef.current = null;
      cancelTailRequest();
      counterRef.current += 1;
      const abort = abortRef.current;
      abortRef.current = null;
      abort?.abort();
      inFlightRef.current = null;
      settledRef.current = null;
      if (superseded && !superseded.epochState.settled) {
        superseded.epochState.settled = true;
        superseded.epochState.pendingOwnedEpoch = null;
      }

      const decision = planSubagentReportJump({
        report,
        presentation,
        resolvedServerId,
        timelineEpoch,
        isFetchingThreadEntries: input.isFetchingThreadEntries,
        hideSubagentReportsInStream,
        isTurnActive,
        activeTurnId,
      });
      if (decision.status === "reject") {
        if (superseded) setPendingJump(null);
        if (!onUnavailable()) handleReportJumpNoTarget();
        return false;
      }
      if (decision.status === "update_host") {
        if (superseded) setPendingJump(null);
        if (!onUnavailable()) handleUpdateHostForLocate();
        return false;
      }
      const { locatePlan, directAnchor, resolvedLocalItemId, landAsMainTarget, markReadOnLand } =
        decision;
      const nextJump: PendingSubagentReportJump = {
        requestId: counterRef.current,
        coords: {
          serverId: resolvedServerId,
          workspaceId,
          agentId,
        },
        epochState: {
          expectedEpoch: readLiveTimelineEpoch(resolvedServerId, agentId),
          pendingOwnedEpoch: null,
          settled: false,
        },
        report,
        onLanded,
        onUnavailable,
        locatePlan,
        directAnchor,
        resolvedAnchor: null,
        resolvedLocalItemId,
        landAsMainTarget,
        markReadOnLand,
      };
      pendingJumpRef.current = nextJump;
      setPendingJump(nextJump);
      return "pending";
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
    cancelCurrentJump();
  }, [agentId, cancelCurrentJump, resolvedServerId, workspaceId]);

  useEffect(() => {
    if (!isActive && pendingJump) {
      cancelCurrentJump();
    }
  }, [cancelCurrentJump, isActive, pendingJump]);

  useEffect(() => {
    if (activeJumpId === undefined) return;
    const syncEpochOwnership = () => {
      const active = pendingJumpRef.current;
      if (!active || active.requestId !== activeJumpId || active.epochState.settled) return;
      const liveEpoch = readLiveTimelineEpoch(active.coords.serverId, active.coords.agentId);
      if (
        active.epochState.pendingOwnedEpoch !== null &&
        liveEpoch === active.epochState.pendingOwnedEpoch
      ) {
        active.epochState.expectedEpoch = liveEpoch;
        active.epochState.pendingOwnedEpoch = null;
        return;
      }
      if (liveEpoch !== active.epochState.expectedEpoch) {
        cancelCurrentJump();
      }
    };
    syncEpochOwnership();
    return useSessionStore.subscribe(syncEpochOwnership);
  }, [activeJumpId, cancelCurrentJump]);

  useEffect(() => {
    if (activeJumpId === undefined) return;
    return subscribeAppActiveFocus((focused) => {
      if (!focused) {
        cancelCurrentJump();
      }
    });
  }, [activeJumpId, cancelCurrentJump]);

  useEffect(() => {
    if (activeJumpId === undefined) return;
    return subscribeToScrollIntent(cancelCurrentJump);
  }, [activeJumpId, cancelCurrentJump, subscribeToScrollIntent]);

  useEffect(() => {
    return () => {
      const cancelled = pendingJumpRef.current;
      pendingJumpRef.current = null;
      counterRef.current += 1;
      inFlightRef.current = null;
      settledRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      if (cancelled && !cancelled.epochState.settled) {
        cancelled.epochState.settled = true;
        cancelled.epochState.pendingOwnedEpoch = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!pendingJump || !isActive) return;
    if (!isJumpContextCurrent(pendingJump)) {
      finishJump(pendingJump, "cancelled");
      return;
    }
    const {
      requestId,
      coords,
      epochState,
      report,
      onLanded,
      locatePlan,
      directAnchor,
      resolvedAnchor,
      landAsMainTarget,
      markReadOnLand,
    } = pendingJump;
    if (!matchesJumpExpectedEpoch(epochState, resolvedAnchor?.epoch)) {
      finishJump(pendingJump, "cancelled");
      return;
    }

    const targetItem = resolvePendingJumpTargetItem({
      pendingJump,
      presentation,
      hideSubagentReportsInStream,
      isTurnActive,
      activeTurnId,
    });

    if (targetItem) {
      if (!matchesJumpExpectedEpoch(epochState, targetItem.timelineCursor?.epoch)) {
        finishJump(pendingJump, "cancelled");
        return;
      }
      const landedItem = targetItem;
      scrollLoadedTimelineSubagentReport({
        loadedItem: landedItem,
        presentation,
        mountedMessageIds,
        revealLoadedMessage,
        setToolCallGroupExpanded,
        scrollViewportToMessage,
        abortRef,
        isCurrentRequest: () => isJumpContextCurrent(pendingJump),
        onOutcome: (outcome) => {
          if (outcome === "success") {
            if (
              !isJumpContextCurrent(pendingJump) ||
              epochState.pendingOwnedEpoch !== null ||
              !getIsAppActivelyFocused()
            ) {
              finishJump(pendingJump, "cancelled");
              return;
            }
            if (report.entrySource === "main_output" && !isExactMainOutputFormalReply(landedItem)) {
              finishJump(pendingJump, "no_target", handleReportJumpNoTarget);
              return;
            }
            finishJump(pendingJump, "success", () => {
              if (landAsMainTarget || hideSubagentReportsInStream) {
                onLanded({
                  highlightTarget: {
                    reportId: report.id,
                    streamItemId: landedItem.id,
                  },
                  markRead: markReadOnLand,
                });
              } else {
                onLanded();
              }
            });
            return;
          }
          if (outcome === "failed") {
            finishJump(pendingJump, "failed", handleReportJumpScrollFailed);
            return;
          }
          finishJump(pendingJump, "cancelled");
        },
      });
      return;
    }

    if (settledRef.current === requestId) {
      finishJump(pendingJump, "failed", handleTimelineHistoryLoadError);
      return;
    }

    if (!locatePlan && !directAnchor) {
      if (
        input.isFetchingThreadEntries &&
        report.entrySource === "main_output" &&
        report.threadEntryId &&
        pendingJump.resolvedLocalItemId === `thread:${report.threadEntryId}`
      )
        return;
      finishJump(pendingJump, "no_target", handleReportJumpNoTarget);
      return;
    }

    if (inFlightRef.current !== requestId) {
      inFlightRef.current = requestId;
      const runtime = getHostRuntimeStore();
      const client = runtime.getClient(coords.serverId);
      const isCurrentRequest = () => isJumpContextCurrent(pendingJump);
      const ownedEpochGuard = {
        expectedEpoch: epochState.expectedEpoch,
        onBeginOwnedEpochSwitch: (nextEpoch: string) => {
          if (!isJumpContextCurrent(pendingJump)) return;
          epochState.pendingOwnedEpoch = nextEpoch;
        },
        onCommitOwnedEpochSwitch: (nextEpoch: string) => {
          if (epochState.settled || counterRef.current !== requestId) return;
          epochState.expectedEpoch = nextEpoch;
          epochState.pendingOwnedEpoch = null;
        },
        onAbortOwnedEpochSwitch: () => {
          if (epochState.settled || counterRef.current !== requestId) return;
          epochState.pendingOwnedEpoch = null;
        },
      };
      void (async () => {
        const result = directAnchor
          ? await fetchAndMergeDirectTimelineAnchor({
              serverId: coords.serverId,
              agentId: coords.agentId,
              located: directAnchor,
              runtime,
              isCurrentRequest,
              epochGuard: ownedEpochGuard,
            }).then((status) =>
              status === "ready"
                ? ({ status: "ready", located: directAnchor } as const)
                : { status },
            )
          : await locateAndMergeTimelineAnchor({
              serverId: coords.serverId,
              agentId: coords.agentId,
              plan: locatePlan!,
              supportsLocate: doesHostSupportTimelineLocate(coords.serverId),
              client,
              runtime,
              getPresentation: () => presentationRef.current,
              isCurrentRequest,
              epochGuard: ownedEpochGuard,
            });
        if (inFlightRef.current === requestId) inFlightRef.current = null;
        if (!isCurrentRequest() || result.status === "cancelled") {
          finishJump(pendingJump, "cancelled");
          return;
        }
        if (result.status === "ready") {
          if (
            report.entrySource === "main_output" &&
            result.located.anchor.kind !== "assistant_reply"
          ) {
            finishJump(pendingJump, "no_target", handleReportJumpNoTarget);
            return;
          }
          settledRef.current = requestId;
          setPendingJump((current) =>
            current?.requestId === requestId
              ? { ...current, resolvedAnchor: result.located, landAsMainTarget: true }
              : current,
          );
          setFetchTick((value) => value + 1);
          return;
        }
        if (result.status === "loaded_local") {
          if (report.entrySource === "main_output" && !isExactMainOutputFormalReply(result.item)) {
            finishJump(pendingJump, "no_target", handleReportJumpNoTarget);
            return;
          }
          settledRef.current = requestId;
          setPendingJump((current) =>
            current?.requestId === requestId
              ? { ...current, resolvedLocalItemId: result.item.id, landAsMainTarget: true }
              : current,
          );
          setFetchTick((value) => value + 1);
          return;
        }
        if (result.status === "not_found" && hideSubagentReportsInStream) {
          // Server confirmed there is no completedReply for this report (e.g., interrupted turn
          // left partial assistant text) and no rootMessageId anchor was found. Fall back ONLY
          // to a confirmed same-turn human prompt for hidden raw subagent reports — never for
          // server-backed main_output entries and never to partial assistant text.
          const fallbackPromptId = resolveHiddenReportFallbackPromptId({
            report,
            serverId: coords.serverId,
            presentation: presentationRef.current,
            expectedEpoch: epochState.expectedEpoch,
          });
          if (fallbackPromptId) {
            settledRef.current = requestId;
            setPendingJump((current) =>
              current?.requestId === requestId
                ? { ...current, resolvedLocalItemId: fallbackPromptId, landAsMainTarget: true }
                : current,
            );
            setFetchTick((value) => value + 1);
            return;
          }
        }
        if (result.status === "not_found") {
          finishJump(pendingJump, "no_target", handleReportJumpNoTarget);
          return;
        }
        if (result.status === "update_host") {
          finishJump(pendingJump, "failed", handleUpdateHostForLocate);
          return;
        }
        finishJump(pendingJump, "failed", handleTimelineHistoryLoadError);
      })();
    }
  }, [
    activeTurnId,
    agentId,
    fetchTick,
    finishJump,
    handleReportJumpNoTarget,
    handleReportJumpScrollFailed,
    handleTimelineHistoryLoadError,
    handleUpdateHostForLocate,
    hideSubagentReportsInStream,
    isActive,
    input.isFetchingThreadEntries,
    isJumpContextCurrent,
    isTurnActive,
    mountedMessageIds,
    pendingJump,
    presentation,
    resolvedServerId,
    revealLoadedMessage,
    scrollViewportToMessage,
    setToolCallGroupExpanded,
  ]);

  return requestJump;
}

function findNotificationReportEntry(
  reports: readonly SubagentReportEntry[],
  itemId: string,
): SubagentReportEntry | undefined {
  const normalized = itemId.trim();
  if (!normalized) return undefined;
  const threadEntryId = normalized.startsWith("thread:") ? normalized.slice(7).trim() : undefined;
  const streamItemId = normalized.startsWith("stream:") ? normalized.slice(7).trim() : undefined;
  return reports.find(
    (report) =>
      report.id === normalized ||
      (threadEntryId !== undefined && report.threadEntryId === threadEntryId) ||
      (streamItemId !== undefined && report.streamItemId === streamItemId),
  );
}

function resolvePendingTopicScrollRootMessageId(input: {
  pendingScroll: { topicKey: string; rootMessageId?: string; taskId?: string };
  timelineSubagentTasks?: Parameters<typeof useTimelineSubagentIndex>[0]["tasks"];
  timelineSubagentAnchors?: Parameters<typeof useTimelineSubagentIndex>[0]["anchors"];
  subagentReports?: readonly SubagentReportEntry[];
  permissionTargetAgentId?: string;
}): string | undefined {
  const {
    pendingScroll,
    timelineSubagentTasks,
    timelineSubagentAnchors,
    subagentReports,
    permissionTargetAgentId,
  } = input;
  const parsedTopic = parseNotificationTopicCoordinates(pendingScroll.topicKey);
  const direct = pendingScroll.rootMessageId?.trim() || parsedTopic.rootMessageId;
  if (direct) return direct;
  const taskId = pendingScroll.taskId?.trim() || parsedTopic.taskId;
  if (taskId) {
    const matchingTasks = (timelineSubagentTasks ?? []).filter(
      (task) => task.taskId === taskId && task.rootMessageId,
    );
    if (matchingTasks.length === 1) return matchingTasks[0]!.rootMessageId;
    const matchingAnchors = (timelineSubagentAnchors ?? []).filter(
      (anchor) => anchor.taskId === taskId && anchor.rootMessageId,
    );
    if (matchingAnchors.length === 1) return matchingAnchors[0]!.rootMessageId;
    const matchingReportRoots = new Set(
      (subagentReports ?? [])
        .filter(
          (report) =>
            (report.taskId === taskId || report.topicKey === pendingScroll.topicKey) &&
            report.rootMessageId?.trim(),
        )
        .map((report) => report.rootMessageId!.trim()),
    );
    if (matchingReportRoots.size === 1) return [...matchingReportRoots][0];
  }
  if (permissionTargetAgentId) {
    const matchingByLead = (timelineSubagentTasks ?? []).filter(
      (task) => task.leadAgentId === permissionTargetAgentId && task.rootMessageId,
    );
    if (matchingByLead.length === 1) return matchingByLead[0]!.rootMessageId;
  }
  return undefined;
}

function scrollLoadedPendingTopicItem(input: {
  loadedItem: StreamItem;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  cancelTailRequest: () => void;
  abortRef: React.MutableRefObject<AbortController | null>;
  finish: () => void;
}): void {
  const {
    loadedItem,
    presentation,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollViewportToMessage,
    cancelTailRequest,
    abortRef,
    finish,
  } = input;
  if (abortRef.current) return;
  cancelTailRequest();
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
  const controller = new AbortController();
  abortRef.current = controller;
  let retryFrame: number | undefined;
  let attempts = 0;
  const settle = () => {
    if (abortRef.current === controller) abortRef.current = null;
    if (!controller.signal.aborted) finish();
  };
  const attemptScroll = () => {
    if (controller.signal.aborted) return;
    if (
      scrollViewportToMessage(scrollRowMessageId, {
        signal: controller.signal,
        onSettled: settle,
      })
    ) {
      return;
    }
    if (++attempts < 24) retryFrame = requestAnimationFrame(attemptScroll);
    else settle();
  };
  controller.signal.addEventListener(
    "abort",
    () => {
      if (retryFrame !== undefined) cancelAnimationFrame(retryFrame);
    },
    { once: true },
  );
  attemptScroll();
}

function useHighlightedPermissionRequest(serverId: string, agentId: string) {
  const [highlightedPermissionRequestId, setHighlightedPermissionRequestId] = useState<
    string | null
  >(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    setHighlightedPermissionRequestId(null);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clear();
  }, [agentId, clear, serverId]);

  useEffect(() => clear, [clear]);

  const trigger = useCallback((requestId: string) => {
    setHighlightedPermissionRequestId(requestId);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setHighlightedPermissionRequestId(null);
      timerRef.current = null;
    }, PERMISSION_HIGHLIGHT_DURATION_MS);
  }, []);

  return { highlightedPermissionRequestId, triggerPermissionHighlight: trigger };
}

function buildPendingTopicLocatePlan(
  matchedNotificationReport: SubagentReportEntry | undefined,
  rootMessageId: string | undefined,
): SubagentReportLocatePlan | null {
  if (matchedNotificationReport) {
    return buildSubagentReportLocatePlan({
      ...matchedNotificationReport,
      rootMessageId: matchedNotificationReport.rootMessageId ?? rootMessageId,
    });
  }
  if (rootMessageId) {
    return { reportIdentity: null, questionRootMessageId: rootMessageId };
  }
  return null;
}

function resolvePendingTopicHighlightId(
  matchedNotificationReport: SubagentReportEntry | undefined,
  parsedPermission: ReturnType<typeof parsePermissionAttentionKey>,
): string | null {
  if (matchedNotificationReport) return matchedNotificationReport.id;
  if (parsedPermission) return `permission:${parsedPermission.sourceRequestId}`;
  return null;
}

function findLoadedPendingTopicItem(input: {
  presentation: StreamPresentationResult;
  locatedForRequest: ResolvedTimelineLocateAnchor | null;
  resolvedLocalId: string | null;
  matchedNotificationReport: SubagentReportEntry | undefined;
  plan: SubagentReportLocatePlan;
  resolvedServerId: string;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
}): StreamItem | undefined {
  const {
    presentation,
    locatedForRequest,
    resolvedLocalId,
    matchedNotificationReport,
    plan,
    resolvedServerId,
    hideSubagentReportsInStream,
    isTurnActive,
    activeTurnId,
  } = input;
  if (locatedForRequest) {
    return findLoadedAnchorItem(presentation, locatedForRequest);
  }
  if (resolvedLocalId) {
    return findUniqueTimelineStreamItem(presentation, (item) => item.id === resolvedLocalId);
  }
  if (matchedNotificationReport) {
    const loadedReport = findLoadedSubagentReportItem(
      presentation,
      matchedNotificationReport,
      resolvedServerId,
    );
    if (loadedReport) {
      if (!hideSubagentReportsInStream) return loadedReport;
      if (!doesHostSupportTimelineLocate(resolvedServerId) || !plan.reportIdentity) {
        return resolveHiddenReportTimelineTarget({
          loadedReportItem: loadedReport,
          report: matchedNotificationReport,
          presentation,
          isTurnActive,
          activeTurnId,
        })?.item;
      }
      return undefined;
    }
    if (!plan.reportIdentity && plan.questionRootMessageId) {
      return findLoadedQuestionByRootMessageId(presentation, plan.questionRootMessageId);
    }
    return undefined;
  }
  if (plan.questionRootMessageId) {
    return findLoadedQuestionByRootMessageId(presentation, plan.questionRootMessageId);
  }
  return undefined;
}

function findFallbackPromptForPendingReport(input: {
  presentation: StreamPresentationResult;
  matchedNotificationReport: SubagentReportEntry | undefined;
  hideSubagentReportsInStream: boolean;
  resolvedServerId: string;
}): StreamItem | null {
  const { presentation, matchedNotificationReport, hideSubagentReportsInStream, resolvedServerId } =
    input;
  if (!matchedNotificationReport || !hideSubagentReportsInStream) return null;
  const loadedReport = findLoadedSubagentReportItem(
    presentation,
    matchedNotificationReport,
    resolvedServerId,
  );
  if (!loadedReport) return null;
  return resolveLoadedFallbackPromptItem({
    loadedReportItem: loadedReport,
    report: matchedNotificationReport,
    presentation,
  });
}

function shouldProcessPendingTopicScroll(input: {
  isActive: boolean;
  isMainControl: boolean | undefined;
  workspaceId: string | null | undefined;
  paneTabId: string | undefined;
  pending: PendingTopicScrollTarget | null;
}): input is {
  isActive: boolean;
  isMainControl: boolean | undefined;
  workspaceId: string | null | undefined;
  paneTabId: string | undefined;
  pending: PendingTopicScrollTarget;
} {
  const { isActive, isMainControl, workspaceId, paneTabId, pending } = input;
  if (!isActive || !pending) return false;
  if (!isMainControl && pending.attention?.kind !== "permission") return false;
  if (pending.workspaceId && workspaceId && pending.workspaceId !== workspaceId) return false;
  if (pending.tabId && paneTabId && pending.tabId !== paneTabId) return false;
  return true;
}

function findMatchingLivePermission(
  parsedPermission: ReturnType<typeof parsePermissionAttentionKey>,
  resolvedServerId: string,
  agentId: string,
  pendingPermissionItems: readonly PendingPermission[],
): PendingPermission | undefined {
  if (
    !parsedPermission ||
    parsedPermission.serverId !== resolvedServerId ||
    parsedPermission.targetAgentId !== agentId
  ) {
    return undefined;
  }
  return pendingPermissionItems.find(
    (perm) => perm.agentId === agentId && perm.request.id === parsedPermission.sourceRequestId,
  );
}

async function runPendingTopicRemoteLocate(input: {
  requestId: number;
  agentKey: string;
  resolvedServerId: string;
  agentId: string;
  plan: SubagentReportLocatePlan;
  matchedNotificationReport: SubagentReportEntry | undefined;
  hideSubagentReportsInStream: boolean;
  presentationRef: RefObject<StreamPresentationResult>;
  inFlightRef: RefObject<number | null>;
  settledRef: RefObject<number | null>;
  resolvedAnchorRef: RefObject<{ requestId: number; located: ResolvedTimelineLocateAnchor } | null>;
  resolvedLocalItemIdRef: RefObject<{ requestId: number; itemId: string } | null>;
  setFetchTick: Dispatch<SetStateAction<number>>;
  handleUpdateHostForLocate: () => void;
  handleTimelineHistoryLoadError: () => void;
  finish: () => void;
}): Promise<void> {
  const {
    requestId,
    agentKey,
    resolvedServerId,
    agentId,
    plan,
    matchedNotificationReport,
    hideSubagentReportsInStream,
    presentationRef,
    inFlightRef,
    settledRef,
    resolvedAnchorRef,
    resolvedLocalItemIdRef,
    setFetchTick,
    handleUpdateHostForLocate,
    handleTimelineHistoryLoadError,
    finish,
  } = input;
  const runtime = getHostRuntimeStore();
  const client = runtime.getClient(resolvedServerId);
  const isCurrentRequest = () =>
    useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.requestId ===
    requestId;
  const result = await locateAndMergeTimelineAnchor({
    serverId: resolvedServerId,
    agentId,
    plan,
    supportsLocate: doesHostSupportTimelineLocate(resolvedServerId),
    client,
    runtime,
    getPresentation: () => presentationRef.current,
    isCurrentRequest,
  });
  if (inFlightRef.current === requestId) inFlightRef.current = null;
  if (!isCurrentRequest() || result.status === "cancelled") return;
  if (result.status === "ready") {
    settledRef.current = requestId;
    resolvedAnchorRef.current = { requestId, located: result.located };
    setFetchTick((value) => value + 1);
    return;
  }
  if (result.status === "loaded_local") {
    settledRef.current = requestId;
    resolvedLocalItemIdRef.current = { requestId, itemId: result.item.id };
    setFetchTick((value) => value + 1);
    return;
  }
  if (result.status === "not_found") {
    const fallbackPrompt = findFallbackPromptForPendingReport({
      presentation: presentationRef.current,
      matchedNotificationReport,
      hideSubagentReportsInStream,
      resolvedServerId,
    });
    if (fallbackPrompt) {
      settledRef.current = requestId;
      resolvedLocalItemIdRef.current = { requestId, itemId: fallbackPrompt.id };
      setFetchTick((value) => value + 1);
      return;
    }
  }
  if (result.status === "update_host") {
    handleUpdateHostForLocate();
  } else if (result.status === "error") {
    handleTimelineHistoryLoadError();
  }
  finish();
}

type PendingTopicPlanPreparation =
  | { status: "wait" }
  | { status: "done" }
  | {
      status: "ready";
      plan: SubagentReportLocatePlan;
      matchedNotificationReport: SubagentReportEntry | undefined;
    };

function preparePendingTopicLocatePlan(input: {
  activePending: PendingTopicScrollTarget;
  subagentReports: readonly SubagentReportEntry[];
  isLoadingThreadEntries: boolean;
  timelineSubagentTasks: AgentStreamViewProps["timelineSubagentTasks"];
  timelineSubagentAnchors: AgentStreamViewProps["timelineSubagentAnchors"];
  parsedPermission: ReturnType<typeof parsePermissionAttentionKey>;
}): PendingTopicPlanPreparation {
  const {
    activePending,
    subagentReports,
    isLoadingThreadEntries,
    timelineSubagentTasks,
    timelineSubagentAnchors,
    parsedPermission,
  } = input;
  const { attention } = activePending;
  const matchedNotificationReport =
    attention?.kind === "reply"
      ? findNotificationReportEntry(subagentReports, attention.itemId)
      : undefined;
  if (attention?.kind === "reply" && !matchedNotificationReport && isLoadingThreadEntries) {
    return { status: "wait" };
  }
  const rootMessageId =
    matchedNotificationReport?.rootMessageId?.trim() ||
    resolvePendingTopicScrollRootMessageId({
      pendingScroll: activePending,
      timelineSubagentTasks,
      timelineSubagentAnchors,
      subagentReports,
      permissionTargetAgentId: parsedPermission?.targetAgentId,
    });
  const plan = buildPendingTopicLocatePlan(matchedNotificationReport, rootMessageId);
  if (!plan || (!plan.reportIdentity && !plan.questionRootMessageId)) {
    return isLoadingThreadEntries ? { status: "wait" } : { status: "done" };
  }
  return { status: "ready", plan, matchedNotificationReport };
}

function handlePermissionPendingTopicAttention(input: {
  parsedPermission: ReturnType<typeof parsePermissionAttentionKey>;
  resolvedServerId: string;
  agentId: string;
  pendingPermissionItems: readonly PendingPermission[];
  isInitialHistoryLoading: boolean;
  cancelTailRequest: () => void;
  scrollToBottom: () => void;
  triggerPermissionHighlight: (requestId: string) => void;
  finish: () => void;
}): void {
  const {
    parsedPermission,
    resolvedServerId,
    agentId,
    pendingPermissionItems,
    isInitialHistoryLoading,
    cancelTailRequest,
    scrollToBottom,
    triggerPermissionHighlight,
    finish,
  } = input;
  const livePermission = findMatchingLivePermission(
    parsedPermission,
    resolvedServerId,
    agentId,
    pendingPermissionItems,
  );
  if (livePermission) {
    cancelTailRequest();
    scrollToBottom();
    triggerPermissionHighlight(livePermission.request.id);
    finish();
    return;
  }
  // Strict (serverId, targetAgentId, sourceRequestId) contract: never highlight another agent's
  // card or fall back to highlighting a user prompt when a permission card was targeted.
  const targetsThisAgent =
    parsedPermission !== null &&
    parsedPermission.serverId === resolvedServerId &&
    parsedPermission.targetAgentId === agentId;
  if (targetsThisAgent && isInitialHistoryLoading) {
    return;
  }
  finish();
}

function usePendingTopicScrollEffect(input: {
  onProgrammaticJump: () => void;
  isMainControl: boolean | undefined;
  isActive: boolean;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
  resolvedServerId: string;
  workspaceId: string | null | undefined;
  agentId: string;
  presentation: StreamPresentationResult;
  pendingPermissionItems: readonly PendingPermission[];
  subagentReports: readonly SubagentReportEntry[];
  isLoadingThreadEntries: boolean;
  isInitialHistoryLoading: boolean;
  triggerReportHighlight: (target: { reportId: string; streamItemId?: string }) => void;
  triggerPermissionHighlight: (requestId: string) => void;
  timelineSubagentAnchors?: AgentStreamViewProps["timelineSubagentAnchors"];
  timelineSubagentTasks?: AgentStreamViewProps["timelineSubagentTasks"];
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollToBottom: () => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  cancelTailRequest: () => void;
  handleTimelineHistoryLoadError: () => void;
  handleUpdateHostForLocate: () => void;
}) {
  const {
    isMainControl,
    isActive,
    hideSubagentReportsInStream,
    isTurnActive,
    activeTurnId,
    resolvedServerId,
    workspaceId,
    agentId,
    presentation,
    pendingPermissionItems,
    subagentReports,
    isLoadingThreadEntries,
    isInitialHistoryLoading,
    triggerReportHighlight,
    triggerPermissionHighlight,
    timelineSubagentAnchors,
    timelineSubagentTasks,
    mountedMessageIds,
    revealLoadedMessage,
    setToolCallGroupExpanded,
    scrollToBottom,
    scrollViewportToMessage,
    cancelTailRequest,
    handleTimelineHistoryLoadError,
    handleUpdateHostForLocate,
  } = input;
  const paneContext = useOptionalPaneContext();
  const agentKey = buildTopicAgentKey(resolvedServerId, agentId);
  const pendingScroll = useTopicStreamViewStore((state) => {
    const pending = state.pendingScrollTopicByAgentKey[agentKey] ?? null;
    if (!pending) return null;
    if (isMainControl) return pending;
    return pending.attention?.kind === "permission" ? pending : null;
  });
  const inFlightRef = useRef<number | null>(null);
  const settledRef = useRef<number | null>(null);
  const resolvedAnchorRef = useRef<{
    requestId: number;
    located: ResolvedTimelineLocateAnchor;
  } | null>(null);
  const resolvedLocalItemIdRef = useRef<{
    requestId: number;
    itemId: string;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const presentationRef = useRef(presentation);
  presentationRef.current = presentation;
  const [fetchTick, setFetchTick] = useState(0);
  const scrollInput = {
    isActive,
    isMainControl,
    workspaceId,
    paneTabId: paneContext?.tabId,
    pending: pendingScroll,
  };
  const activePending = shouldProcessPendingTopicScroll(scrollInput) ? scrollInput.pending : null;
  const activeRequestId = activePending?.requestId;
  const { onProgrammaticJump } = input;
  useLayoutEffect(() => {
    if (activeRequestId !== undefined) onProgrammaticJump();
  }, [activeRequestId, onProgrammaticJump]);

  useEffect(
    () => () => {
      const abort = abortRef.current;
      abortRef.current = null;
      abort?.abort();
    },
    [isActive, activeRequestId],
  );

  useEffect(() => {
    inFlightRef.current = null;
    settledRef.current = null;
    resolvedAnchorRef.current = null;
    resolvedLocalItemIdRef.current = null;
  }, [agentId, resolvedServerId]);

  useEffect(() => {
    if (!activePending) return;
    const { requestId, attention } = activePending;
    const finish = () => {
      if (resolvedAnchorRef.current?.requestId === requestId) {
        resolvedAnchorRef.current = null;
      }
      if (resolvedLocalItemIdRef.current?.requestId === requestId) {
        resolvedLocalItemIdRef.current = null;
      }
      useTopicStreamViewStore.getState().acknowledgeScrollToTopic(agentKey, requestId);
    };

    const parsedPermission =
      attention?.kind === "permission" ? parsePermissionAttentionKey(attention.requestKey) : null;
    if (attention?.kind === "permission") {
      handlePermissionPendingTopicAttention({
        parsedPermission,
        resolvedServerId,
        agentId,
        pendingPermissionItems,
        isInitialHistoryLoading,
        cancelTailRequest,
        scrollToBottom,
        triggerPermissionHighlight,
        finish,
      });
      return;
    }

    const prepared = preparePendingTopicLocatePlan({
      activePending,
      subagentReports,
      isLoadingThreadEntries,
      timelineSubagentTasks,
      timelineSubagentAnchors,
      parsedPermission,
    });
    if (prepared.status === "wait") return;
    if (prepared.status === "done") {
      finish();
      return;
    }
    const { plan, matchedNotificationReport } = prepared;

    const locatedForRequest =
      resolvedAnchorRef.current?.requestId === requestId ? resolvedAnchorRef.current.located : null;
    const resolvedLocalId =
      resolvedLocalItemIdRef.current?.requestId === requestId
        ? resolvedLocalItemIdRef.current.itemId
        : null;

    const loadedItem = findLoadedPendingTopicItem({
      presentation,
      locatedForRequest,
      resolvedLocalId,
      matchedNotificationReport,
      plan,
      resolvedServerId,
      hideSubagentReportsInStream,
      isTurnActive,
      activeTurnId,
    });

    if (loadedItem) {
      const highlightId = resolvePendingTopicHighlightId(
        matchedNotificationReport,
        parsedPermission,
      );
      scrollLoadedPendingTopicItem({
        loadedItem,
        presentation,
        mountedMessageIds,
        revealLoadedMessage,
        setToolCallGroupExpanded,
        scrollViewportToMessage,
        cancelTailRequest,
        abortRef,
        finish: () => {
          if (activePending.highlight !== false && highlightId) {
            triggerReportHighlight({ reportId: highlightId, streamItemId: loadedItem.id });
          }
          finish();
        },
      });
      return;
    }

    if (settledRef.current === requestId) {
      handleTimelineHistoryLoadError();
      finish();
      return;
    }

    if (inFlightRef.current !== requestId) {
      inFlightRef.current = requestId;
      void runPendingTopicRemoteLocate({
        requestId,
        agentKey,
        resolvedServerId,
        agentId,
        plan,
        matchedNotificationReport,
        hideSubagentReportsInStream,
        presentationRef,
        inFlightRef,
        settledRef,
        resolvedAnchorRef,
        resolvedLocalItemIdRef,
        setFetchTick,
        handleUpdateHostForLocate,
        handleTimelineHistoryLoadError,
        finish,
      });
    }
  }, [
    activeTurnId,
    agentId,
    agentKey,
    cancelTailRequest,
    fetchTick,
    handleTimelineHistoryLoadError,
    handleUpdateHostForLocate,
    hideSubagentReportsInStream,
    isInitialHistoryLoading,
    isLoadingThreadEntries,
    isTurnActive,
    mountedMessageIds,
    pendingPermissionItems,
    activePending,
    presentation,
    resolvedServerId,
    revealLoadedMessage,
    scrollToBottom,
    scrollViewportToMessage,
    setToolCallGroupExpanded,
    subagentReports,
    timelineSubagentAnchors,
    timelineSubagentTasks,
    triggerPermissionHighlight,
    triggerReportHighlight,
    workspaceId,
  ]);
}

function useTimelineSubagentReportsSection(input: {
  onProgrammaticJump: () => void;
  subagentReportsConfig: AgentStreamViewProps["subagentReportsConfig"];
  subagentReportDirectoryEnabled: boolean;
  isMainControl: boolean | undefined;
  readOnly: boolean | undefined;
  hideSubagentReportsInStream: boolean;
  isTurnActive: boolean;
  activeTurnId: string | null;
  isActive: boolean;
  resolvedServerId: string;
  agentId: string;
  timelineEpoch: string | null;
  isFetchingThreadEntries: boolean;
  presentation: StreamPresentationResult;
  mountedMessageIds: { has: (messageId: string) => boolean };
  revealLoadedMessage: (messageId: string) => boolean;
  setToolCallGroupExpanded: (groupId: string, expanded: boolean) => void;
  scrollViewportToMessage: (
    messageId: string,
    completion: StreamMessageScrollCompletion,
  ) => boolean;
  subscribeToScrollIntent: (listener: () => void) => () => void;
  cancelTailRequest: () => void;
  handleTimelineHistoryLoadError: () => void;
  handleUpdateHostForLocate: () => void;
  handleReportJumpNoTarget: () => void;
  handleReportJumpScrollFailed: () => void;
  onReportLanded?: (report: SubagentReportEntry, landing?: SubagentReportJumpLanding) => void;
  reportItems: readonly StreamItem[];
  displayedRows: readonly StreamItem[];
  streamViewportHostRef: React.RefObject<View | null>;
  contentMaxWidth: number | undefined;
  outlineInset: number;
}) {
  const isAppActivelyFocused = useAppActivelyFocused();

  const workspaceId = input.subagentReportsConfig?.workspaceId ?? "";
  const workspaceHasTopic = input.subagentReportsConfig?.workspaceHasTopic ?? false;
  const isPaneFocused = input.subagentReportsConfig?.isPaneFocused ?? false;
  const onFocusPane = input.subagentReportsConfig?.onFocusPane;
  const panelWidth = useMeasuredPanelWidth(
    input.streamViewportHostRef,
    input.subagentReportDirectoryEnabled,
  );
  const isActivelyFocused = input.isActive && isPaneFocused && isAppActivelyFocused;

  const startTimelineReportJump = useSubagentReportTimelineJump({
    isActive: isActivelyFocused,
    resolvedServerId: input.resolvedServerId,
    workspaceId,
    agentId: input.agentId,
    timelineEpoch: input.timelineEpoch,
    isFetchingThreadEntries: input.isFetchingThreadEntries,
    hideSubagentReportsInStream: input.hideSubagentReportsInStream,
    isTurnActive: input.isTurnActive,
    activeTurnId: input.activeTurnId,
    presentation: input.presentation,
    mountedMessageIds: input.mountedMessageIds,
    revealLoadedMessage: input.revealLoadedMessage,
    setToolCallGroupExpanded: input.setToolCallGroupExpanded,
    scrollViewportToMessage: input.scrollViewportToMessage,
    subscribeToScrollIntent: input.subscribeToScrollIntent,
    cancelTailRequest: input.cancelTailRequest,
    handleTimelineHistoryLoadError: input.handleTimelineHistoryLoadError,
    handleUpdateHostForLocate: input.handleUpdateHostForLocate,
    handleReportJumpNoTarget: input.handleReportJumpNoTarget,
    handleReportJumpScrollFailed: input.handleReportJumpScrollFailed,
  });

  const handleJumpToSubagentReport = useStableEvent(
    (
      report: SubagentReportEntry,
      onLanded: (landing?: SubagentReportJumpLanding) => void,
      onUnavailable: () => boolean,
    ) => {
      input.onProgrammaticJump();
      return startTimelineReportJump(report, onLanded, onUnavailable);
    },
  );

  const subagentReports = useResolvedSubagentReportsController({
    enabled: input.subagentReportDirectoryEnabled,
    isMainControl: input.isMainControl,
    readOnly: input.readOnly,
    serverId: input.resolvedServerId,
    workspaceId,
    mainAgentId: input.agentId,
    workspaceHasTopic,
    isPaneFocused,
    onFocusPane,
    items: input.reportItems,
    timelineEpoch: input.timelineEpoch,
    panelWidth,
    contentMaxWidth: input.contentMaxWidth,
    outlineInset: input.outlineInset,
    onJumpToReport: handleJumpToSubagentReport,
    onReportLanded: input.onReportLanded,
  });

  // When a report's timeline row ID arrives after a merged historical window,
  // enrich the transient highlight target so the landed row highlights cleanly.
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

function canAdvanceVisibleTopicConclusion(topic: TopicUnit): boolean {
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

interface VisibleTopicReadCandidate {
  topicKey: string;
  epoch: string | null;
  watermark: SeenTopicWatermark;
  token: string;
}

function collectSeenTopicWatermark(
  visiblePrefix: ReturnType<typeof classifyTopicCardReplies>["conclusions"],
  epoch: string | null,
): { seq: number | null; timestampMs: number; fallbackItemIds: string[] } | null {
  let maxSeq: number | null = null;
  let maxTimestampMs = 0;
  const fallbackItemIds: string[] = [];
  for (const reply of visiblePrefix) {
    if (reply.epoch && epoch && reply.epoch !== epoch) continue;
    if (reply.seq !== null && epoch && reply.epoch === epoch) {
      maxSeq = maxSeq === null ? reply.seq : Math.max(maxSeq, reply.seq);
    }
    if (Number.isFinite(reply.timestampMs) && reply.timestampMs > maxTimestampMs) {
      maxTimestampMs = reply.timestampMs;
    }
    fallbackItemIds.push(reply.id);
  }
  if (maxSeq === null && maxTimestampMs <= 0) return null;
  return { seq: maxSeq, timestampMs: maxTimestampMs, fallbackItemIds };
}

function buildVisibleTopicWatermarkCandidate(
  topic: ReturnType<typeof projectTopicUnits>["topics"][number],
  epoch: string | null,
  visibleRowIds: ReadonlySet<string>,
  cap: TopicViewportReadCap,
): VisibleTopicReadCandidate | null {
  if (topic.redirectedTo || !topic.hasUnread || !canAdvanceVisibleTopicConclusion(topic)) {
    return null;
  }
  const { conclusions } = classifyTopicCardReplies(topic.replies);
  const unreadConclusions = conclusions.filter((reply) => reply.isUnread);
  if (unreadConclusions.length === 0) return null;

  // Advance only along the contiguous visible prefix of unread Main Control conclusions so a
  // monotonic read watermark never swallows an earlier unseen conclusion.
  const visiblePrefix: typeof unreadConclusions = [];
  for (const reply of unreadConclusions) {
    if (!visibleRowIds.has(reply.item.id)) break;
    visiblePrefix.push(reply);
  }
  if (visiblePrefix.length === 0) return null;
  if (topic.isMarkedUnread && visiblePrefix.length < unreadConclusions.length) return null;

  const seenWatermark = collectSeenTopicWatermark(visiblePrefix, epoch);
  if (!seenWatermark) return null;

  const bounded = clampSeenTopicWatermark({
    topicKey: topic.topicKey,
    epoch,
    seenWatermark,
    cap,
  });
  if (!bounded) return null;
  return {
    topicKey: topic.topicKey,
    epoch,
    watermark: bounded,
    token: JSON.stringify([
      topic.topicKey,
      epoch,
      bounded.seq,
      bounded.timestampMs,
      bounded.fallbackItemIds,
    ]),
  };
}

function computeVisibleMainConclusionWatermarks(input: {
  serverId: string;
  items: readonly StreamItem[];
  tasks: readonly WorkspaceTaskSummary[] | undefined;
  threadEntries: readonly TopicThreadEntry[] | undefined;
  topicAnchors: readonly TopicAnchorSummary[] | undefined;
  readSnapshot: WorkspaceTopicReadSnapshot;
  pendingInboxItems: Parameters<typeof projectTopicUnits>[0]["pendingInboxItems"];
  isTurnActive: boolean;
  visibleRowIds: ReadonlySet<string>;
  cap: TopicViewportReadCap | null;
}): VisibleTopicReadCandidate[] {
  const {
    serverId,
    items,
    tasks,
    threadEntries,
    topicAnchors,
    readSnapshot,
    pendingInboxItems,
    isTurnActive,
    visibleRowIds,
    cap,
  } = input;
  if (visibleRowIds.size === 0 || !cap?.ready) return [];
  const projection = projectTopicUnits({
    items,
    tasks,
    threadEntries,
    topicAnchors,
    readSnapshot,
    localServerId: serverId,
    pendingInboxItems,
    isTurnActive,
  });
  const epoch = projection.watermark.epoch;
  const results: VisibleTopicReadCandidate[] = [];
  for (const topic of projection.topics) {
    const candidate = buildVisibleTopicWatermarkCandidate(topic, epoch, visibleRowIds, cap);
    if (candidate) results.push(candidate);
  }
  return results;
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const EMPTY_VIEWPORT_READ_AGENT_META = {
  status: null as string | null,
  requiresAttention: false,
  attentionReason: null as string | null,
  attentionTimestampIso: null as string | null,
  attentionTimestampMs: null as number | null,
  pendingInboxItems: undefined as Parameters<typeof projectTopicUnits>[0]["pendingInboxItems"],
  hasActiveBackgroundWork: false,
  hasPendingInbox: false,
  hasNewer: false,
  hasAuthoritativeHistory: false,
};

function parseValidAttentionTimestamp(attentionTimestamp: Date | null | undefined): {
  iso: string | null;
  ms: number | null;
} {
  if (!attentionTimestamp) return { iso: null, ms: null };
  const ms = attentionTimestamp.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return { iso: null, ms: null };
  return { iso: attentionTimestamp.toISOString(), ms };
}

function selectMainViewportReadAgentMeta(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string,
) {
  const session = state.sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  if (!agent) return EMPTY_VIEWPORT_READ_AGENT_META;
  const parsedAttention = parseValidAttentionTimestamp(agent.attentionTimestamp);
  const backgroundWorkCount =
    agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
  return {
    status: agent.status,
    requiresAttention: agent.requiresAttention === true,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestampIso: parsedAttention.iso,
    attentionTimestampMs: parsedAttention.ms,
    pendingInboxItems: agent.pendingSubagentInbox?.items,
    hasActiveBackgroundWork: backgroundWorkCount > 0,
    hasPendingInbox: (agent.pendingSubagentInbox?.count ?? 0) > 0,
    hasNewer: session?.agentTimelineHasNewer.get(agentId) === true,
    hasAuthoritativeHistory: session?.agentAuthoritativeHistoryApplied.get(agentId) === true,
  };
}

function buildLegacyConclusionKey(item: StreamItem): string {
  const tsMs = item.timestamp instanceof Date ? item.timestamp.getTime() : Number.NaN;
  return JSON.stringify([
    item.id,
    item.timelineCursor?.epoch ?? null,
    item.timelineCursor?.seq ?? null,
    Number.isFinite(tsMs) ? tsMs : null,
  ]);
}

function findLatestLegacyTurnConclusion(items: readonly StreamItem[]): StreamItem | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "assistant_message") {
      if (item.turnCanceled || !item.text.trim()) return null;
      return item;
    }
    if (isPlainHumanPromptItem(item) || (item.kind === "notification" && item.level === "error")) {
      return null;
    }
  }
  return null;
}

interface ObservedLegacyTurnBaseline {
  preTurnConclusionKey: string | null;
  preTurnMaxTimestampMs: number;
}

function doesLegacyConclusionCausallyMatchAttention(input: {
  conclusion: StreamItem;
  conclusionKey: string;
  attentionTimestampMs: number;
  baselineConclusionKey: string | null;
  observedTurnBaseline: ObservedLegacyTurnBaseline | null;
}): boolean {
  const {
    conclusion,
    conclusionKey,
    attentionTimestampMs,
    baselineConclusionKey,
    observedTurnBaseline,
  } = input;
  if (baselineConclusionKey !== null && conclusionKey === baselineConclusionKey) {
    return false;
  }
  const conclusionMs = conclusion.timestamp instanceof Date ? conclusion.timestamp.getTime() : NaN;
  if (!Number.isFinite(conclusionMs) || conclusionMs <= 0) {
    return false;
  }
  if (conclusionMs >= attentionTimestampMs) {
    return true;
  }
  if (
    observedTurnBaseline !== null &&
    conclusionKey !== observedTurnBaseline.preTurnConclusionKey &&
    conclusionMs >= observedTurnBaseline.preTurnMaxTimestampMs &&
    conclusionMs <= attentionTimestampMs
  ) {
    return true;
  }
  return false;
}

function resolveLegacyMainAttentionToken(input: {
  useLegacyMainRead: boolean;
  canAdvance: boolean;
  hasClient: boolean;
  isTurnActive: boolean;
  agentMeta: ReturnType<typeof selectMainViewportReadAgentMeta>;
  items: readonly StreamItem[];
  visibleRowIdSet: ReadonlySet<string>;
  baselineConclusionKey: string | null;
  observedTurnBaseline: ObservedLegacyTurnBaseline | null;
}): string | null {
  const {
    useLegacyMainRead,
    canAdvance,
    hasClient,
    isTurnActive,
    agentMeta,
    items,
    visibleRowIdSet,
    baselineConclusionKey,
    observedTurnBaseline,
  } = input;
  if (!useLegacyMainRead || !canAdvance || !hasClient || isTurnActive) return null;
  if (
    agentMeta.status !== "idle" ||
    !agentMeta.requiresAttention ||
    agentMeta.attentionReason !== "finished" ||
    !agentMeta.attentionTimestampIso ||
    agentMeta.attentionTimestampMs === null ||
    agentMeta.hasActiveBackgroundWork ||
    agentMeta.hasPendingInbox ||
    agentMeta.hasNewer ||
    !agentMeta.hasAuthoritativeHistory
  ) {
    return null;
  }
  const latestConclusion = findLatestLegacyTurnConclusion(items);
  if (!latestConclusion || !visibleRowIdSet.has(latestConclusion.id)) return null;
  const conclusionKey = buildLegacyConclusionKey(latestConclusion);
  const matched = doesLegacyConclusionCausallyMatchAttention({
    conclusion: latestConclusion,
    conclusionKey,
    attentionTimestampMs: agentMeta.attentionTimestampMs,
    baselineConclusionKey,
    observedTurnBaseline,
  });
  return matched ? agentMeta.attentionTimestampIso : null;
}

function useConfirmationReplyBinder(readOnly: boolean) {
  const timelineQuoteTarget = useContext(TimelineQuoteTargetContext);
  const handleBindConfirmationReply = useStableEvent((report: SubagentReportEntry) => {
    if (readOnly || !timelineQuoteTarget || report.reportKind !== "confirmation") return;
    timelineQuoteTarget.addQuoteAttachment(report.title, report.sourceAgentTitle, {
      reportId: report.id,
      sourceMessageId: report.sourceMessageId,
      sourceAgentId: report.sourceAgentId,
      sourceTitle: report.sourceAgentTitle,
      topicKey: report.topicKey,
      taskId: report.taskId,
      rootMessageId: report.rootMessageId,
    });
  });
  return timelineQuoteTarget && !readOnly ? handleBindConfirmationReply : undefined;
}

function useLegacyMainViewportAutoRead(input: {
  useLegacyMainRead: boolean;
  canAdvance: boolean;
  canAdvanceRef: RefObject<boolean>;
  client: DaemonClient | null;
  serverId: string;
  workspaceId: string;
  agentId: string;
  isTurnActive: boolean;
  agentMeta: ReturnType<typeof selectMainViewportReadAgentMeta>;
  items: readonly StreamItem[];
  visibleRowIdSet: ReadonlySet<string>;
}) {
  const {
    useLegacyMainRead,
    canAdvance,
    canAdvanceRef,
    client,
    serverId,
    workspaceId,
    agentId,
    isTurnActive,
    agentMeta,
    items,
    visibleRowIdSet,
  } = input;
  const baselineConclusionKeyRef = useRef<string | null>(null);
  const observedTurnBaselineRef = useRef<ObservedLegacyTurnBaseline | null>(null);
  const wasRunningRef = useRef(false);
  const latestConclusion = useMemo(() => findLatestLegacyTurnConclusion(items), [items]);
  const latestConclusionKey = useMemo(
    () => (latestConclusion ? buildLegacyConclusionKey(latestConclusion) : null),
    [latestConclusion],
  );
  const latestConclusionMs =
    latestConclusion?.timestamp instanceof Date &&
    Number.isFinite(latestConclusion.timestamp.getTime())
      ? latestConclusion.timestamp.getTime()
      : 0;

  useEffect(() => {
    baselineConclusionKeyRef.current = null;
    observedTurnBaselineRef.current = null;
    wasRunningRef.current = false;
  }, [agentId, serverId, workspaceId]);

  const isRunningNow = isTurnActive || agentMeta.status === "running";
  if (isRunningNow && !wasRunningRef.current) {
    wasRunningRef.current = true;
    observedTurnBaselineRef.current = {
      preTurnConclusionKey: latestConclusionKey,
      preTurnMaxTimestampMs: latestConclusionMs,
    };
  } else if (!isRunningNow && wasRunningRef.current) {
    wasRunningRef.current = false;
  }
  if (!agentMeta.requiresAttention) {
    baselineConclusionKeyRef.current = latestConclusionKey;
    if (!isRunningNow) {
      observedTurnBaselineRef.current = null;
    }
  }

  const legacyAttentionToken = useMemo(
    () =>
      resolveLegacyMainAttentionToken({
        useLegacyMainRead,
        canAdvance,
        hasClient: Boolean(client),
        isTurnActive,
        agentMeta,
        items,
        visibleRowIdSet,
        baselineConclusionKey: baselineConclusionKeyRef.current,
        observedTurnBaseline: observedTurnBaselineRef.current,
      }),
    [agentMeta, canAdvance, client, isTurnActive, items, useLegacyMainRead, visibleRowIdSet],
  );
  const lastClearedLegacyTokenRef = useRef<string | null>(null);
  useEffect(() => {
    lastClearedLegacyTokenRef.current = null;
  }, [agentId, serverId, workspaceId]);
  useEffect(() => {
    if (!legacyAttentionToken || !client) return;
    if (lastClearedLegacyTokenRef.current === legacyAttentionToken) return;
    const timerId = setTimeout(() => {
      if (!canAdvanceRef.current || !getIsAppActivelyFocused()) return;
      lastClearedLegacyTokenRef.current = legacyAttentionToken;
      void client
        .clearAgentAttention(agentId, {
          workspaceId,
          attentionTimestamp: legacyAttentionToken,
        })
        .catch(() => {
          if (lastClearedLegacyTokenRef.current === legacyAttentionToken) {
            lastClearedLegacyTokenRef.current = null;
          }
        });
    }, TOPIC_VIEWPORT_AUTO_READ_MS);
    return () => {
      clearTimeout(timerId);
    };
  }, [agentId, canAdvanceRef, client, legacyAttentionToken, workspaceId]);
}

function useTopicViewportAutoReadTimers(input: {
  useTopicRead: boolean;
  canAdvance: boolean;
  canAdvanceRef: RefObject<boolean>;
  queryClient: ReturnType<typeof useQueryClient>;
  serverId: string;
  workspaceId: string;
  agentId: string;
  visibleTopicCandidates: readonly VisibleTopicReadCandidate[];
}) {
  const {
    useTopicRead,
    canAdvance,
    canAdvanceRef,
    queryClient,
    serverId,
    workspaceId,
    agentId,
    visibleTopicCandidates,
  } = input;
  const topicTimersRef = useRef(
    new Map<string, { token: string; timerId: ReturnType<typeof setTimeout> }>(),
  );
  const lastMarkedTopicTokenRef = useRef(new Map<string, string>());

  useEffect(() => {
    const timers = topicTimersRef.current;
    const lastMarked = lastMarkedTopicTokenRef.current;
    return () => {
      for (const entry of timers.values()) clearTimeout(entry.timerId);
      timers.clear();
      lastMarked.clear();
    };
  }, [agentId, serverId, workspaceId]);

  useEffect(() => {
    const timers = topicTimersRef.current;
    if (!useTopicRead || !canAdvance || visibleTopicCandidates.length === 0) {
      for (const entry of timers.values()) clearTimeout(entry.timerId);
      timers.clear();
      return;
    }

    const activeByTopic = new Map(
      visibleTopicCandidates.map((candidate) => [candidate.topicKey, candidate]),
    );
    for (const [topicKey, running] of timers.entries()) {
      const next = activeByTopic.get(topicKey);
      if (!next || next.token !== running.token) {
        clearTimeout(running.timerId);
        timers.delete(topicKey);
      }
    }

    for (const candidate of visibleTopicCandidates) {
      if (lastMarkedTopicTokenRef.current.get(candidate.topicKey) === candidate.token) continue;
      if (timers.get(candidate.topicKey)?.token === candidate.token) continue;
      const timerId = setTimeout(() => {
        if (timers.get(candidate.topicKey)?.timerId === timerId) {
          timers.delete(candidate.topicKey);
        }
        if (!canAdvanceRef.current || !getIsAppActivelyFocused()) return;
        lastMarkedTopicTokenRef.current.set(candidate.topicKey, candidate.token);
        void markTopicReadOnHost({
          queryClient,
          serverId,
          workspaceId,
          mainAgentId: agentId,
          topicKey: candidate.topicKey,
          mode: "read",
          epoch: candidate.epoch,
          seq: candidate.watermark.seq ?? undefined,
          timestampMs: candidate.watermark.timestampMs || undefined,
          fallbackItemIds: candidate.watermark.fallbackItemIds,
        })
          .then((ok) => {
            if (
              !ok &&
              lastMarkedTopicTokenRef.current.get(candidate.topicKey) === candidate.token
            ) {
              lastMarkedTopicTokenRef.current.delete(candidate.topicKey);
            }
            return undefined;
          })
          .catch(() => {
            if (lastMarkedTopicTokenRef.current.get(candidate.topicKey) === candidate.token) {
              lastMarkedTopicTokenRef.current.delete(candidate.topicKey);
            }
          });
      }, TOPIC_VIEWPORT_AUTO_READ_MS);
      timers.set(candidate.topicKey, { token: candidate.token, timerId });
    }
  }, [
    agentId,
    canAdvance,
    canAdvanceRef,
    queryClient,
    serverId,
    useTopicRead,
    visibleTopicCandidates,
    workspaceId,
  ]);
}

interface EntryAutoReadAttemptState {
  epoch: string | null;
  revision: number | null;
  autoOnEntry: boolean;
  status: "in_flight" | "retry_wait" | "retry_paused" | "exhausted" | "succeeded";
  failureCount: number;
  retryTimerId: ReturnType<typeof setTimeout> | null;
}

function clearAttemptRetryTimer(state: EntryAutoReadAttemptState): void {
  if (state.retryTimerId !== null) {
    clearTimeout(state.retryTimerId);
    state.retryTimerId = null;
  }
}

function reconcileEntryAutoReadAttempts(input: {
  attempts: Map<string, EntryAutoReadAttemptState>;
  activeByEntryId: ReadonlyMap<string, WorkspaceTopicReadOutput>;
  summary: WorkspaceTopicReadSummary | null;
  snapshotRevision: number | null;
}): void {
  const { attempts, activeByEntryId, summary, snapshotRevision } = input;
  for (const [entryId, state] of attempts.entries()) {
    if (
      summary &&
      (state.epoch !== summary.epoch ||
        state.revision !== snapshotRevision ||
        !summary.unreadEntryIds.includes(entryId))
    ) {
      clearAttemptRetryTimer(state);
      attempts.delete(entryId);
    } else if (
      !state.autoOnEntry &&
      !activeByEntryId.has(entryId) &&
      state.status === "retry_wait"
    ) {
      clearAttemptRetryTimer(state);
      state.status = "retry_paused";
    }
  }
}

function pauseEntryAutoReadTimers(
  timers: Map<string, { epoch: string | null; timerId: ReturnType<typeof setTimeout> }>,
  attempts: Map<string, EntryAutoReadAttemptState>,
  preserveAutoOnEntry = false,
): void {
  for (const entry of timers.values()) clearTimeout(entry.timerId);
  timers.clear();
  for (const state of attempts.values()) {
    if (preserveAutoOnEntry && state.autoOnEntry) continue;
    clearAttemptRetryTimer(state);
    if (state.status === "retry_wait") {
      state.status = "retry_paused";
    }
  }
}

function pruneStaleDwellTimers(
  timers: Map<string, { epoch: string | null; timerId: ReturnType<typeof setTimeout> }>,
  activeByEntryId: ReadonlyMap<string, WorkspaceTopicReadOutput>,
  summaryEpoch: string | null,
): void {
  for (const [entryId, running] of timers.entries()) {
    if (!activeByEntryId.has(entryId) || running.epoch !== summaryEpoch) {
      clearTimeout(running.timerId);
      timers.delete(entryId);
    }
  }
}

function useTopicEntryViewportAutoReadTimers(input: {
  useTopicReadEntries: boolean;
  canAdvance: boolean;
  canAdvanceRef: RefObject<boolean>;
  userScrollEngaged: boolean;
  userScrollEngagedRef: RefObject<boolean>;
  queryClient: ReturnType<typeof useQueryClient>;
  serverId: string;
  workspaceId: string;
  agentId: string;
  summary: WorkspaceTopicReadSummary | null;
  snapshotRevision: number | null;
  visibleUnreadEntries: readonly WorkspaceTopicReadOutput[];
}) {
  const {
    useTopicReadEntries,
    canAdvance,
    canAdvanceRef,
    userScrollEngaged,
    userScrollEngagedRef,
    queryClient,
    serverId,
    workspaceId,
    agentId,
    summary,
    snapshotRevision,
    visibleUnreadEntries,
  } = input;
  const timersRef = useRef(
    new Map<string, { epoch: string | null; timerId: ReturnType<typeof setTimeout> }>(),
  );
  const attemptStateRef = useRef(new Map<string, EntryAutoReadAttemptState>());
  const scopeVersionRef = useRef(0);
  const [retryScheduleTick, setRetryScheduleTick] = useState(0);
  const latestSummaryRef = useRef(summary);
  latestSummaryRef.current = summary;
  const latestSnapshotRevisionRef = useRef(snapshotRevision);
  latestSnapshotRevisionRef.current = snapshotRevision;
  const visibleUnreadEntryIdsRef = useRef(new Set<string>());
  visibleUnreadEntryIdsRef.current = new Set(visibleUnreadEntries.map((entry) => entry.entryId));

  const scheduleRetryTimer = useStableEvent(
    (entryId: string, state: EntryAutoReadAttemptState, requestScopeVersion: number) => {
      clearAttemptRetryTimer(state);
      state.status = "retry_wait";
      state.retryTimerId = setTimeout(() => {
        state.retryTimerId = null;
        if (
          scopeVersionRef.current !== requestScopeVersion ||
          attemptStateRef.current.get(entryId) !== state
        ) {
          return;
        }
        if (
          !canAdvanceRef.current ||
          !getIsAppActivelyFocused() ||
          (!state.autoOnEntry &&
            (!userScrollEngagedRef.current || !visibleUnreadEntryIdsRef.current.has(entryId)))
        ) {
          state.status = "retry_paused";
          return;
        }
        const liveSummary = latestSummaryRef.current;
        const liveRevision = latestSnapshotRevisionRef.current;
        if (!liveSummary) {
          state.status = "retry_paused";
          return;
        }
        if (!liveSummary.unreadEntryIds.includes(entryId)) {
          attemptStateRef.current.delete(entryId);
          return;
        }
        if (liveSummary.epoch !== state.epoch || liveRevision !== state.revision) {
          attemptStateRef.current.delete(entryId);
          setRetryScheduleTick((value) => value + 1);
          return;
        }
        dispatchEntryRead(entryId, state.epoch, state.autoOnEntry);
      }, ENTRY_VIEWPORT_AUTO_READ_RETRY_BACKOFF_MS);
    },
  );

  const settleEntryReadAttempt = useStableEvent(
    (attempt: {
      entryId: string;
      expectedEpoch: string | null;
      startedRevision: number | null;
      requestScopeVersion: number;
      attemptState: EntryAutoReadAttemptState;
      applied: boolean;
    }) => {
      const {
        entryId,
        expectedEpoch,
        startedRevision,
        requestScopeVersion,
        attemptState,
        applied,
      } = attempt;
      if (
        scopeVersionRef.current !== requestScopeVersion ||
        attemptStateRef.current.get(entryId) !== attemptState
      ) {
        return;
      }
      if (applied) {
        attemptState.status = "succeeded";
        return;
      }
      const currentSummary = latestSummaryRef.current;
      const currentRevision = latestSnapshotRevisionRef.current;
      if (currentSummary && !currentSummary.unreadEntryIds.includes(entryId)) {
        attemptStateRef.current.delete(entryId);
        return;
      }
      if (
        currentSummary &&
        (currentSummary.epoch !== expectedEpoch || currentRevision !== startedRevision)
      ) {
        attemptStateRef.current.delete(entryId);
        setRetryScheduleTick((value) => value + 1);
        return;
      }
      const nextFailureCount = attemptState.failureCount + 1;
      attemptState.failureCount = nextFailureCount;
      if (nextFailureCount > ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES) {
        attemptState.status = "exhausted";
        return;
      }
      if (
        currentSummary &&
        canAdvanceRef.current &&
        getIsAppActivelyFocused() &&
        (attemptState.autoOnEntry ||
          (userScrollEngagedRef.current && visibleUnreadEntryIdsRef.current.has(entryId)))
      ) {
        scheduleRetryTimer(entryId, attemptState, requestScopeVersion);
      } else {
        attemptState.status = "retry_paused";
      }
    },
  );

  const dispatchEntryRead = useStableEvent(
    (entryId: string, expectedEpoch: string | null, autoOnEntry: boolean = false): void => {
      const runningDwell = timersRef.current.get(entryId);
      if (runningDwell) {
        clearTimeout(runningDwell.timerId);
        timersRef.current.delete(entryId);
      }
      const liveSummary = latestSummaryRef.current;
      const liveRevision = latestSnapshotRevisionRef.current;
      if (
        !liveSummary ||
        liveSummary.epoch !== expectedEpoch ||
        !liveSummary.unreadEntryIds.includes(entryId)
      ) {
        return;
      }
      const existing = attemptStateRef.current.get(entryId);
      const sameSnapshot = existing?.epoch === expectedEpoch && existing.revision === liveRevision;
      if (
        sameSnapshot &&
        (existing.status === "in_flight" ||
          existing.status === "exhausted" ||
          existing.status === "succeeded")
      )
        return;
      if (existing) clearAttemptRetryTimer(existing);
      const attemptState: EntryAutoReadAttemptState = {
        epoch: expectedEpoch,
        revision: liveRevision,
        autoOnEntry,
        status: "in_flight",
        failureCount: sameSnapshot ? existing.failureCount : 0,
        retryTimerId: null,
      };
      const requestScopeVersion = scopeVersionRef.current;
      attemptStateRef.current.set(entryId, attemptState);
      void (async () => {
        let applied = false;
        try {
          applied =
            (await markWorkspaceTopicReadEntryOnHost({
              queryClient,
              serverId,
              workspaceId,
              mainAgentId: agentId,
              entryId,
              epoch: expectedEpoch,
            })) === true;
        } catch {
          applied = false;
        }
        settleEntryReadAttempt({
          entryId,
          expectedEpoch,
          startedRevision: liveRevision,
          requestScopeVersion,
          attemptState,
          applied,
        });
      })();
    },
  );

  useEffect(() => {
    const timers = timersRef.current;
    const attempts = attemptStateRef.current;
    scopeVersionRef.current += 1;
    return () => {
      scopeVersionRef.current += 1;
      for (const entry of timers.values()) clearTimeout(entry.timerId);
      timers.clear();
      for (const state of attempts.values()) clearAttemptRetryTimer(state);
      attempts.clear();
    };
  }, [agentId, serverId, workspaceId]);

  useEffect(() => {
    void retryScheduleTick;
    const timers = timersRef.current;
    const attempts = attemptStateRef.current;
    const activeByEntryId = new Map<string, WorkspaceTopicReadOutput>();
    if (useTopicReadEntries && summary) {
      for (const entry of visibleUnreadEntries) {
        activeByEntryId.set(entry.entryId, entry);
      }
    }

    reconcileEntryAutoReadAttempts({
      attempts,
      activeByEntryId,
      summary,
      snapshotRevision,
    });

    if (
      !useTopicReadEntries ||
      !canAdvance ||
      !userScrollEngaged ||
      !summary ||
      activeByEntryId.size === 0
    ) {
      pauseEntryAutoReadTimers(timers, attempts, true);
      return;
    }

    const summaryEpoch = summary.epoch;
    pruneStaleDwellTimers(timers, activeByEntryId, summaryEpoch);

    const currentScopeVersion = scopeVersionRef.current;
    for (const entry of activeByEntryId.values()) {
      const attemptState = attempts.get(entry.entryId);
      if (attemptState) {
        if (attemptState.status === "retry_paused") {
          scheduleRetryTimer(entry.entryId, attemptState, currentScopeVersion);
        }
        continue;
      }
      if (timers.get(entry.entryId)?.epoch === summaryEpoch) continue;
      const timerId = setTimeout(() => {
        if (timers.get(entry.entryId)?.timerId === timerId) {
          timers.delete(entry.entryId);
        }
        if (!canAdvanceRef.current || !userScrollEngagedRef.current || !getIsAppActivelyFocused()) {
          return;
        }
        dispatchEntryRead(entry.entryId, summaryEpoch);
      }, TOPIC_VIEWPORT_AUTO_READ_MS);
      timers.set(entry.entryId, { epoch: summaryEpoch, timerId });
    }
  }, [
    agentId,
    canAdvance,
    canAdvanceRef,
    dispatchEntryRead,
    queryClient,
    retryScheduleTick,
    scheduleRetryTimer,
    serverId,
    snapshotRevision,
    summary,
    useTopicReadEntries,
    userScrollEngaged,
    userScrollEngagedRef,
    visibleUnreadEntries,
    workspaceId,
  ]);

  return { dispatchEntryRead };
}

function selectLatestTopicReadEntry(
  summary: WorkspaceTopicReadSummary,
): WorkspaceTopicReadOutput | undefined {
  return summary.entries.reduce<WorkspaceTopicReadOutput | undefined>((latest, entry) => {
    if (entry.kind === "confirmation" && entry.resolved === true) return latest;
    if (
      !latest ||
      entry.timestampMs > latest.timestampMs ||
      (entry.timestampMs === latest.timestampMs && (entry.seq ?? -1) > (latest.seq ?? -1))
    ) {
      return entry;
    }
    return latest;
  }, undefined);
}

function isTopicReadEntryActivationEligible(input: {
  activeEntriesMode: boolean;
  isActive: boolean;
  isPaneFocused: boolean;
  isAppActivelyFocused: boolean;
  isInitialHistoryLoading: boolean;
  isAuthoritativeHistoryReady: boolean;
  isTimelineDetached: boolean;
}): boolean {
  return (
    input.activeEntriesMode &&
    input.isActive &&
    input.isPaneFocused &&
    input.isAppActivelyFocused &&
    !input.isInitialHistoryLoading &&
    input.isAuthoritativeHistoryReady &&
    !input.isTimelineDetached
  );
}

function handleTopicReadEntryActivation(input: {
  activeEntriesMode: boolean;
  isActive: boolean;
  isPaneFocused: boolean;
  isAppActivelyFocused: boolean;
  isInitialHistoryLoading: boolean;
  isAuthoritativeHistoryReady: boolean;
  isTimelineDetached: boolean;
  pendingTopicMessageJump: ReturnType<typeof usePendingTopicMessageJump>;
  summary: WorkspaceTopicReadSummary | null;
  activationRef: RefObject<{ eligible: boolean; pending: boolean; skipped: boolean }>;
  dispatchEntryRead: (entryId: string, expectedEpoch: string | null, autoOnEntry?: boolean) => void;
}): void {
  const {
    activeEntriesMode,
    isActive,
    isPaneFocused,
    isAppActivelyFocused,
    isInitialHistoryLoading,
    isAuthoritativeHistoryReady,
    isTimelineDetached,
    pendingTopicMessageJump,
    summary,
    activationRef,
    dispatchEntryRead,
  } = input;
  const activation = activationRef.current;
  const eligible = isTopicReadEntryActivationEligible({
    activeEntriesMode,
    isActive,
    isPaneFocused,
    isAppActivelyFocused,
    isInitialHistoryLoading,
    isAuthoritativeHistoryReady,
    isTimelineDetached,
  });
  if (pendingTopicMessageJump) {
    activation.eligible = false;
    activation.pending = false;
    activation.skipped = true;
    return;
  }
  if (!eligible) {
    if (!isActive || !isPaneFocused) activation.skipped = false;
    const preserveFocusedEntry =
      isActive &&
      isPaneFocused &&
      !isTimelineDetached &&
      !isAppActivelyFocused &&
      activation.eligible;
    if (!preserveFocusedEntry) {
      activation.eligible = false;
    }
    activation.pending = false;
    return;
  }
  if (activation.skipped) return;
  if (!activation.eligible) {
    activation.eligible = true;
    activation.pending = true;
  }
  if (!activation.pending || !summary) return;
  const latestEntry = selectLatestTopicReadEntry(summary);
  activation.pending = false;
  if (!latestEntry || !summary.unreadEntryIds.includes(latestEntry.entryId)) return;
  dispatchEntryRead(latestEntry.entryId, summary.epoch, true);
}

function resolveMainViewportReadModes(input: {
  isMainControl: boolean | undefined;
  subagentReportsConfig?: AgentStreamViewProps["subagentReportsConfig"];
  fallbackWorkspaceId?: string;
  supportsTopicReadEntries: boolean;
  supportsTopicReadState: boolean;
  supportsGuardedAttentionClear: boolean;
}) {
  const isPaneFocused = input.subagentReportsConfig?.isPaneFocused ?? false;
  const workspaceId = input.subagentReportsConfig?.workspaceId ?? input.fallbackWorkspaceId ?? "";
  const workspaceHasTopic = input.subagentReportsConfig?.workspaceHasTopic ?? false;
  const eligible = Boolean(input.isMainControl && workspaceId);
  const useTopicReadEntries = eligible && workspaceHasTopic && input.supportsTopicReadEntries;
  const useLegacyTopicRead =
    eligible && workspaceHasTopic && input.supportsTopicReadState && !useTopicReadEntries;
  const useTopicRead = useTopicReadEntries || useLegacyTopicRead;
  const useLegacyMainRead = eligible && !workspaceHasTopic && input.supportsGuardedAttentionClear;
  return {
    isPaneFocused,
    workspaceId,
    useTopicReadEntries,
    useLegacyTopicRead,
    useTopicRead,
    useLegacyMainRead,
    enabled: useTopicRead || useLegacyMainRead,
  };
}

function useCachedWorkspaceTopicEntries(
  queryClient: ReturnType<typeof useQueryClient>,
  enabled: boolean,
  serverId: string,
  workspaceId: string,
  agentId: string,
): TopicThreadEntry[] | undefined {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled || !workspaceId) return;
    return queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "updated" && type !== "removed") return;
      const [prefix, qServerId, qWorkspaceId, qMainAgentId] = query.queryKey;
      if (
        prefix === "workspace-topic-entries" &&
        qServerId === serverId &&
        qWorkspaceId === workspaceId &&
        qMainAgentId === agentId
      ) {
        setRevision((value) => value + 1);
      }
    });
  }, [agentId, enabled, queryClient, serverId, workspaceId]);
  void revision;
  return enabled
    ? queryClient.getQueryData<TopicThreadEntry[]>(
        workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId),
      )
    : undefined;
}

function useTimelineWithThreadOutputs(input: {
  isMainControl: boolean | undefined;
  directoryEnabled: boolean;
  isActive: boolean;
  serverId: string;
  workspaceId: AgentStreamViewProps["context"]["workspaceId"];
  subagentReportsConfig: AgentStreamViewProps["subagentReportsConfig"];
  agentId: string;
  tail: StreamItem[];
  head: StreamItem[] | undefined;
  timelineEpoch: string | null;
}) {
  const {
    isMainControl,
    directoryEnabled,
    isActive,
    serverId,
    agentId,
    tail,
    head,
    timelineEpoch,
  } = input;
  const workspaceId = input.subagentReportsConfig?.workspaceId ?? input.workspaceId ?? "";
  const enabled = Boolean(isMainControl && directoryEnabled);
  const state = useWorkspaceTopicReadState(
    serverId,
    workspaceId,
    enabled ? agentId : null,
    isActive,
  );
  const summary = state.entriesSupported ? state.snapshot?.summary : undefined;
  const queryClient = useQueryClient();
  const entries = useCachedWorkspaceTopicEntries(
    queryClient,
    enabled,
    serverId,
    workspaceId,
    agentId,
  );
  const items = useMemo(
    () =>
      summary && entries
        ? mergeThreadOnlyMainOutputs({
            tail,
            head: head ?? EMPTY_STREAM_HEAD,
            threadEntries: entries,
            summary,
            timelineEpoch,
          })
        : tail,
    [entries, head, summary, tail, timelineEpoch],
  );
  const isFetchingThreadEntries =
    enabled &&
    queryClient.getQueryState(workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId))
      ?.fetchStatus === "fetching";
  return { items, isFetchingThreadEntries };
}

type EntryViewportEngagementMode = "none" | "submit_follow_output" | "interactive";

function useEntryViewportScrollEngagement(input: {
  useTopicReadEntries: boolean;
  isActive: boolean;
  isPaneFocused: boolean;
  isAppActivelyFocused: boolean;
  isInitialHistoryLoading: boolean;
  isTimelineDetached: boolean;
  canEngageEntriesRef: RefObject<boolean>;
  serverId: string;
  workspaceId: string;
  agentId: string;
  streamViewportHostNode: View | null;
  nearBottom: NearBottom;
  isFollowingOutput: () => boolean | undefined;
  subscribeToScrollIntent: (listener: () => void) => () => void;
  subscribeToViewportInteraction: (listener: () => void) => () => void;
}) {
  const {
    useTopicReadEntries,
    isActive,
    isPaneFocused,
    isAppActivelyFocused,
    isInitialHistoryLoading,
    isTimelineDetached,
    canEngageEntriesRef,
    serverId,
    workspaceId,
    agentId,
    streamViewportHostNode,
    nearBottom,
    isFollowingOutput,
    subscribeToScrollIntent,
    subscribeToViewportInteraction,
  } = input;
  // Entry-backed viewport dwell requires genuine present-user engagement after mount/tab entry,
  // focus loss, or any programmatic jump so initial positioning, auto-focus, or background focus
  // never silently swallows unread conclusions.
  const [engagementMode, setEngagementMode] = useState<EntryViewportEngagementMode>("none");
  const engagementModeRef = useRef<EntryViewportEngagementMode>("none");
  const submitGeneration = useRef(0);
  const isTimelineDetachedRef = useRef(isTimelineDetached);
  isTimelineDetachedRef.current = isTimelineDetached;

  const readIsFollowOutputAtBottom = useStableEvent(
    () => !isTimelineDetachedRef.current && (isFollowingOutput() ?? nearBottom.get()),
  );
  const [isFollowOutputAtBottom, setIsFollowOutputAtBottom] = useState(true);

  const userScrollEngaged =
    engagementMode === "interactive" ||
    (engagementMode === "submit_follow_output" && !isTimelineDetached && isFollowOutputAtBottom);
  const userScrollEngagedRef = useRef(userScrollEngaged);
  userScrollEngagedRef.current = userScrollEngaged;

  const syncFollowOutput = useStableEvent(() => {
    const next = readIsFollowOutputAtBottom();
    setIsFollowOutputAtBottom((previous) => (previous === next ? previous : next));
    if (engagementModeRef.current === "submit_follow_output") {
      userScrollEngagedRef.current = next;
    }
  });

  const disarm = useCallback(() => {
    submitGeneration.current += 1;
    engagementModeRef.current = "none";
    userScrollEngagedRef.current = false;
    setEngagementMode("none");
  }, []);

  const markUserScrollEngaged = useStableEvent(() => {
    if (!canEngageEntriesRef.current || !getIsAppActivelyFocused()) return;
    if (engagementModeRef.current === "interactive") return;
    engagementModeRef.current = "interactive";
    userScrollEngagedRef.current = true;
    setEngagementMode("interactive");
  });

  const handleScrollIntent = useStableEvent(() => {
    submitGeneration.current += 1;
    markUserScrollEngaged();
  });

  const markSubmitFollowOutputEngaged = useStableEvent(() => {
    if (!canEngageEntriesRef.current || !getIsAppActivelyFocused()) return;
    if (engagementModeRef.current === "interactive") return;
    const following = readIsFollowOutputAtBottom();
    setIsFollowOutputAtBottom(following);
    engagementModeRef.current = "submit_follow_output";
    userScrollEngagedRef.current = following;
    setEngagementMode("submit_follow_output");
  });

  useLayoutEffect(() => {
    disarm();
    return () => {
      submitGeneration.current += 1;
    };
  }, [agentId, disarm, isActive, serverId, useTopicReadEntries, workspaceId]);

  useLayoutEffect(() => {
    if (isInitialHistoryLoading || !isPaneFocused || !isAppActivelyFocused) {
      disarm();
    }
  }, [disarm, isAppActivelyFocused, isInitialHistoryLoading, isPaneFocused]);

  useEffect(() => {
    if (!useTopicReadEntries || !isActive) return;
    return subscribeAppActiveFocus((focused) => {
      if (!focused) disarm();
    });
  }, [disarm, isActive, useTopicReadEntries]);

  useEffect(() => {
    if (!useTopicReadEntries || !isActive || engagementMode !== "submit_follow_output") return;
    syncFollowOutput();
    return nearBottom.subscribe(syncFollowOutput);
  }, [engagementMode, isActive, nearBottom, syncFollowOutput, useTopicReadEntries]);

  useEffect(() => {
    if (!useTopicReadEntries || !isActive) return;
    const unsubscribeScroll = subscribeToScrollIntent(handleScrollIntent);
    const unsubscribeViewportInteraction = subscribeToViewportInteraction(markUserScrollEngaged);
    return () => {
      unsubscribeScroll();
      unsubscribeViewportInteraction();
    };
  }, [
    agentId,
    handleScrollIntent,
    isActive,
    isInitialHistoryLoading,
    markUserScrollEngaged,
    serverId,
    streamViewportHostNode,
    subscribeToScrollIntent,
    subscribeToViewportInteraction,
    useTopicReadEntries,
    workspaceId,
  ]);

  return {
    userScrollEngaged,
    userScrollEngagedRef,
    markUserScrollEngaged,
    disarm,
    submitGeneration,
    markSubmitFollowOutputEngaged,
    syncFollowOutput,
  };
}

function useEntryTimelineViewportAutoRead(input: {
  useTopicReadEntries: boolean;
  entriesSupported: boolean;
  isActive: boolean;
  isPaneFocused: boolean;
  isAppActivelyFocused: boolean;
  isInitialHistoryLoading: boolean;
  isAuthoritativeHistoryReady: boolean;
  isTimelineDetached: boolean;
  cap: TopicViewportReadCap | null;
  queryClient: ReturnType<typeof useQueryClient>;
  serverId: string;
  workspaceId: string;
  agentId: string;
  timelineEpoch: string | null;
  summary: WorkspaceTopicReadSummary | null;
  snapshotRevision: number | null;
  visibleRowIds: readonly string[];
  visibleRowIdsRef: RefObject<readonly string[]>;
  displayedRows: readonly StreamItem[];
  threadEntries?: readonly TopicThreadEntry[];
  streamViewportHostNode: View | null;
  nearBottom: NearBottom;
  isFollowingOutput: () => boolean | undefined;
  subscribeToScrollIntent: (listener: () => void) => () => void;
  subscribeToViewportInteraction: (listener: () => void) => () => void;
}) {
  const {
    useTopicReadEntries,
    entriesSupported,
    isActive,
    isPaneFocused,
    isAppActivelyFocused,
    isInitialHistoryLoading,
    isAuthoritativeHistoryReady,
    isTimelineDetached,
    cap,
    queryClient,
    serverId,
    workspaceId,
    agentId,
    timelineEpoch,
    summary,
    snapshotRevision,
    visibleRowIds,
    visibleRowIdsRef,
    displayedRows,
    threadEntries,
    streamViewportHostNode,
    nearBottom,
    isFollowingOutput,
    subscribeToScrollIntent,
    subscribeToViewportInteraction,
  } = input;

  const activeEntriesMode = useTopicReadEntries && entriesSupported;
  const capReadyForEntries = cap?.active ? cap.ready : true;
  const canEngageEntries = Boolean(
    activeEntriesMode &&
    isActive &&
    isPaneFocused &&
    !isInitialHistoryLoading &&
    isAuthoritativeHistoryReady &&
    capReadyForEntries,
  );
  const canEngageEntriesRef = useRef(canEngageEntries);
  canEngageEntriesRef.current = canEngageEntries;

  const canAdvanceEntries = Boolean(canEngageEntries && isAppActivelyFocused);
  const canAdvanceEntriesRef = useRef(canAdvanceEntries);
  canAdvanceEntriesRef.current = canAdvanceEntries;

  const {
    userScrollEngaged,
    userScrollEngagedRef,
    markUserScrollEngaged,
    disarm,
    submitGeneration,
    markSubmitFollowOutputEngaged,
    syncFollowOutput,
  } = useEntryViewportScrollEngagement({
    useTopicReadEntries: activeEntriesMode,
    isActive,
    isPaneFocused,
    isAppActivelyFocused,
    isInitialHistoryLoading,
    isTimelineDetached,
    canEngageEntriesRef,
    serverId,
    workspaceId,
    agentId,
    streamViewportHostNode,
    nearBottom,
    isFollowingOutput,
    subscribeToScrollIntent,
    subscribeToViewportInteraction,
  });

  const activeTopicReadSummary = activeEntriesMode ? summary : null;

  const visibleUnreadEntries = useMemo(() => {
    if (!activeTopicReadSummary || visibleRowIds.length === 0) return [];
    return resolveVisibleUnreadMainOutputEntries({
      visibleRowIds,
      displayedRows,
      topicReadSummary: activeTopicReadSummary,
      timelineEpoch,
      threadEntries,
    });
  }, [activeTopicReadSummary, displayedRows, threadEntries, timelineEpoch, visibleRowIds]);

  const { dispatchEntryRead } = useTopicEntryViewportAutoReadTimers({
    useTopicReadEntries: activeEntriesMode,
    canAdvance: canAdvanceEntries,
    canAdvanceRef: canAdvanceEntriesRef,
    userScrollEngaged,
    userScrollEngagedRef,
    queryClient,
    serverId,
    workspaceId,
    agentId,
    summary: activeTopicReadSummary,
    snapshotRevision,
    visibleUnreadEntries,
  });

  const pendingTopicMessageJump = usePendingTopicMessageJump(serverId, agentId, "timeline");
  const entryReadActivationRef = useRef<{
    eligible: boolean;
    pending: boolean;
    skipped: boolean;
  }>({ eligible: false, pending: false, skipped: false });

  useLayoutEffect(() => {
    entryReadActivationRef.current = { eligible: false, pending: false, skipped: false };
  }, [agentId, serverId, workspaceId]);

  useEffect(() => {
    handleTopicReadEntryActivation({
      activeEntriesMode,
      isActive,
      isPaneFocused,
      isAppActivelyFocused,
      isInitialHistoryLoading,
      isAuthoritativeHistoryReady,
      isTimelineDetached,
      pendingTopicMessageJump,
      summary: activeTopicReadSummary,
      activationRef: entryReadActivationRef,
      dispatchEntryRead,
    });
  }, [
    activeEntriesMode,
    activeTopicReadSummary,
    dispatchEntryRead,
    isActive,
    isAppActivelyFocused,
    isAuthoritativeHistoryReady,
    isInitialHistoryLoading,
    isPaneFocused,
    isTimelineDetached,
    pendingTopicMessageJump,
  ]);

  const completeSubmit = useStableEvent(
    (generation: number, submittedRows: ReadonlySet<string>) => {
      if (
        generation !== submitGeneration.current ||
        !canAdvanceEntries ||
        !getIsAppActivelyFocused()
      )
        return;
      if (activeTopicReadSummary) {
        const stillVisible = visibleRowIdsRef.current.filter((id) => submittedRows.has(id));
        const entries = resolveVisibleUnreadMainOutputEntries({
          visibleRowIds: stillVisible,
          displayedRows,
          topicReadSummary: activeTopicReadSummary,
          timelineEpoch,
          threadEntries,
        });
        for (const entry of entries) dispatchEntryRead(entry.entryId, activeTopicReadSummary.epoch);
      }
      markSubmitFollowOutputEngaged();
    },
  );

  const beginMessageSubmit = useStableEvent(() => {
    if (!canAdvanceEntries || !getIsAppActivelyFocused()) return;
    const generation = submitGeneration.current;
    const submittedRows = new Set(visibleRowIdsRef.current);
    // Only this submission owns the callback. Rejection drops it without publishing any state.
    return () => completeSubmit(generation, submittedRows);
  });

  return { markUserScrollEngaged, disarm, beginMessageSubmit, syncFollowOutput };
}

function useMainTimelineViewportRead(input: {
  isMainControl: boolean | undefined;
  isActive: boolean;
  isInitialHistoryLoading: boolean;
  isAuthoritativeHistoryReady: boolean;
  isTimelineDetached: boolean;
  subagentReportsConfig?: AgentStreamViewProps["subagentReportsConfig"];
  fallbackWorkspaceId?: string;
  serverId: string;
  agentId: string;
  timelineEpoch: string | null;
  items: readonly StreamItem[];
  displayedRows: readonly StreamItem[];
  isTurnActive: boolean;
  timelineSubagentTasks?: AgentStreamViewProps["timelineSubagentTasks"];
  timelineSubagentAnchors?: AgentStreamViewProps["timelineSubagentAnchors"];
  client: DaemonClient | null;
  subagentReportsEnabled: boolean;
  streamViewportHostNode: View | null;
  nearBottom: NearBottom;
  isFollowingOutput: () => boolean | undefined;
  subscribeToScrollIntent: (listener: () => void) => () => void;
  subscribeToViewportInteraction: (listener: () => void) => () => void;
  onSubagentReportVisibleRowIdsChange?: (visibleRowIds: readonly string[]) => void;
}) {
  const {
    isMainControl,
    isActive,
    isInitialHistoryLoading,
    isAuthoritativeHistoryReady,
    isTimelineDetached,
    subagentReportsConfig,
    fallbackWorkspaceId,
    serverId,
    agentId,
    timelineEpoch,
    items,
    displayedRows,
    isTurnActive,
    timelineSubagentTasks,
    timelineSubagentAnchors,
    client,
    onSubagentReportVisibleRowIdsChange,
    subagentReportsEnabled,
    streamViewportHostNode,
    nearBottom,
    isFollowingOutput,
    subscribeToScrollIntent,
    subscribeToViewportInteraction,
  } = input;
  const queryClient = useQueryClient();
  const isAppActivelyFocused = useAppActivelyFocused();
  const cap = useContext(TopicViewportReadCapContext);
  const supportsTopicReadEntries = useHostFeature(serverId, "workspaceTopicReadEntries");
  const supportsTopicReadState = useHostFeature(serverId, "workspaceTopicReadState");
  const supportsGuardedAttentionClear = useHostFeature(serverId, "teamConclusionAttention");
  const {
    isPaneFocused,
    workspaceId,
    useTopicReadEntries,
    useLegacyTopicRead,
    useTopicRead,
    useLegacyMainRead,
    enabled,
  } = resolveMainViewportReadModes({
    isMainControl,
    subagentReportsConfig,
    fallbackWorkspaceId,
    supportsTopicReadEntries,
    supportsTopicReadState,
    supportsGuardedAttentionClear,
  });

  const [visibleRowIds, setVisibleRowIds] = useState<readonly string[]>([]);
  const visibleRowIdsRef = useRef<readonly string[]>([]);
  const reportVisibleRowIds = useStableEvent((nextIds: readonly string[]) => {
    if (!enabled) return;
    visibleRowIdsRef.current = nextIds;
    setVisibleRowIds((current) =>
      areStringArraysEqual(current, nextIds) ? current : [...nextIds],
    );
  });

  useEffect(() => {
    if (!enabled || !isActive) {
      visibleRowIdsRef.current = [];
      setVisibleRowIds((current) => (current.length === 0 ? current : []));
    }
  }, [agentId, enabled, isActive, serverId, workspaceId]);

  const topicReadState = useWorkspaceTopicReadState(
    serverId,
    workspaceId,
    useTopicRead ? agentId : null,
    useTopicRead && isActive,
  );
  const cachedThreadEntries = useCachedWorkspaceTopicEntries(
    queryClient,
    useTopicRead,
    serverId,
    workspaceId,
    agentId,
  );

  const agentMeta = useSessionStore(
    useShallow((state) => selectMainViewportReadAgentMeta(state, serverId, agentId)),
  );

  const canAdvanceLegacy = Boolean(
    enabled && isActive && isPaneFocused && isAppActivelyFocused && cap?.ready,
  );
  const canAdvanceLegacyRef = useRef(canAdvanceLegacy);
  canAdvanceLegacyRef.current = canAdvanceLegacy;

  const { markUserScrollEngaged, disarm, beginMessageSubmit, syncFollowOutput } =
    useEntryTimelineViewportAutoRead({
      useTopicReadEntries,
      entriesSupported: topicReadState.entriesSupported,
      isActive,
      isPaneFocused,
      isAppActivelyFocused,
      isInitialHistoryLoading,
      isAuthoritativeHistoryReady,
      isTimelineDetached,
      cap,
      queryClient,
      serverId,
      workspaceId,
      agentId,
      timelineEpoch,
      summary: topicReadState.snapshot?.summary ?? null,
      snapshotRevision: topicReadState.snapshot?.revision ?? null,
      visibleRowIds,
      visibleRowIdsRef,
      displayedRows,
      threadEntries: cachedThreadEntries,
      streamViewportHostNode,
      nearBottom,
      isFollowingOutput,
      subscribeToScrollIntent,
      subscribeToViewportInteraction,
    });

  const visibleRowIdSet = useMemo(() => new Set(visibleRowIds), [visibleRowIds]);
  const visibleTopicCandidates = useMemo(() => {
    if (!useLegacyTopicRead || !canAdvanceLegacy || !topicReadState.snapshot) return [];
    return computeVisibleMainConclusionWatermarks({
      serverId,
      items,
      tasks: timelineSubagentTasks,
      threadEntries: cachedThreadEntries,
      topicAnchors: timelineSubagentAnchors,
      readSnapshot: topicReadState.snapshot,
      pendingInboxItems: agentMeta.pendingInboxItems,
      isTurnActive,
      visibleRowIds: visibleRowIdSet,
      cap,
    });
  }, [
    agentMeta.pendingInboxItems,
    cachedThreadEntries,
    canAdvanceLegacy,
    cap,
    isTurnActive,
    items,
    serverId,
    timelineSubagentAnchors,
    timelineSubagentTasks,
    topicReadState.snapshot,
    useLegacyTopicRead,
    visibleRowIdSet,
  ]);

  useTopicViewportAutoReadTimers({
    useTopicRead: useLegacyTopicRead,
    canAdvance: canAdvanceLegacy,
    canAdvanceRef: canAdvanceLegacyRef,
    queryClient,
    serverId,
    workspaceId,
    agentId,
    visibleTopicCandidates,
  });

  useLegacyMainViewportAutoRead({
    useLegacyMainRead,
    canAdvance: canAdvanceLegacy,
    canAdvanceRef: canAdvanceLegacyRef,
    client,
    serverId,
    workspaceId,
    agentId,
    isTurnActive,
    agentMeta,
    items,
    visibleRowIdSet,
  });

  const handleCombinedVisibleRowIdsChange = useStableEvent((nextIds: readonly string[]) => {
    onSubagentReportVisibleRowIdsChange?.(nextIds);
    reportVisibleRowIds(nextIds);
  });

  return {
    enabled,
    reportVisibleRowIds,
    markUserScrollEngaged,
    disarm,
    beginMessageSubmit,
    syncFollowOutput,
    onVisibleRowIdsChange:
      subagentReportsEnabled || enabled ? handleCombinedVisibleRowIdsChange : undefined,
  };
}

function useStreamViewportHost() {
  const ref = useRef<View | null>(null);
  const [node, setNode] = useState<View | null>(null);
  const [layout, setLayout] = useState<LayoutRectangle>();
  const attach = useCallback((host: View | null) => {
    ref.current = host;
    setNode(host);
  }, []);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout;
    setLayout((previous) =>
      previous?.width === next.width &&
      previous.height === next.height &&
      previous.x === next.x &&
      previous.y === next.y
        ? previous
        : next,
    );
  }, []);
  return {
    ref,
    node,
    layout,
    props: {
      ref: attach,
      collapsable: isWeb ? undefined : false,
      onLayout: isWeb ? undefined : handleLayout,
    },
  };
}

function renderSubagentReportsOverlay(
  controller: SubagentReportsController,
  drawerBoundaryNode: View | null,
  drawerBoundaryRef: RefObject<View | null>,
  drawerBoundaryLayout: LayoutRectangle | undefined,
  drawerBottomClearance: number | undefined,
) {
  if (!controller.enabled) return null;
  return (
    <>
      <SubagentReportDockedRail
        docked={controller.isWideRailDocked}
        railLeft={controller.railLeft}
        railWidth={controller.railWidth}
        groups={controller.groups}
        totalCount={controller.totalCount}
        unreadCount={controller.unreadCount}
        canMarkAllRead={controller.canMarkAllRead}
        isMarkingAllRead={controller.isMarkingAllRead}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
        onMarkAllRead={controller.handleMarkAllRead}
        onMarkRead={controller.markReadEntry}
        onResolveConfirmation={controller.resolveConfirmation}
      />
      <SubagentReportDrawer
        open={controller.drawerOpen}
        onClose={controller.closeDrawer}
        boundaryNode={drawerBoundaryNode}
        boundaryRef={drawerBoundaryRef}
        boundaryLayout={drawerBoundaryLayout}
        bottomClearance={drawerBottomClearance}
        groups={controller.groups}
        totalCount={controller.totalCount}
        unreadCount={controller.unreadCount}
        canMarkAllRead={controller.canMarkAllRead}
        isMarkingAllRead={controller.isMarkingAllRead}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
        onMarkAllRead={controller.handleMarkAllRead}
        onMarkRead={controller.markReadEntry}
        onResolveConfirmation={controller.resolveConfirmation}
      />
      {controller.savedSummary !== null ? (
        <SubagentReportSavedSummary
          preview={controller.savedSummary}
          onClose={controller.closeSavedSummary}
        />
      ) : null}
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

function useResolvedSubagentReportGate(input: {
  serverId: string | undefined;
  contextServerId: string | undefined;
  agentId: string;
  subagentReportsConfig: AgentStreamViewProps["subagentReportsConfig"];
  hideSubagentReportsInStream: boolean | undefined;
}) {
  const resolvedServerId = input.serverId ?? input.contextServerId ?? "";
  // COMPAT(subagentReportKinds): added after v0.17.4, remove gate after 2027-06-03.
  const supportsSubagentReportKinds = useHostFeature(resolvedServerId, "subagentReportKinds");
  // Single capability result decides the subagent report directory; raw reports hide only when
  // `subagentReportKinds` is advertised by the host.
  const subagentReportDirectoryEnabled = useSubagentReportsDirectoryEnabled({
    enabled: Boolean(input.subagentReportsConfig?.workspaceId),
    serverId: resolvedServerId,
    workspaceId: input.subagentReportsConfig?.workspaceId,
    mainAgentId: input.agentId,
  });
  return {
    resolvedServerId,
    subagentReportDirectoryEnabled,
    hideSubagentReports:
      Boolean(input.hideSubagentReportsInStream) &&
      subagentReportDirectoryEnabled &&
      supportsSubagentReportKinds,
  };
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
      isMainControl,
      timelineSubagentAnchors,
      timelineSubagentTasks,
      subagentReportsConfig,
      historyPagination,
    },
    ref,
  ) {
    const expandConclusions = Boolean(expandConclusionsByDefault);
    const { t, i18n } = useTranslation();
    const subagentReportsCopy = getSubagentReportsCopy(i18n.language);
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

    // Single capability result decides both the subagent report directory and hiding raw reports.
    const { resolvedServerId, subagentReportDirectoryEnabled, hideSubagentReports } =
      useResolvedSubagentReportGate({
        serverId,
        contextServerId: context.serverId,
        agentId,
        subagentReportsConfig,
        hideSubagentReportsInStream,
      });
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
    const { openOutsideDirectory, unsupportedFileReveal } = useInlinePathFileManager(
      resolvedServerId,
      client,
    );
    const inlinePathOpener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot,
          resolveRelativeFiles: true,
          client,
          unsupportedFileReveal,
          openFile: openInlineFile,
          openDirectory: openInlineDirectory,
          openOutsideDirectory,
        }),
      [
        workspaceRoot,
        client,
        unsupportedFileReveal,
        openInlineFile,
        openInlineDirectory,
        openOutsideDirectory,
      ],
    );
    const handleInlinePathPress = useStableEvent(
      (target: InlinePathTarget, disposition: OpenFileDisposition) => {
        if (isActive) void inlinePathOpener.open(target, disposition);
      },
    );

    const cancelInlinePathOpen = useStableEvent(() => inlinePathOpener.cancel());
    useLayoutEffect(() => inlinePathOpener.cancel, [inlinePathOpener]);
    useLayoutEffect(() => {
      return () => {
        cancelPendingFileLinkLookup(handleInlinePathPress);
        cancelInlinePathOpen();
      };
    }, [
      handleInlinePathPress,
      cancelInlinePathOpen,
      isActive,
      resolvedServerId,
      context.workspaceId,
      workspaceRoot,
      client,
      agentId,
    ]);

    const handleToolCallOpenFile = useStableEvent((filePath: string) => {
      if (isActive) {
        cancelPendingFileLinkLookup(handleInlinePathPress);
        void inlinePathOpener.open({ raw: filePath, path: filePath }, "preferred", {
          revealUnsupportedFile: false,
        });
      }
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
    const { items: streamItemsWithThreadOutputs, isFetchingThreadEntries } =
      useTimelineWithThreadOutputs({
        isMainControl,
        directoryEnabled: subagentReportDirectoryEnabled,
        isActive,
        serverId: resolvedServerId,
        workspaceId: context.workspaceId,
        subagentReportsConfig,
        agentId,
        tail: effectiveStreamItems,
        head: effectiveStreamHead,
        timelineEpoch,
      });
    const effectiveTurnPresentation = useRetainedValue(
      turnPresentation,
      isActive,
      presenters.scope,
    );
    const subagentsByRootMessageId = useTimelineSubagentIndex({
      active: isActive,
      enabled: isMainControl,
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
        tail: streamItemsWithThreadOutputs,
        head: effectiveStreamHead ?? EMPTY_STREAM_HEAD,
        transform: transformTimelineItem,
        display: chatDisplay,
        autoExpandReasoning,
        expandedTurnHostIds,
        isTurnActive,
        activeTurnId: effectiveTurnPresentation.turnId,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        keepTurnDetailVisible: isMainControl ? keepsMainTimelineDetailVisible : undefined,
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
      streamItemsWithThreadOutputs,
      effectiveStreamHead,
      transformTimelineItem,
      chatDisplay,
      autoExpandReasoning,
      expandedTurnHostIds,
      isTurnActive,
      effectiveTurnPresentation.turnId,
      effectiveTurnPresentation.startedAt,
      isMainControl,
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
      sourceItems: streamItemsWithThreadOutputs,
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
    const handleUpdateHostForLocate = useCallback(() => {
      toast?.error(t("topicWorkbench.topicStream.updateHostToLocateHistory"));
    }, [t, toast]);
    const handleReportJumpNoTarget = useCallback(() => {
      toast?.error(subagentReportsCopy.jumpNoTargetError);
    }, [subagentReportsCopy.jumpNoTargetError, toast]);
    const handleReportJumpScrollFailed = useCallback(() => {
      toast?.error(subagentReportsCopy.jumpScrollFailedError);
    }, [subagentReportsCopy.jumpScrollFailedError, toast]);
    // Chat find and the chat outline address messages, and an assistant message is a
    // group of block rows, so these hold message ids and never row ids. Only the head
    // changes per streamed delta, so the history set is keyed on mounted history alone.
    const mountedHistoryMessageIds = useMemo(
      () => new Set(baseRenderModel.history.map(getStreamItemMessageId)),
      [baseRenderModel.history],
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
      revealLoadedMessage: revealLoadedHistory,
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
    const disarmViewportRead = useStableEvent((): void => mainTimelineViewportRead.disarm());
    const scrollToBottom = useStableEvent(() => {
      nearBottom.confirmReadingIntent();
      navigateToTail();
    });
    const jumpToOutlinePrompt = useStableEvent((seq: number) => {
      disarmViewportRead();
      cancelTailRequest();
      jumpToPrompt(seq);
    });
    const returnToOutlinePosition = useStableEvent(() => {
      disarmViewportRead();
      cancelTailRequest();
      chatOutline.returnToReadingPosition();
    });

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

    const revealLoadedMessage = useStableEvent((messageId: string): boolean => {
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
    const subscribeToScrollIntent = useStableEvent(
      (listener: () => void) =>
        viewportRef.current?.subscribeToScrollIntent?.(listener) ?? (() => undefined),
    );
    const subscribeToViewportInteraction = useStableEvent(
      (listener: () => void) =>
        viewportRef.current?.subscribeToViewportInteraction?.(listener) ?? (() => undefined),
    );
    const isViewportFollowingOutput = useStableEvent(() =>
      viewportRef.current?.isFollowingOutput?.(),
    );
    useTopicMessageJumpEffect({
      onProgrammaticJump: disarmViewportRead,
      isActive,
      isMainControl,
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
    const { highlightedPermissionRequestId, triggerPermissionHighlight } =
      useHighlightedPermissionRequest(resolvedServerId, agentId);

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
              onStartFileLinkOpen={cancelInlinePathOpen}
              onOpenWorkspaceFile={handleInlinePathPress}
              toast={toast}
            >
              <ChatFindExpansion messageId={getStreamItemMessageId(item)}>
                {(renderFullContent) => (
                  <AssistantMessage
                    itemId={item.id}
                    renderFullContent={
                      renderFullContent ||
                      (isMainControl === true && layoutItem.phase === "complete")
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
        cancelInlinePathOpen,
        client,
        expandConclusions,
        handleInlinePathPress,
        isMainControl,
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
        return renderStreamItemWithTurnFooter({
          content,
          layoutItem,
          turnIndent: getTurnIndent(layoutItem),
          strategy: streamRenderStrategy,
          supportsTimelineCursor: supportsAgentForkContextCursor,
          onForkAssistantTurn: readOnly ? undefined : handleForkAssistantTurn,
        });
      },
      [
        getTurnIndent,
        handleForkAssistantTurn,
        readOnly,
        renderStreamItemContent,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );

    const pendingPermissionsNode = useMemo(
      () =>
        renderPendingPermissionsNode({
          pendingPermissions: pendingPermissionItems,
          client,
          agentId,
          highlightedPermissionRequestId,
        }),
      [agentId, client, highlightedPermissionRequestId, pendingPermissionItems],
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
    const renderModel = useMemo<AgentStreamRenderModel>(
      () => ({
        ...baseRenderModel,
        auxiliary: {
          pendingPermissions: pendingPermissionsNode,
          turnFooter: turnFooterNode,
        },
      }),
      [baseRenderModel, pendingPermissionsNode, turnFooterNode],
    );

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
      () => [...baseRenderModel.history, ...renderModel.segments.liveHead],
      [baseRenderModel.history, renderModel.segments.liveHead],
    );
    const bindConfirmationReply = useConfirmationReplyBinder(readOnly);
    const streamViewportHost = useStreamViewportHost();
    const {
      subagentReports,
      highlightedSubagentReport,
      dockedLeftRailInset,
      activePromptBarGutters,
      activePromptBarBackdropLeft,
      onVisibleRowIdsChange: handleSubagentReportVisibleRowIdsChange,
    } = useTimelineSubagentReportsSection({
      onProgrammaticJump: disarmViewportRead,
      subagentReportsConfig,
      subagentReportDirectoryEnabled,
      isMainControl,
      readOnly,
      hideSubagentReportsInStream: hideSubagentReports,
      isTurnActive,
      activeTurnId: effectiveTurnPresentation.turnId,
      isActive,
      resolvedServerId,
      agentId,
      timelineEpoch,
      isFetchingThreadEntries,
      presentation,
      mountedMessageIds,
      revealLoadedMessage,
      setToolCallGroupExpanded,
      scrollViewportToMessage,
      subscribeToScrollIntent,
      cancelTailRequest,
      handleTimelineHistoryLoadError,
      handleUpdateHostForLocate,
      handleReportJumpNoTarget,
      handleReportJumpScrollFailed,
      onReportLanded: bindConfirmationReply,
      reportItems,
      displayedRows,
      streamViewportHostRef: streamViewportHost.ref,
      contentMaxWidth,
      outlineInset,
    });
    const mainTimelineViewportRead = useMainTimelineViewportRead({
      isMainControl,
      isActive,
      isInitialHistoryLoading: Boolean(isInitialHistoryLoading),
      isAuthoritativeHistoryReady,
      isTimelineDetached,
      subagentReportsConfig,
      fallbackWorkspaceId: context.workspaceId,
      serverId: resolvedServerId,
      agentId,
      timelineEpoch,
      items: reportItems,
      displayedRows,
      isTurnActive,
      timelineSubagentTasks,
      timelineSubagentAnchors,
      client,
      subagentReportsEnabled: subagentReports.enabled,
      streamViewportHostNode: streamViewportHost.node,
      nearBottom,
      isFollowingOutput: isViewportFollowingOutput,
      subscribeToScrollIntent,
      subscribeToViewportInteraction,
      onSubagentReportVisibleRowIdsChange: handleSubagentReportVisibleRowIdsChange,
    });
    const { markUserScrollEngaged, beginMessageSubmit, syncFollowOutput } =
      mainTimelineViewportRead;
    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(reason = "jump-to-bottom") {
          if (reason !== "message-sent") disarmViewportRead();
          viewportRef.current?.scrollToBottom(reason);
          if (reason === "message-sent") syncFollowOutput();
        },
        prepareForViewportChange() {
          viewportRef.current?.prepareForViewportChange();
        },
        notifyComposerUserEngagement: markUserScrollEngaged,
        beginMessageSubmit,
      }),
      [beginMessageSubmit, disarmViewportRead, markUserScrollEngaged, syncFollowOutput],
    );
    useLayoutEffect(() => {
      if (routeBottomAnchorRequest?.requestKey !== undefined) disarmViewportRead();
    }, [disarmViewportRead, routeBottomAnchorRequest?.requestKey]);
    const handleVisibleRowIdsChange = mainTimelineViewportRead.onVisibleRowIdsChange;
    const handleUserScrollToBottom = useStableEvent(() => {
      markUserScrollEngaged();
      scrollToBottom();
    });
    usePendingTopicScrollEffect({
      onProgrammaticJump: disarmViewportRead,
      isMainControl,
      isActive,
      hideSubagentReportsInStream: hideSubagentReports,
      isTurnActive,
      activeTurnId: effectiveTurnPresentation.turnId,
      resolvedServerId,
      workspaceId: context.workspaceId,
      agentId,
      presentation,
      pendingPermissionItems,
      subagentReports: subagentReports.reports,
      isLoadingThreadEntries: subagentReports.isLoadingThreadEntries,
      isInitialHistoryLoading: Boolean(isInitialHistoryLoading),
      triggerReportHighlight: subagentReports.triggerLandedHighlight,
      triggerPermissionHighlight,
      timelineSubagentAnchors,
      timelineSubagentTasks,
      mountedMessageIds,
      revealLoadedMessage,
      setToolCallGroupExpanded,
      scrollToBottom,
      scrollViewportToMessage,
      cancelTailRequest,
      handleTimelineHistoryLoadError,
      handleUpdateHostForLocate,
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
              <View {...streamViewportHost.props} style={stylesheet.streamViewportHost}>
                <StreamExpansionProviders
                  toolCallExpansion={toolCallExpansion}
                  userMessageExpansion={userMessageExpansion}
                  assistantMessageExpansion={assistantMessageExpansion}
                  unreadSourceGroupId={unreadSourceGroupId}
                  highlightedSubagentReport={highlightedSubagentReport}
                >
                  <NativeReadingEpochContext.Provider value={timelineEpoch}>
                    {streamRenderStrategy.render({
                      readingRowReplacements: presentation.readingRowReplacements,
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
                      onProgrammaticJump: disarmViewportRead,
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
                {renderSubagentReportsOverlay(
                  subagentReports,
                  streamViewportHost.node,
                  streamViewportHost.ref,
                  streamViewportHost.layout,
                  bottomOverlayControlClearance,
                )}
                {renderChatOutlineRail(outlineInset, chatOutline, jumpToOutlinePrompt)}
                {activePromptBar.native}
                <ScrollToBottomButton
                  nearBottom={nearBottom}
                  isTimelineDetached={isTimelineDetached}
                  bottomOffset={scrollToBottomOffset}
                  onPress={handleUserScrollToBottom}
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
  if (left.isMainControl !== right.isMainControl) reasons.push("isMainControl");
  if (left.showAgentInteractions !== right.showAgentInteractions)
    reasons.push("showAgentInteractions");
  if (left.hideSubagentReportsInStream !== right.hideSubagentReportsInStream)
    reasons.push("hideSubagentReportsInStream");
  if (left.expandConclusionsByDefault !== right.expandConclusionsByDefault)
    reasons.push("expandConclusionsByDefault");
  if (left.timelineSubagentAnchors !== right.timelineSubagentAnchors)
    reasons.push("timelineSubagentAnchors");
  if (left.timelineSubagentTasks !== right.timelineSubagentTasks)
    reasons.push("timelineSubagentTasks");
  if (
    left.subagentReportsConfig?.workspaceId !== right.subagentReportsConfig?.workspaceId ||
    left.subagentReportsConfig?.workspaceHasTopic !==
      right.subagentReportsConfig?.workspaceHasTopic ||
    left.subagentReportsConfig?.isPaneFocused !== right.subagentReportsConfig?.isPaneFocused ||
    left.subagentReportsConfig?.onFocusPane !== right.subagentReportsConfig?.onFocusPane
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
  highlightedPermissionCard: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface2,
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

import type { ScrollToMessageOccurrence, StreamMessageScrollCompletion } from "./strategy";
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Dimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
  type ScrollViewProps,
  type ViewStyle,
} from "react-native";
import {
  LegendList,
  type LegendListRef,
  type LegendListRenderItemProps,
  type OnViewableItemsChangedInfo,
  useSyncLayout,
} from "@legendapp/list/react-native";
import { withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Button } from "@/components/ui/button";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useTranslation } from "react-i18next";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import type { Theme } from "@/styles/theme";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { shouldAnimateNativeScrollToBottom } from "./native-scroll-animation";
import { useRevisedHistoryRows } from "./history-row-revision";
import { useBottomAnchorController } from "./bottom-anchor-controller";
import { useScrollKeyboardDismiss } from "./scroll-keyboard-dismiss/use-scroll-keyboard-dismiss";
import {
  createNativeDisclosureHold,
  disclosureAnchor,
  createEndHoldDistance,
  type EndHoldDistance,
} from "./native-disclosure-hold";
import { EndPinnedScrollView } from "./native-end-pin";
import {
  createNativeReadingPositionTracker,
  NativeReadingEpochContext,
  findNativeMessageRowIndex,
  findNativeReadingStartIndex,
  resolveNativeReadingRowId,
} from "./native-reading-position";
import { createNewRowEstimates } from "./new-row-estimates";
import { createInitialDrawDistanceExpansion } from "./initial-draw-distance";
import type {
  DisclosureTriggerEdge,
  StreamReadingAnchor,
  StreamRenderInput,
  StreamStrategy,
  StreamViewportHandle,
} from "./strategy";
import { createStreamStrategy, isNearBottomForStreamRenderStrategy } from "./strategy";
import {
  isHistoryStartLoadingOperation,
  type HistoryStartPaginationInput,
} from "./history-start-pagination";
import { useHistoryStartPagination } from "./use-history-start-pagination";
import { nativeHistoryStartGeometry } from "./native-history-start-geometry";
import { useStreamTopOverlayInset } from "./top-overlay";
import {
  createHistoryStartSettleScheduler,
  type HistoryStartSettleScheduler,
} from "./history-start-settle-scheduler";
import type { ReadingRowReplacements } from "./reading-anchor";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const historyStartSlotStyle: ViewStyle = {
  alignItems: "center",
  justifyContent: "center",
  height: 32,
  flexShrink: 0,
};
const HISTORY_START_SETTLE_FRAMES = 2;
// Rendered distance on each side of the viewport. Smaller values blank the viewport while a fling
// crosses rows that were never measured (docs/agent-stream-disclosure.md).
const NATIVE_STREAM_DRAW_DISTANCE = 2000;
// Following resumes after a disclosure or a user scroll only from the end, so resuming never moves
// the rows the user is looking at. Web resumes within the same distance (strategy-web.tsx).
const AT_END_OFFSET_PX = 1;
const PROMPT_JUMP_TOP_INSET_PX = 8;
// A disclosure settles after this many frames without an item size change.
const DISCLOSURE_QUIET_FRAMES = 2;
const BOTTOM_ANCHOR_TRANSPORT_BEHAVIOR = Object.freeze({
  verificationDelayFrames: 2,
  verificationRetryMode: "recheck" as const,
});

type RowLayoutSyncRegistry = Map<string, () => void>;
interface MessageScrollRequest {
  messageId: string;
  completion?: StreamMessageScrollCompletion;
  readingRestore?: NativeReadingRestore;
  removeAbortListener?: () => void;
}

interface NativeReadingScope {
  agentId: string;
  epoch: string | null;
  routeRequestKey: string | undefined;
}

interface NativeReadingRestoreState extends NativeReadingScope {
  followingEnd: boolean;
  userScrolling: boolean;
  blocked: boolean;
}

interface NativeReadingRestore {
  scope: NativeReadingScope;
  sourceRowId: string;
  anchor: StreamReadingAnchor;
}

function canRestoreReading(state: NativeReadingRestoreState): boolean {
  return !state.followingEnd && !state.userScrolling && !state.blocked;
}

function sameReadingScope(a: NativeReadingScope, b: NativeReadingScope): boolean {
  return a.agentId === b.agentId && a.epoch === b.epoch && a.routeRequestKey === b.routeRequestKey;
}

export function resolveNativeReadingRestore(input: {
  previous: { scope: NativeReadingScope; anchor: StreamReadingAnchor };
  current: NativeReadingRestoreState;
  rows: readonly StreamItem[];
  replacements: ReadingRowReplacements | undefined;
}): NativeReadingRestore | null {
  const { previous, current, rows, replacements } = input;
  if (!canRestoreReading(current) || !sameReadingScope(previous.scope, current)) return null;
  const { rowId: sourceRowId, viewportOffset } = previous.anchor;
  const replacementId = replacements?.get(sourceRowId);
  if (!replacementId || rows.some((row) => row.id === sourceRowId)) return null;
  const replacement = rows.find((row) => row.id === replacementId);
  if (!replacement) return null;
  return {
    scope: previous.scope,
    sourceRowId,
    anchor: {
      rowId: replacement.id,
      messageId: getStreamItemMessageId(replacement),
      viewportOffset,
    },
  };
}

function messageScrollAnchor(request: MessageScrollRequest): StreamReadingAnchor | undefined {
  return request.completion?.readingAnchor ?? request.readingRestore?.anchor;
}

// A disclosure toggle changes a row from the row's own state, so LegendList's container does not
// re-render and would learn the new height from onLayout a task later, a frame after the change
// painted. The row's measurement trigger, called next to the toggle, batches the measurement and
// the corrected positions into the toggle's own commit.
function RowLayoutSync(props: {
  rowId: string;
  registry: RowLayoutSyncRegistry;
  children: ReactNode;
}) {
  const { rowId, registry } = props;
  const syncLayout = useSyncLayout();
  useLayoutEffect(() => {
    registry.set(rowId, syncLayout);
    return () => {
      if (registry.get(rowId) === syncLayout) {
        registry.delete(rowId);
      }
    };
  }, [registry, rowId, syncLayout]);
  return props.children;
}

function distanceFromEnd(input: {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}): number {
  return Math.max(0, input.contentHeight - input.viewportHeight - input.offsetY);
}
const viewportStyle: ViewStyle = { flex: 1 };
const initialFillStyle: ViewStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  alignItems: "center",
  justifyContent: "center",
};

function resolveNativeVisibleRowIds(input: {
  rows: readonly StreamItem[];
  startIndex: number | undefined;
  endIndex: number | undefined;
  viewableItems?: readonly { item: StreamItem; index: number }[];
}): string[] {
  const { rows, startIndex, endIndex, viewableItems } = input;
  if (viewableItems && viewableItems.length > 0) {
    return viewableItems.map(({ item }) => item.id);
  }
  if (startIndex !== undefined && endIndex !== undefined && endIndex >= startIndex) {
    return rows.slice(startIndex, endIndex + 1).map((row) => row.id);
  }
  return [];
}

function keyExtractor(item: { id: string }): string {
  return item.id;
}

function InitialDrawDistanceExpansion({ schedule }: { schedule: () => () => void }) {
  const isSidebarActive = useIsMobilePanelActive("agent-list");
  useLayoutEffect(() => {
    if (!isSidebarActive) return schedule();
  }, [schedule, isSidebarActive]);
  return null;
}

function NativeStreamViewport(props: StreamRenderInput & { strategy: StreamStrategy }) {
  const {
    agentId,
    segments,
    historyRowRevision,
    liveHeadRowRevision,
    readingRowReplacements,
    boundary,
    renderers,
    listEmptyComponent,
    viewportRef,
    routeBottomAnchorRequest,
    isAuthoritativeHistoryReady,
    isInitialHistoryLoading,
    revealInitialHistory,
    onNearBottomChange,
    onReadingPositionChange,
    onVisibleRowIdsChange,
    onNearHistoryStart,
    isLoadingOlderHistory,
    hasOlderHistory,
    olderHistoryProgressKey,
    scrollEnabled,
    listStyle,
    baseListContentContainerStyle,
    strategy,
  } = props;
  const isActive = useRetainedPanelActive();
  // Keep a screenful in reserve for a fling that starts before the full buffer mounts.
  const [drawDistance, setDrawDistance] = useState(() =>
    Math.min(Dimensions.get("window").height, NATIVE_STREAM_DRAW_DISTANCE),
  );
  const [drawDistanceExpansion] = useState(() =>
    createInitialDrawDistanceExpansion(
      { requestFrame: requestAnimationFrame, cancelFrame: cancelAnimationFrame },
      () => setDrawDistance(NATIVE_STREAM_DRAW_DISTANCE),
    ),
  );
  const { t } = useTranslation();
  const { renderHistoryMountedRow, renderLiveHeadRow, renderLiveAuxiliary } = renderers;
  const listRef = useRef<LegendListRef>(null);
  const pendingMessageScrollRef = useRef<MessageScrollRequest | null>(null);
  const [scrollIntentListeners] = useState(() => new Set<() => void>());
  const subscribeToScrollIntent = useCallback(
    (listener: () => void) => {
      scrollIntentListeners.add(listener);
      return () => {
        scrollIntentListeners.delete(listener);
      };
    },
    [scrollIntentListeners],
  );
  const [viewportInteractionListeners] = useState(() => new Set<() => void>());
  const subscribeToViewportInteraction = useCallback(
    (listener: () => void) => {
      viewportInteractionListeners.add(listener);
      return () => {
        viewportInteractionListeners.delete(listener);
      };
    },
    [viewportInteractionListeners],
  );
  const handleViewportInteractionCapture = useCallback(() => {
    for (const listener of viewportInteractionListeners) listener();
    return false;
  }, [viewportInteractionListeners]);
  const [queuedMessageScroll, setQueuedMessageScroll] = useState<MessageScrollRequest | null>(null);
  const cancelMessageScroll = useCallback(() => {
    const request = pendingMessageScrollRef.current;
    if (!request) return;
    pendingMessageScrollRef.current = null;
    request.removeAbortListener?.();
    listRef.current?.cancelScroll();
    request.completion?.onSettled(false);
  }, []);
  // LegendList places the rows once, behind a hidden reveal, when the list mounts.
  const [isListPlaced, setIsListPlaced] = useState(false);
  const isListPlacedRef = useRef(isListPlaced);
  isListPlacedRef.current = isListPlaced;
  const streamViewportMetricsRef = useRef({
    containerKey: "native-virtualized",
    contentHeight: 0,
    viewportWidth: 0,
    viewportHeight: 0,
    offsetY: 0,
    viewportMeasuredForKey: null as string | null,
    contentMeasuredForKey: null as string | null,
  });
  const scrollOffsetYRef = useRef(0);
  const isUserScrollActiveRef = useRef(false);
  const isMomentumScrollingRef = useRef(false);
  const readingSnapshotRef = useRef<{
    rows: StreamItem[];
    scope: NativeReadingScope;
    anchor: StreamReadingAnchor | null;
  } | null>(null);
  const interruptReadingRestore = useCallback(() => {
    const snapshot = readingSnapshotRef.current;
    if (snapshot) snapshot.anchor = null;
    if (pendingMessageScrollRef.current?.readingRestore) cancelMessageScroll();
  }, [cancelMessageScroll]);
  const scrollKeyboardDismiss = useScrollKeyboardDismiss();
  const userScrollEndFrameIdRef = useRef<number | null>(null);
  const isReleasedAtEndRef = useRef(false);
  const programmaticScrollEventBudgetRef = useRef(0);
  const historyStartReadyRef = useRef(false);
  const historyStartSettleSchedulerRef = useRef<HistoryStartSettleScheduler | null>(null);

  const historyItems = useMemo(() => {
    if (segments.historyVirtualized.length === 0) {
      return segments.historyMounted;
    }
    return [...segments.historyVirtualized, ...segments.historyMounted];
  }, [segments.historyMounted, segments.historyVirtualized]);
  const historyRows = useRevisedHistoryRows(historyItems, historyRowRevision);
  // Live rows are the tail of the list, so a row that finishes keeps its id, container and measured
  // size when it moves into history. A fresh identity per live-head change re-renders every live
  // row, which is how they pick up neighbour and expansion changes (`liveHeadRowRevision`).
  const liveRows = useMemo(() => {
    void liveHeadRowRevision;
    return segments.liveHead.map((item) => ({ ...item }));
  }, [segments.liveHead, liveHeadRowRevision]);
  const liveRowIds = useMemo(() => new Set(liveRows.map((item) => item.id)), [liveRows]);
  const [newRowEstimates] = useState(() => createNewRowEstimates<StreamItem>());
  const rows = useMemo(() => {
    const nextRows = [...historyRows, ...liveRows];
    newRowEstimates.noteRows(nextRows);
    return nextRows;
  }, [newRowEstimates, historyRows, liveRows]);
  const getEstimatedItemSize = useStableEvent((item: StreamItem) => newRowEstimates.estimate(item));
  const getHistoryStartPaginationInput = useStableEvent((): HistoryStartPaginationInput => {
    const metrics = streamViewportMetricsRef.current;
    const hasMeasuredViewport =
      metrics.viewportMeasuredForKey === metrics.containerKey &&
      metrics.contentMeasuredForKey === metrics.containerKey;
    return {
      ...nativeHistoryStartGeometry({
        contentHeight: metrics.contentHeight,
        viewportHeight: metrics.viewportHeight,
        offsetY: metrics.offsetY,
        topOverlayInset,
      }),
      hasOlderHistory,
      isLoadingOlderHistory,
      isReady:
        isActive &&
        isAuthoritativeHistoryReady &&
        historyStartReadyRef.current &&
        hasMeasuredViewport,
      progressKey: olderHistoryProgressKey,
    };
  });
  const { state: historyStartPaginationState, controller: historyStartPagination } =
    useHistoryStartPagination({
      initiallyVisible: !isInitialHistoryLoading,
      read: getHistoryStartPaginationInput,
      load: async () => onNearHistoryStart(),
      scheduleSettle: () => scheduleHistoryStartSettle(),
    });
  const readingEpoch = useContext(NativeReadingEpochContext);
  const [readingPositionTracker] = useState(createNativeReadingPositionTracker);
  const readingAgentIdRef = useRef(agentId);
  const canReadPosition =
    isActive && isListPlaced && historyStartPaginationState.visible && rows.length > 0;
  const topOverlayInset = useStreamTopOverlayInset();
  const readingLineInset = topOverlayInset + PROMPT_JUMP_TOP_INSET_PX;
  const resolveAdjustedViewableStart = useStableEvent(
    (
      list: LegendListRef,
      state: NonNullable<ReturnType<LegendListRef["getState"]>>,
      start: number | undefined,
      end: number,
      viewableItems:
        | Pick<OnViewableItemsChangedInfo<StreamItem>, "viewableItems">["viewableItems"]
        | undefined,
    ): { startIndex: number | undefined; viewableItems: typeof viewableItems } | null => {
      if (start === undefined || !rows[start]) {
        return { startIndex: start, viewableItems };
      }
      // The list's viewport starts behind the toolbar. Match the reading line to the jump inset
      // so the tail of the preceding row does not own the position after a jump.
      const anchor = list.anchorVisibleContent({ key: rows[start].id, hold: false });
      const position = state.positionAtIndex(start);
      if (!anchor || position === undefined) {
        return { startIndex: start, viewableItems };
      }
      const viewportStart = position + anchor.offset;
      const firstReadableIndex = findNativeReadingStartIndex({
        startIndex: start,
        endIndex: end,
        visibleTop: viewportStart + topOverlayInset,
        readingLine: viewportStart + readingLineInset,
        positionAtIndex: state.positionAtIndex,
        sizeAtIndex: state.sizeAtIndex,
      });
      if (firstReadableIndex === null) return null;
      return {
        startIndex: firstReadableIndex,
        viewableItems:
          firstReadableIndex > start
            ? viewableItems?.filter(({ index }) => index >= firstReadableIndex)
            : viewableItems,
      };
    },
  );
  const handleViewableItemsChanged = useStableEvent(
    (info?: Pick<OnViewableItemsChangedInfo<StreamItem>, "start" | "end" | "viewableItems">) => {
      refreshReadingSnapshot();
      const wantsReport = Boolean(onReadingPositionChange || onVisibleRowIdsChange);
      if (!canReadPosition || readingAgentIdRef.current !== agentId || !wantsReport) {
        return;
      }
      const list = listRef.current;
      const state = list?.getState();
      if (!list || !state || state.data !== rows) return;
      const start = info?.start ?? state.start;
      const end = info?.end ?? state.end;
      const adjusted = resolveAdjustedViewableStart(list, state, start, end, info?.viewableItems);
      if (!adjusted) {
        if (onReadingPositionChange) {
          readingPositionTracker.report(null, onReadingPositionChange, readingEpoch);
        }
        onVisibleRowIdsChange?.([]);
        return;
      }
      if (onVisibleRowIdsChange) {
        const visibleIds = resolveNativeVisibleRowIds({
          rows,
          startIndex: adjusted.startIndex,
          endIndex: end,
          viewableItems: adjusted.viewableItems,
        });
        onVisibleRowIdsChange(visibleIds);
      }
      if (onReadingPositionChange) {
        readingPositionTracker.report(
          resolveNativeReadingRowId({
            rows,
            startIndex: adjusted.startIndex,
            viewableItems: adjusted.viewableItems,
            readingRowReplacements,
          }),
          onReadingPositionChange,
          readingEpoch,
        );
      }
    },
  );
  useEffect(() => {
    const changedAgent = readingAgentIdRef.current !== agentId;
    readingAgentIdRef.current = agentId;
    if (!isActive || changedAgent) readingPositionTracker.reset();
    if (!isActive || !canReadPosition || changedAgent) {
      onVisibleRowIdsChange?.([]);
    }
    if (!isActive || (!onReadingPositionChange && !onVisibleRowIdsChange)) return;
    if ((changedAgent || !canReadPosition) && onReadingPositionChange)
      readingPositionTracker.report(null, onReadingPositionChange, readingEpoch);
    if (!canReadPosition) return;
    // LegendList only emits when the visible set changes, including during the hidden initial fill.
    handleViewableItemsChanged();
  }, [
    agentId,
    canReadPosition,
    handleViewableItemsChanged,
    isActive,
    onReadingPositionChange,
    onVisibleRowIdsChange,
    readingLineInset,
    readingEpoch,
    readingPositionTracker,
    readingRowReplacements,
    rows,
  ]);
  const onVisibleRowIdsChangeRef = useRef(onVisibleRowIdsChange);
  onVisibleRowIdsChangeRef.current = onVisibleRowIdsChange;
  useEffect(() => () => onVisibleRowIdsChangeRef.current?.([]), []);
  const evaluateHistoryStart = useStableEvent(() => historyStartPagination.update());
  const disposeHistoryStart = useStableEvent(() => historyStartPagination.dispose());
  const isHistoryStartSettling = useStableEvent(
    () => historyStartPagination.state.status === "settling",
  );
  const finishInitialFill = useStableEvent(() => historyStartPagination.reveal());
  const retryHistoryStart = useStableEvent(() => historyStartPagination.rearm());
  const scheduleHistoryStartSettle = useStableEvent(() => {
    let scheduler = historyStartSettleSchedulerRef.current;
    if (!scheduler) {
      scheduler = createHistoryStartSettleScheduler({
        settleFrames: HISTORY_START_SETTLE_FRAMES,
        requestFrame: requestAnimationFrame,
        cancelFrame: cancelAnimationFrame,
        isSettling: () => isHistoryStartSettling(),
        isLoading: () => getHistoryStartPaginationInput().isLoadingOlderHistory,
        onSettle: () => historyStartPagination.settle(),
      });
      historyStartSettleSchedulerRef.current = scheduler;
    }
    scheduler.schedule();
  });

  const clearPendingUserScrollEnd = useCallback(() => {
    if (userScrollEndFrameIdRef.current !== null) {
      cancelAnimationFrame(userScrollEndFrameIdRef.current);
      userScrollEndFrameIdRef.current = null;
    }
  }, []);

  const getBottomAnchorTransportBehavior = useCallback(() => BOTTOM_ANCHOR_TRANSPORT_BEHAVIOR, []);

  const scrollToBottom = useCallback(
    (animated: boolean) => {
      interruptReadingRestore();
      pendingMessageScrollRef.current = null;
      programmaticScrollEventBudgetRef.current = 3;
      const metrics = streamViewportMetricsRef.current;
      // The native scroll view finds its end from the content it has mounted, and the end pin holds
      // it from there. LegendList's own scrollToEnd keeps re-aiming at the end its JS sizes predict
      // until it lands, which runs ahead of the mount and scrolls the end out of view.
      const list = listRef.current;
      list?.cancelScroll();
      // The scroll component is `EndPinnedScrollView`, a ScrollView.
      (list?.getNativeScrollRef() as ScrollView | undefined)?.scrollToEnd({
        animated:
          animated &&
          shouldAnimateNativeScrollToBottom({
            distanceFromEnd: distanceFromEnd(metrics),
            viewportHeight: metrics.viewportHeight,
            drawDistance: NATIVE_STREAM_DRAW_DISTANCE,
          }),
      });
      const endOffsetY = Math.max(0, metrics.contentHeight - metrics.viewportHeight);
      scrollOffsetYRef.current = endOffsetY;
      streamViewportMetricsRef.current = { ...metrics, offsetY: endOffsetY };
      onNearBottomChange(true);
    },
    [interruptReadingRestore, onNearBottomChange],
  );

  const bottomAnchorController = useBottomAnchorController({
    agentId,
    routeRequest: routeBottomAnchorRequest,
    isAuthoritativeHistoryReady,
    renderStrategy: "legend-stream",
    getTransportBehavior: getBottomAnchorTransportBehavior,
    getMeasurementState: () => streamViewportMetricsRef.current,
    isNearBottom: () => {
      const metrics = streamViewportMetricsRef.current;
      return isNearBottomForStreamRenderStrategy({
        strategy,
        offsetY: metrics.offsetY,
        threshold: 32,
        contentHeight: metrics.contentHeight,
        viewportHeight: metrics.viewportHeight,
      });
    },
    scrollToBottom,
  });

  const [rowLayoutSyncRegistry] = useState<RowLayoutSyncRegistry>(() => new Map());
  const isAtEnd = useStableEvent(
    () => distanceFromEnd(streamViewportMetricsRef.current) <= AT_END_OFFSET_PX,
  );
  // A hold on the content end mounts the end pin while detached (`holdRow`). The release reads the
  // tracked distance instead of the offset: the content size reaches JS before the pin's scroll does.
  const [endHold, setEndHold] = useState<{ rowId: string; distance: EndHoldDistance } | null>(null);
  const releaseDisclosure = useStableEvent(() => {
    setEndHold(null);
    bottomAnchorController.releaseDisclosure({
      isAtEnd: endHold ? endHold.distance.current() <= AT_END_OFFSET_PX : isAtEnd(),
    });
    refreshReadingSnapshot();
  });
  const [disclosureHold] = useState(() =>
    createNativeDisclosureHold({
      quietFrames: DISCLOSURE_QUIET_FRAMES,
      requestFrame: requestAnimationFrame,
      cancelFrame: cancelAnimationFrame,
      onRelease: releaseDisclosure,
    }),
  );
  const cancelDisclosureHold = useStableEvent(() => {
    disclosureHold.cancel();
    setEndHold(null);
  });
  useEffect(() => () => cancelDisclosureHold(), [cancelDisclosureHold]);
  // The hold detaches the controller in the same event as `apply`, so the toggle's commit already
  // has end following off and LegendList anchoring on the held row, or on the row below it for a
  // trigger on the row's bottom edge. The row's measurement trigger makes that same commit carry
  // the row's new height. While following, a bottom trigger keeps following: the end pin holds the
  // content end, and with it the bottom of the row, in the frame the new height mounts.
  // The last row's bottom is the content end, which LegendList cannot anchor. The end pin can, from
  // any offset, but only once it is mounted: a pin that mounts with the new height anchors nothing.
  // So the toggle lands a frame after the pin's commit, whose mount runs before the frame's timers.
  const latestDisclosureAnchor = useStableEvent(
    (rowId: string, triggerEdge: DisclosureTriggerEdge) =>
      disclosureAnchor(rows, rowId, triggerEdge),
  );
  const holdRow = useStableEvent(
    (rowId: string, apply: () => void, triggerEdge: DisclosureTriggerEdge) => {
      interruptReadingRestore();
      cancelMessageScroll();
      const applyAndMeasure = () => {
        apply();
        rowLayoutSyncRegistry.get(rowId)?.();
      };
      if (triggerEdge === "bottom" && bottomAnchorController.mode === "sticky-bottom") {
        applyAndMeasure();
        return;
      }
      const anchor = disclosureAnchor(rows, rowId, triggerEdge);
      bottomAnchorController.holdForDisclosure();
      if (anchor.kind === "row" || !isListPlacedRef.current) {
        setEndHold(null);
        disclosureHold.hold(anchor);
        applyAndMeasure();
        return;
      }
      setEndHold({
        rowId,
        distance: createEndHoldDistance(distanceFromEnd(streamViewportMetricsRef.current)),
      });
      disclosureHold.holdNextFrame(
        () => latestDisclosureAnchor(rowId, triggerEdge),
        (latestAnchor) => {
          if (latestAnchor.kind === "row") setEndHold(null);
          applyAndMeasure();
        },
      );
    },
  );
  const handleItemSizeChanged = useStableEvent(
    (info: { size: number; previous: number; itemKey: string; itemData: StreamItem }) => {
      newRowEstimates.noteMeasured(info.itemData, info.size);
      disclosureHold.noteItemSizeChanged();
    },
  );
  const shouldRestorePosition = useStableEvent((item: StreamItem) => {
    const anchorRowId = disclosureHold.anchorRowId();
    return anchorRowId === null || item.id === anchorRowId;
  });
  // One owner keeps the scroll offset at any moment:
  // - Before the list has placed its rows for the agent: LegendList's initial scroll to the end. It
  //   keeps the rows hidden until they are measured and in place, so neither the pin nor the
  //   controller acts; the content does not count as measured yet (`handleContentSizeChange`).
  // - Following the end: the end pin. Rows added, rows resized and footer changes never scroll from
  //   JS; the pin holds the end in the frame the change mounts. The controller scrolls only for a
  //   viewport resize (the composer growing or shrinking), which the pin cannot see, and for an
  //   explicit jump, and both go to the native end (`scrollToBottom`). The keyboard does not resize
  //   the viewport: it translates the list with the composer. LegendList's end keeping stays off: it
  //   scrolls to the end its JS sizes predict, which runs ahead of the native mount, so it lands
  //   short of the real end and the controller reads that as the user scrolling away.
  // - A disclosure hold: the held row. The hold detaches the controller, which removes the pin, and
  //   LegendList keeps only the held row in place, or the row below it when the trigger sits on the
  //   held row's bottom edge. A bottom-edge hold while following leaves the end pin in charge, and
  //   one on the last row mounts the pin for the hold: the row's bottom is the content end.
  // - A user scroll: the finger. The controller detaches for the gesture, so streamed lines grow below
  //   the rows the user is dragging, and resumes following if the gesture ends at the end.
  // - Detached: the visible rows. LegendList keeps the first visible row in place, so history loading
  //   above or rows growing below leave what the user is reading where it is.
  const isFollowingEnd = bottomAnchorController.mode === "sticky-bottom";
  const isFollowingEndRef = useRef(isFollowingEnd);
  isFollowingEndRef.current = isFollowingEnd;
  const isFollowingOutput = useCallback(() => isFollowingEndRef.current, []);
  // An end hold pins the end only while its row's bottom is the end. A reply landing below the row
  // drops the pin in the commit that mounts the reply, so the reply grows below the held row.
  const isEndHeld =
    endHold !== null && disclosureAnchor(rows, endHold.rowId, "bottom").kind === "end";
  const isEndPinned = isFollowingEnd || isEndHeld;
  const pinsEnd = isEndPinned && isListPlaced;
  const maintainVisibleContentPosition = useMemo(
    () => (isEndPinned ? false : { data: true, size: true, shouldRestorePosition }),
    [isEndPinned, shouldRestorePosition],
  );
  // A new identity re-renders LegendList's scroll component, which is how the pin follows the mode.
  const renderScrollComponent = useCallback(
    (scrollProps: ScrollViewProps) => <EndPinnedScrollView {...scrollProps} pinEnd={pinsEnd} />,
    [pinsEnd],
  );
  const captureReadingAnchor = useStableEvent(() => {
    const list = listRef.current;
    const state = list?.getState();
    if (!canReadPosition || !list || !state || state.data !== rows) return null;
    const firstRow = rows[state.start];
    if (!firstRow) return null;
    const first = list.anchorVisibleContent({ key: firstRow.id, hold: false });
    const startPosition = state.positionAtIndex(state.start);
    if (!first || startPosition === undefined) return null;
    const viewportStart = startPosition + first.offset;
    const index = findNativeReadingStartIndex({
      startIndex: state.start,
      endIndex: state.end,
      visibleTop: viewportStart + topOverlayInset,
      readingLine: viewportStart + readingLineInset,
      positionAtIndex: state.positionAtIndex,
      sizeAtIndex: state.sizeAtIndex,
    });
    const row = index === null ? undefined : rows[index];
    if (!row) return null;
    const anchor = list.anchorVisibleContent({ key: row.id, hold: false });
    return anchor
      ? {
          rowId: row.id,
          messageId: getStreamItemMessageId(row),
          viewportOffset: -anchor.offset,
        }
      : null;
  });
  const readRestoreState = useStableEvent(
    (): NativeReadingRestoreState => ({
      agentId,
      epoch: readingEpoch,
      routeRequestKey: routeBottomAnchorRequest?.requestKey,
      followingEnd: isFollowingEnd,
      userScrolling: isUserScrollActiveRef.current || isMomentumScrollingRef.current,
      blocked:
        !canReadPosition ||
        !scrollEnabled ||
        endHold !== null ||
        disclosureHold.anchorRowId() !== null,
    }),
  );
  const measureReadingSnapshot = useStableEvent((state: NativeReadingRestoreState) => {
    if (!canRestoreReading(state) || pendingMessageScrollRef.current) return null;
    const measurement = listRef.current?.getState();
    if (!measurement || measurement.distanceFromEnd <= AT_END_OFFSET_PX) return null;
    return captureReadingAnchor();
  });
  const refreshReadingSnapshot = useStableEvent(() => {
    const snapshot = readingSnapshotRef.current;
    const current = readRestoreState();
    // LegendList can report new visibility before the parent's layout effect consumes the old
    // reading position. Only refresh observations for the data already recorded by that effect.
    if (snapshot?.rows === rows && sameReadingScope(snapshot.scope, current)) {
      snapshot.anchor = measureReadingSnapshot(current);
    }
  });
  const resolveScrollRowIndex = useStableEvent(
    (messageId: string, completion: StreamMessageScrollCompletion | undefined) =>
      completion?.readingAnchor
        ? rows.findIndex((row) => row.id === completion.readingAnchor?.rowId)
        : findNativeMessageRowIndex(rows, messageId),
  );
  const verifyMessageScrollLanding = useStableEvent((request: MessageScrollRequest) => {
    const list = listRef.current;
    const state = list?.getState();
    if (!canReadPosition || !list || !state || state.data !== rows) return false;
    const row = rows[resolveScrollRowIndex(request.messageId, request.completion)];
    if (!row) return false;
    const anchor = list.anchorVisibleContent({ key: row.id, hold: false });
    if (!anchor) return false;
    const offset = -anchor.offset;
    const saved = request.completion?.readingAnchor;
    const desiredOffset = saved?.viewportOffset ?? readingLineInset;
    if (Math.abs(offset - desiredOffset) <= 1) return true;
    if (saved || offset < topOverlayInset || offset >= state.scrollLength) return false;
    return offset > desiredOffset ? state.distanceFromEnd <= AT_END_OFFSET_PX : state.isAtStart;
  });

  const finishMessageScroll = useStableEvent((request: MessageScrollRequest) => {
    if (pendingMessageScrollRef.current !== request) return;
    pendingMessageScrollRef.current = null;
    request.removeAbortListener?.();
    const state = listRef.current?.getState();
    request.completion?.onSettled(verifyMessageScrollLanding(request));
    if (
      !request.readingRestore &&
      canReadPosition &&
      state &&
      state.distanceFromEnd <= AT_END_OFFSET_PX &&
      !pendingMessageScrollRef.current
    ) {
      bottomAnchorController.endUserScroll({ isAtEnd: true });
    }
    refreshReadingSnapshot();
  });
  const scrollToMessage = useStableEvent(
    (
      messageId: string,
      _occurrence?: ScrollToMessageOccurrence,
      completion?: StreamMessageScrollCompletion,
    ) => {
      props.onProgrammaticJump?.();
      interruptReadingRestore();
      const list = listRef.current;
      if (
        !canReadPosition ||
        !list ||
        completion?.signal.aborted ||
        resolveScrollRowIndex(messageId, completion) < 0
      )
        return false;

      // Give the jump ownership of the offset before asking LegendList to move it.
      clearPendingUserScrollEnd();
      isUserScrollActiveRef.current = false;
      cancelDisclosureHold();
      bottomAnchorController.beginUserScroll();
      bottomAnchorController.endUserScroll({ isAtEnd: false });
      onNearBottomChange(false);

      if (pendingMessageScrollRef.current) cancelMessageScroll();
      else list.cancelScroll();
      const request: MessageScrollRequest = { messageId, completion };
      if (completion) {
        const cancel = () => {
          if (pendingMessageScrollRef.current === request) cancelMessageScroll();
        };
        completion.signal.addEventListener("abort", cancel, { once: true });
        request.removeAbortListener = () => completion.signal.removeEventListener("abort", cancel);
      }
      pendingMessageScrollRef.current = request;
      setQueuedMessageScroll(request);
      return true;
    },
  );
  const startMessageScroll = useStableEvent((request: MessageScrollRequest) => {
    if (pendingMessageScrollRef.current !== request || pinsEnd) return;
    setQueuedMessageScroll(null);
    const list = listRef.current;
    // Older rows may have been prepended while the pin was being removed.
    const restore = request.readingRestore;
    const saved = messageScrollAnchor(request);
    const index = saved
      ? rows.findIndex((row) => row.id === saved.rowId)
      : resolveScrollRowIndex(request.messageId, request.completion);
    const row = rows[index];
    const state = readRestoreState();
    if (
      !canReadPosition ||
      !list ||
      !row ||
      (restore &&
        (list.getState().data !== rows ||
          !canRestoreReading(state) ||
          !sameReadingScope(restore.scope, state) ||
          rows.some((item) => item.id === restore.sourceRowId)))
    ) {
      cancelMessageScroll();
      return;
    }
    const scroll = list.scrollToKey({
      key: row.id,
      animated: !saved,
      viewPosition: 0,
      viewOffset: saved?.viewportOffset ?? readingLineInset,
    });
    void scroll.then(
      () => finishMessageScroll(request),
      () => {
        if (pendingMessageScrollRef.current === request) cancelMessageScroll();
      },
    );
  });
  useLayoutEffect(
    () => cancelMessageScroll,
    [agentId, canReadPosition, readingEpoch, cancelMessageScroll],
  );
  useLayoutEffect(() => {
    const previous = readingSnapshotRef.current;
    const current = readRestoreState();
    const activeRestore = pendingMessageScrollRef.current?.readingRestore;
    if (
      activeRestore &&
      (!canRestoreReading(current) ||
        !sameReadingScope(activeRestore.scope, current) ||
        (previous?.rows !== rows &&
          (!rows.some((row) => row.id === activeRestore.anchor.rowId) ||
            rows.some((row) => row.id === activeRestore.sourceRowId))))
    ) {
      cancelMessageScroll();
    }
    if (previous?.anchor && previous.rows !== rows && !pendingMessageScrollRef.current) {
      const restore = resolveNativeReadingRestore({
        previous: { scope: previous.scope, anchor: previous.anchor },
        current,
        rows,
        replacements: readingRowReplacements,
      });
      if (restore) {
        const request = { messageId: restore.anchor.messageId, readingRestore: restore };
        pendingMessageScrollRef.current = request;
        setQueuedMessageScroll(request);
      }
    }
    readingSnapshotRef.current = {
      rows,
      scope: current,
      anchor: measureReadingSnapshot(current),
    };
  }, [
    agentId,
    canReadPosition,
    cancelMessageScroll,
    endHold,
    isFollowingEnd,
    measureReadingSnapshot,
    readingEpoch,
    readingLineInset,
    readingRowReplacements,
    readRestoreState,
    routeBottomAnchorRequest?.requestKey,
    rows,
    scrollEnabled,
  ]);
  useLayoutEffect(() => {
    if (
      pinsEnd ||
      !queuedMessageScroll ||
      pendingMessageScrollRef.current !== queuedMessageScroll
    ) {
      return;
    }
    // Wait for the commit without the end pin and its native mount before issuing the jump.
    const frame = requestAnimationFrame(() => startMessageScroll(queuedMessageScroll));
    return () => cancelAnimationFrame(frame);
  }, [pinsEnd, queuedMessageScroll, startMessageScroll]);
  // No keyboard inset: one committed after the keyboard settles moves every row when the end pin is
  // not holding the offset (docs/agent-stream-disclosure.md).
  const listContentContainerStyle = useMemo(
    () => [baseListContentContainerStyle, { paddingTop: topOverlayInset }],
    [baseListContentContainerStyle, topOverlayInset],
  );

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      historyStartReadyRef.current = true;
      evaluateHistoryStart();
    });
    return () => {
      cancelAnimationFrame(frame);
      clearPendingUserScrollEnd();
      disposeHistoryStart();
      historyStartSettleSchedulerRef.current?.cancel();
      historyStartSettleSchedulerRef.current = null;
    };
  }, [clearPendingUserScrollEnd, disposeHistoryStart, evaluateHistoryStart]);

  useEffect(() => {
    const handle: StreamViewportHandle = {
      scrollToBottom: (reason = "jump-to-bottom") => {
        interruptReadingRestore();
        bottomAnchorController.requestLocalAnchor({
          agentId,
          reason,
        });
      },
      prepareForViewportChange: () => {
        bottomAnchorController.prepareForStickyViewportChange();
      },
      holdRow,
      scrollToMessage,
      captureReadingAnchor,
      subscribeToScrollIntent,
      subscribeToViewportInteraction,
      isFollowingOutput,
    };
    viewportRef.current = handle;
    return () => {
      if (viewportRef.current === handle) {
        viewportRef.current = null;
      }
    };
  }, [
    agentId,
    bottomAnchorController,
    captureReadingAnchor,
    holdRow,
    interruptReadingRestore,
    isFollowingOutput,
    scrollToMessage,
    subscribeToScrollIntent,
    subscribeToViewportInteraction,
    viewportRef,
  ]);

  // The scroll-to-bottom button shows whenever following would not resume on its own. A detached
  // list resumes only from the end, so the button shows anywhere short of it. While following, the
  // offset can trail content growth for a frame, so the controller's wider threshold keeps the
  // button from flashing.
  const publishNearBottom = useStableEvent(() => {
    const metrics = streamViewportMetricsRef.current;
    onNearBottomChange(
      bottomAnchorController.mode === "detached"
        ? distanceFromEnd(metrics) <= AT_END_OFFSET_PX
        : isNearBottomForStreamRenderStrategy({
            strategy,
            offsetY: metrics.offsetY,
            threshold: 32,
            contentHeight: metrics.contentHeight,
            viewportHeight: metrics.viewportHeight,
          }),
    );
  });

  // Following starts and stops without a scroll, for example when a disclosure hold begins short of
  // the end, and the button follows it.
  useEffect(() => {
    publishNearBottom();
  }, [isFollowingEnd, publishNearBottom]);

  const isScrollEventNearBottom = useStableEvent(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      return isNearBottomForStreamRenderStrategy({
        strategy,
        offsetY: contentOffset.y,
        threshold: 32,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      });
    },
  );

  const isScrollEventAtEnd = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    return (
      distanceFromEnd({
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      }) <= AT_END_OFFSET_PX
    );
  });

  const handleScroll = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const previousOffsetY = scrollOffsetYRef.current;
    scrollOffsetYRef.current = contentOffset.y;
    scrollKeyboardDismiss.onScroll(event);

    streamViewportMetricsRef.current = {
      contentHeight: Math.max(0, contentSize.height),
      viewportWidth: Math.max(0, layoutMeasurement.width),
      viewportHeight: Math.max(0, layoutMeasurement.height),
      containerKey: "native-virtualized",
      offsetY: contentOffset.y,
      viewportMeasuredForKey: "native-virtualized",
      contentMeasuredForKey: "native-virtualized",
    };

    const nearBottom = isScrollEventNearBottom(event);
    publishNearBottom();
    // Rows can cross the reading line without entering or leaving LegendList's visible range.
    handleViewableItemsChanged();

    evaluateHistoryStart();

    if (
      !isUserScrollActiveRef.current &&
      programmaticScrollEventBudgetRef.current > 0 &&
      distanceFromEnd({
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      }) <= 8
    ) {
      programmaticScrollEventBudgetRef.current -= 1;
    } else {
      programmaticScrollEventBudgetRef.current = 0;
      bottomAnchorController.handleScrollNearBottomChange({
        nextIsNearBottom: nearBottom,
        scrollDelta: contentOffset.y - previousOffsetY,
      });
    }
  });

  const handleScrollBeginDrag = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    for (const listener of scrollIntentListeners) listener();
    cancelMessageScroll();
    finishInitialFill();
    clearPendingUserScrollEnd();
    isMomentumScrollingRef.current = false;
    isUserScrollActiveRef.current = true;
    scrollKeyboardDismiss.onScrollBeginDrag(event);
    // The gesture takes the viewport from a disclosure hold. Size changes from a streaming row can
    // keep the hold's quiet frames from ever passing, and a held row that scrolls away would leave
    // no row LegendList may anchor a history page on. The gesture's end decides following.
    cancelDisclosureHold();
    bottomAnchorController.beginUserScroll();
    historyStartPagination.rearm();
    // The reserve follows the gesture. Expanding the buffer here shifted the measured
    // content and returned the viewport to the end during an Android fling.
    drawDistanceExpansion.pauseForScroll();
  });

  useEffect(() => {
    if (revealInitialHistory) finishInitialFill();
  }, [finishInitialFill, revealInitialHistory]);

  // A gesture ends at the end when the finger lifts at or past it, or when its momentum stops there.
  // A release past the end bounces back to it on iOS, and lines that land during the bounce scroll
  // in as they do while following. Momentum stopping short of the end, or output that arrived below
  // the viewport before the decision, leaves the list detached.
  // Drag end is deferred a frame so momentum can take ownership.
  const handleScrollEndDrag = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollKeyboardDismiss.onScrollEndDrag(event);
    if (!isUserScrollActiveRef.current) return;
    isReleasedAtEndRef.current = isScrollEventAtEnd(event);

    clearPendingUserScrollEnd();
    userScrollEndFrameIdRef.current = requestAnimationFrame(() => {
      userScrollEndFrameIdRef.current = null;
      isUserScrollActiveRef.current = false;
      bottomAnchorController.endUserScroll({
        isAtEnd: isReleasedAtEndRef.current || isAtEnd(),
      });
      refreshReadingSnapshot();
      drawDistanceExpansion.resumeAfterScroll();
    });
  });

  const handleMomentumScrollBegin = useStableEvent(() => {
    isMomentumScrollingRef.current = true;
    interruptReadingRestore();
    clearPendingUserScrollEnd();
  });

  const handleMomentumScrollEnd = useStableEvent(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      isMomentumScrollingRef.current = false;
      // Android can emit momentum-end after a programmatic anchor correction.
      // Only momentum that still owns the user gesture may settle scroll intent.
      if (!isUserScrollActiveRef.current) {
        return;
      }
      clearPendingUserScrollEnd();
      isUserScrollActiveRef.current = false;
      bottomAnchorController.endUserScroll({
        isAtEnd: isReleasedAtEndRef.current || isScrollEventAtEnd(event),
      });
      refreshReadingSnapshot();
      drawDistanceExpansion.resumeAfterScroll();
    },
  );

  const handleListLayout = useStableEvent((event: LayoutChangeEvent) => {
    const previousViewportWidth = streamViewportMetricsRef.current.viewportWidth;
    const previousViewportHeight = streamViewportMetricsRef.current.viewportHeight;
    const viewportWidth = Math.max(0, event.nativeEvent.layout.width);
    const viewportHeight = Math.max(0, event.nativeEvent.layout.height);
    streamViewportMetricsRef.current = {
      ...streamViewportMetricsRef.current,
      containerKey: "native-virtualized",
      viewportWidth,
      viewportHeight,
      viewportMeasuredForKey: "native-virtualized",
    };
    bottomAnchorController.handleViewportMetricsChange({
      previousViewportWidth,
      viewportWidth,
      previousViewportHeight,
      viewportHeight,
    });
    refreshReadingSnapshot();
    evaluateHistoryStart();
  });

  const handleContentSizeChange = useStableEvent((_width: number, height: number) => {
    const nextContentHeight = Math.max(0, height);
    streamViewportMetricsRef.current = {
      ...streamViewportMetricsRef.current,
      containerKey: "native-virtualized",
      contentHeight: nextContentHeight,
      contentMeasuredForKey: isListPlacedRef.current ? "native-virtualized" : null,
    };
    endHold?.distance.noteContentSize(streamViewportMetricsRef.current);
    bottomAnchorController.handleContentSizeChange();
    refreshReadingSnapshot();
    // Content growing below a detached viewport moves the end away without a scroll event.
    if (
      bottomAnchorController.mode === "detached" &&
      streamViewportMetricsRef.current.viewportHeight > 0
    ) {
      publishNearBottom();
    }
    evaluateHistoryStart();
    if (isHistoryStartSettling()) {
      scheduleHistoryStartSettle();
    }
  });

  const handleListPlaced = useStableEvent(() => {
    isListPlacedRef.current = true;
    setIsListPlaced(true);
    streamViewportMetricsRef.current = {
      ...streamViewportMetricsRef.current,
      contentMeasuredForKey: "native-virtualized",
    };
    bottomAnchorController.handleContentSizeChange();
    evaluateHistoryStart();
  });

  useEffect(() => {
    evaluateHistoryStart();
    if (isHistoryStartSettling()) {
      scheduleHistoryStartSettle();
    }
  }, [
    evaluateHistoryStart,
    hasOlderHistory,
    isActive,
    isAuthoritativeHistoryReady,
    isLoadingOlderHistory,
    olderHistoryProgressKey,
    scheduleHistoryStartSettle,
    isHistoryStartSettling,
  ]);

  // LegendList re-renders a mounted row only when its item or `extraData` changes, not when
  // renderItem does. Item identity carries content and display changes (`useRevisedHistoryRows`);
  // `extraData` carries the history renderer, whose identity changes with the history layout (a
  // reply gaining its completed footer when the next prompt arrives) and keeps its row's item.
  // StreamRow's memo limits that pass to the rows whose layout item changed.
  const renderItem = useStableEvent(
    ({ item, index }: LegendListRenderItemProps<StreamItem>): ReactElement => (
      <RowLayoutSync rowId={item.id} registry={rowLayoutSyncRegistry}>
        {liveRowIds.has(item.id)
          ? renderLiveHeadRow(item, index - historyRows.length, segments.liveHead)
          : renderHistoryMountedRow(item, index, historyItems)}
      </RowLayoutSync>
    ),
  );

  const liveAuxiliaryContent = useMemo(() => {
    const liveAuxiliary = renderLiveAuxiliary();
    if (
      liveRows.length === 0 &&
      !liveAuxiliary &&
      !boundary.hasMountedHistory &&
      !boundary.hasVirtualizedHistory
    ) {
      return (listEmptyComponent ?? null) as ReactElement | null;
    }
    return <View>{liveAuxiliary}</View>;
  }, [boundary, listEmptyComponent, liveRows.length, renderLiveAuxiliary]);

  const historyStartContent = useMemo(() => {
    const isLoadingOperation = isHistoryStartLoadingOperation(historyStartPaginationState);
    return (
      <View style={historyStartSlotStyle} testID="older-history-slot">
        {isLoadingOperation && (
          <View testID="load-older-history-spinner">
            <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
          </View>
        )}
        {!isLoadingOperation &&
          historyStartPaginationState.status === "failed" &&
          hasOlderHistory && (
            <Button variant="ghost" size="sm" onPress={retryHistoryStart}>
              {t("paneFind.retry")}
            </Button>
          )}
      </View>
    );
  }, [historyStartPaginationState, hasOlderHistory, retryHistoryStart, t]);

  const canExpandDrawDistance =
    drawDistance < NATIVE_STREAM_DRAW_DISTANCE &&
    isActive &&
    isListPlaced &&
    historyStartPaginationState.visible;
  return (
    <View style={viewportStyle} onStartShouldSetResponderCapture={handleViewportInteractionCapture}>
      <LegendList<StreamItem>
        ref={listRef}
        data={rows}
        renderItem={renderItem}
        extraData={renderHistoryMountedRow}
        keyExtractor={keyExtractor}
        testID="agent-chat-scroll"
        nativeID="agent-chat-scroll-native-virtualized"
        ListHeaderComponent={historyStartContent}
        ListFooterComponent={liveAuxiliaryContent ?? undefined}
        contentContainerStyle={listContentContainerStyle}
        automaticallyAdjustContentInsets={false}
        automaticallyAdjustsScrollIndicatorInsets={false}
        contentInsetAdjustmentBehavior="never"
        style={[listStyle, { opacity: historyStartPaginationState.visible ? 1 : 0 }]}
        onLayout={handleListLayout}
        onScroll={handleScroll}
        onUserScroll={interruptReadingRestore}
        onViewableItemsChanged={handleViewableItemsChanged}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={handleScrollEndDrag}
        onMomentumScrollBegin={handleMomentumScrollBegin}
        onMomentumScrollEnd={handleMomentumScrollEnd}
        scrollEventThrottle={16}
        onContentSizeChange={handleContentSizeChange}
        onItemSizeChanged={handleItemSizeChanged}
        onReady={handleListPlaced}
        maintainVisibleContentPosition={maintainVisibleContentPosition}
        renderScrollComponent={renderScrollComponent}
        recycleItems={false}
        alignItemsAtEnd
        initialScrollAtEnd
        drawDistance={drawDistance}
        getEstimatedItemSize={getEstimatedItemSize}
        scrollEnabled={scrollEnabled}
        showsVerticalScrollIndicator
      />
      {canExpandDrawDistance ? (
        <InitialDrawDistanceExpansion schedule={drawDistanceExpansion.schedule} />
      ) : null}
      {!historyStartPaginationState.visible ? (
        <View pointerEvents="none" testID="agent-initial-fill" style={initialFillStyle}>
          <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
        </View>
      ) : null}
    </View>
  );
}

export function createNativeStreamStrategy(): StreamStrategy {
  const strategy = createStreamStrategy({
    render: (renderInput) => <NativeStreamViewport {...renderInput} strategy={strategy} />,
    orderTailReverse: false,
    orderHeadReverse: false,
    assistantTurnTraversalStep: -1,
    edgeSlot: "footer",
    historyLiveBoundaryEdge: "last",
    liveHeadHistoryBoundaryEdge: "first",
    frameChildOrder: "content-then-footer",
    bottomAnchorTransportBehavior: BOTTOM_ANCHOR_TRANSPORT_BEHAVIOR,
    disableParentScrollOnInlineDetailsExpansion: false,
    anchorBottomOnContentSizeChange: false,
    animateManualScrollToBottom: true,
    useVirtualizedList: true,
    isNearBottom: (input) => distanceFromEnd(input) <= input.threshold,
    getBottomOffset: (metrics) => Math.max(0, metrics.contentHeight - metrics.viewportHeight),
  });
  return strategy;
}

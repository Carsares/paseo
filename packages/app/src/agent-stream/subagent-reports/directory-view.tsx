import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import {
  ArrowUpRight,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Settings2,
  X,
} from "lucide-react-native";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Keyboard,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type LayoutRectangle,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type NativeSheetStageBounds } from "@/components/adaptive-modal-sheet";
import { DismissBackdrop } from "@/components/ui/dismiss-backdrop";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import {
  mutedIconColorMapping,
  smallIconButtonChromeFrameSize,
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { useOptionalToast } from "@/contexts/toast-context";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getSubagentReportsCopy, type SubagentReportsCopy } from "@/i18n/domains/subagent-reports";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { PaneProvider, useOptionalPaneContext } from "@/panels/pane-context";
import { SPACING, type Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";
import { HoverEnvelope } from "../topic-card/hover-envelope";
import {
  DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY,
  SUBAGENT_REPORT_RAIL_WIDTH,
  SUBAGENT_REPORT_TAB_ORDER,
  areDynamicReportPageCapacitiesEqual,
  buildDirectoryTabsFromGroups,
  formatReportTimestamp,
  mapDirectoryTabToPageKind,
  resolveAnchoredDynamicReportPage,
  resolveDefaultDirectoryTab,
  resolveDynamicReportPageCapacity,
  resolveSubagentReportDrawerStageGeometry,
  sliceDynamicReportPage,
  type SubagentReportDirectorySurface,
  type SubagentReportDirectoryTab,
  type SubagentReportDrawerStageGeometry,
  type SubagentReportDynamicPageCapacity,
  type SubagentReportDynamicPageMetrics,
  type SubagentReportEntry,
  type SubagentReportGroup,
  type SubagentReportSortMode,
  type SubagentReportTabPageAnchor,
} from "./model";
import {
  DEFAULT_SUBAGENT_REPORT_SCOPE_STATE,
  DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
  type SubagentReportSurfaceTabAnchors,
} from "./store";

const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedChevronLeft = withUnistyles(ChevronLeft);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight);
const ThemedCheckCheck = withUnistyles(CheckCheck);
const ThemedCheck = withUnistyles(Check);
const ThemedCheckCircle = withUnistyles(CheckCircle2);

export function SubagentReportSavedSummary({
  preview,
  onClose,
}: {
  preview: string;
  onClose: () => void;
}) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);
  const header = useMemo(() => ({ title: copy.savedSummaryTitle }), [copy.savedSummaryTitle]);
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      testID="subagent-report-saved-summary"
    >
      <Text selectable style={styles.savedSummaryText}>
        {preview}
      </Text>
    </AdaptiveModalSheet>
  );
}
const ThemedSettings2 = withUnistyles(Settings2);
const ThemedX = withUnistyles(X);

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundIconMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const WARNING_DATASET = { warning: "true" };
const UNREAD_DATASET = { unread: "true" };
const ACTIVE_DATASET = { active: "true" };
const ACTIVE_WARNING_DATASET = { warning: "true", active: "true" };
const SORT_SUBMENU_PAGE_ID = "sort";

const LIST_PADDING_TOP = SPACING[2];
const LIST_PADDING_BOTTOM = SPACING[2];
const LIST_VERTICAL_PADDING = LIST_PADDING_TOP + LIST_PADDING_BOTTOM;
const ROW_GAP = SPACING[0.5];
const ROW_MIN_HEIGHT = 44;
const PAGER_PADDING_TOP = SPACING[1];
const UNMEASURED_PAGE_CAPACITY: SubagentReportDynamicPageCapacity = {
  maxItemsWithoutPager: 0,
  pageSizeWithPager: 1,
};

function toHtmlElement(node: View | null | undefined): HTMLElement | null {
  const candidate = node as unknown as HTMLElement | null | undefined;
  if (!candidate || typeof candidate.getBoundingClientRect !== "function") {
    return null;
  }
  return candidate;
}

function areDrawerStageGeometriesEqual(
  a: SubagentReportDrawerStageGeometry,
  b: SubagentReportDrawerStageGeometry,
): boolean {
  return (
    a.topInset === b.topInset &&
    a.bottomInset === b.bottomInset &&
    a.compactPanelHeight === b.compactPanelHeight
  );
}

function measureWebDrawerStageGeometry(
  hostNode: HTMLElement | null,
  bottomClearance: number,
  compact: boolean,
): SubagentReportDrawerStageGeometry {
  if (!isWeb || !hostNode || !hostNode.isConnected) {
    return DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY;
  }
  const overlayRoot = getOverlayRoot();
  const hostRect = hostNode.getBoundingClientRect();
  const overlayRect = overlayRoot.getBoundingClientRect();
  if (!(hostRect.height > 0) || !(overlayRect.height > 0)) {
    return DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY;
  }
  return resolveSubagentReportDrawerStageGeometry({
    overlayTop: overlayRect.top,
    overlayBottom: overlayRect.bottom,
    hostBottom: hostRect.bottom,
    bottomClearance,
    compact,
  });
}

function useWebDrawerStageGeometry(
  boundaryNode: View | null | undefined,
  boundaryRef: RefObject<View | null> | undefined,
  bottomClearance: number,
  compact: boolean,
): SubagentReportDrawerStageGeometry {
  const currentRefNode = boundaryNode === undefined ? toHtmlElement(boundaryRef?.current) : null;
  const [refHostNode, setRefHostNode] = useState<HTMLElement | null>(currentRefNode);
  const hostNode = boundaryNode !== undefined ? toHtmlElement(boundaryNode) : refHostNode;
  const [geometry, setGeometry] = useState<SubagentReportDrawerStageGeometry>(() =>
    measureWebDrawerStageGeometry(hostNode, bottomClearance, compact),
  );

  // When a caller passes only a mutable `boundaryRef` (without reactive `boundaryNode`), an
  // ancestor `<View ref={boundaryRef}>` attaches or replaces its host ref AFTER child
  // `useLayoutEffect` in the same React commit. Syncing in a passive effect observes late mount
  // attachment and host-node replacement without timers or polling.
  useEffect(() => {
    if (!isWeb || boundaryNode !== undefined) return;
    const nextNode = toHtmlElement(boundaryRef?.current);
    setRefHostNode((current) => (current === nextNode ? current : nextNode));
  }, [boundaryNode, boundaryRef, currentRefNode]);

  useLayoutEffect(() => {
    if (!isWeb) return;
    if (!hostNode) {
      setGeometry((current) =>
        areDrawerStageGeometriesEqual(current, DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY)
          ? current
          : DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY,
      );
      return;
    }
    const overlayRoot = getOverlayRoot();

    const update = () => {
      if (!hostNode.isConnected) return;
      const hostRect = hostNode.getBoundingClientRect();
      const overlayRect = overlayRoot.getBoundingClientRect();
      if (!(hostRect.height > 0) || !(overlayRect.height > 0)) return;
      const next = resolveSubagentReportDrawerStageGeometry({
        overlayTop: overlayRect.top,
        overlayBottom: overlayRect.bottom,
        hostBottom: hostRect.bottom,
        bottomClearance,
        compact,
      });
      setGeometry((current) => (areDrawerStageGeometriesEqual(current, next) ? current : next));
    };

    update();

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => update()) : null;
    observer?.observe(hostNode);
    observer?.observe(overlayRoot);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [bottomClearance, compact, hostNode]);

  return geometry;
}

interface MeasurableNativeHost {
  measureInWindow: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

function toMeasurableNativeHost(node: View | null | undefined): MeasurableNativeHost | null {
  const candidate = node as unknown as Partial<MeasurableNativeHost> | null | undefined;
  if (!candidate || typeof candidate.measureInWindow !== "function") {
    return null;
  }
  return candidate as MeasurableNativeHost;
}

function useNativeDrawerStageGeometry(
  boundaryNode: View | null | undefined,
  boundaryRef: RefObject<View | null> | undefined,
  boundaryLayout: LayoutRectangle | undefined,
  bottomClearance: number,
  compact: boolean,
): NativeSheetStageBounds {
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const [keyboardSeq, setKeyboardSeq] = useState(0);
  const [geometry, setGeometry] = useState<SubagentReportDrawerStageGeometry>(() => ({
    topInset: Math.max(0, Math.ceil(safeAreaInsets.top)),
    bottomInset: Math.max(0, Math.ceil(Number.isFinite(bottomClearance) ? bottomClearance : 0)),
    compactPanelHeight: null,
  }));

  useEffect(() => {
    if (isWeb) return;
    const bump = () => setKeyboardSeq((seq) => seq + 1);
    const showSub = Keyboard.addListener("keyboardDidShow", bump);
    const hideSub = Keyboard.addListener("keyboardDidHide", bump);
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  useEffect(() => {
    if (isWeb) return;
    const host = toMeasurableNativeHost(boundaryNode ?? boundaryRef?.current);
    if (!host || !(windowHeight > 0)) {
      const fallback = resolveSubagentReportDrawerStageGeometry({
        overlayTop: safeAreaInsets.top,
        overlayBottom: windowHeight,
        hostBottom: windowHeight,
        bottomClearance,
        compact,
      });
      setGeometry((current) =>
        areDrawerStageGeometriesEqual(current, fallback) ? current : fallback,
      );
      return;
    }

    let cancelled = false;
    host.measureInWindow((_x, y, width, height) => {
      if (cancelled || !Number.isFinite(y) || !Number.isFinite(height)) return;
      if (!(width > 0) || !(height > 0)) return;
      const next = resolveSubagentReportDrawerStageGeometry({
        overlayTop: safeAreaInsets.top,
        overlayBottom: windowHeight,
        hostBottom: y + height,
        bottomClearance,
        compact,
      });
      setGeometry((current) => (areDrawerStageGeometriesEqual(current, next) ? current : next));
    });

    return () => {
      cancelled = true;
    };
  }, [
    bottomClearance,
    boundaryLayout,
    boundaryNode,
    boundaryRef,
    compact,
    keyboardSeq,
    safeAreaInsets.bottom,
    safeAreaInsets.top,
    windowHeight,
    windowWidth,
  ]);

  return useMemo<NativeSheetStageBounds>(
    () => ({
      ...geometry,
      compact,
      safeAreaBottom: safeAreaInsets.bottom,
    }),
    [compact, geometry, safeAreaInsets.bottom],
  );
}

type DirectoryTabPageCursor = SubagentReportTabPageAnchor;

type DirectoryTabPagesState = Record<SubagentReportDirectoryTab, DirectoryTabPageCursor>;

interface DirectoryPaginationState {
  scopeKey: string | null;
  sortBy: SubagentReportSortMode;
  capacity: SubagentReportDynamicPageCapacity | null;
  tabs: DirectoryTabPagesState;
}

const RESET_TAB_PAGES: DirectoryTabPagesState = {
  confirmations: { page: 1, anchorReportId: null, anchorIndex: 0 },
  conclusions: { page: 1, anchorReportId: null, anchorIndex: 0 },
};

function normalizeDirectoryPage(page: number | undefined): number {
  return typeof page === "number" && Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
}

function readStoredSurfaceAnchors(
  scopeKey: string | null,
  surface: SubagentReportDirectorySurface | undefined,
): SubagentReportSurfaceTabAnchors | undefined {
  if (!scopeKey || !surface) return undefined;
  return useSubagentReportsStore.getState().scopes[scopeKey]?.tabPageAnchorsBySurface[surface];
}

function createSeededTabPages(
  groupPages: Record<AgentReportKind, number>,
  storedAnchors?: SubagentReportSurfaceTabAnchors,
): DirectoryTabPagesState {
  const storedConfirmations = storedAnchors?.confirmations;
  const storedConclusions = storedAnchors?.conclusions;
  return {
    confirmations: storedConfirmations
      ? { ...storedConfirmations }
      : {
          page: normalizeDirectoryPage(groupPages.confirmation),
          anchorReportId: null,
          anchorIndex: 0,
        },
    conclusions: storedConclusions
      ? { ...storedConclusions }
      : {
          page: normalizeDirectoryPage(groupPages.finding),
          anchorReportId: null,
          anchorIndex: 0,
        },
  };
}

function resolveEffectiveTabPages(
  state: DirectoryPaginationState,
  scopeChanged: boolean,
  sortChanged: boolean,
  groupPages: Record<AgentReportKind, number>,
  storedAnchors?: SubagentReportSurfaceTabAnchors,
): DirectoryTabPagesState {
  if (scopeChanged) return createSeededTabPages(groupPages, storedAnchors);
  if (sortChanged) return RESET_TAB_PAGES;
  return state.tabs;
}

function resolveCursorAfterSlice(
  cursor: DirectoryTabPageCursor,
  tabItems: readonly SubagentReportEntry[],
  nextSlice: ReturnType<typeof sliceDynamicReportPage>,
): DirectoryTabPageCursor {
  if (cursor.anchorReportId !== null) {
    const liveIndex = tabItems.findIndex((item) => item.id === cursor.anchorReportId);
    if (liveIndex >= 0) {
      return {
        page: nextSlice.page,
        anchorReportId: cursor.anchorReportId,
        anchorIndex: liveIndex,
      };
    }
  }
  return {
    page: nextSlice.page,
    anchorReportId: nextSlice.items[0]?.id ?? null,
    anchorIndex: nextSlice.startIndex,
  };
}

function computeNextMeasuredTabs(
  current: DirectoryPaginationState,
  latestTabs: Record<SubagentReportDirectoryTab, { items: SubagentReportEntry[] }>,
  nextCapacity: SubagentReportDynamicPageCapacity,
): DirectoryTabPagesState {
  const nextTabs: DirectoryTabPagesState = { ...current.tabs };
  for (const tab of SUBAGENT_REPORT_TAB_ORDER) {
    const tabItems = latestTabs[tab].items;
    const cursor = current.tabs[tab];
    const hasExplicitAnchor = cursor.anchorReportId !== null || cursor.anchorIndex > 0;
    const targetPage =
      current.capacity === null && !hasExplicitAnchor
        ? cursor.page
        : resolveAnchoredDynamicReportPage({
            items: tabItems,
            anchorReportId: cursor.anchorReportId,
            anchorIndex: cursor.anchorIndex,
            capacity: nextCapacity,
          });
    const nextSlice = sliceDynamicReportPage(tabItems, targetPage, nextCapacity);
    nextTabs[tab] = resolveCursorAfterSlice(cursor, tabItems, nextSlice);
  }
  return nextTabs;
}

function readMeasuredElementHeight(node: HTMLElement | null): number | null {
  if (!node || typeof node.getBoundingClientRect !== "function") return null;
  const height = Math.ceil(node.getBoundingClientRect().height - 0.01);
  return height > 0 ? height : null;
}

function useDirectoryDynamicPagination(input: {
  derivedScopeKey: string | null;
  surface: SubagentReportDirectorySurface | undefined;
  sortBy: SubagentReportSortMode;
  groupPages: Record<AgentReportKind, number>;
  tabs: Record<SubagentReportDirectoryTab, { items: SubagentReportEntry[] }>;
  effectiveTab: SubagentReportDirectoryTab;
  hasGroups: boolean;
  defaultPagerHeight: number;
}) {
  const {
    derivedScopeKey,
    surface,
    sortBy,
    groupPages,
    tabs,
    effectiveTab,
    hasGroups,
    defaultPagerHeight,
  } = input;

  const [paginationState, setPaginationState] = useState<DirectoryPaginationState>(() => ({
    scopeKey: derivedScopeKey,
    sortBy,
    capacity: null,
    tabs: createSeededTabPages(groupPages, readStoredSurfaceAnchors(derivedScopeKey, surface)),
  }));

  const scopeChanged = paginationState.scopeKey !== derivedScopeKey;
  const sortChanged = !scopeChanged && paginationState.sortBy !== sortBy;
  const effectiveTabPages = useMemo(
    () =>
      resolveEffectiveTabPages(
        paginationState,
        scopeChanged,
        sortChanged,
        groupPages,
        scopeChanged ? readStoredSurfaceAnchors(derivedScopeKey, surface) : undefined,
      ),
    [derivedScopeKey, groupPages, paginationState, scopeChanged, sortChanged, surface],
  );
  const effectiveCapacity = paginationState.capacity ?? UNMEASURED_PAGE_CAPACITY;

  const slicesByTab = useMemo(
    () => ({
      confirmations: sliceDynamicReportPage(
        tabs.confirmations.items,
        effectiveTabPages.confirmations.page,
        effectiveCapacity,
      ),
      conclusions: sliceDynamicReportPage(
        tabs.conclusions.items,
        effectiveTabPages.conclusions.page,
        effectiveCapacity,
      ),
    }),
    [effectiveCapacity, effectiveTabPages, tabs],
  );
  const slice = slicesByTab[effectiveTab];

  const listViewportRef = useRef<View | null>(null);
  const pagerRef = useRef<View | null>(null);
  const measuredHeightRef = useRef<number | null>(null);
  const measuredRowHeightRef = useRef<number>(ROW_MIN_HEIGHT);
  const measuredPagerHeightRef = useRef<number>(defaultPagerHeight);
  const defaultPagerHeightRef = useRef<number>(defaultPagerHeight);
  defaultPagerHeightRef.current = defaultPagerHeight;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const groupPagesRef = useRef(groupPages);
  groupPagesRef.current = groupPages;

  const applyMeasuredHeight = useCallback((rawHeight: number) => {
    // Retained inactive tabs sit under `display: none` and report 0; ignore them.
    if (!Number.isFinite(rawHeight) || !(rawHeight > 0)) return;
    const roundedHeight = Math.floor(rawHeight + 0.01);
    if (!(roundedHeight > 0)) return;
    measuredHeightRef.current = roundedHeight;
    const metrics: SubagentReportDynamicPageMetrics = {
      availableHeight: roundedHeight,
      verticalPadding: LIST_VERTICAL_PADDING,
      rowGap: ROW_GAP,
      rowHeight: Math.max(ROW_MIN_HEIGHT, measuredRowHeightRef.current),
      pagerHeight: Math.max(defaultPagerHeightRef.current, measuredPagerHeightRef.current),
    };
    const nextCapacity = resolveDynamicReportPageCapacity(metrics);
    setPaginationState((current) => {
      if (areDynamicReportPageCapacitiesEqual(current.capacity, nextCapacity)) {
        return current;
      }
      return {
        ...current,
        capacity: nextCapacity,
        tabs: computeNextMeasuredTabs(current, tabsRef.current, nextCapacity),
      };
    });
  }, []);

  const syncWebItemMetrics = useCallback((viewportNode: HTMLElement) => {
    const sampleRow = viewportNode.querySelector(
      '[data-testid^="subagent-report-row-"]',
    ) as HTMLElement | null;
    const rowHeight = readMeasuredElementHeight(sampleRow);
    if (rowHeight !== null) {
      measuredRowHeightRef.current = Math.max(ROW_MIN_HEIGHT, rowHeight);
    }
    const pagerHeight = readMeasuredElementHeight(
      pagerRef.current as unknown as HTMLElement | null,
    );
    if (pagerHeight !== null) {
      measuredPagerHeightRef.current = Math.max(defaultPagerHeightRef.current, pagerHeight);
    }
  }, []);

  useLayoutEffect(() => {
    if (!isWeb || !hasGroups) return;
    const node = listViewportRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.getBoundingClientRect !== "function") return;

    syncWebItemMetrics(node);
    applyMeasuredHeight(node.getBoundingClientRect().height);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      syncWebItemMetrics(node);
      const measured =
        entries[entries.length - 1]?.contentRect.height ?? node.getBoundingClientRect().height;
      applyMeasuredHeight(measured);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [applyMeasuredHeight, hasGroups, syncWebItemMetrics]);

  const hasVisibleRows = slice.items.length > 0;
  useLayoutEffect(() => {
    measuredPagerHeightRef.current = defaultPagerHeight;
    if (isWeb && hasGroups) {
      const node = listViewportRef.current as unknown as HTMLElement | null;
      if (node) syncWebItemMetrics(node);
    }
    if (measuredHeightRef.current !== null) {
      applyMeasuredHeight(measuredHeightRef.current);
    }
  }, [
    applyMeasuredHeight,
    defaultPagerHeight,
    hasGroups,
    hasVisibleRows,
    slice.showPager,
    syncWebItemMetrics,
  ]);

  const handleListViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (isWeb) return;
      applyMeasuredHeight(event.nativeEvent.layout.height);
    },
    [applyMeasuredHeight],
  );

  const handleFirstRowLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (isWeb) return;
      const nextRowHeight = Math.max(
        ROW_MIN_HEIGHT,
        Math.ceil(event.nativeEvent.layout.height - 0.01),
      );
      if (nextRowHeight === measuredRowHeightRef.current) return;
      measuredRowHeightRef.current = nextRowHeight;
      if (measuredHeightRef.current !== null) applyMeasuredHeight(measuredHeightRef.current);
    },
    [applyMeasuredHeight],
  );

  const handlePagerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (isWeb) return;
      const nextPagerHeight = Math.max(
        defaultPagerHeightRef.current,
        Math.ceil(event.nativeEvent.layout.height - 0.01),
      );
      if (nextPagerHeight === measuredPagerHeightRef.current) return;
      measuredPagerHeightRef.current = nextPagerHeight;
      if (measuredHeightRef.current !== null) applyMeasuredHeight(measuredHeightRef.current);
    },
    [applyMeasuredHeight],
  );

  useLayoutEffect(() => {
    setPaginationState((current) => {
      const isScopeChange = current.scopeKey !== derivedScopeKey;
      const isSortChange = !isScopeChange && current.sortBy !== sortBy;
      if (!isScopeChange && !isSortChange) return current;
      const baseTabs = isScopeChange
        ? createSeededTabPages(
            groupPagesRef.current,
            readStoredSurfaceAnchors(derivedScopeKey, surface),
          )
        : RESET_TAB_PAGES;
      if (current.capacity === null) {
        return { ...current, scopeKey: derivedScopeKey, sortBy, tabs: baseTabs };
      }
      const nextTabs: DirectoryTabPagesState = { ...baseTabs };
      for (const tab of SUBAGENT_REPORT_TAB_ORDER) {
        const tabItems = tabsRef.current[tab].items;
        const cursor = baseTabs[tab];
        const hasExplicitAnchor = cursor.anchorReportId !== null || cursor.anchorIndex > 0;
        const targetPage = hasExplicitAnchor
          ? resolveAnchoredDynamicReportPage({
              items: tabItems,
              anchorReportId: cursor.anchorReportId,
              anchorIndex: cursor.anchorIndex,
              capacity: current.capacity,
            })
          : cursor.page;
        const resolvedSlice = sliceDynamicReportPage(tabItems, targetPage, current.capacity);
        nextTabs[tab] = resolveCursorAfterSlice(cursor, tabItems, resolvedSlice);
      }
      return { ...current, scopeKey: derivedScopeKey, sortBy, tabs: nextTabs };
    });
  }, [derivedScopeKey, sortBy, surface]);

  const confClampedPage = slicesByTab.confirmations.page;
  const confTopId = slicesByTab.confirmations.items[0]?.id ?? null;
  const confStartIndex = slicesByTab.confirmations.startIndex;
  const concClampedPage = slicesByTab.conclusions.page;
  const concTopId = slicesByTab.conclusions.items[0]?.id ?? null;
  const concStartIndex = slicesByTab.conclusions.startIndex;

  useLayoutEffect(() => {
    if (paginationState.capacity === null || scopeChanged || sortChanged) return;
    setPaginationState((current) => {
      if (
        current.capacity === null ||
        current.scopeKey !== derivedScopeKey ||
        current.sortBy !== sortBy
      ) {
        return current;
      }
      const nextConf = resolveCursorAfterSlice(
        current.tabs.confirmations,
        tabs.confirmations.items,
        {
          ...slicesByTab.confirmations,
          page: confClampedPage,
          startIndex: confStartIndex,
        },
      );
      const nextConc = resolveCursorAfterSlice(current.tabs.conclusions, tabs.conclusions.items, {
        ...slicesByTab.conclusions,
        page: concClampedPage,
        startIndex: concStartIndex,
      });
      const conf = current.tabs.confirmations;
      const conc = current.tabs.conclusions;
      const confChanged =
        conf.page !== nextConf.page ||
        conf.anchorReportId !== nextConf.anchorReportId ||
        conf.anchorIndex !== nextConf.anchorIndex;
      const concChanged =
        conc.page !== nextConc.page ||
        conc.anchorReportId !== nextConc.anchorReportId ||
        conc.anchorIndex !== nextConc.anchorIndex;
      if (!confChanged && !concChanged) return current;
      return {
        ...current,
        tabs: {
          confirmations: confChanged ? nextConf : conf,
          conclusions: concChanged ? nextConc : conc,
        },
      };
    });
  }, [
    concClampedPage,
    concStartIndex,
    concTopId,
    confClampedPage,
    confStartIndex,
    confTopId,
    derivedScopeKey,
    paginationState.capacity,
    scopeChanged,
    slicesByTab.conclusions,
    slicesByTab.confirmations,
    sortBy,
    sortChanged,
    tabs.conclusions.items,
    tabs.confirmations.items,
  ]);

  useEffect(() => {
    if (!derivedScopeKey || !surface || paginationState.capacity === null) return;
    if (scopeChanged || sortChanged) return;
    useSubagentReportsStore
      .getState()
      .setSurfaceTabPageAnchors(derivedScopeKey, surface, paginationState.tabs);
  }, [
    derivedScopeKey,
    paginationState.capacity,
    paginationState.tabs,
    scopeChanged,
    sortChanged,
    surface,
  ]);

  const setManualTabPage = useCallback(
    (tab: SubagentReportDirectoryTab, targetPage: number): number => {
      const nextSlice = sliceDynamicReportPage(
        tabsRef.current[tab].items,
        targetPage,
        effectiveCapacity,
      );
      const nextCursor: DirectoryTabPageCursor = {
        page: nextSlice.page,
        anchorReportId: nextSlice.items[0]?.id ?? null,
        anchorIndex: nextSlice.startIndex,
      };
      setPaginationState((current) => ({
        ...current,
        scopeKey: derivedScopeKey,
        sortBy,
        tabs: {
          ...current.tabs,
          [tab]: nextCursor,
        },
      }));
      if (derivedScopeKey && surface) {
        useSubagentReportsStore
          .getState()
          .setSurfaceTabPageAnchor(derivedScopeKey, surface, tab, nextCursor);
      }
      return nextSlice.page;
    },
    [derivedScopeKey, effectiveCapacity, sortBy, surface],
  );

  return {
    listViewportRef,
    pagerRef,
    slice,
    handleListViewportLayout,
    handleFirstRowLayout,
    handlePagerLayout,
    setManualTabPage,
  };
}

const SubagentReportPager = memo(function SubagentReportPager({
  pagerRef,
  tab,
  activeTabLabel,
  startIndex,
  endIndex,
  total,
  page,
  totalPages,
  isCompact,
  glyphSize,
  copy,
  onLayout,
  onPrevPage,
  onNextPage,
}: {
  pagerRef: RefObject<View | null>;
  tab: SubagentReportDirectoryTab;
  activeTabLabel: string;
  startIndex: number;
  endIndex: number;
  total: number;
  page: number;
  totalPages: number;
  isCompact: boolean;
  glyphSize: number;
  copy: SubagentReportsCopy;
  onLayout?: (event: LayoutChangeEvent) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}): ReactElement {
  return (
    <View
      ref={pagerRef}
      style={styles.pagerRow}
      onLayout={onLayout}
      testID={`subagent-reports-pager-${tab}`}
    >
      <Text style={styles.pagerRange} numberOfLines={1}>
        {copy.pagerRange(startIndex + 1, endIndex, total)}
      </Text>
      <View style={styles.pagerControls}>
        <ToolbarButton
          compact={isCompact}
          label={copy.previousPageLabel(activeTabLabel)}
          disabled={page <= 1}
          onPress={onPrevPage}
          testID={`subagent-reports-pager-prev-${tab}`}
        >
          <ThemedChevronLeft size={glyphSize} uniProps={mutedIconMapping} />
        </ToolbarButton>
        <Text style={styles.pagerPage} testID={`subagent-reports-pager-page-${tab}`}>
          {copy.pagerPage(page, totalPages)}
        </Text>
        <ToolbarButton
          compact={isCompact}
          label={copy.nextPageLabel(activeTabLabel)}
          disabled={page >= totalPages}
          onPress={onNextPage}
          testID={`subagent-reports-pager-next-${tab}`}
        >
          <ThemedChevronRight size={glyphSize} uniProps={mutedIconMapping} />
        </ToolbarButton>
      </View>
    </View>
  );
});

function resolveRowAccentDataSet(
  hasWarning: boolean,
  isActive: boolean,
): Record<string, string> | undefined {
  if (hasWarning && isActive) return ACTIVE_WARNING_DATASET;
  if (hasWarning) return WARNING_DATASET;
  if (isActive) return ACTIVE_DATASET;
  return undefined;
}

function formatRowMetaText(
  report: SubagentReportEntry,
  sortBy: SubagentReportSortMode,
  copy: SubagentReportsCopy,
): string {
  const displayMs = sortBy === "created" ? report.reportCreatedAtMs : report.reportLastActiveAtMs;
  const formattedTime = formatReportTimestamp(displayMs);
  const timeText =
    sortBy === "created" ? copy.timeCreated(formattedTime) : copy.timeLastActive(formattedTime);
  return report.isMultiTurn ? `${timeText} · ${copy.multiTurnTag}` : timeText;
}

function readScrollTop(scrollView: ScrollView | null): number | null {
  if (!isWeb || !scrollView) return null;
  const scrollable =
    (scrollView as unknown as { getScrollableNode?: () => unknown }).getScrollableNode?.() ??
    scrollView;
  if (scrollable && typeof (scrollable as { scrollTop?: unknown }).scrollTop === "number") {
    return Math.max(0, Math.round((scrollable as { scrollTop: number }).scrollTop));
  }
  return null;
}

function applyScrollTop(scrollView: ScrollView | null, y: number): void {
  if (!scrollView) return;
  scrollView.scrollTo({ y, animated: false });
  if (isWeb) {
    const scrollable =
      (scrollView as unknown as { getScrollableNode?: () => unknown }).getScrollableNode?.() ??
      scrollView;
    if (scrollable && typeof (scrollable as { scrollTop?: unknown }).scrollTop === "number") {
      (scrollable as { scrollTop: number }).scrollTop = y;
    }
  }
}

function useDerivedDirectoryScopeKey(explicitScopeKey: string | undefined): string | null {
  const paneContext = useOptionalPaneContext();
  return useMemo(() => {
    const trimmed = explicitScopeKey?.trim();
    if (trimmed) return trimmed;
    if (
      paneContext?.serverId &&
      paneContext.workspaceId &&
      paneContext.target.kind === "agent" &&
      paneContext.target.agentId
    ) {
      return buildSubagentReportScopeKey({
        serverId: paneContext.serverId,
        workspaceId: paneContext.workspaceId,
        mainAgentId: paneContext.target.agentId,
      });
    }
    return null;
  }, [explicitScopeKey, paneContext]);
}

const SubagentReportSortMenu = memo(function SubagentReportSortMenu({
  sortBy,
  onSortChange,
  copy,
}: {
  sortBy: SubagentReportSortMode;
  onSortChange: (sortBy: SubagentReportSortMode) => void;
  copy: SubagentReportsCopy;
}): ReactElement {
  const compact = useIsCompactFormFactor();
  const glyphSize = useIconButtonChromeGlyphSize("small", compact);

  const selectLastActive = useCallback(() => {
    onSortChange("lastActive");
  }, [onSortChange]);

  const selectCreated = useCallback(() => {
    onSortChange("created");
  }, [onSortChange]);

  const currentSortLabel = sortBy === "created" ? copy.sortCreated : copy.sortLastActive;

  const pages = useMemo<MenuPageDefinition[]>(
    () => [
      {
        id: SORT_SUBMENU_PAGE_ID,
        title: copy.sortLabel,
        content: (
          <>
            <DropdownMenuItem
              selected={sortBy === "lastActive"}
              onSelect={selectLastActive}
              testID="subagent-reports-sort-last-active"
            >
              {copy.sortLastActive}
            </DropdownMenuItem>
            <DropdownMenuItem
              selected={sortBy === "created"}
              onSelect={selectCreated}
              testID="subagent-reports-sort-created"
            >
              {copy.sortCreated}
            </DropdownMenuItem>
          </>
        ),
      },
    ],
    [
      copy.sortCreated,
      copy.sortLabel,
      copy.sortLastActive,
      selectCreated,
      selectLastActive,
      sortBy,
    ],
  );

  return (
    <DropdownMenu>
      <ToolbarButton
        kind="menu"
        label={copy.sortMenuLabel}
        compact={compact}
        testID="subagent-reports-sort-menu-trigger"
      >
        <ThemedSettings2 size={glyphSize} uniProps={mutedIconColorMapping} />
      </ToolbarButton>
      <DropdownMenuContent
        align="end"
        pages={pages}
        sheetTitle={copy.sortMenuLabel}
        testID="subagent-reports-sort-menu"
      >
        <DropdownMenuSubTrigger
          id={SORT_SUBMENU_PAGE_ID}
          value={currentSortLabel}
          testID="subagent-reports-sort-subtrigger"
        >
          {copy.sortLabel}
        </DropdownMenuSubTrigger>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

const SubagentReportDirectoryHeader = memo(function SubagentReportDirectoryHeader({
  tabs,
  effectiveTab,
  unreadCount,
  canMarkAllRead,
  isMarkingAllRead,
  isCompact,
  glyphSize,
  sortBy,
  copy,
  trailingAction,
  onSelectTab,
  onSortChange,
  onMarkAllRead,
}: {
  tabs: Record<SubagentReportDirectoryTab, { items: SubagentReportEntry[]; unreadCount: number }>;
  effectiveTab: SubagentReportDirectoryTab;
  unreadCount: number;
  canMarkAllRead: boolean;
  isMarkingAllRead: boolean;
  isCompact: boolean;
  glyphSize: number;
  sortBy: SubagentReportSortMode;
  copy: SubagentReportsCopy;
  trailingAction?: ReactElement;
  onSelectTab: (tab: SubagentReportDirectoryTab) => void;
  onSortChange: (sortBy: SubagentReportSortMode) => void;
  onMarkAllRead?: () => void | Promise<unknown>;
}): ReactElement {
  return (
    <View style={styles.tabBarRow} testID="subagent-reports-tab-bar-row">
      <View style={styles.tabBar} accessibilityRole="tablist" testID="subagent-reports-tabs">
        {SUBAGENT_REPORT_TAB_ORDER.map((tab) => {
          const section = tabs[tab];
          const isSelected = effectiveTab === tab;
          const count = section.items.length;
          const isConfirmationTab = tab === "confirmations";
          const hasTabWarning = isConfirmationTab && count > 0;
          const label = copy.tabs[tab];
          return (
            <SubagentReportTabButton
              key={tab}
              tab={tab}
              label={label}
              count={count}
              unreadCount={section.unreadCount}
              accessibilityLabel={copy.tabLabel(label, count)}
              selected={isSelected}
              hasWarning={hasTabWarning}
              countTestID={
                isConfirmationTab
                  ? "subagent-reports-group-count-confirmation"
                  : "subagent-reports-tab-count-conclusions"
              }
              onSelect={onSelectTab}
            />
          );
        })}
      </View>
      <View style={styles.tabBarActions}>
        {canMarkAllRead && onMarkAllRead ? (
          <ToolbarButton
            compact={isCompact}
            label={isMarkingAllRead ? copy.markAllReadPendingLabel : copy.markAllReadLabel}
            disabled={unreadCount === 0 || isMarkingAllRead}
            onPress={onMarkAllRead}
            testID="subagent-reports-mark-all-read"
          >
            <ThemedCheckCheck size={glyphSize} uniProps={mutedIconColorMapping} />
          </ToolbarButton>
        ) : null}
        <SubagentReportSortMenu sortBy={sortBy} onSortChange={onSortChange} copy={copy} />
        {trailingAction}
      </View>
    </View>
  );
});

export interface SubagentReportDirectoryContentProps {
  groups: readonly SubagentReportGroup[];
  totalCount: number;
  unreadCount?: number;
  canMarkAllRead?: boolean;
  isMarkingAllRead?: boolean;
  sortBy: SubagentReportSortMode;
  groupPages: Record<AgentReportKind, number>;
  collapsedGroups: Record<AgentReportKind, boolean>;
  activeReportId: string | null;
  onSortChange: (sortBy: SubagentReportSortMode) => void;
  onToggleGroup: (kind: AgentReportKind) => void;
  onChangeGroupPage: (kind: AgentReportKind, page: number) => void;
  onSelectReport: (report: SubagentReportEntry) => void;
  onOpenSubagent: (report: SubagentReportEntry) => void;
  onMarkAllRead?: () => void | Promise<unknown>;
  onMarkRead?: (entryId: string) => Promise<boolean>;
  onResolveConfirmation?: (entryId: string) => Promise<boolean>;
  trailingAction?: ReactElement;
  scopeKey?: string;
  surface?: SubagentReportDirectorySurface;
}

function useDirectoryTabScrollState(input: {
  derivedScopeKey: string | null;
  sortBy: SubagentReportSortMode;
  effectiveTab: SubagentReportDirectoryTab;
  manualPageFlipSeq: number;
  initialOffsets: Record<SubagentReportDirectoryTab, number> | undefined;
  storeSetTabScrollOffset: (
    scopeKey: string,
    tab: SubagentReportDirectoryTab,
    offset: number,
  ) => void;
}) {
  const {
    derivedScopeKey,
    sortBy,
    effectiveTab,
    manualPageFlipSeq,
    initialOffsets,
    storeSetTabScrollOffset,
  } = input;

  const scrollViewRef = useRef<ScrollView | null>(null);
  const localScrollOffsetsRef = useRef<Record<SubagentReportDirectoryTab, number>>({
    ...(initialOffsets ?? DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS),
  });
  const latestScrollYRef = useRef(0);
  const renderedTabRef = useRef<SubagentReportDirectoryTab>(effectiveTab);
  const ignoreRestoredScrollYRef = useRef<number | null>(null);
  const syncedScopeKeyRef = useRef<string | null>(derivedScopeKey);
  const syncedSortByRef = useRef<SubagentReportSortMode>(sortBy);

  if (syncedScopeKeyRef.current !== derivedScopeKey) {
    syncedScopeKeyRef.current = derivedScopeKey;
    syncedSortByRef.current = sortBy;
    const scopeOffsets = derivedScopeKey
      ? (useSubagentReportsStore.getState().scopes[derivedScopeKey]?.tabScrollOffsets ??
        DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS)
      : DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS;
    localScrollOffsetsRef.current = { ...scopeOffsets };
  } else if (syncedSortByRef.current !== sortBy) {
    syncedSortByRef.current = sortBy;
    localScrollOffsetsRef.current = { ...DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS };
  }

  const saveTabScrollOffset = useCallback(
    (tab: SubagentReportDirectoryTab, offset: number) => {
      const normalized = Math.max(0, Math.round(Number.isFinite(offset) ? offset : 0));
      if (localScrollOffsetsRef.current[tab] !== normalized) {
        localScrollOffsetsRef.current = {
          ...localScrollOffsetsRef.current,
          [tab]: normalized,
        };
      }
      if (derivedScopeKey) {
        storeSetTabScrollOffset(derivedScopeKey, tab, normalized);
      }
    },
    [derivedScopeKey, storeSetTabScrollOffset],
  );

  const resetLocalScrollOffsets = useCallback(() => {
    localScrollOffsetsRef.current = { ...DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS };
  }, []);

  const readCurrentTabScrollY = useCallback(
    () => readScrollTop(scrollViewRef.current) ?? latestScrollYRef.current,
    [],
  );

  useLayoutEffect(() => {
    const targetY = localScrollOffsetsRef.current[effectiveTab] ?? 0;
    ignoreRestoredScrollYRef.current = targetY;
    applyScrollTop(scrollViewRef.current, targetY);
    latestScrollYRef.current = targetY;
    renderedTabRef.current = effectiveTab;
  }, [derivedScopeKey, effectiveTab, manualPageFlipSeq, sortBy]);

  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (renderedTabRef.current !== effectiveTab) return;
      const y = Math.max(0, Math.round(event.nativeEvent.contentOffset.y));
      if (
        ignoreRestoredScrollYRef.current !== null &&
        Math.abs(y - ignoreRestoredScrollYRef.current) <= 1
      ) {
        ignoreRestoredScrollYRef.current = null;
        return;
      }
      ignoreRestoredScrollYRef.current = null;
      latestScrollYRef.current = y;
      saveTabScrollOffset(effectiveTab, y);
    },
    [effectiveTab, saveTabScrollOffset],
  );

  return {
    scrollViewRef,
    saveTabScrollOffset,
    resetLocalScrollOffsets,
    readCurrentTabScrollY,
    handleListScroll,
  };
}

export const SubagentReportDirectoryContent = memo(function SubagentReportDirectoryContent({
  groups,
  unreadCount,
  canMarkAllRead = false,
  isMarkingAllRead = false,
  sortBy,
  groupPages,
  activeReportId,
  onSortChange,
  onChangeGroupPage,
  onSelectReport,
  onOpenSubagent,
  onMarkAllRead,
  onMarkRead,
  onResolveConfirmation,
  trailingAction,
  scopeKey,
  surface,
}: SubagentReportDirectoryContentProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);
  const pointer = usePointerCapabilities();
  const isCompact = useIsCompactFormFactor();
  const pagerGlyphSize = useIconButtonChromeGlyphSize("small", isCompact);
  const pagerControlHeight = smallIconButtonChromeFrameSize(isCompact);
  const defaultPagerHeight = PAGER_PADDING_TOP + pagerControlHeight;
  const alwaysShowOpenAction = !pointer.finePointer || isNative || isCompact;

  const derivedScopeKey = useDerivedDirectoryScopeKey(scopeKey);
  const storeScopeState = useSubagentReportsStore((state) =>
    derivedScopeKey ? (state.scopes[derivedScopeKey] ?? DEFAULT_SUBAGENT_REPORT_SCOPE_STATE) : null,
  );
  const storeSetActiveTab = useSubagentReportsStore((state) => state.setActiveTab);
  const storeSetTabScrollOffset = useSubagentReportsStore((state) => state.setTabScrollOffset);

  const [localActiveTab, setLocalActiveTab] = useState<SubagentReportDirectoryTab | null>(null);
  const [manualPageFlipSeq, setManualPageFlipSeq] = useState(0);

  const selectedTab = derivedScopeKey ? (storeScopeState?.activeTab ?? null) : localActiveTab;

  const tabs = useMemo(() => buildDirectoryTabsFromGroups(groups, sortBy), [groups, sortBy]);
  const effectiveTab = resolveDefaultDirectoryTab(tabs, selectedTab);
  const currentPageKind = mapDirectoryTabToPageKind(effectiveTab);
  const hasGroups = groups.length > 0;

  const {
    listViewportRef,
    pagerRef,
    slice,
    handleListViewportLayout,
    handleFirstRowLayout,
    handlePagerLayout,
    setManualTabPage,
  } = useDirectoryDynamicPagination({
    derivedScopeKey,
    surface,
    sortBy,
    groupPages,
    tabs,
    effectiveTab,
    hasGroups,
    defaultPagerHeight,
  });

  const {
    scrollViewRef,
    saveTabScrollOffset,
    resetLocalScrollOffsets,
    readCurrentTabScrollY,
    handleListScroll,
  } = useDirectoryTabScrollState({
    derivedScopeKey,
    sortBy,
    effectiveTab,
    manualPageFlipSeq,
    initialOffsets: derivedScopeKey ? storeScopeState?.tabScrollOffsets : undefined,
    storeSetTabScrollOffset,
  });

  const handleSortChange = useCallback(
    (nextSort: SubagentReportSortMode) => {
      resetLocalScrollOffsets();
      onSortChange(nextSort);
    },
    [onSortChange, resetLocalScrollOffsets],
  );

  const handleSelectTab = useCallback(
    (nextTab: SubagentReportDirectoryTab) => {
      if (nextTab === effectiveTab) {
        if (selectedTab === null) {
          if (derivedScopeKey) storeSetActiveTab(derivedScopeKey, nextTab);
          else setLocalActiveTab(nextTab);
        }
        return;
      }
      saveTabScrollOffset(effectiveTab, readCurrentTabScrollY());
      if (derivedScopeKey) {
        storeSetActiveTab(derivedScopeKey, nextTab);
      } else {
        setLocalActiveTab(nextTab);
      }
    },
    [
      derivedScopeKey,
      effectiveTab,
      readCurrentTabScrollY,
      saveTabScrollOffset,
      selectedTab,
      storeSetActiveTab,
    ],
  );

  const commitManualPage = useCallback(
    (targetPage: number) => {
      const nextPage = setManualTabPage(effectiveTab, targetPage);
      saveTabScrollOffset(effectiveTab, 0);
      setManualPageFlipSeq((seq) => seq + 1);
      onChangeGroupPage(currentPageKind, nextPage);
    },
    [currentPageKind, effectiveTab, onChangeGroupPage, saveTabScrollOffset, setManualTabPage],
  );

  const handlePrevPage = useCallback(() => {
    if (slice.page <= 1) return;
    commitManualPage(slice.page - 1);
  }, [commitManualPage, slice.page]);

  const handleNextPage = useCallback(() => {
    if (slice.page >= slice.totalPages) return;
    commitManualPage(slice.page + 1);
  }, [commitManualPage, slice.page, slice.totalPages]);

  if (!hasGroups) return null;

  const activeTabLabel = copy.tabs[effectiveTab];
  const emptyTabCopy =
    effectiveTab === "confirmations" ? copy.emptyConfirmations : copy.emptyConclusions;
  const effectiveUnreadCount =
    unreadCount ?? tabs.confirmations.unreadCount + tabs.conclusions.unreadCount;

  return (
    <View style={styles.contentRoot} testID="subagent-reports-directory">
      <SubagentReportDirectoryHeader
        tabs={tabs}
        effectiveTab={effectiveTab}
        unreadCount={effectiveUnreadCount}
        canMarkAllRead={canMarkAllRead}
        isMarkingAllRead={isMarkingAllRead}
        isCompact={isCompact}
        glyphSize={pagerGlyphSize}
        sortBy={sortBy}
        copy={copy}
        trailingAction={trailingAction}
        onSelectTab={handleSelectTab}
        onSortChange={handleSortChange}
        onMarkAllRead={onMarkAllRead}
      />

      <View
        ref={listViewportRef}
        style={styles.listViewport}
        onLayout={!isWeb ? handleListViewportLayout : undefined}
        testID="subagent-reports-list-viewport"
      >
        <ScrollView
          ref={scrollViewRef}
          style={styles.listScroll}
          contentContainerStyle={styles.listScrollContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={handleListScroll}
          testID="subagent-reports-list-scroll"
        >
          {slice.items.length === 0 ? (
            <View style={styles.emptyState} testID={`subagent-reports-empty-${effectiveTab}`}>
              <Text style={styles.emptyStateText}>{emptyTabCopy}</Text>
            </View>
          ) : (
            <View
              style={styles.rowsContainer}
              testID={`subagent-reports-tab-panel-${effectiveTab}`}
            >
              {slice.items.map((report, index) => {
                const rowNode = (
                  <SubagentReportRow
                    key={report.id}
                    report={report}
                    copy={copy}
                    sortBy={sortBy}
                    isActive={activeReportId === report.id}
                    isCompact={isCompact}
                    alwaysShowOpenAction={alwaysShowOpenAction}
                    onSelectReport={onSelectReport}
                    onOpenSubagent={onOpenSubagent}
                    onMarkRead={onMarkRead}
                    onResolveConfirmation={onResolveConfirmation}
                  />
                );
                if (!isWeb && index === 0) {
                  return (
                    <View key={report.id} onLayout={handleFirstRowLayout}>
                      {rowNode}
                    </View>
                  );
                }
                return rowNode;
              })}

              {slice.showPager ? (
                <SubagentReportPager
                  pagerRef={pagerRef}
                  tab={effectiveTab}
                  activeTabLabel={activeTabLabel}
                  startIndex={slice.startIndex}
                  endIndex={slice.endIndex}
                  total={slice.total}
                  page={slice.page}
                  totalPages={slice.totalPages}
                  isCompact={isCompact}
                  glyphSize={pagerGlyphSize}
                  copy={copy}
                  onLayout={!isWeb ? handlePagerLayout : undefined}
                  onPrevPage={handlePrevPage}
                  onNextPage={handleNextPage}
                />
              ) : null}
            </View>
          )}
        </ScrollView>
      </View>
    </View>
  );
});

const SubagentReportTabButton = memo(function SubagentReportTabButton({
  tab,
  label,
  count,
  unreadCount = 0,
  accessibilityLabel,
  selected,
  hasWarning,
  countTestID,
  onSelect,
}: {
  tab: SubagentReportDirectoryTab;
  label: string;
  count: number;
  unreadCount?: number;
  accessibilityLabel: string;
  selected: boolean;
  hasWarning: boolean;
  countTestID: string;
  onSelect: (tab: SubagentReportDirectoryTab) => void;
}) {
  const handlePress = useCallback(() => {
    onSelect(tab);
  }, [onSelect, tab]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);

  return (
    <PressHighlight
      accessibilityRole="tab"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      onPress={handlePress}
      style={[styles.tabButton, selected && styles.tabButtonSelected]}
      highlightStyle={styles.rowPressHighlight}
      testID={`subagent-reports-tab-${tab}`}
    >
      <View style={styles.tabButtonInner}>
        <Text style={[styles.tabLabel, selected && styles.tabLabelSelected]} numberOfLines={1}>
          {label}
        </Text>
        <View
          style={[styles.tabCountBadge, hasWarning && styles.tabCountBadgeWarning]}
          testID={countTestID}
          dataSet={hasWarning ? WARNING_DATASET : undefined}
        >
          <Text style={[styles.tabCountText, hasWarning && styles.tabCountTextWarning]}>
            {count}
          </Text>
        </View>
      </View>
      {unreadCount > 0 ? (
        <View
          style={styles.tabUnreadDot}
          dataSet={UNREAD_DATASET}
          testID={`subagent-reports-tab-unread-dot-${tab}`}
        />
      ) : null}
    </PressHighlight>
  );
});

function ResolveConfirmationAction({
  report,
  copy,
  isCompact,
  onResolveConfirmation,
}: {
  report: SubagentReportEntry;
  copy: SubagentReportsCopy;
  isCompact: boolean;
  onResolveConfirmation: (entryId: string) => Promise<boolean>;
}) {
  const [isResolving, setIsResolving] = useState(false);
  const resolvingRef = useRef(false);
  const toast = useOptionalToast();
  const readEntryId = report.readEntryId;
  const glyphSize = useIconButtonChromeGlyphSize("small", isCompact);
  const handleResolve = useCallback(async () => {
    if (!readEntryId || resolvingRef.current) return;
    resolvingRef.current = true;
    setIsResolving(true);
    try {
      if (!(await onResolveConfirmation(readEntryId))) {
        toast?.error(copy.resolveConfirmationError);
      }
    } finally {
      resolvingRef.current = false;
      setIsResolving(false);
    }
  }, [copy.resolveConfirmationError, onResolveConfirmation, readEntryId, toast]);

  if (
    !readEntryId ||
    report.reportKind !== "confirmation" ||
    report.entrySource !== "main_output" ||
    report.isResolved
  ) {
    return null;
  }
  return (
    <View style={styles.rowOpenSlot}>
      <ToolbarButton
        compact={isCompact}
        label={copy.resolveConfirmationLabel}
        aria-busy={isResolving}
        disabled={isResolving}
        onPress={handleResolve}
        testID={`subagent-report-resolve-${report.id}`}
      >
        <ThemedCheckCircle size={glyphSize} uniProps={mutedIconColorMapping} />
      </ToolbarButton>
    </View>
  );
}

const SubagentReportRow = memo(function SubagentReportRow({
  report,
  copy,
  sortBy,
  isActive,
  isCompact,
  alwaysShowOpenAction,
  onSelectReport,
  onOpenSubagent,
  onMarkRead,
  onResolveConfirmation,
}: {
  report: SubagentReportEntry;
  copy: SubagentReportsCopy;
  sortBy: SubagentReportSortMode;
  isActive: boolean;
  isCompact: boolean;
  alwaysShowOpenAction: boolean;
  onSelectReport: (report: SubagentReportEntry) => void;
  onOpenSubagent: (report: SubagentReportEntry) => void;
  onMarkRead?: (entryId: string) => Promise<boolean>;
  onResolveConfirmation?: (entryId: string) => Promise<boolean>;
}) {
  const [hovered, setHovered] = useState(false);
  const [actionFocused, setActionFocused] = useState(false);
  const openGlyphSize = useIconButtonChromeGlyphSize("small", isCompact);

  const handleSelect = useCallback(() => {
    onSelectReport(report);
  }, [onSelectReport, report]);

  const handleOpen = useCallback(() => {
    onOpenSubagent(report);
  }, [onOpenSubagent, report]);

  const handleActionFocus = useCallback(() => setActionFocused(true), []);
  const handleActionBlur = useCallback(() => setActionFocused(false), []);

  const showOpenAction = alwaysShowOpenAction || hovered || actionFocused;
  const canOpenSubagent = report.entrySource !== "main_output" && Boolean(report.sourceAgentId);
  const metaText = formatRowMetaText(report, sortBy, copy);
  const isProposal = report.reportKind === "proposal";
  const isUnread = report.isUnread === true;
  const readEntryId = report.readEntryId;
  const handleMarkRead = useMemo(() => {
    if (isUnread && readEntryId && onMarkRead) return () => onMarkRead(readEntryId);
  }, [isUnread, onMarkRead, readEntryId]);
  const accessibilityState = useMemo(() => ({ selected: isActive }), [isActive]);
  const accentDataSet = resolveRowAccentDataSet(report.hasWarning, isActive);

  return (
    <HoverEnvelope
      style={[
        styles.rowEnvelope,
        isActive && styles.rowEnvelopeActive,
        hovered && !isActive && styles.rowEnvelopeHovered,
      ]}
      onHoverChange={setHovered}
      testID={`subagent-report-row-${report.id}`}
    >
      <View
        style={[
          styles.rowAccentRail,
          report.hasWarning && styles.rowAccentWarning,
          !report.hasWarning && isActive && styles.rowAccentActive,
        ]}
        dataSet={accentDataSet}
        testID={`subagent-report-accent-${report.id}`}
      />
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={copy.jumpToReportLabel(report.title)}
        accessibilityState={accessibilityState}
        onPress={handleSelect}
        style={styles.rowBody}
        highlightStyle={styles.rowPressHighlight}
        testID={`subagent-report-jump-${report.id}`}
      >
        <View style={styles.rowTitleRow}>
          {isUnread ? (
            <View
              style={styles.rowUnreadDot}
              dataSet={UNREAD_DATASET}
              testID={`subagent-report-unread-dot-${report.id}`}
              accessibilityLabel={copy.unreadEntryLabel}
            />
          ) : null}
          <Text
            style={[
              styles.rowTitle,
              isActive && styles.rowTitleActive,
              report.hasWarning && styles.rowTitleWarning,
            ]}
            numberOfLines={1}
          >
            {report.title}
          </Text>
        </View>
        <View style={styles.rowMetaRow}>
          {isProposal ? (
            <View style={styles.proposalTag} testID={`subagent-report-proposal-tag-${report.id}`}>
              <Text style={styles.proposalTagText}>{copy.proposalTag}</Text>
            </View>
          ) : null}
          <Text style={styles.rowMeta} numberOfLines={1}>
            {metaText}
          </Text>
        </View>
      </PressHighlight>

      {handleMarkRead ? (
        <View style={styles.rowOpenSlot}>
          <ToolbarButton
            compact={isCompact}
            label={copy.markReadLabel}
            onPress={handleMarkRead}
            testID={`subagent-report-mark-read-${report.id}`}
          >
            <ThemedCheck size={openGlyphSize} uniProps={mutedIconColorMapping} />
          </ToolbarButton>
        </View>
      ) : null}
      {onResolveConfirmation ? (
        <ResolveConfirmationAction
          report={report}
          copy={copy}
          isCompact={isCompact}
          onResolveConfirmation={onResolveConfirmation}
        />
      ) : null}
      {canOpenSubagent ? (
        <View
          style={[
            styles.rowOpenSlot,
            showOpenAction ? styles.rowOpenVisible : styles.rowOpenHidden,
          ]}
        >
          <ToolbarButton
            compact={isCompact}
            label={copy.openSubagentLabel(report.sourceAgentTitle)}
            onPress={handleOpen}
            onFocus={handleActionFocus}
            onBlur={handleActionBlur}
            testID={`subagent-report-open-${report.id}`}
          >
            <ThemedArrowUpRight
              size={openGlyphSize}
              uniProps={hovered || actionFocused ? foregroundIconMapping : mutedIconMapping}
            />
          </ToolbarButton>
        </View>
      ) : null}
    </HoverEnvelope>
  );
});

export interface SubagentReportDockedRailProps extends SubagentReportDirectoryContentProps {
  docked: boolean;
  railLeft: number;
  railWidth?: number;
  topOffset?: number;
  bottomOffset?: number;
}

/**
 * Wide-screen persistent left directory rail docked beside the Main Session conversation column.
 * Renders nothing when not docked or when the session has 0 visible report entries.
 */
export const SubagentReportDockedRail = memo(function SubagentReportDockedRail({
  docked,
  railLeft,
  railWidth = SUBAGENT_REPORT_RAIL_WIDTH,
  topOffset = 0,
  bottomOffset = 0,
  ...contentProps
}: SubagentReportDockedRailProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);

  if (!docked || contentProps.groups.length === 0) {
    return null;
  }

  return (
    <View
      testID="subagent-reports-rail"
      accessibilityLabel={copy.title}
      style={[
        styles.dockedRail,
        inlineUnistylesStyle({
          left: railLeft,
          width: railWidth,
          top: topOffset,
          bottom: bottomOffset,
        }),
      ]}
    >
      <View style={styles.dockedRailInner}>
        <SubagentReportDirectoryContent {...contentProps} surface="rail" />
      </View>
    </View>
  );
});

export interface SubagentReportDrawerProps extends SubagentReportDirectoryContentProps {
  open: boolean;
  onClose: () => void;
  /** Reactive owning stream viewport host node used to keep the drawer above bottom track pills. */
  boundaryNode?: View | null;
  /** Fallback ref for callers that do not pass a reactive `boundaryNode`. */
  boundaryRef?: RefObject<View | null>;
  /** Native host layout changes invalidate its window measurement. */
  boundaryLayout?: LayoutRectangle;
  /** Bottom clearance reserved inside the boundary host (e.g. floating workspace task bar lane). */
  bottomClearance?: number;
}

const SubagentReportDrawerCloseButton = memo(function SubagentReportDrawerCloseButton({
  onClose,
}: {
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const glyphSize = useIconButtonChromeGlyphSize("small", compact);
  return (
    <ToolbarButton
      label={t("common.actions.close")}
      compact={compact}
      onPress={onClose}
      testID="subagent-reports-drawer-close"
    >
      <ThemedX size={glyphSize} uniProps={mutedIconColorMapping} />
    </ToolbarButton>
  );
});

function WebSubagentReportDrawer({
  title,
  onClose,
  trailingAction,
  boundaryNode,
  boundaryRef,
  bottomClearance = 0,
  contentProps,
}: {
  title: string;
  onClose: () => void;
  trailingAction: ReactElement;
  boundaryNode?: View | null;
  boundaryRef?: RefObject<View | null>;
  bottomClearance?: number;
  contentProps: SubagentReportDirectoryContentProps;
}) {
  const { t } = useTranslation();
  const isCompactFormFactor = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  const compact = isCompactFormFactor || (width > 0 && width < 600);
  const { bottomInset, compactPanelHeight } = useWebDrawerStageGeometry(
    boundaryNode,
    boundaryRef,
    bottomClearance,
    compact,
  );
  const layer = useGlobalOverlayLayer("modal", true);
  useDismissibleOverlay(true, onClose);
  const onKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    },
    [onClose],
  );
  const register = useOverlayRegistration({
    keys: ["Escape"],
    active: true,
    layer,
    onKeyDown,
  });

  return createPortal(
    <OverlayLayerProvider layer={layer}>
      <View style={[styles.drawerBackdrop, inlineUnistylesStyle({ zIndex: layer })]}>
        <DismissBackdrop label={t("common.actions.dismiss")} onPress={onClose} />
        <View
          style={[
            styles.drawerStage,
            compact && styles.drawerStageCompact,
            bottomInset > 0 && inlineUnistylesStyle({ bottom: bottomInset }),
          ]}
        >
          <View
            ref={register}
            tabIndex={-1}
            role="dialog"
            aria-modal
            aria-label={title}
            testID="subagent-reports-drawer"
            style={[
              styles.drawerPanel,
              compact && styles.drawerPanelCompact,
              compact && bottomInset > 0 && styles.drawerPanelCompactFloated,
              compactPanelHeight !== null && inlineUnistylesStyle({ height: compactPanelHeight }),
            ]}
          >
            <View style={styles.drawerBody}>
              <SubagentReportDirectoryContent
                {...contentProps}
                surface="drawer"
                trailingAction={trailingAction}
              />
            </View>
          </View>
        </View>
      </View>
    </OverlayLayerProvider>,
    getOverlayRoot(),
  );
}

function NativeSubagentReportDrawer({
  onClose,
  trailingAction,
  boundaryNode,
  boundaryRef,
  boundaryLayout,
  bottomClearance = 0,
  contentProps,
}: {
  onClose: () => void;
  trailingAction: ReactElement;
  boundaryNode?: View | null;
  boundaryRef?: RefObject<View | null>;
  boundaryLayout?: LayoutRectangle;
  bottomClearance?: number;
  contentProps: SubagentReportDirectoryContentProps;
}) {
  const isCompactFormFactor = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  const compact = isCompactFormFactor || (width > 0 && width < 600);
  const nativeStageBounds = useNativeDrawerStageGeometry(
    boundaryNode,
    boundaryRef,
    boundaryLayout,
    bottomClearance,
    compact,
  );
  const paneContext = useOptionalPaneContext();
  const contextBridge = useMemo<ContextBridge | null>(() => {
    if (!paneContext) return null;
    return (content) => <PaneProvider value={paneContext}>{content}</PaneProvider>;
  }, [paneContext]);

  return (
    <AdaptiveModalSheet
      visible
      onClose={onClose}
      showCloseButton={false}
      scrollable={false}
      contextBridge={contextBridge}
      nativeStageBounds={nativeStageBounds}
      contentStyle={styles.nativeDrawerContent}
      testID="subagent-reports-drawer"
    >
      <View style={styles.drawerBody}>
        <SubagentReportDirectoryContent
          {...contentProps}
          surface="drawer"
          trailingAction={trailingAction}
        />
      </View>
    </AdaptiveModalSheet>
  );
}

export const SubagentReportDrawer = memo(function SubagentReportDrawer({
  open,
  onClose,
  boundaryNode,
  boundaryRef,
  boundaryLayout,
  bottomClearance = 0,
  ...contentProps
}: SubagentReportDrawerProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);

  const closeAction = useMemo(
    () => <SubagentReportDrawerCloseButton onClose={onClose} />,
    [onClose],
  );

  if (!open || contentProps.groups.length === 0) return null;

  if (isWeb) {
    return (
      <WebSubagentReportDrawer
        title={copy.drawerTitle}
        onClose={onClose}
        trailingAction={closeAction}
        boundaryNode={boundaryNode}
        boundaryRef={boundaryRef}
        bottomClearance={bottomClearance}
        contentProps={contentProps}
      />
    );
  }

  return (
    <NativeSubagentReportDrawer
      onClose={onClose}
      trailingAction={closeAction}
      boundaryNode={boundaryNode}
      boundaryRef={boundaryRef}
      boundaryLayout={boundaryLayout}
      bottomClearance={bottomClearance}
      contentProps={contentProps}
    />
  );
});

const styles = StyleSheet.create((theme) => ({
  dockedRail: {
    position: "absolute",
    zIndex: 1,
    backgroundColor: theme.colors.surface0,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
    overflow: "hidden",
  },
  dockedRailInner: {
    flex: 1,
    minHeight: 0,
    overflow: "hidden",
    paddingTop: theme.spacing[1],
    paddingRight: theme.spacing[2],
    paddingLeft: theme.spacing[1],
  },
  contentRoot: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  tabBarRow: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  tabBar: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "stretch",
    gap: theme.spacing[1],
  },
  tabBarActions: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    paddingBottom: theme.spacing[0.5],
  },
  tabButton: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    minHeight: 32,
    paddingHorizontal: theme.spacing[1],
    paddingBottom: theme.spacing[1.5],
    paddingTop: theme.spacing[1],
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
    borderTopLeftRadius: theme.borderRadius.md,
    borderTopRightRadius: theme.borderRadius.md,
    justifyContent: "center",
  },
  tabUnreadDot: {
    position: "absolute",
    top: theme.spacing[1],
    right: theme.spacing[0.5],
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
  },
  tabButtonSelected: {
    borderBottomColor: theme.colors.accent,
  },
  tabButtonInner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
    minWidth: 0,
  },
  tabLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  tabLabelSelected: {
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  tabCountBadge: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: theme.spacing[1.5],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  tabCountBadgeWarning: {
    backgroundColor: theme.colors.statusWarningTint,
  },
  tabCountText: {
    fontSize: theme.fontSize.sm,
    lineHeight: 14,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  tabCountTextWarning: {
    color: theme.colors.statusWarning,
  },
  listViewport: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
  },
  listScroll: {
    flex: 1,
    minHeight: 0,
  },
  // Theme-free padding only so ScrollView contentContainerStyle never carries stale theme colors.
  listScrollContent: {
    paddingTop: LIST_PADDING_TOP,
    paddingBottom: LIST_PADDING_BOTTOM,
  },
  rowsContainer: {
    gap: ROW_GAP,
  },
  emptyState: {
    paddingVertical: theme.spacing[6],
    paddingHorizontal: theme.spacing[2],
    alignItems: "center",
    justifyContent: "center",
  },
  emptyStateText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  rowEnvelope: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: ROW_MIN_HEIGHT,
    borderRadius: theme.borderRadius.md,
    paddingRight: 2,
    overflow: "hidden",
  },
  rowEnvelopeHovered: {
    backgroundColor: theme.colors.surface1,
  },
  rowEnvelopeActive: {
    backgroundColor: theme.colors.surface2,
  },
  rowAccentRail: {
    width: 2,
    alignSelf: "stretch",
    marginVertical: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: "transparent",
  },
  rowAccentActive: {
    backgroundColor: theme.colors.accent,
  },
  rowAccentWarning: {
    backgroundColor: theme.colors.statusWarning,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[1],
    gap: 2,
    borderRadius: theme.borderRadius.md,
  },
  rowPressHighlight: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  rowTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  rowUnreadDot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
    flexShrink: 0,
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.33),
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
  },
  rowTitleActive: {
    color: theme.colors.foreground,
  },
  rowTitleWarning: {
    color: theme.colors.statusWarning,
  },
  rowMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
  },
  proposalTag: {
    flexShrink: 0,
    paddingHorizontal: theme.spacing[1],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  proposalTagText: {
    fontSize: theme.fontSize.sm,
    lineHeight: 14,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  rowMeta: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.33),
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  rowOpenSlot: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  savedSummaryText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
  },
  rowOpenVisible: {
    opacity: 1,
  },
  rowOpenHidden: {
    opacity: 0,
  },
  pagerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[1],
    paddingLeft: theme.spacing[2],
    paddingTop: PAGER_PADDING_TOP,
  },
  pagerRange: {
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.33),
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  pagerControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  pagerPage: {
    minWidth: 26,
    textAlign: "center",
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.33),
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  drawerBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0,0,0,0.35)",
    pointerEvents: "auto",
  },
  drawerStage: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    pointerEvents: "none",
    alignItems: "flex-end",
    justifyContent: "flex-start",
  },
  drawerStageCompact: {
    alignItems: "center",
    justifyContent: "flex-end",
  },
  drawerPanel: {
    width: "100%",
    maxWidth: 420,
    height: "100%",
    minHeight: 0,
    pointerEvents: "auto",
    backgroundColor: theme.colors.surface0,
    borderTopLeftRadius: theme.borderRadius.lg,
    borderBottomLeftRadius: theme.borderRadius.lg,
    overflow: "hidden",
  },
  drawerPanelCompact: {
    maxWidth: "100%",
    height: "75%",
    maxHeight: "90%",
    borderTopLeftRadius: theme.borderRadius.lg,
    borderTopRightRadius: theme.borderRadius.lg,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  },
  drawerPanelCompactFloated: {
    maxHeight: "100%",
    borderBottomLeftRadius: theme.borderRadius.lg,
    borderBottomRightRadius: theme.borderRadius.lg,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  drawerBody: {
    flex: 1,
    minHeight: 0,
    paddingTop: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
  },
  nativeDrawerContent: {
    flex: 1,
    minHeight: 0,
    paddingTop: theme.spacing[1],
    paddingBottom: 0,
    gap: 0,
  },
}));

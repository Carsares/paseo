import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import { ArrowUpRight, ChevronLeft, ChevronRight, Settings2 } from "lucide-react-native";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  SheetHeaderView,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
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
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getSubagentReportsCopy, type SubagentReportsCopy } from "@/i18n/domains/subagent-reports";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { useOptionalPaneContext } from "@/panels/pane-context";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { HoverEnvelope } from "../topic-card/hover-envelope";
import {
  SUBAGENT_REPORT_RAIL_WIDTH,
  SUBAGENT_REPORT_TAB_ORDER,
  buildDirectoryTabsFromGroups,
  formatReportTimestamp,
  mapDirectoryTabToPageKind,
  resolveDefaultDirectoryTab,
  sliceReportGroupPage,
  type SubagentReportDirectoryTab,
  type SubagentReportEntry,
  type SubagentReportGroup,
  type SubagentReportSortMode,
} from "./model";
import {
  DEFAULT_SUBAGENT_REPORT_SCOPE_STATE,
  DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "./store";

const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedChevronLeft = withUnistyles(ChevronLeft);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight);
const ThemedSettings2 = withUnistyles(Settings2);

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundIconMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const WARNING_DATASET = { warning: "true" };
const ACTIVE_DATASET = { active: "true" };
const ACTIVE_WARNING_DATASET = { warning: "true", active: "true" };
const DRAWER_SNAP_POINTS = ["75%", "92%"];
const SORT_SUBMENU_PAGE_ID = "sort";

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

export interface SubagentReportDirectoryContentProps {
  groups: readonly SubagentReportGroup[];
  totalCount: number;
  sortBy: SubagentReportSortMode;
  groupPages: Record<AgentReportKind, number>;
  collapsedGroups: Record<AgentReportKind, boolean>;
  activeReportId: string | null;
  onSortChange: (sortBy: SubagentReportSortMode) => void;
  onToggleGroup: (kind: AgentReportKind) => void;
  onChangeGroupPage: (kind: AgentReportKind, page: number) => void;
  onSelectReport: (report: SubagentReportEntry) => void;
  onBindConfirmationReply?: (report: SubagentReportEntry) => void;
  onOpenSubagent: (report: SubagentReportEntry) => void;
  hideHeaderTitle?: boolean;
  scopeKey?: string;
}

export const SubagentReportDirectoryContent = memo(function SubagentReportDirectoryContent({
  groups,
  totalCount,
  sortBy,
  groupPages,
  activeReportId,
  onSortChange,
  onChangeGroupPage,
  onSelectReport,
  onBindConfirmationReply,
  onOpenSubagent,
  hideHeaderTitle = false,
  scopeKey,
}: SubagentReportDirectoryContentProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);
  const pointer = usePointerCapabilities();
  const isCompact = useIsCompactFormFactor();
  const alwaysShowOpenAction = !pointer.finePointer || isNative || isCompact;

  const derivedScopeKey = useDerivedDirectoryScopeKey(scopeKey);
  const storeScopeState = useSubagentReportsStore((state) =>
    derivedScopeKey ? (state.scopes[derivedScopeKey] ?? DEFAULT_SUBAGENT_REPORT_SCOPE_STATE) : null,
  );
  const storeSetActiveTab = useSubagentReportsStore((state) => state.setActiveTab);
  const storeSetTabScrollOffset = useSubagentReportsStore((state) => state.setTabScrollOffset);

  const [localActiveTab, setLocalActiveTab] = useState<SubagentReportDirectoryTab | null>(null);
  const [localScrollOffsets, setLocalScrollOffsets] = useState<
    Record<SubagentReportDirectoryTab, number>
  >(DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS);

  const selectedTab = derivedScopeKey ? (storeScopeState?.activeTab ?? null) : localActiveTab;
  const tabScrollOffsets = derivedScopeKey
    ? (storeScopeState?.tabScrollOffsets ?? DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS)
    : localScrollOffsets;

  const tabs = useMemo(() => buildDirectoryTabsFromGroups(groups, sortBy), [groups, sortBy]);
  const effectiveTab = resolveDefaultDirectoryTab(tabs, selectedTab);
  const currentTabSection = tabs[effectiveTab];
  const currentPageKind = mapDirectoryTabToPageKind(effectiveTab);
  const requestedPage = groupPages[currentPageKind] ?? 1;
  const slice = useMemo(
    () => sliceReportGroupPage(currentTabSection.items, requestedPage),
    [currentTabSection.items, requestedPage],
  );

  const scrollViewRef = useRef<ScrollView | null>(null);
  const latestScrollYRef = useRef(0);
  const renderedTabRef = useRef<SubagentReportDirectoryTab>(effectiveTab);
  const ignoreRestoredScrollYRef = useRef<number | null>(null);
  const tabScrollOffsetsRef = useRef(tabScrollOffsets);
  tabScrollOffsetsRef.current = tabScrollOffsets;

  const saveTabScrollOffset = useCallback(
    (tab: SubagentReportDirectoryTab, offset: number) => {
      const normalized = Math.max(0, Math.round(Number.isFinite(offset) ? offset : 0));
      if (derivedScopeKey) {
        storeSetTabScrollOffset(derivedScopeKey, tab, normalized);
        return;
      }
      setLocalScrollOffsets((current) =>
        current[tab] === normalized ? current : { ...current, [tab]: normalized },
      );
    },
    [derivedScopeKey, storeSetTabScrollOffset],
  );

  const handleSortChange = useCallback(
    (nextSort: SubagentReportSortMode) => {
      if (!derivedScopeKey) {
        setLocalScrollOffsets(DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS);
      }
      onSortChange(nextSort);
    },
    [derivedScopeKey, onSortChange],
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
      const liveY = readScrollTop(scrollViewRef.current) ?? latestScrollYRef.current;
      saveTabScrollOffset(effectiveTab, liveY);
      if (derivedScopeKey) {
        storeSetActiveTab(derivedScopeKey, nextTab);
      } else {
        setLocalActiveTab(nextTab);
      }
    },
    [derivedScopeKey, effectiveTab, saveTabScrollOffset, selectedTab, storeSetActiveTab],
  );

  useLayoutEffect(() => {
    const targetY = tabScrollOffsetsRef.current[effectiveTab] ?? 0;
    ignoreRestoredScrollYRef.current = targetY;
    applyScrollTop(scrollViewRef.current, targetY);
    latestScrollYRef.current = targetY;
    renderedTabRef.current = effectiveTab;
  }, [effectiveTab, slice.page, sortBy]);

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

  const handlePrevPage = useCallback(() => {
    if (slice.page <= 1) return;
    if (!derivedScopeKey) {
      saveTabScrollOffset(effectiveTab, 0);
    }
    onChangeGroupPage(currentPageKind, slice.page - 1);
  }, [
    currentPageKind,
    derivedScopeKey,
    effectiveTab,
    onChangeGroupPage,
    saveTabScrollOffset,
    slice.page,
  ]);

  const handleNextPage = useCallback(() => {
    if (slice.page >= slice.totalPages) return;
    if (!derivedScopeKey) {
      saveTabScrollOffset(effectiveTab, 0);
    }
    onChangeGroupPage(currentPageKind, slice.page + 1);
  }, [
    currentPageKind,
    derivedScopeKey,
    effectiveTab,
    onChangeGroupPage,
    saveTabScrollOffset,
    slice.page,
    slice.totalPages,
  ]);

  if (groups.length === 0) return null;

  const activeTabLabel = copy.tabs[effectiveTab];
  const emptyTabCopy =
    effectiveTab === "confirmations" ? copy.emptyConfirmations : copy.emptyConclusions;

  return (
    <View style={styles.contentRoot} testID="subagent-reports-directory">
      {hideHeaderTitle ? null : (
        <View style={styles.headerRow} testID="subagent-reports-header">
          <Text style={styles.headerTitle} numberOfLines={1}>
            {copy.title}
          </Text>
          <Text style={styles.headerTotal} testID="subagent-reports-total-count">
            {copy.totalCount(totalCount)}
          </Text>
          <SubagentReportSortMenu sortBy={sortBy} onSortChange={handleSortChange} copy={copy} />
        </View>
      )}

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
              accessibilityLabel={copy.tabLabel(label, count)}
              selected={isSelected}
              hasWarning={hasTabWarning}
              countTestID={
                isConfirmationTab
                  ? "subagent-reports-group-count-confirmation"
                  : "subagent-reports-tab-count-conclusions"
              }
              onSelect={handleSelectTab}
            />
          );
        })}
      </View>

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
          <View style={styles.rowsContainer} testID={`subagent-reports-tab-panel-${effectiveTab}`}>
            {slice.items.map((report) => (
              <SubagentReportRow
                key={report.id}
                report={report}
                copy={copy}
                sortBy={sortBy}
                isActive={activeReportId === report.id}
                alwaysShowOpenAction={alwaysShowOpenAction}
                onSelectReport={onSelectReport}
                onBindConfirmationReply={onBindConfirmationReply}
                onOpenSubagent={onOpenSubagent}
              />
            ))}

            {slice.showPager ? (
              <View style={styles.pagerRow} testID={`subagent-reports-pager-${effectiveTab}`}>
                <Text style={styles.pagerRange} numberOfLines={1}>
                  {copy.pagerRange(slice.startIndex + 1, slice.endIndex, slice.total)}
                </Text>
                <View style={styles.pagerControls}>
                  <ToolbarButton
                    compact
                    label={copy.previousPageLabel(activeTabLabel)}
                    disabled={slice.page <= 1}
                    onPress={handlePrevPage}
                    testID={`subagent-reports-pager-prev-${effectiveTab}`}
                  >
                    <ThemedChevronLeft size={13} uniProps={mutedIconMapping} />
                  </ToolbarButton>
                  <Text
                    style={styles.pagerPage}
                    testID={`subagent-reports-pager-page-${effectiveTab}`}
                  >
                    {copy.pagerPage(slice.page, slice.totalPages)}
                  </Text>
                  <ToolbarButton
                    compact
                    label={copy.nextPageLabel(activeTabLabel)}
                    disabled={slice.page >= slice.totalPages}
                    onPress={handleNextPage}
                    testID={`subagent-reports-pager-next-${effectiveTab}`}
                  >
                    <ThemedChevronRight size={13} uniProps={mutedIconMapping} />
                  </ToolbarButton>
                </View>
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>
    </View>
  );
});

const SubagentReportTabButton = memo(function SubagentReportTabButton({
  tab,
  label,
  count,
  accessibilityLabel,
  selected,
  hasWarning,
  countTestID,
  onSelect,
}: {
  tab: SubagentReportDirectoryTab;
  label: string;
  count: number;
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
    </PressHighlight>
  );
});

const SubagentReportRow = memo(function SubagentReportRow({
  report,
  copy,
  sortBy,
  isActive,
  alwaysShowOpenAction,
  onSelectReport,
  onBindConfirmationReply,
  onOpenSubagent,
}: {
  report: SubagentReportEntry;
  copy: SubagentReportsCopy;
  sortBy: SubagentReportSortMode;
  isActive: boolean;
  alwaysShowOpenAction: boolean;
  onSelectReport: (report: SubagentReportEntry) => void;
  onBindConfirmationReply?: (report: SubagentReportEntry) => void;
  onOpenSubagent: (report: SubagentReportEntry) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [actionFocused, setActionFocused] = useState(false);

  const handleSelect = useCallback(() => {
    onSelectReport(report);
    if (report.reportKind === "confirmation") {
      onBindConfirmationReply?.(report);
    }
  }, [onBindConfirmationReply, onSelectReport, report]);

  const handleOpen = useCallback(() => {
    onOpenSubagent(report);
  }, [onOpenSubagent, report]);

  const handleActionFocus = useCallback(() => setActionFocused(true), []);
  const handleActionBlur = useCallback(() => setActionFocused(false), []);

  const showOpenAction = alwaysShowOpenAction || hovered || actionFocused;
  const metaText = formatRowMetaText(report, sortBy, copy);
  const isProposal = report.reportKind === "proposal";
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

      <View
        style={[styles.rowOpenSlot, showOpenAction ? styles.rowOpenVisible : styles.rowOpenHidden]}
      >
        <ToolbarButton
          compact
          label={copy.openSubagentLabel(report.sourceAgentTitle)}
          onPress={handleOpen}
          onFocus={handleActionFocus}
          onBlur={handleActionBlur}
          testID={`subagent-report-open-${report.id}`}
        >
          <ThemedArrowUpRight
            size={13}
            uniProps={hovered || actionFocused ? foregroundIconMapping : mutedIconMapping}
          />
        </ToolbarButton>
      </View>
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
        <SubagentReportDirectoryContent {...contentProps} />
      </View>
    </View>
  );
});

export interface SubagentReportDrawerProps extends SubagentReportDirectoryContentProps {
  open: boolean;
  onClose: () => void;
}

function WebSubagentReportDrawer({
  header,
  title,
  onClose,
  contentProps,
}: {
  header: SheetHeader;
  title: string;
  onClose: () => void;
  contentProps: SubagentReportDirectoryContentProps;
}) {
  const { t } = useTranslation();
  const isCompactFormFactor = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  const compact = isCompactFormFactor || (width > 0 && width < 600);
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
      <View
        style={[
          styles.drawerBackdrop,
          compact && styles.drawerBackdropCompact,
          inlineUnistylesStyle({ zIndex: layer }),
        ]}
      >
        <DismissBackdrop label={t("common.actions.dismiss")} onPress={onClose} />
        <View
          ref={register}
          tabIndex={-1}
          role="dialog"
          aria-modal
          aria-label={title}
          testID="subagent-reports-drawer"
          style={[styles.drawerPanel, compact && styles.drawerPanelCompact]}
        >
          <SheetHeaderView header={header} onClose={onClose} />
          <View style={styles.drawerBody}>
            <SubagentReportDirectoryContent {...contentProps} hideHeaderTitle />
          </View>
        </View>
      </View>
    </OverlayLayerProvider>,
    getOverlayRoot(),
  );
}

export const SubagentReportDrawer = memo(function SubagentReportDrawer({
  open,
  onClose,
  ...contentProps
}: SubagentReportDrawerProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);

  const drawerHeader = useMemo<SheetHeader>(
    () => ({
      title: copy.drawerTitle,
      subtitle: (
        <SheetHeaderSubtitle
          text={copy.totalCount(contentProps.totalCount)}
          testID="subagent-reports-total-count"
        />
      ),
      actions: (
        <SubagentReportSortMenu
          sortBy={contentProps.sortBy}
          onSortChange={contentProps.onSortChange}
          copy={copy}
        />
      ),
    }),
    [contentProps.onSortChange, contentProps.sortBy, contentProps.totalCount, copy],
  );

  if (!open || contentProps.groups.length === 0) return null;

  if (isWeb) {
    return (
      <WebSubagentReportDrawer
        header={drawerHeader}
        title={copy.drawerTitle}
        onClose={onClose}
        contentProps={contentProps}
      />
    );
  }

  return (
    <AdaptiveModalSheet
      visible
      onClose={onClose}
      header={drawerHeader}
      scrollable={false}
      snapPoints={DRAWER_SNAP_POINTS}
      contentStyle={styles.nativeDrawerContent}
      testID="subagent-reports-drawer"
    >
      <SubagentReportDirectoryContent {...contentProps} hideHeaderTitle />
    </AdaptiveModalSheet>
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
    paddingTop: theme.spacing[2],
    paddingRight: theme.spacing[2],
    paddingLeft: theme.spacing[1],
  },
  contentRoot: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  headerRow: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 32,
    paddingHorizontal: theme.spacing[1],
  },
  headerTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  headerTotal: {
    flexShrink: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  tabBar: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "stretch",
    gap: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    paddingTop: theme.spacing[1],
  },
  tabButton: {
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
  listScroll: {
    flex: 1,
    minHeight: 0,
  },
  // Theme-free padding only so ScrollView contentContainerStyle never carries stale theme colors.
  listScrollContent: {
    paddingTop: 8,
    paddingBottom: 16,
  },
  rowsContainer: {
    gap: 2,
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
    minHeight: 44,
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
  rowTitle: {
    fontSize: theme.fontSize.sm,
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
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  rowOpenSlot: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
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
    paddingTop: theme.spacing[1],
  },
  pagerRange: {
    fontSize: theme.fontSize.sm,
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
    alignItems: "flex-end",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.35)",
    pointerEvents: "auto",
  },
  drawerBackdropCompact: {
    alignItems: "center",
    justifyContent: "flex-end",
  },
  drawerPanel: {
    width: "100%",
    maxWidth: 420,
    height: "100%",
    minHeight: 0,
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
  drawerBody: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: theme.spacing[4],
  },
  nativeDrawerContent: {
    flex: 1,
    minHeight: 0,
    paddingVertical: 0,
    gap: 0,
  },
}));

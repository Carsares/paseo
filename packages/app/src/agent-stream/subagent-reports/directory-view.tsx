import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getSubagentReportsCopy, type SubagentReportsCopy } from "@/i18n/domains/subagent-reports";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { HoverEnvelope } from "../topic-card/hover-envelope";
import { TopicControlSurface } from "../topic-card/topic-control-surface";
import {
  SUBAGENT_REPORT_RAIL_WIDTH,
  formatReportTimestamp,
  sliceReportGroupPage,
  type SubagentReportEntry,
  type SubagentReportGroup,
  type SubagentReportSortMode,
} from "./model";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedChevronLeft = withUnistyles(ChevronLeft);
const ThemedArrowUpRight = withUnistyles(ArrowUpRight);

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundIconMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const WARNING_DATASET = { warning: "true" };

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
  onOpenSubagent: (report: SubagentReportEntry) => void;
  hideHeaderTitle?: boolean;
}

export const SubagentReportDirectoryContent = memo(function SubagentReportDirectoryContent({
  groups,
  totalCount,
  sortBy,
  groupPages,
  collapsedGroups,
  activeReportId,
  onSortChange,
  onToggleGroup,
  onChangeGroupPage,
  onSelectReport,
  onOpenSubagent,
  hideHeaderTitle = false,
}: SubagentReportDirectoryContentProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);
  const pointer = usePointerCapabilities();
  const isCompact = useIsCompactFormFactor();
  const alwaysShowOpenAction = !pointer.finePointer || isNative || isCompact;

  const sortOptions = useMemo<SegmentedControlOption<SubagentReportSortMode>[]>(
    () => [
      {
        value: "lastActive",
        label: copy.sortLastActive,
        testID: "subagent-reports-sort-last-active",
      },
      {
        value: "created",
        label: copy.sortCreated,
        testID: "subagent-reports-sort-created",
      },
    ],
    [copy.sortCreated, copy.sortLastActive],
  );

  if (groups.length === 0) return null;

  return (
    <View style={styles.contentRoot} testID="subagent-reports-directory">
      {hideHeaderTitle ? null : (
        <View style={styles.headerRow}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {copy.title}
          </Text>
          <Text style={styles.headerTotal} testID="subagent-reports-total-count">
            {copy.totalCount(totalCount)}
          </Text>
        </View>
      )}
      <View style={styles.sortRow}>
        <SegmentedControl
          size="sm"
          options={sortOptions}
          value={sortBy}
          onValueChange={onSortChange}
          testID="subagent-reports-sort-control"
        />
        {hideHeaderTitle ? (
          <Text style={styles.headerTotal} testID="subagent-reports-total-count">
            {copy.totalCount(totalCount)}
          </Text>
        ) : null}
      </View>

      <View style={styles.groupsList}>
        {groups.map((group) => (
          <SubagentReportGroupSection
            key={group.kind}
            group={group}
            copy={copy}
            sortBy={sortBy}
            page={groupPages[group.kind] ?? 1}
            collapsed={collapsedGroups[group.kind] === true}
            activeReportId={activeReportId}
            alwaysShowOpenAction={alwaysShowOpenAction}
            onToggleGroup={onToggleGroup}
            onChangeGroupPage={onChangeGroupPage}
            onSelectReport={onSelectReport}
            onOpenSubagent={onOpenSubagent}
          />
        ))}
      </View>
    </View>
  );
});

const SubagentReportGroupSection = memo(function SubagentReportGroupSection({
  group,
  copy,
  sortBy,
  page,
  collapsed,
  activeReportId,
  alwaysShowOpenAction,
  onToggleGroup,
  onChangeGroupPage,
  onSelectReport,
  onOpenSubagent,
}: {
  group: SubagentReportGroup;
  copy: SubagentReportsCopy;
  sortBy: SubagentReportSortMode;
  page: number;
  collapsed: boolean;
  activeReportId: string | null;
  alwaysShowOpenAction: boolean;
  onToggleGroup: (kind: AgentReportKind) => void;
  onChangeGroupPage: (kind: AgentReportKind, page: number) => void;
  onSelectReport: (report: SubagentReportEntry) => void;
  onOpenSubagent: (report: SubagentReportEntry) => void;
}) {
  const label = copy.groups[group.kind];
  const hasGroupWarning = group.kind === "confirmation" && group.warningCount > 0;
  const slice = useMemo(() => sliceReportGroupPage(group.items, page), [group.items, page]);

  const handleToggle = useCallback(() => {
    onToggleGroup(group.kind);
  }, [group.kind, onToggleGroup]);

  const handlePrevPage = useCallback(() => {
    if (slice.page > 1) {
      onChangeGroupPage(group.kind, slice.page - 1);
    }
  }, [group.kind, onChangeGroupPage, slice.page]);

  const handleNextPage = useCallback(() => {
    if (slice.page < slice.totalPages) {
      onChangeGroupPage(group.kind, slice.page + 1);
    }
  }, [group.kind, onChangeGroupPage, slice.page, slice.totalPages]);

  const toggleAccessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);

  return (
    <View style={styles.groupSection} testID={`subagent-reports-group-${group.kind}`}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={copy.groupToggleLabel(label, group.items.length)}
        accessibilityState={toggleAccessibilityState}
        onPress={handleToggle}
        style={styles.groupHeader}
        highlightStyle={styles.rowPressHighlight}
        testID={`subagent-reports-group-toggle-${group.kind}`}
      >
        <View style={styles.groupHeaderLeft}>
          {collapsed ? (
            <ThemedChevronRight size={13} uniProps={mutedIconMapping} />
          ) : (
            <ThemedChevronDown size={13} uniProps={mutedIconMapping} />
          )}
          <Text
            style={[styles.groupTitle, hasGroupWarning && styles.groupTitleWarning]}
            numberOfLines={1}
          >
            {label}
          </Text>
        </View>
        <View
          style={[styles.groupCountPill, hasGroupWarning && styles.groupCountPillWarning]}
          testID={`subagent-reports-group-count-${group.kind}`}
          dataSet={hasGroupWarning ? WARNING_DATASET : undefined}
        >
          <Text style={[styles.groupCountText, hasGroupWarning && styles.groupCountTextWarning]}>
            {group.items.length}
          </Text>
        </View>
      </PressHighlight>

      {collapsed ? null : (
        <View style={styles.groupBody}>
          {slice.items.map((report) => (
            <SubagentReportRow
              key={report.id}
              report={report}
              copy={copy}
              sortBy={sortBy}
              isActive={activeReportId === report.id}
              alwaysShowOpenAction={alwaysShowOpenAction}
              onSelectReport={onSelectReport}
              onOpenSubagent={onOpenSubagent}
            />
          ))}

          {slice.showPager ? (
            <View style={styles.pagerRow} testID={`subagent-reports-pager-${group.kind}`}>
              <Text style={styles.pagerRange} numberOfLines={1}>
                {copy.pagerRange(slice.startIndex + 1, slice.endIndex, slice.total)}
              </Text>
              <View style={styles.pagerControls}>
                <ToolbarButton
                  compact
                  label={copy.previousPageLabel(label)}
                  disabled={slice.page <= 1}
                  onPress={handlePrevPage}
                  testID={`subagent-reports-pager-prev-${group.kind}`}
                >
                  <ThemedChevronLeft size={13} uniProps={mutedIconMapping} />
                </ToolbarButton>
                <Text style={styles.pagerPage} testID={`subagent-reports-pager-page-${group.kind}`}>
                  {copy.pagerPage(slice.page, slice.totalPages)}
                </Text>
                <ToolbarButton
                  compact
                  label={copy.nextPageLabel(label)}
                  disabled={slice.page >= slice.totalPages}
                  onPress={handleNextPage}
                  testID={`subagent-reports-pager-next-${group.kind}`}
                >
                  <ThemedChevronRight size={13} uniProps={mutedIconMapping} />
                </ToolbarButton>
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
});

const SubagentReportRow = memo(function SubagentReportRow({
  report,
  copy,
  sortBy,
  isActive,
  alwaysShowOpenAction,
  onSelectReport,
  onOpenSubagent,
}: {
  report: SubagentReportEntry;
  copy: SubagentReportsCopy;
  sortBy: SubagentReportSortMode;
  isActive: boolean;
  alwaysShowOpenAction: boolean;
  onSelectReport: (report: SubagentReportEntry) => void;
  onOpenSubagent: (report: SubagentReportEntry) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [actionFocused, setActionFocused] = useState(false);

  const handleSelect = useCallback(() => {
    onSelectReport(report);
  }, [onSelectReport, report]);

  const handleOpen = useCallback(() => {
    onOpenSubagent(report);
  }, [onOpenSubagent, report]);

  const handleActionFocus = useCallback(() => setActionFocused(true), []);
  const handleActionBlur = useCallback(() => setActionFocused(false), []);

  const showOpenAction = alwaysShowOpenAction || hovered || actionFocused;
  const displayMs = sortBy === "created" ? report.reportCreatedAtMs : report.reportLastActiveAtMs;
  const formattedTime = formatReportTimestamp(displayMs);
  const timeText =
    sortBy === "created" ? copy.timeCreated(formattedTime) : copy.timeLastActive(formattedTime);
  const metaText = report.isMultiTurn ? `${timeText} · ${copy.multiTurnTag}` : timeText;
  const accessibilityState = useMemo(() => ({ selected: isActive }), [isActive]);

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
        dataSet={report.hasWarning ? WARNING_DATASET : undefined}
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
        <Text style={styles.rowMeta} numberOfLines={1}>
          {metaText}
        </Text>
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
      <ScrollView
        style={styles.dockedRailScroll}
        contentContainerStyle={styles.dockedRailScrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <SubagentReportDirectoryContent {...contentProps} />
      </ScrollView>
    </View>
  );
});

export interface SubagentReportDrawerProps extends SubagentReportDirectoryContentProps {
  open: boolean;
  onClose: () => void;
}

export const SubagentReportDrawer = memo(function SubagentReportDrawer({
  open,
  onClose,
  ...contentProps
}: SubagentReportDrawerProps) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);

  if (!open || contentProps.groups.length === 0) return null;

  return (
    <TopicControlSurface
      drawer
      title={copy.drawerTitle}
      close={onClose}
      testID="subagent-reports-drawer"
    >
      <SubagentReportDirectoryContent {...contentProps} hideHeaderTitle />
    </TopicControlSurface>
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
  dockedRailScroll: {
    flex: 1,
  },
  dockedRailScrollContent: {
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[4],
    paddingRight: theme.spacing[2],
    paddingLeft: theme.spacing[1],
  },
  contentRoot: {
    gap: theme.spacing[2],
    minWidth: 0,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[1],
  },
  headerTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  headerTotal: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  sortRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  groupsList: {
    gap: theme.spacing[3],
  },
  groupSection: {
    gap: theme.spacing[1],
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[1],
    minHeight: 28,
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  groupHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  groupTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  groupTitleWarning: {
    color: theme.colors.statusWarning,
  },
  groupCountPill: {
    minWidth: 20,
    height: 18,
    paddingHorizontal: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
  },
  groupCountPillWarning: {
    backgroundColor: theme.colors.statusWarningTint,
  },
  groupCountText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  groupCountTextWarning: {
    color: theme.colors.statusWarning,
  },
  groupBody: {
    gap: 2,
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
  rowMeta: {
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
}));

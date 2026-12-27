import type { ScheduleWorkbenchRun } from "@getpaseo/protocol/schedule/types";
import {
  Archive,
  ArrowLeft,
  Check,
  Copy,
  ExternalLink as ExternalLinkIcon,
  PanelLeft,
  PanelLeftClose,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  useAutoMarkScheduleRunRead,
  useScheduleWorkbenchRunResult,
  type ScheduleWorkbenchHostCapability,
  type ScheduleWorkbenchPlanEntry,
  type UseScheduleWorkbenchRunResultState,
} from "@/hooks/use-schedule-workbench";
import {
  scheduleRunCompositeKey,
  scheduleRunResultCompositeKey,
  scheduleWorkbenchRunsQueryKey,
  scheduleWorkbenchPlansQueryBaseKey,
  extractScheduleRpcErrorMessage,
} from "@/schedules/schedule-workbench-queries";
import {
  isScheduleWorkbenchRunUnread,
  useScheduleWorkbenchRunReadStateSupport,
} from "@/schedules/schedule-workbench-read-state";
import {
  formatByteCount,
  formatRunDuration,
  formatShortTimestamp,
} from "@/schedules/schedule-workbench-route";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import type { Theme } from "@/styles/theme";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { formatCadence, formatNextRun } from "@/utils/schedule-format";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";

const ThemedPanelLeft = withUnistyles(PanelLeft);
const ThemedPanelLeftClose = withUnistyles(PanelLeftClose);
const mutedIconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const SIDE_BY_SIDE_MIN_WIDTH = 680;
const RUNS_RAIL_WIDTH = 248;
const SELECTED_A11Y_STATE = { selected: true } as const;
const UNSELECTED_A11Y_STATE = { selected: false } as const;

export interface ScheduleRunReaderProps {
  entry: ScheduleWorkbenchPlanEntry;
  hostCapability: ScheduleWorkbenchHostCapability | null;
  targetLabel: string;
  runs: readonly ScheduleWorkbenchRun[];
  runsLoading: boolean;
  runsErrorMessage: string | null;
  hasMoreRuns: boolean;
  isLoadingMoreRuns: boolean;
  onLoadMoreRuns: () => void;
  onRetryRuns: () => void;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onOpenArchive: (run: ScheduleWorkbenchRun) => void;
  compactTab?: "runs" | "output";
  onCompactTabChange?: (tab: "runs" | "output") => void;
  overviewActions?: ReactElement | null;
  isRunsRailCollapsed?: boolean;
  onToggleRunsRail?: () => void;
  pollLiveResult?: boolean;
  isVisible?: boolean;
  isExplicitlyOpened?: boolean;
}

function runStatusVariant(status: ScheduleWorkbenchRun["status"]): "success" | "warning" | "error" {
  switch (status) {
    case "running":
      return "warning";
    case "succeeded":
      return "success";
    case "failed":
      return "error";
  }
}

function RunRowPreview({ run }: { run: ScheduleWorkbenchRun }): ReactElement | null {
  if (run.summary) {
    return (
      <Text style={styles.runSummary} numberOfLines={2}>
        {run.summary}
      </Text>
    );
  }
  if (run.error) {
    return (
      <Text style={styles.runErrorPreview} numberOfLines={2}>
        {run.error}
      </Text>
    );
  }
  return null;
}

function RunListItem({
  serverId,
  scheduleId,
  run,
  isUnread,
  selected,
  onSelect,
}: {
  serverId: string;
  scheduleId: string;
  run: ScheduleWorkbenchRun;
  isUnread: boolean;
  selected: boolean;
  onSelect: (runId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePress = useCallback(() => onSelect(run.runId), [onSelect, run.runId]);

  const compositeKey = scheduleRunCompositeKey(serverId, scheduleId, run.runId);
  const statusLabel = t(`scheduleWorkbench.status.${run.status}`);
  const workspaceLabel = t(`scheduleWorkbench.workspaceState.${run.workspace.state}`);
  const unreadLabel = t("scheduleWorkbench.sidebar.unread", { defaultValue: "Unread" });

  return (
    <View
      style={styles.rowEnvelope}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        onPress={handlePress}
        style={[
          styles.runRow,
          selected && styles.runRowSelected,
          isHovered && !isCompact && !selected && styles.runRowHovered,
        ]}
        highlightStyle={styles.runRowPressed}
        accessibilityRole="button"
        accessibilityState={selected ? SELECTED_A11Y_STATE : UNSELECTED_A11Y_STATE}
        aria-pressed={selected}
        testID={`schedule-run-row-${compositeKey}`}
      >
        <View style={styles.runRowTop}>
          <StatusBadge label={statusLabel} variant={runStatusVariant(run.status)} />
          <View style={styles.runRowTopTrailing}>
            {isUnread ? (
              <View
                style={styles.unreadIndicator}
                role="status"
                accessibilityLabel={unreadLabel}
                testID={`schedule-run-unread-${compositeKey}`}
              >
                <View style={styles.unreadDot} />
              </View>
            ) : null}
            <Text style={styles.runTime} numberOfLines={1}>
              {formatShortTimestamp(run.startedAt)}
            </Text>
          </View>
        </View>
        <View style={styles.runRowMeta}>
          <Text style={styles.runMetaText} numberOfLines={1}>
            {`${formatRunDuration(run.durationMs)} · ${workspaceLabel}`}
          </Text>
        </View>
        <RunRowPreview run={run} />
      </PressHighlight>
    </View>
  );
}

function PlanOverviewStrip({
  entry,
  targetLabel,
  actions,
}: {
  entry: ScheduleWorkbenchPlanEntry;
  targetLabel: string;
  actions?: ReactElement | null;
}): ReactElement {
  const { t } = useTranslation();
  const { plan } = entry;
  const config = plan.target.config;
  const nextRun = plan.status === "active" ? formatNextRun(plan.nextRunAt) : null;
  const archiveLabel =
    (config.archiveOnFinish ?? true)
      ? t("scheduleWorkbench.overview.archiveAuto")
      : t("scheduleWorkbench.overview.archiveKeep");
  const isolationLabel =
    config.isolation === "worktree"
      ? t("scheduleWorkbench.overview.isolationWorktree")
      : t("scheduleWorkbench.overview.isolationLocal");

  return (
    <View style={styles.overviewStrip} testID="schedule-plan-overview">
      <View style={styles.metricCell}>
        <Text style={styles.metricLabel}>{t("scheduleWorkbench.overview.cadence")}</Text>
        <Text style={styles.metricValue} numberOfLines={1}>
          {formatCadence(plan.cadence)}
        </Text>
      </View>
      <View style={styles.metricCell}>
        <Text style={styles.metricLabel}>{t("scheduleWorkbench.overview.target")}</Text>
        <Text style={styles.metricValue} numberOfLines={1}>
          {targetLabel}
        </Text>
      </View>
      <View style={styles.metricCell}>
        <Text style={styles.metricLabel}>{t("scheduleWorkbench.overview.runs")}</Text>
        <Text style={styles.metricValue} numberOfLines={1}>
          {t("scheduleWorkbench.planList.successRate", {
            succeeded: plan.succeededRunCount,
            total: plan.runCount,
          })}
        </Text>
      </View>
      {nextRun ? (
        <View style={styles.metricCell}>
          <Text style={styles.metricLabel}>{t("scheduleWorkbench.overview.nextRun")}</Text>
          <Text style={styles.metricValue} numberOfLines={1}>
            {nextRun}
          </Text>
        </View>
      ) : null}
      <View style={styles.metricCell}>
        <Text style={styles.metricLabel}>{t("scheduleWorkbench.overview.archivePolicy")}</Text>
        <Text style={styles.metricValue} numberOfLines={1}>
          {archiveLabel}
        </Text>
      </View>
      <View style={styles.metricCell}>
        <Text style={styles.metricLabel}>{t("scheduleWorkbench.overview.isolation")}</Text>
        <Text style={styles.metricValue} numberOfLines={1}>
          {isolationLabel}
        </Text>
      </View>
      {actions ? <View style={styles.overviewActions}>{actions}</View> : null}
    </View>
  );
}

function RunWorkspaceAction({
  run,
  onOpenWorkspace,
  onOpenArchive,
}: {
  run: ScheduleWorkbenchRun;
  onOpenWorkspace: () => void;
  onOpenArchive: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const workspaceState = run.workspace.state;

  if (workspaceState === "active" && run.workspace.workspaceId) {
    return (
      <Button
        variant="outline"
        size="sm"
        leftIcon={ExternalLinkIcon}
        onPress={onOpenWorkspace}
        testID="schedule-open-workspace"
      >
        {t("scheduleWorkbench.actions.openWorkspace")}
      </Button>
    );
  }
  if (workspaceState === "archived") {
    return (
      <Button
        variant="outline"
        size="sm"
        leftIcon={Archive}
        onPress={onOpenArchive}
        testID="schedule-open-archive"
      >
        {t("scheduleWorkbench.actions.viewArchivedSession")}
      </Button>
    );
  }
  return (
    <View testID={`schedule-workspace-state-${workspaceState}`}>
      <StatusBadge
        label={t(`scheduleWorkbench.workspaceState.${workspaceState}`)}
        variant="muted"
      />
    </View>
  );
}

function RunArchiveAlert({ run }: { run: ScheduleWorkbenchRun }): ReactElement | null {
  const { t } = useTranslation();
  if (run.archive?.state === "pending") {
    return (
      <Alert variant="info" size="sm" description={t("scheduleWorkbench.result.archivePending")} />
    );
  }
  if (run.archive?.state === "failed") {
    return (
      <Alert
        variant="warning"
        size="sm"
        description={t("scheduleWorkbench.result.archiveFailed", {
          error: run.archive.error,
        })}
      />
    );
  }
  return null;
}

function RunResultBody({
  variant = "default",
  isRunRunning = false,
  result,
  onLoadMore,
  onReload,
}: {
  variant?: "default" | "timeline";
  isRunRunning?: boolean;
  result: UseScheduleWorkbenchRunResultState;
  onLoadMore: () => void;
  onReload: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const isTimeline = variant === "timeline";
  const idPrefix = isTimeline ? "schedule-timeline" : "schedule-result";
  const loadErrorTitle = isTimeline
    ? t("scheduleWorkbench.result.processLoadError", {
        defaultValue: "Unable to load run process",
      })
    : t("scheduleWorkbench.result.loadError");

  if (result.isLoading) {
    return (
      <View style={styles.centered} testID={`${idPrefix}-loading`}>
        <LoadingSpinner size="large" color={styles.spinner.color} />
      </View>
    );
  }
  if (result.errorMessage && result.text.length === 0) {
    return (
      <Alert
        variant="error"
        size="sm"
        title={loadErrorTitle}
        description={result.errorMessage}
        testID={`${idPrefix}-error`}
      >
        <Button variant="outline" size="sm" onPress={onReload}>
          {t("scheduleWorkbench.actions.retry")}
        </Button>
      </Alert>
    );
  }
  if (result.text.length > 0) {
    return (
      <View style={styles.markdownWrap} testID={`${idPrefix}-markdown`}>
        {result.errorMessage ? (
          <Alert
            variant="error"
            size="sm"
            title={loadErrorTitle}
            description={result.errorMessage}
            testID={`${idPrefix}-error`}
          >
            <Button variant="outline" size="sm" onPress={onReload}>
              {t("scheduleWorkbench.actions.retry")}
            </Button>
          </Alert>
        ) : null}
        {!isTimeline && result.source === "legacy_output" ? (
          <Text style={styles.legacyHint}>{t("scheduleWorkbench.result.legacyOutputHint")}</Text>
        ) : null}
        <MarkdownRenderer text={result.text} selectable />
        {result.hasMore ? (
          <View style={styles.paginationFooter} testID={`${idPrefix}-pagination`}>
            <Text style={styles.progressText}>
              {t("scheduleWorkbench.result.loadedProgress", {
                loaded: formatByteCount(result.loadedBytes),
                total: formatByteCount(result.totalBytes),
              })}
            </Text>
            <Button
              variant="outline"
              size="sm"
              onPress={onLoadMore}
              loading={result.isLoadingMore}
              disabled={result.isLoadingMore}
              testID={`${idPrefix}-load-more`}
            >
              {result.isLoadingMore
                ? t("scheduleWorkbench.actions.loadingMoreResult")
                : t("scheduleWorkbench.actions.loadMoreResult")}
            </Button>
          </View>
        ) : null}
      </View>
    );
  }
  if (result.state === "running" || (isTimeline && isRunRunning)) {
    return (
      <View style={styles.emptyBox} testID={`${idPrefix}-running`}>
        <Text style={styles.emptyTitle}>{t("scheduleWorkbench.result.runningTitle")}</Text>
        <Text style={styles.emptyDescription}>
          {t("scheduleWorkbench.result.runningDescription")}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.emptyBox} testID={`${idPrefix}-empty`}>
      <Text style={styles.emptyTitle}>
        {isTimeline
          ? t("scheduleWorkbench.result.processEmptyTitle", {
              defaultValue: "No process recorded",
            })
          : t("scheduleWorkbench.result.emptyTitle")}
      </Text>
      <Text style={styles.emptyDescription}>
        {isTimeline
          ? t("scheduleWorkbench.result.processEmptyDescription", {
              defaultValue: "This run did not record any process steps.",
            })
          : t("scheduleWorkbench.result.emptyDescription")}
      </Text>
    </View>
  );
}

function RunsListBody({
  entry,
  runs,
  supportsRunReadState,
  runsLoading,
  selectedRunId,
  hasMoreRuns,
  isLoadingMoreRuns,
  onSelectRun,
  onLoadMoreRuns,
}: {
  entry: ScheduleWorkbenchPlanEntry;
  runs: readonly ScheduleWorkbenchRun[];
  supportsRunReadState: boolean;
  runsLoading: boolean;
  selectedRunId: string | null;
  hasMoreRuns: boolean;
  isLoadingMoreRuns: boolean;
  onSelectRun: (runId: string) => void;
  onLoadMoreRuns: () => void;
}): ReactElement {
  const { t } = useTranslation();

  if (runsLoading && runs.length === 0) {
    return (
      <View style={styles.centered}>
        <LoadingSpinner size="large" color={styles.spinner.color} />
      </View>
    );
  }
  if (runs.length === 0) {
    return (
      <View style={styles.emptyBox} testID="schedule-runs-empty">
        <Text style={styles.emptyTitle}>{t("scheduleWorkbench.overview.noRunsTitle")}</Text>
        <Text style={styles.emptyDescription}>
          {t("scheduleWorkbench.overview.noRunsDescription")}
        </Text>
      </View>
    );
  }

  return (
    <>
      {runs.map((run) => (
        <RunListItem
          key={scheduleRunCompositeKey(entry.serverId, entry.plan.id, run.runId)}
          serverId={entry.serverId}
          scheduleId={entry.plan.id}
          run={run}
          isUnread={isScheduleWorkbenchRunUnread(run, supportsRunReadState)}
          selected={selectedRunId === run.runId}
          onSelect={onSelectRun}
        />
      ))}
      {hasMoreRuns ? (
        <View style={styles.loadMoreWrap}>
          <Button
            variant="ghost"
            size="sm"
            onPress={onLoadMoreRuns}
            loading={isLoadingMoreRuns}
            disabled={isLoadingMoreRuns}
            testID="schedule-runs-load-more"
          >
            {isLoadingMoreRuns
              ? t("scheduleWorkbench.actions.loadingMoreRuns")
              : t("scheduleWorkbench.actions.loadMoreRuns")}
          </Button>
        </View>
      ) : null}
    </>
  );
}

function RunsRailToggleButton({
  isCollapsed,
  onToggle,
}: {
  isCollapsed: boolean;
  onToggle: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const label = isCollapsed
    ? t("scheduleWorkbench.actions.showRuns", { defaultValue: "Show runs" })
    : t("scheduleWorkbench.actions.hideRuns", { defaultValue: "Hide runs" });
  const webAriaProps = isWeb
    ? ({ "aria-expanded": !isCollapsed, "aria-controls": "schedule-runs-list" } as Record<
        string,
        boolean | string
      >)
    : null;

  return (
    <ToolbarButton
      {...webAriaProps}
      label={label}
      onPress={onToggle}
      testID="schedule-action-toggle-runs"
    >
      {isCollapsed ? (
        <ThemedPanelLeft size={16} uniProps={mutedIconProps} />
      ) : (
        <ThemedPanelLeftClose size={16} uniProps={mutedIconProps} />
      )}
    </ToolbarButton>
  );
}

function RunReaderHeader({
  selectedRun,
  stopAction,
  hasText,
  isCopied,
  showRunsToggle,
  isRunsRailCollapsed,
  showStackedBackToRuns,
  onToggleRunsRail,
  onBackToRuns,
  onCopy,
  onOpenWorkspace,
  onOpenArchive,
}: {
  selectedRun: ScheduleWorkbenchRun;
  stopAction: ReactElement | null;
  hasText: boolean;
  isCopied: boolean;
  showRunsToggle: boolean;
  isRunsRailCollapsed: boolean;
  showStackedBackToRuns: boolean;
  onToggleRunsRail: () => void;
  onBackToRuns: () => void;
  onCopy: () => void;
  onOpenWorkspace: () => void;
  onOpenArchive: () => void;
}): ReactElement {
  const { t } = useTranslation();
  let leadingControl: ReactElement | null = null;
  if (showRunsToggle) {
    leadingControl = (
      <RunsRailToggleButton isCollapsed={isRunsRailCollapsed} onToggle={onToggleRunsRail} />
    );
  } else if (showStackedBackToRuns) {
    leadingControl = (
      <Button
        variant="ghost"
        size="sm"
        leftIcon={ArrowLeft}
        onPress={onBackToRuns}
        testID="schedule-reader-back-to-runs"
      >
        {t("scheduleWorkbench.actions.backToRuns", { defaultValue: "Runs" })}
      </Button>
    );
  }

  return (
    <View style={styles.readerHeader}>
      <View style={styles.readerHeaderMeta}>
        {leadingControl}
        <StatusBadge
          label={t(`scheduleWorkbench.status.${selectedRun.status}`)}
          variant={runStatusVariant(selectedRun.status)}
        />
        <Text style={styles.readerTimestamp} numberOfLines={1}>
          {`${formatShortTimestamp(selectedRun.startedAt)} · ${formatRunDuration(selectedRun.durationMs)}`}
        </Text>
      </View>

      <View style={styles.readerActions}>
        {stopAction}
        {hasText ? (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={isCopied ? Check : Copy}
            onPress={onCopy}
            testID="schedule-result-copy"
          >
            {isCopied
              ? t("scheduleWorkbench.actions.copiedResult")
              : t("scheduleWorkbench.actions.copyResult")}
          </Button>
        ) : null}

        <RunWorkspaceAction
          run={selectedRun}
          onOpenWorkspace={onOpenWorkspace}
          onOpenArchive={onOpenArchive}
        />
      </View>
    </View>
  );
}

function bindRunResultState(
  result: UseScheduleWorkbenchRunResultState,
  expectedKey: string | null,
): { matches: boolean; bound: UseScheduleWorkbenchRunResultState } {
  const matches = expectedKey !== null && result.resultKey === expectedKey;
  if (matches) {
    return { matches: true, bound: result };
  }
  return {
    matches: false,
    bound: {
      ...result,
      resultKey: null,
      state: null,
      source: null,
      text: "",
      loadedBytes: 0,
      totalBytes: 0,
      nextOffset: null,
      hasMore: false,
      isLoading: expectedKey !== null,
      isLoadingMore: false,
      errorMessage: null,
    },
  };
}

function ReuseSessionRunResultSections({
  isRunRunning,
  defaultResult,
  timelineResult,
  onLoadMoreDefault,
  onReloadDefault,
  onLoadMoreTimeline,
  onReloadTimeline,
}: {
  isRunRunning: boolean;
  defaultResult: UseScheduleWorkbenchRunResultState;
  timelineResult: UseScheduleWorkbenchRunResultState;
  onLoadMoreDefault: () => void;
  onReloadDefault: () => void;
  onLoadMoreTimeline: () => void;
  onReloadTimeline: () => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      {!isRunRunning ? (
        <View style={styles.resultSection} testID="schedule-run-final-section">
          <View style={styles.resultSectionHeader}>
            <Text style={styles.resultSectionTitle}>
              {t("scheduleWorkbench.result.sectionTitle")}
            </Text>
          </View>
          <RunResultBody
            variant="default"
            result={defaultResult}
            onLoadMore={onLoadMoreDefault}
            onReload={onReloadDefault}
          />
        </View>
      ) : null}

      <View style={styles.resultSection} testID="schedule-run-process-section">
        <View style={styles.resultSectionHeader}>
          <Text style={styles.resultSectionTitle}>
            {t("scheduleWorkbench.result.processTitle", {
              defaultValue: "Run process",
            })}
          </Text>
          {isRunRunning ? (
            <Text style={styles.liveHint} testID="schedule-timeline-live-hint">
              {t("scheduleWorkbench.result.processLiveHint", {
                defaultValue: "Updating live while this run is active.",
              })}
            </Text>
          ) : null}
        </View>
        <RunResultBody
          variant="timeline"
          isRunRunning={isRunRunning}
          result={timelineResult}
          onLoadMore={onLoadMoreTimeline}
          onReload={onReloadTimeline}
        />
      </View>
    </>
  );
}

function ScheduleRunsRailColumn({
  entry,
  runs,
  supportsRunReadState,
  runsLoading,
  runsErrorMessage,
  hasMoreRuns,
  isLoadingMoreRuns,
  selectedRunId,
  useSideBySide,
  runsRailHidden,
  runsScrollRef,
  onRunsScroll,
  onSelectRun,
  onLoadMoreRuns,
  onRetryRuns,
}: {
  entry: ScheduleWorkbenchPlanEntry;
  runs: readonly ScheduleWorkbenchRun[];
  supportsRunReadState: boolean;
  runsLoading: boolean;
  runsErrorMessage: string | null;
  hasMoreRuns: boolean;
  isLoadingMoreRuns: boolean;
  selectedRunId: string | null;
  useSideBySide: boolean;
  runsRailHidden: boolean;
  runsScrollRef: React.RefObject<ScrollView | null>;
  onRunsScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onSelectRun: (runId: string) => void;
  onLoadMoreRuns: () => void;
  onRetryRuns: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const wideStyle = runsRailHidden ? styles.runsColWideCollapsed : styles.runsColWide;
  const runsColStyle = useSideBySide ? wideStyle : styles.runsColStacked;

  return (
    <View
      nativeID="schedule-runs-list"
      style={runsColStyle}
      accessibilityElementsHidden={runsRailHidden}
      importantForAccessibility={runsRailHidden ? "no-hide-descendants" : "auto"}
      aria-hidden={isWeb && runsRailHidden ? true : undefined}
      testID="schedule-runs-list"
    >
      <View style={useSideBySide ? styles.runsColInnerWide : styles.runsColInnerStacked}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>{t("scheduleWorkbench.overview.recentRunsTitle")}</Text>
          <Text style={styles.sectionCount}>{entry.plan.runCount}</Text>
        </View>

        <ScrollView
          ref={runsScrollRef}
          style={styles.scroll}
          testID="schedule-runs-list-scroll"
          contentContainerStyle={styles.runsListContent}
          showsVerticalScrollIndicator={false}
          onScroll={onRunsScroll}
          scrollEventThrottle={16}
        >
          {runsErrorMessage ? (
            <Alert
              variant="error"
              size="sm"
              title={t("scheduleWorkbench.overview.runsLoadError")}
              description={runsErrorMessage}
            >
              <Button variant="outline" size="sm" onPress={onRetryRuns}>
                {t("scheduleWorkbench.actions.retry")}
              </Button>
            </Alert>
          ) : null}

          <RunsListBody
            entry={entry}
            runs={runs}
            supportsRunReadState={supportsRunReadState}
            runsLoading={runsLoading}
            selectedRunId={selectedRunId}
            hasMoreRuns={hasMoreRuns}
            isLoadingMoreRuns={isLoadingMoreRuns}
            onSelectRun={onSelectRun}
            onLoadMoreRuns={onLoadMoreRuns}
          />
        </ScrollView>
      </View>
    </View>
  );
}

function ScheduleRunReaderColumn({
  selectedRun,
  stopAction,
  isReuseSessionRun,
  isRunRunning,
  hasCopyableText,
  isCopied,
  useSideBySide,
  isCompact,
  isRunsRailCollapsed,
  showOfflineBanner,
  boundDefaultResult,
  boundTimelineResult,
  onToggleRunsRail,
  onBackToRuns,
  onCopy,
  onOpenWorkspace,
  onOpenArchive,
  onLoadMoreDefault,
  onReloadDefault,
  onLoadMoreTimeline,
  onReloadTimeline,
}: {
  selectedRun: ScheduleWorkbenchRun | null;
  stopAction: ReactElement | null;
  isReuseSessionRun: boolean;
  isRunRunning: boolean;
  hasCopyableText: boolean;
  isCopied: boolean;
  useSideBySide: boolean;
  isCompact: boolean;
  isRunsRailCollapsed: boolean;
  showOfflineBanner: boolean;
  boundDefaultResult: UseScheduleWorkbenchRunResultState;
  boundTimelineResult: UseScheduleWorkbenchRunResultState;
  onToggleRunsRail: () => void;
  onBackToRuns: () => void;
  onCopy: () => void;
  onOpenWorkspace: () => void;
  onOpenArchive: () => void;
  onLoadMoreDefault: () => void;
  onReloadDefault: () => void;
  onLoadMoreTimeline: () => void;
  onReloadTimeline: () => void;
}): ReactElement {
  const { t } = useTranslation();

  if (!selectedRun) {
    return (
      <View style={styles.readerCol} testID="schedule-run-reader">
        {useSideBySide && isRunsRailCollapsed ? (
          <View style={styles.readerHeader}>
            <View style={styles.readerHeaderMeta}>
              <RunsRailToggleButton isCollapsed={isRunsRailCollapsed} onToggle={onToggleRunsRail} />
            </View>
          </View>
        ) : null}
        <View style={styles.centered}>
          <Text style={styles.emptyDescription}>
            {t("scheduleWorkbench.overview.noRunsDescription")}
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.readerCol} testID="schedule-run-reader">
      <RunReaderHeader
        selectedRun={selectedRun}
        stopAction={stopAction}
        hasText={hasCopyableText}
        isCopied={isCopied}
        showRunsToggle={useSideBySide}
        isRunsRailCollapsed={isRunsRailCollapsed}
        showStackedBackToRuns={!useSideBySide && !isCompact}
        onToggleRunsRail={onToggleRunsRail}
        onBackToRuns={onBackToRuns}
        onCopy={onCopy}
        onOpenWorkspace={onOpenWorkspace}
        onOpenArchive={onOpenArchive}
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.readerContent}
        showsVerticalScrollIndicator={false}
      >
        {selectedRun.error ? (
          <Alert
            variant="error"
            size="sm"
            title={t("scheduleWorkbench.result.errorTitle")}
            description={selectedRun.error}
            testID="schedule-run-error"
          />
        ) : null}

        <RunArchiveAlert run={selectedRun} />

        {showOfflineBanner ? (
          <Alert
            variant="warning"
            size="sm"
            description={t("scheduleWorkbench.result.hostOffline", {
              defaultValue: "Host is offline. Reconnect to load live updates.",
            })}
            testID="schedule-result-offline"
          />
        ) : null}

        {isReuseSessionRun ? (
          <ReuseSessionRunResultSections
            isRunRunning={isRunRunning}
            defaultResult={boundDefaultResult}
            timelineResult={boundTimelineResult}
            onLoadMoreDefault={onLoadMoreDefault}
            onReloadDefault={onReloadDefault}
            onLoadMoreTimeline={onLoadMoreTimeline}
            onReloadTimeline={onReloadTimeline}
          />
        ) : (
          <RunResultBody
            variant="default"
            result={boundDefaultResult}
            onLoadMore={onLoadMoreDefault}
            onReload={onReloadDefault}
          />
        )}
      </ScrollView>
    </View>
  );
}

function resolvePrimaryCopyTarget(input: {
  isReuseSessionRun: boolean;
  defaultMatches: boolean;
  timelineMatches: boolean;
  defaultText: string;
  timelineText: string;
}): { hasCopyableText: boolean; copyText: string } {
  if (!input.isReuseSessionRun) {
    return {
      hasCopyableText: input.defaultMatches && input.defaultText.length > 0,
      copyText: input.defaultText,
    };
  }
  if (input.defaultMatches && input.defaultText.length > 0) {
    return { hasCopyableText: true, copyText: input.defaultText };
  }
  if (input.timelineMatches && input.timelineText.length > 0) {
    return { hasCopyableText: true, copyText: input.timelineText };
  }
  return { hasCopyableText: false, copyText: "" };
}

function resolveSelectedRunKeys(input: {
  serverId: string;
  scheduleId: string;
  selectedRun: ScheduleWorkbenchRun | null;
}) {
  const { serverId, scheduleId, selectedRun } = input;
  if (!selectedRun) {
    return {
      isReuseSessionRun: false,
      isRunRunning: false,
      selectedRunKey: null,
      selectedTimelineKey: null,
      selectedFinalKey: null,
    };
  }
  const isReuseSessionRun = selectedRun.sessionGeneration !== undefined;
  const isRunRunning = selectedRun.status === "running";
  const selectedRunKey = scheduleRunCompositeKey(serverId, scheduleId, selectedRun.runId);
  const selectedTimelineKey = isReuseSessionRun
    ? scheduleRunResultCompositeKey(serverId, scheduleId, selectedRun.runId, "timeline")
    : null;
  const selectedFinalKey = !isReuseSessionRun || !isRunRunning ? selectedRunKey : null;
  return {
    isReuseSessionRun,
    isRunRunning,
    selectedRunKey,
    selectedTimelineKey,
    selectedFinalKey,
  };
}

function useRunCopyController(input: {
  selectedRunKey: string | null;
  hasCopyableText: boolean;
  copyText: string;
}) {
  const { selectedRunKey, hasCopyableText, copyText } = input;
  const [copiedRunKey, setCopiedRunKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeRunKeyRef = useRef<string | null>(selectedRunKey);
  activeRunKeyRef.current = selectedRunKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedRunKey((current) => (current === selectedRunKey ? current : null));
  }, [selectedRunKey]);

  const clearCopiedForRun = useCallback((runKey: string) => {
    setCopiedRunKey((current) => (current === runKey ? null : current));
  }, []);

  const handleCopy = useCallback(() => {
    if (!selectedRunKey || !hasCopyableText || !copyText) {
      return;
    }
    if (activeRunKeyRef.current !== selectedRunKey) {
      return;
    }
    const capturedRunKey = selectedRunKey;
    const textToCopy = copyText;
    const copySeq = copySeqRef.current + 1;
    copySeqRef.current = copySeq;
    void (async () => {
      await copyToClipboard(textToCopy);
      if (
        !mountedRef.current ||
        copySeqRef.current !== copySeq ||
        activeRunKeyRef.current !== capturedRunKey
      ) {
        return;
      }
      setCopiedRunKey(capturedRunKey);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => clearCopiedForRun(capturedRunKey), 1800);
    })();
  }, [clearCopiedForRun, copyText, hasCopyableText, selectedRunKey]);

  return {
    isCopied: Boolean(selectedRunKey && copiedRunKey === selectedRunKey),
    handleCopy,
  };
}

function useRunsRailCollapseController(input: {
  controlledCollapsed?: boolean;
  onControlledToggle?: () => void;
}) {
  const { controlledCollapsed, onControlledToggle } = input;
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const runsScrollRef = useRef<ScrollView>(null);
  const runsScrollOffsetRef = useRef(0);
  const prevCollapsedRef = useRef(false);

  const isCollapsed = controlledCollapsed ?? internalCollapsed;
  const handleToggle = useCallback(() => {
    if (onControlledToggle) {
      onControlledToggle();
      return;
    }
    setInternalCollapsed((collapsed) => !collapsed);
  }, [onControlledToggle]);

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    runsScrollOffsetRef.current = event.nativeEvent.contentOffset.y;
  }, []);

  useEffect(() => {
    const wasCollapsed = prevCollapsedRef.current;
    prevCollapsedRef.current = isCollapsed;
    if (wasCollapsed && !isCollapsed && runsScrollOffsetRef.current > 0) {
      runsScrollRef.current?.scrollTo({ y: runsScrollOffsetRef.current, animated: false });
    }
  }, [isCollapsed]);

  return { isCollapsed, runsScrollRef, handleToggle, handleScroll };
}

function isRunResultLoaded(matches: boolean, result: UseScheduleWorkbenchRunResultState): boolean {
  return matches && !result.isLoading && result.errorMessage === null && result.state !== null;
}

function useBoundRunResults(input: {
  serverId: string;
  scheduleId: string;
  selectedRun: ScheduleWorkbenchRun | null;
  hostCapability: ScheduleWorkbenchHostCapability | null;
  pollLiveResult: boolean;
}) {
  const { serverId, scheduleId, selectedRun, hostCapability, pollLiveResult } = input;
  const { isReuseSessionRun, isRunRunning, selectedRunKey, selectedTimelineKey, selectedFinalKey } =
    resolveSelectedRunKeys({ serverId, scheduleId, selectedRun });

  const defaultResult = useScheduleWorkbenchRunResult({
    serverId,
    scheduleId,
    runId: selectedRun?.runId ?? null,
    runStatus: selectedRun?.status ?? null,
    hostCapability,
    enabled: Boolean(selectedFinalKey),
  });

  const timelineResult = useScheduleWorkbenchRunResult({
    serverId,
    scheduleId,
    runId: selectedRun?.runId ?? null,
    runStatus: selectedRun?.status ?? null,
    hostCapability,
    enabled: Boolean(selectedTimelineKey),
    view: "timeline",
    poll: Boolean(pollLiveResult && selectedTimelineKey && isRunRunning),
  });

  const { matches: defaultMatchesSelectedRun, bound: boundDefaultResult } = useMemo(
    () => bindRunResultState(defaultResult, selectedFinalKey),
    [defaultResult, selectedFinalKey],
  );
  const { matches: timelineMatchesSelectedRun, bound: boundTimelineResult } = useMemo(
    () => bindRunResultState(timelineResult, selectedTimelineKey),
    [selectedTimelineKey, timelineResult],
  );

  const { hasCopyableText, copyText } = resolvePrimaryCopyTarget({
    isReuseSessionRun,
    defaultMatches: defaultMatchesSelectedRun,
    timelineMatches: timelineMatchesSelectedRun,
    defaultText: boundDefaultResult.text,
    timelineText: boundTimelineResult.text,
  });

  const handleLoadMoreDefault = useCallback(() => {
    if (selectedFinalKey && defaultMatchesSelectedRun) {
      void defaultResult.loadMore();
    }
  }, [defaultMatchesSelectedRun, defaultResult, selectedFinalKey]);

  const handleReloadDefault = useCallback(() => {
    void defaultResult.reload();
  }, [defaultResult]);

  const handleLoadMoreTimeline = useCallback(() => {
    if (selectedTimelineKey && timelineMatchesSelectedRun) {
      void timelineResult.loadMore();
    }
  }, [selectedTimelineKey, timelineMatchesSelectedRun, timelineResult]);

  const handleReloadTimeline = useCallback(() => {
    void timelineResult.reload();
  }, [timelineResult]);

  const hasVisibleOutput =
    boundDefaultResult.text.length > 0 || boundTimelineResult.text.length > 0;
  const showOfflineBanner =
    hostCapability === "offline" && Boolean(selectedRun) && (isRunRunning || hasVisibleOutput);

  const isDetailLoaded = Boolean(
    selectedRun &&
    (isReuseSessionRun && isRunRunning
      ? isRunResultLoaded(timelineMatchesSelectedRun, boundTimelineResult)
      : isRunResultLoaded(defaultMatchesSelectedRun, boundDefaultResult)),
  );

  return {
    isReuseSessionRun,
    isRunRunning,
    selectedRunKey,
    boundDefaultResult,
    boundTimelineResult,
    hasCopyableText,
    copyText,
    showOfflineBanner,
    isDetailLoaded,
    handleLoadMoreDefault,
    handleReloadDefault,
    handleLoadMoreTimeline,
    handleReloadTimeline,
  };
}

export function ScheduleRunReader({
  entry,
  hostCapability,
  targetLabel,
  runs,
  runsLoading,
  runsErrorMessage,
  hasMoreRuns,
  isLoadingMoreRuns,
  onLoadMoreRuns,
  onRetryRuns,
  selectedRunId,
  onSelectRun,
  onOpenArchive,
  compactTab,
  onCompactTabChange,
  overviewActions,
  isRunsRailCollapsed: controlledRunsRailCollapsed,
  onToggleRunsRail: controlledOnToggleRunsRail,
  pollLiveResult = true,
  isVisible = true,
  isExplicitlyOpened,
}: ScheduleRunReaderProps): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const supportsRunReadState = useScheduleWorkbenchRunReadStateSupport(entry.serverId);
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const [internalTab, setInternalTab] = useState<"runs" | "output">("runs");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [localExplicitRunKey, setLocalExplicitRunKey] = useState<string | null>(null);

  const activeTab = compactTab ?? internalTab;
  const setActiveTab = onCompactTabChange ?? setInternalTab;
  const {
    isCollapsed: isRunsRailCollapsed,
    runsScrollRef,
    handleToggle: handleToggleRunsRail,
    handleScroll: handleRunsScroll,
  } = useRunsRailCollapseController({
    controlledCollapsed: controlledRunsRailCollapsed,
    onControlledToggle: controlledOnToggleRunsRail,
  });

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setMeasuredWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  const selectedRun = useMemo(
    () => runs.find((run) => run.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );
  const {
    isReuseSessionRun,
    isRunRunning,
    selectedRunKey,
    boundDefaultResult,
    boundTimelineResult,
    hasCopyableText,
    copyText,
    showOfflineBanner,
    isDetailLoaded,
    handleLoadMoreDefault,
    handleReloadDefault,
    handleLoadMoreTimeline,
    handleReloadTimeline,
  } = useBoundRunResults({
    serverId: entry.serverId,
    scheduleId: entry.plan.id,
    selectedRun,
    hostCapability,
    pollLiveResult,
  });
  const { isCopied, handleCopy } = useRunCopyController({
    selectedRunKey,
    hasCopyableText,
    copyText,
  });

  const useSideBySide =
    !isCompact && (measuredWidth === null || measuredWidth >= SIDE_BY_SIDE_MIN_WIDTH);
  const isReaderVisible = isVisible && (useSideBySide || activeTab === "output");
  const isRunExplicitlyOpened =
    isExplicitlyOpened ?? (selectedRunKey !== null && localExplicitRunKey === selectedRunKey);

  const handleReloadDefaultWithReadRetry = useCallback(() => {
    setReloadNonce((prev) => prev + 1);
    handleReloadDefault();
  }, [handleReloadDefault]);

  const handleReloadTimelineWithReadRetry = useCallback(() => {
    setReloadNonce((prev) => prev + 1);
    handleReloadTimeline();
  }, [handleReloadTimeline]);

  useAutoMarkScheduleRunRead({
    serverId: entry.serverId,
    scheduleId: entry.plan.id,
    run: selectedRun,
    hostCapability,
    supportsReadState: supportsRunReadState,
    isExplicitlyOpened: isRunExplicitlyOpened,
    isReaderVisible,
    isDetailLoaded,
    attemptVersion: reloadNonce,
  });

  const handleSelectRunRow = useCallback(
    (runId: string) => {
      setLocalExplicitRunKey(scheduleRunCompositeKey(entry.serverId, entry.plan.id, runId));
      onSelectRun(runId);
      if (!useSideBySide) {
        setActiveTab("output");
      }
    },
    [entry.plan.id, entry.serverId, onSelectRun, setActiveTab, useSideBySide],
  );

  const handleBackToRuns = useCallback(() => {
    setActiveTab("runs");
  }, [setActiveTab]);

  const handleOpenWorkspace = useCallback(() => {
    if (!selectedRun?.workspace.workspaceId) {
      return;
    }
    navigateToWorkspace({
      serverId: entry.serverId,
      workspaceId: selectedRun.workspace.workspaceId,
      ...(selectedRun.workspace.agentId
        ? { target: { kind: "agent", agentId: selectedRun.workspace.agentId } }
        : {}),
    });
  }, [entry.serverId, selectedRun]);

  const handleOpenArchivePress = useCallback(() => {
    if (selectedRun) {
      onOpenArchive(selectedRun);
    }
  }, [onOpenArchive, selectedRun]);

  const runsRailHidden = useSideBySide && isRunsRailCollapsed;

  const runsColumn = (
    <ScheduleRunsRailColumn
      entry={entry}
      runs={runs}
      supportsRunReadState={supportsRunReadState}
      runsLoading={runsLoading}
      runsErrorMessage={runsErrorMessage}
      hasMoreRuns={hasMoreRuns}
      isLoadingMoreRuns={isLoadingMoreRuns}
      selectedRunId={selectedRun?.runId ?? null}
      useSideBySide={useSideBySide}
      runsRailHidden={runsRailHidden}
      runsScrollRef={runsScrollRef}
      onRunsScroll={handleRunsScroll}
      onSelectRun={handleSelectRunRow}
      onLoadMoreRuns={onLoadMoreRuns}
      onRetryRuns={onRetryRuns}
    />
  );

  const client = useHostRuntimeClient(entry.serverId);
  const queryClient = useQueryClient();
  const toast = useToast();
  const stopRun = useMutation({
    mutationFn: async (runId: string) => {
      if (!client) throw new Error(t("scheduleWorkbench.actions.stopRunOffline"));
      await client.scheduleWorkbenchCancelRun({ scheduleId: entry.plan.id, runId });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: scheduleWorkbenchRunsQueryKey(entry.serverId, entry.plan.id),
      });
      void queryClient.invalidateQueries({ queryKey: scheduleWorkbenchPlansQueryBaseKey });
    },
    onError: (error) => toast.error(extractScheduleRpcErrorMessage(error)),
  });
  const { mutate: cancelRun, isPending: isCancelingRun } = stopRun;
  const cancelRunId = selectedRun?.runId;
  const handleStopRun = useCallback(() => {
    if (cancelRunId) cancelRun(cancelRunId);
  }, [cancelRun, cancelRunId]);
  const stopAction = useMemo(
    () =>
      cancelRunId && isReuseSessionRun && isRunRunning ? (
        <Button
          variant="outline"
          size="sm"
          disabled={!client || hostCapability === "offline" || isCancelingRun}
          onPress={handleStopRun}
          testID="schedule-action-stop-run"
        >
          {t("scheduleWorkbench.actions.stopRun")}
        </Button>
      ) : null,
    [
      cancelRunId,
      client,
      handleStopRun,
      hostCapability,
      isCancelingRun,
      isReuseSessionRun,
      isRunRunning,
      t,
    ],
  );

  const readerColumn = (
    <ScheduleRunReaderColumn
      selectedRun={selectedRun}
      stopAction={stopAction}
      isReuseSessionRun={isReuseSessionRun}
      isRunRunning={isRunRunning}
      hasCopyableText={hasCopyableText}
      isCopied={isCopied}
      useSideBySide={useSideBySide}
      isCompact={isCompact}
      isRunsRailCollapsed={isRunsRailCollapsed}
      showOfflineBanner={showOfflineBanner}
      boundDefaultResult={boundDefaultResult}
      boundTimelineResult={boundTimelineResult}
      onToggleRunsRail={handleToggleRunsRail}
      onBackToRuns={handleBackToRuns}
      onCopy={handleCopy}
      onOpenWorkspace={handleOpenWorkspace}
      onOpenArchive={handleOpenArchivePress}
      onLoadMoreDefault={handleLoadMoreDefault}
      onReloadDefault={handleReloadDefaultWithReadRetry}
      onLoadMoreTimeline={handleLoadMoreTimeline}
      onReloadTimeline={handleReloadTimelineWithReadRetry}
    />
  );

  const tabOptions = useMemo(
    () => [
      {
        value: "runs" as const,
        label: t("scheduleWorkbench.overview.recentRunsTitle"),
        testID: "schedule-compact-tab-runs",
      },
      {
        value: "output" as const,
        label: t("scheduleWorkbench.result.sectionTitle"),
        testID: "schedule-compact-tab-output",
      },
    ],
    [t],
  );

  return (
    <View style={styles.container} onLayout={handleLayout}>
      <PlanOverviewStrip entry={entry} targetLabel={targetLabel} actions={overviewActions} />

      {useSideBySide ? (
        <View style={styles.splitRow}>
          {runsColumn}
          {readerColumn}
        </View>
      ) : (
        <View style={styles.stackedWrap}>
          <View style={styles.stackedSwitcher}>
            <SegmentedControl
              value={activeTab}
              onValueChange={setActiveTab}
              options={tabOptions}
              size="sm"
              testID="schedule-compact-tabs"
            />
          </View>
          {activeTab === "runs" ? runsColumn : readerColumn}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    backgroundColor: theme.colors.surface0,
  },
  overviewStrip: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  metricCell: {
    gap: 2,
    minWidth: 96,
    maxWidth: 220,
  },
  metricLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  metricValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  overviewActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginLeft: "auto",
  },
  splitRow: {
    flex: 1,
    minHeight: 0,
    maxHeight: "100%",
    overflow: "hidden",
    flexDirection: "row",
  },
  runsColWide: {
    width: RUNS_RAIL_WIDTH,
    minHeight: 0,
    maxHeight: "100%",
    overflow: "hidden",
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  runsColWideCollapsed: {
    width: 0,
    minWidth: 0,
    maxWidth: 0,
    flexBasis: 0,
    flexGrow: 0,
    flexShrink: 0,
    minHeight: 0,
    maxHeight: "100%",
    borderRightWidth: 0,
    overflow: "hidden",
    pointerEvents: "none",
    ...(isWeb ? { visibility: "hidden" as const } : {}),
  },
  runsColInnerWide: {
    flex: 1,
    minHeight: 0,
    height: "100%",
    width: RUNS_RAIL_WIDTH,
  },
  runsColInnerStacked: {
    flex: 1,
    minHeight: 0,
    width: "100%",
  },
  runsColStacked: {
    flex: 1,
    minHeight: 0,
  },
  stackedWrap: {
    flex: 1,
    minHeight: 0,
  },
  stackedSwitcher: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    alignItems: "flex-start",
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  sectionTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  sectionCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  runsListContent: {
    flexGrow: 1,
    padding: theme.spacing[2],
    gap: theme.spacing[1],
  },
  rowEnvelope: {
    position: "relative",
  },
  runRow: {
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[1],
    minHeight: 56,
  },
  runRowHovered: {
    backgroundColor: theme.colors.surface1,
  },
  runRowSelected: {
    backgroundColor: theme.colors.surface2,
  },
  runRowPressed: {
    backgroundColor: theme.colors.surface3,
  },
  runRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  runRowTopTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    flexShrink: 0,
  },
  unreadIndicator: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  unreadDot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
    flexShrink: 0,
  },
  runTime: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
  runRowMeta: {
    flexDirection: "row",
    alignItems: "center",
  },
  runMetaText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  runSummary: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  runErrorPreview: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
  },
  loadMoreWrap: {
    paddingVertical: theme.spacing[2],
    alignItems: "center",
  },
  readerCol: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  readerHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  readerHeaderMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
  readerTimestamp: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  readerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  readerContent: {
    flexGrow: 1,
    padding: theme.spacing[4],
    gap: theme.spacing[3],
    maxWidth: 780,
    width: "100%",
    alignSelf: "center",
  },
  markdownWrap: {
    gap: theme.spacing[3],
  },
  resultSection: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
  },
  resultSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  resultSectionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  liveHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  legacyHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  paginationFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  progressText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  centered: {
    flex: 1,
    paddingVertical: theme.spacing[6],
    alignItems: "center",
    justifyContent: "center",
  },
  emptyBox: {
    paddingVertical: theme.spacing[6],
    paddingHorizontal: theme.spacing[4],
    alignItems: "center",
    gap: theme.spacing[2],
  },
  emptyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
  },
  emptyDescription: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  spinner: {
    color: theme.colors.foregroundMuted,
  },
}));

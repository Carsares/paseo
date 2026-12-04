import type { ScheduleWorkbenchRun } from "@getpaseo/protocol/schedule/types";
import { Archive, Check, Copy, ExternalLink as ExternalLinkIcon } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  useScheduleWorkbenchRunResult,
  type ScheduleWorkbenchHostCapability,
  type ScheduleWorkbenchPlanEntry,
  type UseScheduleWorkbenchRunResultState,
} from "@/hooks/use-schedule-workbench";
import { scheduleRunCompositeKey } from "@/schedules/schedule-workbench-queries";
import {
  formatByteCount,
  formatRunDuration,
  formatShortTimestamp,
} from "@/schedules/schedule-workbench-route";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { formatCadence, formatNextRun } from "@/utils/schedule-format";

const SIDE_BY_SIDE_MIN_WIDTH = 680;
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
  selected,
  onSelect,
}: {
  serverId: string;
  scheduleId: string;
  run: ScheduleWorkbenchRun;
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
        testID={`schedule-run-row-${compositeKey}`}
      >
        <View style={styles.runRowTop}>
          <StatusBadge label={statusLabel} variant={runStatusVariant(run.status)} />
          <Text style={styles.runTime} numberOfLines={1}>
            {formatShortTimestamp(run.startedAt)}
          </Text>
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
  result,
  onLoadMore,
  onReload,
}: {
  result: UseScheduleWorkbenchRunResultState;
  onLoadMore: () => void;
  onReload: () => void;
}): ReactElement {
  const { t } = useTranslation();

  if (result.isLoading) {
    return (
      <View style={styles.centered} testID="schedule-result-loading">
        <LoadingSpinner size="large" color={styles.spinner.color} />
      </View>
    );
  }
  if (result.errorMessage) {
    return (
      <Alert
        variant="error"
        size="sm"
        title={t("scheduleWorkbench.result.loadError")}
        description={result.errorMessage}
        testID="schedule-result-error"
      >
        <Button variant="outline" size="sm" onPress={onReload}>
          {t("scheduleWorkbench.actions.retry")}
        </Button>
      </Alert>
    );
  }
  if (result.state === "running") {
    return (
      <View style={styles.emptyBox} testID="schedule-result-running">
        <Text style={styles.emptyTitle}>{t("scheduleWorkbench.result.runningTitle")}</Text>
        <Text style={styles.emptyDescription}>
          {t("scheduleWorkbench.result.runningDescription")}
        </Text>
      </View>
    );
  }
  if (result.state === "empty" || result.text.length === 0) {
    return (
      <View style={styles.emptyBox} testID="schedule-result-empty">
        <Text style={styles.emptyTitle}>{t("scheduleWorkbench.result.emptyTitle")}</Text>
        <Text style={styles.emptyDescription}>
          {t("scheduleWorkbench.result.emptyDescription")}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.markdownWrap} testID="schedule-result-markdown">
      {result.source === "legacy_output" ? (
        <Text style={styles.legacyHint}>{t("scheduleWorkbench.result.legacyOutputHint")}</Text>
      ) : null}
      <MarkdownRenderer text={result.text} selectable />
      {result.hasMore ? (
        <View style={styles.paginationFooter} testID="schedule-result-pagination">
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
            testID="schedule-result-load-more"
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

function RunsListBody({
  entry,
  runs,
  runsLoading,
  selectedRunId,
  hasMoreRuns,
  isLoadingMoreRuns,
  onSelectRun,
  onLoadMoreRuns,
}: {
  entry: ScheduleWorkbenchPlanEntry;
  runs: readonly ScheduleWorkbenchRun[];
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

function RunReaderHeader({
  selectedRun,
  hasText,
  isCopied,
  onCopy,
  onOpenWorkspace,
  onOpenArchive,
}: {
  selectedRun: ScheduleWorkbenchRun;
  hasText: boolean;
  isCopied: boolean;
  onCopy: () => void;
  onOpenWorkspace: () => void;
  onOpenArchive: () => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.readerHeader}>
      <View style={styles.readerHeaderMeta}>
        <StatusBadge
          label={t(`scheduleWorkbench.status.${selectedRun.status}`)}
          variant={runStatusVariant(selectedRun.status)}
        />
        <Text style={styles.readerTimestamp} numberOfLines={1}>
          {`${formatShortTimestamp(selectedRun.startedAt)} · ${formatRunDuration(selectedRun.durationMs)}`}
        </Text>
      </View>

      <View style={styles.readerActions}>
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
}: ScheduleRunReaderProps): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const [internalTab, setInternalTab] = useState<"runs" | "output">("runs");
  const [copiedRunKey, setCopiedRunKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const mountedRef = useRef(true);

  const activeTab = compactTab ?? internalTab;
  const setActiveTab = onCompactTabChange ?? setInternalTab;

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setMeasuredWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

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

  const selectedRun = useMemo(
    () => runs.find((run) => run.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );
  const selectedRunKey = selectedRun
    ? scheduleRunCompositeKey(entry.serverId, entry.plan.id, selectedRun.runId)
    : null;
  const activeRunKeyRef = useRef<string | null>(selectedRunKey);
  activeRunKeyRef.current = selectedRunKey;

  useEffect(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedRunKey((current) => (current === selectedRunKey ? current : null));
  }, [selectedRunKey]);

  const result = useScheduleWorkbenchRunResult({
    serverId: entry.serverId,
    scheduleId: entry.plan.id,
    runId: selectedRun?.runId ?? null,
    runStatus: selectedRun?.status ?? null,
    hostCapability,
    enabled: Boolean(selectedRun),
  });

  const resultMatchesSelectedRun = selectedRunKey !== null && result.resultKey === selectedRunKey;
  const boundResult = useMemo<UseScheduleWorkbenchRunResultState>(
    () =>
      resultMatchesSelectedRun
        ? result
        : {
            ...result,
            resultKey: null,
            state: null,
            source: null,
            text: "",
            loadedBytes: 0,
            totalBytes: 0,
            nextOffset: null,
            hasMore: false,
            isLoading: selectedRunKey !== null,
            isLoadingMore: false,
            errorMessage: null,
          },
    [result, resultMatchesSelectedRun, selectedRunKey],
  );

  const handleSelectRunRow = useCallback(
    (runId: string) => {
      onSelectRun(runId);
      if (isCompact || (measuredWidth !== null && measuredWidth < SIDE_BY_SIDE_MIN_WIDTH)) {
        setActiveTab("output");
      }
    },
    [isCompact, measuredWidth, onSelectRun, setActiveTab],
  );

  const clearCopiedForRun = useCallback((runKey: string) => {
    setCopiedRunKey((current) => (current === runKey ? null : current));
  }, []);

  const handleCopy = useCallback(() => {
    if (!selectedRunKey || !resultMatchesSelectedRun || !boundResult.text) {
      return;
    }
    if (activeRunKeyRef.current !== selectedRunKey) {
      return;
    }
    const capturedRunKey = selectedRunKey;
    const textToCopy = boundResult.text;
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
  }, [boundResult.text, clearCopiedForRun, resultMatchesSelectedRun, selectedRunKey]);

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
    if (!selectedRun) {
      return;
    }
    onOpenArchive(selectedRun);
  }, [onOpenArchive, selectedRun]);

  const handleLoadMoreResultPress = useCallback(() => {
    if (!selectedRunKey || !resultMatchesSelectedRun) {
      return;
    }
    void result.loadMore();
  }, [result, resultMatchesSelectedRun, selectedRunKey]);

  const handleReloadResultPress = useCallback(() => {
    void result.reload();
  }, [result]);

  const useSideBySide =
    !isCompact && (measuredWidth === null || measuredWidth >= SIDE_BY_SIDE_MIN_WIDTH);
  const isCopied = Boolean(selectedRunKey && copiedRunKey === selectedRunKey);

  const runsColumn = (
    <View
      style={useSideBySide ? styles.runsColWide : styles.runsColStacked}
      testID="schedule-runs-list"
    >
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>{t("scheduleWorkbench.overview.recentRunsTitle")}</Text>
        <Text style={styles.sectionCount}>{entry.plan.runCount}</Text>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.runsListContent}
        showsVerticalScrollIndicator={false}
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
          runsLoading={runsLoading}
          selectedRunId={selectedRun?.runId ?? null}
          hasMoreRuns={hasMoreRuns}
          isLoadingMoreRuns={isLoadingMoreRuns}
          onSelectRun={handleSelectRunRow}
          onLoadMoreRuns={onLoadMoreRuns}
        />
      </ScrollView>
    </View>
  );

  const readerColumn = (
    <View style={styles.readerCol} testID="schedule-run-reader">
      {!selectedRun ? (
        <View style={styles.centered}>
          <Text style={styles.emptyDescription}>
            {t("scheduleWorkbench.overview.noRunsDescription")}
          </Text>
        </View>
      ) : (
        <>
          <RunReaderHeader
            selectedRun={selectedRun}
            hasText={boundResult.text.length > 0}
            isCopied={isCopied}
            onCopy={handleCopy}
            onOpenWorkspace={handleOpenWorkspace}
            onOpenArchive={handleOpenArchivePress}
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

            <RunResultBody
              result={boundResult}
              onLoadMore={handleLoadMoreResultPress}
              onReload={handleReloadResultPress}
            />
          </ScrollView>
        </>
      )}
    </View>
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
    flexDirection: "row",
  },
  runsColWide: {
    width: 248,
    minHeight: 0,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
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

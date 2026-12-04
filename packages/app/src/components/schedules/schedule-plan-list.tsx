import { CalendarClock, Plus } from "lucide-react-native";
import { useCallback, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { HostFilter } from "@/components/hosts/host-filter";
import { useProviderIcon } from "@/components/provider-icons";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useTimeAgo } from "@/hooks/use-time-ago";
import type {
  AggregatedSchedule,
  ScheduleHostError,
  ScheduleHostInput,
} from "@/schedules/aggregated-schedules";
import type { ScheduleBucket, ScheduleDerivedState } from "@/schedules/schedule-derivation";
import {
  scheduleCompositeKey,
  type ScheduleWorkbenchPlanEntry,
} from "@/schedules/schedule-workbench-queries";
import type { Theme } from "@/styles/theme";
import { formatCadence, formatNextRun, resolveScheduleTitle } from "@/utils/schedule-format";

const ThemedCalendarClock = withUnistyles(CalendarClock);
const mutedIconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const SELECTED_A11Y_STATE = { selected: true } as const;
const UNSELECTED_A11Y_STATE = { selected: false } as const;

function resolvePlanTimingText(input: {
  lastRunAt: string | null;
  lastRunAgo: string;
  nextRunText: string | null;
  t: (key: string, params?: Record<string, string>) => string;
}): string {
  if (input.lastRunAt) {
    return input.t("scheduleWorkbench.planList.lastRun", { time: input.lastRunAgo });
  }
  if (input.nextRunText) {
    return input.t("scheduleWorkbench.planList.nextRun", { time: input.nextRunText });
  }
  return input.t("scheduleWorkbench.planList.neverRun");
}

export interface ResolvedWorkbenchPlanRow {
  entry: ScheduleWorkbenchPlanEntry;
  state: ScheduleDerivedState;
  bucket: ScheduleBucket;
  targetLabel: string;
  provider: string | null;
}

export interface ResolvedHeartbeatRow {
  schedule: AggregatedSchedule;
  state: ScheduleDerivedState;
  targetLabel: string;
  provider: string | null;
}

export interface SchedulePlanListProps {
  rows: readonly ResolvedWorkbenchPlanRow[];
  heartbeats: readonly ResolvedHeartbeatRow[];
  selectedPlanKey: string | null;
  statusFilter: ScheduleBucket;
  onStatusFilterChange: (bucket: ScheduleBucket) => void;
  showHostFilter: boolean;
  hosts: readonly { serverId: string; label: string }[];
  selectedHost: string;
  onSelectHost: (serverId: string) => void;
  hostErrors: readonly ScheduleHostError[];
  unsupportedHosts: readonly ScheduleHostInput[];
  onSelectPlan: (entry: ScheduleWorkbenchPlanEntry) => void;
  onCreatePlan: () => void;
  onEditHeartbeat: (schedule: AggregatedSchedule) => void;
  onOpenLegacyHosts?: () => void;
  singleHost: boolean;
}

function statusBadgeVariant(
  state: ScheduleDerivedState,
  hasRunning: boolean,
): "success" | "warning" | "error" | "muted" {
  if (hasRunning) {
    return "warning";
  }
  switch (state) {
    case "active":
      return "success";
    case "targetGone":
      return "error";
    case "paused":
    case "expired":
    case "finished":
      return "muted";
  }
}

function ProviderGlyph({
  provider,
  serverId,
}: {
  provider: string | null;
  serverId: string;
}): ReactElement | null {
  const Icon = useProviderIcon(provider ?? "", serverId);
  if (!provider) {
    return null;
  }
  return <Icon size={15} color={styles.providerIcon.color} />;
}

function PlanListRow({
  row,
  selected,
  singleHost,
  onSelect,
}: {
  row: ResolvedWorkbenchPlanRow;
  selected: boolean;
  singleHost: boolean;
  onSelect: (entry: ScheduleWorkbenchPlanEntry) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePress = useCallback(() => onSelect(row.entry), [onSelect, row.entry]);

  const { plan, serverId, serverName } = row.entry;
  const title = resolveScheduleTitle(plan);
  const hasRunning = plan.recentRuns.some((run) => run.status === "running");
  const lastRunAgo = useTimeAgo(plan.lastRunAt ? new Date(plan.lastRunAt) : null);
  const nextRunText = row.state === "active" ? formatNextRun(plan.nextRunAt) : null;

  const badgeLabel = hasRunning
    ? t("scheduleWorkbench.status.running")
    : t(`scheduleWorkbench.status.${row.state}`);
  const badgeVariant = statusBadgeVariant(row.state, hasRunning);

  const runsLabel =
    plan.runCount === 1
      ? t("scheduleWorkbench.planList.runsCountOne")
      : t("scheduleWorkbench.planList.runsCount", { count: plan.runCount });

  const metaParts = [formatCadence(plan.cadence), runsLabel];
  if (!singleHost) {
    metaParts.unshift(serverName);
  }

  const timingText = resolvePlanTimingText({
    lastRunAt: plan.lastRunAt,
    lastRunAgo,
    nextRunText,
    t,
  });

  const compositeKey = scheduleCompositeKey(serverId, plan.id);

  return (
    <View
      style={styles.rowEnvelope}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        onPress={handlePress}
        style={[
          styles.planRow,
          selected && styles.planRowSelected,
          isHovered && !isCompact && !selected && styles.planRowHovered,
        ]}
        highlightStyle={styles.planRowPressed}
        accessibilityRole="button"
        accessibilityState={selected ? SELECTED_A11Y_STATE : UNSELECTED_A11Y_STATE}
        accessibilityLabel={title}
        testID={`schedule-workbench-plan-${compositeKey}`}
      >
        <View style={styles.planTopRow}>
          <View style={styles.planTitleWrap}>
            <ProviderGlyph provider={row.provider} serverId={serverId} />
            <Text style={styles.planTitle} numberOfLines={1}>
              {title}
            </Text>
          </View>
          <StatusBadge label={badgeLabel} variant={badgeVariant} />
        </View>
        <Text style={styles.planMeta} numberOfLines={1}>
          {metaParts.join(" · ")}
        </Text>
        <View style={styles.planBottomRow}>
          <Text style={styles.planTarget} numberOfLines={1}>
            {row.targetLabel}
          </Text>
          <Text style={styles.planTiming} numberOfLines={1}>
            {timingText}
          </Text>
        </View>
      </PressHighlight>
    </View>
  );
}

function HeartbeatRow({
  row,
  singleHost,
  onEdit,
}: {
  row: ResolvedHeartbeatRow;
  singleHost: boolean;
  onEdit: (schedule: AggregatedSchedule) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePress = useCallback(() => onEdit(row.schedule), [onEdit, row.schedule]);
  const title = resolveScheduleTitle(row.schedule);

  return (
    <View
      style={styles.rowEnvelope}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        onPress={handlePress}
        style={[styles.planRow, isHovered && !isCompact && styles.planRowHovered]}
        highlightStyle={styles.planRowPressed}
        accessibilityRole="button"
        accessibilityLabel={title}
        testID={`schedule-workbench-heartbeat-${row.schedule.serverId}-${row.schedule.id}`}
      >
        <View style={styles.planTopRow}>
          <Text style={styles.planTitle} numberOfLines={1}>
            {title}
          </Text>
          <StatusBadge
            label={t(`scheduleWorkbench.status.${row.state}`)}
            variant={statusBadgeVariant(row.state, false)}
          />
        </View>
        <Text style={styles.planMeta} numberOfLines={1}>
          {[
            !singleHost ? row.schedule.serverName : null,
            row.targetLabel,
            formatCadence(row.schedule.cadence),
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </PressHighlight>
    </View>
  );
}

export function SchedulePlanList({
  rows,
  heartbeats,
  selectedPlanKey,
  statusFilter,
  onStatusFilterChange,
  showHostFilter,
  hosts,
  selectedHost,
  onSelectHost,
  hostErrors,
  unsupportedHosts,
  onSelectPlan,
  onCreatePlan,
  onEditHeartbeat,
  singleHost,
}: SchedulePlanListProps): ReactElement {
  const { t } = useTranslation();

  const statusOptions = [
    {
      value: "runnable" as const,
      label: t("scheduleWorkbench.filters.active"),
      testID: "schedules-filter-active",
    },
    {
      value: "ended" as const,
      label: t("scheduleWorkbench.filters.ended"),
      testID: "schedules-filter-ended",
    },
  ];

  const unsupportedNotice =
    unsupportedHosts.length === 1
      ? t("scheduleWorkbench.capability.legacyBannerSingle", {
          host: unsupportedHosts[0]?.serverName ?? "",
        })
      : t("scheduleWorkbench.capability.legacyBannerMultiple", {
          hosts: unsupportedHosts.map((host) => host.serverName).join(", "),
        });

  return (
    <View style={styles.container} testID="schedule-workbench-plan-list">
      <View style={styles.controls}>
        <View style={styles.controlsRow}>
          <SegmentedControl
            value={statusFilter}
            onValueChange={onStatusFilterChange}
            options={statusOptions}
            size="sm"
            testID="schedules-status-filter"
          />
          <Button
            variant="outline"
            size="sm"
            leftIcon={Plus}
            onPress={onCreatePlan}
            testID="schedules-new"
          >
            {t("scheduleWorkbench.actions.newPlan")}
          </Button>
        </View>
        {showHostFilter ? (
          <HostFilter
            hosts={[...hosts]}
            selectedHost={selectedHost}
            onSelectHost={onSelectHost}
            triggerTestID="schedules-host-filter-trigger"
          />
        ) : null}
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {hostErrors.length > 0 ? (
          <View style={styles.errorsBanner} testID="schedules-host-errors">
            {hostErrors.map((error) => (
              <Text key={error.serverId} style={styles.errorsBannerText}>
                {t("scheduleWorkbench.planList.hostLoadError", { host: error.serverName })}
              </Text>
            ))}
          </View>
        ) : null}

        {unsupportedHosts.length > 0 ? (
          <Alert
            variant="info"
            size="sm"
            title={t("scheduleWorkbench.capability.legacyBannerTitle")}
            description={unsupportedNotice}
            testID="schedules-unsupported-hosts-alert"
          />
        ) : null}

        <PlanListContent
          rows={rows}
          selectedPlanKey={selectedPlanKey}
          statusFilter={statusFilter}
          singleHost={singleHost}
          onSelectPlan={onSelectPlan}
          onCreatePlan={onCreatePlan}
        />

        {heartbeats.length > 0 ? (
          <View style={styles.heartbeatsSection} testID="schedule-workbench-heartbeats">
            <Text style={styles.sectionLabel}>
              {t("scheduleWorkbench.planList.heartbeatsTitle")}
            </Text>
            <View style={styles.listStack}>
              {heartbeats.map((row) => (
                <HeartbeatRow
                  key={`${row.schedule.serverId}:${row.schedule.id}`}
                  row={row}
                  singleHost={singleHost}
                  onEdit={onEditHeartbeat}
                />
              ))}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

function PlanListContent({
  rows,
  selectedPlanKey,
  statusFilter,
  singleHost,
  onSelectPlan,
  onCreatePlan,
}: {
  rows: readonly ResolvedWorkbenchPlanRow[];
  selectedPlanKey: string | null;
  statusFilter: ScheduleBucket;
  singleHost: boolean;
  onSelectPlan: (entry: ScheduleWorkbenchPlanEntry) => void;
  onCreatePlan: () => void;
}): ReactElement {
  const { t } = useTranslation();

  if (rows.length > 0) {
    return (
      <View style={styles.listStack}>
        {rows.map((row) => {
          const key = scheduleCompositeKey(row.entry.serverId, row.entry.plan.id);
          return (
            <PlanListRow
              key={key}
              row={row}
              selected={selectedPlanKey === key}
              singleHost={singleHost}
              onSelect={onSelectPlan}
            />
          );
        })}
      </View>
    );
  }

  if (statusFilter === "ended") {
    return (
      <View style={styles.emptyWrap} testID="schedules-ended-empty">
        <ThemedCalendarClock size={22} uniProps={mutedIconProps} />
        <Text style={styles.emptyTitle}>{t("scheduleWorkbench.planList.endedEmptyTitle")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.emptyWrap} testID="schedules-empty">
      <ThemedCalendarClock size={22} uniProps={mutedIconProps} />
      <Text style={styles.emptyTitle}>{t("scheduleWorkbench.planList.emptyTitle")}</Text>
      <Text style={styles.emptyDescription}>
        {t("scheduleWorkbench.planList.emptyDescription")}
      </Text>
      <ExternalLink
        href="https://paseo.sh/docs/schedules"
        label={t("scheduleWorkbench.planList.seeDocs")}
      />
      <Button
        variant="outline"
        size="sm"
        leftIcon={Plus}
        onPress={onCreatePlan}
        testID="schedules-empty-new"
      >
        {t("scheduleWorkbench.actions.newPlan")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
  },
  controls: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
    gap: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    flexGrow: 1,
    padding: theme.spacing[2],
    gap: theme.spacing[2],
  },
  listStack: {
    gap: theme.spacing[1],
  },
  rowEnvelope: {
    position: "relative",
  },
  planRow: {
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[1],
    minHeight: 68,
  },
  planRowHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  planRowSelected: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  planRowPressed: {
    backgroundColor: theme.colors.surface2,
  },
  planTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  planTitleWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  planTitle: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  planMeta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  planBottomRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  planTarget: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  planTiming: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
  providerIcon: {
    color: theme.colors.foregroundMuted,
  },
  errorsBanner: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
    gap: theme.spacing[1],
  },
  errorsBannerText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  emptyWrap: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    gap: theme.spacing[3],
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
  heartbeatsSection: {
    marginTop: theme.spacing[3],
    paddingTop: theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    gap: theme.spacing[2],
  },
  sectionLabel: {
    paddingHorizontal: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
}));

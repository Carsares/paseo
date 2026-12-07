import type {
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { router, useGlobalSearchParams, usePathname } from "expo-router";
import { CalendarClock, Check, ChevronDown, ChevronRight } from "lucide-react-native";
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { bySizing, iconSizeFor } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useAppVisible } from "@/hooks/use-app-visible";
import {
  useScheduleWorkbenchPlans,
  type ScheduleWorkbenchPlanEntry,
} from "@/hooks/use-schedule-workbench";
import { useHosts } from "@/runtime/host-runtime";
import {
  emitWorkbenchRunExplicitOpen,
  isScheduleWorkbenchRunUnread,
  useScheduleWorkbenchRunReadStateSupportMap,
} from "@/schedules/schedule-workbench-read-state";
import {
  buildScheduleWorkbenchRouteHref,
  parseScheduleWorkbenchRouteParams,
  type ScheduleWorkbenchRouteParams,
} from "@/schedules/schedule-workbench-route";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { density, densityIconBox } from "@/styles/density";
import { buildSchedulesRoute } from "@/utils/host-routes";
import { resolveScheduleTitle } from "@/utils/schedule-format";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";

const MAX_RECENT_TERMINAL_RUNS = 3;
const SELECTED_STATE = { selected: true } as const;
const EXPANDED_STATE = { expanded: true } as const;
const COLLAPSED_STATE = { expanded: false } as const;

export interface SidebarScheduleRunNavigationTarget {
  kind: "run";
  serverId: string;
  scheduleId: string;
  runId: string;
}

export interface SidebarScheduleTreeProps {
  onBeforeNavigate?: () => void;
  /** Placed beside the top Schedules header row when Schedules is the first nav item on mobile. */
  headerTrailing?: ReactNode;
}

export function buildSidebarSchedulePlanKey(serverId: string, scheduleId: string): string {
  return `${encodeURIComponent(serverId)}:${encodeURIComponent(scheduleId)}`;
}

export function buildSidebarScheduleRunKey(
  serverId: string,
  scheduleId: string,
  runId: string,
): string {
  return `${encodeURIComponent(serverId)}:${encodeURIComponent(scheduleId)}:${encodeURIComponent(runId)}`;
}

/**
 * Only independent `new-agent` workspace plans belong in the sidebar schedule tree.
 * Agent heartbeats (`target.type === "agent"`) stay out of this tree.
 */
export function selectSidebarSchedulePlans(
  entries: readonly ScheduleWorkbenchPlanEntry[],
): ScheduleWorkbenchPlanEntry[] {
  return entries.filter((entry) => entry.plan.target.type === "new-agent");
}

function compareWorkbenchRunsDesc(left: ScheduleWorkbenchRun, right: ScheduleWorkbenchRun): number {
  if (left.startedAt !== right.startedAt) {
    return left.startedAt < right.startedAt ? 1 : -1;
  }
  if (left.runId === right.runId) {
    return 0;
  }
  return left.runId < right.runId ? 1 : -1;
}

function hasValidRunId(run: ScheduleWorkbenchRun): boolean {
  return run.runId.trim().length > 0;
}

/**
 * Selects sidebar run rows under a plan: running runs first, then up to 3 most recent
 * terminal runs. All run rows navigate into `/schedules?serverId&scheduleId&runId`, so
 * active, archived, reuse-session, and workspace-less runs all have a deterministic target.
 */
export function selectSidebarPlanRuns(
  runs: readonly ScheduleWorkbenchRun[],
): ScheduleWorkbenchRun[] {
  const valid = runs.filter(hasValidRunId).sort(compareWorkbenchRunsDesc);
  const running = valid.filter((run) => run.status === "running");
  const recentTerminal = valid
    .filter((run) => run.status !== "running")
    .slice(0, MAX_RECENT_TERMINAL_RUNS);
  return [...running, ...recentTerminal];
}

export function resolveSidebarScheduleRunNavigation(input: {
  serverId: string;
  scheduleId: string;
  run: ScheduleWorkbenchRun;
}): SidebarScheduleRunNavigationTarget | null {
  const runId = input.run.runId.trim();
  if (!runId) {
    return null;
  }
  return {
    kind: "run",
    serverId: input.serverId,
    scheduleId: input.scheduleId,
    runId,
  };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatSidebarRunTimestamp(iso: string, fallback: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return fallback;
  }
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  return `${month}-${day} ${hours}:${minutes}`;
}

type PlanStatusTone = "running" | "danger" | "succeeded" | "muted";

function resolvePlanStatusTone(plan: ScheduleWorkbenchPlan): PlanStatusTone {
  if (plan.recentRuns.some((run) => run.status === "running")) {
    return "running";
  }
  if (plan.status === "paused" || plan.status === "completed") {
    return "muted";
  }
  const latestRun = plan.recentRuns[0];
  if (latestRun?.status === "failed") {
    return "danger";
  }
  if (latestRun?.status === "succeeded") {
    return "succeeded";
  }
  return "muted";
}

function resolveRunStatusTone(run: ScheduleWorkbenchRun): Exclude<PlanStatusTone, "muted"> {
  if (run.status === "running") {
    return "running";
  }
  if (run.status === "failed") {
    return "danger";
  }
  return "succeeded";
}

function getStatusDotStyle(tone: Exclude<PlanStatusTone, "succeeded">) {
  switch (tone) {
    case "running":
      return styles.dotRunning;
    case "danger":
      return styles.dotDanger;
    case "muted":
      return styles.dotMuted;
  }
}

function SidebarScheduleStatusIndicator({
  tone,
  testID,
}: {
  tone: PlanStatusTone;
  testID?: string;
}) {
  if (tone === "succeeded") {
    return (
      <View style={styles.statusSlot} testID={testID}>
        <DensityIcon icon={Check} size="xs" color="statusSuccess" />
      </View>
    );
  }
  return (
    <View style={styles.statusSlot} testID={testID}>
      <View style={[styles.statusDot, getStatusDotStyle(tone)]} />
    </View>
  );
}

export const SidebarScheduleTree = memo(function SidebarScheduleTree({
  onBeforeNavigate,
  headerTrailing,
}: SidebarScheduleTreeProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const rawSearchParams = useGlobalSearchParams<{
    serverId?: string | string[];
    scheduleId?: string | string[];
    runId?: string | string[];
    view?: string | string[];
  }>();
  const hosts = useHosts();
  const isSidebarActive = useRetainedPanelActive();
  const isAppVisible = useAppVisible();

  const [sectionExpanded, setSectionExpanded] = useState(true);
  const [expandedPlanKeys, setExpandedPlanKeys] = useState<ReadonlySet<string>>(() => new Set());

  const { plans: rawPlans } = useScheduleWorkbenchPlans({
    enabled: isSidebarActive,
    poll: isSidebarActive && isAppVisible && sectionExpanded,
  });

  const plans = useMemo(() => selectSidebarSchedulePlans(rawPlans), [rawPlans]);

  const planServerIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of plans) {
      ids.add(entry.serverId);
    }
    return [...ids];
  }, [plans]);

  const runReadStateSupportByServerId = useScheduleWorkbenchRunReadStateSupportMap(planServerIds);

  const showHostName = useMemo(() => {
    if (hosts.length > 1) {
      return true;
    }
    const distinctHosts = new Set<string>();
    for (const entry of plans) {
      distinctHosts.add(entry.serverId);
      if (distinctHosts.size > 1) {
        return true;
      }
    }
    return false;
  }, [hosts.length, plans]);

  const isSchedulesActive = pathname.includes("/schedules");
  const activeScheduleRoute = useMemo(
    () => (isSchedulesActive ? parseScheduleWorkbenchRouteParams(rawSearchParams) : null),
    [isSchedulesActive, rawSearchParams],
  );
  const schedulesLabel = t(builtinSidebarNavLabelKey("schedules"));

  const handleOpenSchedules = useCallback(() => {
    onBeforeNavigate?.();
    if (isSchedulesActive) {
      router.replace(buildSchedulesRoute());
      return;
    }
    router.push(buildSchedulesRoute());
  }, [isSchedulesActive, onBeforeNavigate]);

  const handleToggleSection = useCallback(() => {
    setSectionExpanded((prev) => !prev);
  }, []);

  const handleTogglePlan = useCallback((planKey: string) => {
    setExpandedPlanKeys((prev) => {
      const next = new Set(prev);
      if (next.has(planKey)) {
        next.delete(planKey);
      } else {
        next.add(planKey);
      }
      return next;
    });
  }, []);

  // Legacy hosts without workbench support and hosts with zero plans keep the original flat entry.
  if (plans.length === 0) {
    const legacyRow = (
      <SidebarHeaderRow
        icon={CalendarClock}
        label={schedulesLabel}
        onPress={handleOpenSchedules}
        isActive={isSchedulesActive}
        testID="sidebar-schedules"
        variant="compact"
      />
    );
    if (!headerTrailing) {
      return legacyRow;
    }
    return (
      <View style={styles.firstRowWithTrailing}>
        <View style={styles.firstRowHeaderSlot}>{legacyRow}</View>
        {headerTrailing}
      </View>
    );
  }

  return (
    <View style={styles.sectionContainer} testID="sidebar-schedules-section">
      <SidebarSchedulesSectionHeader
        label={schedulesLabel}
        isActive={isSchedulesActive}
        expanded={sectionExpanded}
        onOpenSchedules={handleOpenSchedules}
        onToggleSection={handleToggleSection}
        headerTrailing={headerTrailing}
      />
      {sectionExpanded ? (
        <View style={styles.planList} testID="sidebar-schedules-plan-list">
          {plans.map((entry) => {
            const planKey = buildSidebarSchedulePlanKey(entry.serverId, entry.plan.id);
            return (
              <SidebarSchedulePlanItem
                key={planKey}
                planKey={planKey}
                entry={entry}
                expanded={expandedPlanKeys.has(planKey)}
                showHostName={showHostName}
                supportsRunReadState={runReadStateSupportByServerId.get(entry.serverId) === true}
                isSchedulesActive={isSchedulesActive}
                activeScheduleRoute={activeScheduleRoute}
                onTogglePlan={handleTogglePlan}
                onBeforeNavigate={onBeforeNavigate}
              />
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

interface SidebarSchedulesSectionHeaderProps {
  label: string;
  isActive: boolean;
  expanded: boolean;
  onOpenSchedules: () => void;
  onToggleSection: () => void;
  headerTrailing?: ReactNode;
}

const SidebarSchedulesSectionHeader = memo(function SidebarSchedulesSectionHeader({
  label,
  isActive,
  expanded,
  onOpenSchedules,
  onToggleSection,
  headerTrailing,
}: SidebarSchedulesSectionHeaderProps) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const [isPressed, setIsPressed] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePressIn = useCallback(() => setIsPressed(true), []);
  const handlePressOut = useCallback(() => setIsPressed(false), []);

  const isHighlighted = isHovered || isActive;
  const toggleLabel = t(
    expanded
      ? "scheduleWorkbench.sidebar.collapseSection"
      : "scheduleWorkbench.sidebar.expandSection",
  );

  const row = (
    <View style={styles.headerContainer}>
      <View
        style={[
          styles.headerRow,
          isHighlighted && styles.rowHighlighted,
          isPressed && styles.rowPressed,
        ]}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <PressHighlight
          onPress={onOpenSchedules}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          testID="sidebar-schedules"
          nativeID="sidebar-schedules"
          accessible
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={isActive ? SELECTED_STATE : undefined}
          aria-selected={isActive}
          style={styles.headerMainButton}
        >
          <DensityIcon
            icon={CalendarClock}
            size="sm"
            color={isHighlighted ? "foreground" : "foregroundMuted"}
          />
          <Text
            style={[styles.headerLabel, isHighlighted && styles.labelHighlighted]}
            numberOfLines={1}
          >
            {label}
          </Text>
        </PressHighlight>
        <PressHighlight
          onPress={onToggleSection}
          testID="sidebar-schedules-section-toggle"
          accessible
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          accessibilityState={expanded ? EXPANDED_STATE : COLLAPSED_STATE}
          style={styles.chevronButton}
          highlightStyle={styles.chevronButtonPressed}
        >
          <DensityIcon
            icon={expanded ? ChevronDown : ChevronRight}
            size="xs"
            color={isHighlighted ? "foreground" : "foregroundMuted"}
          />
        </PressHighlight>
      </View>
    </View>
  );

  if (!headerTrailing) {
    return row;
  }

  return (
    <View style={styles.firstRowWithTrailing}>
      <View style={styles.firstRowHeaderSlot}>{row}</View>
      {headerTrailing}
    </View>
  );
});

interface SidebarSchedulePlanItemProps {
  planKey: string;
  entry: ScheduleWorkbenchPlanEntry;
  expanded: boolean;
  showHostName: boolean;
  supportsRunReadState: boolean;
  isSchedulesActive: boolean;
  activeScheduleRoute: ScheduleWorkbenchRouteParams | null;
  onTogglePlan: (planKey: string) => void;
  onBeforeNavigate?: () => void;
}

const SidebarSchedulePlanItem = memo(function SidebarSchedulePlanItem({
  planKey,
  entry,
  expanded,
  showHostName,
  supportsRunReadState,
  isSchedulesActive,
  activeScheduleRoute,
  onTogglePlan,
  onBeforeNavigate,
}: SidebarSchedulePlanItemProps) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const [isPressed, setIsPressed] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePressIn = useCallback(() => setIsPressed(true), []);
  const handlePressOut = useCallback(() => setIsPressed(false), []);

  const { serverId, serverName, plan } = entry;
  const planTitle = resolveScheduleTitle(plan);
  const hostLabel = serverName.trim() || serverId;
  const isMutedPlan = plan.status === "paused" || plan.status === "completed";
  const statusTone = resolvePlanStatusTone(plan);
  const visibleRuns = useMemo(() => selectSidebarPlanRuns(plan.recentRuns), [plan.recentRuns]);

  const handleToggle = useCallback(() => {
    onTogglePlan(planKey);
  }, [onTogglePlan, planKey]);

  const handleOpenPlan = useCallback(() => {
    onBeforeNavigate?.();
    const href = buildScheduleWorkbenchRouteHref({
      serverId,
      scheduleId: plan.id,
    });
    if (isSchedulesActive) {
      router.replace(href);
      return;
    }
    router.push(href);
  }, [isSchedulesActive, onBeforeNavigate, plan.id, serverId]);

  const toggleLabel = t(
    expanded ? "scheduleWorkbench.sidebar.collapsePlan" : "scheduleWorkbench.sidebar.expandPlan",
    { name: planTitle },
  );
  const planAccessibilityLabel = showHostName ? `${planTitle} · ${hostLabel}` : planTitle;

  return (
    <View style={styles.planNode} testID={`sidebar-schedule-plan-node-${planKey}`}>
      <View
        style={[styles.planRow, isHovered && styles.rowHighlighted, isPressed && styles.rowPressed]}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <PressHighlight
          onPress={handleToggle}
          testID={`sidebar-schedule-plan-toggle-${planKey}`}
          accessible
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          accessibilityState={expanded ? EXPANDED_STATE : COLLAPSED_STATE}
          style={styles.planChevronButton}
          highlightStyle={styles.chevronButtonPressed}
        >
          <DensityIcon
            icon={expanded ? ChevronDown : ChevronRight}
            size="xs"
            color={isHovered ? "foreground" : "foregroundMuted"}
          />
        </PressHighlight>
        <PressHighlight
          onPress={handleOpenPlan}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          testID={`sidebar-schedule-plan-${planKey}`}
          accessible
          accessibilityRole="button"
          accessibilityLabel={planAccessibilityLabel}
          style={styles.planMainButton}
        >
          <View style={styles.planTitleRow}>
            <SidebarScheduleStatusIndicator
              tone={statusTone}
              testID={`sidebar-schedule-plan-status-${statusTone}-${planKey}`}
            />
            <Text
              style={[
                styles.planName,
                isMutedPlan && styles.planNameMuted,
                isHovered && styles.labelHighlighted,
              ]}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {planTitle}
            </Text>
          </View>
          {showHostName ? (
            <Text style={styles.planHostLabel} numberOfLines={1} ellipsizeMode="tail">
              {hostLabel}
            </Text>
          ) : null}
        </PressHighlight>
      </View>
      {expanded ? (
        <View style={styles.planChildren} testID={`sidebar-schedule-plan-runs-${planKey}`}>
          {visibleRuns.map((run) => {
            const runKey = buildSidebarScheduleRunKey(serverId, plan.id, run.runId);
            const isSelected = Boolean(
              activeScheduleRoute &&
              activeScheduleRoute.serverId === serverId &&
              activeScheduleRoute.scheduleId === plan.id &&
              activeScheduleRoute.runId === run.runId,
            );
            return (
              <SidebarScheduleRunRow
                key={runKey}
                runKey={runKey}
                serverId={serverId}
                scheduleId={plan.id}
                run={run}
                supportsRunReadState={supportsRunReadState}
                isSelected={isSelected}
                isSchedulesActive={isSchedulesActive}
                onBeforeNavigate={onBeforeNavigate}
              />
            );
          })}
          <SidebarScheduleAllRunsRow planKey={planKey} onPress={handleOpenPlan} />
        </View>
      ) : null}
    </View>
  );
});

interface SidebarScheduleRunRowProps {
  runKey: string;
  serverId: string;
  scheduleId: string;
  run: ScheduleWorkbenchRun;
  supportsRunReadState: boolean;
  isSelected: boolean;
  isSchedulesActive: boolean;
  onBeforeNavigate?: () => void;
}

const SidebarScheduleRunRow = memo(function SidebarScheduleRunRow({
  runKey,
  serverId,
  scheduleId,
  run,
  supportsRunReadState,
  isSelected,
  isSchedulesActive,
  onBeforeNavigate,
}: SidebarScheduleRunRowProps) {
  const { t } = useTranslation();
  const timestamp = formatSidebarRunTimestamp(run.startedAt, run.runId);
  const tone = resolveRunStatusTone(run);
  const isUnread = isScheduleWorkbenchRunUnread(run, supportsRunReadState);
  const unreadLabel = t("scheduleWorkbench.sidebar.unread", { defaultValue: "Unread" });

  let stateTag: string | null = null;
  if (run.status === "running") {
    stateTag = t("scheduleWorkbench.sidebar.running");
  } else if (run.workspace.state === "archived") {
    stateTag = t("scheduleWorkbench.sidebar.archived");
  }

  const handlePress = useCallback(() => {
    const target = resolveSidebarScheduleRunNavigation({ serverId, scheduleId, run });
    if (!target) {
      return;
    }
    emitWorkbenchRunExplicitOpen({
      serverId: target.serverId,
      scheduleId: target.scheduleId,
      runId: target.runId,
    });
    onBeforeNavigate?.();
    const href = buildScheduleWorkbenchRouteHref({
      serverId: target.serverId,
      scheduleId: target.scheduleId,
      runId: target.runId,
    });
    if (isSchedulesActive) {
      router.replace(href);
      return;
    }
    router.push(href);
  }, [isSchedulesActive, onBeforeNavigate, run, scheduleId, serverId]);

  const rowStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.childRow,
      isSelected && styles.childRowSelected,
      hovered && !pressed && !isSelected && styles.rowHighlighted,
    ],
    [isSelected],
  );

  const accessibilityLabel = [timestamp, stateTag, isUnread ? unreadLabel : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <PressHighlight
      onPress={handlePress}
      testID={`sidebar-schedule-run-${runKey}`}
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={isSelected ? SELECTED_STATE : undefined}
      aria-selected={isSelected}
      style={rowStyle}
      highlightStyle={styles.rowPressed}
    >
      <SidebarScheduleStatusIndicator
        tone={tone}
        testID={`sidebar-schedule-status-${run.status}-${runKey}`}
      />
      <Text
        style={[styles.childLabel, isSelected && styles.labelHighlighted]}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {timestamp}
      </Text>
      {stateTag ? (
        <Text
          style={run.status === "running" ? styles.runStateRunning : styles.runStateArchived}
          numberOfLines={1}
        >
          {stateTag}
        </Text>
      ) : null}
      {isUnread ? (
        <View
          style={styles.unreadIndicator}
          role="status"
          accessibilityLabel={unreadLabel}
          testID={`sidebar-schedule-unread-run-${runKey}`}
        >
          <View style={styles.unreadDot} />
        </View>
      ) : null}
    </PressHighlight>
  );
});

interface SidebarScheduleAllRunsRowProps {
  planKey: string;
  onPress: () => void;
}

const SidebarScheduleAllRunsRow = memo(function SidebarScheduleAllRunsRow({
  planKey,
  onPress,
}: SidebarScheduleAllRunsRowProps) {
  const { t } = useTranslation();
  const label = t("scheduleWorkbench.sidebar.allRuns");

  const rowStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.childRow,
      hovered && !pressed && styles.rowHighlighted,
    ],
    [],
  );

  return (
    <PressHighlight
      onPress={onPress}
      testID={`sidebar-schedule-all-runs-${planKey}`}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      style={rowStyle}
      highlightStyle={styles.rowPressed}
    >
      <Text style={styles.allRunsLabel} numberOfLines={1}>
        {label}
      </Text>
      <DensityIcon icon={ChevronRight} size="xs" color="foregroundExtraMuted" />
    </PressHighlight>
  );
});

const styles = StyleSheet.create((theme) => ({
  sectionContainer: {
    flexDirection: "column",
    userSelect: "none",
  },
  firstRowWithTrailing: {
    flexDirection: "row",
    alignItems: "center",
  },
  firstRowHeaderSlot: {
    flex: 1,
    minWidth: 0,
  },
  headerContainer: {
    paddingHorizontal: theme.spacing[2],
    justifyContent: "center",
    userSelect: "none",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: density.tightRowHeight,
    borderRadius: theme.borderRadius.lg,
  },
  headerMainButton: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: density.tightRowHeight,
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[1],
  },
  headerLabel: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  labelHighlighted: {
    color: theme.colors.foreground,
  },
  chevronButton: {
    width: density.tightRowHeight,
    height: density.tightRowHeight,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
    flexShrink: 0,
  },
  chevronButtonPressed: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  rowHighlighted: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  rowPressed: {
    backgroundColor: theme.colors.surface2,
  },
  planList: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[0.5],
    gap: theme.spacing[0.5],
  },
  planNode: {
    gap: theme.spacing[0.5],
  },
  planRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: density.tightRowHeight,
    borderRadius: theme.borderRadius.lg,
    paddingLeft: theme.spacing[1],
  },
  planChevronButton: {
    width: density.tightRowHeight,
    height: density.tightRowHeight,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
    flexShrink: 0,
  },
  planMainButton: {
    flex: 1,
    minWidth: 0,
    minHeight: density.tightRowHeight,
    justifyContent: "center",
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[0.5],
    paddingRight: theme.spacing[2],
  },
  planTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  planName: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
  },
  planNameMuted: {
    color: theme.colors.foregroundMuted,
  },
  planHostLabel: {
    marginLeft: bySizing({
      touch: iconSizeFor("xs").touch + theme.spacing[1.5],
      pointer: iconSizeFor("xs").pointer + theme.spacing[1.5],
    }),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
  },
  planChildren: {
    marginLeft: theme.spacing[4],
    paddingLeft: theme.spacing[2],
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.borderAccent,
    gap: theme.spacing[0.5],
  },
  childRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: density.tightRowHeight,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  childRowSelected: {
    backgroundColor: theme.colors.surface2,
  },
  childLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  allRunsLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
  },
  runStateRunning: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusDotRunning,
    flexShrink: 0,
  },
  runStateArchived: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
    flexShrink: 0,
  },
  statusSlot: {
    width: densityIconBox("xs"),
    height: densityIconBox("xs"),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  statusDot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    flexShrink: 0,
  },
  dotRunning: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  dotDanger: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  dotMuted: {
    backgroundColor: theme.colors.foregroundExtraMuted,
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
}));

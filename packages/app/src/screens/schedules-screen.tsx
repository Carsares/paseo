import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type {
  ScheduleCadence,
  ScheduleSummary,
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { NavigationContext, useIsFocused } from "expo-router/react-navigation";
import equal from "fast-deep-equal";
import { CalendarClock, PanelRight, Pause, Play, Plus, RotateCw } from "lucide-react-native";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { BackHeader } from "@/components/headers/back-header";
import { HeaderIconBadge } from "@/components/headers/header-icon-badge";
import { MenuHeader } from "@/components/headers/menu-header";
import { ScreenHeader } from "@/components/headers/screen-header";
import { ScreenTitle } from "@/components/headers/screen-title";
import { HostFilter } from "@/components/hosts/host-filter";
import { ALL_HOSTS_OPTION_ID } from "@/components/hosts/host-picker";
import { ScheduleArchivedSessionView } from "@/components/schedules/schedule-archived-session-view";
import { ScheduleConfigPanel } from "@/components/schedules/schedule-config-panel";
import { ScheduleFormSheet } from "@/components/schedules/schedule-form-sheet";
import {
  SchedulePlanList,
  type ResolvedHeartbeatRow,
  type ResolvedWorkbenchPlanRow,
} from "@/components/schedules/schedule-plan-list";
import { ScheduleRunReader } from "@/components/schedules/schedule-run-reader";
import { SchedulesTable, type ScheduleRowView } from "@/components/schedules/schedules-table";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { useAggregatedAgents } from "@/hooks/use-aggregated-agents";
import {
  mergeProviderPreferences,
  useFormPreferences,
  type FormPreferences,
} from "@/hooks/use-form-preferences";
import { useProjects } from "@/hooks/use-projects";
import {
  useScheduleWorkbenchMutations,
  useScheduleWorkbenchPlans,
  useScheduleWorkbenchRuns,
  type ScheduleWorkbenchPlanEntry,
  type UseScheduleWorkbenchMutationsResult,
  type UseScheduleWorkbenchRunsResult,
} from "@/hooks/use-schedule-workbench";
import {
  useSchedules,
  type AggregateLoadState,
  type AggregatedSchedule,
  type ScheduleHostError,
} from "@/hooks/use-schedules";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import {
  resolveSchedule,
  type ScheduleBucket,
  type ScheduleDerivedState,
  type ScheduleTargetAgent,
} from "@/schedules/schedule-derivation";
import type {
  ScheduleFormHost,
  ScheduleFormModel,
  ScheduleFormSnapshot,
  ScheduleFormState,
} from "@/schedules/schedule-form-model";
import {
  buildProjectNameByCwd,
  buildScheduleProjectTargets,
} from "@/schedules/schedule-project-targets";
import {
  extractScheduleRpcErrorMessage,
  scheduleCompositeKey,
} from "@/schedules/schedule-workbench-queries";
import {
  buildScheduleWorkbenchRouteSignature,
  findPlanInHostScope,
  reconcileSelectedRunId,
  type SchedulePlanSelection,
  type ScheduleWorkbenchRouteParams,
} from "@/schedules/schedule-workbench-route";
import { useScheduleFormModel } from "@/schedules/use-schedule-form-model";
import { useScheduleFormProviderSnapshot } from "@/schedules/use-schedule-form-provider-snapshot";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { getDeviceTimeZone } from "@/utils/device-timezone";
import { resolveScheduleTitle } from "@/utils/schedule-format";
import { resolveSchedulesScreenBodyState } from "./schedules-screen-state";

const ThemedCalendarClock = withUnistyles(CalendarClock);
const mutedIconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const EMPTY_SCHEDULES: AggregatedSchedule[] = [];
const EMPTY_ROUTE_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: null,
  scheduleId: null,
  runId: null,
  view: null,
};

type LegacyFormState =
  | { mode: "closed" }
  | { mode: "create" }
  | { mode: "edit"; serverId: string; schedule: ScheduleSummary };

type CompactView = "list" | "detail" | "config" | "archive";

export interface SchedulesScreenProps {
  routeParams?: ScheduleWorkbenchRouteParams;
}

function parseMaxRuns(raw: string): number | null {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function requireCronCadence(
  cadence: Extract<ScheduleCadence, { type: "cron" }> | undefined,
): Extract<ScheduleCadence, { type: "cron" }> {
  if (!cadence) {
    throw new Error("Choose a cron cadence before creating this schedule");
  }
  return cadence;
}

function selectScheduleHosts(
  hosts: readonly { serverId: string; label: string }[],
): (state: ReturnType<typeof useSessionStore.getState>) => ScheduleFormHost[] {
  return (state) =>
    hosts.map((host) => ({
      serverId: host.serverId,
      label: host.label,
      supportsWorkspaceMultiplicity:
        state.sessions[host.serverId]?.serverInfo?.features?.workspaceMultiplicity === true,
    }));
}

function updateSelectionPreferences(input: {
  preferences: FormPreferences;
  provider: AgentProvider;
  model: string;
  mode: string;
  thinkingOptionId: string;
  isolation: "local" | "worktree";
}): FormPreferences {
  const model = input.model.trim();
  const mode = input.mode.trim();
  const thinkingOptionId = input.thinkingOptionId.trim();
  return {
    ...mergeProviderPreferences({
      preferences: input.preferences,
      provider: input.provider,
      updates: {
        model: model || undefined,
        mode: mode || undefined,
        ...(model && thinkingOptionId ? { thinkingByModel: { [model]: thinkingOptionId } } : {}),
      },
    }),
    isolation: input.isolation,
  };
}

function planStatusVariant(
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

function resolveInitialCompactView(routeParams: ScheduleWorkbenchRouteParams): CompactView {
  if (routeParams.view === "archive" && routeParams.runId) {
    return "archive";
  }
  if (routeParams.serverId && routeParams.scheduleId) {
    return "detail";
  }
  return "list";
}

function resolveFormHostKey(input: {
  isCreateMode: boolean;
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  formRevision: number;
}): string {
  if (input.isCreateMode) {
    return `create:${input.formRevision}`;
  }
  if (input.activePlanEntry) {
    return `edit:${input.activePlanEntry.serverId}:${input.activePlanEntry.plan.id}:${input.formRevision}`;
  }
  return `empty:${input.formRevision}`;
}

function resolveFormServerId(input: {
  isCreateMode: boolean;
  selectedHost: string;
  supportedFormHosts: readonly ScheduleFormHost[];
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
}): string | null {
  if (!input.isCreateMode) {
    return input.activePlanEntry?.serverId ?? null;
  }
  if (input.selectedHost !== ALL_HOSTS_OPTION_ID) {
    return input.selectedHost;
  }
  return input.supportedFormHosts[0]?.serverId ?? null;
}

function useUnsavedLeaveGuard(input: {
  isDirtyRef: MutableRefObject<boolean>;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
}): void {
  const { isDirtyRef, title, message, confirmLabel, cancelLabel } = input;
  const navigation = useContext(NavigationContext);

  useEffect(() => {
    if (!isWeb || typeof window === "undefined") {
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) {
        return;
      }
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [isDirtyRef]);

  useEffect(() => {
    if (!navigation || typeof navigation.addListener !== "function") {
      return;
    }
    return navigation.addListener("beforeRemove", (event) => {
      if (!isDirtyRef.current) {
        return;
      }
      event.preventDefault();
      void (async () => {
        const confirmed = await confirmDialog({
          title,
          message,
          confirmLabel,
          cancelLabel,
          destructive: true,
        });
        if (confirmed) {
          isDirtyRef.current = false;
          navigation.dispatch(event.data.action);
        }
      })();
    });
  }, [cancelLabel, confirmLabel, isDirtyRef, message, navigation, title]);
}

interface WorkbenchFormController {
  model: ScheduleFormModel;
  state: ScheduleFormState;
  providerSnapshot: ReturnType<typeof useScheduleFormProviderSnapshot>;
  isSubmitting: boolean;
  onSubmit: () => void;
}

async function submitScheduleWorkbenchForm(input: {
  mode: "create" | "edit";
  plan: ScheduleWorkbenchPlan | null;
  targetServerId: string;
  state: ScheduleFormState;
  mutations: UseScheduleWorkbenchMutationsResult;
  updatePreferences: (updater: (current: FormPreferences) => FormPreferences) => Promise<unknown>;
}): Promise<
  | { kind: "updated"; serverId: string; plan: ScheduleWorkbenchPlan }
  | { kind: "created"; serverId: string; schedule: ScheduleSummary }
  | null
> {
  const provider = input.state.selectedProvider;
  const cwd = input.state.workingDir.trim();
  if (!provider || !cwd) {
    return null;
  }

  await input.updatePreferences((current) =>
    updateSelectionPreferences({
      preferences: current,
      provider,
      model: input.state.selectedModel,
      mode: input.state.selectedMode,
      thinkingOptionId: input.state.selectedThinkingOptionId,
      isolation: input.state.isolation,
    }),
  );

  const maxRuns = parseMaxRuns(input.state.maxRuns);
  const archiveOnFinish = input.state.submitArchiveOnFinish ?? input.state.archiveOnFinish;

  if (input.mode === "edit" && input.plan) {
    const result = await input.mutations.updatePlan({
      serverId: input.targetServerId,
      scheduleId: input.plan.id,
      name: input.state.name.trim() || null,
      prompt: input.state.prompt.trim(),
      ...(input.state.submitCadence ? { cadence: input.state.submitCadence } : {}),
      newAgentConfig: {
        provider,
        model: input.state.selectedModel || null,
        modeId: input.state.selectedMode || null,
        thinkingOptionId: input.state.selectedThinkingOptionId || null,
        cwd,
        archiveOnFinish,
        ...(input.state.submitIsolation !== undefined
          ? { isolation: input.state.submitIsolation }
          : {}),
      },
      maxRuns,
      expiresAt: input.state.submitExpiresAt,
    });
    return { kind: "updated", serverId: input.targetServerId, plan: result.plan };
  }

  const result = await input.mutations.createPlan({
    serverId: input.targetServerId,
    input: {
      prompt: input.state.prompt.trim(),
      name: input.state.name.trim() || undefined,
      cadence: requireCronCadence(input.state.submitCadence),
      target: {
        type: "new-agent",
        config: {
          provider,
          cwd,
          model: input.state.selectedModel || undefined,
          modeId: input.state.selectedMode || undefined,
          thinkingOptionId: input.state.selectedThinkingOptionId || undefined,
          archiveOnFinish,
          ...(input.state.submitIsolation !== undefined
            ? { isolation: input.state.submitIsolation }
            : {}),
          title: input.state.name.trim() || undefined,
        },
      },
      ...(maxRuns != null ? { maxRuns } : {}),
      ...(input.state.submitExpiresAt ? { expiresAt: input.state.submitExpiresAt } : {}),
    },
  });
  return { kind: "created", serverId: input.targetServerId, schedule: result.schedule };
}

/**
 * Owns `ScheduleFormModel` lifetime above the wide/compact layout and config
 * collapse toggle so drafts survive run switching, sidebar toggling, right-pane
 * collapsing, and viewport resizes without remounting.
 */
function ScheduleWorkbenchFormHost({
  mode,
  serverId,
  plan,
  hosts,
  projectTargets,
  preferences,
  updatePreferences,
  isDirtyRef,
  onCreated,
  onUpdated,
  renderLayout,
}: {
  mode: "create" | "edit";
  serverId: string | null;
  plan: ScheduleWorkbenchPlan | null;
  hosts: readonly ScheduleFormHost[];
  projectTargets: ReturnType<typeof buildScheduleProjectTargets>;
  preferences: FormPreferences;
  updatePreferences: (updater: (current: FormPreferences) => FormPreferences) => Promise<unknown>;
  isDirtyRef: MutableRefObject<boolean>;
  onCreated: (created: { serverId: string; schedule: ScheduleSummary }) => void;
  onUpdated: (updated: { serverId: string; plan: ScheduleWorkbenchPlan }) => void;
  renderLayout: (controller: WorkbenchFormController) => ReactElement;
}): ReactElement {
  const timezone = useMemo(getDeviceTimeZone, []);
  const mutations = useScheduleWorkbenchMutations();

  const snapshot = useMemo<ScheduleFormSnapshot>(() => {
    const schedule = plan
      ? { ...plan, serverId: serverId ?? undefined, serverName: undefined }
      : undefined;
    const defaultServerId =
      mode === "edit"
        ? serverId
        : (serverId ?? (hosts.length === 1 ? (hosts[0]?.serverId ?? null) : null));
    return {
      mode,
      schedule,
      hosts,
      defaults: {
        serverId: defaultServerId,
        projectTargets,
        preferences,
        timezone,
      },
    };
  }, [hosts, mode, plan, preferences, projectTargets, serverId, timezone]);

  const model = useScheduleFormModel(snapshot);
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const providerSnapshot = useScheduleFormProviderSnapshot(model, state);

  isDirtyRef.current = state.isDirty;

  useEffect(() => {
    return () => {
      isDirtyRef.current = false;
    };
  }, [isDirtyRef]);

  const isSubmitting = mutations.isCreatingPlan || mutations.isUpdatingPlan;

  const handleSubmit = useCallback(() => {
    if (!state.canSubmit || isSubmitting) {
      return;
    }
    const targetServerId = state.selectedServerId ?? serverId;
    if (!targetServerId) {
      return;
    }
    model.setSubmitError(null);
    void (async () => {
      try {
        const outcome = await submitScheduleWorkbenchForm({
          mode,
          plan,
          targetServerId,
          state,
          mutations,
          updatePreferences,
        });
        if (!outcome) {
          return;
        }
        model.markClean();
        if (outcome.kind === "created") {
          onCreated({ serverId: outcome.serverId, schedule: outcome.schedule });
        } else {
          onUpdated({ serverId: outcome.serverId, plan: outcome.plan });
        }
      } catch (error) {
        model.setSubmitError(extractScheduleRpcErrorMessage(error));
      }
    })();
  }, [
    isSubmitting,
    mode,
    model,
    mutations,
    onCreated,
    onUpdated,
    plan,
    serverId,
    state,
    updatePreferences,
  ]);

  return renderLayout({
    model,
    state,
    providerSnapshot,
    isSubmitting,
    onSubmit: handleSubmit,
  });
}

function WideWorkbenchHeader({
  activePlanEntry,
  activePlanTitle,
  activePlanState,
  activePlanHasRunning,
  canRunActivePlan,
  showRightConfig,
  mutations,
  onRunNow,
  onTogglePause,
  onToggleConfig,
}: {
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  activePlanTitle: string;
  activePlanState: ScheduleDerivedState;
  activePlanHasRunning: boolean;
  canRunActivePlan: boolean;
  showRightConfig: boolean;
  mutations: UseScheduleWorkbenchMutationsResult;
  onRunNow: () => void;
  onTogglePause: () => void;
  onToggleConfig: () => void;
}): ReactElement {
  const { t } = useTranslation();

  const badgeLabel = activePlanHasRunning
    ? t("scheduleWorkbench.status.running")
    : t(`scheduleWorkbench.status.${activePlanState}`);

  const left = useMemo(
    () => (
      <View style={styles.headerLeft}>
        <HeaderIconBadge>
          <ThemedCalendarClock size={16} uniProps={mutedIconProps} />
        </HeaderIconBadge>
        <ScreenTitle>{activePlanTitle}</ScreenTitle>
        {activePlanEntry ? (
          <StatusBadge
            label={badgeLabel}
            variant={planStatusVariant(activePlanState, activePlanHasRunning)}
          />
        ) : null}
      </View>
    ),
    [activePlanEntry, activePlanHasRunning, activePlanState, activePlanTitle, badgeLabel],
  );

  const right = useMemo(() => {
    if (!activePlanEntry) {
      return null;
    }
    const isPaused = activePlanEntry.plan.status === "paused";
    return (
      <View style={styles.headerActions}>
        <Button
          variant="default"
          size="sm"
          leftIcon={RotateCw}
          onPress={onRunNow}
          disabled={!canRunActivePlan || mutations.isStartingRun}
          loading={mutations.isStartingRun}
          testID="schedule-action-run-now"
        >
          {mutations.isStartingRun
            ? t("scheduleWorkbench.actions.runningNow")
            : t("scheduleWorkbench.actions.runNow")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          leftIcon={isPaused ? Play : Pause}
          onPress={onTogglePause}
          disabled={!canRunActivePlan || mutations.isPausingPlan || mutations.isResumingPlan}
          testID="schedule-action-toggle-pause"
        >
          {isPaused ? t("scheduleWorkbench.actions.resume") : t("scheduleWorkbench.actions.pause")}
        </Button>
        <Button
          variant={showRightConfig ? "secondary" : "outline"}
          size="sm"
          leftIcon={PanelRight}
          onPress={onToggleConfig}
          testID="schedule-action-toggle-config"
        >
          {showRightConfig
            ? t("scheduleWorkbench.actions.hideConfig")
            : t("scheduleWorkbench.actions.showConfig")}
        </Button>
      </View>
    );
  }, [
    activePlanEntry,
    canRunActivePlan,
    mutations.isPausingPlan,
    mutations.isResumingPlan,
    mutations.isStartingRun,
    onRunNow,
    onToggleConfig,
    onTogglePause,
    showRightConfig,
    t,
  ]);

  return <ScreenHeader left={left} right={right} />;
}

function WideCenterBody({
  activePlanEntry,
  activePlanResolved,
  archiveRun,
  activeRuns,
  runsQuery,
  selectedRunId,
  onSelectRun,
  onOpenArchive,
  onBackFromArchive,
  onOpenCreate,
}: {
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  activePlanResolved: ResolvedWorkbenchPlanRow | null;
  archiveRun: ScheduleWorkbenchRun | null;
  activeRuns: readonly ScheduleWorkbenchRun[];
  runsQuery: UseScheduleWorkbenchRunsResult;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onOpenArchive: (run: ScheduleWorkbenchRun) => void;
  onBackFromArchive: () => void;
  onOpenCreate: () => void;
}): ReactElement {
  const { t } = useTranslation();

  if (archiveRun && activePlanEntry) {
    return (
      <ScheduleArchivedSessionView
        serverId={activePlanEntry.serverId}
        run={archiveRun}
        showInlineBack
        onBack={onBackFromArchive}
      />
    );
  }

  if (activePlanEntry) {
    return (
      <ScheduleRunReader
        entry={activePlanEntry}
        targetLabel={activePlanResolved?.targetLabel ?? activePlanEntry.plan.target.config.cwd}
        runs={activeRuns}
        runsLoading={runsQuery.isLoading}
        runsErrorMessage={runsQuery.errorMessage}
        hasMoreRuns={runsQuery.hasNextPage}
        isLoadingMoreRuns={runsQuery.isFetchingNextPage}
        onLoadMoreRuns={runsQuery.fetchNextPage}
        onRetryRuns={runsQuery.refetch}
        selectedRunId={selectedRunId}
        onSelectRun={onSelectRun}
        onOpenArchive={onOpenArchive}
      />
    );
  }

  return (
    <View style={styles.centered} testID="schedule-workbench-no-selection">
      <ThemedCalendarClock size={24} uniProps={mutedIconProps} />
      <Text style={styles.message}>{t("scheduleWorkbench.planList.selectPlanPrompt")}</Text>
      <Button
        variant="outline"
        leftIcon={Plus}
        onPress={onOpenCreate}
        testID="schedule-workbench-empty-create"
      >
        {t("scheduleWorkbench.actions.newPlan")}
      </Button>
    </View>
  );
}

function CompactWorkbenchLayout({
  compactView,
  isCreateMode,
  activePlanEntry,
  activePlanTitle,
  activePlanResolved,
  canRunActivePlan,
  archiveRun,
  activeRuns,
  runsQuery,
  selectedRunId,
  compactDetailTab,
  mutations,
  planListElement,
  configElement,
  onBackFromConfig,
  onBackFromArchive,
  onBackToList,
  onOpenConfig,
  onRunNow,
  onTogglePause,
  onSelectRun,
  onOpenArchive,
  onCompactTabChange,
}: {
  compactView: CompactView;
  isCreateMode: boolean;
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  activePlanTitle: string;
  activePlanResolved: ResolvedWorkbenchPlanRow | null;
  canRunActivePlan: boolean;
  archiveRun: ScheduleWorkbenchRun | null;
  activeRuns: readonly ScheduleWorkbenchRun[];
  runsQuery: UseScheduleWorkbenchRunsResult;
  selectedRunId: string | null;
  compactDetailTab: "runs" | "output";
  mutations: UseScheduleWorkbenchMutationsResult;
  planListElement: ReactElement;
  configElement: ReactElement;
  onBackFromConfig: () => void;
  onBackFromArchive: () => void;
  onBackToList: () => void;
  onOpenConfig: () => void;
  onRunNow: () => void;
  onTogglePause: () => void;
  onSelectRun: (runId: string) => void;
  onOpenArchive: (run: ScheduleWorkbenchRun) => void;
  onCompactTabChange: (tab: "runs" | "output") => void;
}): ReactElement {
  const { t } = useTranslation();

  const configButton = useMemo(
    () => (
      <Button
        variant="outline"
        size="sm"
        onPress={onOpenConfig}
        testID="schedule-compact-open-config"
      >
        {t("scheduleWorkbench.actions.showConfig")}
      </Button>
    ),
    [onOpenConfig, t],
  );

  const overviewActions = useMemo(() => {
    if (!activePlanEntry) {
      return null;
    }
    const isPaused = activePlanEntry.plan.status === "paused";
    return (
      <>
        <Button
          variant="default"
          size="sm"
          leftIcon={RotateCw}
          onPress={onRunNow}
          disabled={!canRunActivePlan || mutations.isStartingRun}
          loading={mutations.isStartingRun}
          testID="schedule-action-run-now"
        >
          {mutations.isStartingRun
            ? t("scheduleWorkbench.actions.runningNow")
            : t("scheduleWorkbench.actions.runNow")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          leftIcon={isPaused ? Play : Pause}
          onPress={onTogglePause}
          disabled={!canRunActivePlan || mutations.isPausingPlan || mutations.isResumingPlan}
          testID="schedule-action-toggle-pause"
        >
          {isPaused ? t("scheduleWorkbench.actions.resume") : t("scheduleWorkbench.actions.pause")}
        </Button>
      </>
    );
  }, [
    activePlanEntry,
    canRunActivePlan,
    mutations.isPausingPlan,
    mutations.isResumingPlan,
    mutations.isStartingRun,
    onRunNow,
    onTogglePause,
    t,
  ]);

  if (compactView === "config") {
    const configTitle = isCreateMode
      ? t("scheduleWorkbench.config.createTitle")
      : t("scheduleWorkbench.config.editTitle");
    return (
      <View style={styles.container} testID="schedule-workbench-compact-config">
        <BackHeader title={configTitle} onBack={onBackFromConfig} />
        {configElement}
      </View>
    );
  }

  if (compactView === "archive" && activePlanEntry && archiveRun) {
    return (
      <View style={styles.container} testID="schedule-workbench-compact-archive">
        <BackHeader title={t("scheduleWorkbench.archive.title")} onBack={onBackFromArchive} />
        <ScheduleArchivedSessionView
          serverId={activePlanEntry.serverId}
          run={archiveRun}
          showInlineBack={false}
          onBack={onBackFromArchive}
        />
      </View>
    );
  }

  if (compactView === "detail" && activePlanEntry) {
    return (
      <View style={styles.container} testID="schedule-workbench-compact-detail">
        <BackHeader title={activePlanTitle} onBack={onBackToList} rightContent={configButton} />
        <ScheduleRunReader
          entry={activePlanEntry}
          targetLabel={activePlanResolved?.targetLabel ?? activePlanEntry.plan.target.config.cwd}
          runs={activeRuns}
          runsLoading={runsQuery.isLoading}
          runsErrorMessage={runsQuery.errorMessage}
          hasMoreRuns={runsQuery.hasNextPage}
          isLoadingMoreRuns={runsQuery.isFetchingNextPage}
          onLoadMoreRuns={runsQuery.fetchNextPage}
          onRetryRuns={runsQuery.refetch}
          selectedRunId={selectedRunId}
          onSelectRun={onSelectRun}
          onOpenArchive={onOpenArchive}
          compactTab={compactDetailTab}
          onCompactTabChange={onCompactTabChange}
          overviewActions={overviewActions}
        />
      </View>
    );
  }

  return (
    <View style={styles.container} testID="schedule-workbench-compact-list">
      <MenuHeader title={t("scheduleWorkbench.screenTitle")} />
      {planListElement}
    </View>
  );
}

export function SchedulesScreen({
  routeParams = EMPTY_ROUTE_PARAMS,
}: SchedulesScreenProps): ReactElement {
  const isFocused = useIsFocused();
  return <SchedulesScreenContent routeParams={routeParams} isFocused={isFocused} />;
}

function useScheduleMetadataMaps() {
  const { agents } = useAggregatedAgents({ includeArchived: true });
  const { projects } = useProjects();
  const hosts = useHosts();
  const formHosts = useStoreWithEqualityFn(
    useSessionStore,
    useMemo(() => selectScheduleHosts(hosts), [hosts]),
    equal,
  );
  const runtime = getHostRuntimeStore();
  const runtimeVersion = useSyncExternalStore(
    (onStoreChange) => runtime.subscribeAll(onStoreChange),
    () => runtime.getVersion(),
    () => runtime.getVersion(),
  );

  const agentDirReadyHosts = useMemo(() => {
    void runtimeVersion;
    const ready = new Set<string>();
    for (const host of hosts) {
      if (runtime.getSnapshot(host.serverId)?.hasEverLoadedAgentDirectory) {
        ready.add(host.serverId);
      }
    }
    return ready;
  }, [hosts, runtime, runtimeVersion]);

  const agentsByKey = useMemo(() => {
    const map = new Map<string, ScheduleTargetAgent>();
    for (const agent of agents) {
      map.set(`${agent.serverId}:${agent.id}`, { title: agent.title, provider: agent.provider });
    }
    return map;
  }, [agents]);

  const projectTargets = useMemo(() => buildScheduleProjectTargets(projects), [projects]);
  const projectNameByCwd = useMemo(() => buildProjectNameByCwd(projectTargets), [projectTargets]);

  return {
    hosts,
    formHosts,
    agentDirReadyHosts,
    agentsByKey,
    projectTargets,
    projectNameByCwd,
  };
}

function useResolvedScheduleRows(input: {
  plans: readonly ScheduleWorkbenchPlanEntry[];
  legacySchedules: readonly AggregatedSchedule[];
  selectedHost: string;
  statusFilter: ScheduleBucket;
  agentsByKey: ReadonlyMap<string, ScheduleTargetAgent>;
  projectNameByCwd: ReadonlyMap<string, string>;
  agentDirReadyHosts: ReadonlySet<string>;
}) {
  const {
    plans,
    legacySchedules,
    selectedHost,
    statusFilter,
    agentsByKey,
    projectNameByCwd,
    agentDirReadyHosts,
  } = input;

  const resolvedPlanRows = useMemo<ResolvedWorkbenchPlanRow[]>(() => {
    const now = Date.now();
    return plans.map((entry) => {
      const resolved = resolveSchedule({
        schedule: entry.plan,
        serverId: entry.serverId,
        now,
        agentsByKey,
        projectNameByCwd,
        agentDataLoaded: agentDirReadyHosts.has(entry.serverId),
      });
      return {
        entry,
        state: resolved.state,
        bucket: resolved.bucket,
        targetLabel: resolved.target.label,
        provider: resolved.target.provider,
      };
    });
  }, [agentDirReadyHosts, agentsByKey, plans, projectNameByCwd]);

  const visiblePlanRows = useMemo(
    () =>
      resolvedPlanRows.filter(
        (row) =>
          (selectedHost === ALL_HOSTS_OPTION_ID || row.entry.serverId === selectedHost) &&
          row.bucket === statusFilter,
      ),
    [resolvedPlanRows, selectedHost, statusFilter],
  );

  const visibleHeartbeats = useMemo<ResolvedHeartbeatRow[]>(() => {
    const now = Date.now();
    return legacySchedules
      .filter(
        (schedule) =>
          schedule.target.type === "agent" &&
          (selectedHost === ALL_HOSTS_OPTION_ID || schedule.serverId === selectedHost),
      )
      .map((schedule) => {
        const resolved = resolveSchedule({
          schedule,
          serverId: schedule.serverId,
          now,
          agentsByKey,
          projectNameByCwd,
          agentDataLoaded: agentDirReadyHosts.has(schedule.serverId),
        });
        return {
          schedule,
          state: resolved.state,
          targetLabel: resolved.target.label,
          provider: resolved.target.provider,
        };
      });
  }, [agentDirReadyHosts, agentsByKey, legacySchedules, projectNameByCwd, selectedHost]);

  return { resolvedPlanRows, visiblePlanRows, visibleHeartbeats };
}

function SchedulesWorkbenchBody({
  isCompact,
  compactView,
  isCreateMode,
  isConfigOpen,
  prefersReducedMotion,
  activePlanEntry,
  activePlanTitle,
  activePlanState,
  activePlanHasRunning,
  activePlanResolved,
  canRunActivePlan,
  archiveRun,
  activeRuns,
  runsQuery,
  selectedRunId,
  compactDetailTab,
  mutations,
  planListElement,
  formProps,
  onBackFromConfig,
  onBackFromArchive,
  onBackToList,
  onOpenConfig,
  onToggleConfigDesktop,
  onRunNow,
  onTogglePause,
  onSelectRun,
  onOpenArchive,
  onCompactTabChange,
  onOpenCreate,
  onDiscardConfig,
  onDeleteActivePlan,
}: {
  isCompact: boolean;
  compactView: CompactView;
  isCreateMode: boolean;
  isConfigOpen: boolean;
  prefersReducedMotion: boolean;
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  activePlanTitle: string;
  activePlanState: ScheduleDerivedState;
  activePlanHasRunning: boolean;
  activePlanResolved: ResolvedWorkbenchPlanRow | null;
  canRunActivePlan: boolean;
  archiveRun: ScheduleWorkbenchRun | null;
  activeRuns: readonly ScheduleWorkbenchRun[];
  runsQuery: UseScheduleWorkbenchRunsResult;
  selectedRunId: string | null;
  compactDetailTab: "runs" | "output";
  mutations: UseScheduleWorkbenchMutationsResult;
  planListElement: ReactElement;
  formProps: WorkbenchFormController;
  onBackFromConfig: () => void;
  onBackFromArchive: () => void;
  onBackToList: () => void;
  onOpenConfig: () => void;
  onToggleConfigDesktop: () => void;
  onRunNow: () => void;
  onTogglePause: () => void;
  onSelectRun: (runId: string) => void;
  onOpenArchive: (run: ScheduleWorkbenchRun) => void;
  onCompactTabChange: (tab: "runs" | "output") => void;
  onOpenCreate: () => void;
  onDiscardConfig: () => void;
  onDeleteActivePlan: () => void;
}): ReactElement {
  const deleteHandler = !isCreateMode && activePlanEntry ? onDeleteActivePlan : undefined;

  const compactConfig = useMemo(
    () => (
      <ScheduleConfigPanel
        model={formProps.model}
        state={formProps.state}
        providerSnapshot={formProps.providerSnapshot}
        isSubmitting={formProps.isSubmitting}
        isDeleting={mutations.isDeletingPlan}
        showDesktopHeader={false}
        onSubmit={formProps.onSubmit}
        onDiscard={onDiscardConfig}
        onDelete={deleteHandler}
      />
    ),
    [
      deleteHandler,
      formProps.isSubmitting,
      formProps.model,
      formProps.onSubmit,
      formProps.providerSnapshot,
      formProps.state,
      mutations.isDeletingPlan,
      onDiscardConfig,
    ],
  );

  if (isCompact) {
    return (
      <CompactWorkbenchLayout
        compactView={compactView}
        isCreateMode={isCreateMode}
        activePlanEntry={activePlanEntry}
        activePlanTitle={activePlanTitle}
        activePlanResolved={activePlanResolved}
        canRunActivePlan={canRunActivePlan}
        archiveRun={archiveRun}
        activeRuns={activeRuns}
        runsQuery={runsQuery}
        selectedRunId={selectedRunId}
        compactDetailTab={compactDetailTab}
        mutations={mutations}
        planListElement={planListElement}
        configElement={compactConfig}
        onBackFromConfig={onBackFromConfig}
        onBackFromArchive={onBackFromArchive}
        onBackToList={onBackToList}
        onOpenConfig={onOpenConfig}
        onRunNow={onRunNow}
        onTogglePause={onTogglePause}
        onSelectRun={onSelectRun}
        onOpenArchive={onOpenArchive}
        onCompactTabChange={onCompactTabChange}
      />
    );
  }

  const showRightConfig = isCreateMode || isConfigOpen;
  return (
    <View style={styles.wideRoot} testID="schedule-workbench-wide">
      <View style={styles.leftRail}>{planListElement}</View>
      <View style={styles.centerAndRight}>
        <View style={styles.centerPane} testID="schedule-workbench-center">
          <WideWorkbenchHeader
            activePlanEntry={activePlanEntry}
            activePlanTitle={activePlanTitle}
            activePlanState={activePlanState}
            activePlanHasRunning={activePlanHasRunning}
            canRunActivePlan={canRunActivePlan}
            showRightConfig={showRightConfig}
            mutations={mutations}
            onRunNow={onRunNow}
            onTogglePause={onTogglePause}
            onToggleConfig={onToggleConfigDesktop}
          />
          <WideCenterBody
            activePlanEntry={activePlanEntry}
            activePlanResolved={activePlanResolved}
            archiveRun={archiveRun}
            activeRuns={activeRuns}
            runsQuery={runsQuery}
            selectedRunId={selectedRunId}
            onSelectRun={onSelectRun}
            onOpenArchive={onOpenArchive}
            onBackFromArchive={onBackFromArchive}
            onOpenCreate={onOpenCreate}
          />
        </View>

        {showRightConfig ? (
          <View
            style={[
              styles.rightConfigPane,
              prefersReducedMotion && styles.rightConfigPaneReducedMotion,
            ]}
            testID="schedule-workbench-right-config"
          >
            <ScheduleConfigPanel
              model={formProps.model}
              state={formProps.state}
              providerSnapshot={formProps.providerSnapshot}
              isSubmitting={formProps.isSubmitting}
              isDeleting={mutations.isDeletingPlan}
              showDesktopHeader
              onCollapse={onToggleConfigDesktop}
              onSubmit={formProps.onSubmit}
              onDiscard={onDiscardConfig}
              onDelete={deleteHandler}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function deriveActivePlanDisplay(input: {
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  activePlanResolved: ResolvedWorkbenchPlanRow | null;
  archiveRunId: string | null;
  activeRuns: readonly ScheduleWorkbenchRun[];
  fallbackTitle: string;
}) {
  const { activePlanEntry, activePlanResolved, archiveRunId, activeRuns, fallbackTitle } = input;
  const activePlanState = activePlanResolved?.state ?? "active";
  return {
    selectedPlanKey: activePlanEntry
      ? scheduleCompositeKey(activePlanEntry.serverId, activePlanEntry.plan.id)
      : null,
    activePlanTitle: activePlanEntry ? resolveScheduleTitle(activePlanEntry.plan) : fallbackTitle,
    activePlanHasRunning:
      activePlanEntry?.plan.recentRuns.some((run) => run.status === "running") ?? false,
    activePlanState,
    canRunActivePlan:
      Boolean(activePlanEntry) && (activePlanState === "active" || activePlanState === "paused"),
    archiveRun: archiveRunId
      ? (activeRuns.find((run) => run.runId === archiveRunId) ?? null)
      : null,
  };
}

function useRetainSelectedRun(
  entry: ScheduleWorkbenchPlanEntry | null,
  loadedRuns: ScheduleWorkbenchRun[],
  selectedRunId: string | null,
): ScheduleWorkbenchRun[] {
  const listedRuns = loadedRuns.length > 0 ? loadedRuns : entry?.plan.recentRuns;
  const scope = entry ? scheduleCompositeKey(entry.serverId, entry.plan.id) : null;
  const [retained, setRetained] = useState<{ scope: string; run: ScheduleWorkbenchRun } | null>(
    null,
  );
  const listedSelection = listedRuns?.find((run) => run.runId === selectedRunId);
  useEffect(() => {
    if (scope && listedSelection) setRetained({ scope, run: listedSelection });
  }, [scope, listedSelection]);
  return useMemo(() => {
    const runs = listedRuns ?? [];
    // A refreshed first page can push the selected run out of the loaded window.
    if (!listedSelection && retained?.scope === scope && retained.run.runId === selectedRunId) {
      return [...runs, retained.run];
    }
    return runs;
  }, [listedRuns, listedSelection, retained, scope, selectedRunId]);
}

function useRetainFormPlan(
  selection: SchedulePlanSelection | null,
  entry: ScheduleWorkbenchPlanEntry | null,
): ScheduleWorkbenchPlanEntry | null {
  const lastEntry = useRef<ScheduleWorkbenchPlanEntry | null>(null);
  if (entry) lastEntry.current = entry;
  if (
    lastEntry.current?.serverId === selection?.serverId &&
    lastEntry.current?.plan.id === selection?.scheduleId
  ) {
    return lastEntry.current;
  }
  return null;
}

function useReconcileRunSelection(input: {
  activePlanEntry: ScheduleWorkbenchPlanEntry | null;
  activeRuns: readonly ScheduleWorkbenchRun[];
  selectedRunId: string | null;
  setSelectedRunId: (runId: string | null) => void;
  pendingStartedRunRef: MutableRefObject<{
    serverId: string;
    scheduleId: string;
    runId: string;
  } | null>;
}): void {
  const { activePlanEntry, activeRuns, selectedRunId, setSelectedRunId, pendingStartedRunRef } =
    input;
  useEffect(() => {
    if (!activePlanEntry) {
      return;
    }
    const pending = pendingStartedRunRef.current;
    if (
      pending &&
      pending.serverId === activePlanEntry.serverId &&
      pending.scheduleId === activePlanEntry.plan.id
    ) {
      if (activeRuns.some((run) => run.runId === pending.runId)) {
        pendingStartedRunRef.current = null;
      }
      if (selectedRunId !== pending.runId) {
        setSelectedRunId(pending.runId);
      }
      return;
    }
    const reconciled = reconcileSelectedRunId({ currentRunId: selectedRunId, runs: activeRuns });
    if (reconciled !== selectedRunId) {
      setSelectedRunId(reconciled);
    }
  }, [activePlanEntry, activeRuns, pendingStartedRunRef, selectedRunId, setSelectedRunId]);
}

function useRouteParamsSync(input: {
  routeParams: ScheduleWorkbenchRouteParams;
  onApply: (params: ScheduleWorkbenchRouteParams, isCurrent: () => boolean) => void;
}): void {
  const { routeParams, onApply } = input;
  const appliedRef = useRef<string>(buildScheduleWorkbenchRouteSignature(routeParams));
  const routeSig = buildScheduleWorkbenchRouteSignature(routeParams);
  const currentSigRef = useRef(routeSig);
  currentSigRef.current = routeSig;

  useEffect(() => {
    if (routeSig === appliedRef.current) {
      return;
    }
    appliedRef.current = routeSig;
    if (!routeParams.serverId || !routeParams.scheduleId) {
      return;
    }
    onApply(routeParams, () => currentSigRef.current === routeSig);
  }, [onApply, routeParams, routeSig]);
}

function useAutoSelectFirstPlan(input: {
  isCreateMode: boolean;
  isCompact: boolean;
  plans: readonly ScheduleWorkbenchPlanEntry[];
  visiblePlanRows: readonly ResolvedWorkbenchPlanRow[];
  selectedPlan: SchedulePlanSelection | null;
  setSelectedPlan: (selection: SchedulePlanSelection | null) => void;
}): void {
  const { isCreateMode, isCompact, plans, visiblePlanRows, selectedPlan, setSelectedPlan } = input;
  useEffect(() => {
    if (isCreateMode || isCompact) {
      return;
    }
    if (selectedPlan) {
      return;
    }
    const fallback = visiblePlanRows[0]?.entry ?? plans[0] ?? null;
    if (fallback) {
      setSelectedPlan({ serverId: fallback.serverId, scheduleId: fallback.plan.id });
    }
  }, [isCompact, isCreateMode, plans, selectedPlan, setSelectedPlan, visiblePlanRows]);
}

function resolveWorkbenchLoadKind(
  workbench: ReturnType<typeof useScheduleWorkbenchPlans>,
): "loading" | "error" | null {
  if (workbench.loadState.status === "loaded") return null;
  return workbench.isError ? "error" : "loading";
}

function SchedulesStatusPlaceholder({
  kind,
  onRetry,
}: {
  kind: "loading" | "error";
  onRetry: () => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.container}>
      <MenuHeader title={t("scheduleWorkbench.screenTitle")} />
      {kind === "loading" ? (
        <View style={styles.centered} testID="schedule-workbench-loading">
          <LoadingSpinner size="large" color={styles.spinner.color} />
        </View>
      ) : (
        <View style={styles.centered} testID="schedule-workbench-error">
          <Text style={styles.message}>{t("scheduleWorkbench.planList.loadError")}</Text>
          <Button variant="ghost" onPress={onRetry} testID="schedules-retry">
            {t("scheduleWorkbench.actions.retry")}
          </Button>
        </View>
      )}
    </View>
  );
}

function initialPlanSelection(
  routeParams: ScheduleWorkbenchRouteParams,
): SchedulePlanSelection | null {
  if (routeParams.serverId && routeParams.scheduleId) {
    return { serverId: routeParams.serverId, scheduleId: routeParams.scheduleId };
  }
  return null;
}

function initialArchiveRunId(routeParams: ScheduleWorkbenchRouteParams): string | null {
  return routeParams.view === "archive" ? routeParams.runId : null;
}

function resolveLegacySheetProps(form: LegacyFormState): {
  serverId: string | undefined;
  visible: boolean;
  mode: "create" | "edit";
  schedule: ScheduleSummary | undefined;
} {
  if (form.mode === "edit") {
    return {
      serverId: form.serverId,
      visible: true,
      mode: "edit",
      schedule: form.schedule,
    };
  }
  return {
    serverId: undefined,
    visible: form.mode === "create",
    mode: "create",
    schedule: undefined,
  };
}

function SchedulesScreenContent({
  routeParams,
  isFocused,
}: {
  routeParams: ScheduleWorkbenchRouteParams;
  isFocused: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const toast = useToast();
  const isCompact = useIsCompactFormFactor();
  const prefersReducedMotion = useReducedMotion();

  const workbench = useScheduleWorkbenchPlans({ poll: isFocused });
  const legacySchedulesQuery = useSchedules();
  const legacySchedules =
    legacySchedulesQuery.loadState.status === "loaded"
      ? legacySchedulesQuery.loadState.data
      : EMPTY_SCHEDULES;

  const { hosts, formHosts, agentDirReadyHosts, agentsByKey, projectTargets, projectNameByCwd } =
    useScheduleMetadataMaps();
  const { preferences, updatePreferences } = useFormPreferences();

  const [selectedHost, setSelectedHost] = useState(ALL_HOSTS_OPTION_ID);
  const [statusFilter, setStatusFilter] = useState<ScheduleBucket>("runnable");
  const [selectedPlan, setSelectedPlan] = useState<SchedulePlanSelection | null>(() =>
    initialPlanSelection(routeParams),
  );
  const [selectedRunId, setSelectedRunId] = useState<string | null>(routeParams.runId);
  const [archiveRunId, setArchiveRunId] = useState<string | null>(() =>
    initialArchiveRunId(routeParams),
  );
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  const [isCreateMode, setIsCreateMode] = useState(false);
  const [formRevision, setFormRevision] = useState(0);
  const [compactView, setCompactView] = useState<CompactView>(() =>
    resolveInitialCompactView(routeParams),
  );
  const [compactDetailTab, setCompactDetailTab] = useState<"runs" | "output">(() =>
    routeParams.runId ? "output" : "runs",
  );
  const [legacyForm, setLegacyForm] = useState<LegacyFormState>({ mode: "closed" });

  const pendingStartedRunRef = useRef<{
    serverId: string;
    scheduleId: string;
    runId: string;
  } | null>(null);
  const isFormDirtyRef = useRef(false);
  const currentPlanRef = useRef(selectedPlan);
  currentPlanRef.current = selectedPlan;

  useUnsavedLeaveGuard({
    isDirtyRef: isFormDirtyRef,
    title: t("scheduleWorkbench.config.unsavedTitle"),
    message: t("scheduleWorkbench.config.unsavedDescription"),
    confirmLabel: t("scheduleWorkbench.actions.discard"),
    cancelLabel: t("scheduleWorkbench.actions.keepEditing"),
  });

  useEffect(() => {
    if (
      selectedHost !== ALL_HOSTS_OPTION_ID &&
      !hosts.some((host) => host.serverId === selectedHost)
    ) {
      setSelectedHost(ALL_HOSTS_OPTION_ID);
    }
  }, [hosts, selectedHost]);
  const confirmDiscardIfDirty = useCallback(async (): Promise<boolean> => {
    if (!isFormDirtyRef.current) {
      return true;
    }
    return confirmDialog({
      title: t("scheduleWorkbench.config.unsavedTitle"),
      message: t("scheduleWorkbench.config.unsavedDescription"),
      confirmLabel: t("scheduleWorkbench.actions.discard"),
      cancelLabel: t("scheduleWorkbench.actions.keepEditing"),
      destructive: true,
    });
  }, [t]);

  const applyRouteParams = useCallback(
    (params: ScheduleWorkbenchRouteParams, isCurrent: () => boolean) => {
      const { serverId, scheduleId, runId, view } = params;
      if (!serverId || !scheduleId) return;
      const samePlan =
        currentPlanRef.current?.serverId === serverId &&
        currentPlanRef.current.scheduleId === scheduleId;
      void (async () => {
        if ((isCreateMode || !samePlan) && !(await confirmDiscardIfDirty())) return;
        if (!isCurrent()) return;
        pendingStartedRunRef.current = null;
        setIsCreateMode(false);
        setSelectedPlan({ serverId, scheduleId });
        setSelectedRunId(runId);
        setArchiveRunId(view === "archive" ? runId : null);
        setCompactView(view === "archive" ? "archive" : "detail");
        setCompactDetailTab(runId ? "output" : "runs");
      })();
    },
    [confirmDiscardIfDirty, isCreateMode],
  );

  useRouteParamsSync({ routeParams, onApply: applyRouteParams });

  const { resolvedPlanRows, visiblePlanRows, visibleHeartbeats } = useResolvedScheduleRows({
    plans: workbench.plans,
    legacySchedules,
    selectedHost,
    statusFilter,
    agentsByKey,
    projectNameByCwd,
    agentDirReadyHosts,
  });

  useAutoSelectFirstPlan({
    isCreateMode,
    isCompact,
    plans: workbench.plans,
    visiblePlanRows,
    selectedPlan,
    setSelectedPlan,
  });

  const activePlanEntry = useMemo(
    () => findPlanInHostScope(workbench.plans, selectedPlan),
    [selectedPlan, workbench.plans],
  );
  const retainedFormPlan = useRetainFormPlan(selectedPlan, activePlanEntry);

  const activePlanResolved = useMemo(() => {
    if (!activePlanEntry) {
      return null;
    }
    return (
      resolvedPlanRows.find(
        (row) =>
          row.entry.serverId === activePlanEntry.serverId &&
          row.entry.plan.id === activePlanEntry.plan.id,
      ) ?? null
    );
  }, [activePlanEntry, resolvedPlanRows]);

  const runsQuery = useScheduleWorkbenchRuns({
    serverId: activePlanEntry?.serverId ?? null,
    scheduleId: activePlanEntry?.plan.id ?? null,
    enabled: Boolean(activePlanEntry && !isCreateMode),
    poll: Boolean(isFocused && activePlanEntry && !isCreateMode),
  });

  const activeRuns = useRetainSelectedRun(activePlanEntry, runsQuery.runs, selectedRunId);

  useReconcileRunSelection({
    activePlanEntry,
    activeRuns,
    selectedRunId,
    setSelectedRunId,
    pendingStartedRunRef,
  });

  const mutations = useScheduleWorkbenchMutations();

  const handleSelectPlan = useCallback(
    (entry: ScheduleWorkbenchPlanEntry) => {
      void (async () => {
        const samePlan =
          selectedPlan?.serverId === entry.serverId && selectedPlan?.scheduleId === entry.plan.id;
        if ((isCreateMode || !samePlan) && !(await confirmDiscardIfDirty())) {
          return;
        }
        setIsCreateMode(false);
        setArchiveRunId(null);
        setSelectedPlan({ serverId: entry.serverId, scheduleId: entry.plan.id });
        if (!samePlan) {
          pendingStartedRunRef.current = null;
          setSelectedRunId(entry.plan.recentRuns[0]?.runId ?? null);
        }
        if (isCompact) {
          setCompactDetailTab("runs");
          setCompactView("detail");
        }
      })();
    },
    [confirmDiscardIfDirty, isCompact, isCreateMode, selectedPlan],
  );

  const handleOpenCreate = useCallback(() => {
    void (async () => {
      if (!(await confirmDiscardIfDirty())) {
        return;
      }
      setIsCreateMode(true);
      setArchiveRunId(null);
      setIsConfigOpen(true);
      setFormRevision((rev) => rev + 1);
      if (isCompact) {
        setCompactView("config");
      }
    })();
  }, [confirmDiscardIfDirty, isCompact]);

  const handleToggleConfigDesktop = useCallback(() => {
    if (isCreateMode) {
      void (async () => {
        if (!(await confirmDiscardIfDirty())) {
          return;
        }
        setIsCreateMode(false);
        setIsConfigOpen(false);
      })();
      return;
    }
    setIsConfigOpen((open) => !open);
  }, [confirmDiscardIfDirty, isCreateMode]);

  const handleOpenConfigCompact = useCallback(() => {
    setCompactView("config");
  }, []);

  const handleBackFromConfigCompact = useCallback(() => {
    const wasDirty = isFormDirtyRef.current;
    void (async () => {
      if (!(await confirmDiscardIfDirty())) {
        return;
      }
      if (isCreateMode) {
        setIsCreateMode(false);
      } else if (wasDirty) {
        setFormRevision((rev) => rev + 1);
      }
      setCompactView(activePlanEntry ? "detail" : "list");
    })();
  }, [activePlanEntry, confirmDiscardIfDirty, isCreateMode]);

  const handleBackToListCompact = useCallback(() => {
    void (async () => {
      if (!(await confirmDiscardIfDirty())) {
        return;
      }
      setArchiveRunId(null);
      setCompactView("list");
    })();
  }, [confirmDiscardIfDirty]);

  const handleOpenArchive = useCallback(
    (run: ScheduleWorkbenchRun) => {
      setSelectedRunId(run.runId);
      setArchiveRunId(run.runId);
      if (isCompact) {
        setCompactView("archive");
      }
    },
    [isCompact],
  );

  const handleBackFromArchive = useCallback(() => {
    setArchiveRunId(null);
    if (isCompact) {
      setCompactView("detail");
      setCompactDetailTab("output");
    }
  }, [isCompact]);

  const handleRunNow = useCallback(() => {
    if (!activePlanEntry || mutations.isStartingRun) {
      return;
    }
    const { serverId, plan } = activePlanEntry;
    void (async () => {
      try {
        const { runId } = await mutations.startRun({ serverId, scheduleId: plan.id });
        if (
          currentPlanRef.current?.serverId !== serverId ||
          currentPlanRef.current.scheduleId !== plan.id
        )
          return;
        pendingStartedRunRef.current = { serverId, scheduleId: plan.id, runId };
        setArchiveRunId(null);
        setSelectedRunId(runId);
        if (isCompact) {
          setCompactView("detail");
          setCompactDetailTab("output");
        }
      } catch (error) {
        toast.error(extractScheduleRpcErrorMessage(error));
      }
    })();
  }, [activePlanEntry, isCompact, mutations, toast]);

  const handleTogglePause = useCallback(() => {
    if (!activePlanEntry) {
      return;
    }
    const { serverId, plan } = activePlanEntry;
    const mutate = plan.status === "paused" ? mutations.resumePlan : mutations.pausePlan;
    void mutate({ serverId, scheduleId: plan.id }).catch((error) => {
      toast.error(extractScheduleRpcErrorMessage(error));
    });
  }, [activePlanEntry, mutations, toast]);

  const handleDeleteActivePlan = useCallback(() => {
    if (!activePlanEntry || mutations.isDeletingPlan) {
      return;
    }
    const { serverId, plan } = activePlanEntry;
    void (async () => {
      const confirmed = await confirmDialog({
        title: t("scheduleWorkbench.config.deleteTitle"),
        message: t("scheduleWorkbench.config.deleteDescription"),
        confirmLabel: t("scheduleWorkbench.config.deleteConfirm"),
        cancelLabel: t("scheduleWorkbench.actions.cancel"),
        destructive: true,
      });
      if (!confirmed) {
        return;
      }
      try {
        await mutations.deletePlan({ serverId, scheduleId: plan.id });
      } catch (error) {
        toast.error(extractScheduleRpcErrorMessage(error));
        return;
      }
      if (
        currentPlanRef.current?.serverId !== serverId ||
        currentPlanRef.current.scheduleId !== plan.id
      )
        return;
      isFormDirtyRef.current = false;
      setArchiveRunId(null);
      setSelectedPlan(null);
      setSelectedRunId(null);
      setIsConfigOpen(false);
      if (isCompact) {
        setCompactView("list");
      }
    })();
  }, [activePlanEntry, isCompact, mutations, t, toast]);

  const handleDiscardConfig = useCallback(() => {
    if (isCreateMode) {
      void (async () => {
        if (!(await confirmDiscardIfDirty())) {
          return;
        }
        setIsCreateMode(false);
        setIsConfigOpen(false);
        if (isCompact) {
          setCompactView(activePlanEntry ? "detail" : "list");
        }
      })();
      return;
    }
    setFormRevision((rev) => rev + 1);
  }, [activePlanEntry, confirmDiscardIfDirty, isCompact, isCreateMode]);

  const handlePlanCreated = useCallback(
    ({ serverId, schedule }: { serverId: string; schedule: ScheduleSummary }) => {
      setIsCreateMode(false);
      setStatusFilter("runnable");
      setArchiveRunId(null);
      setSelectedPlan({ serverId, scheduleId: schedule.id });
      setSelectedRunId(null);
      if (isCompact) {
        setCompactView("detail");
        setCompactDetailTab("runs");
      }
    },
    [isCompact],
  );

  const handlePlanUpdated = useCallback(() => {
    if (isCompact) {
      setCompactView("detail");
    }
  }, [isCompact]);

  const handleOpenLegacyCreate = useCallback(() => {
    setLegacyForm({ mode: "create" });
  }, []);

  const handleEditHeartbeat = useCallback((schedule: AggregatedSchedule) => {
    setLegacyForm({ mode: "edit", serverId: schedule.serverId, schedule });
  }, []);

  const handleSelectHost = useCallback(
    (serverId: string) => {
      if (workbench.unsupportedHosts.some((host) => host.serverId === serverId)) {
        void (async () => {
          if (!(await confirmDiscardIfDirty())) return;
          setIsCreateMode(false);
          setSelectedPlan(null);
          setSelectedRunId(null);
          setArchiveRunId(null);
          setIsConfigOpen(false);
          setCompactView("list");
          setSelectedHost(serverId);
        })();
        return;
      }
      setSelectedHost(serverId);
    },
    [confirmDiscardIfDirty, workbench.unsupportedHosts],
  );

  const closeLegacyForm = useCallback(() => {
    setLegacyForm({ mode: "closed" });
  }, []);

  const supportedFormHosts = useMemo(
    () =>
      workbench.supportedServerIds.length > 0
        ? formHosts.filter((host) => workbench.supportedServerIds.includes(host.serverId))
        : formHosts,
    [formHosts, workbench.supportedServerIds],
  );

  const {
    selectedPlanKey,
    activePlanTitle,
    activePlanHasRunning,
    activePlanState,
    canRunActivePlan,
    archiveRun,
  } = deriveActivePlanDisplay({
    activePlanEntry,
    activePlanResolved,
    archiveRunId,
    activeRuns,
    fallbackTitle: t("scheduleWorkbench.screenTitle"),
  });

  const planListElement = useMemo(
    () => (
      <SchedulePlanList
        rows={visiblePlanRows}
        heartbeats={visibleHeartbeats}
        selectedPlanKey={selectedPlanKey}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        showHostFilter={hosts.length > 1}
        hosts={hosts}
        selectedHost={selectedHost}
        onSelectHost={handleSelectHost}
        hostErrors={workbench.hostErrors}
        unsupportedHosts={workbench.unsupportedHosts}
        onSelectPlan={handleSelectPlan}
        onCreatePlan={handleOpenCreate}
        onEditHeartbeat={handleEditHeartbeat}
        singleHost={hosts.length <= 1}
      />
    ),
    [
      handleEditHeartbeat,
      handleOpenCreate,
      handleSelectHost,
      handleSelectPlan,
      hosts,
      selectedHost,
      selectedPlanKey,
      statusFilter,
      visibleHeartbeats,
      visiblePlanRows,
      workbench.hostErrors,
      workbench.unsupportedHosts,
    ],
  );

  const workbenchLoadKind = resolveWorkbenchLoadKind(workbench);
  const renderWorkbenchLayout = useCallback(
    (formProps: WorkbenchFormController): ReactElement => {
      if (workbenchLoadKind) {
        return <SchedulesStatusPlaceholder kind={workbenchLoadKind} onRetry={workbench.refetch} />;
      }
      return (
        <SchedulesWorkbenchBody
          isCompact={isCompact}
          compactView={compactView}
          isCreateMode={isCreateMode}
          isConfigOpen={isConfigOpen}
          prefersReducedMotion={prefersReducedMotion}
          activePlanEntry={activePlanEntry}
          activePlanTitle={activePlanTitle}
          activePlanState={activePlanState}
          activePlanHasRunning={activePlanHasRunning}
          activePlanResolved={activePlanResolved}
          canRunActivePlan={canRunActivePlan}
          archiveRun={archiveRun}
          activeRuns={activeRuns}
          runsQuery={runsQuery}
          selectedRunId={selectedRunId}
          compactDetailTab={compactDetailTab}
          mutations={mutations}
          planListElement={planListElement}
          formProps={formProps}
          onBackFromConfig={handleBackFromConfigCompact}
          onBackFromArchive={handleBackFromArchive}
          onBackToList={handleBackToListCompact}
          onOpenConfig={handleOpenConfigCompact}
          onToggleConfigDesktop={handleToggleConfigDesktop}
          onRunNow={handleRunNow}
          onTogglePause={handleTogglePause}
          onSelectRun={setSelectedRunId}
          onOpenArchive={handleOpenArchive}
          onCompactTabChange={setCompactDetailTab}
          onOpenCreate={handleOpenCreate}
          onDiscardConfig={handleDiscardConfig}
          onDeleteActivePlan={handleDeleteActivePlan}
        />
      );
    },
    [
      activePlanEntry,
      activePlanHasRunning,
      activePlanResolved,
      activePlanState,
      activePlanTitle,
      activeRuns,
      archiveRun,
      canRunActivePlan,
      compactDetailTab,
      compactView,
      handleBackFromArchive,
      handleBackFromConfigCompact,
      handleBackToListCompact,
      handleDeleteActivePlan,
      handleDiscardConfig,
      handleOpenArchive,
      handleOpenConfigCompact,
      handleOpenCreate,
      handleRunNow,
      handleToggleConfigDesktop,
      handleTogglePause,
      isCompact,
      isConfigOpen,
      isCreateMode,
      mutations,
      planListElement,
      prefersReducedMotion,
      runsQuery,
      selectedRunId,
      workbench.refetch,
      workbenchLoadKind,
    ],
  );

  if (
    !isFormDirtyRef.current &&
    (workbench.allConnectedHostsUnsupported ||
      workbench.unsupportedHosts.some((host) => host.serverId === selectedHost))
  ) {
    return (
      <LegacySchedulesScreenView
        schedules={legacySchedules}
        loadState={legacySchedulesQuery.loadState}
        hostErrors={legacySchedulesQuery.hostErrors}
        isError={legacySchedulesQuery.isError}
        refetch={legacySchedulesQuery.refetch}
        hosts={hosts}
        agentsByKey={agentsByKey}
        projectNameByCwd={projectNameByCwd}
        agentDirReadyHosts={agentDirReadyHosts}
        selectedHost={selectedHost}
        onSelectHost={handleSelectHost}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        form={legacyForm}
        onOpenCreate={handleOpenLegacyCreate}
        onOpenEdit={handleEditHeartbeat}
        onCloseForm={closeLegacyForm}
      />
    );
  }

  const formMode: "create" | "edit" = isCreateMode ? "create" : "edit";
  const formServerId = resolveFormServerId({
    isCreateMode,
    selectedHost,
    supportedFormHosts,
    activePlanEntry: retainedFormPlan,
  });
  const formHostKey = resolveFormHostKey({
    isCreateMode,
    activePlanEntry: retainedFormPlan,
    formRevision,
  });
  const legacySheetProps = resolveLegacySheetProps(legacyForm);
  const formPlan = isCreateMode ? null : (retainedFormPlan?.plan ?? null);
  const formHostList = isCreateMode ? supportedFormHosts : formHosts;

  return (
    <View style={styles.container} testID="schedule-workbench-screen">
      <ScheduleWorkbenchFormHost
        key={formHostKey}
        mode={formMode}
        serverId={formServerId}
        plan={formPlan}
        hosts={formHostList}
        projectTargets={projectTargets}
        preferences={preferences}
        updatePreferences={updatePreferences}
        isDirtyRef={isFormDirtyRef}
        onCreated={handlePlanCreated}
        onUpdated={handlePlanUpdated}
        renderLayout={renderWorkbenchLayout}
      />

      <ScheduleFormSheet
        serverId={legacySheetProps.serverId}
        visible={legacySheetProps.visible}
        onClose={closeLegacyForm}
        mode={legacySheetProps.mode}
        schedule={legacySheetProps.schedule}
      />
    </View>
  );
}

function LegacySchedulesBody({
  bodyKind,
  visibleRows,
  hostErrors,
  hosts,
  selectedHost,
  onSelectHost,
  statusFilter,
  onStatusFilterChange,
  onRetry,
  onOpenCreate,
  onOpenEdit,
}: {
  bodyKind: ReturnType<typeof resolveSchedulesScreenBodyState>["kind"];
  visibleRows: ScheduleRowView[];
  hostErrors: ScheduleHostError[];
  hosts: ReturnType<typeof useHosts>;
  selectedHost: string;
  onSelectHost: (serverId: string) => void;
  statusFilter: ScheduleBucket;
  onStatusFilterChange: (bucket: ScheduleBucket) => void;
  onRetry: () => void;
  onOpenCreate: () => void;
  onOpenEdit: (schedule: AggregatedSchedule) => void;
}): ReactElement {
  const { t } = useTranslation();

  const statusOptions = useMemo(
    () => [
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
    ],
    [t],
  );

  if (bodyKind === "loading") {
    return (
      <View style={styles.centered}>
        <LoadingSpinner size="large" color={styles.spinner.color} />
      </View>
    );
  }

  if (bodyKind === "load-error") {
    return (
      <View style={styles.centered}>
        <Text style={styles.message}>{t("scheduleWorkbench.planList.loadError")}</Text>
        <Button variant="ghost" onPress={onRetry} testID="schedules-retry">
          {t("scheduleWorkbench.actions.retry")}
        </Button>
      </View>
    );
  }

  if (bodyKind === "empty") {
    return (
      <View style={styles.centered}>
        <ThemedCalendarClock size={24} uniProps={mutedIconProps} />
        <Text style={styles.emptyTitle}>{t("scheduleWorkbench.planList.emptyTitle")}</Text>
        <Text style={styles.message}>{t("scheduleWorkbench.planList.emptyDescription")}</Text>
        <ExternalLink
          href="https://paseo.sh/docs/schedules"
          label={t("scheduleWorkbench.planList.seeDocs")}
        />
        <Button
          variant="outline"
          leftIcon={Plus}
          onPress={onOpenCreate}
          testID="schedules-empty-new"
        >
          {t("scheduleWorkbench.actions.newPlan")}
        </Button>
      </View>
    );
  }

  return (
    <View style={styles.legacyBody}>
      <View style={styles.legacyFilterRow}>
        <View style={styles.legacyFilterControls}>
          {hosts.length > 1 ? (
            <HostFilter
              hosts={hosts}
              selectedHost={selectedHost}
              onSelectHost={onSelectHost}
              triggerTestID="schedules-host-filter-trigger"
            />
          ) : null}
          <SegmentedControl
            value={statusFilter}
            onValueChange={onStatusFilterChange}
            options={statusOptions}
            testID="schedules-status-filter"
          />
        </View>
        <Button variant="outline" leftIcon={Plus} onPress={onOpenCreate} testID="schedules-new">
          {t("scheduleWorkbench.actions.newPlan")}
        </Button>
      </View>
      <ScrollView
        style={styles.legacyScroll}
        contentContainerStyle={styles.legacyScrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        testID="schedules-list"
      >
        {hostErrors.length > 0 ? (
          <View style={styles.legacyErrorsBanner} testID="schedules-host-errors">
            {hostErrors.map((error) => (
              <Text key={error.serverId} style={styles.legacyErrorsBannerText}>
                {t("scheduleWorkbench.planList.hostLoadError", { host: error.serverName })}
              </Text>
            ))}
          </View>
        ) : null}
        {visibleRows.length > 0 ? (
          <SchedulesTable rows={visibleRows} onEditSchedule={onOpenEdit} />
        ) : (
          <View style={styles.centered}>
            <Text style={styles.emptyTitle}>
              {statusFilter === "ended"
                ? t("scheduleWorkbench.planList.endedEmptyTitle")
                : t("scheduleWorkbench.planList.emptyTitle")}
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

/**
 * The classic schedule view remains available for hosts that predate the workbench.
 */
function LegacySchedulesScreenView({
  schedules,
  loadState,
  hostErrors,
  isError,
  refetch,
  hosts,
  agentsByKey,
  projectNameByCwd,
  agentDirReadyHosts,
  selectedHost,
  onSelectHost,
  statusFilter,
  onStatusFilterChange,
  form,
  onOpenCreate,
  onOpenEdit,
  onCloseForm,
}: {
  schedules: AggregatedSchedule[];
  loadState: AggregateLoadState<AggregatedSchedule>;
  hostErrors: ScheduleHostError[];
  isError: boolean;
  refetch: () => void;
  hosts: ReturnType<typeof useHosts>;
  agentsByKey: ReadonlyMap<string, ScheduleTargetAgent>;
  projectNameByCwd: ReadonlyMap<string, string>;
  agentDirReadyHosts: ReadonlySet<string>;
  selectedHost: string;
  onSelectHost: (serverId: string) => void;
  statusFilter: ScheduleBucket;
  onStatusFilterChange: (bucket: ScheduleBucket) => void;
  form: LegacyFormState;
  onOpenCreate: () => void;
  onOpenEdit: (schedule: AggregatedSchedule) => void;
  onCloseForm: () => void;
}): ReactElement {
  const { t } = useTranslation();

  const visibleRows = useMemo<ScheduleRowView[]>(() => {
    const now = Date.now();
    const singleHost = hosts.length <= 1;
    return schedules
      .map((schedule) => ({
        schedule,
        resolved: resolveSchedule({
          schedule,
          serverId: schedule.serverId,
          now,
          agentsByKey,
          projectNameByCwd,
          agentDataLoaded: agentDirReadyHosts.has(schedule.serverId),
        }),
      }))
      .filter(
        ({ schedule, resolved }) =>
          (selectedHost === ALL_HOSTS_OPTION_ID || schedule.serverId === selectedHost) &&
          resolved.bucket === statusFilter,
      )
      .sort((a, b) => Date.parse(b.schedule.createdAt) - Date.parse(a.schedule.createdAt))
      .map(({ schedule, resolved }) => ({
        schedule,
        targetLabel: resolved.target.label,
        provider: resolved.target.provider,
        state: resolved.state,
        serverName: schedule.serverName,
        singleHost,
      }));
  }, [
    agentDirReadyHosts,
    agentsByKey,
    hosts.length,
    projectNameByCwd,
    schedules,
    selectedHost,
    statusFilter,
  ]);

  const showLoadError = isError && loadState.status !== "loaded";
  const bodyState = resolveSchedulesScreenBodyState({ loadState, showLoadError });
  const createHost = selectedHost === ALL_HOSTS_OPTION_ID ? undefined : selectedHost;

  return (
    <View style={styles.container} testID="schedules-legacy-view">
      <MenuHeader title={t("scheduleWorkbench.screenTitle")} />
      <View style={styles.legacyAlertWrap}>
        <Alert
          variant="info"
          size="sm"
          title={t("scheduleWorkbench.capability.legacyAllTitle")}
          description={t("scheduleWorkbench.capability.legacyAllDescription")}
          testID="schedules-legacy-upgrade-alert"
        />
      </View>

      <LegacySchedulesBody
        bodyKind={bodyState.kind}
        visibleRows={visibleRows}
        hostErrors={hostErrors}
        hosts={hosts}
        selectedHost={selectedHost}
        onSelectHost={onSelectHost}
        statusFilter={statusFilter}
        onStatusFilterChange={onStatusFilterChange}
        onRetry={refetch}
        onOpenCreate={onOpenCreate}
        onOpenEdit={onOpenEdit}
      />

      <ScheduleFormSheet
        serverId={form.mode === "edit" ? form.serverId : createHost}
        visible={form.mode === "create" || form.mode === "edit"}
        onClose={onCloseForm}
        mode={form.mode === "edit" ? "edit" : "create"}
        schedule={form.mode === "edit" ? form.schedule : undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  wideRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    backgroundColor: theme.colors.surface0,
  },
  leftRail: {
    width: 276,
    minWidth: 220,
    maxWidth: 300,
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surfaceSidebar,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
  },
  centerAndRight: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: "row",
  },
  centerPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  rightConfigPane: {
    width: 340,
    minWidth: 280,
    maxWidth: 380,
    minHeight: 0,
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  rightConfigPaneReducedMotion: {},
  headerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: theme.spacing[4],
    padding: theme.spacing[6],
  },
  emptyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
  },
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  spinner: {
    color: theme.colors.foregroundMuted,
  },
  legacyAlertWrap: {
    paddingHorizontal: { xs: theme.spacing[3], md: theme.spacing[6] },
    paddingTop: theme.spacing[3],
  },
  legacyBody: {
    flex: 1,
    minHeight: 0,
  },
  legacyFilterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingHorizontal: { xs: theme.spacing[3], md: theme.spacing[6] },
    paddingTop: theme.spacing[4],
  },
  legacyFilterControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    flexShrink: 1,
    flexWrap: "wrap",
  },
  legacyScroll: {
    flex: 1,
    minHeight: 0,
  },
  legacyScrollContent: {
    flexGrow: 1,
    gap: theme.spacing[3],
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[6],
  },
  legacyErrorsBanner: {
    marginHorizontal: { xs: theme.spacing[3], md: theme.spacing[6] },
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
    gap: theme.spacing[1],
  },
  legacyErrorsBannerText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
}));

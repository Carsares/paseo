import type {
  ScheduleWorkbenchCursor,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import type { QueryClient } from "@tanstack/react-query";
import { useHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import {
  scheduleWorkbenchPlansQueryBaseKey,
  scheduleWorkbenchRunsQueryKey,
  type FetchScheduleWorkbenchPlansState,
} from "@/schedules/schedule-workbench-queries";

export interface ScheduleWorkbenchRunReadTarget {
  serverId: string;
  scheduleId: string;
  runId: string;
}

export interface ScheduleWorkbenchRunsPageData {
  runs: ScheduleWorkbenchRun[];
  nextCursor: ScheduleWorkbenchCursor | null;
}

type RunReadPatchListener = (target: ScheduleWorkbenchRunReadTarget) => void;
type ExplicitRunOpenListener = (target: ScheduleWorkbenchRunReadTarget) => void;

const runReadPatchListeners = new Set<RunReadPatchListener>();
const explicitRunOpenListeners = new Set<ExplicitRunOpenListener>();

export function subscribeWorkbenchRunReadPatch(listener: RunReadPatchListener): () => void {
  runReadPatchListeners.add(listener);
  return () => {
    runReadPatchListeners.delete(listener);
  };
}

export function emitWorkbenchRunReadPatch(target: ScheduleWorkbenchRunReadTarget): void {
  for (const listener of runReadPatchListeners) {
    listener(target);
  }
}

export function subscribeWorkbenchRunExplicitOpen(listener: ExplicitRunOpenListener): () => void {
  explicitRunOpenListeners.add(listener);
  return () => {
    explicitRunOpenListeners.delete(listener);
  };
}

export function emitWorkbenchRunExplicitOpen(target: ScheduleWorkbenchRunReadTarget): void {
  for (const listener of explicitRunOpenListeners) {
    listener(target);
  }
}

export function useScheduleWorkbenchRunReadStateSupport(
  serverId: string | null | undefined,
): boolean {
  return useHostFeature(serverId, "scheduleWorkbenchRunReadState");
}

export function useScheduleWorkbenchRunReadStateSupportMap(
  serverIds: readonly string[],
): ReadonlyMap<string, boolean> {
  return useHostFeatureMap(serverIds, "scheduleWorkbenchRunReadState");
}

export function isScheduleWorkbenchRunUnread(
  run: ScheduleWorkbenchRun,
  supportsReadState: boolean,
): boolean {
  return supportsReadState && run.unread === true;
}

export function markRunReadInList(
  runs: readonly ScheduleWorkbenchRun[],
  runId: string,
): ScheduleWorkbenchRun[] {
  let changed = false;
  const next = runs.map((run) => {
    if (run.runId !== runId || run.unread !== true) {
      return run;
    }
    changed = true;
    return {
      ...run,
      unread: false,
    };
  });
  return changed ? next : (runs as ScheduleWorkbenchRun[]);
}

export function applyRunReadStateToPlansData(
  current: FetchScheduleWorkbenchPlansState | undefined,
  target: ScheduleWorkbenchRunReadTarget,
): FetchScheduleWorkbenchPlansState | undefined {
  if (!current || current.status !== "loaded") {
    return current;
  }
  let changed = false;
  const nextPlans = current.plans.map((entry) => {
    if (entry.serverId !== target.serverId || entry.plan.id !== target.scheduleId) {
      return entry;
    }
    const nextRecentRuns = markRunReadInList(entry.plan.recentRuns, target.runId);
    if (nextRecentRuns === entry.plan.recentRuns) {
      return entry;
    }
    changed = true;
    return {
      ...entry,
      plan: {
        ...entry.plan,
        recentRuns: nextRecentRuns,
      },
    };
  });
  return changed ? { ...current, plans: nextPlans } : current;
}

export function applyRunReadStateToRunsPage(
  current: ScheduleWorkbenchRunsPageData | undefined,
  runId: string,
): ScheduleWorkbenchRunsPageData | undefined {
  if (!current) {
    return current;
  }
  const nextRuns = markRunReadInList(current.runs, runId);
  return nextRuns === current.runs ? current : { ...current, runs: nextRuns };
}

export function applyScheduleWorkbenchRunReadToCaches(
  queryClient: QueryClient,
  target: ScheduleWorkbenchRunReadTarget,
): void {
  queryClient.setQueriesData<FetchScheduleWorkbenchPlansState>(
    { queryKey: scheduleWorkbenchPlansQueryBaseKey },
    (current) => applyRunReadStateToPlansData(current, target),
  );
  queryClient.setQueriesData<ScheduleWorkbenchRunsPageData>(
    { queryKey: scheduleWorkbenchRunsQueryKey(target.serverId, target.scheduleId) },
    (current) => applyRunReadStateToRunsPage(current, target.runId),
  );
  emitWorkbenchRunReadPatch(target);
  void queryClient.invalidateQueries({ queryKey: scheduleWorkbenchPlansQueryBaseKey });
  void queryClient.invalidateQueries({
    queryKey: scheduleWorkbenchRunsQueryKey(target.serverId, target.scheduleId),
  });
}

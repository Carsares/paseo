import type { ScheduleWorkbenchRun } from "@getpaseo/protocol/schedule/types";
import type { ScheduleWorkbenchPlanEntry } from "@/schedules/schedule-workbench-queries";

export type ScheduleWorkbenchRouteView = "archive";

export interface ScheduleWorkbenchRouteParams {
  serverId: string | null;
  scheduleId: string | null;
  runId: string | null;
  view: ScheduleWorkbenchRouteView | null;
}

export interface SchedulePlanSelection {
  serverId: string;
  scheduleId: string;
}

export interface ScheduleWorkbenchRouteHref {
  pathname: "/schedules";
  params: {
    serverId: string;
    scheduleId: string;
    runId?: string;
    view?: ScheduleWorkbenchRouteView;
  };
}

export function buildScheduleWorkbenchRouteHref(input: {
  serverId: string;
  scheduleId: string;
  runId?: string | null;
  view?: ScheduleWorkbenchRouteView | null;
}): ScheduleWorkbenchRouteHref {
  const runId = input.runId?.trim() || null;
  const view: ScheduleWorkbenchRouteView | null =
    runId !== null && input.view === "archive" ? "archive" : null;
  return {
    pathname: "/schedules",
    params: {
      serverId: input.serverId,
      scheduleId: input.scheduleId,
      ...(runId ? { runId } : {}),
      ...(view ? { view } : {}),
    },
  };
}

function readSingleParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Parse local route parameters for `/schedules`.
 * `view: "archive"` is only valid when `runId` is also present.
 */
export function parseScheduleWorkbenchRouteParams(raw: {
  serverId?: string | string[];
  scheduleId?: string | string[];
  runId?: string | string[];
  view?: string | string[];
}): ScheduleWorkbenchRouteParams {
  const serverId = readSingleParam(raw.serverId);
  const scheduleId = readSingleParam(raw.scheduleId);
  const runId = readSingleParam(raw.runId);
  const rawView = readSingleParam(raw.view);
  const view: ScheduleWorkbenchRouteView | null =
    rawView === "archive" && runId !== null ? "archive" : null;

  return {
    serverId,
    scheduleId,
    runId,
    view,
  };
}

export function buildScheduleWorkbenchRouteSignature(params: ScheduleWorkbenchRouteParams): string {
  return `${params.serverId ?? ""}|${params.scheduleId ?? ""}|${params.runId ?? ""}|${params.view ?? ""}`;
}

/**
 * Locate a plan strictly within the matching host scope (`serverId` + `scheduleId`).
 * Never falls back to another host that happens to share the same `scheduleId`.
 */
export function findPlanInHostScope(
  plans: readonly ScheduleWorkbenchPlanEntry[],
  selection: SchedulePlanSelection | null,
): ScheduleWorkbenchPlanEntry | null {
  if (!selection) {
    return null;
  }
  return (
    plans.find(
      (entry) => entry.serverId === selection.serverId && entry.plan.id === selection.scheduleId,
    ) ?? null
  );
}

/**
 * Preserve reading focus across list refreshes:
 * - If `preserveMissingSelection` is true and a `currentRunId` is set, keep it pinned while
 *   background data settles so deep links and newly triggered runs are not clobbered.
 * - If the current selected run still exists in `runs`, keep it pinned.
 * - Otherwise fall back to the first (most recent) run, or `null`.
 */
export function reconcileSelectedRunId(input: {
  currentRunId: string | null;
  runs: readonly ScheduleWorkbenchRun[];
  preserveMissingSelection?: boolean;
}): string | null {
  const { currentRunId, runs, preserveMissingSelection = false } = input;
  if (currentRunId && preserveMissingSelection) {
    return currentRunId;
  }
  if (runs.length === 0) {
    return null;
  }
  if (currentRunId && runs.some((run) => run.runId === currentRunId)) {
    return currentRunId;
  }
  return runs[0]?.runId ?? null;
}

export function formatRunDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return "0s";
  }
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return iso;
  }
  const date = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

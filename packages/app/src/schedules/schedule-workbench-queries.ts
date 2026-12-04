import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import type {
  AggregateLoadState,
  ScheduleHostError,
  ScheduleHostInput,
  ScheduleRuntimeSnapshot,
} from "@/schedules/aggregated-schedules";
import { toErrorMessage } from "@/utils/error-messages";

export const scheduleWorkbenchPlansQueryBaseKey = ["schedule-workbench", "plans"] as const;
export const scheduleWorkbenchRunsQueryBaseKey = ["schedule-workbench", "runs"] as const;
export const scheduleWorkbenchResultQueryBaseKey = ["schedule-workbench", "run-result"] as const;

export const ALL_WORKBENCH_HOSTS_FAILED_MESSAGE =
  "No connected hosts could load schedule workbench plans";

export interface ScheduleWorkbenchPlanEntry {
  serverId: string;
  serverName: string;
  plan: ScheduleWorkbenchPlan;
}

export type ScheduleWorkbenchPlansClient = Pick<
  DaemonClient,
  "supportsScheduleWorkbench" | "scheduleWorkbenchListPlans"
>;

export interface ScheduleWorkbenchRuntime {
  getClient(serverId: string): ScheduleWorkbenchPlansClient | null;
  getSnapshot(serverId: string): ScheduleRuntimeSnapshot | null | undefined;
}

export interface FetchScheduleWorkbenchPlansConnectingResult {
  status: "connecting";
  unsupportedHosts: ScheduleHostInput[];
  supportedServerIds: string[];
}

export interface FetchScheduleWorkbenchPlansLoadedResult {
  status: "loaded";
  plans: ScheduleWorkbenchPlanEntry[];
  hostErrors: ScheduleHostError[];
  unsupportedHosts: ScheduleHostInput[];
  supportedServerIds: string[];
}

export type FetchScheduleWorkbenchPlansState =
  | FetchScheduleWorkbenchPlansConnectingResult
  | FetchScheduleWorkbenchPlansLoadedResult;

export interface FetchScheduleWorkbenchPlansInput {
  hosts: readonly ScheduleHostInput[];
  runtime: ScheduleWorkbenchRuntime;
}

export function scheduleCompositeKey(serverId: string, scheduleId: string): string {
  return `${encodeURIComponent(serverId)}::${encodeURIComponent(scheduleId)}`;
}

export function scheduleRunCompositeKey(
  serverId: string,
  scheduleId: string,
  runId: string,
): string {
  return `${encodeURIComponent(serverId)}::${encodeURIComponent(scheduleId)}::${encodeURIComponent(runId)}`;
}

export function extractScheduleRpcErrorMessage(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "userMessage" in error &&
    typeof (error as { userMessage?: unknown }).userMessage === "string"
  ) {
    const userMessage = (error as { userMessage: string }).userMessage.trim();
    if (userMessage.length > 0) {
      return userMessage;
    }
  }
  return toErrorMessage(error);
}

export function isScheduleWorkbenchUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "unsupported_feature";
}

function isHostConnectionSettling(snapshot: ScheduleRuntimeSnapshot | null | undefined): boolean {
  if (!snapshot) {
    return true;
  }
  return snapshot.connectionStatus === "connecting" || snapshot.connectionStatus === "idle";
}

export function scheduleWorkbenchPlansQueryKey(serverIds: readonly string[], hostStateKey: string) {
  return [
    ...scheduleWorkbenchPlansQueryBaseKey,
    [...serverIds].sort().join("|"),
    hostStateKey,
  ] as const;
}

export function scheduleWorkbenchRunsQueryKey(serverId: string, scheduleId: string) {
  return [...scheduleWorkbenchRunsQueryBaseKey, serverId, scheduleId] as const;
}

export function scheduleWorkbenchResultQueryKey(
  serverId: string,
  scheduleId: string,
  runId: string,
) {
  return [...scheduleWorkbenchResultQueryBaseKey, serverId, scheduleId, runId] as const;
}

export function deduplicateWorkbenchRuns(
  pages: readonly (readonly ScheduleWorkbenchRun[])[],
): ScheduleWorkbenchRun[] {
  const seen = new Set<string>();
  const merged: ScheduleWorkbenchRun[] = [];
  for (const page of pages) {
    for (const run of page) {
      if (seen.has(run.runId)) {
        continue;
      }
      seen.add(run.runId);
      merged.push(run);
    }
  }
  return merged;
}

/**
 * Fetch workbench plans across all connected hosts that explicitly advertise
 * `scheduleWorkbench` capability via `client.supportsScheduleWorkbench()`.
 *
 * Hosts that do not advertise the capability are reported in `unsupportedHosts`
 * without calling workbench RPCs or emulating workbench data.
 */
export async function fetchAggregatedScheduleWorkbenchPlans(
  input: FetchScheduleWorkbenchPlansInput,
): Promise<FetchScheduleWorkbenchPlansState> {
  const hasSettlingHost = input.hosts.some((host) =>
    isHostConnectionSettling(input.runtime.getSnapshot(host.serverId)),
  );
  const hasAskableHost = input.hosts.some((host) => {
    const snapshot = input.runtime.getSnapshot(host.serverId);
    return snapshot?.connectionStatus === "online" && input.runtime.getClient(host.serverId);
  });

  if (!hasAskableHost && hasSettlingHost) {
    return {
      status: "connecting",
      unsupportedHosts: [],
      supportedServerIds: [],
    };
  }

  const plans: ScheduleWorkbenchPlanEntry[] = [];
  const hostErrors: ScheduleHostError[] = [];
  const unsupportedHosts: ScheduleHostInput[] = [];
  const supportedServerIds: string[] = [];
  let supportedAttempts = 0;

  await Promise.all(
    input.hosts.map(async (host) => {
      const snapshot = input.runtime.getSnapshot(host.serverId);
      const isOnline = snapshot?.connectionStatus === "online";
      const client = input.runtime.getClient(host.serverId);
      if (!client || !isOnline) {
        return;
      }
      if (!client.supportsScheduleWorkbench()) {
        unsupportedHosts.push(host);
        return;
      }
      supportedServerIds.push(host.serverId);
      supportedAttempts += 1;
      try {
        const payload = await client.scheduleWorkbenchListPlans();
        for (const plan of payload.plans) {
          plans.push({
            serverId: host.serverId,
            serverName: host.serverName,
            plan,
          });
        }
      } catch (error) {
        if (isScheduleWorkbenchUnsupportedError(error)) {
          unsupportedHosts.push(host);
          return;
        }
        hostErrors.push({
          serverId: host.serverId,
          serverName: host.serverName,
          message: extractScheduleRpcErrorMessage(error),
        });
      }
    }),
  );

  if (
    supportedAttempts > 0 &&
    plans.length === 0 &&
    hostErrors.length === supportedAttempts &&
    unsupportedHosts.length === 0
  ) {
    throw new Error(ALL_WORKBENCH_HOSTS_FAILED_MESSAGE);
  }

  if (
    plans.length === 0 &&
    unsupportedHosts.length === 0 &&
    supportedAttempts === 0 &&
    hasSettlingHost
  ) {
    return {
      status: "connecting",
      unsupportedHosts,
      supportedServerIds,
    };
  }

  // Deterministic ordering across hosts: newest updated/created first, then composite key.
  plans.sort((a, b) => {
    const timeDiff = Date.parse(b.plan.createdAt) - Date.parse(a.plan.createdAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return scheduleCompositeKey(a.serverId, a.plan.id).localeCompare(
      scheduleCompositeKey(b.serverId, b.plan.id),
    );
  });

  unsupportedHosts.sort((a, b) => a.serverId.localeCompare(b.serverId));
  supportedServerIds.sort();

  return {
    status: "loaded",
    plans,
    hostErrors,
    unsupportedHosts,
    supportedServerIds,
  };
}

export type ScheduleWorkbenchLoadState = AggregateLoadState<ScheduleWorkbenchPlanEntry>;

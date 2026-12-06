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

export type ScheduleWorkbenchHostCapability =
  | "connecting"
  | "offline"
  | "supported"
  | "unsupported";

export interface ScheduleWorkbenchHostCapabilityEntry {
  serverId: string;
  serverName: string;
  capability: ScheduleWorkbenchHostCapability;
}

export interface ResolvedScheduleWorkbenchHostCapabilities {
  byServerId: ReadonlyMap<string, ScheduleWorkbenchHostCapability>;
  entries: ScheduleWorkbenchHostCapabilityEntry[];
  supportedServerIds: string[];
  unsupportedHosts: ScheduleHostInput[];
  hasSettlingHost: boolean;
  hasSupportedHost: boolean;
  hasUnsupportedHost: boolean;
  stateKey: string;
}

export type ScheduleWorkbenchCapabilityClient = Pick<DaemonClient, "supportsScheduleWorkbench">;

export type ScheduleWorkbenchPlansClient = Pick<
  DaemonClient,
  "supportsScheduleWorkbench" | "scheduleWorkbenchListPlans"
>;

export interface ScheduleWorkbenchCapabilityRuntime {
  getClient(serverId: string): ScheduleWorkbenchCapabilityClient | null;
  getSnapshot(serverId: string): ScheduleRuntimeSnapshot | null | undefined;
}

export interface ScheduleWorkbenchRuntime extends ScheduleWorkbenchCapabilityRuntime {
  getClient(serverId: string): ScheduleWorkbenchPlansClient | null;
}

export interface FetchScheduleWorkbenchPlansConnectingResult {
  status: "connecting";
  unsupportedHosts: ScheduleHostInput[];
  supportedServerIds: string[];
  capabilityByServerId: ReadonlyMap<string, ScheduleWorkbenchHostCapability>;
}

export interface FetchScheduleWorkbenchPlansLoadedResult {
  status: "loaded";
  plans: ScheduleWorkbenchPlanEntry[];
  hostErrors: ScheduleHostError[];
  unsupportedHosts: ScheduleHostInput[];
  supportedServerIds: string[];
  capabilityByServerId: ReadonlyMap<string, ScheduleWorkbenchHostCapability>;
}

export type FetchScheduleWorkbenchPlansState =
  | FetchScheduleWorkbenchPlansConnectingResult
  | FetchScheduleWorkbenchPlansLoadedResult;

export interface FetchScheduleWorkbenchPlansInput {
  hosts: readonly ScheduleHostInput[];
  runtime: ScheduleWorkbenchRuntime;
  /**
   * Pre-resolved per-host capabilities from the reactive subscription so
   * `queryFn` and UI consume the exact same single-gated classification
   * without re-reading runtime capability state.
   */
  capabilities?: ResolvedScheduleWorkbenchHostCapabilities;
}

export function scheduleCompositeKey(serverId: string, scheduleId: string): string {
  return `${encodeURIComponent(serverId)}::${encodeURIComponent(scheduleId)}`;
}

export type ScheduleWorkbenchRunResultView = "default" | "timeline";

export function scheduleRunCompositeKey(
  serverId: string,
  scheduleId: string,
  runId: string,
): string {
  return `${encodeURIComponent(serverId)}::${encodeURIComponent(scheduleId)}::${encodeURIComponent(runId)}`;
}

export function scheduleRunResultCompositeKey(
  serverId: string,
  scheduleId: string,
  runId: string,
  view: ScheduleWorkbenchRunResultView = "default",
): string {
  const base = scheduleRunCompositeKey(serverId, scheduleId, runId);
  return view === "timeline" ? `${base}::timeline` : base;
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

/**
 * Single authoritative per-host capability classification for the schedule
 * workbench. Every host is placed into exactly one mutually exclusive state:
 * - `connecting`: host connection is still settling (`idle` / `connecting` / missing snapshot)
 * - `offline`: host is not online or has no active client
 * - `supported`: online host explicitly advertises `scheduleWorkbench`
 * - `unsupported`: online host does not advertise `scheduleWorkbench`
 */
export function resolveScheduleWorkbenchHostCapability(input: {
  snapshot: ScheduleRuntimeSnapshot | null | undefined;
  client: ScheduleWorkbenchCapabilityClient | null;
}): ScheduleWorkbenchHostCapability {
  if (
    !input.snapshot ||
    input.snapshot.connectionStatus === "connecting" ||
    input.snapshot.connectionStatus === "idle"
  ) {
    return "connecting";
  }
  if (input.snapshot.connectionStatus !== "online" || !input.client) {
    return "offline";
  }
  return input.client.supportsScheduleWorkbench() ? "supported" : "unsupported";
}

function isScheduleWorkbenchHostCapability(
  value: string,
): value is ScheduleWorkbenchHostCapability {
  return (
    value === "connecting" ||
    value === "offline" ||
    value === "supported" ||
    value === "unsupported"
  );
}

function buildResolvedHostCapabilities(
  hosts: readonly ScheduleHostInput[],
  resolveCapability: (host: ScheduleHostInput) => ScheduleWorkbenchHostCapability,
): ResolvedScheduleWorkbenchHostCapabilities {
  const byServerId = new Map<string, ScheduleWorkbenchHostCapability>();
  const entries: ScheduleWorkbenchHostCapabilityEntry[] = [];
  const supportedServerIds: string[] = [];
  const unsupportedHosts: ScheduleHostInput[] = [];
  let hasSettlingHost = false;

  const sortedHosts = [...hosts].sort((a, b) => a.serverId.localeCompare(b.serverId));
  for (const host of sortedHosts) {
    const capability = resolveCapability(host);
    byServerId.set(host.serverId, capability);
    entries.push({
      serverId: host.serverId,
      serverName: host.serverName,
      capability,
    });
    if (capability === "connecting") {
      hasSettlingHost = true;
    } else if (capability === "supported") {
      supportedServerIds.push(host.serverId);
    } else if (capability === "unsupported") {
      unsupportedHosts.push(host);
    }
  }

  return {
    byServerId,
    entries,
    supportedServerIds,
    unsupportedHosts,
    hasSettlingHost,
    hasSupportedHost: supportedServerIds.length > 0,
    hasUnsupportedHost: unsupportedHosts.length > 0,
    stateKey: entries
      .map((entry) => `${encodeURIComponent(entry.serverId)}:${entry.capability}`)
      .join("|"),
  };
}

export function resolveScheduleWorkbenchHostCapabilities(input: {
  hosts: readonly ScheduleHostInput[];
  runtime: ScheduleWorkbenchCapabilityRuntime;
}): ResolvedScheduleWorkbenchHostCapabilities {
  return buildResolvedHostCapabilities(input.hosts, (host) =>
    resolveScheduleWorkbenchHostCapability({
      snapshot: input.runtime.getSnapshot(host.serverId),
      client: input.runtime.getClient(host.serverId),
    }),
  );
}

/**
 * Purely reconstructs `ResolvedScheduleWorkbenchHostCapabilities` from a
 * snapshot `stateKey` emitted by `resolveScheduleWorkbenchHostCapabilities`.
 * Keeping derivation pure on `(hosts, stateKey)` avoids hidden store reads
 * inside `useMemo` that React Compiler can otherwise elide.
 */
export function materializeScheduleWorkbenchHostCapabilities(
  hosts: readonly ScheduleHostInput[],
  stateKey: string,
): ResolvedScheduleWorkbenchHostCapabilities {
  const parsed = new Map<string, ScheduleWorkbenchHostCapability>();
  if (stateKey && stateKey !== "disabled") {
    for (const part of stateKey.split("|")) {
      const separatorIndex = part.lastIndexOf(":");
      if (separatorIndex <= 0) {
        continue;
      }
      const rawServerId = part.slice(0, separatorIndex);
      const rawCapability = part.slice(separatorIndex + 1);
      if (!isScheduleWorkbenchHostCapability(rawCapability)) {
        continue;
      }
      try {
        parsed.set(decodeURIComponent(rawServerId), rawCapability);
      } catch {
        parsed.set(rawServerId, rawCapability);
      }
    }
  }

  return buildResolvedHostCapabilities(hosts, (host) => parsed.get(host.serverId) ?? "connecting");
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
  view: ScheduleWorkbenchRunResultView = "default",
) {
  return [...scheduleWorkbenchResultQueryBaseKey, serverId, scheduleId, runId, view] as const;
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
 * Fetch workbench plans across all connected hosts classified as `supported`
 * by `resolveScheduleWorkbenchHostCapabilities`.
 *
 * Hosts classified as `unsupported` are reported in `unsupportedHosts` without
 * calling workbench RPCs or emulating workbench data. Modern hosts that fail
 * with a local or RPC error remain in `supportedServerIds` and surface their
 * failure in `hostErrors` instead of being downgraded to `unsupportedHosts`.
 */
export async function fetchAggregatedScheduleWorkbenchPlans(
  input: FetchScheduleWorkbenchPlansInput,
): Promise<FetchScheduleWorkbenchPlansState> {
  const capabilities = input.capabilities ?? resolveScheduleWorkbenchHostCapabilities(input);

  if (!capabilities.hasSupportedHost && capabilities.hasSettlingHost) {
    return {
      status: "connecting",
      unsupportedHosts: capabilities.unsupportedHosts,
      supportedServerIds: capabilities.supportedServerIds,
      capabilityByServerId: capabilities.byServerId,
    };
  }

  const plans: ScheduleWorkbenchPlanEntry[] = [];
  const hostErrors: ScheduleHostError[] = [];
  let supportedAttempts = 0;

  await Promise.all(
    capabilities.entries.map(async (entry) => {
      if (entry.capability !== "supported") {
        return;
      }
      const client = input.runtime.getClient(entry.serverId);
      if (!client) {
        return;
      }
      supportedAttempts += 1;
      try {
        const payload = await client.scheduleWorkbenchListPlans();
        for (const plan of payload.plans) {
          plans.push({
            serverId: entry.serverId,
            serverName: entry.serverName,
            plan,
          });
        }
      } catch (error) {
        hostErrors.push({
          serverId: entry.serverId,
          serverName: entry.serverName,
          message: extractScheduleRpcErrorMessage(error),
        });
      }
    }),
  );

  if (
    supportedAttempts > 0 &&
    plans.length === 0 &&
    hostErrors.length === supportedAttempts &&
    capabilities.unsupportedHosts.length === 0
  ) {
    throw new Error(ALL_WORKBENCH_HOSTS_FAILED_MESSAGE);
  }

  if (
    plans.length === 0 &&
    capabilities.unsupportedHosts.length === 0 &&
    supportedAttempts === 0 &&
    capabilities.hasSettlingHost
  ) {
    return {
      status: "connecting",
      unsupportedHosts: capabilities.unsupportedHosts,
      supportedServerIds: capabilities.supportedServerIds,
      capabilityByServerId: capabilities.byServerId,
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

  return {
    status: "loaded",
    plans,
    hostErrors,
    unsupportedHosts: capabilities.unsupportedHosts,
    supportedServerIds: capabilities.supportedServerIds,
    capabilityByServerId: capabilities.byServerId,
  };
}

export type ScheduleWorkbenchLoadState = AggregateLoadState<ScheduleWorkbenchPlanEntry>;

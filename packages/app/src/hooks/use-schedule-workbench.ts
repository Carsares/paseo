import type { CreateScheduleOptions, DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  ScheduleCadence,
  ScheduleRunResult,
  ScheduleSummary,
  ScheduleWorkbenchCursor,
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
  UpdateScheduleNewAgentConfig,
} from "@getpaseo/protocol/schedule/types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useFetchQuery } from "@/data/query";
import { useAppVisible } from "@/hooks/use-app-visible";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import {
  schedulesQueryBaseKey,
  type FetchAggregatedSchedulesState,
  type ScheduleHostError,
  type ScheduleHostInput,
} from "@/schedules/aggregated-schedules";
import {
  deduplicateWorkbenchRuns,
  extractScheduleRpcErrorMessage,
  fetchAggregatedScheduleWorkbenchPlans,
  materializeScheduleWorkbenchHostCapabilities,
  resolveScheduleWorkbenchHostCapabilities,
  scheduleRunCompositeKey,
  scheduleRunResultCompositeKey,
  scheduleWorkbenchPlansQueryBaseKey,
  scheduleWorkbenchPlansQueryKey,
  scheduleWorkbenchRunsQueryBaseKey,
  scheduleWorkbenchRunsQueryKey,
  type FetchScheduleWorkbenchPlansState,
  type ScheduleWorkbenchHostCapability,
  type ScheduleWorkbenchLoadState,
  type ScheduleWorkbenchPlanEntry,
  type ScheduleWorkbenchRunResultView,
} from "@/schedules/schedule-workbench-queries";
import {
  applyScheduleWorkbenchRunReadToCaches,
  isScheduleWorkbenchRunUnread,
  markRunReadInList,
  subscribeWorkbenchRunReadPatch,
} from "@/schedules/schedule-workbench-read-state";
import { useSessionStore } from "@/stores/session-store";

export type {
  ScheduleWorkbenchHostCapability,
  ScheduleWorkbenchLoadState,
  ScheduleWorkbenchPlanEntry,
};

const EMPTY_PLANS: ScheduleWorkbenchPlanEntry[] = [];
const EMPTY_HOST_ERRORS: ScheduleHostError[] = [];
const EMPTY_UNSUPPORTED_HOSTS: ScheduleHostInput[] = [];
const EMPTY_SERVER_IDS: string[] = [];
const EMPTY_SERVER_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_CAPABILITY_MAP: ReadonlyMap<string, ScheduleWorkbenchHostCapability> = new Map();
const EMPTY_RUNS: ScheduleWorkbenchRun[] = [];

const POLL_LIVE_TIMELINE_MS = 2_000;
const POLL_ACTIVE_RUN_MS = 5_000;
const POLL_IDLE_MS = 20_000;
const RUNS_PAGE_LIMIT = 20;

export interface UseScheduleWorkbenchPlansOptions {
  enabled?: boolean;
  poll?: boolean;
}

export interface UseScheduleWorkbenchPlansResult {
  plans: ScheduleWorkbenchPlanEntry[];
  authoritativePlans: ScheduleWorkbenchPlanEntry[];
  authoritativeServerIds: ReadonlySet<string>;
  refetch: () => void;
  loadState: ScheduleWorkbenchLoadState;
  hostErrors: ScheduleHostError[];
  unsupportedHosts: ScheduleHostInput[];
  supportedServerIds: string[];
  capabilityByServerId: ReadonlyMap<string, ScheduleWorkbenchHostCapability>;
  hasSupportedHost: boolean;
  hasUnsupportedHost: boolean;
  allConnectedHostsUnsupported: boolean;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  isRefetching: boolean;
}

const NOOP_UNSUBSCRIBE = () => {};

function useWorkbenchCapabilityStoreKey(readKey: () => string, enabled: boolean): string {
  const runtime = getHostRuntimeStore();

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) {
        return NOOP_UNSUBSCRIBE;
      }
      const unsubscribeRuntime = runtime.subscribeAll(onStoreChange);
      const unsubscribeSessions = useSessionStore.subscribe(onStoreChange);
      return () => {
        unsubscribeRuntime();
        unsubscribeSessions();
      };
    },
    [enabled, runtime],
  );

  const getSnapshot = useCallback(() => (enabled ? readKey() : "disabled"), [enabled, readKey]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useEnabledHostWorkbenchCapabilities(
  hosts: readonly ScheduleHostInput[],
  enabled: boolean,
) {
  const runtime = getHostRuntimeStore();

  const readStateKey = useCallback(
    () => resolveScheduleWorkbenchHostCapabilities({ hosts, runtime }).stateKey,
    [hosts, runtime],
  );

  const stateKey = useWorkbenchCapabilityStoreKey(readStateKey, enabled);

  const capabilities = useMemo(
    () => materializeScheduleWorkbenchHostCapabilities(hosts, stateKey),
    [hosts, stateKey],
  );

  return { stateKey, capabilities };
}

function derivePlansLoadState(
  data: FetchScheduleWorkbenchPlansState | undefined,
): ScheduleWorkbenchLoadState {
  if (data?.status === "connecting") {
    return { status: "connecting" };
  }
  if (data?.status === "loaded") {
    return { status: "loaded", data: data.plans };
  }
  return { status: "loading" };
}

function buildDisabledPlansResult(refetch: () => void): UseScheduleWorkbenchPlansResult {
  return {
    plans: EMPTY_PLANS,
    authoritativePlans: EMPTY_PLANS,
    authoritativeServerIds: EMPTY_SERVER_ID_SET,
    refetch,
    loadState: { status: "loading" },
    hostErrors: EMPTY_HOST_ERRORS,
    unsupportedHosts: EMPTY_UNSUPPORTED_HOSTS,
    supportedServerIds: EMPTY_SERVER_IDS,
    capabilityByServerId: EMPTY_CAPABILITY_MAP,
    hasSupportedHost: false,
    hasUnsupportedHost: false,
    allConnectedHostsUnsupported: false,
    isLoading: false,
    isError: false,
    error: null,
    isRefetching: false,
  };
}

export function resolveAuthoritativeWorkbenchPlans(input: {
  data: FetchScheduleWorkbenchPlansState | undefined;
  isPlaceholderData: boolean;
  capabilityByServerId: ReadonlyMap<string, ScheduleWorkbenchHostCapability>;
}): {
  authoritativePlans: ScheduleWorkbenchPlanEntry[];
  authoritativeServerIds: ReadonlySet<string>;
} {
  if (input.isPlaceholderData || input.data?.status !== "loaded") {
    return {
      authoritativePlans: EMPTY_PLANS,
      authoritativeServerIds: EMPTY_SERVER_ID_SET,
    };
  }
  const failedServerIds = new Set(input.data.hostErrors.map((error) => error.serverId));
  const authoritativeServerIds = new Set<string>();
  for (const serverId of input.data.supportedServerIds) {
    if (
      !failedServerIds.has(serverId) &&
      input.capabilityByServerId.get(serverId) === "supported"
    ) {
      authoritativeServerIds.add(serverId);
    }
  }
  return {
    authoritativePlans: input.data.plans,
    authoritativeServerIds,
  };
}

function plansPollInterval(data: FetchScheduleWorkbenchPlansState | undefined): number {
  if (data?.status !== "loaded") {
    return POLL_IDLE_MS;
  }
  const hasRunning = data.plans.some((entry) =>
    entry.plan.recentRuns.some((run) => run.status === "running"),
  );
  return hasRunning ? POLL_ACTIVE_RUN_MS : POLL_IDLE_MS;
}

function buildEnabledPlansResult(input: {
  data: FetchScheduleWorkbenchPlansState | undefined;
  authoritativePlans: ScheduleWorkbenchPlanEntry[];
  authoritativeServerIds: ReadonlySet<string>;
  capabilities: ReturnType<typeof resolveScheduleWorkbenchHostCapabilities>;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  isRefetching: boolean;
  refetch: () => void;
}): UseScheduleWorkbenchPlansResult {
  const loadState = derivePlansLoadState(input.data);
  const plans = input.data?.status === "loaded" ? input.data.plans : EMPTY_PLANS;
  const hostErrors = input.data?.status === "loaded" ? input.data.hostErrors : EMPTY_HOST_ERRORS;
  const {
    unsupportedHosts,
    supportedServerIds,
    byServerId: capabilityByServerId,
    hasSupportedHost,
    hasUnsupportedHost,
    hasSettlingHost,
  } = input.capabilities;

  return {
    plans,
    authoritativePlans: input.authoritativePlans,
    authoritativeServerIds: input.authoritativeServerIds,
    refetch: input.refetch,
    loadState,
    hostErrors,
    unsupportedHosts,
    supportedServerIds,
    capabilityByServerId,
    hasSupportedHost,
    hasUnsupportedHost,
    allConnectedHostsUnsupported:
      loadState.status === "loaded" && !hasSettlingHost && !hasSupportedHost && hasUnsupportedHost,
    isLoading:
      input.isLoading || loadState.status === "loading" || loadState.status === "connecting",
    isError: input.isError,
    error: input.error,
    isRefetching: input.isRefetching,
  };
}

export function useScheduleWorkbenchPlans(
  options?: UseScheduleWorkbenchPlansOptions,
): UseScheduleWorkbenchPlansResult {
  const enabled = options?.enabled ?? true;
  const poll = options?.poll ?? false;
  const hosts = useHosts();
  const runtime = getHostRuntimeStore();
  const isAppVisible = useAppVisible();

  const hostInputs = useMemo<ScheduleHostInput[]>(
    () => hosts.map((host) => ({ serverId: host.serverId, serverName: host.label })),
    [hosts],
  );
  const sortedServerIds = useMemo(
    () => hostInputs.map((host) => host.serverId).sort(),
    [hostInputs],
  );
  const { stateKey: hostStateKey, capabilities } = useEnabledHostWorkbenchCapabilities(
    hostInputs,
    enabled,
  );
  const shouldPoll = enabled && poll && isAppVisible;

  const query = useFetchQuery({
    queryKey: scheduleWorkbenchPlansQueryKey(sortedServerIds, hostStateKey),
    queryFn: () =>
      fetchAggregatedScheduleWorkbenchPlans({
        hosts: hostInputs,
        runtime,
        capabilities,
      }),
    dataShape: "list",
    staleTimeMs: 5_000,
    enabled,
    refetchOnMount: true,
    refetchInterval: shouldPoll
      ? (activeQuery) => plansPollInterval(activeQuery.state.data)
      : false,
  });

  const authoritative = useMemo(
    () =>
      resolveAuthoritativeWorkbenchPlans({
        data: query.data,
        isPlaceholderData: query.isPlaceholderData,
        capabilityByServerId: capabilities.byServerId,
      }),
    [capabilities.byServerId, query.data, query.isPlaceholderData],
  );

  const refetch = useCallback(() => {
    if (!enabled) {
      return;
    }
    void query.refetch();
  }, [enabled, query]);

  if (!enabled) {
    return buildDisabledPlansResult(refetch);
  }

  return buildEnabledPlansResult({
    data: query.data,
    authoritativePlans: authoritative.authoritativePlans,
    authoritativeServerIds: authoritative.authoritativeServerIds,
    capabilities,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    isRefetching: query.isRefetching,
    refetch,
  });
}

export interface UseScheduleWorkbenchRunsOptions {
  serverId: string | null;
  scheduleId: string | null;
  hostCapability: ScheduleWorkbenchHostCapability | null;
  enabled?: boolean;
  poll?: boolean;
}

export interface UseScheduleWorkbenchRunsResult {
  runs: ScheduleWorkbenchRun[];
  hasNextPage: boolean;
  isLoading: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  errorMessage: string | null;
  fetchNextPage: () => void;
  refetch: () => void;
}

interface ScheduleWorkbenchRunsPage {
  runs: ScheduleWorkbenchRun[];
  nextCursor: ScheduleWorkbenchCursor | null;
}

interface OlderRunsState {
  scopeKey: string;
  pages: ScheduleWorkbenchRun[][];
  nextCursor: ScheduleWorkbenchCursor | null;
  initializedFromTail: boolean;
  errorMessage: string | null;
}

const EMPTY_OLDER_STATE: OlderRunsState = {
  scopeKey: "",
  pages: [],
  nextCursor: null,
  initializedFromTail: false,
  errorMessage: null,
};

function runsPollInterval(page: ScheduleWorkbenchRunsPage | undefined): number {
  const hasRunning = page?.runs.some((run) => run.status === "running") ?? false;
  return hasRunning ? POLL_ACTIVE_RUN_MS : POLL_IDLE_MS;
}

function resolveCapabilityUnavailableMessage(
  capability: ScheduleWorkbenchHostCapability | null,
): string {
  return capability === "unsupported"
    ? "Host does not support schedule workbench"
    : "Host unavailable";
}

function appendOlderRunsPage(
  prev: OlderRunsState,
  capturedScope: string,
  response: { runs: ScheduleWorkbenchRun[]; nextCursor: ScheduleWorkbenchCursor | null },
): OlderRunsState {
  const base =
    prev.scopeKey === capturedScope ? prev : { ...EMPTY_OLDER_STATE, scopeKey: capturedScope };
  return {
    scopeKey: capturedScope,
    pages: [...base.pages, response.runs],
    nextCursor: response.nextCursor,
    initializedFromTail: true,
    errorMessage: null,
  };
}

function setOlderRunsError(
  prev: OlderRunsState,
  capturedScope: string,
  error: unknown,
): OlderRunsState {
  const base =
    prev.scopeKey === capturedScope ? prev : { ...EMPTY_OLDER_STATE, scopeKey: capturedScope };
  return {
    ...base,
    errorMessage: extractScheduleRpcErrorMessage(error),
  };
}

function markRunReadInOlderState(
  prev: OlderRunsState,
  scopeKey: string,
  runId: string,
): OlderRunsState {
  if (prev.scopeKey !== scopeKey || prev.pages.length === 0) {
    return prev;
  }
  let changed = false;
  const nextPages = prev.pages.map((page) => {
    const nextPage = markRunReadInList(page, runId);
    if (nextPage !== page) {
      changed = true;
    }
    return nextPage;
  });
  return changed ? { ...prev, pages: nextPages } : prev;
}

function mergeWorkbenchRuns(
  headRuns: ScheduleWorkbenchRun[],
  olderPages: ScheduleWorkbenchRun[][],
): ScheduleWorkbenchRun[] {
  return olderPages.length === 0 ? headRuns : deduplicateWorkbenchRuns([headRuns, ...olderPages]);
}

async function fetchRunsHeadPage(input: {
  runtime: ReturnType<typeof getHostRuntimeStore>;
  serverId: string | null;
  scheduleId: string | null;
}): Promise<ScheduleWorkbenchRunsPage> {
  if (!input.serverId || !input.scheduleId) {
    return { runs: EMPTY_RUNS, nextCursor: null };
  }
  const client = input.runtime.getClient(input.serverId);
  if (!client) {
    throw new Error("Host unavailable");
  }
  const response = await client.scheduleWorkbenchListRuns({
    scheduleId: input.scheduleId,
    limit: RUNS_PAGE_LIMIT,
  });
  return { runs: response.runs, nextCursor: response.nextCursor };
}

function resolveRunsErrorMessage(
  queryError: Error | null,
  olderErrorMessage: string | null,
): string | null {
  if (queryError) {
    return extractScheduleRpcErrorMessage(queryError);
  }
  return olderErrorMessage;
}

export function useScheduleWorkbenchRuns(
  options: UseScheduleWorkbenchRunsOptions,
): UseScheduleWorkbenchRunsResult {
  const { serverId, scheduleId, hostCapability, enabled = true, poll = false } = options;
  const runtime = getHostRuntimeStore();
  const isAppVisible = useAppVisible();
  const isActive = Boolean(enabled && serverId && scheduleId);
  const canQueryRuns = isActive && hostCapability === "supported";
  const scopeKey = isActive ? `${serverId}\u0000${scheduleId}` : "";
  const shouldPoll = canQueryRuns && poll && isAppVisible;

  const [olderState, setOlderState] = useState<OlderRunsState>(EMPTY_OLDER_STATE);
  const [isFetchingNextPage, setIsFetchingNextPage] = useState(false);
  const scopeKeyRef = useRef(scopeKey);
  const fetchingNextRef = useRef(false);
  scopeKeyRef.current = scopeKey;

  useEffect(() => {
    fetchingNextRef.current = false;
    setIsFetchingNextPage(false);
    setOlderState({ ...EMPTY_OLDER_STATE, scopeKey });
  }, [scopeKey]);

  useEffect(() => {
    if (!serverId || !scheduleId || !scopeKey) {
      return;
    }
    return subscribeWorkbenchRunReadPatch((patch) => {
      if (patch.serverId !== serverId || patch.scheduleId !== scheduleId) {
        return;
      }
      setOlderState((prev) => markRunReadInOlderState(prev, scopeKey, patch.runId));
    });
  }, [scheduleId, scopeKey, serverId]);

  const query = useFetchQuery<ScheduleWorkbenchRunsPage>({
    queryKey: scheduleWorkbenchRunsQueryKey(serverId ?? "", scheduleId ?? ""),
    // A previous page contains actionable workspace IDs from a different plan or host.
    dataShape: "value",
    staleTimeMs: 5_000,
    enabled: canQueryRuns,
    refetchOnMount: true,
    refetchInterval: shouldPoll ? (activeQuery) => runsPollInterval(activeQuery.state.data) : false,
    queryFn: () => fetchRunsHeadPage({ runtime, serverId, scheduleId }),
  });

  const effectiveOlder = olderState.scopeKey === scopeKey ? olderState : EMPTY_OLDER_STATE;
  const nextCursor = effectiveOlder.initializedFromTail
    ? effectiveOlder.nextCursor
    : (query.data?.nextCursor ?? null);

  const runs = useMemo(
    () => mergeWorkbenchRuns(query.data?.runs ?? EMPTY_RUNS, effectiveOlder.pages),
    [effectiveOlder.pages, query.data?.runs],
  );

  const fetchNextPage = useCallback(() => {
    if (!canQueryRuns || !serverId || !scheduleId || !nextCursor || fetchingNextRef.current) {
      return;
    }
    const client = runtime.getClient(serverId);
    if (!client) {
      return;
    }
    const capturedScope = scopeKey;
    fetchingNextRef.current = true;
    setIsFetchingNextPage(true);

    void (async () => {
      try {
        const response = await client.scheduleWorkbenchListRuns({
          scheduleId,
          cursor: nextCursor,
          limit: RUNS_PAGE_LIMIT,
        });
        if (scopeKeyRef.current !== capturedScope) {
          return;
        }
        const nextPageCursor = response.nextCursor;
        const pageDidAdvance =
          nextPageCursor &&
          (nextPageCursor.startedAt < nextCursor.startedAt ||
            (nextPageCursor.startedAt === nextCursor.startedAt &&
              nextPageCursor.runId < nextCursor.runId));
        setOlderState((prev) =>
          appendOlderRunsPage(prev, capturedScope, {
            ...response,
            nextCursor: pageDidAdvance ? nextPageCursor : null,
          }),
        );
      } catch (error) {
        if (scopeKeyRef.current !== capturedScope) {
          return;
        }
        setOlderState((prev) => setOlderRunsError(prev, capturedScope, error));
      } finally {
        if (scopeKeyRef.current === capturedScope) {
          fetchingNextRef.current = false;
          setIsFetchingNextPage(false);
        }
      }
    })();
  }, [canQueryRuns, nextCursor, runtime, scheduleId, scopeKey, serverId]);

  const refetch = useCallback(() => {
    if (canQueryRuns) {
      void query.refetch();
    }
  }, [canQueryRuns, query]);

  const errorMessage = resolveRunsErrorMessage(query.error, effectiveOlder.errorMessage);

  return {
    runs,
    hasNextPage: nextCursor !== null,
    isLoading: canQueryRuns && query.isLoading,
    isFetching: canQueryRuns && query.isFetching,
    isFetchingNextPage,
    isError: errorMessage !== null,
    errorMessage,
    fetchNextPage,
    refetch,
  };
}

export interface UseScheduleWorkbenchRunResultOptions {
  serverId: string | null;
  scheduleId: string | null;
  runId: string | null;
  runStatus?: ScheduleWorkbenchRun["status"] | null;
  hostCapability: ScheduleWorkbenchHostCapability | null;
  enabled?: boolean;
  view?: ScheduleWorkbenchRunResultView;
  poll?: boolean;
  pollIntervalMs?: number;
}

export interface UseScheduleWorkbenchRunResultState {
  resultKey: string | null;
  state: ScheduleRunResult["state"] | null;
  source: ScheduleRunResult["source"];
  text: string;
  loadedBytes: number;
  totalBytes: number;
  nextOffset: number | null;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  errorMessage: string | null;
  loadMore: () => Promise<void>;
  reload: () => Promise<void>;
}

export interface RunResultSnapshot {
  ownerKey: string | null;
  generation: number;
  state: ScheduleRunResult["state"] | null;
  source: ScheduleRunResult["source"];
  text: string;
  loadedBytes: number;
  totalBytes: number;
  nextOffset: number | null;
  isLoading: boolean;
  isLoadingMore: boolean;
  errorMessage: string | null;
}

interface BoundResultCursor {
  ownerKey: string;
  generation: number;
  offset: number;
}

export const EMPTY_RUN_RESULT_SNAPSHOT: RunResultSnapshot = {
  ownerKey: null,
  generation: 0,
  state: null,
  source: null,
  text: "",
  loadedBytes: 0,
  totalBytes: 0,
  nextOffset: null,
  isLoading: false,
  isLoadingMore: false,
  errorMessage: null,
};

const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
  if (textEncoder) {
    return textEncoder.encode(text).length;
  }
  return text.length;
}

function resolveInitialLoadedBytes(result: ScheduleRunResult, chunkText: string): number {
  if (result.nextOffset !== null) {
    return result.nextOffset;
  }
  if (result.totalBytes > 0) {
    return result.totalBytes;
  }
  return utf8ByteLength(chunkText);
}

function makeBoundCursor(
  ownerKey: string,
  generation: number,
  offset: number | null,
): BoundResultCursor | null {
  if (offset === null) {
    return null;
  }
  return { ownerKey, generation, offset };
}

function resolveActiveBoundCursor(input: {
  targetKey: string | null;
  activeKey: string | null;
  generation: number;
  cursor: BoundResultCursor | null;
  inFlight: BoundResultCursor | null;
}): BoundResultCursor | null {
  if (
    input.targetKey === null ||
    input.activeKey !== input.targetKey ||
    input.cursor === null ||
    input.inFlight !== null ||
    input.cursor.ownerKey !== input.targetKey ||
    input.cursor.generation !== input.generation
  ) {
    return null;
  }
  return input.cursor;
}

function beginRunResultLoadMore(
  prev: RunResultSnapshot,
  input: { ownerKey: string; generation: number },
): RunResultSnapshot {
  if (prev.ownerKey !== input.ownerKey || prev.generation !== input.generation) {
    return prev;
  }
  return { ...prev, isLoadingMore: true, errorMessage: null };
}

export function beginRunResultInitialLoad(ownerKey: string, generation: number): RunResultSnapshot {
  return {
    ...EMPTY_RUN_RESULT_SNAPSHOT,
    ownerKey,
    generation,
    isLoading: true,
  };
}

export function applyRunResultInitialSuccess(
  prev: RunResultSnapshot,
  input: { ownerKey: string; generation: number; result: ScheduleRunResult },
): RunResultSnapshot {
  if (prev.ownerKey !== input.ownerKey || prev.generation !== input.generation) {
    return prev;
  }
  const chunkText = input.result.text ?? "";
  return {
    ownerKey: input.ownerKey,
    generation: input.generation,
    state: input.result.state,
    source: input.result.source,
    text: chunkText,
    loadedBytes: resolveInitialLoadedBytes(input.result, chunkText),
    totalBytes: input.result.totalBytes,
    nextOffset: input.result.nextOffset,
    isLoading: false,
    isLoadingMore: false,
    errorMessage: null,
  };
}

export function applyRunResultPageSuccess(
  prev: RunResultSnapshot,
  input: { ownerKey: string; generation: number; result: ScheduleRunResult },
): RunResultSnapshot {
  if (prev.ownerKey !== input.ownerKey || prev.generation !== input.generation) {
    return prev;
  }
  const chunkText = input.result.text ?? "";
  const nextLoadedBytes = input.result.nextOffset ?? input.result.totalBytes;
  return {
    ...prev,
    state: input.result.state,
    source: input.result.source,
    text: prev.text + chunkText,
    loadedBytes: nextLoadedBytes,
    totalBytes: input.result.totalBytes,
    nextOffset: input.result.nextOffset,
    isLoadingMore: false,
    errorMessage: null,
  };
}

function buildRunResultRequest(input: {
  scheduleId: string;
  runId: string;
  offset: number;
  view: ScheduleWorkbenchRunResultView;
}) {
  if (input.view === "timeline") {
    return {
      scheduleId: input.scheduleId,
      runId: input.runId,
      offset: input.offset,
      view: "timeline" as const,
    };
  }
  return {
    scheduleId: input.scheduleId,
    runId: input.runId,
    offset: input.offset,
  };
}

async function fetchMergedResultChunks(input: {
  client: DaemonClient;
  scheduleId: string;
  runId: string;
  view: ScheduleWorkbenchRunResultView;
  maxChunks: number;
  isCurrent: () => boolean;
}): Promise<{ result: ScheduleRunResult; loadedBytes: number; chunksFetched: number } | null> {
  let nextOffset: number | null = 0;
  let combinedText = "";
  let lastResult: ScheduleRunResult | null = null;
  let chunksFetched = 0;

  while (nextOffset !== null && chunksFetched < input.maxChunks) {
    const response = await input.client.scheduleWorkbenchGetRunResult(
      buildRunResultRequest({
        scheduleId: input.scheduleId,
        runId: input.runId,
        offset: nextOffset,
        view: input.view,
      }),
    );
    if (!input.isCurrent()) {
      return null;
    }
    chunksFetched += 1;
    lastResult = response.result;
    combinedText += response.result.text ?? "";
    nextOffset = response.result.nextOffset;
    if (response.result.state !== "available") {
      break;
    }
  }

  if (!lastResult) {
    return null;
  }
  const mergedResult: ScheduleRunResult = {
    ...lastResult,
    text: combinedText.length > 0 ? combinedText : lastResult.text,
    nextOffset,
  };
  return {
    result: mergedResult,
    loadedBytes: resolveInitialLoadedBytes(mergedResult, combinedText),
    chunksFetched: Math.max(1, chunksFetched),
  };
}

export function applyRunResultPollSuccess(
  prev: RunResultSnapshot,
  input: {
    ownerKey: string;
    generation: number;
    result: ScheduleRunResult;
    loadedBytes?: number;
  },
): RunResultSnapshot {
  if (prev.ownerKey !== input.ownerKey || prev.generation !== input.generation) {
    return prev;
  }
  const chunkText = input.result.text ?? "";
  return {
    ownerKey: input.ownerKey,
    generation: input.generation,
    state: input.result.state,
    source: input.result.source,
    text: chunkText,
    loadedBytes: input.loadedBytes ?? resolveInitialLoadedBytes(input.result, chunkText),
    totalBytes: input.result.totalBytes,
    nextOffset: input.result.nextOffset,
    isLoading: false,
    isLoadingMore: false,
    errorMessage: null,
  };
}

export function applyRunResultError(
  prev: RunResultSnapshot,
  input: { ownerKey: string; generation: number; errorMessage: string },
): RunResultSnapshot {
  if (prev.ownerKey !== input.ownerKey || prev.generation !== input.generation) {
    return prev;
  }
  return {
    ...prev,
    isLoading: false,
    isLoadingMore: false,
    errorMessage: input.errorMessage,
  };
}

export function selectBoundRunResult(
  snapshot: RunResultSnapshot,
  targetKey: string | null,
): Omit<UseScheduleWorkbenchRunResultState, "loadMore" | "reload"> {
  const matchesTarget = targetKey !== null && snapshot.ownerKey === targetKey;
  return {
    resultKey: matchesTarget ? snapshot.ownerKey : null,
    state: matchesTarget ? snapshot.state : null,
    source: matchesTarget ? snapshot.source : null,
    text: matchesTarget ? snapshot.text : "",
    loadedBytes: matchesTarget ? snapshot.loadedBytes : 0,
    totalBytes: matchesTarget ? snapshot.totalBytes : 0,
    nextOffset: matchesTarget ? snapshot.nextOffset : null,
    hasMore: matchesTarget && snapshot.nextOffset !== null,
    isLoading: matchesTarget ? snapshot.isLoading : targetKey !== null,
    isLoadingMore: matchesTarget && snapshot.isLoadingMore,
    errorMessage: matchesTarget ? snapshot.errorMessage : null,
  };
}

export function useScheduleWorkbenchRunResult(
  options: UseScheduleWorkbenchRunResultOptions,
): UseScheduleWorkbenchRunResultState {
  const {
    serverId,
    scheduleId,
    runId,
    runStatus = null,
    hostCapability,
    enabled = true,
    view = "default",
    poll = false,
    pollIntervalMs = POLL_LIVE_TIMELINE_MS,
  } = options;
  const runtime = getHostRuntimeStore();
  const isAppVisible = useAppVisible();

  const targetKey =
    enabled && serverId && scheduleId && runId
      ? scheduleRunResultCompositeKey(serverId, scheduleId, runId, view)
      : null;

  const [snapshot, setSnapshot] = useState<RunResultSnapshot>(EMPTY_RUN_RESULT_SNAPSHOT);

  const activeKeyRef = useRef<string | null>(targetKey);
  const snapshotRef = useRef<RunResultSnapshot>(snapshot);
  const generationRef = useRef(0);
  const inFlightRef = useRef<BoundResultCursor | null>(null);
  const cursorRef = useRef<BoundResultCursor | null>(null);
  const loadedChunksRef = useRef(1);
  const pendingInitialTargetKeyRef = useRef<string | null>(null);
  const prevRunStatusRef = useRef<ScheduleWorkbenchRun["status"] | null>(runStatus);
  const prevTargetKeyRef = useRef<string | null>(null);
  const prevCapabilityRef = useRef<ScheduleWorkbenchHostCapability | null>(hostCapability);

  activeKeyRef.current = targetKey;
  snapshotRef.current = snapshot;

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      inFlightRef.current = null;
      cursorRef.current = null;
      loadedChunksRef.current = 1;
      pendingInitialTargetKeyRef.current = null;
      prevTargetKeyRef.current = null;
    };
  }, []);

  const fetchInitial = useCallback(async () => {
    if (!enabled || !serverId || !scheduleId || !runId || !targetKey) {
      return;
    }
    const capturedKey = targetKey;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    cursorRef.current = null;
    loadedChunksRef.current = 1;
    inFlightRef.current = { ownerKey: capturedKey, generation, offset: 0 };
    pendingInitialTargetKeyRef.current = null;

    setSnapshot(beginRunResultInitialLoad(capturedKey, generation));

    if (hostCapability !== "supported") {
      inFlightRef.current = null;
      setSnapshot((prev) =>
        applyRunResultError(prev, {
          ownerKey: capturedKey,
          generation,
          errorMessage: resolveCapabilityUnavailableMessage(hostCapability),
        }),
      );
      return;
    }

    const client = runtime.getClient(serverId);
    if (!client) {
      inFlightRef.current = null;
      setSnapshot((prev) =>
        applyRunResultError(prev, {
          ownerKey: capturedKey,
          generation,
          errorMessage: "Host unavailable",
        }),
      );
      return;
    }

    try {
      const response = await client.scheduleWorkbenchGetRunResult(
        buildRunResultRequest({ scheduleId, runId, offset: 0, view }),
      );
      if (activeKeyRef.current !== capturedKey || generationRef.current !== generation) {
        return;
      }
      cursorRef.current =
        response.result.nextOffset !== null
          ? { ownerKey: capturedKey, generation, offset: response.result.nextOffset }
          : null;
      setSnapshot((prev) =>
        applyRunResultInitialSuccess(prev, {
          ownerKey: capturedKey,
          generation,
          result: response.result,
        }),
      );
    } catch (error) {
      if (activeKeyRef.current !== capturedKey || generationRef.current !== generation) {
        return;
      }
      setSnapshot((prev) =>
        applyRunResultError(prev, {
          ownerKey: capturedKey,
          generation,
          errorMessage: extractScheduleRpcErrorMessage(error),
        }),
      );
    } finally {
      if (activeKeyRef.current === capturedKey && generationRef.current === generation) {
        inFlightRef.current = null;
      }
    }
  }, [enabled, hostCapability, runId, runtime, scheduleId, serverId, targetKey, view]);

  const refreshSilent = useCallback(async () => {
    const canRefresh =
      Boolean(enabled && serverId && scheduleId && runId && targetKey) &&
      hostCapability === "supported" &&
      inFlightRef.current === null;
    if (!canRefresh || !serverId || !scheduleId || !runId || !targetKey) {
      return;
    }
    const client = runtime.getClient(serverId);
    if (!client) {
      return;
    }

    const capturedKey = targetKey;
    const capturedGeneration = generationRef.current;
    const isCurrent = () =>
      activeKeyRef.current === capturedKey && generationRef.current === capturedGeneration;
    inFlightRef.current = { ownerKey: capturedKey, generation: capturedGeneration, offset: 0 };

    try {
      const merged = await fetchMergedResultChunks({
        client,
        scheduleId,
        runId,
        view,
        maxChunks: Math.max(1, loadedChunksRef.current),
        isCurrent,
      });
      if (!merged) {
        return;
      }
      loadedChunksRef.current = merged.chunksFetched;
      cursorRef.current = makeBoundCursor(
        capturedKey,
        capturedGeneration,
        merged.result.nextOffset,
      );
      setSnapshot((prev) =>
        applyRunResultPollSuccess(prev, {
          ownerKey: capturedKey,
          generation: capturedGeneration,
          result: merged.result,
          loadedBytes: merged.loadedBytes,
        }),
      );
    } catch (error) {
      if (isCurrent()) {
        setSnapshot((prev) =>
          applyRunResultError(prev, {
            ownerKey: capturedKey,
            generation: capturedGeneration,
            errorMessage: extractScheduleRpcErrorMessage(error),
          }),
        );
      }
    } finally {
      if (isCurrent()) {
        inFlightRef.current = null;
      }
    }
  }, [enabled, hostCapability, runId, runtime, scheduleId, serverId, targetKey, view]);

  useEffect(() => {
    const targetChanged = prevTargetKeyRef.current !== targetKey;
    const statusFinished =
      !targetChanged &&
      prevRunStatusRef.current === "running" &&
      runStatus !== null &&
      runStatus !== "running";
    const becameSupported =
      !targetChanged && prevCapabilityRef.current !== "supported" && hostCapability === "supported";

    prevTargetKeyRef.current = targetKey;
    prevRunStatusRef.current = runStatus;
    prevCapabilityRef.current = hostCapability;

    if (!targetKey) {
      generationRef.current += 1;
      inFlightRef.current = null;
      cursorRef.current = null;
      loadedChunksRef.current = 1;
      pendingInitialTargetKeyRef.current = null;
      setSnapshot(EMPTY_RUN_RESULT_SNAPSHOT);
      return;
    }

    if (targetChanged) {
      generationRef.current += 1;
      inFlightRef.current = null;
      cursorRef.current = null;
      loadedChunksRef.current = 1;
      pendingInitialTargetKeyRef.current = targetKey;
      setSnapshot(EMPTY_RUN_RESULT_SNAPSHOT);
    } else if (statusFinished) {
      pendingInitialTargetKeyRef.current = targetKey;
    }

    if (hostCapability === "connecting") {
      return;
    }

    if (
      statusFinished &&
      view === "timeline" &&
      hostCapability === "supported" &&
      snapshotRef.current.ownerKey === targetKey &&
      snapshotRef.current.text.length > 0
    ) {
      pendingInitialTargetKeyRef.current = null;
      void refreshSilent();
      return;
    }

    const hasPendingInitial = pendingInitialTargetKeyRef.current === targetKey;
    if (targetChanged || statusFinished || becameSupported || hasPendingInitial) {
      void fetchInitial();
    }
  }, [fetchInitial, hostCapability, refreshSilent, runStatus, targetKey, view]);

  const shouldPollLive = Boolean(
    targetKey && poll && isAppVisible && hostCapability === "supported" && runStatus === "running",
  );

  useEffect(() => {
    if (!shouldPollLive) {
      return;
    }
    const timer = setInterval(() => {
      void refreshSilent();
    }, pollIntervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [pollIntervalMs, refreshSilent, shouldPollLive]);

  const loadMore = useCallback(async () => {
    const cursor = resolveActiveBoundCursor({
      targetKey,
      activeKey: activeKeyRef.current,
      generation: generationRef.current,
      cursor: cursorRef.current,
      inFlight: inFlightRef.current,
    });
    if (!cursor || !serverId || !scheduleId || !runId || hostCapability === "connecting") {
      return;
    }
    const {
      ownerKey: capturedKey,
      generation: capturedGeneration,
      offset: capturedOffset,
    } = cursor;

    const client = hostCapability === "supported" ? runtime.getClient(serverId) : null;
    if (!client) {
      setSnapshot((prev) =>
        applyRunResultError(prev, {
          ownerKey: capturedKey,
          generation: capturedGeneration,
          errorMessage: resolveCapabilityUnavailableMessage(hostCapability),
        }),
      );
      return;
    }

    inFlightRef.current = cursor;
    setSnapshot((prev) =>
      beginRunResultLoadMore(prev, { ownerKey: capturedKey, generation: capturedGeneration }),
    );

    try {
      const response = await client.scheduleWorkbenchGetRunResult(
        buildRunResultRequest({ scheduleId, runId, offset: capturedOffset, view }),
      );
      if (activeKeyRef.current !== capturedKey || generationRef.current !== capturedGeneration) {
        return;
      }
      loadedChunksRef.current += 1;
      cursorRef.current = makeBoundCursor(
        capturedKey,
        capturedGeneration,
        response.result.nextOffset,
      );
      setSnapshot((prev) =>
        applyRunResultPageSuccess(prev, {
          ownerKey: capturedKey,
          generation: capturedGeneration,
          result: response.result,
        }),
      );
    } catch (error) {
      if (activeKeyRef.current === capturedKey && generationRef.current === capturedGeneration) {
        setSnapshot((prev) =>
          applyRunResultError(prev, {
            ownerKey: capturedKey,
            generation: capturedGeneration,
            errorMessage: extractScheduleRpcErrorMessage(error),
          }),
        );
      }
    } finally {
      if (activeKeyRef.current === capturedKey && generationRef.current === capturedGeneration) {
        inFlightRef.current = null;
      }
    }
  }, [hostCapability, runId, runtime, scheduleId, serverId, targetKey, view]);

  const bound = selectBoundRunResult(snapshot, targetKey);
  return {
    ...bound,
    loadMore,
    reload: fetchInitial,
  };
}

export interface UseAutoMarkScheduleRunReadOptions {
  serverId: string;
  scheduleId: string;
  run: ScheduleWorkbenchRun | null;
  hostCapability: ScheduleWorkbenchHostCapability | null;
  supportsReadState: boolean;
  isExplicitlyOpened: boolean;
  isReaderVisible: boolean;
  isDetailLoaded: boolean;
  attemptVersion: number;
}

export function useAutoMarkScheduleRunRead(options: UseAutoMarkScheduleRunReadOptions): void {
  const {
    serverId,
    scheduleId,
    run,
    hostCapability,
    supportsReadState,
    isExplicitlyOpened,
    isReaderVisible,
    isDetailLoaded,
    attemptVersion,
  } = options;
  const queryClient = useQueryClient();
  const isAppVisible = useAppVisible();
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const attemptedKeyRef = useRef<string | null>(null);

  const runId = run?.runId ?? null;
  const isUnread = run ? isScheduleWorkbenchRunUnread(run, supportsReadState) : false;
  const runKey = runId ? scheduleRunCompositeKey(serverId, scheduleId, runId) : null;

  useEffect(() => {
    if (!runKey) {
      attemptedKeyRef.current = null;
      return;
    }
    if (attemptedKeyRef.current && !attemptedKeyRef.current.startsWith(`${runKey}::`)) {
      attemptedKeyRef.current = null;
    }
  }, [runKey]);

  useEffect(() => {
    if (
      !supportsReadState ||
      hostCapability !== "supported" ||
      !isExplicitlyOpened ||
      !isReaderVisible ||
      !isAppVisible ||
      !isDetailLoaded ||
      !runId ||
      !runKey ||
      !isUnread
    ) {
      return;
    }
    const attemptKey = `${runKey}::${attemptVersion}`;
    if (inFlightKeysRef.current.has(runKey) || attemptedKeyRef.current === attemptKey) {
      return;
    }
    const client =
      getHostRuntimeStore().getClient(serverId) ??
      useSessionStore.getState().sessions[serverId]?.client ??
      null;
    if (!client) {
      return;
    }

    inFlightKeysRef.current.add(runKey);
    attemptedKeyRef.current = attemptKey;

    void (async () => {
      try {
        await client.markScheduleWorkbenchRunRead({ scheduleId, runId });
        applyScheduleWorkbenchRunReadToCaches(queryClient, { serverId, scheduleId, runId });
      } catch {
        // Keep the run unread when the RPC fails; switching away and back or reloading retries.
      } finally {
        inFlightKeysRef.current.delete(runKey);
      }
    })();
  }, [
    attemptVersion,
    hostCapability,
    isAppVisible,
    isDetailLoaded,
    isExplicitlyOpened,
    isReaderVisible,
    isUnread,
    queryClient,
    runId,
    runKey,
    scheduleId,
    serverId,
    supportsReadState,
  ]);
}

export interface UpdateWorkbenchPlanInput {
  serverId: string;
  scheduleId: string;
  name?: string | null;
  prompt?: string;
  cadence?: ScheduleCadence;
  newAgentConfig?: UpdateScheduleNewAgentConfig;
  maxRuns?: number | null;
  expiresAt?: string | null;
}

export interface CreateWorkbenchPlanInput {
  serverId: string;
  input: Omit<CreateScheduleOptions, "requestId">;
}

export interface UseScheduleWorkbenchMutationsResult {
  startRun: (input: { serverId: string; scheduleId: string }) => Promise<{ runId: string }>;
  updatePlan: (input: UpdateWorkbenchPlanInput) => Promise<{ plan: ScheduleWorkbenchPlan }>;
  createPlan: (input: CreateWorkbenchPlanInput) => Promise<{ schedule: ScheduleSummary }>;
  pausePlan: (input: { serverId: string; scheduleId: string }) => Promise<void>;
  resumePlan: (input: { serverId: string; scheduleId: string }) => Promise<void>;
  deletePlan: (input: { serverId: string; scheduleId: string }) => Promise<void>;
  isStartingRun: boolean;
  isUpdatingPlan: boolean;
  isCreatingPlan: boolean;
  isPausingPlan: boolean;
  isResumingPlan: boolean;
  isDeletingPlan: boolean;
}

function requireHostClient(serverId: string, unavailableMessage: string): DaemonClient {
  const client =
    getHostRuntimeStore().getClient(serverId) ??
    useSessionStore.getState().sessions[serverId]?.client ??
    null;
  if (!client) {
    throw new Error(unavailableMessage);
  }
  return client;
}

export function useScheduleWorkbenchMutations(): UseScheduleWorkbenchMutationsResult {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  const invalidateAll = useCallback(
    (target?: { serverId: string; scheduleId?: string }) => {
      void queryClient.invalidateQueries({ queryKey: scheduleWorkbenchPlansQueryBaseKey });
      void queryClient.invalidateQueries({ queryKey: schedulesQueryBaseKey });
      if (target?.scheduleId) {
        void queryClient.invalidateQueries({
          queryKey: scheduleWorkbenchRunsQueryKey(target.serverId, target.scheduleId),
        });
      } else {
        void queryClient.invalidateQueries({ queryKey: scheduleWorkbenchRunsQueryBaseKey });
      }
    },
    [queryClient],
  );

  const startRunMutation = useMutation({
    mutationFn: async (input: { serverId: string; scheduleId: string }) => {
      const client = requireHostClient(input.serverId, t("common.errors.daemonClientUnavailable"));
      return client.scheduleWorkbenchStartRun({ scheduleId: input.scheduleId });
    },
    onSettled: (_data, _error, variables) => {
      invalidateAll(variables);
    },
  });

  const updatePlanMutation = useMutation({
    mutationFn: async (input: UpdateWorkbenchPlanInput) => {
      const client = requireHostClient(input.serverId, t("common.errors.daemonClientUnavailable"));
      const { serverId: _serverId, ...payload } = input;
      return client.scheduleWorkbenchUpdatePlan(payload);
    },
    onSuccess: (data, variables) => {
      queryClient.setQueriesData<FetchScheduleWorkbenchPlansState>(
        { queryKey: scheduleWorkbenchPlansQueryBaseKey },
        (current) => {
          if (!current || current.status !== "loaded") {
            return current;
          }
          return {
            ...current,
            plans: current.plans.map((entry) =>
              entry.serverId === variables.serverId && entry.plan.id === variables.scheduleId
                ? { ...entry, plan: data.plan }
                : entry,
            ),
          };
        },
      );
    },
    onSettled: (_data, _error, variables) => {
      invalidateAll({ serverId: variables.serverId, scheduleId: variables.scheduleId });
    },
  });

  const createPlanMutation = useMutation({
    mutationFn: async ({ serverId, input }: CreateWorkbenchPlanInput) => {
      const client = requireHostClient(serverId, t("common.errors.daemonClientUnavailable"));
      const response = await client.scheduleCreate(input);
      if (response.error || !response.schedule) {
        throw new Error(response.error ?? "Failed to create schedule");
      }
      return { schedule: response.schedule };
    },
    onSettled: () => {
      invalidateAll();
    },
  });

  const pausePlanMutation = useMutation({
    mutationFn: async (input: { serverId: string; scheduleId: string }) => {
      const client = requireHostClient(input.serverId, t("common.errors.daemonClientUnavailable"));
      const response = await client.schedulePause({ id: input.scheduleId });
      if (response.error) {
        throw new Error(response.error);
      }
    },
    onSettled: (_data, _error, variables) => {
      invalidateAll(variables);
    },
  });

  const resumePlanMutation = useMutation({
    mutationFn: async (input: { serverId: string; scheduleId: string }) => {
      const client = requireHostClient(input.serverId, t("common.errors.daemonClientUnavailable"));
      const response = await client.scheduleResume({ id: input.scheduleId });
      if (response.error) {
        throw new Error(response.error);
      }
    },
    onSettled: (_data, _error, variables) => {
      invalidateAll(variables);
    },
  });

  const deletePlanMutation = useMutation({
    mutationFn: async (input: { serverId: string; scheduleId: string }) => {
      const client = requireHostClient(input.serverId, t("common.errors.daemonClientUnavailable"));
      const response = await client.scheduleDelete({ id: input.scheduleId });
      if (response.error) {
        throw new Error(response.error);
      }
    },
    onSuccess: (_data, variables) => {
      queryClient.setQueriesData<FetchScheduleWorkbenchPlansState>(
        { queryKey: scheduleWorkbenchPlansQueryBaseKey },
        (current) => {
          if (!current || current.status !== "loaded") {
            return current;
          }
          return {
            ...current,
            plans: current.plans.filter(
              (entry) =>
                !(entry.serverId === variables.serverId && entry.plan.id === variables.scheduleId),
            ),
          };
        },
      );
      queryClient.setQueriesData<FetchAggregatedSchedulesState>(
        { queryKey: schedulesQueryBaseKey },
        (current) => {
          if (!current || current.status !== "loaded") {
            return current;
          }
          return {
            ...current,
            data: current.data.filter(
              (schedule) =>
                !(schedule.serverId === variables.serverId && schedule.id === variables.scheduleId),
            ),
          };
        },
      );
    },
    onSettled: (_data, _error, variables) => {
      invalidateAll(variables);
    },
  });

  const startRun = useCallback(
    (input: { serverId: string; scheduleId: string }) => startRunMutation.mutateAsync(input),
    [startRunMutation],
  );

  const updatePlan = useCallback(
    (input: UpdateWorkbenchPlanInput) => updatePlanMutation.mutateAsync(input),
    [updatePlanMutation],
  );

  const createPlan = useCallback(
    (input: CreateWorkbenchPlanInput) => createPlanMutation.mutateAsync(input),
    [createPlanMutation],
  );

  const pausePlan = useCallback(
    (input: { serverId: string; scheduleId: string }) => pausePlanMutation.mutateAsync(input),
    [pausePlanMutation],
  );

  const resumePlan = useCallback(
    (input: { serverId: string; scheduleId: string }) => resumePlanMutation.mutateAsync(input),
    [resumePlanMutation],
  );

  const deletePlan = useCallback(
    (input: { serverId: string; scheduleId: string }) => deletePlanMutation.mutateAsync(input),
    [deletePlanMutation],
  );

  return {
    startRun,
    updatePlan,
    createPlan,
    pausePlan,
    resumePlan,
    deletePlan,
    isStartingRun: startRunMutation.isPending,
    isUpdatingPlan: updatePlanMutation.isPending,
    isCreatingPlan: createPlanMutation.isPending,
    isPausingPlan: pausePlanMutation.isPending,
    isResumingPlan: resumePlanMutation.isPending,
    isDeletingPlan: deletePlanMutation.isPending,
  };
}

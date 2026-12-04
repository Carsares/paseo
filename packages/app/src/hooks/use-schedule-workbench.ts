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
  type ScheduleHostError,
  type ScheduleHostInput,
} from "@/schedules/aggregated-schedules";
import {
  deduplicateWorkbenchRuns,
  extractScheduleRpcErrorMessage,
  fetchAggregatedScheduleWorkbenchPlans,
  scheduleWorkbenchPlansQueryBaseKey,
  scheduleWorkbenchPlansQueryKey,
  scheduleWorkbenchRunsQueryBaseKey,
  scheduleWorkbenchRunsQueryKey,
  type FetchScheduleWorkbenchPlansState,
  type ScheduleWorkbenchLoadState,
  type ScheduleWorkbenchPlanEntry,
} from "@/schedules/schedule-workbench-queries";
import { useSessionStore } from "@/stores/session-store";

export type { ScheduleWorkbenchLoadState, ScheduleWorkbenchPlanEntry };

const EMPTY_PLANS: ScheduleWorkbenchPlanEntry[] = [];
const EMPTY_HOST_ERRORS: ScheduleHostError[] = [];
const EMPTY_UNSUPPORTED_HOSTS: ScheduleHostInput[] = [];
const EMPTY_SERVER_IDS: string[] = [];
const EMPTY_RUNS: ScheduleWorkbenchRun[] = [];

const POLL_ACTIVE_RUN_MS = 5_000;
const POLL_IDLE_MS = 20_000;
const RUNS_PAGE_LIMIT = 20;

export interface UseScheduleWorkbenchPlansOptions {
  enabled?: boolean;
  poll?: boolean;
}

export interface UseScheduleWorkbenchPlansResult {
  plans: ScheduleWorkbenchPlanEntry[];
  refetch: () => void;
  loadState: ScheduleWorkbenchLoadState;
  hostErrors: ScheduleHostError[];
  unsupportedHosts: ScheduleHostInput[];
  supportedServerIds: string[];
  hasSupportedHost: boolean;
  hasUnsupportedHost: boolean;
  allConnectedHostsUnsupported: boolean;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  isRefetching: boolean;
}

const NOOP_UNSUBSCRIBE = () => {};

function encodeFeatureFlag(flag: boolean | undefined): string {
  if (flag === true) {
    return "1";
  }
  if (flag === false) {
    return "0";
  }
  return "?";
}

function useEnabledHostWorkbenchStateKey(serverIds: readonly string[], enabled: boolean): string {
  const runtime = getHostRuntimeStore();

  const subscribeRuntime = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) {
        return NOOP_UNSUBSCRIBE;
      }
      return runtime.subscribeAll(onStoreChange);
    },
    [enabled, runtime],
  );

  const readRuntimeKey = useCallback(() => {
    if (!enabled) {
      return "disabled";
    }
    return serverIds
      .map((serverId) => {
        const status = runtime.getSnapshot(serverId)?.connectionStatus ?? "connecting";
        const client = runtime.getClient(serverId);
        const supported = client?.supportsScheduleWorkbench() === true ? "1" : "0";
        return `${serverId}:${status}:${supported}`;
      })
      .join("|");
  }, [enabled, runtime, serverIds]);

  const runtimeKey = useSyncExternalStore(subscribeRuntime, readRuntimeKey, readRuntimeKey);

  const subscribeSessions = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) {
        return NOOP_UNSUBSCRIBE;
      }
      return useSessionStore.subscribe(onStoreChange);
    },
    [enabled],
  );

  const readFeatureKey = useCallback(() => {
    if (!enabled) {
      return "disabled";
    }
    const sessions = useSessionStore.getState().sessions;
    return serverIds
      .map(
        (serverId) =>
          `${serverId}:${encodeFeatureFlag(sessions[serverId]?.serverInfo?.features?.scheduleWorkbench)}`,
      )
      .join("|");
  }, [enabled, serverIds]);

  const featureKey = useSyncExternalStore(subscribeSessions, readFeatureKey, readFeatureKey);

  return `${runtimeKey}::${featureKey}`;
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
    refetch,
    loadState: { status: "loading" },
    hostErrors: EMPTY_HOST_ERRORS,
    unsupportedHosts: EMPTY_UNSUPPORTED_HOSTS,
    supportedServerIds: EMPTY_SERVER_IDS,
    hasSupportedHost: false,
    hasUnsupportedHost: false,
    allConnectedHostsUnsupported: false,
    isLoading: false,
    isError: false,
    error: null,
    isRefetching: false,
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
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  isRefetching: boolean;
  refetch: () => void;
}): UseScheduleWorkbenchPlansResult {
  const loadState = derivePlansLoadState(input.data);
  const plans = input.data?.status === "loaded" ? input.data.plans : EMPTY_PLANS;
  const hostErrors = input.data?.status === "loaded" ? input.data.hostErrors : EMPTY_HOST_ERRORS;
  const unsupportedHosts = input.data?.unsupportedHosts ?? EMPTY_UNSUPPORTED_HOSTS;
  const supportedServerIds = input.data?.supportedServerIds ?? EMPTY_SERVER_IDS;
  const hasSupportedHost = supportedServerIds.length > 0;
  const hasUnsupportedHost = unsupportedHosts.length > 0;

  return {
    plans,
    refetch: input.refetch,
    loadState,
    hostErrors,
    unsupportedHosts,
    supportedServerIds,
    hasSupportedHost,
    hasUnsupportedHost,
    allConnectedHostsUnsupported:
      loadState.status === "loaded" && !hasSupportedHost && hasUnsupportedHost,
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
  const hostStateKey = useEnabledHostWorkbenchStateKey(sortedServerIds, enabled);
  const shouldPoll = enabled && poll && isAppVisible;

  const query = useFetchQuery({
    queryKey: scheduleWorkbenchPlansQueryKey(sortedServerIds, hostStateKey),
    queryFn: () => fetchAggregatedScheduleWorkbenchPlans({ hosts: hostInputs, runtime }),
    dataShape: "list",
    staleTimeMs: 5_000,
    enabled,
    refetchOnMount: true,
    refetchInterval: shouldPoll
      ? (activeQuery) => plansPollInterval(activeQuery.state.data)
      : false,
  });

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
  enabled?: boolean;
  poll?: boolean;
}

export interface UseScheduleWorkbenchRunsResult {
  runs: ScheduleWorkbenchRun[];
  hasNextPage: boolean;
  isLoading: boolean;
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

export function useScheduleWorkbenchRuns(
  options: UseScheduleWorkbenchRunsOptions,
): UseScheduleWorkbenchRunsResult {
  const { serverId, scheduleId, enabled = true, poll = false } = options;
  const runtime = getHostRuntimeStore();
  const isAppVisible = useAppVisible();
  const isActive = Boolean(enabled && serverId && scheduleId);
  const scopeKey = isActive ? `${serverId}\u0000${scheduleId}` : "";
  const shouldPoll = isActive && poll && isAppVisible;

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

  const query = useFetchQuery<ScheduleWorkbenchRunsPage>({
    queryKey: scheduleWorkbenchRunsQueryKey(serverId ?? "", scheduleId ?? ""),
    // A previous page contains actionable workspace IDs from a different plan or host.
    dataShape: "value",
    staleTimeMs: 5_000,
    enabled: isActive,
    refetchOnMount: true,
    refetchInterval: shouldPoll ? (activeQuery) => runsPollInterval(activeQuery.state.data) : false,
    queryFn: async (): Promise<ScheduleWorkbenchRunsPage> => {
      if (!serverId || !scheduleId) {
        return { runs: EMPTY_RUNS, nextCursor: null };
      }
      const client = runtime.getClient(serverId);
      if (!client || !client.supportsScheduleWorkbench()) {
        throw new Error("Host does not support schedule workbench");
      }
      const response = await client.scheduleWorkbenchListRuns({
        scheduleId,
        limit: RUNS_PAGE_LIMIT,
      });
      return { runs: response.runs, nextCursor: response.nextCursor };
    },
  });

  const effectiveOlder = olderState.scopeKey === scopeKey ? olderState : EMPTY_OLDER_STATE;
  const nextCursor = effectiveOlder.initializedFromTail
    ? effectiveOlder.nextCursor
    : (query.data?.nextCursor ?? null);

  const runs = useMemo(() => {
    const headRuns = query.data?.runs ?? EMPTY_RUNS;
    if (effectiveOlder.pages.length === 0) {
      return headRuns;
    }
    return deduplicateWorkbenchRuns([headRuns, ...effectiveOlder.pages]);
  }, [effectiveOlder.pages, query.data?.runs]);

  const fetchNextPage = useCallback(() => {
    if (!isActive || !serverId || !scheduleId || !nextCursor || fetchingNextRef.current) {
      return;
    }
    const client = runtime.getClient(serverId);
    if (!client || !client.supportsScheduleWorkbench()) {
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
        setOlderState((prev) => {
          const base =
            prev.scopeKey === capturedScope
              ? prev
              : { ...EMPTY_OLDER_STATE, scopeKey: capturedScope };
          return {
            scopeKey: capturedScope,
            pages: [...base.pages, response.runs],
            nextCursor: response.nextCursor,
            initializedFromTail: true,
            errorMessage: null,
          };
        });
      } catch (error) {
        if (scopeKeyRef.current !== capturedScope) {
          return;
        }
        setOlderState((prev) => ({
          ...(prev.scopeKey === capturedScope
            ? prev
            : { ...EMPTY_OLDER_STATE, scopeKey: capturedScope }),
          errorMessage: extractScheduleRpcErrorMessage(error),
        }));
      } finally {
        if (scopeKeyRef.current === capturedScope) {
          fetchingNextRef.current = false;
          setIsFetchingNextPage(false);
        }
      }
    })();
  }, [isActive, nextCursor, runtime, scheduleId, scopeKey, serverId]);

  const refetch = useCallback(() => {
    if (!isActive) {
      return;
    }
    void query.refetch();
  }, [isActive, query]);

  const queryError = query.error ? extractScheduleRpcErrorMessage(query.error) : null;

  return {
    runs,
    hasNextPage: nextCursor !== null,
    isLoading: isActive && query.isLoading,
    isFetchingNextPage,
    isError: query.isError || effectiveOlder.errorMessage !== null,
    errorMessage: queryError ?? effectiveOlder.errorMessage,
    fetchNextPage,
    refetch,
  };
}

export interface UseScheduleWorkbenchRunResultOptions {
  serverId: string | null;
  scheduleId: string | null;
  runId: string | null;
  runStatus?: ScheduleWorkbenchRun["status"] | null;
  enabled?: boolean;
}

export interface UseScheduleWorkbenchRunResultState {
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

export function useScheduleWorkbenchRunResult(
  options: UseScheduleWorkbenchRunResultOptions,
): UseScheduleWorkbenchRunResultState {
  const { serverId, scheduleId, runId, runStatus = null, enabled = true } = options;
  const runtime = getHostRuntimeStore();

  const targetKey =
    enabled && serverId && scheduleId && runId
      ? `${serverId}\u0000${scheduleId}\u0000${runId}`
      : null;

  const [state, setState] = useState<ScheduleRunResult["state"] | null>(null);
  const [source, setSource] = useState<ScheduleRunResult["source"]>(null);
  const [text, setText] = useState("");
  const [loadedBytes, setLoadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeKeyRef = useRef<string | null>(targetKey);
  const generationRef = useRef(0);
  const inFlightOffsetRef = useRef<number | null>(null);
  const nextOffsetRef = useRef<number | null>(null);

  activeKeyRef.current = targetKey;
  nextOffsetRef.current = nextOffset;

  const fetchInitial = useCallback(async () => {
    if (!enabled || !serverId || !scheduleId || !runId || !targetKey) {
      return;
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    inFlightOffsetRef.current = 0;

    setIsLoading(true);
    setIsLoadingMore(false);
    setErrorMessage(null);
    setText("");
    setLoadedBytes(0);
    setTotalBytes(0);
    setNextOffset(null);
    setState(null);
    setSource(null);

    const client = runtime.getClient(serverId);
    if (!client || !client.supportsScheduleWorkbench()) {
      inFlightOffsetRef.current = null;
      setErrorMessage("Host unavailable");
      setIsLoading(false);
      return;
    }

    try {
      const response = await client.scheduleWorkbenchGetRunResult({
        scheduleId,
        runId,
        offset: 0,
      });
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      const chunkText = response.result.text ?? "";
      setState(response.result.state);
      setSource(response.result.source);
      setText(chunkText);
      setLoadedBytes(resolveInitialLoadedBytes(response.result, chunkText));
      setTotalBytes(response.result.totalBytes);
      setNextOffset(response.result.nextOffset);
      nextOffsetRef.current = response.result.nextOffset;
    } catch (error) {
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      setErrorMessage(extractScheduleRpcErrorMessage(error));
    } finally {
      if (activeKeyRef.current === targetKey && generationRef.current === generation) {
        inFlightOffsetRef.current = null;
        setIsLoading(false);
      }
    }
  }, [enabled, runId, runtime, scheduleId, serverId, targetKey]);

  const prevRunStatusRef = useRef<ScheduleWorkbenchRun["status"] | null>(runStatus);
  const prevTargetKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const targetChanged = prevTargetKeyRef.current !== targetKey;
    const statusFinished =
      prevTargetKeyRef.current === targetKey &&
      prevRunStatusRef.current === "running" &&
      runStatus !== null &&
      runStatus !== "running";

    prevTargetKeyRef.current = targetKey;
    prevRunStatusRef.current = runStatus;

    if (!targetKey) {
      generationRef.current += 1;
      inFlightOffsetRef.current = null;
      setState(null);
      setSource(null);
      setText("");
      setLoadedBytes(0);
      setTotalBytes(0);
      setNextOffset(null);
      setIsLoading(false);
      setIsLoadingMore(false);
      setErrorMessage(null);
      return;
    }

    if (targetChanged || statusFinished) {
      void fetchInitial();
    }
  }, [fetchInitial, runStatus, targetKey]);

  const loadMore = useCallback(async () => {
    const offset = nextOffsetRef.current;
    if (
      !enabled ||
      !serverId ||
      !scheduleId ||
      !runId ||
      !targetKey ||
      prevTargetKeyRef.current !== targetKey ||
      offset === null ||
      inFlightOffsetRef.current !== null
    ) {
      return;
    }
    const client = runtime.getClient(serverId);
    if (!client || !client.supportsScheduleWorkbench()) {
      setErrorMessage("Host unavailable");
      return;
    }

    const generation = generationRef.current;
    inFlightOffsetRef.current = offset;
    setIsLoadingMore(true);
    setErrorMessage(null);

    try {
      const response = await client.scheduleWorkbenchGetRunResult({
        scheduleId,
        runId,
        offset,
      });
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      const chunkText = response.result.text ?? "";
      const nextLoadedBytes = response.result.nextOffset ?? response.result.totalBytes;

      setState(response.result.state);
      setSource(response.result.source);
      setText((prev) => prev + chunkText);
      setLoadedBytes(nextLoadedBytes);
      setTotalBytes(response.result.totalBytes);
      setNextOffset(response.result.nextOffset);
      nextOffsetRef.current = response.result.nextOffset;
    } catch (error) {
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      setErrorMessage(extractScheduleRpcErrorMessage(error));
    } finally {
      if (activeKeyRef.current === targetKey && generationRef.current === generation) {
        inFlightOffsetRef.current = null;
        setIsLoadingMore(false);
      }
    }
  }, [enabled, runId, runtime, scheduleId, serverId, targetKey]);

  const belongsToTarget = prevTargetKeyRef.current === targetKey;
  return {
    state: belongsToTarget ? state : null,
    source: belongsToTarget ? source : null,
    text: belongsToTarget ? text : "",
    loadedBytes: belongsToTarget ? loadedBytes : 0,
    totalBytes: belongsToTarget ? totalBytes : 0,
    nextOffset: belongsToTarget ? nextOffset : null,
    hasMore: belongsToTarget && nextOffset !== null,
    isLoading: belongsToTarget ? isLoading : targetKey !== null,
    isLoadingMore: belongsToTarget && isLoadingMore,
    errorMessage: belongsToTarget ? errorMessage : null,
    loadMore,
    reload: fetchInitial,
  };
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

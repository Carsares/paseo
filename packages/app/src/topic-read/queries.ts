import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  WorkspaceTopicReadMarkAllRequest,
  WorkspaceTopicReadMarkRequest,
  WorkspaceTopicReadOutput,
  WorkspaceTopicReadSnapshot,
  WorkspaceTopicReadSummary,
} from "@getpaseo/protocol/messages";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useFetchQuery } from "@/data/query";
import { useAppVisible } from "@/hooks/use-app-visible";
import { hostSupportsFeature, useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, useHostRuntimeConnectionStatuses } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicInboxReadScopeKey,
  useTopicInboxReadStore,
} from "@/stores/topic-inbox-read-store";
import {
  getWorkspaceTopicReadObservationState,
  retainWorkspaceTopicReadObservation,
  subscribeWorkspaceTopicReadObservationState,
  TOPIC_READ_ENTRIES_FEATURE,
  type WorkspaceTopicReadObservationScope,
  type WorkspaceTopicReadObservationState,
} from "./observation";

// COMPAT(workspaceTopicReadState): added in v0.18.0, remove gate after 2027-06-01.
const FEATURE = "workspaceTopicReadState";
const TOPIC_READ_STALE_MS = 30_000;
const INACTIVE_OBSERVATION_STATE: WorkspaceTopicReadObservationState = {
  observing: false,
  settled: false,
};

function noopUnsubscribe(): void {}

export function workspaceTopicReadQueryKey(
  serverId: string,
  workspaceId: string,
  mainAgentId: string,
) {
  return ["workspace-topic-read", serverId, workspaceId, mainAgentId] as const;
}

function getOnlineReadClient(serverId: string) {
  const snapshot = getHostRuntimeStore().getSnapshot(serverId);
  return snapshot?.connectionStatus === "online" ? snapshot.client : null;
}

function areOutputEntriesEqual(
  left: readonly WorkspaceTopicReadOutput[],
  right: readonly WorkspaceTopicReadOutput[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a.entryId !== b.entryId ||
      a.kind !== b.kind ||
      a.preview !== b.preview ||
      a.timestampMs !== b.timestampMs ||
      a.topicKey !== b.topicKey ||
      a.messageId !== b.messageId ||
      a.turnId !== b.turnId ||
      a.seq !== b.seq ||
      a.threadEntryId !== b.threadEntryId ||
      a.resolved !== b.resolved
    ) {
      return false;
    }
  }
  return true;
}

function areSummariesEqual(
  left: WorkspaceTopicReadSummary | undefined,
  right: WorkspaceTopicReadSummary | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.epoch !== right.epoch || left.unreadEntryIds.length !== right.unreadEntryIds.length) {
    return false;
  }
  for (let index = 0; index < left.unreadEntryIds.length; index += 1) {
    if (left.unreadEntryIds[index] !== right.unreadEntryIds[index]) return false;
  }
  return areOutputEntriesEqual(left.entries, right.entries);
}

function areTopicReadSnapshotsEquivalent(
  left: WorkspaceTopicReadSnapshot,
  right: WorkspaceTopicReadSnapshot,
): boolean {
  if (left === right) return true;
  if (
    left.workspaceId !== right.workspaceId ||
    left.mainAgentId !== right.mainAgentId ||
    left.revision !== right.revision ||
    left.watermarkEpoch !== right.watermarkEpoch ||
    left.watermarkSeq !== right.watermarkSeq ||
    left.watermarkTimestampMs !== right.watermarkTimestampMs ||
    left.watermarkTimelineTimestampMs !== right.watermarkTimelineTimestampMs ||
    left.topics.length !== right.topics.length ||
    !areSummariesEqual(left.summary, right.summary)
  ) {
    return false;
  }
  for (let index = 0; index < left.topics.length; index += 1) {
    const a = left.topics[index];
    const b = right.topics[index];
    if (
      a.topicKey !== b.topicKey ||
      a.readUpToSeq !== b.readUpToSeq ||
      a.readUpToTimestampMs !== b.readUpToTimestampMs ||
      a.readUpToTimelineTimestampMs !== b.readUpToTimelineTimestampMs ||
      a.markedUnreadAtMs !== b.markedUnreadAtMs ||
      a.updatedAt !== b.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

function resolveAuthoritativeSnapshot(
  previous: WorkspaceTopicReadSnapshot | null | undefined,
  incoming: WorkspaceTopicReadSnapshot | null,
): WorkspaceTopicReadSnapshot | null {
  if (!incoming) return previous ?? null;
  if (!previous) return incoming;
  if (incoming.revision < previous.revision) {
    return previous;
  }
  if (incoming.revision === previous.revision) {
    if (previous.summary !== undefined && incoming.summary === undefined) {
      return previous;
    }
    if (areTopicReadSnapshotsEquivalent(previous, incoming)) {
      return previous;
    }
  }
  return incoming;
}

export function applyTopicReadSnapshotToCache(
  queryClient: QueryClient,
  serverId: string,
  snapshot: WorkspaceTopicReadSnapshot,
): void {
  const queryKey = workspaceTopicReadQueryKey(serverId, snapshot.workspaceId, snapshot.mainAgentId);
  queryClient.setQueryData<WorkspaceTopicReadSnapshot | null>(queryKey, (previous) =>
    resolveAuthoritativeSnapshot(previous, snapshot),
  );
}

export function retainWorkspaceTopicReadScope(
  queryClient: QueryClient,
  scope: WorkspaceTopicReadObservationScope,
): () => void {
  const queryKey = workspaceTopicReadQueryKey(scope.serverId, scope.workspaceId, scope.mainAgentId);
  return retainWorkspaceTopicReadObservation(
    queryClient,
    scope,
    queryKey,
    applyTopicReadSnapshotToCache,
  );
}

export function useWorkspaceTopicReadState(
  serverId: string,
  workspaceId: string,
  mainAgentId: string | null,
  activeOverride?: boolean,
) {
  const queryClient = useQueryClient();
  const paneActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const supported = useHostFeature(serverId, FEATURE);
  const entriesSupported = useHostFeature(serverId, TOPIC_READ_ENTRIES_FEATURE);
  const serverIds = useMemo(() => [serverId], [serverId]);
  const online = useHostRuntimeConnectionStatuses(serverIds).get(serverId) === "online";
  const active = activeOverride ?? paneActive;
  const hasScope = Boolean(workspaceId && mainAgentId);
  const observeEnabled = hasScope && active && entriesSupported;
  const legacyEnabled =
    hasScope && active && appVisible && supported && online && !entriesSupported;
  const queryKey = workspaceTopicReadQueryKey(serverId, workspaceId, mainAgentId ?? "");

  const scope = useMemo<WorkspaceTopicReadObservationScope | null>(
    () => (hasScope && mainAgentId ? { serverId, workspaceId, mainAgentId } : null),
    [hasScope, mainAgentId, serverId, workspaceId],
  );

  useEffect(() => {
    if (!observeEnabled || !scope) return;
    return retainWorkspaceTopicReadScope(queryClient, scope);
  }, [observeEnabled, queryClient, scope]);

  const subscribeObservation = useCallback(
    (listener: () => void) => {
      if (!observeEnabled || !scope) return noopUnsubscribe;
      return subscribeWorkspaceTopicReadObservationState(queryClient, scope, listener);
    },
    [observeEnabled, queryClient, scope],
  );
  const readObservationState = useCallback(() => {
    if (!observeEnabled || !scope) return INACTIVE_OBSERVATION_STATE;
    return getWorkspaceTopicReadObservationState(queryClient, scope);
  }, [observeEnabled, queryClient, scope]);
  const observationState = useSyncExternalStore(
    subscribeObservation,
    readObservationState,
    readObservationState,
  );

  const query = useFetchQuery({
    queryKey,
    dataShape: "value" as const,
    staleTimeMs: TOPIC_READ_STALE_MS,
    enabled: legacyEnabled,
    refetchOnWindowFocus: !entriesSupported,
    retry: false as const,
    queryFn: async ({ signal }) => {
      const client = getOnlineReadClient(serverId);
      if (!client || !mainAgentId) throw new Error("Host is offline");
      signal.throwIfAborted();
      const response = await client.getWorkspaceTopicReadState({ workspaceId, mainAgentId });
      signal.throwIfAborted();
      if (response.error) throw new Error(response.error);
      const current = queryClient.getQueryData<WorkspaceTopicReadSnapshot | null>(queryKey);
      return resolveAuthoritativeSnapshot(current, response.snapshot);
    },
  });

  const isLoading = entriesSupported
    ? observeEnabled && online && query.data == null && !observationState.settled
    : query.isLoading;

  return {
    snapshot: supported || entriesSupported ? (query.data ?? null) : null,
    isSupported: supported,
    entriesSupported,
    isLoading,
    refetch: query.refetch,
  };
}

export async function markWorkspaceTopicReadEntryOnHost(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  entryId: string;
  epoch: string | null;
  topicKey?: string;
  seq?: number;
  timestampMs?: number;
}): Promise<boolean> {
  const session = useSessionStore.getState().sessions[input.serverId];
  const supportsEntries = hostSupportsFeature(session?.serverInfo, TOPIC_READ_ENTRIES_FEATURE);
  const client = getOnlineReadClient(input.serverId);
  if (!supportsEntries || !client) return false;

  let resolvedTopicKey = input.topicKey;
  if (resolvedTopicKey === undefined) {
    const cached = input.queryClient.getQueryData<WorkspaceTopicReadSnapshot | null>(
      workspaceTopicReadQueryKey(input.serverId, input.workspaceId, input.mainAgentId),
    );
    resolvedTopicKey = cached?.summary?.entries.find(
      (entry) => entry.entryId === input.entryId,
    )?.topicKey;
  }

  const response = await client.markWorkspaceTopicReadEntry({
    workspaceId: input.workspaceId,
    mainAgentId: input.mainAgentId,
    entryId: input.entryId,
    epoch: input.epoch,
    ...(resolvedTopicKey !== undefined ? { topicKey: resolvedTopicKey } : {}),
    ...(typeof input.seq === "number" ? { seq: input.seq } : {}),
    ...(typeof input.timestampMs === "number" ? { timestampMs: input.timestampMs } : {}),
  });
  if (response.error) throw new Error(response.error);
  if (response.snapshot) {
    applyTopicReadSnapshotToCache(input.queryClient, input.serverId, response.snapshot);
  }
  return response.applied === true;
}

export async function resolveWorkspaceTopicConfirmationOnHost(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  entryId: string;
}): Promise<boolean> {
  const client = getOnlineReadClient(input.serverId);
  if (!client) return false;

  const response = await client.resolveWorkspaceTopicConfirmation({
    workspaceId: input.workspaceId,
    mainAgentId: input.mainAgentId,
    entryId: input.entryId,
  });
  if (response.error) throw new Error(response.error);
  if (response.snapshot) {
    applyTopicReadSnapshotToCache(input.queryClient, input.serverId, response.snapshot);
  }
  const resolved = response.snapshot?.summary?.entries.some(
    (entry) => entry.entryId === input.entryId && entry.kind === "confirmation" && entry.resolved,
  );
  return response.applied || resolved === true;
}

export async function markAllWorkspaceTopicReadEntriesOnHost(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  epoch: string | null;
  observedRevision: number;
}): Promise<boolean> {
  const session = useSessionStore.getState().sessions[input.serverId];
  const supportsEntries = hostSupportsFeature(session?.serverInfo, TOPIC_READ_ENTRIES_FEATURE);
  const client = getOnlineReadClient(input.serverId);
  if (!supportsEntries || !client) return false;

  const response = await client.markAllWorkspaceTopicsRead({
    workspaceId: input.workspaceId,
    mainAgentId: input.mainAgentId,
    epoch: input.epoch,
    observedRevision: input.observedRevision,
  });
  if (response.error) throw new Error(response.error);
  for (const snapshot of response.snapshots) {
    applyTopicReadSnapshotToCache(input.queryClient, input.serverId, snapshot);
  }
  return response.applied === true;
}

export async function markTopicReadOnHost(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  topicKey: string;
  mode: WorkspaceTopicReadMarkRequest["mode"];
  epoch?: string | null;
  seq?: number;
  timestampMs?: number;
  fallbackItemIds?: readonly string[];
}): Promise<WorkspaceTopicReadSnapshot | null> {
  const session = useSessionStore.getState().sessions[input.serverId];
  const supportsServerRead = hostSupportsFeature(session?.serverInfo, FEATURE);
  const client = getOnlineReadClient(input.serverId);

  if (supportsServerRead && client) {
    const response = await client.markWorkspaceTopicRead({
      workspaceId: input.workspaceId,
      mainAgentId: input.mainAgentId,
      topicKey: input.topicKey,
      mode: input.mode,
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
      ...(typeof input.seq === "number" ? { seq: input.seq } : {}),
      ...(typeof input.timestampMs === "number" ? { timestampMs: input.timestampMs } : {}),
    });
    if (response.error) throw new Error(response.error);
    if (response.snapshot) {
      applyTopicReadSnapshotToCache(input.queryClient, input.serverId, response.snapshot);
    }
    if (response.applied === false) {
      return null;
    }
    return response.snapshot;
  }

  if (input.mode === "read") {
    const scopeKey = buildTopicInboxReadScopeKey({
      serverId: input.serverId,
      workspaceId: input.workspaceId,
      mainAgentId: input.mainAgentId,
    });
    const readStore = useTopicInboxReadStore.getState();
    for (const itemId of input.fallbackItemIds ?? [input.topicKey]) {
      readStore.markItemRead(scopeKey, itemId);
    }
  }
  return null;
}

async function markAllEntriesForScope(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId?: string;
  mainAgentId?: string;
  epoch?: string | null;
  observedRevision?: number;
  client: NonNullable<ReturnType<typeof getOnlineReadClient>>;
}): Promise<WorkspaceTopicReadSnapshot[]> {
  if (!input.workspaceId || !input.mainAgentId) return [];
  const cached = input.queryClient.getQueryData<WorkspaceTopicReadSnapshot | null>(
    workspaceTopicReadQueryKey(input.serverId, input.workspaceId, input.mainAgentId),
  );
  const observedRevision = input.observedRevision ?? cached?.revision;
  if (observedRevision === undefined) return [];
  const epoch = input.epoch !== undefined ? input.epoch : (cached?.summary?.epoch ?? null);
  const response = await input.client.markAllWorkspaceTopicsRead({
    workspaceId: input.workspaceId,
    mainAgentId: input.mainAgentId,
    epoch,
    observedRevision,
  });
  if (response.error) throw new Error(response.error);
  for (const snapshot of response.snapshots) {
    applyTopicReadSnapshotToCache(input.queryClient, input.serverId, snapshot);
  }
  return response.snapshots;
}

export async function markAllTopicsReadOnHost(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId?: string;
  mainAgentId?: string;
  epoch?: string | null;
  maxSeq?: number | null;
  maxTimestampMs?: number | null;
  observedRevision?: number;
  fallbackItemIds?: readonly string[];
}): Promise<WorkspaceTopicReadSnapshot[]> {
  const session = useSessionStore.getState().sessions[input.serverId];
  const supportsEntries = hostSupportsFeature(session?.serverInfo, TOPIC_READ_ENTRIES_FEATURE);
  const supportsServerRead = hostSupportsFeature(session?.serverInfo, FEATURE);
  const client = getOnlineReadClient(input.serverId);

  if (supportsEntries) {
    if (!client) return [];
    return markAllEntriesForScope({ ...input, client });
  }

  if (input.workspaceId && input.mainAgentId) {
    const scopeKey = buildTopicInboxReadScopeKey({
      serverId: input.serverId,
      workspaceId: input.workspaceId,
      mainAgentId: input.mainAgentId,
    });
    useTopicInboxReadStore.getState().markAllRead(scopeKey, {
      epoch: input.epoch ?? null,
      maxSeq: input.maxSeq ?? null,
      maxTimestampMs: input.maxTimestampMs ?? null,
      itemIds: input.fallbackItemIds,
    });
  }

  if (!supportsServerRead || !client) return [];
  const payload: Omit<WorkspaceTopicReadMarkAllRequest, "type" | "requestId"> = {
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.mainAgentId ? { mainAgentId: input.mainAgentId } : {}),
    ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
    ...(typeof input.maxSeq === "number" ? { maxSeq: input.maxSeq } : {}),
    ...(typeof input.maxTimestampMs === "number" ? { maxTimestampMs: input.maxTimestampMs } : {}),
  };
  const response = await client.markAllWorkspaceTopicsRead(payload);
  if (response.error) throw new Error(response.error);
  for (const snapshot of response.snapshots) {
    applyTopicReadSnapshotToCache(input.queryClient, input.serverId, snapshot);
  }
  return response.snapshots;
}

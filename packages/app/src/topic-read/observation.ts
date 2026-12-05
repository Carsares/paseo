import { QueryObserver, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceTopicReadSnapshot } from "@getpaseo/protocol/messages";
import { hostSupportsFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

// COMPAT(workspaceTopicReadEntries): added in v0.18.0, remove gate after 2027-06-01.
export const TOPIC_READ_ENTRIES_FEATURE = "workspaceTopicReadEntries" as const;

export interface WorkspaceTopicReadObservationScope {
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
}

export interface WorkspaceTopicReadObservationState {
  observing: boolean;
  settled: boolean;
}

const IDLE_OBSERVATION_STATE: WorkspaceTopicReadObservationState = {
  observing: false,
  settled: false,
};

type TopicReadOwnedSubscription = ReturnType<DaemonClient["observeWorkspaceTopicRead"]>;
type ApplySnapshotFn = (
  queryClient: QueryClient,
  serverId: string,
  snapshot: WorkspaceTopicReadSnapshot,
) => void;

interface SharedTopicReadObservation {
  consumers: number;
  state: WorkspaceTopicReadObservationState;
  listeners: Set<() => void>;
  stop: (() => void) | undefined;
}

const observationsByClient = new WeakMap<QueryClient, Map<string, SharedTopicReadObservation>>();

function observationScopeKey(scope: WorkspaceTopicReadObservationScope): string {
  return JSON.stringify([scope.serverId, scope.workspaceId, scope.mainAgentId]);
}

function getOrCreateObservation(
  queryClient: QueryClient,
  key: string,
): { map: Map<string, SharedTopicReadObservation>; entry: SharedTopicReadObservation } {
  let map = observationsByClient.get(queryClient);
  if (!map) {
    map = new Map();
    observationsByClient.set(queryClient, map);
  }
  let entry = map.get(key);
  if (!entry) {
    entry = {
      consumers: 0,
      state: IDLE_OBSERVATION_STATE,
      listeners: new Set(),
      stop: undefined,
    };
    map.set(key, entry);
  }
  return { map, entry };
}

function pruneObservationIfUnused(
  map: Map<string, SharedTopicReadObservation>,
  key: string,
  entry: SharedTopicReadObservation,
): void {
  if (entry.consumers === 0 && entry.listeners.size === 0 && !entry.stop) {
    map.delete(key);
  }
}

export function getWorkspaceTopicReadObservationState(
  queryClient: QueryClient,
  scope: WorkspaceTopicReadObservationScope,
): WorkspaceTopicReadObservationState {
  const key = observationScopeKey(scope);
  return observationsByClient.get(queryClient)?.get(key)?.state ?? IDLE_OBSERVATION_STATE;
}

export function subscribeWorkspaceTopicReadObservationState(
  queryClient: QueryClient,
  scope: WorkspaceTopicReadObservationScope,
  listener: () => void,
): () => void {
  const key = observationScopeKey(scope);
  const { map, entry } = getOrCreateObservation(queryClient, key);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    pruneObservationIfUnused(map, key, entry);
  };
}

export function retainWorkspaceTopicReadObservation(
  queryClient: QueryClient,
  scope: WorkspaceTopicReadObservationScope,
  queryKey: QueryKey,
  applySnapshot: ApplySnapshotFn,
): () => void {
  const key = observationScopeKey(scope);
  const { map, entry } = getOrCreateObservation(queryClient, key);
  if (entry.consumers++ === 0) {
    entry.stop = startSharedObservation(queryClient, scope, queryKey, entry, applySnapshot);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--entry.consumers === 0) {
      entry.stop?.();
      entry.stop = undefined;
      pruneObservationIfUnused(map, key, entry);
    }
  };
}

interface ObservationRuntimeTarget {
  entriesSupported: boolean;
  client: DaemonClient | null;
  clientGeneration: number | null;
  online: boolean;
  sourceKey: string;
}

function readObservationRuntimeTarget(serverId: string): ObservationRuntimeTarget {
  const runtimeSnapshot = getHostRuntimeStore().getSnapshot(serverId);
  const session = useSessionStore.getState().sessions[serverId];
  const entriesSupported = hostSupportsFeature(session?.serverInfo, TOPIC_READ_ENTRIES_FEATURE);
  const client = runtimeSnapshot?.client ?? null;
  const clientGeneration = runtimeSnapshot?.clientGeneration ?? null;
  const connectionEpoch = runtimeSnapshot?.connectionEpoch ?? null;
  return {
    entriesSupported,
    client,
    clientGeneration,
    online: runtimeSnapshot?.connectionStatus === "online",
    sourceKey: `${clientGeneration ?? "none"}:${connectionEpoch ?? "none"}`,
  };
}

function startSharedObservation(
  queryClient: QueryClient,
  scope: WorkspaceTopicReadObservationScope,
  queryKey: QueryKey,
  entry: SharedTopicReadObservation,
  applySnapshot: ApplySnapshotFn,
): () => void {
  const runtime = getHostRuntimeStore();
  // Hold a passive QueryObserver for the shared observation's lifetime so cold workspaces stay
  // pinned in QueryCache past gcTime without triggering fetches, and GC normally after final release.
  const cachePinObserver = new QueryObserver<WorkspaceTopicReadSnapshot | null>(queryClient, {
    queryKey,
    enabled: false,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const unpinCache = cachePinObserver.subscribe(() => {});
  let disposed = false;
  let activeClient: DaemonClient | null = null;
  let activeClientGeneration: number | null = null;
  let activeSubscription: TopicReadOwnedSubscription | null = null;
  let detachSubscription: (() => void) | null = null;
  let failedSourceKey: string | null = null;

  const publishState = (next: WorkspaceTopicReadObservationState) => {
    if (entry.state.observing === next.observing && entry.state.settled === next.settled) {
      return;
    }
    entry.state = next;
    for (const listener of entry.listeners) {
      listener();
    }
  };

  const releaseActive = () => {
    const detach = detachSubscription;
    const subscription = activeSubscription;
    detachSubscription = null;
    activeSubscription = null;
    activeClient = null;
    activeClientGeneration = null;
    detach?.();
    if (subscription) {
      void subscription.release().catch(() => {});
    }
  };

  let lastEntriesSupported = hostSupportsFeature(
    useSessionStore.getState().sessions[scope.serverId]?.serverInfo,
    TOPIC_READ_ENTRIES_FEATURE,
  );

  const attachSubscription = (
    runtimeClient: DaemonClient,
    runtimeGeneration: number | null,
    sourceKey: string,
  ) => {
    let subscription: TopicReadOwnedSubscription;
    try {
      subscription = runtimeClient.observeWorkspaceTopicRead({
        workspaceId: scope.workspaceId,
        mainAgentId: scope.mainAgentId,
      });
    } catch {
      failedSourceKey = sourceKey;
      publishState({ observing: false, settled: true });
      return;
    }

    activeClient = runtimeClient;
    activeClientGeneration = runtimeGeneration;
    activeSubscription = subscription;
    const isCurrentSubscription = () => !disposed && activeSubscription === subscription;
    publishState({ observing: true, settled: false });

    const commitSnapshot = (snapshot: WorkspaceTopicReadSnapshot) => {
      if (!isCurrentSubscription()) return;
      failedSourceKey = null;
      applySnapshot(queryClient, scope.serverId, snapshot);
      publishState({ observing: true, settled: true });
    };

    const failSubscription = () => {
      if (!isCurrentSubscription()) return;
      failedSourceKey = sourceKey;
      releaseActive();
      publishState({ observing: false, settled: true });
    };

    const detach = subscription.subscribe({
      snapshot: (response) => {
        commitSnapshot(response.snapshot);
      },
      update: (message) => {
        if (!isCurrentSubscription()) return;
        if (message.type === "workspace.topic_read.updated") {
          commitSnapshot(message.payload.snapshot);
        }
      },
      error: () => {
        failSubscription();
      },
    });
    if (isCurrentSubscription()) {
      detachSubscription = detach;
    } else {
      detach();
    }

    void subscription.ready.then(
      (response) => {
        commitSnapshot(response.snapshot);
        return undefined;
      },
      () => {
        failSubscription();
        return undefined;
      },
    );
  };

  const sync = () => {
    if (disposed) return;
    const target = readObservationRuntimeTarget(scope.serverId);
    lastEntriesSupported = target.entriesSupported;

    if (activeSubscription) {
      // Keep the owned subscription alive on the same DaemonClient across transient disconnects so
      // the SDK replays it automatically on reconnect and delivers the authoritative fresh snapshot.
      const sameClient =
        target.entriesSupported &&
        target.client !== null &&
        target.client === activeClient &&
        target.clientGeneration === activeClientGeneration;
      if (sameClient) return;
      releaseActive();
      failedSourceKey = null;
    }

    const canObserve =
      target.entriesSupported &&
      target.online &&
      target.client !== null &&
      typeof target.client.observeWorkspaceTopicRead === "function";
    if (!canObserve || !target.client) {
      publishState(IDLE_OBSERVATION_STATE);
      return;
    }

    if (failedSourceKey === target.sourceKey) {
      publishState({ observing: false, settled: true });
      return;
    }

    attachSubscription(target.client, target.clientGeneration, target.sourceKey);
  };

  const unsubscribeRuntime = runtime.subscribe(scope.serverId, sync);
  const unsubscribeSession = useSessionStore.subscribe((state) => {
    const nextSupported = hostSupportsFeature(
      state.sessions[scope.serverId]?.serverInfo,
      TOPIC_READ_ENTRIES_FEATURE,
    );
    if (nextSupported === lastEntriesSupported) return;
    lastEntriesSupported = nextSupported;
    sync();
  });

  sync();

  return () => {
    disposed = true;
    unsubscribeRuntime();
    unsubscribeSession();
    releaseActive();
    unpinCache();
    cachePinObserver.destroy();
    publishState(IDLE_OBSERVATION_STATE);
  };
}

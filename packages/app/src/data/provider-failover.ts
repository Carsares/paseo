import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  DaemonClient,
  ProviderFailoverResetCircuitResult,
  ProviderFailoverSetManualOverrideResult,
  ResetProviderFailoverCircuitOptions,
  SetProviderFailoverManualOverrideOptions,
} from "@getpaseo/client/internal/daemon-client";
import type {
  AgentProviderFailoverState,
  ProviderFailoverStatus,
} from "@getpaseo/protocol/provider-failover";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { providerFailoverStatusQueryKey } from "@/data/provider-failover-query-key";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { supportsProviderFailover } from "@/utils/server-info-capabilities";

export { providerFailoverStatusQueryKey };

/**
 * Matches server `operation-permissions.ts` (`daemon.read` / `daemon.manage`).
 * Legacy hosts that omit `permissions` remain permitted.
 */
export function hasDaemonReadPermission(permissions: readonly string[] | undefined): boolean {
  return !permissions || permissions.includes("daemon.read");
}

export function hasDaemonManagePermission(permissions: readonly string[] | undefined): boolean {
  return !permissions || permissions.includes("daemon.manage");
}

function readLiveHostPermissions(
  sessionClient: Pick<DaemonClient, "getLastServerInfoMessage"> | null | undefined,
  runtimeClient: Pick<DaemonClient, "getLastServerInfoMessage"> | null | undefined,
): readonly string[] | undefined {
  return (
    sessionClient?.getLastServerInfoMessage?.()?.permissions ??
    runtimeClient?.getLastServerInfoMessage?.()?.permissions
  );
}

function resolveActiveFailoverClient(
  serverId: string,
  requireManage: boolean,
): DaemonClient | null {
  const store = getHostRuntimeStore();
  const activeClient = store.getClient(serverId);
  if (!activeClient) {
    return null;
  }
  const snapshot = store.getSnapshot(serverId);
  if (snapshot && snapshot.connectionStatus !== "online") {
    return null;
  }
  if (
    typeof activeClient.supportsProviderFailover === "function" &&
    !activeClient.supportsProviderFailover()
  ) {
    return null;
  }
  const sessionInfo = useSessionStore.getState().sessions[serverId]?.serverInfo;
  if (sessionInfo && !supportsProviderFailover(sessionInfo)) {
    return null;
  }
  const permissions = readLiveHostPermissions(
    useSessionStore.getState().sessions[serverId]?.client,
    activeClient,
  );
  if (!hasDaemonReadPermission(permissions)) {
    return null;
  }
  if (requireManage && !hasDaemonManagePermission(permissions)) {
    return null;
  }
  return activeClient;
}

export function useHostFailoverPermissions(serverId: string | null | undefined): {
  canReadDaemon: boolean;
  canManageDaemon: boolean;
} {
  const normalizedServerId = serverId?.trim() ?? "";
  const runtimeClient = useHostRuntimeClient(normalizedServerId);
  const sessionPermissions = useSessionStore((state) =>
    normalizedServerId
      ? state.sessions[normalizedServerId]?.client?.getLastServerInfoMessage?.()?.permissions
      : undefined,
  );
  const permissions = sessionPermissions ?? readLiveHostPermissions(null, runtimeClient);

  return useMemo(
    () => ({
      canReadDaemon: hasDaemonReadPermission(permissions),
      canManageDaemon: hasDaemonManagePermission(permissions),
    }),
    [permissions],
  );
}

export function useHostSupportsProviderFailover(serverId: string | null | undefined): boolean {
  const normalizedServerId = serverId?.trim() ?? "";
  return useSessionStore((state) =>
    normalizedServerId
      ? supportsProviderFailover(state.sessions[normalizedServerId]?.serverInfo)
      : false,
  );
}

interface SharedFailoverSubscription {
  client: DaemonClient;
  count: number;
  unsubscribe: () => void;
}

const subscriptionsByQueryClient = new WeakMap<
  QueryClient,
  Map<string, SharedFailoverSubscription>
>();

function getSubscriptionRegistry(
  queryClient: QueryClient,
): Map<string, SharedFailoverSubscription> {
  let registry = subscriptionsByQueryClient.get(queryClient);
  if (!registry) {
    registry = new Map();
    subscriptionsByQueryClient.set(queryClient, registry);
  }
  return registry;
}

function acquireSharedFailoverSubscription(
  queryClient: QueryClient,
  serverId: string,
  client: DaemonClient,
): () => void {
  const registry = getSubscriptionRegistry(queryClient);
  const existing = registry.get(serverId);
  if (existing && existing.client === client) {
    existing.count += 1;
    return () => releaseSharedFailoverSubscription(queryClient, serverId, client);
  }
  if (existing) {
    existing.unsubscribe();
    registry.delete(serverId);
  }

  const queryKey = providerFailoverStatusQueryKey(serverId);
  let active = true;
  const rawUnsubscribe = client.onProviderFailoverStatusChanged((nextStatus) => {
    // Ignore stale events from a released or replaced client so they never clobber the active host.
    if (!active) {
      return;
    }
    if (registry.get(serverId)?.client !== client) {
      return;
    }
    if (getHostRuntimeStore().getClient(serverId) !== client) {
      return;
    }
    queryClient.setQueryData(queryKey, nextStatus);
  });
  const unsubscribe = () => {
    active = false;
    rawUnsubscribe();
  };
  registry.set(serverId, { client, count: 1, unsubscribe });

  return () => releaseSharedFailoverSubscription(queryClient, serverId, client);
}

function releaseSharedFailoverSubscription(
  queryClient: QueryClient,
  serverId: string,
  client: DaemonClient,
): void {
  const registry = getSubscriptionRegistry(queryClient);
  const current = registry.get(serverId);
  if (!current || current.client !== client) {
    return;
  }
  current.count -= 1;
  if (current.count <= 0) {
    current.unsubscribe();
    registry.delete(serverId);
  }
}

export interface UseProviderFailoverStatusResult {
  supported: boolean;
  serverInfoReady: boolean;
  isConnected: boolean;
  canReadDaemon: boolean;
  canManageDaemon: boolean;
  status: ProviderFailoverStatus | null;
  isLoading: boolean;
  error: Error | null;
  isMutating: boolean;
  refetch: () => Promise<ProviderFailoverStatus | null>;
  resetCircuit: (
    options?: ResetProviderFailoverCircuitOptions,
  ) => Promise<ProviderFailoverResetCircuitResult | null>;
  setManualOverride: (
    options: SetProviderFailoverManualOverrideOptions,
  ) => Promise<ProviderFailoverSetManualOverrideResult | null>;
  clearManualOverride: () => Promise<ProviderFailoverSetManualOverrideResult | null>;
}

export function useProviderFailoverStatus(
  serverId: string | null | undefined,
): UseProviderFailoverStatusResult {
  const normalizedServerId = serverId?.trim() || null;
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(normalizedServerId ?? "");
  const isConnected = useHostRuntimeIsConnected(normalizedServerId ?? "");
  const serverInfo = useSessionStore((state) =>
    normalizedServerId ? (state.sessions[normalizedServerId]?.serverInfo ?? null) : null,
  );
  const supported = supportsProviderFailover(serverInfo);
  const serverInfoReady = serverInfo !== null;
  const { canReadDaemon, canManageDaemon } = useHostFailoverPermissions(normalizedServerId);
  const [isMutating, setIsMutating] = useState(false);

  const clientSupportsFailover = Boolean(
    client &&
    (typeof client.supportsProviderFailover !== "function" || client.supportsProviderFailover()),
  );
  const enabled = Boolean(
    normalizedServerId &&
    client &&
    isConnected &&
    supported &&
    clientSupportsFailover &&
    canReadDaemon,
  );
  const queryKey = useMemo(
    () => providerFailoverStatusQueryKey(normalizedServerId),
    [normalizedServerId],
  );

  const statusQuery = useQuery<ProviderFailoverStatus, Error>({
    queryKey,
    enabled,
    staleTime: 10_000,
    retry: false,
    queryFn: async () => {
      if (!normalizedServerId) {
        throw new Error("Failover status requires a target host.");
      }
      const activeClient = resolveActiveFailoverClient(normalizedServerId, false);
      if (!activeClient) {
        throw new Error("Failover status requires an active capable host client.");
      }
      return activeClient.getProviderFailoverStatus();
    },
  });

  useEffect(() => {
    if (!enabled || !normalizedServerId || !client) {
      return;
    }
    if (getHostRuntimeStore().getClient(normalizedServerId) !== client) {
      return;
    }
    return acquireSharedFailoverSubscription(queryClient, normalizedServerId, client);
  }, [client, enabled, normalizedServerId, queryClient]);

  const refetch = useCallback(async () => {
    if (!enabled) {
      return null;
    }
    const result = await statusQuery.refetch();
    return result.data ?? null;
  }, [enabled, statusQuery]);

  const resetCircuit = useCallback(
    async (options: ResetProviderFailoverCircuitOptions = {}) => {
      if (!enabled || !canManageDaemon || !normalizedServerId) {
        return null;
      }
      const activeClient = resolveActiveFailoverClient(normalizedServerId, true);
      if (!activeClient) {
        return null;
      }
      setIsMutating(true);
      try {
        const result = await activeClient.resetProviderFailoverCircuit(options);
        if (getHostRuntimeStore().getClient(normalizedServerId) === activeClient) {
          queryClient.setQueryData(queryKey, result.status);
        }
        return result;
      } finally {
        setIsMutating(false);
      }
    },
    [canManageDaemon, enabled, normalizedServerId, queryClient, queryKey],
  );

  const setManualOverride = useCallback(
    async (options: SetProviderFailoverManualOverrideOptions) => {
      if (!enabled || !canManageDaemon || !normalizedServerId) {
        return null;
      }
      const activeClient = resolveActiveFailoverClient(normalizedServerId, true);
      if (!activeClient) {
        return null;
      }
      setIsMutating(true);
      try {
        const result = await activeClient.setProviderFailoverManualOverride(options);
        if (getHostRuntimeStore().getClient(normalizedServerId) === activeClient) {
          queryClient.setQueryData(queryKey, result.status);
          void queryClient.invalidateQueries({
            queryKey: daemonConfigQueryKey(normalizedServerId),
          });
        }
        return result;
      } finally {
        setIsMutating(false);
      }
    },
    [canManageDaemon, enabled, normalizedServerId, queryClient, queryKey],
  );

  const clearManualOverride = useCallback(async () => {
    if (!enabled || !canManageDaemon || !normalizedServerId) {
      return null;
    }
    const activeClient = resolveActiveFailoverClient(normalizedServerId, true);
    if (!activeClient) {
      return null;
    }
    setIsMutating(true);
    try {
      const result = await activeClient.clearProviderFailoverManualOverride();
      if (getHostRuntimeStore().getClient(normalizedServerId) === activeClient) {
        queryClient.setQueryData(queryKey, result.status);
        void queryClient.invalidateQueries({
          queryKey: daemonConfigQueryKey(normalizedServerId),
        });
      }
      return result;
    } finally {
      setIsMutating(false);
    }
  }, [canManageDaemon, enabled, normalizedServerId, queryClient, queryKey]);

  return {
    supported,
    serverInfoReady,
    isConnected,
    canReadDaemon,
    canManageDaemon,
    status: enabled ? (statusQuery.data ?? null) : null,
    isLoading: enabled ? statusQuery.isLoading : false,
    error: enabled ? (statusQuery.error ?? null) : null,
    isMutating,
    refetch,
    resetCircuit,
    setManualOverride,
    clearManualOverride,
  };
}

/**
 * Resolves the composer failover badge solely from the authoritative per-session
 * `AgentSnapshotPayload.providerFailover` so clearing a session never resurrects a stale badge
 * and workspace-scoped clients do not need `daemon.read` to show the badge.
 */
export function resolveAgentFailoverState(input: {
  supported: boolean;
  agentProviderFailover?: AgentProviderFailoverState | null;
}): AgentProviderFailoverState | null {
  if (!input.supported) {
    return null;
  }
  return input.agentProviderFailover ?? null;
}

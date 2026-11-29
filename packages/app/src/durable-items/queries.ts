import { useEffect, useMemo, useRef } from "react";
import { replaceEqualDeep, type QueryClient } from "@tanstack/react-query";
import type {
  WorkspaceDurableItem,
  WorkspaceDurableItemUpdatedMessage,
} from "@getpaseo/protocol/messages";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useFetchQueries, useFetchQuery } from "@/data/query";
import { useAppActivelyVisible, useAppVisible } from "@/hooks/use-app-visible";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostFeatureMap } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatuses,
  useHosts,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import {
  applyDurableItemRevision,
  itemAddress,
  listDurableItems,
  mergeDurableItemList,
  selectPendingDurableItems,
  type DurableItemUpdate,
} from "./model";

const HOST_REFRESH_MS = 15_000;
// COMPAT(workspaceDurableItemsV1): added in v0.18.0, remove after 2027-06-01 once daemon floor >= v0.18.0.
const FEATURE = "workspaceDurableItemsV1";
// COMPAT(workspaceButlerV1): added in v0.18.0, remove gate after 2027-06-01.
const BUTLER_FEATURE = "workspaceButlerV1";

export function durableItemsQueryKey(serverId: string, workspaceId?: string) {
  return ["durable-items", serverId, workspaceId ?? null] as const;
}

export function getOnlineDurableItemsClient(serverId: string) {
  const snapshot = getHostRuntimeStore().getSnapshot(serverId);
  return snapshot?.connectionStatus === "online" ? snapshot.client : null;
}

type DurableItemSource = Pick<
  HostRuntimeSnapshot,
  "client" | "clientGeneration" | "connectionEpoch"
> | null;

interface HostItemUpdates {
  source: DurableItemSource;
  sequence: number;
  items: Map<string, DurableItemUpdate>;
}

const updatesByCache = new WeakMap<QueryClient, Map<string, HostItemUpdates>>();

function sameSource(left: DurableItemSource, right: DurableItemSource): boolean {
  return (
    left?.client === right?.client &&
    left?.clientGeneration === right?.clientGeneration &&
    left?.connectionEpoch === right?.connectionEpoch
  );
}

function hostItemUpdates(
  cache: QueryClient,
  serverId: string,
  source: DurableItemSource,
): HostItemUpdates {
  const hosts = updatesByCache.get(cache) ?? new Map<string, HostItemUpdates>();
  updatesByCache.set(cache, hosts);
  const previous = hosts.get(serverId);
  if (previous && sameSource(previous.source, source)) return previous;
  const next: HostItemUpdates = { source, sequence: 0, items: new Map() };
  hosts.set(serverId, next);
  return next;
}

function updateItemLists(cache: QueryClient, serverId: string, item: WorkspaceDurableItem): void {
  const source = getHostRuntimeStore().getSnapshot(serverId);
  const updates = hostItemUpdates(cache, serverId, source);
  const address = itemAddress(item);
  const previous = updates.items.get(address);
  if (previous && previous.item.revision >= item.revision) return;
  updates.items.set(address, { item, sequence: ++updates.sequence });
  cache.setQueryData<WorkspaceDurableItem[]>(
    durableItemsQueryKey(serverId),
    (items) => items && applyDurableItemRevision(items, item, true),
  );
  cache.setQueryData<WorkspaceDurableItem[]>(
    durableItemsQueryKey(serverId, item.workspaceId),
    (items) => items && applyDurableItemRevision(items, item, false),
  );
}

export function applyDurableItemUpdateToCache(
  queryClient: QueryClient,
  serverId: string,
  payload: WorkspaceDurableItemUpdatedMessage["payload"],
): void {
  if (payload.workspaceId !== payload.item.workspaceId) return;
  updateItemLists(queryClient, serverId, payload.item);
  void queryClient.invalidateQueries({
    queryKey: ["topic-header-durable-items", serverId, payload.workspaceId],
  });
}

interface DurableRead {
  serverId: string;
  items: WorkspaceDurableItem[];
  updates: HostItemUpdates;
  startedAt: number;
  workspaceId: string | undefined;
}

const reads = new WeakMap<object, DurableRead>();

function mergeAtCommit(previous: unknown, incoming: unknown): unknown {
  const read = incoming && typeof incoming === "object" ? reads.get(incoming) : undefined;
  if (!read) return replaceEqualDeep(previous, incoming);
  const { serverId, items, updates, startedAt, workspaceId } = read;
  if (!sameSource(updates.source, getHostRuntimeStore().getSnapshot(serverId))) {
    throw new Error("Host connection changed during the durable item read");
  }
  return replaceEqualDeep(
    previous,
    mergeDurableItemList(items, updates.items, startedAt, workspaceId),
  );
}

async function readDurableItemList(
  cache: QueryClient,
  serverId: string,
  workspaceId: string | undefined,
  signal: AbortSignal,
): Promise<WorkspaceDurableItem[]> {
  const runtime = getHostRuntimeStore();
  const source = runtime.getSnapshot(serverId);
  if (source?.connectionStatus !== "online" || !source.client) throw new Error("Host is offline");
  const updates = hostItemUpdates(cache, serverId, source);
  const startedAt = updates.sequence;
  const scope = workspaceId === undefined ? ({ pendingOnly: true } as const) : { workspaceId };
  const items = await listDurableItems(source.client, scope, signal);
  // A push can arrive after the list resolves but before React Query commits it.
  reads.set(items, { serverId, items, updates, startedAt, workspaceId });
  return items;
}

export function durableItemsQuery(
  serverId: string,
  enabled: boolean,
  workspaceId?: string,
  supportsPush = false,
) {
  return {
    queryKey: durableItemsQueryKey(serverId, workspaceId),
    dataShape: "value" as const,
    staleTimeMs: 0,
    enabled,
    // Legacy daemons lack durable-item push events; disable polling when workspaceButlerV1 pushes updates.
    refetchInterval: enabled && !supportsPush ? HOST_REFRESH_MS : (false as const),
    refetchOnWindowFocus: true,
    retry: false as const,
    structuralSharing: mergeAtCommit,
    queryFn: ({ signal, client }: { signal: AbortSignal; client: QueryClient }) => {
      return readDurableItemList(client, serverId, workspaceId, signal);
    },
  };
}

function useRefreshOnFocus(active: boolean, refresh: () => void) {
  const appFocused = useAppActivelyVisible();
  const focused = active && appFocused;
  const wasFocused = useRef(focused);
  const refreshOnFocus = useStableEvent(refresh);
  useEffect(() => {
    if (focused && !wasFocused.current) refreshOnFocus();
    wasFocused.current = focused;
  }, [focused, refreshOnFocus]);
}

export function useGlobalDurableItems() {
  const hosts = useHosts();
  const paneActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const active = paneActive && appVisible;
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const supported = useHostFeatureMap(serverIds, FEATURE);
  const butlerSupported = useHostFeatureMap(serverIds, BUTLER_FEATURE);
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const capableHosts = hosts.filter(({ serverId }) => supported.get(serverId));
  const results = useFetchQueries<WorkspaceDurableItem[]>(
    capableHosts.map(({ serverId }) =>
      durableItemsQuery(
        serverId,
        active && statuses.get(serverId) === "online",
        undefined,
        butlerSupported.get(serverId) === true,
      ),
    ),
  );
  const available = capableHosts.map(({ serverId, label }, index) => ({
    serverId,
    label,
    online: statuses.get(serverId) === "online",
    result: results[index],
    items: results[index]?.data ?? [],
  }));
  useRefreshOnFocus(active, () => {
    for (const { online, result } of available) {
      if (online) void result?.refetch({ cancelRefetch: false });
    }
  });

  return {
    items: selectPendingDurableItems(available),
    labels: new Map(available.map(({ serverId, label }) => [serverId, label])),
    incomplete: available.some(({ online, result }) => !online || !result?.isSuccess),
    checking: available.some(({ online, result }) => online && result?.isLoading),
    refresh: () => {
      for (const { online, result } of available)
        if (online && result?.isError) void result.refetch();
    },
    canRefresh: available.some(({ online, result }) => online && result?.isError),
  };
}

export function useWorkspaceDurableItems(
  serverId: string,
  workspaceId: string,
  paneFocused = true,
  hasSourceAgent = true,
) {
  const paneActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const serverIds = useMemo(() => [serverId], [serverId]);
  const supported = useHostFeatureMap(serverIds, FEATURE).get(serverId) === true;
  const butlerSupported = useHostFeatureMap(serverIds, BUTLER_FEATURE).get(serverId) === true;
  const online = useHostRuntimeConnectionStatuses(serverIds).get(serverId) === "online";
  const enabled = hasSourceAgent && paneActive && appVisible && supported && online;
  const result = useFetchQuery(durableItemsQuery(serverId, enabled, workspaceId, butlerSupported));
  useRefreshOnFocus(enabled && paneFocused, () => {
    void result.refetch({ cancelRefetch: false });
  });
  return { result, online: supported && online };
}

export async function reconcileDurableItemDecision(
  queryClient: QueryClient,
  serverId: string,
  workspaceId: string,
  item: WorkspaceDurableItem | null,
): Promise<void> {
  const keys = [durableItemsQueryKey(serverId), durableItemsQueryKey(serverId, workspaceId)];
  if (item?.workspaceId === workspaceId) updateItemLists(queryClient, serverId, item);
  await Promise.all([
    ...keys.map((queryKey) => queryClient.invalidateQueries({ queryKey, exact: true })),
    queryClient.invalidateQueries({
      queryKey: ["topic-header-durable-items", serverId, workspaceId],
    }),
  ]);
}

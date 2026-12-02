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

interface SettlingHostCommit {
  token: number;
  promise: Promise<void>;
  resolve: () => void;
}

interface HostItemUpdates {
  source: DurableItemSource;
  sequence: number;
  activeHostReadToken: number;
  lastCommittedHostReadToken: number;
  settlingHostCommit: SettlingHostCommit | null;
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
  const next: HostItemUpdates = {
    source,
    sequence: 0,
    activeHostReadToken: 0,
    lastCommittedHostReadToken: 0,
    settlingHostCommit: null,
    items: new Map(),
  };
  hosts.set(serverId, next);
  return next;
}

export async function drainSettlingHostDurableRead(
  cache: QueryClient,
  serverId: string,
): Promise<boolean> {
  const source = getHostRuntimeStore().getSnapshot(serverId);
  const settling = hostItemUpdates(cache, serverId, source).settlingHostCommit;
  if (!settling) return false;
  await settling.promise;
  return true;
}

export function nextHostDurableReadToken(cache: QueryClient, serverId: string): number {
  const source = getHostRuntimeStore().getSnapshot(serverId);
  return hostItemUpdates(cache, serverId, source).activeHostReadToken + 1;
}

export function getCommittedHostDurableReadToken(cache: QueryClient, serverId: string): number {
  const source = getHostRuntimeStore().getSnapshot(serverId);
  return hostItemUpdates(cache, serverId, source).lastCommittedHostReadToken;
}

function updateItemLists(cache: QueryClient, serverId: string, item: WorkspaceDurableItem): void {
  const source = getHostRuntimeStore().getSnapshot(serverId);
  const updates = hostItemUpdates(cache, serverId, source);
  const address = itemAddress(item);
  const previous = updates.items.get(address);
  if (previous && previous.item.revision > item.revision) return;
  const sequence = ++updates.sequence;
  updates.items.set(address, { item, sequence, membershipSequence: sequence });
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
  cache: QueryClient;
  serverId: string;
  items: WorkspaceDurableItem[];
  updates: HostItemUpdates;
  startedAt: number;
  itemStartedAt: Map<string, number>;
  hostReadToken: number;
  workspaceId: string | undefined;
}

const reads = new WeakMap<object, DurableRead>();

function recordCommittedListItems(
  updates: Map<string, DurableItemUpdate>,
  fromList: readonly WorkspaceDurableItem[],
  startedAt: number,
  itemStartedAt: ReadonlyMap<string, number>,
  authoritativeMembership: boolean,
): void {
  for (const item of fromList) {
    const key = itemAddress(item);
    const itemOrder = itemStartedAt.get(key) ?? startedAt;
    const previous = updates.get(key);
    if (previous) {
      if (
        previous.item.revision > item.revision ||
        (previous.item.revision === item.revision && previous.sequence > itemOrder)
      ) {
        if (
          authoritativeMembership &&
          (previous.membershipSequence === null || itemOrder > previous.membershipSequence)
        ) {
          updates.set(key, { ...previous, membershipSequence: itemOrder });
        }
        continue;
      }
    }
    const membershipSequence = authoritativeMembership
      ? Math.max(previous?.membershipSequence ?? 0, itemOrder)
      : (previous?.membershipSequence ?? null);
    updates.set(key, { item, sequence: itemOrder, membershipSequence });
  }
}

function mergeWorkspaceListIntoHostList(
  hostItems: readonly WorkspaceDurableItem[],
  workspaceItems: readonly WorkspaceDurableItem[],
  workspaceId: string,
): WorkspaceDurableItem[] {
  const byAddress = new Map(hostItems.map((item) => [itemAddress(item), item]));
  for (const item of workspaceItems) {
    if (item.workspaceId !== workspaceId) continue;
    const key = itemAddress(item);
    const existing = byAddress.get(key);
    if (!existing || existing.revision > item.revision) continue;
    if (item.status !== "pending") {
      byAddress.delete(key);
    } else {
      byAddress.set(key, item);
    }
  }
  return [...byAddress.values()];
}

function syncWorkspaceListToHostCache(
  cache: QueryClient,
  serverId: string,
  workspaceId: string,
  workspaceItems: readonly WorkspaceDurableItem[],
): void {
  const queryKey = durableItemsQueryKey(serverId);
  const query = cache.getQueryCache().find<WorkspaceDurableItem[]>({ queryKey, exact: true });
  const hostItems = query?.state.data;
  if (!query || !hostItems) return;
  const next = mergeWorkspaceListIntoHostList(hostItems, workspaceItems, workspaceId);
  if (replaceEqualDeep(hostItems, next) === hostItems) return;
  // Preserve isInvalidated, status, error, and dataUpdatedAt: a partial workspace
  // sync must not claim that the full host-global query has been refreshed.
  query.setState({ data: next });
}

function mergeAtCommit(previous: unknown, incoming: unknown): unknown {
  const incomingObject = incoming && typeof incoming === "object" ? incoming : undefined;
  const read = incomingObject ? reads.get(incomingObject) : undefined;
  if (!read || !incomingObject) return replaceEqualDeep(previous, incoming);
  reads.delete(incomingObject);
  const { cache, serverId, items, updates, startedAt, itemStartedAt, hostReadToken, workspaceId } =
    read;
  if (workspaceId === undefined && updates.settlingHostCommit?.token === hostReadToken) {
    const settling = updates.settlingHostCommit;
    updates.settlingHostCommit = null;
    settling.resolve();
  }
  if (!sameSource(updates.source, getHostRuntimeStore().getSnapshot(serverId))) {
    throw new Error("Host connection changed during the durable item read");
  }
  const merged = mergeDurableItemList(items, updates.items, startedAt, workspaceId, itemStartedAt);
  recordCommittedListItems(
    updates.items,
    items,
    startedAt,
    itemStartedAt,
    workspaceId === undefined,
  );
  if (workspaceId === undefined) {
    updates.lastCommittedHostReadToken = Math.max(
      updates.lastCommittedHostReadToken,
      hostReadToken,
    );
  } else {
    syncWorkspaceListToHostCache(cache, serverId, workspaceId, merged);
  }
  return replaceEqualDeep(previous, merged);
}

function createManagedPageSignal(input: {
  cache: QueryClient;
  serverId: string;
  workspaceId: string | undefined;
  updates: HostItemUpdates;
  hostReadToken: number;
  readPromise: Promise<unknown> | undefined;
}): Pick<AbortSignal, "aborted"> {
  const { cache, serverId, workspaceId, updates, hostReadToken, readPromise } = input;
  const runtime = getHostRuntimeStore();
  const queryKey = durableItemsQueryKey(serverId, workspaceId);
  let readPromiseSettled = false;
  const markSettled = () => {
    readPromiseSettled = true;
  };
  readPromise?.then(markSettled, markSettled);
  return {
    get aborted() {
      const currentSnapshot = runtime.getSnapshot(serverId);
      if (
        currentSnapshot?.connectionStatus !== "online" ||
        !sameSource(updates.source, currentSnapshot)
      ) {
        return true;
      }
      if (workspaceId === undefined && updates.activeHostReadToken !== hostReadToken) return true;
      const currentQuery = cache.getQueryCache().find({ queryKey, exact: true });
      return (
        !currentQuery ||
        readPromiseSettled ||
        (readPromise !== undefined && currentQuery.promise !== readPromise)
      );
    },
  };
}

function trackSettlingHostCommit(
  updates: HostItemUpdates,
  hostReadToken: number,
  readPromise: Promise<unknown> | undefined,
): void {
  if (!readPromise) return;
  const commitSettled = Promise.withResolvers<void>();
  const settling: SettlingHostCommit = {
    token: hostReadToken,
    promise: commitSettled.promise,
    resolve: commitSettled.resolve,
  };
  updates.settlingHostCommit = settling;
  const finishSettling = () => {
    queueMicrotask(() => {
      if (updates.settlingHostCommit === settling) updates.settlingHostCommit = null;
      commitSettled.resolve();
    });
  };
  readPromise.then(finishSettling, finishSettling);
}

async function readDurableItemList(
  cache: QueryClient,
  serverId: string,
  workspaceId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<WorkspaceDurableItem[]> {
  const runtime = getHostRuntimeStore();
  const source = runtime.getSnapshot(serverId);
  if (source?.connectionStatus !== "online" || !source.client) throw new Error("Host is offline");
  const updates = hostItemUpdates(cache, serverId, source);
  const hostReadToken = workspaceId === undefined ? ++updates.activeHostReadToken : 0;
  const queryKey = durableItemsQueryKey(serverId, workspaceId);
  const readPromise = cache.getQueryCache().find({ queryKey, exact: true })?.promise;
  const pageSignal: Pick<AbortSignal, "aborted"> =
    signal ??
    createManagedPageSignal({
      cache,
      serverId,
      workspaceId,
      updates,
      hostReadToken,
      readPromise,
    });
  let startedAt: number | undefined;
  const itemStartedAt = new Map<string, number>();
  const scope = workspaceId === undefined ? ({ pendingOnly: true } as const) : { workspaceId };
  const items = await listDurableItems(source.client, scope, pageSignal, {
    nextPageOrder: () => {
      const order = ++updates.sequence;
      startedAt ??= order;
      return order;
    },
    itemOrders: itemStartedAt,
  });
  if (workspaceId === undefined && updates.activeHostReadToken !== hostReadToken) {
    const error = new Error("Durable item read was superseded");
    error.name = "AbortError";
    throw error;
  }
  if (workspaceId === undefined) {
    trackSettlingHostCommit(updates, hostReadToken, readPromise);
  }
  // A push or newer read can commit after the list resolves but before React Query commits it.
  reads.set(items, {
    cache,
    serverId,
    items,
    updates,
    startedAt: startedAt ?? ++updates.sequence,
    itemStartedAt,
    hostReadToken,
    workspaceId,
  });
  return items;
}

export function durableItemsQuery(
  serverId: string,
  enabled: boolean,
  workspaceId?: string,
  supportsPush = false,
) {
  const queryKey = durableItemsQueryKey(serverId, workspaceId);
  return {
    queryKey,
    dataShape: "value" as const,
    staleTimeMs: 0,
    enabled,
    // Legacy daemons lack durable-item push events; disable polling when workspaceButlerV1 pushes updates.
    refetchInterval: enabled && !supportsPush ? HOST_REFRESH_MS : (false as const),
    refetchOnWindowFocus: true,
    retry: false as const,
    structuralSharing: mergeAtCommit,
    queryFn: (context: { signal: AbortSignal; client: QueryClient }) => {
      // Avoid consuming TanStack Query's lazy `signal` getter on cached background host reads
      // so unmounting the last QueryObserver lets the read finish instead of calling
      // `retryer.cancel({ revert: true })`, which would roll back partial workspace `setState`
      // writes to pre-fetch `#revertState`. Pagination still stops promptly via `pageSignal`
      // whenever a newer host read supersedes it, the query is cancelled/removed, or the
      // host source disconnects/changes.
      const hasCachedHostData =
        workspaceId === undefined &&
        context.client.getQueryCache().find({ queryKey, exact: true })?.state.data !== undefined;
      return readDurableItemList(
        context.client,
        serverId,
        workspaceId,
        hasCachedHostData ? undefined : context.signal,
      );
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

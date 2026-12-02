import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  isCurrentWorkspaceTaskSource,
  workspaceTasksQueryPrefix,
} from "@/composer/workspace-task-ledger/query";
import {
  drainSettlingHostDurableRead,
  durableItemsQuery,
  durableItemsQueryKey,
  getCommittedHostDurableReadToken,
  nextHostDurableReadToken,
} from "@/durable-items/queries";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";

type OnlineSource = HostRuntimeSnapshot & { client: NonNullable<HostRuntimeSnapshot["client"]> };
export interface BlockerObservation {
  source: OnlineSource;
  subscribed: boolean;
  durableReady: boolean;
}

interface HostObservation {
  current: BlockerObservation | undefined;
  listeners: Set<() => void>;
  consumers: number;
  stop: (() => void) | undefined;
}

const observations = new WeakMap<QueryClient, Map<string, HostObservation>>();

function hostObservation(cache: QueryClient, serverId: string): HostObservation {
  let hosts = observations.get(cache);
  if (!hosts) observations.set(cache, (hosts = new Map()));
  let host = hosts.get(serverId);
  if (!host) {
    host = { current: undefined, listeners: new Set(), consumers: 0, stop: undefined };
    hosts.set(serverId, host);
  }
  return host;
}

export function getBlockerObservation(cache: QueryClient, serverId: string) {
  const value = observations.get(cache)?.get(serverId)?.current;
  return value && isCurrentWorkspaceTaskSource(serverId, value.source) ? value : undefined;
}

function subscribe(cache: QueryClient, serverId: string, listener: () => void) {
  const host = hostObservation(cache, serverId);
  host.listeners.add(listener);
  return () => {
    host.listeners.delete(listener);
  };
}

export function retainBlockerObservation(cache: QueryClient, serverId: string) {
  const host = hostObservation(cache, serverId);
  if (host.consumers++ === 0) host.stop = observe(cache, serverId, host);
  return () => {
    if (--host.consumers === 0) {
      host.stop?.();
      host.stop = undefined;
    }
  };
}

function observe(cache: QueryClient, serverId: string, host: HostObservation) {
  const runtime = getHostRuntimeStore();
  let release: (() => void) | undefined;
  const publish = (value: BlockerObservation | undefined) => {
    if (host.current === value) return;
    host.current = value;
    for (const listener of host.listeners) listener();
  };
  const sync = () => {
    if (host.current && isCurrentWorkspaceTaskSource(serverId, host.current.source)) return;
    release?.();
    release = undefined;
    publish(undefined);
    const snapshot = runtime.getSnapshot(serverId);
    const client = snapshot?.client;
    if (snapshot?.connectionStatus !== "online" || !client?.supportsWorkspaceBlockerDispositions())
      return;
    const source = { ...snapshot, client };
    let current = true;
    let stopWatchingRead: (() => void) | undefined;
    const isCurrent = () => current && isCurrentWorkspaceTaskSource(serverId, source);
    publish({ source, subscribed: false, durableReady: false });
    void cache.invalidateQueries({
      queryKey: workspaceTasksQueryPrefix(serverId, "").slice(0, 2),
      refetchType: "none",
    });

    // Modern sources need an owned subscription. The session's existing task and durable
    // listeners apply the frames to the shared caches, including frames during list reads.
    const subscription = client.observeWorkspaceBlockerUpdates();
    release = () => {
      current = false;
      stopWatchingRead?.();
      void subscription.release().catch(() => {});
    };
    async function loadDurableSnapshot() {
      await subscription.ready;
      if (!isCurrent()) return;
      // Record the minimum qualifying post-ack host read token immediately on ack
      // (before publishing or awaiting drain/cancel) so pre-ack reads stay excluded
      // while concurrent post-ack reads started during publish or empty-cache cancel
      // remain eligible to unlock durableReady.
      const requiredReadToken = nextHostDurableReadToken(cache, serverId);
      publish({ source, subscribed: true, durableReady: false });
      if (!isCurrent()) return;
      // If a pre-subscription host read has already returned from queryFn and is only
      // waiting for TanStack Query's microtask commit, drain that bounded commit before
      // starting the post-ack read so it cannot clobber the new read's fetchStatus or
      // emit a premature success event.
      while (await drainSettlingHostDurableRead(cache, serverId)) {
        if (!isCurrent()) return;
      }
      if (!isCurrent()) return;
      if (getCommittedHostDurableReadToken(cache, serverId) >= requiredReadToken) {
        publish({ source, subscribed: true, durableReady: true });
        return;
      }
      // The global durable query is also used outside the blocker UI. Replace any
      // pre-subscription read and re-read its shared list after the feed is installed.
      const queryKey = durableItemsQueryKey(serverId);
      const { queryFn, structuralSharing } = durableItemsQuery(serverId, true);
      const queries = cache.getQueryCache();
      const existing = queries.find({ queryKey, exact: true });
      // When no cached data exists yet, Query.fetch({ cancelRefetch: true }) reuses the
      // in-flight pre-subscription read instead of replacing it, so cancel with default
      // revert (restoring pending/undefined without entering error). When cached data
      // already exists, Query.fetch(options, { cancelRefetch: true }) atomically and
      // silently replaces the pre-subscription read without reverting partial workspace
      // setState updates or putting the shared query into CancelledError/error status.
      if (existing && existing.state.data === undefined) {
        await cache.cancelQueries({ queryKey, exact: true });
        if (!isCurrent()) return;
      }
      if (getCommittedHostDurableReadToken(cache, serverId) >= requiredReadToken) {
        publish({ source, subscribed: true, durableReady: true });
        return;
      }
      // A later successful read can unlock writes if the first post-ack read fails.
      // Push cache updates are manual and do not prove that a complete list was read.
      stopWatchingRead = queries.subscribe((event) => {
        if (
          !isCurrent() ||
          event.type !== "updated" ||
          event.action.type !== "success" ||
          event.action.manual ||
          event.query !== queries.find({ queryKey, exact: true }) ||
          getCommittedHostDurableReadToken(cache, serverId) < requiredReadToken
        )
          return;
        stopWatchingRead?.();
        stopWatchingRead = undefined;
        publish({ source, subscribed: true, durableReady: true });
      });
      const defaultedOptions = cache.defaultQueryOptions({
        queryKey,
        queryFn,
        structuralSharing,
        staleTime: 0,
        retry: false,
      });
      const query = queries.build(cache, defaultedOptions);
      await query.fetch(defaultedOptions, { cancelRefetch: true });
    }
    void loadDurableSnapshot().catch(() => {});
  };

  const stopRuntime = runtime.subscribe(serverId, sync);
  sync();
  return () => {
    stopRuntime();
    release?.();
    publish(undefined);
  };
}

export function useBlockerObservations(serverIds: readonly string[], active: boolean) {
  const cache = useQueryClient();
  const serverKey = JSON.stringify([...serverIds].sort());
  const retained = useRef(new Map<string, () => void>());
  useEffect(() => {
    const releases = retained.current;
    return () => {
      releases.forEach((release) => release());
      releases.clear();
    };
  }, [cache]);
  useEffect(() => {
    const ids = new Set<string>(active ? JSON.parse(serverKey) : []);
    for (const [id, release] of retained.current) {
      if (ids.has(id)) continue;
      release();
      retained.current.delete(id);
    }
    for (const id of ids) {
      if (!retained.current.has(id)) retained.current.set(id, retainBlockerObservation(cache, id));
    }
  }, [active, cache, serverKey]);

  const listen = useCallback(
    (listener: () => void) => {
      const ids: string[] = JSON.parse(serverKey);
      const stops = ids.map((id) => subscribe(cache, id, listener));
      return () => stops.forEach((stop) => stop());
    },
    [cache, serverKey],
  );
  const read = () =>
    JSON.stringify(serverIds.filter((id) => getBlockerObservation(cache, id)?.subscribed));
  const subscribed = useSyncExternalStore(listen, read, read);
  return useMemo(() => new Set<string>(JSON.parse(subscribed)), [subscribed]);
}

export function useBlockerObservation(serverId: string) {
  const cache = useQueryClient();
  const listen = useCallback(
    (listener: () => void) => subscribe(cache, serverId, listener),
    [cache, serverId],
  );
  const read = () => getBlockerObservation(cache, serverId);
  return useSyncExternalStore(listen, read, read);
}

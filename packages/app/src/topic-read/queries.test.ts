import { QueryClient } from "@tanstack/react-query";
import type {
  SessionOutboundMessage,
  WorkspaceTopicReadSnapshot,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicInboxReadScopeKey,
  useTopicInboxReadStore,
} from "@/stores/topic-inbox-read-store";
import { getWorkspaceTopicReadObservationState } from "./observation";
import {
  applyTopicReadSnapshotToCache,
  markAllTopicsReadOnHost,
  markAllWorkspaceTopicReadEntriesOnHost,
  markTopicReadOnHost,
  markWorkspaceTopicReadEntryOnHost,
  retainWorkspaceTopicReadScope,
  workspaceTopicReadQueryKey,
} from "./queries";

interface SubscribeResponse {
  requestId: string;
  subscriptionId: string;
  snapshot: WorkspaceTopicReadSnapshot;
}

interface SubscriptionObserver {
  snapshot(value: SubscribeResponse): void;
  update(message: SessionOutboundMessage): void;
  error?(error: unknown): void;
}

function makeSnapshot(
  overrides: Partial<WorkspaceTopicReadSnapshot> = {},
): WorkspaceTopicReadSnapshot {
  return {
    workspaceId: "ws-1",
    mainAgentId: "main-1",
    watermarkEpoch: null,
    watermarkSeq: -1,
    watermarkTimestampMs: 0,
    topics: [],
    revision: 1,
    summary: {
      epoch: "ep-1",
      entries: [
        {
          entryId: "main-output:message:m-1",
          kind: "finding",
          preview: "Finding: Done",
          timestampMs: 2_000,
          topicKey: "msg:q-1",
          messageId: "m-1",
          seq: 2,
        },
      ],
      unreadEntryIds: ["main-output:message:m-1"],
    },
    ...overrides,
  };
}

function createFakeObservation() {
  let observer: SubscriptionObserver | null = null;
  let resolveReady!: (value: SubscribeResponse) => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<SubscribeResponse>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  const release = vi.fn(async () => {});
  const subscription = {
    subscriptionId: "sub-1",
    ready,
    subscribe: vi.fn((nextObserver: SubscriptionObserver) => {
      observer = nextObserver;
      return () => {
        if (observer === nextObserver) observer = null;
      };
    }),
    release,
  };
  return {
    subscription,
    release,
    emitSnapshot(snapshot: WorkspaceTopicReadSnapshot) {
      const response: SubscribeResponse = {
        requestId: "req-1",
        subscriptionId: "sub-1",
        snapshot,
      };
      observer?.snapshot(response);
      resolveReady(response);
    },
    emitReplaySnapshot(snapshot: WorkspaceTopicReadSnapshot) {
      observer?.snapshot({
        requestId: "req-2",
        subscriptionId: "sub-2",
        snapshot,
      });
    },
    emitUpdate(snapshot: WorkspaceTopicReadSnapshot) {
      observer?.update({
        type: "workspace.topic_read.updated",
        payload: { snapshot, subscriptionId: "sub-1" },
      });
    },
    emitError(error: Error) {
      observer?.error?.(error);
      rejectReady(error);
    },
  };
}

function seedHostSession(
  serverId: string,
  features: { workspaceTopicReadState?: boolean; workspaceTopicReadEntries?: boolean },
) {
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [serverId]: {
        ...(state.sessions[serverId] ?? {
          agents: new Map(),
          workspaces: new Map(),
        }),
        serverInfo: {
          serverId,
          hostname: "test-host",
          version: "0.18.0",
          features,
        },
      } as (typeof state.sessions)[string],
    },
  }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useSessionStore.setState({ sessions: {} });
  useTopicInboxReadStore.setState({ scopes: {} });
});

describe("topic-read queries and shared observation", () => {
  it("rejects older revisions and preserves summary at equal revision in query cache", () => {
    const queryClient = new QueryClient();
    const key = workspaceTopicReadQueryKey("srv-1", "ws-1", "main-1");
    const rev2 = makeSnapshot({ revision: 2 });
    const rev1 = makeSnapshot({
      revision: 1,
      summary: { epoch: "ep-1", entries: [], unreadEntryIds: [] },
    });
    const rev2WithoutSummary: WorkspaceTopicReadSnapshot = {
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 2,
    };
    const rev3 = makeSnapshot({
      revision: 3,
      summary: { epoch: "ep-1", entries: rev2.summary!.entries, unreadEntryIds: [] },
    });

    applyTopicReadSnapshotToCache(queryClient, "srv-1", rev2);
    expect(queryClient.getQueryData(key)).toEqual(rev2);

    applyTopicReadSnapshotToCache(queryClient, "srv-1", rev1);
    expect(queryClient.getQueryData(key)).toEqual(rev2);

    applyTopicReadSnapshotToCache(queryClient, "srv-1", rev2WithoutSummary);
    expect(queryClient.getQueryData(key)).toEqual(rev2);

    applyTopicReadSnapshotToCache(queryClient, "srv-1", rev3);
    expect(queryClient.getQueryData(key)).toEqual(rev3);
  });

  it("shares one OwnedSubscription across consumers, handles SDK reconnect replay, client replacement, and clean release", async () => {
    const queryClient = new QueryClient();
    const serverId = "srv-obs";
    const scope = { serverId, workspaceId: "ws-1", mainAgentId: "main-1" };
    const key = workspaceTopicReadQueryKey(serverId, "ws-1", "main-1");
    seedHostSession(serverId, {
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });

    const firstObs = createFakeObservation();
    const secondObs = createFakeObservation();
    const client1 = {
      observeWorkspaceTopicRead: vi.fn(() => firstObs.subscription),
    } as unknown as DaemonClient;
    const client2 = {
      observeWorkspaceTopicRead: vi.fn(() => secondObs.subscription),
    } as unknown as DaemonClient;

    const runtimeListeners = new Set<() => void>();
    let runtimeSnapshot: Pick<
      HostRuntimeSnapshot,
      "connectionStatus" | "client" | "clientGeneration" | "connectionEpoch"
    > = {
      connectionStatus: "online",
      client: client1,
      clientGeneration: 1,
      connectionEpoch: 1,
    };
    const runtime = getHostRuntimeStore();
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === serverId ? (runtimeSnapshot as HostRuntimeSnapshot) : null,
    );
    vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
      if (id !== serverId) return () => {};
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    });
    const notifyRuntime = () => {
      for (const listener of runtimeListeners) listener();
    };

    // Two consumers retain the same scope -> only ONE observeWorkspaceTopicRead call.
    const releaseA = retainWorkspaceTopicReadScope(queryClient, scope);
    const releaseB = retainWorkspaceTopicReadScope(queryClient, scope);
    expect(client1.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);
    expect(client1.observeWorkspaceTopicRead).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    expect(getWorkspaceTopicReadObservationState(queryClient, scope)).toEqual({
      observing: true,
      settled: false,
    });

    // Initial snapshot + live update + stale update rejected.
    const snap1 = makeSnapshot({ revision: 2 });
    firstObs.emitSnapshot(snap1);
    expect(queryClient.getQueryData(key)).toEqual(snap1);
    expect(getWorkspaceTopicReadObservationState(queryClient, scope)).toEqual({
      observing: true,
      settled: true,
    });

    const snap2 = makeSnapshot({
      revision: 3,
      summary: { epoch: "ep-1", entries: snap1.summary!.entries, unreadEntryIds: [] },
    });
    firstObs.emitUpdate(snap2);
    expect(queryClient.getQueryData(key)).toEqual(snap2);

    firstObs.emitUpdate(makeSnapshot({ revision: 2 }));
    expect(queryClient.getQueryData(key)).toEqual(snap2);

    // Transient disconnect on the same client keeps the OwnedSubscription alive for SDK reconnect replay.
    runtimeSnapshot = { ...runtimeSnapshot, connectionStatus: "connecting" };
    notifyRuntime();
    expect(firstObs.release).not.toHaveBeenCalled();

    runtimeSnapshot = { ...runtimeSnapshot, connectionStatus: "online", connectionEpoch: 2 };
    notifyRuntime();
    expect(client1.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);
    const replayed = makeSnapshot({
      revision: 4,
      summary: {
        epoch: "ep-1",
        entries: [
          {
            entryId: "main-output:message:m-2",
            kind: "proposal",
            preview: "Proposal: Next step",
            timestampMs: 4_000,
            topicKey: "msg:q-2",
          },
        ],
        unreadEntryIds: ["main-output:message:m-2"],
      },
    });
    firstObs.emitReplaySnapshot(replayed);
    expect(queryClient.getQueryData(key)).toEqual(replayed);

    // Replacing the client releases the old subscription and starts a new one.
    runtimeSnapshot = {
      connectionStatus: "online",
      client: client2,
      clientGeneration: 2,
      connectionEpoch: 1,
    };
    notifyRuntime();
    expect(firstObs.release).toHaveBeenCalledTimes(1);
    expect(client2.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);

    // Releasing one consumer keeps the shared subscription alive; releasing the last calls release().
    releaseA();
    expect(secondObs.release).not.toHaveBeenCalled();
    releaseB();
    expect(secondObs.release).toHaveBeenCalledTimes(1);
  });

  it("recovers after a subscription bootstrap error once connectionEpoch advances", () => {
    const queryClient = new QueryClient();
    const serverId = "srv-retry";
    const scope = { serverId, workspaceId: "ws-1", mainAgentId: "main-1" };
    seedHostSession(serverId, {
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });

    const firstObs = createFakeObservation();
    const secondObs = createFakeObservation();
    const client = {
      observeWorkspaceTopicRead: vi
        .fn()
        .mockReturnValueOnce(firstObs.subscription)
        .mockReturnValueOnce(secondObs.subscription),
    } as unknown as DaemonClient;

    const runtimeListeners = new Set<() => void>();
    let runtimeSnapshot: Pick<
      HostRuntimeSnapshot,
      "connectionStatus" | "client" | "clientGeneration" | "connectionEpoch"
    > = {
      connectionStatus: "online",
      client,
      clientGeneration: 1,
      connectionEpoch: 1,
    };
    const runtime = getHostRuntimeStore();
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === serverId ? (runtimeSnapshot as HostRuntimeSnapshot) : null,
    );
    vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
      if (id !== serverId) return () => {};
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    });

    const release = retainWorkspaceTopicReadScope(queryClient, scope);
    expect(client.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);

    firstObs.emitError(new Error("Temporary scope error"));
    expect(getWorkspaceTopicReadObservationState(queryClient, scope)).toEqual({
      observing: false,
      settled: true,
    });

    // Same epoch does not spin-loop.
    for (const listener of runtimeListeners) listener();
    expect(client.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);

    // Advancing connectionEpoch re-subscribes cleanly.
    runtimeSnapshot = { ...runtimeSnapshot, connectionEpoch: 2 };
    for (const listener of runtimeListeners) listener();
    expect(client.observeWorkspaceTopicRead).toHaveBeenCalledTimes(2);
    release();
  });

  it("pins cold observed topic-read cache past gcTime without fetching, and allows normal GC once the last consumer releases", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 50, retry: false } },
    });
    const serverId = "srv-gc";
    const scope = { serverId, workspaceId: "ws-cold", mainAgentId: "main-cold" };
    const key = workspaceTopicReadQueryKey(serverId, scope.workspaceId, scope.mainAgentId);
    seedHostSession(serverId, {
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });

    const obs = createFakeObservation();
    const getWorkspaceTopicReadState = vi.fn();
    const client = {
      observeWorkspaceTopicRead: vi.fn(() => obs.subscription),
      getWorkspaceTopicReadState,
    } as unknown as DaemonClient;
    const runtime = getHostRuntimeStore();
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === serverId
        ? ({
            connectionStatus: "online",
            client,
            clientGeneration: 1,
            connectionEpoch: 1,
          } as HostRuntimeSnapshot)
        : null,
    );
    vi.spyOn(runtime, "subscribe").mockReturnValue(() => {});

    const releaseFirst = retainWorkspaceTopicReadScope(queryClient, scope);
    const releaseSecond = retainWorkspaceTopicReadScope(queryClient, scope);
    expect(client.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);
    expect(getWorkspaceTopicReadState).not.toHaveBeenCalled();

    const coldSnapshot = makeSnapshot({
      workspaceId: scope.workspaceId,
      mainAgentId: scope.mainAgentId,
      revision: 3,
    });
    obs.emitSnapshot(coldSnapshot);

    const queryBeforeGc = queryClient.getQueryCache().find({ queryKey: key, exact: true });
    expect(queryBeforeGc?.getObserversCount()).toBe(1);
    expect(queryClient.getQueryData(key)).toEqual(coldSnapshot);

    // Passing well beyond gcTime (and invalidating) must neither evict nor trigger fetches while retained.
    vi.advanceTimersByTime(5_000);
    await queryClient.invalidateQueries({ queryKey: key, exact: true });
    vi.advanceTimersByTime(5_000);
    expect(queryClient.getQueryData(key)).toEqual(coldSnapshot);
    expect(client.observeWorkspaceTopicRead).toHaveBeenCalledTimes(1);
    expect(getWorkspaceTopicReadState).not.toHaveBeenCalled();

    // Releasing only one of two consumers keeps the cache pinned past gcTime.
    releaseFirst();
    vi.advanceTimersByTime(5_000);
    expect(obs.release).not.toHaveBeenCalled();
    expect(
      queryClient.getQueryCache().find({ queryKey: key, exact: true })?.getObserversCount(),
    ).toBe(1);
    expect(queryClient.getQueryData(key)).toEqual(coldSnapshot);

    // Releasing the final consumer unpins the QueryObserver so normal gcTime evicts the entry.
    releaseSecond();
    expect(obs.release).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryCache().find({ queryKey: key, exact: true })?.getObserversCount(),
    ).toBe(0);
    vi.advanceTimersByTime(100);
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBeUndefined();
  });

  it("marks one entry read via markWorkspaceTopicReadEntryOnHost, resolves topicKey from cache, and handles applied:false without fake-clearing or retrying", async () => {
    const queryClient = new QueryClient();
    const serverId = "srv-mark";
    const key = workspaceTopicReadQueryKey(serverId, "ws-1", "main-1");
    seedHostSession(serverId, {
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });
    const initial = makeSnapshot({ revision: 3 });
    applyTopicReadSnapshotToCache(queryClient, serverId, initial);

    const updatedAfterApply = makeSnapshot({
      revision: 4,
      summary: { epoch: "ep-1", entries: initial.summary!.entries, unreadEntryIds: [] },
    });
    const newerAfterReject = makeSnapshot({
      revision: 5,
      summary: {
        epoch: "ep-2",
        entries: [
          {
            entryId: "main-output:message:m-new",
            kind: "confirmation",
            preview: "Confirmation: Please approve",
            timestampMs: 5_000,
            topicKey: "msg:q-2",
          },
        ],
        unreadEntryIds: ["main-output:message:m-new"],
      },
    });
    const markWorkspaceTopicReadEntry = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: "r-1",
        snapshot: updatedAfterApply,
        applied: true,
        error: null,
      })
      .mockResolvedValueOnce({
        requestId: "r-2",
        snapshot: newerAfterReject,
        applied: false,
        error: null,
      });
    const client = { markWorkspaceTopicReadEntry } as unknown as DaemonClient;
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client,
    } as HostRuntimeSnapshot);

    const applied = await markWorkspaceTopicReadEntryOnHost({
      queryClient,
      serverId,
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      entryId: "main-output:message:m-1",
      epoch: "ep-1",
    });
    expect(applied).toBe(true);
    expect(markWorkspaceTopicReadEntry).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      entryId: "main-output:message:m-1",
      topicKey: "msg:q-1",
      epoch: "ep-1",
    });
    expect(queryClient.getQueryData(key)).toEqual(updatedAfterApply);

    // applied:false applies the authoritative latest snapshot, never retries, never fake-clears local store.
    const rejected = await markWorkspaceTopicReadEntryOnHost({
      queryClient,
      serverId,
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      entryId: "main-output:message:m-stale",
      epoch: "ep-1",
    });
    expect(rejected).toBe(false);
    expect(markWorkspaceTopicReadEntry).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(key)).toEqual(newerAfterReject);
    expect(
      useTopicInboxReadStore.getState().scopes[
        buildTopicInboxReadScopeKey({ serverId, workspaceId: "ws-1", mainAgentId: "main-1" })
      ],
    ).toBeUndefined();
  });

  it("marks all entries read via markAllWorkspaceTopicReadEntriesOnHost and handles applied:false without swallowing new replies", async () => {
    const queryClient = new QueryClient();
    const serverId = "srv-mark-all";
    const key = workspaceTopicReadQueryKey(serverId, "ws-1", "main-1");
    seedHostSession(serverId, {
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });
    const initial = makeSnapshot({ revision: 5 });
    applyTopicReadSnapshotToCache(queryClient, serverId, initial);

    const latestWithNewReply = makeSnapshot({
      revision: 6,
      summary: {
        epoch: "ep-1",
        entries: [
          ...initial.summary!.entries,
          {
            entryId: "main-output:message:m-new",
            kind: "finding",
            preview: "Finding: Arrived during mark-all",
            timestampMs: 6_000,
            topicKey: "msg:q-2",
          },
        ],
        unreadEntryIds: ["main-output:message:m-1", "main-output:message:m-new"],
      },
    });
    const clearedAll = makeSnapshot({
      revision: 7,
      summary: {
        epoch: "ep-1",
        entries: latestWithNewReply.summary!.entries,
        unreadEntryIds: [],
      },
    });
    const markAllWorkspaceTopicsRead = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: "r-1",
        snapshots: [latestWithNewReply],
        applied: false,
        error: null,
      })
      .mockResolvedValueOnce({
        requestId: "r-2",
        snapshots: [clearedAll],
        applied: true,
        error: null,
      });
    const client = { markAllWorkspaceTopicsRead } as unknown as DaemonClient;
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client,
    } as HostRuntimeSnapshot);

    const first = await markAllWorkspaceTopicReadEntriesOnHost({
      queryClient,
      serverId,
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      epoch: "ep-1",
      observedRevision: 5,
    });
    expect(first).toBe(false);
    expect(markAllWorkspaceTopicsRead).toHaveBeenCalledTimes(1);
    expect(markAllWorkspaceTopicsRead).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      epoch: "ep-1",
      observedRevision: 5,
    });
    expect(queryClient.getQueryData(key)).toEqual(latestWithNewReply);
    expect(useTopicInboxReadStore.getState().scopes).toEqual({});

    const second = await markAllWorkspaceTopicReadEntriesOnHost({
      queryClient,
      serverId,
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      epoch: "ep-1",
      observedRevision: 6,
    });
    expect(second).toBe(true);
    expect(queryClient.getQueryData(key)).toEqual(clearedAll);
  });

  it("routes legacy markAllTopicsReadOnHost through observedRevision on entry-capable hosts without local fake-clear and respects applied:false in markTopicReadOnHost", async () => {
    const queryClient = new QueryClient();
    const serverId = "srv-compat";
    const key = workspaceTopicReadQueryKey(serverId, "ws-1", "main-1");
    seedHostSession(serverId, {
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });
    const rev4 = makeSnapshot({ revision: 4 });
    applyTopicReadSnapshotToCache(queryClient, serverId, rev4);

    const rev5 = makeSnapshot({
      revision: 5,
      summary: { epoch: "ep-1", entries: rev4.summary!.entries, unreadEntryIds: [] },
    });
    const markAllWorkspaceTopicsRead = vi.fn().mockResolvedValue({
      requestId: "r-all",
      snapshots: [rev5],
      applied: true,
      error: null,
    });
    const markWorkspaceTopicRead = vi.fn().mockResolvedValue({
      requestId: "r-one",
      snapshot: makeSnapshot({ revision: 6 }),
      applied: false,
      error: null,
    });
    const client = {
      markAllWorkspaceTopicsRead,
      markWorkspaceTopicRead,
    } as unknown as DaemonClient;
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client,
    } as HostRuntimeSnapshot);

    const snapshots = await markAllTopicsReadOnHost({
      queryClient,
      serverId,
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    expect(markAllWorkspaceTopicsRead).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      epoch: "ep-1",
      observedRevision: 4,
    });
    expect(snapshots).toEqual([rev5]);
    expect(useTopicInboxReadStore.getState().scopes).toEqual({});

    const markResult = await markTopicReadOnHost({
      queryClient,
      serverId,
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      topicKey: "msg:q-1",
      mode: "read",
      epoch: "ep-1",
      seq: 2,
    });
    expect(markResult).toBeNull();
    expect((queryClient.getQueryData(key) as WorkspaceTopicReadSnapshot).revision).toBe(6);
  });
});

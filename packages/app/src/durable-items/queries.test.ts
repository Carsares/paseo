import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchQueryOptions } from "@/data/query";
import { getBlockerObservation, retainBlockerObservation } from "@/workspace-blockers/observation";
import { applyDurableItemUpdateToCache, durableItemsQuery, durableItemsQueryKey } from "./queries";

const runtime = vi.hoisted(() => ({
  snapshots: new Map<string, unknown>(),
  listeners: new Map<string, Set<() => void>>(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getSnapshot: (id: string) => runtime.snapshots.get(id) ?? null,
    subscribe: (id: string, listener: () => void) => {
      let set = runtime.listeners.get(id);
      if (!set) runtime.listeners.set(id, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
  }),
}));

const host = "host";
const workspace = "workspace";
const pending: WorkspaceDurableItem = {
  workspaceId: workspace,
  requestId: "request",
  sourceAgentId: "agent",
  sourceTurnId: "turn",
  title: "Accept trace",
  kind: "acceptance",
  evidence: [],
  createdAt: "2026-01-01T00:00:00Z",
  revision: 1,
  status: "pending",
};
const closed: WorkspaceDurableItem = {
  ...pending,
  status: "decided",
  revision: 2,
  decision: "approve",
  decidedAt: "2026-01-02T00:00:00Z",
};

type List = DaemonClient["listWorkspaceDurableItems"];

function pageWithCursor(
  nextCursor: string | null,
  ...items: WorkspaceDurableItem[]
): Awaited<ReturnType<List>> {
  return { requestId: "call", items, nextCursor, error: null };
}

function page(...items: WorkspaceDurableItem[]): Awaited<ReturnType<List>> {
  return pageWithCursor(null, ...items);
}

function mockHost(
  serverId = host,
  connectionEpoch = 1,
  options?: {
    observeWorkspaceBlockerUpdates?: () => { ready: Promise<void>; release: () => Promise<void> };
  },
) {
  const list = vi.fn<List>();
  runtime.snapshots.set(serverId, {
    connectionStatus: "online",
    client: {
      listWorkspaceDurableItems: list,
      supportsWorkspaceBlockerDispositions: () => Boolean(options?.observeWorkspaceBlockerUpdates),
      observeWorkspaceBlockerUpdates: options?.observeWorkspaceBlockerUpdates,
    },
    connectionEpoch,
    clientGeneration: 1,
  });
  return list;
}

let cache: QueryClient;

function read(serverId: string, workspaceId?: string) {
  return cache.fetchQuery(fetchQueryOptions(durableItemsQuery(serverId, true, workspaceId)));
}

function cached(serverId: string, workspaceId?: string) {
  return cache.getQueryData(durableItemsQueryKey(serverId, workspaceId));
}

function push(serverId: string, item: WorkspaceDurableItem) {
  applyDurableItemUpdateToCache(cache, serverId, { workspaceId: item.workspaceId, item });
}

beforeEach(() => {
  cache = new QueryClient();
});

afterEach(() => {
  cache.clear();
  runtime.snapshots.clear();
  runtime.listeners.clear();
});

it("keeps a pushed item absent from the first host list and scopes the workspace list exactly", async () => {
  const list = mockHost();
  const first = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const scoped = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(first.promise).mockReturnValueOnce(scoped.promise);
  const other = { ...pending, workspaceId: "other" };
  const hostRead = read(host);
  const workspaceRead = read(host, workspace);
  expect(cached(host)).toBeUndefined();
  expect(cached(host, workspace)).toBeUndefined();
  push(host, pending);
  push(host, other);
  first.resolve(page());
  scoped.resolve(page());
  await Promise.all([hostRead, workspaceRead]);
  expect(cached(host)).toEqual([pending, other]);
  expect(cached(host, workspace)).toEqual([pending]);
});

it("retains a close revision across stale lists and older pushes without polluting other hosts", async () => {
  const firstHost = mockHost();
  const secondHost = mockHost("other-host");
  const slow = Promise.withResolvers<Awaited<ReturnType<List>>>();
  firstHost.mockReturnValueOnce(slow.promise).mockResolvedValue(page(pending));
  secondHost.mockResolvedValue(page(pending));
  const firstRead = read(host);
  push(host, closed);
  slow.resolve(page(pending));
  await firstRead;
  expect(cached(host)).toEqual([]);

  push(host, pending);
  await Promise.all([read(host), read(host, workspace), read("other-host")]);
  expect(cached(host)).toEqual([]);
  expect(cached(host, workspace)).toEqual([closed]);
  expect(cached("other-host")).toEqual([pending]);
});

it("merges a close received after a stale workspace response and preserves another item", async () => {
  const list = mockHost();
  const slow = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(slow.promise);
  const baseline = { ...pending, requestId: "another-request" };
  const current = read(host, workspace);
  slow.resolve(page(pending, baseline));
  await Promise.resolve();
  await Promise.resolve();
  push(host, closed);
  await current;
  expect(cached(host, workspace)).toEqual([closed, baseline]);
});

it("replaces cached pending rows with an authoritative empty legacy list", async () => {
  const list = mockHost();
  list.mockResolvedValueOnce(page(pending)).mockResolvedValue(page());
  await read(host);
  expect(cached(host)).toEqual([pending]);
  await read(host);
  expect(cached(host)).toEqual([]);
});

it("rejects old connection responses and clears the old revision history for the replacement", async () => {
  const list = mockHost();
  const slow = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(slow.promise);
  const previous = read(host);
  push(host, closed);
  const replacement = mockHost(host, 2);
  replacement.mockResolvedValue(page(pending));
  slow.resolve(page(pending));
  await expect(previous).rejects.toThrow("Host connection changed");
  await read(host);
  expect(cached(host)).toEqual([pending]);
});

it("lets an authoritative same-revision list clear a pre-read bulkDismissEligible:true push while preserving during-read pushes", async () => {
  const list = mockHost();
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-1",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-1",
    kind: "decision",
    revision: 1,
  };
  const concurrentClose: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-closed",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const concurrentClosedTerminal: WorkspaceDurableItem = {
    ...concurrentClose,
    status: "expired",
    revision: 2,
    expiredAt: "2026-01-02T00:00:00Z",
    resolutionReason: "dismissed",
  };
  const concurrentAdded: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-added",
    kind: "decision",
    revision: 0,
    bulkDismissEligible: true,
  };

  // Pre-read push with bulkDismissEligible: true at revision 1.
  push(host, eligibleDecision);
  // Authoritative list at the same revision omits bulkDismissEligible.
  list.mockResolvedValueOnce(page(revokedDecision, concurrentClose));
  await read(host);
  expect(cached(host)).toEqual([revokedDecision, concurrentClose]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");

  // Authoritative workspace-scoped list at the same revision also obeys the list.
  list.mockResolvedValueOnce(page(revokedDecision));
  await read(host, workspace);
  expect(cached(host, workspace)).toEqual([revokedDecision]);
  expect((cached(host, workspace) as WorkspaceDurableItem[])[0]).not.toHaveProperty(
    "bulkDismissEligible",
  );

  // A live same-revision push arriving during an in-flight read wins over the stale list response,
  // while concurrent higher-revision termination and concurrent new items are also preserved.
  const inFlight = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(inFlight.promise);
  const refresh = read(host);
  push(host, eligibleDecision);
  push(host, revokedDecision);
  push(host, concurrentClosedTerminal);
  push(host, concurrentAdded);
  inFlight.resolve(page(eligibleDecision, concurrentClose));
  await refresh;
  expect(cached(host)).toEqual([revokedDecision, concurrentAdded]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
});

it("applies a live same-revision eligibility revocation push immediately to cached lists", async () => {
  const list = mockHost();
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-live",
    kind: "decision",
    revision: 3,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-live",
    kind: "decision",
    revision: 3,
  };

  list.mockResolvedValueOnce(page(eligibleDecision)).mockResolvedValueOnce(page(eligibleDecision));
  await Promise.all([read(host), read(host, workspace)]);
  push(host, eligibleDecision);
  push(host, revokedDecision);

  expect(cached(host)).toEqual([revokedDecision]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
  expect(cached(host, workspace)).toEqual([revokedDecision]);
  expect((cached(host, workspace) as WorkspaceDurableItem[])[0]).not.toHaveProperty(
    "bulkDismissEligible",
  );
});

it("reconciles same-revision bulkDismissEligible withdrawal from a workspace refresh into the host-global cache", async () => {
  const list = mockHost();
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-withdraw",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "decision-withdraw",
    kind: "decision",
    revision: 2,
  };
  const otherWorkspaceDecision: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "other-decision",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };

  // Step 1: Host-global list caches the item with bulkDismissEligible: true alongside another workspace.
  list.mockResolvedValueOnce(page(eligibleDecision, otherWorkspaceDecision));
  await read(host);
  // Step 2: A pre-read push also repeats bulkDismissEligible: true at the same revision.
  push(host, eligibleDecision);
  expect(cached(host)).toEqual([otherWorkspaceDecision, eligibleDecision]);

  // Step 3: Authoritative workspace-scoped refresh returns the same revision without bulkDismissEligible.
  list.mockResolvedValueOnce(page(revokedDecision));
  await read(host, workspace);

  expect(cached(host, workspace)).toEqual([revokedDecision]);
  expect((cached(host, workspace) as WorkspaceDurableItem[])[0]).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(cached(host)).toEqual([otherWorkspaceDecision, revokedDecision]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).toHaveProperty("bulkDismissEligible", true);
  expect((cached(host) as WorkspaceDurableItem[])[1]).not.toHaveProperty("bulkDismissEligible");
});

it("preserves during-read pushes, higher-revision host entries, and new items when reconciling a workspace refresh into the host-global cache", async () => {
  const list = mockHost();
  const revokedBefore: WorkspaceDurableItem = {
    ...pending,
    requestId: "revoked-item",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedAfter: WorkspaceDurableItem = {
    ...pending,
    requestId: "revoked-item",
    kind: "decision",
    revision: 2,
  };
  const livePushStale: WorkspaceDurableItem = {
    ...pending,
    requestId: "live-push-item",
    kind: "decision",
    revision: 1,
  };
  const livePushDuringRead: WorkspaceDurableItem = {
    ...livePushStale,
    bulkDismissEligible: true,
  };
  const liveClosedStale: WorkspaceDurableItem = {
    ...pending,
    requestId: "live-closed-item",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const liveClosedDuringRead: WorkspaceDurableItem = {
    ...liveClosedStale,
    status: "expired",
    revision: 2,
    expiredAt: "2026-01-02T00:00:00Z",
    resolutionReason: "dismissed",
  };
  const liveAddedDuringRead: WorkspaceDurableItem = {
    ...pending,
    requestId: "live-added-item",
    kind: "decision",
    revision: 0,
    bulkDismissEligible: true,
  };
  const higherHostStale: WorkspaceDurableItem = {
    ...pending,
    requestId: "higher-host-item",
    kind: "decision",
    revision: 1,
  };
  const higherHostCurrent: WorkspaceDurableItem = {
    ...higherHostStale,
    revision: 2,
    title: "Newer revision from host read",
    bulkDismissEligible: true,
  };
  const hostAddedDuringRead: WorkspaceDurableItem = {
    ...pending,
    requestId: "host-added-item",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const workspaceNewItem: WorkspaceDurableItem = {
    ...pending,
    requestId: "workspace-new-item",
    kind: "decision",
    revision: 1,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "other-workspace-item",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };

  // Step 1: Seed host-global cache before starting the concurrent reads.
  list.mockResolvedValueOnce(
    page(revokedBefore, livePushStale, liveClosedStale, higherHostStale, otherWorkspaceItem),
  );
  await read(host);

  // Step 2: Start an earlier host-global read, then start a newer workspace-scoped refresh.
  const hostRefresh = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const workspaceRefresh = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(hostRefresh.promise).mockReturnValueOnce(workspaceRefresh.promise);
  const pendingHostRead = read(host);
  const pendingWorkspaceRead = read(host, workspace);

  // Step 3: The earlier host read resolves first with a higher revision and a brand-new item
  // (without pushes), and live pushes also arrive while the workspace read is still in flight.
  hostRefresh.resolve(
    page(
      revokedBefore,
      livePushStale,
      liveClosedStale,
      higherHostCurrent,
      hostAddedDuringRead,
      otherWorkspaceItem,
    ),
  );
  await pendingHostRead;

  push(host, livePushDuringRead);
  push(host, liveClosedDuringRead);
  push(host, liveAddedDuringRead);

  // Step 4: Now the newer workspace read resolves with its authoritative same-revision
  // withdrawal for revoked-item plus stale snapshots for the concurrently updated items.
  workspaceRefresh.resolve(
    page(revokedAfter, livePushStale, liveClosedStale, higherHostStale, workspaceNewItem),
  );
  await pendingWorkspaceRead;

  expect(cached(host, workspace)).toEqual([
    revokedAfter,
    livePushDuringRead,
    liveClosedDuringRead,
    higherHostCurrent,
    workspaceNewItem,
    liveAddedDuringRead,
  ]);
  expect((cached(host, workspace) as WorkspaceDurableItem[])[0]).not.toHaveProperty(
    "bulkDismissEligible",
  );

  const hostItems = cached(host) as WorkspaceDurableItem[];
  expect(hostItems).toEqual([
    revokedAfter,
    higherHostCurrent,
    hostAddedDuringRead,
    otherWorkspaceItem,
    livePushDuringRead,
    liveAddedDuringRead,
  ]);
  expect(hostItems.find((item) => item.requestId === "workspace-new-item")).toBeUndefined();
  expect(hostItems.find((item) => item.requestId === "revoked-item")).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(hostItems.find((item) => item.requestId === "live-push-item")).toHaveProperty(
    "bulkDismissEligible",
    true,
  );
  expect(hostItems.find((item) => item.requestId === "higher-host-item")).toEqual(
    higherHostCurrent,
  );
  expect(hostItems.find((item) => item.requestId === "live-closed-item")).toBeUndefined();
});

it("does not initialize an uncached host-global query when a workspace list refreshes", async () => {
  const list = mockHost();
  list.mockResolvedValueOnce(page(pending));
  await read(host, workspace);
  expect(cached(host, workspace)).toEqual([pending]);
  expect(cached(host)).toBeUndefined();
});

it("prevents a late earlier host list from re-granting bulkDismissEligible after a newer workspace withdrawal without pushes", async () => {
  const list = mockHost();
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "race-withdraw",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "race-withdraw",
    kind: "decision",
    revision: 2,
  };
  const workspaceAdded: WorkspaceDurableItem = {
    ...pending,
    requestId: "ws-added",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "other-ws",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };

  // Step 1: Host read starts first, then a newer workspace read starts with no live pushes at all.
  const earlierHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const newerWorkspace = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(earlierHost.promise).mockReturnValueOnce(newerWorkspace.promise);
  const hostRead = read(host);
  const workspaceRead = read(host, workspace);

  // Step 2: Newer workspace read commits first and withdraws bulkDismissEligible at the same revision.
  newerWorkspace.resolve(page(revokedDecision, workspaceAdded));
  await workspaceRead;
  expect(cached(host, workspace)).toEqual([revokedDecision, workspaceAdded]);
  expect((cached(host, workspace) as WorkspaceDurableItem[])[0]).not.toHaveProperty(
    "bulkDismissEligible",
  );

  // Step 3: Earlier host read arrives late with stale bulkDismissEligible: true.
  earlierHost.resolve(page(eligibleDecision, otherWorkspaceItem));
  await hostRead;

  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "ws-added"),
  ).toBeUndefined();
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "race-withdraw"),
  ).not.toHaveProperty("bulkDismissEligible");
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "other-ws"),
  ).toEqual(otherWorkspaceItem);
});

it("prevents a late earlier workspace list from overwriting a newer host read or re-inserting absent items", async () => {
  const list = mockHost();
  const grantedByNewerHost: WorkspaceDurableItem = {
    ...pending,
    requestId: "host-wins-grant",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const staleWorkspaceWithoutGrant: WorkspaceDurableItem = {
    ...pending,
    requestId: "host-wins-grant",
    kind: "decision",
    revision: 2,
  };
  const revokedByNewerHost: WorkspaceDurableItem = {
    ...pending,
    requestId: "host-wins-revoke",
    kind: "decision",
    revision: 2,
  };
  const staleWorkspaceWithGrant: WorkspaceDurableItem = {
    ...pending,
    requestId: "host-wins-revoke",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const staleRemovedItem: WorkspaceDurableItem = {
    ...pending,
    requestId: "removed-before-host-read",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "other-ws-keep",
    kind: "decision",
    revision: 1,
  };

  // Step 1: Workspace read starts first, then a newer host read starts and commits first.
  const earlierWorkspace = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const newerHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(earlierWorkspace.promise).mockReturnValueOnce(newerHost.promise);
  const workspaceRead = read(host, workspace);
  const hostRead = read(host);

  newerHost.resolve(page(grantedByNewerHost, revokedByNewerHost, otherWorkspaceItem));
  await hostRead;
  expect(cached(host)).toEqual([grantedByNewerHost, revokedByNewerHost, otherWorkspaceItem]);

  // Step 2: Earlier workspace read arrives late with stale same-revision eligibility and an absent item.
  earlierWorkspace.resolve(
    page(staleWorkspaceWithoutGrant, staleWorkspaceWithGrant, staleRemovedItem),
  );
  await workspaceRead;

  expect(cached(host)).toEqual([grantedByNewerHost, revokedByNewerHost, otherWorkspaceItem]);
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "host-wins-grant"),
  ).toHaveProperty("bulkDismissEligible", true);
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "host-wins-revoke"),
  ).not.toHaveProperty("bulkDismissEligible");
  expect(
    (cached(host) as WorkspaceDurableItem[]).find(
      (item) => item.requestId === "removed-before-host-read",
    ),
  ).toBeUndefined();
  expect(cached(host, workspace)).toEqual([
    grantedByNewerHost,
    revokedByNewerHost,
    staleRemovedItem,
  ]);
});

it("preserves host query invalidation state and updatedAt during partial workspace sync", async () => {
  const list = mockHost();
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "inv-decision",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "inv-decision",
    kind: "decision",
    revision: 2,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "inv-other",
    kind: "decision",
    revision: 1,
  };

  list.mockResolvedValueOnce(page(eligibleDecision, otherWorkspaceItem));
  await read(host);
  await cache.invalidateQueries({
    queryKey: durableItemsQueryKey(host),
    exact: true,
    refetchType: "none",
  });
  const beforeState = cache.getQueryState(durableItemsQueryKey(host));
  expect(beforeState?.isInvalidated).toBe(true);
  const previousUpdatedAt = beforeState?.dataUpdatedAt;

  list.mockResolvedValueOnce(page(revokedDecision));
  await read(host, workspace);

  const afterState = cache.getQueryState(durableItemsQueryKey(host));
  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
  expect(afterState?.isInvalidated).toBe(true);
  expect(afterState?.dataUpdatedAt).toBe(previousUpdatedAt);
});

it("isolates read-order eligibility arbitration across connection epochs", async () => {
  const epochOneList = mockHost(host, 1);
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "epoch-decision",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "epoch-decision",
    kind: "decision",
    revision: 2,
  };

  // Epoch 1: workspace read withdraws eligibility while an older epoch-1 host read is still in flight.
  const staleEpochOneHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  epochOneList
    .mockReturnValueOnce(staleEpochOneHost.promise)
    .mockResolvedValueOnce(page(revokedDecision));
  const oldHostRead = read(host);
  await read(host, workspace);

  // Switch to epoch 2: epoch-1 host read rejects, and epoch-2 starts fresh without epoch-1 history.
  const epochTwoList = mockHost(host, 2);
  epochTwoList.mockResolvedValueOnce(page(eligibleDecision));
  staleEpochOneHost.resolve(page(revokedDecision));
  await expect(oldHostRead).rejects.toThrow("Host connection changed");

  await read(host);
  expect(cached(host)).toEqual([eligibleDecision]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).toHaveProperty("bulkDismissEligible", true);
});

it("never inserts absent pending items from a workspace snapshot into the host cache while syncing existing fields and closures", async () => {
  const list = mockHost();
  const eligibleExisting: WorkspaceDurableItem = {
    ...pending,
    requestId: "existing-revoke",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedExisting: WorkspaceDurableItem = {
    ...pending,
    requestId: "existing-revoke",
    kind: "decision",
    revision: 2,
  };
  const pendingToResolve: WorkspaceDurableItem = {
    ...pending,
    requestId: "existing-resolve",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const resolvedExisting: WorkspaceDurableItem = {
    ...pendingToResolve,
    status: "expired",
    revision: 2,
    expiredAt: "2026-01-02T00:00:00Z",
    resolutionReason: "dismissed",
  };
  const absentOldMember: WorkspaceDurableItem = {
    ...pending,
    requestId: "absent-old-member",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "other-keep",
    kind: "decision",
    revision: 1,
  };

  // Path 1: Direct workspace sync into an already-cached host pending list.
  list.mockResolvedValueOnce(page(eligibleExisting, pendingToResolve, otherWorkspaceItem));
  await read(host);

  list.mockResolvedValueOnce(page(revokedExisting, resolvedExisting, absentOldMember));
  await read(host, workspace);

  expect(cached(host, workspace)).toEqual([revokedExisting, resolvedExisting, absentOldMember]);
  expect(cached(host)).toEqual([revokedExisting, otherWorkspaceItem]);
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "existing-revoke"),
  ).not.toHaveProperty("bulkDismissEligible");
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "existing-resolve"),
  ).toBeUndefined();
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "absent-old-member"),
  ).toBeUndefined();
});

it("keeps during-read live membership across a same-revision workspace snapshot without letting workspace snapshots insert absent host members", async () => {
  const list = mockHost();
  const livePushedEligible: WorkspaceDurableItem = {
    ...pending,
    requestId: "live-then-ws",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const livePushedRevoked: WorkspaceDurableItem = {
    ...pending,
    requestId: "live-then-ws",
    kind: "decision",
    revision: 2,
  };
  const workspaceOnlyAbsent: WorkspaceDurableItem = {
    ...pending,
    requestId: "ws-only-absent",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const pendingInHost: WorkspaceDurableItem = {
    ...pending,
    requestId: "resolved-by-ws",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };
  const resolvedInWs: WorkspaceDurableItem = {
    ...pendingInHost,
    status: "expired",
    revision: 2,
    expiredAt: "2026-01-02T00:00:00Z",
    resolutionReason: "dismissed",
  };
  const preReadLivePush: WorkspaceDurableItem = {
    ...pending,
    requestId: "pre-read-live",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const preReadWsSnapshot: WorkspaceDurableItem = {
    ...pending,
    requestId: "pre-read-live",
    kind: "decision",
    revision: 2,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "other-host-item",
    kind: "decision",
    revision: 1,
  };

  // Pre-read live push arrives BEFORE the host read starts.
  push(host, preReadLivePush);

  // Earlier host read starts; during the read, a real live push arrives for live-then-ws,
  // and then a later workspace read completes first with a same-revision revocation for
  // live-then-ws, a snapshot for pre-read-live, a closure for resolved-by-ws, and an absent item.
  const earlierHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const laterWorkspace = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(earlierHost.promise).mockReturnValueOnce(laterWorkspace.promise);

  const hostRead = read(host);
  push(host, livePushedEligible);
  const workspaceRead = read(host, workspace);

  laterWorkspace.resolve(
    page(livePushedRevoked, preReadWsSnapshot, resolvedInWs, workspaceOnlyAbsent),
  );
  await workspaceRead;

  // Earlier host read completes without live-then-ws, pre-read-live, or ws-only-absent.
  earlierHost.resolve(page(pendingInHost, otherWorkspaceItem));
  await hostRead;

  const hostItems = cached(host) as WorkspaceDurableItem[];
  // - live-then-ws MUST be inserted (real during-read live push was not erased by the same-revision
  //   workspace snapshot) AND have its bulkDismissEligible withdrawal from the newer workspace read.
  // - resolved-by-ws MUST be removed (existing host member resolved in newer workspace read).
  // - pre-read-live MUST NOT be re-inserted (live push predated host read; workspace snapshot cannot promote it).
  // - ws-only-absent MUST NOT be inserted (workspace snapshot alone cannot add host membership).
  expect(hostItems).toEqual([otherWorkspaceItem, livePushedRevoked]);
  expect(hostItems.find((item) => item.requestId === "live-then-ws")).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(hostItems.find((item) => item.requestId === "resolved-by-ws")).toBeUndefined();
  expect(hostItems.find((item) => item.requestId === "pre-read-live")).toBeUndefined();
  expect(hostItems.find((item) => item.requestId === "ws-only-absent")).toBeUndefined();
});

it("preserves partial workspace eligibility withdrawal across blocker subscription reset without transient error or revert", async () => {
  const ready = Promise.withResolvers<void>();
  const releaseSub = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const list = mockHost(host, 1, {
    observeWorkspaceBlockerUpdates: () => ({ ready: ready.promise, release: releaseSub }),
  });

  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "obs-cancel-revoke",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "obs-cancel-revoke",
    kind: "decision",
    revision: 2,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "obs-other",
    kind: "decision",
    revision: 1,
  };

  // Step 1: Seed host cache with eligibleDecision.
  list.mockResolvedValueOnce(page(eligibleDecision, otherWorkspaceItem));
  await read(host);
  const seededUpdatedAt = cache.getQueryState(durableItemsQueryKey(host))?.dataUpdatedAt;
  expect(seededUpdatedAt).toBeGreaterThan(0);

  // Step 2: Start a pre-subscription multi-page host read (so React Query captures #revertState
  // with eligibleDecision, and we also verify replacement stops further page fetches).
  const preSubHostPage1 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const postSubHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list
    .mockReturnValueOnce(preSubHostPage1.promise)
    .mockResolvedValueOnce(page(revokedDecision))
    .mockReturnValueOnce(postSubHost.promise);

  const preSubHostPromise = read(host).catch(() => undefined);

  // Step 3: While the pre-subscription host read is in flight, a workspace refresh withdraws
  // bulkDismissEligible via partial host cache sync (query.setState).
  await read(host, workspace);
  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
  expect(cache.getQueryState(durableItemsQueryKey(host))?.dataUpdatedAt).toBe(seededUpdatedAt);

  // Record every observer and cache transition across subscription replacement.
  const observedStatuses: string[] = [];
  const observedEligibilities: Array<boolean | undefined> = [];
  const successActionsDuringReset: Array<{ manual?: boolean }> = [];
  const hostObserver = new QueryObserver(
    cache,
    fetchQueryOptions(durableItemsQuery(host, true, undefined, true)),
  );
  const unsubscribeObserver = hostObserver.subscribe((result) => {
    observedStatuses.push(result.status);
    const target = result.data?.find((item) => item.requestId === "obs-cancel-revoke");
    observedEligibilities.push(target?.bulkDismissEligible);
  });
  const stopCacheWatch = cache.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.query.queryHash ===
        cache.getQueryCache().find({ queryKey: durableItemsQueryKey(host), exact: true })
          ?.queryHash &&
      event.action.type === "success"
    ) {
      successActionsDuringReset.push({ manual: event.action.manual });
    }
  });

  // Step 4: Start the real production blocker observation path and acknowledge the subscription.
  const stopObservation = retainBlockerObservation(cache, host);
  try {
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: false,
      durableReady: false,
    });

    ready.resolve();
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(4);
    });

    // Immediately after subscription-ack replacement and while the post-subscription host read is
    // still in flight:
    // 1) The partial workspace eligibility withdrawal MUST survive without any transient revert.
    expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
    expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
    expect(observedEligibilities).not.toContain(true);
    // 2) The shared query MUST NOT enter CancelledError / error status (which breaks sidebar status).
    const duringPostReadState = cache.getQueryState(durableItemsQueryKey(host));
    expect(duringPostReadState?.status).toBe("success");
    expect(duringPostReadState?.error).toBeNull();
    expect(duringPostReadState?.isInvalidated).toBe(false);
    expect(duringPostReadState?.dataUpdatedAt).toBe(seededUpdatedAt);
    expect(observedStatuses).not.toContain("error");
    // 3) Replacement MUST NOT count as a confirmed complete list or emit a success action.
    expect(successActionsDuringReset).toEqual([]);
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    // Even if the superseded pre-subscription host read's page 1 resolves with a nextCursor and
    // stale eligibility, it must stop pagination immediately and never request page 2 or overwrite.
    // Note: silent replacement piggybacks preSubHostPromise onto postSubHost, so flush microtasks
    // rather than awaiting preSubHostPromise before settling postSubHost.
    preSubHostPage1.resolve(pageWithCursor("stale-page-2", eligibleDecision, otherWorkspaceItem));
    await Promise.resolve();
    await Promise.resolve();
    expect(list).toHaveBeenCalledTimes(4);
    expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
    expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    // Step 5: Real post-subscription host read fails with a real network error; revocation still
    // survives, error is reported cleanly, and list stays unconfirmed until a later read succeeds.
    postSubHost.reject(new Error("transient read error"));
    await preSubHostPromise;
    await vi.waitFor(() => {
      expect(cache.getQueryState(durableItemsQueryKey(host))?.fetchStatus).toBe("idle");
    });
    expect(cache.getQueryState(durableItemsQueryKey(host))?.status).toBe("error");
    expect((cache.getQueryState(durableItemsQueryKey(host))?.error as Error)?.message).toBe(
      "transient read error",
    );
    expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
    expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    // Step 6: A subsequent real post-subscription host read succeeds and confirms the full list.
    list.mockResolvedValueOnce(page(revokedDecision, otherWorkspaceItem));
    await read(host);
    await vi.waitFor(() => {
      expect(getBlockerObservation(cache, host)?.durableReady).toBe(true);
    });
    expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
    expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
    const confirmedState = cache.getQueryState(durableItemsQueryKey(host));
    expect(confirmedState?.status).toBe("success");
    expect(confirmedState?.isInvalidated).toBe(false);
  } finally {
    stopObservation();
    stopCacheWatch();
    unsubscribeObserver();
  }
});

it("orders paginated host and workspace reads per page request start instead of whole-read start", async () => {
  const list = mockHost();
  const page1StaleEligible: WorkspaceDurableItem = {
    ...pending,
    requestId: "page1-item",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const page1WsRevoked: WorkspaceDurableItem = {
    ...page1StaleEligible,
  };
  delete page1WsRevoked.bulkDismissEligible;

  const page2OldEligible: WorkspaceDurableItem = {
    ...pending,
    requestId: "page2-item",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const page2HostRevoked: WorkspaceDurableItem = {
    ...page2OldEligible,
  };
  delete page2HostRevoked.bulkDismissEligible;

  const dedupEligible: WorkspaceDurableItem = {
    ...pending,
    requestId: "cross-page-dedup",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const dedupRevoked: WorkspaceDurableItem = {
    ...dedupEligible,
  };
  delete dedupRevoked.bulkDismissEligible;

  const higherRevPage1: WorkspaceDurableItem = {
    ...pending,
    requestId: "higher-rev-page1",
    kind: "decision",
    revision: 3,
    bulkDismissEligible: true,
  };
  const higherRevWsRevoked: WorkspaceDurableItem = {
    ...higherRevPage1,
  };
  delete higherRevWsRevoked.bulkDismissEligible;
  const staleLowerRevPage2: WorkspaceDurableItem = {
    ...pending,
    requestId: "higher-rev-page1",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };

  const liveAddedBetweenPages: WorkspaceDurableItem = {
    ...pending,
    requestId: "live-between-pages",
    kind: "decision",
    revision: 0,
    bulkDismissEligible: true,
  };
  const wsOnlyAbsentBetweenPages: WorkspaceDurableItem = {
    ...pending,
    requestId: "ws-only-between-pages",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };

  const hostPage1 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const hostPage2 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list
    .mockReturnValueOnce(hostPage1.promise)
    .mockResolvedValueOnce(
      page(
        page1WsRevoked,
        page2OldEligible,
        dedupEligible,
        higherRevWsRevoked,
        wsOnlyAbsentBetweenPages,
      ),
    )
    .mockReturnValueOnce(hostPage2.promise);

  // Step 1: Host starts page 1.
  const hostRead = read(host);

  // Step 2: While host page 1 is in flight, workspace commits same-revision snapshots (old
  // bulkDismissEligible:true for page2-item & cross-page-dedup, revocation for page1-item &
  // higher-rev-page1, plus an absent workspace-only item) and a real live push arrives.
  await read(host, workspace);
  push(host, liveAddedBetweenPages);

  // Step 3: Host page 1 finishes (started BEFORE workspace read), then host requests page 2
  // (started AFTER workspace read, after eligibility was revoked on the server).
  hostPage1.resolve(pageWithCursor("page-2", page1StaleEligible, dedupEligible, higherRevPage1));
  await vi.waitFor(() => {
    expect(list).toHaveBeenCalledTimes(3);
  });
  hostPage2.resolve(page(page2HostRevoked, dedupRevoked, staleLowerRevPage2));
  await hostRead;

  const hostItems = cached(host) as WorkspaceDurableItem[];
  // - page1-item came from page 1 (before ws): newer ws revocation wins.
  // - page2-item came from page 2 (after ws): page 2 revocation wins over older ws eligible:true.
  // - cross-page-dedup appeared on page 1 and page 2 (same rev): page 2's order wins over older ws.
  // - higher-rev-page1 had rev 3 on page 1 and stale rev 2 on page 2: rev 3 keeps page 1's order,
  //   so the intervening ws revocation at rev 3 wins.
  // - live-between-pages arrived via real live push during the paginated read: inserted.
  // - ws-only-between-pages came only from workspace snapshot: MUST NOT be inserted.
  expect(hostItems).toEqual([
    page1WsRevoked,
    dedupRevoked,
    higherRevWsRevoked,
    page2HostRevoked,
    liveAddedBetweenPages,
  ]);
  expect(hostItems.find((item) => item.requestId === "page1-item")).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(hostItems.find((item) => item.requestId === "page2-item")).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(hostItems.find((item) => item.requestId === "cross-page-dedup")).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(hostItems.find((item) => item.requestId === "higher-rev-page1")).not.toHaveProperty(
    "bulkDismissEligible",
  );
  expect(hostItems.find((item) => item.requestId === "ws-only-between-pages")).toBeUndefined();
});

it("arbitrates mutual pagination between workspace and host reads per page start without inserting absent host members", async () => {
  const list = mockHost();
  const wsPage1Eligible: WorkspaceDurableItem = {
    ...pending,
    requestId: "mutual-p1",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const hostRevokedP1: WorkspaceDurableItem = {
    ...wsPage1Eligible,
  };
  delete hostRevokedP1.bulkDismissEligible;

  const hostEligibleP2: WorkspaceDurableItem = {
    ...pending,
    requestId: "mutual-p2",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const wsPage2RevokedP2: WorkspaceDurableItem = {
    ...hostEligibleP2,
  };
  delete wsPage2RevokedP2.bulkDismissEligible;

  const wsAbsentP2: WorkspaceDurableItem = {
    ...pending,
    requestId: "mutual-ws-absent",
    kind: "decision",
    revision: 1,
    bulkDismissEligible: true,
  };

  const wsPage1 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const wsPage2 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list
    .mockReturnValueOnce(wsPage1.promise)
    .mockResolvedValueOnce(page(hostRevokedP1, hostEligibleP2))
    .mockReturnValueOnce(wsPage2.promise);

  // Workspace starts page 1; while in flight, host completes a full read; then workspace starts page 2.
  const wsRead = read(host, workspace);
  await read(host);
  expect(cached(host)).toEqual([hostRevokedP1, hostEligibleP2]);

  wsPage1.resolve(pageWithCursor("ws-page-2", wsPage1Eligible));
  await vi.waitFor(() => {
    expect(list).toHaveBeenCalledTimes(3);
  });
  wsPage2.resolve(page(wsPage2RevokedP2, wsAbsentP2));
  await wsRead;

  // mutual-p1 from ws page 1 (before host read) yields to host's revocation.
  // mutual-p2 from ws page 2 (after host read) revokes host cache eligibility.
  // mutual-ws-absent stays in workspace cache only and is never inserted into host cache.
  expect(cached(host, workspace)).toEqual([hostRevokedP1, wsPage2RevokedP2, wsAbsentP2]);
  expect(cached(host)).toEqual([hostRevokedP1, wsPage2RevokedP2]);
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "mutual-p1"),
  ).not.toHaveProperty("bulkDismissEligible");
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "mutual-p2"),
  ).not.toHaveProperty("bulkDismissEligible");
  expect(
    (cached(host) as WorkspaceDurableItem[]).find((item) => item.requestId === "mutual-ws-absent"),
  ).toBeUndefined();
});

it("keeps partial workspace eligibility withdrawal when the last QueryObserver unmounts during a cached background host read and bounds stale pagination", async () => {
  const list = mockHost();
  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "unmount-revoke",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "unmount-revoke",
    kind: "decision",
    revision: 2,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "unmount-other",
    kind: "decision",
    revision: 1,
  };

  // Step 1: Seed host cache and mark invalidated to verify partial sync preserves status,
  // isInvalidated, and dataUpdatedAt even across last-observer unmount.
  list.mockResolvedValueOnce(page(eligibleDecision, otherWorkspaceItem));
  await read(host);
  await cache.invalidateQueries({
    queryKey: durableItemsQueryKey(host),
    exact: true,
    refetchType: "none",
  });
  const seededState = cache.getQueryState(durableItemsQueryKey(host));
  const seededUpdatedAt = seededState?.dataUpdatedAt;
  expect(seededState?.isInvalidated).toBe(true);

  // Step 2: Mount a real QueryObserver on the cached host query so it starts a background refetch.
  const backgroundHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(backgroundHost.promise).mockResolvedValueOnce(page(revokedDecision));

  const observer = new QueryObserver(
    cache,
    fetchQueryOptions(durableItemsQuery(host, true, undefined, true)),
  );
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => {
    expect(list).toHaveBeenCalledTimes(2);
  });

  // Step 3: While the background host refetch is in flight, a workspace refresh withdraws
  // bulkDismissEligible via partial host cache sync.
  await read(host, workspace);
  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);

  const seenDuringUnmount: Array<{
    status: string;
    isInvalidated: boolean;
    eligible?: boolean;
  }> = [];
  const stopWatch = cache.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.query.queryHash ===
        cache.getQueryCache().find({ queryKey: durableItemsQueryKey(host), exact: true })?.queryHash
    ) {
      const data = event.query.state.data as WorkspaceDurableItem[] | undefined;
      seenDuringUnmount.push({
        status: event.query.state.status,
        isInvalidated: event.query.state.isInvalidated,
        eligible: data?.find((item) => item.requestId === "unmount-revoke")?.bulkDismissEligible,
      });
    }
  });

  // Step 4: Unmount the LAST QueryObserver while the cached background host read is still in flight.
  unsubscribe();

  const stateAfterUnmount = cache.getQueryState(durableItemsQueryKey(host));
  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
  expect(stateAfterUnmount?.status).toBe("success");
  expect(stateAfterUnmount?.error).toBeNull();
  expect(stateAfterUnmount?.isInvalidated).toBe(true);
  expect(stateAfterUnmount?.dataUpdatedAt).toBe(seededUpdatedAt);
  expect(seenDuringUnmount.some((entry) => entry.eligible === true)).toBe(false);
  expect(seenDuringUnmount.some((entry) => entry.status === "error")).toBe(false);

  // Step 5: Background host read resolves with stale eligibleDecision; the newer workspace
  // revocation wins at commit and the fetch settles cleanly.
  backgroundHost.resolve(page(eligibleDecision, otherWorkspaceItem));
  await vi.waitFor(() => {
    expect(cache.getQueryState(durableItemsQueryKey(host))?.fetchStatus).toBe("idle");
  });
  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
  expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
  stopWatch();

  // Step 6: Verify stale-source pagination bound when a cached background host read has unmounted
  // observers and the connection epoch changes before page 2.
  const stalePage1 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(stalePage1.promise);
  const observer2 = new QueryObserver(
    cache,
    fetchQueryOptions(durableItemsQuery(host, true, undefined, true)),
  );
  const unsubscribe2 = observer2.subscribe(() => {});
  await vi.waitFor(() => {
    expect(list).toHaveBeenCalledTimes(4);
  });
  unsubscribe2();
  // Connection epoch changes while page 1 is still in flight.
  mockHost(host, 2);
  stalePage1.resolve(pageWithCursor("should-never-fetch-page-2", revokedDecision));
  await vi.waitFor(() => {
    expect(cache.getQueryState(durableItemsQueryKey(host))?.fetchStatus).toBe("idle");
  });
  // Old client's list mock must NOT have been called a 5th time for page 2.
  expect(list).toHaveBeenCalledTimes(4);
});

it("replaces an uncached pre-subscription host read cleanly without entering error state", async () => {
  const ready = Promise.withResolvers<void>();
  const releaseSub = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const list = mockHost(host, 1, {
    observeWorkspaceBlockerUpdates: () => ({ ready: ready.promise, release: releaseSub }),
  });

  const preSubHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const postSubHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(preSubHost.promise).mockReturnValueOnce(postSubHost.promise);

  const observer = new QueryObserver(
    cache,
    fetchQueryOptions(durableItemsQuery(host, true, undefined, true)),
  );
  const seenStatuses: string[] = [];
  const unsubscribe = observer.subscribe((result) => {
    seenStatuses.push(result.status);
  });
  const stopObservation = retainBlockerObservation(cache, host);
  try {
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(1);
    });
    ready.resolve();
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(2);
    });
    expect(seenStatuses).not.toContain("error");
    expect(cache.getQueryState(durableItemsQueryKey(host))?.status).toBe("pending");
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    postSubHost.resolve(page(pending));
    await vi.waitFor(() => {
      expect(getBlockerObservation(cache, host)?.durableReady).toBe(true);
    });
    expect(cached(host)).toEqual([pending]);
    expect(cache.getQueryState(durableItemsQueryKey(host))?.status).toBe("success");
  } finally {
    stopObservation();
    unsubscribe();
  }
});

it("does not prematurely confirm durableReady or abort post-ack pagination when subscription ack lands between pre-sub retryer fulfillment and Query commit", async () => {
  const ready = Promise.withResolvers<void>();
  const releaseSub = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const list = mockHost(host, 1, {
    observeWorkspaceBlockerUpdates: () => ({ ready: ready.promise, release: releaseSub }),
  });

  const eligibleDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "gate-revoke",
    kind: "decision",
    revision: 2,
    bulkDismissEligible: true,
  };
  const revokedDecision: WorkspaceDurableItem = {
    ...pending,
    requestId: "gate-revoke",
    kind: "decision",
    revision: 2,
  };
  const otherWorkspaceItem: WorkspaceDurableItem = {
    ...pending,
    workspaceId: "other-workspace",
    requestId: "gate-other",
    kind: "decision",
    revision: 1,
  };

  // Step 1: Seed host cache so the pre-subscription host read runs as a cached background read.
  list.mockResolvedValueOnce(page(eligibleDecision, otherWorkspaceItem));
  await read(host);

  // Step 2: Start pre-subscription host read (call #2), then withdraw eligibility via workspace
  // refresh (call #3). Queue a 2-page post-subscription host read (calls #4 and #5).
  const preSubHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const postSubPage1 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const postSubPage2 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list
    .mockReturnValueOnce(preSubHost.promise)
    .mockResolvedValueOnce(page(revokedDecision))
    .mockReturnValueOnce(postSubPage1.promise)
    .mockReturnValueOnce(postSubPage2.promise);

  const preSubReadPromise = read(host).catch(() => undefined);
  await read(host, workspace);
  expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);

  const observedStatuses: string[] = [];
  const observedEligibilities: Array<boolean | undefined> = [];
  const hostObserver = new QueryObserver(
    cache,
    fetchQueryOptions(durableItemsQuery(host, true, undefined, true)),
  );
  const unsubscribeObserver = hostObserver.subscribe((result) => {
    observedStatuses.push(result.status);
    const target = result.data?.find((item) => item.requestId === "gate-revoke");
    observedEligibilities.push(target?.bulkDismissEligible);
  });

  const stopObservation = retainBlockerObservation(cache, host);
  try {
    // Step 3: Hit the exact microtask gate between pre-sub retryer.promise fulfillment and
    // Query.setData commit:
    // - preSubHost.resolve queues listDurableItems (MT1) -> readDurableItemList (MT2) ->
    //   retryer resolve/thenable fulfillment (MT3) -> Query.setData commit (MT4).
    // - After two microtasks, ready.resolve queues observation's post-ack continuation into MT3
    //   immediately after retryer fulfillment and strictly before Query.setData commits in MT4.
    const hostQuery = cache
      .getQueryCache()
      .find<WorkspaceDurableItem[]>({ queryKey: durableItemsQueryKey(host), exact: true });
    const preSubRetryerPromise = hostQuery?.promise;
    expect(preSubRetryerPromise).toBeDefined();

    let preSubRetryerFulfilled = false;
    let preSubQueryCommitted = false;
    let ackBeforePreSubCommit = false;
    void preSubRetryerPromise?.then(() => {
      preSubRetryerFulfilled = true;
      return undefined;
    });
    const stopCommitWatch = cache.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.query === hostQuery &&
        event.action.type === "success" &&
        !event.action.manual
      ) {
        preSubQueryCommitted = true;
      }
    });
    void ready.promise.then(() => {
      ackBeforePreSubCommit = !preSubQueryCommitted;
      return undefined;
    });

    preSubHost.resolve(page(eligibleDecision, otherWorkspaceItem));
    await Promise.resolve();
    await Promise.resolve();
    expect(preSubRetryerFulfilled).toBe(false);
    expect(preSubQueryCommitted).toBe(false);
    ready.resolve();

    // Wait for the post-subscription host read's page 1 request to be issued.
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(4);
    });
    await preSubReadPromise;
    stopCommitWatch();
    // Prove the test hit the exact gate: ack landed before Query.setData committed, AND the
    // pre-sub retryer fulfilled and committed (was NOT silently cancelled before fulfillment).
    expect(ackBeforePreSubCommit).toBe(true);
    expect(preSubRetryerFulfilled).toBe(true);
    expect(preSubQueryCommitted).toBe(true);

    // Pre-sub commit must NEVER have flipped durableReady to true or reverted eligibility or errored,
    // and the replacement post-ack read must still own fetchStatus: "fetching" (catching any removal
    // of settling-commit draining where the pre-sub commit clobbers fetchStatus to "idle").
    expect(cache.getQueryState(durableItemsQueryKey(host))?.fetchStatus).toBe("fetching");
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });
    expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
    expect(observedEligibilities).not.toContain(true);
    expect(observedStatuses).not.toContain("error");

    // Step 4: Post-sub page 1 resolves with a cursor; page 2 MUST be requested (not falsely aborted
    // by pre-sub commit flipping query.fetchStatus to idle).
    postSubPage1.resolve(pageWithCursor("post-page-2", revokedDecision));
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(5);
    });
    expect(list.mock.calls[4]?.[0]).toMatchObject({
      statusFilter: "pending",
      cursor: "post-page-2",
    });
    expect(cache.getQueryState(durableItemsQueryKey(host))?.fetchStatus).toBe("fetching");
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });
    expect(observedStatuses).not.toContain("error");

    // Step 5: Only after post-sub page 2 completes and commits does durableReady become true.
    postSubPage2.resolve(page(otherWorkspaceItem));
    await vi.waitFor(() => {
      expect(getBlockerObservation(cache, host)?.durableReady).toBe(true);
    });
    expect(cached(host)).toEqual([revokedDecision, otherWorkspaceItem]);
    expect((cached(host) as WorkspaceDurableItem[])[0]).not.toHaveProperty("bulkDismissEligible");
    expect(observedEligibilities).not.toContain(true);
    expect(observedStatuses).not.toContain("error");
    const finalState = cache.getQueryState(durableItemsQueryKey(host));
    expect(finalState?.status).toBe("success");
    expect(finalState?.error).toBeNull();
    expect(finalState?.isInvalidated).toBe(false);
  } finally {
    stopObservation();
    unsubscribeObserver();
  }
});

it("unlocks durableReady when a concurrent post-ack read starts during empty-cache cancelQueries while still rejecting pre-ack reads", async () => {
  const ready = Promise.withResolvers<void>();
  const releaseSub = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const list = mockHost(host, 1, {
    observeWorkspaceBlockerUpdates: () => ({ ready: ready.promise, release: releaseSub }),
  });

  const preSubHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  const concurrentPostAckHost = Promise.withResolvers<Awaited<ReturnType<List>>>();
  list.mockReturnValueOnce(preSubHost.promise).mockReturnValueOnce(concurrentPostAckHost.promise);

  // Start pre-subscription host read #1 on an empty cache (data === undefined).
  const preSubPromise = read(host).catch(() => undefined);
  await vi.waitFor(() => {
    expect(list).toHaveBeenCalledTimes(1);
  });

  // Subscribe to the real QueryCache event emitted synchronously by cancelQueries({ revert: true })
  // and start concurrent host read #2 before `await cache.cancelQueries(...)` resumes.
  const hostQueryKey = durableItemsQueryKey(host);
  let concurrentReadStarted = false;
  let concurrentReadPromise: Promise<unknown> | undefined;
  const stopTrigger = cache.getQueryCache().subscribe((event) => {
    if (
      !concurrentReadStarted &&
      event.type === "updated" &&
      event.action.type === "setState" &&
      event.query.state.data === undefined &&
      event.query.state.fetchStatus === "idle" &&
      event.query === cache.getQueryCache().find({ queryKey: hostQueryKey, exact: true })
    ) {
      concurrentReadStarted = true;
      concurrentReadPromise = read(host);
    }
  });

  const stopObservation = retainBlockerObservation(cache, host);
  try {
    ready.resolve();
    await vi.waitFor(() => {
      expect(concurrentReadStarted).toBe(true);
      expect(list).toHaveBeenCalledTimes(2);
    });
    stopTrigger();

    // Even if the cancelled pre-sub read #1 settles now, it must NOT unlock durableReady.
    preSubHost.resolve(page(pending));
    await preSubPromise;
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    // Query.fetch on empty cache reused concurrent post-ack read #2 (token 2). When read #2
    // completes, it IS a post-ack complete host read and MUST unlock durableReady.
    concurrentPostAckHost.resolve(page(pending));
    await concurrentReadPromise;
    await vi.waitFor(() => {
      expect(getBlockerObservation(cache, host)?.durableReady).toBe(true);
    });
    expect(cached(host)).toEqual([pending]);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    stopTrigger();
    stopObservation();
  }
});

it("aborts stale observation work after drain returns false when released for same-source re-subscribe or epoch switch", async () => {
  // Part 1: Same-source release + immediate re-subscribe during the microtask after drain returns false.
  const ready1 = Promise.withResolvers<void>();
  const ready2 = Promise.withResolvers<void>();
  const releaseSub1 = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const releaseSub2 = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  let subCall = 0;
  const listEpoch1 = mockHost(host, 1, {
    observeWorkspaceBlockerUpdates: () =>
      ++subCall === 1
        ? { ready: ready1.promise, release: releaseSub1 }
        : { ready: ready2.promise, release: releaseSub2 },
  });
  const postSub2 = Promise.withResolvers<Awaited<ReturnType<List>>>();
  listEpoch1.mockReturnValueOnce(postSub2.promise);

  const queryCache = cache.getQueryCache();
  const subscribeSpy = vi.spyOn(queryCache, "subscribe");

  const stop1 = retainBlockerObservation(cache, host);
  let stop2: (() => void) | undefined;
  try {
    // Resolve ready1; loadDurableSnapshot #1 publishes subscribed:true and suspends on
    // `await drainSettlingHostDurableRead(...)` (which returns false on the next microtask).
    ready1.resolve();
    await Promise.resolve();
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    // Release observation #1 and immediately re-subscribe on the SAME source before drain resumes.
    stop1();
    stop2 = retainBlockerObservation(cache, host);
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: false,
      durableReady: false,
    });

    // Flush microtasks so observation #1 resumes from `drainSettlingHostDurableRead` (returning false).
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Dead observation #1 MUST NOT issue any host read or register a leaked QueryCache subscriber.
    expect(listEpoch1).toHaveBeenCalledTimes(0);
    expect(subscribeSpy).toHaveBeenCalledTimes(0);

    // New observation #2 completes normally once ready2 resolves.
    ready2.resolve();
    await vi.waitFor(() => {
      expect(listEpoch1).toHaveBeenCalledTimes(1);
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    postSub2.resolve(page(pending));
    await vi.waitFor(() => {
      expect(getBlockerObservation(cache, host)?.durableReady).toBe(true);
    });
    expect(cached(host)).toEqual([pending]);
  } finally {
    stop2?.();
    subscribeSpy.mockRestore();
  }

  // Part 2: Connection epoch switch during the microtask after drain returns false.
  cache.clear();
  const epoch1Ready = Promise.withResolvers<void>();
  const epoch2Ready = Promise.withResolvers<void>();
  const releaseEpoch1 = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const releaseEpoch2 = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const epoch1List = mockHost(host, 1, {
    observeWorkspaceBlockerUpdates: () => ({ ready: epoch1Ready.promise, release: releaseEpoch1 }),
  });

  const subscribeSpy2 = vi.spyOn(cache.getQueryCache(), "subscribe");
  const stopEpochObs = retainBlockerObservation(cache, host);
  try {
    epoch1Ready.resolve();
    await Promise.resolve();
    expect(getBlockerObservation(cache, host)).toMatchObject({
      subscribed: true,
      durableReady: false,
    });

    // Switch runtime to epoch 2 and notify runtime listeners while epoch 1 is suspended on drain.
    const epoch2List = mockHost(host, 2, {
      observeWorkspaceBlockerUpdates: () => ({
        ready: epoch2Ready.promise,
        release: releaseEpoch2,
      }),
    });
    const epoch2HostRead = Promise.withResolvers<Awaited<ReturnType<List>>>();
    epoch2List.mockReturnValueOnce(epoch2HostRead.promise);
    for (const listener of runtime.listeners.get(host) ?? []) listener();

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Dead epoch 1 flow MUST NOT issue a read against either epoch or leak a cache subscriber.
    expect(epoch1List).toHaveBeenCalledTimes(0);
    expect(epoch2List).toHaveBeenCalledTimes(0);
    expect(subscribeSpy2).toHaveBeenCalledTimes(0);

    // Epoch 2 completes normally once epoch2Ready resolves.
    epoch2Ready.resolve();
    await vi.waitFor(() => {
      expect(epoch2List).toHaveBeenCalledTimes(1);
    });
    expect(subscribeSpy2).toHaveBeenCalledTimes(1);
    epoch2HostRead.resolve(page(pending));
    await vi.waitFor(() => {
      expect(getBlockerObservation(cache, host)?.durableReady).toBe(true);
    });
    expect(cached(host)).toEqual([pending]);
  } finally {
    stopEpochObs();
    subscribeSpy2.mockRestore();
  }
});

import { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchQueryOptions } from "@/data/query";
import { applyDurableItemUpdateToCache, durableItemsQuery, durableItemsQueryKey } from "./queries";

const runtime = vi.hoisted(() => ({
  snapshots: new Map<string, unknown>(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getSnapshot: (id: string) => runtime.snapshots.get(id) ?? null }),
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

function page(...items: WorkspaceDurableItem[]): Awaited<ReturnType<List>> {
  return { requestId: "call", items, nextCursor: null, error: null };
}

function mockHost(serverId = host, connectionEpoch = 1) {
  const list = vi.fn<List>();
  runtime.snapshots.set(serverId, {
    connectionStatus: "online",
    client: { listWorkspaceDurableItems: list },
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

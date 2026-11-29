// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  TASK_LEDGER_REFRESH_MS,
  applyWorkspaceTasksUpdateToCache,
  workspaceTasksQueryKey,
} from "@/composer/workspace-task-ledger/query";
import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import {
  buildWorkspaceBlockers,
  workspaceBlockerScopeKey,
  type WorkspaceBlockerScope,
} from "./model";
import { useWorkspaceBlockerTasks } from "./queries";

const runtime = vi.hoisted(() => {
  const listWorkspaceTasks = vi.fn();
  const snapshot = {
    clientGeneration: 2,
    connectionEpoch: 1,
    connectionStatus: "online",
    client: { listWorkspaceTasks },
  };
  return {
    listWorkspaceTasks,
    snapshot,
    focused: { current: null as WorkspaceBlockerScope | null },
  };
});

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getSnapshot: () => runtime.snapshot,
    subscribe: () => () => {},
  }),
}));

vi.mock("@/components/retained-panel", () => ({ useRetainedPanelActive: () => true }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppVisible: () => true }));
vi.mock("@/durable-items/queries", () => ({ useGlobalDurableItems: () => ({ items: [] }) }));
vi.mock("@/navigation/workspace-route-navigation", () => ({
  getFocusedWorkspaceSelection: () => runtime.focused.current,
}));

const scope = { serverId: "server", workspaceId: "workspace" };
const unsupported = { serverId: "unsupported", workspaceId: "other" };
const key = workspaceBlockerScopeKey(scope);
const blocked: WorkspaceTaskSummary = {
  taskId: "task",
  title: "Export",
  status: "awaiting_decision",
  tier: "T1",
  participants: [],
  createdAt: "2026-11-25T08:00:00.000Z",
  updatedAt: "2026-11-25T08:00:00.000Z",
};

let cache: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: cache }, children);
}

beforeEach(() => {
  cache = new QueryClient();
  runtime.listWorkspaceTasks.mockReset();
  runtime.focused.current = null;
  const store = useSessionStore.getState();
  store.initializeSession(scope.serverId, null, 2);
  store.updateSessionServerInfo(scope.serverId, {
    serverId: scope.serverId,
    hostname: null,
    version: "test",
    features: { workspaceTaskLedger: true, workspaceButlerV1: true },
  });
  store.initializeSession(unsupported.serverId, null, 2);
});

afterEach(() => {
  cleanup();
  cache.clear();
  useSessionStore.getState().clearSession(scope.serverId);
  useSessionStore.getState().clearSession(unsupported.serverId);
  vi.useRealTimers();
});

it("hydrates the current generation on demand and skips hosts without the ledger", async () => {
  const olderKey = workspaceTasksQueryKey(scope.serverId, scope.workspaceId, 1, 1);
  cache.setQueryData(olderKey, [blocked]);
  runtime.listWorkspaceTasks.mockResolvedValue([]);
  const scopes = [scope, unsupported];
  const { result, rerender } = renderHook(
    (active: boolean) => useWorkspaceBlockerTasks(scopes, { active, refreshLegacy: false }),
    { wrapper, initialProps: false },
  );
  expect(runtime.listWorkspaceTasks).not.toHaveBeenCalled();
  expect(result.current.has(key)).toBe(false);
  rerender(true);
  await waitFor(() => expect(result.current.get(key)).toEqual([]));
  expect(runtime.listWorkspaceTasks.mock.calls).toEqual([[scope.workspaceId]]);
  expect(result.current.has(workspaceBlockerScopeKey(unsupported))).toBe(false);
});

it("shares task data across observers and keeps a pushed resolution over a stale fetch", async () => {
  let finishRead: (tasks: WorkspaceTaskSummary[]) => void = () => {};
  runtime.listWorkspaceTasks.mockImplementation(
    () =>
      new Promise<WorkspaceTaskSummary[]>((resolve) => {
        finishRead = resolve;
      }),
  );
  const scopes = [scope];
  const sidebar = renderHook(
    () => useWorkspaceBlockerTasks(scopes, { active: true, refreshLegacy: false }),
    { wrapper },
  );
  const header = renderHook(
    () => useWorkspaceBlockerTasks(scopes, { active: true, refreshLegacy: true }),
    { wrapper },
  );
  await waitFor(() => expect(runtime.listWorkspaceTasks).toHaveBeenCalledTimes(1));
  const completed = { ...blocked, status: "completed" } as const;
  act(() => {
    applyWorkspaceTasksUpdateToCache(cache, scope.serverId, {
      workspaceId: scope.workspaceId,
      tasks: [completed],
    });
  });
  await act(async () => finishRead([blocked]));
  await waitFor(() => expect(sidebar.result.current.get(key)).toEqual([completed]));
  expect(header.result.current.get(key)).toEqual([completed]);
  expect(
    cache.getQueryData(workspaceTasksQueryKey(scope.serverId, scope.workspaceId, 1, 1)),
  ).toBeUndefined();
});

it("clears a different workspace's blocker in the legacy refresh round without changing focus", async () => {
  vi.useFakeTimers();
  useSessionStore.getState().updateSessionServerInfo(scope.serverId, {
    serverId: scope.serverId,
    hostname: null,
    version: "legacy",
    features: { workspaceTaskLedger: true },
  });
  const other = { ...scope, workspaceId: "other" };
  const scopes = [other, scope];
  runtime.focused.current = scope;
  runtime.listWorkspaceTasks.mockImplementation(async (workspaceId: string) =>
    workspaceId === other.workspaceId ? [blocked] : [],
  );
  const { result } = renderHook(
    () => {
      const tasks = useWorkspaceBlockerTasks(scopes, { active: true, refreshLegacy: true });
      return buildWorkspaceBlockers({
        ...other,
        workspaceLabel: "Other",
        tasks: tasks.get(workspaceBlockerScopeKey(other)),
        permissions: undefined,
        durableItems: undefined,
        agentLabel: () => undefined,
      });
    },
    { wrapper },
  );
  await act(async () => vi.advanceTimersByTimeAsync(5));
  expect(result.current).toHaveLength(1);
  expect(runtime.listWorkspaceTasks.mock.calls).toEqual([[scope.workspaceId], [other.workspaceId]]);

  runtime.listWorkspaceTasks.mockResolvedValue([]);
  await act(async () => vi.advanceTimersByTimeAsync(TASK_LEDGER_REFRESH_MS));
  expect(result.current).toEqual([]);
  expect(runtime.focused.current).toBe(scope);
  expect(runtime.listWorkspaceTasks.mock.calls).toEqual([
    [scope.workspaceId],
    [other.workspaceId],
    [scope.workspaceId],
    [other.workspaceId],
  ]);
});

it("prioritizes the focused workspace and promotes a newly focused queued read within the limit", async () => {
  const scopes = [...Array(7).keys()].map((index) => ({
    serverId: scope.serverId,
    workspaceId: `workspace-${index}`,
  }));
  runtime.focused.current = scopes[6];
  const reads = new Map<string, ReturnType<typeof Promise.withResolvers<WorkspaceTaskSummary[]>>>();
  runtime.listWorkspaceTasks.mockImplementation((workspaceId: string) => {
    const read = Promise.withResolvers<WorkspaceTaskSummary[]>();
    reads.set(workspaceId, read);
    return read.promise;
  });
  renderHook(() => useWorkspaceBlockerTasks(scopes, { active: true, refreshLegacy: false }), {
    wrapper,
  });
  expect([...reads.keys()]).toEqual(["workspace-6", "workspace-0", "workspace-1", "workspace-2"]);
  runtime.focused.current = scopes[5];
  await act(async () => reads.get("workspace-0")?.resolve([]));
  expect([...reads.keys()].slice(4)).toEqual(["workspace-5"]);
  await act(async () => {
    reads.get("workspace-1")?.resolve([]);
    reads.get("workspace-2")?.resolve([]);
  });
  expect([...reads.keys()].slice(5)).toEqual(["workspace-3", "workspace-4"]);
  await act(async () => {
    for (const read of reads.values()) read.resolve([]);
  });
});

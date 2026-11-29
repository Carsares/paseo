import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { queryClient } from "@/data/query-client";
import { durableItemsQueryKey } from "@/durable-items/queries";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { createWorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { buildWorkspaceBlockers, type WorkspaceBlockerScope } from "./model";
import { captureWorkspaceBlockerCheck, selectWorkspaceBlocker } from "./selection";

const source = { serverId: "source", workspaceId: "source-workspace" };
const destination = { serverId: "destination", workspaceId: "legacy-workspace" };
const generation = 2;
const epoch = 4;
const client = new DaemonClient({ url: "ws://unused.test", clientId: "blocker-selection" });
let host: Pick<
  HostRuntimeSnapshot,
  "client" | "clientGeneration" | "connectionEpoch" | "connectionStatus"
>;
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getSnapshot: () => host }),
}));
const now = "2026-11-25T08:00:00.000Z";
const task: WorkspaceTaskSummary = {
  taskId: "task",
  title: "Export",
  status: "awaiting_decision",
  tier: "T1",
  participants: [],
  createdAt: now,
  updatedAt: now,
};
const durable: WorkspaceDurableItem = {
  workspaceId: destination.workspaceId,
  requestId: "request",
  sourceAgentId: "agent",
  sourceTurnId: "turn",
  kind: "acceptance",
  title: "Accept the change",
  evidence: [],
  revision: 0,
  createdAt: now,
  status: "pending",
};
const durableKey = durableItemsQueryKey(destination.serverId);
const taskKey = workspaceTasksQueryKey(
  destination.serverId,
  destination.workspaceId,
  generation,
  epoch,
);
const [taskBlocker] = buildWorkspaceBlockers({
  ...destination,
  workspaceLabel: "Legacy workspace",
  permissions: undefined,
  durableItems: undefined,
  tasks: [task],
  agentLabel: () => undefined,
});
const [durableBlocker] = buildWorkspaceBlockers({
  ...destination,
  workspaceLabel: "Legacy workspace",
  permissions: undefined,
  durableItems: [durable],
  tasks: undefined,
  agentLabel: () => undefined,
});

beforeEach(() => {
  vi.useFakeTimers();
  host = {
    client,
    clientGeneration: generation,
    connectionEpoch: epoch,
    connectionStatus: "online",
  };
  useSessionStore.getState().initializeSession(destination.serverId, client, generation);
  queryClient.setQueryData(taskKey, [task]);
  queryClient.setQueryData(durableKey, [durable]);
});

afterEach(() => {
  queryClient.clear();
  useSessionStore.getState().clearSession(destination.serverId);
  vi.useRealTimers();
});

function selectionHarness(blocker = taskBlocker, focused = source) {
  let focus: WorkspaceBlockerScope | null = focused;
  const listeners = new Set<() => void>();
  const owner = createWorkspaceNavigationOwner({
    getSelection: () => focus,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  function choose(item: typeof blocker, delayMs?: number) {
    const close = vi.fn();
    const select = vi.fn();
    selectWorkspaceBlocker({
      owner,
      close,
      isCurrent: captureWorkspaceBlockerCheck(queryClient, destination, item),
      select,
      delayMs,
    });
    expect(close).toHaveBeenCalledTimes(1);
    return select;
  }

  const select = choose(blocker, 250);
  expect(select).not.toHaveBeenCalled();
  return {
    owner,
    choose,
    select,
    moveTo(next: WorkspaceBlockerScope | null) {
      focus = next;
      for (const listener of listeners) listener();
    },
    finish() {
      vi.advanceTimersByTime(250);
      expect(listeners.size).toBe(0);
      return select;
    },
  };
}

it("opens the captured task after menu dismissal when it is still blocked", () => {
  expect(selectionHarness().finish()).toHaveBeenCalledTimes(1);
});

it("cancels if the user leaves and returns during dismissal", () => {
  const selection = selectionHarness();
  selection.moveTo(null);
  selection.moveTo(source);
  expect(selection.finish()).not.toHaveBeenCalled();
});

it("cancels if the user changes host during dismissal", () => {
  const selection = selectionHarness();
  selection.moveTo({ ...source, serverId: "another-host" });
  expect(selection.finish()).not.toHaveBeenCalled();
});

it("cancels if the navigation owner is disposed", () => {
  const selection = selectionHarness();
  selection.owner.dispose();
  expect(selection.finish()).not.toHaveBeenCalled();
});

it("keeps a newer direct selection in the same workspace", () => {
  const selection = selectionHarness(taskBlocker, destination);
  vi.advanceTimersByTime(100);
  const latest = selection.choose(durableBlocker);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(selection.finish()).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
});

it("starts a fresh dismissal delay for the latest menu choice", () => {
  const selection = selectionHarness(taskBlocker, destination);
  vi.advanceTimersByTime(100);
  const latest = selection.choose(durableBlocker, 250);
  vi.advanceTimersByTime(150);
  expect(selection.select).not.toHaveBeenCalled();
  expect(latest).not.toHaveBeenCalled();
  expect(selection.finish()).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
});

it("keeps delayed choices in separate navigation owners independent", () => {
  const first = selectionHarness();
  const second = selectionHarness(durableBlocker);
  expect(first.finish()).toHaveBeenCalledTimes(1);
  expect(second.finish()).toHaveBeenCalledTimes(1);
});

it("only treats a missing workspace as removed once the initial directory is hydrated", () => {
  const check = captureWorkspaceBlockerCheck(queryClient, destination, taskBlocker);
  expect(check()).toBe(true);
  useSessionStore.getState().setHasHydratedWorkspaces(destination.serverId, true);
  expect(check()).toBe(false);
  expect(queryClient.getQueryData(taskKey)).toEqual([task]);
});

it("rechecks the ledger and cancels a task that stopped blocking", () => {
  const selection = selectionHarness();
  queryClient.setQueryData(taskKey, [{ ...task, status: "completed" }]);
  expect(selection.finish()).not.toHaveBeenCalled();
});

it("rechecks the pending decisions and cancels a decision that expired", () => {
  const selection = selectionHarness(durableBlocker);
  queryClient.setQueryData(durableKey, [
    { ...durable, status: "expired", revision: 1, expiredAt: now },
  ]);
  expect(selection.finish()).not.toHaveBeenCalled();
});

it.each([
  ["only the connection epoch changes", { connectionEpoch: epoch + 1 }],
  ["the connection goes offline", { connectionStatus: "offline" }],
  ["the client generation changes", { clientGeneration: generation + 1 }],
  [
    "the client object changes",
    { client: new DaemonClient({ url: "ws://unused.test", clientId: "replacement" }) },
  ],
] as const)("cancels the menu selection if %s", (_, patch) => {
  const selection = selectionHarness();
  host = { ...host, ...patch };
  expect(selection.finish()).not.toHaveBeenCalled();
});

it("does not select a task that exists only in the previous epoch cache", () => {
  host = { ...host, connectionEpoch: epoch + 1 };
  expect(selectionHarness().finish()).not.toHaveBeenCalled();
});

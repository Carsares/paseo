import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "@/data/query-client";
import { durableItemsQueryKey } from "@/durable-items/queries";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { createWorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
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
const permissionAgent = {
  id: "agent",
  title: "Specialist",
  workspaceId: destination.workspaceId,
  parentAgentId: null,
  archivedAt: null,
  background: false,
  status: "idle",
  turn: { phase: "idle" },
  pendingPermissions: [],
  requiresAttention: false,
  attentionReason: null,
  attentionTimestamp: null,
  backgroundWork: { count: 0, runningCount: 0 },
} as unknown as Agent;
const permissionEntry = {
  key: "agent:perm-1",
  agentId: "agent",
  request: {
    id: "perm-1",
    provider: "codex" as const,
    kind: "tool" as const,
    name: "Run tests",
  },
};
const durable: WorkspaceDurableItem = {
  workspaceId: destination.workspaceId,
  requestId: "request",
  sourceAgentId: "agent",
  sourceTurnId: "turn",
  kind: "authorization",
  title: "Authorize the change",
  evidence: [],
  revision: 0,
  createdAt: now,
  status: "pending",
};
const durableKey = durableItemsQueryKey(destination.serverId);
const [permissionBlocker] = buildWorkspaceBlockers({
  ...destination,
  workspaceLabel: "Legacy workspace",
  permissions: [{ ...permissionEntry, agent: permissionAgent }],
  durableItems: undefined,
  agentLabel: () => undefined,
});
const [durableBlocker] = buildWorkspaceBlockers({
  ...destination,
  workspaceLabel: "Legacy workspace",
  permissions: undefined,
  durableItems: [durable],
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
  const store = useSessionStore.getState();
  store.initializeSession(destination.serverId, client, generation);
  store.setAgents(destination.serverId, new Map([[permissionAgent.id, permissionAgent]]));
  store.setPendingPermissions(
    destination.serverId,
    new Map([[permissionEntry.key, permissionEntry]]),
  );
  queryClient.setQueryData(durableKey, [durable]);
});

afterEach(() => {
  queryClient.clear();
  useSessionStore.getState().clearSession(destination.serverId);
  vi.useRealTimers();
});

function selectionHarness(blocker = permissionBlocker, focused = source) {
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

it("opens the captured permission after menu dismissal when it is still pending", () => {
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
  const selection = selectionHarness(permissionBlocker, destination);
  vi.advanceTimersByTime(100);
  const latest = selection.choose(durableBlocker);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(selection.finish()).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
});

it("starts a fresh dismissal delay for the latest menu choice", () => {
  const selection = selectionHarness(permissionBlocker, destination);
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
  const check = captureWorkspaceBlockerCheck(queryClient, destination, permissionBlocker);
  expect(check()).toBe(true);
  useSessionStore.getState().setHasHydratedWorkspaces(destination.serverId, true);
  expect(check()).toBe(false);
});

it("rechecks pending permissions and cancels a permission that was resolved", () => {
  const selection = selectionHarness();
  useSessionStore.getState().setPendingPermissions(destination.serverId, new Map());
  expect(selection.finish()).not.toHaveBeenCalled();
});

it("rechecks pending authorizations and cancels one that expired", () => {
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

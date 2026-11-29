import { DaemonClient, type DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import type {
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceDurableItem,
  WorkspaceTaskSummary,
} from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import {
  subscribeWorkspaceTasksUpdates,
  workspaceTasksQueryKey,
} from "@/composer/workspace-task-ledger/query";
import { ToastProvider } from "@/contexts/toast-context";
import { applyDurableItemUpdateToCache } from "@/durable-items/queries";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  createWorkspaceNavigationOwner,
  getRootWorkspaceNavigationOwner,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { WorkspaceBlockerControl } from "./control";
import { useWorkspaceBlockers } from "./queries";
import { WorkspaceBlockerTarget } from "./workspace-target";

vi.mock("@/stores/navigation-active-workspace-store", { spy: true });
vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => window.innerWidth < 600,
}));
vi.mock("@gorhom/bottom-sheet", async (original) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle }] =
    await Promise.all([
      original<typeof import("@gorhom/bottom-sheet")>(),
      import("@gorhom/portal"),
      import("react"),
    ]);
  const noop = () => {};
  return {
    ...actual,
    BottomSheetModal: forwardRef(({ children }: { children: ReactNode }, ref) => {
      useImperativeHandle(ref, () => ({ present: noop }), []);
      return createElement(Portal, null, createElement("div", null, children));
    }),
  };
});
vi.mock("@/components/ui/isolated-bottom-sheet-modal/visible-frame", () => ({
  SheetVisibleFrame: ({ children }: { children: ReactNode }) => children,
}));

const serverId = "disposition-browser-host";
const workspaceId = "old-main-control";
const selection = { serverId, workspaceId };
const timestamp = "2026-11-25T08:00:00.000Z";
const later = "2026-11-25T08:01:00.000Z";
const task: WorkspaceTaskSummary = {
  taskId: "export",
  title: "Review the export",
  status: "awaiting_decision",
  tier: "T1",
  participants: [],
  createdAt: timestamp,
  updatedAt: timestamp,
};
const item: WorkspaceDurableItem = {
  requestId: "migration",
  workspaceId,
  sourceAgentId: "main",
  sourceTurnId: "turn",
  kind: "decision",
  title: "Choose a migration window",
  status: "pending",
  revision: 4,
  evidence: [],
  createdAt: timestamp,
};
const authorization: WorkspaceDurableItem = {
  ...item,
  requestId: "authorization",
  kind: "authorization",
  title: "Authorize deploy",
};
const deferred: WorkspaceTaskSummary = { ...task, status: "deferred", updatedAt: later };
const obsolete: WorkspaceDurableItem = {
  ...item,
  status: "expired",
  revision: 5,
  expiredAt: later,
  resolutionReason: "dismissed",
};
const taskAction =
  "workspace-blocker-defer-" + JSON.stringify([serverId, workspaceId, "task", task.taskId]);
const cancelAction =
  "workspace-blocker-cancel-" + JSON.stringify([serverId, workspaceId, "task", task.taskId]);
const decisionAction =
  "workspace-blocker-dismiss-" +
  JSON.stringify([serverId, workspaceId, "decision", item.requestId]);

function createTransport(capable: boolean) {
  let receive: Parameters<DaemonTransport["onMessage"]>[0] = () => {};
  let onClose: Parameters<DaemonTransport["onClose"]>[0] = () => {};
  const frames: SessionInboundMessage[] = [];
  const features = {
    workspaceTaskLedger: true,
    workspaceButlerV1: true,
    workspaceDurableItemsV1: true,
    workspaceBlockerDispositions: capable,
    ownedSubscriptions: true,
  };
  const deliver = (message: SessionOutboundMessage) => {
    void receive(JSON.stringify({ type: "session", message }), false);
  };
  const transport: DaemonTransport = {
    onMessage(handler) {
      receive = handler;
      return () => {
        receive = () => {};
      };
    },
    onOpen(handler) {
      queueMicrotask(handler);
      return () => {};
    },
    onClose(handler) {
      onClose = handler;
      return () => {
        onClose = () => {};
      };
    },
    onError: () => () => {},
    close() {},
    send(data) {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data);
      if (frame.type === "hello") {
        queueMicrotask(() =>
          deliver({
            type: "status",
            payload: { status: "server_info", serverId, hostname: null, version: null, features },
          }),
        );
      }
      if (frame.type === "ping") void receive(JSON.stringify({ type: "pong" }), false);
      if (frame.type !== "session") return;
      frames.push(frame.message);
      if (frame.message.type === "subscription.release.request") {
        const { requestId, subscriptionId } = frame.message;
        queueMicrotask(() =>
          deliver({
            type: "subscription.release.response",
            payload: { requestId, subscriptionId },
          }),
        );
      }
    },
  };
  return {
    transport,
    frames,
    features,
    deliver,
    disconnect() {
      onClose({ code: 1006 });
    },
    requests<T extends SessionInboundMessage["type"]>(type: T) {
      return frames.filter(
        (frame): frame is Extract<SessionInboundMessage, { type: T }> => frame.type === type,
      );
    },
  };
}

async function setup({
  capable = true,
  mobile = false,
  sidebar = true,
  initialTask = [task],
  initialItems = [item, authorization],
  updateDuringSnapshot = false,
} = {}) {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  await page.viewport(mobile ? 390 : 960, 780);
  const runtime = getHostRuntimeStore();
  const hosts = runtime.getHosts();
  runtime["setHostsAndSync"]([
    ...hosts,
    {
      serverId,
      label: serverId,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]);
  const wire = createTransport(capable);
  const client = new DaemonClient({
    url: "ws://unused.test",
    clientId: serverId,
    transportFactory: () => wire.transport,
  });
  await client.connect();
  const sessions = useSessionStore.getState();
  sessions.initializeSession(serverId, client, 3);
  sessions.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: wire.features,
  });
  const base = runtime.getSnapshot(serverId);
  if (!base) throw new Error("Missing test host");
  let snapshot = {
    ...base,
    client,
    clientGeneration: 3,
    connectionEpoch: 7,
    connectionStatus: "online" as const,
  } as typeof base;
  const listeners = new Set<() => void>();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const subscribe = runtime.subscribe.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? snapshot : getSnapshot(id),
  );
  vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
    if (id !== serverId) return subscribe(id, listener);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  let focused = selection;
  const focusListeners = new Set<() => void>();
  const navigationFocus = createWorkspaceNavigationOwner({
    getSelection: () => focused,
    subscribe(listener) {
      focusListeners.add(listener);
      return () => {
        focusListeners.delete(listener);
      };
    },
  });
  vi.mocked(getRootWorkspaceNavigationOwner).mockReturnValue(navigationFocus);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stopTasks = subscribeWorkspaceTasksUpdates(cache, serverId, client);
  const stopItems = client.onWorkspaceDurableItemUpdated((payload) =>
    applyDurableItemUpdateToCache(cache, serverId, payload),
  );
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "display:flex;gap:80px;margin:40px";
  const root = createRoot(host);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => root.unmount());
  };
  onTestFinished(async () => {
    await unmount();
    stopTasks();
    stopItems();
    navigationFocus.dispose();
    await client.close();
    cache.clear();
    host.remove();
    vi.restoreAllMocks();
    runtime["setHostsAndSync"](hosts);
    sessions.clearSession(serverId);
    vi.unstubAllGlobals();
  });
  function Surface({ variant }: { variant: "sidebar" | "header" }) {
    const blockers = useWorkspaceBlockers(serverId, workspaceId);
    return <WorkspaceBlockerControl {...selection} blockers={blockers} variant={variant} />;
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <KeyboardActionDispatcherProvider>
          <ToastProvider>
            <PortalProvider>
              {sidebar && <Surface variant="sidebar" />}
              <Surface variant="header" />
              <WorkspaceBlockerTarget
                {...selection}
                active
                navigationFocus={navigationFocus}
                topicMainAgentId={null}
              />
              <FloatingPanelPortalHost />
            </PortalProvider>
          </ToastProvider>
        </KeyboardActionDispatcherProvider>
      </QueryClientProvider>,
    ),
  );
  const acknowledge = async (subscriptionNumber: number) => {
    const observations = () => wire.requests("session.events.set_subscription.request");
    await expect.poll(() => observations().length).toBe(subscriptionNumber);
    const { requestId } = observations()[subscriptionNumber - 1];
    expect(observations()[subscriptionNumber - 1]).toMatchObject({
      events: [],
      workspaceBlockers: true,
    });
    await act(async () =>
      wire.deliver({
        type: "session.events.set_subscription.response",
        payload: { requestId, subscriptionId: String(subscriptionNumber) },
      }),
    );
  };
  const listTasks = async (count: number, tasks: WorkspaceTaskSummary[]) => {
    const requests = () => wire.requests("workspace.tasks.list.request");
    await expect.poll(() => requests().length).toBe(count);
    const { requestId } = requests()[count - 1];
    await act(async () =>
      wire.deliver({
        type: "workspace.tasks.list.response",
        payload: { workspaceId, requestId, error: null, tasks },
      }),
    );
  };
  const lastDurableRequest = () => wire.requests("workspace.durable_item.list.request").at(-1);
  const listDurable = async (items: WorkspaceDurableItem[]) => {
    await expect.poll(lastDurableRequest).toBeDefined();
    const request = lastDurableRequest();
    if (!request) throw new Error("Missing durable list request");
    await act(async () =>
      wire.deliver({
        type: "workspace.durable_item.list.response",
        payload: { requestId: request.requestId, items, nextCursor: null, error: null },
      }),
    );
  };
  if (capable) {
    expect(wire.requests("workspace.tasks.list.request")).toHaveLength(0);
    await acknowledge(1);
    await expect
      .poll(() => wire.requests("workspace.durable_item.list.request").length)
      .toBeGreaterThanOrEqual(2);
  }
  if (updateDuringSnapshot) {
    await expect.poll(() => wire.requests("workspace.tasks.list.request").length).toBe(1);
    await act(async () => {
      wire.deliver({
        type: "workspace.tasks.updated",
        payload: { workspaceId, tasks: [deferred] },
      });
      wire.deliver({
        type: "workspace.durable_item.updated",
        payload: { workspaceId, item: obsolete },
      });
    });
  }
  await listDurable(initialItems);
  await listTasks(1, initialTask);
  return {
    wire,
    cache,
    client,
    unmount,
    acknowledge,
    listTasks,
    listDurable,
    focus(workspace: string) {
      focused = { serverId, workspaceId: workspace };
      for (const listener of focusListeners) listener();
    },
    publish(patch: Partial<typeof base>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

it("keeps task and decision updates that arrive while the first lists are in flight", async () => {
  const { cache } = await setup({ initialItems: [item], updateDuringSnapshot: true });
  await expect
    .poll(() => cache.getQueryData(workspaceTasksQueryKey(serverId, workspaceId, 3, 7)))
    .toEqual([deferred]);
  await expect
    .element(page.getByTestId("workspace-blocker-trigger-sidebar"))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByTestId("workspace-blocker-trigger-header"))
    .not.toBeInTheDocument();
});

it.each(["sidebar", "header"] as const)(
  "uses one host feed and exact action versions in the %s list",
  async (variant) => {
    const { wire, listDurable, unmount } = await setup({ mobile: variant === "header" });
    const trigger = page.getByTestId("workspace-blocker-trigger-" + variant);
    await act(async () => trigger.click());
    await expect.element(page.getByTestId(taskAction)).toBeVisible();
    await expect.element(page.getByText("Authorize deploy", { exact: true })).toBeVisible();
    expect(document.querySelectorAll('[data-testid^="workspace-blocker-dismiss-"]')).toHaveLength(
      1,
    );
    await act(async () => page.getByTestId(decisionAction).click());
    expect(wire.requests("workspace.durable_item.dismiss.request")).toHaveLength(0);
    await expect.element(page.getByText("Confirm mark obsolete", { exact: true })).toBeVisible();
    await act(async () => page.getByTestId(decisionAction).click());
    const [dismiss] = wire.requests("workspace.durable_item.dismiss.request");
    expect(dismiss).toMatchObject({
      workspaceId,
      durableItemRequestId: item.requestId,
      expectedRevision: item.revision,
    });
    await expect.element(page.getByTestId(decisionAction)).toBeVisible();
    const stale = { ...item, revision: 5, title: "Revised migration window" };
    const priorReads = wire.requests("workspace.durable_item.list.request").length;
    await act(async () =>
      wire.deliver({
        type: "workspace.durable_item.dismiss.response",
        payload: { ...dismiss, item: stale, error: "Changed", errorCode: "stale_item" },
      }),
    );
    await expect
      .element(
        page.getByText("This item changed or is no longer available. Review the refreshed list."),
      )
      .toBeVisible();
    await expect
      .poll(() => wire.requests("workspace.durable_item.list.request").length)
      .toBe(priorReads + 1);
    await listDurable([stale, authorization]);
    await expect.element(page.getByTestId(decisionAction)).toHaveTextContent(stale.title);
    expect(wire.requests("workspace.durable_item.dismiss.request")).toHaveLength(1);
    await act(async () => page.getByTestId(taskAction).click());
    const [defer] = wire.requests("workspace.tasks.set_status.request");
    expect(defer).toMatchObject({
      workspaceId,
      taskId: task.taskId,
      expectedUpdatedAt: task.updatedAt,
      status: "deferred",
    });
    await expect.element(page.getByTestId(taskAction)).toHaveAttribute("aria-disabled", "true");
    await act(async () =>
      wire.deliver({
        type: "workspace.tasks.set_status.response",
        payload: { ...defer, task: null, error: "Write failed", errorCode: "write_failed" },
      }),
    );
    await expect
      .element(page.getByText("Could not update this item. Check the connection and try again."))
      .toBeVisible();
    await expect.element(page.getByTestId(taskAction)).toBeVisible();
    await act(async () => page.getByTestId(taskAction).click());
    const retry = wire.requests("workspace.tasks.set_status.request")[1];
    await act(async () =>
      wire.deliver({
        type: "workspace.tasks.set_status.response",
        payload: { ...retry, task: deferred, error: null },
      }),
    );
    await expect.element(page.getByTestId(taskAction)).not.toBeInTheDocument();
    expect(wire.requests("session.events.set_subscription.request")).toHaveLength(1);
    await unmount();
    await expect
      .poll(() => wire.requests("subscription.release.request"))
      .toMatchObject([{ subscriptionId: "1" }]);
  },
);

it("takes one sidebar decision straight to its detail and dismisses it in an old workspace without a topic", async () => {
  const { wire, listDurable } = await setup({ initialTask: [], initialItems: [item] });
  await act(async () => page.getByTestId("workspace-blocker-trigger-sidebar").click());
  const detail = page.getByTestId("workspace-blocker-target");
  await expect.element(detail).toBeVisible();
  await expect
    .poll(() =>
      wire
        .requests("workspace.durable_item.list.request")
        .some((request) => request.workspaceId === workspaceId),
    )
    .toBe(true);
  await listDurable([item]);
  await expect.element(detail.getByTestId("durable-item-card")).toBeVisible();
  const action = detail.getByTestId(decisionAction);
  await act(async () => action.click());
  await act(async () => action.click());
  const [request] = wire.requests("workspace.durable_item.dismiss.request");
  await act(async () =>
    wire.deliver({
      type: "workspace.durable_item.dismiss.response",
      payload: { ...request, item: obsolete, error: null },
    }),
  );
  await expect
    .element(page.getByTestId("workspace-blocker-trigger-sidebar"))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByTestId("workspace-blocker-trigger-header"))
    .not.toBeInTheDocument();
});

it("keeps the old host list and does not open a blocker feed or offer writes", async () => {
  const { wire } = await setup({ capable: false });
  await act(async () => page.getByTestId("workspace-blocker-trigger-header").click());
  await expect.element(page.getByText(task.title, { exact: true })).toBeVisible();
  await expect.element(page.getByTestId(taskAction)).not.toBeInTheDocument();
  await expect.element(page.getByTestId(cancelAction)).not.toBeInTheDocument();
  await expect.element(page.getByTestId(decisionAction)).not.toBeInTheDocument();
  expect(wire.requests("session.events.set_subscription.request")).toEqual([]);
  expect(wire.requests("workspace.tasks.set_status.request")).toEqual([]);
});

it("refreshes a missing task without clearing its badge before the list confirms it", async () => {
  const { wire, listTasks } = await setup({ initialItems: [] });
  const trigger = page.getByTestId("workspace-blocker-trigger-header");
  await act(async () => trigger.click());
  await act(async () => page.getByTestId(taskAction).click());
  const [request] = wire.requests("workspace.tasks.set_status.request");
  await act(async () =>
    wire.deliver({
      type: "workspace.tasks.set_status.response",
      payload: { ...request, task: null, error: "Task not found", errorCode: "not_found" },
    }),
  );
  await expect.element(trigger).toBeVisible();
  await listTasks(2, []);
  await expect.element(trigger).not.toBeInTheDocument();
  expect(wire.requests("workspace.tasks.set_status.request")).toHaveLength(1);
});

it.each(["menu", "detail"] as const)(
  "restores %s actions after sync and ignores a late old write while the new write is pending",
  async (surface) => {
    const detail = surface === "detail";
    const items = detail ? [] : [item, authorization];
    const { cache, wire, publish, acknowledge, listDurable, listTasks } = await setup({
      initialItems: items,
      mobile: !detail,
    });
    const trigger = page.getByTestId(
      detail ? "workspace-blocker-trigger-sidebar" : "workspace-blocker-trigger-header",
    );
    const defer = page.getByTestId(taskAction);
    const cancel = page.getByTestId(cancelAction);
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);

    await act(async () => trigger.click());
    await act(async () => defer.click());
    const writes = () => wire.requests("workspace.tasks.set_status.request");
    expect(writes()).toMatchObject([
      { taskId: task.taskId, workspaceId, expectedUpdatedAt: timestamp, status: "deferred" },
    ]);

    await act(async () => publish({ connectionStatus: "offline" }));
    await act(async () => publish({ connectionStatus: "online", connectionEpoch: 8 }));
    if (detail) await expect.element(page.getByTestId("workspace-blocker-target")).toBeVisible();
    else await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(cancel).not.toBeInTheDocument();
    await acknowledge(2);
    const currentTask = { ...task, updatedAt: later };
    await listTasks(2, [currentTask]);
    await listDurable(items);
    await expect.element(cancel).toBeEnabled();
    await act(async () => cancel.click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(task.title));
    expect(writes()).toHaveLength(1);

    await act(async () => cancel.click());
    expect(writes()).toMatchObject([
      { status: "deferred" },
      { taskId: task.taskId, workspaceId, expectedUpdatedAt: later, status: "canceled" },
    ]);
    await act(async () =>
      defer.element().dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(writes()).toHaveLength(2);
    await act(async () =>
      wire.deliver({
        type: "workspace.tasks.set_status.response",
        payload: { ...writes()[0], task: deferred, error: null },
      }),
    );
    await expect.element(cancel).toBeDisabled();
    await expect.element(defer).toBeDisabled();
    const queryKey = workspaceTasksQueryKey(serverId, workspaceId, 3, 8);
    expect(cache.getQueryData(queryKey)).toEqual([currentTask]);
    const canceled: WorkspaceTaskSummary = {
      ...currentTask,
      status: "canceled",
      updatedAt: "2026-11-25T08:02:00.000Z",
    };
    await act(async () =>
      wire.deliver({
        type: "workspace.tasks.set_status.response",
        payload: { ...writes()[1], task: canceled, error: null },
      }),
    );
    await expect.poll(() => cache.getQueryData(queryKey)).toEqual([canceled]);
    await expect.element(cancel).not.toBeInTheDocument();
    expect(writes()).toHaveLength(2);
  },
);

it("drops a detail and its late result when navigation leaves and returns", async () => {
  const { cache, wire, focus } = await setup({ initialItems: [] });
  await act(async () => page.getByTestId("workspace-blocker-trigger-sidebar").click());
  const detail = page.getByTestId("workspace-blocker-target");
  await act(async () => detail.getByTestId(taskAction).click());
  const [request] = wire.requests("workspace.tasks.set_status.request");
  await act(async () => focus("other-workspace"));
  await act(async () => focus(workspaceId));
  await act(async () =>
    wire.deliver({
      type: "workspace.tasks.set_status.response",
      payload: { ...request, task: deferred, error: null },
    }),
  );
  await expect.element(detail).not.toBeInTheDocument();
  expect(cache.getQueryData(workspaceTasksQueryKey(serverId, workspaceId, 3, 7))).toEqual([task]);
});

it("requires a fresh decision confirmation after reconnect even when its revision is unchanged", async () => {
  const { wire, publish, acknowledge, listDurable, listTasks } = await setup({ initialTask: [] });
  await act(async () => page.getByTestId("workspace-blocker-trigger-header").click());
  const action = page.getByTestId(decisionAction);
  await act(async () => action.click());
  await expect.element(action).toHaveTextContent("Confirm mark obsolete");

  await act(async () => publish({ connectionStatus: "offline" }));
  await act(async () => publish({ connectionStatus: "online", connectionEpoch: 8 }));
  await acknowledge(2);
  await listTasks(2, []);
  await listDurable([item, authorization]);
  await expect.element(action).toBeEnabled();
  await act(async () => action.click());
  await expect.element(action).toHaveTextContent("Confirm mark obsolete");
  expect(wire.requests("workspace.durable_item.dismiss.request")).toHaveLength(0);
});

it("can retry from the same detail after the SDK transport disconnects during a write", async () => {
  const { client, wire, publish, acknowledge, listDurable, listTasks } = await setup({
    initialItems: [],
  });
  await act(async () => page.getByTestId("workspace-blocker-trigger-sidebar").click());
  const detail = page.getByTestId("workspace-blocker-target");
  const action = detail.getByTestId(taskAction);
  await act(async () => action.click());
  await expect.element(action).toBeDisabled();

  await act(async () => {
    publish({ connectionStatus: "offline" });
    wire.disconnect();
  });
  expect(client.isConnected).toBe(false);
  await act(async () => {
    await client.connect();
    publish({ connectionStatus: "online", connectionEpoch: 8 });
  });
  await acknowledge(2);
  await listTasks(2, [task]);
  await listDurable([]);
  await expect.element(action).toBeEnabled();
  await act(async () => action.click());
  expect(wire.requests("workspace.tasks.set_status.request")).toMatchObject([
    { status: "deferred", taskId: task.taskId, expectedUpdatedAt: timestamp },
    { status: "deferred", taskId: task.taskId, expectedUpdatedAt: timestamp },
  ]);
});

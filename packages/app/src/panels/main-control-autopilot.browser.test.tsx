import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MainControlAutopilotState } from "@getpaseo/client";
import {
  DaemonClient,
  MainControlAutopilotRequestError,
} from "@getpaseo/client/internal/daemon-client";
import { PortalProvider } from "@gorhom/portal";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import {
  WorkspaceAutopilotDefaultMenuItem,
  WorkspaceAutopilotProvider,
  WorkspaceAutopilotStatus,
} from "./main-control-autopilot";

const serverId = "autopilot-host";
const workspaceId = "autopilot-workspace";
const off: MainControlAutopilotState = {
  workspaceId,
  status: "off",
  supported: true,
  topicStopKeys: [],
};
const active: MainControlAutopilotState = { ...off, status: "active" };
const paused: MainControlAutopilotState = { ...off, status: "paused", pauseReason: "manual_pause" };
const unsupported: MainControlAutopilotState = {
  ...off,
  supported: false,
  unavailableReason: "main_control_unsupported",
};
const unsupportedNotice = "Automatic progression is unavailable for the current provider or mode.";
const header = page.getByTestId("workspace-autopilot");

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await page.viewport(1000, 760);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  queryClient = new QueryClient();
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  vi.restoreAllMocks();
  container.remove();
});

function expectTouchTarget(element: HTMLElement | SVGElement) {
  const { width, height } = element.getBoundingClientRect();
  expect(width).toBeGreaterThanOrEqual(44);
  expect(height).toBeGreaterThanOrEqual(44);
}

function setup({ revisionSupport = false } = {}) {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const get = vi.spyOn(client, "getMainControlAutopilot").mockResolvedValue(off);
  const update = vi.spyOn(client, "updateMainControlAutopilot").mockResolvedValue(paused);
  const pushListeners = new Set<(state: MainControlAutopilotState) => void>();
  const observe = vi
    .spyOn(client, "onMainControlAutopilotChanged")
    .mockImplementation((listener) => {
      pushListeners.add(listener);
      return () => pushListeners.delete(listener);
    });
  function setInfo(support: boolean, writable: boolean, readable = true) {
    client["handleSessionMessage"]({
      type: "status",
      payload: {
        status: "server_info",
        serverId,
        features: support
          ? {
              mainControlAutopilot: true,
              ...(revisionSupport ? { mainControlAutopilotRevision: true } : {}),
            }
          : {},
        permissions: [
          ...(readable ? ["workspace.read" as const] : []),
          ...(writable ? ["workspace.write" as const] : []),
        ],
      },
    });
  }
  let host: HostRuntimeSnapshot = {
    serverId,
    client,
    connectionStatus: "online",
    clientGeneration: 1,
    connectionEpoch: 1,
    activeConnectionId: null,
    activeConnection: null,
    lastError: null,
    lastOnlineAt: null,
    agentDirectoryStatus: "idle",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: false,
    probeByConnectionId: new Map(),
  };
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const subscribe = runtime.subscribe.bind(runtime);
  const listeners = new Set<() => void>();
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? host : getSnapshot(id),
  );
  vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
    if (id !== serverId) return subscribe(id, listener);
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const onViewPermission = vi.fn();
  function paint(options: { enabled?: boolean; compact?: boolean; tab?: string } = {}) {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <WorkspaceAutopilotProvider
              serverId={serverId}
              workspaceId={workspaceId}
              enabled={options.enabled ?? true}
              onViewPermission={onViewPermission}
            >
              <WorkspaceAutopilotStatus compact={options.compact} />
              <DropdownMenu>
                <DropdownMenuTrigger
                  accessibilityRole="button"
                  accessibilityLabel="Workspace options"
                >
                  <span>Options</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent sheetTitle="Options">
                  <WorkspaceAutopilotDefaultMenuItem />
                </DropdownMenuContent>
              </DropdownMenu>
              <div>{options.tab}</div>
            </WorkspaceAutopilotProvider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
  }
  return {
    get,
    update,
    observe,
    paint,
    onViewPermission,
    permissions: (support: boolean, writable: boolean, readable = true) =>
      act(() => {
        setInfo(support, writable, readable);
      }),
    host: (patch: Partial<HostRuntimeSnapshot>) =>
      act(() => {
        host = { ...host, ...patch };
        for (const notify of listeners) notify();
      }),
    push: (state: MainControlAutopilotState) =>
      act(() => {
        for (const listener of pushListeners) listener(state);
      }),
  };
}

it("distinguishes loading, an older host, denied access, read-only off and confirmed off", async () => {
  const host = setup();
  host.paint();
  await expect.element(header.getByText("Loading auto-progress…")).toBeVisible();
  host.permissions(false, true);
  await expect.element(header.getByText("Update host for auto-progress")).toBeVisible();
  expect(host.get).not.toHaveBeenCalled();
  host.permissions(true, false, false);
  await expect
    .element(header.getByText("You don’t have permission to manage automatic progression."))
    .toBeVisible();
  host.permissions(true, false);
  await expect.element(header.getByText("Read-only auto-progress")).toBeVisible();
  host.permissions(true, true);
  await expect.element(header).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Workspace options" }).click();
  await page.getByRole("menuitem", { name: "Automatic progression" }).click();
  await page.getByRole("checkbox", { name: "Workspace automatic progression" }).click();
  expect(host.update).toHaveBeenCalledExactlyOnceWith({ workspaceId, action: "enable" });
});

it("shows why automatic progression is unsupported in settings without an idle header badge", async () => {
  const host = setup();
  const read = Promise.withResolvers<MainControlAutopilotState>();
  host.get.mockReturnValue(read.promise);
  host.permissions(true, true);
  host.paint();
  await expect.element(header.getByText("Loading auto-progress…")).toBeVisible();
  await act(async () => read.resolve(unsupported));
  await expect.element(header).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Workspace options" }).click();
  await page.getByRole("menuitem", { name: "Automatic progression" }).click();
  await expect.element(page.getByText(unsupportedNotice)).toBeVisible();
  await expect
    .element(page.getByRole("checkbox", { name: "Workspace automatic progression" }))
    .not.toBeInTheDocument();
});

it.each([
  { status: "active", topicStopKeys: [], message: unsupportedNotice },
  { status: "paused", pauseReason: "manual_pause", message: unsupportedNotice },
  { status: "paused", pausePending: true, message: "Pausing…" },
  { status: "paused", pauseReason: "redline_gate", message: "Waiting for authorization" },
  { status: "off", topicStopKeys: ["task:one"], message: unsupportedNotice },
  { status: "off", topicStopKeys: undefined, message: unsupportedNotice },
] satisfies Array<Partial<MainControlAutopilotState> & { message: string }>)(
  "keeps the header when support is lost with $message ($status)",
  async (scenario) => {
    const host = setup();
    host.get.mockResolvedValue(active);
    host.permissions(true, true);
    host.paint();
    await expect.element(header.getByText("Workspace auto-progress on")).toBeVisible();

    const { message, ...state } = scenario;
    host.push({ ...unsupported, ...state });
    await expect.element(header.getByText(message)).toBeVisible();
  },
);

it("keeps the unsupported warning after a failed enable and shows disconnection separately", async () => {
  const host = setup();
  host.update.mockImplementationOnce(async () => {
    host.get.mockResolvedValue(unsupported);
    throw new MainControlAutopilotRequestError("No supported mode", "main_control_unsupported");
  });
  host.permissions(true, true);
  host.paint();
  await page.getByRole("button", { name: "Workspace options" }).click();
  await page.getByRole("menuitem", { name: "Automatic progression" }).click();
  await page.getByRole("checkbox", { name: "Workspace automatic progression" }).click();
  await expect.element(header.getByText(unsupportedNotice)).toBeVisible();
  expect(host.update).toHaveBeenCalledExactlyOnceWith({ workspaceId, action: "enable" });

  host.host({ connectionStatus: "offline" });
  await expect
    .element(header.getByText("Connect to the host to manage auto-progress."))
    .toBeVisible();
});

it("requires an explicit empty list and ignores an older list after an event without list data", async () => {
  const host = setup();
  const withoutList: MainControlAutopilotState = { workspaceId, status: "off", supported: true };
  const oldRead = Promise.withResolvers<MainControlAutopilotState>();
  host.get.mockReturnValueOnce(oldRead.promise);
  host.permissions(true, true);
  host.paint();
  const topicKey = "task:one";
  const topic: MainControlAutopilotState = { workspaceId, topicKey, status: "active" };
  host.push(topic);
  await act(async () => oldRead.resolve(off));
  const unavailable = header.getByText("Topic stop list unavailable");
  await expect.element(unavailable).toBeVisible();
  host.push({ ...withoutList, topicStopKeys: [topicKey] });
  const brake = header.getByRole("button", { name: "Pause topic: Untitled topic 1" });
  await expect.element(brake).toBeVisible();
  host.push(withoutList);
  await expect.element(brake).toBeVisible();
  host.get.mockResolvedValue(withoutList);
  host.host({ connectionEpoch: 2 });
  await expect.element(unavailable).toBeVisible();
  await expect.element(brake).not.toBeInTheDocument();
  host.push(off);
  await expect.element(header).not.toBeInTheDocument();
});

it.each([false, true])(
  "pauses the workspace without changing subscriptions on a tab switch (compact: %s)",
  async (compact) => {
    if (compact) await page.viewport(390, 760);
    const host = setup();
    host.get.mockResolvedValue(active);
    const stop = Promise.withResolvers<MainControlAutopilotState>();
    host.update.mockReturnValue(stop.promise);
    host.permissions(true, true);
    host.paint({ compact, tab: "Main" });
    await expect.element(header.getByText("Workspace auto-progress on")).toBeVisible();
    host.paint({ compact, tab: "Files" });
    expect(host.observe).toHaveBeenCalledTimes(1);
    expect(host.get).toHaveBeenCalledTimes(1);
    const button = header.getByRole("button", { name: "Pause and take over" });
    if (compact) expectTouchTarget(button.element());
    await button.click();
    await expect.element(header.getByText("Pausing…")).toBeVisible();
    await expect.element(button).toBeDisabled();
    expect(host.update).toHaveBeenCalledExactlyOnceWith({ workspaceId, action: "pause" });
    host.get.mockResolvedValue(paused);
    await act(async () => stop.resolve(paused));
    await expect.element(header.getByText("Paused for manual control")).toBeVisible();
    await expect
      .element(header.getByRole("button", { name: "Resume auto-progress" }))
      .toBeEnabled();
  },
);

it("retries a workspace pause only after observing the newer active revision", async () => {
  const host = setup({ revisionSupport: true });
  const before = { ...active, revision: 0 };
  const stoppedElsewhere = { ...paused, revision: 1 };
  const resumed = { ...active, revision: 2 };
  const stopped = { ...paused, revision: 3 };
  const rejected = Promise.withResolvers<MainControlAutopilotState>();
  const refresh = Promise.withResolvers<MainControlAutopilotState>();
  host.get.mockResolvedValueOnce(before).mockReturnValueOnce(refresh.promise);
  host.update.mockReturnValueOnce(rejected.promise).mockResolvedValueOnce(stopped);
  host.permissions(true, true);
  host.paint();

  await header.getByRole("button", { name: "Pause and take over" }).click();
  expect(host.update).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    action: "pause",
    expectedRevision: before.revision,
  });
  // Another controller paused and resumed. The host coalesced both pushes into the active state.
  host.push(resumed);
  await act(async () =>
    rejected.reject(new MainControlAutopilotRequestError("Automatic advancement changed.")),
  );

  const retry = header.getByRole("button", { name: "Retry pause" });
  const error = header.getByText("Could not confirm the stop.");
  await expect.element(error).toBeVisible();
  await expect.element(retry).toBeDisabled();
  await act(async () => refresh.resolve(resumed));
  host.push(stoppedElsewhere);
  await expect.element(header.getByText("Workspace auto-progress on")).toBeVisible();
  await expect.element(error).toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(host.update).toHaveBeenCalledTimes(1);

  host.get.mockResolvedValue(stopped);
  await retry.click();
  expect(host.update).toHaveBeenNthCalledWith(2, {
    workspaceId,
    action: "pause",
    expectedRevision: resumed.revision,
  });
  await expect.element(header.getByText("Paused for manual control")).toBeVisible();
  await expect.element(error).not.toBeInTheDocument();
});

it("reads workspace status without pausing when the host advertises revisions but omits one", async () => {
  const host = setup({ revisionSupport: true });
  const fresh = Promise.withResolvers<MainControlAutopilotState>();
  host.get.mockResolvedValueOnce(active).mockReturnValueOnce(fresh.promise);
  host.permissions(true, true);
  host.paint();
  await expect.element(header.getByText("Workspace auto-progress on")).toBeVisible();
  const pause = header.getByRole("button", { name: "Pause and take over" });
  await expect.element(pause).not.toBeInTheDocument();
  const retry = header.getByRole("button", { name: "Retry", exact: true });
  await retry.click();
  await expect.element(retry).toBeDisabled();
  expect(host.get.mock.calls).toEqual([[{ workspaceId }], [{ workspaceId }]]);
  expect(host.update).not.toHaveBeenCalled();

  await act(async () => fresh.resolve({ ...active, revision: 0 }));
  await expect.element(pause).toBeEnabled();
  expect(host.update).not.toHaveBeenCalled();
  const stopped = { ...paused, revision: 1 };
  host.update.mockResolvedValue(stopped);
  host.get.mockResolvedValue(stopped);
  await pause.click();
  expect(host.update).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    action: "pause",
    expectedRevision: 0,
  });
  await expect.element(header.getByText("Paused for manual control")).toBeVisible();
});

it("uses the host stop list, retries one unconfirmed topic, and directly stops the last one", async () => {
  const host = setup();
  const keys = ["task:one", "task:two"];
  let remaining = keys;
  host.get.mockImplementation(async (scope) => ({
    ...off,
    ...scope,
    status: scope.topicKey ? "active" : "off",
    topicStopKeys: remaining,
  }));
  host.update.mockImplementation(async (scope) => {
    if (scope.topicKey === keys[0] && remaining === keys) {
      remaining = [...keys];
      return { ...paused, topicKey: scope.topicKey, pausePending: true, topicStopKeys: remaining };
    }
    remaining = remaining.filter((key) => key !== scope.topicKey);
    return { ...paused, topicKey: scope.topicKey, topicStopKeys: remaining };
  });
  host.permissions(true, true);
  host.paint();
  const menu = header.getByRole("button", { name: "Topics to stop (2)" });
  await expect.element(menu.getByText("Topics to stop (2)")).toBeVisible();
  await menu.click();
  const first = page.getByTestId("autopilot-topic-stop-task:one");
  await expect.element(first.getByText("Untitled topic 1")).toBeVisible();
  await first.click();
  await expect.element(first.getByText("Could not confirm the stop.")).toBeVisible();
  await first.click();
  const single = header.getByRole("button", { name: "Pause topic: Untitled topic 1" });
  await single.click();
  await expect.element(header).not.toBeInTheDocument();
  expect(host.update.mock.calls.map(([scope]) => scope)).toEqual([
    { workspaceId, topicKey: keys[0], action: "pause" },
    { workspaceId, topicKey: keys[0], action: "pause" },
    { workspaceId, topicKey: keys[1], action: "pause" },
  ]);
});

it("keeps a single stop alive through unrelated and repeated pushes on mobile", async () => {
  await page.viewport(390, 760);
  const host = setup();
  const topicKey = "task:one";
  const workspace = { ...off, topicStopKeys: [topicKey] };
  const topic: MainControlAutopilotState = { ...workspace, topicKey, status: "active" };
  const preRead = Promise.withResolvers<MainControlAutopilotState>();
  const stop = Promise.withResolvers<MainControlAutopilotState>();
  host.get
    .mockResolvedValueOnce(workspace)
    .mockReturnValueOnce(preRead.promise)
    .mockResolvedValue(workspace);
  host.update.mockReturnValueOnce(stop.promise);
  host.permissions(true, true);
  host.paint({ compact: true });
  const pause = header.getByRole("button", { name: "Pause topic: Untitled topic 1" });
  await expect.element(pause).toBeVisible();
  expectTouchTarget(pause.element());
  await pause.dblClick();
  await expect.element(header.getByText("Pausing…")).toBeVisible();
  expect(host.get.mock.calls).toEqual([[{ workspaceId }], [{ workspaceId, topicKey }]]);
  host.push({ ...topic, topicKey: "task:unrelated" });
  host.push({ ...paused, workspaceId: "other-workspace", topicKey });
  host.push(topic);
  host.push(topic);
  await act(async () => preRead.resolve(topic));
  expect(host.update).toHaveBeenCalledExactlyOnceWith({ workspaceId, topicKey, action: "pause" });
  await act(async () => stop.reject(new Error("Stop failed")));
  await expect.element(header.getByText("Could not confirm the stop.")).toBeVisible();
  await expect
    .element(header.getByRole("button", { name: "Retry pause: Untitled topic 1" }))
    .toBeEnabled();
});

it.each([1, 2])(
  "requires another click when the displayed revision changes with %i topic stops",
  async (count) => {
    const host = setup();
    const topicKey = "task:one";
    const keys = [topicKey, "task:two"].slice(0, count);
    const workspace: MainControlAutopilotState = { ...off, revision: 1, topicStopKeys: keys };
    let revision = 0;
    let preflight: Promise<MainControlAutopilotState> | undefined;
    const topicState = (key: string): MainControlAutopilotState => ({
      ...workspace,
      topicKey: key,
      revision: key === topicKey ? revision : 8,
      status: "active",
    });
    host.get.mockImplementation(async (scope) => {
      if (!scope.topicKey) return workspace;
      if (scope.topicKey === topicKey && preflight) return preflight;
      return topicState(scope.topicKey);
    });
    host.update.mockImplementation(async () => {
      host.get.mockResolvedValue({ ...off, revision: 3 });
      return { ...paused, topicKey, revision: 3 };
    });
    host.permissions(true, true);
    host.paint();
    if (count === 2) await header.getByRole("button", { name: "Topics to stop (2)" }).click();
    const menuItem = page.getByTestId("autopilot-topic-stop-task:one");
    const stop =
      count === 2
        ? menuItem
        : header.getByRole("button", { name: "Pause topic: Untitled topic 1" });
    if (count === 2) {
      await expect.element(menuItem).toHaveAttribute("data-menu-disabled", "false");
    } else {
      await expect.element(stop).toBeEnabled();
    }
    const read = Promise.withResolvers<MainControlAutopilotState>();
    const startPreflight = () => {
      preflight = read.promise;
    };
    document.addEventListener("click", startPreflight, { capture: true, once: true });
    try {
      await stop.click();
    } finally {
      document.removeEventListener("click", startPreflight, true);
    }
    const feedback = count === 2 ? menuItem : header;
    await expect.element(feedback.getByText("Pausing…")).toBeVisible();
    revision = 2;
    preflight = undefined;
    await act(async () => read.resolve(topicState(topicKey)));
    await expect.element(feedback.getByText("Could not confirm the stop.")).toBeVisible();
    expect(host.update).not.toHaveBeenCalled();
    const retry =
      count === 2
        ? menuItem
        : header.getByRole("button", { name: "Retry pause: Untitled topic 1" });
    await retry.click();
    await expect.element(header).not.toBeInTheDocument();
    expect(host.update).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      topicKey,
      action: "pause",
      expectedRevision: 2,
    });
  },
);

it.each([
  "before the first response",
  "during the recheck",
  "under the canonical key",
  "with an older paused response",
] as const)("requires a new click when a topic resumes %s", async (scenario) => {
  const host = setup();
  const topicKey = scenario === "under the canonical key" ? "msg:one" : "task:one";
  const workspace = { ...off, topicStopKeys: [topicKey] };
  const topic: MainControlAutopilotState = { ...workspace, topicKey, status: "active" };
  const activePush = { ...topic, topicKey: "task:one" };
  const pausedPush: MainControlAutopilotState = {
    ...activePush,
    status: "paused",
    pauseReason: "manual_pause",
    pausePending: true,
  };
  const response =
    topicKey === activePush.topicKey ? topic : { ...activePush, requestedTopicKey: topicKey };
  const firstRead = Promise.withResolvers<MainControlAutopilotState>();
  const recheck = Promise.withResolvers<MainControlAutopilotState>();
  const pausedResponse = scenario === "with an older paused response";
  const expectsRecheck = pausedResponse || scenario === "during the recheck";
  const topicReads = expectsRecheck ? [firstRead.promise, recheck.promise] : [firstRead.promise];
  host.get.mockImplementation(async (scope) =>
    scope.topicKey ? (topicReads.shift() ?? response) : workspace,
  );
  host.permissions(true, true);
  host.paint();
  await header.getByRole("button", { name: "Pause topic: Untitled topic 1" }).click();
  await expect.element(header.getByText("Pausing…")).toBeVisible();
  host.push(pausedResponse ? activePush : pausedPush);
  if (expectsRecheck) {
    await act(async () => firstRead.resolve(pausedResponse ? pausedPush : response));
    expect(host.get).toHaveBeenCalledTimes(3);
  }
  host.push(activePush);
  await act(async () => {
    firstRead.resolve(response);
    recheck.resolve(response);
  });
  expect(host.update).not.toHaveBeenCalled();
  expect(host.get).toHaveBeenCalledTimes(expectsRecheck ? 3 : 2);

  host.update.mockImplementationOnce(async () => {
    host.get.mockResolvedValue(off);
    return { ...response, status: "paused", topicStopKeys: [] };
  });
  await header.getByRole("button", { name: "Retry pause: Untitled topic 1" }).click();
  await expect.element(header).not.toBeInTheDocument();
  expect(host.update).toHaveBeenCalledExactlyOnceWith({ workspaceId, topicKey, action: "pause" });
});

it.each(["confirmed gate", "changed twice", "revoked", "removed"] as const)(
  "rechecks an affected topic and prevents a stale pause when %s",
  async (scenario) => {
    const host = setup();
    const topicKey = "task:one";
    const workspace = { ...off, topicStopKeys: [topicKey] };
    const topic: MainControlAutopilotState = { ...workspace, topicKey, status: "active" };
    const gate: MainControlAutopilotState = {
      ...paused,
      topicKey,
      pauseReason: "redline_gate",
      topicStopKeys: [topicKey],
    };
    const firstRead = Promise.withResolvers<MainControlAutopilotState>();
    const secondRead = Promise.withResolvers<MainControlAutopilotState>();
    host.get
      .mockResolvedValueOnce(workspace)
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise)
      .mockResolvedValue(workspace);
    host.permissions(true, true);
    host.paint();
    const pause = header.getByRole("button", { name: "Pause topic: Untitled topic 1" });
    await pause.click();
    if (scenario === "removed") {
      host.push(off);
      await act(async () => firstRead.resolve(topic));
      await expect.element(pause).not.toBeInTheDocument();
      expect(host.update).not.toHaveBeenCalled();
      return;
    }
    if (scenario === "revoked") {
      host.permissions(true, false);
      await act(async () => {
        firstRead.resolve(topic);
        secondRead.resolve(workspace);
      });
      await expect.element(header.getByText("Read-only auto-progress")).toBeVisible();
    } else {
      host.push(gate);
      await act(async () => firstRead.resolve(topic));
      expect(host.get.mock.calls).toEqual([
        [{ workspaceId }],
        [{ workspaceId, topicKey }],
        [{ workspaceId, topicKey }],
      ]);
      if (scenario === "changed twice") {
        host.push(topic);
        await act(async () => secondRead.resolve(gate));
        await expect.element(header.getByText("Could not confirm the stop.")).toBeVisible();
        await expect
          .element(header.getByRole("button", { name: "Retry pause: Untitled topic 1" }))
          .toBeEnabled();
      } else {
        await act(async () => secondRead.resolve(gate));
        await header.getByRole("button", { name: "View" }).click();
        expect(host.onViewPermission.mock.calls).toEqual([[]]);
      }
    }
    expect(host.update).not.toHaveBeenCalled();
  },
);

it("ignores an older read and an in-flight stop after disconnect and permission revocation", async () => {
  const host = setup();
  const read = Promise.withResolvers<MainControlAutopilotState>();
  const stop = Promise.withResolvers<MainControlAutopilotState>();
  host.get.mockReturnValueOnce(read.promise);
  host.update.mockReturnValueOnce(stop.promise);
  host.permissions(true, true);
  host.paint();
  host.push(active);
  await act(async () => read.resolve(off));
  await header.getByRole("button", { name: "Pause and take over" }).click();
  host.host({ connectionStatus: "offline" });
  await expect
    .element(header.getByText("Connect to the host to manage auto-progress."))
    .toBeVisible();
  host.permissions(true, false);
  host.get.mockResolvedValue(active);
  host.host({ connectionStatus: "online", connectionEpoch: 2 });
  await expect.element(header.getByText("Read-only auto-progress")).toBeVisible();
  await act(async () => stop.resolve(paused));
  await expect.element(header.getByText("Read-only auto-progress")).toBeVisible();
  await expect
    .element(header.getByRole("button", { name: "Resume auto-progress" }))
    .not.toBeInTheDocument();
  host.permissions(true, true);
  await expect.element(header.getByRole("button", { name: "Retry pause" })).toBeEnabled();
});

it("opens the workspace authorization list without a topic from read-only mobile", async () => {
  await page.viewport(390, 760);
  const host = setup();
  host.get.mockResolvedValue(active);
  host.update.mockRejectedValue(new MainControlAutopilotRequestError("Denied", "access_denied"));
  host.permissions(true, true);
  host.paint({ compact: true });
  await header.getByRole("button", { name: "Pause and take over" }).click();
  await expect
    .element(header.getByText("You don’t have permission to manage automatic progression."))
    .toBeVisible();
  await expect.element(header.getByRole("button", { name: "Retry pause" })).not.toBeInTheDocument();
  host.push({ ...paused, pauseReason: "redline_gate" });
  await expect.element(header.getByText("Waiting for authorization")).toBeVisible();
  const view = header.getByRole("button", { name: "View" });
  await expect.element(view).toBeEnabled();
  expectTouchTarget(view.element());
  await view.click();
  await expect
    .element(header.getByRole("button", { name: "Resume auto-progress" }))
    .not.toBeInTheDocument();
  expect(host.onViewPermission.mock.calls).toEqual([[]]);
  host.permissions(true, false, false);
  await expect.element(view).not.toBeInTheDocument();
});

it("accepts host confirmation ahead of a lost stop response and re-enables controls after a new grant", async () => {
  const host = setup();
  const stop = Promise.withResolvers<MainControlAutopilotState>();
  host.get.mockResolvedValue(active);
  host.update.mockReturnValueOnce(stop.promise);
  host.permissions(true, true);
  host.paint();
  await header.getByRole("button", { name: "Pause and take over" }).click();
  host.get.mockResolvedValue(paused);
  host.push(paused);
  await act(async () => stop.reject(new Error("Stop response lost")));
  await expect.element(header.getByText("Paused for manual control")).toBeVisible();
  await expect.element(header.getByText("Could not confirm the stop.")).not.toBeInTheDocument();
  host.get.mockResolvedValue(active);
  host.push(active);
  host.update.mockRejectedValueOnce(
    new MainControlAutopilotRequestError("Denied", "access_denied"),
  );
  await header.getByRole("button", { name: "Pause and take over" }).click();
  await expect.element(header.getByText("Read-only auto-progress")).toBeVisible();
  host.permissions(true, false);
  host.permissions(true, true);
  await expect.element(header.getByRole("button", { name: "Retry pause" })).toBeEnabled();
});

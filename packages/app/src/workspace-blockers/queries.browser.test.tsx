import type { WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { SidebarModelProvider, useSidebarModel } from "@/components/sidebar/sidebar-model";
import {
  SidebarWorkspaceLeadingAction,
  SidebarWorkspaceRowFrame,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import {
  subscribeWorkspaceTasksUpdates,
  TASK_LEDGER_REFRESH_MS,
  workspaceTasksQueryKey,
} from "@/composer/workspace-task-ledger/query";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedRuntimeWorkspaces } from "@/test/seed-session";
import { decideWorkspaceTopicOnHost } from "@/topic-threads/queries";
import { WorkspaceHeaderBlockers } from "./workspace-target";

vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));

const serverId = "blocker-reconnect-host";
const workspaceId = "blocker-reconnect-workspace";
const blocked: WorkspaceTaskSummary = {
  taskId: "export",
  title: "Review the export",
  status: "awaiting_decision",
  tier: "T1",
  participants: [],
  createdAt: "2026-11-25T08:00:00.000Z",
  updatedAt: "2026-11-25T08:00:00.000Z",
};
const workspace: WorkspaceDescriptor = {
  id: workspaceId,
  projectId: "project",
  name: "Planning",
  projectDisplayName: "Paseo",
  projectRootPath: "/repo",
  workspaceDirectory: "/repo/planning",
  projectKind: "git",
  workspaceKind: "worktree",
  status: "done",
  statusEnteredAt: null,
  archivingAt: null,
  createdAt: null,
  lastUserMessageAt: null,
  diffStat: null,
  scripts: [],
};

const sidebarRowStyle: CSSProperties = { position: "relative", width: 200 };
const workspaceTitleStyle: CSSProperties = { marginLeft: 60 };

function SidebarRow() {
  const { workspaceEntriesByKey } = useSidebarModel();
  const entry = [...workspaceEntriesByKey.values()].find(
    (candidate) => candidate.serverId === serverId && candidate.workspaceId === workspaceId,
  );
  if (!entry) return null;
  return (
    <SidebarWorkspaceRowFrame workspace={entry}>
      {({ onBlockerListOpenChange, hoverHandlers }) => (
        <div {...hoverHandlers} style={sidebarRowStyle}>
          <button type="button" style={workspaceTitleStyle}>
            {entry.name}
          </button>
          <SidebarWorkspaceLeadingAction
            workspace={entry}
            active
            onOpenChange={onBlockerListOpenChange}
          />
        </div>
      )}
    </SidebarWorkspaceRowFrame>
  );
}

it("refreshes the sidebar, open hover card and header on a same-client reconnect and applies current pushes", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  await page.viewport(960, 720);
  const runtime = getHostRuntimeStore();
  const previousHosts = runtime.getHosts();
  runtime["setHostsAndSync"]([
    ...previousHosts,
    {
      serverId,
      label: serverId,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-11-25T08:00:00.000Z",
      updatedAt: "2026-11-25T08:00:00.000Z",
    },
  ]);
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const state = useSessionStore.getState();
  state.initializeSession(serverId, client, 3);
  state.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceTaskLedger: true, workspaceButlerV1: true },
  });
  seedRuntimeWorkspaces(serverId, new Map([[workspaceId, workspace]]));
  state.setHasHydratedWorkspaces(serverId, true);

  const oldRead = Promise.withResolvers<WorkspaceTaskSummary[]>();
  const oldDecision =
    Promise.withResolvers<Awaited<ReturnType<DaemonClient["decideWorkspaceTopic"]>>>();
  vi.spyOn(client, "decideWorkspaceTopic").mockReturnValueOnce(oldDecision.promise);
  const listTasks = vi
    .spyOn(client, "listWorkspaceTasks")
    .mockResolvedValueOnce([blocked])
    .mockReturnValueOnce(oldRead.promise)
    .mockResolvedValueOnce([]);
  const listenForPush = vi.spyOn(client, "onWorkspaceTasksUpdated");
  const base = runtime.getSnapshot(serverId);
  if (!base) throw new Error("Missing test host");
  let snapshot: HostRuntimeSnapshot = {
    ...base,
    client,
    clientGeneration: 3,
    connectionEpoch: 7,
    connectionStatus: "online",
  };
  const listeners = new Set<() => void>();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const subscribe = runtime.subscribe.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? snapshot : getSnapshot(id),
  );
  vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
    if (id !== serverId) return subscribe(id, listener);
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  function publish(patch: Partial<HostRuntimeSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  }

  const cache = new QueryClient();
  const stopUpdates = subscribeWorkspaceTasksUpdates(cache, serverId, client);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    stopUpdates();
    cache.clear();
    container.remove();
    vi.restoreAllMocks();
    runtime["setHostsAndSync"](previousHosts);
    useSessionStore.getState().clearSession(serverId);
    vi.unstubAllGlobals();
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <ToastProvider>
          <PortalProvider>
            <SidebarModelProvider>
              <SidebarRow />
            </SidebarModelProvider>
            <WorkspaceHeaderBlockers serverId={serverId} workspaceId={workspaceId} active />
            <FloatingPanelPortalHost />
          </PortalProvider>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );
  const sidebar = page.getByTestId("workspace-blocker-trigger-sidebar");
  const header = page.getByTestId("workspace-blocker-trigger-header");
  const card = page.getByTestId("workspace-hover-card");
  const preview = card.getByTestId("workspace-blocker-preview");
  await expect.element(sidebar).toBeVisible();
  await expect.element(header).toBeVisible();
  expect(listTasks.mock.calls).toEqual([[workspaceId]]);
  await act(async () => page.getByRole("button", { name: "Planning", exact: true }).hover());
  await expect.element(preview.getByText(blocked.title)).toBeVisible();

  const oldKey = workspaceTasksQueryKey(serverId, workspaceId, 3, 7);
  const currentKey = workspaceTasksQueryKey(serverId, workspaceId, 3, 8);
  const freshAt = cache.getQueryState(oldKey)?.dataUpdatedAt ?? 0;
  expect(Date.now() - freshAt).toBeLessThan(TASK_LEDGER_REFRESH_MS);
  const oldPush = listenForPush.mock.calls[0][0];
  const topicKey = `task:${blocked.taskId}`;
  const decisionRequest = decideWorkspaceTopicOnHost({
    queryClient: cache,
    serverId,
    workspaceId,
    mainAgentId: "main",
    topicKey,
    taskId: blocked.taskId,
    resolutionKind: "task_blocking_question",
  });
  await act(async () => {
    void cache.refetchQueries({ queryKey: oldKey, exact: true });
  });
  expect(listTasks).toHaveBeenCalledTimes(2);

  await act(async () => {
    publish({ connectionStatus: "offline" });
    publish({ connectionStatus: "online", connectionEpoch: 8 });
  });
  await expect.poll(() => cache.getQueryData(currentKey)).toEqual([]);
  expect(listTasks.mock.calls).toEqual([[workspaceId], [workspaceId], [workspaceId]]);
  await expect.element(sidebar).not.toBeInTheDocument();
  await expect.element(header).not.toBeInTheDocument();
  await expect.element(card.getByTestId("hover-card-workspace-name")).toBeVisible();
  await expect.element(preview).not.toBeInTheDocument();

  await act(async () => {
    const delayedTask = { ...blocked, title: "Old task data" };
    oldRead.resolve([delayedTask]);
    oldPush({ workspaceId, tasks: [delayedTask] });
    oldDecision.resolve({
      requestId: "old-decision",
      workspaceId,
      topicKey,
      task: delayedTask,
      durableItem: null,
      routedTo: "none",
      targetAgentId: null,
      entry: null,
      error: null,
    });
    await decisionRequest;
  });
  expect(cache.getQueryData(currentKey)).toEqual([]);
  expect(cache.getQueryData(oldKey)).toEqual([blocked]);

  const pushed = { ...blocked, title: "Review the new export" };
  await act(async () => {
    client["handleSessionMessage"]({
      type: "workspace.tasks.updated",
      payload: { workspaceId, tasks: [pushed] },
    });
  });
  await expect.element(sidebar).toBeVisible();
  await expect.element(header).toBeVisible();
  await expect.element(preview.getByText(pushed.title)).toBeVisible();
  expect(cache.getQueryData(currentKey)).toEqual([pushed]);
  expect(listTasks).toHaveBeenCalledTimes(3);
});

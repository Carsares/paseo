import { act, useCallback, useLayoutEffect, type ReactNode } from "react";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { cleanup, render } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import {
  BaseNavigationContainer,
  createNavigationContainerRef,
  createNavigatorFactory,
  StackActions,
  StackRouter,
  type RouteProp,
  useNavigationBuilder,
  useRoute,
} from "expo-router/react-navigation";
import { afterEach, expect, it, vi } from "vitest";
import { workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { durableItemsQueryKey } from "@/durable-items/queries";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
import { buildWorkspaceBlockers } from "@/workspace-blockers/model";
import { openWorkspaceBlocker, workspaceBlockerNavigation } from "@/workspace-blockers/navigation";
import { captureWorkspaceBlockerCheck } from "@/workspace-blockers/selection";
import {
  getLastWorkspaceSelection,
  useRootWorkspaceNavigationOwner,
  useWorkspaceNavigationFocus,
  WorkspaceNavigationOwnerContext,
} from "./index";
import { watchWorkspaceNavigation } from "./navigation";

const workspaceRoute = "workspace/[workspaceId]/index";
const source = { serverId: "source-host", workspaceId: "source" };
const destination = { serverId: "destination-host", workspaceId: "destination" };

function FocusedTestRoute({ children }: { children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, {
    children,
  });
  return (
    <NavigationContent>{descriptors[state.routes[state.index]!.key]!.render()}</NavigationContent>
  );
}

const TestStack = createNavigatorFactory(FocusedTestRoute)();

afterEach(cleanup);

it.each([
  "route exit",
  "reconnect",
  "offline",
  "task resolved",
  "permission removed",
  "legacy decision",
  "legacy decision before root ready",
  "reconnect before root ready",
  "workspace removed before root ready",
] as const)(
  "waits for the workspace to mount before consuming a blocker (%s)",
  async (scenario) => {
    const removedBeforeReady = scenario === "workspace removed before root ready";
    const target = removedBeforeReady ? { ...destination, workspaceId: "removed" } : destination;
    const navigation = createNavigationContainerRef();
    const take = vi.fn();
    const cache = new QueryClient();
    const client = new DaemonClient({ url: "ws://unused.test", clientId: "root-blocker-handoff" });
    const store = useSessionStore.getState();
    const runtime = getHostRuntimeStore();
    let snapshot: HostRuntimeSnapshot = {
      serverId: target.serverId,
      client,
      connectionStatus: "online",
      clientGeneration: 1,
      connectionEpoch: 2,
      activeConnectionId: null,
      activeConnection: null,
      lastError: null,
      lastOnlineAt: null,
      agentDirectoryStatus: "idle",
      agentDirectoryError: null,
      hasEverLoadedAgentDirectory: false,
      probeByConnectionId: new Map(),
    };
    const getSnapshot = runtime.getSnapshot.bind(runtime);
    const host = vi
      .spyOn(runtime, "getSnapshot")
      .mockImplementation((id) => (id === target.serverId ? snapshot : getSnapshot(id)));
    const timestamp = "2026-11-25T08:00:00.000Z";
    const task: WorkspaceTaskSummary = {
      taskId: "release",
      title: "Review release",
      status: "awaiting_decision",
      tier: "T1",
      participants: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const date = new Date(timestamp);
    const agent: Agent = {
      serverId: target.serverId,
      id: "main-control",
      title: "Main Control",
      workspaceId: target.workspaceId,
      provider: "codex",
      status: "idle",
      turn: TURN_LIVENESS_IDLE,
      createdAt: date,
      updatedAt: date,
      lastActivityAt: date,
      lastUserMessageAt: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      cwd: "/repo",
      model: null,
      parentAgentId: null,
      labels: {},
    };
    const permission: PendingPermission = {
      key: "approval",
      agentId: agent.id,
      request: { id: "approval", name: "Approve command", provider: "codex", kind: "tool" },
    };
    const decision: WorkspaceDurableItem = {
      workspaceId: target.workspaceId,
      requestId: "decision",
      sourceAgentId: agent.id,
      sourceTurnId: "turn",
      title: "Review release",
      kind: "decision",
      status: "pending",
      createdAt: timestamp,
      evidence: [],
      revision: 0,
    };
    const taskKey = workspaceTasksQueryKey(
      target.serverId,
      target.workspaceId,
      snapshot.clientGeneration,
      snapshot.connectionEpoch,
    );
    const isPermission = scenario === "permission removed";
    const startsWithoutNavigator =
      removedBeforeReady ||
      scenario === "reconnect before root ready" ||
      scenario === "legacy decision before root ready";
    const isDecision =
      scenario === "legacy decision" || scenario === "legacy decision before root ready";
    seedTarget();
    const [blocker] = buildWorkspaceBlockers({
      ...target,
      workspaceLabel: "Legacy workspace",
      agentLabel: () => agent.title ?? undefined,
      tasks: isPermission || isDecision ? undefined : [task],
      permissions: isPermission ? [{ ...permission, agent }] : undefined,
      durableItems: isDecision ? [decision] : undefined,
    });
    const navigate = vi
      .spyOn(router, "dismissTo")
      .mockImplementation(() => navigation.dispatch(StackActions.replace(workspaceRoute, target)));

    function seedTarget() {
      store.initializeSession(target.serverId, client, snapshot.clientGeneration);
      store.setAgents(target.serverId, new Map([[agent.id, agent]]));
      if (removedBeforeReady || scenario === "legacy decision") {
        const workspace: WorkspaceDescriptor = {
          id: target.workspaceId,
          name: "Legacy workspace",
          projectId: "project",
          projectDisplayName: "Project",
          workspaceDirectory: "/repo",
          projectRootPath: "/repo",
          projectKind: "git",
          workspaceKind: "worktree",
          status: "needs_input",
          createdAt: null,
          lastUserMessageAt: null,
          statusEnteredAt: null,
          archivingAt: null,
          diffStat: null,
          scripts: [],
        };
        store.setWorkspaces(target.serverId, new Map([[workspace.id, workspace]]));
        store.setHasHydratedWorkspaces(target.serverId, true);
      }
      if (isPermission) {
        store.setPendingPermissions(target.serverId, new Map([[permission.key, permission]]));
      } else if (isDecision) {
        cache.setQueryData(durableItemsQueryKey(target.serverId), [decision]);
      } else {
        cache.setQueryData(taskKey, [task]);
      }
    }

    function OpenProject() {
      const open = useCallback(() => {
        openWorkspaceBlocker(
          { ...target, blocker },
          captureWorkspaceBlockerCheck(cache, target, blocker),
        );
      }, []);
      return (
        <button type="button" onClick={open}>
          Open blocker
        </button>
      );
    }

    function ReadyWorkspace() {
      const owner = useWorkspaceNavigationFocus();
      useLayoutEffect(() => {
        const intent = workspaceBlockerNavigation.getIntent();
        if (!intent) return;
        const claimed = workspaceBlockerNavigation.take(intent, owner.getSelection());
        if (claimed) take(claimed);
      }, [owner]);
      return <div>Ready workspace</div>;
    }

    function Root({
      ready = false,
      mountNavigator = true,
    }: {
      ready?: boolean;
      mountNavigator?: boolean;
    }) {
      const owner = useRootWorkspaceNavigationOwner(navigation);
      const renderOpenProject = useCallback(() => <OpenProject />, []);
      const renderWorkspace = useCallback(
        () => (ready ? <ReadyWorkspace /> : <div>Loading workspace</div>),
        [ready],
      );
      return (
        <WorkspaceNavigationOwnerContext.Provider value={owner}>
          {!mountNavigator && <OpenProject />}
          <BaseNavigationContainer ref={navigation}>
            {mountNavigator && (
              <TestStack.Navigator>
                <TestStack.Screen name="open-project">{renderOpenProject}</TestStack.Screen>
                <TestStack.Screen name={workspaceRoute}>{renderWorkspace}</TestStack.Screen>
              </TestStack.Navigator>
            )}
          </BaseNavigationContainer>
        </WorkspaceNavigationOwnerContext.Provider>
      );
    }

    async function changeBeforeConsumption() {
      switch (scenario) {
        case "route exit":
          await act(async () => navigation.dispatch(StackActions.replace("open-project")));
          break;
        case "reconnect":
        case "reconnect before root ready":
          snapshot = { ...snapshot, connectionEpoch: snapshot.connectionEpoch + 1 };
          cache.setQueryData(
            workspaceTasksQueryKey(
              target.serverId,
              target.workspaceId,
              snapshot.clientGeneration,
              snapshot.connectionEpoch,
            ),
            [task],
          );
          break;
        case "offline":
          snapshot = { ...snapshot, connectionStatus: "offline" };
          break;
        case "task resolved":
          cache.setQueryData(taskKey, [{ ...task, status: "completed" }]);
          break;
        case "permission removed":
          store.setPendingPermissions(target.serverId, new Map());
          break;
        case "workspace removed before root ready":
          store.removeWorkspace(target.serverId, target.workspaceId);
          expect(cache.getQueryData(taskKey)).toEqual([task]);
          break;
      }
    }

    function expectNoDispatch(remembered: ReturnType<typeof getLastWorkspaceSelection>) {
      expect(navigate).not.toHaveBeenCalled();
      expect(navigation.getCurrentRoute()).toMatchObject({ name: "open-project" });
      expect(getLastWorkspaceSelection()).toBe(remembered);
      if (removedBeforeReady) expect(remembered).not.toEqual(target);
      expect(workspaceBlockerNavigation.getIntent()).toBeNull();
    }

    try {
      const view = render(<Root mountNavigator={!startsWithoutNavigator} />);
      const remembered = getLastWorkspaceSelection();
      expect(navigation.isReady()).toBe(!startsWithoutNavigator);
      await act(async () => view.getByRole("button", { name: "Open blocker" }).click());
      expect(workspaceBlockerNavigation.getIntent()?.blocker).toBe(blocker);
      if (startsWithoutNavigator) {
        expect(navigate).not.toHaveBeenCalled();
        expect(getLastWorkspaceSelection()).toBe(remembered);
      } else {
        expect(view.getByText("Loading workspace")).toBeVisible();
      }
      await changeBeforeConsumption();
      if (startsWithoutNavigator) {
        view.rerender(<Root />);
        expect(navigation.isReady()).toBe(true);
      }
      if (removedBeforeReady || scenario === "reconnect before root ready") {
        expectNoDispatch(remembered);
        return;
      }
      expect(navigate).toHaveBeenCalledTimes(1);
      view.rerender(<Root ready />);
      if (scenario === "route exit") {
        await act(async () => navigation.dispatch(StackActions.replace(workspaceRoute, target)));
      }
      expect(view.getByText("Ready workspace")).toBeVisible();
      expect(take).toHaveBeenCalledTimes(isDecision ? 1 : 0);
      if (isDecision) expect(take.mock.calls[0]?.[0]?.blocker).toBe(blocker);
      expect(workspaceBlockerNavigation.getIntent()).toBeNull();
    } finally {
      const intent = workspaceBlockerNavigation.getIntent();
      if (intent) workspaceBlockerNavigation.cancel(intent);
      navigate.mockRestore();
      host.mockRestore();
      cache.clear();
      store.clearSession(target.serverId);
    }
  },
);

it.each(["root unmount", "route exit", "target claim"] as const)(
  "keeps authorization after the source route unmounts until %s",
  async (end) => {
    const navigation = createNavigationContainerRef();
    let claim = () => {};
    const release = vi.fn(() => claim());
    const sourceUnmounted = vi.fn();

    function Source() {
      const owner = useWorkspaceNavigationFocus();
      useLayoutEffect(() => sourceUnmounted, []);
      const openAuthorization = useCallback(() => {
        const stopRoute = watchWorkspaceNavigation(owner, source, destination, release);
        const stopOwner = owner.onDispose(release);
        claim = () => {
          stopRoute();
          stopOwner();
        };
        navigation.dispatch(StackActions.replace(workspaceRoute, destination));
      }, [owner]);
      return (
        <button type="button" onClick={openAuthorization}>
          Open authorization
        </button>
      );
    }

    function TargetTab() {
      useLayoutEffect(() => {
        claim();
        return release;
      }, []);
      return <div>Original authorization</div>;
    }

    function Workspace({ showTargetTab }: { showTargetTab: boolean }) {
      const route = useRoute<RouteProp<{ [workspaceRoute]: typeof source }>>();
      if (route.params.workspaceId === source.workspaceId) return <Source />;
      return showTargetTab ? <TargetTab /> : <div>Waiting for the tab</div>;
    }

    function Root({ showTargetTab = false }: { showTargetTab?: boolean }) {
      const owner = useRootWorkspaceNavigationOwner(navigation);
      return (
        <WorkspaceNavigationOwnerContext.Provider value={owner}>
          <BaseNavigationContainer ref={navigation}>
            <TestStack.Navigator>
              <TestStack.Screen name={workspaceRoute} initialParams={source}>
                {() => <Workspace showTargetTab={showTargetTab} />}
              </TestStack.Screen>
              <TestStack.Screen name="settings">{() => <div>Settings</div>}</TestStack.Screen>
            </TestStack.Navigator>
          </BaseNavigationContainer>
        </WorkspaceNavigationOwnerContext.Provider>
      );
    }

    const view = render(<Root />);
    await act(async () => view.getByRole("button", { name: "Open authorization" }).click());
    expect(view.getByText("Waiting for the tab")).toBeVisible();
    expect(sourceUnmounted).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();

    if (end === "root unmount") {
      view.unmount();
      expect(release).toHaveBeenCalledTimes(1);
      return;
    }
    if (end === "route exit") {
      await act(async () => navigation.dispatch(StackActions.replace("settings")));
      expect(view.getByText("Settings")).toBeVisible();
      expect(release).toHaveBeenCalledTimes(1);
    } else {
      view.rerender(<Root showTargetTab />);
      expect(view.getByText("Original authorization")).toBeVisible();
      expect(release).not.toHaveBeenCalled();
    }
    view.unmount();
    expect(release).toHaveBeenCalledTimes(1);
  },
);

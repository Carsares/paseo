import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { router } from "expo-router";
import {
  BaseNavigationContainer,
  createNavigationContainerRef,
  createNavigatorFactory,
  StackRouter,
  useNavigationBuilder,
} from "expo-router/react-navigation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CheckoutGitRepo, WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { CompactWorkspaceRebaseConflictAction } from "@/screens/workspace/topic-header/compact-rebase-conflict-action";
import { createGitGraphNavigationIntentStore } from "@/screens/workspace/topic-header/git-graph-intent";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { WindowLayoutContext } from "@/window-layout/context";
import { WindowLayoutActionsHost } from "@/window-layout";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { usePanelStore } from "@/stores/panel-store";
import type { WorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store/navigation";
import {
  useRootWorkspaceNavigationOwner,
  useWorkspaceNavigationFocus,
  WorkspaceNavigationOwnerContext,
} from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { CompactWorkspaceHeader, MobileWorkspaceTabSwitcher } from ".";
import { i18n } from "@/i18n/i18next";
import type { WindowLayout } from "@/window-layout";
import { SplitContainer } from "@/components/split-container";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { useWorkspaceExplorerControls } from "../workspace-explorer-toggle";
import { ToastProvider } from "@/contexts/toast-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { AgentConversationPanel } from "@/panels/agent-panel";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import type { WorkspaceTabDescriptor } from "../workspace-tabs-types";
import { WorkspaceNewTabMenuContent } from "../workspace-new-tab-menu";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { View } from "react-native";
import { ScreenHeader } from "@/components/headers/screen-header";
import { TopicStreamModeControl } from "@/agent-stream/topic-card/topic-stream-mode-control";
import {
  WorkspaceAutopilotProvider,
  WorkspaceAutopilotStatus,
} from "@/panels/main-control-autopilot";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { WorkspaceAutopilotAuthorization } from "../workspace-autopilot-authorization";
import type { WorkspaceBlocker } from "@/workspace-blockers/model";
import { workspaceBlockerNavigation } from "@/workspace-blockers/navigation";
import {
  WorkspaceBlockerTarget,
  WorkspaceHeaderBlockers,
} from "@/workspace-blockers/workspace-target";
import {
  WorkspaceHeaderMenuDesktop,
  WorkspaceHeaderMenuMobile,
  type WorkspaceHeaderMenuMobileProps,
} from "../workspace-header-menu";
import { WorkspaceHeaderTitleBar } from "../workspace-screen";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
void i18n;

// Replace only the imperative sheet presentation omitted by the shared browser alias.
vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle, useState }] =
    await Promise.all([
      importOriginal<typeof import("@gorhom/bottom-sheet")>(),
      import("@gorhom/portal"),
      import("react"),
    ]);
  return {
    ...actual,
    BottomSheetModal: forwardRef(
      ({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }, ref) => {
        const [presented, setPresented] = useState(false);
        useImperativeHandle(
          ref,
          () => ({
            present: () => setPresented(true),
            dismiss: () => {
              setPresented(false);
              onDismiss?.();
            },
          }),
          [onDismiss],
        );
        return presented ? createElement(Portal, null, children) : null;
      },
    ),
  };
});

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
let container: HTMLDivElement;
let root: Root;
const initialPanel = usePanelStore.getState();
const defaultViewport = { width: window.innerWidth, height: window.innerHeight };
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  usePanelStore.setState(initialPanel, true);
  if (
    window.innerWidth !== defaultViewport.width ||
    window.innerHeight !== defaultViewport.height
  ) {
    await page.viewport(defaultViewport.width, defaultViewport.height);
  }
});
const geometry: WindowLayout = {
  bounds: { x: 0, y: 0, ...defaultViewport },
  verticalBarEdge: "trailing",
  verticalBar: { x: 20, y: 20, width: 44, height: 400 },
  divisions: [],
};
const trailingBar = { ...geometry, verticalBar: { x: 720, y: 120, width: 44, height: 400 } };
const noop = () => {};
const cannotRevealMainAgent = () => false;
const noLauncher: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
  launch: noop,
};
const emptyList: never[] = [];
const closingTabIds = new Set<string>();
const splitStyle = { width: 900, height: 450, display: "flex", flexDirection: "column" } as const;
const noPaneContent = () => {
  throw new Error("No tabs in this split");
};
const renderNoHeader = () => null;
const autopilotHost = "chrome-autopilot-host";
const autopilotWorkspace = "chrome-autopilot-workspace";
const autopilotAgent = "chrome-autopilot-agent";
const autopilotSelection = { serverId: autopilotHost, workspaceId: autopilotWorkspace };
const autopilotNavigationFocus: WorkspaceNavigationOwner = {
  getSelection: () => ({ serverId: autopilotHost, workspaceId: autopilotWorkspace }),
  subscribe: () => noop,
  onDispose: () => noop,
};
const pauseLabel = () => i18n.t("mainControlAutopilot.pause");

function setupAutopilotHost() {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: autopilotHost });
  const active = {
    workspaceId: autopilotWorkspace,
    status: "active",
    supported: true,
    topicStopKeys: [],
  } as const;
  const get = vi
    .spyOn(client, "getMainControlAutopilot")
    .mockResolvedValue({ ...active, topicStopKeys: [] });
  vi.spyOn(client, "onMainControlAutopilotChanged").mockReturnValue(noop);
  const state: HostRuntimeSnapshot = {
    serverId: autopilotHost,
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
  let host = state;
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const subscribe = runtime.subscribe.bind(runtime);
  const listeners = new Set<() => void>();
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === autopilotHost ? host : getSnapshot(id),
  );
  vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
    if (id !== autopilotHost) return subscribe(id, listener);
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  function grant(read = true, write = true) {
    client["handleSessionMessage"]({
      type: "status",
      payload: {
        status: "server_info",
        serverId: autopilotHost,
        features: {
          mainControlAutopilot: true,
          workspaceTopicControlV1: true,
          workspaceDurableItemsV1: true,
        },
        permissions: [
          ...(read ? ["workspace.read" as const] : []),
          ...(write ? ["workspace.write" as const] : []),
        ],
      },
    });
  }
  grant();
  return {
    client,
    get,
    grant,
    reconnect: () => {
      host = { ...host, connectionEpoch: host.connectionEpoch + 1 };
      for (const notify of listeners) notify();
    },
  };
}

function AutopilotScope({
  children,
  onViewPermission,
}: {
  children: ReactNode;
  onViewPermission?: (topicKey?: string) => void;
}) {
  return (
    <WorkspaceAutopilotProvider
      serverId={autopilotHost}
      workspaceId={autopilotWorkspace}
      mainAgentId={autopilotAgent}
      enabled
      onViewPermission={onViewPermission}
    >
      {children}
    </WorkspaceAutopilotProvider>
  );
}

const modeSlotStyle = { width: 100, height: 44 };
const statusSlotStyle = { width: 104, height: 44 };
const menuSlotStyle = { width: 44, height: 44 };
const modePress = vi.fn();
const titlePress = vi.fn();
const menuPress = vi.fn();
function renderTestTitleSwitcher(title: ReactNode) {
  return (
    <button type="button" onClick={titlePress}>
      {title}
    </button>
  );
}
const testModeControl = (
  <View style={modeSlotStyle}>
    <button type="button" onClick={modePress}>
      View mode
    </button>
  </View>
);
const testWorkspaceStatus = <View style={statusSlotStyle} />;
const workspaceBlocker: WorkspaceBlocker = {
  id: "decision:release",
  kind: "decision",
  title: "Review release",
  source: "Main Session",
  timestamp: null,
  summary: null,
  target: { kind: "decision", requestId: "release", agentId: null },
};
const menuActions = {
  currentBranchName: null,
  showWorkspaceSetup: false,
  importAgentDisabled: true,
  copyPathDisabled: true,
  onOpenImportSheet: noop,
  onCopyWorkspacePath: noop,
  onCopyBranchName: noop,
  onOpenSetupTab: noop,
};
const menuScripts: WorkspaceHeaderMenuMobileProps["scripts"] = {
  scripts: [],
  liveTerminalIds: [],
  actions: {
    start: noop,
    stop: noop,
    restart: noop,
    copyUrl: noop,
    selectRoute: noop,
    resolveLinks: () => ({ selected: null, targets: [] }),
    isStartPending: false,
    isStopPending: false,
  },
  onViewTerminal: noop,
  onOpenUrlInBrowserTab: noop,
};
const mobileWorkspaceMenu = (
  <WorkspaceHeaderMenuMobile
    {...menuActions}
    normalizedServerId={autopilotHost}
    normalizedWorkspaceId={autopilotWorkspace}
    scripts={menuScripts}
    showCreateBrowserTab={false}
    createTerminalDisabled={false}
    onCreateTerminalWithProfile={noop}
    onCreateBrowser={noop}
  />
);

function seedPermissionAgents(agentIds: string[]) {
  const date = new Date(0);
  const agents = new Map<string, Agent>();
  for (const id of agentIds) {
    agents.set(id, {
      id,
      ...autopilotSelection,
      provider: "codex",
      status: "idle",
      cwd: "/repo",
      turn: TURN_LIVENESS_IDLE,
      createdAt: date,
      updatedAt: date,
      lastActivityAt: date,
      lastUserMessageAt: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: id,
      model: null,
      parentAgentId: null,
      labels: {},
    });
  }
  useSessionStore.getState().setAgents(autopilotHost, agents);
}

function PermissionTestRoute({ children }: { children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, { children });
  const focused = state.routes[state.index];
  return <NavigationContent>{focused && descriptors[focused.key]?.render()}</NavigationContent>;
}

const PermissionTestStack = createNavigatorFactory(PermissionTestRoute)();
const permissionPaneFocus = createPaneFocusContextValue({
  isWorkspaceFocused: true,
  isPaneFocused: true,
});

it("opens the original permission for the selected request and agent", async () => {
  const { client } = setupAutopilotHost();
  const navigation = createNavigationContainerRef();
  const workspaceRoute = "workspace/[workspaceId]/index";
  const serverId = autopilotHost;
  const workspaceId = autopilotWorkspace;
  const workspaceKey = `${serverId}:${workspaceId}`;
  await page.viewport(390, 760);
  const agentId = "permission-agent";
  const requestId = "shared-permission-id";
  const permissions = [
    { agentId, id: requestId, title: "Exact release permission" },
    { agentId, id: "other-request", title: "Other permission for the same agent" },
    { agentId: "other-agent", id: requestId, title: "Same request ID for another agent" },
  ];
  const pending = new Map<string, PendingPermission>();
  for (const { agentId: owner, id, title } of permissions) {
    const key = `${owner}:${id}`;
    pending.set(key, {
      key,
      agentId: owner,
      request: { id, name: "exec_command", title, kind: "tool", provider: "codex" },
    });
  }
  const descriptor: WorkspaceDescriptor = {
    id: workspaceId,
    projectId: "project",
    projectDisplayName: "Project",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "checkout",
    name: "Workspace",
    createdAt: null,
    lastUserMessageAt: null,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
  const sessions = useSessionStore.getState().sessions;
  const layout = useWorkspaceLayoutStore.getState();
  const queryClient = new QueryClient();
  const fetch = Promise.withResolvers<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>();
  vi.spyOn(client, "fetchAgent").mockReturnValue(fetch.promise);
  const respond = vi.spyOn(client, "respondToPermissionAndWait");
  vi.spyOn(router, "dismissTo").mockImplementation(noop);
  ensurePanelsRegistered();

  function Workspace() {
    const owner = useWorkspaceNavigationFocus();
    const tabId = useWorkspaceLayoutStore((state) => {
      const focus = state.focusRequest;
      return focus?.workspaceKey === workspaceKey ? focus.tabId : null;
    });
    const pane = React.useMemo((): PaneContextValue | null => {
      if (!tabId) return null;
      const tab = useWorkspaceLayoutStore
        .getState()
        .getWorkspaceTabs(workspaceKey)
        .find((entry) => entry.tabId === tabId);
      if (!tab) return null;
      return {
        ...autopilotSelection,
        tabId,
        host: "main",
        target: tab.target,
        openTab: noop,
        openPreferredTarget: noop,
        closeCurrentTab: noop,
        retargetCurrentTab: noop,
        setCurrentTabState: noop,
        openFileInWorkspace: noop,
        openImportSheet: noop,
      };
    }, [tabId]);
    return (
      <>
        {mobileWorkspaceMenu}
        <WorkspaceBlockerTarget
          {...autopilotSelection}
          active
          navigationFocus={owner}
          topicMainAgentId={null}
        />
        {pane ? (
          <PaneProvider value={pane}>
            <PaneFocusProvider value={permissionPaneFocus}>
              <AgentConversationPanel />
            </PaneFocusProvider>
          </PaneProvider>
        ) : null}
      </>
    );
  }

  function RootNavigation() {
    const owner = useRootWorkspaceNavigationOwner(navigation);
    const renderWorkspace = React.useCallback(() => <Workspace />, []);
    return (
      <WorkspaceNavigationOwnerContext.Provider value={owner}>
        <BaseNavigationContainer ref={navigation}>
          <PermissionTestStack.Navigator>
            <PermissionTestStack.Screen name={workspaceRoute} initialParams={autopilotSelection}>
              {renderWorkspace}
            </PermissionTestStack.Screen>
          </PermissionTestStack.Navigator>
        </BaseNavigationContainer>
      </WorkspaceNavigationOwnerContext.Provider>
    );
  }

  try {
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client, 1);
    store.setWorkspaces(serverId, new Map([[workspaceId, descriptor]]));
    seedPermissionAgents(permissions.map((permission) => permission.agentId));
    store.setPendingPermissions(serverId, pending);
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <KeyboardActionDispatcherProvider>
              <PortalProvider>
                <RootNavigation />
              </PortalProvider>
            </KeyboardActionDispatcherProvider>
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
    const trigger = page.getByTestId("workspace-header-menu-trigger");
    await expect.element(trigger).toHaveAccessibleName(/Waiting for you \(3\)/);
    await act(async () => trigger.click());
    const menu = page.getByTestId("workspace-header-menu");
    await expect.element(menu.getByText("Waiting for you (3)")).toBeVisible();
    await expect.element(menu.getByTestId("workspace-header-user-message-alignment")).toBeVisible();
    await act(async () => menu.getByText(permissions[0].title, { exact: true }).click());
    await expect.element(menu).not.toBeInTheDocument();
    expect(useWorkspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey)).toContainEqual(
      expect.objectContaining({ target: { kind: "agent", agentId } }),
    );
    const card = page.getByTestId("topic-original-permission");
    await expect.element(card.getByText(permissions[0].title)).toBeVisible();
    await expect.element(card.getByTestId("permission-request-accept")).toBeVisible();
    await expect.element(card.getByText(permissions[1].title)).not.toBeInTheDocument();
    await expect.element(card.getByText(permissions[2].title)).not.toBeInTheDocument();
    expect(respond).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.render(null));
    useWorkspaceLayoutStore.setState(layout, true);
    useSessionStore.setState({ sessions });
  }
});

it.each(["legacy", "existing topic jump", "unreachable topic", "missing request"] as const)(
  "opens the exact decision for %s",
  async (variant) => {
    const { client } = setupAutopilotHost();
    const sessions = useSessionStore.getState().sessions;
    const agentKey = buildTopicAgentKey(autopilotHost, autopilotAgent);
    const topic = useTopicStreamViewStore.getState();
    const previousJump = topic.pendingScrollTopicByAgentKey[agentKey];
    const decision: WorkspaceDurableItem = {
      workspaceId: autopilotWorkspace,
      requestId: "release",
      sourceAgentId: autopilotAgent,
      sourceTurnId: "turn",
      title: "Exact release decision",
      kind: "decision",
      status: "pending",
      createdAt: "2026-11-27T00:00:00.000Z",
      evidence: [],
      revision: 0,
      ...(variant === "legacy" ? {} : { topicKey: "task:release" }),
    };
    const other = { ...decision, requestId: "other", title: "Other decision" };
    const list = vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
      requestId: "list",
      error: null,
      nextCursor: null,
      items: variant === "missing request" ? [other] : [other, decision],
    });
    const decided: WorkspaceDurableItem = {
      ...decision,
      status: "decided",
      decision: "approve",
      decidedAt: "2026-11-27T00:01:00.000Z",
      revision: 1,
    };
    const decide = vi.spyOn(client, "decideWorkspaceDurableItem").mockImplementation(async () => {
      list.mockResolvedValue({
        requestId: "list",
        error: null,
        nextCursor: null,
        items: [decided],
      });
      return {
        requestId: "decide",
        workspaceId: autopilotWorkspace,
        durableItemRequestId: decision.requestId,
        item: decided,
        error: null,
      };
    });
    try {
      useSessionStore.getState().initializeSession(autopilotHost, client, 1);
      useSessionStore.getState().updateSessionServerInfo(autopilotHost, {
        serverId: autopilotHost,
        hostname: null,
        version: null,
        features: { workspaceDurableItemsV1: true },
      });
      const existingRequest =
        variant === "existing topic jump"
          ? topic.requestScrollToTopic(agentKey, "task:already-open", true, {
              workspaceId: autopilotWorkspace,
            })
          : null;
      const selection = { serverId: autopilotHost, workspaceId: autopilotWorkspace };
      const queryClient = new QueryClient();
      const renderTarget = (active: boolean) =>
        act(async () =>
          root.render(
            <QueryClientProvider client={queryClient}>
              <KeyboardActionDispatcherProvider>
                <PortalProvider>
                  <WorkspaceBlockerTarget
                    {...selection}
                    active={active}
                    navigationFocus={autopilotNavigationFocus}
                    topicMainAgentId={variant === "legacy" ? null : autopilotAgent}
                  />
                </PortalProvider>
              </KeyboardActionDispatcherProvider>
            </QueryClientProvider>,
          ),
        );
      await renderTarget(true);
      await act(async () => {
        workspaceBlockerNavigation.request({ ...selection, blocker: workspaceBlocker }, selection);
      });
      const card = page.getByTestId("durable-item-card");
      if (variant === "missing request") {
        const target = page.getByTestId("workspace-blocker-target");
        await expect
          .element(target.getByRole("alert"))
          .toHaveTextContent(i18n.t("topicWorkbench.durableItems.unavailable"));
        await expect.element(card).not.toBeInTheDocument();
        await renderTarget(false);
        await renderTarget(true);
        await expect.element(target).not.toBeInTheDocument();
        await act(async () => {
          workspaceBlockerNavigation.request(
            {
              ...selection,
              blocker: {
                ...workspaceBlocker,
                id: "decision:other",
                title: other.title,
                target: { kind: "decision", requestId: other.requestId, agentId: null },
              },
            },
            selection,
          );
        });
        await expect.element(card.getByText(other.title)).toBeVisible();
        await expect.element(target.getByRole("alert")).not.toBeInTheDocument();
        expect(decide).not.toHaveBeenCalled();
        return;
      }
      const currentJump = () =>
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey];
      await expect.element(card.getByText(decision.title)).toBeVisible();
      await expect.element(page.getByText("Other decision")).not.toBeInTheDocument();
      expect(currentJump()?.requestId ?? null).toBe(existingRequest);
      expect(list).toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
      const approve = card.getByRole("button", {
        name: i18n.t("topicWorkbench.durableItems.action.approve"),
      });
      await expect.element(approve).toBeEnabled();
      await act(async () => approve.click());
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        workspaceId: autopilotWorkspace,
        durableItemRequestId: decision.requestId,
        expectedRevision: 0,
        decision: "approve",
      });
      await expect
        .element(card.getByText(i18n.t("topicWorkbench.durableItems.result.approve")))
        .toBeVisible();
      expect(currentJump()?.requestId ?? null).toBe(existingRequest);
    } finally {
      await act(async () => {
        root.render(null);
        useSessionStore.setState({ sessions });
        useTopicStreamViewStore.setState((state) => ({
          pendingScrollTopicByAgentKey: {
            ...state.pendingScrollTopicByAgentKey,
            [agentKey]: previousJump,
          },
        }));
      });
    }
  },
);

it("adds exactly one 44pt row only when the measured controls cannot fit", async () => {
  const queryClient = new QueryClient();
  await page.viewport(390, 700);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <CompactWorkspaceHeader
          isRouteFocused
          isCompact
          serverId="test"
          isLoading={false}
          title="Workspace with a long title"
          subtitle=""
          isSubtitleDistinct={false}
          explorerAction={null}
          inDesktopTitlebar={false}
          tabSwitcher={null}
          headerVariant="compact"
          renderTitleSwitcher={renderTestTitleSwitcher}
          modeControl={testModeControl}
          workspaceStatus={testWorkspaceStatus}
        >
          <View style={menuSlotStyle}>
            <button type="button" onClick={menuPress}>
              Menu
            </button>
          </View>
        </CompactWorkspaceHeader>
      </QueryClientProvider>,
    ),
  );
  const header = page.getByTestId("compact-workspace-header");
  const getHeight = () => header.element().getBoundingClientRect().height;
  const secondRow = page.getByTestId("workspace-header-second-row");
  await expect.element(secondRow).not.toBeInTheDocument();
  await expect.poll(getHeight).toBe(52);
  await act(async () => page.getByTestId("workspace-header-title").click());
  await act(async () => page.getByRole("button", { name: "View mode" }).click());
  expect(titlePress).toHaveBeenCalledOnce();
  expect(modePress).toHaveBeenCalledOnce();
  await act(async () => page.viewport(320, 700));
  await expect.element(secondRow).toBeVisible();
  await expect.poll(getHeight).toBe(96);
  await act(async () => page.getByRole("button", { name: "Menu", exact: true }).click());
  expect(menuPress).toHaveBeenCalledOnce();
  await act(async () => page.viewport(390, 700));
  await expect.element(secondRow).not.toBeInTheDocument();
  await expect.poll(getHeight).toBe(52);
});
const tab: WorkspaceTabDescriptor = {
  tabId: "main-tab",
  key: "main-tab",
  kind: "agent",
  target: { kind: "agent", agentId: autopilotAgent },
};
const title = "A long Main Control conversation title that cannot fit at phone width";
function renderLongTitle(content: ReactNode) {
  return (
    <MobileWorkspaceTabSwitcher
      tabs={[tab]}
      activeTabKey={tab.key}
      compactTitle={content}
      titleLabel={title}
      normalizedServerId={autopilotHost}
      normalizedWorkspaceId={autopilotWorkspace}
      onSelectSwitcherTab={noop}
      onCopyResumeCommand={noop}
      onCopyAgentId={noop}
      onCopyTerminalId={noop}
      onCopyFilePath={noop}
      onReloadAgent={noop}
      onRenameTab={noop}
      onCloseTab={noop}
      onCloseTabsAbove={noop}
      onCloseTabsBelow={noop}
      onCloseOtherTabs={noop}
    />
  );
}
function targetsFit(bounds: DOMRect, rects: DOMRect[]) {
  return rects.every(
    (rect, index) =>
      rect.width >= 44 &&
      rect.height >= 44 &&
      rect.left >= bounds.left &&
      rect.right <= bounds.right &&
      rect.top >= bounds.top &&
      rect.bottom <= bounds.bottom &&
      rects
        .slice(index + 1)
        .every(
          (other) =>
            rect.right <= other.left ||
            other.right <= rect.left ||
            rect.bottom <= other.top ||
            other.bottom <= rect.top,
        ),
  );
}

const modeControl = (
  <TopicStreamModeControl
    serverId={autopilotHost}
    workspaceId={autopilotWorkspace}
    agentId={autopilotAgent}
    compact
    narrow
  />
);
const compactStatus = <WorkspaceAutopilotStatus compact />;

const headerPermission: PendingPermission = {
  key: `${autopilotAgent}:layout-permission`,
  agentId: autopilotAgent,
  request: {
    id: "layout-permission",
    name: "exec_command",
    title: "Review permission",
    kind: "tool",
    provider: "codex",
  },
};

function updateHeaderPermission(visible: boolean) {
  const pending = new Map<string, PendingPermission>();
  if (visible) pending.set(headerPermission.key, headerPermission);
  useSessionStore.getState().setPendingPermissions(autopilotHost, pending);
}

function CompactChromeHarness() {
  const explorer = useWorkspaceExplorerControls({
    hasWorkspace: true,
    compact: true,
    focusMode: false,
    expanded: false,
    onToggle: noop,
  });
  return (
    <CompactWorkspaceHeader
      isRouteFocused
      isCompact
      serverId={autopilotHost}
      isLoading={false}
      title={title}
      subtitle=""
      isSubtitleDistinct={false}
      explorerAction={explorer.compactAction}
      inDesktopTitlebar={false}
      tabSwitcher={null}
      headerVariant="compact"
      renderTitleSwitcher={renderLongTitle}
      modeControl={modeControl}
      workspaceStatus={compactStatus}
    >
      {mobileWorkspaceMenu}
    </CompactWorkspaceHeader>
  );
}

it.each(["off", "active"] as const)(
  "keeps the original phone header height with a blocker when Autopilot is %s",
  async (status) => {
    const queryClient = new QueryClient();
    const { client, get } = setupAutopilotHost();
    get.mockResolvedValue({
      workspaceId: autopilotWorkspace,
      status,
      supported: true,
      topicStopKeys: [],
    });
    const sessions = useSessionStore.getState().sessions;
    useSessionStore.getState().initializeSession(autopilotHost, client, 1);
    seedPermissionAgents([autopilotAgent]);
    try {
      await page.viewport(390, 760);
      await act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <PortalProvider>
                <AutopilotScope>
                  <CompactChromeHarness />
                </AutopilotScope>
              </PortalProvider>
            </ToastProvider>
          </QueryClientProvider>,
        ),
      );
      const header = page.getByTestId("compact-workspace-header");
      const secondRow = page.getByTestId("workspace-header-second-row");
      const count = page.getByTestId("workspace-header-menu-blockers");
      const targets = [
        page.getByTestId("workspace-tab-switcher-trigger"),
        page.getByTestId("topic-stream-mode-trigger"),
        page.getByTestId("workspace-explorer-toggle"),
        page.getByTestId("workspace-header-menu-trigger"),
      ];
      await expect.element(page.getByTestId("workspace-header-title")).toHaveTextContent(title);
      if (status === "active") {
        const pause = page.getByRole("button", { name: pauseLabel(), exact: true });
        await expect.element(pause).toBeVisible();
        targets.push(pause);
      } else {
        await expect.element(page.getByTestId("workspace-autopilot")).not.toBeInTheDocument();
      }
      const bounds = () => header.element().getBoundingClientRect();
      const measure = () => {
        const rects = targets.map((target) => target.element().getBoundingClientRect());
        return targetsFit(bounds(), rects)
          ? null
          : { bounds: bounds().toJSON(), targets: rects.map((rect) => rect.toJSON()) };
      };
      for (const width of [390, 320]) {
        await act(async () => page.viewport(width, 760));
        await expect.poll(() => bounds().width).toBe(width);
        await act(async () => updateHeaderPermission(false));
        await expect.element(count).not.toBeInTheDocument();
        if (status === "off") await expect.element(secondRow).not.toBeInTheDocument();
        await expect.poll(measure).toBeNull();
        const baselineHeight = bounds().height;
        await act(async () => updateHeaderPermission(true));
        await expect.element(count).toHaveTextContent("1");
        await expect.poll(() => bounds().height).toBe(baselineHeight);
        await expect.poll(measure).toBeNull();
      }

      if (status === "off") return;
      const initialLanguage = i18n.language;
      const agentKey = buildTopicAgentKey(autopilotHost, autopilotAgent);
      const { viewModeByAgentKey } = useTopicStreamViewStore.getState();
      try {
        await act(async () => {
          useTopicStreamViewStore.getState().setViewMode(agentKey, "topics");
          await page.viewport(390, 760);
          await i18n.changeLanguage("fr");
        });
        const mode = page.getByTestId("topic-stream-mode-trigger");
        await expect.element(mode).toHaveAccessibleName("Flux de sujets");
        await act(async () => mode.click());
        const topics = page.getByTestId("topic-stream-mode-topics");
        const timeline = page.getByTestId("topic-stream-mode-timeline");
        await expect.element(topics).toHaveTextContent("Flux de sujets");
        await expect.element(timeline).toHaveTextContent("Chronologie complète");
        await expect
          .element(page.getByTestId("topic-stream-unread-only"))
          .toHaveTextContent("Uniquement les sujets non lus");
        await expect
          .element(page.getByTestId("topic-stream-mark-all-read"))
          .toHaveTextContent("Tout marquer comme lu");
        await act(async () => timeline.click());
        await expect.element(mode).toHaveAccessibleName("Chronologie complète");
      } finally {
        await act(async () => {
          useTopicStreamViewStore.setState({ viewModeByAgentKey });
          await i18n.changeLanguage(initialLanguage);
        });
      }
    } finally {
      await act(async () => {
        root.render(null);
        useSessionStore.setState({ sessions });
      });
    }
  },
);

it("opens the workspace pending list from a file and removes stale or revoked entries", async () => {
  const queryClient = new QueryClient();
  await page.viewport(1000, 760);
  const { client, get, grant, reconnect } = setupAutopilotHost();
  get.mockResolvedValue({
    workspaceId: autopilotWorkspace,
    status: "paused",
    pauseReason: "redline_gate",
    supported: true,
    topicStopKeys: [],
  });
  const scope = { workspaceId: autopilotWorkspace, mainAgentId: autopilotAgent };
  const ack = {
    ...scope,
    status: "ok",
    subscriptionId: "observation",
    snapshotEpoch: "epoch",
    revision: 1,
    active: true,
    access: "write",
  } as const;
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockImplementation(() => ({
    subscriptionId: ack.subscriptionId,
    ready: Promise.resolve(ack),
    subscribe(observer) {
      observer.snapshot(ack);
      return noop;
    },
    release: async () => {},
  }));
  const permission = {
    targetServerId: autopilotHost,
    targetAgentId: "permission-owner",
    sourceRequestId: "waiting-request",
  };
  const listPermissions = vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
    requestId: "list-permissions",
    result: {
      status: "ok",
      snapshot: {
        ...scope,
        snapshotEpoch: ack.snapshotEpoch,
        revision: ack.revision,
        nextCursor: null,
        topics: [],
        unlocatedPermissions: [permission],
      },
    },
  });
  const decision = {
    workspaceId: autopilotWorkspace,
    requestId: "decision",
    sourceAgentId: autopilotAgent,
    sourceTurnId: "source-turn",
    title: "Release decision",
    kind: "authorization",
    status: "pending",
    createdAt: "2026-11-27T00:00:00.000Z",
    evidence: [],
    revision: 0,
    topicKey: "task:release",
  } as const;
  const listDecisions = vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list-decisions",
    error: null,
    nextCursor: null,
    items: [
      { ...decision, evidence: [] },
      { ...decision, title: "Other workspace decision", workspaceId: "elsewhere", evidence: [] },
    ],
  });
  const revealMainAgent = vi.fn(() => true);
  const viewPermission = vi.fn();
  function Harness() {
    const [open, setOpen] = React.useState(false);
    const openList = React.useCallback((topicKey?: string) => {
      viewPermission(topicKey);
      setOpen(true);
    }, []);
    const closeList = React.useCallback(() => setOpen(false), []);
    return (
      <AutopilotScope onViewPermission={openList}>
        <ScreenHeader left="README.md" right={autopilotStatus} />
        {open ? (
          <WorkspaceAutopilotAuthorization
            {...scope}
            serverId={autopilotHost}
            navigationFocus={autopilotNavigationFocus}
            close={closeList}
            revealMainAgent={revealMainAgent}
          />
        ) : null}
      </AutopilotScope>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <KeyboardActionDispatcherProvider>
            <Harness />
          </KeyboardActionDispatcherProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  await act(async () =>
    page
      .getByRole("button", {
        name: i18n.t("mainControlAutopilot.viewPermission"),
        exact: true,
      })
      .click(),
  );
  expect(viewPermission).toHaveBeenCalledExactlyOnceWith(undefined);
  const list = page.getByTestId("workspace-autopilot-authorization");
  const pendingPermission = list.getByRole("button", { name: /waiting-request/ });
  const pendingDecision = list.getByRole("button", { name: "Release decision" });
  await expect.element(pendingPermission).toBeVisible();
  await expect.element(pendingDecision).toBeVisible();
  const initialLanguage = i18n.language;
  try {
    await act(async () => i18n.changeLanguage("fr"));
    await expect.element(list.getByText("À traiter", { exact: true })).toBeVisible();
    await expect
      .element(
        list.getByRole("button", {
          name: "Ouvrir la demande waiting-request · permission-owner @ chrome-autopilot-host",
          exact: true,
        }),
      )
      .toBeVisible();
    await expect.element(list.getByText("Autorisation", { exact: true })).toBeVisible();
    await expect
      .element(list.getByText("Votre décision est requise", { exact: true }))
      .toBeVisible();
    await expect.element(pendingDecision).toBeVisible();
  } finally {
    await act(async () => i18n.changeLanguage(initialLanguage));
  }
  await expect.element(list.getByText("Other workspace decision")).not.toBeInTheDocument();
  expect(revealMainAgent).not.toHaveBeenCalled();
  expect(listPermissions).toHaveBeenCalledWith({ ...scope, cursor: undefined });
  expect(listDecisions).toHaveBeenCalledWith({
    workspaceId: autopilotWorkspace,
    limit: 100,
    cursor: undefined,
  });
  await act(async () => grant(false, false));
  await expect.element(pendingPermission).not.toBeInTheDocument();
  await expect.element(pendingDecision).not.toBeInTheDocument();
  await expect.element(list.getByText(i18n.t("mainControlAutopilot.accessDenied"))).toBeVisible();

  const nextPermissions =
    Promise.withResolvers<Awaited<ReturnType<typeof client.listWorkspaceTopicControl>>>();
  const nextDecisions =
    Promise.withResolvers<Awaited<ReturnType<typeof client.listWorkspaceDurableItems>>>();
  listPermissions.mockReturnValue(nextPermissions.promise);
  listDecisions.mockReturnValue(nextDecisions.promise);
  await act(async () => {
    grant(true, false);
    reconnect();
  });
  await expect.element(pendingPermission).not.toBeInTheDocument();
  await expect.element(pendingDecision).not.toBeInTheDocument();
  await act(async () => {
    nextPermissions.resolve({
      requestId: "fresh-permissions",
      result: {
        status: "ok",
        snapshot: {
          ...scope,
          snapshotEpoch: ack.snapshotEpoch,
          revision: ack.revision,
          nextCursor: null,
          topics: [],
        },
      },
    });
    nextDecisions.resolve({
      requestId: "fresh-decisions",
      error: null,
      nextCursor: null,
      items: [{ ...decision, evidence: [] }],
    });
  });
  await expect.element(pendingDecision).toBeVisible();
  await expect.element(pendingPermission).not.toBeInTheDocument();
  await act(async () => pendingDecision.click());
  expect(revealMainAgent).toHaveBeenCalledExactlyOnceWith(autopilotAgent);
  const store = useTopicStreamViewStore.getState();
  const agentKey = buildTopicAgentKey(autopilotHost, autopilotAgent);
  const target = store.pendingScrollTopicByAgentKey[agentKey];
  expect(target).toMatchObject({
    workspaceId: autopilotWorkspace,
    topicKey: "task:release",
    attention: { kind: "durable_item", requestId: decision.requestId },
  });
  if (target) store.acknowledgeScrollToTopic(agentKey, target.requestId);
  await expect.element(list).not.toBeInTheDocument();
  queryClient.clear();
});

const noPendingInFrench = "À traiter : 0";
it.each([
  { count: 0, pending: false, error: null, text: noPendingInFrench },
  {
    count: 0,
    pending: false,
    error: "Unavailable",
    text: "Impossible de charger les demandes en attente.",
  },
  {
    count: 0,
    pending: true,
    error: "Unavailable",
    text: "1+ à traiter (liste chargée partiellement)",
  },
  {
    count: 32,
    pending: false,
    error: null,
    text: "Les résultats d’autorisation peuvent être incomplets.",
  },
])("uses the French authorization list status $text", async ({ count, pending, error, text }) => {
  const queryClient = new QueryClient();
  const { client } = setupAutopilotHost();
  const scope = { workspaceId: autopilotWorkspace, mainAgentId: autopilotAgent };
  const ack = {
    ...scope,
    status: "ok",
    subscriptionId: "localized-list",
    snapshotEpoch: "epoch",
    revision: 1,
    active: true,
    access: "write",
  } as const;
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
    subscriptionId: ack.subscriptionId,
    ready: Promise.resolve(ack),
    subscribe(observer) {
      observer.snapshot(ack);
      return noop;
    },
    release: async () => {},
  });
  vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
    requestId: "localized-permissions",
    result: {
      status: "ok",
      snapshot: {
        ...scope,
        snapshotEpoch: ack.snapshotEpoch,
        revision: ack.revision,
        nextCursor: null,
        unlocatedPermissions: pending
          ? [
              {
                targetServerId: autopilotHost,
                targetAgentId: "permission-owner",
                sourceRequestId: "waiting-request",
              },
            ]
          : [],
        topics: [
          {
            scope: { ...scope, topicKey: "task:localized-list" },
            revision: ack.revision,
            delegations: [],
            inputs: [],
            permissions: Array.from({ length: count }, (_, index) => ({
              delegationId: "delegate",
              turn: {
                targetServerId: autopilotHost,
                targetAgentId: autopilotAgent,
                turnId: "turn",
                sessionGeneration: "generation",
              },
              sourceRequestId: `request-${index}`,
              revision: ack.revision,
              requestedAt: "2026-11-27T00:00:00.000Z",
              visibility: "status_only" as const,
              state: "resolved" as const,
            })),
            milestones: [],
            reportCoverage: { revision: ack.revision, required: 0, received: 0, reports: [] },
            acceptance: { state: "not_requested" },
          },
        ],
      },
    },
  });
  vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "localized-decisions",
    error,
    nextCursor: null,
    items: [],
  });
  const initialLanguage = i18n.language;
  try {
    await i18n.changeLanguage("fr");
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <KeyboardActionDispatcherProvider>
              <WorkspaceAutopilotAuthorization
                {...scope}
                serverId={autopilotHost}
                navigationFocus={autopilotNavigationFocus}
                close={noop}
                revealMainAgent={cannotRevealMainAgent}
              />
            </KeyboardActionDispatcherProvider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
    const list = page.getByTestId("workspace-autopilot-authorization");
    await expect.element(list.getByText(text, { exact: true })).toBeVisible();
    expect(list.getByText(noPendingInFrench, { exact: true }).elements()).toHaveLength(
      Number(text === noPendingInFrench),
    );
  } finally {
    await act(async () => {
      root.render(null);
      await i18n.changeLanguage(initialLanguage);
    });
    queryClient.clear();
  }
});

it("keeps exactly one Explorer toggle in its wide system bar", async () => {
  const onToggle = vi.fn();
  const queryClient = new QueryClient();
  function Harness() {
    const explorer = useWorkspaceExplorerControls({
      hasWorkspace: true,
      compact: false,
      focusMode: false,
      expanded: false,
      onToggle,
    });
    return (
      <CompactWorkspaceHeader
        isRouteFocused
        isCompact={false}
        serverId="test"
        isLoading={false}
        title="Topic"
        subtitle="Project"
        isSubtitleDistinct
        explorerAction={explorer.compactAction}
        inDesktopTitlebar={false}
        tabSwitcher={null}
        headerVariant="compact"
      >
        <button type="button">Workspace menu</button>
      </CompactWorkspaceHeader>
    );
  }
  const renderHeader = (bar: boolean) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <WindowLayoutContext.Provider value={bar ? trailingBar : null}>
              <WindowLayoutActionsHost />
              <Harness />
            </WindowLayoutContext.Provider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
  const bar = page.getByTestId("workspace-vertical-actions");
  const explorer = page.getByTestId("workspace-explorer-toggle");
  await renderHeader(true);
  await expect.element(bar.getByTestId("workspace-explorer-toggle")).toBeVisible();
  expect(document.querySelectorAll('[data-testid="workspace-explorer-toggle"]')).toHaveLength(1);
  await act(async () => explorer.click());
  expect(onToggle).toHaveBeenCalledOnce();
  await renderHeader(false);
  await expect.element(explorer).toBeVisible();
  await expect.element(bar).not.toBeInTheDocument();
});

it("switches tabs from the standard compact header at 390 px", async () => {
  await page.viewport(390, 760);
  ensurePanelsRegistered();
  const queryClient = new QueryClient();
  const tabs: WorkspaceTabDescriptor[] = [
    { tabId: "draft", key: "draft", kind: "draft", target: { kind: "draft", draftId: "one" } },
    { tabId: "graph", key: "graph", kind: "git_graph", target: { kind: "git_graph" } },
  ];
  const onSelect = vi.fn();
  const switcher = React.createElement(MobileWorkspaceTabSwitcher, {
    tabs,
    activeTabKey: "draft",
    normalizedServerId: "test",
    normalizedWorkspaceId: "workspace",
    onSelectSwitcherTab: onSelect,
    createTerminalDisabled: false,
    onCreateDraftTab: noop,
    onCreateTerminal: noop,
    onCopyResumeCommand: noop,
    onCopyAgentId: noop,
    onCopyTerminalId: noop,
    onCopyFilePath: noop,
    onReloadAgent: noop,
    onRenameTab: noop,
    onCloseTab: noop,
    onCloseTabsAbove: noop,
    onCloseTabsBelow: noop,
    onCloseOtherTabs: noop,
  });
  const tree = (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <PortalProvider>
          <CompactWorkspaceHeader
            isRouteFocused
            isCompact
            serverId="test"
            isLoading={false}
            title="Workspace"
            subtitle="Project"
            isSubtitleDistinct
            explorerAction={null}
            inDesktopTitlebar={false}
            tabSwitcher={switcher}
            headerVariant="compact"
          >
            {null}
          </CompactWorkspaceHeader>
        </PortalProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
  await act(async () => root.render(tree));
  const trigger = page.getByTestId("workspace-tab-switcher-trigger");
  await expect.element(trigger).toHaveTextContent("2");
  await act(async () => trigger.click());
  await act(async () => page.getByText(i18n.t("gitWorkbench.graphTitle"), { exact: true }).click());
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("graph");
});

it("offers conversation, terminal, Files, and commit graph in the main pane launcher", async () => {
  ensurePanelsRegistered();
  const queryClient = new QueryClient();
  const launch = vi.fn();
  function LauncherHarness() {
    const launcher = React.useMemo<NewTabLauncher>(
      () => ({ ...noLauncher, showGitGraph: true, terminalDisabled: false, launch }),
      [],
    );
    return (
      <NewTabLauncherProvider value={launcher}>
        <DropdownMenu>
          <DropdownMenuTrigger testID="launcher-trigger">+</DropdownMenuTrigger>
          <WorkspaceNewTabMenuContent
            serverId="test"
            purpose="primary"
            host="main"
            panePanelKinds={emptyList}
            paneId="main"
          />
        </DropdownMenu>
      </NewTabLauncherProvider>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <LauncherHarness />
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  const trigger = page.getByTestId("launcher-trigger");
  await act(async () => trigger.click());
  for (const id of ["agent", "terminal", "files", "git-graph"]) {
    await expect.element(page.getByTestId(`workspace-new-tab-menu-${id}`)).toBeVisible();
  }
  await act(async () => page.getByTestId("workspace-new-tab-menu-git-graph").click());
  expect(launch).toHaveBeenCalledExactlyOnceWith(
    { kind: "target", target: { kind: "git_graph" } },
    { kind: "open", paneId: "main" },
  );
});

const autopilotStatus = <WorkspaceAutopilotStatus />;
const desktopHeaderActionsStyle = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const desktopHeaderLeft = (
  <>
    <SidebarMenuToggle />
    <WorkspaceHeaderTitleBar
      isLoading={false}
      title={title}
      subtitle=""
      isSubtitleDistinct={false}
      normalizedServerId={autopilotHost}
    />
  </>
);
function FullDesktopChromeActions() {
  const explorer = useWorkspaceExplorerControls({
    hasWorkspace: true,
    compact: false,
    focusMode: false,
    expanded: false,
    onToggle: noop,
  });
  return (
    <View style={desktopHeaderActionsStyle}>
      {autopilotStatus}
      <WorkspaceHeaderBlockers {...autopilotSelection} active />
      <WorkspaceHeaderMenuDesktop {...menuActions} />
      {explorer.headerAction}
    </View>
  );
}
const desktopHeaderRight = <FullDesktopChromeActions />;
const renderAutopilotHeader = () => (
  <ScreenHeader
    testID="autopilot-screen-header"
    rowHeight={36}
    left={desktopHeaderLeft}
    right={desktopHeaderRight}
  />
);

it("budgets each split rail and keeps one pause control through maximize and focus recovery", async () => {
  await page.viewport(1000, 760);
  ensurePanelsRegistered();
  const { client } = setupAutopilotHost();
  const sessions = useSessionStore.getState().sessions;
  useSessionStore.getState().initializeSession(autopilotHost, client, 1);
  seedPermissionAgents([autopilotAgent]);
  const queryClient = new QueryClient();
  const workspaceKey = "test:split-maximize";
  useWorkspaceLayoutStore.getState().resizeSplit(workspaceKey, "split", [0.35, 0.65]);
  function Harness() {
    const [focus, setFocus] = React.useState("left");
    const [focusMode, setFocusMode] = React.useState(false);
    const [hideRight, setHideRight] = React.useState(false);
    const focusLeft = React.useCallback(() => setFocus("left"), []);
    const layout = React.useMemo(
      (): NonNullable<React.ComponentProps<typeof SplitContainer>["layout"]> => ({
        focusedPaneId: focus,
        root: {
          kind: "group",
          group: {
            id: "split",
            direction: "horizontal",
            sizes: [0.35, 0.65],
            children: ["left", "right"].map((id) => ({
              kind: "pane",
              pane: { id, tabIds: [], focusedTabId: null, hidden: id === "right" && hideRight },
            })),
          },
        },
      }),
      [focus, hideRight],
    );
    const focusMissing = React.useCallback(() => {
      setFocusMode(true);
      setFocus("missing");
    }, []);
    const focusHidden = React.useCallback(() => {
      setHideRight(true);
      setFocus("right");
    }, []);
    const revealRight = React.useCallback(() => setHideRight(false), []);
    return (
      <div style={splitStyle}>
        <button type="button" onClick={focusLeft}>
          Focus left pane
        </button>
        <button type="button" onClick={focusMissing}>
          Focus missing pane
        </button>
        <button type="button" onClick={focusHidden}>
          Focus hidden pane
        </button>
        <button type="button" onClick={revealRight}>
          Reveal right pane
        </button>
        <SplitContainer
          focusModeEnabled={focusMode}
          topicViewMainAgentId={autopilotAgent}
          renderMainHeader={renderAutopilotHeader}
          focusModeHeaderActions={autopilotStatus}
          layout={layout}
          workspaceKey={workspaceKey}
          normalizedServerId={autopilotHost}
          normalizedWorkspaceId="split-maximize"
          isWorkspaceFocused
          uiTabs={emptyList}
          hoveredCloseTabKey={null}
          setHoveredCloseTabKey={noop}
          closingTabIds={closingTabIds}
          onNavigateTab={noop}
          onCloseTab={noop}
          onCopyResumeCommand={noop}
          onCopyAgentId={noop}
          onCopyTerminalId={noop}
          onCopyFilePath={noop}
          onReloadAgent={noop}
          onRenameTab={noop}
          onCloseTabsToLeft={noop}
          onCloseTabsToRight={noop}
          onCloseOtherTabs={noop}
          onCreateNewTab={noop}
          buildPaneContentModel={noPaneContent}
          onFocusPane={setFocus}
          onSplitPane={noop}
          onSplitPaneEmpty={noop}
          onResizeSplit={noop}
          onMoveTabToPane={noop}
          onSelectTabInPane={noop}
          onExitFocusMode={noop}
          onReorderTabsInPane={noop}
          renderCompactHeader={renderNoHeader}
        />
      </div>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <KeyboardActionDispatcherProvider>
          <NewTabLauncherProvider value={noLauncher}>
            <AutopilotScope>
              <Harness />
            </AutopilotScope>
          </NewTabLauncherProvider>
        </KeyboardActionDispatcherProvider>
      </QueryClientProvider>,
    ),
  );
  const left = page.getByTestId("workspace-pane-left");
  const right = page.getByTestId("workspace-pane-right");
  const maximize = right.getByTestId("workspace-maximize-pane");
  const restore = right.getByTestId("workspace-restore-pane");
  await expect.element(left.getByTestId("workspace-tabs-row")).toBeVisible();
  await expect.element(right.getByTestId("workspace-tabs-row")).toBeVisible();
  const screenHeader = page.getByTestId("autopilot-screen-header");
  const tabRow = left.getByTestId("workspace-tabs-row");
  const desktopBadge = screenHeader.getByTestId("workspace-blocker-trigger-header");
  const headerHeight = () =>
    tabRow.element().getBoundingClientRect().bottom -
    screenHeader.element().getBoundingClientRect().top;
  try {
    await act(async () => updateHeaderPermission(true));
    await expect.element(desktopBadge).toBeVisible();
    const rect = desktopBadge.element().getBoundingClientRect();
    const firstRow = screenHeader.element().getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(firstRow.top);
    expect(rect.bottom).toBeLessThanOrEqual(firstRow.bottom);
    expect(headerHeight()).toBeLessThanOrEqual(72);
  } finally {
    await act(async () => useSessionStore.setState({ sessions }));
  }
  const budget = (pane: typeof left) =>
    pane.getByTestId("workspace-tab-topic-view-slot").element().getBoundingClientRect().width;
  await expect.poll(() => budget(left)).toBe(88);
  await expect.poll(() => budget(right)).toBeGreaterThan(130);
  expect(left.element().getBoundingClientRect().width).toBeLessThan(500);
  expect(right.element().getBoundingClientRect().width).toBeGreaterThan(500);
  await act(async () => maximize.click());
  await expect.element(left).not.toBeVisible();
  await act(async () => restore.click());
  await expect.element(left).toBeVisible();
  await act(async () => maximize.click());
  await expect.element(left).not.toBeVisible();
  await act(async () => page.getByRole("button", { name: "Focus left pane" }).click());
  await expect.element(left).toBeVisible();
  await expect.element(maximize).toBeVisible();
  await expect.element(restore).not.toBeInTheDocument();
  const pause = page.getByRole("button", { name: pauseLabel(), exact: true });
  const workspaceHeader = page.getByTestId("autopilot-screen-header");
  await expect.element(pause).toBeVisible();
  await act(async () => page.getByRole("button", { name: "Focus missing pane" }).click());
  await expect
    .element(workspaceHeader.getByRole("button", { name: pauseLabel(), exact: true }))
    .toBeVisible();
  expect(pause.all()).toHaveLength(1);
  await act(async () => page.getByRole("button", { name: "Focus hidden pane" }).click());
  await expect
    .element(workspaceHeader.getByRole("button", { name: pauseLabel(), exact: true }))
    .toBeVisible();
  expect(pause.all()).toHaveLength(1);
  await act(async () => page.getByRole("button", { name: "Reveal right pane" }).click());
  await expect.element(workspaceHeader).not.toBeInTheDocument();
  await expect
    .element(
      right
        .getByTestId("workspace-tabs-row")
        .getByRole("button", { name: pauseLabel(), exact: true }),
    )
    .toBeVisible();
  expect(pause.all()).toHaveLength(1);
});

it("updates compact header actions on panel changes without rendering the workspace owner", async () => {
  let ownerRenders = 0;
  function WorkspaceOwner({ focused = true, compact = true }) {
    ownerRenders++;
    return (
      <CompactWorkspaceHeader
        isRouteFocused={focused}
        isCompact={compact}
        serverId="test"
        isLoading={false}
        title="Workspace"
        subtitle="Project"
        isSubtitleDistinct
        explorerAction={null}
        inDesktopTitlebar={false}
        tabSwitcher={null}
        headerVariant="full"
      >
        <button type="button">Workspace menu</button>
      </CompactWorkspaceHeader>
    );
  }
  async function renderWorkspace(focused = true, compact = true) {
    await act(async () =>
      root.render(
        <PortalProvider>
          <WindowLayoutContext.Provider value={geometry}>
            <WindowLayoutActionsHost />
            <WorkspaceOwner focused={focused} compact={compact} />
          </WindowLayoutContext.Provider>
        </PortalProvider>,
      ),
    );
  }
  async function showPanel(target: "agent" | "agent-list" | "file-explorer") {
    await act(async () =>
      usePanelStore.setState((state) => ({
        mobilePanel: { ...state.mobilePanel, target, revision: state.mobilePanel.revision + 1 },
      })),
    );
  }
  const menu = page.getByRole("button", {
    name: "Workspace menu",
    exact: true,
    includeHidden: true,
  });
  await showPanel("agent");
  await renderWorkspace();
  await expect.element(menu).toBeVisible();
  const rendersBeforePanelChanges = ownerRenders;
  await showPanel("agent-list");
  await expect.element(menu).not.toBeVisible();
  await showPanel("agent");
  await expect.element(menu).toBeVisible();
  await showPanel("file-explorer");
  await expect.element(menu).not.toBeVisible();
  expect(ownerRenders).toBe(rendersBeforePanelChanges);
  await renderWorkspace(true, false);
  await expect.element(menu).toBeVisible();
  await renderWorkspace(false, false);
  await expect.element(menu).not.toBeVisible();
});

function createConflictClient(cwd: string, linked: CheckoutGitRepo) {
  const primary: CheckoutGitRepo = {
    ...linked,
    repoId: "primary",
    repoRoot: cwd,
    displayName: "Primary",
    operationState: "idle",
  };
  return {
    checkoutGitReposDiscover: vi.fn<DaemonClient["checkoutGitReposDiscover"]>(
      async ({ includeWorktrees }) => ({
        requestId: "repos",
        cwd,
        error: null,
        mode: includeWorktrees ? "multi" : "single",
        repos: includeWorktrees ? [primary, { ...linked }] : [primary],
      }),
    ),
  };
}

it("finds a newly paused linked worktree while the compact header stays open", async () => {
  const serverId = "compact-conflict-host";
  const cwd = "/work";
  const repo: CheckoutGitRepo = {
    repoId: "linked",
    repoRoot: "/work/linked",
    displayName: "Linked worktree",
    headSha: "abc123",
    currentBranch: "feature",
    operationState: "idle",
  };
  const client = createConflictClient(cwd, repo);
  const intentStore = createGitGraphNavigationIntentStore();
  const onOpenGitGraph = (repoRoot: string) =>
    intentStore.submitConflictIntent({ tabId: "git-graph", repoRoot });
  const queryClient = new QueryClient();
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

  function setCapabilities(checkoutGitRebaseV1: boolean) {
    useSessionStore.getState().updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        checkoutGitGraphV1: true,
        checkoutGitMultiRepoV1: true,
        checkoutGitStagingV1: true,
        checkoutGitRebaseV1,
      },
    });
  }

  async function renderHeader({
    isCompact = true,
    isConnected = true,
    isRouteFocused = true,
  } = {}) {
    const compactConflictAction = React.createElement(CompactWorkspaceRebaseConflictAction, {
      serverId,
      client,
      isConnected,
      isRouteFocused,
      workspaceDirectory: cwd,
      onOpenGitGraph,
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <WindowLayoutContext.Provider value={geometry}>
              <WindowLayoutActionsHost />
              <CompactWorkspaceHeader
                isRouteFocused={isRouteFocused}
                isCompact={isCompact}
                serverId={serverId}
                isLoading={false}
                title="Workspace"
                subtitle="Project"
                isSubtitleDistinct
                explorerAction={null}
                inDesktopTitlebar={false}
                tabSwitcher={null}
                headerVariant="full"
                compactConflictAction={compactConflictAction}
              >
                {null}
              </CompactWorkspaceHeader>
            </WindowLayoutContext.Provider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
  }

  async function expectNoRefresh() {
    const count = client.checkoutGitReposDiscover.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(client.checkoutGitReposDiscover).toHaveBeenCalledTimes(count);
  }

  useSessionStore.getState().initializeSession(serverId, null, 0);
  setCapabilities(false);
  try {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      usePanelStore.getState().showMobileAgent();
    });
    await renderHeader();
    const conflict = page.getByTestId("workspace-header-rebase-conflict");
    await expectNoRefresh();
    expect(client.checkoutGitReposDiscover).not.toHaveBeenCalled();
    await act(async () => setCapabilities(true));
    expect(client.checkoutGitReposDiscover).toHaveBeenCalledExactlyOnceWith({
      cwd,
      maxDepth: 2,
      includeWorktrees: true,
    });
    await expect.element(conflict).not.toBeInTheDocument();

    repo.operationState = "rebase_paused";
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await expect.element(conflict).toBeVisible();
    await act(async () => conflict.click());
    expect(intentStore.getIntent()).toMatchObject({
      tabId: "git-graph",
      repoRoot: repo.repoRoot,
      surface: "conflicts",
    });

    await act(async () => {
      hasFocus.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
    });
    await expectNoRefresh();

    repo.operationState = "idle";
    await act(async () => {
      hasFocus.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    await expect.element(conflict).not.toBeInTheDocument();

    await act(async () => usePanelStore.getState().showMobileFileExplorer());
    await expectNoRefresh();
    await renderHeader({ isRouteFocused: false });
    await act(async () => usePanelStore.getState().showMobileAgent());
    await expectNoRefresh();
    await renderHeader({ isConnected: false });
    await expectNoRefresh();
    await renderHeader({ isCompact: false });
    await expectNoRefresh();
  } finally {
    await act(async () => root.render(null));
    queryClient.clear();
    useSessionStore.getState().clearSession(serverId);
    vi.useRealTimers();
    hasFocus.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

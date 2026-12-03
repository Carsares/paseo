import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CheckoutGitRepo, WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { CompactWorkspaceRebaseConflictAction } from "@/screens/workspace/topic-header/compact-rebase-conflict-action";
import { createGitGraphNavigationIntentStore } from "@/screens/workspace/topic-header/git-graph-intent";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { WindowLayoutContext } from "@/window-layout/context";
import { WindowLayoutActionsHost } from "@/window-layout";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { usePanelStore } from "@/stores/panel-store";
import type { WorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store/navigation";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { CompactWorkspaceHeader, MobileWorkspaceTabSwitcher } from ".";
import { i18n } from "@/i18n/i18next";
import type { WindowLayout } from "@/window-layout";
import { SplitContainer } from "@/components/split-container";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { useWorkspaceExplorerControls } from "../workspace-explorer-toggle";
import { ToastProvider } from "@/contexts/toast-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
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

it.each(["desktop", "mobile"] as const)(
  "opens System authorizations from the %s workspace menu without yellow-dot blocker badges",
  async (surface) => {
    const { client } = setupAutopilotHost();
    const sessions = useSessionStore.getState().sessions;
    const authorization: WorkspaceDurableItem = {
      workspaceId: autopilotWorkspace,
      requestId: "auth-release",
      sourceAgentId: autopilotAgent,
      sourceTurnId: "turn",
      title: "Exact release authorization",
      kind: "authorization",
      status: "pending",
      createdAt: "2026-11-27T00:00:00.000Z",
      evidence: [],
      revision: 0,
    };
    const retiredDecision: WorkspaceDurableItem = {
      ...authorization,
      requestId: "retired-decision",
      title: "Retired business decision",
      kind: "decision",
    };
    const decided: WorkspaceDurableItem = {
      ...authorization,
      status: "decided",
      decision: "approve",
      decidedAt: "2026-11-27T00:01:00.000Z",
      revision: 1,
    };
    const list = vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
      requestId: "list",
      error: null,
      nextCursor: null,
      items: [retiredDecision, authorization],
    });
    const decide = vi.spyOn(client, "decideWorkspaceDurableItem").mockImplementation(async () => {
      list.mockResolvedValue({
        requestId: "list",
        error: null,
        nextCursor: null,
        items: [retiredDecision, decided],
      });
      return {
        requestId: "decide",
        workspaceId: autopilotWorkspace,
        durableItemRequestId: authorization.requestId,
        item: decided,
        error: null,
      };
    });
    await page.viewport(surface === "mobile" ? 390 : 1000, 760);

    function Harness() {
      const [open, setOpen] = React.useState(false);
      const handleOpenAuthorizations = React.useCallback(() => setOpen(true), []);
      const handleClose = React.useCallback(() => setOpen(false), []);
      const revealMainAgent = React.useCallback(() => true, []);
      return (
        <>
          {surface === "desktop" ? (
            <WorkspaceHeaderMenuDesktop
              {...menuActions}
              onOpenAuthorizations={handleOpenAuthorizations}
            />
          ) : (
            <WorkspaceHeaderMenuMobile
              {...menuActions}
              onOpenAuthorizations={handleOpenAuthorizations}
              normalizedServerId={autopilotHost}
              normalizedWorkspaceId={autopilotWorkspace}
              scripts={menuScripts}
              showCreateBrowserTab={false}
              createTerminalDisabled={false}
              onCreateTerminalWithProfile={noop}
              onCreateBrowser={noop}
            />
          )}
          {open ? (
            <WorkspaceAutopilotAuthorization
              serverId={autopilotHost}
              workspaceId={autopilotWorkspace}
              mainAgentId={null}
              navigationFocus={autopilotNavigationFocus}
              close={handleClose}
              revealMainAgent={revealMainAgent}
            />
          ) : null}
        </>
      );
    }

    try {
      const store = useSessionStore.getState();
      store.initializeSession(autopilotHost, client, 1);
      store.updateSessionServerInfo(autopilotHost, {
        serverId: autopilotHost,
        hostname: null,
        version: null,
        features: { workspaceDurableItemsV1: true },
      });
      seedPermissionAgents([autopilotAgent]);
      updateHeaderPermission(true);
      const queryClient = new QueryClient();
      await act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <KeyboardActionDispatcherProvider>
                <PortalProvider>
                  <Harness />
                </PortalProvider>
              </KeyboardActionDispatcherProvider>
            </ToastProvider>
          </QueryClientProvider>,
        ),
      );
      await expect
        .element(page.getByTestId("workspace-header-menu-blockers"))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByTestId("workspace-blocker-trigger-header"))
        .not.toBeInTheDocument();

      await act(async () => page.getByTestId("workspace-header-menu-trigger").click());
      const menu = page.getByTestId("workspace-header-menu");
      const entry = menu.getByTestId("workspace-header-authorizations");
      await expect
        .element(entry)
        .toHaveTextContent(i18n.t("workspaceBlockers.systemAuthorizations"));
      await expect.element(menu.getByText(/Waiting for you/)).not.toBeInTheDocument();

      await act(async () => entry.click());
      const listPanel = page.getByTestId("workspace-autopilot-authorization");
      const authItem = listPanel.getByRole("button", { name: authorization.title });
      await expect.element(authItem).toBeVisible();
      await expect.element(page.getByText(retiredDecision.title)).not.toBeInTheDocument();

      await act(async () => authItem.click());
      const card = page.getByTestId("durable-item-card");
      await expect.element(card.getByText(authorization.title)).toBeVisible();

      const approve = card.getByRole("button", {
        name: i18n.t("topicWorkbench.durableItems.action.approve"),
      });
      await expect.element(approve).toBeEnabled();
      await act(async () => approve.click());
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        workspaceId: autopilotWorkspace,
        durableItemRequestId: authorization.requestId,
        expectedRevision: 0,
        decision: "approve",
      });
    } finally {
      await act(async () => {
        root.render(null);
        useSessionStore.setState({ sessions });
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
        await expect.element(count).not.toBeInTheDocument();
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
      .element(
        list.getByText(i18n.t("topicWorkbench.durableItems.kind.authorization"), { exact: true }),
      )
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
  await expect.element(list.getByTestId("durable-item-card")).toBeVisible();
  await expect
    .element(list.getByTestId("durable-item-card").getByText(decision.title))
    .toBeVisible();
  const store = useTopicStreamViewStore.getState();
  const agentKey = buildTopicAgentKey(autopilotHost, autopilotAgent);
  expect(store.pendingScrollTopicByAgentKey[agentKey]).toBeUndefined();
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
    await expect.element(desktopBadge).not.toBeInTheDocument();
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

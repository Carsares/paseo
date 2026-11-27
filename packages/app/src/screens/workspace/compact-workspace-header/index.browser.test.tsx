import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CheckoutGitRepo } from "@getpaseo/protocol/messages";
import { CompactWorkspaceRebaseConflictAction } from "@/screens/workspace/topic-header/compact-rebase-conflict-action";
import { createGitGraphNavigationIntentStore } from "@/screens/workspace/topic-header/git-graph-intent";
import { useSessionStore } from "@/stores/session-store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { WindowLayoutContext } from "@/window-layout/context";
import { WindowLayoutActionsHost } from "@/window-layout";
import { usePanelStore } from "@/stores/panel-store";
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
const noLauncher: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
  launch: noop,
};
const emptyList: never[] = [];
const closingTabIds = new Set<string>();
const splitStyle = { width: 780, height: 450, display: "flex" };
const noPaneContent = () => {
  throw new Error("No tabs in this split");
};
const renderNoHeader = () => null;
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

it("restores the split when focus leaves a maximized pane", async () => {
  ensurePanelsRegistered();
  const queryClient = new QueryClient();
  function Harness() {
    const [focus, setFocus] = React.useState("left");
    const focusLeft = React.useCallback(() => setFocus("left"), []);
    const layout = React.useMemo(
      (): NonNullable<React.ComponentProps<typeof SplitContainer>["layout"]> => ({
        focusedPaneId: focus,
        root: {
          kind: "group",
          group: {
            id: "split",
            direction: "horizontal",
            sizes: [0.5, 0.5],
            children: ["left", "right"].map((id) => ({
              kind: "pane",
              pane: { id, tabIds: [], focusedTabId: null },
            })),
          },
        },
      }),
      [focus],
    );
    return (
      <div style={splitStyle}>
        <button type="button" onClick={focusLeft}>
          Focus left pane
        </button>
        <SplitContainer
          layout={layout}
          workspaceKey="test:split-maximize"
          normalizedServerId="test"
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
            <Harness />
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
  expect(left.element().getBoundingClientRect().width).toBeLessThan(500);
  expect(right.element().getBoundingClientRect().width).toBeLessThan(500);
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

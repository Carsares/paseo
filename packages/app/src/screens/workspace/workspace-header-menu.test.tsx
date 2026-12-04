/**
 * @vitest-environment jsdom
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { act, fireEvent } from "@testing-library/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "@/agent-stream/subagent-reports/store";
import {
  WorkspaceHeaderMenuDesktop,
  WorkspaceHeaderMenuMobile,
  type WorkspaceHeaderMenuMobileProps,
} from "@/screens/workspace/workspace-header-menu";
import type { MenuPageDefinition } from "@/components/ui/menu";

void i18n;

interface MockMenuState {
  open: boolean;
  path: string[];
  setOpen: (open: boolean) => void;
  openSub: (sub: { id: string; depth: number }) => void;
  goBack: () => boolean;
}

const MockMenuContext = createContext<MockMenuState | null>(null);
const MockDepthContext = createContext(0);

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({ config: null }),
}));

vi.mock("@/hooks/use-active-workspace-archive", () => ({
  useActiveWorkspaceArchive: () => ({ canArchive: false, archive: vi.fn() }),
}));

vi.mock("@/plugins", () => ({
  usePluginWorkspaceMenu: () => ({ pages: [], rows: [] }),
}));

vi.mock("@/screens/workspace/scripts", () => ({
  useWorkspaceScriptsMenuPages: () => ({ trigger: null, pages: [], needsAttention: false }),
}));

vi.mock("@/panels/main-control-autopilot", () => ({
  WorkspaceAutopilotDefaultMenuItem: () => null,
}));

vi.mock("@/agent-stream/topic-card/topic-control-surface", () => ({
  TopicControlSurface: ({ children, close }: { children: ReactNode; close: () => void }) => (
    <div role="dialog">
      {children}
      <button type="button" onClick={close}>
        Close todos
      </button>
    </div>
  ),
}));

vi.mock("@/todos/workspace-todos-view", () => ({
  WorkspaceTodosView: ({
    workspaceId,
    mainAgentId,
  }: {
    workspaceId: string;
    mainAgentId?: string;
  }) => (
    <span>
      {workspaceId}/{mainAgentId}
    </span>
  ),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => {
    const [open, setOpenState] = useState(false);
    const [path, setPath] = useState<string[]>([]);
    const value = useMemo<MockMenuState>(
      () => ({
        open,
        path,
        setOpen: (next) => {
          setOpenState(next);
          if (!next) setPath([]);
        },
        openSub: ({ id, depth }) => setPath((current) => [...current.slice(0, depth), id]),
        goBack: () => {
          if (path.length === 0) return false;
          setPath((current) => current.slice(0, -1));
          return true;
        },
      }),
      [open, path],
    );
    return <MockMenuContext.Provider value={value}>{children}</MockMenuContext.Provider>;
  },
  DropdownMenuTrigger: ({ children, testID }: { children: ReactNode; testID?: string }) => {
    const menu = useContext(MockMenuContext)!;
    const handleClick = useCallback(() => menu.setOpen(!menu.open), [menu]);
    return (
      <button type="button" data-testid={testID} onClick={handleClick}>
        {children}
      </button>
    );
  },
  DropdownMenuContent: ({
    children,
    pages = [],
    testID,
  }: {
    children: ReactNode;
    pages?: readonly MenuPageDefinition[];
    testID?: string;
  }) => {
    const menu = useContext(MockMenuContext)!;
    if (!menu.open) return null;
    const currentId = menu.path[menu.path.length - 1];
    const activePage = currentId ? pages.find((page) => page.id === currentId) : null;
    return (
      <div data-testid={testID}>
        {activePage && !activePage.fill ? (
          <MockDepthContext.Provider value={menu.path.length}>
            <div data-testid="mock-menu-sheet-title">{activePage.title}</div>
            {activePage.content}
          </MockDepthContext.Provider>
        ) : (
          <MockDepthContext.Provider value={0}>{children}</MockDepthContext.Provider>
        )}
      </div>
    );
  },
  DropdownMenuSubTrigger: ({
    id,
    children,
    testID,
  }: {
    id: string;
    children: ReactNode;
    testID?: string;
  }) => {
    const menu = useContext(MockMenuContext)!;
    const depth = useContext(MockDepthContext);
    const handleClick = useCallback(() => menu.openSub({ id, depth }), [depth, id, menu]);
    return (
      <button type="button" data-testid={testID} onClick={handleClick}>
        {children}
      </button>
    );
  },
  DropdownMenuItem: ({
    children,
    disabled,
    selected,
    onSelect,
    testID,
  }: {
    children: ReactNode;
    disabled?: boolean;
    selected?: boolean;
    onSelect?: () => void;
    testID?: string;
  }) => {
    const menu = useContext(MockMenuContext)!;
    const handleClick = useCallback(() => {
      if (disabled) return;
      menu.setOpen(false);
      onSelect?.();
    }, [disabled, menu, onSelect]);
    return (
      <button
        type="button"
        data-testid={testID}
        aria-checked={selected}
        disabled={disabled}
        onClick={handleClick}
      >
        {children}
      </button>
    );
  },
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <div role="separator" />,
}));

const noop = () => {};
const todos = {
  serverId: "server-1",
  workspaceId: "workspace-1",
  mainAgentId: "main-1",
  onRevealMainAgent: noop,
};
const emptyScripts: WorkspaceHeaderMenuMobileProps["scripts"] = {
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

const REPORT_DIRECTORY_SCOPE = {
  serverId: "server-1",
  workspaceId: "workspace-1",
  mainAgentId: "main-1",
};

describe("WorkspaceHeaderMenuMobile", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function renderMenu(props: Partial<WorkspaceHeaderMenuMobileProps>) {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <WorkspaceHeaderMenuMobile
            currentBranchName={null}
            showWorkspaceSetup={false}
            importAgentDisabled
            copyPathDisabled
            onOpenImportSheet={noop}
            onCopyWorkspacePath={noop}
            onCopyBranchName={noop}
            onOpenSetupTab={noop}
            normalizedServerId="server-1"
            normalizedWorkspaceId="workspace-1"
            scripts={emptyScripts}
            showCreateBrowserTab={false}
            createTerminalDisabled={false}
            onCreateTerminalWithProfile={noop}
            onCreateBrowser={noop}
            {...props}
          />
        </QueryClientProvider>,
      );
    });
  }

  function clickTestId(testId: string) {
    const element = document.querySelector(`[data-testid="${testId}"]`);
    expect(element, `Expected element with data-testid="${testId}"`).not.toBeNull();
    act(() => {
      fireEvent.click(element as HTMLElement);
    });
  }

  it("toggles the global user message alignment through the compact menu", () => {
    renderMenu({});
    clickTestId("workspace-header-menu-trigger");
    const testId = "workspace-header-user-message-alignment";
    const action = () => container.querySelector(`[data-testid="${testId}"]`);
    expect(action()?.textContent).toBe("Align my messages left");
    clickTestId(testId);
    expect(queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
      userMessageAlignment: "left",
    });
    clickTestId("workspace-header-menu-trigger");
    expect(action()?.textContent).toBe("Align my messages right");
  });

  it.each(["desktop", "mobile"])("opens and closes workspace todos from the %s menu", (surface) => {
    if (surface === "mobile") renderMenu({ todos });
    else
      act(() =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <WorkspaceHeaderMenuDesktop
              currentBranchName={null}
              showWorkspaceSetup={false}
              importAgentDisabled
              copyPathDisabled
              onOpenImportSheet={noop}
              onCopyWorkspacePath={noop}
              onCopyBranchName={noop}
              onOpenSetupTab={noop}
              todos={todos}
            />
          </QueryClientProvider>,
        ),
      );
    clickTestId("workspace-header-menu-trigger");
    clickTestId("workspace-header-todos");
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("workspace-1/main-1");
    act(() => fireEvent.click(container.querySelector('[role="dialog"] button')!));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("exposes session reports menu entry in both desktop and mobile overflow menus whenever non-empty and opens the shared drawer", () => {
    useSubagentReportsStore.getState().resetAll();
    const scopeKey = buildSubagentReportScopeKey(REPORT_DIRECTORY_SCOPE);
    useSubagentReportsStore.getState().publishSummary(scopeKey, {
      totalCount: 3,
      warningCount: 1,
      isWideRailDocked: false,
    });

    // Mobile compact menu shows the entry inside `⋯` and opens the drawer.
    renderMenu({ reportDirectoryScope: REPORT_DIRECTORY_SCOPE });
    clickTestId("workspace-header-menu-trigger");
    expect(
      container.querySelector('[data-testid="workspace-header-subagent-reports"]'),
    ).not.toBeNull();
    clickTestId("workspace-header-subagent-reports");
    expect(useSubagentReportsStore.getState().scopes[scopeKey]?.drawerOpen).toBe(true);

    // Desktop menu uses the exact same `⋯` overflow entry at all widths (0 standalone header buttons).
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
    });
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <WorkspaceHeaderMenuDesktop
            currentBranchName={null}
            showWorkspaceSetup={false}
            importAgentDisabled
            copyPathDisabled
            onOpenImportSheet={noop}
            onCopyWorkspacePath={noop}
            onCopyBranchName={noop}
            onOpenSetupTab={noop}
            reportDirectoryScope={REPORT_DIRECTORY_SCOPE}
          />
        </QueryClientProvider>,
      ),
    );
    expect(
      container.querySelector('[data-testid="workspace-header-subagent-reports-trigger"]'),
    ).toBeNull();
    clickTestId("workspace-header-menu-trigger");
    expect(
      container.querySelector('[data-testid="workspace-header-subagent-reports"]'),
    ).not.toBeNull();
    clickTestId("workspace-header-subagent-reports");
    expect(useSubagentReportsStore.getState().scopes[scopeKey]?.drawerOpen).toBe(true);

    // Entry hides when wide-screen docked rail is already visible to avoid a redundant drawer trigger.
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
      useSubagentReportsStore.getState().publishSummary(scopeKey, {
        totalCount: 3,
        warningCount: 1,
        isWideRailDocked: true,
      });
    });
    clickTestId("workspace-header-menu-trigger");
    expect(container.querySelector('[data-testid="workspace-header-subagent-reports"]')).toBeNull();
    clickTestId("workspace-header-menu-trigger");

    // Entry hides when there are 0 reports.
    act(() => {
      useSubagentReportsStore.getState().publishSummary(scopeKey, {
        totalCount: 0,
        warningCount: 0,
        isWideRailDocked: false,
      });
    });
    clickTestId("workspace-header-menu-trigger");
    expect(container.querySelector('[data-testid="workspace-header-subagent-reports"]')).toBeNull();
    useSubagentReportsStore.getState().resetAll();
  });
});

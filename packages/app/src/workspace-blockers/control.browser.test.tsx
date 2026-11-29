import React, { act, useMemo, type ReactNode } from "react";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { within } from "@testing-library/dom";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ProjectLeadingVisual } from "@/components/sidebar/project-leading-visual";
import { SidebarWorkspaceList } from "@/components/sidebar-workspace-list";
import type { SidebarWorkspaceGroup } from "@/components/sidebar/sidebar-labels";
import type { TopicWorkspaceFacts } from "@/components/sidebar/sidebar-topic-view-model";
import {
  SidebarWorkspaceLeadingAction,
  SidebarWorkspaceRowContent,
  SidebarWorkspaceRowFrame,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { ToastProvider } from "@/contexts/toast-context";
import { createSidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { i18n } from "@/i18n/i18next";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import type { WorkspaceBlocker } from "./model";
import { WorkspaceBlockerControl } from "./control";

const openWorkspaceBlocker = vi.hoisted(() => vi.fn(() => true));
vi.mock("./navigation", () => ({ openWorkspaceBlocker }));
vi.mock("@/stores/navigation-active-workspace-store", { spy: true });
vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => window.innerWidth < 600,
}));

vi.mock("@/hooks/use-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-settings")>()),
  useAppSettings: () => ({ settings: { workspaceTitleSource: "name" } }),
}));

vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle }] =
    await Promise.all([
      importOriginal<typeof import("@gorhom/bottom-sheet")>(),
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

const permission: WorkspaceBlocker = {
  id: "permission-request",
  kind: "permission",
  title: "Run typecheck?",
  source: "Verification agent",
  timestamp: "2026-01-02T08:04:00Z",
  summary: "Read-only build verification",
  target: { kind: "permission", agentId: "agent", requestId: "request" },
};
const decision: WorkspaceBlocker = {
  id: "decision-request",
  kind: "decision",
  decisionKind: "decision",
  title: "Choose a migration window",
  source: "Main Control",
  timestamp: null,
  summary: null,
  target: { kind: "decision", agentId: "main-control", requestId: "decision" },
};
const task: WorkspaceBlocker = {
  ...decision,
  id: "task-id",
  kind: "task",
  decisionKind: undefined,
  title: "Confirm acceptance criteria",
  target: { kind: "task", agentId: null, taskId: "task-id" },
};
const authorization: WorkspaceBlocker = {
  ...decision,
  id: "authorization",
  decisionKind: "authorization",
  title: "Authorize the change",
};
const acceptance: WorkspaceBlocker = {
  ...decision,
  id: "acceptance",
  decisionKind: "acceptance",
  title: "Accept the change",
};

const workspace = createSidebarWorkspaceEntry({
  serverId: "host",
  workspace: {
    id: "legacy-workspace",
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
    diffStat: { additions: 8, deletions: 1 },
    scripts: [],
  },
});

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
const selectRow = vi.fn();
const harnessStyle = { padding: 16, width: 240 };
const harnessRowStyle = { minHeight: 36, padding: 8 };
const emptyBlockers: readonly WorkspaceBlocker[] = [];
const singleDecision = [decision];
const permissionAndDecision = [permission, decision];
const noop = () => {};
const sidebarProps = {
  projectIconTargets: [],
  hasProjectsBeforeFilter: true,
  hasActiveProjectFilter: false,
  collapsedProjectKeys: new Set<string>(),
  onToggleProjectCollapsed: noop,
  onWorkspacePress: selectRow,
  shortcutIndexByWorkspaceKey: new Map<string, number>(),
};
const todoFacts = new Map<string, TopicWorkspaceFacts>([
  [
    workspace.workspaceKey,
    {
      isTopic: true,
      setupStatus: "completed",
      createdAt: null,
      lastUserMessageAt: new Date("2026-01-02T08:04:00Z"),
      completedAt: null,
      pendingDurableCount: 0,
      pendingTodoCount: 3,
      hasActiveWorkspaceAgent: false,
    },
  ],
]);

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  await page.viewport(960, 720);
  openWorkspaceBlocker.mockClear();
  selectRow.mockClear();
  vi.mocked(navigateToWorkspace).mockClear().mockReturnValue("/");
  vi.mocked(useActiveWorkspaceSelection).mockReturnValue(null);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

function render(children: ReactNode, active = true) {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <PortalProvider>
            <RetainedPanelActivity active={active}>
              <View style={harnessStyle}>{children}</View>
            </RetainedPanelActivity>
            <FloatingPanelPortalHost />
          </PortalProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
}

function SidebarRow({
  blockers,
  hoisted = false,
}: {
  blockers: readonly WorkspaceBlocker[];
  hoisted?: boolean;
}) {
  const entry = useMemo(
    () => ({ ...workspace, blockers, currentBranch: "feature/planning" }),
    [blockers],
  );
  return (
    <SidebarWorkspaceRowFrame workspace={entry}>
      {({ onBlockerListOpenChange, hoverHandlers, isHovered }) => (
        <View {...hoverHandlers}>
          <PressHighlight
            onPress={selectRow}
            style={harnessRowStyle}
            accessibilityRole="button"
            testID="workspace-row"
          >
            <SidebarWorkspaceRowContent
              workspace={entry}
              leadingProjectName={hoisted ? "Paseo" : null}
              backdrop="surfaceSidebar"
              isHovered={isHovered}
              isLoading={false}
            >
              <Text testID="row-body">Row content</Text>
            </SidebarWorkspaceRowContent>
          </PressHighlight>
          <SidebarWorkspaceLeadingAction
            workspace={entry}
            active
            onOpenChange={onBlockerListOpenChange}
          />
        </View>
      )}
    </SidebarWorkspaceRowFrame>
  );
}

function SidebarList({
  blockers,
  mode,
}: {
  blockers: readonly WorkspaceBlocker[];
  mode: "ordinary" | "pinned" | "status";
}) {
  const entry = useMemo(() => ({ ...workspace, blockers }), [blockers]);
  const listData = useMemo(() => {
    const pinned = mode === "pinned";
    const project = {
      viewKey: entry.projectViewKey,
      projectName: entry.projectName,
      projectKind: entry.projectKind,
      iconWorkingDir: entry.workspaceDirectory,
      hosts: [],
      workspaces: [entry],
    };
    const groups: SidebarWorkspaceGroup[] = [
      {
        key: "blocker-test",
        label: "Topics",
        rows: [entry],
        leading: { kind: "status", bucket: "done" },
      },
    ];
    return {
      pinnedGroups: {
        pinnedChats: pinned ? [entry] : [],
        unpinnedProjects: pinned ? [] : [project],
      },
      workspaceGroups: mode === "status" ? groups : [],
      projects: [project],
      workspaceEntriesByKey: new Map([[entry.workspaceKey, entry]]),
    };
  }, [entry, mode]);
  return (
    <SidebarWorkspaceList
      {...sidebarProps}
      {...listData}
      groupMode={mode === "status" ? "status" : "project"}
      topicFactsByWorkspaceKey={todoFacts}
    />
  );
}

it.each(["ordinary", "pinned", "status"] as const)(
  "uses a separate 44 px hit region without changing compact row height (%s)",
  async (mode) => {
    await page.viewport(390, 780);
    render(<SidebarList blockers={emptyBlockers} mode={mode} />);
    const row = page.getByTestId(`sidebar-workspace-row-${workspace.workspaceKey}`);
    await expect.element(row).toBeVisible();
    const originalHeight = row.element().getBoundingClientRect().height;
    expect(document.body.textContent).not.toContain("3 pending");
    render(<SidebarList blockers={singleDecision} mode={mode} />);
    const trigger = page.getByTestId("workspace-blocker-trigger-sidebar");
    await expect.element(trigger).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const hit = trigger.element().getBoundingClientRect();
    expect(bounds.height).toBe(originalHeight);
    expect(hit.width).toBeGreaterThanOrEqual(44);
    expect(hit.height).toBeGreaterThanOrEqual(44);
    expect(hit.left).toBeGreaterThanOrEqual(bounds.left);
    expect(hit.bottom).toBeLessThanOrEqual(bounds.bottom);
    expect(row.element().contains(trigger.element())).toBe(false);
    const id =
      mode === "ordinary"
        ? "workspace-status-indicator-needs_input"
        : `sidebar-row-project-icon-${workspace.workspaceKey}`;
    await expect.element(page.getByTestId(id)).toBeVisible();
    const hitNode = document.elementFromPoint(hit.left + 2, hit.top + 42);
    expect(hitNode?.closest("button")).toBe(trigger.element());
    await act(async () => trigger.click({ position: { x: 2, y: 42 } }));
    expect(selectRow).not.toHaveBeenCalled();
    expect(openWorkspaceBlocker).toHaveBeenCalledExactlyOnceWith(
      { serverId: workspace.serverId, workspaceId: workspace.workspaceId, blocker: decision },
      expect.any(Function),
    );
    await act(async () =>
      page.getByTestId(`sidebar-workspace-title-${workspace.workspaceKey}`).click(),
    );
    expect(navigateToWorkspace).toHaveBeenCalledTimes(1);
    expect(openWorkspaceBlocker).toHaveBeenCalledTimes(1);
  },
);

it("uses the existing compact sidebar sheet and counts only actual approvals", async () => {
  await page.viewport(390, 780);
  await i18n.changeLanguage("zh-CN");
  render(<SidebarList blockers={permissionAndDecision} mode="status" />);
  await expect.element(page.getByText("1 项待批")).toBeVisible();
  expect(page.getByText("4 项待批").query()).toBeNull();
  await act(async () => page.getByTestId("workspace-blocker-trigger-sidebar").click());
  await expect.element(page.getByText("等待你处理（2 项）")).toBeVisible();
  expect(navigateToWorkspace).not.toHaveBeenCalled();
  expect(openWorkspaceBlocker).not.toHaveBeenCalled();
  await act(async () => page.getByTestId("workspace-blocker-item-decision-request").click());
  expect(openWorkspaceBlocker).toHaveBeenCalledExactlyOnceWith(
    { serverId: workspace.serverId, workspaceId: workspace.workspaceId, blocker: decision },
    expect.any(Function),
  );
  await expect
    .element(page.getByTestId("workspace-blocker-item-decision-request"))
    .not.toBeInTheDocument();
});

function Header({ blockers }: { blockers: readonly WorkspaceBlocker[] }) {
  return (
    <WorkspaceBlockerControl
      serverId={workspace.serverId}
      workspaceId={workspace.workspaceId}
      blockers={blockers}
      variant="header"
    />
  );
}

it.each([false, true])(
  "keeps the row click and direct badge action separate (hoisted: %s)",
  async (hoisted) => {
    render(<SidebarRow blockers={[decision]} hoisted={hoisted} />);
    await act(async () => page.getByTestId("row-body").click());
    expect(selectRow).toHaveBeenCalledTimes(1);
    expect(openWorkspaceBlocker).not.toHaveBeenCalled();

    await act(async () => page.getByTestId("workspace-blocker-trigger-sidebar").click());
    expect(selectRow).toHaveBeenCalledTimes(1);
    expect(openWorkspaceBlocker).toHaveBeenCalledExactlyOnceWith(
      { serverId: "host", workspaceId: "legacy-workspace", blocker: decision },
      expect.any(Function),
    );
    expect(document.querySelector('[data-testid="workspace-blocker-list"]')).toBeNull();
  },
);

it("shows blocker details in the existing hover card and keeps its menu in sync", async () => {
  render(<SidebarRow blockers={[permission, decision, task]} />);
  const trigger = page.getByTestId("workspace-blocker-trigger-sidebar");
  const view = within(document.body);
  await act(async () => trigger.element().focus());
  await expect.element(page.getByTestId("workspace-blocker-preview")).toBeVisible();
  const preview = within(view.getByTestId("workspace-blocker-preview"));
  expect(preview.getByText("Permission · 1")).toBeTruthy();
  expect(preview.getByText("Decision · 1")).toBeTruthy();
  expect(preview.getByText("Blocked task · 1")).toBeTruthy();
  expect(preview.getByText(permission.summary ?? "")).toBeTruthy();
  expect(preview.getByText(/Permission · Verification agent · /)).toBeTruthy();
  expect(preview.getByText("Decision · Main Control · Time unknown")).toBeTruthy();
  expect(view.getByTestId("hover-card-workspace-branch").textContent).toBe("feature/planning");
  expect(view.getByTestId("hover-card-workspace-cwd").textContent).toBe("/repo/planning");
  const card = within(view.getByTestId("workspace-hover-card"));
  expect(card.getByText("+8")).toBeTruthy();
  expect(card.getByText("-1")).toBeTruthy();

  await act(async () => trigger.click());
  await expect.element(page.getByTestId("workspace-blocker-list")).toBeVisible();
  await vi.waitFor(() => expect(view.queryByTestId("workspace-blocker-preview")).toBeNull(), {
    timeout: 500,
  });
  expect(view.getByText(/Permission · Verification agent · /)).toBeTruthy();
  expect(view.getByText("Decision · Main Control · Time unknown")).toBeTruthy();
  expect(selectRow).not.toHaveBeenCalled();

  render(<SidebarRow blockers={[task]} />);
  await expect.element(page.getByText("Waiting for you (1)")).toBeVisible();
  expect(view.queryByTestId("workspace-blocker-item-permission-request")).toBeNull();
  await act(async () => page.getByTestId("workspace-blocker-item-task-id").click());
  expect(openWorkspaceBlocker).toHaveBeenCalledExactlyOnceWith(
    { serverId: "host", workspaceId: "legacy-workspace", blocker: task },
    expect.any(Function),
  );
  expect(selectRow).not.toHaveBeenCalled();
  render(<SidebarRow blockers={[]} />);
  expect(view.queryByTestId("workspace-blocker-trigger-sidebar")).toBeNull();
});

it("distinguishes authorization, acceptance and decision in the existing preview and list", async () => {
  render(<SidebarRow blockers={[authorization, acceptance, decision]} />);
  const trigger = page.getByTestId("workspace-blocker-trigger-sidebar");
  await act(async () => trigger.element().focus());
  const preview = page.getByTestId("workspace-blocker-preview");
  await expect.element(preview.getByText("Authorization · 1")).toBeVisible();
  await expect.element(preview.getByText("Acceptance · 1")).toBeVisible();
  await expect.element(preview.getByText("Decision · 1")).toBeVisible();
  await act(async () => trigger.click());
  const list = page.getByTestId("workspace-blocker-list");
  await expect.element(list.getByText("Authorization · Main Control · Time unknown")).toBeVisible();
  await expect.element(list.getByText("Acceptance · Main Control · Time unknown")).toBeVisible();
});

it("uses a bottom sheet on compact headers even for one blocker and closes when the panel hides", async () => {
  await page.viewport(390, 780);
  await i18n.changeLanguage("zh-CN");
  const view = within(document.body);
  render(<Header blockers={[permission, decision]} />);
  expect(view.getByText("2 项待处理")).toBeTruthy();
  render(<Header blockers={[decision]} />);
  expect(view.getByText("1 项待处理")).toBeTruthy();
  await act(async () => page.getByTestId("workspace-blocker-trigger-header").click());
  expect(view.getByText("等待你处理（1 项）")).toBeTruthy();
  expect(view.getByTestId("workspace-blocker-item-decision-request")).toBeTruthy();
  expect(openWorkspaceBlocker).not.toHaveBeenCalled();
  render(<Header blockers={[decision]} />, false);
  expect(view.queryByTestId("workspace-blocker-item-decision-request")).toBeNull();
  render(<Header blockers={[decision]} />);
  expect(view.queryByTestId("workspace-blocker-item-decision-request")).toBeNull();
  await act(async () => page.getByTestId("workspace-blocker-trigger-header").click());
  await act(async () => page.getByRole("button", { name: "关闭", exact: true }).click());
  expect(view.queryByTestId("workspace-blocker-item-decision-request")).toBeNull();
  await act(async () => page.getByTestId("workspace-blocker-trigger-header").click());
  await act(async () => page.getByTestId("workspace-blocker-item-decision-request").click());
  expect(openWorkspaceBlocker).toHaveBeenCalledExactlyOnceWith(
    { serverId: "host", workspaceId: "legacy-workspace", blocker: decision },
    expect.any(Function),
  );
});

it("keeps an aggregate project alert passive", () => {
  render(
    <ProjectLeadingVisual
      displayName="Paseo"
      iconDataUri={null}
      statusBucket="needs_input"
      projectViewKey="project"
      backdrop="surfaceSidebar"
    />,
  );
  const view = within(document.body);
  expect(view.getByTestId("project-status-badge").getAttribute("role")).toBe("status");
  expect(view.queryByTestId("workspace-blocker-trigger-sidebar")).toBeNull();
});

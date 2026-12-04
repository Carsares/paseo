import type {
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { within } from "@testing-library/dom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { SidebarNavRows } from "@/components/sidebar/sidebar-nav-rows";
import type {
  ScheduleWorkbenchPlanEntry,
  UseScheduleWorkbenchPlansOptions,
} from "@/hooks/use-schedule-workbench";
import { i18n } from "@/i18n/i18next";
import type { SidebarNavItem } from "@/sidebar-nav/model";
import {
  buildSidebarSchedulePlanKey,
  buildSidebarScheduleRunKey,
  resolveSidebarScheduleRunNavigation,
  selectSidebarPlanRuns,
  selectSidebarSchedulePlans,
  SidebarScheduleTree,
} from "./sidebar-schedule-tree";

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  pathname: "/h/host-a/workspace/ws-other",
  navigateToWorkspace: vi.fn(),
  activeWorkspaceSelection: null as { serverId: string; workspaceId: string } | null,
  plans: [] as ScheduleWorkbenchPlanEntry[],
  hookCalls: [] as Array<UseScheduleWorkbenchPlansOptions | undefined>,
  hosts: [{ serverId: "host-a", label: "Mac Studio" }] as Array<{
    serverId: string;
    label: string;
  }>,
  navItems: [
    { kind: "builtin", key: "new-workspace", id: "new-workspace", visible: true },
    { kind: "builtin", key: "history", id: "history", visible: true },
    { kind: "builtin", key: "search", id: "search", visible: true },
    { kind: "builtin", key: "schedules", id: "schedules", visible: true },
  ] as SidebarNavItem<"header">[],
}));

vi.mock("expo-router", () => ({
  router: {
    push: mocks.routerPush,
  },
  usePathname: () => mocks.pathname,
}));

vi.mock("@/hooks/use-schedule-workbench", () => ({
  useScheduleWorkbenchPlans: (options?: UseScheduleWorkbenchPlansOptions) => {
    mocks.hookCalls.push(options);
    return {
      plans: options?.enabled === false ? [] : mocks.plans,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/plugins/sidebar-items", () => ({
  PluginSidebarItem: () => null,
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => mocks.hosts,
  getHostRuntimeStore: () => ({
    getClient: () => null,
    getSnapshot: () => null,
    subscribeAll: () => () => {},
  }),
}));

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  navigateToWorkspace: mocks.navigateToWorkspace,
  useActiveWorkspaceSelection: () => mocks.activeWorkspaceSelection,
}));

vi.mock("@/sidebar-nav/use-sidebar-nav-items", () => ({
  useSidebarNavItems: () => ({ items: mocks.navItems }),
}));

vi.mock("@/hooks/use-shortcut-keys", () => ({
  useShortcutKeys: () => null,
}));

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: () => true,
}));

function createRun(
  overrides: Partial<ScheduleWorkbenchRun> & { runId: string },
): ScheduleWorkbenchRun {
  return {
    scheduledFor: "2026-12-04T09:00:00.000Z",
    startedAt: "2026-12-04T09:00:00.000Z",
    endedAt: "2026-12-04T09:05:00.000Z",
    status: "succeeded",
    durationMs: 300_000,
    summary: "Completed summary",
    error: null,
    workspace: {
      workspaceId: `ws-${overrides.runId}`,
      agentId: `00000000-0000-4000-8000-${overrides.runId.padStart(12, "0").slice(-12)}`,
      state: "active",
    },
    archive: null,
    ...overrides,
  };
}

function createPlan(
  overrides: Partial<ScheduleWorkbenchPlan> & { id: string },
): ScheduleWorkbenchPlan {
  return {
    name: "Daily digest",
    prompt: "Summarize repo activity",
    cadence: { type: "every", everyMs: 3_600_000 },
    target: {
      type: "new-agent",
      config: {
        provider: "claude",
        cwd: "/repo/paseo",
      },
    },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-04T09:00:00.000Z",
    nextRunAt: "2026-12-04T10:00:00.000Z",
    lastRunAt: "2026-12-04T09:00:00.000Z",
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runCount: 2,
    succeededRunCount: 2,
    recentRuns: [],
    ...overrides,
  };
}

interface MountedTree {
  root: Root;
  container: HTMLDivElement;
}

const mounted: MountedTree[] = [];

const MOCK_CLOSE_ELEMENT = <Text testID="mock-close">X</Text>;
const MOCK_CLOSE_ACTIVE_ELEMENT = <Text testID="mock-close-active">X</Text>;

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  container.style.width = "280px";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  mounted.push({ root, container });
  return container;
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.routerPush.mockReset();
  mocks.navigateToWorkspace.mockReset();
  mocks.pathname = "/h/host-a/workspace/ws-other";
  mocks.activeWorkspaceSelection = null;
  mocks.plans = [];
  mocks.hookCalls = [];
  mocks.hosts = [{ serverId: "host-a", label: "Mac Studio" }];
  mocks.navItems = [
    { kind: "builtin", key: "new-workspace", id: "new-workspace", visible: true },
    { kind: "builtin", key: "history", id: "history", visible: true },
    { kind: "builtin", key: "search", id: "search", visible: true },
    { kind: "builtin", key: "schedules", id: "schedules", visible: true },
  ];
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  await i18n.changeLanguage("en");
  vi.unstubAllGlobals();
});

describe("SidebarScheduleTree helpers", () => {
  it("filters out heartbeat entries and only keeps new-agent plans", () => {
    const validPlan = createPlan({ id: "plan-1", name: "Nightly check" });
    const heartbeatPlan = {
      ...createPlan({ id: "hb-1", name: "Heartbeat" }),
      target: {
        type: "agent" as const,
        agentId: "00000000-0000-4000-8000-000000000001",
      },
    } as unknown as ScheduleWorkbenchPlan;

    const result = selectSidebarSchedulePlans([
      { serverId: "host-a", serverName: "Mac Studio", plan: validPlan },
      { serverId: "host-a", serverName: "Mac Studio", plan: heartbeatPlan },
    ]);

    expect(result.map((item) => item.plan.id)).toEqual(["plan-1"]);
  });

  it("orders running owned workspaces first, then up to 3 recent owned terminal runs, excluding missing/uncreated", () => {
    const runs: ScheduleWorkbenchRun[] = [
      createRun({
        runId: "term-oldest",
        startedAt: "2026-12-04T05:00:00.000Z",
        workspace: { workspaceId: "ws-oldest", agentId: "ag-oldest", state: "archived" },
      }),
      createRun({
        runId: "term-mid",
        startedAt: "2026-12-04T07:00:00.000Z",
        workspace: { workspaceId: "ws-mid", agentId: "ag-mid", state: "active" },
      }),
      createRun({
        runId: "missing-run",
        startedAt: "2026-12-04T09:30:00.000Z",
        workspace: { workspaceId: "ws-gone", agentId: "ag-gone", state: "missing" },
      }),
      createRun({
        runId: "uncreated-run",
        startedAt: "2026-12-04T09:40:00.000Z",
        status: "failed",
        workspace: { workspaceId: null, agentId: null, state: "uncreated" },
      }),
      createRun({
        runId: "running-now",
        startedAt: "2026-12-04T08:00:00.000Z",
        endedAt: null,
        status: "running",
        workspace: { workspaceId: "ws-run", agentId: "ag-run", state: "active" },
      }),
      createRun({
        runId: "term-newest",
        startedAt: "2026-12-04T09:00:00.000Z",
        workspace: { workspaceId: "ws-newest", agentId: "ag-newest", state: "archived" },
      }),
      createRun({
        runId: "term-third",
        startedAt: "2026-12-04T06:00:00.000Z",
        workspace: { workspaceId: "ws-third", agentId: "ag-third", state: "active" },
      }),
    ];

    expect(selectSidebarPlanRuns(runs).map((run) => run.runId)).toEqual([
      "running-now",
      "term-newest",
      "term-mid",
      "term-third",
    ]);

    expect(
      resolveSidebarScheduleRunNavigation({
        serverId: "host-a",
        scheduleId: "sched-1",
        run: runs[2],
      }),
    ).toBeNull();
    expect(
      resolveSidebarScheduleRunNavigation({
        serverId: "host-a",
        scheduleId: "sched-1",
        run: runs[3],
      }),
    ).toBeNull();
  });
});

describe("SidebarScheduleTree component", () => {
  it("defaults section expanded and plans collapsed, separating text navigation from arrow toggles", () => {
    const onBeforeNavigate = vi.fn();
    mocks.plans = [
      {
        serverId: "host-a",
        serverName: "Mac Studio",
        plan: createPlan({
          id: "sched-1",
          name: "Daily digest",
          recentRuns: [
            createRun({
              runId: "run-1",
              status: "running",
              endedAt: null,
              workspace: { workspaceId: "ws-1", agentId: "agent-1", state: "active" },
            }),
          ],
        }),
      },
    ];

    const container = mount(<SidebarScheduleTree onBeforeNavigate={onBeforeNavigate} />);
    const view = within(container);
    const planKey = buildSidebarSchedulePlanKey("host-a", "sched-1");

    // Section starts expanded; individual plan starts collapsed.
    expect(view.getByTestId("sidebar-schedules-plan-list")).toBeTruthy();
    expect(view.getByTestId(`sidebar-schedule-plan-${planKey}`)).toBeTruthy();
    expect(view.queryByTestId(`sidebar-schedule-plan-runs-${planKey}`)).toBeNull();

    // Clicking "Schedules" text navigates to /schedules without collapsing the section.
    act(() => view.getByTestId("sidebar-schedules").click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledExactlyOnceWith("/schedules");
    expect(view.getByTestId("sidebar-schedules-plan-list")).toBeTruthy();

    // Clicking the section chevron collapses without navigating or calling onBeforeNavigate.
    act(() => view.getByTestId("sidebar-schedules-section-toggle").click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId("sidebar-schedules-plan-list")).toBeNull();

    // Re-expand section via chevron.
    act(() => view.getByTestId("sidebar-schedules-section-toggle").click());
    expect(view.getByTestId("sidebar-schedules-plan-list")).toBeTruthy();

    // Clicking plan title opens that plan without expanding its children.
    act(() => view.getByTestId(`sidebar-schedule-plan-${planKey}`).click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(2);
    expect(mocks.routerPush).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1" },
    });
    expect(view.queryByTestId(`sidebar-schedule-plan-runs-${planKey}`)).toBeNull();

    // Clicking plan chevron expands runs without navigating or calling onBeforeNavigate.
    act(() => view.getByTestId(`sidebar-schedule-plan-toggle-${planKey}`).click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(2);
    expect(mocks.routerPush).toHaveBeenCalledTimes(2);
    expect(view.getByTestId(`sidebar-schedule-plan-runs-${planKey}`)).toBeTruthy();
  });

  it("isolates cross-host plans with identical IDs and shows host labels for multi-host plans", () => {
    const onBeforeNavigate = vi.fn();
    mocks.hosts = [
      { serverId: "host-a", label: "Mac Studio" },
      { serverId: "host-b", label: "Linux Box" },
    ];
    mocks.plans = [
      {
        serverId: "host-a",
        serverName: "Mac Studio",
        plan: createPlan({
          id: "same-sched",
          name: "Shared job",
          recentRuns: [
            createRun({
              runId: "same-run",
              workspace: { workspaceId: "ws-a", agentId: "agent-a", state: "active" },
            }),
          ],
        }),
      },
      {
        serverId: "host-b",
        serverName: "Linux Box",
        plan: createPlan({
          id: "same-sched",
          name: "Shared job",
          recentRuns: [
            createRun({
              runId: "same-run",
              workspace: { workspaceId: "ws-b", agentId: "agent-b", state: "archived" },
            }),
          ],
        }),
      },
    ];

    const container = mount(<SidebarScheduleTree onBeforeNavigate={onBeforeNavigate} />);
    const view = within(container);
    const keyA = buildSidebarSchedulePlanKey("host-a", "same-sched");
    const keyB = buildSidebarSchedulePlanKey("host-b", "same-sched");

    // Multi-host labels distinguish the two identically-named plans.
    expect(view.getByText("Mac Studio")).toBeTruthy();
    expect(view.getByText("Linux Box")).toBeTruthy();

    // Expanding host-a does not expand host-b.
    act(() => view.getByTestId(`sidebar-schedule-plan-toggle-${keyA}`).click());
    expect(view.getByTestId(`sidebar-schedule-plan-runs-${keyA}`)).toBeTruthy();
    expect(view.queryByTestId(`sidebar-schedule-plan-runs-${keyB}`)).toBeNull();

    // Clicking host-b plan opens host-b in /schedules.
    act(() => view.getByTestId(`sidebar-schedule-plan-${keyB}`).click());
    expect(mocks.routerPush).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-b", scheduleId: "same-sched" },
    });

    // Expanding host-b and clicking its archived run routes to host-b archive view.
    act(() => view.getByTestId(`sidebar-schedule-plan-toggle-${keyB}`).click());
    const runKeyB = buildSidebarScheduleRunKey("host-b", "same-sched", "same-run");
    act(() => view.getByTestId(`sidebar-schedule-run-${runKeyB}`).click());
    expect(mocks.routerPush).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: {
        serverId: "host-b",
        scheduleId: "same-sched",
        runId: "same-run",
        view: "archive",
      },
    });
  });

  it("routes active runs to Agent Tab via navigateToWorkspace, archived runs to archive view, and All runs to plan detail", async () => {
    await i18n.changeLanguage("zh-CN");
    const onBeforeNavigate = vi.fn();
    mocks.plans = [
      {
        serverId: "host-a",
        serverName: "Mac Studio",
        plan: createPlan({
          id: "sched-route",
          name: "每日巡检",
          recentRuns: [
            createRun({
              runId: "run-archived",
              startedAt: "2026-12-04T08:00:00.000Z",
              status: "succeeded",
              workspace: { workspaceId: "ws-arch", agentId: "agent-arch", state: "archived" },
            }),
            createRun({
              runId: "run-running",
              startedAt: "2026-12-04T07:00:00.000Z",
              endedAt: null,
              status: "running",
              workspace: { workspaceId: "ws-live", agentId: "agent-live", state: "active" },
            }),
            createRun({
              runId: "run-active-no-agent",
              startedAt: "2026-12-04T06:00:00.000Z",
              status: "succeeded",
              workspace: { workspaceId: "ws-plain", agentId: null, state: "active" },
            }),
            createRun({
              runId: "run-missing",
              startedAt: "2026-12-04T09:00:00.000Z",
              status: "failed",
              workspace: { workspaceId: "ws-gone", agentId: "agent-gone", state: "missing" },
            }),
            createRun({
              runId: "run-uncreated",
              startedAt: "2026-12-04T09:10:00.000Z",
              status: "failed",
              workspace: { workspaceId: null, agentId: null, state: "uncreated" },
            }),
          ],
        }),
      },
    ];

    const container = mount(<SidebarScheduleTree onBeforeNavigate={onBeforeNavigate} />);
    const view = within(container);
    const planKey = buildSidebarSchedulePlanKey("host-a", "sched-route");

    expect(view.getByText("计划")).toBeTruthy();
    const toggleBtn = view.getByTestId(`sidebar-schedule-plan-toggle-${planKey}`);
    expect(toggleBtn.getAttribute("aria-label")).toBe("展开 每日巡检");

    act(() => toggleBtn.click());
    expect(toggleBtn.getAttribute("aria-label")).toBe("收起 每日巡检");

    const runsContainer = view.getByTestId(`sidebar-schedule-plan-runs-${planKey}`);
    const runButtons = Array.from(
      runsContainer.querySelectorAll('[data-testid^="sidebar-schedule-run-"]'),
    );
    const liveKey = buildSidebarScheduleRunKey("host-a", "sched-route", "run-running");
    const archivedKey = buildSidebarScheduleRunKey("host-a", "sched-route", "run-archived");
    const plainKey = buildSidebarScheduleRunKey("host-a", "sched-route", "run-active-no-agent");

    // Running workspace comes first, then archived & active terminal runs; missing/uncreated are omitted.
    expect(runButtons.map((el) => el.getAttribute("data-testid"))).toEqual([
      `sidebar-schedule-run-${liveKey}`,
      `sidebar-schedule-run-${archivedKey}`,
      `sidebar-schedule-run-${plainKey}`,
    ]);
    expect(view.getByText("运行中")).toBeTruthy();
    expect(view.getByText("已归档")).toBeTruthy();
    expect(view.getByText("全部运行")).toBeTruthy();

    // Active run with agentId opens known Agent Tab via navigateToWorkspace.
    act(() => view.getByTestId(`sidebar-schedule-run-${liveKey}`).click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigateToWorkspace).toHaveBeenCalledExactlyOnceWith({
      serverId: "host-a",
      workspaceId: "ws-live",
      target: { kind: "agent", agentId: "agent-live" },
    });

    // Active run without agentId opens workspace without guessing an agentId.
    act(() => view.getByTestId(`sidebar-schedule-run-${plainKey}`).click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(2);
    expect(mocks.navigateToWorkspace).toHaveBeenLastCalledWith({
      serverId: "host-a",
      workspaceId: "ws-plain",
    });

    // Archived run opens read-only archive view in /schedules.
    act(() => view.getByTestId(`sidebar-schedule-run-${archivedKey}`).click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(3);
    expect(mocks.routerPush).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: {
        serverId: "host-a",
        scheduleId: "sched-route",
        runId: "run-archived",
        view: "archive",
      },
    });

    // "All runs" opens plan detail without view param.
    act(() => view.getByTestId(`sidebar-schedule-all-runs-${planKey}`).click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(4);
    expect(mocks.routerPush).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-route" },
    });
  });

  it("keeps the original flat Schedules entry for legacy hosts or empty plan lists", () => {
    const onBeforeNavigate = vi.fn();
    mocks.plans = [];

    const container = mount(<SidebarScheduleTree onBeforeNavigate={onBeforeNavigate} />);
    const view = within(container);

    expect(view.getByTestId("sidebar-schedules")).toBeTruthy();
    expect(view.queryByTestId("sidebar-schedules-section-toggle")).toBeNull();
    expect(view.queryByTestId("sidebar-schedules-plan-list")).toBeNull();

    act(() => view.getByTestId("sidebar-schedules").click());
    expect(onBeforeNavigate).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledExactlyOnceWith("/schedules");
  });

  it("respects SidebarNavRows visibility/order, gates polling on panel/section visibility, and preserves mobile close button alignment", () => {
    mocks.plans = [
      {
        serverId: "host-a",
        serverName: "Mac Studio",
        plan: createPlan({ id: "sched-nav", name: "Ordered plan" }),
      },
    ];
    mocks.navItems = [
      { kind: "builtin", key: "schedules", id: "schedules", visible: true },
      { kind: "builtin", key: "history", id: "history", visible: true },
    ];

    const onBeforeNavigate = vi.fn();
    const inactiveContainer = mount(
      <RetainedPanelActivity active={false}>
        <SidebarNavRows onBeforeNavigate={onBeforeNavigate} firstRowTrailing={MOCK_CLOSE_ELEMENT} />
      </RetainedPanelActivity>,
    );
    const inactiveView = within(inactiveContainer);

    // Inactive retained panel disables the shared workbench query & polling.
    expect(mocks.hookCalls[mocks.hookCalls.length - 1]).toEqual({
      enabled: false,
      poll: false,
    });
    expect(inactiveView.getByTestId("mock-close")).toBeTruthy();
    expect(inactiveView.queryByTestId("sidebar-schedules-plan-list")).toBeNull();

    // Active panel with schedules ordered first renders mobile close button beside header and plan list below.
    mocks.hookCalls = [];
    const firstActiveContainer = mount(
      <RetainedPanelActivity active={true}>
        <SidebarNavRows
          onBeforeNavigate={onBeforeNavigate}
          firstRowTrailing={MOCK_CLOSE_ACTIVE_ELEMENT}
        />
      </RetainedPanelActivity>,
    );
    const firstActiveView = within(firstActiveContainer);
    expect(mocks.hookCalls[mocks.hookCalls.length - 1]).toEqual({
      enabled: true,
      poll: true,
    });
    expect(firstActiveView.getByTestId("mock-close-active")).toBeTruthy();
    expect(firstActiveView.getByTestId("sidebar-schedules-plan-list")).toBeTruthy();

    // Collapsing the section stops polling while keeping enabled true for cached section state.
    act(() => firstActiveView.getByTestId("sidebar-schedules-section-toggle").click());
    expect(mocks.hookCalls[mocks.hookCalls.length - 1]).toEqual({
      enabled: true,
      poll: false,
    });

    // Respects custom sidebar-nav/model.ts display order between sibling nav items.
    mocks.navItems = [
      { kind: "builtin", key: "history", id: "history", visible: true },
      { kind: "builtin", key: "schedules", id: "schedules", visible: true },
      { kind: "builtin", key: "search", id: "search", visible: true },
    ];
    const orderedContainer = mount(
      <RetainedPanelActivity active={true}>
        <SidebarNavRows onBeforeNavigate={onBeforeNavigate} />
      </RetainedPanelActivity>,
    );
    const orderedIds = Array.from(
      orderedContainer.querySelectorAll(
        '[data-testid="sidebar-sessions"], [data-testid="sidebar-schedules-section"], [data-testid="sidebar-search"]',
      ),
    ).map((el) => el.getAttribute("data-testid"));
    expect(orderedIds).toEqual(["sidebar-sessions", "sidebar-schedules-section", "sidebar-search"]);

    // When schedules nav item is hidden by user preference, it does not mount or query at all.
    mocks.hookCalls = [];
    mocks.navItems = [
      { kind: "builtin", key: "schedules", id: "schedules", visible: false },
      { kind: "builtin", key: "history", id: "history", visible: true },
    ];
    const hiddenContainer = mount(
      <RetainedPanelActivity active={true}>
        <SidebarNavRows onBeforeNavigate={onBeforeNavigate} />
      </RetainedPanelActivity>,
    );
    const hiddenView = within(hiddenContainer);
    expect(hiddenView.queryByTestId("sidebar-schedules")).toBeNull();
    expect(mocks.hookCalls).toHaveLength(0);
  });
});

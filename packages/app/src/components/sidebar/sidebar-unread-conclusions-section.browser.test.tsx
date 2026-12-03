import React, { act } from "react";
import { PortalProvider } from "@gorhom/portal";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { within } from "@testing-library/dom";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type { WorkspaceTopicReadSnapshot } from "@getpaseo/protocol/messages";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { SidebarWorkspaceList } from "@/components/sidebar-workspace-list";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastProvider } from "@/contexts/toast-context";
import { queryClient as sharedQueryClient } from "@/data/query-client";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { i18n as testI18n } from "@/i18n/i18next";
import {
  useSessionStore,
  type Agent,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { useDecisionRecoveryStore, useDraftStore } from "@/stores/draft-store";
import { createWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { findPaneContainingTab } from "@/stores/workspace-layout-actions";
import {
  navigateToWorkspace,
  type NavigateToWorkspaceDeps,
} from "@/stores/navigation-active-workspace-store/navigation";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import {
  selectMacDockBadgeCount,
  selectMacDockBadgeWorkspaceKeys,
  useMacDockBadgeSync,
} from "@/utils/desktop-badge-state";
import { resolveNavigateToAgent } from "@/utils/navigate-to-agent/resolve";
import type { WorkspaceBlocker } from "@/workspace-blockers/model";
import {
  createRuntimeHostBlockerAvailability,
  useSidebarActionableWorkspacesStore,
  type HostBlockerAvailability,
} from "./sidebar-actionable-workspaces";
import type { SidebarWorkspaceGroup } from "./sidebar-labels";
import { SidebarModelProvider, useSidebarModel } from "./sidebar-model";
import { SidebarUnreadConclusionsSection } from "./sidebar-unread-conclusions-section";

const navigateToAgent = vi.hoisted(() => vi.fn());
vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent,
  openForkSourceAgent: vi.fn(),
}));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  await testI18n.changeLanguage("en");
  navigateToAgent.mockReset();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  container.style.width = "280px";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  useSessionStore.setState({ sessions: {} });
  useSidebarActionableWorkspacesStore.getState().reset();
  useSidebarCollapsedSectionsStore.setState({
    collapsedProjectKeys: new Set(),
    collapsedWorkspaceGroupKeys: new Set(),
    collapsedPinned: false,
    collapsedUnreadConclusions: false,
  });
  useSidebarViewStore.setState({
    groupMode: "project",
    hasExplicitGroupMode: false,
    showBackground: false,
    hostFilters: [],
    projectFilters: [],
    labelFilter: { labels: [] },
  });
});

function finishedAgent(id: string, minute: number): Agent {
  return {
    id,
    status: "idle",
    title: `Conversation ${id}`,
    workspaceId: "ws-1",
    parentAgentId: null,
    labels: {},
    pendingPermissions: [],
    archivedAt: null,
    background: false,
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0)),
  } as unknown as Agent;
}

function seed(agentsByServer: Record<string, Agent[]>) {
  const workspace = {
    id: "ws-1",
    name: "main",
    title: null,
    projectDisplayName: "Paseo",
    projectCustomName: null,
    archivingAt: null,
  } as unknown as WorkspaceDescriptor;
  act(() => {
    for (const serverId of Object.keys(agentsByServer)) {
      useSessionStore.getState().initializeSession(serverId, null as never);
    }
    const { sessions } = useSessionStore.getState();
    useSessionStore.setState({
      sessions: Object.fromEntries(
        Object.entries(agentsByServer).map(([serverId, agents]) => [
          serverId,
          {
            ...sessions[serverId],
            hasHydratedAgents: true,
            agents: new Map(agents.map((agent) => [agent.id, agent])),
            workspaces: new Map([["ws-1", workspace]]),
          },
        ]),
      ),
    });
  });
}

const noopToggleProjectCollapsed = () => {};

function createPinnedGroups(
  pinnedChats: SidebarWorkspacePlacement[],
  unpinnedProjects: SidebarProjectEntry[],
) {
  return { pinnedChats, unpinnedProjects };
}

function renderSection(onWorkspacePress?: () => void) {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <SidebarUnreadConclusionsSection onWorkspacePress={onWorkspacePress} />
      </QueryClientProvider>,
    ),
  );
}

function topicMain(serverId: string, agentId: string, minute: number) {
  return {
    serverId,
    agent: {
      ...finishedAgent(agentId, minute),
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    },
  };
}

function enableTopicRead({ serverId, agent }: ReturnType<typeof topicMain>, withHistory = true) {
  act(() => {
    const { sessions } = useSessionStore.getState();
    const session = sessions[serverId];
    useSessionStore.setState({
      sessions: {
        ...sessions,
        [serverId]: {
          ...session,
          serverInfo: {
            features: { workspaceTopicReadState: true },
          } as typeof session.serverInfo,
          agentStreamTail: withHistory
            ? new Map([
                [
                  agent.id,
                  [
                    {
                      kind: "user_message",
                      id: "prompt",
                      messageId: "original",
                      text: "Topic",
                      timestamp: new Date(1000),
                      timelineCursor: { epoch: "one", seq: 1 },
                    },
                    {
                      kind: "assistant_message",
                      id: "reply",
                      text: "Done",
                      timestamp: new Date(2000),
                      timelineCursor: { epoch: "one", seq: 2 },
                    },
                  ],
                ],
              ])
            : session.agentStreamTail,
        },
      },
    });
  });
}

describe("SidebarUnreadConclusionsSection", () => {
  it("renders nothing when no conversation is waiting to be read", () => {
    seed({ "host-a": [{ ...finishedAgent("quiet", 1), requiresAttention: false } as Agent] });
    renderSection();

    expect(container.firstChild).toBeNull();
  });

  it("shows one entry across hosts and opens the newest conversation without clearing it", async () => {
    seed({
      "host-a": [finishedAgent("older", 1), finishedAgent("other", 2)],
      "host-b": [finishedAgent("newest", 3)],
    });
    const onWorkspacePress = vi.fn();
    renderSection(onWorkspacePress);

    const view = within(container);
    expect(view.getAllByRole("button")).toHaveLength(1);
    expect(view.queryByText("Conversation older")).toBeNull();
    expect(view.getByText("3")).toBeTruthy();
    await act(async () => page.getByTestId("sidebar-unread-conclusions-section").click());
    expect(onWorkspacePress).toHaveBeenCalledOnce();
    expect(navigateToAgent).toHaveBeenCalledWith({
      serverId: "host-b",
      workspaceId: "ws-1",
      agentId: "newest",
      asTab: true,
      subagentPreview: true,
    });
    expect(
      useSessionStore.getState().sessions["host-b"]?.agents.get("newest")?.requiresAttention,
    ).toBe(true);
  });

  it("opens the unread reply at its authoritative topic and item ID", async () => {
    const serverId = "topic-host";
    const agentId = "main";
    const workspaceId = "ws-1";
    const agentKey = buildTopicAgentKey(serverId, agentId);
    const scope = { workspaceId, mainAgentId: agentId };
    const key = workspaceTopicReadQueryKey(serverId, workspaceId, agentId);
    const main = {
      ...finishedAgent(agentId, 1),
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    };
    seed({ [serverId]: [main] });
    const state = useSessionStore.getState();
    const session = state.sessions[serverId]!;
    act(() =>
      useSessionStore.setState({
        sessions: {
          ...state.sessions,
          [serverId]: {
            ...session,
            serverInfo: {
              features: { workspaceTopicReadState: true },
            } as typeof session.serverInfo,
            agentStreamTail: new Map([
              [
                agentId,
                [
                  {
                    kind: "user_message",
                    id: "prompt",
                    messageId: "original",
                    text: "Topic",
                    timestamp: new Date(1000),
                    timelineCursor: { epoch: "one", seq: 1 },
                  },
                  {
                    kind: "assistant_message",
                    id: "reply",
                    text: "Done",
                    timestamp: new Date(2000),
                    timelineCursor: { epoch: "one", seq: 2 },
                  },
                ],
              ],
            ]),
          },
        },
      }),
    );
    const snapshot: WorkspaceTopicReadSnapshot = {
      ...scope,
      watermarkEpoch: "one",
      watermarkSeq: 1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 2,
    };
    sharedQueryClient.setQueryData(key, snapshot);
    try {
      renderSection();
      await act(async () => page.getByTestId("sidebar-unread-conclusions-section").click());
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey],
      ).toMatchObject({
        workspaceId,
        topicKey: "msg:original",
        attention: { kind: "reply", itemId: "reply" },
      });
      expect(navigateToAgent).toHaveBeenCalledWith({
        serverId,
        workspaceId,
        agentId,
        asTab: true,
        subagentPreview: true,
      });
      expect(sharedQueryClient.getQueryData(key)).toEqual(snapshot);
    } finally {
      const store = useTopicStreamViewStore.getState();
      const target = store.pendingScrollTopicByAgentKey[agentKey];
      if (target) store.acknowledgeScrollToTopic(agentKey, target.requestId);
      sharedQueryClient.removeQueries({ queryKey: key, exact: true });
    }
  });

  it("skips cold-start main controls lacking read snapshots and reaches a verified reply directly", async () => {
    const newest = topicMain("offline-newest", "pending", 4);
    const oldHost = topicMain("old-host", "legacy-finished", 3);
    const older = topicMain("loading-older", "becomes-ready", 2);
    const { serverId, agent } = older;
    const agentKey = buildTopicAgentKey(serverId, agent.id);
    const key = workspaceTopicReadQueryKey(serverId, agent.workspaceId!, agent.id);
    const snapshot: WorkspaceTopicReadSnapshot = {
      workspaceId: agent.workspaceId!,
      mainAgentId: agent.id,
      watermarkEpoch: "one",
      watermarkSeq: 1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 2,
    };
    const openUnread = () =>
      act(async () => page.getByTestId("sidebar-unread-conclusions-section").click());

    seed({
      [newest.serverId]: [newest.agent],
      [oldHost.serverId]: [oldHost.agent],
      [serverId]: [agent],
    });
    enableTopicRead(newest);
    // oldHost intentionally has no workspaceTopicReadState feature (legacy host bare finished).
    enableTopicRead(older, false);
    const store = useTopicStreamViewStore.getState();
    try {
      renderSection();
      // Neither cold-start main control nor old-host bare finished main control renders in unread.
      expect(within(container).queryByTestId("sidebar-unread-conclusions-section")).toBeNull();

      act(() => sharedQueryClient.setQueryData(key, snapshot));
      // Host capability not enabled yet -> still excluded as legacy host.
      expect(within(container).queryByTestId("sidebar-unread-conclusions-section")).toBeNull();

      act(() => enableTopicRead(older));
      expect(within(container).getByText("1")).toBeTruthy();
      await openUnread();
      expect(navigateToAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId, agentId: agent.id }),
      );
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey],
      ).toMatchObject({
        topicKey: "msg:original",
        attention: { kind: "reply", itemId: "reply" },
      });
      expect(sharedQueryClient.getQueryData(key)).toEqual(snapshot);
      expect(within(container).getByText("1")).toBeTruthy();
      act(() => sharedQueryClient.setQueryData(key, { ...snapshot, watermarkSeq: 2, revision: 3 }));
      expect(within(container).queryByTestId("sidebar-unread-conclusions-section")).toBeNull();
    } finally {
      const target = useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey];
      if (target) store.acknowledgeScrollToTopic(agentKey, target.requestId);
      store.setViewMode(agentKey, "timeline");
      act(() => sharedQueryClient.removeQueries({ queryKey: key, exact: true }));
    }
  });

  it("reuses desktop previews, keeps compact composer tabs, and retains an explicitly placed tab", async () => {
    await Promise.all([
      useDraftStore.persist.rehydrate(),
      useDecisionRecoveryStore.persist.rehydrate(),
    ]);
    const serverId = "preview-host";
    const workspaceId = "ws-1";
    const workspaceKey = `${serverId}:${workspaceId}`;
    const parent = { ...finishedAgent("parent", 0), requiresAttention: false };
    const child = (id: string, minute: number) => ({
      ...finishedAgent(id, minute),
      parentAgentId: parent.id,
    });
    const one = { ...child("one", 1), backgroundWork: { count: 1, runningCount: 0 } };
    const two = child("two", 2);
    const compact = child("compact", 3);
    const storage = new Map<string, string>();
    const layoutStore = createWorkspaceLayoutStore(undefined, {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
      removeItem: (key) => void storage.delete(key),
    });
    const layout = layoutStore.getState();
    const deps: NavigateToWorkspaceDeps = {
      getSessionWorkspaces: () => useSessionStore.getState().sessions[serverId].workspaces,
      isWorkspaceLayoutHydrated: () => true,
      openTab: layout.openTab,
      deferOpenTab: layout.deferOpenTab,
      navigateToRoute: vi.fn(),
      rememberLastWorkspace: vi.fn(),
      revealTab: vi.fn(),
      revealWorkspace: vi.fn(),
    };
    navigateToAgent.mockImplementation((input) =>
      resolveNavigateToAgent(input, {
        readAgentNavTarget: () => ({ agentWorkspaceId: workspaceId }),
        navigateToHostAgent: vi.fn(),
        navigateToWorkspace: (request) => navigateToWorkspace(request, deps),
      }),
    );
    const tabs = () =>
      layout.getWorkspaceTabs(workspaceKey).filter((tab) => tab.target.kind === "agent");
    const openUnread = () =>
      act(async () => page.getByTestId("sidebar-unread-conclusions-section").click());

    seed({ [serverId]: [parent, one] });
    renderSection();
    await openUnread();
    expect(tabs()).toMatchObject([{ tabId: "agent_one", subagentPreview: true }]);
    expect(storage.get("workspace-layout-state")).not.toContain("agent_one");

    seed({ [serverId]: [parent, one, two] });
    await openUnread();
    expect(tabs()).toMatchObject([{ tabId: "agent_two", subagentPreview: true }]);

    layout.setLayoutMode("compact");
    seed({ [serverId]: [parent, one, two, compact] });
    await openUnread();
    expect(tabs().find((tab) => tab.tabId === "agent_compact")).toBeDefined();
    expect(storage.get("workspace-layout-state")).toContain("agent_compact");

    layout.setLayoutMode("split-panes");
    const sidePaneId = layout.ensureSidePane(workspaceKey);
    expect(sidePaneId).toBeTruthy();
    navigateToWorkspace(
      {
        serverId,
        workspaceId,
        target: { kind: "agent", agentId: two.id },
        placement: { mode: "pane", paneId: sidePaneId! },
      },
      deps,
    );
    expect(tabs().find((tab) => tab.tabId === "agent_two")).toMatchObject({
      keepSubagentTab: true,
    });
    expect(storage.get("workspace-layout-state")).toContain("agent_two");
    const layoutRoot = layoutStore.getState().layoutByWorkspace[workspaceKey].root;
    expect(findPaneContainingTab(layoutRoot, "agent_two")?.id).toBe(sidePaneId);
  });

  it("excludes cold-start, cache-evicted, and legacy-host main controls from both unread section and dock count while syncing read and manual unread", () => {
    const host = topicMain("dock-topic-host", "main-agent", 5);
    const legacyHost = topicMain("legacy-topic-host", "legacy-main", 6);
    const { serverId, agent } = host;
    const workspaceId = agent.workspaceId!;
    const readKey = workspaceTopicReadQueryKey(serverId, workspaceId, agent.id);
    const allOnline: HostBlockerAvailability = {
      canHandlePermissions: () => true,
    };

    seed({ [serverId]: [agent], [legacyHost.serverId]: [legacyHost.agent] });
    enableTopicRead(host);
    // legacyHost intentionally has no workspaceTopicReadState support.
    sharedQueryClient.removeQueries({ queryKey: readKey, exact: true });
    try {
      renderSection();
      // Cold start without readSnapshot AND legacy-host bare finished are excluded from both unread UI and Dock count.
      expect(within(container).queryByTestId("sidebar-unread-conclusions-section")).toBeNull();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBeUndefined();

      // Loading readSnapshot before the reply confirms a readable unread conclusion -> section + Dock count 1.
      const unreadSnapshot: WorkspaceTopicReadSnapshot = {
        workspaceId,
        mainAgentId: agent.id,
        watermarkEpoch: "one",
        watermarkSeq: 1,
        watermarkTimestampMs: 1000,
        topics: [],
        revision: 1,
      };
      act(() => sharedQueryClient.setQueryData(readKey, unreadSnapshot));
      expect(within(container).getByTestId("sidebar-unread-conclusions-section")).toBeTruthy();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBe(1);

      // Marking read clears both the unread section and Dock count.
      act(() =>
        sharedQueryClient.setQueryData(readKey, {
          ...unreadSnapshot,
          watermarkSeq: 2,
          watermarkTimestampMs: 2000,
          revision: 2,
        }),
      );
      expect(within(container).queryByTestId("sidebar-unread-conclusions-section")).toBeNull();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBeUndefined();

      // Manually marking the topic unread restores both section and Dock count to 1.
      act(() =>
        sharedQueryClient.setQueryData(readKey, {
          ...unreadSnapshot,
          watermarkSeq: 2,
          watermarkTimestampMs: 2000,
          topics: [
            {
              topicKey: "msg:original",
              readUpToSeq: 1,
              readUpToTimestampMs: 1000,
              markedUnreadAtMs: 3000,
              updatedAt: "2026-01-01T00:00:03.000Z",
            },
          ],
          revision: 3,
        }),
      );
      expect(within(container).getByTestId("sidebar-unread-conclusions-section")).toBeTruthy();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBe(1);

      // Evicting readSnapshot removes both the unread section and Dock count.
      act(() => sharedQueryClient.removeQueries({ queryKey: readKey, exact: true }));
      expect(within(container).queryByTestId("sidebar-unread-conclusions-section")).toBeNull();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBeUndefined();
    } finally {
      act(() => sharedQueryClient.removeQueries({ queryKey: readKey, exact: true }));
    }
  });

  it("syncs dock count with real SidebarWorkspaceList visibility across pinned collapse, 21st pinned row, group collapse, mode switch, and independent unread", async () => {
    const serverId = "list-host";
    const projectViewKey = "proj-main";
    const allOnline: HostBlockerAvailability = {
      canHandlePermissions: () => true,
    };
    const allOffline: HostBlockerAvailability = {
      canHandlePermissions: () => false,
    };

    const makeEntry = (
      workspaceId: string,
      statusBucket: SidebarWorkspaceEntry["statusBucket"],
      blockers?: readonly WorkspaceBlocker[],
    ): { placement: SidebarWorkspacePlacement; entry: SidebarWorkspaceEntry } => {
      const workspaceKey = `${serverId}:${workspaceId}`;
      const workspaceDirectory = `/repo/${workspaceId}`;
      const placement: SidebarWorkspacePlacement = {
        workspaceKey,
        serverId,
        workspaceId,
        projectViewKey,
        projectName: "Repo",
        projectKind: "git",
        workspaceKind: "local_checkout",
        workspaceDirectory,
        name: workspaceId,
      };
      const entry: SidebarWorkspaceEntry = {
        ...placement,
        workspaceDirectory,
        workspaceDirectoryLabel: workspaceDirectory,
        title: null,
        currentBranch: null,
        statusBucket,
        archivingAt: null,
        statusEnteredAt: null,
        diffStat: null,
        prHint: null,
        archiveHasUncommittedChanges: null,
        archiveUnpushedCommitCount: null,
        scripts: [],
        hasRunningScripts: false,
        blockers,
      };
      return { placement, entry };
    };

    const pinnedList = Array.from({ length: 21 }, (_, index) =>
      makeEntry(`pin-${index + 1}`, index === 20 ? "failed" : "done"),
    );
    const permissionBlocker: WorkspaceBlocker = {
      id: JSON.stringify([serverId, "proj-blocked", "permission", "perm-1"]),
      kind: "permission",
      title: "Approve bash command",
      source: "Main",
      timestamp: null,
      summary: null,
      target: { kind: "permission", agentId: "main", requestId: "perm-1" },
    };
    const authorizationBlocker: WorkspaceBlocker = {
      id: JSON.stringify([serverId, "proj-auth-only", "authorization", "auth-1"]),
      kind: "authorization",
      title: "Approve workspace authorization",
      source: "Main",
      timestamp: null,
      summary: null,
      target: { kind: "authorization", agentId: "main", requestId: "auth-1", topicId: null },
    };
    const projectBlocked = makeEntry("proj-blocked", "needs_input", [permissionBlocker]);
    const projectAuthOnly = makeEntry("proj-auth-only", "done", [authorizationBlocker]);
    const projectUnread = makeEntry("ws-1", "done");

    const entries = new Map<string, SidebarWorkspaceEntry>([
      ...pinnedList.map((item) => [item.entry.workspaceKey, item.entry] as const),
      [projectBlocked.entry.workspaceKey, projectBlocked.entry],
      [projectAuthOnly.entry.workspaceKey, projectAuthOnly.entry],
      [projectUnread.entry.workspaceKey, projectUnread.entry],
    ]);
    const project: SidebarProjectEntry = {
      viewKey: projectViewKey,
      projectName: "Repo",
      projectKind: "git",
      iconWorkingDir: "/repo",
      hosts: [
        {
          serverId,
          projectId: projectViewKey,
          iconWorkingDir: "/repo",
          worktreeSupport: "supported",
        },
      ],
      workspaces: [projectBlocked.placement, projectAuthOnly.placement, projectUnread.placement],
    };
    const statusGroups: SidebarWorkspaceGroup[] = [
      {
        key: "needs_input",
        label: "Needs input",
        rows: [projectBlocked.entry],
        leading: { kind: "status", bucket: "needs_input" },
      },
    ];

    const pinnedGroups = createPinnedGroups(
      pinnedList.map((item) => item.placement),
      [project],
    );
    const projectList = [project];
    const emptyTargets: never[] = [];
    const emptyGroups: SidebarWorkspaceGroup[] = [];
    const emptyCollapsedProjects = new Set<string>();
    const emptyShortcutIndex = new Map<string, number>();

    // Seed a confirmed legacy unread conclusion on ws-1 (inside project).
    seed({ [serverId]: [finishedAgent("done-agent", 5)] });

    async function renderWorkspaceList(options: {
      groupMode: SidebarGroupMode;
      collapsedProjectKeys?: ReadonlySet<string>;
    }) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <PortalProvider>
                <SidebarWorkspaceList
                  groupMode={options.groupMode}
                  workspaceGroups={options.groupMode === "status" ? statusGroups : emptyGroups}
                  projectIconTargets={emptyTargets}
                  pinnedGroups={pinnedGroups}
                  projects={projectList}
                  hasProjectsBeforeFilter
                  hasActiveProjectFilter={false}
                  workspaceEntriesByKey={entries}
                  collapsedProjectKeys={options.collapsedProjectKeys ?? emptyCollapsedProjects}
                  onToggleProjectCollapsed={noopToggleProjectCollapsed}
                  shortcutIndexByWorkspaceKey={emptyShortcutIndex}
                />
                <FloatingPanelPortalHost />
              </PortalProvider>
            </ToastProvider>
          </QueryClientProvider>,
        );
      });
    }

    await renderWorkspaceList({ groupMode: "project" });
    // Project blocked row + independent unread ws-1 = 2; unselected 21st pinned row is hidden.
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      2,
    );
    // Offline host drops cached decision blocker, leaving only confirmed unread ws-1 -> 1.
    expect(
      selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOffline),
    ).toBe(1);

    // Collapsing the project hides proj-blocked while independent unread ws-1 still counts -> 1.
    await renderWorkspaceList({
      groupMode: "project",
      collapsedProjectKeys: new Set([projectViewKey]),
    });
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      1,
    );

    // Expanding pinned section via real Show more button exposes 21st pinned failed row -> 2.
    await act(async () => page.getByTestId("sidebar-pinned-show-more").click());
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      2,
    );

    // Collapsing pinned section via real section header hides 21st pinned failed row again -> 1 (unread only).
    await act(async () => page.getByTestId("sidebar-pinned-section-header").click());
    expect(useSidebarCollapsedSectionsStore.getState().collapsedPinned).toBe(true);
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      1,
    );

    // Switch to status mode: needs_input group visible (2), collapsing it hides proj-blocked (1).
    await renderWorkspaceList({ groupMode: "status" });
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      2,
    );
    await act(async () => {
      useSidebarCollapsedSectionsStore.getState().toggleWorkspaceGroupCollapsed("needs_input");
    });
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      1,
    );

    // Unmounting clears all published sources cleanly.
    await act(async () => {
      root.unmount();
    });
    expect(
      selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
    ).toBeUndefined();
    // Re-create root so afterEach unmount stays valid.
    root = createRoot(container);
  });

  it("ignores single-workspace cached restore before directory snapshot is ready and counts once directory is ready", async () => {
    const serverId = "cache-host";
    const project: ProjectDescriptor = {
      projectId: "proj-1",
      projectDisplayName: "Paseo",
      projectCustomName: null,
      projectRootPath: "/repo",
      projectKind: "git",
    };
    const failedWorkspace: WorkspaceDescriptor = {
      id: "ws-cached-failed",
      projectId: "proj-1",
      projectDisplayName: "Paseo",
      projectCustomName: null,
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached-failed",
      status: "failed",
      archivingAt: null,
      statusEnteredAt: null,
      createdAt: null,
      lastUserMessageAt: null,
      diffStat: null,
      scripts: [],
    };
    const allOnline: HostBlockerAvailability = {
      canHandlePermissions: () => true,
    };

    function ModelListBridge() {
      const model = useSidebarModel();
      return (
        <SidebarWorkspaceList
          groupMode={model.groupMode}
          workspaceGroups={model.workspaceGroups}
          projectIconTargets={model.projectIconTargets}
          pinnedGroups={model.pinnedGroups}
          projects={model.projects}
          hasProjectsBeforeFilter={model.hasProjectsBeforeFilter}
          hasActiveProjectFilter={model.resolvedProjectFilters.length > 0}
          hasAnyTopicsBeforeFilter={model.hasAnyTopicsBeforeFilter}
          hiddenNonTopicCount={model.hiddenNonTopicCount}
          hasMultipleTopicProjects={model.hasMultipleTopicProjects}
          topicFactsByWorkspaceKey={model.topicFactsByWorkspaceKey}
          workspaceEntriesByKey={model.workspaceEntriesByKey}
          collapsedProjectKeys={model.collapsedProjectKeys}
          onToggleProjectCollapsed={model.toggleProjectCollapsed}
          shortcutIndexByWorkspaceKey={model.shortcutModel.shortcutIndexByWorkspaceKey}
        />
      );
    }

    const hostStore = getHostRuntimeStore();
    const hostProfile = {
      serverId,
      label: "Cache Host",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const getHostsSpy = vi.spyOn(hostStore, "getHosts").mockReturnValue([hostProfile]);
    const demandSpy = vi.spyOn(hostStore, "acquireDirectoryDemand").mockReturnValue(() => {});
    try {
      // Seed single-workspace cached restore BEFORE directory snapshot is ready.
      await act(async () => {
        useSessionStore.getState().initializeSession(serverId, null);
        const session = useSessionStore.getState().sessions[serverId]!;
        useSessionStore.setState({
          sessions: {
            ...useSessionStore.getState().sessions,
            [serverId]: {
              ...session,
              hasHydratedWorkspaces: false,
              hasWorkspaceDirectorySnapshot: false,
              projects: new Map([[project.projectId, project]]),
              workspaces: new Map([[failedWorkspace.id, failedWorkspace]]),
            },
          },
        });
      });

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <PortalProvider>
                <SidebarModelProvider active>
                  <ModelListBridge />
                </SidebarModelProvider>
                <FloatingPanelPortalHost />
              </PortalProvider>
            </ToastProvider>
          </QueryClientProvider>,
        );
      });

      // Directory is not ready -> sidebar renders no row -> Dock badge count must stay empty.
      expect(
        within(container).queryByTestId(`sidebar-workspace-row-${serverId}:${failedWorkspace.id}`),
      ).toBeNull();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBeUndefined();

      // Full directory snapshot arrives -> sidebar renders the failed workspace row -> Dock count is 1.
      await act(async () => {
        const session = useSessionStore.getState().sessions[serverId]!;
        useSessionStore.setState({
          sessions: {
            ...useSessionStore.getState().sessions,
            [serverId]: {
              ...session,
              hasWorkspaceDirectorySnapshot: true,
              projects: new Map([[project.projectId, project]]),
              workspaces: new Map([[failedWorkspace.id, failedWorkspace]]),
            },
          },
        });
      });
      expect(
        within(container).getByTestId(`sidebar-workspace-row-${serverId}:${failedWorkspace.id}`),
      ).toBeTruthy();
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
      ).toBe(1);
    } finally {
      getHostsSpy.mockRestore();
      demandSpy.mockRestore();
    }
  });

  it("withdraws badge sources when RetainedPanelActivity suspends the sidebar and restores them when active", async () => {
    const serverId = "retained-host";
    const projectViewKey = "proj-retained";
    const allOnline: HostBlockerAvailability = {
      canHandlePermissions: () => true,
    };
    const placement: SidebarWorkspacePlacement = {
      workspaceKey: `${serverId}:ws-failed`,
      serverId,
      workspaceId: "ws-failed",
      projectViewKey,
      projectName: "Repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo/ws-failed",
      name: "ws-failed",
    };
    const entry: SidebarWorkspaceEntry = {
      ...placement,
      workspaceDirectory: "/repo/ws-failed",
      workspaceDirectoryLabel: "/repo/ws-failed",
      title: null,
      currentBranch: null,
      statusBucket: "failed",
      archivingAt: null,
      statusEnteredAt: null,
      diffStat: null,
      prHint: null,
      archiveHasUncommittedChanges: null,
      archiveUnpushedCommitCount: null,
      scripts: [],
      hasRunningScripts: false,
      blockers: [],
    };
    const unreadPlacement: SidebarWorkspacePlacement = {
      workspaceKey: `${serverId}:ws-1`,
      serverId,
      workspaceId: "ws-1",
      projectViewKey,
      projectName: "Repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      workspaceDirectory: "/repo/ws-1",
      name: "ws-1",
    };
    const unreadEntry: SidebarWorkspaceEntry = {
      ...unreadPlacement,
      workspaceDirectory: "/repo/ws-1",
      workspaceDirectoryLabel: "/repo/ws-1",
      title: null,
      currentBranch: null,
      statusBucket: "done",
      archivingAt: null,
      statusEnteredAt: null,
      diffStat: null,
      prHint: null,
      archiveHasUncommittedChanges: null,
      archiveUnpushedCommitCount: null,
      scripts: [],
      hasRunningScripts: false,
      blockers: [],
    };
    const project: SidebarProjectEntry = {
      viewKey: projectViewKey,
      projectName: "Repo",
      projectKind: "git",
      iconWorkingDir: "/repo",
      hosts: [
        {
          serverId,
          projectId: projectViewKey,
          iconWorkingDir: "/repo",
          worktreeSupport: "supported",
        },
      ],
      workspaces: [placement, unreadPlacement],
    };
    const entriesMap = new Map([
      [entry.workspaceKey, entry],
      [unreadEntry.workspaceKey, unreadEntry],
    ]);
    const pinnedGroups = createPinnedGroups([], [project]);
    const collapsedProjects = new Set<string>();
    const shortcutIndex = new Map<string, number>();
    seed({ [serverId]: [finishedAgent("done-agent", 5)] });

    const renderWithActivity = async (active: boolean) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <PortalProvider>
                <RetainedPanelActivity active={active}>
                  <SidebarWorkspaceList
                    groupMode="project"
                    workspaceGroups={[]}
                    projectIconTargets={[]}
                    pinnedGroups={pinnedGroups}
                    projects={[project]}
                    hasProjectsBeforeFilter
                    hasActiveProjectFilter={false}
                    workspaceEntriesByKey={entriesMap}
                    collapsedProjectKeys={collapsedProjects}
                    onToggleProjectCollapsed={noopToggleProjectCollapsed}
                    shortcutIndexByWorkspaceKey={shortcutIndex}
                  />
                </RetainedPanelActivity>
                <FloatingPanelPortalHost />
              </PortalProvider>
            </ToastProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderWithActivity(true);
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      2,
    );

    await renderWithActivity(false);
    expect(
      selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline),
    ).toBeUndefined();

    await renderWithActivity(true);
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState(), allOnline)).toBe(
      2,
    );
  });

  it("holds permission blockers after same-client reconnect until the permission directory confirms the new epoch", () => {
    const serverId = "reconnect-host";
    const client = { id: "same-client" } as never;
    const hostStore = getHostRuntimeStore();
    let epoch = 1;
    const getSnapshotSpy = vi.spyOn(hostStore, "getSnapshot").mockImplementation((id) => {
      if (id !== serverId) return null;
      return {
        connectionStatus: "online",
        client,
        clientGeneration: 3,
        connectionEpoch: epoch,
      } as never;
    });

    try {
      useSessionStore.getState().initializeSession(serverId, client);
      const session = useSessionStore.getState().sessions[serverId]!;
      useSessionStore.setState({
        sessions: {
          ...useSessionStore.getState().sessions,
          [serverId]: {
            ...session,
            client,
            clientGeneration: 3,
            agentDirectoryConfirmedSource: { clientGeneration: 3, connectionEpoch: 1 },
          },
        },
      });
      useSidebarActionableWorkspacesStore.getState().setVisibleRowSource("list", [
        {
          serverId,
          workspaceId: "ws-perm",
          archivingAt: null,
          statusBucket: "needs_input",
          hasPermissionBlocker: true,
        },
      ]);

      expect(
        selectMacDockBadgeCount(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toBe(1);

      // Reconnect online bumps connectionEpoch -> permission blocker is held until directory confirms epoch 2.
      epoch = 2;
      expect(
        selectMacDockBadgeCount(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toBeUndefined();

      // Directory refresh confirms epoch 2 -> permission blocker restores cleanly.
      useSessionStore
        .getState()
        .setAgentDirectoryConfirmedSource(serverId, { clientGeneration: 3, connectionEpoch: 2 });
      expect(
        selectMacDockBadgeCount(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toBe(1);
    } finally {
      getSnapshotSpy.mockRestore();
    }
  });

  it("keeps sidebar rows, status groups, and Dock in sync across connect, confirm, reconnect epoch bump, and offline", async () => {
    const serverId = "perm-live-host";
    const client = { id: "perm-live-client" } as never;
    const hostStore = getHostRuntimeStore();
    const listeners = new Set<() => void>();
    let runtimeState = {
      connectionStatus: "online" as "online" | "offline",
      client: client as unknown,
      clientGeneration: 1,
      connectionEpoch: 1,
    };
    const emitRuntime = () => {
      for (const listener of listeners) listener();
    };
    const hostProfile = {
      serverId,
      label: "Perm Live Host",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const project: ProjectDescriptor = {
      projectId: "proj-perm",
      projectDisplayName: "Paseo",
      projectCustomName: null,
      projectRootPath: "/repo",
      projectKind: "git",
    };
    const workspace: WorkspaceDescriptor = {
      id: "ws-perm-live",
      projectId: "proj-perm",
      projectDisplayName: "Paseo",
      projectCustomName: null,
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "perm-live",
      status: "needs_input",
      archivingAt: null,
      statusEnteredAt: null,
      createdAt: null,
      lastUserMessageAt: null,
      diffStat: null,
      scripts: [],
    };
    const permAgent = {
      ...finishedAgent("perm-agent", 1),
      serverId,
      workspaceId: workspace.id,
      status: "idle" as const,
      turn: TURN_LIVENESS_IDLE,
      requiresAttention: false,
      attentionReason: null,
      pendingPermissions: [
        {
          id: "perm-req-1",
          name: "exec_command",
          title: "Run deploy script",
          kind: "tool" as const,
          provider: "codex" as const,
        },
      ],
    } as unknown as Agent;
    const pendingPermissions = new Map([
      [
        `${permAgent.id}:perm-req-1`,
        {
          key: `${permAgent.id}:perm-req-1`,
          agentId: permAgent.id,
          request: permAgent.pendingPermissions[0]!,
        },
      ],
    ]);

    const getHostsSpy = vi.spyOn(hostStore, "getHosts").mockReturnValue([hostProfile]);
    const demandSpy = vi.spyOn(hostStore, "acquireDirectoryDemand").mockReturnValue(() => {});
    const getSnapshotSpy = vi
      .spyOn(hostStore, "getSnapshot")
      .mockImplementation((id) => (id === serverId ? (runtimeState as never) : null));
    const subscribeSpy = vi.spyOn(hostStore, "subscribe").mockImplementation((id, listener) => {
      if (id !== serverId) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    const subscribeAllSpy = vi.spyOn(hostStore, "subscribeAll").mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });

    let latestStatusGroupKeys: string[] = [];
    function ModelListBridge() {
      const model = useSidebarModel();
      latestStatusGroupKeys = model.workspaceGroups.map((group) => group.key);
      return (
        <SidebarWorkspaceList
          groupMode={model.groupMode}
          workspaceGroups={model.workspaceGroups}
          projectIconTargets={model.projectIconTargets}
          pinnedGroups={model.pinnedGroups}
          projects={model.projects}
          hasProjectsBeforeFilter={model.hasProjectsBeforeFilter}
          hasActiveProjectFilter={model.resolvedProjectFilters.length > 0}
          hasAnyTopicsBeforeFilter={model.hasAnyTopicsBeforeFilter}
          hiddenNonTopicCount={model.hiddenNonTopicCount}
          hasMultipleTopicProjects={model.hasMultipleTopicProjects}
          topicFactsByWorkspaceKey={model.topicFactsByWorkspaceKey}
          workspaceEntriesByKey={model.workspaceEntriesByKey}
          collapsedProjectKeys={model.collapsedProjectKeys}
          onToggleProjectCollapsed={model.toggleProjectCollapsed}
          shortcutIndexByWorkspaceKey={model.shortcutModel.shortcutIndexByWorkspaceKey}
        />
      );
    }

    const previousGroupMode = useSidebarViewStore.getState().groupMode;
    try {
      await act(async () => {
        useSidebarViewStore.setState({ groupMode: "status", hasExplicitGroupMode: true });
        useSessionStore.getState().initializeSession(serverId, client, 1);
        const session = useSessionStore.getState().sessions[serverId]!;
        useSessionStore.setState({
          sessions: {
            ...useSessionStore.getState().sessions,
            [serverId]: {
              ...session,
              client,
              clientGeneration: 1,
              agentDirectoryConfirmedSource: null,
              hasHydratedWorkspaces: true,
              hasWorkspaceDirectorySnapshot: true,
              projects: new Map([[project.projectId, project]]),
              workspaces: new Map([[workspace.id, workspace]]),
              agents: new Map([[permAgent.id, permAgent]]),
              pendingPermissions,
            },
          },
        });
      });

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <PortalProvider>
                <SidebarModelProvider active>
                  <ModelListBridge />
                </SidebarModelProvider>
                <FloatingPanelPortalHost />
              </PortalProvider>
            </ToastProvider>
          </QueryClientProvider>,
        );
      });

      const expectedKey = JSON.stringify([serverId, workspace.id]);
      const queryRowNeedsInputBadge = () =>
        within(container).queryByRole("status", { name: "Needs input" });

      // 1. Online epoch 1, BEFORE directory confirmation: row, status group, and Dock all hide stale permission.
      expect(queryRowNeedsInputBadge()).toBeNull();
      expect(latestStatusGroupKeys).not.toContain("needs_input");
      expect(
        selectMacDockBadgeWorkspaceKeys(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toEqual([]);

      // 2. Directory confirms (generation 1, epoch 1): row, status group, and Dock all activate together.
      await act(async () => {
        useSessionStore
          .getState()
          .setAgentDirectoryConfirmedSource(serverId, { clientGeneration: 1, connectionEpoch: 1 });
      });
      expect(queryRowNeedsInputBadge()).toBeTruthy();
      expect(latestStatusGroupKeys).toContain("needs_input");
      expect(
        selectMacDockBadgeWorkspaceKeys(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toEqual([expectedKey]);

      // 3. Same-client reconnect bumps epoch to 2: row, status group, and Dock all immediately drop cached permission.
      await act(async () => {
        runtimeState = { ...runtimeState, connectionEpoch: 2 };
        emitRuntime();
      });
      expect(queryRowNeedsInputBadge()).toBeNull();
      expect(latestStatusGroupKeys).not.toContain("needs_input");
      expect(
        selectMacDockBadgeWorkspaceKeys(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toEqual([]);

      // 4. Directory reconfirms epoch 2: row, status group, and Dock all immediately restore together.
      await act(async () => {
        useSessionStore
          .getState()
          .setAgentDirectoryConfirmedSource(serverId, { clientGeneration: 1, connectionEpoch: 2 });
      });
      expect(queryRowNeedsInputBadge()).toBeTruthy();
      expect(latestStatusGroupKeys).toContain("needs_input");
      expect(
        selectMacDockBadgeWorkspaceKeys(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toEqual([expectedKey]);

      // 5. Switch to project mode while confirmed -> WorkspaceStatusIndicator shows needs_input; going offline clears it too.
      await act(async () => {
        useSidebarViewStore.setState({ groupMode: "project", hasExplicitGroupMode: true });
      });
      expect(within(container).getByTestId("workspace-status-indicator-needs_input")).toBeTruthy();

      // 6. Host goes offline: project-mode row, status groups, and Dock all immediately clear together.
      await act(async () => {
        runtimeState = { ...runtimeState, connectionStatus: "offline", client: null };
        emitRuntime();
      });
      expect(within(container).queryByTestId("workspace-status-indicator-needs_input")).toBeNull();
      expect(latestStatusGroupKeys).not.toContain("needs_input");
      expect(
        selectMacDockBadgeWorkspaceKeys(
          useSidebarActionableWorkspacesStore.getState(),
          createRuntimeHostBlockerAvailability(),
        ),
      ).toEqual([]);
    } finally {
      useSidebarViewStore.setState({ groupMode: previousGroupMode });
      getHostsSpy.mockRestore();
      demandSpy.mockRestore();
      getSnapshotSpy.mockRestore();
      subscribeSpy.mockRestore();
      subscribeAllSpy.mockRestore();
    }
  });

  it("syncs stable workspace key sets via DesktopWindowBridge.setBadgeWorkspaceKeys across initial empty clear, same-count swaps, and legacy fallback", async () => {
    const previousDesktop = window.paseoDesktop;
    const setBadgeWorkspaceKeys = vi.fn(async () => {});
    const setBadgeCount = vi.fn(async () => {});
    const hostStore = getHostRuntimeStore();
    const getHostsSpy = vi.spyOn(hostStore, "getHosts").mockReturnValue([]);
    const demandSpy = vi.spyOn(hostStore, "acquireDirectoryDemand").mockReturnValue(() => {});

    const emptyServerIds: readonly string[] = [];
    function FaviconHarness() {
      useMacDockBadgeSync(emptyServerIds, true);
      return null;
    }

    try {
      window.paseoDesktop = {
        platform: "darwin",
        window: {
          getCurrentWindow: () => ({ setBadgeWorkspaceKeys, setBadgeCount }),
        },
      };

      // 1. Initial mount with empty sidebar sends [] to clear any stale OS badge.
      await act(async () => {
        root.render(<FaviconHarness />);
      });
      expect(setBadgeWorkspaceKeys.mock.calls).toEqual([[[]]]);
      expect(setBadgeCount).not.toHaveBeenCalled();

      // 2. One workspace becomes actionable -> sends [ws-1].
      await act(async () => {
        useSidebarActionableWorkspacesStore
          .getState()
          .setUnreadSource("unread", [{ serverId: "srv-a", workspaceId: "ws-1" }]);
      });
      expect(setBadgeWorkspaceKeys.mock.calls).toEqual([
        [[]],
        [[JSON.stringify(["srv-a", "ws-1"])]],
      ]);

      // 3. Equivalent set (same workspace duplicated from another source) does NOT re-send.
      await act(async () => {
        useSidebarActionableWorkspacesStore.getState().setVisibleRowSource("list", [
          {
            serverId: "srv-a",
            workspaceId: "ws-1",
            archivingAt: null,
            statusBucket: "failed",
            hasPermissionBlocker: false,
          },
        ]);
      });
      expect(setBadgeWorkspaceKeys).toHaveBeenCalledTimes(2);

      // 4. Same-count swap (1 -> 1: ws-1 replaced by ws-2) MUST send [ws-2].
      await act(async () => {
        const store = useSidebarActionableWorkspacesStore.getState();
        store.clearVisibleRowSource("list");
        store.setUnreadSource("unread", [{ serverId: "srv-a", workspaceId: "ws-2" }]);
      });
      expect(setBadgeWorkspaceKeys.mock.calls).toEqual([
        [[]],
        [[JSON.stringify(["srv-a", "ws-1"])]],
        [[JSON.stringify(["srv-a", "ws-2"])]],
      ]);

      // 5. Clearing back to empty sends [].
      await act(async () => {
        useSidebarActionableWorkspacesStore.getState().clearUnreadSource("unread");
      });
      expect(setBadgeWorkspaceKeys.mock.calls).toEqual([
        [[]],
        [[JSON.stringify(["srv-a", "ws-1"])]],
        [[JSON.stringify(["srv-a", "ws-2"])]],
        [[]],
      ]);

      // 6. Legacy desktop bridge without setBadgeWorkspaceKeys falls back to setBadgeCount.
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      const legacySetBadgeCount = vi.fn(async () => {});
      window.paseoDesktop = {
        platform: "darwin",
        window: {
          getCurrentWindow: () => ({ setBadgeCount: legacySetBadgeCount }),
        },
      };
      await act(async () => {
        root.render(<FaviconHarness />);
      });
      expect(legacySetBadgeCount.mock.calls).toEqual([[undefined]]);
      await act(async () => {
        useSidebarActionableWorkspacesStore
          .getState()
          .setUnreadSource("unread", [{ serverId: "srv-a", workspaceId: "ws-legacy" }]);
      });
      expect(legacySetBadgeCount.mock.calls).toEqual([[undefined], [1]]);
      await act(async () => {
        useSidebarActionableWorkspacesStore.getState().clearUnreadSource("unread");
      });
      expect(legacySetBadgeCount.mock.calls).toEqual([[undefined], [1], [undefined]]);
    } finally {
      window.paseoDesktop = previousDesktop;
      getHostsSpy.mockRestore();
      demandSpy.mockRestore();
    }
  });
});

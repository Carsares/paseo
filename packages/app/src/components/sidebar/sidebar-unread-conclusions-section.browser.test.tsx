import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { within } from "@testing-library/dom";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type { WorkspaceTopicReadSnapshot } from "@getpaseo/protocol/messages";
import { queryClient as sharedQueryClient } from "@/data/query-client";
import { i18n as testI18n } from "@/i18n/i18next";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useDecisionRecoveryStore, useDraftStore } from "@/stores/draft-store";
import { createWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { findPaneContainingTab } from "@/stores/workspace-layout-actions";
import {
  navigateToWorkspace,
  type NavigateToWorkspaceDeps,
} from "@/stores/navigation-active-workspace-store/navigation";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import { resolveNavigateToAgent } from "@/utils/navigate-to-agent/resolve";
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

  it("reaches a verified reply when a newer conversation only has a navigation address", async () => {
    const newest = topicMain("offline-newest", "pending", 4);
    const alsoOffline = topicMain("offline-middle", "also-pending", 3);
    const older = topicMain("loading-older", "becomes-ready", 2);
    const { serverId, agent } = older;
    const agentKey = buildTopicAgentKey(serverId, agent.id);
    const newestKey = buildTopicAgentKey(newest.serverId, newest.agent.id);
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
      [alsoOffline.serverId]: [alsoOffline.agent],
      [serverId]: [agent],
    });
    enableTopicRead(newest);
    enableTopicRead(alsoOffline);
    enableTopicRead(older, false);
    const store = useTopicStreamViewStore.getState();
    store.setViewMode(newestKey, "timeline");
    try {
      renderSection();
      await openUnread();
      expect(navigateToAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId: newest.serverId }),
      );
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[newestKey],
      ).toBeUndefined();
      expect(sharedQueryClient.getQueryData(key)).toBeUndefined();

      act(() => sharedQueryClient.setQueryData(key, snapshot));
      expect(within(container).getByText("3")).toBeTruthy();

      enableTopicRead(older);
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
      expect(useTopicStreamViewStore.getState().viewModeByAgentKey[newestKey]).toBe("topics");
      expect(within(container).getByText("3")).toBeTruthy();
      expect(
        useSessionStore.getState().sessions[newest.serverId]?.agents.get(newest.agent.id)
          ?.requiresAttention,
      ).toBe(true);
      act(() => sharedQueryClient.setQueryData(key, { ...snapshot, watermarkSeq: 2, revision: 3 }));
      expect(within(container).getByText("2")).toBeTruthy();
    } finally {
      const target = useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey];
      if (target) store.acknowledgeScrollToTopic(agentKey, target.requestId);
      store.setViewMode(newestKey, "timeline");
      store.setViewMode(agentKey, "timeline");
      act(() => sharedQueryClient.removeQueries({ queryKey: key, exact: true }));
    }
  });

  it("cycles through conversation addresses when both hosts lack a verified reply", async () => {
    const newest = topicMain("offline-a", "same-agent", 5);
    const older = topicMain("offline-b", "same-agent", 3);
    seed({ [newest.serverId]: [newest.agent], [older.serverId]: [older.agent] });
    enableTopicRead(newest);
    enableTopicRead(older);
    renderSection();
    for (const { serverId, agent } of [newest, older, newest]) {
      await act(async () => page.getByTestId("sidebar-unread-conclusions-section").click());
      expect(navigateToAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId, agentId: agent.id }),
      );
      const agentKey = buildTopicAgentKey(serverId, agent.id);
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey],
      ).toBeUndefined();
      expect(
        useSessionStore.getState().sessions[serverId]?.agents.get(agent.id)?.requiresAttention,
      ).toBe(true);
    }
    expect(within(container).getByText("2")).toBeTruthy();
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
});

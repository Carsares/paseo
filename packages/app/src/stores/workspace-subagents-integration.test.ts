import AsyncStorage from "@react-native-async-storage/async-storage";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { useBurstDraft } from "@/composer/burst/model";
import { agentBurstScope } from "@/composer/submit";
import { prepareWorkspaceTab } from "@/utils/prepare-workspace-tab";
import { queryClient } from "@/data/query-client";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import {
  buildDecisionRecoveryScope,
  decisionRecoveryHydrated,
  useDecisionRecoveryStore,
  useDraftStore,
} from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import {
  openPreferredWorkspaceTarget,
  openWorkspaceTargetBeside,
} from "@/workspace-tabs/open-beside";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  parentAddressLabels,
  RESIDENT_AGENT_LABEL,
  RESIDENT_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkspaceTabSnapshot,
  deriveWorkspaceAgentVisibility,
  type WorkspaceAgentVisibility,
} from "@/workspace-tabs/agent-visibility";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  areSubagentDraftStoresHydrated,
  subscribeToSubagentDraftHydration,
} from "@/workspace-tabs/subagent-preview";
import { selectSubagentsForParent } from "@/subagents/select";
import { findPaneById, findPaneContainingTab } from "./workspace-layout-actions";
import { createWorkspaceLayoutStore, useWorkspaceLayoutStore } from "./workspace-layout-store";
import { useSessionStore, type Agent } from "./session-store";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";

vi.mock("@react-native-async-storage/async-storage", () => {
  const storage = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        storage.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        storage.delete(key);
      }),
    },
  };
});

const SERVER_ID = "server-1";
const WORKSPACE_ID = "ws-main";
const WORKSPACE_DIRECTORY = "/repo/worktree";

const AGENT_TIMESTAMP = new Date("2026-04-21T10:00:00.000Z");

const AGENT_DEFAULTS: Agent = {
  serverId: SERVER_ID,
  id: "agent",
  provider: "codex",
  status: "idle",
  turn: { phase: "idle", cancellationRequestId: null },
  createdAt: AGENT_TIMESTAMP,
  updatedAt: AGENT_TIMESTAMP,
  lastUserMessageAt: null,
  lastActivityAt: AGENT_TIMESTAMP,
  capabilities: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  },
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  persistence: null,
  runtimeInfo: undefined,
  lastUsage: undefined,
  lastError: null,
  title: "Agent",
  cwd: WORKSPACE_DIRECTORY,
  workspaceId: WORKSPACE_ID,
  model: null,
  thinkingOptionId: undefined,
  requiresAttention: false,
  attentionReason: null,
  attentionTimestamp: null,
  archivedAt: null,
  parentAgentId: null,
  labels: {},
  projectPlacement: null,
};

function makeAgent(input: Partial<Agent> & Pick<Agent, "id">): Agent {
  const agent = { ...AGENT_DEFAULTS, ...input };
  return {
    ...normalizeAgentSnapshot(projectAgentSnapshot(agent), SERVER_ID),
    projectPlacement: agent.projectPlacement,
  };
}

function initializeAgents(agents: Agent[]): void {
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, new Map(agents.map((agent) => [agent.id, agent])));
}

function appendAgent(agent: Agent): void {
  useSessionStore.getState().setAgents(SERVER_ID, (agents) => {
    const nextAgents = new Map(agents);
    nextAgents.set(agent.id, agent);
    return nextAgents;
  });
}

function deriveVisibilityFromSession(): WorkspaceAgentVisibility {
  const sessionAgents = useSessionStore.getState().sessions[SERVER_ID]?.agents ?? new Map();
  return deriveWorkspaceAgentVisibility({
    sessionAgents,
    workspaceId: WORKSPACE_ID,
  });
}

function reconcileWorkspaceTabs(workspaceKey: string, visibility: WorkspaceAgentVisibility): void {
  useWorkspaceLayoutStore.getState().reconcileTabs(
    workspaceKey,
    buildWorkspaceTabSnapshot({
      agentVisibility: visibility,
      agentsHydrated: true,
      terminalsHydrated: true,
      knownTerminalIds: [],
      standaloneTerminalIds: [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    }),
  );
}

function getWorkspaceAgentTabIds(workspaceKey: string): string[] {
  return useWorkspaceLayoutStore
    .getState()
    .getWorkspaceTabs(workspaceKey)
    .filter((tab) => tab.target.kind === "agent")
    .map((tab) => tab.tabId);
}

afterEach(() => {
  useSessionStore.getState().clearSession(SERVER_ID);
  useWorkspaceLayoutStore.setState({
    layoutByWorkspace: {},
    splitSizesByWorkspace: {},
    pinnedAgentIdsByWorkspace: {},
    hiddenAgentIdsByWorkspace: {},
  });
});

describe("workspace subagents integration", () => {
  it("keeps a child ingested before its parent out of auto-tabs, then exposes it in the parent section", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "parent-agent" }),
      title: "Child agent",
    });
    const parent = makeAgent({
      id: "parent-agent",
      title: "Parent agent",
    });

    initializeAgents([child]);

    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual([]);

    appendAgent(parent);

    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_parent-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-agent",
        },
        new Set(),
      ).map((row) => row.id),
    ).toEqual(["child-agent"]);

    appendAgent({
      ...child,
      labels: {
        ...child.labels,
        [RESIDENT_AGENT_LABEL]: "true",
        [RESIDENT_ROLE_LABEL]: "Reviewer",
      },
    });
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());
    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_parent-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        { serverId: SERVER_ID, parentAgentId: "parent-agent" },
        new Set(),
      ),
    ).toMatchObject([{ id: "child-agent", resident: { role: "Reviewer" } }]);
  });

  it("moves a detached child out of the parent section and back into normal workspace tabs", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const parent = makeAgent({
      id: "parent-agent",
      title: "Parent agent",
    });
    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "parent-agent" }),
      title: "Child agent",
    });

    initializeAgents([parent, child]);
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_parent-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-agent",
        },
        new Set(),
      ).map((row) => row.id),
    ).toEqual(["child-agent"]);

    appendAgent(makeAgent({ ...child, labels: {} }));
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual([
      "agent_parent-agent",
      "agent_child-agent",
    ]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-agent",
        },
        new Set(),
      ),
    ).toEqual([]);
  });

  it("auto-opens a cross-workspace child while retaining it in the parent section", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const parent = makeAgent({
      id: "parent-agent",
      workspaceId: "ws-parent",
      title: "Parent agent",
    });
    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: parent.id }),
      title: "Cross-workspace child",
    });

    initializeAgents([parent, child]);
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_child-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: parent.id,
        },
        new Set(),
      ).map((row) => row.id),
    ).toEqual([child.id]);
  });

  it("opens a subagent in Explorer when Explorer is preferred", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const parent = makeAgent({
      id: "parent-agent",
      title: "Parent agent",
    });
    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: parent.id }),
      title: "Child agent",
    });

    initializeAgents([parent, child]);
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    const store = useWorkspaceLayoutStore.getState();
    const paneId = store.showExplorerSidebar(workspaceKey!) as string;
    const tabId = store.openTab({
      workspaceKey: workspaceKey!,
      target: { kind: "agent", agentId: child.id },
      intent: "reveal",
      parentTabId: `agent_${parent.id}`,
      placement: { mode: "prefer", paneId },
    });

    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey!];
    const explorerSidebarPaneId = state.explorerSidebarPaneIdByWorkspace[workspaceKey!];

    expect(explorerSidebarPaneId).toBeTruthy();
    expect(findPaneContainingTab(layout.root, tabId!)?.id).toBe(explorerSidebarPaneId);
    expect(findPaneById(layout.root, explorerSidebarPaneId!)?.hidden).toBeUndefined();
    expect(layout.focusedPaneId).toBe("main");
  });

  it("opens a provider subagent in Explorer when Explorer is preferred", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const store = useWorkspaceLayoutStore.getState();
    const paneId = store.showExplorerSidebar(workspaceKey!) as string;
    const tabId = store.openTab({
      workspaceKey: workspaceKey!,
      target: { kind: "provider_subagent", parentAgentId: "parent-agent", subagentId: "task-1" },
      intent: "reveal",
      parentTabId: "agent_parent-agent",
      placement: { mode: "prefer", paneId },
    });

    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey!];
    const explorerSidebarPaneId = state.explorerSidebarPaneIdByWorkspace[workspaceKey!];

    expect(explorerSidebarPaneId).toBeTruthy();
    expect(findPaneContainingTab(layout.root, tabId!)?.id).toBe(explorerSidebarPaneId);
    expect(findPaneById(layout.root, explorerSidebarPaneId!)?.hidden).toBeUndefined();
    expect(layout.focusedPaneId).toBe("main");
  });
  it("shares a preview across topic, track, and sidebar navigation and saves it after a send or split", async () => {
    await useDraftStore.persist.rehydrate();
    const workspaceKey = `${SERVER_ID}:${WORKSPACE_ID}`;
    initializeAgents([
      makeAgent({ id: "root" }),
      ...["topic", "track", "sidebar", "sent", "split"].map((id) =>
        makeAgent({ id, labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "root" }) }),
      ),
    ]);
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, true);
    const store = useWorkspaceLayoutStore.getState();
    store.setLayoutMode("split-panes");
    const openTopic = (targetAgentId: string) =>
      openSubagentFromTopic({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        targetAgentId,
        mainAgentId: "root",
        topicKey: "topic:test",
        location: "side",
      });
    const durableTabIds = async () => {
      const stored = await AsyncStorage.getItem("workspace-layout-state");
      const root = JSON.parse(stored ?? "{}").state?.layoutByWorkspace?.[workspaceKey]?.root;
      function collect(node: typeof root): string[] {
        if (!node) return [];
        return node.kind === "pane" ? node.pane.tabIds : node.group.children.flatMap(collect);
      }
      return collect(root);
    };
    const topic = openTopic("topic");
    expect(topic).toBeTruthy();
    expect(await durableTabIds()).not.toContain(topic);
    const track = openPreferredWorkspaceTarget({
      workspaceKey,
      target: { kind: "agent", agentId: "track" },
      source: "subagents",
      preferences: {
        subagents: false,
        explorerFiles: false,
        diffs: false,
        chatFiles: false,
        diffFiles: false,
      },
    });
    expect(track).toBeTruthy();
    expect(getWorkspaceAgentTabIds(workspaceKey)).toEqual([track]);
    prepareWorkspaceTab(
      {
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        target: { kind: "agent", agentId: "sidebar" },
        asTab: true,
        subagentPreview: true,
      },
      { openTab: store.openTab },
    );
    expect(getWorkspaceAgentTabIds(workspaceKey)).toEqual(["agent_sidebar"]);
    expect(await durableTabIds()).not.toContain("agent_sidebar");
    const sent = openTopic("sent");
    expect(getWorkspaceAgentTabIds(workspaceKey)).toEqual([sent]);
    createMessageSubmissionWriter(SERVER_ID).accept("sent", "accepted");
    expect(await durableTabIds()).toContain(sent);
    const split = openTopic("split");
    expect(await durableTabIds()).not.toContain(split);
    expect(
      openWorkspaceTargetBeside({ workspaceKey, target: { kind: "agent", agentId: "split" } }),
    ).toBe(split);
    expect(await durableTabIds()).toEqual(expect.arrayContaining([sent, split]));
  });

  it("gently prunes oldest restored tabs and protects work from both cleanup commands", async () => {
    await useDraftStore.persist.rehydrate();
    const workspaceKey = `${SERVER_ID}:${WORKSPACE_ID}`;
    const protectedIds = [
      "root",
      "fixed",
      "attachment",
      "text",
      "running",
      "permission",
      "focused",
    ];
    const childIds = [...protectedIds.slice(1), "old-1", "old-2", "recent", "manual"];
    initializeAgents([
      makeAgent({ id: "root" }),
      ...childIds.map((id) =>
        makeAgent({
          id,
          labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "root" }),
          status: id === "running" ? "running" : "idle",
          attentionReason: id === "permission" ? "permission" : null,
        }),
      ),
    ]);
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, true);
    const draftKey = (agentId: string) => buildDraftStoreKey({ serverId: SERVER_ID, agentId });
    useDraftStore.getState().saveDraftInput({
      draftKey: draftKey("attachment"),
      draft: {
        text: "",
        attachments: [{ kind: "quote", id: "draft-quote", text: "unsent reference" }],
      },
    });
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey: draftKey("text"), draft: { text: "unsent", attachments: [] } });
    const store = useWorkspaceLayoutStore.getState();
    store.setLayoutMode("single-pane");
    const open = (agentId: string) =>
      store.openTab({ workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" })!;
    const tabs = Object.fromEntries(["root", ...childIds, "unknown"].map((id) => [id, open(id)]));
    store.keepSubagentTab(workspaceKey, tabs.fixed);
    store.focusTab(workspaceKey, tabs.focused);
    const tabIds = () => getWorkspaceAgentTabIds(workspaceKey);
    const snapshot = {
      ...buildWorkspaceTabSnapshot({
        agentVisibility: deriveVisibilityFromSession(),
        agentsHydrated: true,
        terminalsHydrated: false,
        knownTerminalIds: [],
        standaloneTerminalIds: [],
        hasActivePendingTerminalCreate: false,
        hasActivePendingDraftCreate: false,
      }),
      completedSubagentCleanup: { mainAgentId: "root" },
    };
    store.closeCompletedSubagentTabs(workspaceKey, "main", "root");
    expect(tabIds()).toEqual(
      expect.arrayContaining([...protectedIds, "unknown"].map((id) => tabs[id])),
    );
    for (const id of ["old-1", "old-2", "recent", "manual"]) open(id);
    const recent = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    store.focusTab(workspaceKey, tabs["old-1"]);
    store.focusTab(workspaceKey, tabs.focused);
    recent.mockRestore();
    store.reconcileTabs(workspaceKey, snapshot);
    expect(tabIds()).toHaveLength(8);
    expect(tabIds()).toEqual(
      expect.arrayContaining([...protectedIds, "old-1"].map((id) => tabs[id])),
    );
    expect(
      useSessionStore.getState().sessions[SERVER_ID].agents.get("old-2")?.archivedAt,
    ).toBeNull();
  });

  it("waits for delayed approval drafts before reclaiming the oldest eligible restored tab", async () => {
    await Promise.all([useDraftStore.persist.rehydrate(), decisionRecoveryHydrated]);
    const workspaceKey = `${SERVER_ID}:${WORKSPACE_ID}`;
    const decisionAgentId = "decision";
    const eligibleOldest = "oldest-eligible";
    const childIds = [
      decisionAgentId,
      eligibleOldest,
      ...Array.from({ length: 6 }, (_, i) => `newer-${i}`),
    ];
    initializeAgents([
      makeAgent({ id: "root" }),
      ...childIds.map((id) =>
        makeAgent({ id, labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "root" }) }),
      ),
    ]);
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, true);
    const layout = createWorkspaceLayoutStore(undefined, {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    }).getState();
    layout.setLayoutMode("single-pane");
    let selectedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => ++selectedAt);
    try {
      for (const agentId of [...childIds, "root"]) {
        layout.openTab({ workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" });
      }
    } finally {
      clock.mockRestore();
    }
    const tabIds = () =>
      layout
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.tabId);
    const snapshot = {
      ...buildWorkspaceTabSnapshot({
        agentVisibility: deriveVisibilityFromSession(),
        agentsHydrated: true,
        terminalsHydrated: false,
        knownTerminalIds: [],
        standaloneTerminalIds: [],
        hasActivePendingTerminalCreate: false,
        hasActivePendingDraftCreate: false,
      }),
      completedSubagentCleanup: { mainAgentId: "root" },
    };
    const scope = buildDecisionRecoveryScope(SERVER_ID, WORKSPACE_ID, decisionAgentId);
    const approval = {
      recoveryId: "recover-approval",
      topicKey: "topic:approval",
      promptPreview: "Approval needed",
      routeMode: "auto" as const,
      decisionContext: { kind: "task_blocking_question" as const, question: "Approve?" },
    };
    const retiredDecisionDraftKey = `topic:${JSON.stringify([
      SERVER_ID,
      WORKSPACE_ID,
      decisionAgentId,
      "topic:approval",
      true,
    ])}:recovery:${approval.recoveryId}`;
    const legacyDecisionKey = `decision:${decisionAgentId}`;
    const normalDraftKey = buildDraftStoreKey({ serverId: SERVER_ID, agentId: eligibleOldest });
    const delayedRead = Promise.withResolvers<string>();
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => delayedRead.promise);
    const hydration = useDraftStore.persist.rehydrate();
    const unsubscribe = subscribeToSubagentDraftHydration(() => {
      if (areSubagentDraftStoresHydrated()) layout.reconcileTabs(workspaceKey, snapshot);
    });
    const originalTabs = tabIds();
    try {
      expect(areSubagentDraftStoresHydrated()).toBe(false);
      expect(originalTabs).toHaveLength(9);
      layout.reconcileTabs(workspaceKey, snapshot);
      expect(tabIds()).toEqual(originalTabs);

      useDecisionRecoveryStore.setState({ byScope: { [scope]: [approval] } });
      delayedRead.resolve(
        JSON.stringify({
          state: {
            drafts: {
              [retiredDecisionDraftKey]: {
                input: { text: "Old decision text", attachments: [] },
                updatedAt: 1,
                lifecycle: "active",
                version: 1,
              },
              [legacyDecisionKey]: {
                input: { text: "Legacy decision text", attachments: [] },
                updatedAt: 1,
                lifecycle: "active",
                version: 1,
              },
              [normalDraftKey]: {
                input: { text: "Normal user draft", attachments: [] },
                updatedAt: 2,
                lifecycle: "active",
                version: 1,
              },
            },
          },
          version: 5,
        }),
      );
      await hydration;
      // Persisted decision recovery records remain untouched on disk, do NOT block cleanup of
      // decisionAgentId, while normal drafts still protect eligibleOldest.
      expect(useDecisionRecoveryStore.getState().byScope[scope]).toEqual([approval]);
      expect(useDraftStore.getState().getDraftInput(retiredDecisionDraftKey)?.text).toBe(
        "Old decision text",
      );
      expect(tabIds()).toEqual(
        originalTabs.filter((tabId) => tabId !== `agent_${decisionAgentId}`),
      );
    } finally {
      unsubscribe();
      delayedRead.resolve(JSON.stringify({ state: { drafts: {} }, version: 5 }));
      await hydration;
      useDraftStore.setState({ drafts: {} });
      useDecisionRecoveryStore.getState().remove(scope, approval.recoveryId);
    }
  });

  it("protects staged Burst drafts after the setting turns off and still reuses and reclaims clean sibling tabs", async () => {
    await useDraftStore.persist.rehydrate();
    const workspaceKey = `${SERVER_ID}:${WORKSPACE_ID}`;
    const burstAgentId = "burst-draft";
    const previewAgents = ["preview-one", "preview-two"];
    const oldAgents = Array.from({ length: 7 }, (_, index) => `settled-${index}`);
    initializeAgents([
      makeAgent({ id: "root" }),
      ...[burstAgentId, ...previewAgents, ...oldAgents].map((id) =>
        makeAgent({ id, labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "root" }) }),
      ),
    ]);
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, true);
    const actions: Pick<ReturnType<typeof useBurstDraft<never>>, "stage" | "reset">[] = [];
    function BurstDraft() {
      actions.push(useBurstDraft<never>(agentBurstScope(SERVER_ID, burstAgentId)));
      return null;
    }
    renderToString(createElement(BurstDraft));
    const draft = actions[0];
    const previousSettings = queryClient.getQueryData(APP_SETTINGS_QUERY_KEY);
    const layout = createWorkspaceLayoutStore(undefined, {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    }).getState();
    layout.setLayoutMode("single-pane");
    const open = (agentId: string, subagentPreview = false) =>
      layout.openTab({
        workspaceKey,
        target: { kind: "agent", agentId },
        intent: "reveal",
        subagentPreview,
      })!;
    const tabIds = () =>
      layout
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.tabId);

    try {
      queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, { burstDraftEnabled: true });
      draft.stage({ text: "unsent second part", attachments: [] });
      const previewOne = open(previewAgents[0], true);
      expect(
        layout.getWorkspaceTabs(workspaceKey).find((tab) => tab.tabId === previewOne),
      ).toHaveProperty("subagentPreview", true);
      queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, { burstDraftEnabled: false });
      const root = open("root");
      const burst = open(burstAgentId, true);
      expect(
        layout.getWorkspaceTabs(workspaceKey).find((tab) => tab.tabId === burst),
      ).not.toHaveProperty("subagentPreview");
      const previewTwo = open(previewAgents[1], true);
      expect(tabIds()).toContain(burst);
      expect(tabIds()).toContain(previewTwo);
      expect(tabIds()).not.toContain(previewOne);

      oldAgents.forEach((agentId) => open(agentId));
      layout.focusTab(workspaceKey, root);
      const snapshot = buildWorkspaceTabSnapshot({
        agentVisibility: deriveVisibilityFromSession(),
        agentsHydrated: true,
        terminalsHydrated: false,
        knownTerminalIds: [],
        standaloneTerminalIds: [],
        hasActivePendingTerminalCreate: false,
        hasActivePendingDraftCreate: false,
      });
      layout.reconcileTabs(workspaceKey, {
        ...snapshot,
        completedSubagentCleanup: { mainAgentId: "root" },
      });
      expect(tabIds()).toHaveLength(8);
      expect(tabIds()).toContain(burst);

      layout.closeCompletedSubagentTabs(workspaceKey, "main", "root");
      expect(tabIds()).toEqual(expect.arrayContaining([root, burst]));
      expect(tabIds()).toHaveLength(2);
    } finally {
      draft.reset();
      if (previousSettings === undefined) {
        queryClient.removeQueries({ queryKey: APP_SETTINGS_QUERY_KEY, exact: true });
      } else {
        queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, previousSettings);
      }
    }
  });
});

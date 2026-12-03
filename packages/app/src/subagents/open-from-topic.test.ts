import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  bindTopicReturnAnchorToTab,
  openSubagentFromTopic,
  returnFromSubagentToTopic,
  topicDetailTabKey,
} from "./open-from-topic";

vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("@/stores/navigation-active-workspace-store", () => ({ navigateToWorkspace: vi.fn() }));

function seedHostAgent(
  serverId: string,
  agentId: string,
  workspaceId: string | undefined,
  hydrated = true,
) {
  const sessionStore = useSessionStore.getState();
  sessionStore.initializeSession(serverId, null as never);
  sessionStore.setHasHydratedAgents(serverId, hydrated);
  if (agentId) {
    sessionStore.setAgents(
      serverId,
      new Map<string, Agent>([
        [
          agentId,
          {
            serverId,
            id: agentId,
            provider: "codex",
            status: "idle",
            turn: { phase: "idle", cancellationRequestId: null },
            createdAt: new Date("2026-04-20T00:00:00.000Z"),
            updatedAt: new Date("2026-04-20T00:00:00.000Z"),
            lastUserMessageAt: null,
            lastActivityAt: new Date("2026-04-20T00:00:00.000Z"),
            cwd: "/repo",
            workspaceId,
            title: agentId,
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
            lastError: null,
            model: null,
            requiresAttention: false,
            attentionReason: null,
            attentionTimestamp: null,
            archivedAt: null,
            parentAgentId: null,
            labels: {},
            projectPlacement: null,
          },
        ],
      ]),
    );
  }
}

describe("returnFromSubagentToTopic", () => {
  beforeEach(() => {
    vi.mocked(navigateToAgent).mockClear();
    vi.mocked(navigateToWorkspace).mockClear();
    useSessionStore.setState({ sessions: {} });
    useTopicStreamViewStore.setState({
      viewModeByAgentKey: {},
      returnTopicAnchorByAgentKey: {},
      pendingScrollTopicByAgentKey: {},
    });
  });
  it("keeps a cross-host return request in its originating workspace", () => {
    openSubagentFromTopic({
      serverId: "source-host",
      workspaceId: "source-workspace",
      targetServerId: "specialist-host",
      targetAgentId: "specialist",
      mainAgentId: "main",
      topicKey: "msg:root",
      rootMessageId: "root",
    });
    expect(navigateToAgent).toHaveBeenLastCalledWith({
      serverId: "specialist-host",
      workspaceId: undefined,
      agentId: "specialist",
      asTab: true,
    });
    expect(returnFromSubagentToTopic("specialist-host", "specialist")).toBe(true);

    const mainKey = buildTopicAgentKey("source-host", "main");
    const store = useTopicStreamViewStore.getState();
    expect(store.viewModeByAgentKey[mainKey]).toBe("topics");
    expect(store.pendingScrollTopicByAgentKey[mainKey]).toMatchObject({
      workspaceId: "source-workspace",
      topicKey: "msg:root",
      rootMessageId: "root",
    });
    expect(navigateToWorkspace).toHaveBeenLastCalledWith({
      serverId: "source-host",
      workspaceId: "source-workspace",
      target: { kind: "agent", agentId: "main" },
      asTab: true,
    });
    expect(returnFromSubagentToTopic("specialist-host", "specialist")).toBe(false);
  });

  it("updates a reused detail tab and returns each independent detail to its own source tab", () => {
    const workspace = { serverId: "host", workspaceId: "topic-return" };
    const workspaceKey = buildWorkspaceTabPersistenceKey(workspace)!;
    const layout = useWorkspaceLayoutStore.getState();
    layout.setLayoutMode("split-panes");
    const mainTarget = { kind: "agent", agentId: "main" } as const;
    const childTarget = { kind: "agent", agentId: "child" } as const;
    const addTab = (target: typeof mainTarget | typeof childTarget) =>
      layout.openTab({ workspaceKey, target, intent: "new" })!;
    const sourceA = addTab(mainTarget);
    const sourceB = addTab(mainTarget);
    const open = (parentTabId: string, topicKey: string) =>
      openSubagentFromTopic({
        ...workspace,
        parentTabId,
        topicKey,
        mainAgentId: mainTarget.agentId,
        targetAgentId: childTarget.agentId,
        location: "main",
      });
    const detailA = open(sourceA, "msg:old")!;
    expect(open(sourceA, "msg:updated")).toBe(detailA);

    const detailB = addTab(childTarget);
    layout.reorderTabsInPane(workspaceKey, "main", [sourceA, sourceB, detailB, detailA]);
    expect(open(sourceB, "msg:other")).toBe(detailB);
    const mainKey = buildTopicAgentKey(workspace.serverId, mainTarget.agentId);
    const returnFrom = (tabId: string) =>
      returnFromSubagentToTopic(workspace.serverId, childTarget.agentId, { ...workspace, tabId });
    const pendingScroll = () =>
      useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey];
    const focusedTab = () => {
      const current = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
      return current?.focusedPaneId
        ? findPaneById(current.root, current.focusedPaneId)?.focusedTabId
        : null;
    };

    expect(returnFrom(detailA)).toBe(true);
    expect(pendingScroll()).toMatchObject({ tabId: sourceA, topicKey: "msg:updated" });
    expect(focusedTab()).toBe(sourceA);
    expect(returnFrom(detailA)).toBe(false);
    expect(returnFrom(detailB)).toBe(true);
    expect(pendingScroll()).toMatchObject({ tabId: sourceB, topicKey: "msg:other" });
    expect(focusedTab()).toBe(sourceB);
  });

  it("navigates a same-host migrated subagent to its current workspace and returns to the originating topic and source tab", () => {
    const serverId = "same-host";
    const originWorkspaceId = "ws-origin";
    const migratedWorkspaceId = "ws-migrated";
    const originWorkspaceKey = buildWorkspaceTabPersistenceKey({
      serverId,
      workspaceId: originWorkspaceId,
    })!;
    const migratedWorkspaceKey = buildWorkspaceTabPersistenceKey({
      serverId,
      workspaceId: migratedWorkspaceId,
    })!;
    const layout = useWorkspaceLayoutStore.getState();
    layout.setLayoutMode("split-panes");
    const sourceTabA = layout.openTab({
      workspaceKey: originWorkspaceKey,
      target: { kind: "agent", agentId: "main" },
      intent: "new",
    })!;
    const sourceTabB = layout.openTab({
      workspaceKey: originWorkspaceKey,
      target: { kind: "agent", agentId: "main" },
      intent: "new",
    })!;
    expect(sourceTabB).not.toBe(sourceTabA);

    seedHostAgent(serverId, "migrated-subagent", migratedWorkspaceId);

    const openedInOrigin = openSubagentFromTopic({
      serverId,
      workspaceId: originWorkspaceId,
      targetServerId: serverId,
      targetAgentId: "migrated-subagent",
      mainAgentId: "main",
      topicKey: "task:T-42",
      taskId: "T-42",
      rootMessageId: "root-42",
      promptPreview: "Migrated specialist topic",
      parentTabId: sourceTabA,
      location: "main",
    });

    expect(openedInOrigin).toBeNull();
    expect(
      layout
        .getWorkspaceTabs(originWorkspaceKey)
        .some((tab) => tab.target.kind === "agent" && tab.target.agentId === "migrated-subagent"),
    ).toBe(false);
    expect(navigateToAgent).toHaveBeenCalledExactlyOnceWith({
      serverId,
      agentId: "migrated-subagent",
      workspaceId: migratedWorkspaceId,
      asTab: true,
    });

    // Simulate landing in the migrated workspace tab and binding the pending return anchor.
    const migratedTabId = layout.openTab({
      workspaceKey: migratedWorkspaceKey,
      target: { kind: "agent", agentId: "migrated-subagent" },
      intent: "new",
    })!;
    const migratedDetail = {
      serverId,
      workspaceId: migratedWorkspaceId,
      tabId: migratedTabId,
    };
    const migratedTabKey = topicDetailTabKey(
      useWorkspaceLayoutStore.getState(),
      migratedDetail,
      "migrated-subagent",
    )!;
    const pendingAnchor =
      useTopicStreamViewStore.getState().returnTopicAnchorByAgentKey[
        buildTopicAgentKey(serverId, "migrated-subagent")
      ]!;
    expect(pendingAnchor).toMatchObject({
      serverId,
      workspaceId: originWorkspaceId,
      mainAgentId: "main",
      sourceTabId: sourceTabA,
      topicKey: "task:T-42",
    });
    bindTopicReturnAnchorToTab(serverId, "migrated-subagent", migratedTabKey, pendingAnchor);

    expect(returnFromSubagentToTopic(serverId, "migrated-subagent", migratedDetail)).toBe(true);

    const mainKey = buildTopicAgentKey(serverId, "main");
    const viewState = useTopicStreamViewStore.getState();
    expect(viewState.viewModeByAgentKey[mainKey]).toBe("topics");
    expect(viewState.pendingScrollTopicByAgentKey[mainKey]).toMatchObject({
      workspaceId: originWorkspaceId,
      tabId: sourceTabA,
      topicKey: "task:T-42",
      taskId: "T-42",
      rootMessageId: "root-42",
    });
    const originLayout = useWorkspaceLayoutStore.getState().layoutByWorkspace[originWorkspaceKey];
    const focusedOriginTab = originLayout?.focusedPaneId
      ? findPaneById(originLayout.root, originLayout.focusedPaneId)?.focusedTabId
      : null;
    expect(focusedOriginTab).toBe(sourceTabA);
    expect(navigateToWorkspace).toHaveBeenLastCalledWith({
      serverId,
      workspaceId: originWorkspaceId,
    });
    expect(returnFromSubagentToTopic(serverId, "migrated-subagent", migratedDetail)).toBe(false);
  });

  it("defers to navigateToAgent without a stale workspace hint when a same-host hydrated directory lacks the subagent", () => {
    const serverId = "same-host-hydrated";
    seedHostAgent(serverId, "", undefined, true);

    const tabId = openSubagentFromTopic({
      serverId,
      workspaceId: "ws-origin",
      targetServerId: serverId,
      targetAgentId: "archived-migrated-subagent",
      mainAgentId: "main",
      topicKey: "msg:root-archived",
      rootMessageId: "root-archived",
    });

    expect(tabId).toBeNull();
    expect(navigateToAgent).toHaveBeenCalledExactlyOnceWith({
      serverId,
      agentId: "archived-migrated-subagent",
      workspaceId: undefined,
      asTab: true,
    });
  });
});

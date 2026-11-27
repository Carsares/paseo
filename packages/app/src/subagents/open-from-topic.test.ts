import { describe, expect, it, vi } from "vitest";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { openSubagentFromTopic, returnFromSubagentToTopic } from "./open-from-topic";

vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("@/stores/navigation-active-workspace-store", () => ({ navigateToWorkspace: vi.fn() }));

describe("returnFromSubagentToTopic", () => {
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
});

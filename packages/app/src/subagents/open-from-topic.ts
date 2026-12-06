import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type ReturnTopicAnchor,
} from "@/stores/topic-stream-view-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openWorkspaceTargetAtLocation } from "@/workspace-tabs/open-beside";

export interface OpenSubagentFromTopicInput {
  serverId: string;
  workspaceId: string;
  targetServerId?: string;
  targetAgentId: string;
  mainAgentId?: string | null;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  promptPreview?: string;
  parentTabId?: string | null;
  location?: "side" | "main";
  /** Opens directly as a workspace tab instead of a compact preview sheet so composer controls are immediately available. */
  asTab?: boolean;
}

export interface TopicDetailTab {
  serverId: string;
  workspaceId: string;
  tabId: string;
}

function findTab(
  layout: ReturnType<typeof useWorkspaceLayoutStore.getState>,
  workspaceKey: string,
  tabId: string,
) {
  return (
    layout.sheetsByWorkspace[workspaceKey]?.find(({ tab }) => tab.tabId === tabId)?.tab ??
    layout.getWorkspaceTabs(workspaceKey).find((tab) => tab.tabId === tabId)
  );
}

export function topicDetailTabKey(
  layout: ReturnType<typeof useWorkspaceLayoutStore.getState>,
  detail: TopicDetailTab,
  agentId: string,
) {
  const workspaceKey = buildWorkspaceTabPersistenceKey(detail);
  if (!workspaceKey) return null;
  const tab = findTab(layout, workspaceKey, detail.tabId);
  return tab?.target.kind === "agent" && tab.target.agentId === agentId
    ? JSON.stringify([workspaceKey, detail.tabId, tab.createdAt, agentId])
    : null;
}

/** The remote route only knows the agent until its focused pane has an actual tab. */
export function bindTopicReturnAnchorToTab(
  serverId: string,
  agentId: string,
  tabKey: string,
  expected: ReturnTopicAnchor,
) {
  const store = useTopicStreamViewStore.getState();
  const fallbackKey = buildTopicAgentKey(serverId, agentId);
  if (store.returnTopicAnchorByAgentKey[fallbackKey] !== expected) return;
  store.setReturnTopicAnchor(tabKey, expected);
  store.setReturnTopicAnchor(fallbackKey, null);
}

function buildReturnTopicAnchor(input: OpenSubagentFromTopicInput): ReturnTopicAnchor | null {
  if (!input.mainAgentId || !input.topicKey) return null;
  return {
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    mainAgentId: input.mainAgentId,
    topicKey: input.topicKey,
    sourceTabId: input.parentTabId ?? undefined,
    taskId: input.taskId,
    rootMessageId: input.rootMessageId,
    promptPreview: input.promptPreview?.trim() || "",
  };
}

function resolveTargetWorkspacePlacement(input: {
  sourceServerId: string;
  destinationServerId: string;
  sourceWorkspaceId: string | null;
  targetAgentId: string;
}): {
  targetWorkspaceId: string | null;
  canOpenInSourceWorkspace: boolean;
  isArchived: boolean;
} {
  const session = useSessionStore.getState().sessions[input.destinationServerId];
  const agent =
    session?.agents.get(input.targetAgentId) ?? session?.agentDetails.get(input.targetAgentId);
  const targetWorkspaceId = normalizeWorkspaceOpaqueId(agent?.workspaceId);
  const isArchived = Boolean(agent?.archivedAt);
  if (input.destinationServerId !== input.sourceServerId || !input.sourceWorkspaceId) {
    return { targetWorkspaceId, canOpenInSourceWorkspace: false, isArchived };
  }
  const canOpenInSourceWorkspace =
    targetWorkspaceId !== null
      ? targetWorkspaceId === input.sourceWorkspaceId
      : !(session?.hasHydratedAgents && !agent);
  return { targetWorkspaceId, canOpenInSourceWorkspace, isArchived };
}

/**
 * Unified split-open entry used by topic cards, collaboration rows, and task ledger rows. Records a return-to-topic anchor so the specialist header/callout can
 * restore the user back to the originating topic card on desktop or compact layouts.
 */
export function openSubagentFromTopic(input: OpenSubagentFromTopicInput): string | null {
  const targetAgentId = input.targetAgentId.trim();
  if (!targetAgentId) return null;
  const destinationServerId = input.targetServerId ?? input.serverId;
  const sourceWorkspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  const { targetWorkspaceId, canOpenInSourceWorkspace, isArchived } =
    resolveTargetWorkspacePlacement({
      sourceServerId: input.serverId,
      destinationServerId,
      sourceWorkspaceId,
      targetAgentId,
    });
  const anchor = buildReturnTopicAnchor(input);
  const store = useTopicStreamViewStore.getState();

  if (canOpenInSourceWorkspace && sourceWorkspaceId) {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: input.serverId,
      workspaceId: sourceWorkspaceId,
    });
    if (workspaceKey) {
      const target = { kind: "agent", agentId: targetAgentId } as const;
      const openAsFullTab = input.asTab === true || isArchived;
      const tabId = openAsFullTab
        ? revealWorkspaceTab(
            workspaceKey,
            useWorkspaceLayoutStore.getState().openTab({
              workspaceKey,
              target,
              intent: "reveal",
              asTab: true,
              parentTabId: input.parentTabId ?? undefined,
            }),
          )
        : openWorkspaceTargetAtLocation({
            workspaceKey,
            target,
            location: input.location ?? "side",
            subagentPreview: true,
            parentTabId: input.parentTabId,
          });
      if (tabId) {
        const key = topicDetailTabKey(
          useWorkspaceLayoutStore.getState(),
          { serverId: destinationServerId, workspaceId: sourceWorkspaceId, tabId },
          targetAgentId,
        );
        if (key) store.setReturnTopicAnchor(key, anchor);
      }
      return tabId;
    }
  }

  store.setReturnTopicAnchor(buildTopicAgentKey(destinationServerId, targetAgentId), anchor);
  navigateToAgent({
    serverId: destinationServerId,
    agentId: targetAgentId,
    workspaceId:
      destinationServerId === input.serverId ? (targetWorkspaceId ?? undefined) : undefined,
    asTab: true,
  });
  return null;
}

/** Navigates from a subagent back to its originating topic card and restores scroll focus. */
export function returnFromSubagentToTopic(
  serverId: string,
  subagentId: string,
  detail?: TopicDetailTab | null,
  leaveSheet?: (destination: WorkspaceTabTarget) => boolean,
): boolean {
  const store = useTopicStreamViewStore.getState();
  const layout = useWorkspaceLayoutStore.getState();
  const key = detail
    ? detail.serverId === serverId && topicDetailTabKey(layout, detail, subagentId)
    : buildTopicAgentKey(serverId, subagentId);
  const anchor = key ? store.returnTopicAnchorByAgentKey[key] : null;
  if (!key || !anchor) return false;
  const target = { kind: "agent", agentId: anchor.mainAgentId } as const;
  const sameWorkspace =
    detail?.serverId === anchor.serverId && detail.workspaceId === anchor.workspaceId;
  const workspaceKey = buildWorkspaceTabPersistenceKey(anchor);
  const sourceTab =
    workspaceKey && anchor.sourceTabId
      ? layout
          .getWorkspaceTabs(workspaceKey)
          .find(
            ({ tabId, target: candidate }) =>
              tabId === anchor.sourceTabId &&
              candidate.kind === "agent" &&
              candidate.agentId === anchor.mainAgentId,
          )
      : undefined;

  const mainKey = buildTopicAgentKey(anchor.serverId, anchor.mainAgentId);
  store.requestScrollToTopic(mainKey, anchor.topicKey, true, {
    workspaceId: anchor.workspaceId,
    tabId: sourceTab?.tabId,
    taskId: anchor.taskId,
    rootMessageId: anchor.rootMessageId,
  });
  store.setReturnTopicAnchor(key, null);

  const openedFromParent = sameWorkspace && leaveSheet?.(target);
  if (workspaceKey && sourceTab && revealWorkspaceTab(workspaceKey, sourceTab.tabId)) {
    if (!sameWorkspace) {
      navigateToWorkspace({ serverId: anchor.serverId, workspaceId: anchor.workspaceId });
    }
    return true;
  }
  if (openedFromParent) return true;
  navigateToWorkspace({
    serverId: anchor.serverId,
    workspaceId: anchor.workspaceId,
    target,
    asTab: true,
  });
  return true;
}

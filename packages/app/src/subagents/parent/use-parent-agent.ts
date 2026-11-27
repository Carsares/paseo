import { useCallback, useLayoutEffect } from "react";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { useShallow } from "zustand/react/shallow";
import { useAgentDescriptor } from "@/agent-presentation";
import { useOptionalPaneContext } from "@/panels/pane-context";
import type { PanelDescriptor } from "@/panels/panel-registry";
import { useLeaveSheet } from "@/screens/workspace/sheet-pane";
import { useSessionStore } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  bindTopicReturnAnchorToTab,
  returnFromSubagentToTopic,
  topicDetailTabKey,
} from "@/subagents/open-from-topic";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export interface ParentAgent {
  /** The parent's title, or null while it has none — callers fall back to a generic name. */
  label: string | null;
  topicPreview: string | null;
  icon: PanelDescriptor["icon"];
  statusBucket: SidebarStateBucket | null;
  open: () => void;
}

/** The parent of a managed agent, or null for a root or detached agent. */
export function useParentAgentId(serverId: string, agentId: string): string | null {
  return useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.parentAgentId ?? null;
  });
}

/** The parent as its own tab presents it, and the way back to it. */
export function useParentAgent(
  serverId: string,
  parentAgentId: string | null,
  childAgentId?: string | null,
  paneFocused = false,
): ParentAgent | null {
  const leaveSheet = useLeaveSheet();
  const pane = useOptionalPaneContext();
  const parentAddress = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const child = childAgentId
        ? (session?.agents.get(childAgentId) ?? session?.agentDetails.get(childAgentId))
        : undefined;
      return (
        getParentAddressFromLabels(child?.labels, serverId) ??
        (parentAgentId ? { serverId, agentId: parentAgentId } : null)
      );
    }),
  );
  const tabKey = useWorkspaceLayoutStore((layout) =>
    childAgentId && pane?.serverId === serverId
      ? topicDetailTabKey(layout, pane, childAgentId)
      : null,
  );
  const returnAnchor = useTopicStreamViewStore((state) =>
    tabKey ? state.returnTopicAnchorByAgentKey[tabKey] : undefined,
  );
  const pendingAnchor = useTopicStreamViewStore((state) =>
    paneFocused && tabKey && childAgentId
      ? state.returnTopicAnchorByAgentKey[buildTopicAgentKey(serverId, childAgentId)]
      : undefined,
  );
  useLayoutEffect(() => {
    if (pendingAnchor && tabKey && childAgentId) {
      bindTopicReturnAnchorToTab(serverId, childAgentId, tabKey, pendingAnchor);
    }
  }, [childAgentId, pendingAnchor, serverId, tabKey]);
  const descriptor = useAgentDescriptor(
    { kind: "agent", agentId: returnAnchor?.mainAgentId ?? parentAddress?.agentId ?? "" },
    { serverId: returnAnchor?.serverId ?? parentAddress?.serverId ?? serverId },
  );
  // Going back to the parent leaves the sheet the child is shown in. When the child was chosen
  // from a topic card, also restore the scroll anchor on the originating topic card.
  const open = useCallback(() => {
    if (childAgentId && returnFromSubagentToTopic(serverId, childAgentId, pane, leaveSheet)) return;
    if (!parentAddress) return;
    if (
      parentAddress.serverId === serverId &&
      leaveSheet({ kind: "agent", agentId: parentAddress.agentId })
    )
      return;
    navigateToAgent(parentAddress);
  }, [childAgentId, leaveSheet, pane, parentAddress, serverId]);
  if (!returnAnchor && !parentAddress) return null;
  return {
    label: descriptor.label || null,
    topicPreview: returnAnchor?.promptPreview || null,
    icon: descriptor.icon,
    statusBucket: descriptor.statusBucket,
    open,
  };
}

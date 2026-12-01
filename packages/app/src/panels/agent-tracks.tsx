import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { memo, useCallback, useMemo, type ReactElement } from "react";
import { View } from "react-native";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { BackgroundWorkTrack, createHostBackgroundWorkModel } from "@/background-work";
import { WorkspaceDiffStatPill } from "@/composer/diff-stat-pill";
import { AgentTaskList } from "@/composer/task-list";
import { ComposerTrackBar } from "@/composer/tracks";
import { resolveComposerTrackControlClearance } from "@/composer/pill-styles";
import { WorkspaceTaskLedger } from "@/composer/workspace-task-ledger";
import { useIsCompactFormFactor } from "@/constants/layout";
import { usePaneContext } from "@/panels/pane-context";
import { useSettings } from "@/hooks/use-settings";
import { PluginComposerPills } from "@/plugins";
import type { CanSubmitComposer } from "@/plugins/buttons/model";
import { useSessionStore } from "@/stores/session-store";
import {
  useArchiveFinishedSubagents,
  useArchiveSubagent,
  useDetachSubagent,
  useSubagentSheetTab,
  useSubagentsForParent,
} from "@/subagents";
import { ParentAgentPill } from "@/subagents/parent";
import { isWorkspaceRootAgent } from "@/subagents/workspace-root-agent";
import { SubagentsTrack } from "@/subagents/track";
import type { TodoEntry } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openPreferredWorkspaceTarget } from "@/workspace-tabs/open-beside";
import { openComposerChanges } from "@/workspace-tabs/open-supporting-view";

/**
 * The pane's ambient context — workspace changes, subagents, and tasks — as a row of pills above
 * the composer.
 *
 * The row shares the composer's keyboard transform and owns the space between itself and the
 * transcript. Each pill owns its action while tab placement stays behind the workspace boundary.
 */
export const AgentTracks = memo(function AgentTracks({
  serverId,
  workspaceId,
  agentId,
  parentAgentId,
  showParent,
  paneFocused,
  reserveSpace,
  activeSubagentsOnly = false,
  hasAgentComposer,
  editableMainControl,
  canSubmitComposer,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  parentAgentId: string | null;
  showParent: boolean;
  paneFocused: boolean;
  reserveSpace: boolean;
  activeSubagentsOnly?: boolean;
  hasAgentComposer: boolean;
  editableMainControl: boolean;
  canSubmitComposer: CanSubmitComposer;
}): ReactElement {
  const subagentRows = useSubagentsForParent({
    serverId,
    parentAgentId: agentId,
    includeDescendants: activeSubagentsOnly,
  });
  const tasks = useSessionStore((state): TodoEntry[] | undefined =>
    state.sessions[serverId]?.agentTasks.get(agentId),
  );
  const archiveFinishedSubagents = useArchiveFinishedSubagents({
    serverId,
    parentAgentId: agentId,
    rows: subagentRows,
  });
  const { host, tabId } = usePaneContext();
  const isWorkspaceRoot = useSessionStore((state) => {
    if (host !== "main" || parentAgentId) return false;
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return isWorkspaceRootAgent(agent, workspaceId);
  });
  const backgroundWorkCount = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.backgroundWork?.count ?? 0;
  });
  const backgroundModel = useMemo(
    () => createHostBackgroundWorkModel(serverId, agentId),
    [serverId, agentId],
  );
  const isCompact = useIsCompactFormFactor();
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const canDetachSubagents = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentDetach === true,
  );
  const archiveSubagent = useArchiveSubagent();
  const detachSubagent = useDetachSubagent();
  const openSubagentTarget = useCallback(
    (target: WorkspaceTabTarget) => {
      openPreferredWorkspaceTarget({
        workspaceKey,
        target,
        source: "subagents",
        preferences: openInSidePane,
        parentTabId: tabId,
      });
    },
    [openInSidePane, tabId, workspaceKey],
  );
  const handleOpenSubagent = useCallback(
    ({ serverId: targetServerId, agentId: subagentId }: AgentAddress) => {
      const session = useSessionStore.getState().sessions[targetServerId];
      const agent = session?.agents.get(subagentId) ?? session?.agentDetails.get(subagentId);
      // A subagent in another workspace lives in that workspace's tabs.
      if (
        targetServerId !== serverId ||
        (agent?.workspaceId && agent.workspaceId !== workspaceId)
      ) {
        navigateToAgent({ serverId: targetServerId, agentId: subagentId });
        return;
      }
      openSubagentTarget({ kind: "agent", agentId: subagentId });
    },
    [openSubagentTarget, serverId, workspaceId],
  );
  const handleOpenProviderSubagent = useCallback(
    (ownerAgentId: string, subagentId: string) => {
      openSubagentTarget({
        kind: "provider_subagent",
        parentAgentId: ownerAgentId,
        subagentId,
      });
    },
    [openSubagentTarget],
  );
  const sheetTabFor = useSubagentSheetTab(workspaceKey, tabId);
  const handleOpenChanges = useCallback(() => {
    if (!workspaceKey) {
      return;
    }
    openComposerChanges({
      isCompact,
      workspaceKey,
      preferences: openInSidePane,
    });
  }, [isCompact, openInSidePane, workspaceKey]);

  const pluginPills = {
    serverId,
    workspaceId,
    agentId,
    compact: isCompact,
    hasAgentComposer,
    editableMainControl,
    canSubmitComposer,
  };
  const bar = (
    <ComposerTrackBar>
      <BackgroundWorkTrack model={backgroundModel} count={backgroundWorkCount} />
      {showParent ? (
        <ParentAgentPill
          serverId={serverId}
          parentAgentId={parentAgentId}
          childAgentId={agentId}
          paneFocused={paneFocused}
        />
      ) : null}
      {isWorkspaceRoot ? (
        <WorkspaceTaskLedger serverId={serverId} workspaceId={workspaceId} mainAgentId={agentId} />
      ) : null}
      <AgentTaskList tasks={tasks} />
      <SubagentsTrack
        activeOnly={activeSubagentsOnly}
        serverId={serverId}
        rows={subagentRows}
        onOpenSubagent={handleOpenSubagent}
        onOpenProviderSubagent={handleOpenProviderSubagent}
        sheetTabFor={sheetTabFor}
        onArchiveSubagent={archiveSubagent}
        onArchiveFinished={archiveFinishedSubagents.archiveFinished}
        archiveFinishedStatus={archiveFinishedSubagents.status}
        onDetachSubagent={canDetachSubagents ? detachSubagent : undefined}
      />
      <PluginComposerPills {...pluginPills} position="before-diff" />
      <WorkspaceDiffStatPill
        serverId={serverId}
        workspaceId={workspaceId}
        onPress={handleOpenChanges}
      />
      <PluginComposerPills {...pluginPills} position="after-diff" />
    </ComposerTrackBar>
  );
  // Anchor the bar to its own row so the topic viewport stops above it.
  return reserveSpace ? (
    <View
      testID="agent-tracks-row"
      style={inlineUnistylesStyle({ minHeight: resolveComposerTrackControlClearance(isCompact) })}
    >
      {bar}
    </View>
  ) : (
    bar
  );
});

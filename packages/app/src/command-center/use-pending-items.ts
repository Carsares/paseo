import { useTranslation } from "react-i18next";
import type { HostedDurableItem } from "@/durable-items/model";
import { useGlobalDurableItems } from "@/durable-items/queries";
import { useGlobalTodos } from "@/todos/queries";
import type { HostedWorkspaceTodoItem } from "@/todos/model";
import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type TopicAttentionTarget,
} from "@/stores/topic-stream-view-store";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { joinSubtitleParts } from "./results";
import { buildPendingContributions, type PendingPermissionSource } from "./pending-items";

function readWorkspace(serverId: string, workspaceId: string) {
  const workspaces = useSessionStore.getState().sessions[serverId]?.workspaces;
  if (!workspaces) return;
  const key = resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId });
  if (key !== null) return workspaces.get(key);
}

function openTopic(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
  attention?: TopicAttentionTarget;
}) {
  const { serverId, workspaceId, agentId, topicKey, ...coordinates } = input;
  const store = useTopicStreamViewStore.getState();
  const agentKey = buildTopicAgentKey(serverId, agentId);
  store.requestScrollToTopic(agentKey, topicKey, true, { workspaceId, ...coordinates });
  navigateToAgent({ serverId, workspaceId, agentId, asTab: true });
}

function openDurable({ serverId, item }: HostedDurableItem) {
  clearCommandCenterFocusRestoreElement();
  navigateToAgent({
    serverId,
    workspaceId: item.workspaceId,
    agentId: item.sourceAgentId,
    asTab: true,
  });
}

function openTodo({ serverId, item }: HostedWorkspaceTodoItem) {
  clearCommandCenterFocusRestoreElement();
  const { workspaceId, source } = item;
  if (source?.mainAgentId) {
    const { mainAgentId, topicKey, taskId, rootMessageId } = source;
    openTopic({ serverId, workspaceId, agentId: mainAgentId, topicKey, taskId, rootMessageId });
  } else {
    useTopicStreamViewStore
      .getState()
      .openTodoEditor({ serverId, workspaceId, existingTodo: item });
  }
}

function openPermission(source: PendingPermissionSource) {
  clearCommandCenterFocusRestoreElement();
  navigateToAgent({
    serverId: source.serverId,
    workspaceId: source.workspaceId,
    agentId: source.agentId,
    asTab: true,
  });
}

export function usePendingItems() {
  const { t } = useTranslation();
  const durable = useGlobalDurableItems();
  const todos = useGlobalTodos();
  const sessions = useSessionStore((state) => state.sessions);
  const permissions = Object.entries(sessions).flatMap(([serverId, session]) =>
    [...session.pendingPermissions.values()].map(({ agentId, request }) => ({
      serverId,
      agentId,
      workspaceId: (session.agents.get(agentId) ?? session.agentDetails.get(agentId))?.workspaceId,
      request,
    })),
  );
  const contributions = buildPendingContributions({
    durableItems: durable.items,
    todos: todos.items,
    permissions,
    openPermission: (source) => void openPermission(source),
    title: t("shell.commandCenter.pending"),
    workspaceLabel: (serverId, workspaceId) => {
      const workspace = readWorkspace(serverId, workspaceId);
      return joinSubtitleParts([
        workspace?.title || workspace?.name || workspaceId,
        durable.labels.get(serverId) ?? todos.labels.get(serverId),
      ]);
    },
    openDurable,
    openTodo,
  });
  return {
    contributions,
    loading: durable.checking || todos.isLoading,
    incomplete: durable.incomplete,
  };
}

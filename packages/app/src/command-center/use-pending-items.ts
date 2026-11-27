import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { hostSupportsFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, isHostRuntimeConnected } from "@/runtime/host-runtime";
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
import {
  buildPendingContributions,
  locatePendingPermission,
  type PendingPermissionSource,
} from "./pending-items";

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
  store.setViewMode(agentKey, "topics");
  store.requestScrollToTopic(agentKey, topicKey, true, { workspaceId, ...coordinates });
  navigateToAgent({ serverId, workspaceId, agentId, asTab: true });
}

function openDurable({ serverId, item }: HostedDurableItem) {
  clearCommandCenterFocusRestoreElement();
  const { workspaceId, topicKey, taskId, rootMessageId } = item;
  const mainAgentId = readWorkspace(serverId, workspaceId)?.topic?.mainAgentId;
  const key = topicKey ?? (taskId ? `task:${taskId}` : undefined);
  if (mainAgentId && key) {
    openTopic({
      serverId,
      workspaceId,
      agentId: mainAgentId,
      topicKey: key,
      taskId,
      rootMessageId,
      attention: { kind: "durable_item", requestId: item.requestId },
    });
  } else {
    navigateToAgent({ serverId, workspaceId, agentId: item.sourceAgentId, asTab: true });
  }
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

async function openPermission(source: PendingPermissionSource) {
  clearCommandCenterFocusRestoreElement();
  const sessions = useSessionStore.getState().sessions;
  const runtime = getHostRuntimeStore();
  const sourceSession = sessions[source.serverId];
  const agent =
    sourceSession?.agents.get(source.agentId) ?? sourceSession?.agentDetails.get(source.agentId);
  const parent = getParentAddressFromLabels(agent?.labels, source.serverId);
  const parentSession = parent && sessions[parent.serverId];
  const parentAgent =
    parent &&
    (parentSession?.agents.get(parent.agentId) ?? parentSession?.agentDetails.get(parent.agentId));
  const candidates = [
    { serverId: source.serverId, workspaceId: agent?.workspaceId ?? source.workspaceId },
    ...(parent && parentAgent?.workspaceId
      ? [{ serverId: parent.serverId, workspaceId: parentAgent.workspaceId }]
      : []),
  ];
  const visited = new Set<string>();
  const scopes = candidates.flatMap(({ serverId, workspaceId }) => {
    if (!workspaceId) return [];
    const key = JSON.stringify([serverId, workspaceId]);
    if (visited.has(key)) return [];
    visited.add(key);
    const mainAgentId = readWorkspace(serverId, workspaceId)?.topic?.mainAgentId;
    const host = runtime.getSnapshot(serverId);
    if (
      !mainAgentId ||
      !host?.client ||
      !isHostRuntimeConnected(host) ||
      !hostSupportsFeature(sessions[serverId]?.serverInfo, "workspaceTopicControlV1")
    )
      return [];
    return [{ serverId, workspaceId, mainAgentId, client: host.client }];
  });
  const location = await locatePendingPermission(source, scopes);
  if (
    location &&
    scopes.every(({ serverId, client }) => {
      const host = runtime.getSnapshot(serverId);
      return host?.client === client && isHostRuntimeConnected(host);
    }) &&
    readWorkspace(location.serverId, location.workspaceId)?.topic?.mainAgentId ===
      location.mainAgentId
  ) {
    const { mainAgentId, requestKey, ...topic } = location;
    openTopic({ ...topic, agentId: mainAgentId, attention: { kind: "permission", requestKey } });
  } else {
    navigateToAgent({
      serverId: source.serverId,
      workspaceId: source.workspaceId,
      agentId: source.agentId,
      asTab: true,
    });
  }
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

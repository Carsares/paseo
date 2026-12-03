import type { TopicThreadEntry, WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import type { AgentTimelineRow } from "../agent/agent-timeline-store-types.js";
import { taskEvent } from "../agent/task-ledger/events.js";
import type { WorkspaceTask } from "../agent/task-ledger/index.js";

type DurableItemTopic = Pick<WorkspaceDurableItem, "taskId" | "topicKey" | "rootMessageId">;

export interface PendingDurableItemTaskBinding {
  messageId: string;
  agentId: string;
  workspaceId: string;
  taskId: string;
  rootMessageId?: string;
}

interface DurableItemTurnTopic {
  agentId: string;
  resetEpoch?: number;
  messageIds: ReadonlySet<string>;
  pendingBindings?: readonly PendingDurableItemTaskBinding[];
  tasks: readonly WorkspaceTask[];
  entries: readonly TopicThreadEntry[];
}

const projectedAgentMessagePrefix = "paseo-agent-message:";

export function readDurableItemTurnMessageIds(rows: readonly AgentTimelineRow[], turnId: string) {
  const messageIds = new Set<string>();
  for (const { item, turnId: rowTurn, providerMessageId } of rows) {
    if (rowTurn !== turnId) continue;
    if (item.type === "user_message") {
      for (const id of [item.messageId, item.clientMessageId, providerMessageId]) {
        if (id) messageIds.add(id);
      }
    } else if (
      item.type === "tool_call" &&
      item.agentMessage?.event === "message" &&
      item.callId.startsWith(projectedAgentMessagePrefix)
    ) {
      messageIds.add(item.callId.slice(projectedAgentMessagePrefix.length));
    }
  }
  return messageIds;
}

export function resolveDurableItemTurnTopic({
  agentId,
  resetEpoch,
  messageIds,
  pendingBindings = [],
  tasks,
  entries,
}: DurableItemTurnTopic): DurableItemTopic | undefined {
  const followups = entries.filter(
    (entry) =>
      entry.role === "user_followup" &&
      entry.routedAgentId === agentId &&
      (messageIds.has(entry.entryId) ||
        (entry.sourceMessageId && messageIds.has(entry.sourceMessageId))),
  );
  if (followups.length > 0) {
    const [entry] = followups;
    if (followups.length !== 1) return;
    const { taskId, topicKey, rootMessageId } = entry;
    return { taskId, topicKey, rootMessageId };
  }
  const dispatchIds = new Set(
    [...messageIds].map((id) => taskEvent(agentId, "dispatched", resetEpoch, undefined, id, 0).id),
  );
  const candidates = new Map(
    tasks
      .filter((task) =>
        task.events?.some(({ kind, id }) => kind === "dispatched" && dispatchIds.has(id)),
      )
      .map((task) => [task.taskId, task.rootMessageId]),
  );
  for (const binding of pendingBindings) {
    if (
      binding.agentId === agentId &&
      messageIds.has(binding.messageId) &&
      !candidates.has(binding.taskId)
    )
      candidates.set(binding.taskId, binding.rootMessageId);
  }
  if (candidates.size !== 1) return;
  const [[taskId, rootMessageId]] = candidates;
  return { taskId, topicKey: `task:${taskId}`, rootMessageId };
}

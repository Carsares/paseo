import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { canDecideDurableItemInTopic, type TopicUnit } from "@/agent-stream/topic-card/model";
import {
  matchTopicControl,
  originalPermissionKey,
  topicPermissions,
} from "@/agent-stream/topic-card/topic-control-observation";
import type { SeenTopicWatermark } from "@/agent-stream/topic-card/use-topic-viewport-read";
import type { TopicAttentionTarget } from "@/stores/topic-stream-view-store";

export interface PendingTopicAttention {
  topic: TopicUnit;
  target: Exclude<TopicAttentionTarget, { kind: "reply" }>;
  label: string;
  kind: "permission" | "decision";
}

/** Ambiguous permissions stay at their original source. Decisions mirror the card's active item. */
export function collectPendingTopicAttention(
  topics: readonly TopicUnit[],
  controls: ReadonlyMap<string, TopicControlView> | null,
  isCurrent: ((topicKey: string) => boolean) | undefined,
  controlEnabled: boolean,
): PendingTopicAttention[] {
  const items = new Map<string, PendingTopicAttention | null>();
  for (const topic of topics) {
    if (topic.redirectedTo) continue;
    const matched = matchTopicControl(controls, topic);
    const control = matched && isCurrent?.(matched.scope.topicKey) ? matched : undefined;
    const candidates = [
      ...collectTopicPermissions(topic, control),
      ...collectTopicDecisions(topic, control, controlEnabled),
    ];
    for (const item of candidates) {
      const key = topicAttentionKey("", item.target);
      const previous = items.get(key);
      items.set(
        key,
        previous !== undefined && previous?.topic.topicKey !== topic.topicKey ? null : item,
      );
    }
  }
  return [...items.values()].filter((item): item is PendingTopicAttention => item !== null);
}

function collectTopicPermissions(
  topic: TopicUnit,
  control?: TopicControlView,
): PendingTopicAttention[] {
  return control
    ? topicPermissions(control)
        .filter(({ state }) => state === "pending")
        .map((permission) => ({
          topic,
          target: {
            kind: "permission",
            requestKey: originalPermissionKey({
              ...permission.turn,
              sourceRequestId: permission.sourceRequestId,
            }),
          },
          label:
            permission.request?.title || permission.request?.name || permission.sourceRequestId,
          kind: "permission",
        }))
    : [];
}

function collectTopicDecisions(
  topic: TopicUnit,
  control: TopicControlView | undefined,
  controlEnabled: boolean,
): PendingTopicAttention[] {
  const items: PendingTopicAttention[] = [];
  const prompt = topic.activeBlockingPrompt;
  if (
    prompt?.kind === "durable_item" &&
    prompt.canDecideInTopic &&
    prompt.item.status === "pending" &&
    (!controlEnabled || prompt.item.kind !== "acceptance")
  ) {
    items.push(durableDecision(topic, prompt.item));
  } else if (prompt?.kind === "task_blocking_question" && prompt.blockingQuestionGeneration) {
    items.push({
      topic,
      target: {
        kind: "blocking_question",
        taskId: prompt.taskId,
        generation: prompt.blockingQuestionGeneration,
      },
      label: prompt.question,
      kind: "decision",
    });
  }
  const acceptance = controlEnabled && control ? findCurrentAcceptance(topic, control) : undefined;
  if (acceptance) items.push(durableDecision(topic, acceptance));
  return items;
}

function findCurrentAcceptance(topic: TopicUnit, control: TopicControlView) {
  const { acceptance, scope } = control;
  if (acceptance.state !== "awaiting_acceptance") return undefined;
  return topic.linkedDurableItems.find(
    (item) =>
      item.kind === "acceptance" &&
      item.status === "pending" &&
      item.workspaceId === scope.workspaceId &&
      item.requestId === acceptance.decisionItemId &&
      item.revision === acceptance.decisionRevision &&
      item.sourceAgentId === acceptance.delivery.targetAgentId &&
      item.sourceTurnId === acceptance.delivery.turnId &&
      canDecideDurableItemInTopic(item, topic.taskId),
  );
}

function durableDecision(
  topic: TopicUnit,
  item: { requestId: string; title: string },
): PendingTopicAttention {
  return {
    topic,
    target: { kind: "durable_item", requestId: item.requestId },
    label: item.title,
    kind: "decision",
  };
}

export function topicAttentionKey(topicKey: string, target: TopicAttentionTarget): string {
  switch (target.kind) {
    case "reply":
      return JSON.stringify([topicKey, target.kind, target.itemId]);
    case "permission":
      return JSON.stringify([topicKey, target.kind, target.requestKey]);
    case "durable_item":
      return JSON.stringify([topicKey, target.kind, target.requestId]);
    case "blocking_question":
      return JSON.stringify([topicKey, target.kind, target.taskId, target.generation]);
  }
}

/** A sidebar row exposes one conclusion. A per-topic cursor must stop before any other unread. */
export function readWatermarkForConclusion(
  topic: TopicUnit,
  itemId: string,
  epoch: string | null,
): SeenTopicWatermark | null {
  const unread = topic.replies.filter((reply) => reply.isUnread);
  const first = unread[0];
  if (!first || first.id !== itemId) return null;

  const unseen = unread.slice(1);
  // Marking read removes the topic's unread override, which can affect more than this row.
  if (topic.isMarkedUnread && unseen.length > 0) return null;
  if (first.kind !== "thread_entry" && first.epoch && first.epoch !== epoch) return null;
  const seq = first.kind !== "thread_entry" && first.epoch === epoch && epoch ? first.seq : null;
  if (seq !== null) {
    if (
      unseen.some(
        (reply) =>
          reply.kind !== "thread_entry" &&
          reply.epoch === epoch &&
          reply.seq !== null &&
          reply.seq <= seq,
      )
    ) {
      return null;
    }
    return { seq, timestampMs: 0, fallbackItemIds: [itemId] };
  }
  if (first.timestampMs <= 0 || unseen.some((reply) => reply.timestampMs <= first.timestampMs)) {
    return null;
  }
  return { seq: null, timestampMs: first.timestampMs, fallbackItemIds: [itemId] };
}

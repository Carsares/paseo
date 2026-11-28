import type { TopicUnit } from "./model";
import type { PendingTopicAttention } from "@/topic-read/attention";

export interface TopicOverviewItem {
  topic: TopicUnit;
  attention?: PendingTopicAttention;
  urgent: boolean;
  completed: boolean;
  timestamp: number;
  title: string;
  summary: string;
}

function oneLine(text: string | undefined) {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
}

function topicSummary(topic: TopicUnit): string {
  let newest: { timestamp: number; text: string } | undefined;
  for (const reply of topic.replies) {
    if (reply.kind === "attributed_user_message" || reply.kind === "main_progress") continue;
    if (reply.kind === "thread_entry" && reply.entry.role !== "agent_reply") continue;
    const text = oneLine(reply.kind === "thread_entry" ? reply.entry.text : reply.text);
    if (text && (!newest || reply.timestampMs >= newest.timestamp)) {
      newest = { timestamp: reply.timestampMs, text };
    }
  }
  return (
    oneLine(topic.task?.latestReplyPreview) ||
    newest?.text ||
    oneLine(topic.task?.handoffSummary) ||
    (topic.task?.title ? oneLine(topic.rootPrompt.text) : "")
  );
}

function needsAttention(topic: TopicUnit, attention: PendingTopicAttention | undefined) {
  return (
    Boolean(attention || topic.activeBlockingPrompt) ||
    topic.lifecycleStatus === "error" ||
    topic.lifecycleStatus === "blocked" ||
    topic.task?.verificationState === "failed" ||
    topic.task?.verificationState === "blocked"
  );
}

function overviewSummary(topic: TopicUnit, attention: PendingTopicAttention | undefined) {
  const prompt = topic.activeBlockingPrompt;
  return (
    oneLine(attention?.label) ||
    oneLine(prompt?.kind === "task_blocking_question" ? prompt.question : prompt?.item.title) ||
    topic.redirectedTo?.title ||
    topicSummary(topic)
  );
}

function isCompletedTopic(topic: TopicUnit) {
  if (topic.task) return topic.task.status === "completed";
  if (topic.lifecycleStatus === "completed" || topic.lifecycleStatus === "replied") return true;
  // Unread is a reading preference, not a stage of work.
  return (
    topic.lifecycleStatus === "unread" &&
    topic.replies.some(
      (reply) =>
        reply.kind === "main_conclusion" ||
        (reply.kind === "thread_entry" &&
          reply.entry.role === "agent_reply" &&
          reply.entry.routedAgentId === reply.entry.mainAgentId &&
          reply.entry.status === "completed"),
    )
  );
}

export function buildTopicOverviewItems(
  topics: readonly TopicUnit[],
  pendingAttention: readonly PendingTopicAttention[],
): TopicOverviewItem[] {
  const attentionByTopic = new Map<string, PendingTopicAttention>();
  for (const attention of pendingAttention) {
    if (!attentionByTopic.has(attention.topic.topicKey)) {
      attentionByTopic.set(attention.topic.topicKey, attention);
    }
  }
  return topics
    .map((topic) => {
      const attention = attentionByTopic.get(topic.topicKey);
      const { task } = topic;
      const urgent = needsAttention(topic, attention);
      return {
        topic,
        attention,
        urgent,
        completed: !urgent && isCompletedTopic(topic),
        timestamp: Math.max(topic.latestTimestampMs, Date.parse(task?.updatedAt ?? "") || 0),
        title: oneLine(task?.title) || oneLine(topic.rootPrompt.text) || topic.topicKey,
        summary: overviewSummary(topic, attention),
      };
    })
    .sort(
      (a, b) =>
        Number(b.urgent) - Number(a.urgent) ||
        b.timestamp - a.timestamp ||
        a.topic.topicKey.localeCompare(b.topic.topicKey),
    );
}

export function overviewStatus({ topic, attention, urgent, completed }: TopicOverviewItem) {
  if (attention?.kind === "permission") return "permission";
  if (attention?.kind === "decision") return "decision";
  if (topic.lifecycleStatus === "error" || topic.task?.verificationState === "failed") {
    return "error";
  }
  if (urgent) return "blocked";
  if (completed) return "completed";
  return topic.lifecycleStatus === "unread" ? null : topic.lifecycleStatus;
}

export function isOverviewItemVisible(
  item: TopicOverviewItem,
  filters: {
    archivedOnly: boolean;
    unreadOnly: boolean;
    archived: boolean;
    hasUnconfirmedDecision: boolean;
  },
): boolean {
  if (item.urgent || filters.hasUnconfirmedDecision) return true;
  if (filters.archivedOnly) return filters.archived;
  return !filters.archived && (!filters.unreadOnly || item.topic.hasUnread);
}

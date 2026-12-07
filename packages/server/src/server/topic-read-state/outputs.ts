import { isMainControlAgentLabels } from "@getpaseo/protocol/agent-labels";
import type { TopicThreadEntry, WorkspaceTopicReadOutput } from "@getpaseo/protocol/messages";
import { continuesTimelineTurn, isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import type { ProjectedTimelineRow } from "../agent/timeline-projection.js";
import type { AgentTimelineFetchResult } from "../agent/agent-timeline-store-types.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { TopicThreadStore } from "../topic-threads/store.js";
import type { TopicReadKey } from "./store.js";
import type { WorkspaceTaskLedgerStore, WorkspaceTask } from "../agent/task-ledger/index.js";
import { createTopicKeys } from "./attention.js";

const FORMAL_OUTPUT =
  /(?:^|\r?\n)<!-- paseo-main-output:(finding|proposal|confirmation) -->[ \t]*$/u;

function formalOutput(text: string) {
  const trimmed = text.trimEnd();
  const marker = FORMAL_OUTPUT.exec(trimmed);
  if (!marker) return;
  const prose = trimmed.slice(0, marker.index).trim();
  if (!prose || prose.includes("<!-- paseo-main-output:")) return;
  const kind = marker[1] as WorkspaceTopicReadOutput["kind"];
  return { kind, prose };
}

function preview(text: string): string {
  return text.trim().slice(0, 320);
}

export function locateRetainedMainOutput(
  rows: readonly ProjectedTimelineRow[],
  entries: readonly WorkspaceTopicReadOutput[],
  entryId: string,
) {
  const entry = entries.find((candidate) => candidate.entryId === entryId);
  if (!entry?.turnId) return;

  const matches = retainedTurnRows(rows, entry.turnId).filter(({ item }) => {
    if (item.type !== "assistant_message") return false;
    const output = formalOutput(item.text);
    return output?.kind === entry.kind && preview(output.prose) === entry.preview;
  });
  if (matches.length !== 1) return;
  const [row] = matches;
  if (row.item.type !== "assistant_message") return;
  const { messageId } = row.item;
  if (entry.topicKey && row.topicKey && entry.topicKey !== row.topicKey) return;
  // Native replay and transcript replay can restore a formal output without a turn-completed event.
  const isReplayed =
    messageId?.startsWith("acp:history:") || messageId?.startsWith("history:antigravity:");
  const isOriginal =
    row.completedReply &&
    entry.turnId &&
    row.turnId === entry.turnId &&
    messageId === entry.messageId;
  if (!isReplayed && !isOriginal) return;
  return { kind: "assistant_reply" as const, seq: row.seqEnd, ...(messageId ? { messageId } : {}) };
}

function retainedTurnRows(rows: readonly ProjectedTimelineRow[], turnId: string) {
  if (!turnId.startsWith("acp:")) return rows.filter((row) => row.turnId === turnId);
  // ACP uses the submitted client message ID as the turn ID. Its replay still
  // contains the submitted envelope even when the reply's temporary ID changes.
  const clientMessageId = turnId.slice("acp:".length);
  const triggerIndexes = rows.flatMap(({ item }, index) => {
    if (item.type === "user_message" && item.clientMessageId === clientMessageId) return [index];
    if (
      item.type === "tool_call" &&
      item.name === "agent_message" &&
      item.callId === `paseo-agent-message:${clientMessageId}`
    )
      return [index];
    return [];
  });
  if (triggerIndexes.length !== 1) return rows.filter((row) => row.turnId === turnId);
  const start = triggerIndexes[0] + 1;
  let end = start;
  for (; end < rows.length; end++) {
    const row = rows[end];
    if (!continuesTimelineTurn(turnId, row.turnId, isTimelineTurnTrigger(row.item))) break;
  }
  return rows.slice(start, end);
}

export async function readTopicReadOutputs(
  scope: TopicReadKey,
  deps: {
    agentManager: AgentManager;
    agentStorage: AgentStorage;
    taskLedger: WorkspaceTaskLedgerStore;
    topicThreadStore?: TopicThreadStore;
  },
) {
  const { workspaceId, mainAgentId } = scope;
  const [record, tasks, thread] = await Promise.all([
    deps.agentStorage.get(mainAgentId),
    deps.taskLedger.list(workspaceId),
    deps.topicThreadStore?.list(scope) ?? [],
  ]);
  let timeline: AgentTimelineFetchResult | null = null;
  const live = deps.agentManager.getAgent(mainAgentId);
  const agent = live ?? record;
  if (
    agent?.workspaceId === workspaceId &&
    !agent.internal &&
    !record?.archivedAt &&
    isMainControlAgentLabels(agent.labels)
  ) {
    if (live) timeline = deps.agentManager.fetchTimeline(mainAgentId, { limit: 0 });
    else if (record) timeline = await deps.agentManager.readStoredTimeline(record, { limit: 0 });
  }
  return {
    epoch: timeline?.epoch ?? null,
    entries: timeline ? projectTopicReadOutputs(mainAgentId, timeline, tasks, thread) : [],
  };
}

interface PromptAnchor {
  topicKey?: string;
  followupId?: string;
  messageId?: string;
}

function getPromptAnchor(
  row: ProjectedTimelineRow,
  keys: ReturnType<typeof createTopicKeys>,
  followupIds: Set<string>,
): PromptAnchor | undefined {
  if (row.item.type !== "user_message") return;
  const { clientMessageId, messageId } = row.item;
  const ids = [clientMessageId, messageId, row.providerMessageId];
  const followupId = ids.find((id) => id !== undefined && followupIds.has(id));
  return {
    topicKey: keys.user(row),
    followupId,
    messageId: followupId ?? ids.find(Boolean),
  };
}

function timelineOutput(
  row: ProjectedTimelineRow,
  keys: ReturnType<typeof createTopicKeys>,
  prompt: PromptAnchor | undefined,
): WorkspaceTopicReadOutput | undefined {
  const { item, turnId } = row;
  if (item.type !== "assistant_message" || !row.completedReply) return;
  const formal = formalOutput(item.text);
  const messageId = item.messageId || row.providerMessageId;
  const outputId = row.providerMessageId || messageId;
  if (!formal || (!messageId && !turnId)) return;
  let topicKey = row.topicKey;
  if (!topicKey && row.taskId) topicKey = `task:${row.taskId}`;
  if (!topicKey && row.rootMessageId) topicKey = keys.report({ rootMessageId: row.rootMessageId });
  topicKey ??= prompt?.topicKey;
  return {
    entryId: outputId
      ? `main-output:message:${outputId}`
      : `main-output:turn:${JSON.stringify([turnId, prompt?.messageId ?? row.timestamp])}`,
    kind: formal.kind,
    preview: preview(formal.prose),
    timestampMs: Date.parse(row.timestamp),
    ...(topicKey ? { topicKey } : {}),
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
    seq: row.seqEnd,
  };
}

function threadOutput(
  entry: TopicThreadEntry,
  mainAgentId: string,
  topicKey: string | undefined,
  byMessage: Map<string, WorkspaceTopicReadOutput>,
  byFollowup: Map<string, WorkspaceTopicReadOutput>,
): WorkspaceTopicReadOutput | undefined {
  if (
    entry.role !== "agent_reply" ||
    entry.status !== "completed" ||
    (entry.origin !== undefined && entry.origin !== "topic_reply") ||
    entry.routedAgentId !== mainAgentId ||
    (entry.authorAgentId !== undefined && entry.authorAgentId !== mainAgentId)
  )
    return;
  const formal = formalOutput(entry.text);
  if (!formal) return;
  const source = entry.sourceMessageId;
  const prefix = "topic-reply:";
  const syntheticFollowup = source?.startsWith(prefix) ? source.slice(prefix.length) : undefined;
  const mirror = syntheticFollowup
    ? byFollowup.get(syntheticFollowup)
    : source && byMessage.get(source);
  const text = preview(formal.prose);
  if (mirror && mirror.preview === text) {
    mirror.threadEntryId = entry.entryId;
    if (topicKey) mirror.topicKey = topicKey;
    return;
  }
  const messageId = syntheticFollowup ? undefined : source;
  return {
    entryId: messageId ? `main-output:message:${messageId}` : `main-output:thread:${entry.entryId}`,
    kind: formal.kind,
    preview: text,
    timestampMs: Date.parse(entry.createdAt),
    ...(topicKey ? { topicKey } : {}),
    ...(messageId ? { messageId } : {}),
    threadEntryId: entry.entryId,
  };
}

function projectTopicReadOutputs(
  mainAgentId: string,
  timeline: AgentTimelineFetchResult,
  tasks: readonly WorkspaceTask[],
  thread: readonly TopicThreadEntry[],
): WorkspaceTopicReadOutput[] {
  const keys = createTopicKeys(timeline.rows, tasks, thread);
  const replies = new Map<string, WorkspaceTopicReadOutput>();
  const byMessage = new Map<string, WorkspaceTopicReadOutput>();
  const byFollowup = new Map<string, WorkspaceTopicReadOutput>();
  const followupIds = new Set(
    thread.flatMap((entry) =>
      entry.role === "user_followup" && entry.routedAgentId === mainAgentId
        ? [entry.entryId, entry.sourceMessageId ?? entry.entryId]
        : [],
    ),
  );
  const prompts = new Map<string, PromptAnchor>();
  let previousPrompt: PromptAnchor | undefined;
  for (const row of timeline.rows) {
    const { turnId } = row;
    const anchor = getPromptAnchor(row, keys, followupIds);
    if (anchor) {
      previousPrompt = anchor;
      if (turnId) prompts.set(turnId, anchor);
      continue;
    }
    const prompt = turnId ? prompts.get(turnId) : previousPrompt;
    const output = timelineOutput(row, keys, prompt);
    if (!output) continue;
    replies.set(output.entryId, output);
    if (output.messageId) byMessage.set(output.messageId, output);
    if (row.providerMessageId) byMessage.set(row.providerMessageId, output);
    if (prompt?.followupId) byFollowup.set(prompt.followupId, output);
  }
  for (const entry of thread) {
    const output = threadOutput(entry, mainAgentId, keys.thread(entry), byMessage, byFollowup);
    if (output && !replies.has(output.entryId)) replies.set(output.entryId, output);
  }
  return [...replies.values()].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.entryId.localeCompare(b.entryId),
  );
}

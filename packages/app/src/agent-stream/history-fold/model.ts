import type { MainTimelineFoldRange } from "@/stores/main-timeline-fold-store";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { getAgentSourceGroup } from "../agent-interactions";
import { findMountedWindowStart } from "../history-window";
import type { StreamPresentation } from "../presentation";

const RECENT_ITEMS = 6;

type UserRow = Extract<StreamItem, { kind: "user_message" }>;

function isOwnPrompt(item: StreamItem): item is UserRow {
  if (item.kind !== "user_message" || item.sender || item.taskId) return false;
  if (!item.rootMessageId) return item.topicKey === undefined;
  const ownRoot =
    item.rootMessageId === item.clientMessageId ||
    item.rootMessageId === item.messageId ||
    item.rootMessageId === item.id;
  return ownRoot && item.topicKey === `msg:${item.rootMessageId}`;
}

function isSameConversation(item: StreamItem, prompt: UserRow): boolean {
  return (
    !item.taskId && item.topicKey === prompt.topicKey && item.rootMessageId === prompt.rootMessageId
  );
}

function isSafeTool(item: Extract<StreamItem, { kind: "tool_call" }>): boolean {
  const { payload } = item;
  if (payload.source !== "agent") return false;
  const { agentMessage, detail, error, status } = payload.data;
  if (agentMessage || status !== "completed" || error != null) return false;
  switch (detail.type) {
    case "shell":
      return detail.exitCode === 0;
    case "fetch":
      return detail.code !== undefined && detail.code >= 200 && detail.code < 400;
    case "read":
    case "write":
    case "edit":
    case "search":
      return true;
    default:
      return false;
  }
}

function isSafeDetail(item: StreamItem): boolean {
  if (item.kind === "thought") return item.status === "ready";
  if (item.kind === "tool_call") return isSafeTool(item);
  return false;
}

export function keepsMainTimelineDetailVisible(item: StreamItem): boolean {
  if (item.kind === "thought" || item.kind === "tool_call") return !isSafeDetail(item);
  return (
    item.kind === "assistant_message" ||
    item.kind === "notification" ||
    item.kind === "todo_list" ||
    item.kind === "plugin"
  );
}

function hasOutstandingSignal(item: StreamItem): boolean {
  switch (item.kind) {
    case "notification":
      return item.level !== "info";
    case "tool_call":
      return !isSafeTool(item);
    case "user_message":
      return !isOwnPrompt(item);
    case "todo_list":
    case "plugin":
      return true;
    default:
      return false;
  }
}

interface FoldOwnership {
  prompts: Map<string, UserRow | null>;
  unsafeTurns: Set<string>;
  detailsByTurn: Map<string, StreamItem[]>;
}

export function indexFoldOwnership(source: readonly StreamItem[]): FoldOwnership {
  const prompts = new Map<string, UserRow | null>();
  const unsafeTurns = new Set<string>();
  const detailsByTurn = new Map<string, StreamItem[]>();
  for (const item of source) {
    const { turnId } = item;
    if (!turnId) continue;
    if (hasOutstandingSignal(item)) unsafeTurns.add(turnId);
    if (isOwnPrompt(item)) {
      // A batch with multiple prompts does not establish a single owner.
      prompts.set(turnId, prompts.has(turnId) ? null : item);
    }
    if (item.kind === "thought" || item.kind === "tool_call") {
      const details = detailsByTurn.get(turnId);
      if (details) details.push(item);
      else detailsByTurn.set(turnId, [item]);
    }
  }
  return { prompts, unsafeTurns, detailsByTurn };
}

interface HistoryFoldInput {
  history: StreamItem[];
  turns: StreamPresentation["turns"];
  ownership: FoldOwnership;
  epoch: string;
  pending: boolean;
  activeTurnId: string | null;
  range: MainTimelineFoldRange | undefined;
}

interface HistoryFoldControl {
  rowId: string;
  count: number;
  collapsed: boolean;
  range: MainTimelineFoldRange;
}

export interface HistoryFold {
  rows: StreamItem[];
  control: HistoryFoldControl | null;
  hiddenRows: ReadonlyMap<string, string> | null;
  hiddenMessages: ReadonlySet<string> | null;
}

function unfold(rows: StreamItem[]): HistoryFold {
  return { rows, control: null, hiddenRows: null, hiddenMessages: null };
}

function collapse(
  input: Pick<HistoryFoldInput, "history" | "ownership">,
  control: HistoryFoldControl,
  candidates: ReadonlySet<string>,
  anchorIndex: number,
): HistoryFold {
  const { history, ownership } = input;
  const hiddenMessages = new Set<string>();
  const hiddenRows = new Map<string, string>();
  let nextVisibleId = control.rowId;
  for (let index = anchorIndex - 1; index >= 0; index -= 1) {
    const item = history[index]!;
    if (!candidates.has(item.id)) {
      nextVisibleId = item.id;
      continue;
    }
    hiddenRows.set(item.id, nextVisibleId);
    hiddenMessages.add(getStreamItemMessageId(item));
    if (item.kind === "turn_summary" && item.turnId) {
      for (const detail of ownership.detailsByTurn.get(item.turnId) ?? []) {
        hiddenMessages.add(getStreamItemMessageId(detail));
      }
    }
  }
  const rows = history.filter((item) => !candidates.has(item.id));
  return { rows, control, hiddenRows, hiddenMessages };
}

export function projectMainHistoryFold(input: HistoryFoldInput): HistoryFold {
  const { history, turns, ownership, epoch, pending, activeTurnId } = input;
  if (pending || history.length <= RECENT_ITEMS) return unfold(history);

  const range = input.range?.epoch === epoch ? input.range : undefined;
  const limit = findMountedWindowStart({ items: history, minMountedCount: RECENT_ITEMS });
  let first = Infinity;
  let last = -Infinity;
  const candidates = new Set<string>();
  let anchorIndex = -1;

  function insideRange(item: StreamItem): boolean {
    const cursor = item.timelineCursor;
    return (
      cursor?.epoch === epoch && (!range || (cursor.seq >= range.first && cursor.seq <= range.last))
    );
  }

  function safeRow(item: StreamItem): boolean {
    const { turnId } = item;
    if (!insideRange(item) || getAgentSourceGroup(item)) return false;
    if ("turnCanceled" in item && item.turnCanceled) return false;
    if (turnId && (turnId === activeTurnId || ownership.unsafeTurns.has(turnId))) return false;
    if (!turnId && activeTurnId) return false;
    if (isOwnPrompt(item)) {
      const summary = turns.summaryRowsByHostId.get(item.id);
      return !summary || canFoldSummary(summary, item);
    }
    if (item.kind === "turn_summary" && turnId) {
      const prompt = ownership.prompts.get(turnId);
      return !!prompt && canFoldSummary(item, prompt) && insideRange(prompt);
    }
    // Assistant prose and opaque rows can contain an unstructured request for a reply.
    if (!turnId || !isSafeDetail(item)) return false;
    const prompt = ownership.prompts.get(turnId);
    return !!prompt && isSameConversation(item, prompt);
  }

  function canFoldSummary(summary: Extract<StreamItem, { kind: "turn_summary" }>, prompt: UserRow) {
    const details = prompt.turnId && ownership.detailsByTurn.get(prompt.turnId);
    return (
      !summary.expanded &&
      summary.hostId === prompt.id &&
      !!details &&
      details.every((item) => isSafeDetail(item) && isSameConversation(item, prompt))
    );
  }

  for (const [index, item] of history.entries()) {
    if (index >= limit) break;
    if (!safeRow(item) || !item.timelineCursor) continue;
    candidates.add(item.id);
    first = Math.min(first, item.timelineCursor.seq);
    last = Math.max(last, item.timelineCursor.seq);
    anchorIndex = index + 1;
  }
  const anchor = history[anchorIndex];
  if (!anchor) return unfold(history);
  const control: HistoryFoldControl = {
    rowId: anchor.id,
    count: candidates.size,
    collapsed: range !== undefined,
    range: { epoch, first, last },
  };
  if (!range) return { ...unfold(history), control };
  return collapse(input, control, candidates, anchorIndex);
}

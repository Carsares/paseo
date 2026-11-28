import { isTurnBoundary, isTurnTrigger } from "../turn-membership";
import {
  getStreamItemMessageId,
  type StreamItem,
  type ThoughtItem,
  type TimelinePosition,
  type ToolCallItem,
  type TurnSummaryItem,
} from "@/types/stream";
import { summarizeToolCalls, type OverviewSummary } from "@/tool-calls/detail-level/overview/model";
import {
  agentSourceKey,
  getAgentSourceGroup,
  setAgentSourceGroup,
  setAgentSourcePresentation,
  type AgentSourceGroup,
  type AgentSourceInfo,
} from "../agent-interactions";
import { splitSourceReport } from "../reply-quote";

export interface TurnCollapse {
  tail: StreamItem[];
  /** Rows of expanded turns, which render inside the turn's indent rail. */
  nestedItemIds: ReadonlySet<string>;
  /** The host of the turn a folded message belongs to, for surfaces that must reveal it. */
  hostIdByFoldedMessageId: ReadonlyMap<string, string>;
  /** Mounted rows replaced by a closed turn's host, for preserving the reading position. */
  hostIdByHiddenRowId: ReadonlyMap<string, string>;
  /**
   * The summary rows by host. A mounted row renders again only when its item changes, so a fold
   * keeps the previous row object for a turn whose work and open state are unchanged.
   */
  summaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
}

export interface CollapseTurnsInput {
  tail: StreamItem[];
  /** The latest turn is still producing output, so it stays unfolded. */
  isLatestTurnOpen: boolean;
  collapseRegularTurns?: boolean;
  keepDetailVisible?: (item: StreamItem) => boolean;
  expandedHostIds: ReadonlySet<string>;
  /** The calls a tool-call group row stands for; undefined for a single call. */
  getGroupedCalls: (itemId: string) => readonly (ToolCallItem | ThoughtItem)[] | undefined;
  /** The previous fold of the same history, whose unchanged summary rows are reused. */
  previousSummaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();
const EMPTY_ROWS: ReadonlyMap<string, TurnSummaryItem> = new Map();
const EMPTY_HOSTS: ReadonlyMap<string, string> = new Map();
const NO_TOOLS = summarizeToolCalls([]);

export function isTimelineConclusionPreview(item: StreamItem): boolean {
  return item.kind === "assistant_message";
}

const sourceModeKey = Symbol("sourceReportMode");
type SourceReportMode = "delivery" | "original";
type SourceReportRow = StreamItem & { [sourceModeKey]?: SourceReportMode };
const projectedReports = new WeakMap<
  StreamItem,
  Partial<Record<SourceReportMode, SourceReportRow>>
>();

export function getTimelineSourceReportMode(item: StreamItem): SourceReportMode | undefined {
  return (item as SourceReportRow)[sourceModeKey];
}

function getExplicitReport(item: StreamItem): AgentSourceInfo | undefined {
  if (item.kind !== "user_message") return undefined;
  const source = getAgentSourceGroup(item)?.sourcesByItemId?.get(item.id);
  return source?.status === "completed" && splitSourceReport(source.text) ? source : undefined;
}

function projectSourceReport(item: StreamItem, source: AgentSourceInfo, mode: SourceReportMode) {
  let modes = projectedReports.get(item);
  if (!modes) projectedReports.set(item, (modes = {}));
  const previous = modes[mode];
  if (previous) return previous;
  const group: AgentSourceGroup = {
    firstItemId: item.id,
    itemCount: 1,
    requiresExpansion: false,
    sources: [source],
    sourcesByItemId: new Map([[item.id, source]]),
    ...(mode === "original" ? { opensOriginalReport: true } : {}),
  };
  const row = { ...item, [sourceModeKey]: mode };
  setAgentSourceGroup(row, group);
  setAgentSourcePresentation(row, { group, isGroupStart: true });
  modes[mode] = row;
  return row;
}

// The timeline does not carry provider commentary/final roles. Require explicit waiting
// language AND source events on both sides in the same canonical turn before hiding prose.
const WAITING_FOR_REPORTS =
  /^(?:(?:i(?:'ll| will) )?wait(?:ing)? for (?:the )?(?:remaining |other )?(?:subagent )?reports|(?:我先|我会|正在)?等(?:待)?(?:其余|其他)?(?:子\s*Agent\s*)?(?:汇报|回报))[.!。！]?$/iu;

function hasReportTransition(item: StreamItem): boolean {
  return (
    item.kind === "assistant_message" &&
    !item.turnMetrics &&
    !item.turnCanceled &&
    WAITING_FOR_REPORTS.test(item.text.trim())
  );
}

function collectReportEvidence(tail: StreamItem[], start: number, end: number, replyIndex: number) {
  const reports = new Map<number, AgentSourceInfo>();
  let lastHuman = start - 1;
  for (let index = start; index < end; index++) {
    const item = tail[index]!;
    const source = getExplicitReport(item);
    if (source) reports.set(index, source);
    if (
      index < replyIndex &&
      item.kind === "user_message" &&
      !item.sender &&
      !getAgentSourceGroup(item)
    ) {
      lastHuman = index;
    }
  }
  return { reports, lastHuman };
}

function summarizeTurn(
  items: readonly StreamItem[],
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): OverviewSummary {
  const calls: (ToolCallItem | ThoughtItem)[] = [];
  for (const item of items) {
    if ((item.kind === "tool_call" || item.kind === "thought") && !isTurnTrigger(item))
      calls.push(...(getGroupedCalls(item.id) ?? [item]));
  }
  return summarizeToolCalls(calls);
}

function hasWork(tools: OverviewSummary): boolean {
  const { paseoActions, thoughtCount: _thoughtCount, ...counts } = tools;
  return Object.keys(paseoActions).length > 0 || Object.values(counts).some((count) => count > 0);
}

function hasSameWork(a: OverviewSummary, b: OverviewSummary): boolean {
  const { paseoActions: actionsA, ...countsA } = a;
  const { paseoActions: actionsB, ...countsB } = b;
  return hasSameCounts(countsA, countsB) && hasSameCounts(actionsA, actionsB);
}

function hasSamePosition(a: TimelinePosition | undefined, b: TimelinePosition | undefined) {
  return a === b || (a !== undefined && b !== undefined && a.epoch === b.epoch && a.seq === b.seq);
}

function hasSameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function hasProtectedDetail(
  folded: readonly StreamItem[],
  { getGroupedCalls, keepDetailVisible }: CollapseTurnsInput,
): boolean {
  if (!keepDetailVisible) return false;
  // A group's latest call doesn't prove what the other calls contain.
  return folded.some((item) => (getGroupedCalls(item.id) ?? [item]).some(keepDetailVisible));
}

function summaryRow(
  host: StreamItem,
  expanded: boolean,
  tools: OverviewSummary,
  previous: TurnSummaryItem | undefined,
  sourceGroup?: AgentSourceGroup,
): TurnSummaryItem {
  if (
    previous &&
    previous.expanded === expanded &&
    getAgentSourceGroup(previous) === sourceGroup &&
    hasSameWork(previous.tools, tools) &&
    hasSamePosition(previous.timelineCursor, host.timelineCursor)
  ) {
    return previous;
  }
  const row: TurnSummaryItem = {
    kind: "turn_summary",
    id: `turn-summary:${host.id}`,
    // The row stands at its host's place in the timeline, so the reading position over it
    // still resolves to the turn's prompt.
    ...(host.timelineCursor !== undefined ? { timelineCursor: host.timelineCursor } : {}),
    ...(host.turnId !== undefined ? { turnId: host.turnId } : {}),
    timestamp: host.timestamp,
    hostId: host.id,
    expanded,
    tools,
  };
  if (sourceGroup) setAgentSourceGroup(row, sourceGroup);
  return row;
}

function staysVisibleWhenCollapsed(item: StreamItem): boolean {
  return isTurnTrigger(item) || item.kind === "compaction";
}

function isAssistantReply(item: StreamItem): boolean {
  return (
    item.kind === "assistant_message" ||
    (item.kind === "plugin" && item.sourceKind === "assistant_message")
  );
}

function isStructuredSource(group: AgentSourceGroup | undefined): boolean {
  return (
    group?.sources.some(
      (source) => source.status !== "message" || Boolean(source.taskId || source.rootMessageId),
    ) ?? false
  );
}

function findLastReplyIndex(tail: StreamItem[], start: number, end: number): number {
  for (let index = end - 1; index >= start; index -= 1) {
    const item = tail[index]!;
    if (!isAssistantReply(item)) continue;
    const messageId = getStreamItemMessageId(item);
    // A transformer can split one reply into several cards; keep the whole reply visible.
    while (index > start) {
      const previous = tail[index - 1]!;
      if (!isAssistantReply(previous) || getStreamItemMessageId(previous) !== messageId) break;
      index -= 1;
    }
    return index;
  }
  return -1;
}

function shouldKeepTurnDetails(
  folded: readonly StreamItem[],
  tools: OverviewSummary,
  input: CollapseTurnsInput,
): boolean {
  return hasProtectedDetail(folded, input) || (!hasWork(tools) && !folded.some(isAssistantReply));
}

/**
 * Folds each answered turn behind a summary row under its user message: everything the agent
 * did before its last message collapses into that row, and the last message stays in the chat.
 * A turn folds only once it is complete, its user message is loaded, and it sent messages or
 * called tools before its reply. Reasoning is revealed only when the turn opens.
 */
export function collapseTurns(input: CollapseTurnsInput): TurnCollapse {
  const { tail } = input;
  const output: StreamItem[] = [];
  const summaryRowsByHostId = new Map<string, TurnSummaryItem>();
  const nestedItemIds = new Set<string>();
  const hostIdByFoldedMessageId = new Map<string, string>();
  const hostIdByHiddenRowId = new Map<string, string>();
  let projectedSourceReports = false;

  const appendSourceBlocks = (items: StreamItem[], isClosed: boolean, sourceLed: boolean) => {
    for (let index = 0; index < items.length; ) {
      const host = items[index]!;
      const group = getAgentSourceGroup(host);
      if (
        !isClosed ||
        !group ||
        group.requiresExpansion ||
        group.firstItemId !== host.id ||
        index + group.itemCount > items.length
      ) {
        output.push(host);
        index += 1;
        continue;
      }
      let end = index + group.itemCount;
      const structured = isStructuredSource(group);
      if (sourceLed && index === 0 && !structured) {
        // Older source-only runs may include their response. A structured source
        // owns only the rows backed by its events, including in a source-led turn.
        while (end < items.length && !isTurnTrigger(items[end]!)) end += 1;
      }
      const expanded = input.expandedHostIds.has(host.id);
      const summary = summaryRow(
        host,
        expanded,
        NO_TOOLS,
        input.previousSummaryRowsByHostId.get(host.id),
        group,
      );
      output.push(summary);
      summaryRowsByHostId.set(host.id, summary);
      for (const row of items.slice(index, end)) {
        const revealed = input.getGroupedCalls(row.id) ?? [row];
        for (const item of revealed) {
          hostIdByFoldedMessageId.set(getStreamItemMessageId(item), host.id);
          if (expanded && !structured) nestedItemIds.add(item.id);
          else if (!expanded) hostIdByHiddenRowId.set(item.id, summary.id);
        }
        if (expanded) output.push(...revealed);
      }
      index = end;
    }
  };

  const appendExplicitReports = (
    runStart: number,
    runEnd: number,
    replyIndex: number,
    isClosed: boolean,
  ): boolean => {
    const { reports, lastHuman } = collectReportEvidence(tail, runStart, runEnd, replyIndex);
    if (!reports.size) return false;
    projectedSourceReports = true;
    const finalReply = replyIndex >= 0 ? tail[replyIndex] : undefined;
    const finalTurnId =
      isClosed && finalReply && !hasReportTransition(finalReply) ? finalReply.turnId : undefined;
    const hasMainAnswer = (index: number) =>
      Boolean(
        finalTurnId &&
        index > lastHuman &&
        index < replyIndex &&
        tail[index]?.turnId === finalTurnId,
      );
    const progressBySource = new Map<string, TurnSummaryItem>();
    for (let index = runStart; index < runEnd; index++) {
      const item = tail[index]!;
      const source = reports.get(index);
      if (!source) {
        // Preserve distinct delivery sequences separated by visible timeline rows.
        progressBySource.clear();
        output.push(item);
        continue;
      }
      if (!hasMainAnswer(index)) {
        output.push(projectSourceReport(item, source, "delivery"));
        continue;
      }
      const row = projectSourceReport(item, source, "original");
      const key = agentSourceKey(source);
      let summary = progressBySource.get(key);
      if (!summary) {
        summary = summaryRow(
          item,
          input.expandedHostIds.has(item.id),
          NO_TOOLS,
          input.previousSummaryRowsByHostId.get(item.id),
          getAgentSourceGroup(row),
        );
        progressBySource.set(key, summary);
        output.push(summary);
        summaryRowsByHostId.set(item.id, summary);
      }
      const { hostId, id: summaryId, expanded } = summary;
      const appendDetail = (detail: StreamItem) => {
        hostIdByFoldedMessageId.set(getStreamItemMessageId(detail), hostId);
        if (expanded) output.push(detail);
        else hostIdByHiddenRowId.set(detail.id, summaryId);
      };
      appendDetail(row);
      const transition = tail[index + 1];
      if (
        transition?.turnId === finalTurnId &&
        transition &&
        hasReportTransition(transition) &&
        reports.has(index + 2) &&
        hasMainAnswer(index + 2)
      ) {
        appendDetail(transition);
        index++;
      }
    }
    return true;
  };

  let runStart = 0;
  const flushRun = (runEnd: number) => {
    if (runEnd <= runStart) return;
    const host = tail[runStart]!;
    const isClosed = runEnd < tail.length || !input.isLatestTurnOpen;
    const replyIndex = findLastReplyIndex(tail, runStart + 1, runEnd);
    if (appendExplicitReports(runStart, runEnd, replyIndex, isClosed)) return;
    const sourceGroup = getAgentSourceGroup(host);
    const sourceLed = sourceGroup !== undefined;
    const structuredSourceLed = isStructuredSource(sourceGroup);
    if (
      input.collapseRegularTurns === false ||
      structuredSourceLed ||
      (runStart === 0 && !isTurnTrigger(host)) ||
      (host.kind !== "user_message" && host.kind !== "tool_call") ||
      !isClosed ||
      replyIndex <= runStart + 1
    ) {
      appendSourceBlocks(tail.slice(runStart, runEnd), isClosed, sourceLed);
      return;
    }
    const folded = tail.slice(runStart + 1, replyIndex);
    const tools = summarizeTurn(folded, input.getGroupedCalls);
    if (shouldKeepTurnDetails(folded, tools, input)) {
      appendSourceBlocks(tail.slice(runStart, runEnd), isClosed, false);
      return;
    }
    const expanded = input.expandedHostIds.has(host.id);
    const summary = summaryRow(
      host,
      expanded,
      tools,
      input.previousSummaryRowsByHostId.get(host.id),
    );
    summaryRowsByHostId.set(host.id, summary);
    const revealed = expanded
      ? folded.flatMap<StreamItem>((item) =>
          item.kind === "tool_call" || item.kind === "thought"
            ? [...(input.getGroupedCalls(item.id) ?? [item])]
            : [item],
        )
      : folded;
    for (const item of revealed) {
      if (staysVisibleWhenCollapsed(item) || getAgentSourceGroup(item)) continue;
      hostIdByFoldedMessageId.set(getStreamItemMessageId(item), host.id);
      if (expanded) nestedItemIds.add(item.id);
      else hostIdByHiddenRowId.set(item.id, host.id);
    }
    output.push(host, summary);
    appendSourceBlocks(
      [
        ...(expanded ? revealed : folded.filter(staysVisibleWhenCollapsed)),
        ...tail.slice(replyIndex, runEnd),
      ],
      isClosed,
      false,
    );
  };

  for (let index = 1; index < tail.length; index += 1) {
    if (!isTurnBoundary(tail[index - 1]!, tail[index]!)) continue;
    flushRun(index);
    runStart = index;
  }
  flushRun(tail.length);

  if (summaryRowsByHostId.size === 0 && !projectedSourceReports) {
    return {
      tail,
      nestedItemIds: EMPTY_IDS,
      hostIdByFoldedMessageId: EMPTY_HOSTS,
      hostIdByHiddenRowId: EMPTY_HOSTS,
      summaryRowsByHostId: EMPTY_ROWS,
    };
  }
  return {
    tail: output,
    nestedItemIds,
    hostIdByFoldedMessageId,
    hostIdByHiddenRowId,
    summaryRowsByHostId,
  };
}

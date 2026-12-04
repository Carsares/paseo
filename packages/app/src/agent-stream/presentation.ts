import { isTurnBoundary } from "./turn-membership";
import type { ChatDisplay } from "@/hooks/use-settings";
import type { TimelineItemTransform } from "@/plugins/timeline/model";
import { projectPluginTimelineItems } from "@/plugins/timeline/projection";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
  type PreparedToolCallHistory,
  type ToolCallDetailLevel,
  type ToolCallDetailProjection,
} from "@/tool-calls/detail-level/projection";
import { getStreamItemMessageId, type StreamItem, type UserMessageItem } from "@/types/stream";
import { collapseTurns, type TurnCollapse } from "./turn-collapse/model";
import type { ReadingRowReplacements } from "./reading-anchor";
import {
  createResultVisibility,
  getResultVisibilitySummary,
  type createZenTurnObserver,
} from "./result-visibility/model";
import {
  createAgentInteractionProjection,
  createAgentSourceGrouping,
  getAgentMessage,
  isSubagentReportStreamItem,
  setAgentSourcePresentation,
  type AgentSourceGroup,
  type HiddenItemIds,
} from "./agent-interactions";

function isSafeMainTimelineTool(item: Extract<StreamItem, { kind: "tool_call" }>): boolean {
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

function isSafeMainTimelineDetail(item: StreamItem): boolean {
  if (item.kind === "thought") return item.status === "ready";
  if (item.kind === "tool_call") return isSafeMainTimelineTool(item);
  return false;
}

/**
 * Keeps failed/in-progress tools, active thoughts, assistant replies, notifications,
 * todo lists, and plugin rows visible outside Main Control's built-in turn summaries.
 */
export function keepsMainTimelineDetailVisible(item: StreamItem): boolean {
  if (item.kind === "thought" || item.kind === "tool_call") return !isSafeMainTimelineDetail(item);
  return (
    item.kind === "assistant_message" ||
    item.kind === "notification" ||
    item.kind === "todo_list" ||
    item.kind === "plugin"
  );
}

interface PresentationInput {
  tail: StreamItem[];
  head: StreamItem[];
  transform: TimelineItemTransform | undefined;
  display: ChatDisplay;
  autoExpandReasoning?: boolean;
  /** User messages whose collapsed turn the reader opened. */
  expandedTurnHostIds: ReadonlySet<string>;
  isTurnActive: boolean;
  activeTurnId?: string | null;
  activeTurnStartedAt?: Date | null;
  keepTurnDetailVisible?: (item: StreamItem) => boolean;
  revealedMessageId?: string | null;
  /** Main chats hide agent lifecycle rows by default; detail panes pass true explicitly. */
  showAgentInteractions?: boolean;
  /** Main Control hides raw subagent report rows from the linear stream while keeping source rows for the directory. */
  hideSubagentReportsInStream?: boolean;
}

export interface StreamPresentation extends ToolCallDetailProjection {
  /** Source rows after interaction filtering, before plugins and display grouping. */
  sourceTail: StreamItem[];
  sourceHead: StreamItem[];
  /** Policy-filtered source rows eligible for display and in-session search. */
  searchableTail: StreamItem[];
  searchableHead: StreamItem[];
  hiddenItemIds: HiddenItemIds;
  /** Raw stream item IDs hidden by `hideSubagentReportsInStream`. */
  hiddenSubagentReportIds: HiddenItemIds;
  turns: Omit<TurnCollapse, "tail">;
  readingRowReplacements: ReadingRowReplacements & {
    /** Resolve an addressed message through its projections, without changing messages. */
    getExplicit(id: string): string | undefined;
  };
}

function groupedRowHosts(
  rows: readonly StreamItem[],
  groups: ToolCallDetailProjection["groupsByHostId"],
): ReadonlyMap<string, string> {
  const hosts = new Map<string, string>();
  for (const row of rows) {
    const group = groups.get(row.id);
    if (!group) continue;
    for (const call of group.run.calls) {
      if (call.id !== row.id) hosts.set(call.id, row.id);
    }
  }
  return hosts;
}

interface RowIdentities {
  rowIdBySourceId: ReadonlyMap<string, string>;
  sourceIdByRowId: ReadonlyMap<string, string>;
}

interface StreamRowIdentities {
  tail: RowIdentities;
  head: RowIdentities;
}

function createRowIdentityIndex() {
  let source: StreamItem[] | undefined;
  let identities: RowIdentities | undefined;
  return (rows: StreamItem[]): RowIdentities => {
    if (source === rows && identities) return identities;
    const rowIdBySourceId = new Map<string, string>();
    const sourceIdByRowId = new Map<string, string>();
    for (const item of rows) {
      const displayed = getResultVisibilitySummary(item) ?? item;
      const sourceId =
        displayed.kind === "turn_summary" ? displayed.hostId : getStreamItemMessageId(displayed);
      // A plugin can split one source into several rows. Enter at the first row.
      if (!rowIdBySourceId.has(sourceId)) rowIdBySourceId.set(sourceId, item.id);
      sourceIdByRowId.set(item.id, sourceId);
    }
    source = rows;
    identities = { rowIdBySourceId, sourceIdByRowId };
    return identities;
  };
}

function sourceIdForRow(rows: StreamRowIdentities | undefined, id: string): string | undefined {
  return rows?.head.sourceIdByRowId.get(id) ?? rows?.tail.sourceIdByRowId.get(id);
}

function rowIdForSource(rows: StreamRowIdentities, id: string): string | undefined {
  return rows.head.rowIdBySourceId.get(id) ?? rows.tail.rowIdBySourceId.get(id);
}

interface ReadingProjectionInput {
  previous: StreamRowIdentities | undefined;
  displayed: StreamRowIdentities;
  beforeGrouping: StreamRowIdentities;
  interactions: ReadingRowReplacements;
  groups: ReadingRowReplacements;
  visibility?: ReadingRowReplacements;
  omittedSources: {
    tail: OmittedSourceProjection;
    head: OmittedSourceProjection;
  };
  hiddenReports?: {
    tail: OmittedSourceProjection;
    head: OmittedSourceProjection;
  };
  revealedMessageId: string | null | undefined;
  turns: StreamPresentation["turns"];
}

interface OmittedSourceProjection {
  source: StreamItem[];
  positions: ReadonlyMap<string, number>;
}

function omittedSourceReplacement(
  projection: OmittedSourceProjection,
  displayed: RowIdentities,
  sourceId: string,
  revealedMessageId: string | null | undefined,
): string | undefined {
  const { source, positions } = projection;
  const position = positions.get(sourceId);
  if (position === undefined) return undefined;
  const epoch = source[position]?.timelineCursor?.epoch;
  const visibleRowAt = (item: StreamItem) => {
    const id = getStreamItemMessageId(item);
    if (id === revealedMessageId) return undefined;
    const candidateEpoch = item.timelineCursor?.epoch;
    if (epoch && candidateEpoch && epoch !== candidateEpoch) return undefined;
    return displayed.rowIdBySourceId.get(id);
  };

  // Prefer the earlier part of the same turn so its prompt can take over a removed
  // answer. Otherwise stay at the next surviving source, or the preceding one at the end.
  let earlier: string | undefined;
  let sameTurn = true;
  for (let index = position - 1; index >= 0; index--) {
    const item = source[index]!;
    sameTurn = sameTurn && !isTurnBoundary(item, source[index + 1]!);
    earlier = visibleRowAt(item);
    if (earlier) break;
  }
  if (earlier && sameTurn) return earlier;
  for (let index = position + 1; index < source.length; index++) {
    const next = visibleRowAt(source[index]!);
    if (next) return next;
  }
  return earlier;
}

function staysInEpochToSegmentEdge(
  source: StreamItem[],
  position: number,
  step: 1 | -1,
  epoch: string,
): boolean {
  // An omitted row can still mark an epoch boundary before the segment edge.
  for (let i = position + step; i >= 0 && i < source.length; i += step) {
    const candidateEpoch = source[i]!.timelineCursor?.epoch;
    if (candidateEpoch !== undefined && candidateEpoch !== epoch) return false;
  }
  return true;
}

function adjacentOmittedSourceReplacement(
  omittedSources: ReadingProjectionInput["omittedSources"],
  displayedRows: StreamRowIdentities,
  revealedMessageId: string | null | undefined,
  sourceId: string,
): string | undefined {
  const { tail, head } = omittedSources;
  const tailPosition = tail.positions.get(sourceId);
  const fromTail = tailPosition !== undefined;
  const position = tailPosition ?? head.positions.get(sourceId);
  if (position === undefined) return undefined;
  const source = fromTail ? tail.source : head.source;
  const epoch = source[position]?.timelineCursor?.epoch;
  // Keep legacy rows eligible for same-segment replacement only.
  if (epoch === undefined) return undefined;

  const step = fromTail ? 1 : -1;
  if (!staysInEpochToSegmentEdge(source, position, step, epoch)) return undefined;

  const adjacent = fromTail ? head.source : tail.source;
  const displayed = fromTail ? displayedRows.head : displayedRows.tail;
  for (let i = fromTail ? 0 : adjacent.length - 1; i >= 0 && i < adjacent.length; i += step) {
    const item = adjacent[i]!;
    const candidateEpoch = item.timelineCursor?.epoch;
    if (candidateEpoch === undefined) continue;
    if (candidateEpoch !== epoch) break;
    const id = getStreamItemMessageId(item);
    if (id === revealedMessageId) continue;
    const row = displayed.rowIdBySourceId.get(id);
    if (row !== undefined) return row;
  }
  return undefined;
}

function resolveOmittedReplacement(
  omittedSources: ReadingProjectionInput["omittedSources"],
  displayed: StreamRowIdentities,
  revealedMessageId: string | null | undefined,
  sourceId: string,
): string | undefined {
  return (
    omittedSourceReplacement(omittedSources.tail, displayed.tail, sourceId, revealedMessageId) ??
    omittedSourceReplacement(omittedSources.head, displayed.head, sourceId, revealedMessageId) ??
    adjacentOmittedSourceReplacement(omittedSources, displayed, revealedMessageId, sourceId)
  );
}

function readingRowReplacements(
  input: ReadingProjectionInput,
): StreamPresentation["readingRowReplacements"] {
  const getSourceId = (id: string) =>
    sourceIdForRow(input.previous, id) ?? sourceIdForRow(input.beforeGrouping, id) ?? id;
  const getExplicit = (id: string) => {
    if (sourceIdForRow(input.displayed, id) !== undefined) return undefined;
    const visibilityTarget = input.visibility?.get(id);
    if (visibilityTarget && sourceIdForRow(input.displayed, visibilityTarget) !== undefined) {
      return visibilityTarget;
    }
    const sourceId = getSourceId(id);
    const interactionHost = input.interactions.get(sourceId) ?? sourceId;
    const currentRow = rowIdForSource(input.beforeGrouping, interactionHost) ?? interactionHost;
    // Expanded turns render individual calls; their earlier group must not capture them.
    const groupHost = input.turns.nestedItemIds.has(currentRow)
      ? currentRow
      : (input.groups.get(currentRow) ?? currentRow);
    const foldedHost = input.turns.hostIdByHiddenRowId.get(groupHost) ?? groupHost;
    const visibilityHost = input.visibility?.get(foldedHost);
    const target = visibilityHost ?? rowIdForSource(input.displayed, foldedHost) ?? foldedHost;
    const targetExists = sourceIdForRow(input.displayed, target) !== undefined;
    return target !== id && targetExists ? target : undefined;
  };
  return {
    getExplicit,
    get(id) {
      if (sourceIdForRow(input.displayed, id) !== undefined) return undefined;
      const target = getExplicit(id);
      if (target !== undefined) return target;
      const sourceId = getSourceId(id);
      return (
        resolveOmittedReplacement(
          input.omittedSources,
          input.displayed,
          input.revealedMessageId,
          sourceId,
        ) ??
        (input.hiddenReports
          ? resolveOmittedReplacement(
              input.hiddenReports,
              input.displayed,
              input.revealedMessageId,
              sourceId,
            )
          : undefined)
      );
    },
  };
}

function latestRetainedTurnIsOpen(
  projection: ToolCallDetailProjection,
  input: PresentationInput,
): boolean {
  const last = projection.tail.at(-1) ?? null;
  const first = projection.head[0] ?? null;
  // Without head rows, the latest retained turn is live only while the active run is that
  // turn. A run that has not opened yet carries no id and belongs to the next turn.
  if (!first) {
    return input.isTurnActive && (last?.turnId === undefined || input.activeTurnId === last.turnId);
  }
  const activeTurnIsAnother =
    input.activeTurnId && last?.turnId && input.activeTurnId !== last.turnId;
  return !isTurnBoundary(last, first) && !activeTurnIsAnother;
}

const NO_COLLAPSED_TURNS: StreamPresentation["turns"] = collapseTurns({
  tail: [],
  isLatestTurnOpen: false,
  expandedHostIds: new Set(),
  getGroupedCalls: () => undefined,
  previousSummaryRowsByHostId: new Map(),
});

type DisplayProjection = Omit<
  StreamPresentation,
  | "readingRowReplacements"
  | "sourceTail"
  | "sourceHead"
  | "searchableTail"
  | "searchableHead"
  | "hiddenItemIds"
  | "hiddenSubagentReportIds"
>;

const NO_HIDDEN_REPORTS: HiddenItemIds = new Set();

function filterSubagentReportSegment(items: StreamItem[]): {
  rows: StreamItem[];
  omitted: OmittedSourceProjection;
  hiddenIds: ReadonlySet<string>;
} {
  let rows: StreamItem[] | null = null;
  const positions = new Map<string, number>();
  const hiddenIds = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (isSubagentReportStreamItem(item)) {
      if (rows === null) rows = items.slice(0, index);
      positions.set(getStreamItemMessageId(item), index);
      hiddenIds.add(item.id);
      continue;
    }
    if (rows !== null) rows.push(item);
  }
  return {
    rows: rows ?? items,
    omitted: { source: items, positions },
    hiddenIds,
  };
}

function createSubagentReportDisplayFilter() {
  let tailSource: StreamItem[] | undefined;
  let tailHide = false;
  let tailResult: ReturnType<typeof filterSubagentReportSegment> | undefined;
  let lastHeadRows: StreamItem[] | undefined;

  return (tail: StreamItem[], head: StreamItem[], hide: boolean) => {
    if (!hide) {
      return {
        tail,
        head,
        hiddenIds: NO_HIDDEN_REPORTS,
        omitted: undefined,
      };
    }
    if (!tailResult || tailSource !== tail || tailHide !== hide) {
      tailResult = filterSubagentReportSegment(tail);
      tailSource = tail;
      tailHide = hide;
    }
    const headResult = filterSubagentReportSegment(head);
    let filteredHead = headResult.rows;
    if (
      lastHeadRows &&
      filteredHead.length === lastHeadRows.length &&
      filteredHead.every((row, index) => row === lastHeadRows![index])
    ) {
      filteredHead = lastHeadRows;
    } else {
      lastHeadRows = filteredHead;
    }
    let hiddenIds: HiddenItemIds = NO_HIDDEN_REPORTS;
    if (tailResult.hiddenIds.size > 0 && headResult.hiddenIds.size > 0) {
      hiddenIds = new Set([...tailResult.hiddenIds, ...headResult.hiddenIds]);
    } else if (tailResult.hiddenIds.size > 0) {
      hiddenIds = tailResult.hiddenIds;
    } else if (headResult.hiddenIds.size > 0) {
      hiddenIds = headResult.hiddenIds;
    }
    const omitted =
      hiddenIds.size > 0 ? { tail: tailResult.omitted, head: headResult.omitted } : undefined;
    return {
      tail: tailResult.rows,
      head: filteredHead,
      hiddenIds,
      omitted,
    };
  };
}

function mergeMaps<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  if (a.size === 0) return b;
  if (b.size === 0) return a;
  return new Map([...a, ...b]);
}

function mergeTurns(
  a: StreamPresentation["turns"],
  b: StreamPresentation["turns"],
): StreamPresentation["turns"] {
  if (!b.summaryRowsByHostId.size) return a;
  if (!a.summaryRowsByHostId.size) return b;
  const nestedItemIds =
    b.nestedItemIds.size === 0
      ? a.nestedItemIds
      : new Set([...a.nestedItemIds, ...b.nestedItemIds]);
  return {
    summaryRowsByHostId: mergeMaps(a.summaryRowsByHostId, b.summaryRowsByHostId),
    hostIdByFoldedMessageId: mergeMaps(a.hostIdByFoldedMessageId, b.hostIdByFoldedMessageId),
    hostIdByHiddenRowId: mergeMaps(a.hostIdByHiddenRowId, b.hostIdByHiddenRowId),
    nestedItemIds,
  };
}

function createSelectedSourceProjection() {
  let lastRows: StreamItem[] | undefined;
  let lastSource: StreamItem[] | undefined;
  let lastMessageId: string | null | undefined;
  let output: StreamItem[] = [];
  return (rows: StreamItem[], source: StreamItem[], messageId: string | null | undefined) => {
    if (!messageId) return rows;
    if (rows === lastRows && source === lastSource && messageId === lastMessageId) return output;
    lastRows = rows;
    lastSource = source;
    lastMessageId = messageId;
    output = rows;
    if (rows.some((item) => getStreamItemMessageId(item) === messageId)) return output;
    // An explicit empty plugin replacement still has a searchable source row. Insert only
    // the selected source at its original place, using the already filtered timeline.
    const index = source.findIndex((item) => getStreamItemMessageId(item) === messageId);
    const item = source[index];
    if (!item) return output;
    const followingIds = new Set(source.slice(index + 1).map(getStreamItemMessageId));
    const next = rows.findIndex((row) => followingIds.has(getStreamItemMessageId(row)));
    const insertion = next < 0 ? rows.length : next;
    output = [...rows.slice(0, insertion), item, ...rows.slice(insertion)];
    return output;
  };
}

function createSelectedFoldProjection() {
  let lastResult: DisplayProjection | undefined;
  let lastTail: StreamItem[] | undefined;
  let lastMessageId: string | null | undefined;
  let output: StreamItem[] = [];
  return (result: DisplayProjection, tail: StreamItem[], messageId: string | null | undefined) => {
    if (!messageId) return result.tail;
    const hostId = result.turns.hostIdByFoldedMessageId.get(messageId);
    const summary = hostId ? result.turns.summaryRowsByHostId.get(hostId) : undefined;
    if (!summary || summary.expanded) return result.tail;
    if (lastResult?.tail === result.tail && lastTail === tail && lastMessageId === messageId)
      return output;
    lastResult = result;
    lastTail = tail;
    lastMessageId = messageId;
    // A hit inside an existing source fold reveals only the matching rows.
    const selected = tail.filter((row) => getStreamItemMessageId(row) === messageId);
    output = result.tail.flatMap((row) => (row === summary ? [row, ...selected] : [row]));
    return output;
  };
}

/** Source messages reach plugins before display projection. */
export function createStreamPresentation(observeTurn?: ReturnType<typeof createZenTurnObserver>) {
  const projectAgentInteractions = createAgentInteractionProjection();
  const filterSubagentReports = createSubagentReportDisplayFilter();
  const groupAgentSources = createAgentSourceGrouping();
  const userMessageCache = new WeakMap<UserMessageItem, UserMessageItem>();
  const pluginSources = new WeakMap<StreamItem, StreamItem>();
  const getSource = (row: StreamItem) => pluginSources.get(row) ?? row;
  const projectVisibility = createResultVisibility(observeTurn);
  const selectHistorySource = createSelectedSourceProjection();
  const selectHeadSource = createSelectedSourceProjection();
  const selectFoldedSource = createSelectedFoldProjection();

  function presentUserMessage(item: UserMessageItem): UserMessageItem {
    const cached = userMessageCache.get(item);
    if (cached) return cached;

    // Recognize the complete voice envelope, including older messages without the
    // instruction suffix. Leave quoted examples and unrelated XML untouched.
    const spokenInput =
      /^\s*<spoken-input>([\s\S]*?)<\/spoken-input>(?:\s*<instruction>This message was spoken by the user\.[\s\S]*?<\/instruction>)?\s*$/.exec(
        item.text,
      );
    const projected = spokenInput ? { ...item, text: spokenInput[1].trim() } : item;
    userMessageCache.set(item, projected);
    return projected;
  }

  let historySource: StreamItem[] | undefined;
  let historyTransform: TimelineItemTransform | undefined;
  let historyShowInteractions: boolean | undefined;
  let historySourceBoundary: ReadonlyMap<string, AgentSourceGroup> | undefined;
  let historyRows: StreamItem[] = [];
  let historyOmittedSources: OmittedSourceProjection = { source: [], positions: new Map() };
  let hasHistorySources = false;
  let preparedTail: StreamItem[] | undefined;
  let preparedAutoExpandReasoning: boolean | undefined;
  let preparedLevel: ToolCallDetailLevel | undefined;
  let preparedHistory: PreparedToolCallHistory | null = null;
  let historyGroupHosts: ReadonlyMap<string, string> = new Map();
  let collapsedSource: StreamItem[] | undefined;
  let collapsedIsLatestTurnOpen = false;
  let collapsedRegularTurns = false;
  let collapsedKeepDetailVisible: PresentationInput["keepTurnDetailVisible"];
  let collapsedExpandedHostIds: ReadonlySet<string> | undefined;
  let collapsed: TurnCollapse | undefined;
  const indexHistory = createRowIdentityIndex();
  const indexHead = createRowIdentityIndex();
  const indexDisplayedTail = createRowIdentityIndex();
  const indexDisplayedHead = createRowIdentityIndex();
  let previousDisplayedRows: StreamRowIdentities | undefined;
  let originalTransform: TimelineItemTransform | undefined;
  let simplifiedTransform: TimelineItemTransform | undefined;

  function withoutSourceTransform(transform: TimelineItemTransform | undefined) {
    if (originalTransform !== transform) {
      originalTransform = transform;
      simplifiedTransform = transform
        ? (input) => {
            if (input.item.type === "tool_call" && input.item.agentMessage) return undefined;
            return transform(input);
          }
        : undefined;
    }
    return simplifiedTransform;
  }

  function presentRows(
    item: StreamItem,
    group: AgentSourceGroup | undefined,
    showAgentInteractions: boolean,
  ): StreamItem[] {
    const message = getAgentMessage(item);
    if (!message || (showAgentInteractions && message.event !== "message")) {
      return [item.kind === "user_message" ? presentUserMessage(item) : item];
    }
    const projected: UserMessageItem = {
      kind: "user_message",
      id: item.id,
      turnId: item.turnId,
      timelineCursor: item.timelineCursor,
      timestamp: item.timestamp,
      text: message.text,
      sender: message.sender,
    };
    if (group) {
      setAgentSourcePresentation(projected, {
        group,
        isGroupStart: group.firstItemId === item.id,
      });
    }
    return [projected];
  }

  function projectRows(
    items: StreamItem[],
    transform: TimelineItemTransform | undefined,
    showInteractions: boolean,
    getSourceGroup: (id: string) => AgentSourceGroup | undefined,
    streaming = false,
  ): { rows: StreamItem[]; omitted: OmittedSourceProjection } {
    // In simplified mode an incoming event is a prompt. Preserve provenance even
    // if an installed plugin handles the underlying tool type.
    const transformable = projectPluginTimelineItems(
      items,
      showInteractions ? transform : withoutSourceTransform(transform),
      streaming ? "streaming" : "complete",
    );
    const omitted = new Map<string, number>();
    if (transformable !== items) {
      const originals = new Map(items.map((item) => [getStreamItemMessageId(item), item]));
      const represented = new Set<string>();
      for (const row of transformable) {
        const messageId = getStreamItemMessageId(row);
        represented.add(messageId);
        if (row.kind !== "plugin" || !row.sourceId) continue;
        const source = originals.get(messageId);
        if (source) pluginSources.set(row, source);
      }
      for (const [index, item] of items.entries()) {
        const messageId = getStreamItemMessageId(item);
        if (!represented.has(messageId)) omitted.set(messageId, index);
      }
    }
    return {
      rows: transformable.flatMap((item) =>
        presentRows(item, getSourceGroup(item.id), showInteractions),
      ),
      omitted: { source: items, positions: omitted },
    };
  }

  function collapse(
    projection: ToolCallDetailProjection,
    input: PresentationInput,
  ): DisplayProjection {
    const collapseRegularTurns = input.display === "collapseTurns";
    if (!collapseRegularTurns && (input.showAgentInteractions || !hasHistorySources)) {
      return { ...projection, turns: NO_COLLAPSED_TURNS };
    }
    // Live text updates reach the head only, so the folded history is reused until the
    // retained rows, the latest turn's liveness, or the reader's expanded turns change.
    const isLatestTurnOpen = latestRetainedTurnIsOpen(projection, input);
    if (
      !collapsed ||
      collapsedSource !== projection.tail ||
      collapsedIsLatestTurnOpen !== isLatestTurnOpen ||
      collapsedRegularTurns !== collapseRegularTurns ||
      collapsedKeepDetailVisible !== input.keepTurnDetailVisible ||
      collapsedExpandedHostIds !== input.expandedTurnHostIds
    ) {
      collapsed = collapseTurns({
        tail: projection.tail,
        isLatestTurnOpen,
        collapseRegularTurns,
        keepDetailVisible: input.keepTurnDetailVisible,
        expandedHostIds: input.expandedTurnHostIds,
        getGroupedCalls: (itemId) => projection.groupsByHostId.get(itemId)?.run.calls,
        previousSummaryRowsByHostId:
          collapsed?.summaryRowsByHostId ?? NO_COLLAPSED_TURNS.summaryRowsByHostId,
      });
      collapsedSource = projection.tail;
      collapsedIsLatestTurnOpen = isLatestTurnOpen;
      collapsedRegularTurns = collapseRegularTurns;
      collapsedKeepDetailVisible = input.keepTurnDetailVisible;
      collapsedExpandedHostIds = input.expandedTurnHostIds;
    }
    const { tail, ...turns } = collapsed;
    if (turns.nestedItemIds.size === 0) return { ...projection, tail, turns };
    // Opening a turn reveals its raw calls; those rows must not become group hosts again.
    const withoutExpandedRows = (groups: StreamPresentation["groupsByHostId"]) => ({
      size: groups.size - [...turns.nestedItemIds].filter((id) => groups.has(id)).length,
      get: (id: string) => (turns.nestedItemIds.has(id) ? undefined : groups.get(id)),
      has: (id: string) => !turns.nestedItemIds.has(id) && groups.has(id),
    });
    return {
      ...projection,
      tail,
      turns,
      groupsByHostId: withoutExpandedRows(projection.groupsByHostId),
      historyGroupUpdatesByHostId: withoutExpandedRows(projection.historyGroupUpdatesByHostId),
    };
  }

  function projectResults(
    projection: DisplayProjection,
    input: PresentationInput,
    streams: { unfoldedTail: StreamItem[]; sourceTail: StreamItem[]; sourceHead: StreamItem[] },
  ) {
    const { display, revealedMessageId } = input;
    if (display !== "hideSuccessful" && display !== "zen") {
      // A legacy background turn may start and finish before the reader first opens Zen.
      projectVisibility.observeTurn({
        sourceTail: streams.sourceTail,
        sourceHead: streams.sourceHead,
        isTurnActive: input.isTurnActive,
        activeTurnStartedAt: input.activeTurnStartedAt,
      });
      return { result: projection, visibility: undefined };
    }
    const tail = selectFoldedSource(projection, streams.unfoldedTail, revealedMessageId);
    const projected = projectVisibility({
      display,
      tail,
      head: projection.head,
      sourceTail: streams.sourceTail,
      sourceHead: streams.sourceHead,
      getSource,
      keepDetailVisible: input.keepTurnDetailVisible,
      revealedMessageId,
      expandedHostIds: input.expandedTurnHostIds,
      isTurnActive: input.isTurnActive,
      activeTurnId: input.activeTurnId,
      activeTurnStartedAt: input.activeTurnStartedAt,
    });
    const turns = mergeTurns(projection.turns, mergeTurns(projected.tail, projected.head));
    const result = { ...projection, tail: projected.tail.rows, head: projected.head.rows, turns };
    const visibility: ReadingRowReplacements = {
      get: (id) =>
        projected.head.hostIdByHiddenRowId.get(id) ?? projected.tail.hostIdByHiddenRowId.get(id),
    };
    return { result, visibility };
  }

  return (input: PresentationInput): StreamPresentation => {
    // Interaction rows are removed before plugin transforms, tool grouping, and turn folding.
    // Keep the raw source projection intact for the left 3-category report directory and jump
    // resolution, while applying Main Control's subagent-report display policy before visible
    // row derivation, source grouping, turn folding, and in-session search.
    const interactionProjection = projectAgentInteractions({
      tail: input.tail,
      head: input.head,
      showAgentInteractions: input.showAgentInteractions,
    });
    const sourceTail = interactionProjection.tail;
    const sourceHead = interactionProjection.head;
    const hideSubagentReports = input.hideSubagentReportsInStream === true;
    const reportFilter = filterSubagentReports(sourceTail, sourceHead, hideSubagentReports);
    const displaySourceTail = reportFilter.tail;
    const displaySourceHead = reportFilter.head;
    const showInteractions = input.showAgentInteractions === true;
    const sources = showInteractions
      ? undefined
      : groupAgentSources(displaySourceTail, displaySourceHead);
    const usesResultVisibility = input.display === "hideSuccessful" || input.display === "zen";
    // In Main Control, the turn summary owns tool folding so a completed call
    // cannot become the visible host of a group containing a failed or opaque one.
    const canGroupTools =
      !usesResultVisibility && input.display !== "full" && !input.keepTurnDetailVisible;
    const level: ToolCallDetailLevel = canGroupTools ? "overview" : "detailed";
    // Retained history is not reprojected or regrouped on each live text update.
    if (
      historySource !== displaySourceTail ||
      historyTransform !== input.transform ||
      historyShowInteractions !== showInteractions ||
      historySourceBoundary !== sources?.boundary
    ) {
      const history = projectRows(
        displaySourceTail,
        input.transform,
        showInteractions,
        (id) => sources?.boundary.get(id) ?? sources?.history.get(id),
      );
      historyRows = history.rows;
      historyOmittedSources = history.omitted;
      historySource = displaySourceTail;
      historyTransform = input.transform;
      historyShowInteractions = showInteractions;
      historySourceBoundary = sources?.boundary;
      hasHistorySources = historyRows.some((item) => sources?.history.has(item.id));
    }
    const projectedHead = projectRows(
      displaySourceHead,
      input.transform,
      showInteractions,
      (id) => sources?.boundary.get(id) ?? sources?.live.get(id),
      true,
    );
    const revealedMessageId = usesResultVisibility ? input.revealedMessageId : undefined;
    const visibleHistory = selectHistorySource(historyRows, displaySourceTail, revealedMessageId);
    const head = selectHeadSource(projectedHead.rows, displaySourceHead, revealedMessageId);
    if (
      preparedTail !== historyRows ||
      preparedLevel !== level ||
      preparedAutoExpandReasoning !== input.autoExpandReasoning
    ) {
      preparedHistory = prepareToolCallHistory(level, historyRows, input.autoExpandReasoning);
      historyGroupHosts = preparedHistory
        ? groupedRowHosts(preparedHistory.grouped.tail, preparedHistory.grouped.groupsByHostId)
        : new Map();
      preparedTail = historyRows;
      preparedLevel = level;
      preparedAutoExpandReasoning = input.autoExpandReasoning;
    }
    const projection = projectToolCallDetailLevel({
      level,
      tail: visibleHistory,
      head,
      preparedHistory,
      isTurnActive: input.isTurnActive,
    });
    const collapsedResult = collapse(projection, input);
    const { result, visibility } = projectResults(collapsedResult, input, {
      unfoldedTail: projection.tail,
      sourceTail,
      sourceHead,
    });
    // Only the trailing retained group can absorb head rows. Reuse the retained
    // index across streaming updates rather than walking the full history again.
    const last = projection.tail.at(-1);
    const liveGroupHosts = groupedRowHosts(
      last ? [last, ...projection.head] : projection.head,
      projection.groupsByHostId,
    );
    const retainedGroupHosts = historyGroupHosts;
    const beforeGrouping = { tail: indexHistory(visibleHistory), head: indexHead(head) };
    const displayed = {
      tail: indexDisplayedTail(result.tail),
      head: indexDisplayedHead(result.head),
    };
    const replacements = readingRowReplacements({
      previous: previousDisplayedRows,
      displayed,
      beforeGrouping,
      interactions: interactionProjection.readingRowReplacements,
      groups: { get: (id) => liveGroupHosts.get(id) ?? retainedGroupHosts.get(id) },
      turns: collapsedResult.turns,
      visibility,
      omittedSources: { tail: historyOmittedSources, head: projectedHead.omitted },
      hiddenReports: reportFilter.omitted,
      revealedMessageId,
    });
    previousDisplayedRows = displayed;
    return {
      ...result,
      sourceTail,
      sourceHead,
      searchableTail: displaySourceTail,
      searchableHead: displaySourceHead,
      hiddenItemIds: interactionProjection.hiddenItemIds,
      hiddenSubagentReportIds: reportFilter.hiddenIds,
      readingRowReplacements: replacements,
    };
  };
}

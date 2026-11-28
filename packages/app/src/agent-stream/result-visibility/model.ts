import { z } from "zod";
import { getPaseoToolActionLabel } from "@getpaseo/protocol/paseo-tool-presentation/index";
import {
  isLikelyExternalToolName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import { summarizeToolCalls } from "@/tool-calls/detail-level/overview/model";
import {
  getStreamItemMessageId,
  type AgentToolCallData,
  type StreamItem,
  type ToolCallItem,
  type TurnSummaryItem,
} from "@/types/stream";
import { isTurnBoundary, isTurnTrigger } from "../turn-membership";
import type { TurnCollapse } from "../turn-collapse/model";

type ResultVisibilityDisplay = "hideSuccessful" | "zen";

interface SegmentInput {
  rows: StreamItem[];
  display: ResultVisibilityDisplay;
  getSource: (row: StreamItem) => StreamItem;
  keepDetailVisible?: (item: StreamItem) => boolean;
  revealedMessageId?: string | null;
  expandedHostIds: ReadonlySet<string>;
  previous: Segment | undefined;
}

interface Segment extends Omit<TurnCollapse, "tail"> {
  rows: StreamItem[];
  successfulHosts: ReadonlyMap<string, string>;
}

const INTERACTION_TOOLS = new Set([
  "ask_user_question",
  "askuserquestion",
  "exitplanmode",
  "plan_approval",
  "question",
  "request_user_input",
  "request_user_input_async",
]);

function hasExceptionalResult(metadata: AgentToolCallData["metadata"]): boolean {
  return (
    metadata?.approved === false ||
    metadata?.isError === true ||
    metadata?.risk === true ||
    metadata?.verified === false ||
    metadata?.unverified === true
  );
}

function hasSuccessfulDetail(detail: AgentToolCallData["detail"]): boolean {
  switch (detail.type) {
    case "shell":
      return detail.exitCode === 0;
    case "fetch":
      return detail.code !== undefined && detail.code >= 200 && detail.code < 300;
    case "read":
    case "write":
    case "edit":
    case "search":
      return true;
    default:
      return false;
  }
}

export function isSuccessfulTool(item: StreamItem): item is ToolCallItem {
  if (item.kind !== "tool_call" || item.payload.source !== "agent") return false;
  const { detail, error, metadata, name, status } = item.payload.data;
  const settled = status === "completed" && error == null;
  if (!settled || item.turnCanceled || hasExceptionalResult(metadata)) return false;
  if (isTurnTrigger(item) || getPaseoToolActionLabel(name)) return false;
  if (INTERACTION_TOOLS.has(normalizeToolName(name)) || isLikelyExternalToolName(name))
    return false;
  return hasSuccessfulDetail(detail);
}

function createSegment(rows: StreamItem[]): Segment {
  return {
    rows,
    summaryRowsByHostId: new Map(),
    hostIdByFoldedMessageId: new Map(),
    hostIdByHiddenRowId: new Map(),
    nestedItemIds: new Set(),
    successfulHosts: new Map(),
  };
}

function isRevealed(item: StreamItem, input: SegmentInput): boolean {
  return getStreamItemMessageId(item) === input.revealedMessageId;
}

const summaryByFooterRow = new WeakMap<ToolCallItem, TurnSummaryItem>();
const footerRowBySummary = new WeakMap<TurnSummaryItem, ToolCallItem>();
const metricsByPluginFooter = new WeakMap<StreamItem, NonNullable<ToolCallItem["turnMetrics"]>>();
const pluginFooterByRow = new WeakMap<StreamItem, StreamItem>();

/** A folded tool can own the existing footer while still rendering as a summary. */
export function getResultVisibilitySummary(item: StreamItem): TurnSummaryItem | undefined {
  return item.kind === "tool_call" ? summaryByFooterRow.get(item) : undefined;
}

export function getResultVisibilityPluginMetrics(item: StreamItem) {
  return metricsByPluginFooter.get(item);
}

function pluginRowWithFooter(row: StreamItem, metrics: ToolCallItem["turnMetrics"]): StreamItem {
  if (row.kind !== "plugin" || !metrics?.length) return row;
  const previous = pluginFooterByRow.get(row);
  if (previous && metricsByPluginFooter.get(previous) === metrics) return previous;
  const footer = { ...row };
  pluginFooterByRow.set(row, footer);
  metricsByPluginFooter.set(footer, metrics);
  return footer;
}

function summaryRowWithFooter(
  summary: TurnSummaryItem,
  last: ToolCallItem,
  metrics: ToolCallItem["turnMetrics"],
): StreamItem {
  if (!metrics?.length || summary.expanded) return summary;
  const previous = footerRowBySummary.get(summary);
  if (previous?.timestamp === last.timestamp && previous.turnMetrics === metrics) return previous;
  const row: ToolCallItem = {
    ...last,
    id: summary.id,
    turnId: summary.turnId,
    timelineCursor: summary.timelineCursor,
    turnMetrics: metrics,
  };
  footerRowBySummary.set(summary, row);
  summaryByFooterRow.set(row, summary);
  return row;
}

function chooseSuccessfulHost(
  sources: ReadonlyMap<string, ToolCallItem>,
  input: SegmentInput,
): string {
  const previousHosts = new Set<string>();
  let firstOpen: string | undefined;
  for (const id of sources.keys()) {
    const previous = input.previous?.successfulHosts.get(id);
    if (previous && sources.has(previous)) previousHosts.add(previous);
    if (firstOpen === undefined && input.expandedHostIds.has(id)) firstOpen = id;
  }
  // A surviving host is also the ID the disclosure toggles. Keep it across a prepend
  // and across search fragments. When groups join, prefer a group the user opened.
  const [existing, ...others] = previousHosts;
  if (existing) {
    if (!others.length || input.expandedHostIds.has(existing)) return existing;
    return others.find((id) => input.expandedHostIds.has(id)) ?? existing;
  }
  return firstOpen ?? sources.keys().next().value!;
}

interface SuccessfulSummaryInput {
  host: ToolCallItem;
  hostId: string;
  expanded: boolean;
  sources: ToolCallItem[];
  previous?: TurnSummaryItem;
}

function successfulSummary({
  host,
  hostId,
  expanded,
  sources,
  previous,
}: SuccessfulSummaryInput): TurnSummaryItem {
  const tools = summarizeToolCalls(sources);
  if (
    previous &&
    previous.expanded === expanded &&
    previous.timelineCursor === host.timelineCursor &&
    previous.timestamp === host.timestamp
  ) {
    const before = previous.tools;
    if (
      tools.commandCount === before.commandCount &&
      tools.editedFileCount === before.editedFileCount &&
      tools.otherToolCount === before.otherToolCount &&
      tools.readFileCount === before.readFileCount &&
      tools.searchCount === before.searchCount
    )
      return previous;
  }
  return {
    kind: "turn_summary",
    id: `turn-summary:${hostId}`,
    hostId,
    expanded,
    tools,
    timestamp: host.timestamp,
    turnId: host.turnId,
    timelineCursor: host.timelineCursor,
  };
}

function hideSuccessful(input: SegmentInput): Segment {
  const output: StreamItem[] = [];
  const summaryRowsByHostId = new Map<string, TurnSummaryItem>();
  const hostIdByFoldedMessageId = new Map<string, string>();
  const hostIdByHiddenRowId = new Map<string, string>();
  const nestedItemIds = new Set<string>();
  const successfulHosts = new Map<string, string>();
  let run: StreamItem[] = [];
  let runSources = new Map<string, ToolCallItem>();

  function flushFragment(details: StreamItem[], hostId: string) {
    const calls = new Map<string, ToolCallItem>();
    for (const row of details) {
      const id = getStreamItemMessageId(row);
      const call = runSources.get(id);
      if (call) calls.set(id, call);
    }
    const sources = [...calls.values()];
    const host = sources[0]!;
    const last = sources.at(-1)!;
    const expanded = input.expandedHostIds.has(hostId);
    const previous = input.previous?.summaryRowsByHostId.get(hostId);
    const summary = successfulSummary({ host, hostId, expanded, sources, previous });
    let metrics: ToolCallItem["turnMetrics"];
    for (const call of sources) {
      if (call.turnMetrics?.length) metrics = call.turnMetrics;
    }
    output.push(summaryRowWithFooter(summary, last, metrics));
    summaryRowsByHostId.set(hostId, summary);
    const terminalDetail = details.at(-1);
    for (const detail of details) {
      const messageId = getStreamItemMessageId(detail);
      hostIdByFoldedMessageId.set(messageId, hostId);
      hostIdByHiddenRowId.set(`turn-summary:${messageId}`, summary.id);
      if (expanded) {
        nestedItemIds.add(detail.id);
        // A plugin may replace one tool with several rows. Only its last row
        // can take the terminal tool's place in the completed footer.
        output.push(detail === terminalDetail ? pluginRowWithFooter(detail, metrics) : detail);
      } else {
        hostIdByHiddenRowId.set(detail.id, summary.id);
        hostIdByHiddenRowId.set(messageId, summary.id);
      }
    }
  }

  function flush() {
    if (run.length === 0) return;
    const hostId = chooseSuccessfulHost(runSources, input);
    for (const id of runSources.keys()) successfulHosts.set(id, hostId);
    let fragment: StreamItem[] = [];
    function emitFragment() {
      if (!fragment.length) return;
      const containsHost = fragment.some((row) => getStreamItemMessageId(row) === hostId);
      flushFragment(fragment, containsHost ? hostId : getStreamItemMessageId(fragment[0]!));
      fragment = [];
    }
    for (const row of run) {
      if (isRevealed(row, input)) {
        emitFragment();
        output.push(row);
      } else {
        fragment.push(row);
      }
    }
    emitFragment();
    run = [];
    runSources = new Map();
  }

  for (const row of input.rows) {
    const source = input.getSource(row);
    const previous = run.at(-1);
    if (previous && isTurnBoundary(input.getSource(previous), source)) flush();
    if (isSuccessfulTool(source) && !input.keepDetailVisible?.(source)) {
      run.push(row);
      runSources.set(getStreamItemMessageId(source), source);
    } else {
      flush();
      output.push(row);
    }
  }
  flush();
  return {
    rows: summaryRowsByHostId.size ? output : input.rows,
    summaryRowsByHostId,
    hostIdByFoldedMessageId,
    hostIdByHiddenRowId,
    nestedItemIds,
    successfulHosts,
  };
}

interface VisibilityInput extends Omit<SegmentInput, "rows" | "previous"> {
  tail: StreamItem[];
  head: StreamItem[];
  sourceTail?: StreamItem[];
  sourceHead?: StreamItem[];
  isTurnActive: boolean;
  activeTurnId?: string | null;
  activeTurnStartedAt?: Date | null;
}

type ZenTurnObservation = Pick<VisibilityInput, "isTurnActive" | "activeTurnStartedAt"> & {
  sourceTail: StreamItem[];
  sourceHead: StreamItem[];
};

const MAX_ZEN_BOUNDARIES = 32;
const MAX_ZEN_TIMELINES = 32;
const ZEN_BOUNDARIES_KEY = "@paseo:zen-legacy-turn-boundaries-v1";
const zenBoundarySchema = z.tuple([z.number(), z.string()]);
const zenBoundariesSchema = z
  .array(z.tuple([z.string(), z.array(zenBoundarySchema).max(MAX_ZEN_BOUNDARIES)]))
  .max(MAX_ZEN_TIMELINES);
type ZenBoundary = z.infer<typeof zenBoundarySchema>;

function mergeZenBoundaries(before: readonly ZenBoundary[], after: readonly ZenBoundary[]) {
  const byStart = new Map([...before, ...after]);
  return [...byStart].sort(([a], [b]) => a - b).slice(-MAX_ZEN_BOUNDARIES);
}

export function createZenBoundaryStorage(storage: {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}) {
  let writes = Promise.resolve();
  async function load() {
    try {
      const raw = await storage.getItem(ZEN_BOUNDARIES_KEY);
      return new Map(zenBoundariesSchema.parse(raw === null ? [] : JSON.parse(raw)));
    } catch {
      return new Map<string, ZenBoundary[]>();
    }
  }
  return {
    async read(scope: string) {
      await writes;
      return (await load()).get(scope) ?? [];
    },
    remember(scope: string, boundary: ZenBoundary) {
      writes = writes
        .then(async () => {
          const records = await load();
          const previous = records.get(scope) ?? [];
          records.delete(scope);
          records.set(scope, mergeZenBoundaries(previous, [boundary]));
          return storage.setItem(
            ZEN_BOUNDARIES_KEY,
            JSON.stringify([...records].slice(-MAX_ZEN_TIMELINES)),
          );
        })
        .catch(() => {});
      return writes;
    },
  };
}

function activeStartTime(input: Pick<VisibilityInput, "isTurnActive" | "activeTurnStartedAt">) {
  const startedAt = input.activeTurnStartedAt?.getTime();
  return input.isTurnActive && startedAt !== undefined && Number.isFinite(startedAt)
    ? startedAt
    : undefined;
}

function crossesStart(a: StreamItem, b: StreamItem, startedAt: number) {
  return a.timestamp.getTime() < startedAt && b.timestamp.getTime() >= startedAt;
}

function hasLegacyMembership(a: StreamItem, b: StreamItem) {
  return a.turnId === undefined || b.turnId === undefined;
}

function boundaryRowId(row: StreamItem): string {
  if (row.kind === "notification") {
    // Live and replayed rows can have different IDs and cursor availability.
    const fields = [row.timestamp.getTime(), row.sourceType, row.level, row.message];
    return `notification:${JSON.stringify(fields)}`;
  }
  if (row.kind === "assistant_message" && row.messageId) return `assistant:${row.messageId}`;
  if (row.kind === "tool_call" && row.payload.source === "agent") {
    return `tool:${row.payload.data.callId}`;
  }
  if (row.timelineCursor) return `seq:${row.timelineCursor.seq}`;
  return `row:${row.id}`;
}

function matchesBoundaryRow(row: StreamItem, savedId: string): boolean {
  if (savedId === boundaryRowId(row)) return true;
  // Existing sequenced records still identify a position in the scoped epoch.
  // Old unsequenced notification IDs only contain a hash and cannot be matched safely.
  return (
    row.kind === "notification" &&
    row.timelineCursor !== undefined &&
    savedId === `seq:${row.timelineCursor.seq}`
  );
}

function canPrecedeObservedCursor(
  cursor: StreamItem["timelineCursor"],
  nextCursor: StreamItem["timelineCursor"],
) {
  return (
    !cursor || !nextCursor || (cursor.epoch === nextCursor.epoch && cursor.seq < nextCursor.seq)
  );
}

function isObservedTurnWork(row: StreamItem) {
  return isAssistant(row) || row.kind === "tool_call" || row.kind === "thought";
}

function observedLegacyBoundary(input: ZenTurnObservation, startedAt: number) {
  let next: StreamItem | undefined;
  let evidence: StreamItem | undefined;
  let nextCursor: StreamItem["timelineCursor"];
  for (const rows of [input.sourceHead, input.sourceTail]) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      const cursor = row.timelineCursor;
      if (!canPrecedeObservedCursor(cursor, nextCursor)) return undefined;
      // A row without a cursor cannot erase a known position to its right.
      nextCursor = cursor ?? nextCursor;
      if (row.timestamp.getTime() < startedAt) {
        if (
          next &&
          evidence &&
          crossesStart(row, next, startedAt) &&
          crossesStart(row, evidence, startedAt) &&
          hasLegacyMembership(row, evidence) &&
          !isTurnBoundary(row, evidence)
        ) {
          return boundaryRowId(next);
        }
        return undefined;
      }
      // A legacy notification can carry later work evidence back to the start.
      if (isObservedTurnWork(row)) {
        evidence = row;
      } else if (
        row.kind !== "notification" ||
        row.turnId !== undefined ||
        !next ||
        isTurnBoundary(row, next)
      ) {
        evidence = undefined;
      }
      next = row;
    }
  }
  return undefined;
}

export function createScopedZenTurnObserver(onConfirmed?: (boundary: ZenBoundary) => void) {
  let boundaries: readonly ZenBoundary[] = [];
  let pendingStart: number | undefined;

  return {
    read: () => boundaries,
    restore(restored: readonly ZenBoundary[]) {
      const missing = restored.filter(
        ([time, id]) =>
          !boundaries.some(([otherTime, otherId]) => otherTime === time && otherId === id),
      );
      if (missing.length === 0) return false;
      boundaries = mergeZenBoundaries(missing, boundaries);
      return true;
    },
    observe(input: ZenTurnObservation) {
      if (input.isTurnActive) {
        pendingStart = activeStartTime(input);
      } else if (pendingStart !== undefined) {
        // The reducer flushes the last rows before committing a completed turn.
        const startedAt = pendingStart;
        pendingStart = undefined;
        const firstRowId = observedLegacyBoundary(input, startedAt);
        if (firstRowId !== undefined) {
          const boundary: ZenBoundary = [startedAt, firstRowId];
          boundaries = mergeZenBoundaries(boundaries, [boundary]);
          onConfirmed?.(boundary);
        }
      }
      return boundaries;
    },
  };
}

/** Shared by separate projections of the same agent and timeline epoch. */
export function createZenTurnObserver() {
  return createScopedZenTurnObserver().observe;
}

interface TurnEvidence {
  finalReply?: StreamItem;
  lastTool?: ToolCallItem;
}

interface ZenTailContext {
  active: boolean;
  continuedBy: TurnEvidence;
}

function isAssistant(item: StreamItem): boolean {
  return (
    item.kind === "assistant_message" ||
    (item.kind === "plugin" && item.sourceKind === "assistant_message" && !item.sourceId)
  );
}

function hasStarted(item: StreamItem, input: VisibilityInput): boolean {
  const startedAt = activeStartTime(input);
  return startedAt !== undefined && item.timestamp.getTime() >= startedAt;
}

function zenTurnBoundary(
  a: StreamItem,
  b: StreamItem,
  activeStart: number | undefined,
  observedStarts: readonly ZenBoundary[],
): boolean {
  if (isTurnBoundary(a, b)) return true;
  if (!hasLegacyMembership(a, b)) return false;
  // The active run can begin with a tool or reply in older logs. Use its recorded start
  // to separate that work from the previous answer when there is no canonical boundary.
  if (activeStart !== undefined && crossesStart(a, b, activeStart)) return true;
  const previousTime = a.timestamp.getTime();
  const nextTime = b.timestamp.getTime();
  if (observedStarts.length === 0 || !(previousTime < nextTime)) return false;
  // Look for the first recorded start strictly after the preceding row.
  let lo = 0;
  let hi = observedStarts.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (observedStarts[mid]![0] <= previousTime) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < observedStarts.length; i++) {
    const [startedAt, firstRowId] = observedStarts[i]!;
    if (startedAt > nextTime) break;
    if (matchesBoundaryRow(b, firstRowId)) return true;
  }
  return false;
}

function itemTurnIsActive(item: StreamItem | undefined, input: VisibilityInput): boolean {
  if (!input.isTurnActive || !item) return false;
  if (item.turnId !== undefined) return input.activeTurnId === item.turnId;
  return hasStarted(item, input);
}

function addEvidence(run: TurnEvidence, item: StreamItem) {
  if (isAssistant(item)) run.finalReply = item;
  if (isSuccessfulTool(item)) run.lastTool = item;
}

function zenTailContext(
  input: VisibilityInput,
  sourceTail: StreamItem[],
  sourceHead: StreamItem[],
  boundary: (a: StreamItem, b: StreamItem) => boolean,
): ZenTailContext {
  const last = sourceTail.at(-1);
  const first = sourceHead[0];
  const continuedBy: TurnEvidence = {};
  let active = itemTurnIsActive(last, input);
  if (last && first) {
    active = false;
    if (!boundary(last, first)) {
      for (let i = 0; i < sourceHead.length; i++) {
        const item = sourceHead[i]!;
        if (i !== 0 && boundary(sourceHead[i - 1]!, item)) break;
        addEvidence(continuedBy, item);
        active = i === sourceHead.length - 1 && itemTurnIsActive(item, input);
      }
    }
  }
  return { active, continuedBy };
}

interface ZenSourceInput {
  rows: StreamItem[];
  before?: TurnEvidence;
  after?: TurnEvidence;
  lastActive: boolean;
  boundary: (a: StreamItem, b: StreamItem) => boolean;
}

interface ZenSourceProjection {
  hiddenIds: ReadonlySet<string>;
  lastRun: TurnEvidence;
}

function projectZenSources(input: VisibilityInput, segment: ZenSourceInput): ZenSourceProjection {
  const { rows } = segment;
  const hiddenIds = new Set<string>();
  let start = 0;
  let run = { ...segment.before };

  function finish(end: number, atBoundary: boolean) {
    const continued = atBoundary ? segment.after : undefined;
    const active = atBoundary && segment.lastActive;
    const reply = continued?.finalReply ?? run.finalReply;
    const terminal = reply ?? continued?.lastTool ?? run.lastTool;
    for (let i = start; i < end; i++) {
      const item = rows[i]!;
      if (!active && item === terminal) continue;
      if (shouldHideInZen(item, input)) hiddenIds.add(getStreamItemMessageId(item));
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const item = rows[i]!;
    if (i > 0 && segment.boundary(rows[i - 1]!, item)) {
      finish(i, false);
      start = i;
      run = {};
    }
    addEvidence(run, item);
  }
  finish(rows.length, true);
  return { hiddenIds, lastRun: run };
}

function shouldHideInZen(item: StreamItem, input: VisibilityInput): boolean {
  // The Main Control callback protects all prose for its older whole-turn fold.
  // Zen decides the final answer from the original run, including absent plugin rows.
  if (isAssistant(item)) return item.kind !== "assistant_message" || !item.turnCanceled;
  if (input.keepDetailVisible?.(item)) return false;
  if (item.kind === "thought") return item.status === "ready" && !item.turnCanceled;
  return isSuccessfulTool(item);
}

function projectZenRows(
  segment: SegmentInput,
  sources: ZenSourceProjection,
  precedingRowId?: string,
  followingRowId?: string,
): Segment {
  const output: StreamItem[] = [];
  const hostIdByHiddenRowId = new Map<string, string>();
  const deferred: StreamItem[] = [];
  let nearestId = precedingRowId;
  let hiddenCount = 0;

  function moveReadingAnchor(row: StreamItem, hostId: string) {
    hostIdByHiddenRowId.set(row.id, hostId);
    hostIdByHiddenRowId.set(getStreamItemMessageId(row), hostId);
  }

  for (const row of segment.rows) {
    const hidden = sources.hiddenIds.has(getStreamItemMessageId(row)) && !isRevealed(row, segment);
    if (hidden && row.kind !== "turn_summary") {
      hiddenCount++;
      if (nearestId) moveReadingAnchor(row, nearestId);
      else deferred.push(row);
      continue;
    }
    output.push(row);
    nearestId = row.id;
    for (const skipped of deferred) moveReadingAnchor(skipped, nearestId);
    deferred.length = 0;
  }
  if (followingRowId) {
    for (const skipped of deferred) moveReadingAnchor(skipped, followingRowId);
  }
  return {
    ...createSegment(hiddenCount ? output : segment.rows),
    hostIdByHiddenRowId,
  };
}

function sameVisibilityOptions(previous: VisibilityInput | undefined, input: VisibilityInput) {
  return (
    previous?.display === input.display &&
    previous.getSource === input.getSource &&
    previous.keepDetailVisible === input.keepDetailVisible &&
    previous.revealedMessageId === input.revealedMessageId &&
    (input.display === "zen" || previous.expandedHostIds === input.expandedHostIds)
  );
}

function sameTurnState(previous: VisibilityInput | undefined, input: VisibilityInput) {
  return (
    previous?.isTurnActive === input.isTurnActive &&
    previous.activeTurnId === input.activeTurnId &&
    previous.activeTurnStartedAt?.getTime() === input.activeTurnStartedAt?.getTime()
  );
}

function sameZenContext(before: ZenTailContext | undefined, after: ZenTailContext) {
  return (
    before !== undefined &&
    before.active === after.active &&
    before.continuedBy.finalReply?.id === after.continuedBy.finalReply?.id &&
    before.continuedBy.lastTool?.id === after.continuedBy.lastTool?.id
  );
}

function sameZenSource(
  previous: VisibilityInput | undefined,
  input: VisibilityInput,
  previousContext: ZenTailContext | undefined,
  context: ZenTailContext,
) {
  if (!previous) return false;
  return (
    (previous.sourceTail ?? previous.tail) === (input.sourceTail ?? input.tail) &&
    previous.keepDetailVisible === input.keepDetailVisible &&
    sameTurnState(previous, input) &&
    sameZenContext(previousContext, context)
  );
}

function firstVisibleZenRow(segment: SegmentInput, sources: ZenSourceProjection) {
  return segment.rows.find(
    (row) => isRevealed(row, segment) || !sources.hiddenIds.has(getStreamItemMessageId(row)),
  )?.id;
}

function createZenVisibility() {
  let previous: VisibilityInput | undefined;
  let previousContext: ZenTailContext | undefined;
  let tailSources: ZenSourceProjection | undefined;
  let tail: Segment | undefined;
  let previousHeadAnchor: string | undefined;
  let previousStarts: readonly ZenBoundary[] | undefined;

  return (input: VisibilityInput, starts: readonly ZenBoundary[]) => {
    const sourceTail = input.sourceTail ?? input.tail;
    const sourceHead = input.sourceHead ?? input.head;
    const activeStart = activeStartTime(input);
    const boundary = (a: StreamItem, b: StreamItem) => zenTurnBoundary(a, b, activeStart, starts);
    const context = zenTailContext(input, sourceTail, sourceHead, boundary);
    const reuseSources =
      previousStarts === starts && sameZenSource(previous, input, previousContext, context);
    if (!tailSources || !reuseSources) {
      tailSources = projectZenSources(input, {
        rows: sourceTail,
        lastActive: context.active,
        after: context.continuedBy,
        boundary,
      });
    }
    const last = sourceTail.at(-1);
    const first = sourceHead[0];
    const continues = last && first && !boundary(last, first);
    const headSources = projectZenSources(input, {
      rows: sourceHead,
      lastActive: itemTurnIsActive(sourceHead.at(-1), input),
      before: continues ? tailSources.lastRun : undefined,
      boundary,
    });
    const headInput = { ...input, rows: input.head, previous: undefined };
    const headAnchor = firstVisibleZenRow(headInput, headSources);
    const reuseTail =
      reuseSources &&
      previous?.tail === input.tail &&
      sameVisibilityOptions(previous, input) &&
      previousHeadAnchor === headAnchor;
    if (!tail || !reuseTail) {
      const tailInput = { ...input, rows: input.tail, previous: undefined };
      tail = projectZenRows(tailInput, tailSources, undefined, headAnchor);
    }
    const head = projectZenRows(headInput, headSources, tail.rows.at(-1)?.id);
    previous = input;
    previousContext = context;
    previousHeadAnchor = headAnchor;
    previousStarts = starts;
    return { tail, head };
  };
}

export function createResultVisibility(observeTurn = createZenTurnObserver()) {
  const projectZen = createZenVisibility();
  let previous: VisibilityInput | undefined;
  let tail: Segment | undefined;
  let head: Segment | undefined;

  function project(input: VisibilityInput) {
    const starts = observeTurn({
      isTurnActive: input.isTurnActive,
      activeTurnStartedAt: input.activeTurnStartedAt,
      sourceTail: input.sourceTail ?? input.tail,
      sourceHead: input.sourceHead ?? input.head,
    });
    if (input.display === "zen") return projectZen(input, starts);
    const sameOptions = sameVisibilityOptions(previous, input);
    if (!tail || !sameOptions || previous?.tail !== input.tail) {
      tail = hideSuccessful({ ...input, rows: input.tail, previous: tail });
    }
    if (!head || !sameOptions || previous?.head !== input.head) {
      head = hideSuccessful({ ...input, rows: input.head, previous: head });
    }
    previous = input;
    return { tail, head };
  }

  return Object.assign(project, { observeTurn });
}

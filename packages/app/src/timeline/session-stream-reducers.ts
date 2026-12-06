import type { AgentMetric, AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import type {
  AgentToolCallItem,
  AssistantMessageItem,
  StreamItem,
  StreamUpdateEvent,
  StreamUpdateSource,
  TodoEntry,
} from "@/types/stream";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import { stampTimelineTurnMetrics } from "@/timeline/turn-metrics";
import {
  applyStreamEvent,
  flushHeadToTail,
  hydrateStreamState,
  isAgentToolCallItem,
  mergeAgentToolCallItem,
  replaceWithCanonicalStream,
  reduceStreamUpdate,
  streamTimelineItemIdentity,
  upsertUserMessageAcrossStream,
} from "@/types/stream";

// Ceiling for a pending commit. A frame callback normally gets there first; this
// is the fallback for when nothing is painting.
const AGENT_STREAM_REDUCER_FLUSH_DELAY_MS = 16 * 3;

// ---------------------------------------------------------------------------
// Shared cursor type
// ---------------------------------------------------------------------------

export interface TimelineLoadedRange {
  startSeq: number;
  endSeq: number;
  /** Earliest proven start of a whole turn in this continuous range. */
  turnBoundarySeq?: number;
  hasOlder?: boolean;
}

export interface TimelineCursor extends Omit<TimelineLoadedRange, "hasOlder"> {
  epoch: string;
  retainedRanges?: TimelineLoadedRange[];
}

// ---------------------------------------------------------------------------
// Side-effect discriminated unions
// ---------------------------------------------------------------------------

export type TimelineReducerSideEffect =
  | { type: "catch_up"; cursor: { epoch: string; endSeq: number } }
  | { type: "flush_pending_updates" };

export interface AgentStreamReducerSideEffect {
  type: "catch_up";
  cursor: { epoch: string; endSeq: number };
}

// ---------------------------------------------------------------------------
// processTimelineResponse
// ---------------------------------------------------------------------------

type TimelineDirection = "tail" | "before" | "after";
type InitRequestDirection = "tail" | "after";

type SessionTimelineSeqCursor =
  | {
      epoch: string;
      endSeq: number;
    }
  | null
  | undefined;

type SessionTimelineSeqDecision = "accept" | "drop_stale" | "drop_epoch" | "gap" | "init";

interface TimelineSeqRange {
  startSeq: number;
  endSeq: number;
}

function mergeTimelineCoverage(
  current: TimelineCursor,
  added: TimelineLoadedRange,
): TimelineCursor {
  const ranges = [
    {
      startSeq: current.startSeq,
      endSeq: current.endSeq,
      ...(current.turnBoundarySeq !== undefined
        ? { turnBoundarySeq: current.turnBoundarySeq }
        : {}),
    },
    ...(current.retainedRanges ?? []),
    added,
  ].sort((left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq);
  const merged: TimelineLoadedRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (!previous || range.startSeq > previous.endSeq + 1) {
      merged.push({ ...range });
      continue;
    }
    previous.endSeq = Math.max(previous.endSeq, range.endSeq);
    if (range.turnBoundarySeq !== undefined) {
      previous.turnBoundarySeq = Math.min(
        previous.turnBoundarySeq ?? range.turnBoundarySeq,
        range.turnBoundarySeq,
      );
    }
  }
  const contiguousIndex = merged.findIndex(
    (range) => range.startSeq <= current.endSeq && range.endSeq >= current.endSeq,
  );
  const contiguous = merged[contiguousIndex];
  if (!contiguous) return current;
  const retainedRanges = merged.filter((_, index) => index !== contiguousIndex);
  return {
    epoch: current.epoch,
    startSeq: contiguous.startSeq,
    endSeq: contiguous.endSeq,
    ...(contiguous.turnBoundarySeq !== undefined
      ? { turnBoundarySeq: contiguous.turnBoundarySeq }
      : {}),
    ...(retainedRanges.length > 0 ? { retainedRanges } : {}),
  };
}

function timelineCursorEquals(left: TimelineCursor, right: TimelineCursor): boolean {
  if (
    left.epoch !== right.epoch ||
    left.startSeq !== right.startSeq ||
    left.endSeq !== right.endSeq ||
    left.turnBoundarySeq !== right.turnBoundarySeq
  ) {
    return false;
  }
  const leftRanges = left.retainedRanges ?? [];
  const rightRanges = right.retainedRanges ?? [];
  return (
    leftRanges.length === rightRanges.length &&
    leftRanges.every(
      (range, index) =>
        range.startSeq === rightRanges[index]?.startSeq &&
        range.endSeq === rightRanges[index]?.endSeq &&
        range.turnBoundarySeq === rightRanges[index]?.turnBoundarySeq &&
        range.hasOlder === rightRanges[index]?.hasOlder,
    )
  );
}

interface TimelineResponseEntry {
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges?: TimelineSeqRange[];
  collapsed?: string[];
  provider: string;
  turnId?: string;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  item: AgentTimelineItem;
  timestamp: string;
  turnMetrics?: AgentMetric[];
}

export interface ProcessTimelineResponseInput {
  /** True when this request negotiated whole-turn paging with the host. */
  wholeTurnPage?: boolean;
  payload: {
    agentId: string;
    direction: TimelineDirection;
    projection: "projected" | "canonical";
    reset: boolean;
    epoch: string;
    window: { minSeq: number; maxSeq: number; nextSeq: number };
    startCursor: { seq: number } | null;
    endCursor: { seq: number } | null;
    entries: TimelineResponseEntry[];
    error: string | null;
    hasNewer: boolean;
    hasOlder: boolean;
    mergeWindow?: boolean;
  };
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  isInitializing: boolean;
  hasActiveInitDeferred: boolean;
  initRequestDirection: InitRequestDirection;
  sendingClientMessageIds: readonly string[];
}

function recordPageTurnBoundary(
  result: TimelinePathResult,
  input: ProcessTimelineResponseInput,
  discarded: boolean,
) {
  const { cursor } = result;
  const { payload, wholeTurnPage } = input;
  const boundary = payload.startCursor?.seq;
  if (
    discarded ||
    !cursor ||
    !wholeTurnPage ||
    payload.projection !== "projected" ||
    (payload.direction === "after" && !payload.reset) ||
    cursor.epoch !== payload.epoch ||
    boundary === undefined
  ) {
    return result;
  }
  const stamp = <T extends TimelineLoadedRange>(range: T) =>
    boundary >= range.startSeq &&
    boundary <= range.endSeq &&
    (range.turnBoundarySeq === undefined || boundary < range.turnBoundarySeq)
      ? { ...range, turnBoundarySeq: boundary }
      : range;
  const primary = stamp(cursor);
  const retained = cursor.retainedRanges?.map(stamp);
  const nextCursor = retained?.some((range, index) => range !== cursor.retainedRanges?.[index])
    ? { ...primary, retainedRanges: retained }
    : primary;
  return nextCursor === cursor ? result : { ...result, cursor: nextCursor, cursorChanged: true };
}

export interface ProcessTimelineResponseOutput {
  commit: "apply" | "discard";
  tail: StreamItem[];
  head: StreamItem[];
  cursor: TimelineCursor | null | undefined;
  cursorChanged: boolean;
  older: "available" | "none" | "unchanged";
  initResolution: "resolve" | "reject" | null;
  clearInitializing: boolean;
  error: string | null;
  sideEffects: TimelineReducerSideEffect[];
  acknowledgedClientMessageIds: string[];
}

interface TimelineUnit {
  seq: number;
  seqEnd: number;
  sourceSeqRanges: TimelineSeqRange[];
  event: StreamUpdateEvent;
  timestamp: Date;
}

interface TimelinePathResult {
  tail: StreamItem[];
  head: StreamItem[];
  cursor: TimelineCursor | null | undefined;
  cursorChanged: boolean;
  older: "available" | "none" | "unchanged";
  sideEffects: TimelineReducerSideEffect[];
  acknowledgedClientMessageIds: string[];
  discarded?: boolean;
}

function matchesProjectedRow(existing: StreamItem, incoming: StreamItem): boolean {
  const incomingIdentity = streamTimelineItemIdentity(incoming);
  if (incomingIdentity !== null) {
    return streamTimelineItemIdentity(existing) === incomingIdentity;
  }
  if (existing.kind !== incoming.kind) return false;
  if (existing.kind !== "assistant_message" && existing.kind !== "thought") return false;
  if (existing.timelineCursor && incoming.timelineCursor) {
    return (
      existing.timelineCursor.epoch === incoming.timelineCursor.epoch &&
      existing.timelineCursor.seq === incoming.timelineCursor.seq
    );
  }
  if (existing.kind === "assistant_message" && incoming.kind === "assistant_message") {
    return (
      existing.messageId === incoming.messageId &&
      existing.text === incoming.text &&
      existing.timestamp.getTime() === incoming.timestamp.getTime()
    );
  }
  return (
    existing.kind === "thought" &&
    incoming.kind === "thought" &&
    existing.text === incoming.text &&
    existing.timestamp.getTime() === incoming.timestamp.getTime()
  );
}

function mergeTimelineToolRows(existing: AgentToolCallItem, incoming: AgentToolCallItem) {
  const left = existing.timelineCursor;
  const right = incoming.timelineCursor;
  const isEarlier = left && right && left.epoch === right.epoch && right.seq < left.seq;
  const older = isEarlier ? incoming : existing;
  const newer = isEarlier ? existing : incoming;
  return {
    ...mergeAgentToolCallItem(
      older,
      newer.payload.data,
      newer.timestamp,
      newer.timelineCursor,
      newer,
      newer.toolStartCursor,
    ),
    ...(newer.turnMetrics !== undefined ? { turnMetrics: newer.turnMetrics } : {}),
    id: existing.id,
  };
}

function reconcilePromptWindowItems(input: {
  hydrated: StreamItem[];
  tail: StreamItem[];
  head: StreamItem[];
}): {
  page: StreamItem[];
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
} {
  let tail = input.tail;
  let head = input.head;
  const page: StreamItem[] = [];
  const acknowledgedClientMessageIds: string[] = [];
  for (const item of input.hydrated) {
    if (item.kind !== "user_message") {
      const tailIndex = tail.findIndex((candidate) => matchesProjectedRow(candidate, item));
      const headIndex =
        tailIndex < 0 ? head.findIndex((candidate) => matchesProjectedRow(candidate, item)) : -1;
      const lane = tailIndex >= 0 ? tail : head;
      const index = tailIndex >= 0 ? tailIndex : headIndex;
      const existing = lane[index];
      if (index >= 0 && existing) {
        const next = [...lane];
        next[index] =
          isAgentToolCallItem(existing) && isAgentToolCallItem(item)
            ? mergeTimelineToolRows(existing, item)
            : { ...item, id: existing.id };
        if (tailIndex >= 0) tail = next;
        else head = next;
        continue;
      }
      page.push(item);
      continue;
    }
    const reconciled = upsertUserMessageAcrossStream({
      tail,
      head,
      message: item,
      insert: "none",
      presentation: "existing",
    });
    const location = reconciled.location;
    if (!location?.matched) {
      page.push(item);
      continue;
    }
    page.push(location.message);
    if (item.clientMessageId !== undefined) {
      acknowledgedClientMessageIds.push(item.clientMessageId);
    }
    tail = reconciled.tail;
    head = reconciled.head;
    if (location.lane === "tail") {
      tail = [...tail.slice(0, location.index), ...tail.slice(location.index + 1)];
    } else {
      head = [...head.slice(0, location.index), ...head.slice(location.index + 1)];
    }
  }
  return { page, tail, head, acknowledgedClientMessageIds };
}

function classifySessionTimelineSeq({
  cursor,
  epoch,
  seq,
}: {
  cursor: SessionTimelineSeqCursor;
  epoch: string;
  seq: number;
}): SessionTimelineSeqDecision {
  if (!cursor) {
    // A synced chat without coverage was empty when it last caught up. Only an epoch's
    // first row can start coverage; a later row means rows before it were missed, for
    // example while offline, and a cursor started there would hide them from catch-up.
    return seq === 1 ? "init" : "gap";
  }
  if (cursor.epoch !== epoch) {
    return "drop_epoch";
  }
  if (seq <= cursor.endSeq) {
    return "drop_stale";
  }
  if (seq === cursor.endSeq + 1) {
    return "accept";
  }
  return "gap";
}

function deriveBootstrapTailTimelinePolicy({
  direction,
  reset,
  epoch,
  endCursor,
  isInitializing,
  hasActiveInitDeferred,
}: {
  direction: TimelineDirection;
  reset: boolean;
  epoch: string;
  endCursor: { seq: number } | null;
  isInitializing: boolean;
  hasActiveInitDeferred: boolean;
}): {
  replace: boolean;
  catchUpCursor: { epoch: string; endSeq: number } | null;
} {
  if (reset) {
    return { replace: true, catchUpCursor: null };
  }

  const isBootstrapTailInit = direction === "tail" && isInitializing && hasActiveInitDeferred;
  if (!isBootstrapTailInit) {
    return { replace: false, catchUpCursor: null };
  }

  return {
    replace: true,
    catchUpCursor: endCursor ? { epoch, endSeq: endCursor.seq } : null,
  };
}

type ResumeTailPolicy =
  | { kind: "not_resume" }
  | { kind: "discard" }
  | { kind: "append" }
  | { kind: "replace"; preserveContinuity: boolean };

function deriveResumeTailPolicy(input: {
  direction: TimelineDirection;
  reset: boolean;
  epoch: string;
  windowMaxSeq: number;
  pageStartSeq: number | null;
  currentCursor: TimelineCursor | undefined;
  bootstrapReplace: boolean;
}): ResumeTailPolicy {
  if (input.direction !== "tail" || input.reset || input.bootstrapReplace || !input.currentCursor) {
    return { kind: "not_resume" };
  }
  if (input.currentCursor.epoch !== input.epoch) {
    return { kind: "replace", preserveContinuity: false };
  }
  if (input.windowMaxSeq === input.currentCursor.endSeq) {
    return { kind: "discard" };
  }
  if (input.windowMaxSeq < input.currentCursor.endSeq) {
    return { kind: "replace", preserveContinuity: false };
  }
  if (input.pageStartSeq !== null && input.pageStartSeq <= input.currentCursor.endSeq + 1) {
    return { kind: "append" };
  }
  return { kind: "replace", preserveContinuity: true };
}

function shouldPreserveReplacementContinuity(input: {
  isResumeReplacement: boolean;
  resumePolicy: ResumeTailPolicy;
  currentEpoch: string | undefined;
  responseEpoch: string;
  reset: boolean;
}): boolean {
  if (input.isResumeReplacement && input.resumePolicy.kind === "replace") {
    return input.resumePolicy.preserveContinuity;
  }
  return input.currentEpoch === input.responseEpoch || !input.reset;
}

function timelineStreamSource(
  projection: ProcessTimelineResponseInput["payload"]["projection"],
): StreamUpdateSource {
  return projection === "projected" ? "projected" : "canonical";
}

function mergeTimelineWindow(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  toHydratedEvents: (units: TimelineUnit[]) => Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor: { epoch: string; seq: number };
  }>;
}): TimelinePathResult {
  const { timelineUnits, payload, currentTail, currentHead, currentCursor, toHydratedEvents } =
    args;
  if (
    !payload.startCursor ||
    !payload.endCursor ||
    !currentCursor ||
    currentCursor.epoch !== payload.epoch
  ) {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      sideEffects: [],
      acknowledgedClientMessageIds: [],
      discarded: true,
    };
  }

  const startSeq = payload.startCursor.seq;
  const endSeq = payload.endCursor.seq;
  const projected = reconcileOverlappingProjectedStreamItems({
    tail: currentTail,
    head: currentHead,
    units: timelineUnits,
    epoch: payload.epoch,
    currentEndSeq: currentCursor.endSeq,
  });
  const retainedTail = projected.tail.filter((item) => {
    if (projected.reconciledTailItems.has(item)) return true;
    const cursor = item.timelineCursor;
    return cursor?.epoch !== payload.epoch || cursor.seq < startSeq || cursor.seq > endSeq;
  });
  const retainedHead = projected.head;
  const reservedItemIds = new Set([...retainedTail, ...retainedHead].map((item) => item.id));
  const hydrated = hydrateStreamState(
    toHydratedEvents(timelineUnits.filter((unit) => !projected.reconciledUnits.has(unit))),
    {
      source: timelineStreamSource(payload.projection),
      reservedItemIds,
    },
  );
  const reconciled = reconcilePromptWindowItems({
    hydrated,
    tail: retainedTail,
    head: retainedHead,
  });
  const combinedTail = [...reconciled.tail, ...reconciled.page];
  let maxTailSeq = Number.NEGATIVE_INFINITY;
  for (const item of combinedTail) {
    if (item.timelineCursor?.epoch === payload.epoch && item.timelineCursor.seq > maxTailSeq) {
      maxTailSeq = item.timelineCursor.seq;
    }
  }
  const promotedFromHead: StreamItem[] = [];
  const nextHead: StreamItem[] = [];
  for (const item of reconciled.head) {
    const cursor = item.timelineCursor;
    if (cursor?.epoch === payload.epoch && cursor.seq <= endSeq && cursor.seq < maxTailSeq) {
      promotedFromHead.push(
        item.kind === "thought" && item.status !== "ready" ? { ...item, status: "ready" } : item,
      );
    } else {
      nextHead.push(item);
    }
  }
  const tail = [...combinedTail, ...promotedFromHead]
    .map((item, order) => {
      const cursor = item.timelineCursor;
      const start = isAgentToolCallItem(item) ? item.toolStartCursor : undefined;
      const hasKnownStart =
        start &&
        cursor &&
        start.epoch === cursor.epoch &&
        Number.isSafeInteger(start.seq) &&
        start.seq >= 0 &&
        start.seq <= cursor.seq;
      const seq = hasKnownStart ? start.seq : (cursor?.seq ?? Number.POSITIVE_INFINITY);
      return { item, order, seq };
    })
    .sort((left, right) => left.seq - right.seq || left.order - right.order)
    .map(({ item }) => item);
  const cursor = mergeTimelineCoverage(currentCursor, {
    startSeq,
    endSeq,
    hasOlder: payload.hasOlder,
  });
  const earliestLoadedSeq = Math.min(
    currentCursor.startSeq,
    ...(currentCursor.retainedRanges ?? []).map((range) => range.startSeq),
  );
  let older: TimelinePathResult["older"] = "unchanged";
  if (startSeq <= earliestLoadedSeq) {
    older = payload.hasOlder ? "available" : "none";
  }

  return {
    tail,
    head: promotedFromHead.length > 0 ? nextHead : reconciled.head,
    cursor,
    cursorChanged: !timelineCursorEquals(currentCursor, cursor),
    older,
    sideEffects: [],
    acknowledgedClientMessageIds: reconciled.acknowledgedClientMessageIds,
  };
}

function shouldResolveTimelineInit({
  hasActiveInitDeferred,
  hasNewer,
  isInitializing,
  initRequestDirection,
  responseDirection,
  reset,
}: {
  hasActiveInitDeferred: boolean;
  hasNewer: boolean;
  isInitializing: boolean;
  initRequestDirection: InitRequestDirection;
  responseDirection: TimelineDirection;
  reset: boolean;
}): boolean {
  if (!hasActiveInitDeferred || !isInitializing) {
    return false;
  }
  if (reset) {
    return true;
  }
  if (responseDirection === "after" && hasNewer) {
    return false;
  }
  return responseDirection === initRequestDirection;
}

function applyTimelineReplacePath(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  bootstrapPolicy: ReturnType<typeof deriveBootstrapTailTimelinePolicy>;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  sendingClientMessageIds: readonly string[];
  preserveContinuity: boolean;
  toHydratedEvents: (
    units: TimelineUnit[],
  ) => Array<{ event: AgentStreamEventPayload; timestamp: Date }>;
}): TimelinePathResult {
  const {
    timelineUnits,
    payload,
    bootstrapPolicy,
    currentTail,
    currentHead,
    sendingClientMessageIds,
    preserveContinuity,
    toHydratedEvents,
  } = args;
  const hydratedTail = hydrateStreamState(toHydratedEvents(timelineUnits), {
    source: timelineStreamSource(payload.projection),
  });
  const { tail, head, acknowledgedClientMessageIds } = replaceWithCanonicalStream({
    canonical: hydratedTail,
    previousTail: currentTail,
    previousHead: currentHead,
    sendingClientMessageIds,
    preserveContinuity,
    canonicalCoverage: {
      epoch: payload.epoch,
      endSeq: payload.endCursor?.seq ?? null,
    },
  });
  const cursor: TimelineCursor | null =
    payload.startCursor && payload.endCursor
      ? {
          epoch: payload.epoch,
          startSeq: payload.startCursor.seq,
          endSeq: payload.endCursor.seq,
        }
      : null;
  const sideEffects: TimelineReducerSideEffect[] = [];
  if (bootstrapPolicy.catchUpCursor) {
    sideEffects.push({ type: "catch_up", cursor: bootstrapPolicy.catchUpCursor });
  }
  return {
    tail,
    head,
    cursor,
    cursorChanged: true,
    older: payload.hasOlder ? "available" : "none",
    sideEffects,
    acknowledgedClientMessageIds,
  };
}
interface IncrementalAcceptResult {
  acceptedUnits: TimelineUnit[];
  cursor: TimelineCursor | undefined;
  gapCursor: { epoch: string; endSeq: number } | null;
}

function acceptIncrementalTimelineUnits(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentCursor: TimelineCursor | undefined;
}): IncrementalAcceptResult {
  const { timelineUnits, payload, currentCursor } = args;
  const firstUnit = timelineUnits[0];
  const lastUnit = timelineUnits[timelineUnits.length - 1];
  const responseStartSeq = payload.startCursor?.seq ?? firstUnit?.seq;
  const responseEndSeq = payload.endCursor?.seq ?? lastUnit?.seqEnd;

  if (responseStartSeq === undefined || responseEndSeq === undefined) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  if (!currentCursor) {
    return {
      acceptedUnits: timelineUnits,
      cursor: { epoch: payload.epoch, startSeq: responseStartSeq, endSeq: responseEndSeq },
      gapCursor: null,
    };
  }

  if (currentCursor.epoch !== payload.epoch) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  if (
    (!payload.startCursor || !payload.endCursor) &&
    responseStartSeq <= currentCursor.endSeq &&
    responseEndSeq > currentCursor.endSeq
  ) {
    return {
      acceptedUnits: [],
      cursor: currentCursor,
      gapCursor: { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq },
    };
  }

  if (responseEndSeq <= currentCursor.endSeq) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  if (responseStartSeq > currentCursor.endSeq + 1) {
    return {
      acceptedUnits: [],
      cursor: currentCursor,
      gapCursor: { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq },
    };
  }

  return {
    acceptedUnits: timelineUnits,
    cursor: { ...currentCursor, endSeq: responseEndSeq },
    gapCursor: null,
  };
}

function acceptOlderTimelineUnits(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentCursor: TimelineCursor | undefined;
}): IncrementalAcceptResult {
  const { timelineUnits, payload, currentCursor } = args;
  if (!currentCursor || currentCursor.epoch !== payload.epoch) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  const firstUnit = timelineUnits[0];
  const lastUnit = timelineUnits[timelineUnits.length - 1];
  const responseStartSeq = payload.startCursor?.seq ?? firstUnit?.seq;
  const responseEndSeq = payload.endCursor?.seq ?? lastUnit?.seqEnd;
  if (
    responseStartSeq === undefined ||
    responseEndSeq === undefined ||
    responseEndSeq !== currentCursor.startSeq - 1
  ) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  return {
    acceptedUnits: timelineUnits,
    cursor: mergeTimelineCoverage(currentCursor, {
      startSeq: responseStartSeq,
      endSeq: responseEndSeq,
      hasOlder: payload.hasOlder,
    }),
    gapCursor: null,
  };
}

function mergePrependedCanonicalTail(
  olderTail: StreamItem[],
  currentTail: StreamItem[],
  source: StreamUpdateSource,
) {
  if (olderTail.length === 0) {
    return currentTail;
  }
  if (currentTail.length === 0) {
    return olderTail;
  }

  const remainingOlder: StreamItem[] = [];
  let reconciledCurrent = currentTail;
  for (const item of olderTail) {
    if (isAgentToolCallItem(item) && item.toolStartCursor && item.timelineCursor) {
      const identity = streamTimelineItemIdentity(item);
      const epoch = item.timelineCursor.epoch;
      const index = reconciledCurrent.findIndex(
        (current) =>
          current.timelineCursor?.epoch === epoch &&
          streamTimelineItemIdentity(current) === identity,
      );
      const matching = reconciledCurrent[index];
      if (matching && isAgentToolCallItem(matching)) {
        remainingOlder.push(mergeTimelineToolRows(item, matching));
        reconciledCurrent = [
          ...reconciledCurrent.slice(0, index),
          ...reconciledCurrent.slice(index + 1),
        ];
        continue;
      }
    }
    if (item.kind !== "user_message") {
      remainingOlder.push(item);
      continue;
    }
    const result = upsertUserMessageAcrossStream({
      tail: reconciledCurrent,
      head: [],
      message: item,
      insert: "prepend-tail",
      presentation: "existing",
    });
    if (result.location?.matched) {
      remainingOlder.push(result.location.message);
      reconciledCurrent = [
        ...result.tail.slice(0, result.location.index),
        ...result.tail.slice(result.location.index + 1),
      ];
    } else {
      remainingOlder.push(item);
    }
  }
  olderTail = remainingOlder;
  currentTail = reconciledCurrent;
  if (olderTail.length === 0) return currentTail;

  const identityMerge = mergeTimelineIdentityBoundary(olderTail, currentTail);
  if (identityMerge) return identityMerge;

  return mergeAssistantBoundary(olderTail, currentTail, source);
}

function mergeAssistantBoundary(
  olderTail: StreamItem[],
  currentTail: StreamItem[],
  source: StreamUpdateSource,
): StreamItem[] {
  const olderLast = olderTail.at(-1);
  const currentFirst = currentTail[0];
  if (
    source === "projected" ||
    olderLast?.kind !== "assistant_message" ||
    currentFirst?.kind !== "assistant_message"
  ) {
    return [...olderTail, ...currentTail];
  }

  const mergedAssistant: AssistantMessageItem = {
    ...currentFirst,
    text: `${olderLast.text}${currentFirst.text}`,
  };
  if (mergedAssistant.messageId === undefined && olderLast.messageId !== undefined) {
    mergedAssistant.messageId = olderLast.messageId;
  }

  return [...olderTail.slice(0, -1), mergedAssistant, ...currentTail.slice(1)];
}

function mergeTimelineIdentityBoundary(
  olderTail: StreamItem[],
  currentTail: StreamItem[],
): StreamItem[] | null {
  const olderLast = olderTail.at(-1);
  const currentFirst = currentTail[0];
  if (!olderLast || !currentFirst) return null;
  const olderIdentity = streamTimelineItemIdentity(olderLast);
  if (olderIdentity === null || olderIdentity !== streamTimelineItemIdentity(currentFirst)) {
    return null;
  }
  if (olderLast.kind === "plugin" && currentFirst.kind === "plugin") {
    return [...olderTail.slice(0, -1), currentFirst, ...currentTail.slice(1)];
  }
  if (!isAgentToolCallItem(olderLast) || !isAgentToolCallItem(currentFirst)) return null;
  return [
    ...olderTail.slice(0, -1),
    mergeTimelineToolRows(olderLast, currentFirst),
    ...currentTail.slice(1),
  ];
}

function mergeOlderTimelinePage(input: {
  page: StreamItem[];
  currentTail: StreamItem[];
  epoch: string;
  startSeq: number;
  endSeq: number;
  source: StreamUpdateSource;
}): StreamItem[] {
  const retainedBefore: StreamItem[] = [];
  const currentAtOrAfterPage: StreamItem[] = [];
  for (const item of input.currentTail) {
    const cursor = item.timelineCursor;
    if (cursor?.epoch !== input.epoch) {
      currentAtOrAfterPage.push(item);
    } else if (cursor.seq < input.startSeq) {
      retainedBefore.push(item);
    } else if (cursor.seq > input.endSeq) {
      currentAtOrAfterPage.push(item);
    }
  }
  return [
    ...retainedBefore,
    ...mergePrependedCanonicalTail(input.page, currentAtOrAfterPage, input.source),
  ];
}

function replaceLiveAssistantWithProjectedText(params: {
  head: StreamItem[];
  event: AgentStreamEventPayload;
  timestamp: Date;
  timelineCursor: { epoch: string; seq: number };
}): StreamItem[] | null {
  const { head, event, timestamp, timelineCursor } = params;
  if (event.type !== "timeline" || event.item.type !== "assistant_message") {
    return null;
  }
  const index = head.findLastIndex((item) => item.kind === "assistant_message");
  const current = head[index];
  if (!current || current.kind !== "assistant_message") {
    return null;
  }
  if (!event.item.text.startsWith(current.text)) {
    return null;
  }
  const next = [...head];
  next[index] = {
    ...current,
    ...(event.topicKey ? { topicKey: event.topicKey } : {}),
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.rootMessageId ? { rootMessageId: event.rootMessageId } : {}),
    text: event.item.text,
    timestamp,
    timelineCursor,
  };
  return next;
}

function buildProjectedAssistantReplacement(params: {
  current: AssistantMessageItem;
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>;
  projectedText: string;
  projectedMessageId?: string;
  timestamp: Date;
  epoch: string;
  seqEnd: number;
}): AssistantMessageItem {
  const { current, event, projectedText, projectedMessageId, timestamp, epoch, seqEnd } = params;
  const messageId = projectedMessageId ?? current.messageId;
  const turnId = event.turnId ?? current.turnId;
  const topicKey = event.topicKey ?? current.topicKey;
  const taskId = event.taskId ?? current.taskId;
  const rootMessageId = event.rootMessageId ?? current.rootMessageId;
  return {
    kind: "assistant_message",
    id: current.id,
    ...(messageId !== undefined ? { messageId } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(topicKey !== undefined ? { topicKey } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(rootMessageId !== undefined ? { rootMessageId } : {}),
    text: projectedText,
    timestamp,
    timelineCursor: { epoch, seq: seqEnd },
  };
}

function reconcileOverlappingProjectedAssistant(params: {
  tail: StreamItem[];
  head: StreamItem[];
  unit: TimelineUnit;
  epoch: string;
  currentEndSeq: number;
}): {
  tail: StreamItem[];
  head: StreamItem[];
  reconciled: boolean;
  reconciledTailItem?: StreamItem;
} {
  const { unit } = params;
  if (
    unit.event.type !== "timeline" ||
    unit.event.item.type !== "assistant_message" ||
    !unit.sourceSeqRanges.some(
      (range) => range.startSeq <= params.currentEndSeq && range.endSeq > params.currentEndSeq,
    )
  ) {
    return { tail: params.tail, head: params.head, reconciled: false };
  }

  const projectedText = unit.event.item.text;
  const projectedMessageId = unit.event.item.messageId;
  const matches = (item: StreamItem) => {
    if (item.kind !== "assistant_message") return false;
    if (projectedMessageId && item.messageId) return item.messageId === projectedMessageId;
    return projectedText.startsWith(item.text);
  };
  const findMatch = (items: StreamItem[]) => {
    const index = items.findLastIndex(matches);
    const current = items[index];
    return current?.kind === "assistant_message" ? { current, index } : null;
  };

  const headMatch = findMatch(params.head);
  const tailMatch = findMatch(params.tail);
  const match = headMatch ?? tailMatch;
  if (!match) {
    return { tail: params.tail, head: params.head, reconciled: false };
  }

  const replacement = buildProjectedAssistantReplacement({
    current: match.current,
    event: unit.event,
    projectedText,
    projectedMessageId,
    timestamp: unit.timestamp,
    epoch: params.epoch,
    seqEnd: unit.seqEnd,
  });
  const replaceMatch = (items: StreamItem[], index: number) => {
    const next = [...items];
    next[index] = replacement;
    return next;
  };

  if (headMatch) {
    const tailCursor = tailMatch?.current.timelineCursor;
    const replacesCachedPrefix =
      tailMatch !== null &&
      tailCursor?.epoch === params.epoch &&
      unit.sourceSeqRanges.some(
        (range) => range.startSeq <= tailCursor.seq && tailCursor.seq <= range.endSeq,
      );
    return {
      // Live chunks can arrive before catch-up while their cached prefix is still painted.
      // The projected reply owns both copies; keeping the prefix would duplicate it and
      // cause completion to discard the updated head as an already-committed item.
      tail: replacesCachedPrefix
        ? [...params.tail.slice(0, tailMatch.index), ...params.tail.slice(tailMatch.index + 1)]
        : params.tail,
      head: replaceMatch(params.head, headMatch.index),
      reconciled: true,
    };
  }
  return {
    tail: replaceMatch(params.tail, match.index),
    head: params.head,
    reconciled: true,
    reconciledTailItem: replacement,
  };
}

function reconcileOverlappingProjectedReasoning(params: {
  tail: StreamItem[];
  head: StreamItem[];
  unit: TimelineUnit;
  epoch: string;
  currentEndSeq: number;
}): {
  tail: StreamItem[];
  head: StreamItem[];
  reconciled: boolean;
  reconciledTailItem?: StreamItem;
} {
  const { unit } = params;
  if (
    unit.event.type !== "timeline" ||
    unit.event.item.type !== "reasoning" ||
    !unit.sourceSeqRanges.some(
      (range) => range.startSeq <= params.currentEndSeq && range.endSeq > params.currentEndSeq,
    )
  ) {
    return { tail: params.tail, head: params.head, reconciled: false };
  }

  const { topicKey, taskId, rootMessageId } = unit.event;
  const projectedText = unit.event.item.text;
  const replaceIn = (
    items: StreamItem[],
  ): { items: StreamItem[]; replacement: StreamItem } | null => {
    const index = items.findLastIndex(
      (item) => item.kind === "thought" && projectedText.startsWith(item.text),
    );
    const current = items[index];
    if (!current || current.kind !== "thought") return null;
    const replacement: StreamItem = {
      ...current,
      ...(topicKey ? { topicKey } : {}),
      ...(taskId ? { taskId } : {}),
      ...(rootMessageId ? { rootMessageId } : {}),
      text: projectedText,
      timestamp: unit.timestamp,
      timelineCursor: { epoch: params.epoch, seq: unit.seqEnd },
      status: "loading",
    };
    const next = [...items];
    next[index] = replacement;
    return { items: next, replacement };
  };

  const nextHead = replaceIn(params.head);
  if (nextHead) return { tail: params.tail, head: nextHead.items, reconciled: true };
  const nextTail = replaceIn(params.tail);
  return nextTail
    ? {
        tail: nextTail.items,
        head: params.head,
        reconciled: true,
        reconciledTailItem: nextTail.replacement,
      }
    : { tail: params.tail, head: params.head, reconciled: false };
}

function reconcileOverlappingProjectedStreamItems(params: {
  tail: StreamItem[];
  head: StreamItem[];
  units: TimelineUnit[];
  epoch: string;
  currentEndSeq: number | undefined;
}): {
  tail: StreamItem[];
  head: StreamItem[];
  reconciledUnits: Set<TimelineUnit>;
  reconciledTailItems: Set<StreamItem>;
} {
  let tail = params.tail;
  let head = params.head;
  const reconciledUnits = new Set<TimelineUnit>();
  const reconciledTailItems = new Set<StreamItem>();
  if (params.currentEndSeq === undefined) {
    return { tail, head, reconciledUnits, reconciledTailItems };
  }

  for (const unit of params.units) {
    let reconciled = reconcileOverlappingProjectedAssistant({
      tail,
      head,
      unit,
      epoch: params.epoch,
      currentEndSeq: params.currentEndSeq,
    });
    if (!reconciled.reconciled) {
      reconciled = reconcileOverlappingProjectedReasoning({
        tail,
        head,
        unit,
        epoch: params.epoch,
        currentEndSeq: params.currentEndSeq,
      });
    }
    tail = reconciled.tail;
    head = reconciled.head;
    if (reconciled.reconciled) {
      reconciledUnits.add(unit);
      if (reconciled.reconciledTailItem) {
        reconciledTailItems.add(reconciled.reconciledTailItem);
      }
    }
  }
  return { tail, head, reconciledUnits, reconciledTailItems };
}

function applyCanonicalForwardUnit(params: {
  tail: StreamItem[];
  head: StreamItem[];
  unit: TimelineUnit;
  epoch: string;
}): { tail: StreamItem[]; head: StreamItem[]; acknowledgedClientMessageIds: string[] } {
  const { event, timestamp, seqEnd } = params.unit;
  const timelineCursor = { epoch: params.epoch, seq: seqEnd };
  if (event.type === "timeline" && event.item.type === "user_message") {
    const applied = applyStreamEvent({
      tail: params.tail,
      head: params.head,
      event,
      timestamp,
      source: "canonical",
      timelineCursor,
    });
    return {
      tail: applied.tail,
      head: applied.head,
      acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds ?? [],
    };
  }
  if (params.head.length === 0) {
    return {
      tail: reduceStreamUpdate(params.tail, event, timestamp, {
        source: "canonical",
        timelineCursor,
      }),
      head: params.head,
      acknowledgedClientMessageIds: [],
    };
  }
  const replacedHead = replaceLiveAssistantWithProjectedText({
    head: params.head,
    event,
    timestamp,
    timelineCursor,
  });
  if (replacedHead) {
    return { tail: params.tail, head: replacedHead, acknowledgedClientMessageIds: [] };
  }

  const activeAssistant = params.head.findLast(
    (item): item is Extract<StreamItem, { kind: "assistant_message" }> =>
      item.kind === "assistant_message",
  );
  if (
    event.type === "timeline" &&
    event.item.type === "assistant_message" &&
    event.item.messageId !== undefined &&
    event.item.messageId !== activeAssistant?.messageId
  ) {
    return {
      tail: flushHeadToTail(params.tail, params.head),
      head: reduceStreamUpdate([], event, timestamp, {
        source: "canonical",
        timelineCursor,
      }),
      acknowledgedClientMessageIds: [],
    };
  }

  const applied = applyStreamEvent({
    tail: params.tail,
    head: params.head,
    event,
    timestamp,
    source: "canonical",
    timelineCursor,
  });
  return {
    tail: applied.tail,
    head: applied.head,
    acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds ?? [],
  };
}

function applyAcceptedForwardTimelineUnits(params: {
  units: TimelineUnit[];
  epoch: string;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentEndSeq: number | undefined;
}): { tail: StreamItem[]; head: StreamItem[]; acknowledgedClientMessageIds: string[] } {
  const reconciled = reconcileOverlappingProjectedStreamItems({
    tail: params.currentTail,
    head: params.currentHead,
    units: params.units,
    epoch: params.epoch,
    currentEndSeq: params.currentEndSeq,
  });
  let tail = reconciled.tail;
  let head = reconciled.head;

  for (const unit of params.units) {
    if (reconciled.reconciledUnits.has(unit)) continue;
    const applied = applyCanonicalForwardUnit({
      tail,
      head,
      unit,
      epoch: params.epoch,
    });
    tail = applied.tail;
    head = applied.head;
  }

  return {
    tail,
    head,
    acknowledgedClientMessageIds: deriveCanonicalAcknowledgements({
      units: params.units,
      epoch: params.epoch,
      currentTail: params.currentTail,
      currentHead: params.currentHead,
    }),
  };
}

function deriveCanonicalAcknowledgements(params: {
  units: TimelineUnit[];
  epoch: string;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
}): string[] {
  let tail = params.currentTail;
  let head = params.currentHead;
  const acknowledged = new Set<string>();
  for (const unit of params.units) {
    if (unit.event.type !== "timeline" || unit.event.item.type !== "user_message") continue;
    const applied = applyCanonicalForwardUnit({ tail, head, unit, epoch: params.epoch });
    tail = applied.tail;
    head = applied.head;
    for (const clientMessageId of applied.acknowledgedClientMessageIds) {
      acknowledged.add(clientMessageId);
    }
  }
  return [...acknowledged];
}

function selectEntriesOwnedByTimelinePage(
  payload: ProcessTimelineResponseInput["payload"],
): TimelineResponseEntry[] {
  // COMPAT(projectedBeforePageOwnership): added in v0.2.6, remove after 2027-02-02
  // once the supported daemon floor paginates projected before pages.
  if (
    payload.direction !== "before" ||
    payload.projection !== "projected" ||
    !payload.startCursor ||
    !payload.endCursor
  ) {
    return payload.entries;
  }

  const pageStartSeq = payload.startCursor.seq;
  const pageEndSeq = payload.endCursor.seq;
  return payload.entries.filter(
    (entry) => entry.seqStart >= pageStartSeq && entry.seqStart <= pageEndSeq,
  );
}

function resolveOlderTimelineAvailability(input: {
  payload: ProcessTimelineResponseInput["payload"];
  cursor: TimelineCursor | null | undefined;
  currentCursor: TimelineCursor | undefined;
}): TimelinePathResult["older"] {
  const { payload, cursor, currentCursor } = input;
  if (
    payload.direction !== "before" ||
    !cursor ||
    !currentCursor ||
    cursor.startSeq === currentCursor.startSeq
  ) {
    return "unchanged";
  }
  const connectedRetainedRange = currentCursor.retainedRanges?.find(
    (range) => range.startSeq === cursor.startSeq,
  );
  return (connectedRetainedRange?.hasOlder ?? payload.hasOlder) ? "available" : "none";
}

function applyAcceptedTimelinePage(input: {
  acceptedUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
}): {
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
} {
  const { acceptedUnits, payload, currentTail, currentHead, currentCursor } = input;
  if (acceptedUnits.length === 0) {
    return { tail: currentTail, head: currentHead, acknowledgedClientMessageIds: [] };
  }
  if (payload.direction !== "before") {
    return applyAcceptedForwardTimelineUnits({
      units: acceptedUnits,
      epoch: payload.epoch,
      currentTail,
      currentHead,
      currentEndSeq: currentCursor?.endSeq,
    });
  }
  const source = timelineStreamSource(payload.projection);
  const olderTail = hydrateStreamState(
    acceptedUnits.map(({ event, timestamp, seqEnd }) => ({
      event,
      timestamp,
      timelineCursor: { epoch: payload.epoch, seq: seqEnd },
    })),
    {
      source,
      reservedItemIds: new Set(currentTail.map((item) => item.id)),
    },
  );
  return {
    tail: mergeOlderTimelinePage({
      page: olderTail,
      currentTail,
      epoch: payload.epoch,
      startSeq: payload.startCursor?.seq ?? acceptedUnits[0]?.seq ?? 0,
      endSeq: payload.endCursor?.seq ?? acceptedUnits.at(-1)?.seqEnd ?? 0,
      source,
    }),
    head: currentHead,
    acknowledgedClientMessageIds: [],
  };
}

function applyTimelineIncrementalPath(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
}): TimelinePathResult {
  const { timelineUnits, payload, currentTail, currentHead, currentCursor } = args;
  let nextCursor: TimelineCursor | null | undefined = currentCursor;
  let cursorChanged = false;
  const sideEffects: TimelineReducerSideEffect[] = [];

  if (timelineUnits.length === 0 && payload.direction !== "before") {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: nextCursor,
      cursorChanged,
      older: "unchanged",
      sideEffects,
      acknowledgedClientMessageIds: [],
    };
  }

  const { acceptedUnits, cursor, gapCursor } =
    payload.direction === "before"
      ? acceptOlderTimelineUnits({
          timelineUnits,
          payload,
          currentCursor,
        })
      : acceptIncrementalTimelineUnits({
          timelineUnits,
          payload,
          currentCursor,
        });

  const applied = applyAcceptedTimelinePage({
    acceptedUnits,
    payload,
    currentTail,
    currentHead,
    currentCursor,
  });

  if (cursor && (!currentCursor || !timelineCursorEquals(currentCursor, cursor))) {
    nextCursor = cursor;
    cursorChanged = true;
  }

  if (gapCursor) {
    sideEffects.push({ type: "catch_up", cursor: gapCursor });
  }

  return {
    tail: applied.tail,
    head: applied.head,
    cursor: nextCursor,
    cursorChanged,
    older: resolveOlderTimelineAvailability({ payload, cursor, currentCursor }),
    sideEffects,
    acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds,
  };
}

function finalizeTimelineResponseItems(
  timelineResult: TimelinePathResult,
  isDiscarded: boolean,
  epoch: string,
  pageEntries: ProcessTimelineResponseInput["payload"]["entries"],
): { tail: StreamItem[]; head: StreamItem[] } {
  if (isDiscarded) {
    return { tail: timelineResult.tail, head: timelineResult.head };
  }
  return {
    tail: stampTimelineTurnMetrics(timelineResult.tail, epoch, pageEntries),
    head: stampTimelineTurnMetrics(timelineResult.head, epoch, pageEntries),
  };
}

export function processTimelineResponse(
  input: ProcessTimelineResponseInput,
): ProcessTimelineResponseOutput {
  const {
    payload,
    currentTail,
    currentHead,
    currentCursor,
    isInitializing,
    hasActiveInitDeferred,
    initRequestDirection,
    sendingClientMessageIds,
  } = input;

  // ------------------------------------------------------------------
  // Error path: reject init and leave stream state unchanged
  // ------------------------------------------------------------------
  if (payload.error) {
    return {
      commit: "apply",
      tail: currentTail,
      head: currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      initResolution: hasActiveInitDeferred ? "reject" : null,
      clearInitializing: isInitializing,
      error: payload.error,
      sideEffects: [],
      acknowledgedClientMessageIds: [],
    };
  }

  // ------------------------------------------------------------------
  // Convert entries to timeline units
  // ------------------------------------------------------------------
  const pageEntries = selectEntriesOwnedByTimelinePage(payload);
  const timelineUnits = pageEntries.map((entry) => ({
    seq: entry.seqStart,
    seqEnd: entry.seqEnd,
    sourceSeqRanges:
      entry.sourceSeqRanges && entry.sourceSeqRanges.length > 0
        ? entry.sourceSeqRanges
        : [{ startSeq: entry.seqStart, endSeq: entry.seqEnd }],
    event: {
      type: "timeline",
      provider: entry.provider,
      item: entry.item,
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
      ...(entry.topicKey ? { topicKey: entry.topicKey } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(entry.rootMessageId ? { rootMessageId: entry.rootMessageId } : {}),
      // A standalone completion may be all an older page contains. Only a
      // projected lifecycle with multiple source positions proves an earlier start.
      ...(entry.item.type === "tool_call" && entry.seqStart < entry.seqEnd
        ? { toolStartCursor: { epoch: payload.epoch, seq: entry.seqStart } }
        : {}),
    } as StreamUpdateEvent,
    timestamp: new Date(entry.timestamp),
  }));

  const toHydratedEvents = (
    units: TimelineUnit[],
  ): Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor: { epoch: string; seq: number };
  }> =>
    units.map(({ event, timestamp, seqEnd }) => ({
      event,
      timestamp,
      timelineCursor: { epoch: payload.epoch, seq: seqEnd },
    }));

  // ------------------------------------------------------------------
  // Derive bootstrap policy (replace vs incremental)
  // ------------------------------------------------------------------
  const bootstrapPolicy = deriveBootstrapTailTimelinePolicy({
    direction: payload.direction,
    reset: payload.reset,
    epoch: payload.epoch,
    endCursor: payload.endCursor,
    isInitializing,
    hasActiveInitDeferred,
  });
  const replace = bootstrapPolicy.replace;
  const sideEffects: TimelineReducerSideEffect[] = [];
  const resumeTailPolicy = deriveResumeTailPolicy({
    direction: payload.direction,
    reset: payload.reset,
    epoch: payload.epoch,
    windowMaxSeq: payload.window.maxSeq,
    pageStartSeq: payload.startCursor?.seq ?? null,
    currentCursor,
    bootstrapReplace: replace,
  });
  const discard = resumeTailPolicy.kind === "discard";
  let timelineResult: TimelinePathResult;
  if (discard) {
    timelineResult = {
      tail: currentTail,
      head: currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      sideEffects: [],
      acknowledgedClientMessageIds: deriveCanonicalAcknowledgements({
        units: timelineUnits,
        epoch: payload.epoch,
        currentTail,
        currentHead,
      }).filter((clientMessageId) => sendingClientMessageIds.includes(clientMessageId)),
    };
  } else if (payload.mergeWindow === true) {
    timelineResult = mergeTimelineWindow({
      timelineUnits,
      payload,
      currentTail,
      currentHead,
      currentCursor,
      toHydratedEvents,
    });
  } else if (replace || resumeTailPolicy.kind === "replace") {
    const isResumeReplacement = resumeTailPolicy.kind === "replace";
    timelineResult = applyTimelineReplacePath({
      timelineUnits,
      payload,
      bootstrapPolicy: isResumeReplacement
        ? { replace: true, catchUpCursor: null }
        : bootstrapPolicy,
      currentTail,
      currentHead,
      sendingClientMessageIds,
      preserveContinuity: shouldPreserveReplacementContinuity({
        isResumeReplacement,
        resumePolicy: resumeTailPolicy,
        currentEpoch: currentCursor?.epoch,
        responseEpoch: payload.epoch,
        reset: payload.reset,
      }),
      toHydratedEvents,
    });
  } else {
    const incrementalUnits =
      resumeTailPolicy.kind === "append" && currentCursor
        ? timelineUnits.filter((unit) => unit.seqEnd > currentCursor.endSeq)
        : timelineUnits;
    timelineResult = applyTimelineIncrementalPath({
      timelineUnits: incrementalUnits,
      payload,
      currentTail,
      currentHead,
      currentCursor,
    });
  }

  const isDiscarded = discard || timelineResult.discarded === true;
  const { tail: nextTail, head: nextHead } = finalizeTimelineResponseItems(
    timelineResult,
    isDiscarded,
    payload.epoch,
    pageEntries,
  );
  const { cursor: nextCursor, cursorChanged } = recordPageTurnBoundary(
    timelineResult,
    input,
    isDiscarded,
  );
  sideEffects.push(...timelineResult.sideEffects);

  // ------------------------------------------------------------------
  // Flush pending agent updates side effect
  // ------------------------------------------------------------------
  sideEffects.push({ type: "flush_pending_updates" });

  // ------------------------------------------------------------------
  // Init resolution
  // ------------------------------------------------------------------
  const shouldResolveDeferredInit = shouldResolveTimelineInit({
    hasActiveInitDeferred,
    hasNewer: payload.hasNewer,
    isInitializing,
    initRequestDirection,
    responseDirection: payload.direction,
    reset: payload.reset,
  });
  const timelineResponseComplete = payload.direction !== "after" || !payload.hasNewer;
  const clearInitializing =
    (shouldResolveDeferredInit || (isInitializing && !hasActiveInitDeferred)) &&
    timelineResponseComplete;

  const initResolution: "resolve" | "reject" | null = shouldResolveDeferredInit ? "resolve" : null;
  const commit = isDiscarded ? "discard" : "apply";

  return {
    commit,
    tail: nextTail,
    head: nextHead,
    cursor: nextCursor,
    cursorChanged,
    older: timelineResult.older,
    initResolution,
    clearInitializing,
    error: null,
    sideEffects,
    acknowledgedClientMessageIds: timelineResult.acknowledgedClientMessageIds,
  };
}

// ---------------------------------------------------------------------------
// processAgentStreamEvent
// ---------------------------------------------------------------------------

export interface ProcessAgentStreamEventInput {
  event: AgentStreamEventPayload;
  seq: number | undefined;
  epoch: string | undefined;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  hasAuthoritativeBaseline?: boolean;
  timestamp: Date;
}

export interface ProcessAgentStreamEventOutput {
  tail: StreamItem[];
  head: StreamItem[];
  changedTail: boolean;
  changedHead: boolean;
  cursor: TimelineCursor | null;
  cursorChanged: boolean;
  acknowledgedClientMessageIds: string[];
  taskSnapshot?: TodoEntry[];
  sideEffects: AgentStreamReducerSideEffect[];
}

export interface AgentStreamReducerEvent {
  event: AgentStreamEventPayload;
  seq: number | undefined;
  epoch: string | undefined;
  timestamp: Date;
}

interface TimelineSequencingGateResult {
  shouldApplyStreamEvent: boolean;
  nextTimelineCursor: TimelineCursor | null;
  cursorChanged: boolean;
  resetLiveTimeline: boolean;
  sideEffects: AgentStreamReducerSideEffect[];
}

export interface ProcessAgentStreamEventsInput {
  events: AgentStreamReducerEvent[];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  hasAuthoritativeBaseline?: boolean;
  isDetached?: boolean;
}

export type AgentStreamReducerSnapshot = Omit<ProcessAgentStreamEventsInput, "events">;

export interface AgentStreamReducerQueue {
  enqueue: (agentId: string, event: AgentStreamReducerEvent) => void;
  flush: () => void;
  flushAgent: (agentId: string) => void;
  dispose: (options?: { flush?: boolean }) => void;
}

export interface CreateAgentStreamReducerQueueInput {
  getSnapshot: (agentId: string) => AgentStreamReducerSnapshot;
  commit: (
    agentId: string,
    result: ProcessAgentStreamEventOutput,
    events: AgentStreamReducerEvent[],
  ) => void;
  handleSideEffects: (agentId: string, sideEffects: AgentStreamReducerSideEffect[]) => void;
  scheduleFlush: (callback: () => void) => number;
  cancelFlush: (id: number) => void;
}

function processTimelineSequencingGate(input: {
  event: AgentStreamEventPayload;
  seq: number | undefined;
  epoch: string | undefined;
  currentCursor: TimelineCursor | undefined;
  hasAuthoritativeBaseline: boolean;
}): TimelineSequencingGateResult {
  const { event, seq, epoch, currentCursor, hasAuthoritativeBaseline } = input;
  const base: TimelineSequencingGateResult = {
    shouldApplyStreamEvent: true,
    nextTimelineCursor: null,
    cursorChanged: false,
    resetLiveTimeline: false,
    sideEffects: [],
  };
  if (event.type !== "timeline" || typeof seq !== "number" || typeof epoch !== "string") {
    return base;
  }
  if (!hasAuthoritativeBaseline) {
    return base;
  }

  const decision = classifySessionTimelineSeq({
    cursor: currentCursor ? { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq } : null,
    epoch,
    seq,
  });

  if (decision === "init") {
    return {
      ...base,
      nextTimelineCursor: { epoch, startSeq: seq, endSeq: seq },
      cursorChanged: true,
    };
  }
  if (decision === "accept") {
    return {
      ...base,
      nextTimelineCursor: {
        ...(currentCursor ?? { epoch, startSeq: seq, endSeq: seq }),
        epoch,
        endSeq: seq,
      },
      cursorChanged: true,
    };
  }
  if (decision === "gap" || (decision === "drop_epoch" && seq > 1)) {
    return {
      ...base,
      shouldApplyStreamEvent: false,
      sideEffects: [
        {
          type: "catch_up",
          cursor: currentCursor
            ? { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq }
            : { epoch, endSeq: 0 },
        },
      ],
    };
  }
  if (decision === "drop_epoch" && seq === 1) {
    return {
      ...base,
      nextTimelineCursor: { epoch, startSeq: seq, endSeq: seq },
      cursorChanged: true,
      resetLiveTimeline: true,
    };
  }
  return {
    ...base,
    shouldApplyStreamEvent: false,
  };
}

export function processAgentStreamEvent(
  input: ProcessAgentStreamEventInput,
): ProcessAgentStreamEventOutput {
  const {
    event,
    seq,
    epoch,
    currentTail,
    currentHead,
    currentCursor,
    timestamp,
    hasAuthoritativeBaseline = true,
  } = input;

  const sequencing = processTimelineSequencingGate({
    event,
    seq,
    epoch,
    currentCursor,
    hasAuthoritativeBaseline,
  });
  const timelineCursor =
    event.type === "timeline" && seq !== undefined && epoch !== undefined
      ? { epoch, seq }
      : undefined;
  // ------------------------------------------------------------------
  // Apply stream event to tail/head
  // ------------------------------------------------------------------
  let streamResult: ReturnType<typeof applyStreamEvent>;
  if (!sequencing.shouldApplyStreamEvent) {
    streamResult = {
      tail: currentTail,
      head: currentHead,
      changedTail: false,
      changedHead: false,
    };
  } else if (!hasAuthoritativeBaseline) {
    if (event.type === "timeline" && event.item.type === "user_message") {
      streamResult = applyStreamEvent({
        tail: currentTail,
        head: currentHead,
        event,
        timestamp,
        source: "live",
        timelineCursor,
        unmatchedUserMessageInsert: "head",
      });
    } else {
      // Before history arrives, the overlay is one ordered stream. Reducing it
      // directly keeps consecutive reasoning chunks in the same row.
      const overlay = reduceStreamUpdate(currentHead, event, timestamp, {
        source: "live",
        timelineCursor,
      });
      streamResult = {
        tail: currentTail,
        head: overlay,
        changedTail: false,
        changedHead: overlay !== currentHead,
      };
    }
  } else {
    streamResult = applyStreamEvent({
      tail: sequencing.resetLiveTimeline ? [] : currentTail,
      head: sequencing.resetLiveTimeline ? [] : currentHead,
      event,
      timestamp,
      source: "live",
      timelineCursor,
    });
  }
  const { tail, head, changedTail, changedHead } = streamResult;

  return {
    tail,
    head,
    changedTail,
    changedHead,
    cursor: sequencing.nextTimelineCursor,
    cursorChanged: sequencing.cursorChanged,
    acknowledgedClientMessageIds: streamResult.acknowledgedClientMessageIds ?? [],
    ...(sequencing.shouldApplyStreamEvent && event.type === "timeline" && event.item.type === "todo"
      ? { taskSnapshot: event.item.items }
      : {}),
    sideEffects: sequencing.sideEffects,
  };
}

export function processAgentStreamEvents(
  input: ProcessAgentStreamEventsInput,
): ProcessAgentStreamEventOutput {
  if (input.isDetached) {
    return {
      tail: input.currentTail,
      head: input.currentHead,
      changedTail: false,
      changedHead: false,
      cursor: input.currentCursor ?? null,
      cursorChanged: false,
      acknowledgedClientMessageIds: [],
      sideEffects: [],
    };
  }
  let tail = input.currentTail;
  let head = input.currentHead;
  let cursor = input.currentCursor;
  let changedTail = false;
  let changedHead = false;
  let cursorChanged = false;
  let taskSnapshot: TodoEntry[] | undefined;
  const acknowledgedClientMessageIds = new Set<string>();
  const sideEffects: AgentStreamReducerSideEffect[] = [];

  for (const reducerEvent of input.events) {
    const result = processAgentStreamEvent({
      event: reducerEvent.event,
      seq: reducerEvent.seq,
      epoch: reducerEvent.epoch,
      currentTail: tail,
      currentHead: head,
      currentCursor: cursor,
      hasAuthoritativeBaseline: input.hasAuthoritativeBaseline,
      timestamp: reducerEvent.timestamp,
    });

    tail = result.tail;
    head = result.head;
    changedTail = changedTail || result.changedTail;
    changedHead = changedHead || result.changedHead;
    sideEffects.push(...result.sideEffects);
    for (const clientMessageId of result.acknowledgedClientMessageIds) {
      acknowledgedClientMessageIds.add(clientMessageId);
    }
    if (result.taskSnapshot !== undefined) {
      taskSnapshot = result.taskSnapshot;
    }

    if (result.cursorChanged) {
      cursor = result.cursor ?? undefined;
      cursorChanged = true;
    }
  }

  return {
    tail,
    head,
    changedTail,
    changedHead,
    cursor: cursor ?? null,
    cursorChanged,
    acknowledgedClientMessageIds: [...acknowledgedClientMessageIds],
    ...(taskSnapshot !== undefined ? { taskSnapshot } : {}),
    sideEffects,
  };
}

export function createAgentStreamReducerQueue(
  input: CreateAgentStreamReducerQueueInput,
): AgentStreamReducerQueue {
  const pendingByAgentId = new Map<string, AgentStreamReducerEvent[]>();
  let scheduledFlushId: number | null = null;

  const cancelScheduledFlush = () => {
    if (scheduledFlushId === null) {
      return;
    }
    input.cancelFlush(scheduledFlushId);
    scheduledFlushId = null;
  };

  const flushAgent = (agentId: string) => {
    const events = pendingByAgentId.get(agentId);
    if (!events || events.length === 0) {
      return;
    }
    pendingByAgentId.delete(agentId);
    if (pendingByAgentId.size === 0) {
      cancelScheduledFlush();
    }

    const result = processAgentStreamEvents({
      events,
      ...input.getSnapshot(agentId),
    });

    input.commit(agentId, result, events);
    if (result.sideEffects.length > 0) {
      input.handleSideEffects(agentId, result.sideEffects);
    }
  };

  const flush = () => {
    const agentIds = Array.from(pendingByAgentId.keys());
    for (const agentId of agentIds) {
      flushAgent(agentId);
    }
  };

  const scheduleFlush = () => {
    if (scheduledFlushId !== null) {
      return;
    }
    scheduledFlushId = input.scheduleFlush(() => {
      scheduledFlushId = null;
      flush();
    });
  };

  return {
    enqueue(agentId, event) {
      const pending = pendingByAgentId.get(agentId);
      if (pending) {
        pending.push(event);
      } else {
        pendingByAgentId.set(agentId, [event]);
      }
      scheduleFlush();
    },
    flush,
    flushAgent,
    dispose(options) {
      cancelScheduledFlush();
      if (options?.flush) {
        flush();
      } else {
        pendingByAgentId.clear();
      }
    },
  };
}

interface StreamStatePatch {
  tail?: StreamItem[];
  head?: StreamItem[];
  acknowledgedClientMessageIds?: readonly string[];
  taskSnapshot?: TodoEntry[];
}

export function deriveAgentStreamTurnLiveness(
  events: readonly AgentStreamReducerEvent[],
): TurnLivenessTransition[] {
  const transitions: TurnLivenessTransition[] = [];
  for (const { event, timestamp } of events) {
    if (event.type === "turn_started") {
      transitions.push({
        type: "stream_open",
        turn: { turnId: event.turnId ?? null, startedAt: timestamp },
      });
    } else if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      transitions.push({ type: "stream_close", turnId: event.turnId ?? null });
    }
  }
  return transitions;
}

export interface CreateSessionAgentStreamReducerQueueInput {
  serverId: string;
  setAgentStreamState: (serverId: string, agentId: string, state: StreamStatePatch) => void;
  setAgentTimelineCursor: (
    serverId: string,
    state: (prev: Map<string, TimelineCursor>) => Map<string, TimelineCursor>,
  ) => void;
  recoverTimelineGap: (agentId: string, cursor: { epoch: string; endSeq: number }) => void;
  onCommitted?: (agentId: string) => void;
}

interface ScheduledReducerFlush {
  frameId: number | null;
  timerId: ReturnType<typeof setTimeout>;
}

const scheduledReducerFlushes = new Map<number, ScheduledReducerFlush>();
let nextScheduledReducerFlushId = 1;

function clearScheduledReducerFlush(handle: ScheduledReducerFlush): void {
  if (handle.frameId !== null) {
    cancelAnimationFrame(handle.frameId);
  }
  clearTimeout(handle.timerId);
}

// Commit deltas on a frame boundary so text lands in step with paint instead of on
// an arbitrary timer that drifts on and off the display beat. A frame callback
// never fires in a hidden tab, so a timer races it and wins when nothing is
// painting — the store has to keep advancing either way.
function scheduleAgentStreamReducerFlush(callback: () => void): number {
  const id = nextScheduledReducerFlushId;
  nextScheduledReducerFlushId += 1;

  const run = () => {
    const handle = scheduledReducerFlushes.get(id);
    if (!handle) {
      return;
    }
    scheduledReducerFlushes.delete(id);
    clearScheduledReducerFlush(handle);
    callback();
  };

  const timerId = setTimeout(run, AGENT_STREAM_REDUCER_FLUSH_DELAY_MS);
  const frameId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : null;
  scheduledReducerFlushes.set(id, { frameId, timerId });
  return id;
}

function cancelAgentStreamReducerFlush(id: number) {
  const handle = scheduledReducerFlushes.get(id);
  if (!handle) {
    return;
  }
  scheduledReducerFlushes.delete(id);
  clearScheduledReducerFlush(handle);
}

export function createSessionAgentStreamReducerQueue(
  input: CreateSessionAgentStreamReducerQueueInput,
): AgentStreamReducerQueue {
  const { serverId, setAgentStreamState, setAgentTimelineCursor, recoverTimelineGap, onCommitted } =
    input;

  return createAgentStreamReducerQueue({
    getSnapshot: (agentId) => {
      const session = useSessionStore.getState().sessions[serverId];
      const timeline = selectAgentTimelineState(session, agentId);
      return {
        currentTail: timeline.status === "cold" ? [] : timeline.items,
        currentHead: session?.agentStreamHead.get(agentId) ?? [],
        currentCursor: timeline.status === "synced" ? (timeline.range ?? undefined) : undefined,
        hasAuthoritativeBaseline: timeline.status === "synced",
        isDetached: timeline.status === "synced" && timeline.newer === "available",
      };
    },
    commit: (agentId, result, events) => {
      if (
        result.changedTail ||
        result.changedHead ||
        result.acknowledgedClientMessageIds.length > 0 ||
        result.taskSnapshot !== undefined
      ) {
        setAgentStreamState(serverId, agentId, {
          ...(result.changedTail ? { tail: result.tail } : {}),
          ...(result.changedHead ? { head: result.head } : {}),
          ...(result.acknowledgedClientMessageIds.length > 0
            ? { acknowledgedClientMessageIds: result.acknowledgedClientMessageIds }
            : {}),
          ...(result.taskSnapshot !== undefined ? { taskSnapshot: result.taskSnapshot } : {}),
        });
      }
      if (result.cursorChanged && result.cursor) {
        const nextCursor = result.cursor;
        const lastEvent = events.at(-1);
        setAgentTimelineCursor(serverId, (prev) => {
          const current = prev.get(agentId);
          if (
            current &&
            lastEvent &&
            typeof lastEvent.seq === "number" &&
            typeof lastEvent.epoch === "string" &&
            current.epoch === lastEvent.epoch &&
            lastEvent.seq >= current.startSeq &&
            lastEvent.seq <= current.endSeq
          ) {
            return prev;
          }
          if (
            current &&
            current.epoch === nextCursor.epoch &&
            current.startSeq === nextCursor.startSeq &&
            current.endSeq === nextCursor.endSeq
          ) {
            return prev;
          }
          const next = new Map(prev);
          next.set(agentId, nextCursor);
          return next;
        });
      }
      onCommitted?.(agentId);
    },
    handleSideEffects: (agentId, sideEffects) => {
      for (const effect of sideEffects) {
        if (effect.type === "catch_up") {
          recoverTimelineGap(agentId, effect.cursor);
        }
      }
    },
    scheduleFlush: scheduleAgentStreamReducerFlush,
    cancelFlush: cancelAgentStreamReducerFlush,
  });
}

import { isDeepStrictEqual } from "node:util";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  TopicReadEntrySchema,
  WorkspaceTopicReadSnapshotSchema,
  type TopicReadEntry,
  type WorkspaceTopicReadMarkAllRequest,
  type WorkspaceTopicReadMarkRequest,
  type WorkspaceTopicReadOutput,
  type WorkspaceTopicReadSnapshot,
  type WorkspaceTopicReadSummary,
} from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

const MAX_TOPIC_ENTRIES = 500;
const NO_SEQ = -1;
const ACCESS_CHANGED = Symbol("workspace topic access changed");
const TopicScopeFileSchema = WorkspaceTopicReadSnapshotSchema.extend({
  workspaceId: WorkspaceTopicReadSnapshotSchema.shape.workspaceId.optional(),
  watermarkEpoch: WorkspaceTopicReadSnapshotSchema.shape.watermarkEpoch.default(null),
  watermarkSeq: WorkspaceTopicReadSnapshotSchema.shape.watermarkSeq.default(NO_SEQ),
  watermarkTimestampMs: WorkspaceTopicReadSnapshotSchema.shape.watermarkTimestampMs.default(0),
  topics: z.array(TopicReadEntrySchema).optional(),
  readOutputIds: z.array(z.string()).optional(),
  removedOutputIds: z.array(z.string()).optional(),
  revision: WorkspaceTopicReadSnapshotSchema.shape.revision.default(0),
});
const TopicFileSchema = z.union([
  z.object({ snapshots: z.array(TopicScopeFileSchema) }),
  TopicScopeFileSchema,
  z.strictObject({}),
  z.null(),
]);

type StoredSnapshot = WorkspaceTopicReadSnapshot & {
  readOutputIds?: string[];
  removedOutputIds?: string[];
};
type OutputProjection = Omit<WorkspaceTopicReadSummary, "unreadEntryIds">;
export type TopicReadOutputChange =
  | { turnId: string }
  | { threadEntryId: string }
  | {
      replacement: true;
      removedAssistantMessages?: { turnId: string; messageIds: readonly string[] };
      clearedVisibleTimeline?: true;
    };

export type TopicReadKey = Pick<WorkspaceTopicReadSnapshot, "workspaceId" | "mainAgentId">;
export interface TopicReadCoordinates {
  /** Current authoritative epoch, or null when the timeline has no sequence coordinates. */
  epoch: string | null;
  headSeq?: number;
  /** Resolve a legacy sequence only after the current timeline verifies its sequence and time. */
  resolveLegacySeq?: (input: {
    seq: number | undefined;
    timestampMs: number | undefined;
  }) => Promise<number | undefined>;
}

export type TopicReadScope = TopicReadKey & {
  readOutputs?: () => Promise<OutputProjection>;
  outputChange?: TopicReadOutputChange;
  canContinue?: () => boolean;
} & (TopicReadCoordinates | { readCoordinates: () => Promise<TopicReadCoordinates> });

type MarkInput = Omit<WorkspaceTopicReadMarkRequest, "type" | "requestId">;
export type TopicReadBounds = Pick<
  WorkspaceTopicReadMarkAllRequest,
  "epoch" | "maxSeq" | "maxTimestampMs" | "observedRevision"
>;

interface TopicReadMutation {
  snapshot: WorkspaceTopicReadSnapshot;
  changed: boolean;
  applied: boolean;
}

const writeTails = new Map<string, Promise<void>>();

function emptySnapshot(key: TopicReadKey): WorkspaceTopicReadSnapshot {
  return {
    workspaceId: key.workspaceId,
    mainAgentId: key.mainAgentId,
    watermarkEpoch: null,
    watermarkSeq: NO_SEQ,
    watermarkTimestampMs: 0,
    topics: [],
    revision: 0,
  };
}

function publicSnapshot({
  readOutputIds: _readOutputIds,
  removedOutputIds: _removed,
  ...snapshot
}: StoredSnapshot) {
  return snapshot;
}

function legacyRead(
  snapshot: WorkspaceTopicReadSnapshot,
  projection: OutputProjection,
  entry: OutputProjection["entries"][number],
): boolean {
  const topic = snapshot.topics.find(({ topicKey }) => topicKey === entry.topicKey);
  if (topic?.markedUnreadAtMs != null) return false;
  if (
    entry.seq !== undefined &&
    projection.epoch === snapshot.watermarkEpoch &&
    entry.seq <= Math.max(snapshot.watermarkSeq, topic?.readUpToSeq ?? NO_SEQ)
  )
    return true;
  // COMPAT(topicReadEntryMigration): v0.18.0 clients sent a timestamp even when
  // they also sent a sequence. Use that boundary once for existing history.
  return (
    entry.timestampMs <=
    Math.max(
      snapshot.watermarkTimestampMs,
      topic?.readUpToTimestampMs ?? 0,
      snapshot.watermarkTimelineTimestampMs ?? 0,
      topic?.readUpToTimelineTimestampMs ?? 0,
    )
  );
}

function matchesOutputChange(
  entry: OutputProjection["entries"][number],
  change: TopicReadOutputChange | undefined,
): boolean {
  if (!change) return false;
  if ("turnId" in change) return change.turnId === entry.turnId;
  return "threadEntryId" in change && change.threadEntryId === entry.threadEntryId;
}

function removedOutputs(current: StoredSnapshot, change: TopicReadOutputChange | undefined) {
  const removed = new Set(current.removedOutputIds);
  if (!change || !("replacement" in change)) return removed;
  for (const entry of current.summary?.entries ?? []) {
    if (change.clearedVisibleTimeline && !entry.threadEntryId) removed.add(entry.entryId);
    const retracted = change.removedAssistantMessages;
    if (
      retracted &&
      entry.messageId &&
      entry.turnId === retracted.turnId &&
      retracted.messageIds.includes(entry.messageId)
    )
      removed.add(entry.entryId);
  }
  return removed;
}

function bindExistingOutput(
  prior: WorkspaceTopicReadOutput | undefined,
  entry: WorkspaceTopicReadOutput,
): WorkspaceTopicReadOutput {
  if (!prior) return entry;
  return {
    ...entry,
    entryId: prior.entryId,
    ...(prior.threadEntryId ? { threadEntryId: prior.threadEntryId } : {}),
    ...(prior.resolved ? { resolved: true } : {}),
  };
}

function retainUnprojectedOutputs(
  entries: Map<string, WorkspaceTopicReadOutput>,
  before: WorkspaceTopicReadSummary | undefined,
  removed: ReadonlySet<string>,
): void {
  for (const prior of before?.entries ?? []) {
    if (entries.has(prior.entryId) || removed.has(prior.entryId)) continue;
    // An incomplete replay cannot delete an output. Drop its unverified sequence.
    const { seq: _seq, ...historical } = prior;
    entries.set(prior.entryId, historical);
  }
}

function withOutputs(
  current: StoredSnapshot,
  projection: OutputProjection,
  change: TopicReadOutputChange | undefined,
): StoredSnapshot {
  const before = current.summary;
  const readIds = new Set(current.readOutputIds);
  const removed = removedOutputs(current, change);
  const previousById = new Map(before?.entries.map((entry) => [entry.entryId, entry]));
  const previousByThread = new Map(
    before?.entries.flatMap((entry) => (entry.threadEntryId ? [[entry.threadEntryId, entry]] : [])),
  );
  const entries = new Map<string, OutputProjection["entries"][number]>();
  for (const entry of projection.entries) {
    const prior =
      previousById.get(entry.entryId) ??
      (entry.threadEntryId ? previousByThread.get(entry.threadEntryId) : undefined);
    const isNewOutput = matchesOutputChange(entry, change);
    if (before && !prior && !isNewOutput) continue;
    const bound = bindExistingOutput(prior, entry);
    if (removed.has(bound.entryId)) continue;
    if (!before && legacyRead(current, projection, entry)) readIds.add(entry.entryId);
    entries.set(bound.entryId, bound);
  }
  retainUnprojectedOutputs(entries, before, removed);
  const sorted = [...entries.values()].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.entryId.localeCompare(b.entryId),
  );
  const summary = {
    epoch: projection.epoch,
    entries: sorted,
    unreadEntryIds: sorted
      .filter(({ entryId }) => !readIds.has(entryId))
      .map(({ entryId }) => entryId),
  };
  const readOutputIds = [...readIds];
  const removedOutputIds = removed.size ? [...removed] : undefined;
  if (
    isDeepStrictEqual(summary, before) &&
    isDeepStrictEqual(readOutputIds, current.readOutputIds) &&
    isDeepStrictEqual(removedOutputIds, current.removedOutputIds)
  )
    return current;
  return { ...current, summary, readOutputIds, removedOutputIds };
}

function markOneOutput(current: StoredSnapshot, input: MarkInput): StoredSnapshot | null {
  const summary = current.summary;
  const entry = summary?.entries.find(({ entryId }) => entryId === input.entryId);
  if (
    !summary ||
    !entry ||
    input.mode !== "read" ||
    input.epoch !== summary.epoch ||
    (entry.topicKey !== undefined && input.topicKey !== entry.topicKey) ||
    (input.seq !== undefined && input.seq !== entry.seq) ||
    (input.timestampMs !== undefined && input.timestampMs !== entry.timestampMs)
  )
    return null;
  return markOutputs(current, [entry.entryId]);
}

function resolveOutput(current: StoredSnapshot, entryId: string): StoredSnapshot {
  const summary = current.summary;
  if (!summary) return current;
  const index = summary.entries.findIndex((entry) => entry.entryId === entryId);
  const entry = summary.entries[index];
  if (!entry || entry.kind !== "confirmation" || entry.resolved) return current;
  const entries = summary.entries.slice();
  entries[index] = { ...entry, resolved: true };
  return markOutputs({ ...current, summary: { ...summary, entries } }, [entryId]);
}

function markOutputs(current: StoredSnapshot, ids: readonly string[]): StoredSnapshot {
  const summary = current.summary;
  if (!summary || ids.length === 0) return current;
  const readIds = new Set(current.readOutputIds);
  for (const id of ids) readIds.add(id);
  if (readIds.size === current.readOutputIds?.length) return current;
  return {
    ...current,
    readOutputIds: [...readIds],
    summary: {
      ...summary,
      unreadEntryIds: summary.unreadEntryIds.filter((id) => !readIds.has(id)),
    },
  };
}

function markCoveredOutputs(
  current: StoredSnapshot,
  coordinates: TopicReadCoordinates,
  bounds: { topicKey?: string; seq?: number; timestampMs?: number },
): StoredSnapshot {
  const summary = current.summary;
  if (!summary || summary.epoch !== coordinates.epoch) return current;
  const ids: string[] = [];
  for (const entry of summary.entries) {
    if (bounds.topicKey !== undefined && bounds.topicKey !== entry.topicKey) continue;
    if (entry.seq !== undefined) {
      if (bounds.seq !== undefined && entry.seq <= bounds.seq) ids.push(entry.entryId);
    } else if (
      entry.threadEntryId &&
      bounds.timestampMs !== undefined &&
      entry.timestampMs <= bounds.timestampMs
    ) {
      ids.push(entry.entryId);
    }
  }
  return markOutputs(current, ids);
}

function applyLegacyCardMark(
  current: StoredSnapshot,
  coordinates: TopicReadCoordinates,
  entry: TopicReadEntry,
  seq: number | undefined,
  timestampMs: number | undefined,
): StoredSnapshot {
  const topics = current.topics.filter((topic) => topic.topicKey !== entry.topicKey);
  const next = { ...current, topics: boundTopics([...topics, entry]) };
  return entry.markedUnreadAtMs === null
    ? markCoveredOutputs(next, coordinates, { topicKey: entry.topicKey, seq, timestampMs })
    : next;
}

function boundTopics(entries: TopicReadEntry[]): TopicReadEntry[] {
  const topics = new Map<string, TopicReadEntry>();
  for (const entry of entries) {
    topics.delete(entry.topicKey);
    topics.set(entry.topicKey, entry);
  }
  return Array.from(topics.values()).slice(-MAX_TOPIC_ENTRIES);
}

function alignEpoch(current: StoredSnapshot, epoch: string | null): StoredSnapshot {
  if (current.watermarkEpoch === epoch) return current;
  return {
    ...current,
    watermarkEpoch: epoch,
    watermarkSeq: NO_SEQ,
    topics: current.topics.map((entry) => ({ ...entry, readUpToSeq: NO_SEQ })),
  };
}

function matchesObservedEpoch(
  scope: TopicReadCoordinates,
  epoch: string | null | undefined,
): boolean {
  return typeof epoch === "string" && epoch === scope.epoch;
}

function boundObservedSeq(
  scope: TopicReadCoordinates,
  epoch: string | null | undefined,
  seq: number | undefined,
): number | undefined {
  if (!matchesObservedEpoch(scope, epoch) || scope.headSeq === undefined || seq === undefined)
    return undefined;
  return Math.max(NO_SEQ, Math.min(seq, scope.headSeq));
}

async function resolveObservedSeq(
  scope: TopicReadCoordinates,
  input: MarkInput,
): Promise<number | undefined> {
  const observedSeq = boundObservedSeq(scope, input.epoch, input.seq);
  if (
    observedSeq !== undefined ||
    scope.epoch === null ||
    input.epoch !== undefined ||
    !scope.resolveLegacySeq
  ) {
    return observedSeq;
  }
  return scope.resolveLegacySeq({ seq: input.seq, timestampMs: input.timestampMs });
}

function advanceTimestamp(previous: number | undefined, observed: number | undefined) {
  return observed === undefined ? previous : Math.max(previous ?? 0, observed);
}

function explicitCardReadTime(input: MarkInput, observedSeq: number | undefined) {
  if (observedSeq !== undefined) return undefined;
  // COMPAT(topicReadLegacyTime): added in v0.18.0, remove once pre-epoch clients are unsupported.
  // Older card marks omitted the epoch. A modern mark with only a timestamp and an explicit
  // epoch (including null) can address a thread reply, whose time cannot cover timeline rows.
  if (input.epoch === undefined || input.seq !== undefined) return input.timestampMs;
  return undefined;
}

function clearCoveredUnread(entry: TopicReadEntry, bounds: TopicReadBounds): TopicReadEntry {
  if (entry.markedUnreadAtMs === null) return entry;
  // A manual unread entry stores one less than the observed sequence.
  const anchorSeq = entry.readUpToSeq + 1;
  const anchorTimestampMs = entry.readUpToTimestampMs;
  // -1 can represent either sequence zero or a time-only override.
  const compareSeq =
    bounds.maxSeq !== undefined && (entry.readUpToSeq !== NO_SEQ || anchorTimestampMs === 0);
  const timestampBound = anchorTimestampMs > 0 ? bounds.maxTimestampMs : undefined;
  const compareTimestamp = timestampBound !== undefined;
  if (!compareSeq && !compareTimestamp) return entry;
  if (bounds.maxSeq !== undefined && anchorSeq > bounds.maxSeq) return entry;
  if (timestampBound !== undefined && anchorTimestampMs > timestampBound) return entry;
  return { ...entry, markedUnreadAtMs: null };
}

/** File-backed read state only. Workspace access and attention are owned by the request caller. */
export class TopicReadStateStore {
  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  async getState(key: TopicReadKey): Promise<WorkspaceTopicReadSnapshot> {
    const snapshots = await this.read(key.workspaceId);
    return publicSnapshot(
      snapshots.find((snapshot) => snapshot.mainAgentId === key.mainAgentId) ?? emptySnapshot(key),
    );
  }

  withState<T>(
    key: TopicReadKey,
    operation: (state: WorkspaceTopicReadSnapshot) => Promise<T>,
  ): Promise<T> {
    return this.serialize(key.workspaceId, () => this.getState(key).then(operation));
  }

  refresh(scope: TopicReadScope): Promise<TopicReadMutation> {
    return this.mutate(scope, (current) => current, true);
  }

  resolveConfirmation(key: TopicReadScope, entryId: string): Promise<TopicReadMutation> {
    return this.mutate({ ...key, epoch: null }, (current) => resolveOutput(current, entryId));
  }

  mark(scope: TopicReadScope, input: MarkInput): Promise<TopicReadMutation> {
    if (input.entryId !== undefined) {
      return this.mutate(scope, (current) => markOneOutput(current, input), true);
    }
    return this.mutate(scope, async (current, coordinates) => {
      if (typeof input.epoch === "string" && !matchesObservedEpoch(coordinates, input.epoch))
        return null;
      const observedSeq = await resolveObservedSeq(coordinates, input);
      // An old sender can still mark by time. A sequence alone cannot identify its generation.
      if (observedSeq === undefined && input.timestampMs === undefined) return null;
      const aligned = coordinates.epoch === null ? current : alignEpoch(current, coordinates.epoch);
      const previous = aligned.topics.find((entry) => entry.topicKey === input.topicKey);
      const seq = Math.max(NO_SEQ, observedSeq ?? NO_SEQ);
      const now = this.now();
      const isRead = input.mode === "read";
      const readUpToSeq = isRead
        ? Math.max(previous?.readUpToSeq ?? NO_SEQ, seq)
        : Math.max(NO_SEQ, seq - 1);
      const timestampMs = input.timestampMs ?? previous?.readUpToTimestampMs ?? 0;
      const readUpToTimestampMs = isRead
        ? Math.max(previous?.readUpToTimestampMs ?? 0, timestampMs)
        : timestampMs;
      const readUpToTimelineTimestampMs = isRead
        ? advanceTimestamp(
            previous?.readUpToTimelineTimestampMs,
            explicitCardReadTime(input, observedSeq),
          )
        : undefined;
      const entry: TopicReadEntry = {
        topicKey: input.topicKey,
        readUpToSeq,
        readUpToTimestampMs,
        ...(readUpToTimelineTimestampMs === undefined ? {} : { readUpToTimelineTimestampMs }),
        markedUnreadAtMs: isRead ? null : now,
        updatedAt: new Date(now).toISOString(),
      };
      return applyLegacyCardMark(aligned, coordinates, entry, observedSeq, input.timestampMs);
    });
  }

  markAll(scope: TopicReadScope, bounds: TopicReadBounds): Promise<TopicReadMutation> {
    if (bounds.observedRevision !== undefined) {
      return this.mutate(
        scope,
        (current, _coordinates, projectionChanged) => {
          const summary = current.summary;
          if (
            !summary ||
            bounds.epoch !== summary.epoch ||
            bounds.observedRevision !== current.revision ||
            projectionChanged
          )
            return null;
          return markOutputs(current, summary.unreadEntryIds);
        },
        true,
      );
    }
    return this.mutate(scope, (current, coordinates) => {
      if (typeof bounds.epoch === "string" && !matchesObservedEpoch(coordinates, bounds.epoch))
        return null;
      const maxSeq = boundObservedSeq(coordinates, bounds.epoch, bounds.maxSeq);
      const maxTimestampMs = bounds.maxTimestampMs;
      if (maxSeq === undefined && maxTimestampMs === undefined) return null;

      const aligned = coordinates.epoch === null ? current : alignEpoch(current, coordinates.epoch);
      // Previous watermarks may be higher. Unread overrides are cleared only by this request's bounds.
      const topics = aligned.topics.map((entry) => {
        return clearCoveredUnread(entry, {
          maxSeq: aligned === current ? maxSeq : undefined,
          maxTimestampMs,
        });
      });
      const watermarkSeq = Math.max(aligned.watermarkSeq, maxSeq ?? NO_SEQ);
      const watermarkTimestampMs = Math.max(aligned.watermarkTimestampMs, maxTimestampMs ?? 0);
      const watermarkTimelineTimestampMs = advanceTimestamp(
        aligned.watermarkTimelineTimestampMs,
        maxSeq === undefined ? maxTimestampMs : undefined,
      );
      const sameWatermark =
        aligned === current &&
        watermarkSeq === current.watermarkSeq &&
        watermarkTimestampMs === current.watermarkTimestampMs &&
        watermarkTimelineTimestampMs === current.watermarkTimelineTimestampMs &&
        topics.every((topic, index) => topic === current.topics[index]);
      const next = sameWatermark
        ? current
        : {
            ...aligned,
            watermarkSeq,
            watermarkTimestampMs,
            ...(watermarkTimelineTimestampMs === undefined ? {} : { watermarkTimelineTimestampMs }),
            topics,
          };
      return markCoveredOutputs(next, coordinates, { seq: maxSeq, timestampMs: maxTimestampMs });
    });
  }

  private filePath(workspaceId: string): string {
    const safeId = z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .parse(workspaceId);
    return resolve(this.dir, `${safeId}.json`);
  }

  private async read(workspaceId: string): Promise<StoredSnapshot[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath(workspaceId), "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
    if (!raw.trim()) return [];
    const parsed = TopicFileSchema.parse(JSON.parse(raw));
    if (!parsed) return [];
    let snapshots: z.output<typeof TopicScopeFileSchema>[];
    if ("snapshots" in parsed) snapshots = parsed.snapshots;
    else if (typeof parsed.mainAgentId === "string")
      snapshots = [TopicScopeFileSchema.parse(parsed)];
    else return [];
    const normalized: StoredSnapshot[] = [];
    for (const { workspaceId: storedWorkspaceId, topics, ...snapshot } of snapshots) {
      if (storedWorkspaceId !== undefined && storedWorkspaceId !== workspaceId) {
        throw new Error("Topic read state belongs to a different workspace");
      }
      normalized.push({ ...snapshot, workspaceId, topics: boundTopics(topics ?? []) });
    }
    return normalized;
  }

  private mutate(
    key: TopicReadScope,
    update: (
      current: StoredSnapshot,
      coordinates: TopicReadCoordinates,
      projectionChanged: boolean,
    ) => Promise<StoredSnapshot | null> | StoredSnapshot | null,
    useProjectionCoordinates = false,
  ): Promise<TopicReadMutation> {
    const filePath = this.filePath(key.workspaceId);
    return this.serialize(key.workspaceId, async () => {
      const snapshots = await this.read(key.workspaceId);
      const index = snapshots.findIndex((snapshot) => snapshot.mainAgentId === key.mainAgentId);
      const current = snapshots[index] ?? emptySnapshot(key);
      const projection = await key.readOutputs?.();
      const projected = projection ? withOutputs(current, projection, key.outputChange) : current;
      let coordinates: TopicReadCoordinates;
      if (projection && useProjectionCoordinates) coordinates = { epoch: projection.epoch };
      else coordinates = "readCoordinates" in key ? await key.readCoordinates() : key;
      const next = await update(projected, coordinates, projected !== current);
      if (key.canContinue?.() === false)
        return { snapshot: publicSnapshot(current), changed: false, applied: false };
      const candidate = next ?? projected;
      const applied = next !== null;
      if (candidate === current)
        return { snapshot: publicSnapshot(current), changed: false, applied };

      const snapshot = TopicScopeFileSchema.parse({
        ...candidate,
        revision: current.revision + 1,
      });
      const stored: StoredSnapshot = {
        ...snapshot,
        workspaceId: key.workspaceId,
        topics: snapshot.topics ?? [],
      };
      if (index < 0) snapshots.push(stored);
      else snapshots[index] = stored;
      const { canContinue } = key;
      try {
        await writeJsonFileAtomic(
          filePath,
          { snapshots },
          undefined,
          canContinue &&
            (() => {
              if (!canContinue()) throw ACCESS_CHANGED;
            }),
        );
      } catch (error) {
        if (error !== ACCESS_CHANGED) throw error;
        return { snapshot: publicSnapshot(current), changed: false, applied: false };
      }
      return { snapshot: publicSnapshot(stored), changed: true, applied };
    });
  }

  private async serialize<T>(workspaceId: string, run: () => Promise<T>): Promise<T> {
    const filePath = this.filePath(workspaceId);
    const prior = writeTails.get(filePath) ?? Promise.resolve();
    const operation = prior.then(run);
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    writeTails.set(filePath, tail);
    try {
      return await operation;
    } finally {
      if (writeTails.get(filePath) === tail) writeTails.delete(filePath);
    }
  }
}

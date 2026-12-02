import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  AgentAttachmentSchema,
  TopicAnchorSummarySchema,
  TopicThreadEntrySchema,
  TopicReplyRouteModeSchema,
  WorkspaceDurableItemSchema,
  WorkspaceTaskSummarySchema,
  WorkspaceTopicDecideRequestSchema,
  type TopicAnchorSummary,
  type TopicMessageAttribution,
  type TopicMessageAttributionMode,
  type TopicThreadEntry,
} from "@getpaseo/protocol/messages";
import { z } from "zod";
import { normalizePathForIdentity } from "../../utils/path.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import type { WorkspaceTask } from "../agent/task-ledger/index.js";
import type { AgentTimelineRow } from "../agent/agent-timeline-store-types.js";

import {
  checkTopicAddress,
  indexVisibleQuestions,
  mergeAnchor,
  requireMatchingAnchor,
  sameThreadScope,
  type TopicAnchorInput,
} from "./anchors.js";

export type ThreadScope = Pick<TopicThreadEntry, "workspaceId" | "mainAgentId">;
type Followup = Pick<
  TopicThreadEntry,
  "workspaceId" | "mainAgentId" | "topicKey" | "taskId" | "rootMessageId" | "routedAgentId" | "text"
> &
  Pick<TopicThreadEntry, "origin" | "durableItemRequestId" | "decision"> & {
    sourceMessageId: string;
  };
export type TopicReportInput = Pick<
  TopicThreadEntry,
  | "workspaceId"
  | "mainAgentId"
  | "topicKey"
  | "taskId"
  | "rootMessageId"
  | "text"
  | "authorTitle"
  | "blockerCategory"
> &
  Required<Pick<TopicThreadEntry, "authorAgentId" | "sourceMessageId" | "reportStatus">> & {
    routedAgentId?: string;
  };
export interface TopicMessageAttributionInput {
  workspaceId: string;
  mainAgentId: string;
  sourceMessageIds: readonly string[];
  targetTopicKey?: string;
  targetTaskId?: string;
  targetRootMessageId?: string;
  mode?: TopicMessageAttributionMode;
  title?: string;
  rootPromptText?: string;
}
export interface TopicMessageAttributionResult {
  anchor: TopicAnchorSummary;
  updatedAnchors: TopicAnchorSummary[];
  attributedMessageIds: string[];
  mode: TopicMessageAttributionMode;
}
interface TopicThreadSnapshot {
  entries: TopicThreadEntry[];
  anchors: TopicAnchorSummary[];
}
interface EntryWrite {
  entry: TopicThreadEntry;
  changed: boolean;
}

type CompletedEntryInput = Followup &
  Pick<
    TopicThreadEntry,
    "role" | "reportStatus" | "blockerCategory" | "authorAgentId" | "authorTitle"
  >;

function completedReportCategory(
  entry: Pick<TopicThreadEntry, "origin" | "reportStatus" | "blockerCategory">,
) {
  return entry.origin === "subagent_report" && entry.reportStatus === "blocked"
    ? entry.blockerCategory
    : undefined;
}

const decisionInputSchema = WorkspaceTopicDecideRequestSchema.omit({ type: true, requestId: true });
const storedDecisionSchema = z.object({
  input: decisionInputSchema,
  origin: z.enum(["decision_reply", "butler_dispatch"]),
  principalId: z.string().optional(),
  operationId: z.uuid(),
  taskCreatedAt: z.iso.datetime(),
  status: WorkspaceTaskSummarySchema.shape.status,
  desiredStatus: WorkspaceTaskSummarySchema.shape.status,
  taskId: z.string().min(1),
  rootMessageId: z.string().optional(),
  blockingQuestion: z.string().optional(),
  blockingQuestionGeneration: z.uuid().nullable().optional(),
  taskDecisionRequestId: z.string().optional(),
  legacyDecision: z
    .object({
      durableItemRequestId: z.string(),
      expectedRevision: z.number().int().nonnegative(),
    })
    .optional(),
  durableItem: WorkspaceDurableItemSchema.optional(),
  task: WorkspaceTaskSummarySchema.optional(),
  followupSuperseded: z.boolean().optional(),
});
export type StoredTopicDecision = z.infer<typeof storedDecisionSchema>;
type TopicDecisionProgress = Pick<
  StoredTopicDecision,
  "durableItem" | "task" | "followupSuperseded"
> &
  Partial<Pick<StoredTopicDecision, "desiredStatus">>;
type NewTopicDecision = Omit<
  StoredTopicDecision,
  "operationId" | "durableItem" | "task" | "followupSuperseded"
>;
export type TopicAgentReply = Pick<TopicThreadEntry, "text" | "sourceMessageId" | "authorTitle">;

export function isOriginalDecisionTask(record: StoredTopicDecision, task: WorkspaceTask) {
  return (
    record.taskId === task.taskId &&
    record.taskCreatedAt === task.createdAt &&
    record.rootMessageId === task.rootMessageId
  );
}

export function canDeliverDurableDecision(
  record: StoredTopicDecision,
  current: WorkspaceTask | undefined,
) {
  return (
    !record.followupSuperseded &&
    current !== undefined &&
    isOriginalDecisionTask(record, current) &&
    current.status === record.desiredStatus &&
    current.status !== "canceled" &&
    current.status !== "deferred" &&
    (record.taskDecisionRequestId && record.taskDecisionRequestId !== record.durableItem?.requestId
      ? current.decisionRef?.requestId === record.taskDecisionRequestId
      : !current.decisionRef &&
        current.blockingQuestion === undefined &&
        (current.blockingQuestionGeneration === record.operationId ||
          // Older decisions did not write a generation when clearing the question.
          (record.taskDecisionRequestId === undefined &&
            record.blockingQuestionGeneration === undefined &&
            current.blockingQuestionGeneration === undefined)))
  );
}

function requireMatchingFollowup(previous: TopicThreadEntry, followup: Followup) {
  const promoted =
    followup.rootMessageId &&
    followup.topicKey === `msg:${followup.rootMessageId}` &&
    previous.rootMessageId === followup.rootMessageId &&
    previous.topicKey.startsWith("task:");
  const sameTopic = previous.topicKey === followup.topicKey || promoted;
  const sameOrigin = (previous.origin ?? "topic_reply") === (followup.origin ?? "topic_reply");
  if (
    previous.role !== "user_followup" ||
    !sameTopic ||
    !sameOrigin ||
    previous.text !== followup.text
  )
    throw new Error("This message ID is already used by another topic follow-up.");
}

const deliverySchema = z.object({
  routeMode: TopicReplyRouteModeSchema.optional(),
  attachments: z.array(AgentAttachmentSchema).optional(),
  decisionPrompt: z.string().optional(),
  taskCreatedAt: z.iso.datetime().optional(),
  requiresUniqueTask: z.literal(true).optional(),
});
export type TopicDelivery = z.infer<typeof deliverySchema>;
const storedEntrySchema = TopicThreadEntrySchema.extend({
  taskRedlineProof: z.string().optional(),
  handoffPending: z.boolean().optional(),
  followupSuppressed: z.boolean().optional(),
  delivery: deliverySchema.optional(),
  retryOfEntryId: z.string().optional(),
  retryAttachments: z.array(AgentAttachmentSchema).optional(),
});
type StoredEntry = z.infer<typeof storedEntrySchema>;
const entriesSchema = z.array(storedEntrySchema);
const topicFileSchema = z.object({
  version: z.literal(2),
  anchors: z.array(TopicAnchorSummarySchema),
  entries: entriesSchema,
  decisions: z.array(storedDecisionSchema).optional(),
});
type TopicFile = z.infer<typeof topicFileSchema>;
export type TopicTaskBinding = Pick<TopicAnchorInput, "taskId" | "rootMessageId"> & {
  createdAt?: string;
};

function migrateLegacyReplies(
  data: TopicFile,
  anchor: ThreadScope & TopicTaskBinding & { topicKey: string },
  messageKey: string,
  knownTasks: readonly TopicTaskBinding[],
): StoredEntry[] {
  const { taskId, rootMessageId } = anchor;
  if (!taskId || !rootMessageId) return data.entries;

  const matchesRoot = (entry: TopicThreadEntry | TopicAnchorSummary) =>
    sameThreadScope(entry, anchor) &&
    (entry.rootMessageId === rootMessageId ||
      (!entry.rootMessageId && entry.topicKey === messageKey));
  const owners = new Set([taskId]);
  for (const binding of [...data.anchors.filter(matchesRoot), ...knownTasks]) {
    if (binding.rootMessageId === rootMessageId && binding.taskId) owners.add(binding.taskId);
  }
  for (const entry of data.entries) {
    if (matchesRoot(entry) && entry.taskId) owners.add(entry.taskId);
  }
  const taskCreatedAt = knownTasks.find(
    (task) => task.taskId === taskId && task.rootMessageId === rootMessageId,
  )?.createdAt;

  return data.entries.map((entry) => {
    if (entry.topicKey !== messageKey || !matchesRoot(entry)) return entry;
    if (entry.taskId ? entry.taskId !== taskId : owners.size !== 1) return entry;
    const migrated = { ...entry, topicKey: anchor.topicKey, taskId, rootMessageId };
    if (
      taskCreatedAt &&
      entry.role === "user_followup" &&
      (entry.origin ?? "topic_reply") === "topic_reply" &&
      entry.delivery &&
      !entry.delivery.taskCreatedAt
    ) {
      // Bind the delivery now so a retry cannot follow a later reuse of the task ID.
      migrated.delivery = { ...entry.delivery, taskCreatedAt, requiresUniqueTask: true };
    }
    return migrated;
  });
}

function entriesForRetry(
  data: TopicFile,
  address: Parameters<typeof migrateLegacyReplies>[1],
  tasks: readonly TopicTaskBinding[] | undefined,
) {
  const { taskId, rootMessageId } = address;
  if (!tasks || !rootMessageId || !taskId || address.topicKey !== `task:${taskId}`)
    return data.entries;
  const owners = tasks.filter((task) => task.rootMessageId === rootMessageId);
  if (owners.length !== 1 || owners[0]?.taskId !== taskId) return data.entries;
  requireMatchingAnchor(
    data.anchors.find(
      (anchor) => sameThreadScope(anchor, address) && anchor.topicKey === address.topicKey,
    ),
    address,
  );
  return migrateLegacyReplies(data, address, `msg:${rootMessageId}`, tasks);
}

function findRetrySource(
  data: TopicFile,
  followup: Followup,
  entryId: string,
  tasks?: readonly TopicTaskBinding[],
) {
  const entries = entriesForRetry(data, followup, tasks);
  const findAttempt = (id: string) =>
    entries.find(
      (entry) =>
        entry.entryId === id &&
        entry.role === "user_followup" &&
        entry.topicKey === followup.topicKey &&
        entry.taskId === followup.taskId &&
        entry.rootMessageId === followup.rootMessageId &&
        sameThreadScope(entry, followup),
    );
  const selected = findAttempt(entryId);
  const source = selected?.retryOfEntryId ? findAttempt(selected.retryOfEntryId) : selected;
  if (!source?.delivery || source.retryOfEntryId)
    throw new Error("The original topic follow-up is unavailable.");
  data.entries = entries;
  return { selected, source };
}

function recordRetryTask(source: StoredEntry | undefined, taskCreatedAt: string | undefined) {
  if (!source?.delivery || !taskCreatedAt) return;
  if (source.delivery.taskCreatedAt && source.delivery.taskCreatedAt !== taskCreatedAt)
    throw new Error("The original reply no longer belongs to this task.");
  source.delivery.taskCreatedAt = taskCreatedAt;
  source.delivery.requiresUniqueTask = true;
}

function requireDecisionClaim(
  data: TopicFile,
  followup: Followup,
  decisionMessageId = followup.sourceMessageId,
  historyOnly = false,
) {
  const record = data.decisions?.find(
    ({ input }) => sameThreadScope(input, followup) && input.clientMessageId === decisionMessageId,
  );
  const isDecision = followup.origin === "decision_reply" || followup.origin === "butler_dispatch";
  if (!isDecision) {
    if (record) throw new Error("This message ID is already used by a topic decision.");
    return;
  }
  if (
    !record ||
    (!record.task && !(historyOnly && record.durableItem)) ||
    record.origin !== followup.origin ||
    record.taskId !== followup.taskId ||
    record.rootMessageId !== followup.rootMessageId
  )
    throw new Error("The topic decision has not been applied to this task.");
  if (record.input.resolutionKind === "durable_item" && !record.durableItem)
    throw new Error("The durable item decision has not been recorded.");
  if (!historyOnly && record.followupSuperseded)
    throw new Error("The task changed since this topic decision was recorded.");
}

const pendingByFile = new Map<string, Promise<void>>();
const activeEntries = new Set<string>();

function couldHaveHandedOff(entry: StoredEntry) {
  // A retry needs a durable marker that rules out a prior handoff. Older first
  // attempts only wrote the running status after the turn started.
  return entry.retryOfEntryId
    ? entry.status !== "queued" || entry.handoffPending !== false
    : entry.handoffPending === true ||
        (entry.handoffPending === undefined && entry.status === "running");
}

function publicEntry({
  taskRedlineProof: _redlineProof,
  handoffPending: _,
  followupSuppressed: _suppressed,
  delivery: _delivery,
  retryOfEntryId: _retry,
  retryAttachments: _retryAttachments,
  ...entry
}: StoredEntry): TopicThreadEntry {
  return entry;
}

function readTopicFile(file: string): Promise<TopicFile> {
  return readTopicFileImpl(file);
}

interface ParsedAttributionRequest {
  scope: ThreadScope;
  sourceMessageIds: string[];
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
  mode: TopicMessageAttributionMode;
  title?: string;
  rootPromptText: string;
}

function parseExplicitTopicTarget(
  rawTopicKey: string,
  rawTaskId: string | undefined,
  rawRootMessageId: string | undefined,
): { topicKey: string; taskId?: string; rootMessageId?: string } {
  if (rawTopicKey.startsWith("task:")) {
    const derived = rawTopicKey.slice("task:".length).trim();
    if (!derived) throw new Error("Invalid targetTopicKey.");
    if (rawTaskId && rawTaskId !== derived) {
      throw new Error("targetTaskId does not match targetTopicKey.");
    }
    return { topicKey: `task:${derived}`, taskId: derived, rootMessageId: rawRootMessageId };
  }
  if (rawTopicKey.startsWith("msg:")) {
    const derived = rawTopicKey.slice("msg:".length).trim();
    if (!derived) throw new Error("Invalid targetTopicKey.");
    if (rawTaskId) throw new Error("targetTaskId cannot be combined with a msg: targetTopicKey.");
    if (rawRootMessageId && rawRootMessageId !== derived) {
      throw new Error("targetRootMessageId does not match targetTopicKey.");
    }
    return { topicKey: `msg:${derived}`, rootMessageId: derived };
  }
  throw new Error('targetTopicKey must start with "task:" or "msg:".');
}

function parseAttributionRequest(input: TopicMessageAttributionInput): ParsedAttributionRequest {
  const sourceMessageIds = [
    ...new Set(input.sourceMessageIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (sourceMessageIds.length === 0) {
    throw new Error("At least one sourceMessageId is required.");
  }
  const rawTopicKey = input.targetTopicKey?.trim() || undefined;
  const rawTaskId = input.targetTaskId?.trim() || undefined;
  const rawRootMessageId = input.targetRootMessageId?.trim() || undefined;
  const hasExplicitTarget = Boolean(rawTopicKey || rawTaskId || rawRootMessageId);
  let target: { topicKey: string; taskId?: string; rootMessageId?: string };
  if (rawTopicKey) {
    target = parseExplicitTopicTarget(rawTopicKey, rawTaskId, rawRootMessageId);
  } else if (rawTaskId) {
    target = { topicKey: `task:${rawTaskId}`, taskId: rawTaskId, rootMessageId: rawRootMessageId };
  } else {
    const rootMessageId = rawRootMessageId ?? sourceMessageIds[0]!;
    target = { topicKey: `msg:${rootMessageId}`, rootMessageId };
  }
  return {
    scope: { workspaceId: input.workspaceId, mainAgentId: input.mainAgentId },
    sourceMessageIds,
    ...target,
    mode: input.mode ?? (hasExplicitTarget ? "attach" : "merge"),
    title: input.title?.trim() || undefined,
    rootPromptText: input.rootPromptText?.trim() || "",
  };
}

function detachAttributedMessagesFromOtherAnchors(
  anchors: TopicAnchorSummary[],
  scope: ThreadScope,
  targetTopicKey: string,
  attributedSet: ReadonlySet<string>,
  now: string,
): { anchors: TopicAnchorSummary[]; updatedOtherAnchors: TopicAnchorSummary[] } {
  if (attributedSet.size === 0) return { anchors, updatedOtherAnchors: [] };
  const updatedOtherAnchors: TopicAnchorSummary[] = [];
  const nextAnchors = anchors.map((anchor) => {
    if (
      !sameThreadScope(anchor, scope) ||
      anchor.topicKey === targetTopicKey ||
      !anchor.attributedMessages?.some((entry) => attributedSet.has(entry.sourceMessageId))
    ) {
      return anchor;
    }
    const remaining = anchor.attributedMessages.filter(
      (entry) => !attributedSet.has(entry.sourceMessageId),
    );
    const nextAnchor = { ...anchor, updatedAt: now, attributedMessages: remaining };
    updatedOtherAnchors.push(nextAnchor);
    return nextAnchor;
  });
  return { anchors: nextAnchors, updatedOtherAnchors };
}

function upsertAnchorAttributions(
  existing: readonly TopicMessageAttribution[] | undefined,
  attributedMessageIds: readonly string[],
  mode: TopicMessageAttributionMode,
  now: string,
): TopicMessageAttribution[] {
  const existingById = new Map((existing ?? []).map((entry) => [entry.sourceMessageId, entry]));
  const merged: TopicMessageAttribution[] = [...existingById.values()];
  for (const sourceMessageId of attributedMessageIds) {
    const prior = existingById.get(sourceMessageId);
    if (prior && prior.mode === mode) continue;
    const nextEntry: TopicMessageAttribution = { sourceMessageId, mode, attributedAt: now };
    if (prior) {
      const idx = merged.findIndex((entry) => entry.sourceMessageId === sourceMessageId);
      if (idx >= 0) merged[idx] = nextEntry;
    } else {
      merged.push(nextEntry);
    }
    existingById.set(sourceMessageId, nextEntry);
  }
  return merged;
}

function applyMessageAttributionsToFile(
  data: TopicFile,
  parsed: ParsedAttributionRequest,
  knownTasks: readonly TopicTaskBinding[],
): TopicMessageAttributionResult {
  const { scope, sourceMessageIds, mode, title, rootPromptText } = parsed;
  const inScope = data.anchors.filter((anchor) => sameThreadScope(anchor, scope));
  const promoted =
    !parsed.taskId && parsed.rootMessageId
      ? inScope.filter((anchor) => anchor.taskId && anchor.rootMessageId === parsed.rootMessageId)
      : [];
  const targetTopicKey = promoted.length === 1 ? promoted[0]!.topicKey : parsed.topicKey;
  const targetTaskId = promoted.length === 1 ? promoted[0]!.taskId : parsed.taskId;
  const targetRootMessageId =
    promoted.length === 1 ? promoted[0]!.rootMessageId : parsed.rootMessageId;

  const existingTarget = inScope.find((anchor) => anchor.topicKey === targetTopicKey);
  const effectiveRootMessageId = existingTarget?.rootMessageId ?? targetRootMessageId;
  const attributedMessageIds = sourceMessageIds.filter((id) => id !== effectiveRootMessageId);
  const now = new Date().toISOString();

  const detached = detachAttributedMessagesFromOtherAnchors(
    data.anchors,
    scope,
    targetTopicKey,
    new Set(attributedMessageIds),
    now,
  );
  data.anchors = detached.anchors;

  const mergedAttributions = upsertAnchorAttributions(
    existingTarget?.attributedMessages,
    attributedMessageIds,
    mode,
    now,
  );
  const { anchor, anchors, removedMessageKey } = mergeAnchor(data.anchors, {
    ...scope,
    topicKey: targetTopicKey,
    ...(targetTaskId ? { taskId: targetTaskId } : {}),
    ...(effectiveRootMessageId ? { rootMessageId: effectiveRootMessageId } : {}),
    rootPromptText: existingTarget?.rootPromptText || rootPromptText,
    ...(title ? { title } : {}),
    ...(mergedAttributions.length > 0 ? { attributedMessages: mergedAttributions } : {}),
  });
  if (removedMessageKey) {
    data.entries = migrateLegacyReplies(data, anchor, removedMessageKey, knownTasks);
  }
  data.anchors = anchors;
  movePreservedAttributedMessages(data.entries, anchor, attributedMessageIds);
  return {
    anchor,
    updatedAnchors: [...detached.updatedOtherAnchors, anchor],
    attributedMessageIds,
    mode,
  };
}

function movePreservedAttributedMessages(
  entries: StoredEntry[],
  anchor: TopicAnchorSummary,
  attributedMessageIds: readonly string[],
) {
  const movedIds = new Set(attributedMessageIds);
  for (const entry of entries) {
    if (
      !sameThreadScope(entry, anchor) ||
      !entry.sourceMessageId ||
      !movedIds.has(entry.sourceMessageId) ||
      entry.role !== "user_followup" ||
      entry.origin ||
      !entry.attributedFromTopicKey
    )
      continue;
    entry.topicKey = anchor.topicKey;
    entry.taskId = anchor.taskId;
    entry.rootMessageId = anchor.rootMessageId;
  }
}

async function readTopicFileImpl(file: string): Promise<TopicFile> {
  try {
    const data: unknown = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(data)) return { version: 2, anchors: [], entries: entriesSchema.parse(data) };
    return topicFileSchema.parse(data);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { version: 2, anchors: [], entries: [] };
    throw error;
  }
}

export class TopicThreadStore {
  private readonly directory: string;

  constructor(paseoHome: string) {
    this.directory = resolve(normalizePathForIdentity(resolve(paseoHome)), "topic-threads");
  }

  private run<T>(
    workspaceId: string,
    operation: (data: TopicFile, file: string) => Promise<T> | T,
  ): Promise<T> {
    if (
      !/^[a-z\d_-]{1,128}$/i.test(workspaceId) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(workspaceId)
    )
      throw new Error("Invalid workspace ID for a topic thread file");
    const file = resolve(this.directory, `${workspaceId}.json`);
    const result = (pendingByFile.get(file) ?? Promise.resolve()).then(async () => {
      return operation(await readTopicFile(file), file);
    });
    const cleanup = () => {
      if (pendingByFile.get(file) === pending) pendingByFile.delete(file);
    };
    const pending = result.then(cleanup, cleanup);
    pendingByFile.set(file, pending);
    return result;
  }

  async list(scope: ThreadScope, topicKey?: string): Promise<TopicThreadEntry[]> {
    return (await this.listWithAnchors(scope, topicKey)).entries;
  }

  listWithAnchors(
    scope: ThreadScope,
    topicKey?: string,
    wasAccepted?: (entry: TopicThreadEntry) => Promise<boolean>,
  ): Promise<TopicThreadSnapshot> {
    return this.run(scope.workspaceId, async (data, file) => {
      const matches = (item: TopicThreadEntry | TopicAnchorSummary) =>
        sameThreadScope(item, scope) && (topicKey === undefined || item.topicKey === topicKey);
      return {
        entries: await Promise.all(
          data.entries.filter(matches).map(async (stored) => {
            const entry = publicEntry(stored);
            if (
              stored.role === "user_followup" &&
              stored.retryOfEntryId &&
              stored.status === "queued" &&
              stored.handoffPending === false &&
              !activeEntries.has(`${file}:${stored.entryId}`) &&
              (await wasAccepted?.(entry).catch(() => undefined)) === false
            ) {
              // The client can recover this attempt by its entry ID after losing its request ID.
              entry.retryable = true;
            }
            return entry;
          }),
        ),
        anchors: data.anchors.filter(matches),
      };
    });
  }

  upsertAnchor(
    input: TopicAnchorInput,
    assertCurrent?: () => void,
    knownTasks: readonly TopicTaskBinding[] = [],
  ): Promise<TopicAnchorSummary> {
    return this.run(input.workspaceId, async (data, file) => {
      const { anchor, anchors, removedMessageKey } = mergeAnchor(data.anchors, input);
      if (removedMessageKey)
        data.entries = migrateLegacyReplies(data, anchor, removedMessageKey, knownTasks);
      data.anchors = anchors;
      assertCurrent?.();
      await writeJsonFileAtomic(file, data, undefined, assertCurrent);
      return anchor;
    });
  }

  recordMessageAttributions(
    input: TopicMessageAttributionInput,
    assertCurrent?: () => void,
    knownTasks: readonly TopicTaskBinding[] = [],
  ): Promise<TopicMessageAttributionResult> {
    const parsed = parseAttributionRequest(input);
    return this.run(input.workspaceId, async (data, file) => {
      const result = applyMessageAttributionsToFile(data, parsed, knownTasks);
      assertCurrent?.();
      await writeJsonFileAtomic(file, data, undefined, assertCurrent);
      return result;
    });
  }

  preserveAttributedMessages(scope: ThreadScope, rows: readonly AgentTimelineRow[]): Promise<void> {
    return this.run(scope.workspaceId, async (data, file) => {
      const anchors = data.anchors.filter(
        (anchor) => sameThreadScope(anchor, scope) && anchor.attributedMessages?.length,
      );
      if (!anchors.length) return;
      const saved = new Set(
        data.entries.flatMap((entry) =>
          sameThreadScope(entry, scope) && entry.role === "user_followup" && entry.sourceMessageId
            ? [entry.sourceMessageId]
            : [],
        ),
      );
      const { questions, questionRootsByAlias } = indexVisibleQuestions(rows, saved);
      let changed = false;
      for (const anchor of anchors) {
        for (const { sourceMessageId } of anchor.attributedMessages ?? []) {
          const root = questionRootsByAlias.get(sourceMessageId) ?? sourceMessageId;
          const prompt = questions.get(root);
          if (!prompt || saved.has(sourceMessageId) || saved.has(root)) continue;
          const entry = this.newEntry(
            data,
            {
              ...scope,
              topicKey: anchor.topicKey,
              taskId: anchor.taskId,
              rootMessageId: anchor.rootMessageId,
              role: "user_followup",
              routedAgentId: scope.mainAgentId,
              sourceMessageId,
              attributedFromTopicKey: `msg:${root}`,
              text: prompt.text,
              imageAttachments: prompt.imageAttachments,
            },
            "completed",
            prompt.timestamp,
          );
          data.entries.push(entry);
          saved.add(sourceMessageId);
          saved.add(root);
          changed = true;
        }
      }
      if (changed) await writeJsonFileAtomic(file, data);
    });
  }

  appendReportEntry(
    input: TopicReportInput,
    assertCurrent?: () => void,
    taskRedlineProof?: string,
  ): Promise<EntryWrite> {
    return this.appendCompleted(
      {
        ...input,
        routedAgentId: input.routedAgentId ?? input.authorAgentId,
        role: "agent_reply",
        origin: "subagent_report",
      },
      assertCurrent,
      false,
      taskRedlineProof,
    );
  }

  hasTaskRedlineProof(
    scope: ThreadScope & { taskId: string; sourceMessageId: string; authorAgentId: string },
    proof: string,
  ): Promise<boolean> {
    return this.run(scope.workspaceId, ({ entries }) =>
      entries.some(
        (entry) =>
          sameThreadScope(entry, scope) &&
          entry.topicKey === "task:" + scope.taskId &&
          entry.taskId === scope.taskId &&
          entry.sourceMessageId === scope.sourceMessageId &&
          entry.authorAgentId === scope.authorAgentId &&
          entry.origin === "subagent_report" &&
          entry.reportStatus === "blocked" &&
          entry.taskRedlineProof === proof,
      ),
    );
  }

  enrichReportEntry(
    original: TopicThreadEntry,
    reportSummary: NonNullable<TopicThreadEntry["reportSummary"]>,
    signal: AbortSignal,
  ): Promise<TopicThreadEntry | undefined> {
    return this.run(original.workspaceId, async (data, file) => {
      if (signal.aborted) return undefined;
      const entry = data.entries.find(
        (current) =>
          sameThreadScope(current, original) &&
          current.entryId === original.entryId &&
          current.origin === "subagent_report" &&
          current.text === original.text &&
          current.sourceMessageId === original.sourceMessageId,
      );
      if (!entry || entry.reportSummary) return undefined;
      entry.reportSummary = reportSummary;
      await writeJsonFileAtomic(file, data, undefined, () => signal.throwIfAborted());
      return publicEntry(entry);
    });
  }

  appendDecisionEntry(
    input: Followup,
    assertCurrent?: () => void,
    superseded = false,
  ): Promise<EntryWrite & { followupSuppressed?: boolean }> {
    return this.appendCompleted({ ...input, role: "system_note" }, assertCurrent, superseded);
  }

  private appendCompleted(
    input: CompletedEntryInput,
    assertCurrent?: () => void,
    superseded = false,
    taskRedlineProof?: string,
  ): Promise<EntryWrite & { followupSuppressed?: boolean }> {
    return this.run(input.workspaceId, async (data, file) => {
      checkTopicAddress(input);
      if (input.role === "system_note")
        requireDecisionClaim(data, input, input.sourceMessageId, true);
      const anchor = data.anchors.find(
        (item) => sameThreadScope(item, input) && item.topicKey === input.topicKey,
      );
      requireMatchingAnchor(anchor, input);
      const previous = data.entries.find(
        (entry) =>
          sameThreadScope(entry, input) &&
          entry.sourceMessageId === input.sourceMessageId &&
          (input.origin === "subagent_report"
            ? entry.origin === input.origin
            : entry.role !== "agent_reply"),
      );
      if (previous) {
        if (superseded && previous.role === "user_followup")
          return this.suppressSupersededFollowup({ previous, input, data, file, assertCurrent });
        if (
          previous.role !== input.role ||
          previous.origin !== input.origin ||
          previous.topicKey !== input.topicKey
        )
          throw new Error("This message ID is already used by another topic entry.");
        assertCurrent?.();
        if (taskRedlineProof && previous.taskRedlineProof !== taskRedlineProof)
          return this.upgradeTaskRedlineReport({
            previous,
            input,
            data,
            file,
            taskRedlineProof,
            assertCurrent,
          });
        return { entry: publicEntry(previous), changed: false };
      }
      const blockerCategory = completedReportCategory(input);
      const category = blockerCategory === undefined ? {} : { blockerCategory };
      const entry = this.newEntry(data, { ...input, ...category }, "completed");
      if (taskRedlineProof) data.entries.push({ ...entry, taskRedlineProof });
      else data.entries.push(entry);
      assertCurrent?.();
      await writeJsonFileAtomic(file, data, undefined, assertCurrent);
      return { entry, changed: true };
    });
  }

  private async upgradeTaskRedlineReport({
    previous,
    input,
    data,
    file,
    taskRedlineProof,
    assertCurrent,
  }: {
    previous: StoredEntry;
    input: CompletedEntryInput;
    data: TopicFile;
    file: string;
    taskRedlineProof: string;
    assertCurrent?: () => void;
  }): Promise<EntryWrite> {
    if (
      previous.taskRedlineProof ||
      previous.taskId !== input.taskId ||
      previous.authorAgentId !== input.authorAgentId ||
      previous.reportStatus !== "blocked" ||
      previous.text !== input.text
    )
      throw new Error("The stored topic report does not match this redline report.");
    previous.taskRedlineProof = taskRedlineProof;
    const blockerCategory = completedReportCategory(input);
    if (blockerCategory !== undefined) previous.blockerCategory = blockerCategory;
    await writeJsonFileAtomic(file, data, undefined, assertCurrent);
    return { entry: publicEntry(previous), changed: true };
  }

  private async suppressSupersededFollowup({
    previous,
    input,
    data,
    file,
    assertCurrent,
  }: {
    previous: StoredEntry;
    input: CompletedEntryInput;
    data: TopicFile;
    file: string;
    assertCurrent?: () => void;
  }): Promise<EntryWrite & { followupSuppressed?: boolean }> {
    requireMatchingFollowup(previous, input);
    if (
      previous.taskId !== input.taskId ||
      previous.rootMessageId !== input.rootMessageId ||
      previous.decision !== input.decision ||
      previous.durableItemRequestId !== input.durableItemRequestId
    )
      throw new Error("This follow-up belongs to a different topic decision.");
    const unchanged = {
      entry: publicEntry(previous),
      changed: false,
      followupSuppressed: previous.followupSuppressed,
    };
    if (previous.status === "completed" || activeEntries.has(`${file}:${previous.entryId}`))
      return unchanged;
    if (previous.status === "error" && !previous.retryable) return unchanged;
    // A durable handoff marker precedes provider submission. A legacy entry
    // without a marker cannot prove that it was never submitted.
    const followupSuppressed =
      previous.retryable === true ||
      (previous.status === "queued" && previous.handoffPending === false);
    Object.assign(previous, {
      followupSuppressed,
      status: "error",
      retryable: false,
      handoffPending: undefined,
      updatedAt: new Date().toISOString(),
    });
    assertCurrent?.();
    await writeJsonFileAtomic(file, data, undefined, assertCurrent);
    return { entry: publicEntry(previous), changed: true, followupSuppressed };
  }

  getDecision(
    scope: ThreadScope,
    clientMessageId: string,
  ): Promise<StoredTopicDecision | undefined> {
    return this.run(scope.workspaceId, ({ decisions }) =>
      decisions?.find(
        ({ input }) => sameThreadScope(input, scope) && input.clientMessageId === clientMessageId,
      ),
    );
  }

  reserveDecision(
    decision: NewTopicDecision,
    assertCurrent?: () => void,
  ): Promise<StoredTopicDecision> {
    const { input } = decision;
    return this.run(input.workspaceId, async (data, file) => {
      const decisions = (data.decisions ??= []);
      const existing = decisions.find(
        (record) =>
          sameThreadScope(record.input, input) &&
          record.input.clientMessageId === input.clientMessageId,
      );
      if (existing) return existing;
      const usedEntry = data.entries.find(
        (entry) =>
          sameThreadScope(entry, input) &&
          entry.role !== "agent_reply" &&
          entry.sourceMessageId === input.clientMessageId,
      );
      if (usedEntry) throw new Error("This message ID is already used by another topic entry.");
      const stored = storedDecisionSchema.parse({ ...decision, operationId: randomUUID() });
      decisions.push(stored);
      assertCurrent?.();
      await writeJsonFileAtomic(file, data, undefined, assertCurrent);
      return stored;
    });
  }

  saveDecisionProgress(
    record: StoredTopicDecision,
    progress: TopicDecisionProgress,
  ): Promise<StoredTopicDecision> {
    return this.run(record.input.workspaceId, async (data, file) => {
      const current = data.decisions?.find(({ operationId }) => operationId === record.operationId);
      if (!current) throw new Error("Topic decision is no longer recorded.");
      Object.assign(current, progress);
      await writeJsonFileAtomic(file, data);
      return current;
    });
  }

  private newEntry(
    { entries }: TopicFile,
    {
      blockerCategory,
      ...input
    }: Followup &
      Pick<
        TopicThreadEntry,
        "role" | "attributedFromTopicKey" | "imageAttachments" | "blockerCategory"
      >,
    status: "queued" | "completed",
    timestamp = new Date().toISOString(),
  ): TopicThreadEntry {
    return TopicThreadEntrySchema.parse({
      ...input,
      ...(blockerCategory === undefined ? {} : { blockerCategory }),
      entryId: randomUUID(),
      status,
      seq: (entries.at(-1)?.seq ?? 0) + 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  getDelivery(
    scope: ThreadScope & TopicTaskBinding & { topicKey: string },
    id: { entryId: string } | { sourceMessageId: string },
    retryTasks?: readonly TopicTaskBinding[],
  ) {
    return this.run(scope.workspaceId, (data) => {
      const matches = (entry: StoredEntry) =>
        entry.role === "user_followup" &&
        sameThreadScope(entry, scope) &&
        entry.topicKey === scope.topicKey &&
        ("entryId" in id
          ? entry.entryId === id.entryId
          : entry.sourceMessageId === id.sourceMessageId);
      const exact = data.entries.find(matches);
      if (!exact && !retryTasks) return;
      const entries = exact ? data.entries : entriesForRetry(data, scope, retryTasks);
      const found = exact ?? entries.find(matches);
      if (!found) return;
      const root = found.retryOfEntryId
        ? entries.find((entry) => entry.entryId === found.retryOfEntryId)
        : found;
      if (!root?.delivery) return;
      const decision = data.decisions?.find(
        ({ input }) =>
          sameThreadScope(input, scope) && input.clientMessageId === root.sourceMessageId,
      );
      return {
        entry: publicEntry(found),
        delivery: root.delivery,
        retryAttachments: found.retryAttachments,
        decision,
        promoted: !exact,
      };
    });
  }

  begin(
    followup: Followup,
    wasAccepted?: (entry: TopicThreadEntry) => Promise<boolean>,
    assertCurrent?: () => void,
    delivery?: TopicDelivery,
    retryOfEntryId?: string,
    retryTasks?: readonly TopicTaskBinding[],
    retryAttachments?: TopicDelivery["attachments"],
  ): Promise<{
    entry: TopicThreadEntry;
    changed: boolean;
    release?: () => void;
    sourceUpdate?: TopicThreadEntry;
    retryAttachments?: TopicDelivery["attachments"];
  }> {
    return this.run(followup.workspaceId, async (data, file) => {
      const retry = retryOfEntryId
        ? findRetrySource(data, followup, retryOfEntryId, retryTasks)
        : undefined;
      const { entries } = data;
      const selected = retry?.selected;
      const source = retry?.source;
      requireDecisionClaim(data, followup, source?.sourceMessageId);
      if (retryTasks) recordRetryTask(source, delivery?.taskCreatedAt);
      if (selected?.retryOfEntryId) {
        return this.recoverFollowup(
          data,
          file,
          entries.indexOf(selected),
          followup,
          wasAccepted,
          assertCurrent,
          selected.retryOfEntryId,
          retryAttachments,
        );
      }
      const index = entries.findIndex(
        (entry) =>
          entry.role !== "agent_reply" &&
          sameThreadScope(entry, followup) &&
          entry.sourceMessageId === followup.sourceMessageId,
      );
      const previous = entries[index];
      const now = new Date().toISOString();
      if (previous) {
        return this.recoverFollowup(
          data,
          file,
          index,
          followup,
          wasAccepted,
          assertCurrent,
          retryOfEntryId,
          retryAttachments,
        );
      }
      const entry = this.newEntry(data, { ...followup, role: "user_followup" }, "queued");
      if (source && source.retryable !== true)
        throw new Error("The original delivery cannot be retried safely.");
      entries.push({
        ...entry,
        handoffPending: false,
        delivery: source ? undefined : delivery,
        retryOfEntryId,
        retryAttachments: source && retryAttachments,
      });
      if (source) {
        source.retryable = false;
        source.updatedAt = now;
      }
      assertCurrent?.();
      await writeJsonFileAtomic(file, data, undefined, assertCurrent);
      return {
        entry,
        changed: true,
        release: this.claim(file, entry),
        sourceUpdate: source && publicEntry(source),
        retryAttachments: source && retryAttachments,
      };
    });
  }

  private async recoverFollowup(
    data: TopicFile,
    file: string,
    index: number,
    followup: Followup,
    wasAccepted: ((entry: TopicThreadEntry) => Promise<boolean>) | undefined,
    assertCurrent: (() => void) | undefined,
    retryOfEntryId: string | undefined,
    retryAttachments: TopicDelivery["attachments"],
  ) {
    const previous = data.entries[index];
    const now = new Date().toISOString();
    requireMatchingFollowup(previous, followup);
    if (previous.retryOfEntryId !== retryOfEntryId)
      throw new Error("This message ID is already used by another topic operation.");
    const key = `${file}:${previous.entryId}`;
    if (previous.status === "completed" || previous.status === "error" || activeEntries.has(key))
      return { entry: publicEntry(previous), changed: false };

    const possibleHandoff = couldHaveHandedOff(previous);
    const receipt = possibleHandoff ? undefined : await wasAccepted?.(publicEntry(previous));
    if (previous.retryOfEntryId && !possibleHandoff && receipt === undefined)
      throw new Error("The original delivery cannot be retried safely.");
    const handedOff = possibleHandoff || receipt === true;
    const entry = publicEntry({
      ...previous,
      ...(handedOff
        ? { status: "error" }
        : { status: "queued", routedAgentId: followup.routedAgentId }),
      updatedAt: now,
    });
    const savedRetryAttachments =
      previous.retryAttachments ?? (!handedOff && retryOfEntryId ? retryAttachments : undefined);
    data.entries[index] = {
      ...previous,
      ...entry,
      handoffPending: handedOff ? undefined : false,
      retryAttachments: savedRetryAttachments,
    };
    assertCurrent?.();
    await writeJsonFileAtomic(file, data, undefined, assertCurrent);
    return {
      entry,
      changed: true,
      release: handedOff ? undefined : this.claim(file, entry),
      retryAttachments: savedRetryAttachments,
    };
  }

  private claim(file: string, entry: TopicThreadEntry): () => void {
    const key = `${file}:${entry.entryId}`;
    activeEntries.add(key);
    return () => void activeEntries.delete(key);
  }

  reroute(workspaceId: string, entryId: string, routedAgentId: string): Promise<TopicThreadEntry> {
    return this.changeQueued(workspaceId, entryId, (entry) => {
      if (entry.handoffPending) throw new Error("Cannot reroute a submitted topic follow-up.");
      return { ...entry, routedAgentId, updatedAt: new Date().toISOString() };
    });
  }

  async setHandoffPending(workspaceId: string, entryId: string, pending: boolean): Promise<void> {
    await this.changeQueued(workspaceId, entryId, (entry) => ({
      ...entry,
      handoffPending: pending,
    }));
  }

  setImageAttachments(
    workspaceId: string,
    entryId: string,
    imageAttachments: NonNullable<TopicThreadEntry["imageAttachments"]>,
  ): Promise<TopicThreadEntry> {
    return this.changeQueued(workspaceId, entryId, (entry) => ({
      ...entry,
      imageAttachments,
      updatedAt: new Date().toISOString(),
    }));
  }

  private changeQueued(
    workspaceId: string,
    entryId: string,
    change: (entry: StoredEntry) => StoredEntry,
  ): Promise<TopicThreadEntry> {
    return this.run(workspaceId, async (data, file) => {
      const { entries } = data;
      const index = entries.findIndex(
        (entry) => entry.entryId === entryId && entry.role === "user_followup",
      );
      const entry = entries[index];
      if (entry?.status !== "queued") throw new Error("The topic follow-up is no longer queued.");
      const updated = change(entry);
      entries[index] = updated;
      await writeJsonFileAtomic(file, data);
      return publicEntry(updated);
    });
  }

  update(
    workspaceId: string,
    entryId: string,
    status: "running" | "completed" | "error",
    reply?: TopicAgentReply,
    suppressFollowup = false,
  ): Promise<TopicThreadEntry[]> {
    return this.run(workspaceId, async (data, file) => {
      const { entries } = data;
      const index = entries.findIndex(
        (entry) => entry.entryId === entryId && entry.role === "user_followup",
      );
      const user = entries[index];
      if (!user || user.status === status || user.status === "completed" || user.status === "error")
        return [];
      const now = new Date().toISOString();
      const updated = {
        ...user,
        status,
        updatedAt: now,
        handoffPending: status === "running" ? user.handoffPending : undefined,
      };
      entries[index] = updated;
      const source =
        user.retryOfEntryId && entries.find((entry) => entry.entryId === user.retryOfEntryId);
      const retryable =
        status === "error" &&
        user.status === "queued" &&
        user.handoffPending === false &&
        !!(source ? source.delivery : user.delivery);
      const changes: TopicThreadEntry[] = [];
      if (retryable) {
        if (suppressFollowup) {
          entries[index].followupSuppressed = true;
          entries[index].retryable = false;
        } else {
          const retrySource = source || entries[index];
          retrySource.retryable = true;
          retrySource.updatedAt = now;
          if (source) changes.push(publicEntry(source));
        }
      }
      changes.unshift(publicEntry(entries[index]));
      if (reply) {
        const entry = TopicThreadEntrySchema.parse({
          workspaceId: user.workspaceId,
          mainAgentId: user.mainAgentId,
          topicKey: user.topicKey,
          taskId: user.taskId,
          rootMessageId: user.rootMessageId,
          routedAgentId: user.routedAgentId,
          origin: user.origin,
          ...reply,
          sourceMessageId: reply.sourceMessageId || `topic-reply:${user.entryId}`,
          entryId: randomUUID(),
          role: "agent_reply",
          authorAgentId: user.routedAgentId,
          status: "completed",
          seq: (entries.at(-1)?.seq ?? 0) + 1,
          createdAt: now,
          updatedAt: now,
        });
        entries.push(entry);
        changes.push(entry);
      }
      await writeJsonFileAtomic(file, data);
      return changes;
    });
  }
}

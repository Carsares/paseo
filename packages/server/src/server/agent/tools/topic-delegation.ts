import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TopicAnchorSummary, TopicDelegationSummary } from "@getpaseo/protocol/messages";
import { TopicControlTurnSchema } from "@getpaseo/protocol/topic-control";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../atomic-file.js";
import { sameTurn } from "../../topic-control/store.js";

export const topicReportDeliveryIntentSchema = z.enum(["wake_parent", "silent"]);

export const topicDelegationScopeSchema = z.object({
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  rootMessageId: z.string().min(1),
  rootPromptText: z.string(),
  taskId: z.string().min(1).optional(),
  explicitlyAssigned: z.literal(true).optional(),
  reportRequired: z.boolean().optional(),
  deliveryIntent: topicReportDeliveryIntentSchema.optional(),
  replacesDelegationMessageId: z.string().min(1).max(512).optional(),
  mainTurn: TopicControlTurnSchema.optional(),
  pendingMainTurnPromotion: z
    .object({ taskId: z.string().min(1), turn: TopicControlTurnSchema })
    .optional(),
});
export type TopicDelegationScope = z.infer<typeof topicDelegationScopeSchema>;

const recordSchema = topicDelegationScopeSchema.extend({
  messageId: z.string().min(1),
  agentId: z.string().min(1),
  serverId: z.string().min(1),
  title: z.string().optional(),
  turnId: z.string().optional(),
  priorTurnIds: z.array(z.string()).optional(),
  runToken: z.string().optional(),
  sessionGeneration: z.string().optional(),
  priorRuns: z
    .array(
      z.object({
        token: z.string().optional(),
        turnId: z.string().optional(),
        sessionGeneration: z.string().optional(),
        followup: z.literal(true).optional(),
      }),
    )
    .optional(),
  recoveryPending: z.literal(true).optional(),
  reportRuns: z.array(z.object({ reportId: z.string(), token: z.string() })).optional(),
  recoverable: z.boolean().optional(),
  runOwner: z.string().optional(),
  reportIds: z.array(z.string()).optional(),
  providerReportIds: z.array(z.string()).optional(),
  promotedMainTurn: z.literal(true).optional(),
  status: z.enum(["queued", "starting", "running", "ended", "completed", "interrupted", "error"]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
type Record = z.infer<typeof recordSchema>;
type Scope = Pick<Record, "workspaceId" | "mainAgentId">;
type Recipient = Pick<Record, "workspaceId" | "agentId" | "serverId">;
type Dispatch = Recipient & Pick<Record, "messageId">;
type Turn = Recipient & { turnId: string };
type ReportScope = Recipient & Pick<Scope, "mainAgentId">;
type ReportDispatch = ReportScope & Pick<Dispatch, "messageId"> & Pick<Turn, "turnId">;
type ReportDispatchResolution = { hasDispatch: boolean; hasAmbiguousSource: boolean } & (
  | { delegation: Record; identity: ParentReportDispatch; turnId: string }
  | { delegation?: undefined; identity?: undefined; turnId?: undefined }
);
export const parentReportDispatchSchema = z.object({
  messageId: z.string().min(1).max(512),
  runToken: z.string().min(1).max(512),
});
export type ParentReportDispatch = z.infer<typeof parentReportDispatchSchema>;
export const topicDelegationTurnSchema = recordSchema
  .pick({
    workspaceId: true,
    agentId: true,
    serverId: true,
    messageId: true,
    turnId: true,
  })
  .required();
export type TopicDelegationTurn = z.infer<typeof topicDelegationTurnSchema>;
type NewDispatch = TopicDelegationScope &
  Omit<Dispatch, "workspaceId"> &
  Pick<Record, "title" | "recoverable">;
type TerminalStatus = "ended" | "interrupted" | "error";

function sameRecipient(entry: Record, recipient: Recipient) {
  return (
    entry.workspaceId === recipient.workspaceId &&
    entry.agentId === recipient.agentId &&
    entry.serverId === recipient.serverId
  );
}

function sameDispatch(entry: Record, dispatch: Dispatch) {
  return sameRecipient(entry, dispatch) && entry.messageId === dispatch.messageId;
}

function sameReportTurn(entry: Record, turnId: string) {
  return (
    entry.turnId === turnId ||
    entry.runToken === turnId ||
    entry.priorRuns?.some((run) => run.token === turnId) === true ||
    entry.priorTurnIds?.includes(turnId) === true
  );
}

function reportRunToken(entry: Record, turnId: string) {
  if (entry.runToken === turnId || entry.priorRuns?.some((run) => run.token === turnId))
    return turnId;
  // Provider IDs may be reused on recovery. Only a stable token can identify
  // the report's run in that case.
  const matching = entry.priorRuns?.filter((run) => run.turnId === turnId) ?? [];
  if (entry.turnId === turnId && !entry.recoveryPending)
    return matching.length ? undefined : entry.runToken;
  return matching.length === 1 ? matching[0]?.token : undefined;
}

function reportRun(entry: Record, token: string) {
  const prior = entry.priorRuns?.find((run) => run.token === token);
  if (prior) return prior;
  if (entry.runToken === token && !entry.recoveryPending) return entry;
}

export function resolveReportEvidenceTurn(entry: Record, reportId: string, queuedTurnId: string) {
  const reserved = entry.reportRuns?.find(({ reportId: id }) => id === reportId);
  if (!reserved) {
    // Older queues can carry the provider ID without a receipt reservation.
    if (
      entry.runToken === queuedTurnId ||
      entry.priorRuns?.some(({ token }) => token === queuedTurnId)
    )
      return;
    return { turnId: queuedTurnId };
  }
  const run = reportRun(entry, reserved.token);
  if (!run?.turnId || (queuedTurnId !== reserved.token && queuedTurnId !== run.turnId)) return;
  const { turnId, sessionGeneration } = run;
  if (!sessionGeneration) {
    // A provider may reuse its turn ID after a restart, even for the same dispatch.
    const otherRuns = [entry, ...(entry.priorRuns ?? [])].filter((candidate) => candidate !== run);
    if (otherRuns.some((other) => other.turnId === turnId)) return;
  }
  return { turnId, sessionGeneration };
}

function topicKey(entry: TopicDelegationScope) {
  return entry.taskId ? `task:${entry.taskId}` : `msg:${entry.rootMessageId}`;
}

/** Records admitted delegations independently of conversation loading and provider transcripts. */
export class TopicDelegationStore {
  private readonly runOwner = randomUUID();
  private readonly directory: string;
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(scope: Scope) => void>();

  constructor(paseoHome: string) {
    this.directory = join(paseoHome, "topic-delegations");
  }

  subscribe(listener: (scope: Scope) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async read(file: string): Promise<Record[]> {
    try {
      return z.array(recordSchema).parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private run<T>(
    workspaceId: string,
    operation: (records: Record[], file: string) => Promise<T> | T,
  ): Promise<T> {
    const file = join(
      this.directory,
      `${createHash("sha256").update(workspaceId).digest("hex")}.json`,
    );
    const previous = this.pending.get(file) ?? Promise.resolve();
    const next = previous.then(async () => operation(await this.read(file), file));
    const settled = next.catch(() => undefined);
    this.pending.set(file, settled);
    void settled.then(() => {
      if (this.pending.get(file) === settled) this.pending.delete(file);
      return undefined;
    });
    return next;
  }

  private async write(records: Record[], file: string, changed: Record) {
    await mkdir(this.directory, { recursive: true });
    await writeJsonFileAtomic(file, records);
    for (const listener of this.listeners) {
      listener({ workspaceId: changed.workspaceId, mainAgentId: changed.mainAgentId });
    }
  }

  admit(dispatch: NewDispatch, restoring = false): Promise<void> {
    return this.run(dispatch.workspaceId, (records, file) => {
      const existing = records.find((entry) => sameDispatch(entry, dispatch));
      if (existing) {
        if (
          existing.mainAgentId !== dispatch.mainAgentId ||
          existing.rootMessageId !== dispatch.rootMessageId ||
          (existing.taskId !== undefined &&
            dispatch.taskId !== undefined &&
            existing.taskId !== dispatch.taskId)
        )
          throw new Error("A delegation message cannot be reused for another topic.");
        if (restoring && existing.status === "starting") {
          existing.status = "queued";
          existing.updatedAt = new Date().toISOString();
          return this.write(records, file, existing);
        }
        return;
      }
      if (dispatch.replacesDelegationMessageId) {
        const sameTopic = (entry: Record) =>
          entry.mainAgentId === dispatch.mainAgentId &&
          entry.rootMessageId === dispatch.rootMessageId &&
          entry.taskId === dispatch.taskId;
        const originals = records.filter(
          (entry) =>
            sameTopic(entry) &&
            entry.messageId === dispatch.replacesDelegationMessageId &&
            entry.reportRequired === true,
        );
        const replacementExists = records.some(
          (entry) =>
            sameTopic(entry) &&
            entry.replacesDelegationMessageId === dispatch.replacesDelegationMessageId &&
            (entry.status !== "error" || entry.turnId !== undefined),
        );
        if (dispatch.reportRequired !== true || originals.length !== 1 || replacementExists)
          throw new Error("Choose exactly one unreplaced required delegation in this topic.");
      }
      const now = new Date().toISOString();
      const entry: Record = {
        ...dispatch,
        runOwner: this.runOwner,
        status: "queued",
        createdAt: now,
        updatedAt: now,
      };
      records.push(entry);
      return this.write(records, file, entry);
    });
  }

  private update(
    workspaceId: string,
    select: (entry: Record) => boolean,
    change: (entry: Record, records: Record[]) => void,
  ): Promise<void> {
    return this.run(workspaceId, (records, file) => {
      const matching = records.filter(select);
      if (matching.length !== 1) return;
      const entry = matching[0]!;
      change(entry, records);
      entry.updatedAt = new Date(
        Math.max(Date.now(), Date.parse(entry.updatedAt) + 1),
      ).toISOString();
      return this.write(records, file, entry);
    });
  }

  submitting(dispatch: Dispatch) {
    return this.update(
      dispatch.workspaceId,
      (entry) => sameDispatch(entry, dispatch) && entry.status === "queued",
      (entry) => {
        entry.status = "starting";
        entry.runOwner = this.runOwner;
      },
    );
  }

  returnToQueue(dispatch: Dispatch) {
    return this.update(
      dispatch.workspaceId,
      (entry) => sameDispatch(entry, dispatch) && entry.status === "starting",
      (entry) => {
        entry.status = "queued";
        entry.runToken = undefined;
      },
    );
  }

  associateRun(dispatch: Dispatch, runToken: string) {
    let associated = false;
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) && (entry.status === "starting" || entry.status === "queued"),
      (entry) => {
        entry.runToken = runToken;
        associated = true;
      },
    ).then(() => associated);
  }

  readDispatch(dispatch: Dispatch): Promise<TopicDelegationScope | undefined> {
    return this.run(dispatch.workspaceId, (records) => {
      const found = records.find((entry) => sameDispatch(entry, dispatch));
      if (!found) return undefined;
      return {
        workspaceId: found.workspaceId,
        mainAgentId: found.mainAgentId,
        rootMessageId: found.rootMessageId,
        rootPromptText: found.rootPromptText,
        ...(found.taskId ? { taskId: found.taskId } : {}),
      };
    });
  }

  private matchesRecovery(entry: Record, original: TopicDelegationTurn) {
    return (
      sameDispatch(entry, original) &&
      entry.turnId === original.turnId &&
      entry.runOwner !== this.runOwner &&
      (entry.status === "running" || entry.status === "interrupted" || entry.status === "completed")
    );
  }

  associateRecoveryRun(original: TopicDelegationTurn, runToken: string) {
    let associated = false;
    return this.update(
      original.workspaceId,
      (entry) => this.matchesRecovery(entry, original),
      (entry) => {
        // A provider may report before acknowledging the continuation. Keep the
        // old accepted turn until the replacement actually starts.
        (entry.priorRuns ??= []).push({
          token: entry.runToken,
          turnId: entry.recoveryPending ? undefined : entry.turnId,
          sessionGeneration: entry.sessionGeneration,
        });
        delete entry.sessionGeneration;
        entry.runToken = runToken;
        entry.recoveryPending = true;
        associated = true;
      },
    ).then(() => associated);
  }

  confirmRecoveryRun(original: TopicDelegationTurn, runToken: string, turnId: string) {
    return this.update(
      original.workspaceId,
      (entry) => this.matchesRecovery(entry, original) && entry.runToken === runToken,
      (entry) => {
        if (entry.turnId && entry.turnId !== turnId) (entry.priorTurnIds ??= []).push(entry.turnId);
        entry.turnId = turnId;
        delete entry.recoveryPending;
        entry.runOwner = this.runOwner;
        if (entry.status !== "completed") entry.status = "running";
      },
    );
  }

  start(dispatch: TopicDelegationTurn): Promise<void> {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        !entry.turnId &&
        (entry.status === "queued" || entry.status === "starting" || entry.status === "completed"),
      (entry) => {
        entry.turnId = dispatch.turnId;
        entry.runOwner = this.runOwner;
        if (entry.status !== "completed") entry.status = "running";
      },
    );
  }

  reject(dispatch: Dispatch): Promise<void> {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) && (entry.status === "queued" || entry.status === "starting"),
      (entry) => {
        entry.status = "error";
      },
    );
  }

  finish(turn: TopicDelegationTurn, status: TerminalStatus): Promise<void> {
    return this.update(
      turn.workspaceId,
      (entry) =>
        sameDispatch(entry, turn) &&
        entry.turnId === turn.turnId &&
        entry.runOwner === this.runOwner &&
        entry.status === "running",
      (entry) => {
        entry.status = status;
      },
    );
  }

  bindControlFollowup(
    dispatch: TopicDelegationTurn & Pick<Scope, "mainAgentId"> & { rootMessageId: string },
    runToken?: string,
  ) {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        entry.mainAgentId === dispatch.mainAgentId &&
        entry.rootMessageId === dispatch.rootMessageId,
      (entry) => {
        const run = runToken && entry.priorRuns?.find(({ token }) => token === runToken);
        if (run && !run.turnId) run.turnId = dispatch.turnId;
        if (entry.turnId !== dispatch.turnId && !entry.priorTurnIds?.includes(dispatch.turnId))
          (entry.priorTurnIds ??= []).push(dispatch.turnId);
      },
    );
  }

  associateControlFollowup(
    dispatch: Dispatch & Pick<Scope, "mainAgentId"> & { rootMessageId: string },
    runToken: string,
  ) {
    let associated = false;
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        entry.mainAgentId === dispatch.mainAgentId &&
        entry.rootMessageId === dispatch.rootMessageId &&
        !!entry.turnId,
      (entry) => {
        (entry.priorRuns ??= []).push({ token: runToken, followup: true });
        associated = true;
      },
    ).then(() => associated);
  }

  bindReportEvidenceTurn(scope: ReportDispatch, runToken: string, sessionGeneration: string) {
    return this.update(
      scope.workspaceId,
      (entry) => {
        if (!sameDispatch(entry, scope) || entry.mainAgentId !== scope.mainAgentId) return false;
        const run = reportRun(entry, runToken);
        return run?.turnId === scope.turnId && !run.sessionGeneration;
      },
      (entry) => {
        reportRun(entry, runToken)!.sessionGeneration = sessionGeneration;
      },
    );
  }

  async forReport(
    turn: Turn & Pick<Scope, "mainAgentId"> & { messageId?: string; reportId?: string },
  ): Promise<Record | undefined> {
    return this.run(turn.workspaceId, (records) => {
      const matches = records.filter(
        (entry) =>
          sameRecipient(entry, turn) &&
          sameReportTurn(entry, turn.turnId) &&
          (!turn.messageId || entry.messageId === turn.messageId) &&
          entry.mainAgentId === turn.mainAgentId,
      );
      const { reportId } = turn;
      if (reportId) {
        const recorded = matches.filter(
          (entry) =>
            entry.reportIds?.includes(reportId) ||
            entry.reportRuns?.some((run) => run.reportId === reportId),
        );
        if (recorded.length === 1) return recorded[0];
      }
      return matches.length === 1 ? matches[0] : undefined;
    });
  }

  resolveReportDispatch(
    scope: ReportScope,
    receipt: ParentReportDispatch | undefined,
    active: ParentReportDispatch | undefined,
  ) {
    return this.run<ReportDispatchResolution>(scope.workspaceId, (records) => {
      const entries = records.filter(
        (entry) =>
          sameRecipient(entry, scope) &&
          entry.mainAgentId === scope.mainAgentId &&
          (entry.turnId || entry.runToken || entry.priorRuns?.length),
      );
      const history = {
        hasDispatch: entries.length > 0,
        hasAmbiguousSource:
          entries.length > 1 || entries.some((entry) => !!entry.priorRuns?.length),
      };
      // A request without a receipt can arrive after a different run starts.
      if (!receipt && history.hasAmbiguousSource) return history;
      const identity = receipt ?? active;
      if (!identity) return history;
      const entry = entries.find((candidate) => candidate.messageId === identity.messageId);
      if (!entry) return history;
      const prior = entry.priorRuns?.find((run) => run.token === identity.runToken);
      if (!prior && identity.runToken !== entry.runToken) return history;
      const currentTurnId = entry.recoveryPending ? undefined : entry.turnId;
      const turnId = prior ? prior.turnId : currentTurnId;
      return {
        ...history,
        delegation: entry,
        identity,
        turnId: turnId ?? identity.runToken,
      };
    });
  }

  bindTask(dispatch: Dispatch & Pick<Record, "mainAgentId" | "rootMessageId">, taskId: string) {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        entry.mainAgentId === dispatch.mainAgentId &&
        entry.rootMessageId === dispatch.rootMessageId &&
        !entry.taskId,
      (entry, records) => {
        entry.taskId = taskId;
        const pending = entry.pendingMainTurnPromotion;
        delete entry.pendingMainTurnPromotion;
        if (pending?.taskId !== taskId) return;
        // The first confirmed task owns this initially unscoped Main Control turn.
        if (
          records.some(
            (other) =>
              other.promotedMainTurn &&
              other.mainAgentId === entry.mainAgentId &&
              other.rootMessageId === entry.rootMessageId &&
              other.taskId !== taskId &&
              other.mainTurn &&
              sameTurn(other.mainTurn, pending.turn),
          )
        )
          return;
        entry.mainTurn = pending.turn;
        entry.promotedMainTurn = true;
      },
    );
  }

  reserveReportRun(dispatch: ReportDispatch, reportId: string, token: string) {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        entry.mainAgentId === dispatch.mainAgentId &&
        sameReportTurn(entry, token) &&
        !entry.reportRuns?.some((run) => run.reportId === reportId),
      (entry) => {
        (entry.reportRuns ??= []).push({ reportId, token });
      },
    );
  }

  recordReport(
    dispatch: ReportDispatch & { reportRunToken?: string },
    reportId: string,
    status: "completed" | "blocked",
  ) {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        entry.mainAgentId === dispatch.mainAgentId &&
        sameReportTurn(entry, dispatch.reportRunToken ?? dispatch.turnId) &&
        !entry.reportIds?.includes(reportId),
      (entry) => {
        (entry.reportIds ??= []).push(reportId);
        const reserved = entry.reportRuns?.find((run) => run.reportId === reportId);
        const token =
          reserved?.token ?? dispatch.reportRunToken ?? reportRunToken(entry, dispatch.turnId);
        if (token && !reserved) (entry.reportRuns ??= []).push({ reportId, token });
        const isFollowup = entry.priorRuns?.some((run) => run.token === token && run.followup);
        if (status === "completed" && (!token || token === entry.runToken || isFollowup))
          entry.status = "completed";
      },
    );
  }

  markProviderReport(
    dispatch: Dispatch & Pick<Scope, "mainAgentId"> & Pick<Turn, "turnId">,
    reportId: string,
  ) {
    return this.update(
      dispatch.workspaceId,
      (entry) =>
        sameDispatch(entry, dispatch) &&
        entry.mainAgentId === dispatch.mainAgentId &&
        sameReportTurn(entry, dispatch.turnId) &&
        !entry.providerReportIds?.includes(reportId),
      (entry) => {
        (entry.providerReportIds ??= []).push(reportId);
      },
    );
  }

  private projectStatus(entry: Record): TopicDelegationSummary["status"] {
    if (
      (entry.status === "running" ||
        entry.status === "starting" ||
        (entry.status === "queued" && entry.recoverable === false)) &&
      entry.runOwner !== this.runOwner
    )
      return "interrupted";
    return entry.status === "starting" ? "queued" : entry.status;
  }

  hasOtherTopicParticipant(reporting: Scope & Recipient & Pick<Record, "rootMessageId">) {
    return this.run(reporting.workspaceId, (records) =>
      records.some(
        (entry) =>
          entry.mainAgentId === reporting.mainAgentId &&
          entry.rootMessageId === reporting.rootMessageId &&
          !sameRecipient(entry, reporting),
      ),
    );
  }

  reportRequirements(scope: Scope) {
    return this.run(scope.workspaceId, (records) =>
      records
        .filter(
          (entry) =>
            entry.mainAgentId === scope.mainAgentId &&
            entry.reportRequired === true &&
            (!entry.replacesDelegationMessageId || entry.status !== "error" || entry.turnId),
        )
        .map(
          ({
            rootMessageId,
            taskId,
            messageId,
            serverId,
            agentId,
            replacesDelegationMessageId,
          }) => ({
            rootMessageId,
            taskId,
            messageId,
            serverId,
            agentId,
            replacesDelegationMessageId,
          }),
        ),
    );
  }

  specialistDeliveryOrigins(scope: Scope) {
    return this.run(scope.workspaceId, (records) =>
      records.flatMap(
        ({
          mainAgentId,
          mainTurn,
          turnId,
          rootMessageId,
          taskId,
          messageId,
          agentId,
          serverId,
          promotedMainTurn,
        }) =>
          mainAgentId === scope.mainAgentId && mainTurn && turnId
            ? [
                {
                  mainTurn,
                  turnId,
                  rootMessageId,
                  taskId,
                  messageId,
                  agentId,
                  serverId,
                  promotedMainTurn,
                },
              ]
            : [],
      ),
    );
  }

  anchors(scope: Scope): Promise<TopicAnchorSummary[]> {
    return this.run(scope.workspaceId, (records) => {
      const anchors = new Map<string, TopicAnchorSummary>();
      for (const entry of records) {
        if (entry.mainAgentId !== scope.mainAgentId) continue;
        const key = topicKey(entry);
        const record: TopicDelegationSummary = {
          messageId: entry.messageId,
          agentId: entry.agentId,
          serverId: entry.serverId,
          title: entry.title,
          turnId: entry.turnId,
          reportIds: entry.reportIds,
          taskId: entry.taskId,
          updatedAt: entry.updatedAt,
          status: this.projectStatus(entry),
        };
        const binding = JSON.stringify([key, entry.rootMessageId]);
        const anchor = anchors.get(binding);
        if (anchor) {
          anchor.delegations!.push(record);
          if (entry.updatedAt > anchor.updatedAt) anchor.updatedAt = entry.updatedAt;
        } else {
          anchors.set(binding, {
            ...scope,
            topicKey: key,
            taskId: entry.taskId,
            rootMessageId: entry.rootMessageId,
            rootPromptText: entry.rootPromptText,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
            delegations: [record],
          });
        }
      }
      return [...anchors.values()];
    });
  }
}

/** Apply the same message-anchor promotion used by the topic thread store. */
export function mergeTopicDelegationAnchors(
  anchors: readonly TopicAnchorSummary[],
  delegations: readonly TopicAnchorSummary[],
) {
  const result = new Map(anchors.map((anchor) => [anchor.topicKey, anchor]));
  const taskTracks = new Map<string, Set<string>>();
  for (const { taskId, rootMessageId, topicKey: trackKey } of [...anchors, ...delegations]) {
    if (!taskId || !rootMessageId) continue;
    const matches = taskTracks.get(rootMessageId) ?? new Set<string>();
    matches.add(trackKey);
    taskTracks.set(rootMessageId, matches);
  }
  for (const incoming of delegations) {
    const matches =
      !incoming.taskId && incoming.rootMessageId
        ? taskTracks.get(incoming.rootMessageId)
        : undefined;
    const promotedKey = matches?.size === 1 ? matches.values().next().value : undefined;
    const key = promotedKey ?? incoming.topicKey;
    const existing = result.get(key);
    if (!existing) {
      const promoted =
        promotedKey &&
        delegations.find(
          (anchor) =>
            anchor.topicKey === promotedKey && anchor.rootMessageId === incoming.rootMessageId,
        );
      if (promoted)
        result.set(key, {
          ...promoted,
          rootPromptText: incoming.rootPromptText,
          delegations: incoming.delegations,
        });
      else result.set(key, incoming);
      continue;
    }
    result.set(key, {
      ...existing,
      rootMessageId: existing.rootMessageId ?? incoming.rootMessageId,
      rootPromptText: existing.rootPromptText.trim()
        ? existing.rootPromptText
        : incoming.rootPromptText,
      delegations: [...(existing.delegations ?? []), ...(incoming.delegations ?? [])],
      createdAt: existing.createdAt < incoming.createdAt ? existing.createdAt : incoming.createdAt,
      updatedAt: existing.updatedAt > incoming.updatedAt ? existing.updatedAt : incoming.updatedAt,
    });
  }
  return [...result.values()];
}

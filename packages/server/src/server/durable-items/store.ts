import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "pino";
import { z } from "zod";
import {
  WorkspaceDurableItemDecideRequestSchema,
  WorkspaceDurableItemListRequestSchema,
  WorkspaceDurableItemSchema,
  type WorkspaceDurableItem,
} from "@getpaseo/protocol/messages";
import { writeJsonFileAtomic } from "../atomic-file.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import type { WorkspaceTask, WorkspaceTaskLedgerStore } from "../agent/task-ledger/index.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import {
  captureDurableItemEvidence,
  DurableItemEvidenceError,
  type DurableEvidenceTarget,
} from "./evidence.js";

const ItemKeySchema = z.object({ workspaceId: z.string().min(1), requestId: z.string().min(1) });
const CreateInputSchema = ItemKeySchema.extend({
  sourceAgentId: z.string().min(1),
  sourceTurnId: z.string().min(1),
  kind: z.enum(["authorization", "decision", "acceptance"]),
  title: z.string().trim().min(1),
  summary: z.string().optional(),
  taskId: z.string().min(1).optional(),
  topicKey: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
});
const ListInputSchema = WorkspaceDurableItemListRequestSchema.omit({ type: true, requestId: true });
const DecideInputSchema = WorkspaceDurableItemDecideRequestSchema.omit({
  type: true,
  requestId: true,
}).extend({
  principalId: z.string().min(1),
  topicDecisionOperationId: z.string().min(1).optional(),
});
const StoreFileSchema = z.object({
  version: z.literal(1),
  serverId: z.string().min(1),
  items: z.array(
    z.object({
      item: WorkspaceDurableItemSchema,
      decidedByPrincipalId: z.string().min(1).optional(),
      topicDecisionOperationId: z.string().min(1).optional(),
      replacesRequestId: z.string().min(1).optional(),
      dismissedInBulk: z.boolean().optional(),
    }),
  ),
});

type StoreFile = z.infer<typeof StoreFileSchema>;
type StoredItem = StoreFile["items"][number];
type ItemKey = z.infer<typeof ItemKeySchema>;

export const TOPIC_REPORT_DECISION_PREFIX = "autopilot-parent-report:";

interface StoreOptions {
  filePath: string;
  serverId: string;
  getWorkspace(id: string): Promise<PersistedWorkspaceRecord | null>;
  getSourceAgent(id: string): Promise<StoredAgentRecord | null>;
  proveHistoricalBlocker?(item: WorkspaceDurableItem): Promise<boolean>;
  logger?: Pick<Logger, "warn">;
  taskLedger?: Pick<WorkspaceTaskLedgerStore, "readCommitted">;
  now?: () => number;
}

type CreateInput = z.input<typeof CreateInputSchema> & {
  serverId: string;
  evidence: readonly DurableEvidenceTarget[];
  /** Set only by a trusted producer with explicit evidence of the same decision target. */
  replacesRequestId?: string;
};
type CaptureAcceptance = (
  source: z.output<typeof CreateInputSchema>,
  create: (disposition?: "superseded") => Promise<WorkspaceDurableItem>,
) => Promise<WorkspaceDurableItem>;
interface AcceptanceHandling {
  capture: CaptureAcceptance;
  reconcile: (workspaceId: string) => Promise<void>;
}
type ListInput = z.input<typeof ListInputSchema> & { serverId: string };
type DecideInput = z.input<typeof DecideInputSchema> & { serverId: string };
type DurableItemChangeListener = (item: WorkspaceDurableItem) => void;

export class DurableItemConflictError extends Error {
  constructor(readonly item: WorkspaceDurableItem) {
    super("This item has changed. Refresh it before deciding.");
    this.name = "DurableItemConflictError";
  }
}

export class DurableItemDismissError extends Error {
  constructor(
    readonly code: "not_found" | "ineligible",
    message: string,
  ) {
    super(message);
  }
}

type ExpiredItem = Extract<WorkspaceDurableItem, { status: "expired" }>;
type ResolutionReason = NonNullable<ExpiredItem["resolutionReason"]>;

function boundTaskId(item: WorkspaceDurableItem): string | undefined {
  return item.taskId ?? (item.topicKey?.startsWith("task:") ? item.topicKey.slice(5) : undefined);
}

function terminalTaskReason(
  item: WorkspaceDurableItem,
  tasks: readonly WorkspaceTask[],
): ResolutionReason | undefined {
  if (item.status !== "pending" || item.kind === "authorization") return;
  const taskId = boundTaskId(item);
  if (!taskId) return;
  const task = tasks.find((candidate) => candidate.taskId === taskId);
  if (
    !task ||
    (item.rootMessageId !== undefined && item.rootMessageId !== task.rootMessageId) ||
    (item.topicKey !== undefined &&
      item.topicKey !== `task:${taskId}` &&
      (!task.rootMessageId || item.topicKey !== `msg:${task.rootMessageId}`))
  )
    return;
  if (task.status === "completed") return "task_completed";
  if (task.status === "canceled") return "task_canceled";
  if (task.status === "deferred") return "task_deferred";
}

// Store instances in the daemon share the same serial write lane for this file.
const writeTails = new Map<string, Promise<unknown>>();
const listenersByFile = new Map<string, Set<DurableItemChangeListener>>();
const acceptanceHandlingByFile = new Map<string, AcceptanceHandling>();

function publishChange(filePath: string, item: WorkspaceDurableItem): void {
  const listeners = Array.from(listenersByFile.get(filePath) ?? []);
  for (const listener of listeners) {
    try {
      listener(structuredClone(item));
    } catch {
      // An observer failure must not turn a committed change into a failed mutation.
      process.emitWarning("Durable item change listener failed");
    }
  }
}

function findItem(data: StoreFile, key: ItemKey) {
  return data.items.find(
    ({ item }) => item.workspaceId === key.workspaceId && item.requestId === key.requestId,
  );
}

function normalizeDecisionNote(note: string | undefined): string | undefined {
  return note?.trim() || undefined;
}

function isTopicDecisionReplay(
  entry: StoredItem,
  decision: z.output<typeof DecideInputSchema>,
): boolean {
  const { item } = entry;
  return (
    decision.topicDecisionOperationId !== undefined &&
    decision.topicDecisionOperationId === entry.topicDecisionOperationId &&
    decision.principalId === entry.decidedByPrincipalId &&
    item.status === "decided" &&
    item.revision === decision.expectedRevision + 1 &&
    item.decision === decision.decision &&
    normalizeDecisionNote(item.note) === normalizeDecisionNote(decision.note)
  );
}

function isAvailable(
  workspace: PersistedWorkspaceRecord | null,
): workspace is PersistedWorkspaceRecord {
  return workspace !== null && !workspace.archivedAt && !workspace.background;
}

function allowsTopicExpiry(workspace: PersistedWorkspaceRecord): boolean {
  return !!workspace.topic && !workspace.untrustedSource;
}

/** Local per-daemon storage. Callers authorize routed requests before entering this store. */
export class DurableItemStore {
  private readonly filePath: string;

  constructor(private readonly options: StoreOptions) {
    this.filePath = resolve(options.filePath);
  }

  subscribe(listener: DurableItemChangeListener): () => void {
    const filePath = this.filePath;
    const listeners = listenersByFile.get(filePath) ?? new Set<DurableItemChangeListener>();
    const registration: DurableItemChangeListener = (item) => listener(item);
    listeners.add(registration);
    listenersByFile.set(filePath, listeners);
    return () => {
      if (listeners.delete(registration) && !listeners.size) listenersByFile.delete(filePath);
    };
  }

  registerAcceptanceHandling(handling: AcceptanceHandling): () => void {
    const filePath = this.filePath;
    acceptanceHandlingByFile.set(filePath, handling);
    return () => {
      if (acceptanceHandlingByFile.get(filePath) === handling)
        acceptanceHandlingByFile.delete(filePath);
    };
  }

  async create(input: CreateInput, validateSource?: () => void): Promise<WorkspaceDurableItem> {
    this.assertLocalHost(input.serverId);
    const itemInput = CreateInputSchema.parse(input);
    const targets = structuredClone(input.evidence);
    const create = (disposition?: "superseded") =>
      this.write(async (data) => {
        const workspace = await this.requireWorkspace(itemInput.workspaceId);
        const source = await this.options.getSourceAgent(itemInput.sourceAgentId);
        if (
          !source ||
          source.workspaceId !== workspace.workspaceId ||
          source.archivedAt ||
          source.internal
        ) {
          throw new Error("Durable item source is unavailable in this workspace.");
        }
        const existing = findItem(data, itemInput);
        if (existing) throw new DurableItemConflictError(existing.item);
        const replacesRequestId = input.replacesRequestId;
        this.assertReplacementTarget(data, itemInput, replacesRequestId);
        const evidence: WorkspaceDurableItem["evidence"] = [];
        for (const target of targets) {
          evidence.push(await captureDurableItemEvidence(workspace.cwd, target));
        }
        const pending = WorkspaceDurableItemSchema.parse({
          ...itemInput,
          evidence,
          revision: 0,
          status: "pending",
          createdAt: this.timestamp(),
        });
        const reason =
          (await this.readTerminalReason(pending)) ??
          (allowsTopicExpiry(workspace) ? disposition : undefined);
        validateSource?.();
        const item = reason ? this.expired(pending, reason) : pending;
        data.items.push({ item, replacesRequestId });
        return item;
      });
    const capture = acceptanceHandlingByFile.get(this.filePath)?.capture;
    return itemInput.kind === "acceptance" && capture ? capture(itemInput, create) : create();
  }

  async list(
    input: ListInput,
  ): Promise<{ items: WorkspaceDurableItem[]; nextCursor: string | null }> {
    this.assertLocalHost(input.serverId);
    const { workspaceId, statusFilter, cursor, limit = 50 } = ListInputSchema.parse(input);
    await this.reconcileTaskClosures(workspaceId);
    await this.reconcileAcceptanceReplacements(workspaceId);
    const data = await this.read();
    let start = 0;
    if (cursor !== undefined) {
      const key = ItemKeySchema.parse(
        JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
      );
      if (workspaceId && key.workspaceId !== workspaceId)
        throw new Error("Invalid durable item cursor.");
      const previous = findItem(data, key);
      if (!previous) throw new Error("Invalid durable item cursor.");
      start = data.items.indexOf(previous) + 1;
    }

    const pageSize = Math.min(limit, 100);
    const items: WorkspaceDurableItem[] = [];
    const workspaces = new Map<string, PersistedWorkspaceRecord | null>();
    for (const { item } of data.items.slice(start)) {
      if (
        (workspaceId && item.workspaceId !== workspaceId) ||
        (statusFilter && item.status !== statusFilter)
      ) {
        continue;
      }
      let workspace = workspaces.get(item.workspaceId);
      if (workspace === undefined) {
        workspace = await this.options.getWorkspace(item.workspaceId);
        workspaces.set(item.workspaceId, workspace);
      }
      if (!isAvailable(workspace)) continue;
      if (items.length === pageSize) {
        const key = ItemKeySchema.parse(items[items.length - 1]);
        return { items, nextCursor: Buffer.from(JSON.stringify(key)).toString("base64url") };
      }
      items.push(await this.projectBulkDismissEligibility(item, workspace));
    }
    return { items, nextCursor: null };
  }

  async projectBulkDismissEligibility(
    item: WorkspaceDurableItem,
    workspace?: PersistedWorkspaceRecord,
  ): Promise<WorkspaceDurableItem> {
    return (await this.isBulkDismissEligible(item, workspace))
      ? { ...item, bulkDismissEligible: true }
      : item;
  }

  private isHistoricalBlockerCandidate(item: WorkspaceDurableItem): boolean {
    return (
      item.status === "pending" &&
      item.kind === "decision" &&
      item.taskId === undefined &&
      !!item.rootMessageId &&
      item.topicKey === `msg:${item.rootMessageId}` &&
      item.requestId.startsWith(TOPIC_REPORT_DECISION_PREFIX)
    );
  }

  private async isBulkDismissEligible(
    item: WorkspaceDurableItem,
    workspace?: PersistedWorkspaceRecord,
  ): Promise<boolean> {
    if (!this.isHistoricalBlockerCandidate(item)) return false;
    try {
      const current = workspace ?? (await this.options.getWorkspace(item.workspaceId));
      if (
        !isAvailable(current) ||
        current.workspaceId !== item.workspaceId ||
        current.untrustedSource
      )
        return false;
      return (await this.options.proveHistoricalBlocker?.(item)) === true;
    } catch (error) {
      // Parser and filesystem errors can include receipt content or local paths.
      let reason = "verification_failed";
      if (error instanceof SyntaxError) reason = "invalid_json";
      else if (error instanceof z.ZodError) reason = "invalid_schema";
      else if (error instanceof Error && "errno" in error) reason = "read_failed";
      this.options.logger?.warn(
        { workspaceId: item.workspaceId, durableItemRequestId: item.requestId, reason },
        "Could not verify historical parent report",
      );
      return false;
    }
  }

  async reconcileAcceptanceReplacements(workspaceId?: string): Promise<void> {
    const handling = acceptanceHandlingByFile.get(this.filePath);
    if (!handling) return;
    // Never take the durable write lane before calling into topic control.
    const data = await this.read();
    const candidates = new Set<string>();
    for (const { item } of data.items) {
      if (
        item.kind === "acceptance" &&
        item.status === "pending" &&
        (workspaceId === undefined || item.workspaceId === workspaceId)
      )
        candidates.add(item.workspaceId);
    }
    for (const id of candidates) await handling.reconcile(id);
  }

  /** The caller holds its topic snapshot. Evaluate only a synchronous predicate in this lane. */
  async expireSupersededAcceptances(
    workspaceId: string,
    isSuperseded: (item: WorkspaceDurableItem) => boolean,
  ): Promise<void> {
    await this.withWriteLane(async () => {
      const workspace = await this.options.getWorkspace(workspaceId);
      if (
        !isAvailable(workspace) ||
        workspace.workspaceId !== workspaceId ||
        !allowsTopicExpiry(workspace)
      )
        return;
      const data = await this.read();
      const changed: WorkspaceDurableItem[] = [];
      for (const entry of data.items) {
        const { item } = entry;
        if (
          item.workspaceId !== workspaceId ||
          item.kind !== "acceptance" ||
          item.status !== "pending" ||
          !isSuperseded(item)
        )
          continue;
        entry.item = this.expired(item, "superseded");
        changed.push(entry.item);
      }
      if (!changed.length) return;
      await writeJsonFileAtomic(this.filePath, data);
      for (const item of changed) publishChange(this.filePath, item);
    });
  }

  async listPendingWorkspaceItems(input: {
    serverId: string;
    workspaceId: string;
  }): Promise<WorkspaceDurableItem[]> {
    this.assertLocalHost(input.serverId);
    const [workspace, data] = await Promise.all([
      this.options.getWorkspace(input.workspaceId),
      this.read(),
    ]);
    if (!isAvailable(workspace)) return [];
    return data.items
      .map(({ item }) => item)
      .filter((item) => item.workspaceId === input.workspaceId && item.status === "pending");
  }

  // The caller holds the task ledger lane first. The reader must not re-enter either lane.
  withPendingWorkspaceItems<T>(
    input: { serverId: string; workspaceId: string },
    use: (items: readonly WorkspaceDurableItem[]) => Promise<T>,
  ): Promise<T> {
    return this.withWriteLane(async () => use(await this.listPendingWorkspaceItems(input)));
  }

  async get(input: ItemKey & { serverId: string }): Promise<WorkspaceDurableItem | null> {
    return (await this.readWorkspaceItem(input))?.item ?? null;
  }

  private async readWorkspaceItem(input: ItemKey & { serverId: string }) {
    this.assertLocalHost(input.serverId);
    const workspace = await this.options.getWorkspace(input.workspaceId);
    if (!isAvailable(workspace)) return null;
    return findItem(await this.read(), input) ?? null;
  }

  async readUntaskedRedlineDecision(
    input: ItemKey & {
      serverId: string;
      sourceAgentId: string;
      sourceTurnId?: string;
      topicKey?: string;
      rootMessageId?: string;
    },
  ): Promise<"missing" | "mismatch" | "recorded"> {
    const entry = await this.readWorkspaceItem(input);
    if (!entry) return "missing";
    const { item } = entry;
    if (
      entry.dismissedInBulk ||
      item.kind !== "decision" ||
      item.sourceAgentId !== input.sourceAgentId ||
      item.sourceTurnId !== input.sourceTurnId ||
      item.topicKey !== input.topicKey ||
      item.rootMessageId !== input.rootMessageId ||
      item.taskId !== undefined ||
      (item.status === "expired" && item.resolutionReason !== "dismissed")
    )
      return "mismatch";
    // Historical human dismissals predate the private bulk marker.
    return "recorded";
  }

  async getCommittedTopicDecision(input: DecideInput): Promise<WorkspaceDurableItem | undefined> {
    this.assertLocalHost(input.serverId);
    const decision = DecideInputSchema.parse(input);
    await this.requireWorkspace(decision.workspaceId);
    const entry = findItem(await this.read(), {
      workspaceId: decision.workspaceId,
      requestId: decision.durableItemRequestId,
    });
    // The item and its operation ID are committed in the same atomic file write.
    if (entry && entry.item.kind !== "authorization" && isTopicDecisionReplay(entry, decision))
      return entry.item;
  }

  async decide(
    input: DecideInput,
    assertCurrent?: () => void,
    options?: { deferNotification?: boolean },
  ): Promise<WorkspaceDurableItem> {
    this.assertLocalHost(input.serverId);
    const decision = DecideInputSchema.parse(input);
    const result = await this.write(
      async (data, skipPersist, notifyAfterCommit) => {
        const workspace = await this.requireWorkspace(decision.workspaceId);
        const entry = findItem(data, {
          workspaceId: decision.workspaceId,
          requestId: decision.durableItemRequestId,
        });
        if (!entry) throw new Error("Durable item does not exist in this workspace.");
        const { item } = entry;
        if (decision.topicDecisionOperationId && item.kind === "authorization")
          throw new Error("System authorizations cannot be decided through a topic.");
        assertCurrent?.();
        if (isTopicDecisionReplay(entry, decision)) {
          skipPersist();
          return item;
        }
        if (item.status !== "pending" || item.revision !== decision.expectedRevision) {
          throw new DurableItemConflictError(item);
        }
        const reason = await this.readTerminalReason(item);
        if (reason) {
          entry.item = this.expired(item, reason);
          if (options?.deferNotification) notifyAfterCommit(entry.item);
          return entry.item;
        }
        if (decision.decision === "approve") {
          if (item.kind === "acceptance" && item.evidence.length === 0)
            throw new DurableItemEvidenceError();
          for (const expected of item.evidence) {
            const current = await captureDurableItemEvidence(workspace.cwd, expected);
            if (!isDeepStrictEqual(expected, current)) throw new DurableItemEvidenceError();
          }
          const latest = await this.requireWorkspace(item.workspaceId);
          if (latest.cwd !== workspace.cwd) throw new DurableItemEvidenceError();
        }
        assertCurrent?.();
        entry.item = {
          ...item,
          status: "decided",
          decision: decision.decision,
          note: decision.note,
          decidedAt: this.timestamp(),
          revision: item.revision + 1,
        };
        entry.decidedByPrincipalId = decision.principalId;
        entry.topicDecisionOperationId = decision.topicDecisionOperationId;
        const superseded = this.expireReplacedItem(data, entry);
        if (superseded) notifyAfterCommit(superseded);
        return entry.item;
      },
      !options?.deferNotification,
      assertCurrent,
    );
    if (result.status === "expired") throw new DurableItemConflictError(result);
    return result;
  }

  async dismiss(
    input: ItemKey & { serverId: string; expectedRevision: number; bulk?: boolean },
    assertCurrent?: () => void,
  ): Promise<WorkspaceDurableItem> {
    this.assertLocalHost(input.serverId);
    assertCurrent?.();
    const key = ItemKeySchema.parse(input);
    const result = await this.write(
      async (data) => {
        const workspace = await this.options.getWorkspace(key.workspaceId);
        assertCurrent?.();
        if (!isAvailable(workspace) || workspace.workspaceId !== key.workspaceId)
          throw new DurableItemDismissError("not_found", "Workspace is unavailable.");
        const entry = findItem(data, key);
        if (!entry)
          throw new DurableItemDismissError(
            "not_found",
            "Durable item does not exist in this workspace.",
          );
        const { item } = entry;
        if (item.kind === "authorization")
          throw new DurableItemDismissError(
            "ineligible",
            "Authorization items cannot be dismissed.",
          );
        if (item.revision !== input.expectedRevision || item.status !== "pending")
          throw new DurableItemConflictError(item);
        if (input.bulk) {
          const eligible = await this.isBulkDismissEligible(item, workspace);
          assertCurrent?.();
          if (!eligible)
            throw new DurableItemDismissError(
              "ineligible",
              "This item cannot be dismissed in bulk.",
            );
        }
        const reason = await this.readTerminalReason(item);
        entry.item = this.expired(item, reason ?? "dismissed");
        if (input.bulk && !reason) entry.dismissedInBulk = true;
        return entry.item;
      },
      true,
      assertCurrent,
    );
    if (result.status === "expired" && result.resolutionReason !== "dismissed")
      throw new DurableItemConflictError(result);
    return result;
  }

  /** Task writes pass their committed snapshot. Read-side recovery needs no ledger lane. */
  async reconcileTaskClosures(workspaceId?: string, committed?: readonly WorkspaceTask[]) {
    const { taskLedger } = this.options;
    if (!taskLedger && !committed) return;
    await this.withWriteLane(async () => {
      const data = await this.read();
      const tasksByWorkspace = new Map<string, readonly WorkspaceTask[]>();
      const changed: WorkspaceDurableItem[] = [];
      for (const entry of data.items) {
        const { item } = entry;
        if (
          item.status !== "pending" ||
          item.kind === "authorization" ||
          !boundTaskId(item) ||
          (workspaceId !== undefined && item.workspaceId !== workspaceId)
        )
          continue;
        let tasks = tasksByWorkspace.get(item.workspaceId);
        if (!tasks) {
          const workspace = await this.options.getWorkspace(item.workspaceId);
          tasks = [];
          if (isAvailable(workspace) && workspace.workspaceId === item.workspaceId) {
            tasks =
              (item.workspaceId === workspaceId ? committed : undefined) ??
              (await taskLedger?.readCommitted(item.workspaceId)) ??
              [];
          }
          tasksByWorkspace.set(item.workspaceId, tasks);
        }
        const reason = terminalTaskReason(item, tasks);
        if (!reason) continue;
        entry.item = this.expired(item, reason);
        changed.push(entry.item);
      }
      if (!changed.length) return;
      await writeJsonFileAtomic(this.filePath, data);
      for (const item of changed) publishChange(this.filePath, item);
    });
  }

  /** A daemon producer can invalidate a pending item when its originating action expires. */
  async expire(
    input: ItemKey & { serverId: string; expectedRevision: number },
  ): Promise<WorkspaceDurableItem> {
    this.assertLocalHost(input.serverId);
    const key = ItemKeySchema.parse(input);
    const expectedRevision = input.expectedRevision;
    return this.write(async (data) => {
      const entry = findItem(data, key);
      if (!entry) throw new Error("Durable item does not exist in this workspace.");
      const { item } = entry;
      if (item.status !== "pending" || item.revision !== expectedRevision)
        throw new DurableItemConflictError(item);
      entry.item = this.expired(item);
      return entry.item;
    });
  }

  private async readTerminalReason(
    item: WorkspaceDurableItem,
  ): Promise<ResolutionReason | undefined> {
    if (item.kind === "authorization" || !boundTaskId(item) || !this.options.taskLedger) return;
    return terminalTaskReason(item, await this.options.taskLedger.readCommitted(item.workspaceId));
  }

  private expired(item: WorkspaceDurableItem, resolutionReason?: ResolutionReason): ExpiredItem {
    return {
      ...item,
      status: "expired",
      expiredAt: this.timestamp(),
      revision: item.revision + 1,
      ...(resolutionReason ? { resolutionReason } : {}),
    };
  }

  private assertReplacementTarget(
    data: StoreFile,
    input: z.output<typeof CreateInputSchema>,
    replacesRequestId: string | undefined,
  ): void {
    if (replacesRequestId === undefined) return;
    const previous = findItem(data, { ...input, requestId: replacesRequestId })?.item;
    if (
      !previous ||
      previous.kind === "authorization" ||
      previous.kind !== input.kind ||
      previous.status !== "pending" ||
      previous.sourceAgentId !== input.sourceAgentId ||
      previous.taskId !== input.taskId ||
      previous.topicKey !== input.topicKey ||
      previous.rootMessageId !== input.rootMessageId
    )
      throw new Error("Replacement must identify a pending item for the same target.");
  }

  private expireReplacedItem(data: StoreFile, entry: StoredItem): ExpiredItem | undefined {
    if (!entry.replacesRequestId) return;
    const previous = findItem(data, {
      workspaceId: entry.item.workspaceId,
      requestId: entry.replacesRequestId,
    });
    if (previous?.item.status !== "pending") return;
    const expired = this.expired(previous.item, "superseded");
    previous.item = expired;
    return expired;
  }

  private assertLocalHost(serverId: string): void {
    if (!serverId || serverId !== this.options.serverId) throw new DurableItemEvidenceError();
  }

  private timestamp(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }

  private async requireWorkspace(id: string): Promise<PersistedWorkspaceRecord> {
    const workspace = await this.options.getWorkspace(id);
    if (!isAvailable(workspace) || workspace.workspaceId !== id) {
      throw new Error("Workspace is unavailable.");
    }
    return workspace;
  }

  private async read(): Promise<StoreFile> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      return { version: 1, serverId: this.options.serverId, items: [] };
    }
    const data = StoreFileSchema.parse(JSON.parse(raw));
    this.assertLocalHost(data.serverId);
    // Eligibility is projected from current proof, never trusted from the stored item.
    for (const { item } of data.items) delete item.bulkDismissEligible;
    return data;
  }

  private write(
    update: (
      data: StoreFile,
      skipPersist: () => void,
      notifyAfterCommit: (item: WorkspaceDurableItem) => void,
    ) => Promise<WorkspaceDurableItem>,
    notify = true,
    assertCurrent?: () => void,
  ): Promise<WorkspaceDurableItem> {
    return this.withWriteLane(async () => {
      const data = await this.read();
      let changed = true;
      const notifications: WorkspaceDurableItem[] = [];
      const value = await update(
        data,
        () => {
          changed = false;
        },
        (item) => notifications.push(item),
      );
      if (changed) {
        await writeJsonFileAtomic(this.filePath, data, undefined, assertCurrent);
        if (notify) publishChange(this.filePath, value);
        for (const item of notifications) publishChange(this.filePath, item);
      }
      return value;
    });
  }

  private withWriteLane<T>(operation: () => Promise<T>): Promise<T> {
    const prior = writeTails.get(this.filePath) ?? Promise.resolve();
    const result = prior.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    writeTails.set(this.filePath, tail);
    void tail.then(() => {
      if (writeTails.get(this.filePath) === tail) writeTails.delete(this.filePath);
      return undefined;
    });
    return result;
  }
}

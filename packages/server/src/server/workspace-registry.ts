import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { WorkspaceTopicSchema, type WorkspaceTopic } from "@getpaseo/protocol/messages";
import { promises as fs } from "node:fs";

import type { Logger } from "pino";
import { z } from "zod";

import { writeJsonFileAtomic } from "./atomic-file.js";
import { areEquivalentPaths } from "../utils/path.js";
import {
  generateProjectId,
  type PersistedProjectKind,
  type PersistedWorkspaceKind,
} from "./workspace-registry-model.js";
import type { UntrustedWorkspaceSource } from "./workspace-automation-gate.js";

const UntrustedWorkspaceSourceSchema = z.object({
  kind: z.literal("change_request"),
  forge: z.string(),
  number: z.number().int().positive(),
  headRepository: z.string(),
});

// Main Control membership belongs to the agent's workspace-role label.
const PersistedWorkspaceTopicSchema = WorkspaceTopicSchema.omit({ mainAgentId: true });

type WorkspaceTopicDetails = z.infer<typeof PersistedWorkspaceTopicSchema>;
export type WorkspaceTopicInput = Partial<Pick<WorkspaceTopic, "summary" | "hideFromModel">>;

const PersistedProjectRecordSchema = z.object({
  projectId: z.string(),
  rootPath: z.string(),
  kind: z.enum(["git", "non_git"]),
  displayName: z.string(),
  // COMPAT(projectKey): added in v0.2.4 on 2026-07-28; remove optional after 2027-01-28.
  projectKey: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  // User-set override layered over the derived displayName. Reconciliation
  // never touches this. Null means "use the derived name". Added for #987.
  customName: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  // Identifies the project's stored custom icon; null means automatic.
  customIconRevision: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
});

const PersistedWorkspaceRecordFieldsSchema = z.object({
  purpose: z.literal("project-main").optional(),
  parentWorkspaceId: z.string().optional(),
  workspaceId: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  kind: z.enum(["local_checkout", "worktree", "directory"]),
  displayName: z.string(),
  // User-set title layered over the derived displayName. In Model B the title is
  // the workspace identity; branch/directory are backing metadata. Reconciliation
  // never touches this. Null means "use the derived displayName".
  title: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  // A user may explicitly clear a title. Preserve that choice across automatic naming.
  titleSource: z.literal("user").optional(),
  // The worktree's git branch. Decoupled from displayName/title by construction:
  // displayName holds the human name (title), branch holds the git branch. Only
  // worktree workspaces carry a branch; directory/local_checkout leave it null.
  branch: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  head: z.string().optional(),
  // Exact checkout/worktree root backing cwd. This differs from cwd when the
  // selected project is a subdirectory inside a repository. Persist it so
  // archive and recovery do not need the directory to still exist in order to
  // recover placement.
  worktreeRoot: z.string().nullable().default(null),
  // Current base preserved across worktree deletion and restore. New branch-off
  // workspaces store the resolved ref (e.g. refs/remotes/upstream/main); legacy and
  // PR checkout records may contain a bare branch name. Null means no recorded base.
  baseBranch: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  isPaseoOwnedWorktree: z.boolean().default(false),
  mainRepoRoot: z.string().nullable().default(null),
  worktreeManagerPluginId: z.string().min(1).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  // COMPAT(autoArchivedChangeRequestUrl): added in v0.2.6, remove optional parsing after 2027-01-31.
  // Records the merged change request whose automatic archive was consumed.
  autoArchivedChangeRequestUrl: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  pinnedAt: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  snoozedUntil: z.iso.datetime().optional(),
  parkedAt: z.iso.datetime().optional(),
  deferralRevision: z.string().optional(),
  deferralStartedAt: z.iso.datetime().optional(),
  labels: z.array(z.string()).optional(),
  // Plugin-owned data. Paseo stores it and never reads a key.
  metadata: z.record(z.string(), z.custom<JsonValue>()).default({}),
  topic: PersistedWorkspaceTopicSchema.optional(),
  untrustedSource: UntrustedWorkspaceSourceSchema.optional(),
  // Public discovery visibility. Contents retain their ordinary lifecycle.
  background: z.boolean().optional().default(false),
});

const PersistedWorkspaceRecordSchema = PersistedWorkspaceRecordFieldsSchema.refine(
  (record) => !(record.snoozedUntil && record.parkedAt),
  { message: "A workspace cannot be both snoozed and parked" },
);

export type PersistedProjectRecord = z.infer<typeof PersistedProjectRecordSchema>;
export type PersistedWorkspaceRecord = z.infer<typeof PersistedWorkspaceRecordSchema>;

export interface WorkspaceMutation {
  kind: "upsert" | "archive" | "remove";
  workspaceId: string;
  workspace: PersistedWorkspaceRecord | null;
  expectsInitialAgent?: boolean;
}

export interface WorkspaceMutationContext {
  expectsInitialAgent?: boolean;
}

export interface WorkspaceArchiveContext {
  autoArchivedChangeRequestUrl?: string;
  head?: string;
}

export interface ProjectMutation {
  kind: "upsert" | "archive" | "remove";
  projectId: string;
  project: PersistedProjectRecord | null;
}

export interface ProjectRegistry {
  initialize(): Promise<void>;
  existsOnDisk(): Promise<boolean>;
  list(): Promise<PersistedProjectRecord[]>;
  get(projectId: string): Promise<PersistedProjectRecord | null>;
  getOrCreateActiveByRoot(input: {
    rootPath: string;
    kind: PersistedProjectKind;
    displayName: string;
    projectKey?: string;
    timestamp: string;
  }): Promise<PersistedProjectRecord>;
  upsert(record: PersistedProjectRecord): Promise<void>;
  update(
    projectId: string,
    updater: (record: PersistedProjectRecord) => PersistedProjectRecord,
  ): Promise<PersistedProjectRecord | null>;
  archive(projectId: string, archivedAt: string): Promise<void>;
  remove(projectId: string): Promise<void>;
  /** Central lifecycle seam for daemon-global project observers. */
  subscribeToMutations?(listener: (mutation: ProjectMutation) => void | Promise<void>): () => void;
}

export interface WorkspaceRegistry {
  initialize(): Promise<void>;
  existsOnDisk(): Promise<boolean>;
  listAll(): Promise<PersistedWorkspaceRecord[]>;
  listActive(): Promise<PersistedWorkspaceRecord[]>;
  listVisibleProjectPeers?(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord[]>;
  get(workspaceId: string): Promise<PersistedWorkspaceRecord | null>;
  /** Inspect the current committed record after the registry has been loaded. */
  getCommitted?(workspaceId: string): PersistedWorkspaceRecord | null;
  update(
    workspaceId: string,
    updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord | null>;
  upsert(record: PersistedWorkspaceRecord, context?: WorkspaceMutationContext): Promise<void>;
  archive(
    workspaceId: string,
    archivedAt: string,
    context?: WorkspaceArchiveContext,
  ): Promise<boolean>;
  remove(workspaceId: string): Promise<void>;
  /** Central lifecycle seam for daemon-global workspace observers. */
  subscribeToMutations?(
    listener: (mutation: WorkspaceMutation) => void | Promise<void>,
  ): () => void;
}

type WorkspaceArchiveRegistry = Pick<WorkspaceRegistry, "get" | "getCommitted">;

const workspaceArchives = new WeakMap<
  WorkspaceArchiveRegistry,
  Map<string, { sources: Set<object | symbol>; permit?: object }>
>();
const workspaceArchiveStartListeners = new WeakMap<
  WorkspaceArchiveRegistry,
  Set<(workspaceId: string) => void>
>();

export function subscribeToWorkspaceArchiveStarts(
  registry: WorkspaceArchiveRegistry,
  listener: (workspaceId: string) => void,
): () => void {
  const listeners = workspaceArchiveStartListeners.get(registry) ?? new Set();
  listeners.add(listener);
  workspaceArchiveStartListeners.set(registry, listeners);
  return () => {
    if (listeners.delete(listener) && !listeners.size)
      workspaceArchiveStartListeners.delete(registry);
  };
}

function getWorkspaceArchives(registry: WorkspaceArchiveRegistry) {
  let archives = workspaceArchives.get(registry);
  if (!archives) {
    archives = new Map();
    workspaceArchives.set(registry, archives);
  }
  return archives;
}

export function isWorkspaceArchivePending(registry: WorkspaceArchiveRegistry, workspaceId: string) {
  return (workspaceArchives.get(registry)?.get(workspaceId)?.sources.size ?? 0) > 0;
}

export function captureWorkspaceArchivePermit(
  registry: WorkspaceArchiveRegistry,
  workspaceId: string,
) {
  const archives = getWorkspaceArchives(registry);
  const current = archives.get(workspaceId) ?? {
    sources: new Set<object | symbol>(),
    permit: undefined,
  };
  if (current.sources.size) return () => false;
  const permit = (current.permit ??= {});
  archives.set(workspaceId, current);
  return () => archives.get(workspaceId)?.permit === permit;
}

export function trackWorkspaceArchive(
  registry: WorkspaceArchiveRegistry,
  workspaceId: string,
  source: object | symbol,
  active: boolean,
): boolean {
  const archives = getWorkspaceArchives(registry);
  const current = archives.get(workspaceId);
  if (!active) {
    if (current?.sources.delete(source) && !current.sources.size) archives.delete(workspaceId);
    return false;
  }
  const sources = current?.sources ?? new Set<object | symbol>();
  const starting = sources.size === 0;
  sources.add(source);
  // Starting an archive retires existing permits even if the archive later fails or is undone.
  archives.set(workspaceId, { sources });
  if (starting) {
    for (const listener of workspaceArchiveStartListeners.get(registry) ?? []) {
      try {
        listener(workspaceId);
      } catch {
        process.emitWarning("Workspace archive start listener failed");
      }
    }
  }
  return starting;
}

type RegistryRecord = PersistedProjectRecord | PersistedWorkspaceRecord;

class FileBackedRegistry<TRecord extends RegistryRecord> {
  private readonly filePath: string;
  protected readonly logger: Logger;
  private readonly schema: z.ZodType<TRecord, unknown>;
  private readonly getId: (record: TRecord) => string;
  private readonly activeIds = new Set<string>();
  private readonly visibleWorkspacesByProject = new Map<string, PersistedWorkspaceRecord[]>();
  private loadPromise: Promise<void> | undefined;
  private readonly cache = new Map<string, TRecord>();
  private mutationQueue: Promise<void> = Promise.resolve();
  private mutationsBlockedUntilRestart = false;
  private readonly writeRecords: (filePath: string, records: readonly TRecord[]) => Promise<void>;

  constructor(options: {
    filePath: string;
    logger: Logger;
    schema: z.ZodType<TRecord, unknown>;
    getId: (record: TRecord) => string;
    component: string;
    writeRecords?: (filePath: string, records: readonly TRecord[]) => Promise<void>;
  }) {
    this.filePath = options.filePath;
    this.schema = options.schema;
    this.getId = options.getId;
    this.logger = options.logger.child({
      module: "workspace-registry",
      component: options.component,
    });
    this.writeRecords = options.writeRecords ?? writeJsonFileAtomic;
  }

  async initialize(): Promise<void> {
    await this.load();
  }

  async existsOnDisk(): Promise<boolean> {
    try {
      await fs.access(this.filePath);
      return true;
    } catch {
      return false;
    }
  }

  async listAll(): Promise<TRecord[]> {
    await this.load();
    return Array.from(this.cache.values());
  }

  async listActive(): Promise<TRecord[]> {
    await this.load();
    return Array.from(this.activeIds, (id) => this.cache.get(id)!);
  }

  async get(id: string): Promise<TRecord | null> {
    await this.load();
    return this.getCommitted(id);
  }

  getCommitted(id: string): TRecord | null {
    return this.cache.get(id) ?? null;
  }

  async upsert(record: TRecord): Promise<void> {
    const parsed = this.schema.parse(record);
    await this.mutateCache((records) => {
      records.set(this.getId(parsed), parsed);
      return undefined;
    });
  }

  async update(id: string, updater: (record: TRecord) => TRecord): Promise<TRecord | null> {
    return this.mutateCache((records) => {
      const existing = records.get(id);
      if (!existing) return null;
      const next = this.schema.parse(updater(existing));
      records.set(id, next);
      return next;
    });
  }

  protected async archiveIfActive(id: string, archivedAt: string): Promise<TRecord | null> {
    return this.mutateCache((records) => {
      const existing = records.get(id);
      if (!existing || existing.archivedAt) return null;
      const next = this.schema.parse({ ...existing, updatedAt: archivedAt, archivedAt });
      records.set(id, next);
      return next;
    });
  }

  async remove(id: string): Promise<void> {
    await this.removeIfPresent(id);
  }

  protected async removeIfPresent(id: string): Promise<TRecord | null> {
    return this.mutateCache((records) => {
      const existing = records.get(id);
      if (!existing) return null;
      records.delete(id);
      return existing;
    });
  }

  private load(): Promise<void> {
    return (this.loadPromise ??= this.loadFromDisk());
  }

  private async loadFromDisk(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = z.array(this.schema).parse(JSON.parse(raw));
      for (const record of parsed) {
        this.cache.set(this.getId(record), record);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        this.logger.error({ err: error, filePath: this.filePath }, "Failed to load registry file");
      }
    }
    this.rebuildActiveIndex();
  }

  protected async mutateMany(
    updater: (records: ReadonlyMap<string, TRecord>) => readonly TRecord[],
  ): Promise<TRecord[]> {
    return this.mutateCache((records) => {
      const changed = updater(records);
      if (changed.length === 0) return [];
      const parsed = changed.map((record) => this.schema.parse(record));
      for (const record of parsed) records.set(this.getId(record), record);
      return parsed;
    });
  }

  protected async mutateCache<TResult>(
    updater: (records: Map<string, TRecord>) => TResult,
    hooks?: {
      forcePersist?: (result: TResult) => boolean;
      beforeWrite?: (records: readonly TRecord[]) => Promise<void>;
      afterWrite?: () => Promise<void>;
      afterCommit?: () => void;
    },
  ): Promise<TResult> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.load();
      if (this.mutationsBlockedUntilRestart) {
        throw new Error("Workspace registry mutations are blocked until daemon restart");
      }
      const staged = new Map(this.cache);
      const result = updater(staged);
      const recordsChanged = !mapsEqual(this.cache, staged);
      if (!recordsChanged && !hooks?.forcePersist?.(result)) return result;
      const records = Array.from(staged.values());
      await hooks?.beforeWrite?.(records);
      if (recordsChanged) await this.writeRecords(this.filePath, records);
      await hooks?.afterWrite?.();
      if (recordsChanged) {
        this.cache.clear();
        for (const [id, record] of staged) this.cache.set(id, record);
      }
      this.rebuildActiveIndex();
      hooks?.afterCommit?.();
      return result;
    } finally {
      release();
    }
  }

  protected async visibleProjectPeers(workspace: PersistedWorkspaceRecord) {
    await this.load();
    const project = this.visibleWorkspacesByProject.get(workspace.projectId);
    if (!project || project.length <= 1) return [];
    return project.filter(({ workspaceId }) => workspaceId !== workspace.workspaceId);
  }

  private rebuildActiveIndex(): void {
    this.activeIds.clear();
    this.visibleWorkspacesByProject.clear();
    for (const [id, record] of this.cache) {
      if (record.archivedAt) continue;
      this.activeIds.add(id);
      if (!("workspaceId" in record) || record.background) continue;
      const project = this.visibleWorkspacesByProject.get(record.projectId);
      if (project) project.push(record);
      else this.visibleWorkspacesByProject.set(record.projectId, [record]);
    }
  }

  protected freezeMutationsUntilRestart(): void {
    this.mutationsBlockedUntilRestart = true;
  }
}

function mapsEqual<TKey, TValue>(left: Map<TKey, TValue>, right: Map<TKey, TValue>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

export class FileBackedProjectRegistry
  extends FileBackedRegistry<PersistedProjectRecord>
  implements ProjectRegistry
{
  async list(): Promise<PersistedProjectRecord[]> {
    return this.listAll();
  }

  private allocationQueue: Promise<void> = Promise.resolve();
  private readonly projectIdFactory: () => string;
  private readonly mutationListeners = new Set<
    (mutation: {
      kind: "upsert" | "archive" | "remove";
      projectId: string;
      project: PersistedProjectRecord | null;
    }) => void | Promise<void>
  >();

  constructor(
    filePath: string,
    logger: Logger,
    options?: {
      projectIdFactory?: () => string;
      writeRecords?: (
        filePath: string,
        records: readonly PersistedProjectRecord[],
      ) => Promise<void>;
    },
  ) {
    super({
      filePath,
      logger,
      schema: PersistedProjectRecordSchema,
      getId: (record) => record.projectId,
      component: "projects",
      writeRecords: options?.writeRecords,
    });
    this.projectIdFactory = options?.projectIdFactory ?? generateProjectId;
  }

  async getOrCreateActiveByRoot(input: {
    rootPath: string;
    kind: PersistedProjectKind;
    displayName: string;
    projectKey?: string;
    timestamp: string;
  }): Promise<PersistedProjectRecord> {
    const previous = this.allocationQueue;
    let release!: () => void;
    this.allocationQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      const active = (await this.list())
        .filter(
          (project) => !project.archivedAt && areEquivalentPaths(project.rootPath, input.rootPath),
        )
        .sort(
          (left, right) =>
            Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
            left.projectId.localeCompare(right.projectId),
        )[0];
      if (active) {
        if (active.kind === input.kind && active.projectKey === (input.projectKey ?? null))
          return active;
        const refreshed = {
          ...active,
          kind: input.kind,
          projectKey: input.projectKey ?? null,
          updatedAt: input.timestamp,
        };
        await this.upsert(refreshed);
        return refreshed;
      }

      for (;;) {
        const projectId = this.projectIdFactory();
        if (await this.get(projectId)) continue;
        const record = createPersistedProjectRecord({
          projectId,
          rootPath: input.rootPath,
          kind: input.kind,
          displayName: input.displayName,
          projectKey: input.projectKey ?? null,
          createdAt: input.timestamp,
          updatedAt: input.timestamp,
        });
        await this.upsert(record);
        return record;
      }
    } finally {
      release();
    }
  }

  subscribeToMutations(
    listener: (mutation: {
      kind: "upsert" | "archive" | "remove";
      projectId: string;
      project: PersistedProjectRecord | null;
    }) => void | Promise<void>,
  ): () => void {
    this.mutationListeners.add(listener);
    return () => this.mutationListeners.delete(listener);
  }

  override async upsert(record: PersistedProjectRecord): Promise<void> {
    await super.upsert(record);
    await this.notifyMutation({ kind: "upsert", projectId: record.projectId, project: record });
  }

  override async update(
    projectId: string,
    updater: (record: PersistedProjectRecord) => PersistedProjectRecord,
  ): Promise<PersistedProjectRecord | null> {
    const project = await super.update(projectId, updater);
    if (!project) return null;
    await this.notifyMutation({ kind: "upsert", projectId, project });
    return project;
  }

  async archive(projectId: string, archivedAt: string): Promise<void> {
    const project = await this.archiveIfActive(projectId, archivedAt);
    if (!project) return;
    await this.notifyMutation({ kind: "archive", projectId, project });
  }

  override async remove(projectId: string): Promise<void> {
    const project = await this.removeIfPresent(projectId);
    if (!project) return;
    await this.notifyMutation({ kind: "remove", projectId, project: null });
  }

  private async notifyMutation(mutation: {
    kind: "upsert" | "archive" | "remove";
    projectId: string;
    project: PersistedProjectRecord | null;
  }): Promise<void> {
    await Promise.all([...this.mutationListeners].map((listener) => listener(mutation)));
  }
}

function assertProjectMainAvailable(
  records: ReadonlyMap<string, PersistedWorkspaceRecord>,
  workspace: PersistedWorkspaceRecord,
): void {
  if (workspace.purpose !== "project-main" || workspace.archivedAt) return;
  for (const candidate of records.values()) {
    if (
      candidate.workspaceId !== workspace.workspaceId &&
      candidate.projectId === workspace.projectId &&
      candidate.purpose === "project-main" &&
      !candidate.archivedAt
    ) {
      throw new Error("This project already has an active Project Main Control workspace.");
    }
  }
}

export class FileBackedWorkspaceRegistry
  extends FileBackedRegistry<PersistedWorkspaceRecord>
  implements WorkspaceRegistry
{
  private readonly mutationListeners = new Set<
    (mutation: WorkspaceMutation) => void | Promise<void>
  >();

  constructor(
    filePath: string,
    logger: Logger,
    options?: {
      writeRecords?: (
        filePath: string,
        records: readonly PersistedWorkspaceRecord[],
      ) => Promise<void>;
    },
  ) {
    super({
      filePath,
      logger,
      schema: PersistedWorkspaceRecordSchema,
      getId: (record) => record.workspaceId,
      component: "workspaces",
      writeRecords: options?.writeRecords,
    });
  }

  listVisibleProjectPeers(workspace: PersistedWorkspaceRecord) {
    return this.visibleProjectPeers(workspace);
  }

  subscribeToMutations(
    listener: (mutation: WorkspaceMutation) => void | Promise<void>,
  ): () => void {
    this.mutationListeners.add(listener);
    return () => this.mutationListeners.delete(listener);
  }

  override async update(
    workspaceId: string,
    updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord | null> {
    let changed = false;
    const workspace = await this.mutateCache((records) => {
      const existing = records.get(workspaceId);
      if (!existing) return null;
      const next = updater(existing);
      if (next === existing && existing.topic) return existing;
      const updated = PersistedWorkspaceRecordSchema.parse(withTopicRevision(existing, next));
      assertProjectMainAvailable(records, updated);
      records.set(workspaceId, updated);
      changed = true;
      return updated;
    });
    if (changed && workspace) {
      await this.notifyMutation({ kind: "upsert", workspaceId, workspace });
    }
    return workspace;
  }

  override async upsert(
    record: PersistedWorkspaceRecord,
    context?: WorkspaceMutationContext,
  ): Promise<void> {
    const workspace = await this.mutateCache((records) => {
      const existing = records.get(record.workspaceId);
      // Existing callers use upsert to save placement observed outside the mutation queue.
      // Keep any title and topic changes committed since they read the record.
      const next = existing
        ? withTopicRevision(existing, {
            ...record,
            topic: existing.topic,
            ...(existing.topic ? { title: existing.title, titleSource: existing.titleSource } : {}),
          })
        : record;
      const persisted = PersistedWorkspaceRecordSchema.parse(next);
      assertProjectMainAvailable(records, persisted);
      records.set(persisted.workspaceId, persisted);
      return persisted;
    });
    await this.notifyMutation({
      kind: "upsert",
      workspaceId: record.workspaceId,
      workspace,
      ...(context?.expectsInitialAgent ? { expectsInitialAgent: true } : {}),
    });
  }

  async archive(
    workspaceId: string,
    archivedAt: string,
    context?: WorkspaceArchiveContext,
  ): Promise<boolean> {
    const [workspace] = await this.mutateMany((records) => {
      const existing = records.get(workspaceId);
      if (!existing || existing.archivedAt) return [];
      return [
        {
          ...existing,
          updatedAt: archivedAt,
          archivedAt,
          snoozedUntil: undefined,
          parkedAt: undefined,
          deferralRevision: undefined,
          deferralStartedAt: undefined,
          head: context?.head,
          ...(context?.autoArchivedChangeRequestUrl
            ? { autoArchivedChangeRequestUrl: context.autoArchivedChangeRequestUrl }
            : {}),
        },
      ];
    });
    if (!workspace) return false;
    await this.notifyMutation({ kind: "archive", workspaceId, workspace });
    return true;
  }

  override async remove(workspaceId: string): Promise<void> {
    const workspace = await this.removeIfPresent(workspaceId);
    if (!workspace) return;
    await this.notifyMutation({ kind: "remove", workspaceId, workspace });
  }

  async commitWorkspaceLabelMutation<TResult>(input: {
    stage: (records: ReadonlyMap<string, PersistedWorkspaceRecord>) => {
      updates: readonly PersistedWorkspaceRecord[];
      result: TResult;
      forcePersist: boolean;
    };
    beforeWorkspaceWrite: (records: readonly PersistedWorkspaceRecord[]) => Promise<void>;
    afterWorkspaceWrite: () => Promise<void>;
    afterCommit: () => void;
    publish?: boolean;
  }): Promise<TResult> {
    let changed: PersistedWorkspaceRecord[] = [];
    const committed = await this.mutateCache(
      (records) => {
        const staged = input.stage(records);
        changed = staged.updates.map((record) => PersistedWorkspaceRecordSchema.parse(record));
        for (const record of changed) records.set(record.workspaceId, record);
        return { result: staged.result, forcePersist: staged.forcePersist };
      },
      {
        forcePersist: (output) => output.forcePersist,
        beforeWrite: input.beforeWorkspaceWrite,
        afterWrite: input.afterWorkspaceWrite,
        afterCommit: input.afterCommit,
      },
    );
    if (input.publish !== false) {
      await Promise.all(
        changed.map((workspace) =>
          this.notifyMutation({ kind: "upsert", workspaceId: workspace.workspaceId, workspace }),
        ),
      );
    }
    return committed.result;
  }

  blockAllMutationsUntilRestart(): void {
    this.freezeMutationsUntilRestart();
  }

  private async notifyMutation(mutation: WorkspaceMutation): Promise<void> {
    await Promise.all(
      [...this.mutationListeners].map(async (listener) => {
        try {
          await listener(mutation);
        } catch (error) {
          // Publication happens after the registry commit and cannot make durable state fail.
          this.logger.error({ err: error, mutation }, "Workspace mutation listener failed");
        }
      }),
    );
  }
}

export function createPersistedProjectRecord(input: {
  projectId: string;
  rootPath: string;
  kind: PersistedProjectKind;
  displayName: string;
  customName?: string | null;
  projectKey?: string | null;
  customIconRevision?: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
}): PersistedProjectRecord {
  return PersistedProjectRecordSchema.parse({
    ...input,
    customName: input.customName ?? null,
    projectKey: input.projectKey ?? null,
    customIconRevision: input.customIconRevision ?? null,
    archivedAt: input.archivedAt ?? null,
  });
}

export function resolveProjectDisplayName(record: PersistedProjectRecord): string {
  return record.customName ?? record.displayName;
}

export function createPersistedWorkspaceRecord(input: {
  purpose?: PersistedWorkspaceRecord["purpose"];
  parentWorkspaceId?: string;
  workspaceId: string;
  projectId: string;
  cwd: string;
  kind: PersistedWorkspaceKind;
  displayName: string;
  title?: string | null;
  titleSource?: PersistedWorkspaceRecord["titleSource"];
  branch?: string | null;
  worktreeRoot?: string | null;
  baseBranch?: string | null;
  isPaseoOwnedWorktree?: boolean;
  mainRepoRoot?: string | null;
  worktreeManagerPluginId?: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  autoArchivedChangeRequestUrl?: string | null;
  pinnedAt?: string | null;
  labels?: string[];
  metadata?: Record<string, JsonValue>;
  topic?: WorkspaceTopicInput;
  untrustedSource?: UntrustedWorkspaceSource;
  background?: boolean;
}): PersistedWorkspaceRecord {
  const { background, worktreeManagerPluginId, topic, ...rest } = input;
  if (topic && !input.title?.trim()) throw new Error("A topic title is required.");
  return PersistedWorkspaceRecordSchema.parse({
    ...rest,
    background: background ?? false,
    title: input.title ?? null,
    ...(topic ? { titleSource: "user", topic: createWorkspaceTopic(topic) } : {}),
    branch: input.branch ?? null,
    worktreeRoot: input.worktreeRoot ?? null,
    baseBranch: input.baseBranch ?? null,
    isPaseoOwnedWorktree: input.isPaseoOwnedWorktree ?? false,
    mainRepoRoot: input.mainRepoRoot ?? null,
    ...(worktreeManagerPluginId ? { worktreeManagerPluginId } : {}),
    archivedAt: input.archivedAt ?? null,
    autoArchivedChangeRequestUrl: input.autoArchivedChangeRequestUrl ?? null,
    pinnedAt: input.pinnedAt ?? null,
  });
}

// The single workspace-name rule: the title always wins; otherwise fall back to
// the freshest available derived display name (a live branch snapshot when the
// caller has one, the persisted displayName otherwise).
export function resolveWorkspaceName(input: {
  title: string | null;
  derivedDisplayName: string;
}): string {
  return input.title ?? input.derivedDisplayName;
}

export function resolveWorkspaceDisplayName(record: PersistedWorkspaceRecord): string {
  return resolveWorkspaceName({ title: record.title, derivedDisplayName: record.displayName });
}

function createWorkspaceTopic(input: WorkspaceTopicInput): WorkspaceTopicDetails {
  return {
    summary: input.summary ?? null,
    hideFromModel: input.hideFromModel ?? false,
    revision: 1,
  };
}

function withTopicRevision(
  existing: PersistedWorkspaceRecord,
  next: PersistedWorkspaceRecord,
): PersistedWorkspaceRecord {
  if (!existing.topic) return next;
  const topic = next.topic ?? existing.topic;
  const changed =
    topic.summary !== existing.topic.summary ||
    topic.hideFromModel !== existing.topic.hideFromModel ||
    resolveWorkspaceDisplayName(next) !== resolveWorkspaceDisplayName(existing);
  return { ...next, topic: { ...topic, revision: existing.topic.revision + Number(changed) } };
}

export function updateWorkspaceTopic(
  registry: Pick<WorkspaceRegistry, "update">,
  input: WorkspaceTopicInput & { workspaceId: string; upgradeToTopic?: boolean; updatedAt: string },
): Promise<PersistedWorkspaceRecord | null> {
  return registry.update(input.workspaceId, (workspace) => {
    if (workspace.archivedAt) throw new Error("An archived workspace cannot be edited as a topic.");
    if (!workspace.topic) {
      if (!input.upgradeToTopic) throw new Error("Workspace is not a topic.");
      return { ...workspace, topic: createWorkspaceTopic(input), updatedAt: input.updatedAt };
    }
    const topic = {
      ...workspace.topic,
      summary: input.summary === undefined ? workspace.topic.summary : input.summary,
      hideFromModel: input.hideFromModel ?? workspace.topic.hideFromModel,
    };
    if (
      topic.summary === workspace.topic.summary &&
      topic.hideFromModel === workspace.topic.hideFromModel
    ) {
      return workspace;
    }
    return { ...workspace, topic, updatedAt: input.updatedAt };
  });
}

export function resolveWorkspaceTopic(
  workspace: PersistedWorkspaceRecord | null,
  mainAgentId: string | null,
): WorkspaceTopic | null {
  return workspace?.topic ? { ...workspace.topic, mainAgentId } : null;
}

export function resolveWorkspaceTopicForModel(
  workspace: PersistedWorkspaceRecord | null,
): { title: string; summary: string | null; revision: number } | null {
  if (!workspace?.topic || workspace.topic.hideFromModel) return null;
  return {
    title: resolveWorkspaceDisplayName(workspace),
    summary: workspace.topic.summary,
    revision: workspace.topic.revision,
  };
}

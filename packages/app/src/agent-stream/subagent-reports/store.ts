import AsyncStorage from "@react-native-async-storage/async-storage";
import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import { z } from "zod";
import { create } from "zustand";
import {
  persist,
  type PersistStorage,
  type StateStorage,
  type StorageValue,
} from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { HighlightedSubagentReportTarget } from "./context";
import {
  isCanonicalSubagentReportId,
  isMainOutputReportId,
  mapReportKindToDirectoryTab,
  type SubagentReportDirectorySurface,
  type SubagentReportDirectoryTab,
  type SubagentReportSortMode,
  type SubagentReportTabPageAnchor,
} from "./model";

const SUBAGENT_REPORTS_STORAGE_KEY = "subagent-reports-resolution";
const SUBAGENT_REPORTS_STORE_VERSION = 1;
const MAX_PERSISTED_SCOPES = 200;
const MAX_RESOLVED_REPORTS_PER_SCOPE = 400;
const MAX_PENDING_REPLIES_PER_SCOPE = 200;

const PersistedPendingReportReplySchema = z.strictObject({
  serverId: z.string().min(1),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  targetAgentId: z.string().min(1),
  clientMessageId: z.string().min(1),
  reportId: z.string().min(1),
  attemptId: z.string().min(1).optional(),
});

const PersistedSubagentReportsSchema = z.strictObject({
  resolvedReportIdsByScope: z.record(z.string(), z.array(z.string())),
  pendingReportRepliesByScope: z
    .record(z.string(), z.array(PersistedPendingReportReplySchema))
    .optional(),
});

type PersistedSubagentReportsState = z.infer<typeof PersistedSubagentReportsSchema>;
type PersistedPendingReportReply = z.infer<typeof PersistedPendingReportReplySchema>;

type QueuedPersistOp =
  | {
      kind: "write";
      generation: number;
      resetGeneration: number;
      value: StorageValue<PersistedSubagentReportsState>;
    }
  | {
      kind: "remove";
      generation: number;
      resetGeneration: number;
    };

interface FlushWaiter {
  minGeneration: number;
  resetGeneration: number;
  resolve: () => void;
  reject: (error: unknown) => void;
  onFailureRollback?: () => void;
}

export type SubagentReportSurfaceTabAnchors = Partial<
  Record<SubagentReportDirectoryTab, SubagentReportTabPageAnchor>
>;

export type SubagentReportTabPageAnchorsBySurface = Record<
  SubagentReportDirectorySurface,
  SubagentReportSurfaceTabAnchors
>;

export interface SubagentReportScopeState {
  sortBy: SubagentReportSortMode;
  activeTab: SubagentReportDirectoryTab | null;
  groupPages: Record<AgentReportKind, number>;
  /**
   * Per-surface (`rail` vs `drawer`) and per-tab page-top anchors (`reportId` + original index)
   * kept in memory so closing and reopening a drawer after a viewport resize restores the exact
   * anchor without cross-contaminating a docked rail or another surface.
   */
  tabPageAnchorsBySurface: SubagentReportTabPageAnchorsBySurface;
  tabScrollOffsets: Record<SubagentReportDirectoryTab, number>;
  collapsedGroups: Record<AgentReportKind, boolean>;
  activeReportId: string | null;
  drawerOpen: boolean;
  /** User-toggled manual collapse for the wide-screen left rail (default collapsed; opens on demand). */
  railCollapsed: boolean;
}

export interface SubagentReportScopeSummary {
  totalCount: number;
  warningCount: number;
  /** Authoritative unread count from `summary.unreadEntryIds` when `workspaceTopicReadEntries` is active. */
  unreadCount?: number;
  isWideRailDocked: boolean;
  /** True when the host pane has enough width to dock the persistent left rail on wide desktop. */
  canDockWideRail?: boolean;
}

export const DEFAULT_SUBAGENT_REPORT_PAGES: Record<AgentReportKind, number> = {
  confirmation: 1,
  proposal: 1,
  finding: 1,
};

export const DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS: Record<
  SubagentReportDirectoryTab,
  number
> = {
  confirmations: 0,
  conclusions: 0,
};

export const DEFAULT_SUBAGENT_REPORT_COLLAPSED: Record<AgentReportKind, boolean> = {
  confirmation: false,
  proposal: false,
  finding: false,
};

export const DEFAULT_SUBAGENT_REPORT_TAB_PAGE_ANCHORS_BY_SURFACE: SubagentReportTabPageAnchorsBySurface =
  {
    rail: {},
    drawer: {},
  };

export const DEFAULT_SUBAGENT_REPORT_SCOPE_STATE: SubagentReportScopeState = {
  sortBy: "lastActive",
  activeTab: null,
  groupPages: DEFAULT_SUBAGENT_REPORT_PAGES,
  tabPageAnchorsBySurface: DEFAULT_SUBAGENT_REPORT_TAB_PAGE_ANCHORS_BY_SURFACE,
  tabScrollOffsets: DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS,
  collapsedGroups: DEFAULT_SUBAGENT_REPORT_COLLAPSED,
  activeReportId: null,
  drawerOpen: false,
  railCollapsed: true,
};

export interface SubagentReportResolutionScope {
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
}

export function normalizeSubagentReportResolutionScope(
  scope: SubagentReportResolutionScope | null | undefined,
): SubagentReportResolutionScope | undefined {
  if (!scope) return undefined;
  const serverId = scope.serverId.trim();
  const workspaceId = scope.workspaceId.trim();
  const mainAgentId = scope.mainAgentId.trim();
  if (!serverId || !workspaceId || !mainAgentId) return undefined;
  return { serverId, workspaceId, mainAgentId };
}

export function buildSubagentReportScopeKey(input: SubagentReportResolutionScope): string {
  return JSON.stringify([input.serverId, input.workspaceId, input.mainAgentId]);
}

export interface PendingReportReplyIntent extends SubagentReportResolutionScope {
  /** Destination agent ID that received `sendAgentMessage`. */
  targetAgentId: string;
  /** Exact `messageId` sent on the wire with `reportReplyId`. */
  clientMessageId: string;
  /** Exact canonical report ID bound to this ordinary quoted reply. */
  reportId: string;
  /** Unique per-send-attempt UUID bound to `(targetAgentId, clientMessageId, reportId)`. */
  attemptId: string;
}

export interface PendingReportReplyMatch {
  targetAgentId: string;
  clientMessageId: string;
  reportId: string;
  attemptId: string;
}

export function buildPendingReportReplyKey(
  scopeKey: string,
  match: PendingReportReplyMatch,
): string {
  return JSON.stringify([
    scopeKey,
    match.targetAgentId,
    match.clientMessageId,
    match.reportId,
    match.attemptId,
  ]);
}

export interface SubagentReportsStoreState {
  scopes: Record<string, SubagentReportScopeState>;
  summaryByScope: Record<string, SubagentReportScopeSummary>;
  /** Single-report read records keyed by scopeKey -> canonical reportId. Never mutates topic watermarks. */
  readReportIdsByScope: Record<string, Record<string, true>>;
  /** Persisted single-report resolution records keyed by scopeKey -> canonical reportId only. */
  resolvedReportIdsByScope: Record<string, Record<string, true>>;
  /** Persisted in-flight / unconfirmed ordinary quoted report replies awaiting receipt or outcome proof. */
  pendingReportRepliesByScope: Record<string, PendingReportReplyIntent[]>;
  /** Non-persisted in-memory counter of live `sendAgentMessage` calls so recovery never races live sends. */
  inFlightReportReplies: Record<string, number>;
  /** Pending post-landing highlight target for cross-mode (Timeline -> Topics) or async Topic jumps. */
  pendingHighlightByScope: Record<string, HighlightedSubagentReportTarget | null>;
  setSortBy: (scopeKey: string, sortBy: SubagentReportSortMode) => void;
  setActiveTab: (scopeKey: string, tab: SubagentReportDirectoryTab) => void;
  setTabScrollOffset: (scopeKey: string, tab: SubagentReportDirectoryTab, offset: number) => void;
  setSurfaceTabPageAnchor: (
    scopeKey: string,
    surface: SubagentReportDirectorySurface,
    tab: SubagentReportDirectoryTab,
    anchor: SubagentReportTabPageAnchor,
  ) => void;
  setSurfaceTabPageAnchors: (
    scopeKey: string,
    surface: SubagentReportDirectorySurface,
    anchors: SubagentReportSurfaceTabAnchors,
  ) => void;
  setGroupPage: (scopeKey: string, kind: AgentReportKind, page: number) => void;
  syncClampedPages: (scopeKey: string, clamped: Record<AgentReportKind, number>) => void;
  toggleGroupCollapsed: (scopeKey: string, kind: AgentReportKind) => void;
  setActiveReportId: (scopeKey: string, reportId: string | null) => void;
  setActiveReportAndPage: (
    scopeKey: string,
    reportId: string,
    kind: AgentReportKind,
    page: number,
  ) => void;
  setDrawerOpen: (scopeKey: string, open: boolean) => void;
  toggleDrawer: (scopeKey: string) => void;
  setRailCollapsed: (scopeKey: string, collapsed: boolean) => void;
  toggleDirectoryVisibility: (scopeKey: string) => void;
  markReportRead: (scopeKey: string, reportId: string) => void;
  /** Records a single exact canonical reportId as resolved for `scopeKey` (idempotent). */
  markReportResolvedByReply: (scopeKey: string, reportId: string) => boolean;
  /** Confirms that the report resolution is on disk before the caller drops its recovery record. */
  persistReportResolvedByReply: (scopeKey: string, reportId: string) => Promise<boolean>;
  /** Persists a trusted quoted reply intent BEFORE `sendAgentMessage` leaves the client. */
  recordPendingReportReply: (intent: PendingReportReplyIntent) => boolean;
  /**
   * Durably commits a trusted quoted reply intent to backing storage BEFORE `sendAgentMessage`.
   * Rejects and rolls back the uncommitted in-memory intent if durable storage fails.
   * Returns `false` if the report is already resolved in the store (no pending tracking needed).
   */
  persistPendingReportReply: (intent: PendingReportReplyIntent) => Promise<boolean>;
  /** Clears a pending reply intent without marking the report resolved. */
  clearPendingReportReply: (scopeKey: string, match: PendingReportReplyMatch) => boolean;
  /** Marks the report resolved and removes only the confirmed attempt in one persist write. */
  resolvePendingReportReply: (scopeKey: string, match: PendingReportReplyMatch) => boolean;
  beginInFlightReportReply: (scopeKey: string, match: PendingReportReplyMatch) => void;
  endInFlightReportReply: (scopeKey: string, match: PendingReportReplyMatch) => void;
  setPendingHighlight: (scopeKey: string, target: HighlightedSubagentReportTarget | null) => void;
  consumePendingHighlight: (scopeKey: string) => HighlightedSubagentReportTarget | null;
  publishSummary: (scopeKey: string, summary: SubagentReportScopeSummary) => void;
  clearSummary: (scopeKey: string) => void;
  waitForPersistence: () => Promise<void>;
  resetAll: () => void;
}

function normalizeTabPageAnchor(anchor: SubagentReportTabPageAnchor): SubagentReportTabPageAnchor {
  return {
    page: Math.max(1, Math.floor(Number.isFinite(anchor.page) ? anchor.page : 1)),
    anchorReportId: anchor.anchorReportId?.trim() || null,
    anchorIndex: Math.max(
      0,
      Math.floor(Number.isFinite(anchor.anchorIndex) ? anchor.anchorIndex : 0),
    ),
  };
}

function areTabPageAnchorsEqual(
  a: SubagentReportTabPageAnchor | undefined,
  b: SubagentReportTabPageAnchor | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.page === b.page && a.anchorReportId === b.anchorReportId && a.anchorIndex === b.anchorIndex
  );
}

function hasAnySurfaceTabAnchors(anchorsBySurface: SubagentReportTabPageAnchorsBySurface): boolean {
  return (
    Object.keys(anchorsBySurface.rail).length > 0 || Object.keys(anchorsBySurface.drawer).length > 0
  );
}

function getScope(
  scopes: Record<string, SubagentReportScopeState>,
  scopeKey: string,
): SubagentReportScopeState {
  return scopes[scopeKey] ?? DEFAULT_SUBAGENT_REPORT_SCOPE_STATE;
}

function isLocallyPersistableReportId(value: string | undefined | null): value is string {
  return isCanonicalSubagentReportId(value) && !isMainOutputReportId(value);
}

function boundCanonicalReportIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const dedupedReversed: string[] = [];
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    const id = ids[index];
    if (!isLocallyPersistableReportId(id) || seen.has(id)) continue;
    seen.add(id);
    dedupedReversed.push(id);
    if (dedupedReversed.length >= MAX_RESOLVED_REPORTS_PER_SCOPE) break;
  }
  return dedupedReversed.toReversed();
}

function toRecordFromIds(ids: readonly string[]): Record<string, true> {
  const record: Record<string, true> = {};
  for (const id of ids) {
    record[id] = true;
  }
  return record;
}

function boundScopedRecords<T>(scopes: Record<string, T>): Record<string, T> {
  const keys = Object.keys(scopes);
  if (keys.length <= MAX_PERSISTED_SCOPES) return scopes;
  const kept = keys.slice(keys.length - MAX_PERSISTED_SCOPES);
  const next: Record<string, T> = {};
  for (const key of kept) {
    const entry = scopes[key];
    if (entry !== undefined) next[key] = entry;
  }
  return next;
}

function normalizePendingReportReplyIntent(
  intent: PendingReportReplyIntent | PersistedPendingReportReply | null | undefined,
): PendingReportReplyIntent | undefined {
  if (!intent) return undefined;
  const scope = normalizeSubagentReportResolutionScope(intent);
  if (!scope) return undefined;
  const targetAgentId = intent.targetAgentId.trim();
  const clientMessageId = intent.clientMessageId.trim();
  const reportId = intent.reportId.trim();
  const attemptId = intent.attemptId?.trim() ?? "";
  if (!targetAgentId || !clientMessageId || !attemptId || !isLocallyPersistableReportId(reportId)) {
    return undefined;
  }
  return {
    ...scope,
    targetAgentId,
    clientMessageId,
    reportId,
    attemptId,
  };
}

function normalizePendingReportReplyMatch(
  match: PendingReportReplyMatch,
): PendingReportReplyMatch | undefined {
  const targetAgentId = match.targetAgentId.trim();
  const clientMessageId = match.clientMessageId.trim();
  const reportId = match.reportId.trim();
  const attemptId = match.attemptId.trim();
  if (!targetAgentId || !clientMessageId || !attemptId || !isLocallyPersistableReportId(reportId)) {
    return undefined;
  }
  return { targetAgentId, clientMessageId, reportId, attemptId };
}

function samePendingReplyMatch(
  left: Omit<PendingReportReplyMatch, "attemptId"> & { attemptId?: string },
  right: PendingReportReplyMatch,
): boolean {
  return (
    left.targetAgentId === right.targetAgentId &&
    left.clientMessageId === right.clientMessageId &&
    left.reportId === right.reportId &&
    left.attemptId === right.attemptId
  );
}

function filterPendingReportReplies(
  scopeKey: string,
  entries: readonly (PendingReportReplyIntent | PersistedPendingReportReply)[],
  clearedKeys?: ReadonlySet<string>,
): PendingReportReplyIntent[] {
  const seenAttemptKeys = new Set<string>();
  const keptReversed: PendingReportReplyIntent[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const normalized = normalizePendingReportReplyIntent(entries[index]);
    if (!normalized) continue;
    if (buildSubagentReportScopeKey(normalized) !== scopeKey) continue;
    const fullKey = buildPendingReportReplyKey(scopeKey, normalized);
    if (clearedKeys?.has(fullKey)) continue;
    if (seenAttemptKeys.has(fullKey)) continue;
    seenAttemptKeys.add(fullKey);
    keptReversed.push(normalized);
  }
  return keptReversed.toReversed();
}

function hasPendingReplyCapacity(
  pendingByScope: Record<string, PendingReportReplyIntent[]>,
  scopeKey: string,
): boolean {
  const existing = pendingByScope[scopeKey];
  return existing
    ? existing.length < MAX_PENDING_REPLIES_PER_SCOPE
    : Object.keys(pendingByScope).length < MAX_PERSISTED_SCOPES;
}

function serializePersistedState(
  resolvedByScope: Record<string, Record<string, true>>,
  pendingByScope: Record<string, PendingReportReplyIntent[]>,
): PersistedSubagentReportsState {
  const serializedResolved: Record<string, string[]> = {};
  for (const [scopeKey, record] of Object.entries(resolvedByScope)) {
    if (!scopeKey.trim()) continue;
    const bounded = boundCanonicalReportIds(Object.keys(record));
    if (bounded.length > 0) {
      serializedResolved[scopeKey] = bounded;
    }
  }
  const serializedPending: Record<string, PendingReportReplyIntent[]> = {};
  for (const [scopeKey, entries] of Object.entries(pendingByScope)) {
    if (!scopeKey.trim()) continue;
    const bounded = filterPendingReportReplies(scopeKey, entries);
    if (bounded.length > 0) {
      serializedPending[scopeKey] = bounded;
    }
  }
  return Object.keys(serializedPending).length > 0
    ? {
        resolvedReportIdsByScope: serializedResolved,
        pendingReportRepliesByScope: serializedPending,
      }
    : { resolvedReportIdsByScope: serializedResolved };
}

function mergeResolvedScopes(
  persisted: PersistedSubagentReportsState | undefined,
  current: Record<string, Record<string, true>>,
): Record<string, Record<string, true>> {
  const merged: Record<string, Record<string, true>> = {};
  if (persisted?.resolvedReportIdsByScope) {
    for (const [scopeKey, ids] of Object.entries(persisted.resolvedReportIdsByScope)) {
      if (!scopeKey.trim()) continue;
      const bounded = boundCanonicalReportIds(ids);
      if (bounded.length > 0) {
        merged[scopeKey] = toRecordFromIds(bounded);
      }
    }
  }
  for (const [scopeKey, currentRecord] of Object.entries(current)) {
    if (!scopeKey.trim()) continue;
    const existingIds = merged[scopeKey] ? Object.keys(merged[scopeKey]) : [];
    const combined = boundCanonicalReportIds([...existingIds, ...Object.keys(currentRecord)]);
    if (combined.length > 0) {
      merged[scopeKey] = toRecordFromIds(combined);
    }
  }
  return boundScopedRecords(merged);
}

function mergePendingScopes(
  persisted: PersistedSubagentReportsState | undefined,
  current: Record<string, PendingReportReplyIntent[]>,
  clearedKeys: ReadonlySet<string>,
): Record<string, PendingReportReplyIntent[]> {
  const merged: Record<string, PendingReportReplyIntent[]> = {};
  const scopeKeys = new Set<string>([
    ...Object.keys(persisted?.pendingReportRepliesByScope ?? {}),
    ...Object.keys(current),
  ]);
  for (const scopeKey of scopeKeys) {
    if (!scopeKey.trim()) continue;
    const combined = [
      ...(persisted?.pendingReportRepliesByScope?.[scopeKey] ?? []),
      ...(current[scopeKey] ?? []),
    ];
    const bounded = filterPendingReportReplies(scopeKey, combined, clearedKeys);
    if (bounded.length > 0) {
      merged[scopeKey] = bounded;
    }
  }
  // Hydration can merge two snapshots. Keep both sets of pending bindings recoverable.
  return merged;
}

export function createSubagentReportsStore(backingStorage: StateStorage = AsyncStorage) {
  const validatedStorage = createValidatedPersistStorage<PersistedSubagentReportsState>(
    backingStorage,
    PersistedSubagentReportsSchema,
  );

  let writeGeneration = 0;
  let resetGeneration = 0;
  let lastDurableWriteGeneration = 0;
  let lastDurableResetGeneration = 0;
  let lastDurablePending: PersistedSubagentReportsState["pendingReportRepliesByScope"];
  let lastDurableResolved: PersistedSubagentReportsState["resolvedReportIdsByScope"] | undefined;
  let hydrationToken = 0;
  let activeHydrationToken = 0;
  let activeHydrationStartResetGen = 0;
  let isHydrating = false;
  let dirtyDuringHydration = false;
  let suppressNextSetItem = false;
  let activeHydrationPromise: Promise<void> | null = null;
  let resolveActiveHydration: (() => void) | null = null;
  let activeFlushPromise: Promise<void> | null = null;
  let pendingOp: QueuedPersistOp | null = null;
  const flushWaiters: FlushWaiter[] = [];
  let lastSerializedResolvedInput: Record<string, Record<string, true>> | undefined;
  let lastSerializedPendingInput: Record<string, PendingReportReplyIntent[]> | undefined;
  let lastSerializedOutput: PersistedSubagentReportsState | undefined;
  let lastAcceptedState: PersistedSubagentReportsState | undefined;
  const clearedPendingKeysDuringHydration = new Set<string>();
  let readCurrentPersistedInputs: () => {
    resolvedReportIdsByScope: Record<string, Record<string, true>>;
    pendingReportRepliesByScope: Record<string, PendingReportReplyIntent[]>;
  } = () => ({ resolvedReportIdsByScope: {}, pendingReportRepliesByScope: {} });
  let rollbackUncommittedIntent: (
    scopeKey: string,
    match: PendingReportReplyMatch,
  ) => void = () => {};

  function hasDurablePendingReply(scopeKey: string, match: PendingReportReplyMatch): boolean {
    return (
      lastDurablePending?.[scopeKey]?.some((entry) => samePendingReplyMatch(entry, match)) ===
        true &&
      readCurrentPersistedInputs().pendingReportRepliesByScope[scopeKey]?.some((entry) =>
        samePendingReplyMatch(entry, match),
      ) === true
    );
  }

  function partializePersisted(
    resolvedByScope: Record<string, Record<string, true>>,
    pendingByScope: Record<string, PendingReportReplyIntent[]>,
  ): PersistedSubagentReportsState {
    if (
      lastSerializedResolvedInput === resolvedByScope &&
      lastSerializedPendingInput === pendingByScope &&
      lastSerializedOutput !== undefined
    ) {
      return lastSerializedOutput;
    }
    const serialized = serializePersistedState(resolvedByScope, pendingByScope);
    lastSerializedResolvedInput = resolvedByScope;
    lastSerializedPendingInput = pendingByScope;
    lastSerializedOutput = serialized;
    return serialized;
  }

  function settleWaiters(
    predicate: (waiter: FlushWaiter) => boolean,
    outcome: { ok: true } | { ok: false; error: unknown },
  ): void {
    for (let index = flushWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = flushWaiters[index]!;
      if (!predicate(waiter)) continue;
      flushWaiters.splice(index, 1);
      if (outcome.ok) {
        waiter.resolve();
      } else {
        waiter.onFailureRollback?.();
        waiter.reject(outcome.error);
      }
    }
  }

  function scheduleFlush(name: string): Promise<void> {
    if (activeFlushPromise) return activeFlushPromise;
    activeFlushPromise = (async () => {
      while (pendingOp !== null) {
        // Validated storage skips writes during a read. Don't count a skipped write as durable.
        if (pendingOp.kind === "write" && activeHydrationPromise !== null) {
          await activeHydrationPromise;
          continue;
        }
        const op = pendingOp;
        pendingOp = null;
        if (op.kind === "remove") {
          const resetError = new Error(
            "Subagent reports store was reset before pending reply persisted",
          );
          try {
            await validatedStorage.removeItem(name);
          } catch {
            // Best-effort removal on reset.
          } finally {
            settleWaiters((waiter) => waiter.minGeneration <= op.generation, {
              ok: false,
              error: resetError,
            });
          }
          continue;
        }
        const currentInputs = readCurrentPersistedInputs();
        const freshState = partializePersisted(
          currentInputs.resolvedReportIdsByScope,
          currentInputs.pendingReportRepliesByScope,
        );
        const freshValue: StorageValue<PersistedSubagentReportsState> = {
          state: freshState,
          version: op.value.version,
        };
        try {
          await validatedStorage.setItem(name, freshValue);
          if (op.resetGeneration === resetGeneration) {
            lastDurableWriteGeneration = Math.max(lastDurableWriteGeneration, op.generation);
            lastDurableResetGeneration = op.resetGeneration;
            lastDurablePending = freshState.pendingReportRepliesByScope;
            lastDurableResolved = freshState.resolvedReportIdsByScope;
            lastAcceptedState = freshState;
          }
          settleWaiters(
            (waiter) =>
              waiter.minGeneration <= op.generation &&
              waiter.resetGeneration === op.resetGeneration,
            { ok: true },
          );
          settleWaiters(
            (waiter) =>
              waiter.minGeneration <= op.generation &&
              waiter.resetGeneration !== op.resetGeneration,
            {
              ok: false,
              error: new Error("Subagent reports store was reset before pending reply persisted"),
            },
          );
        } catch (error) {
          lastAcceptedState = undefined;
          settleWaiters((waiter) => waiter.minGeneration <= op.generation, {
            ok: false,
            error,
          });
        }
      }
      if (flushWaiters.length > 0) {
        settleWaiters(() => true, {
          ok: false,
          error: new Error("Subagent reports persistence queue closed without committing intent"),
        });
      }
    })().finally(() => {
      activeFlushPromise = null;
      if (pendingOp !== null) {
        void scheduleFlush(name);
      }
    });
    return activeFlushPromise;
  }

  function waitForDurableGeneration(
    targetGeneration: number,
    startResetGen: number,
    onFailureRollback?: () => void,
  ): Promise<void> {
    if (
      lastDurableResetGeneration === startResetGen &&
      lastDurableWriteGeneration >= targetGeneration
    ) {
      return Promise.resolve();
    }
    const needsEnqueue =
      pendingOp === null || pendingOp.kind !== "write" || pendingOp.generation < targetGeneration;
    if (needsEnqueue) {
      const currentInputs = readCurrentPersistedInputs();
      enqueueWrite(SUBAGENT_REPORTS_STORAGE_KEY, {
        state: partializePersisted(
          currentInputs.resolvedReportIdsByScope,
          currentInputs.pendingReportRepliesByScope,
        ),
        version: SUBAGENT_REPORTS_STORE_VERSION,
      });
    }
    return new Promise<void>((resolve, reject) => {
      flushWaiters.push({
        minGeneration: targetGeneration,
        resetGeneration: startResetGen,
        resolve,
        reject,
        onFailureRollback,
      });
      void scheduleFlush(SUBAGENT_REPORTS_STORAGE_KEY);
    });
  }

  function enqueueWrite(name: string, value: StorageValue<PersistedSubagentReportsState>): void {
    lastAcceptedState = value.state;
    pendingOp = {
      kind: "write",
      generation: writeGeneration,
      resetGeneration,
      value,
    };
    void scheduleFlush(name);
  }

  const guardedStorage: PersistStorage<PersistedSubagentReportsState> = {
    getItem: async (name) => {
      const startResetGen = resetGeneration;
      const loaded = await validatedStorage.getItem(name);
      if (resetGeneration !== startResetGen) return null;
      lastDurableResolved = loaded?.state.resolvedReportIdsByScope;
      return loaded;
    },
    setItem: (name, value) => {
      if (suppressNextSetItem) return;
      if (value.state === lastAcceptedState) return;
      if (isHydrating) {
        dirtyDuringHydration = true;
        return;
      }
      enqueueWrite(name, value);
    },
    removeItem: (name) => {
      pendingOp = { kind: "remove", generation: writeGeneration, resetGeneration };
      return scheduleFlush(name);
    },
  };

  return create<SubagentReportsStoreState>()(
    persist<SubagentReportsStoreState, [], [], PersistedSubagentReportsState>(
      (set, get) => {
        readCurrentPersistedInputs = () => ({
          resolvedReportIdsByScope: get().resolvedReportIdsByScope,
          pendingReportRepliesByScope: get().pendingReportRepliesByScope,
        });
        rollbackUncommittedIntent = (scopeKey, match) => {
          suppressNextSetItem = true;
          try {
            set((state) => {
              const current = state.pendingReportRepliesByScope[scopeKey];
              if (!current) return state;
              const remaining = current.filter((entry) => !samePendingReplyMatch(entry, match));
              if (remaining.length === current.length) return state;
              const nextPending = { ...state.pendingReportRepliesByScope };
              if (remaining.length > 0) nextPending[scopeKey] = remaining;
              else delete nextPending[scopeKey];
              return { pendingReportRepliesByScope: nextPending };
            });
          } finally {
            suppressNextSetItem = false;
          }
          lastSerializedPendingInput = undefined;
          lastSerializedOutput = undefined;
          lastAcceptedState = undefined;
        };
        return {
          scopes: {},
          summaryByScope: {},
          readReportIdsByScope: {},
          resolvedReportIdsByScope: {},
          pendingReportRepliesByScope: {},
          inFlightReportReplies: {},
          pendingHighlightByScope: {},

          setSortBy: (scopeKey, sortBy) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              if (
                current.sortBy === sortBy &&
                current.groupPages.confirmation === 1 &&
                current.groupPages.proposal === 1 &&
                current.groupPages.finding === 1 &&
                current.tabScrollOffsets.confirmations === 0 &&
                current.tabScrollOffsets.conclusions === 0 &&
                !hasAnySurfaceTabAnchors(current.tabPageAnchorsBySurface)
              ) {
                return state;
              }
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    sortBy,
                    groupPages: { ...DEFAULT_SUBAGENT_REPORT_PAGES },
                    tabPageAnchorsBySurface: { rail: {}, drawer: {} },
                    tabScrollOffsets: { ...DEFAULT_SUBAGENT_REPORT_TAB_SCROLL_OFFSETS },
                  },
                },
              };
            }),

          setActiveTab: (scopeKey, tab) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              if (current.activeTab === tab) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    activeTab: tab,
                  },
                },
              };
            }),

          setTabScrollOffset: (scopeKey, tab, offset) =>
            set((state) => {
              const normalized = Math.max(0, Math.round(Number.isFinite(offset) ? offset : 0));
              const current = getScope(state.scopes, scopeKey);
              if (current.tabScrollOffsets[tab] === normalized) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    tabScrollOffsets: {
                      ...current.tabScrollOffsets,
                      [tab]: normalized,
                    },
                  },
                },
              };
            }),

          setSurfaceTabPageAnchor: (scopeKey, surface, tab, anchor) =>
            set((state) => {
              const normalized = normalizeTabPageAnchor(anchor);
              const current = getScope(state.scopes, scopeKey);
              const currentSurface = current.tabPageAnchorsBySurface[surface];
              if (areTabPageAnchorsEqual(currentSurface[tab], normalized)) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    tabPageAnchorsBySurface: {
                      ...current.tabPageAnchorsBySurface,
                      [surface]: {
                        ...currentSurface,
                        [tab]: normalized,
                      },
                    },
                  },
                },
              };
            }),

          setSurfaceTabPageAnchors: (scopeKey, surface, anchors) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              const currentSurface = current.tabPageAnchorsBySurface[surface];
              let changed = false;
              const nextSurface: SubagentReportSurfaceTabAnchors = { ...currentSurface };
              for (const tab of ["confirmations", "conclusions"] as const) {
                const candidate = anchors[tab];
                if (!candidate) continue;
                const normalized = normalizeTabPageAnchor(candidate);
                if (!areTabPageAnchorsEqual(currentSurface[tab], normalized)) {
                  nextSurface[tab] = normalized;
                  changed = true;
                }
              }
              if (!changed) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    tabPageAnchorsBySurface: {
                      ...current.tabPageAnchorsBySurface,
                      [surface]: nextSurface,
                    },
                  },
                },
              };
            }),

          setGroupPage: (scopeKey, kind, page) =>
            set((state) => {
              const normalized = Math.max(1, Math.floor(Number.isFinite(page) ? page : 1));
              const current = getScope(state.scopes, scopeKey);
              const tab = mapReportKindToDirectoryTab(kind);
              if (current.groupPages[kind] === normalized) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    groupPages: {
                      ...current.groupPages,
                      [kind]: normalized,
                    },
                    tabScrollOffsets:
                      current.tabScrollOffsets[tab] === 0
                        ? current.tabScrollOffsets
                        : { ...current.tabScrollOffsets, [tab]: 0 },
                  },
                },
              };
            }),

          syncClampedPages: (scopeKey, clamped) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              if (
                current.groupPages.confirmation === clamped.confirmation &&
                current.groupPages.proposal === clamped.proposal &&
                current.groupPages.finding === clamped.finding
              ) {
                return state;
              }
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    groupPages: { ...clamped },
                  },
                },
              };
            }),

          toggleGroupCollapsed: (scopeKey, kind) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    collapsedGroups: {
                      ...current.collapsedGroups,
                      [kind]: !current.collapsedGroups[kind],
                    },
                  },
                },
              };
            }),

          setActiveReportId: (scopeKey, reportId) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              if (current.activeReportId === reportId) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    activeReportId: reportId,
                  },
                },
              };
            }),

          setActiveReportAndPage: (scopeKey, reportId, kind, page) =>
            set((state) => {
              const normalized = Math.max(1, Math.floor(page));
              const current = getScope(state.scopes, scopeKey);
              if (current.activeReportId === reportId && current.groupPages[kind] === normalized) {
                return state;
              }
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    activeReportId: reportId,
                    groupPages:
                      current.groupPages[kind] === normalized
                        ? current.groupPages
                        : { ...current.groupPages, [kind]: normalized },
                  },
                },
              };
            }),

          setDrawerOpen: (scopeKey, open) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              if (current.drawerOpen === open) return state;
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    drawerOpen: open,
                  },
                },
              };
            }),

          toggleDrawer: (scopeKey) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    drawerOpen: !current.drawerOpen,
                  },
                },
              };
            }),

          setRailCollapsed: (scopeKey, collapsed) =>
            set((state) => {
              const current = getScope(state.scopes, scopeKey);
              if (current.railCollapsed === collapsed && (collapsed || !current.drawerOpen)) {
                return state;
              }
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    railCollapsed: collapsed,
                    drawerOpen: collapsed ? current.drawerOpen : false,
                  },
                },
              };
            }),

          toggleDirectoryVisibility: (scopeKey) =>
            set((state) => {
              const summary = state.summaryByScope[scopeKey];
              if (!summary || summary.totalCount === 0) return state;
              const current = getScope(state.scopes, scopeKey);
              if (current.drawerOpen) {
                return {
                  scopes: {
                    ...state.scopes,
                    [scopeKey]: {
                      ...current,
                      drawerOpen: false,
                    },
                  },
                };
              }
              const canDockWideRail = summary.canDockWideRail ?? summary.isWideRailDocked;
              if (canDockWideRail) {
                const nextCollapsed = summary.isWideRailDocked || !current.railCollapsed;
                return {
                  scopes: {
                    ...state.scopes,
                    [scopeKey]: {
                      ...current,
                      railCollapsed: nextCollapsed,
                      drawerOpen: false,
                    },
                  },
                };
              }
              return {
                scopes: {
                  ...state.scopes,
                  [scopeKey]: {
                    ...current,
                    drawerOpen: true,
                  },
                },
              };
            }),

          markReportRead: (scopeKey, reportId) =>
            set((state) => {
              if (!scopeKey.trim() || !reportId) return state;
              const existing = state.readReportIdsByScope[scopeKey];
              if (existing?.[reportId]) return state;
              return {
                readReportIdsByScope: {
                  ...state.readReportIdsByScope,
                  [scopeKey]: {
                    ...existing,
                    [reportId]: true,
                  },
                },
              };
            }),

          markReportResolvedByReply: (scopeKey, reportId) => {
            if (!scopeKey.trim() || !isLocallyPersistableReportId(reportId)) return false;
            const resolvedByScope = get().resolvedReportIdsByScope;
            const existing = resolvedByScope[scopeKey];
            if (existing?.[reportId]) return false;
            writeGeneration += 1;
            const boundedIds = boundCanonicalReportIds([...Object.keys(existing ?? {}), reportId]);
            set({
              resolvedReportIdsByScope: boundScopedRecords({
                ...resolvedByScope,
                [scopeKey]: toRecordFromIds(boundedIds),
              }),
            });
            return true;
          },

          persistReportResolvedByReply: async (scopeKey, reportId) => {
            const startResetGen = resetGeneration;
            await activeHydrationPromise;
            if (resetGeneration !== startResetGen) return false;
            get().markReportResolvedByReply(scopeKey, reportId);
            if (get().resolvedReportIdsByScope[scopeKey]?.[reportId] !== true) return false;
            await waitForDurableGeneration(writeGeneration, startResetGen);
            return (
              resetGeneration === startResetGen &&
              lastDurableResolved?.[scopeKey]?.includes(reportId) === true
            );
          },

          recordPendingReportReply: (intent) => {
            const normalized = normalizePendingReportReplyIntent(intent);
            if (!normalized) return false;
            const scopeKey = buildSubagentReportScopeKey(normalized);
            const stateSnapshot = get();
            if (stateSnapshot.resolvedReportIdsByScope[scopeKey]?.[normalized.reportId]) {
              return false;
            }
            const currentEntries = stateSnapshot.pendingReportRepliesByScope[scopeKey] ?? [];
            const exactExisting = currentEntries.find((entry) =>
              samePendingReplyMatch(entry, normalized),
            );
            if (
              exactExisting ||
              !hasPendingReplyCapacity(stateSnapshot.pendingReportRepliesByScope, scopeKey)
            ) {
              return false;
            }
            writeGeneration += 1;
            let recorded = false;
            set((state) => {
              if (state.resolvedReportIdsByScope[scopeKey]?.[normalized.reportId]) return state;
              const existingEntries = state.pendingReportRepliesByScope[scopeKey] ?? [];
              if (existingEntries.some((entry) => samePendingReplyMatch(entry, normalized))) {
                return state;
              }
              const conflicting = existingEntries.some(
                (entry) =>
                  entry.targetAgentId === normalized.targetAgentId &&
                  entry.clientMessageId === normalized.clientMessageId &&
                  entry.reportId !== normalized.reportId,
              );
              if (conflicting) return state;
              recorded = true;
              return {
                pendingReportRepliesByScope: {
                  ...state.pendingReportRepliesByScope,
                  [scopeKey]: [...existingEntries, normalized],
                },
              };
            });
            return recorded;
          },

          persistPendingReportReply: async (intent) => {
            const normalized = normalizePendingReportReplyIntent(intent);
            if (!normalized) {
              throw new Error("Invalid pending report reply intent");
            }
            for (;;) {
              const hydration = activeHydrationPromise;
              if (hydration === null) break;
              await hydration;
            }
            const scopeKey = buildSubagentReportScopeKey(normalized);
            const snapshot = get();
            if (snapshot.resolvedReportIdsByScope[scopeKey]?.[normalized.reportId]) {
              return false;
            }
            const currentEntries = snapshot.pendingReportRepliesByScope[scopeKey] ?? [];
            const conflicting = currentEntries.some(
              (entry) =>
                entry.targetAgentId === normalized.targetAgentId &&
                entry.clientMessageId === normalized.clientMessageId &&
                entry.reportId !== normalized.reportId,
            );
            if (conflicting) {
              throw new Error("Conflicting pending report reply binding for messageId");
            }
            const startResetGen = resetGeneration;
            const exactExisting = currentEntries.some((entry) =>
              samePendingReplyMatch(entry, normalized),
            );
            if (
              !exactExisting &&
              !hasPendingReplyCapacity(snapshot.pendingReportRepliesByScope, scopeKey)
            ) {
              throw new Error(
                "Pending report reply capacity reached. Try again after a reply is confirmed.",
              );
            }
            if (
              exactExisting &&
              hasDurablePendingReply(scopeKey, normalized) &&
              lastDurableResetGeneration === startResetGen &&
              lastDurableWriteGeneration >= writeGeneration &&
              pendingOp === null &&
              activeFlushPromise === null
            ) {
              return true;
            }

            writeGeneration += 1;
            const targetGeneration = writeGeneration;

            if (!exactExisting) {
              set({
                pendingReportRepliesByScope: {
                  ...snapshot.pendingReportRepliesByScope,
                  [scopeKey]: [...currentEntries, normalized],
                },
              });
            }

            await waitForDurableGeneration(
              targetGeneration,
              startResetGen,
              !exactExisting
                ? () => {
                    if (resetGeneration === startResetGen) {
                      rollbackUncommittedIntent(scopeKey, normalized);
                    }
                  }
                : undefined,
            );
            if (
              resetGeneration !== startResetGen ||
              !hasDurablePendingReply(scopeKey, normalized)
            ) {
              throw new Error("Pending report reply binding was not retained in storage");
            }
            return true;
          },

          clearPendingReportReply: (scopeKey, match) => {
            if (!scopeKey.trim()) return false;
            const normalizedMatch = normalizePendingReportReplyMatch(match);
            if (!normalizedMatch) return false;
            if (isHydrating) {
              clearedPendingKeysDuringHydration.add(
                buildPendingReportReplyKey(scopeKey, normalizedMatch),
              );
              dirtyDuringHydration = true;
            }
            const existing = get().pendingReportRepliesByScope[scopeKey];
            if (!existing?.some((entry) => samePendingReplyMatch(entry, normalizedMatch))) {
              return false;
            }
            writeGeneration += 1;
            set((state) => {
              const current = state.pendingReportRepliesByScope[scopeKey];
              if (!current) return state;
              const remaining = current.filter(
                (entry) => !samePendingReplyMatch(entry, normalizedMatch),
              );
              if (remaining.length === current.length) return state;
              const nextPending = { ...state.pendingReportRepliesByScope };
              if (remaining.length > 0) nextPending[scopeKey] = remaining;
              else delete nextPending[scopeKey];
              return { pendingReportRepliesByScope: nextPending };
            });
            return true;
          },

          resolvePendingReportReply: (scopeKey, match) => {
            if (!scopeKey.trim()) return false;
            const normalizedMatch = normalizePendingReportReplyMatch(match);
            if (!normalizedMatch) return false;
            const { reportId } = normalizedMatch;
            if (isHydrating) {
              clearedPendingKeysDuringHydration.add(
                buildPendingReportReplyKey(scopeKey, normalizedMatch),
              );
              dirtyDuringHydration = true;
            }
            const snapshot = get();
            const alreadyResolved =
              snapshot.resolvedReportIdsByScope[scopeKey]?.[reportId] === true;
            const currentPending = snapshot.pendingReportRepliesByScope[scopeKey];
            const hasPendingToDrop =
              currentPending?.some((entry) => samePendingReplyMatch(entry, normalizedMatch)) ??
              false;
            if (alreadyResolved && !hasPendingToDrop) return false;
            writeGeneration += 1;
            set((state) => {
              const currentScope = state.resolvedReportIdsByScope[scopeKey];
              const pendingEntries = state.pendingReportRepliesByScope[scopeKey];
              const remainingPending = pendingEntries?.filter(
                (entry) => !samePendingReplyMatch(entry, normalizedMatch),
              );
              const pendingChanged =
                pendingEntries !== undefined &&
                remainingPending !== undefined &&
                remainingPending.length !== pendingEntries.length;
              if (currentScope?.[reportId] && !pendingChanged) return state;

              let nextResolvedScopes = state.resolvedReportIdsByScope;
              if (!currentScope?.[reportId]) {
                const boundedIds = boundCanonicalReportIds([
                  ...(currentScope ? Object.keys(currentScope) : []),
                  reportId,
                ]);
                nextResolvedScopes = boundScopedRecords({
                  ...state.resolvedReportIdsByScope,
                  [scopeKey]: toRecordFromIds(boundedIds),
                });
              }

              if (!pendingChanged) {
                return { resolvedReportIdsByScope: nextResolvedScopes };
              }
              const nextPendingScopes = { ...state.pendingReportRepliesByScope };
              if (remainingPending.length > 0) {
                nextPendingScopes[scopeKey] = remainingPending;
              } else {
                delete nextPendingScopes[scopeKey];
              }
              return {
                resolvedReportIdsByScope: nextResolvedScopes,
                pendingReportRepliesByScope: nextPendingScopes,
              };
            });
            return true;
          },

          beginInFlightReportReply: (scopeKey, match) => {
            const key = buildPendingReportReplyKey(scopeKey, match);
            set((state) => ({
              inFlightReportReplies: {
                ...state.inFlightReportReplies,
                [key]: (state.inFlightReportReplies[key] ?? 0) + 1,
              },
            }));
          },

          endInFlightReportReply: (scopeKey, match) => {
            const key = buildPendingReportReplyKey(scopeKey, match);
            set((state) => {
              const count = state.inFlightReportReplies[key] ?? 0;
              if (count <= 0) return state;
              const next = { ...state.inFlightReportReplies };
              if (count === 1) delete next[key];
              else next[key] = count - 1;
              return { inFlightReportReplies: next };
            });
          },

          setPendingHighlight: (scopeKey, target) =>
            set((state) => {
              const existing = state.pendingHighlightByScope[scopeKey] ?? null;
              if (existing === target) return state;
              return {
                pendingHighlightByScope: {
                  ...state.pendingHighlightByScope,
                  [scopeKey]: target,
                },
              };
            }),

          consumePendingHighlight: (scopeKey) => {
            const target = get().pendingHighlightByScope[scopeKey] ?? null;
            if (!target) return null;
            set((state) => ({
              pendingHighlightByScope: {
                ...state.pendingHighlightByScope,
                [scopeKey]: null,
              },
            }));
            return target;
          },

          publishSummary: (scopeKey, summary) =>
            set((state) => {
              const existing = state.summaryByScope[scopeKey];
              if (
                existing &&
                existing.totalCount === summary.totalCount &&
                existing.warningCount === summary.warningCount &&
                existing.unreadCount === summary.unreadCount &&
                existing.isWideRailDocked === summary.isWideRailDocked &&
                existing.canDockWideRail === summary.canDockWideRail
              ) {
                return state;
              }
              return {
                summaryByScope: {
                  ...state.summaryByScope,
                  [scopeKey]: summary,
                },
              };
            }),

          clearSummary: (scopeKey) =>
            set((state) => {
              if (!(scopeKey in state.summaryByScope)) return state;
              const next = { ...state.summaryByScope };
              delete next[scopeKey];
              return { summaryByScope: next };
            }),

          waitForPersistence: async () => {
            for (;;) {
              const hydration = activeHydrationPromise;
              if (hydration !== null) {
                await hydration;
                continue;
              }
              const flush =
                activeFlushPromise ??
                (pendingOp !== null ? scheduleFlush(SUBAGENT_REPORTS_STORAGE_KEY) : null);
              if (flush === null) break;
              await flush;
            }
          },

          resetAll: () => {
            resetGeneration += 1;
            lastDurablePending = undefined;
            lastDurableResolved = undefined;
            writeGeneration += 1;
            dirtyDuringHydration = false;
            clearedPendingKeysDuringHydration.clear();
            const emptyResolved: Record<string, Record<string, true>> = {};
            const emptyPending: Record<string, PendingReportReplyIntent[]> = {};
            suppressNextSetItem = true;
            try {
              set({
                scopes: {},
                summaryByScope: {},
                readReportIdsByScope: {},
                resolvedReportIdsByScope: emptyResolved,
                pendingReportRepliesByScope: emptyPending,
                inFlightReportReplies: {},
                pendingHighlightByScope: {},
              });
            } finally {
              suppressNextSetItem = false;
            }
            lastSerializedResolvedInput = undefined;
            lastSerializedPendingInput = undefined;
            lastSerializedOutput = undefined;
            lastAcceptedState = partializePersisted(emptyResolved, emptyPending);
            pendingOp = { kind: "remove", generation: writeGeneration, resetGeneration };
            void scheduleFlush(SUBAGENT_REPORTS_STORAGE_KEY);
          },
        };
      },
      {
        name: SUBAGENT_REPORTS_STORAGE_KEY,
        version: SUBAGENT_REPORTS_STORE_VERSION,
        storage: guardedStorage,
        partialize: (state) =>
          partializePersisted(state.resolvedReportIdsByScope, state.pendingReportRepliesByScope),
        merge: (persistedState, currentState) => {
          const validPersisted =
            resetGeneration === activeHydrationStartResetGen
              ? (persistedState as PersistedSubagentReportsState | undefined)
              : undefined;
          const resolvedReportIdsByScope = mergeResolvedScopes(
            validPersisted,
            currentState.resolvedReportIdsByScope,
          );
          const pendingReportRepliesByScope = mergePendingScopes(
            validPersisted,
            currentState.pendingReportRepliesByScope,
            clearedPendingKeysDuringHydration,
          );
          return {
            ...currentState,
            resolvedReportIdsByScope,
            pendingReportRepliesByScope,
          };
        },
        onRehydrateStorage: () => {
          resolveActiveHydration?.();
          const myHydrationToken = ++hydrationToken;
          activeHydrationToken = myHydrationToken;
          activeHydrationStartResetGen = resetGeneration;
          isHydrating = true;
          let resolveHydration: (() => void) | undefined;
          const hydrationPromise = new Promise<void>((resolve) => {
            resolveHydration = resolve;
          });
          activeHydrationPromise = hydrationPromise;
          resolveActiveHydration = resolveHydration ?? null;
          return (rehydratedState) => {
            try {
              if (myHydrationToken !== activeHydrationToken) return;
              isHydrating = false;
              clearedPendingKeysDuringHydration.clear();
              const currentInputs = readCurrentPersistedInputs();
              const currentResolved =
                rehydratedState?.resolvedReportIdsByScope ?? currentInputs.resolvedReportIdsByScope;
              const currentPending =
                rehydratedState?.pendingReportRepliesByScope ??
                currentInputs.pendingReportRepliesByScope;
              const serialized = partializePersisted(currentResolved, currentPending);
              if (dirtyDuringHydration) {
                dirtyDuringHydration = false;
                enqueueWrite(SUBAGENT_REPORTS_STORAGE_KEY, {
                  state: serialized,
                  version: SUBAGENT_REPORTS_STORE_VERSION,
                });
              } else {
                lastAcceptedState = serialized;
              }
            } finally {
              if (activeHydrationPromise === hydrationPromise) {
                activeHydrationPromise = null;
                resolveActiveHydration = null;
              }
              resolveHydration?.();
            }
          };
        },
      },
    ),
  );
}

export const useSubagentReportsStore = createSubagentReportsStore();

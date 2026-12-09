import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import type {
  TopicThreadEntry,
  WorkspaceTopicReadOutput,
  WorkspaceTopicReadSummary,
} from "@getpaseo/protocol/messages";
import { CHAT_COLUMN_BASE_GUTTER } from "@/chat-rail/gutters";
import { getStreamItemMessageId, type AssistantMessageItem, type StreamItem } from "@/types/stream";
import { getAgentMessage } from "../agent-interactions";
import { extractSubagentPreviewText, resolveSourceDisplayTitle } from "../reply-quote";

export type SubagentReportSortMode = "lastActive" | "created";
export type SubagentReportDirectoryTab = "confirmations" | "conclusions";
export type SubagentReportEntrySource = "subagent_report" | "main_output";

export const SUBAGENT_REPORT_KIND_ORDER: readonly AgentReportKind[] = [
  "confirmation",
  "proposal",
  "finding",
];
export const SUBAGENT_REPORT_TAB_ORDER: readonly SubagentReportDirectoryTab[] = [
  "confirmations",
  "conclusions",
];

/**
 * Adaptive left rail width (`204–224px`, never exceeding `228px`) paired with practical desktop
 * docking:
 * - `ChatOutlineRail` lives on the right edge, so the docked report rail always sits flush with
 *   the left margin (`railLeft = 12px`).
 * - Requires at least `960px` of panel width after subtracting any active right-edge `outlineInset`,
 *   plus `>= 640px` remaining for the readable content column after deducting both the left rail
 *   (`railEnd`) and the right gutter (`CHAT_COLUMN_BASE_GUTTER + outlineInset`).
 * - `resolveChatColumnGutters` keeps both gutters at their exact clearance bounds whenever the
 *   left rail is docked so the stream, top prompt bar, tracks, and bottom composer align cleanly
 *   and center within the remaining lane without overlapping either rail or overflowing right.
 */
export const SUBAGENT_REPORT_RAIL_MIN_WIDTH = 204;
export const SUBAGENT_REPORT_RAIL_MAX_WIDTH = 224;
export const SUBAGENT_REPORT_RAIL_WIDTH = SUBAGENT_REPORT_RAIL_MIN_WIDTH;
export const SUBAGENT_REPORT_RAIL_GAP = 12;
export const SUBAGENT_REPORT_RAIL_LEFT = 12;
export const SUBAGENT_REPORT_MIN_DOCK_AVAILABLE_WIDTH = 960;
export const SUBAGENT_REPORT_MIN_CONTENT_WIDTH = 640;

const AGENT_MESSAGE_CALL_ID_PREFIX = "paseo-agent-message:";
const CANONICAL_REPORT_PREFIX = "report:";
const CANONICAL_STREAM_PREFIX = "stream:";
const CANONICAL_THREAD_PREFIX = "thread:";
const CANONICAL_MAIN_OUTPUT_PREFIX = "main-output:";
const MULTI_TURN_DELTA_MS = 60_000;

export interface CanonicalSubagentReportIdInput {
  reportCorrelationId?: string | null;
  sourceServerId?: string | null;
  sourceAgentId?: string | null;
  sourceMessageId?: string | null;
  streamItemId?: string | null;
  threadEntryId?: string | null;
}

export interface BoundReplyQuoteCandidate {
  kind?: string;
  reportId?: string;
  sourceMessageId?: string;
}

export interface BoundReplySegment {
  text: string;
  attachments?: readonly BoundReplyQuoteCandidate[];
}

export interface ResolveBoundReplyReportIdInput {
  text: string;
  attachments?: readonly BoundReplyQuoteCandidate[];
  /** Client metadata from an inlined burst. A legacy bare ID cannot establish a reply. */
  boundReportId?: string;
  burstParts?: readonly BoundReplySegment[];
}

export interface SubagentReportAgentMeta {
  title?: string | null;
  createdAtMs?: number | null;
}

export interface SubagentReportEntry {
  /** Stable canonical ID scoped within this Main Session. */
  id: string;
  /** Distinguishes authoritative formal Main Control outputs from raw subagent reports. */
  entrySource?: SubagentReportEntrySource;
  /** Authoritative `summary.entries[].entryId` for formal Main Control outputs; never set on raw subagent reports. */
  readEntryId?: string;
  savedPreview?: string;
  reportCorrelationId?: string;
  reportKind: AgentReportKind;
  sourceAgentId: string;
  sourceServerId: string;
  sourceAgentTitle: string;
  title: string;
  sourceMessageId?: string;
  streamItemId?: string;
  streamMessageId?: string;
  threadEntryId?: string;
  threadEntrySeq?: number;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  epoch: string | null;
  seq: number | null;
  reportCreatedAtMs: number;
  reportLastActiveAtMs: number;
  isMultiTurn: boolean;
  /** True ONLY for formal Main Control outputs present in authoritative `summary.unreadEntryIds`. Raw subagent reports are never unread/green. */
  isUnread?: boolean;
  /** True only after this exact report was genuinely read in viewport. Keeps item in directory. */
  isRead: boolean;
  /** True only after a deterministically bound & succeeded user text reply resolved this confirmation. */
  isResolved: boolean;
  /** True only for unhandled `confirmation` reports. */
  hasWarning: boolean;
  /** Deterministic tie-breaker when timestamps match. */
  orderIndex: number;
}

export interface SubagentReportGroup {
  kind: AgentReportKind;
  items: SubagentReportEntry[];
  warningCount: number;
  unreadCount?: number;
}

export interface SubagentReportTabSection {
  tab: SubagentReportDirectoryTab;
  items: SubagentReportEntry[];
  warningCount: number;
  unreadCount: number;
}

export interface SubagentReportGroupPageSlice {
  page: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
  total: number;
  items: SubagentReportEntry[];
  showPager: boolean;
}

export interface SubagentReportDynamicPageMetrics {
  /** Actual constrained list viewport height (`H`) in CSS pixels / logical points. */
  availableHeight: number;
  /** Total vertical padding inside the list scroll container (`P`). */
  verticalPadding: number;
  /** Vertical gap between adjacent rows (`G`). */
  rowGap: number;
  /** Single report row height (`R`). */
  rowHeight: number;
  /**
   * Vertical height reserved for the pager including its own spacing (`F`),
   * such that `k` rows + pager fit inside `H` iff `P + k * (R + G) + F <= H`.
   */
  pagerHeight: number;
}

export interface SubagentReportDynamicPageCapacity {
  /** Max items that fit without rendering the pager: `floor((H - P + G) / (R + G))`. */
  maxItemsWithoutPager: number;
  /** Items per page when pagination is active: `max(1, floor((H - P - F) / (R + G)))`. */
  pageSizeWithPager: number;
}

export interface ResolveAnchoredReportPageInput {
  items: readonly Pick<SubagentReportEntry, "id">[];
  anchorReportId: string | null;
  anchorIndex: number;
  capacity: SubagentReportDynamicPageCapacity;
}

export interface SubagentReportLocation {
  kind: AgentReportKind;
  page: number;
  totalPages: number;
  index: number;
}

export interface ProjectSubagentReportsInput {
  serverId: string;
  mainAgentId?: string;
  items: readonly StreamItem[];
  threadEntries?: readonly TopicThreadEntry[];
  /** Authoritative Main Control formal outputs & unread IDs from `workspace.topic_read`. */
  topicReadSummary?: WorkspaceTopicReadSummary | null;
  /** Current authoritative timeline epoch used to validate stable timeline anchor binding. */
  timelineEpoch?: string | null;
  /** Per-scope single-report read records (keyed by canonical report ID). */
  readReportIds?: Readonly<Record<string, true>>;
  /** Per-scope single-report bound-reply resolution records (keyed by canonical report ID only). */
  resolvedReportIds?: Readonly<Record<string, true>>;
  readAgentMeta?: (serverId: string, agentId: string) => SubagentReportAgentMeta | undefined;
  fallbackSenderTitle?: string;
  fallbackMainControlTitle?: string;
}

interface RawReportDraft {
  id: string;
  reportCorrelationId?: string;
  reportKind: AgentReportKind;
  sourceAgentId: string;
  sourceServerId: string;
  rawSenderTitle?: string;
  text: string;
  sourceMessageId?: string;
  streamItemId?: string;
  streamMessageId?: string;
  threadEntryId?: string;
  threadEntrySeq?: number;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  epoch: string | null;
  seq: number | null;
  explicitCreatedAtMs: number | null;
  explicitLastActiveAtMs: number | null;
  recordTimestampMs: number;
  orderIndex: number;
}

export function normalizeReportSourceMessageId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith(AGENT_MESSAGE_CALL_ID_PREFIX)) {
    const stripped = trimmed.slice(AGENT_MESSAGE_CALL_ID_PREFIX.length).trim();
    return stripped || undefined;
  }
  return trimmed;
}

function normalizeReportCorrelationId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readReportCorrelationId(value: object | null | undefined): string | undefined {
  if (!value || !("reportCorrelationId" in value)) return undefined;
  return normalizeReportCorrelationId(
    (value as { readonly reportCorrelationId?: unknown }).reportCorrelationId,
  );
}

/**
 * Builds an exact canonical report ID. Uses structured `reportCorrelationId` when present,
 * otherwise falls back to the exact saved row ID; source provenance alone is never used.
 */
export function buildCanonicalSubagentReportId(
  input: CanonicalSubagentReportIdInput,
): string | undefined {
  const reportCorrelationId = normalizeReportCorrelationId(input.reportCorrelationId);
  if (reportCorrelationId) return `${CANONICAL_REPORT_PREFIX}${reportCorrelationId}`;
  const streamItemId = input.streamItemId?.trim();
  if (streamItemId) return `${CANONICAL_STREAM_PREFIX}${streamItemId}`;
  const threadEntryId = input.threadEntryId?.trim();
  if (threadEntryId) return `${CANONICAL_THREAD_PREFIX}${threadEntryId}`;
  return undefined;
}

export function isMainOutputReportId(value: string | undefined | null): value is string {
  if (typeof value !== "string" || !value.startsWith(CANONICAL_MAIN_OUTPUT_PREFIX)) return false;
  const suffix = value.slice(CANONICAL_MAIN_OUTPUT_PREFIX.length);
  return suffix.length > 0 && suffix === suffix.trim();
}

export function isCanonicalSubagentReportId(value: string | undefined | null): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  for (const prefix of [
    CANONICAL_REPORT_PREFIX,
    CANONICAL_STREAM_PREFIX,
    CANONICAL_THREAD_PREFIX,
    CANONICAL_MAIN_OUTPUT_PREFIX,
  ]) {
    if (value.startsWith(prefix)) {
      const suffix = value.slice(prefix.length);
      return suffix.length > 0 && suffix === suffix.trim();
    }
  }
  return false;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveTopicKeyFromRefs(refs: {
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
}): string | undefined {
  if (refs.topicKey) return refs.topicKey;
  if (refs.taskId) return `task:${refs.taskId}`;
  if (refs.rootMessageId) return `msg:${refs.rootMessageId}`;
  return undefined;
}

function extractUniqueCanonicalQuoteReportId(
  attachments: readonly BoundReplyQuoteCandidate[] | undefined,
): string | null {
  let singleReportId: string | null = null;
  for (const attachment of attachments ?? []) {
    if (attachment.kind !== "quote") continue;
    // Plain quotes without a `reportId` may coexist with a single bound report quote.
    if (attachment.reportId === undefined) continue;
    if (!isCanonicalSubagentReportId(attachment.reportId)) return null;
    if (singleReportId === null) {
      singleReportId = attachment.reportId;
    } else if (singleReportId !== attachment.reportId) {
      return null;
    }
  }
  return singleReportId;
}

/**
 * Extracts a single exact canonical subagent report ID from pre-burst reply parts.
 * Returns `null` unless at least one part has non-empty user text and every quote attachment
 * across the submission refers to the exact same canonical `reportId`.
 */
export function resolveBoundReplyReportIdFromParts(
  parts: readonly BoundReplySegment[],
): string | null {
  if (parts.length === 0) return null;
  const hasReplyText = parts.some((part) => part.text.trim().length > 0);
  if (!hasReplyText) return null;
  const allQuotes: BoundReplyQuoteCandidate[] = [];
  for (const part of parts) {
    if (!part.attachments?.length) continue;
    for (const attachment of part.attachments) {
      if (attachment.kind === "quote") allQuotes.push(attachment);
    }
  }
  return extractUniqueCanonicalQuoteReportId(allQuotes);
}

/**
 * Carry the quote relationship through the existing client-only string field after
 * burst formatting removes the quote attachments. The binding belongs to this exact text.
 */
export function createInlinedReportReplyBinding(
  text: string,
  parts: readonly BoundReplySegment[],
): string | undefined {
  const reportId = resolveBoundReplyReportIdFromParts(parts);
  return text.trim() && reportId ? JSON.stringify([reportId, text.trim()]) : undefined;
}

function readInlinedReportReplyBinding(text: string, binding: string | undefined): string | null {
  if (!binding?.startsWith("[")) return null;
  try {
    const value: unknown = JSON.parse(binding);
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      isCanonicalSubagentReportId(value[0]) &&
      value[1] === text.trim()
    ) {
      return value[0];
    }
  } catch {
    // Treat malformed client metadata as unbound.
  }
  return null;
}

/**
 * Resolves at most one exact canonical subagent report ID from structured submission metadata.
 * Never parses or trusts user message text; fails closed on empty text, forged quotes,
 * ambiguous `sourceMessageId`-only quotes, or multi-report combined quotes.
 */
export function resolveBoundReplyReportId(input: ResolveBoundReplyReportIdInput): string | null {
  if (!input.text.trim()) return null;
  const inlinedId = readInlinedReportReplyBinding(input.text, input.boundReportId);
  const suppliedId = inlinedId ?? input.boundReportId;
  const quotes = input.attachments?.filter((attachment) => attachment.kind === "quote") ?? [];
  const hasReportQuote = quotes.some((attachment) => attachment.reportId !== undefined);
  const quoteId = extractUniqueCanonicalQuoteReportId(quotes);
  if (hasReportQuote && !quoteId) return null;
  if (input.burstParts !== undefined) {
    const partReportId = resolveBoundReplyReportIdFromParts(input.burstParts);
    if (!partReportId || (quoteId && quoteId !== partReportId)) return null;
    if (suppliedId !== undefined && suppliedId !== partReportId) return null;
    return partReportId;
  }
  if (quoteId && suppliedId !== undefined && suppliedId !== quoteId) return null;
  return quoteId ?? inlinedId;
}

export interface SubagentReportCanonicalIdLookup {
  byStreamItemId: ReadonlyMap<string, string>;
  byThreadEntryId: ReadonlyMap<string, string>;
}

/**
 * Maps each rendered stream row or thread entry to its projected canonical report ID
 * (shared `report:<correlationId>` for explicitly correlated dual-written reports, or
 * exact `stream:` / `thread:` row ID for legacy uncorrelated reports).
 */
export function buildSubagentReportCanonicalIdLookup(
  reports: readonly Pick<SubagentReportEntry, "id" | "streamItemId" | "threadEntryId">[],
): SubagentReportCanonicalIdLookup {
  const byStreamItemId = new Map<string, string>();
  const byThreadEntryId = new Map<string, string>();
  for (const report of reports) {
    if (report.streamItemId) byStreamItemId.set(report.streamItemId, report.id);
    if (report.threadEntryId) byThreadEntryId.set(report.threadEntryId, report.id);
  }
  return { byStreamItemId, byThreadEntryId };
}

/**
 * Resolves the canonical report ID for a Timeline stream item using the same structured
 * correlation rules as `projectSubagentReports`.
 */
export function resolveCanonicalSubagentReportIdForStreamItem(input: {
  serverId: string;
  items: readonly StreamItem[];
  threadEntries?: readonly TopicThreadEntry[];
  streamItemId: string;
}): string | undefined {
  const { serverId, items, threadEntries = [], streamItemId } = input;
  const trimmedId = streamItemId.trim();
  if (!trimmedId) return undefined;
  const drafts = buildReportDrafts(serverId, items, threadEntries);
  return drafts.find((draft) => draft.streamItemId === trimmedId)?.id;
}

function resolveReportDisplayTitle(text: string, fallbackTitle: string): string {
  const preview = extractSubagentPreviewText(text, 72);
  if (preview) return preview;
  return fallbackTitle;
}

interface ExtractedStreamReportRecord {
  item: StreamItem;
  message: NonNullable<ReturnType<typeof getAgentMessage>> & { reportKind: AgentReportKind };
  reportCorrelationId: string | undefined;
  sourceServerId: string;
  sourceAgentId: string;
  sourceMessageId: string | undefined;
  taskId: string | undefined;
  rootMessageId: string | undefined;
  topicKey: string | undefined;
  explicitCreatedAtMs: number | null;
  explicitLastActiveAtMs: number | null;
}

interface ExtractedThreadReportRecord {
  entry: TopicThreadEntry & { reportKind: AgentReportKind; authorAgentId: string };
  reportCorrelationId: string | undefined;
  sourceServerId: string;
  sourceAgentId: string;
  sourceMessageId: string | undefined;
  topicKey: string | undefined;
  explicitCreatedAtMs: number | null;
  explicitLastActiveAtMs: number | null;
}

function extractStreamReportRecords(
  serverId: string,
  items: readonly StreamItem[],
): ExtractedStreamReportRecord[] {
  const records: ExtractedStreamReportRecord[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const message = getAgentMessage(item);
    if (!message?.reportKind || item.kind !== "tool_call" || item.payload.source !== "agent") {
      continue;
    }
    const sourceAgentId = message.sender.id.trim();
    if (!sourceAgentId || seen.has(item.id)) continue;
    seen.add(item.id);
    const sourceServerId = (message.sender.serverId ?? serverId).trim();
    const sourceMessageId = normalizeReportSourceMessageId(item.payload.data.callId);
    const taskId = message.taskId ?? item.taskId;
    const rootMessageId = message.rootMessageId ?? item.rootMessageId;
    const topicKey = resolveTopicKeyFromRefs({ topicKey: item.topicKey, taskId, rootMessageId });
    records.push({
      item,
      message: { ...message, reportKind: message.reportKind },
      reportCorrelationId: readReportCorrelationId(message),
      sourceServerId,
      sourceAgentId,
      sourceMessageId,
      taskId,
      rootMessageId,
      topicKey,
      explicitCreatedAtMs: parseIsoMs(message.reportCreatedAt),
      explicitLastActiveAtMs: parseIsoMs(message.reportLastActiveAt),
    });
  }
  return records;
}

function extractThreadReportRecords(
  serverId: string,
  threadEntries: readonly TopicThreadEntry[],
): ExtractedThreadReportRecord[] {
  const records: ExtractedThreadReportRecord[] = [];
  const seen = new Set<string>();
  for (const entry of threadEntries) {
    if (entry.origin !== "subagent_report" || !entry.reportKind || !entry.authorAgentId) continue;
    const sourceAgentId = entry.authorAgentId.trim();
    if (!sourceAgentId || seen.has(entry.entryId)) continue;
    seen.add(entry.entryId);
    const sourceServerId = (entry.sourceServerId ?? serverId).trim();
    const sourceMessageId = normalizeReportSourceMessageId(entry.sourceMessageId);
    records.push({
      entry: { ...entry, reportKind: entry.reportKind, authorAgentId: sourceAgentId },
      reportCorrelationId: readReportCorrelationId(entry),
      sourceServerId,
      sourceAgentId,
      sourceMessageId,
      topicKey: resolveTopicKeyFromRefs({
        topicKey: entry.topicKey,
        taskId: entry.taskId,
        rootMessageId: entry.rootMessageId,
      }),
      explicitCreatedAtMs: parseIsoMs(entry.reportCreatedAt),
      explicitLastActiveAtMs: parseIsoMs(entry.reportLastActiveAt),
    });
  }
  return records;
}

function createStreamReportDraft(input: {
  id: string;
  reportCorrelationId?: string;
  record: ExtractedStreamReportRecord;
  orderIndex: number;
}): RawReportDraft {
  const { id, reportCorrelationId, record, orderIndex } = input;
  const { item, message } = record;
  return {
    id,
    reportCorrelationId,
    reportKind: message.reportKind,
    sourceAgentId: record.sourceAgentId,
    sourceServerId: record.sourceServerId,
    rawSenderTitle: message.sender.title,
    text: message.text,
    sourceMessageId: record.sourceMessageId,
    streamItemId: item.id,
    streamMessageId: getStreamItemMessageId(item),
    topicKey: record.topicKey,
    taskId: record.taskId,
    rootMessageId: record.rootMessageId,
    epoch: item.timelineCursor?.epoch ?? null,
    seq: item.timelineCursor?.seq ?? null,
    explicitCreatedAtMs: record.explicitCreatedAtMs,
    explicitLastActiveAtMs: record.explicitLastActiveAtMs,
    recordTimestampMs: item.timestamp.getTime(),
    orderIndex,
  };
}

function createThreadReportDraft(input: {
  id: string;
  reportCorrelationId?: string;
  record: ExtractedThreadReportRecord;
  orderIndex: number;
}): RawReportDraft {
  const { id, reportCorrelationId, record, orderIndex } = input;
  const { entry } = record;
  const recordTimestampMs = parseIsoMs(entry.updatedAt) ?? parseIsoMs(entry.createdAt) ?? 0;
  return {
    id,
    reportCorrelationId,
    reportKind: entry.reportKind,
    sourceAgentId: record.sourceAgentId,
    sourceServerId: record.sourceServerId,
    rawSenderTitle: entry.authorTitle,
    text: entry.text,
    sourceMessageId: record.sourceMessageId,
    threadEntryId: entry.entryId,
    threadEntrySeq: entry.seq,
    topicKey: record.topicKey,
    taskId: entry.taskId,
    rootMessageId: entry.rootMessageId,
    epoch: null,
    seq: null,
    explicitCreatedAtMs: record.explicitCreatedAtMs,
    explicitLastActiveAtMs: record.explicitLastActiveAtMs,
    recordTimestampMs,
    orderIndex,
  };
}

function mergeThreadRecordIntoDraft(
  draft: RawReportDraft,
  record: ExtractedThreadReportRecord,
): void {
  const { entry } = record;
  const threadTimestampMs = parseIsoMs(entry.updatedAt) ?? parseIsoMs(entry.createdAt) ?? 0;
  draft.threadEntryId = entry.entryId;
  draft.threadEntrySeq = entry.seq;
  draft.topicKey = record.topicKey ?? draft.topicKey;
  draft.taskId = entry.taskId ?? draft.taskId;
  draft.rootMessageId = entry.rootMessageId ?? draft.rootMessageId;
  draft.sourceMessageId = draft.sourceMessageId ?? record.sourceMessageId;
  if (!draft.rawSenderTitle && entry.authorTitle) {
    draft.rawSenderTitle = entry.authorTitle;
  }
  if (!draft.text.trim() && entry.text.trim()) {
    draft.text = entry.text;
  }
  if (record.explicitCreatedAtMs !== null) {
    draft.explicitCreatedAtMs =
      draft.explicitCreatedAtMs !== null
        ? Math.min(draft.explicitCreatedAtMs, record.explicitCreatedAtMs)
        : record.explicitCreatedAtMs;
  }
  if (record.explicitLastActiveAtMs !== null) {
    draft.explicitLastActiveAtMs =
      draft.explicitLastActiveAtMs !== null
        ? Math.max(draft.explicitLastActiveAtMs, record.explicitLastActiveAtMs)
        : record.explicitLastActiveAtMs;
  }
  draft.recordTimestampMs = Math.max(draft.recordTimestampMs, threadTimestampMs);
}

function buildReportDrafts(
  serverId: string,
  items: readonly StreamItem[],
  threadEntries: readonly TopicThreadEntry[],
): RawReportDraft[] {
  const streamRecords = extractStreamReportRecords(serverId, items);
  const threadRecords = extractThreadReportRecords(serverId, threadEntries);

  const streamByCorrelation = new Map<string, ExtractedStreamReportRecord | null>();
  for (const record of streamRecords) {
    const corr = record.reportCorrelationId;
    if (!corr) continue;
    streamByCorrelation.set(corr, streamByCorrelation.has(corr) ? null : record);
  }
  const threadByCorrelation = new Map<string, ExtractedThreadReportRecord | null>();
  for (const record of threadRecords) {
    const corr = record.reportCorrelationId;
    if (!corr) continue;
    threadByCorrelation.set(corr, threadByCorrelation.has(corr) ? null : record);
  }
  const isValidCorrelation = (corr: string | undefined): corr is string => {
    if (!corr) return false;
    const streamMatch = streamByCorrelation.get(corr);
    const threadMatch = threadByCorrelation.get(corr);
    if (streamMatch === null || threadMatch === null) return false;
    if (
      streamMatch &&
      threadMatch &&
      (streamMatch.sourceServerId !== threadMatch.sourceServerId ||
        streamMatch.sourceAgentId !== threadMatch.sourceAgentId)
    ) {
      return false;
    }
    return true;
  };

  const drafts: RawReportDraft[] = [];
  const mergedDraftByCorrelation = new Map<string, RawReportDraft>();
  let orderCounter = 0;

  for (const record of streamRecords) {
    const corr = isValidCorrelation(record.reportCorrelationId)
      ? record.reportCorrelationId
      : undefined;
    const id = corr
      ? `${CANONICAL_REPORT_PREFIX}${corr}`
      : `${CANONICAL_STREAM_PREFIX}${record.item.id}`;
    const draft = createStreamReportDraft({
      id,
      reportCorrelationId: corr,
      record,
      orderIndex: orderCounter++,
    });
    drafts.push(draft);
    if (corr) mergedDraftByCorrelation.set(corr, draft);
  }

  // Merge dual-written Timeline + Topic copies strictly by structured `reportCorrelationId`.
  // Legacy records without `reportCorrelationId` never infer correlation from `sourceMessageId`.
  for (const record of threadRecords) {
    const corr = isValidCorrelation(record.reportCorrelationId)
      ? record.reportCorrelationId
      : undefined;
    const existing = corr ? mergedDraftByCorrelation.get(corr) : undefined;
    if (existing) {
      mergeThreadRecordIntoDraft(existing, record);
      continue;
    }
    const id = corr
      ? `${CANONICAL_REPORT_PREFIX}${corr}`
      : `${CANONICAL_THREAD_PREFIX}${record.entry.entryId}`;
    const draft = createThreadReportDraft({
      id,
      reportCorrelationId: corr,
      record,
      orderIndex: orderCounter++,
    });
    drafts.push(draft);
  }

  return drafts;
}

function attachOptionalDraftFields(entry: SubagentReportEntry, draft: RawReportDraft): void {
  if (draft.reportCorrelationId) entry.reportCorrelationId = draft.reportCorrelationId;
  if (draft.sourceMessageId) entry.sourceMessageId = draft.sourceMessageId;
  if (draft.streamItemId) entry.streamItemId = draft.streamItemId;
  if (draft.streamMessageId) entry.streamMessageId = draft.streamMessageId;
  if (draft.threadEntryId) entry.threadEntryId = draft.threadEntryId;
  if (draft.threadEntrySeq !== undefined) entry.threadEntrySeq = draft.threadEntrySeq;
  if (draft.topicKey) entry.topicKey = draft.topicKey;
  if (draft.taskId) entry.taskId = draft.taskId;
  if (draft.rootMessageId) entry.rootMessageId = draft.rootMessageId;
}

function hasMatchingReportState(
  record: Readonly<Record<string, true>> | undefined,
  draft: Pick<RawReportDraft, "id" | "streamItemId" | "threadEntryId">,
): boolean {
  if (!record) return false;
  if (record[draft.id] === true) return true;
  if (draft.streamItemId && record[`${CANONICAL_STREAM_PREFIX}${draft.streamItemId}`] === true) {
    return true;
  }
  if (draft.threadEntryId && record[`${CANONICAL_THREAD_PREFIX}${draft.threadEntryId}`] === true) {
    return true;
  }
  return false;
}

function extractTopicKeyCoordinates(topicKey: string | undefined): {
  taskId?: string;
  rootMessageId?: string;
} {
  if (!topicKey) return {};
  if (topicKey.startsWith("task:")) {
    const taskId = topicKey.slice(5).trim();
    return taskId ? { taskId } : {};
  }
  if (topicKey.startsWith("msg:")) {
    const rootMessageId = topicKey.slice(4).trim();
    return rootMessageId ? { rootMessageId } : {};
  }
  return {};
}

function isEpochCompatibleAssistantItem(
  item: StreamItem,
  epoch: string | null,
): item is AssistantMessageItem {
  if (item.kind !== "assistant_message" || item.turnCanceled) return false;
  const itemEpoch = item.timelineCursor?.epoch;
  return itemEpoch === undefined || epoch === null || itemEpoch === epoch;
}

function matchMainOutputBySeq(
  candidates: readonly AssistantMessageItem[],
  summaryEpoch: string | null,
  seq: number | undefined,
): AssistantMessageItem | undefined {
  if (summaryEpoch === null || typeof seq !== "number") return undefined;
  const bySeq = candidates.filter(
    (item) => item.timelineCursor?.epoch === summaryEpoch && item.timelineCursor.seq === seq,
  );
  return bySeq.length === 1 ? bySeq[0] : undefined;
}

function matchMainOutputByMessageId(
  candidates: readonly AssistantMessageItem[],
  messageId: string | undefined,
): AssistantMessageItem | undefined {
  const normalized = messageId?.trim();
  if (!normalized) return undefined;
  const byMessage = candidates.filter(
    (item) => item.messageId === normalized || item.id === normalized,
  );
  return byMessage.length === 1 ? byMessage[0] : undefined;
}

function collectEpochCompatibleAssistantCandidates(
  items: readonly StreamItem[],
  epoch: string | null,
): AssistantMessageItem[] {
  const candidates: AssistantMessageItem[] = [];
  const seenIds = new Set<string>();
  for (const item of items) {
    if (seenIds.has(item.id) || !isEpochCompatibleAssistantItem(item, epoch)) {
      continue;
    }
    seenIds.add(item.id);
    candidates.push(item);
  }
  return candidates;
}

export type WorkspaceTopicReadOutputWithResolved = WorkspaceTopicReadOutput & {
  resolved?: boolean;
};

function normalizeNonSyntheticThreadSourceMessageId(
  matchedThread: TopicThreadEntry | undefined,
): string | undefined {
  const source = matchedThread?.sourceMessageId?.trim();
  if (!source || source.startsWith("topic-reply:")) return undefined;
  return source;
}

function matchMainOutputByThreadEntryId(
  candidates: readonly AssistantMessageItem[],
  threadEntryId: string | undefined,
): AssistantMessageItem | undefined {
  const normalized = threadEntryId?.trim();
  if (!normalized) return undefined;
  const prefixed = `${CANONICAL_THREAD_PREFIX}${normalized}`;
  const matched = candidates.filter((item) => item.id === normalized || item.id === prefixed);
  return matched.length === 1 ? matched[0] : undefined;
}

/**
 * Deterministically binds a formal Main Control output from `summary.entries` to its unique
 * `assistant_message` anchor. Across epochs only exact message and thread IDs can bind.
 */
export function resolveMainOutputTimelineAnchor(input: {
  output: Pick<WorkspaceTopicReadOutput, "entryId" | "messageId" | "seq" | "threadEntryId">;
  summaryEpoch: string | null;
  items: readonly StreamItem[];
  timelineEpoch?: string | null;
  matchedThread?: TopicThreadEntry;
}): AssistantMessageItem | undefined {
  const { output, summaryEpoch, items, timelineEpoch, matchedThread } = input;
  const epochMismatch =
    summaryEpoch !== null &&
    timelineEpoch !== undefined &&
    timelineEpoch !== null &&
    summaryEpoch !== timelineEpoch;
  const candidates = collectEpochCompatibleAssistantCandidates(
    items,
    timelineEpoch ?? summaryEpoch,
  );
  if (candidates.length === 0) return undefined;

  const effectiveMessageId =
    output.messageId ?? normalizeNonSyntheticThreadSourceMessageId(matchedThread);
  return (
    (epochMismatch ? undefined : matchMainOutputBySeq(candidates, summaryEpoch, output.seq)) ??
    matchMainOutputByThreadEntryId(candidates, output.threadEntryId) ??
    (isAnonymousAcpOutput(output.entryId)
      ? undefined
      : matchMainOutputByMessageId(candidates, effectiveMessageId))
  );
}

function isAnonymousAcpOutput(entryId: string): boolean {
  return /^main-output:message:agent_message_chunk:\d+$/.test(entryId);
}

export function mergeThreadOnlyMainOutputs(input: {
  tail: StreamItem[];
  head: readonly StreamItem[];
  threadEntries: readonly TopicThreadEntry[];
  summary: WorkspaceTopicReadSummary;
  timelineEpoch: string | null;
}): StreamItem[] {
  const { tail, head, threadEntries, summary, timelineEpoch } = input;
  const loaded = [...tail, ...head];
  const threadById = new Map(threadEntries.map((entry) => [entry.entryId, entry]));
  const rows: AssistantMessageItem[] = [];
  for (const output of summary.entries) {
    if (!output.threadEntryId || output.seq !== undefined) continue;
    const entry = threadById.get(output.threadEntryId);
    if (!entry || entry.role !== "agent_reply" || entry.status !== "completed") continue;
    if (
      resolveMainOutputTimelineAnchor({
        output,
        summaryEpoch: summary.epoch,
        items: loaded,
        timelineEpoch,
        matchedThread: entry,
      })
    )
      continue;
    rows.push({
      kind: "assistant_message",
      id: `${CANONICAL_THREAD_PREFIX}${entry.entryId}`,
      text: entry.text,
      timestamp: new Date(output.timestampMs),
      topicKey: entry.topicKey,
      taskId: entry.taskId,
      rootMessageId: entry.rootMessageId,
    });
  }
  if (rows.length === 0) return tail;
  rows.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  const merged: StreamItem[] = [];
  let next = 0;
  for (const item of tail) {
    while (next < rows.length && rows[next].timestamp <= item.timestamp) {
      merged.push(rows[next++]);
    }
    merged.push(item);
  }
  return merged.concat(rows.slice(next));
}

function resolveMainOutputTimestampMs(
  output: WorkspaceTopicReadOutput,
  matchedItem: AssistantMessageItem | undefined,
  matchedThread: TopicThreadEntry | undefined,
): number {
  if (Number.isFinite(output.timestampMs) && output.timestampMs > 0) return output.timestampMs;
  return (
    matchedItem?.timestamp.getTime() ??
    parseIsoMs(matchedThread?.updatedAt) ??
    parseIsoMs(matchedThread?.createdAt) ??
    0
  );
}

function compactDefinedFields<T extends Record<string, unknown>>(fields: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== "") {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}

function resolveMainOutputOptionalFields(input: {
  output: WorkspaceTopicReadOutput;
  matchedItem: AssistantMessageItem | undefined;
  matchedThread: TopicThreadEntry | undefined;
  topicKey: string | undefined;
}): Partial<SubagentReportEntry> {
  const { output, matchedItem, matchedThread, topicKey } = input;
  const topicCoords = extractTopicKeyCoordinates(topicKey);
  const taskId = matchedItem?.taskId ?? matchedThread?.taskId ?? topicCoords.taskId;
  const rootMessageId =
    matchedItem?.rootMessageId ?? matchedThread?.rootMessageId ?? topicCoords.rootMessageId;
  const streamMessageId = matchedItem
    ? getStreamItemMessageId(matchedItem)
    : (output.messageId ?? normalizeNonSyntheticThreadSourceMessageId(matchedThread));

  return compactDefinedFields({
    streamItemId: matchedItem?.id,
    streamMessageId,
    threadEntryId: output.threadEntryId,
    threadEntrySeq: matchedThread?.seq,
    topicKey,
    taskId,
    rootMessageId,
  });
}

function resolveMainOutputCursor(
  output: WorkspaceTopicReadOutput,
  summaryEpoch: string | null,
  matchedItem: AssistantMessageItem | undefined,
): { epoch: string | null; seq: number | null } {
  if (typeof output.seq === "number") {
    return { epoch: summaryEpoch, seq: output.seq };
  }
  return {
    epoch: matchedItem?.timelineCursor?.epoch ?? null,
    seq: matchedItem?.timelineCursor?.seq ?? null,
  };
}

/**
 * Authoritative resolution check for server-backed `main_output` confirmations:
 * only the host's persisted `output.resolved === true` removes a `main_output` confirmation
 * from Pending, eliminating local client-only bypasses and multi-window divergence.
 */
function isMainOutputResolved(output: WorkspaceTopicReadOutputWithResolved): boolean {
  return output.kind === "confirmation" && output.resolved === true;
}

function buildMainOutputReportEntry(input: {
  output: WorkspaceTopicReadOutputWithResolved;
  serverId: string;
  mainAgentId: string;
  mainTitle: string;
  summaryEpoch: string | null;
  items: readonly StreamItem[];
  timelineEpoch: string | null | undefined;
  threadById: ReadonlyMap<string, TopicThreadEntry>;
  unreadSet: ReadonlySet<string>;
  orderIndex: number;
}): SubagentReportEntry {
  const {
    output,
    serverId,
    mainAgentId,
    mainTitle,
    summaryEpoch,
    items,
    timelineEpoch,
    threadById,
    unreadSet,
    orderIndex,
  } = input;

  const matchedThread = output.threadEntryId ? threadById.get(output.threadEntryId) : undefined;
  const matchedItem = resolveMainOutputTimelineAnchor({
    output,
    summaryEpoch,
    items,
    timelineEpoch,
    matchedThread,
  });
  const topicKey = output.topicKey ?? matchedItem?.topicKey ?? matchedThread?.topicKey;
  const isUnread = unreadSet.has(output.entryId);
  const isResolved = isMainOutputResolved(output);
  const timestampMs = resolveMainOutputTimestampMs(output, matchedItem, matchedThread);
  const cursor = resolveMainOutputCursor(output, summaryEpoch, matchedItem);
  const displayText = matchedItem?.text ?? matchedThread?.text ?? output.preview;
  const optionalFields = resolveMainOutputOptionalFields({
    output,
    matchedItem,
    matchedThread,
    topicKey,
  });

  return {
    id: output.entryId,
    entrySource: "main_output",
    readEntryId: output.entryId,
    savedPreview: output.preview,
    reportKind: output.kind,
    sourceAgentId: mainAgentId,
    sourceServerId: serverId,
    sourceAgentTitle: mainTitle,
    title: resolveReportDisplayTitle(displayText, mainTitle),
    epoch: cursor.epoch,
    seq: cursor.seq,
    reportCreatedAtMs: timestampMs,
    reportLastActiveAtMs: timestampMs,
    isMultiTurn: false,
    isUnread,
    isRead: !isUnread,
    isResolved,
    hasWarning: output.kind === "confirmation" && isUnread && !isResolved,
    orderIndex,
    ...optionalFields,
  };
}

function projectMainOutputEntries(input: {
  serverId: string;
  mainAgentId?: string;
  items: readonly StreamItem[];
  threadEntries: readonly TopicThreadEntry[];
  topicReadSummary: WorkspaceTopicReadSummary;
  timelineEpoch?: string | null;
  readAgentMeta?: (serverId: string, agentId: string) => SubagentReportAgentMeta | undefined;
  fallbackMainControlTitle: string;
  startOrderIndex: number;
}): SubagentReportEntry[] {
  const {
    serverId,
    mainAgentId = "",
    items,
    threadEntries,
    topicReadSummary,
    timelineEpoch,
    readAgentMeta,
    fallbackMainControlTitle,
    startOrderIndex,
  } = input;

  if (topicReadSummary.entries.length === 0) return [];

  const unreadSet = new Set(topicReadSummary.unreadEntryIds);
  const threadById = new Map<string, TopicThreadEntry>(
    threadEntries.map((entry) => [entry.entryId, entry]),
  );
  const mainMeta = mainAgentId ? readAgentMeta?.(serverId, mainAgentId) : undefined;
  const mainTitle = mainMeta?.title?.trim() || fallbackMainControlTitle;

  const projected: SubagentReportEntry[] = [];
  const seenEntryIds = new Set<string>();
  let orderIndex = startOrderIndex;

  for (const output of topicReadSummary.entries) {
    if (!output.entryId || seenEntryIds.has(output.entryId)) continue;
    seenEntryIds.add(output.entryId);
    projected.push(
      buildMainOutputReportEntry({
        output: output as WorkspaceTopicReadOutputWithResolved,
        serverId,
        mainAgentId,
        mainTitle,
        summaryEpoch: topicReadSummary.epoch,
        items,
        timelineEpoch,
        threadById,
        unreadSet,
        orderIndex: orderIndex++,
      }),
    );
  }

  return projected;
}

function finalizeReportDraft(input: {
  draft: RawReportDraft;
  reportCountByAgent: ReadonlyMap<string, number>;
  readReportIds: Readonly<Record<string, true>> | undefined;
  resolvedReportIds: Readonly<Record<string, true>> | undefined;
  readAgentMeta?: (serverId: string, agentId: string) => SubagentReportAgentMeta | undefined;
  fallbackSenderTitle: string;
}): SubagentReportEntry {
  const {
    draft,
    reportCountByAgent,
    readReportIds,
    resolvedReportIds,
    readAgentMeta,
    fallbackSenderTitle,
  } = input;
  const agentMeta = readAgentMeta?.(draft.sourceServerId, draft.sourceAgentId);
  const liveTitle = agentMeta?.title?.trim() || undefined;
  const sourceAgentTitle =
    resolveSourceDisplayTitle({
      id: draft.sourceAgentId,
      liveTitle,
      senderTitle: draft.rawSenderTitle,
    }) || fallbackSenderTitle;
  const reportLastActiveAtMs = draft.explicitLastActiveAtMs ?? draft.recordTimestampMs;
  const fallbackCreatedAtMs =
    typeof agentMeta?.createdAtMs === "number" && Number.isFinite(agentMeta.createdAtMs)
      ? agentMeta.createdAtMs
      : reportLastActiveAtMs;
  const reportCreatedAtMs = draft.explicitCreatedAtMs ?? fallbackCreatedAtMs;
  const agentCount =
    reportCountByAgent.get(JSON.stringify([draft.sourceServerId, draft.sourceAgentId])) ?? 1;
  const isMultiTurn =
    agentCount > 1 || reportLastActiveAtMs - reportCreatedAtMs >= MULTI_TURN_DELTA_MS;

  const isRead = hasMatchingReportState(readReportIds, draft);
  const isResolved =
    draft.reportKind === "confirmation" && hasMatchingReportState(resolvedReportIds, draft);

  const entry: SubagentReportEntry = {
    id: draft.id,
    entrySource: "subagent_report",
    reportKind: draft.reportKind,
    sourceAgentId: draft.sourceAgentId,
    sourceServerId: draft.sourceServerId,
    sourceAgentTitle,
    title: resolveReportDisplayTitle(draft.text, sourceAgentTitle),
    epoch: draft.epoch,
    seq: draft.seq,
    reportCreatedAtMs,
    reportLastActiveAtMs,
    isMultiTurn,
    // Raw subagent reports never show the authoritative Main Control green unread dot.
    isUnread: false,
    isRead,
    isResolved,
    hasWarning: draft.reportKind === "confirmation" && !isRead && !isResolved,
    orderIndex: draft.orderIndex,
  };
  attachOptionalDraftFields(entry, draft);
  return entry;
}

export function projectSubagentReports(input: ProjectSubagentReportsInput): SubagentReportEntry[] {
  const {
    serverId,
    mainAgentId,
    items,
    threadEntries = [],
    topicReadSummary,
    timelineEpoch,
    readReportIds,
    resolvedReportIds,
    readAgentMeta,
    fallbackSenderTitle = "Subagent",
    fallbackMainControlTitle = "Main Control",
  } = input;

  const drafts = buildReportDrafts(serverId, items, threadEntries);

  const reportCountByAgent = new Map<string, number>();
  for (const draft of drafts) {
    const key = JSON.stringify([draft.sourceServerId, draft.sourceAgentId]);
    reportCountByAgent.set(key, (reportCountByAgent.get(key) ?? 0) + 1);
  }

  const subagentEntries = drafts.map((draft) =>
    finalizeReportDraft({
      draft,
      reportCountByAgent,
      readReportIds,
      resolvedReportIds,
      readAgentMeta,
      fallbackSenderTitle,
    }),
  );

  if (!topicReadSummary || topicReadSummary.entries.length === 0) {
    return subagentEntries;
  }

  const mainOutputEntries = projectMainOutputEntries({
    serverId,
    mainAgentId,
    items,
    threadEntries,
    topicReadSummary,
    timelineEpoch,
    readAgentMeta,
    fallbackMainControlTitle,
    startOrderIndex: subagentEntries.length,
  });

  return [...subagentEntries, ...mainOutputEntries];
}

export function compareSubagentReports(
  left: SubagentReportEntry,
  right: SubagentReportEntry,
  sortBy: SubagentReportSortMode,
): number {
  if (sortBy === "created") {
    return (
      right.reportCreatedAtMs - left.reportCreatedAtMs ||
      right.reportLastActiveAtMs - left.reportLastActiveAtMs ||
      right.orderIndex - left.orderIndex
    );
  }
  return (
    right.reportLastActiveAtMs - left.reportLastActiveAtMs ||
    right.reportCreatedAtMs - left.reportCreatedAtMs ||
    right.orderIndex - left.orderIndex
  );
}

export function mapDirectoryTabToPageKind(tab: SubagentReportDirectoryTab): AgentReportKind {
  return tab === "confirmations" ? "confirmation" : "finding";
}

export function mapReportKindToDirectoryTab(kind: AgentReportKind): SubagentReportDirectoryTab {
  return kind === "confirmation" ? "confirmations" : "conclusions";
}

/**
 * Groups visible directory entries by fixed kind order (`confirmation -> proposal -> finding`).
 * - Read confirmation reports keep their place in the directory with `hasWarning = false`.
 * - Deterministically replied confirmation reports (`isResolved = true`) are removed from the
 *   directory while preserving the original message in the conversation stream.
 * - When `mainOutputOnly` is true (modern Main Control hosts advertising
 *   `workspaceTopicReadEntries`), raw `subagent_report` entries are excluded so the directory
 *   only shows authoritative `main_output` entries.
 */
export function buildSortedReportGroups(
  reports: readonly SubagentReportEntry[],
  sortBy: SubagentReportSortMode,
  mainOutputOnly = false,
): Required<SubagentReportGroup>[] {
  const buckets: Record<AgentReportKind, SubagentReportEntry[]> = {
    confirmation: [],
    proposal: [],
    finding: [],
  };

  for (const report of reports) {
    if (mainOutputOnly && report.entrySource !== "main_output") continue;
    if (report.reportKind === "confirmation" && report.isResolved) continue;
    buckets[report.reportKind].push(report);
  }

  const groups: Required<SubagentReportGroup>[] = [];
  for (const kind of SUBAGENT_REPORT_KIND_ORDER) {
    const items = buckets[kind];
    if (items.length === 0) continue;
    items.sort((left, right) => compareSubagentReports(left, right, sortBy));
    const warningCount =
      kind === "confirmation" ? items.filter((item) => item.hasWarning).length : 0;
    const unreadCount = items.filter((item) => item.isUnread === true).length;
    groups.push({ kind, items, warningCount, unreadCount });
  }
  return groups;
}

/**
 * Projects the two fixed directory tabs from grouped reports:
 * - `confirmations`: unresolved `confirmation` reports sorted by `sortBy`.
 * - `conclusions`: combined `finding` + `proposal` reports sorted together by `sortBy`.
 */
export function buildDirectoryTabsFromGroups(
  groups: readonly SubagentReportGroup[],
  sortBy: SubagentReportSortMode,
): Record<SubagentReportDirectoryTab, SubagentReportTabSection> {
  const confirmations: SubagentReportEntry[] = [];
  const conclusions: SubagentReportEntry[] = [];

  for (const group of groups) {
    if (group.kind === "confirmation") {
      for (const item of group.items) {
        if (!item.isResolved) confirmations.push(item);
      }
      continue;
    }
    conclusions.push(...group.items);
  }

  confirmations.sort((left, right) => compareSubagentReports(left, right, sortBy));
  conclusions.sort((left, right) => compareSubagentReports(left, right, sortBy));

  return {
    confirmations: {
      tab: "confirmations",
      items: confirmations,
      warningCount: confirmations.filter((item) => item.hasWarning).length,
      unreadCount: confirmations.filter((item) => item.isUnread === true).length,
    },
    conclusions: {
      tab: "conclusions",
      items: conclusions,
      warningCount: 0,
      unreadCount: conclusions.filter((item) => item.isUnread === true).length,
    },
  };
}

export function resolveDefaultDirectoryTab(
  tabs: Readonly<Record<SubagentReportDirectoryTab, SubagentReportTabSection>>,
  selectedTab: SubagentReportDirectoryTab | null,
): SubagentReportDirectoryTab {
  if (selectedTab !== null) return selectedTab;
  if (tabs.confirmations.items.length > 0) return "confirmations";
  if (tabs.conclusions.items.length > 0) return "conclusions";
  return "confirmations";
}

function normalizeReportPageSize(pageSize: number): number {
  return Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : 1;
}

function normalizeRequestedPage(requestedPage: number | undefined): number {
  return typeof requestedPage === "number" && Number.isFinite(requestedPage)
    ? Math.max(1, Math.floor(requestedPage))
    : 1;
}

/**
 * Computes dynamic per-viewport report capacity from the actual constrained list height:
 * - Without pager: `floor((H - P + G) / (R + G))`
 * - With pager: `max(1, floor((H - P - F) / (R + G)))`, where `F` includes pager spacing.
 */
export function resolveDynamicReportPageCapacity(
  metrics: SubagentReportDynamicPageMetrics,
): SubagentReportDynamicPageCapacity {
  const availableHeight = Number.isFinite(metrics.availableHeight)
    ? Math.max(0, Math.floor(metrics.availableHeight))
    : 0;
  const verticalPadding = Number.isFinite(metrics.verticalPadding)
    ? Math.max(0, metrics.verticalPadding)
    : 0;
  const rowGap = Number.isFinite(metrics.rowGap) ? Math.max(0, metrics.rowGap) : 0;
  const rowHeight =
    Number.isFinite(metrics.rowHeight) && metrics.rowHeight > 0 ? metrics.rowHeight : 1;
  const pagerHeight = Number.isFinite(metrics.pagerHeight) ? Math.max(0, metrics.pagerHeight) : 0;
  const stride = rowHeight + rowGap;

  const maxItemsWithoutPager = Math.max(
    0,
    Math.floor((availableHeight - verticalPadding + rowGap) / stride),
  );
  const pageSizeWithPager = Math.max(
    1,
    Math.floor((availableHeight - verticalPadding - pagerHeight) / stride),
  );

  return { maxItemsWithoutPager, pageSizeWithPager };
}

export function areDynamicReportPageCapacitiesEqual(
  left: SubagentReportDynamicPageCapacity | null,
  right: SubagentReportDynamicPageCapacity | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.maxItemsWithoutPager === right.maxItemsWithoutPager &&
    left.pageSizeWithPager === right.pageSizeWithPager
  );
}

/**
 * Slices a tab's report list against a measured dynamic capacity.
 * When all items fit within `maxItemsWithoutPager`, renders every item on page 1 with no pager.
 */
export function sliceDynamicReportPage(
  items: readonly SubagentReportEntry[],
  requestedPage: number,
  capacity: SubagentReportDynamicPageCapacity,
): SubagentReportGroupPageSlice {
  const total = items.length;
  if (total === 0) {
    return {
      page: 1,
      totalPages: 1,
      startIndex: 0,
      endIndex: 0,
      total: 0,
      items: [],
      showPager: false,
    };
  }
  const withoutPagerLimit = Math.max(
    1,
    Number.isFinite(capacity.maxItemsWithoutPager) ? Math.floor(capacity.maxItemsWithoutPager) : 0,
  );
  if (total <= withoutPagerLimit) {
    return {
      page: 1,
      totalPages: 1,
      startIndex: 0,
      endIndex: total,
      total,
      items: items.slice(),
      showPager: false,
    };
  }
  return sliceReportGroupPage(items, requestedPage, capacity.pageSizeWithPager);
}

/**
 * Recomputes a tab's page after a viewport resize using the previous page-top `reportId`,
 * falling back to its prior 0-based order index when that item is no longer present,
 * and atomically clamping to the new page range.
 */
export function resolveAnchoredDynamicReportPage(input: ResolveAnchoredReportPageInput): number {
  const { items, anchorReportId, anchorIndex, capacity } = input;
  const total = items.length;
  if (total === 0) return 1;

  const withoutPagerLimit = Math.max(
    1,
    Number.isFinite(capacity.maxItemsWithoutPager) ? Math.floor(capacity.maxItemsWithoutPager) : 0,
  );
  if (total <= withoutPagerLimit) return 1;

  const pageSize = normalizeReportPageSize(capacity.pageSizeWithPager);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const matchedIndex = anchorReportId ? items.findIndex((item) => item.id === anchorReportId) : -1;
  const fallbackIndex = Number.isFinite(anchorIndex)
    ? Math.min(Math.max(0, Math.floor(anchorIndex)), total - 1)
    : 0;
  const effectiveIndex = matchedIndex >= 0 ? matchedIndex : fallbackIndex;
  const rawPage = Math.floor(effectiveIndex / pageSize) + 1;
  return Math.min(totalPages, Math.max(1, rawPage));
}

export function clampReportGroupPages(
  groups: readonly SubagentReportGroup[],
  pages: Partial<Record<AgentReportKind, number>>,
  pageSize: number,
): Record<AgentReportKind, number> {
  const safePageSize = normalizeReportPageSize(pageSize);
  const clamped: Record<AgentReportKind, number> = {
    confirmation: 1,
    proposal: 1,
    finding: 1,
  };
  for (const group of groups) {
    const totalPages = Math.max(1, Math.ceil(group.items.length / safePageSize));
    const requested = normalizeRequestedPage(pages[group.kind]);
    clamped[group.kind] = Math.min(totalPages, requested);
  }
  return clamped;
}

/**
 * Clamps persisted `groupPages` for the two-tab directory where `confirmation` backs the
 * `confirmations` tab and `finding` backs the combined `conclusions` (`proposal` + `finding`) tab.
 * When `pageSize` is omitted (legacy 2-arg caller), bounds pages only by item count (`pageSize = 1`).
 */
export function clampDirectoryGroupPages(
  groups: readonly SubagentReportGroup[],
  pages: Partial<Record<AgentReportKind, number>>,
  pageSize?: number,
): Record<AgentReportKind, number> {
  const safePageSize = pageSize === undefined ? 1 : normalizeReportPageSize(pageSize);
  let confirmationCount = 0;
  let proposalCount = 0;
  let conclusionCount = 0;
  for (const group of groups) {
    if (group.kind === "confirmation") {
      confirmationCount += group.items.length;
    } else {
      conclusionCount += group.items.length;
      if (group.kind === "proposal") proposalCount += group.items.length;
    }
  }
  const clampCount = (count: number, requested: number | undefined): number => {
    const totalPages = Math.max(1, Math.ceil(count / safePageSize));
    return Math.min(totalPages, normalizeRequestedPage(requested));
  };
  return {
    confirmation: clampCount(confirmationCount, pages.confirmation),
    proposal: clampCount(proposalCount, pages.proposal),
    finding: clampCount(conclusionCount, pages.finding),
  };
}

export function sliceReportGroupPage(
  items: readonly SubagentReportEntry[],
  requestedPage: number,
  pageSize: number,
): SubagentReportGroupPageSlice {
  const safePageSize = normalizeReportPageSize(pageSize);
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const page = Math.min(totalPages, normalizeRequestedPage(requestedPage));
  const startIndex = (page - 1) * safePageSize;
  const endIndex = Math.min(total, startIndex + safePageSize);
  return {
    page,
    totalPages,
    startIndex,
    endIndex,
    total,
    items: items.slice(startIndex, endIndex),
    showPager: total > safePageSize,
  };
}

export function locateReportInGroups(
  groups: readonly SubagentReportGroup[],
  reportId: string,
  pageSize?: number,
): SubagentReportLocation | null {
  for (const group of groups) {
    const index = group.items.findIndex((item) => item.id === reportId);
    if (index >= 0) {
      const safePageSize =
        pageSize === undefined
          ? Math.max(1, group.items.length)
          : normalizeReportPageSize(pageSize);
      return {
        kind: group.kind,
        page: Math.floor(index / safePageSize) + 1,
        totalPages: Math.max(1, Math.ceil(group.items.length / safePageSize)),
        index,
      };
    }
  }
  return null;
}

export function resolveSubagentReportRailWidth(panelWidth?: number, outlineInset = 0): number {
  if (!(panelWidth && panelWidth > 0)) return SUBAGENT_REPORT_RAIL_MIN_WIDTH;
  const availableWidth = Math.max(0, panelWidth - Math.max(0, outlineInset));
  if (availableWidth >= 1360) return SUBAGENT_REPORT_RAIL_MAX_WIDTH;
  if (availableWidth >= 1300) return 216;
  return SUBAGENT_REPORT_RAIL_MIN_WIDTH;
}

export function resolveSubagentReportRailLeft(_outlineInset = 0): number {
  return SUBAGENT_REPORT_RAIL_LEFT;
}

export function resolveSubagentReportRailEnd(
  outlineInset = 0,
  railWidth: number = SUBAGENT_REPORT_RAIL_WIDTH,
): number {
  return resolveSubagentReportRailLeft(outlineInset) + railWidth + SUBAGENT_REPORT_RAIL_GAP;
}

/**
 * Docks the left report rail on non-compact web/desktop panes whenever the pane has enough width
 * after deducting any active right-edge `outlineInset` (`>= 960px`) and still leaves a comfortable
 * content column (`>= 640px`) between `railEnd` and the right gutter. Works for Default (`820px`),
 * Wide (`1200px`), and Full (`undefined`) content widths; only truly narrow panes (`< 960px`
 * available), compact layouts, or native platforms fall back to the on-demand overflow drawer.
 */
export function canDockSubagentReportRail(input: {
  panelWidth: number;
  contentMaxWidth: number | undefined;
  outlineInset: number;
  isCompact: boolean;
  isNative: boolean;
}): boolean {
  if (input.isNative || input.isCompact) {
    return false;
  }
  if (!(input.panelWidth > 0)) return false;
  const safeOutlineInset = Math.max(0, input.outlineInset);
  const availableWidth = input.panelWidth - safeOutlineInset;
  if (availableWidth < SUBAGENT_REPORT_MIN_DOCK_AVAILABLE_WIDTH) {
    return false;
  }
  const railWidth = resolveSubagentReportRailWidth(input.panelWidth, safeOutlineInset);
  const railEnd = resolveSubagentReportRailEnd(safeOutlineInset, railWidth);
  const rightGutter = CHAT_COLUMN_BASE_GUTTER + safeOutlineInset;
  const remainingContentWidth = input.panelWidth - railEnd - rightGutter;
  return remainingContentWidth >= SUBAGENT_REPORT_MIN_CONTENT_WIDTH;
}

/**
 * Returns the extra left inset (above `CHAT_COLUMN_BASE_GUTTER`) reserved by the docked left
 * subagent report rail. Right-side `outlineInset` is tracked independently on the right gutter.
 */
export function resolveSubagentReportRailInset(input: {
  docked: boolean;
  hasReports: boolean;
  outlineInset: number;
  panelWidth?: number;
}): number {
  if (!input.docked || !input.hasReports) return 0;
  const safeOutlineInset = Math.max(0, input.outlineInset);
  const railWidth = resolveSubagentReportRailWidth(input.panelWidth, safeOutlineInset);
  const railEnd = resolveSubagentReportRailEnd(safeOutlineInset, railWidth);
  return Math.max(0, railEnd - CHAT_COLUMN_BASE_GUTTER);
}

/**
 * Computes numeric horizontal gutters matching `resolveChatColumnGutters` for React Native Web
 * containers (`TopicStreamList`, `ActivePromptBar`) that take numeric style values instead of CSS
 * `clamp(...)` strings.
 */
export function resolveSubagentReportContentGutters(input: {
  docked: boolean;
  hasReports: boolean;
  panelWidth: number;
  contentMaxWidth: number | undefined;
  outlineInset: number;
  baseGutter?: number;
}): { paddingLeft: number; paddingRight: number } {
  const baseGutter = input.baseGutter ?? CHAT_COLUMN_BASE_GUTTER;
  const safeRightInset = Math.max(0, input.outlineInset);
  const minRight = baseGutter + safeRightInset;
  if (!input.docked || !input.hasReports) {
    const paddingLeft =
      safeRightInset > 0 && input.contentMaxWidth !== undefined && input.panelWidth > 0
        ? Math.max(
            baseGutter,
            Math.min(minRight, input.panelWidth - (minRight + input.contentMaxWidth)),
          )
        : baseGutter;
    return { paddingLeft, paddingRight: minRight };
  }
  const railWidth = resolveSubagentReportRailWidth(input.panelWidth, safeRightInset);
  const railEnd = resolveSubagentReportRailEnd(safeRightInset, railWidth);
  return {
    paddingLeft: Math.max(baseGutter, railEnd),
    paddingRight: minRight,
  };
}

/**
 * Maps currently visible timeline row IDs directly to structured report IDs belonging to the
 * current Main Session. Never walks backward across unrelated rows, so scrolling over arbitrary
 * later messages cannot falsely activate or mark an earlier report read.
 */
export function resolveVisibleReportIds(input: {
  visibleRowIds: readonly string[];
  displayedRows: readonly StreamItem[];
  reports: readonly SubagentReportEntry[];
}): string[] {
  const { visibleRowIds, displayedRows, reports } = input;
  if (visibleRowIds.length === 0 || reports.length === 0) return [];

  const byStreamId = new Map<string, SubagentReportEntry>();
  const byMessageId = new Map<string, SubagentReportEntry>();
  for (const report of reports) {
    if (report.streamItemId) byStreamId.set(report.streamItemId, report);
    if (report.streamMessageId) byMessageId.set(report.streamMessageId, report);
  }

  const rowById = new Map<string, StreamItem>();
  for (const row of displayedRows) {
    rowById.set(row.id, row);
  }

  const seen = new Set<string>();
  const matchedIds: string[] = [];
  for (const rowId of visibleRowIds) {
    const row = rowById.get(rowId);
    if (!row) continue;
    const matched = byStreamId.get(row.id) ?? byMessageId.get(getStreamItemMessageId(row));
    if (!matched || seen.has(matched.id)) continue;
    seen.add(matched.id);
    matchedIds.push(matched.id);
  }
  return matchedIds;
}

/**
 * Maps currently visible displayed timeline rows to authoritative unread formal Main Control
 * outputs (`summary.entries` ∩ `summary.unreadEntryIds`) bound to a stable anchor in the
 * displayed timeline. Across epochs, only exact message or thread identity can bind.
 */
export function resolveVisibleUnreadMainOutputEntries(input: {
  visibleRowIds: readonly string[];
  displayedRows: readonly StreamItem[];
  topicReadSummary: WorkspaceTopicReadSummary | null | undefined;
  timelineEpoch: string | null;
  threadEntries?: readonly TopicThreadEntry[];
}): WorkspaceTopicReadOutput[] {
  const { visibleRowIds, displayedRows, topicReadSummary, timelineEpoch, threadEntries } = input;
  if (
    visibleRowIds.length === 0 ||
    displayedRows.length === 0 ||
    !topicReadSummary ||
    topicReadSummary.unreadEntryIds.length === 0
  ) {
    return [];
  }

  const visibleIdSet = new Set(visibleRowIds);
  const unreadIdSet = new Set(topicReadSummary.unreadEntryIds);
  const threadById =
    threadEntries && threadEntries.length > 0
      ? new Map(threadEntries.map((entry) => [entry.entryId, entry]))
      : null;
  const matched: WorkspaceTopicReadOutput[] = [];
  const seen = new Set<string>();
  for (const output of topicReadSummary.entries) {
    if (!unreadIdSet.has(output.entryId) || seen.has(output.entryId)) continue;
    const matchedThread =
      output.threadEntryId && threadById ? threadById.get(output.threadEntryId) : undefined;
    const anchor = resolveMainOutputTimelineAnchor({
      output,
      summaryEpoch: topicReadSummary.epoch,
      items: displayedRows,
      timelineEpoch,
      matchedThread,
    });
    if (!anchor || !visibleIdSet.has(anchor.id)) continue;
    seen.add(output.entryId);
    matched.push(output);
  }
  return matched;
}

export type MainOutputJumpPlan =
  | { status: "reject" }
  | { status: "update_host" }
  | {
      status: "run";
      needsRemoteLocate: boolean;
      resolvedLocalItemId: string | null;
      directAnchor: { epoch: string; anchor: { kind: "assistant_reply"; seq: number } } | null;
      locateMessageId: string | null;
      locateReportId?: string;
      markReadOnLand: true;
    };

function findExactLoadedMainOutputItem(input: {
  report: Pick<
    SubagentReportEntry,
    "id" | "streamItemId" | "streamMessageId" | "threadEntryId" | "epoch" | "seq"
  >;
  items: readonly StreamItem[];
  timelineEpoch: string | null;
}): AssistantMessageItem | undefined {
  const { report, items, timelineEpoch } = input;
  const epochMismatch =
    report.epoch !== null && timelineEpoch !== null && report.epoch !== timelineEpoch;
  if (!epochMismatch && report.streamItemId) {
    const matchedById: AssistantMessageItem[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (
        seen.has(item.id) ||
        item.id !== report.streamItemId ||
        !isEpochCompatibleAssistantItem(item, timelineEpoch ?? report.epoch)
      ) {
        continue;
      }
      seen.add(item.id);
      matchedById.push(item);
    }
    if (matchedById.length === 1) return matchedById[0];
  }

  return resolveMainOutputTimelineAnchor({
    output: {
      entryId: report.id,
      messageId: report.streamMessageId,
      seq: report.seq ?? undefined,
      threadEntryId: report.threadEntryId,
    },
    summaryEpoch: report.epoch,
    items,
    timelineEpoch,
  });
}

/**
 * Plans directory click navigation for a server-backed `main_output` entry.
 * Only lands and marks read on an exact formal reply (loaded `assistant_message` or rendered
 * `thread:<threadEntryId>` reply, or server-fetched `(epoch, seq)` / `messageId` `assistant_reply`).
 * Topic-root-only (`rootMessageId`/`topicKey`) and anchorless entries fail closed (`reject`)
 * without ever falling back to a `user_message` prompt or silently marking read.
 */
export function planMainOutputReportJump(input: {
  report: Pick<
    SubagentReportEntry,
    "id" | "streamItemId" | "streamMessageId" | "threadEntryId" | "epoch" | "seq"
  >;
  items: readonly StreamItem[];
  timelineEpoch: string | null;
  supportsTimelineLocate: boolean;
  isFetchingThreadEntries?: boolean;
}): MainOutputJumpPlan {
  const { report, items, timelineEpoch, supportsTimelineLocate } = input;
  const loadedMain = findExactLoadedMainOutputItem({ report, items, timelineEpoch });
  if (loadedMain) {
    return {
      status: "run",
      needsRemoteLocate: false,
      resolvedLocalItemId: loadedMain.id,
      directAnchor: null,
      locateMessageId: null,
      markReadOnLand: true,
    };
  }
  if (report.threadEntryId && report.seq === null && input.isFetchingThreadEntries) {
    return {
      status: "run",
      needsRemoteLocate: false,
      resolvedLocalItemId: `${CANONICAL_THREAD_PREFIX}${report.threadEntryId}`,
      directAnchor: null,
      locateMessageId: null,
      markReadOnLand: true,
    };
  }
  if (
    report.epoch !== null &&
    report.seq !== null &&
    (timelineEpoch === null || report.epoch === timelineEpoch)
  ) {
    return {
      status: "run",
      needsRemoteLocate: true,
      resolvedLocalItemId: null,
      directAnchor: {
        epoch: report.epoch,
        anchor: { kind: "assistant_reply", seq: report.seq },
      },
      locateMessageId: null,
      markReadOnLand: true,
    };
  }
  const messageId = report.streamMessageId?.trim() || undefined;
  if (isAnonymousAcpOutput(report.id)) {
    if (!supportsTimelineLocate) return { status: "update_host" };
    return {
      status: "run",
      needsRemoteLocate: true,
      resolvedLocalItemId: null,
      directAnchor: null,
      locateMessageId: null,
      locateReportId: report.id,
      markReadOnLand: true,
    };
  }
  if (messageId) {
    if (!supportsTimelineLocate) return { status: "update_host" };
    return {
      status: "run",
      needsRemoteLocate: true,
      resolvedLocalItemId: null,
      directAnchor: null,
      locateMessageId: messageId,
      markReadOnLand: true,
    };
  }
  return { status: "reject" };
}

export type UnloadedTimelineSubagentReportJumpAction =
  | { kind: "fetch_cursor"; epoch: string; seq: number }
  | { kind: "load_older_for_correlation"; reportCorrelationId: string }
  | { kind: "open_topic" }
  | { kind: "stay_timeline" };

export function extractSubagentReportCorrelationId(
  report: Pick<SubagentReportEntry, "reportCorrelationId"> & { id?: string },
): string | undefined {
  const explicit = normalizeReportCorrelationId(report.reportCorrelationId);
  if (explicit) return explicit;
  if (report.id?.startsWith(CANONICAL_REPORT_PREFIX)) {
    return normalizeReportCorrelationId(report.id.slice(CANONICAL_REPORT_PREFIX.length));
  }
  return undefined;
}

/**
 * Decides what Timeline view should do when a clicked directory report is not yet in the loaded
 * Timeline rows:
 * - Explicit Timeline cursor: fetch that cursor in Timeline (never auto-switch to Topic).
 * - Explicit Timeline row identity (`streamItemId`/`streamMessageId`): stay in Timeline.
 * - Correlated dual-written report (`reportCorrelationId`): load older Timeline pages while
 *   available to locate the Timeline copy by exact correlation ID; otherwise stay safely in
 *   Timeline without auto-switching to Topic.
 * - True Topic-only report (no Timeline copy, no `reportCorrelationId`, has Topic thread target):
 *   open Topic when the workspace has Topic enabled.
 */
export function planUnloadedTimelineSubagentReportJump(input: {
  report: Pick<
    SubagentReportEntry,
    | "reportCorrelationId"
    | "streamItemId"
    | "streamMessageId"
    | "threadEntryId"
    | "epoch"
    | "seq"
    | "topicKey"
    | "taskId"
    | "rootMessageId"
  > & { id?: string };
  workspaceHasTopic: boolean;
  hasOlderTimeline: boolean;
  cursorFetchSettled: boolean;
  olderHistoryExhausted: boolean;
}): UnloadedTimelineSubagentReportJumpAction {
  const { report, workspaceHasTopic, hasOlderTimeline, cursorFetchSettled, olderHistoryExhausted } =
    input;

  if (report.epoch !== null && report.seq !== null) {
    return cursorFetchSettled
      ? { kind: "stay_timeline" }
      : { kind: "fetch_cursor", epoch: report.epoch, seq: report.seq };
  }

  if (report.streamItemId || report.streamMessageId) {
    return { kind: "stay_timeline" };
  }

  const reportCorrelationId = extractSubagentReportCorrelationId(report);
  if (reportCorrelationId) {
    return hasOlderTimeline && !olderHistoryExhausted
      ? { kind: "load_older_for_correlation", reportCorrelationId }
      : { kind: "stay_timeline" };
  }

  const hasTopicTarget = Boolean(
    report.threadEntryId &&
    resolveTopicKeyFromRefs({
      topicKey: report.topicKey,
      taskId: report.taskId,
      rootMessageId: report.rootMessageId,
    }),
  );
  if (workspaceHasTopic && hasTopicTarget) {
    return { kind: "open_topic" };
  }

  return { kind: "stay_timeline" };
}

export type SubagentReportDirectorySurface = "rail" | "drawer";

export interface SubagentReportTabPageAnchor {
  page: number;
  anchorReportId: string | null;
  anchorIndex: number;
}

export interface SubagentReportDrawerStageGeometryInput {
  overlayTop: number;
  overlayBottom: number;
  hostBottom: number;
  bottomClearance: number;
  compact: boolean;
}

export interface SubagentReportDrawerStageGeometry {
  topInset: number;
  bottomInset: number;
  compactPanelHeight: number | null;
}

const COMPACT_DRAWER_FLOATED_RATIO = 0.85;
const MIN_COMPACT_FLOATED_DRAWER_HEIGHT = 240;

export const DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY: SubagentReportDrawerStageGeometry = {
  topInset: 0,
  bottomInset: 0,
  compactPanelHeight: null,
};

/**
 * Computes modal drawer stage insets so the drawer stays strictly above the owning pane's
 * bottom track lane (`hostBottom - bottomClearance`) on both web and native without ever trading
 * away zero task-bar overlap for a fixed minimum height.
 */
export function resolveSubagentReportDrawerStageGeometry(
  input: SubagentReportDrawerStageGeometryInput,
): SubagentReportDrawerStageGeometry {
  const safeOverlayTop = Number.isFinite(input.overlayTop) ? Math.max(0, input.overlayTop) : 0;
  const topInset = Math.ceil(safeOverlayTop);
  const overlayHeight = Math.max(0, input.overlayBottom - safeOverlayTop);
  if (!(overlayHeight > 0)) {
    return { ...DEFAULT_SUBAGENT_REPORT_DRAWER_STAGE_GEOMETRY, topInset };
  }
  const safeClearance = Number.isFinite(input.bottomClearance)
    ? Math.max(0, input.bottomClearance)
    : 0;
  const safeBottomY = input.hostBottom - safeClearance;
  const rawBottomInset = Math.max(0, Math.ceil(input.overlayBottom - safeBottomY));
  const maxBottomInset = Math.max(0, Math.floor(overlayHeight - 1));
  const bottomInset = Math.min(rawBottomInset, maxBottomInset);

  if (!input.compact || bottomInset <= 0) {
    return { topInset, bottomInset, compactPanelHeight: null };
  }

  const availableHeight = Math.max(0, Math.floor(overlayHeight - bottomInset));
  if (!(availableHeight > 0)) {
    return { topInset, bottomInset, compactPanelHeight: null };
  }

  const preferredHeight = Math.round(availableHeight * COMPACT_DRAWER_FLOATED_RATIO);
  const minCompactHeight = Math.min(availableHeight, MIN_COMPACT_FLOATED_DRAWER_HEIGHT);
  const compactPanelHeight = Math.min(availableHeight, Math.max(preferredHeight, minCompactHeight));
  return { topInset, bottomInset, compactPanelHeight };
}

export function formatReportTimestamp(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "--:--";
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${hours}:${minutes}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}/${day} ${hours}:${minutes}`;
}

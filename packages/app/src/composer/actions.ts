import { retainAttachmentForGarbageCollection } from "@/attachments/service";
import type { ActiveTopicReplyTarget } from "@/stores/topic-stream-view-store";
import {
  composePromptTextWithQuotes,
  getNonemptyQuoteAttachments,
  hasSlashCommandWithQuotes,
  providerRequiresUnquotedSlashCommand,
  resolveSharedQuoteTopic,
} from "@/attachments/quote";
import {
  isMainOutputReportId,
  resolveBoundReplyReportId,
} from "@/agent-stream/subagent-reports/model";
import {
  buildSubagentReportScopeKey,
  normalizeSubagentReportResolutionScope,
  useSubagentReportsStore,
  type PendingReportReplyIntent,
  type SubagentReportResolutionScope,
} from "@/agent-stream/subagent-reports/store";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { providersSnapshotQuery } from "@/data/providers-snapshot";
import { queryClient } from "@/data/query-client";
import type { SelectedFile } from "@/attachments/selected-file";
import { FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  QuoteComposerAttachment,
  UserComposerAttachment,
} from "@/attachments/types";
import {
  isWorkspaceAttachment,
  userAttachmentsOnly,
} from "@/attachments/workspace-attachment-utils";
import {
  splitComposerAttachmentsForSubmit,
  type ComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import { normalizeTextAndMentionAttachments } from "@/composer/entity-mentions";
import { createUserMessage, generateMessageId, type UserMessageItem } from "@/types/stream";
import type { MessageSubmissionRejectionOutcome } from "@/composer/submission/model";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";
import { i18n } from "@/i18n/i18next";

export interface QueuedTopicReply {
  workspaceId: string;
  target: ActiveTopicReplyTarget;
  clientMessageId: string;
}

export interface ResolveQuotedTopicRoutingTargetInput {
  attachments: readonly ComposerAttachment[];
  activeReplyTopic?: ActiveTopicReplyTarget | null;
}

/**
 * Implicit routing from the main composer needs every excerpt to identify the same topic.
 * An explicit topic composer already has its own destination.
 */
export function resolveQuotedTopicRoutingTarget(
  input: ResolveQuotedTopicRoutingTargetInput,
): ActiveTopicReplyTarget | null {
  if (input.activeReplyTopic) {
    return null;
  }

  const quotes = getNonemptyQuoteAttachments(input.attachments);
  const first = quotes[0];
  const shared = resolveSharedQuoteTopic(quotes);
  if (!first || !shared) return null;

  return {
    topicKey: shared.topicKey,
    ...(shared.taskId ? { taskId: shared.taskId } : {}),
    rootMessageId: shared.rootMessageId,
    promptPreview: first.text.replace(/\s+/g, " ").trim().slice(0, 120),
    routeMode: "auto",
  };
}

export interface QueuedComposerMessage {
  id: string;
  text: string;
  attachments: ComposerAttachment[];
  topicReply?: QueuedTopicReply;
  /** Client-only report binding for the exact text of an inlined burst. */
  boundReportId?: string;
  /**
   * Client-only originating Main Control report scope frozen at enqueue time, kept separate from
   * the destination queue's `agentId`. Never serialized onto the wire.
   */
  reportResolutionScope?: SubagentReportResolutionScope;
  /**
   * Present when a queued report reply already started a wire send whose outcome was lost.
   * Prevents automatic queue drain from minting a new ID or blindly resending it.
   */
  reportReplyUncertainty?: PendingReportReplyIntent;
  /** Earlier sends of this same reply can be confirmed after a manual retry. */
  earlierReportReplyAttemptIds?: string[];
}

export function matchesUncertainQueuedReportReply(
  item: QueuedComposerMessage,
  intent: PendingReportReplyIntent,
): boolean {
  const pending = item.reportReplyUncertainty;
  const scopeKey = buildSubagentReportScopeKey(intent);
  return (
    !item.topicReply &&
    item.id === intent.clientMessageId &&
    pending !== undefined &&
    pending.clientMessageId === intent.clientMessageId &&
    pending.targetAgentId === intent.targetAgentId &&
    pending.reportId === intent.reportId &&
    (pending.attemptId === intent.attemptId ||
      item.earlierReportReplyAttemptIds?.includes(intent.attemptId) === true) &&
    buildSubagentReportScopeKey(pending) === scopeKey &&
    (!item.reportResolutionScope ||
      buildSubagentReportScopeKey(item.reportResolutionScope) === scopeKey)
  );
}

export function hasBoundSubagentReportCandidate(
  attachments: readonly ComposerAttachment[],
): boolean {
  return attachments.some(
    (attachment) => attachment.kind === "quote" && Boolean(attachment.reportId?.trim()),
  );
}

/**
 * Binds a confirmation/subagent report quote into the composer draft without allowing two
 * different report quotes to accumulate and cancel each other out. Non-report attachments
 * (images, files, workspace files, forge refs) are preserved.
 */
export function upsertBoundSubagentReportQuote(
  attachments: readonly UserComposerAttachment[],
  quote: QuoteComposerAttachment,
): UserComposerAttachment[] {
  if (!quote.reportId?.trim()) {
    return [...attachments, quote];
  }
  const withoutPreviousBoundReport = attachments.filter(
    (attachment) => !(attachment.kind === "quote" && Boolean(attachment.reportId?.trim())),
  );
  return [...withoutPreviousBoundReport, quote];
}

export interface AttachmentPersister {
  persistFromBlob: (input: {
    blob: Blob;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  persistFromFileUri: (input: {
    uri: string;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  persistFromDataUrl: (input: {
    dataUrl: string;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  deleteAttachments: (metadata: AttachmentMetadata[]) => Promise<void> | void;
}

export interface ComposerSendClient {
  sendAgentMessage: (
    agentId: string,
    text: string,
    options: {
      messageId: string;
      reportReplyId?: string;
      reportReplyAttemptId?: string;
      activeTurnBehavior?: ActiveTurnBehavior;
      images: Array<{ data: string; mimeType: string }>;
      attachments: ReturnType<typeof splitComposerAttachmentsForSubmit>["attachments"];
    },
  ) => Promise<unknown>;
  supportsAgentReportReplyReceipt?: () => boolean;
  getAgentReportReplyOutcome?: (
    agentId: string,
    messageId: string,
    reportReplyId: string,
    reportReplyAttemptId: string,
  ) => Promise<"accepted" | "unknown" | "absent">;
  uploadFile: (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => Promise<{
    requestId: string;
    file: {
      type: "uploaded_file";
      id: string;
      fileName: string;
      mimeType: string;
      size: number;
      path: string;
    } | null;
    error: string | null;
  }>;
}

export interface ComposerCancelClient {
  cancelAgent: (agentId: string) => Promise<void> | void;
}

export interface MessageSubmissionWriter {
  begin: (agentId: string, message: UserMessageItem) => void;
  accept: (agentId: string, clientMessageId: string) => void;
  reject: (agentId: string, clientMessageId: string) => MessageSubmissionRejectionOutcome;
}

export interface QueueWriter {
  read: (agentId: string) => QueuedComposerMessage[];
  write: (
    updater: (prev: Map<string, QueuedComposerMessage[]>) => Map<string, QueuedComposerMessage[]>,
  ) => void;
}

export async function pickAndPersistImages(input: {
  pickImages: () => Promise<PickedImageAttachmentInput[] | null>;
  persister: Pick<
    AttachmentPersister,
    "persistFromBlob" | "persistFromFileUri" | "persistFromDataUrl"
  >;
}): Promise<AttachmentMetadata[]> {
  const result = await input.pickImages();
  if (!result?.length) return [];
  return await Promise.all(
    result.map(async (picked) => {
      const fileName = picked.fileName ?? null;
      const mimeType = picked.mimeType;
      if (picked.source.kind === "blob") {
        return await input.persister.persistFromBlob({
          blob: picked.source.blob,
          mimeType,
          fileName,
        });
      }
      if (picked.source.kind === "data_url") {
        return await input.persister.persistFromDataUrl({
          dataUrl: picked.source.dataUrl,
          mimeType,
          fileName,
        });
      }
      return await input.persister.persistFromFileUri({
        uri: picked.source.uri,
        mimeType,
        fileName,
      });
    }),
  );
}

export async function uploadFileAttachments(input: {
  client: ComposerSendClient;
  files: SelectedFile[];
  canUpload?: () => boolean;
}): Promise<Extract<ComposerAttachment, { kind: "file" }>[]> {
  const result: Extract<ComposerAttachment, { kind: "file" }>[] = [];
  const prepared: Array<{ fileName: string; mimeType: string; bytes: Uint8Array }> = [];

  for (const file of input.files) {
    const bytes = await file.readBytes();
    if (bytes.byteLength > FILE_UPLOAD_MAX_BYTES) {
      throw new Error(
        i18n.t("composer.errors.fileTooLarge", { size: "50MB", fileName: file.fileName }),
      );
    }
    prepared.push({
      fileName: file.fileName,
      mimeType: file.mimeType,
      bytes,
    });
  }

  for (const file of prepared) {
    if (input.canUpload?.() === false)
      throw new Error(i18n.t("topicWorkbench.control.writeUnavailable"));
    const response = await input.client.uploadFile(file);
    if (response.error || !response.file) {
      throw new Error(response.error ?? "Upload failed.");
    }
    result.push({ kind: "file", attachment: response.file });
  }

  return result;
}

export function removeComposerAttachmentAtIndex<T extends ComposerAttachment>(input: {
  attachments: T[];
  index: number;
  deleteAttachments: AttachmentPersister["deleteAttachments"];
}): T[] {
  const removed = input.attachments[input.index];
  if (removed?.kind === "image") {
    void input.deleteAttachments([removed.metadata]);
  }
  return input.attachments.filter((_, i) => i !== input.index);
}

export interface CancelComposerAgentInput {
  client: ComposerCancelClient | null;
  agentId: string;
  isAgentRunning: boolean;
  isCancellingAgent: boolean;
  isConnected: boolean;
}

export function cancelComposerAgent(input: CancelComposerAgentInput): Promise<void> | null {
  if (!input.isAgentRunning || input.isCancellingAgent) return null;
  if (!input.isConnected || !input.client) return null;
  try {
    return Promise.resolve(input.client.cancelAgent(input.agentId));
  } catch (error) {
    return Promise.reject(error);
  }
}

export interface DispatchComposerAgentMessageInput {
  client: ComposerSendClient;
  agentId: string;
  provider?: string | null;
  providerSnapshot?: {
    client: Pick<DaemonClient, "getProvidersSnapshot">;
    serverId: string;
    cwd?: string | null;
  };
  text: string;
  attachments: ComposerAttachment[];
  attachmentSubmitFormat?: ComposerAttachmentSubmitFormat;
  encodeImages: (
    images: AttachmentMetadata[],
  ) => Promise<Array<{ data: string; mimeType: string }> | undefined>;
  submission: MessageSubmissionWriter;
  activeTurnBehavior?: ActiveTurnBehavior;
  activeTurnId?: string;
  clientMessageId?: string;
  /**
   * Optional Main Session scope for recording verified canonical subagent report resolution
   * after `sendAgentMessage` succeeds (covers legacy Main Control without topic and ordinary
   * timeline replies). Passing `null` explicitly disables resolution (e.g. legacy queue entries).
   */
  reportResolutionScope?: SubagentReportResolutionScope | null;
  /** Client-only report binding for the exact text of an inlined burst. */
  boundReportId?: string;
  /**
   * Optional hook invoked right after durable pending-reply persistence succeeds and immediately
   * before `sendAgentMessage` is dispatched on the wire.
   */
  onReportReplyDispatched?: (intent: PendingReportReplyIntent) => void;
}

interface PendingReportReplyTracker {
  beginAndPersist: () => Promise<PendingReportReplyIntent | null>;
  settleLiveReceipt: (receipt: unknown) => void;
  endInFlight: () => void;
}

function receiptConfirmsReportReply(
  receipt: unknown,
  expectedReportId: string,
  expectedAttemptId: string,
): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  const candidate = receipt as {
    reportReplyId?: unknown;
    reportReplyAttemptId?: unknown;
  };
  return (
    candidate.reportReplyId === expectedReportId &&
    candidate.reportReplyAttemptId === expectedAttemptId
  );
}

type ReportReplyOutcomeClient = Pick<
  ComposerSendClient,
  "supportsAgentReportReplyReceipt" | "getAgentReportReplyOutcome"
>;

export async function checkUncertainReportReplyOutcome(input: {
  client: ReportReplyOutcomeClient;
  intent: PendingReportReplyIntent;
}): Promise<"accepted" | "unknown" | "absent"> {
  if (
    input.client.supportsAgentReportReplyReceipt?.() === false ||
    typeof input.client.getAgentReportReplyOutcome !== "function"
  ) {
    return "unknown";
  }
  const scopeKey = buildSubagentReportScopeKey(input.intent);
  try {
    const outcome = await input.client.getAgentReportReplyOutcome(
      input.intent.targetAgentId,
      input.intent.clientMessageId,
      input.intent.reportId,
      input.intent.attemptId,
    );
    if (outcome === "accepted" && !isMainOutputReportId(input.intent.reportId)) {
      useSubagentReportsStore.getState().resolvePendingReportReply(scopeKey, input.intent);
    }
    return outcome;
  } catch {
    return "unknown";
  }
}

function createPendingReportReplyTracker(input: {
  client: ComposerSendClient;
  agentId: string;
  clientMessageId: string;
  text: string;
  attachments: ComposerAttachment[];
  boundReportId?: string;
  reportResolutionScope?: SubagentReportResolutionScope | null;
}): PendingReportReplyTracker | null {
  if (input.client.supportsAgentReportReplyReceipt?.() === false) return null;
  const scope = normalizeSubagentReportResolutionScope(input.reportResolutionScope);
  if (!scope) return null;
  const reportId = resolveBoundReplyReportId({
    text: input.text,
    attachments: input.attachments,
    boundReportId: input.boundReportId,
  });
  if (!reportId) return null;
  const scopeKey = buildSubagentReportScopeKey(scope);
  const attemptId = generateMessageId();
  const match = {
    targetAgentId: input.agentId,
    clientMessageId: input.clientMessageId,
    reportId,
    attemptId,
  };
  const intent: PendingReportReplyIntent = { ...scope, ...match };
  // Server-backed `main_output` confirmations resolve exclusively through the authoritative
  // `WorkspaceTopicReadSnapshot` once the host accepts `reportReplyId` + `reportReplyAttemptId`.
  // Still attach wire binding & queued uncertainty metadata without writing local resolution state.
  if (isMainOutputReportId(reportId)) {
    return {
      beginAndPersist: async () => intent,
      settleLiveReceipt: () => {},
      endInFlight: () => {},
    };
  }
  let markedInFlight = false;
  return {
    beginAndPersist: async () => {
      const store = useSubagentReportsStore.getState();
      store.beginInFlightReportReply(scopeKey, match);
      markedInFlight = true;
      return (await store.persistPendingReportReply(intent)) ? intent : null;
    },
    settleLiveReceipt: (receipt) => {
      const store = useSubagentReportsStore.getState();
      if (receiptConfirmsReportReply(receipt, reportId, attemptId)) {
        store.resolvePendingReportReply(scopeKey, match);
      } else {
        store.clearPendingReportReply(scopeKey, match);
      }
    },
    endInFlight: () => {
      if (!markedInFlight) return;
      markedInFlight = false;
      useSubagentReportsStore.getState().endInFlightReportReply(scopeKey, match);
    },
  };
}

export async function dispatchComposerAgentMessage(
  input: DispatchComposerAgentMessageInput,
): Promise<void> {
  if (hasSlashCommandWithQuotes(input.text, input.attachments)) {
    let provider = input.provider;
    const snapshot = input.providerSnapshot;
    if (snapshot && provider && !BUILTIN_PROVIDER_IDS.includes(provider)) {
      const query = providersSnapshotQuery({ ...snapshot, client: () => snapshot.client });
      const data = await queryClient.ensureQueryData(query);
      provider = data.entries.find((entry) => entry.provider === provider)?.derivedFromProviderId;
    }
    if (providerRequiresUnquotedSlashCommand(provider)) {
      throw new Error(i18n.t("composer.errors.removeQuotesForSlashCommand"));
    }
  }
  const submittedText = composePromptTextWithQuotes(input.text, input.attachments);
  const wirePayload = splitComposerAttachmentsForSubmit(input.attachments, {
    format: input.attachmentSubmitFormat,
  });
  const clientMessageId = input.clientMessageId ?? generateMessageId();
  const reportReply = createPendingReportReplyTracker({
    client: input.client,
    agentId: input.agentId,
    clientMessageId,
    text: input.text,
    attachments: input.attachments,
    boundReportId: input.boundReportId,
    reportResolutionScope: input.reportResolutionScope,
  });
  const userMessage = createUserMessage({
    clientMessageId,
    text: submittedText,
    timestamp: new Date(),
    images: wirePayload.images,
    attachments: wirePayload.attachments,
    ...(input.activeTurnBehavior === "steer" && input.activeTurnId
      ? { turnId: input.activeTurnId }
      : {}),
  });
  input.submission.begin(input.agentId, userMessage);
  try {
    const imagesData = await input.encodeImages(wirePayload.images);
    const activeReportReply = reportReply ? await reportReply.beginAndPersist() : null;
    if (activeReportReply) {
      input.onReportReplyDispatched?.(activeReportReply);
    }
    const receipt = await input.client.sendAgentMessage(input.agentId, submittedText, {
      messageId: clientMessageId,
      ...(activeReportReply
        ? {
            reportReplyId: activeReportReply.reportId,
            reportReplyAttemptId: activeReportReply.attemptId,
          }
        : {}),
      ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
      images: imagesData ?? [],
      attachments: wirePayload.attachments,
    });
    input.submission.accept(input.agentId, clientMessageId);
    if (activeReportReply && reportReply) {
      reportReply.settleLiveReceipt(receipt);
    }
  } catch (error) {
    input.submission.reject(input.agentId, clientMessageId);
    throw error;
  } finally {
    reportReply?.endInFlight();
  }
}

export interface QueueComposerMessageInput {
  agentId: string;
  text: string;
  attachments: ComposerAttachment[];
  queue: QueueWriter;
  topicReply?: QueuedTopicReply;
  boundReportId?: string;
  reportResolutionScope?: SubagentReportResolutionScope;
}

export interface QueueComposerMessageResult {
  queued: QueuedComposerMessage | null;
}

export function queueComposerMessage(input: QueueComposerMessageInput): QueueComposerMessageResult {
  const normalized = normalizeTextAndMentionAttachments({
    text: input.text,
    attachments: input.attachments,
  });
  const trimmed = normalized.text;
  const attachments = normalized.attachments;
  if (!trimmed && attachments.length === 0) {
    return { queued: null };
  }
  const { boundReportId } = input;
  const hasReportReference =
    boundReportId === undefined
      ? hasBoundSubagentReportCandidate(attachments)
      : Boolean(
          resolveBoundReplyReportId({
            text: trimmed,
            attachments,
            boundReportId,
          }),
        );
  const reportResolutionScope = hasReportReference
    ? normalizeSubagentReportResolutionScope(input.reportResolutionScope)
    : undefined;
  const inlinedReportBinding =
    reportResolutionScope && resolveBoundReplyReportId({ text: trimmed, boundReportId })
      ? boundReportId
      : undefined;
  const item: QueuedComposerMessage = {
    id: generateMessageId(),
    text: trimmed,
    attachments,
    ...(input.topicReply ? { topicReply: input.topicReply } : {}),
    ...(inlinedReportBinding ? { boundReportId: inlinedReportBinding } : {}),
    ...(reportResolutionScope ? { reportResolutionScope } : {}),
  };
  input.queue.write((prev) => {
    const next = new Map(prev);
    next.set(input.agentId, [...(prev.get(input.agentId) ?? []), item]);
    return next;
  });
  return { queued: item };
}

export interface EditQueuedComposerMessageInput {
  agentId: string;
  messageId: string;
  queue: QueueWriter;
  acceptDraft: (item: QueuedComposerMessage) => boolean;
}

export function editQueuedComposerMessage(input: EditQueuedComposerMessageInput): boolean {
  const item = input.queue.read(input.agentId).find((q) => q.id === input.messageId);
  if (!item || item.reportReplyUncertainty || !input.acceptDraft(item)) return false;
  input.queue.write((prev) => {
    const entries = prev.get(input.agentId);
    if (!entries?.includes(item)) return prev;
    const next = new Map(prev);
    next.set(
      input.agentId,
      entries.filter((q) => q !== item),
    );
    return next;
  });
  return true;
}

export interface QueuedComposerMessageSubmitMeta {
  messageId: string;
  markReportReplyDispatched: (intent: PendingReportReplyIntent) => void;
}

export interface SendQueuedComposerMessageNowInput {
  agentId: string;
  messageId: string;
  queue: QueueWriter;
  submitMessage: (
    input: Omit<
      QueuedComposerMessage,
      "id" | "reportReplyUncertainty" | "earlierReportReplyAttemptIds"
    >,
    meta: QueuedComposerMessageSubmitMeta,
  ) => Promise<void | "recovered">;
  reportReplyOutcome?: { serverId: string; client: ReportReplyOutcomeClient };
  unconfirmedReportReplyMessage?: string;
  failedToSendMessage?: string;
}

export type SendQueuedComposerMessageNowResult =
  | { status: "missing" }
  | { status: "submitted" | "recovered" }
  | { status: "failed" | "unconfirmed"; errorMessage: string };

function checkQueuedReportReplyOutcome(
  input: SendQueuedComposerMessageNowInput,
  item: QueuedComposerMessage,
  intent: PendingReportReplyIntent,
): Promise<"accepted" | "unknown" | "absent"> {
  const outcomeHost = input.reportReplyOutcome;
  if (
    !outcomeHost ||
    outcomeHost.serverId !== intent.serverId ||
    intent.targetAgentId !== input.agentId ||
    !matchesUncertainQueuedReportReply(item, intent)
  ) {
    return Promise.resolve("unknown");
  }
  return checkUncertainReportReplyOutcome({ client: outcomeHost.client, intent });
}

export async function sendQueuedComposerMessageNow(
  input: SendQueuedComposerMessageNowInput,
): Promise<SendQueuedComposerMessageNowResult> {
  const item = input.queue.read(input.agentId).find((q) => q.id === input.messageId);
  if (!item) return { status: "missing" };
  const {
    id: messageId,
    reportReplyUncertainty,
    earlierReportReplyAttemptIds,
    ...submitPayload
  } = item;

  function replaceItem(replacement: QueuedComposerMessage | null) {
    input.queue.write((prev) => {
      const remaining = (prev.get(input.agentId) ?? []).filter((q) => q !== item);
      return new Map(prev).set(
        input.agentId,
        replacement ? [replacement, ...remaining] : remaining,
      );
    });
  }

  const intent = item.topicReply ? undefined : reportReplyUncertainty;
  if (intent) {
    const outcome = await checkQueuedReportReplyOutcome(input, item, intent);
    if (!input.queue.read(input.agentId).includes(item)) return { status: "missing" };
    if (outcome === "unknown") {
      return {
        status: "unconfirmed",
        errorMessage: input.unconfirmedReportReplyMessage ?? i18n.t("composer.errors.failedToSend"),
      };
    }
    if (outcome === "accepted") {
      replaceItem(null);
      return { status: "recovered" };
    }
  }
  const releaseImages = item.topicReply
    ? splitComposerAttachmentsForSubmit(item.attachments).images.map(({ id }) =>
        retainAttachmentForGarbageCollection(id),
      )
    : [];
  // An "absent" read can race the original send. Keep its queue binding during the retry.
  if (!intent) replaceItem(null);
  const confirmedDuringRetry = () =>
    intent !== undefined && !input.queue.read(input.agentId).includes(item);

  function requeue(queuedItem: QueuedComposerMessage, dispatched?: PendingReportReplyIntent) {
    let requeuedItem = queuedItem;
    if (dispatched) {
      requeuedItem = { ...queuedItem, reportReplyUncertainty: dispatched };
      if (intent) {
        requeuedItem.earlierReportReplyAttemptIds = [
          ...(earlierReportReplyAttemptIds ?? []),
          intent.attemptId,
        ];
      }
    }
    replaceItem(requeuedItem);
  }

  let dispatchedReportReply: PendingReportReplyIntent | undefined;
  try {
    const result = await input.submitMessage(submitPayload, {
      messageId,
      markReportReplyDispatched: (dispatchedIntent) => {
        dispatchedReportReply = dispatchedIntent;
      },
    });
    if (confirmedDuringRetry()) return { status: "recovered" };
    if (intent) replaceItem(null);
    return { status: result === "recovered" ? "recovered" : "submitted" };
  } catch (error) {
    if (confirmedDuringRetry()) return { status: "recovered" };
    requeue(item, dispatchedReportReply);
    return {
      status: "failed",
      errorMessage:
        error instanceof Error
          ? error.message
          : (input.failedToSendMessage ?? i18n.t("composer.errors.failedToSend")),
    };
  } finally {
    for (const release of releaseImages) release();
  }
}

export interface OpenComposerAttachmentInput {
  attachment: ComposerAttachment;
  setLightboxMetadata: (metadata: AttachmentMetadata) => void;
  openWorkspaceAttachment: (input: { attachment: ComposerAttachment }) => boolean;
  openExternalUrl: (url: string) => void;
}

export function openComposerAttachment(input: OpenComposerAttachmentInput): void {
  if (input.attachment.kind === "image") {
    input.setLightboxMetadata(input.attachment.metadata);
    return;
  }
  if (
    input.attachment.kind === "file" ||
    input.attachment.kind === "workspace_file" ||
    input.attachment.kind === "quote" ||
    input.attachment.kind === "mention_target"
  ) {
    return;
  }
  if (isWorkspaceAttachment(input.attachment)) {
    input.openWorkspaceAttachment({ attachment: input.attachment });
    return;
  }
  input.openExternalUrl(input.attachment.item.url);
}

export function buildForgeAttachment(item: ForgeSearchItem): UserComposerAttachment {
  return item.kind === "change_request"
    ? { kind: "forge_change_request", item }
    : { kind: "forge_issue", item };
}

function isForgeAttachment(
  attachment: UserComposerAttachment,
): attachment is Extract<
  UserComposerAttachment,
  { kind: "forge_issue" | "forge_change_request" | "github_issue" | "github_pr" }
> {
  return (
    attachment.kind === "forge_issue" ||
    attachment.kind === "forge_change_request" ||
    // COMPAT(githubAttachmentKinds): accept legacy persisted attachment kinds
    // until 2027-01-17, when supported floors are >= v0.2.0 and old drafts no
    // longer require them.
    attachment.kind === "github_issue" ||
    attachment.kind === "github_pr"
  );
}

export function toggleForgeAttachment(
  current: UserComposerAttachment[],
  item: ForgeSearchItem,
): UserComposerAttachment[] {
  const matches = (attachment: UserComposerAttachment) =>
    isForgeAttachment(attachment) &&
    attachment.item.kind === item.kind &&
    attachment.item.number === item.number;
  if (current.some(matches)) {
    return current.filter((attachment) => !matches(attachment));
  }
  return [...current, buildForgeAttachment(item)];
}

interface ToggleForgeAttachmentFromPickerInput {
  current: UserComposerAttachment[];
  item: ForgeSearchItem;
  markForgeAttachmentRemoved: (attachment: UserComposerAttachment) => void;
}

export function toggleForgeAttachmentFromPicker({
  current,
  item,
  markForgeAttachmentRemoved,
}: ToggleForgeAttachmentFromPickerInput): UserComposerAttachment[] {
  const existingAttachment = current.find(
    (attachment) =>
      isForgeAttachment(attachment) &&
      attachment.item.kind === item.kind &&
      attachment.item.number === item.number,
  );
  if (existingAttachment) {
    markForgeAttachmentRemoved(existingAttachment);
  }
  return toggleForgeAttachment(current, item);
}

export function findForgeItemByOption(
  items: readonly ForgeSearchItem[],
  optionId: string,
): ForgeSearchItem | undefined {
  return items.find((candidate) => `${candidate.kind}:${candidate.number}` === optionId);
}

export function isAttachmentSelectedForForgeItem(
  current: readonly ComposerAttachment[],
  item: ForgeSearchItem,
): boolean {
  return userAttachmentsOnly(current).some(
    (attachment) =>
      isForgeAttachment(attachment) &&
      attachment.item.kind === item.kind &&
      attachment.item.number === item.number,
  );
}

import type { ComposerAttachment } from "@/attachments/types";
import { queueVerifiedTopicInput, sameTopicScope } from "./topic-control-actions";
import {
  matchTopicControl,
  observeTopicControl,
  topicWriteGuard,
} from "./topic-control-observation";
import { resolveQuotedTopicRoutingTarget, type QueuedTopicReply } from "@/composer/actions";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { QueryClient } from "@tanstack/react-query";
import { composePromptTextWithQuotes, createQuoteAttachment } from "@/attachments/quote";
import {
  resolveComposerAttachmentSubmitFormat,
  splitComposerAttachmentsForSubmit,
} from "@/composer/attachments/submit";
import type { MessagePayload } from "@/composer/types";
import { i18n } from "@/i18n/i18next";
import { userAttachmentsOnly } from "@/attachments/workspace-attachment-utils";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import {
  buildDecisionRecoveryScope,
  buildLegacyDecisionRecoveryDraftKey,
  decisionRecoveryHydrated,
  migrateDraftToOrdinaryComposer,
  useDecisionRecoveryStore,
  useDraftStore,
} from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  buildTopicReplyDraftKey,
  type ActiveTopicReplyTarget,
} from "@/stores/topic-stream-view-store";
import { replyToWorkspaceTopic } from "@/topic-threads/queries";
import { generateMessageId } from "@/types/stream";
import { encodeImages } from "@/utils/encode-images";
import { isMainOutputReportId, resolveBoundReplyReportId } from "../subagent-reports/model";
import {
  buildSubagentReportScopeKey,
  normalizeSubagentReportResolutionScope,
  useSubagentReportsStore,
} from "../subagent-reports/store";

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function buildSubmissionSignature(
  trimmedText: string,
  routeMode: string,
  attachments: MessagePayload["attachments"],
): string {
  return JSON.stringify([trimmedText, routeMode, attachments]);
}

async function encodeTopicImages(
  images: ReturnType<typeof splitComposerAttachmentsForSubmit>["images"],
) {
  const encoded = await encodeImages(images);
  // The shared encoder omits failed items. Only a complete batch preserves the source order.
  if (images.length > 0 && encoded?.length !== images.length) {
    throw new Error(i18n.t("topicWorkbench.topicStream.imageEncodingFailed"));
  }
  return encoded ?? [];
}

async function uploadInlineImagesForTopicReply(
  client: DaemonClient,
  images: ReturnType<typeof splitComposerAttachmentsForSubmit>["images"],
  control?: TopicReplyControl,
) {
  const uploaded = [];
  const encodedImages = await encodeTopicImages(images);
  for (const [i, encoded] of encodedImages.entries()) {
    assertTopicReplyWritable(control);
    const meta = images[i];
    const ext = encoded.mimeType.split("/")[1] ?? "png";
    const response = await client.uploadFile({
      fileName: meta?.fileName?.trim() || `image-${meta?.id ?? i}.${ext}`,
      mimeType: encoded.mimeType,
      bytes: decodeBase64ToBytes(encoded.data),
    });
    if (response.error || !response.file) {
      throw new Error(response.error ?? "Upload failed.");
    }
    uploaded.push(response.file);
  }
  return uploaded;
}

async function sendLegacyQuotedTopicReply(input: {
  client: DaemonClient;
  agentId: string;
  activeReplyTopic: ActiveTopicReplyTarget;
  payload: MessagePayload;
  format: ReturnType<typeof resolveComposerAttachmentSubmitFormat>;
  clientMessageId: string;
  control?: TopicReplyControl;
}): Promise<boolean> {
  const { client, agentId, activeReplyTopic, payload, format, clientMessageId } = input;
  const topicQuote = createQuoteAttachment({
    text: activeReplyTopic.promptPreview || activeReplyTopic.topicKey,
    label: activeReplyTopic.leadTitle || activeReplyTopic.topicKey,
    topicKey: activeReplyTopic.topicKey,
    rootMessageId: activeReplyTopic.rootMessageId,
    taskId: activeReplyTopic.taskId,
  });
  const userQuotes = input.control?.burstQuotesInlined
    ? payload.attachments.filter((attachment) => attachment.kind !== "quote")
    : payload.attachments;
  const combinedAttachments = topicQuote.text ? [topicQuote, ...userQuotes] : userQuotes;
  const quotedText = composePromptTextWithQuotes(payload.text, combinedAttachments, "blockquote");
  const legacyWire = splitComposerAttachmentsForSubmit(combinedAttachments, { format });
  const imagesData = await encodeTopicImages(legacyWire.images);
  assertTopicReplyWritable(input.control);
  await client.sendAgentMessage(agentId, quotedText, {
    messageId: clientMessageId,
    images: imagesData,
    attachments: legacyWire.attachments,
  });
  return true;
}

export class TopicDecisionStaleQuestionError extends Error {
  readonly errorCode = "stale_blocking_question";
  readonly latestTask: WorkspaceTaskSummary | null;

  constructor(message: string, latestTask: WorkspaceTaskSummary | null) {
    super(message);
    this.name = "TopicDecisionStaleQuestionError";
    this.latestTask = latestTask;
  }
}

export function assertTopicDecisionAttachments(attachments: MessagePayload["attachments"]) {
  if (attachments.some((attachment) => attachment.kind !== "quote")) {
    throw new Error(i18n.t("topicWorkbench.topicStream.decisionAttachmentsUnsupported"));
  }
}

interface TopicSubmissionIntent {
  signature: string;
  clientMessageId: string;
  includesInlineTail?: boolean;
}

const draftIntents = new Map<string, Map<string, TopicSubmissionIntent>>();
const burstGroupIntents = new Map<string, Map<string, TopicSubmissionIntent>>();
const submittingTopicDrafts = new Set<string>();

export function beginTopicComposerDraftSubmit(draftKey: string): () => void {
  submittingTopicDrafts.add(draftKey);
  return () => {
    submittingTopicDrafts.delete(draftKey);
  };
}

export function isTopicComposerDraftSubmitting(draftKey: string): boolean {
  return submittingTopicDrafts.has(draftKey);
}

export function resolveTopicReplyRoute(
  target: Pick<ActiveTopicReplyTarget, "routeMode">,
  text: string,
) {
  const trimmed = text.trim();
  return trimmed.startsWith("@主控") || trimmed.startsWith("@main") ? "main" : target.routeMode;
}

export function usesHostTopicQueue(
  target: ActiveTopicReplyTarget | undefined,
  text: string,
  attachments: readonly ComposerAttachment[],
) {
  return Boolean(
    target?.control &&
    !target.decisionContext &&
    resolveTopicReplyRoute(target, text) !== "main" &&
    attachments.every(({ kind }) => kind === "image" || kind === "quote"),
  );
}

export type TopicBurstRecipient =
  | { kind: "main"; agentId: string }
  | { kind: "verified"; identity: string }
  | { kind: "legacy"; identity: string };

export type TopicReplyControl = NonNullable<ActiveTopicReplyTarget["control"]> & {
  signal?: AbortSignal;
  canWrite?: () => boolean;
  expectedBurstRecipient?: TopicBurstRecipient;
  burstQuotesInlined?: boolean;
  /** Client-only report binding for the exact text of an inlined burst. */
  boundReportId?: string;
};

export function resolveTopicBurstRecipient(input: {
  routeMode: ActiveTopicReplyTarget["routeMode"];
  mainAgentId: string;
  hasLeadAgent: boolean;
  leadAgentId?: string;
  leadServerId?: string;
  verifiedRecipient: TopicReplyControl["route"] | undefined;
}): TopicBurstRecipient | null {
  const { routeMode, mainAgentId, hasLeadAgent, leadAgentId, leadServerId, verifiedRecipient } =
    input;
  if (routeMode === "main") {
    return { kind: "main", agentId: mainAgentId };
  }
  if (verifiedRecipient)
    return { kind: "verified", identity: verifiedReplyIdentity(verifiedRecipient) };
  if (verifiedRecipient === undefined && !hasLeadAgent) {
    return { kind: "main", agentId: mainAgentId };
  }
  if (verifiedRecipient === undefined && leadAgentId) {
    return { kind: "legacy", identity: legacyReplyIdentity(leadServerId, leadAgentId) };
  }
  return null;
}

export function buildInlineTopicBurstScope(
  draftKey: string,
  taskId: string | undefined,
  rootMessageId: string | undefined,
  recipient: TopicBurstRecipient | null,
) {
  return JSON.stringify([
    "topic-inline-burst",
    draftKey,
    taskId,
    rootMessageId,
    recipient?.kind,
    recipient?.kind === "main" ? recipient.agentId : recipient?.identity,
  ]);
}

function assertTopicReplyWritable(control?: TopicReplyControl) {
  if (control?.signal?.aborted || control?.canWrite?.() === false) {
    throw new Error(i18n.t("topicWorkbench.control.writeUnavailable"));
  }
}

function composeTopicReplyText(payload: MessagePayload, control?: TopicReplyControl) {
  const text = control?.burstQuotesInlined
    ? payload.text
    : composePromptTextWithQuotes(payload.text, payload.attachments, "blockquote");
  return text.trim();
}

function shouldQueueTopicReply(
  control: TopicReplyControl | undefined,
  routeMode: ActiveTopicReplyTarget["routeMode"],
) {
  return control && routeMode !== "main" && control.expectedBurstRecipient?.kind !== "legacy";
}

function verifiedReplyIdentity(resolved: NonNullable<TopicReplyControl["route"]>) {
  const { scope, recipient, delegationId } = resolved;
  return JSON.stringify([
    "queue",
    scope.workspaceId,
    scope.mainAgentId,
    scope.topicKey,
    scope.rootMessageId,
    scope.taskId,
    delegationId,
    recipient.targetServerId,
    recipient.targetAgentId,
  ]);
}

function legacyReplyIdentity(leadServerId: string | undefined, leadAgentId: string) {
  return JSON.stringify(["legacy", leadServerId ?? "", leadAgentId]);
}

function replyRouteIdentity(target: ActiveTopicReplyTarget, routeMode: string) {
  if (target.decisionContext)
    return `decision:${target.decisionContext.blockingQuestionGeneration ?? ""}`;
  if (routeMode === "main") return routeMode;
  if (!target.control) return JSON.stringify([routeMode, target.leadAgentId, target.leadServerId]);
  const resolved = target.control.route;
  return resolved
    ? verifiedReplyIdentity(resolved)
    : JSON.stringify(["unverified", target.control.explicitDelegationId]);
}

function describeTopicSubmission(
  target: ActiveTopicReplyTarget,
  payload: MessagePayload,
  routeResolved = false,
  control?: TopicReplyControl,
) {
  const trimmed = payload.text.trim();
  const route = routeResolved ? target.routeMode : resolveTopicReplyRoute(target, trimmed);
  const inlinedReportId =
    payload.burstTopic?.quotesInlined || payload.boundReportId || control?.boundReportId
      ? resolveTopicReplyReportId(payload, control)
      : null;
  const signature = buildSubmissionSignature(
    trimmed,
    JSON.stringify([
      target.topicKey,
      target.taskId,
      target.rootMessageId,
      replyRouteIdentity(target, route),
      ...(inlinedReportId ? [inlinedReportId] : []),
    ]),
    payload.attachments,
  );
  return { route, signature };
}

function getTopicSubmissionId(target: ActiveTopicReplyTarget, signature: string) {
  return target.pendingSubmissionSignature === signature && target.pendingClientMessageId
    ? target.pendingClientMessageId
    : generateMessageId();
}

export function rememberTopicSubmission(
  draftKey: string,
  target: ActiveTopicReplyTarget,
  payload: MessagePayload,
  options?: { burstGroup?: boolean; groupId?: string | null; includesInlineTail?: boolean },
): string {
  const { burstGroup, groupId, includesInlineTail } = options ?? {};
  const submission = describeTopicSubmission(target, payload, burstGroup);
  const signature = includesInlineTail
    ? JSON.stringify([submission.signature, "inline-tail"])
    : submission.signature;
  const groups = burstGroup ? burstGroupIntents : draftIntents;
  const intentKey = burstGroup ? (groupId ?? draftKey) : draftKey;
  const intents = groups.get(intentKey) ?? new Map<string, TopicSubmissionIntent>();
  const saved = intents.get(signature);
  if (saved) return saved.clientMessageId;
  const clientMessageId = burstGroup
    ? generateMessageId()
    : getTopicSubmissionId(target, signature);
  intents.set(signature, { signature, clientMessageId, includesInlineTail });
  // A target switch keeps earlier unconfirmed sends available for reconciliation.
  if (!burstGroup && intents.size > 32) {
    const oldest = intents.keys().next().value;
    if (oldest !== undefined) intents.delete(oldest);
  }
  groups.set(intentKey, intents);
  return clientMessageId;
}

export function finishTopicSubmission(
  draftKey: string,
  clientMessageId: string,
  options?: { burstGroup?: boolean; groupId?: string | null },
) {
  const groups = options?.burstGroup ? burstGroupIntents : draftIntents;
  const intentKey = options?.burstGroup ? (options.groupId ?? draftKey) : draftKey;
  const intents = groups.get(intentKey);
  if (!intents) return;
  for (const [signature, intent] of intents) {
    if (intent.clientMessageId !== clientMessageId) continue;
    if (options?.burstGroup) {
      groups.delete(intentKey);
      return;
    }
    intents.delete(signature);
  }
  if (!intents.size) groups.delete(intentKey);
}

export function clearInlineTopicTailSubmission(tailKey: string, groupId: string | null) {
  draftIntents.delete(tailKey);
  burstGroupIntents.delete(tailKey);
  if (!groupId) return;
  const intents = burstGroupIntents.get(groupId);
  if (!intents) return;
  for (const [signature, intent] of intents) {
    if (intent.includesInlineTail) intents.delete(signature);
  }
  if (!intents.size) burstGroupIntents.delete(groupId);
}

async function submitVerifiedQueueReply(
  input: Parameters<typeof submitActiveTopicReply>[0],
  client: DaemonClient | null,
  wire: ReturnType<typeof splitComposerAttachmentsForSubmit>,
  text: string,
  clientMessageId: string,
) {
  if (!client) throw new Error(input.disconnectedMessage);
  const { workspaceId, agentId, activeReplyTopic, control } = input;
  if (
    !control?.route ||
    !sameTopicScope(
      {
        workspaceId,
        mainAgentId: agentId,
        topicKey: activeReplyTopic.topicKey,
        taskId: activeReplyTopic.taskId,
        rootMessageId: activeReplyTopic.rootMessageId,
      },
      control.route.scope,
    )
  ) {
    throw new Error(i18n.t("topicWorkbench.control.targetChanged"));
  }
  if (wire.attachments.length > 0) throw new Error(i18n.t("topicWorkbench.control.filesNeedMain"));
  const images = await encodeTopicImages(wire.images);
  if (images.length > 4 || images.some((image) => image.data.length > 2 * 1024 * 1024)) {
    throw new Error(i18n.t("topicWorkbench.control.imagesTooLarge"));
  }
  assertTopicReplyWritable(control);
  await queueVerifiedTopicInput(
    client,
    control.route,
    { clientMessageId, text, images: images.length ? images : undefined },
    control.explicitDelegationId,
    control.signal,
    undefined,
    control.canWrite,
  );
  return true;
}

function assertBurstRecipient(
  control: TopicReplyControl | undefined,
  routeMode: ActiveTopicReplyTarget["routeMode"],
  agentId: string,
  target: Pick<ActiveTopicReplyTarget, "leadAgentId" | "leadServerId">,
) {
  const recipient = control?.expectedBurstRecipient;
  if (!recipient) return;
  let matches = false;
  if (recipient.kind === "main") {
    matches = routeMode === "main" && recipient.agentId === agentId;
  } else if (recipient.kind === "verified") {
    matches = Boolean(
      routeMode !== "main" &&
      control.route &&
      verifiedReplyIdentity(control.route) === recipient.identity,
    );
  } else {
    matches = Boolean(
      routeMode !== "main" &&
      target.leadAgentId !== undefined &&
      legacyReplyIdentity(target.leadServerId, target.leadAgentId) === recipient.identity,
    );
  }
  if (!matches) throw new Error(i18n.t("topicWorkbench.control.targetChanged"));
}

async function prepareTopicThreadAttachments({
  client,
  payload,
  baseWire,
  format,
  control,
  disconnectedMessage,
}: {
  client: DaemonClient | null;
  payload: MessagePayload;
  baseWire: ReturnType<typeof splitComposerAttachmentsForSubmit>;
  format: ReturnType<typeof resolveComposerAttachmentSubmitFormat>;
  control?: TopicReplyControl;
  disconnectedMessage: string;
}) {
  if (!baseWire.images.length) return baseWire.attachments;
  if (!client) throw new Error(disconnectedMessage);
  const images = await uploadInlineImagesForTopicReply(client, baseWire.images, control);
  if (!control?.expectedBurstRecipient) return [...baseWire.attachments, ...images];
  // The draft labels use composer order, including images interleaved with other files.
  let imageIndex = 0;
  return payload.attachments.flatMap((attachment) => {
    const wire = splitComposerAttachmentsForSubmit([attachment], { format });
    const nextImageIndex = imageIndex + wire.images.length;
    const ordered = wire.attachments;
    ordered.unshift(...images.slice(imageIndex, nextImageIndex));
    imageIndex = nextImageIndex;
    return ordered;
  });
}

function assertBurstThreadReceipt(
  input: Pick<
    Parameters<typeof submitActiveTopicReply>[0],
    "control" | "agentId" | "workspaceId" | "activeReplyTopic"
  >,
  receipt: Awaited<ReturnType<typeof replyToWorkspaceTopic>>,
  clientMessageId: string,
  submittedText: string,
) {
  const recipient = input.control?.expectedBurstRecipient;
  if (recipient?.kind !== "main") return;
  const { activeReplyTopic: topic, agentId, workspaceId } = input;
  const { entry } = receipt;
  if (
    receipt.routedTo !== "main" ||
    receipt.targetAgentId !== recipient.agentId ||
    receipt.workspaceId !== workspaceId ||
    receipt.topicKey !== topic.topicKey ||
    entry?.routedAgentId !== recipient.agentId ||
    entry.mainAgentId !== agentId ||
    entry.workspaceId !== workspaceId ||
    (topic.taskId !== undefined && entry.taskId !== topic.taskId) ||
    (topic.rootMessageId !== undefined && entry.rootMessageId !== topic.rootMessageId) ||
    entry.sourceMessageId !== clientMessageId ||
    entry.text !== submittedText ||
    entry.role !== "user_followup" ||
    entry.status === "error"
  ) {
    throw new Error(i18n.t("topicWorkbench.control.deliveryState.unknown"));
  }
}

function resolveTopicReplyReportId(
  payload: MessagePayload,
  control?: TopicReplyControl,
): string | null {
  if (
    payload.boundReportId !== undefined &&
    control?.boundReportId !== undefined &&
    payload.boundReportId !== control.boundReportId
  ) {
    return null;
  }
  return resolveBoundReplyReportId({
    text: payload.text,
    attachments: payload.attachments,
    boundReportId: payload.boundReportId ?? control?.boundReportId,
    ...(payload.burstTopic ? { burstParts: payload.burstTopic.parts } : {}),
  });
}

function resolveBoundSubagentReportReply(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  payload: MessagePayload;
  control?: TopicReplyControl;
}): { reportId: string; reportScopeKey: string } | undefined {
  const { serverId, workspaceId, agentId, payload, control } = input;
  // Queued replies must own a frozen scope before they can resolve a report.
  if (payload.reportResolutionScope === null) return;
  const scope = normalizeSubagentReportResolutionScope(
    payload.reportResolutionScope ?? { serverId, workspaceId, mainAgentId: agentId },
  );
  if (!scope) return;
  const reportId = resolveTopicReplyReportId(payload, control);
  if (!reportId) return;
  return { reportId, reportScopeKey: buildSubagentReportScopeKey(scope) };
}

function recordBoundSubagentReportResolution(
  input: Parameters<typeof resolveBoundSubagentReportReply>[0],
): void {
  const reply = resolveBoundSubagentReportReply(input);
  if (reply)
    useSubagentReportsStore
      .getState()
      .markReportResolvedByReply(reply.reportScopeKey, reply.reportId);
}

function describeTopicThreadReportReply(
  input: Parameters<typeof submitActiveTopicReply>[0],
): Pick<Parameters<typeof replyToWorkspaceTopic>[0], "reportReplyId" | "reportReply"> {
  const reportReply = resolveBoundSubagentReportReply(input);
  if (!reportReply) return {};
  if (isMainOutputReportId(reportReply.reportId)) {
    const { serverId, workspaceId, agentId } = input;
    const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId: agentId });
    return reportReply.reportScopeKey === scopeKey ? { reportReplyId: reportReply.reportId } : {};
  }
  const expected = input.control?.expectedBurstRecipient;
  return {
    reportReply: {
      ...reportReply,
      expectedAgentId: expected?.kind === "main" ? expected.agentId : undefined,
    },
  };
}

export async function submitActiveTopicReply(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId: string;
  agentId: string;
  activeReplyTopic: ActiveTopicReplyTarget;
  payload: MessagePayload;
  supportsTopicThreads: boolean;
  supportsButlerV1?: boolean;
  supportsForgeAttachments: boolean;
  disconnectedMessage: string;
  control?: TopicReplyControl;
  /** Persists the allocated idempotency key on the active draft intent so retries reuse it. */
  onPersistSubmissionIntent?: (signature: string, clientMessageId: string) => void;
  clientMessageId?: string;
}): Promise<boolean> {
  assertTopicReplyWritable(input.control);
  const {
    queryClient,
    serverId,
    workspaceId,
    agentId,
    activeReplyTopic,
    payload,
    supportsTopicThreads,
    supportsForgeAttachments,
    disconnectedMessage,
    onPersistSubmissionIntent,
  } = input;
  const format = resolveComposerAttachmentSubmitFormat({ supportsForgeAttachments });
  const composedText = composeTopicReplyText(payload, input.control);
  const baseWire = splitComposerAttachmentsForSubmit(payload.attachments, { format });
  if (!composedText && baseWire.attachments.length === 0 && baseWire.images.length === 0) {
    return false;
  }

  const { route: effectiveRouteMode, signature } = describeTopicSubmission(
    input.control ? { ...activeReplyTopic, control: input.control } : activeReplyTopic,
    payload,
    input.control?.burstQuotesInlined !== undefined,
    input.control,
  );
  assertBurstRecipient(input.control, effectiveRouteMode, agentId, activeReplyTopic);
  const clientMessageId =
    input.clientMessageId ?? getTopicSubmissionId(activeReplyTopic, signature);
  onPersistSubmissionIntent?.(signature, clientMessageId);

  if (activeReplyTopic.decisionContext) {
    throw new Error(i18n.t("composer.errors.failedToSend"));
  }

  const runtimeSnapshot = getHostRuntimeStore().getSnapshot(serverId);
  const client = runtimeSnapshot?.connectionStatus === "online" ? runtimeSnapshot.client : null;

  if (shouldQueueTopicReply(input.control, effectiveRouteMode)) {
    const queued = await submitVerifiedQueueReply(
      input,
      client,
      baseWire,
      composedText,
      clientMessageId,
    );
    if (queued) {
      recordBoundSubagentReportResolution({
        serverId,
        workspaceId,
        agentId,
        payload,
        control: input.control,
      });
    }
    return queued;
  }

  if (!supportsTopicThreads) {
    if (!client) throw new Error(disconnectedMessage);
    const sentLegacy = await sendLegacyQuotedTopicReply({
      client,
      agentId,
      activeReplyTopic,
      payload,
      format,
      clientMessageId,
      control: input.control,
    });
    if (sentLegacy) {
      recordBoundSubagentReportResolution({
        serverId,
        workspaceId,
        agentId,
        payload,
        control: input.control,
      });
    }
    return sentLegacy;
  }

  const attachmentsToSend = await prepareTopicThreadAttachments({
    client,
    payload,
    baseWire,
    format,
    control: input.control,
    disconnectedMessage,
  });

  assertTopicReplyWritable(input.control);
  const submittedText = composedText || "[attachment]";
  const receipt = await replyToWorkspaceTopic({
    queryClient,
    serverId,
    workspaceId,
    mainAgentId: agentId,
    topicKey: activeReplyTopic.topicKey,
    taskId: activeReplyTopic.taskId,
    rootMessageId: activeReplyTopic.rootMessageId,
    rootPromptPreview: activeReplyTopic.promptPreview || undefined,
    clientMessageId,
    text: submittedText,
    routeMode: effectiveRouteMode,
    attachments: attachmentsToSend,
    ...describeTopicThreadReportReply(input),
  });
  assertBurstThreadReceipt(input, receipt, clientMessageId, submittedText);
  return true;
}

export async function submitQuotedTopicReplyIfMatched(input: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId?: string | null;
  agentId: string;
  isMainControlStream: boolean;
  activeReplyTopic?: ActiveTopicReplyTarget | null;
  payload: MessagePayload;
  supportsTopicThreads: boolean;
  supportsButlerV1?: boolean;
  supportsForgeAttachments: boolean;
  disconnectedMessage: string;
  onPersistSubmissionIntent?: (signature: string, clientMessageId: string) => void;
  clientMessageId?: string;
}): Promise<{ routed: false } | { routed: true; target: ActiveTopicReplyTarget; sent: boolean }> {
  if (!input.isMainControlStream || !input.supportsTopicThreads || !input.workspaceId) {
    return { routed: false };
  }
  const target = resolveQuotedTopicRoutingTarget({
    attachments: input.payload.attachments,
    activeReplyTopic: input.activeReplyTopic,
  });
  if (!target) {
    return { routed: false };
  }
  const sent = await submitActiveTopicReply({
    queryClient: input.queryClient,
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    activeReplyTopic: target,
    payload: input.payload,
    supportsTopicThreads: input.supportsTopicThreads,
    supportsButlerV1: input.supportsButlerV1,
    supportsForgeAttachments: input.supportsForgeAttachments,
    disconnectedMessage: input.disconnectedMessage,
    onPersistSubmissionIntent: input.onPersistSubmissionIntent,
    clientMessageId: input.clientMessageId,
  });
  return { routed: true, target, sent };
}

export function getTopicReplyRecoveryId(target: ActiveTopicReplyTarget): string | undefined {
  if ("recoveryId" in target && typeof target.recoveryId === "string") return target.recoveryId;
}

export function resolveReplyComposerDraftKey(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  target: ActiveTopicReplyTarget | null;
}): string {
  const { target, ...scope } = input;
  if (!target) return buildDraftStoreKey(scope);
  const key = buildTopicReplyDraftKey({
    ...scope,
    topicKey:
      target.routeMode === "main" ? (target.draftTopicKey ?? target.topicKey) : target.topicKey,
    decision: Boolean(target.decisionContext),
  });
  const recoveryId = getTopicReplyRecoveryId(target);
  return recoveryId ? `${key}:recovery:${recoveryId}` : key;
}

export function scopeCompactReplyDraftKey(
  key: string,
  target: ActiveTopicReplyTarget,
  control?: ActiveTopicReplyTarget["control"],
): string {
  if (target.decisionContext || target.routeMode === "main") return key;
  const delegationId = control?.explicitDelegationId ?? control?.route?.delegationId;
  if (!delegationId) return key;
  return `${key}:recipient:${JSON.stringify([target.taskId, target.rootMessageId, delegationId])}`;
}

export function compactTopicReplyDraftKey(
  key: string,
  target: ActiveTopicReplyTarget,
  control?: ActiveTopicReplyTarget["control"],
) {
  return control &&
    !target.decisionContext &&
    target.routeMode === "auto" &&
    !control.explicitDelegationId &&
    !control.route
    ? `${key}:unverified-recipient`
    : scopeCompactReplyDraftKey(key, target, control);
}

export async function deliverQueuedTopicReply(input: {
  queryClient: QueryClient;
  serverId: string;
  agentId: string;
  topicReply: QueuedTopicReply;
  payload: MessagePayload;
  supportsTopicThreads: boolean;
  supportsButlerV1: boolean;
  supportsForgeAttachments: boolean;
}) {
  const { topicReply, ...scope } = input;
  const { serverId, agentId } = scope;
  const { target, workspaceId, clientMessageId } = topicReply;
  // Migrate leftover queued blocking-question decisions into the ordinary composer draft without
  // invoking the retired topic.decide RPC. Preserve existing non-empty drafts and keep the queue
  // head intact if durable readback verification fails.
  if (target.decisionContext) {
    const targetDraftKey = buildDraftStoreKey({ serverId, agentId });
    const migrated = await migrateDraftToOrdinaryComposer({
      targetDraftKey,
      incoming: {
        text: scope.payload.text,
        attachments: userAttachmentsOnly(scope.payload.attachments),
      },
      notifyComposer: true,
    });
    if (!migrated.ok) {
      throw new Error(i18n.t("composer.errors.failedToSend"));
    }
    await decisionRecoveryHydrated;
    const recoveryScope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
    const matchingRecoveryIds = new Set(
      [clientMessageId, getTopicReplyRecoveryId(target)].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    );
    const existingRecords = useDecisionRecoveryStore.getState().byScope[recoveryScope] ?? [];
    for (const record of existingRecords) {
      if (!matchingRecoveryIds.has(record.recoveryId)) continue;
      useDecisionRecoveryStore.getState().remove(recoveryScope, record.recoveryId);
      useDraftStore.getState().clearDraftInput({
        draftKey: buildLegacyDecisionRecoveryDraftKey({
          serverId,
          workspaceId,
          agentId,
          target: record,
        }),
        lifecycle: "abandoned",
      });
    }
    return "recovered" as const;
  }
  const online = getHostRuntimeStore().getSnapshot(serverId);
  const client = online?.connectionStatus === "online" ? online.client : null;
  let watcher: ReturnType<typeof observeTopicControl> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let control: TopicReplyControl | undefined;
    const workspace = selectWorkspace(useSessionStore.getState(), serverId, workspaceId);
    if (target.control || (workspace?.topic && client?.supportsWorkspaceTopicControl?.())) {
      if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
      // Queue entries retain a recipient choice, never permission to write.
      control = await new Promise<TopicReplyControl>((resolve, reject) => {
        const deny = () => reject(new Error(i18n.t("topicWorkbench.control.writeUnavailable")));
        timer = setTimeout(deny, 10_000);
        watcher = observeTopicControl(client, { workspaceId, mainAgentId: agentId }, (view) => {
          if (view.access !== "write") {
            deny();
            return;
          }
          if (!view.topics) return;
          const canWrite = topicWriteGuard(true, view, matchTopicControl(view.topics, target));
          if (!canWrite()) {
            deny();
            return;
          }
          resolve({ ...(target.control ?? { route: null }), canWrite, signal: view.signal });
        });
      });
    }
    const sent = await submitActiveTopicReply({
      ...scope,
      payload: {
        ...scope.payload,
        // Queued topic replies only resolve reports when a trusted scope was frozen at enqueue time.
        reportResolutionScope: scope.payload.reportResolutionScope ?? null,
      },
      workspaceId,
      activeReplyTopic: target,
      control,
      clientMessageId,
      disconnectedMessage: i18n.t("workspace.terminal.hostDisconnected"),
    });
    if (!sent) throw new Error(i18n.t("composer.errors.failedToSend"));
  } finally {
    clearTimeout(timer);
    watcher?.stop();
  }
}

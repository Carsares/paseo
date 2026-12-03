import type { ResolvedTopicRoute } from "./topic-control-actions";
import type { TopicReplyRouteMode } from "@getpaseo/protocol/messages";
import { MessageSquareReply, Paperclip, Send, X } from "lucide-react-native";
import { memo, useCallback, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type TextInputProps } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveTextInput } from "@/components/adaptive-text-input";
import { AttachmentFrame, AttachmentThumbnail } from "@/components/attachment-pill";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { Button } from "@/components/ui/button";
import {
  bySizing,
  controlSizingForLayout,
  TOOLBAR_CONTROL_GAP,
  TOOLBAR_CONTROL_HEIGHT,
  TOOLBAR_DISC_SIZE,
  toolbarGlyphsFor,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { persistAttachmentFromBytes } from "@/attachments/service";
import { FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import type {
  AttachmentMetadata,
  QuoteComposerAttachment,
  UserComposerAttachment,
} from "@/attachments/types";
import { uploadFileAttachments } from "@/composer/actions";
import {
  buildComposerBurstPayload,
  resolveComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import { useBurstDraft, type BurstInput, type BurstSegment } from "@/composer/burst/model";
import { BurstToggle, BurstTray } from "@/composer/burst/tray";
import { getWebPasteEditor, useWebImagePaste } from "@/composer/input/use-web-image-paste";
import { ComposerQuoteCardList } from "@/composer/quote-card";
import { useFilePicker } from "@/hooks/use-file-picker";
import { useAppSettings } from "@/hooks/use-settings";
import { hasActiveOverlay } from "@/keyboard";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  buildTopicReplyDraftKey,
  EMPTY_TOPIC_REPLY_DRAFT,
  type TopicCorrectionRequest,
  useTopicStreamViewStore,
} from "@/stores/topic-stream-view-store";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import {
  beginTopicComposerDraftSubmit,
  buildInlineTopicBurstScope,
  clearInlineTopicTailSubmission,
  finishTopicSubmission,
  isTopicComposerDraftSubmitting,
  rememberTopicSubmission,
  resolveTopicBurstRecipient,
  resolveTopicReplyRoute,
  type TopicBurstRecipient,
} from "./submit-topic-reply";
import { createInlinedReportReplyBinding } from "../subagent-reports/model";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedReplyIcon = withUnistyles(MessageSquareReply, mutedIconMapping);
const ThemedPaperclip = withUnistyles(Paperclip, mutedIconMapping);
const ThemedRemove = withUnistyles(X, mutedIconMapping);
type InlineReplyAttachment = Extract<UserComposerAttachment, { kind: "image" | "file" }>;

function InlineAttachmentRow({
  attachment,
  disabled,
  onRemove,
}: {
  attachment: InlineReplyAttachment;
  disabled: boolean;
  onRemove: (attachment: InlineReplyAttachment) => void;
}) {
  const { t } = useTranslation();
  const name =
    attachment.kind === "image"
      ? attachment.metadata.fileName || attachment.metadata.id
      : attachment.attachment.fileName;
  const handleRemove = useCallback(() => onRemove(attachment), [attachment, onRemove]);
  return (
    <View style={styles.editorHeader}>
      {attachment.kind === "image" ? (
        <AttachmentFrame testID="topic-inline-reply-image-preview">
          <AttachmentThumbnail metadata={attachment.metadata} />
        </AttachmentFrame>
      ) : null}
      <Text style={styles.attachmentName} numberOfLines={1}>
        {name}
      </Text>
      <Button
        size="sm"
        variant="ghost"
        accessibilityLabel={t("topicWorkbench.topicStream.removeReplyAttachment", { name })}
        disabled={disabled}
        onPress={handleRemove}
      >
        <ThemedRemove size={13} />
      </Button>
    </View>
  );
}

const ThemedSend = withUnistyles(Send, mutedIconMapping);

export interface TopicInlineComposerProps {
  agentKey: string;
  serverId?: string;
  workspaceId?: string;
  mainAgentId?: string;
  topicKey: string;
  draftTopicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  leadTitle?: string;
  leadAgentId?: string;
  leadServerId?: string;
  hasLeadAgent: boolean;
  verifiedRecipient?: ResolvedTopicRoute | null;
  explicitDelegationId?: string;
  requestedCorrection?: TopicCorrectionRequest;
  onCorrectionAccepted?: (request: TopicCorrectionRequest) => void;
  isSubmitting?: boolean;
  canWrite?: () => boolean;
  quoteToAppend?: QuoteComposerAttachment;
  /** Returns true only when the message was accepted; false/reject preserves the user's draft and clientMessageId. */
  onSubmitDesktopReply: (
    text: string,
    routeMode: TopicReplyRouteMode,
    clientMessageId: string,
    attachments?: UserComposerAttachment[],
    expectedBurstRecipient?: TopicBurstRecipient,
    burstQuotesInlined?: boolean,
    boundReportId?: string,
  ) => Promise<boolean> | boolean;
  onActivateCompactReply: (routeMode: TopicReplyRouteMode) => void;
}

// A request can be injected once even if an edited draft or staged part is later discarded.
const injectedCorrectionRequests = new WeakSet<TopicCorrectionRequest>();
const stagedCorrectionIds = new WeakMap<TopicCorrectionRequest, string>();

export const TopicInlineComposer = memo(function TopicInlineComposer(
  props: TopicInlineComposerProps,
) {
  const draftKey = buildTopicReplyDraftKey({
    serverId: props.serverId ?? "",
    workspaceId: props.workspaceId ?? "",
    agentId: props.agentKey,
    topicKey: props.draftTopicKey ?? props.topicKey,
  });
  return <TopicInlineComposerEditor key={draftKey} draftKey={draftKey} {...props} />;
});

function topicReplyTargetLabel(
  t: ReturnType<typeof useTranslation>["t"],
  routeMode: TopicReplyRouteMode,
  recipient: TopicInlineComposerProps["verifiedRecipient"],
  hasLeadAgent: boolean,
  leadTitle?: string,
) {
  if (routeMode !== "main" && recipient !== undefined) {
    if (!recipient) return t("topicWorkbench.control.recipientUnavailable");
    return t("topicWorkbench.control.sourceRecipient", {
      agent: recipient.recipient.targetAgentId,
      host: recipient.recipient.targetServerId,
    });
  }
  if (routeMode === "main" || !hasLeadAgent) return t("topicWorkbench.topicStream.replyToMain");
  return t("topicWorkbench.topicStream.replyToLead", {
    name: leadTitle?.trim() || t("topicWorkbench.topicStream.leadFallbackName"),
  });
}

function useInlineReplyScope({
  draftKey,
  taskId,
  rootMessageId,
  routeMode,
  mainAgentId,
  hasLeadAgent,
  leadAgentId,
  leadServerId,
  verifiedRecipient,
  explicitDelegationId,
}: Parameters<typeof resolveTopicBurstRecipient>[0] &
  Pick<TopicInlineComposerProps, "taskId" | "rootMessageId" | "explicitDelegationId"> & {
    draftKey: string;
  }) {
  const burstRecipient = resolveTopicBurstRecipient({
    routeMode,
    mainAgentId,
    hasLeadAgent,
    leadAgentId,
    leadServerId,
    verifiedRecipient,
  });
  const selectionKey = JSON.stringify([taskId, rootMessageId, explicitDelegationId]);
  const [verifiedBySelection, setVerifiedBySelection] = useState<
    Record<string, ResolvedTopicRoute>
  >({});
  useLayoutEffect(() => {
    if (verifiedRecipient) {
      setVerifiedBySelection((previous) => ({ ...previous, [selectionKey]: verifiedRecipient }));
    }
  }, [selectionKey, verifiedRecipient]);
  const draftRoute =
    verifiedRecipient === null ? (verifiedBySelection[selectionKey] ?? null) : verifiedRecipient;
  const draftRecipient = resolveTopicBurstRecipient({
    routeMode,
    mainAgentId,
    hasLeadAgent,
    leadAgentId,
    leadServerId,
    verifiedRecipient: draftRoute,
  });
  const recipientScope = buildInlineTopicBurstScope(
    draftKey,
    taskId,
    rootMessageId,
    draftRecipient,
  );
  const unverifiedScope = buildInlineTopicBurstScope(draftKey, taskId, rootMessageId, null);
  const pendingScope = explicitDelegationId
    ? JSON.stringify([unverifiedScope, explicitDelegationId])
    : unverifiedScope;
  const pendingDraft = useTopicStreamViewStore((state) => state.inlineReplyDrafts[pendingScope]);
  const isPendingDraft =
    verifiedRecipient !== undefined && routeMode !== "main" && pendingDraft !== undefined;
  const needsRecipientConfirmation = isPendingDraft && verifiedRecipient != null;
  const tailKey = draftRecipient && !isPendingDraft ? recipientScope : pendingScope;
  return {
    burstRecipient,
    draftRoute: isPendingDraft ? null : draftRoute,
    needsRecipientConfirmation,
    pendingScope,
    recipientScope,
    tailKey,
  };
}

function isPromotedTopicDraft(draftTopicKey: string | undefined, currentTopicKey: string) {
  return draftTopicKey !== undefined && draftTopicKey !== currentTopicKey;
}

function TopicInlineComposerEditor({
  draftKey,
  draftTopicKey,
  agentKey,
  serverId,
  mainAgentId = agentKey,
  topicKey,
  taskId,
  rootMessageId,
  leadTitle,
  leadAgentId,
  leadServerId,
  hasLeadAgent,
  verifiedRecipient,
  explicitDelegationId,
  requestedCorrection,
  onCorrectionAccepted,
  isSubmitting = false,
  canWrite,
  quoteToAppend,
  onSubmitDesktopReply,
  onActivateCompactReply,
}: TopicInlineComposerProps & { draftKey: string }) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { settings, updateSettings } = useAppSettings();
  const burstAvailable = !isCompact && verifiedRecipient !== undefined;
  const burstEnabled = burstAvailable && settings.burstDraftEnabled;
  const [expanded, setExpanded] = useState<boolean>();
  const fromUnboundTopic = isPromotedTopicDraft(draftTopicKey, topicKey);
  const draftTaskId = fromUnboundTopic ? undefined : taskId;
  const mainBurstScope = buildInlineTopicBurstScope(draftKey, draftTaskId, rootMessageId, {
    kind: "main",
    agentId: mainAgentId,
  });
  const routeMode = useTopicStreamViewStore((state) => {
    const saved = state.inlineReplyDrafts[draftKey]?.routeMode;
    const mainDraft = state.inlineReplyDrafts[mainBurstScope];
    return (
      saved ??
      (fromUnboundTopic && (mainDraft?.text || mainDraft?.attachments.length) ? "main" : "auto")
    );
  });
  const {
    burstRecipient,
    draftRoute,
    needsRecipientConfirmation,
    pendingScope,
    recipientScope,
    tailKey,
  } = useInlineReplyScope({
    draftKey,
    taskId: draftTaskId,
    rootMessageId,
    routeMode,
    mainAgentId,
    hasLeadAgent,
    leadAgentId,
    leadServerId,
    verifiedRecipient,
    explicitDelegationId,
  });
  const {
    segments,
    groupId,
    destination,
    canUndo,
    stage,
    resetIfCurrent,
    edit,
    remove,
    clear,
    undo,
  } = useBurstDraft<UserComposerAttachment>(tailKey);
  const { stage: stageForMain } = useBurstDraft<UserComposerAttachment>(mainBurstScope);
  const draft = useTopicStreamViewStore(
    (state) => state.inlineReplyDrafts[tailKey] ?? EMPTY_TOPIC_REPLY_DRAFT,
  );
  const updateDraft = useTopicStreamViewStore((state) => state.updateInlineReplyDraft);
  const { text, attachments } = draft;
  const [inputResetKey, setInputResetKey] = useState(0);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<{ scope: string; message: string } | null>(null);
  const [isPicking, setIsPicking] = useState(false);
  const picking = useRef(false);
  const toggling = useRef(false);
  const [isSending, setIsSending] = useState(false);
  const isEditorLocked = isSubmitting || isSending;
  const { pickFiles } = useFilePicker();
  const client = useHostRuntimeClient(serverId ?? "");
  const supportsTopicThreads = useHostFeature(serverId, "workspaceTopicThreads");
  const supportsForgeAttachments = useHostFeature(serverId, "forgeSearch");
  const hasContent = text.trim().length > 0 || attachments.length > 0;
  const sendCount = Number(hasContent) + (burstEnabled ? segments.length : 0);
  const [webPasteEditor, setWebPasteEditor] = useState<HTMLElement | null>(null);
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  const focusOnMount = useRef(false);
  const assignInput = useCallback((input: EditingTextInputHandle | null) => {
    inputRef.current = input;
    setWebPasteEditor(getWebPasteEditor(input));
    if (input && focusOnMount.current) {
      focusOnMount.current = false;
      input.focus();
    }
  }, []);
  const appendedQuoteId = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (isCompact || !quoteToAppend || appendedQuoteId.current === quoteToAppend.id) return;
    appendedQuoteId.current = quoteToAppend.id;
    updateDraft(tailKey, (current) => ({
      ...current,
      attachments: [...current.attachments, quoteToAppend],
    }));
    setExpanded(true);
    if (inputRef.current) inputRef.current.focus();
    else focusOnMount.current = true;
  }, [isCompact, quoteToAppend, tailKey, updateDraft]);
  const handlePastedImages = useCallback(
    (images: AttachmentMetadata[]) => {
      setAttachmentError(null);
      updateDraft(tailKey, (current) => ({
        ...current,
        attachments: [
          ...current.attachments,
          ...images.map((metadata) => ({ kind: "image" as const, metadata })),
        ],
      }));
    },
    [tailKey, updateDraft],
  );
  const handlePasteError = useCallback(
    () => setAttachmentError(t("composer.errors.pasteImageFailed")),
    [t],
  );
  const { isPasting, hasPendingPaste } = useWebImagePaste({
    editor: webPasteEditor,
    scope: tailKey,
    enabled: !isCompact && !isEditorLocked,
    onImages: handlePastedImages,
    onError: handlePasteError,
  });
  const isAttachmentBusy = isPicking || isPasting;
  const quotes = attachments.flatMap((attachment, attachmentIndex) =>
    attachment.kind === "quote" ? [{ ...attachment, attachmentIndex }] : [],
  );

  const effectiveTargetLabel = topicReplyTargetLabel(
    t,
    routeMode,
    draftRoute,
    hasLeadAgent,
    leadTitle,
  );
  const getTailDraft = useCallback(
    () => useTopicStreamViewStore.getState().inlineReplyDrafts[tailKey] ?? EMPTY_TOPIC_REPLY_DRAFT,
    [tailKey],
  );
  const confirmRecipient = useCallback(() => {
    if (!needsRecipientConfirmation || canWrite?.() === false || isEditorLocked) return;
    const pending = getTailDraft();
    updateDraft(recipientScope, (current) => ({
      ...current,
      text: [current.text, pending.text].filter(Boolean).join("\n\n"),
      attachments: [...current.attachments, ...pending.attachments],
    }));
    updateDraft(pendingScope, () => EMPTY_TOPIC_REPLY_DRAFT);
  }, [
    canWrite,
    getTailDraft,
    isEditorLocked,
    needsRecipientConfirmation,
    pendingScope,
    recipientScope,
    updateDraft,
  ]);

  const handleChangeText = useCallback(
    (next: string) => {
      if (isSubmitting || isTopicComposerDraftSubmitting(draftKey)) return;
      const current = getTailDraft();
      updateDraft(tailKey, (previous) => ({
        ...previous,
        text: next,
        requestedCorrection: undefined,
      }));
      if (!next.trim() && current.attachments.length === 0) {
        clearInlineTopicTailSubmission(tailKey, groupId);
      }
    },
    [draftKey, getTailDraft, groupId, isSubmitting, tailKey, updateDraft],
  );

  const toggleRouteMode = useCallback(() => {
    if (isSubmitting || isTopicComposerDraftSubmitting(draftKey)) return;
    updateDraft(draftKey, (current) => ({
      ...current,
      routeMode: routeMode === "main" ? "auto" : "main",
    }));
  }, [draftKey, isSubmitting, updateDraft, routeMode]);

  const addAttachments = useCallback(async () => {
    if (
      canWrite?.() === false ||
      isSubmitting ||
      picking.current ||
      isTopicComposerDraftSubmitting(draftKey) ||
      hasPendingPaste()
    )
      return;
    picking.current = true;
    setIsPicking(true);
    setAttachmentError(null);
    try {
      const files = await pickFiles();
      if (!files?.length) return;
      for (const file of files) {
        if (canWrite?.() === false) return;
        let attachment: UserComposerAttachment;
        if (file.mimeType.startsWith("image/")) {
          const bytes = await file.readBytes();
          if (bytes.byteLength > FILE_UPLOAD_MAX_BYTES) {
            throw new Error(
              t("composer.errors.fileTooLarge", { size: "50MB", fileName: file.fileName }),
            );
          }
          const metadata = await persistAttachmentFromBytes({
            bytes,
            mimeType: file.mimeType,
            fileName: file.fileName,
          });
          attachment = { kind: "image", metadata };
        } else {
          if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
          const [uploaded] = await uploadFileAttachments({
            client,
            files: [file],
            canUpload: canWrite,
          });
          if (!uploaded) continue;
          attachment = uploaded;
        }
        updateDraft(tailKey, (current) => ({
          ...current,
          attachments: [...current.attachments, attachment],
        }));
      }
    } catch (error) {
      setAttachmentError(
        error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
      );
    } finally {
      picking.current = false;
      setIsPicking(false);
    }
  }, [
    canWrite,
    client,
    draftKey,
    hasPendingPaste,
    isSubmitting,
    pickFiles,
    t,
    tailKey,
    updateDraft,
  ]);

  const handleOpenCompact = useCallback(() => {
    onActivateCompactReply(routeMode);
  }, [onActivateCompactReply, routeMode]);

  const handleExpandDesktop = useCallback(() => {
    setExpanded(true);
  }, []);
  const handleCancelDesktop = useCallback(() => {
    setExpanded(false);
  }, []);

  const canUseDraft = useCallback(
    () =>
      !isSubmitting &&
      !picking.current &&
      !isTopicComposerDraftSubmitting(draftKey) &&
      !hasPendingPaste(),
    [draftKey, hasPendingPaste, isSubmitting],
  );
  const maySend = canWrite?.() !== false;
  const getSendBlockReason = useCallback(
    (body: string) => {
      if (canWrite?.() === false) return t("topicWorkbench.control.writeUnavailable");
      if (!segments.length && hasExplicitMainMention(body)) return null;
      if (needsRecipientConfirmation) return t("topicWorkbench.topicStream.confirmReplyRecipient");
      if (!burstRecipient && verifiedRecipient !== undefined)
        return t("topicWorkbench.control.targetChanged");
      return null;
    },
    [burstRecipient, canWrite, needsRecipientConfirmation, segments.length, t, verifiedRecipient],
  );
  const sendBlockReason = getSendBlockReason(text);

  const clearSubmittedTail = useCallback(
    (submitted: typeof draft) => {
      updateDraft(tailKey, (current) =>
        current === submitted
          ? { ...current, text: "", attachments: [], requestedCorrection: undefined }
          : current,
      );
      setInputResetKey((key) => key + 1);
    },
    [tailKey, updateDraft],
  );

  useLayoutEffect(() => {
    if (
      isCompact ||
      !requestedCorrection ||
      injectedCorrectionRequests.has(requestedCorrection) ||
      routeMode === "main" ||
      verifiedRecipient?.delegationId !== requestedCorrection.delegationId
    )
      return;
    setExpanded(true);
    inputRef.current?.focus();
    const current = getTailDraft();
    if (current.text || current.attachments.length) return;
    injectedCorrectionRequests.add(requestedCorrection);
    updateDraft(tailKey, () => ({
      ...current,
      text: requestedCorrection.text,
      requestedCorrection,
    }));
    setInputResetKey((key) => key + 1);
  }, [
    getTailDraft,
    isCompact,
    requestedCorrection,
    routeMode,
    tailKey,
    updateDraft,
    verifiedRecipient?.delegationId,
  ]);

  const rejectChangedRecipient = useCallback(() => {
    setSendError({ scope: tailKey, message: t("topicWorkbench.control.targetChanged") });
  }, [t, tailKey]);

  const handleStage = useCallback(() => {
    if (!canUseDraft()) return;
    const current = getTailDraft();
    const body = inputRef.current?.getText() ?? current.text;
    if (getSendBlockReason(body)) return;
    const routeToMain = burstRecipient?.kind !== "main" && hasExplicitMainMention(body);
    if (routeToMain && segments.length) return rejectChangedRecipient();
    if (!routeToMain && !burstRecipient) return rejectChangedRecipient();
    const stagePart = routeToMain ? stageForMain : stage;
    const segment = stagePart({ text: body, attachments: current.attachments });
    if (!segment) return;
    if (current.requestedCorrection) {
      stagedCorrectionIds.set(current.requestedCorrection, segment.id);
    }
    setSendError(null);
    clearSubmittedTail(current);
    inputRef.current?.reset();
    if (routeToMain) toggleRouteMode();
  }, [
    burstRecipient,
    canUseDraft,
    clearSubmittedTail,
    getSendBlockReason,
    getTailDraft,
    rejectChangedRecipient,
    segments.length,
    stage,
    stageForMain,
    toggleRouteMode,
  ]);

  const handleSend = useCallback(async () => {
    if (!canUseDraft()) return;
    const current = getTailDraft();
    const body = (inputRef.current?.getText() ?? current.text).trim();
    if (getSendBlockReason(body)) return;
    if (
      current.requestedCorrection &&
      current.requestedCorrection.delegationId !== verifiedRecipient?.delegationId
    ) {
      return rejectChangedRecipient();
    }
    const recipient = burstEnabled
      ? resolveInlineBurstSubmissionRecipient({
          selected: burstRecipient,
          mainAgentId,
          segments,
          body,
        })
      : undefined;
    if (recipient === null) return rejectChangedRecipient();
    const tailInput = { text: body, attachments: current.attachments };
    const payload = buildInlineTopicReplyPayload(segments, tailInput, {
      recipient,
      supportsTopicThreads,
      supportsForgeAttachments,
    });
    if (!payload.count) return;
    const effectiveMode =
      recipient?.kind === "main" ? "main" : resolveTopicReplyRoute({ routeMode }, body);
    const intent = recipient
      ? {
          burstGroup: true,
          groupId,
          includesInlineTail: Boolean(body || current.attachments.length),
        }
      : undefined;

    const clientMessageId = rememberTopicSubmission(
      tailKey,
      {
        topicKey,
        taskId,
        rootMessageId,
        leadAgentId,
        leadServerId,
        routeMode: effectiveMode,
        promptPreview: "",
        control: verifiedRecipient === undefined ? undefined : { route: verifiedRecipient },
      },
      { ...payload, cwd: "" },
      intent,
    );
    const unlock = beginTopicComposerDraftSubmit(draftKey);
    setIsSending(true);
    setSendError(null);
    const reportSendFailure = (error?: unknown) => {
      setSendError({
        scope: tailKey,
        message: error instanceof Error ? error.message : t("composer.errors.failedToSend"),
      });
    };
    try {
      const succeeded = await submitInlineReply(
        onSubmitDesktopReply,
        payload,
        effectiveMode,
        clientMessageId,
        recipient,
        payload.boundReportId,
      );
      if (!succeeded) return reportSendFailure();
      finishTopicSubmission(tailKey, clientMessageId, intent);
      if (recipient && groupId) {
        resetIfCurrent(destination, groupId, segments);
      }
      clearSubmittedTail(current);
      acceptSentCorrection({
        accept: onCorrectionAccepted,
        tailRequest: current.requestedCorrection,
        request: requestedCorrection,
        recipient,
        segments,
      });
    } catch (error) {
      reportSendFailure(error);
    } finally {
      unlock();
      setIsSending(false);
    }
  }, [
    destination,
    groupId,
    segments,
    burstEnabled,
    burstRecipient,
    canUseDraft,
    clearSubmittedTail,
    draftKey,
    getSendBlockReason,
    getTailDraft,
    leadAgentId,
    leadServerId,
    mainAgentId,
    onCorrectionAccepted,
    onSubmitDesktopReply,
    requestedCorrection,
    resetIfCurrent,
    rootMessageId,
    rejectChangedRecipient,
    routeMode,
    supportsForgeAttachments,
    supportsTopicThreads,
    t,
    tailKey,
    taskId,
    topicKey,
    verifiedRecipient,
  ]);

  const handleBurstChange = useCallback(
    async (enabled: boolean) => {
      if (!canUseDraft() || toggling.current) return;
      toggling.current = true;
      try {
        await updateSettings({ burstDraftEnabled: enabled });
      } catch {
        setSendError({ scope: tailKey, message: t("composer.errors.failedToSend") });
      } finally {
        toggling.current = false;
      }
    },
    [canUseDraft, t, tailKey, updateSettings],
  );

  const handleKeyPress = useCallback<NonNullable<TextInputProps["onKeyPress"]>>(
    (event) => {
      if (!isWeb) return;
      const key = event.nativeEvent as KeyboardEvent;
      if (
        key.key !== "Enter" ||
        key.shiftKey ||
        key.altKey ||
        event.defaultPrevented ||
        isImeComposingKeyboardEvent(key) ||
        hasActiveOverlay()
      )
        return;
      const modified = key.metaKey || key.ctrlKey;
      if (!burstEnabled && !modified && settings.sendShortcut === "mod-enter") return;
      event.preventDefault();
      if (key.repeat) return;
      const current = getTailDraft();
      if (
        burstEnabled &&
        !modified &&
        (inputRef.current?.getText()?.trim() || current.attachments.length)
      ) {
        handleStage();
      } else {
        void handleSend();
      }
    },
    [burstEnabled, getTailDraft, handleSend, handleStage, settings.sendShortcut],
  );

  const removeAttachment = useCallback(
    (attachment: UserComposerAttachment) => {
      if (isSubmitting || isTopicComposerDraftSubmitting(draftKey)) return;
      const keepAttachment = (item: UserComposerAttachment) => item !== attachment;
      const nextAttachments = attachments.filter(keepAttachment);
      updateDraft(tailKey, (current) => ({
        ...current,
        attachments: nextAttachments,
      }));
      if (!text.trim() && nextAttachments.length === 0) {
        clearInlineTopicTailSubmission(tailKey, groupId);
      }
    },
    [attachments, draftKey, groupId, isSubmitting, tailKey, text, updateDraft],
  );

  const removeQuote = useCallback(
    (attachmentIndex: number) => {
      const attachment = attachments[attachmentIndex];
      if (attachment?.kind === "quote") removeAttachment(attachment);
    },
    [attachments, removeAttachment],
  );

  const handleTriggerSend = useCallback(() => {
    void handleSend();
  }, [handleSend]);
  const editSegment = useCallback(
    (id: string, value: string) => {
      if (canUseDraft()) edit(id, value);
    },
    [edit, canUseDraft],
  );
  const removeSegment = useCallback(
    (id: string) => {
      if (canUseDraft()) remove(id);
    },
    [remove, canUseDraft],
  );
  const clearSegments = useCallback(() => {
    if (canUseDraft()) clear();
  }, [clear, canUseDraft]);
  const undoSegmentChange = useCallback(() => {
    if (canUseDraft()) undo();
  }, [undo, canUseDraft]);

  if (
    shouldShowReplyTrigger({
      isCompact,
      expanded,
      hasContent,
      burstEnabled,
      hasSegments: segments.length > 0,
      canUndo,
    })
  ) {
    return renderTopicReplyTrigger({
      isCompact,
      topicKey,
      effectiveTargetLabel,
      handleOpenCompact,
      handleExpandDesktop,
      t,
    });
  }
  const actionDisabled = isEditorLocked || isAttachmentBusy;
  const header = renderTopicReplyHeader({
    effectiveTargetLabel,
    canSwitchRoute: hasLeadAgent || verifiedRecipient !== undefined,
    actionDisabled,
    toggleRouteMode,
    routeMode,
    topicKey,
    handleCancelDesktop,
    t,
  });

  return (
    <View style={styles.expandedBox} testID={`topic-inline-reply-editor-${topicKey}`}>
      {header}
      {burstEnabled ? (
        <BurstTray
          key={tailKey}
          segments={segments}
          canUndo={canUndo}
          disabled={actionDisabled}
          onEdit={editSegment}
          onRemove={removeSegment}
          onClear={clearSegments}
          onUndo={undoSegmentChange}
        />
      ) : null}
      {renderTopicReplyStatus({
        sendBlockReason,
        sendError,
        tailKey,
        needsRecipientConfirmation,
        maySend,
        actionDisabled,
        confirmRecipient,
        verifiedRecipient,
        routeMode,
        hasLeadAgent,
        leadTitle,
        t,
      })}
      {renderTopicReplyAttachments({
        attachments,
        quotes,
        attachmentError,
        isEditorLocked,
        isPicking,
        removeQuote,
        removeAttachment,
      })}
      <View style={styles.inputRow}>
        <AdaptiveTextInput
          key={tailKey}
          ref={assignInput}
          initialValue={text}
          resetKey={inputResetKey}
          onChangeText={handleChangeText}
          placeholder={t("topicWorkbench.topicStream.replyPlaceholder")}
          style={styles.textInput}
          multiline={isWeb}
          onKeyPress={handleKeyPress}
          onSubmitEditing={handleTriggerSend}
          returnKeyType="send"
          editable={!isEditorLocked}
          testID={`topic-inline-reply-input-${topicKey}`}
        />
        {renderTopicReplyToolbar({
          topicKey,
          actionDisabled,
          sendBlockReason,
          burstAvailable,
          burstEnabled,
          segmentCount: segments.length,
          sendCount,
          addAttachments,
          handleBurstChange,
          handleTriggerSend,
          t,
        })}
      </View>
    </View>
  );
}

function renderTopicReplyStatus({
  sendBlockReason,
  sendError,
  tailKey,
  needsRecipientConfirmation,
  maySend,
  actionDisabled,
  confirmRecipient,
  verifiedRecipient,
  routeMode,
  hasLeadAgent,
  leadTitle,
  t,
}: Pick<TopicInlineComposerProps, "verifiedRecipient" | "hasLeadAgent" | "leadTitle"> & {
  sendBlockReason: string | null;
  sendError: { scope: string; message: string } | null;
  tailKey: string;
  needsRecipientConfirmation: boolean;
  maySend: boolean;
  actionDisabled: boolean;
  confirmRecipient: () => void;
  routeMode: TopicReplyRouteMode;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  const message = sendBlockReason ?? (sendError?.scope === tailKey ? sendError.message : null);
  return (
    <>
      {message ? (
        <Text accessibilityRole="alert" style={styles.targetChip}>
          {message}
        </Text>
      ) : null}
      {needsRecipientConfirmation && maySend ? (
        <Button size="sm" variant="ghost" disabled={actionDisabled} onPress={confirmRecipient}>
          {t("topicWorkbench.topicStream.useVerifiedReplyRecipient", {
            recipient: topicReplyTargetLabel(
              t,
              routeMode,
              verifiedRecipient,
              hasLeadAgent,
              leadTitle,
            ),
          })}
        </Button>
      ) : null}
    </>
  );
}

function hasExplicitMainMention(text: string) {
  return resolveTopicReplyRoute({ routeMode: "auto" }, text) === "main";
}

function acceptSentCorrection({
  accept,
  tailRequest,
  request,
  recipient,
  segments,
}: {
  accept?: TopicInlineComposerProps["onCorrectionAccepted"];
  tailRequest?: TopicCorrectionRequest;
  request?: TopicCorrectionRequest;
  recipient?: TopicBurstRecipient;
  segments: readonly { id: string }[];
}) {
  if (!accept) return;
  if (tailRequest) {
    accept(tailRequest);
  } else if (recipient && request) {
    const stagedId = stagedCorrectionIds.get(request);
    if (segments.some(({ id }) => id === stagedId)) accept(request);
  }
}

function submitInlineReply(
  submit: TopicInlineComposerProps["onSubmitDesktopReply"],
  payload: BurstInput<UserComposerAttachment> & { count: number },
  routeMode: TopicReplyRouteMode,
  clientMessageId: string,
  recipient: TopicBurstRecipient | undefined,
  boundReportId?: string,
) {
  if (recipient) {
    return boundReportId
      ? submit(
          payload.text,
          routeMode,
          clientMessageId,
          payload.attachments,
          recipient,
          payload.count > 1,
          boundReportId,
        )
      : submit(
          payload.text,
          routeMode,
          clientMessageId,
          payload.attachments,
          recipient,
          payload.count > 1,
        );
  }
  return submit(payload.text, routeMode, clientMessageId, payload.attachments);
}

function buildInlineTopicReplyPayload(
  segments: readonly BurstSegment<UserComposerAttachment>[],
  tail: BurstInput<UserComposerAttachment>,
  {
    recipient,
    supportsTopicThreads,
    supportsForgeAttachments,
  }: {
    recipient: TopicBurstRecipient | undefined;
    supportsTopicThreads: boolean;
    supportsForgeAttachments: boolean;
  },
): BurstInput<UserComposerAttachment> & { count: number; boundReportId?: string } {
  if (!recipient) return { ...tail, count: Number(Boolean(tail.text || tail.attachments.length)) };
  const payload = buildComposerBurstPayload(segments, tail, {
    format: resolveComposerAttachmentSubmitFormat({ supportsForgeAttachments }),
    quoteFormat: "blockquote",
    profile: recipient.kind === "main" && supportsTopicThreads ? "topic-thread" : undefined,
  });
  return {
    ...payload,
    boundReportId:
      payload.count > 1
        ? createInlinedReportReplyBinding(payload.text, [...segments, tail])
        : undefined,
  };
}

function resolveInlineBurstSubmissionRecipient({
  selected,
  mainAgentId,
  segments,
  body,
}: {
  selected: TopicBurstRecipient | null;
  mainAgentId: string;
  segments: readonly { text: string }[];
  body: string;
}): TopicBurstRecipient | null {
  if (selected?.kind === "main") return selected;
  const explicitMain =
    hasExplicitMainMention(body) ||
    segments.some((segment) => hasExplicitMainMention(segment.text));
  if (!explicitMain) return selected;
  return segments.length ? null : { kind: "main", agentId: mainAgentId };
}

function renderTopicReplyToolbar({
  topicKey,
  actionDisabled,
  sendBlockReason,
  burstAvailable,
  burstEnabled,
  segmentCount,
  sendCount,
  addAttachments,
  handleBurstChange,
  handleTriggerSend,
  t,
}: {
  topicKey: string;
  actionDisabled: boolean;
  sendBlockReason: string | null;
  burstAvailable: boolean;
  burstEnabled: boolean;
  segmentCount: number;
  sendCount: number;
  addAttachments: () => void;
  handleBurstChange: (enabled: boolean) => void;
  handleTriggerSend: () => void;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  const glyph = toolbarGlyphsFor(controlSizingForLayout(false)).icon;
  const sendDisabled = actionDisabled || !sendCount || Boolean(sendBlockReason);
  const sendLabel =
    burstEnabled && sendCount
      ? t("composer.burst.sendCount", { count: sendCount })
      : t("topicWorkbench.topicStream.sendReply");

  return (
    <View style={styles.toolbarActions}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={t("composer.attachments.addFile")}
        disabled={actionDisabled}
        onPress={addAttachments}
        style={[styles.toolbarAttachment, actionDisabled && styles.toolbarDisabled]}
        highlightStyle={styles.toolbarPressed}
        testID={`topic-inline-reply-attach-${topicKey}`}
      >
        <ThemedPaperclip size={glyph.size} strokeWidth={glyph.strokeWidth} />
      </PressHighlight>
      {burstAvailable ? (
        <BurstToggle
          enabled={burstEnabled}
          disabled={actionDisabled}
          onChange={handleBurstChange}
          segmentCount={segmentCount}
        />
      ) : null}
      <Button
        size="sm"
        variant="default"
        disabled={sendDisabled}
        onPress={handleTriggerSend}
        style={styles.toolbarSend}
        testID={`topic-inline-reply-send-${topicKey}`}
      >
        <ThemedSend size={13} />
        {sendLabel}
      </Button>
    </View>
  );
}

function shouldShowReplyTrigger({
  isCompact,
  expanded,
  hasContent,
  burstEnabled,
  hasSegments,
  canUndo,
}: Record<"isCompact" | "hasContent" | "burstEnabled" | "hasSegments" | "canUndo", boolean> & {
  expanded?: boolean;
}) {
  return (
    isCompact ||
    (expanded === undefined
      ? !hasContent && !(burstEnabled && (hasSegments || canUndo))
      : !expanded)
  );
}

function renderTopicReplyAttachments({
  attachments,
  quotes,
  attachmentError,
  isEditorLocked,
  isPicking,
  removeQuote,
  removeAttachment,
}: {
  attachments: UserComposerAttachment[];
  quotes: ComponentProps<typeof ComposerQuoteCardList>["quotes"];
  attachmentError: string | null;
  isEditorLocked: boolean;
  isPicking: boolean;
  removeQuote: (index: number) => void;
  removeAttachment: (item: UserComposerAttachment) => void;
}) {
  return (
    <>
      <ComposerQuoteCardList quotes={quotes} disabled={isEditorLocked} onRemove={removeQuote} />
      {attachments.map((attachment) => {
        if (attachment.kind !== "image" && attachment.kind !== "file") return null;
        const id = attachment.kind === "image" ? attachment.metadata.id : attachment.attachment.id;
        return (
          <InlineAttachmentRow
            key={id}
            attachment={attachment}
            disabled={isEditorLocked || isPicking}
            onRemove={removeAttachment}
          />
        );
      })}
      {attachmentError ? (
        <Text accessibilityRole="alert" style={styles.targetChip}>
          {attachmentError}
        </Text>
      ) : null}
    </>
  );
}

function renderTopicReplyHeader({
  effectiveTargetLabel,
  canSwitchRoute,
  actionDisabled,
  toggleRouteMode,
  routeMode,
  topicKey,
  handleCancelDesktop,
  t,
}: {
  effectiveTargetLabel: string;
  canSwitchRoute: boolean;
  actionDisabled: boolean;
  toggleRouteMode: () => void;
  routeMode: TopicReplyRouteMode;
  topicKey: string;
  handleCancelDesktop: () => void;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  return (
    <View style={styles.editorHeader}>
      <Text style={styles.targetChip}>{effectiveTargetLabel}</Text>
      {canSwitchRoute ? (
        <PressHighlight
          accessibilityRole="button"
          disabled={actionDisabled}
          onPress={toggleRouteMode}
          style={styles.routeToggle}
          testID={`topic-inline-route-toggle-${topicKey}`}
        >
          <Text style={styles.routeToggleText}>
            {routeMode === "main"
              ? t("topicWorkbench.topicStream.switchToAuto")
              : t("topicWorkbench.topicStream.switchToMain")}
          </Text>
        </PressHighlight>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        accessibilityLabel={t("topicWorkbench.topicStream.collapseReplyKeepDraft")}
        disabled={actionDisabled}
        onPress={handleCancelDesktop}
        testID={`topic-inline-reply-cancel-${topicKey}`}
      >
        <ThemedRemove size={13} />
      </Button>
    </View>
  );
}

function renderTopicReplyTrigger({
  isCompact,
  topicKey,
  effectiveTargetLabel,
  handleOpenCompact,
  handleExpandDesktop,
  t,
}: {
  isCompact: boolean;
  topicKey: string;
  effectiveTargetLabel: string;
  handleOpenCompact: () => void;
  handleExpandDesktop: () => void;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  if (isCompact) {
    return (
      <PressHighlight
        accessibilityRole="button"
        onPress={handleOpenCompact}
        style={styles.compactTrigger}
        testID={`topic-inline-reply-compact-${topicKey}`}
      >
        <ThemedReplyIcon size={14} />
        <Text style={styles.compactPlaceholder} numberOfLines={1}>
          {t("topicWorkbench.topicStream.replyPlaceholder")}
        </Text>
        <Text style={styles.targetChip} numberOfLines={1}>
          {effectiveTargetLabel}
        </Text>
      </PressHighlight>
    );
  }

  return (
    <View style={styles.collapsedRow}>
      <PressHighlight
        accessibilityRole="button"
        onPress={handleExpandDesktop}
        style={styles.compactTrigger}
        testID={`topic-inline-reply-trigger-${topicKey}`}
      >
        <ThemedReplyIcon size={14} />
        <Text style={styles.compactPlaceholder} numberOfLines={1}>
          {t("topicWorkbench.topicStream.replyPlaceholder")}
        </Text>
        <Text style={styles.targetChip} numberOfLines={1}>
          {effectiveTargetLabel}
        </Text>
      </PressHighlight>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  collapsedRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  compactTrigger: {
    flex: 1,
    minHeight: 34,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  compactPlaceholder: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  targetChip: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  attachmentName: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  expandedBox: {
    gap: theme.spacing[1.5],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  editorHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  routeToggle: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  routeToggleText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  toolbarActions: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: TOOLBAR_CONTROL_HEIGHT,
    gap: TOOLBAR_CONTROL_GAP,
  },
  toolbarAttachment: {
    ...toolbarSlot(),
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
  },
  toolbarPressed: {
    backgroundColor: theme.colors.surface2,
  },
  toolbarDisabled: {
    opacity: theme.opacity[50],
  },
  toolbarSend: {
    height: TOOLBAR_DISC_SIZE,
    marginLeft: bySizing({ touch: theme.spacing[1.5], pointer: 0 }),
  },
  textInput: {
    flex: 1,
    minHeight: 32,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
}));

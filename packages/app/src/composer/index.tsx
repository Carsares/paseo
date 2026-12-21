import {
  MainControlRouteRecommendations,
  toRouteDraftPart,
  useMainControlRoutePreview,
  type MainControlRouteScope,
  type MainControlRouteDelivery,
  type MainControlRouteTarget,
} from "./main-control-route";
import {
  assertTopicDecisionAttachments,
  beginTopicComposerDraftSubmit,
  isTopicComposerDraftSubmitting,
  rememberTopicSubmission,
  usesHostTopicQueue,
} from "@/agent-stream/topic-card/submit-topic-reply";
import {
  createInlinedReportReplyBinding,
  resolveBoundReplyReportId,
} from "@/agent-stream/subagent-reports/model";
import {
  normalizeSubagentReportResolutionScope,
  type PendingReportReplyIntent,
  type SubagentReportResolutionScope,
} from "@/agent-stream/subagent-reports/store";
import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "./editing-session";
import type { ComposerTextSource } from "./text-source";
import { createStore, type StoreApi } from "zustand/vanilla";
import { useStore } from "zustand";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Alert } from "@/components/ui/alert";
import {
  View,
  Pressable,
  Text,
  StyleSheet as RNStyleSheet,
  type PressableStateCallbackType,
} from "react-native";
import type { TFunction } from "i18next";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  useSyncExternalStore,
  useImperativeHandle,
  memo,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  controlSizingForLayout,
  TOOLBAR_CONTROL_GAP,
  TOOLBAR_DISC_GLYPH_SIZES,
  TOOLBAR_DISC_SIZE,
  TOOLBAR_RINGS,
  toolbarGlyphsFor,
  toolbarGlyphTone,
  type ToolbarGlyph,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  getPendingRecoveryReplacementsAfter,
  mergeRecoveredDraftInput,
  useDraftStore,
  type DraftInput,
} from "@/stores/draft-store";
import type { DraftComposerTextSource } from "@/composer/draft/input-draft";
import { usePanelStore, type MobilePanelView } from "@/stores/panel-store";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useShallow } from "zustand/shallow";
import {
  ArrowLeftRight,
  ArrowUp,
  Square,
  Pencil,
  AudioLines,
  CircleDot,
  FileText,
  GitPullRequest,
  Image as ImageIcon,
  ClipboardPaste,
  Paperclip,
  User,
  Users,
} from "lucide-react-native";
import * as Clipboard from "expo-clipboard";
import { FOOTER_HEIGHT } from "@/constants/layout";
import {
  AgentControls,
  DraftAgentControls,
  type DraftAgentControlsProps,
} from "@/composer/agent-controls";
import { ContextWindowMeter } from "@/components/context-window-meter";
import { useImageAttachmentPicker } from "@/hooks/use-image-attachment-picker";
import {
  selectAgentSentMessages,
  selectAgentTurnPresentation,
  useSessionStore,
  type Agent,
} from "@/stores/session-store";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useAppVisible } from "@/hooks/use-app-visible";
import {
  CANCEL_SNAPSHOT_TIMEOUT_MS,
  TURN_LIVENESS_IDLE,
  createCancellationRecoveryController,
  reduceTurnLiveness,
  type CancellationClearApplication,
  type CancellationDebugEvent,
  type CancellationLiveState,
  type CancellationRecoveryController,
  type TurnLiveness,
} from "@/timeline/turn-liveness";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import { useFilePicker } from "@/hooks/use-file-picker";
import { useFileDrop } from "@/components/file-drop/use-file-drop";
import type { DroppedItem } from "@/components/file-drop/types";
import {
  MessageInput,
  type AttachmentMenuItem,
  type ComposerKeyPressEvent,
  type MessageInputRef,
  type ComposerInputSnapshot,
} from "./input/input";
import type {
  ImageAttachment,
  MessagePayload,
  ResolveBurstTopicDelivery,
  TextReplacement,
} from "./types";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { DraftCommandTarget } from "@/agent-commands";
import { encodeImages } from "@/utils/encode-images";
import { focusWithRetries } from "@/utils/web-focus";
import {
  hasSlashCommandWithQuotes,
  providerRequiresUnquotedSlashCommand,
} from "@/attachments/quote";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  cancelComposerAgent,
  dispatchComposerAgentMessage,
  editQueuedComposerMessage,
  findForgeItemByOption,
  hasBoundSubagentReportCandidate,
  isAttachmentSelectedForForgeItem,
  openComposerAttachment,
  pickAndPersistImages,
  queueComposerMessage,
  removeComposerAttachmentAtIndex,
  resolveQuotedTopicRoutingTarget,
  sendQueuedComposerMessageNow,
  toggleForgeAttachmentFromPicker,
  uploadFileAttachments,
  type AttachmentPersister,
  type QueueWriter,
  type QueuedComposerMessage,
  type QueuedTopicReply,
} from "@/composer/actions";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useToast } from "@/contexts/toast-context";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { AutocompletePopover } from "@/components/ui/autocomplete-popover";
import type { AutocompleteOption } from "@/components/ui/autocomplete";
import { useAgentAutocomplete } from "@/hooks/use-agent-autocomplete";
import { usePluginClientSlashCommands } from "@/plugins/client-slash-commands";
import {
  executePluginClientSlashCommand,
  resolvePluginClientSlashCommand,
} from "@/plugins/client-slash-commands/model";
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import {
  deleteAttachments,
  persistAttachmentFromBlob,
  persistAttachmentFromDataUrl,
  persistAttachmentFromFileUri,
  retainAttachmentForGarbageCollection,
} from "@/attachments/service";
import { resolveAgentControlsMode } from "@/composer/agent-controls/mode";
import { resolveComposerInputMode, type ComposerInputMode } from "@/composer/input-mode";
import { useIsInputLive } from "./input/use-input-live";
import { resolveActiveSendBehavior } from "./input/state";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import type { KeyboardActionDefinition } from "@/keyboard/keyboard-action-dispatcher";
import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";
import {
  agentBurstScope,
  beginBurstSubmission,
  burstTailGroupId,
  forgetBurstTail,
  rememberBurstSubmission,
  resolveBurstGroupDelivery,
  setBurstSubmissionError,
  submitAgentInput,
  useBurstSubmissionLocks,
  useBurstSubmissionErrors,
  type AgentInputSubmitDraftReceipt,
} from "@/composer/submit";
import {
  isCurrentBurstSelection,
  useBurstDraft,
  useBurstTextStash,
  type BurstInput,
  type BurstSegment,
} from "@/composer/burst/model";
import { BurstToggle, BurstTray } from "@/composer/burst/tray";
import { ComposerRecall } from "@/composer/recall";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { ComposerKeyboardScopeProvider, useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { usePaneHost } from "@/panels/pane-context";
import { OverlayDismissalScope, useDismissOverlays } from "@/components/ui/overlay-dismissal";
import type { PaneHost } from "@/panels/panel-manifest";
import { useAppSettings } from "@/hooks/use-settings";
import {
  APP_SETTINGS_QUERY_KEY,
  normalizeAppSettings,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { RenderProfile } from "@/utils/render-profiler";
import { AfterPaintPublication } from "@/composer/after-paint-publication";
import { isWeb, isNative } from "@/constants/platform";
import type { MentionCandidate } from "@getpaseo/protocol/entity-mentions";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  MentionTargetComposerAttachment,
  MentionTokenRange,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import {
  appendMentionTargetAttachment,
  cycleMentionTargetIdentity,
  formatMentionIdentity,
  formatMentionTargetSubtitle,
  normalizeTextAndMentionAttachments,
  reconcileBurstPartMentions,
  reconcileBurstSegmentsMentions,
  reconcileMentionAttachmentsWithText,
  removeMentionTargetChip,
  syncMentionAttachmentsWithTextEdit,
} from "./entity-mentions";
import type { SelectedFile } from "@/attachments/selected-file";
import {
  buildComposerBurstPayload,
  resolveComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import { getAttachmentKey } from "@/composer/attachments/workspace-cleanup";
import {
  consumeTextPaste,
  prepareLargeTextPaste,
  reservePastedTextFile,
  retainTextPaste,
  useRecoveredTextPaste,
} from "@/composer/attachments/large-text-paste";
import { ComposerInputProvider, type ComposerInput } from "@/composer/session";
import {
  assertComposerInputUnlocked,
  beginComposerWork,
  isHandoffInputLocked,
  useHandoffInputLocked,
} from "@/composer/handoff-input-lock";
import type { ComposerFocusOptions } from "@/composer/model";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { insertAtSelection } from "@/composer/insert-text";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import { WorkspaceFileAttachmentPill } from "@/composer/attachments/workspace-file-pill";
import {
  useWorkspaceAttachmentsForScopes,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { droppedItemsToSelectedFiles } from "@/composer/attachments/drop";
import { getFileTypeLabel, resolveRasterImageMimeType } from "@/attachments/file-types";
import {
  filesToImageAttachments,
  type ClipboardImageFile,
} from "@/utils/image-attachments-from-files";
import { FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import { Combobox, ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import {
  AttachmentFrame,
  AttachmentLabel,
  AttachmentPill,
  AttachmentThumbnail,
} from "@/components/attachment-pill";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { openExternalUrl } from "@/utils/open-external-url";
import { useIsDictationReady } from "@/hooks/use-is-dictation-ready";
import { forgeSearchQueryKey, useForgeSearchQuery } from "@/git/use-forge-search-query";
import { useQueryClient } from "@tanstack/react-query";
import { extractForgeRefs } from "@/git/forge-refs";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { getForgePresentation } from "@/git/forge";
import { ForgeBrandIcon } from "@/git/forge-icon";
import { useComposerForgeAutoAttach } from "./forge-auto-attach";
import {
  ComposerQuoteCardList,
  type ComposerQuoteCardEntry,
  type ComposerReplyContext,
} from "./quote-card";
import { readClipboardImage } from "./clipboard-image";
import { normalizeNativePastedImages, type NativePastedFile } from "./native-pasted-image";
import { PluginResourceAttachmentPill, usePluginAttachmentPicker } from "@/plugins";
import { resolveClientSlashCommand, type ClientSlashCommand } from "@/client-slash-commands";
import { useAutocompleteCommands } from "@/agent-commands";
import {
  appendWorkspaceFileAttachment,
  getWorkspaceFileAttachmentKey,
} from "@/attachments/workspace-file";
import {
  resolveWorkspaceFileDrop,
  type WorkspaceFileDragPayload,
} from "@/attachments/workspace-file-drag";

const composerImageAttachmentPersister: Pick<
  AttachmentPersister,
  "persistFromBlob" | "persistFromDataUrl" | "persistFromFileUri"
> = {
  persistFromBlob: persistAttachmentFromBlob,
  persistFromDataUrl: persistAttachmentFromDataUrl,
  persistFromFileUri: persistAttachmentFromFileUri,
};

type QueuedMessage = QueuedComposerMessage;

type AttachmentListUpdater =
  | UserComposerAttachment[]
  | ((prev: UserComposerAttachment[]) => UserComposerAttachment[]);

const EMPTY_ATTACHMENT_SCOPE_KEYS: readonly string[] = [];

function noop() {}
const noopCallback = () => {};

function resolveIsComposerLocked(
  submitBehavior: "clear" | "preserve-and-lock",
  isSubmitLoading: boolean,
): boolean {
  return submitBehavior === "preserve-and-lock" && isSubmitLoading;
}

function resolveIsVoiceModeForAgent(
  voice: ReturnType<typeof useVoiceOptional>,
  serverId: string,
  agentId: string,
): boolean {
  return voice?.isVoiceModeForAgent(serverId, agentId) ?? false;
}

function resolveKeyboardPriority(isMessageInputFocused: boolean): number {
  return isMessageInputFocused ? 200 : 100;
}

function resolveIsDesktopWebBreakpoint(isMobile: boolean): boolean {
  return isWeb && !isMobile;
}

function resolveCompactLayout(override: boolean | undefined, formFactor: boolean): boolean {
  return override ?? formFactor;
}

function resolveMessagePlaceholder(
  inputMode: ComposerInputMode,
  isDesktopWebBreakpoint: boolean,
  t: TFunction,
  override: string | undefined,
): string {
  // A terminal placeholder names what it launches ("Prompt Codex", "Run a
  // command"), which depends on the selected profile. Only the caller knows
  // that, so it wins when supplied.
  if (override !== undefined) {
    return override;
  }
  if (inputMode === "terminal") {
    return t("composer.placeholders.terminal");
  }
  return isDesktopWebBreakpoint
    ? t("composer.placeholders.desktop")
    : t("composer.placeholders.mobile");
}

function resolveGithubSearchEnabled(
  isGithubPickerOpen: boolean,
  isConnected: boolean,
  cwd: string,
): boolean {
  return isGithubPickerOpen && isConnected && cwd.trim().length > 0;
}

function resolveCheckoutRemoteUrl(
  checkoutStatus: ReturnType<typeof useCheckoutStatusQuery>["status"],
): string | null {
  return checkoutStatus?.remoteUrl ?? null;
}

function buildCancelButtonStyle(
  pressed: boolean,
  isConnected: boolean,
  isCancellingAgent: boolean,
): object[] {
  const pressedStyle = pressed ? styles.discPressed : undefined;
  const disabled = !isConnected || isCancellingAgent ? styles.buttonDisabled : undefined;
  return [styles.cancelButton, pressedStyle, disabled].filter((value): value is object =>
    Boolean(value),
  );
}

function buildRealtimeVoiceButtonStyle(pressed: boolean, voiceButtonDisabled: boolean): object[] {
  const pressedStyle = pressed ? styles.discPressed : undefined;
  const disabledStyle = voiceButtonDisabled ? styles.buttonDisabled : undefined;
  return [styles.realtimeVoiceButton, pressedStyle, disabledStyle].filter(
    (value): value is object => Boolean(value),
  );
}

const EMPTY_METRICS: AgentMetric[] = [];

function buildAgentStateSelector(serverId: string, agentId: string) {
  return (state: ReturnType<typeof useSessionStore.getState>) => {
    const agent = state.sessions[serverId]?.agents?.get(agentId) ?? null;
    const lastUsage = agent?.lastUsage;
    return {
      status: agent?.status ?? null,
      provider: agent?.provider ?? null,
      contextWindowMaxTokens: lastUsage?.contextWindowMaxTokens ?? null,
      contextWindowUsedTokens: lastUsage?.contextWindowUsedTokens ?? null,
      totalCostUsd: lastUsage?.totalCostUsd ?? null,
      sessionMetrics: agent?.sessionMetrics ?? EMPTY_METRICS,
      model: agent?.model ?? null,
    };
  };
}

interface RenderLeftContentArgs {
  agentControls: DraftAgentControlsProps | undefined;
  agentId: string;
  serverId: string;
  focusInput: () => void;
  isCompactLayout: boolean;
  showAgentControls: boolean;
  showToolbar: boolean;
}

function renderLeftContent(args: RenderLeftContentArgs): ReactElement | null {
  const { agentControls, agentId, serverId, focusInput, isCompactLayout, showToolbar } = args;
  if (!args.showAgentControls) return null;
  if (resolveAgentControlsMode(agentControls) === "draft" && agentControls) {
    return (
      <DraftAgentControls
        {...agentControls}
        draftId={agentId}
        serverId={serverId}
        isCompactLayout={isCompactLayout}
        showToolbar={showToolbar}
      />
    );
  }
  return (
    <AgentControls
      agentId={agentId}
      serverId={serverId}
      onDropdownClose={focusInput}
      isCompactLayout={isCompactLayout}
      showToolbar={showToolbar}
    />
  );
}

interface PendingFileAttachment {
  id: number;
  file: SelectedFile;
  owner: string;
}

interface RenderAttachmentTrayArgs {
  serverId: string;
  selectedAttachments: ComposerAttachment[];
  replyContext?: ComposerReplyContext;
  pendingFiles: PendingFileAttachment[];
  isComposerLocked: boolean;
  handleOpenAttachment: (attachment: ComposerAttachment) => void;
  handleRemoveAttachment: (index: number) => void;
  handleToggleMentionIdentity: (attachmentId: string) => void;
  labels: {
    openImage: string;
    removeImage: string;
    removeFile: string;
    openGithub: (kind: string, numberLabel: string) => string;
    removeGithub: (kind: string, numberLabel: string) => string;
  };
}

function renderAttachmentTray(args: RenderAttachmentTrayArgs): ReactElement | null {
  const {
    serverId,
    selectedAttachments,
    replyContext,
    pendingFiles,
    isComposerLocked,
    handleOpenAttachment,
    handleRemoveAttachment,
    handleToggleMentionIdentity,
    labels,
  } = args;
  const quoteEntries: ComposerQuoteCardEntry[] = [];
  const pillAttachments: Array<{ attachment: PillComposerAttachment; index: number }> = [];
  for (const [index, attachment] of selectedAttachments.entries()) {
    if (attachment.kind === "quote") {
      quoteEntries.push({
        id: attachment.id,
        text: attachment.text,
        label: attachment.label,
        attachmentIndex: index,
      });
    } else {
      pillAttachments.push({ attachment, index });
    }
  }
  if (
    !replyContext &&
    quoteEntries.length === 0 &&
    pillAttachments.length === 0 &&
    pendingFiles.length === 0
  ) {
    return null;
  }
  return (
    <View style={styles.attachmentSlotStack} testID="composer-attachment-tray">
      {replyContext || quoteEntries.length > 0 ? (
        <ComposerQuoteCardList
          quotes={quoteEntries}
          context={replyContext}
          disabled={isComposerLocked}
          onRemove={handleRemoveAttachment}
        />
      ) : null}
      {pillAttachments.length > 0 || pendingFiles.length > 0 ? (
        <View style={styles.attachmentTray}>
          {pillAttachments.map(({ attachment, index }) =>
            renderComposerAttachmentPill({
              serverId,
              attachment,
              index,
              disabled: isComposerLocked,
              onOpen: handleOpenAttachment,
              onRemove: handleRemoveAttachment,
              onToggleMentionIdentity: handleToggleMentionIdentity,
              labels,
            }),
          )}
          {pendingFiles.map(({ id, file }) => (
            <AttachmentFrame key={id} testID="composer-pending-file-attachment">
              <AttachmentLabel
                icon={pendingFilePillIcon}
                title={file.fileName}
                subtitle={getFileTypeLabel(file.fileName) ?? ""}
              />
            </AttachmentFrame>
          ))}
        </View>
      ) : null}
    </View>
  );
}

interface RenderQueueTrackArgs {
  queuedMessages: readonly QueuedMessage[];
  handleEditQueuedMessage: (id: string) => void;
  handleSendQueuedNow: (id: string) => Promise<void>;
  editLabel: string;
  sendNowLabel: string;
}

function renderQueueTrack(args: RenderQueueTrackArgs): ReactElement | null {
  const { queuedMessages, handleEditQueuedMessage, handleSendQueuedNow, editLabel, sendNowLabel } =
    args;
  if (queuedMessages.length === 0) return null;
  return (
    <View style={styles.queueTrack}>
      {queuedMessages.map((item) => (
        <QueuedMessageRow
          key={item.id}
          item={item}
          onEdit={handleEditQueuedMessage}
          onSendNow={handleSendQueuedNow}
          editLabel={editLabel}
          sendNowLabel={sendNowLabel}
        />
      ))}
    </View>
  );
}

type PillComposerAttachment = Exclude<ComposerAttachment, { kind: "quote" }>;

interface RenderComposerAttachmentPillArgs {
  serverId: string;
  attachment: PillComposerAttachment;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  onToggleMentionIdentity: (attachmentId: string) => void;
  labels: RenderAttachmentTrayArgs["labels"];
}

function renderComposerAttachmentPill(args: RenderComposerAttachmentPillArgs): ReactElement {
  const { attachment, index, disabled, onOpen, onRemove, onToggleMentionIdentity, labels } = args;
  if (attachment.kind === "image") {
    return (
      <ImageAttachmentPill
        key={attachment.metadata.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openLabel={labels.openImage}
        removeLabel={labels.removeImage}
      />
    );
  }
  if (attachment.kind === "file") {
    return (
      <FileAttachmentPill
        key={attachment.attachment.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        removeLabel={labels.removeFile}
      />
    );
  }
  if (attachment.kind === "workspace_file") {
    return (
      <WorkspaceFileAttachmentPill
        key={`workspace-file:${getWorkspaceFileAttachmentKey(attachment)}`}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        removeLabel={labels.removeFile}
        icon={filePillIcon}
      />
    );
  }
  if (attachment.kind === "mention_target") {
    return (
      <MentionTargetAttachmentPill
        key={attachment.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        onToggleIdentity={onToggleMentionIdentity}
      />
    );
  }
  if (composerWorkspaceAttachment.is(attachment)) {
    return composerWorkspaceAttachment.renderPill({
      attachment,
      index,
      disabled,
      onOpen,
      onRemove,
    });
  }
  if (attachment.kind === "plugin_resource") {
    return (
      <PluginResourceAttachmentPill
        serverId={args.serverId}
        key={`${attachment.pluginId}:${attachment.sourceId}:${attachment.item.id}`}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openLabel={labels.openGithub}
        removeLabel={labels.removeGithub}
      />
    );
  }
  return (
    <GithubAttachmentPill
      key={`${attachment.item.kind}:${attachment.item.number}`}
      attachment={attachment}
      index={index}
      disabled={disabled}
      onOpen={onOpen}
      onRemove={onRemove}
      openLabel={labels.openGithub}
      removeLabel={labels.removeGithub}
    />
  );
}

function resolveErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return null;
}

type FetchAgentSnapshotResult = Awaited<ReturnType<DaemonClient["fetchAgent"]>>;

const cancellationClientIds = new WeakMap<object, number>();
let nextCancellationClientId = 0;

function resolveCancellationConnectionToken(
  client: object | null,
  connectionEpoch: number | undefined,
): string | null {
  if (!client) return null;
  let clientId = cancellationClientIds.get(client);
  if (clientId === undefined) {
    clientId = ++nextCancellationClientId;
    cancellationClientIds.set(client, clientId);
  }
  return `${clientId}:${connectionEpoch ?? ""}`;
}

function useHostRuntimeConnectionEpoch(serverId: string): number | undefined {
  const store = getHostRuntimeStore();
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(serverId, onStoreChange),
    [serverId, store],
  );
  const getSnapshot = useCallback(
    () => store.getSnapshot(serverId)?.connectionEpoch,
    [serverId, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function readAgentLiveCancellationState(serverId: string, agentId: string): CancellationLiveState {
  const session = useSessionStore.getState().sessions[serverId];
  const presentation = selectAgentTurnPresentation(session, agentId);
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  return {
    isConnected: getHostRuntimeStore().getSnapshot(serverId)?.connectionStatus === "online",
    isActive: presentation.isActive,
    isCancelling: presentation.isCancelling,
    liveness: agent?.turn ?? TURN_LIVENESS_IDLE,
    snapshotUpdatedAt: agent?.updatedAt.getTime(),
  };
}

function logComposerCancellationEvent(event: CancellationDebugEvent): void {
  console.debug("[ComposerCancel]", event);
}

function applyCancellationSnapshotResult(
  serverId: string,
  agentId: string,
  application: CancellationClearApplication<FetchAgentSnapshotResult>,
): void {
  const runtime = getHostRuntimeStore();
  runtime.applyAgentTurnLiveness(serverId, agentId, application.transitions);

  const store = useSessionStore.getState();
  const session = store.sessions[serverId];
  const fetched = application.artifact;
  if (!fetched) {
    if (session?.agentDetails.has(agentId) && !session.agents.has(agentId)) {
      store.setAgentDetails(serverId, (previous) => {
        const existing = previous.get(agentId);
        if (!existing) return previous;
        const nextTurn = application.transitions.reduce(reduceTurnLiveness, existing.turn);
        if (nextTurn === existing.turn) return previous;
        const next = new Map(previous);
        next.set(agentId, { ...existing, turn: nextTurn });
        return next;
      });
    }
    return;
  }

  const existing = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  const normalized = normalizeAgentSnapshot(fetched.agent, serverId);
  const convergedTurn: TurnLiveness = application.nextActiveTurn
    ? { phase: "open", ...application.nextActiveTurn, cancellationRequestId: null }
    : TURN_LIVENESS_IDLE;
  const hydrated: Agent = applyLegacyDaemonWorkspaceOwnership({
    serverId,
    agent: {
      ...normalized,
      turn: convergedTurn,
      projectPlacement: fetched.project ?? existing?.projectPlacement ?? null,
    },
  });

  if (
    session?.agents.has(agentId) ||
    (!hydrated.archivedAt && Boolean(hydrated.projectPlacement))
  ) {
    runtime.acceptAgentSnapshot(serverId, hydrated);
  } else if (session?.agentDetails.has(agentId)) {
    store.setAgentDetails(serverId, (previous) => {
      const next = new Map(previous);
      next.set(hydrated.id, hydrated);
      return next;
    });
  }
}

interface AttemptStartRealtimeVoiceArgs {
  voice: ReturnType<typeof useVoiceOptional>;
  isConnected: boolean;
  hasAgent: boolean;
  serverId: string;
  agentId: string;
  toastErrorRef: { current: (message: string) => void };
}

function attemptStartRealtimeVoice(args: AttemptStartRealtimeVoiceArgs): void {
  const { voice, isConnected, hasAgent, serverId, agentId, toastErrorRef } = args;
  if (!voice || !isConnected || !hasAgent) return;
  if (voice.isVoiceSwitching) return;
  if (voice.isVoiceModeForAgent(serverId, agentId)) return;
  void voice.startVoice(serverId, agentId).catch((error) => {
    console.error("[Composer] Failed to start voice mode", error);
    const message = resolveErrorMessage(error);
    if (message && message.trim().length > 0) {
      toastErrorRef.current(message);
    }
  });
}

function focusMessageInputWithPlatformStrategy(messageInputRef: {
  current: MessageInputRef | null;
}): void {
  if (isNative) {
    messageInputRef.current?.focus();
    return;
  }
  focusWithRetries({
    focus: () => messageInputRef.current?.focus(),
    isFocused: () => {
      const el = messageInputRef.current?.getNativeElement?.() ?? null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      return Boolean(el) && active === el;
    },
  });
}

interface DispatchComposerKeyboardActionArgs {
  action: KeyboardActionDefinition;
  isPaneFocused: boolean;
  messageInputRef: { current: MessageInputRef | null };
  isAgentRunning: boolean;
  isCancellingAgent: boolean;
  isConnected: boolean;
  handleCancelAgent: () => void;
  focusMessageInputForKeyboardAction: () => void;
}

function dispatchComposerKeyboardAction(args: DispatchComposerKeyboardActionArgs): boolean {
  const {
    action,
    isPaneFocused,
    messageInputRef,
    isAgentRunning,
    isCancellingAgent,
    isConnected,
    handleCancelAgent,
    focusMessageInputForKeyboardAction,
  } = args;
  if (!isPaneFocused) return false;

  if (action.id === "agent.interrupt") {
    if (messageInputRef.current?.runKeyboardAction("dictation-cancel")) return true;
    if (!isAgentRunning || isCancellingAgent || !isConnected) return false;
    handleCancelAgent();
    return true;
  }

  if (action.id === "message-input.focus") {
    focusMessageInputForKeyboardAction();
    return true;
  }

  const passthroughAction = resolveMessageInputPassthroughAction(action.id);
  if (!passthroughAction) return false;
  const result = messageInputRef.current?.runKeyboardAction(passthroughAction);
  if (passthroughAction === "send" || passthroughAction === "dictation-confirm") {
    return result ?? false;
  }
  return true;
}

function ComposerKeyboardRegistration({
  messageInputRef,
  isAgentRunning,
  isCancellingAgent,
  isConnected,
  handleCancelAgent,
  focusMessageInputForKeyboardAction,
  isMessageInputFocused,
  handlerId,
}: Omit<DispatchComposerKeyboardActionArgs, "action" | "isPaneFocused"> & {
  isMessageInputFocused: boolean;
  handlerId: string;
}) {
  const { isActiveComposer } = useComposerKeyboardScope();
  const handleKeyboardAction = useCallback(
    (action: KeyboardActionDefinition): boolean =>
      dispatchComposerKeyboardAction({
        action,
        isPaneFocused: isActiveComposer,
        messageInputRef,
        isAgentRunning,
        isCancellingAgent,
        isConnected,
        handleCancelAgent,
        focusMessageInputForKeyboardAction,
      }),
    [
      focusMessageInputForKeyboardAction,
      handleCancelAgent,
      isActiveComposer,
      isAgentRunning,
      isCancellingAgent,
      isConnected,
      messageInputRef,
    ],
  );

  useKeyboardActionHandler({
    handlerId,
    actions: [
      "agent.interrupt",
      "message-input.focus",
      "message-input.send",
      "message-input.dictation-toggle",
      "message-input.dictation-cancel",
      "message-input.dictation-confirm",
      "message-input.voice-toggle",
      "message-input.voice-mute-toggle",
    ],
    enabled: isActiveComposer,
    priority: resolveKeyboardPriority(isMessageInputFocused),
    isActive: () => isActiveComposer,
    handle: handleKeyboardAction,
  });
  return null;
}

function ComposerAutocomplete(props: React.ComponentProps<typeof AutocompletePopover>) {
  const { isActiveComposer } = useComposerKeyboardScope();
  return <AutocompletePopover {...props} visible={isActiveComposer && props.visible} />;
}

function resolveMessageInputPassthroughAction(
  actionId: string,
): MessageInputKeyboardActionKind | null {
  switch (actionId) {
    case "message-input.send":
      return "send";
    case "message-input.dictation-confirm":
      return "dictation-confirm";
    case "message-input.dictation-toggle":
      return "dictation-toggle";
    case "message-input.dictation-cancel":
      return "dictation-cancel";
    case "message-input.voice-toggle":
      return "voice-toggle";
    case "message-input.voice-mute-toggle":
      return "voice-mute-toggle";
    default:
      return null;
  }
}

interface QueuedMessageRowProps {
  item: QueuedMessage;
  onEdit: (id: string) => void;
  onSendNow: (id: string) => void;
  editLabel: string;
  sendNowLabel: string;
}

function QueuedMessageRow({
  item,
  onEdit,
  onSendNow,
  editLabel,
  sendNowLabel,
}: QueuedMessageRowProps) {
  const handleEdit = useCallback(() => {
    onEdit(item.id);
  }, [onEdit, item.id]);
  const handleSendNow = useCallback(() => {
    onSendNow(item.id);
  }, [onSendNow, item.id]);
  const previewText =
    item.text || item.attachments.find((attachment) => attachment.kind === "quote")?.text || "";
  return (
    <View style={styles.queueItem}>
      <Text style={styles.queueText} numberOfLines={2} ellipsizeMode="tail">
        {item.topicReply
          ? `${item.topicReply.target.promptPreview || item.topicReply.target.topicKey}: `
          : ""}
        {previewText}
      </Text>
      <View style={styles.queueActions}>
        {!item.topicReply ? (
          <Pressable
            onPress={handleEdit}
            style={styles.queueActionButton}
            accessibilityLabel={editLabel}
            accessibilityRole="button"
          >
            <ThemedPencil size={ICON_SIZE.sm} uniProps={iconForegroundMapping} />
          </Pressable>
        ) : null}
        <Pressable
          onPress={handleSendNow}
          style={[styles.queueActionButton, styles.queueSendButton]}
          accessibilityLabel={sendNowLabel}
          accessibilityRole="button"
        >
          <ThemedArrowUp size={ICON_SIZE.sm} uniProps={iconAccentForegroundMapping} />
        </Pressable>
      </View>
    </View>
  );
}

interface ImageAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "image" }>;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openLabel: string;
  removeLabel: string;
}

function ImageAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
  openLabel,
  removeLabel,
}: ImageAttachmentPillProps) {
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [onOpen, attachment]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-image-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openLabel}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentThumbnail metadata={attachment.metadata} />
    </AttachmentPill>
  );
}

interface GithubAttachmentPillProps {
  attachment: Extract<
    ComposerAttachment,
    { kind: "forge_change_request" | "forge_issue" | "github_pr" | "github_issue" }
  >;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openLabel: (kind: string, numberLabel: string) => string;
  removeLabel: (kind: string, numberLabel: string) => string;
}

function GithubAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
  openLabel,
  removeLabel,
}: GithubAttachmentPillProps) {
  const item = attachment.item;
  const presentation = getForgePresentation(item.forge ?? "github");
  const isChangeRequest = item.kind === "change_request";
  const kindLabel = isChangeRequest ? presentation.changeRequestAbbrev : "issue";
  const subtitleKind = isChangeRequest ? presentation.changeRequestAbbrev : "Issue";
  const numberPrefix = isChangeRequest ? presentation.numberPrefix : presentation.issueNumberPrefix;
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [onOpen, attachment]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-github-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openLabel(kindLabel, `${numberPrefix}${item.number}`)}
      removeAccessibilityLabel={removeLabel(kindLabel, `${numberPrefix}${item.number}`)}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={isChangeRequest ? githubPrPillIcon : githubIssuePillIcon}
        title={item.title}
        subtitle={`${subtitleKind} ${numberPrefix}${item.number}`}
      />
    </AttachmentPill>
  );
}

interface FileAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "file" }>;
  index: number;
  disabled: boolean;
  onRemove: (index: number) => void;
  removeLabel: string;
}

function FileAttachmentPill({
  attachment,
  index,
  disabled,
  onRemove,
  removeLabel,
}: FileAttachmentPillProps) {
  const { t } = useTranslation();
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  const fileName = attachment.attachment.fileName;
  return (
    <AttachmentPill
      testID="composer-file-attachment-pill"
      onOpen={noopCallback}
      onRemove={handleRemove}
      openAccessibilityLabel={fileName}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={filePillIcon}
        title={fileName}
        subtitle={getFileTypeLabel(fileName) ?? t("message.attachments.file")}
      />
    </AttachmentPill>
  );
}

interface MentionTargetAttachmentPillProps {
  attachment: MentionTargetComposerAttachment;
  index: number;
  disabled: boolean;
  onRemove: (index: number) => void;
  onToggleIdentity: (attachmentId: string) => void;
}

function MentionTargetAttachmentPill({
  attachment,
  index,
  disabled,
  onRemove,
  onToggleIdentity,
}: MentionTargetAttachmentPillProps) {
  const canSwitchIdentity = attachment.identities.length > 1;
  const handleOpen = useCallback(() => {
    if (canSwitchIdentity) {
      onToggleIdentity(attachment.id);
    }
  }, [attachment.id, canSwitchIdentity, onToggleIdentity]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [index, onRemove]);
  const { mention } = attachment;
  const identityLabel = formatMentionIdentity(mention.identity);
  const openAccessibilityLabel = canSwitchIdentity
    ? `Switch identity for @${mention.displayName}${identityLabel ? ` (${identityLabel})` : ""}`
    : `@${mention.displayName}`;

  return (
    <AttachmentPill
      testID="composer-mention-target-attachment-pill"
      removeTestID={`composer-mention-target-remove-${attachment.id}`}
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openAccessibilityLabel}
      removeAccessibilityLabel={`Remove @${mention.displayName}`}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={mention.targetType === "group" ? mentionGroupPillIcon : mentionPersonPillIcon}
        title={`@${mention.displayName}`}
        subtitle={formatMentionTargetSubtitle(mention)}
        trailing={canSwitchIdentity ? mentionIdentitySwitchIcon : undefined}
      />
    </AttachmentPill>
  );
}

interface GithubPickerOptionProps {
  label: string;
  testID: string;
  active: boolean;
  selected: boolean;
  item: ForgeSearchItem;
  onToggle: (item: ForgeSearchItem) => void;
}

function GithubPickerOption({
  label,
  testID,
  active,
  selected,
  item,
  onToggle,
}: GithubPickerOptionProps) {
  const handlePress = useCallback(() => {
    onToggle(item);
  }, [onToggle, item]);
  const leadingSlot = useMemo(
    () =>
      item.kind === "change_request" ? (
        <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
      ) : (
        <ThemedCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
      ),
    [item.kind],
  );
  return (
    <ComboboxItem
      testID={testID}
      label={label}
      selected={selected}
      active={active}
      onPress={handlePress}
      leadingSlot={leadingSlot}
    />
  );
}

interface ComposerProps {
  mainControlRoute?: MainControlRouteScope;
  agentId: string;
  serverId: string;
  workspaceId?: string | null;
  isPaneFocused: boolean;
  onSubmitMessage?: (payload: MessagePayload) => Promise<void>;
  /** Opt in for parent-managed sends that propagate the ID and await acceptance. */
  supportsBurstSubmission?: boolean;
  resolveBurstTopicDelivery?: ResolveBurstTopicDelivery;
  topicDraftKey?: string;
  replyContext?: ComposerReplyContext;
  getSubmitBlockReason?: (text: string) => string | undefined;
  topicBurstDraftKey?: string;
  topicQueue?: {
    draftKey: string;
    target: QueuedTopicReply["target"];
    canWrite?: () => boolean;
    onQueued: (clientMessageId: string) => void;
  };
  onDeliverQueuedTopic?: (
    reply: QueuedTopicReply,
    payload: MessagePayload,
  ) => Promise<void | "recovered">;
  onClientSlashCommand?: (command: ClientSlashCommand) => Promise<void>;
  allowSideChat?: boolean;
  /** When true, the submit button is enabled even without text or images (e.g. external attachment selected). */
  hasExternalContent?: boolean;
  /** When true, the composer can submit even with no text or attachments. */
  allowEmptySubmit?: boolean;
  /** Optional accessibility label for the primary submit button. */
  submitButtonAccessibilityLabel?: string;
  /** Optional testID for the primary submit button. */
  submitButtonTestID?: string;
  submitIcon?: "arrow" | "return";
  /** Externally controlled loading state. When true, disables the submit button. */
  isSubmitLoading?: boolean;
  /** When true, waits for pasted forge links to resolve before enabling submit. */
  waitForForgeAutoAttachOnSubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  /** When true, blurs the input immediately when submitting. */
  blurOnSubmit?: boolean;
  textSource: ComposerTextSource;
  onChangeText: (text: string) => void;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  attachmentScopeKeys?: readonly string[];
  onOpenWorkspaceAttachment?: (attachment: WorkspaceComposerAttachment) => void;
  onChangeAttachments: (updater: AttachmentListUpdater) => void;
  onForgeChangeRequestDetected?: () => void;
  onForgeChangeRequestAutoAttach?: (item: ForgeSearchItem) => void;
  cwd: string;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  /** When true, auto-focuses the text input on web. */
  autoFocus?: boolean;
  /** Changing this value requests focus again while autoFocus remains true. */
  autoFocusKey?: string;
  /** Callback to expose a focus function to parent components (desktop only). */
  onFocusInput?: (focus: () => void) => void;
  /** Draft context for listing commands before an agent exists. Omitted for running agents. */
  commandDraft?: DraftCommandTarget;
  /** Called when a message is about to be sent (any path: keyboard, dictation, queued). */
  onMessageSent?: () => void;
  /** The returned callback belongs to this submission and runs only on success. */
  onMessageSubmitStart?: () => (() => void) | undefined;
  onComposerUserActivity?: () => void;
  onComposerHeightChange?: (height: number) => void;
  onAttentionInputFocus?: () => void;
  onAttentionPromptSend?: () => void;
  /** Controlled agent controls rendered in input area (draft flows). */
  agentControls?: DraftAgentControlsProps;
  /** Extra styles merged onto the message input wrapper (e.g. elevated background). */
  inputWrapperStyle?: import("react-native").ViewStyle;
  /** Optional panel/container layout breakpoint. Defaults to the screen breakpoint. */
  isCompactLayout?: boolean;
  /**
   * What this composer is for. Terminal drops the chat-agent affordances and
   * uses the terminal font; see `@/composer/input-mode`. Callers set the mode
   * and nothing else — never branch on it at the call site.
   */
  inputMode?: ComposerInputMode;
  /** Renders the current text as static text on the same surface, for content there is nothing to type into. */
  readOnly?: boolean;
  /** Replaces the submit icon with this label, still inside the composer's own toolbar row. */
  submitLabel?: string;
  /** Overrides the mode's default placeholder, for text only the caller can build. */
  placeholder?: string;
  /**
   * The host that also lays out the dock and chrome shares this session so its
   * fullscreen state and the composer's agree. Defaults to the tab's session for
   * `inputMode`.
   */
  editingSession?: ComposerEditingSession;
  /** Caller-owned submission error rendered in the composer's shared error slot. */
  error?: string | null;
}

function useHostTopicQueue(
  target: QueuedTopicReply["target"] | undefined,
  onSubmitMessage: ComposerProps["onSubmitMessage"],
  selectedAttachments: readonly ComposerAttachment[],
  source: ComposerTextSource,
) {
  const eligible = useCallback(
    (text: string, attachments: readonly ComposerAttachment[]) =>
      Boolean(onSubmitMessage && usesHostTopicQueue(target, text, attachments)),
    [onSubmitMessage, target],
  );
  const subscribe = useCallback(
    (notify: () => void) =>
      onSubmitMessage && target?.control ? source.subscribe(notify) : () => {},
    [onSubmitMessage, source, target?.control],
  );
  const getSnapshot = useCallback(
    () => eligible(source.getSnapshot(), selectedAttachments),
    [eligible, selectedAttachments, source],
  );
  return { eligible, enabled: useSyncExternalStore(subscribe, getSnapshot, getSnapshot) };
}

const EMPTY_ARRAY: readonly QueuedMessage[] = [];
const NO_ROUTE_SEGMENTS: BurstSegment<ComposerAttachment>[] = [];
const StableMessageInput = memo(MessageInput);

interface ComposerAutocompleteHandle {
  onKeyPress: (event: ComposerKeyPressEvent) => boolean;
}

function ComposerAutocompleteBinding({
  text,
  cursor,
  recall,
  configuration,
  inputRef,
  children,
  anchorStyle,
  show,
  ref,
}: {
  text: ComposerTextSource;
  cursor: StoreApi<number>;
  recall: ComposerRecall;
  configuration: Omit<
    Parameters<typeof useAgentAutocomplete>[0],
    "userInput" | "cursorIndex" | "onAutocompleteApplied"
  >;
  inputRef: React.RefObject<MessageInputRef | null>;
  children: React.ReactNode;
  anchorStyle: React.ComponentProps<typeof View>["style"];
  show: boolean;
  ref: React.Ref<ComposerAutocompleteHandle>;
}) {
  const userInput = useSyncExternalStore(text.subscribe, text.getSnapshot, text.getSnapshot);
  const cursorIndex = useStore(cursor);
  const autocomplete = useAgentAutocomplete({
    ...configuration,
    userInput,
    cursorIndex: Math.min(cursorIndex, userInput.length),
    onAutocompleteApplied: () => inputRef.current?.focus(),
  });
  // A recalled message is sent as is; its leading `/command` must not open the picker.
  const isShown = show && !recall.isShowing(userInput);
  const handleKeyPress = autocomplete.onKeyPress;
  useImperativeHandle(ref, () => ({ onKeyPress: (event) => isShown && handleKeyPress(event) }), [
    isShown,
    handleKeyPress,
  ]);
  const selectOption = autocomplete.onSelectOption;
  const onSelect = useCallback(
    (option: AutocompleteOption) => selectOption(option, inputRef.current?.getInputSnapshot()),
    [selectOption, inputRef],
  );
  return (
    <ComposerAutocomplete
      visible={autocomplete.isVisible && isShown}
      anchorStyle={anchorStyle}
      options={autocomplete.options}
      selectedIndex={autocomplete.selectedIndex}
      onSelect={onSelect}
      status={autocomplete.status}
    >
      {children}
    </ComposerAutocomplete>
  );
}

function ComposerForgeBinding({
  text,
  configuration,
  ref,
  onResolvingChange,
}: {
  text: ComposerTextSource;
  configuration: Omit<Parameters<typeof useComposerForgeAutoAttach>[0], "text">;
  ref: React.Ref<ReturnType<typeof useComposerForgeAutoAttach>>;
  onResolvingChange: (resolving: boolean, text: string) => void;
}) {
  const value = useSyncExternalStore(text.subscribe, text.getSnapshot, text.getSnapshot);
  const binding = useComposerForgeAutoAttach({ ...configuration, text: value });
  useImperativeHandle(ref, () => binding, [binding]);
  useLayoutEffect(
    () => onResolvingChange(binding.isResolving, value),
    [binding.isResolving, onResolvingChange, value],
  );
  return null;
}

interface ComposerCancelButtonProps {
  discGlyphSize: number;
  cancelButtonStyle: (state: PressableStateCallbackType) => object[];
  handleCancelAgent: () => void;
  isConnected: boolean;
  isCancellingAgent: boolean;
  agentInterruptKeys: ReturnType<typeof useShortcutKeys>;
  t: TFunction;
}

function ComposerCancelButton({
  discGlyphSize,
  cancelButtonStyle,
  handleCancelAgent,
  isConnected,
  isCancellingAgent,
  agentInterruptKeys,
  t,
}: ComposerCancelButtonProps) {
  const accessibilityLabel = isCancellingAgent
    ? t("composer.cancel.cancelingAgent")
    : t("composer.cancel.stopAgent");
  const icon = isCancellingAgent ? (
    <LoadingSpinner size="small" color="white" />
  ) : (
    <Square size={discGlyphSize} color="white" fill="white" />
  );
  const shortcutNode = agentInterruptKeys ? <Shortcut chord={agentInterruptKeys} /> : null;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={handleCancelAgent}
        disabled={!isConnected || isCancellingAgent}
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        style={cancelButtonStyle}
      >
        <View style={styles.cancelButtonDisc}>{icon}</View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{t("composer.cancel.interrupt")}</Text>
          {shortcutNode}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

interface ComposerVoiceModeButtonProps {
  glyph: ToolbarGlyph;
  handleToggleRealtimeVoice: () => void;
  isConnected: boolean;
  isVoiceSwitching: boolean;
  realtimeVoiceButtonStyle: (
    state: PressableStateCallbackType & { hovered?: boolean },
  ) => (object | undefined)[];
  voiceToggleKeys: ReturnType<typeof useShortcutKeys>;
  t: TFunction;
}

/** Whether voice mode can take the trailing disc; MessageInput decides when it does. */
function offersVoiceMode(input: {
  isVoiceModeForAgent: boolean;
  hasAgent: boolean;
  isAgentRunning: boolean;
  showVoice: boolean;
}): boolean {
  return input.showVoice && !input.isVoiceModeForAgent && input.hasAgent && !input.isAgentRunning;
}

function ComposerVoiceModeButton({
  glyph,
  handleToggleRealtimeVoice,
  isConnected,
  isVoiceSwitching,
  realtimeVoiceButtonStyle,
  voiceToggleKeys,
  t,
}: ComposerVoiceModeButtonProps) {
  const shortcutNode = voiceToggleKeys ? <Shortcut chord={voiceToggleKeys} /> : null;
  const renderTriggerContent = useCallback(
    ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => {
      const colorMapping =
        toolbarGlyphTone(glyph, Boolean(hovered)) === "foreground"
          ? iconForegroundMapping
          : iconForegroundMutedMapping;
      return (
        <View style={styles.voiceModeDisc}>
          {isVoiceSwitching ? (
            <LoadingSpinner size="small" color="white" />
          ) : (
            <ThemedAudioLines
              size={glyph.size}
              strokeWidth={glyph.strokeWidth}
              uniProps={colorMapping}
            />
          )}
        </View>
      );
    },
    [glyph, isVoiceSwitching],
  );
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={handleToggleRealtimeVoice}
        disabled={!isConnected || isVoiceSwitching}
        accessibilityLabel={t("composer.voice.enableVoiceMode")}
        accessibilityRole="button"
        style={realtimeVoiceButtonStyle}
      >
        {renderTriggerContent}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{t("composer.voice.voiceMode")}</Text>
          {shortcutNode}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

// A plugin modal can refuse to close; the request then tries the cursor anyway and settles.
const OVERLAY_CLOSE_TIMEOUT_MS = 1_000;

function closedWithin(closed: Promise<void>, timeoutMs: number): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([closed, expired]).finally(() => clearTimeout(timeout));
}

/** Only the agent list can cover a screen outside a workspace: the Explorer lives in the workspace. */
function isMobilePanelCoveringHost(target: MobilePanelView, host: PaneHost | null): boolean {
  if (target === "agent-list") return true;
  if (host === null) return false;
  return target !== (host === "explorer" ? "file-explorer" : "agent");
}

export function Composer({ isPaneFocused, ...props }: ComposerProps) {
  // A compact overlay panel (agent list, explorer) covers the pane without taking its
  // focus. The composer gives up input from the moment the user asks for the panel,
  // not when its motion settles, so the exit action and autocomplete never race it.
  // Pane focus stays put, so the keyboard the panel dismisses is a blur in the
  // user's own pane: closing the panel does not bring focus back.
  const isCompact = useIsCompactFormFactor();
  const paneHost = usePaneHost();
  const mobilePanelTarget = usePanelStore((state) => state.mobilePanel.target);
  const coveredByOverlayPanel = isCompact && isMobilePanelCoveringHost(mobilePanelTarget, paneHost);
  // Search from the sidebar uses the center pane as its context.
  const commandCenterPanel = mobilePanelTarget === "agent-list" ? "agent" : mobilePanelTarget;
  const coveredForCommandCenter =
    isCompact && isMobilePanelCoveringHost(commandCenterPanel, paneHost);
  return (
    <ComposerKeyboardScopeProvider
      isPaneFocused={isPaneFocused}
      isActiveComposer={isPaneFocused && !coveredByOverlayPanel}
      isCommandCenterTarget={isPaneFocused && !coveredForCommandCenter}
    >
      <OverlayDismissalScope>
        <RenderProfile id="ComposerContent">
          <ComposerContent {...props} />
        </RenderProfile>
      </OverlayDismissalScope>
    </ComposerKeyboardScopeProvider>
  );
}

type ComposerContentProps = Omit<ComposerProps, "isPaneFocused">;

const ComposerContent = memo(ComposerContentImpl);

function moveWorkspaceAttachmentsToBurst(
  scopeKeys: readonly string[],
  attachments: readonly ComposerAttachment[],
) {
  const keys = new Set(
    attachments
      .filter(composerWorkspaceAttachment.is)
      .filter(isLiveWorkspaceAttachment)
      .map(getAttachmentKey),
  );
  if (!keys.size) return;
  const { attachmentsByScope, setWorkspaceAttachments } = useWorkspaceAttachmentsStore.getState();
  for (const scopeKey of scopeKeys) {
    const current = attachmentsByScope[scopeKey];
    if (!current) continue;
    const remaining = current.filter((item) => !keys.has(getAttachmentKey(item)));
    if (remaining.length !== current.length) {
      setWorkspaceAttachments({ scopeKey, attachments: remaining });
    }
  }
}

// Queue snapshots belong to the receiving draft, not the shared workspace context.
const NO_RECALLED_CONTEXT: readonly WorkspaceComposerAttachment[] = [];
const recalledContext = createStore<ReadonlyMap<string, readonly WorkspaceComposerAttachment[]>>(
  () => new Map(),
);
const recalledWorkspaceSnapshots = new WeakMap<WorkspaceComposerAttachment, (() => void) | null>();

function isLiveWorkspaceAttachment(attachment: ComposerAttachment): boolean {
  return !composerWorkspaceAttachment.is(attachment) || !recalledWorkspaceSnapshots.has(attachment);
}

function removeRecalledWorkspaceAttachments(
  owner: string,
  attachments: readonly ComposerAttachment[],
) {
  const context = recalledContext.getState();
  const current = context.get(owner);
  if (!current) return;
  const remaining = current.filter((attachment) => !attachments.includes(attachment));
  if (remaining.length === current.length) return;
  const next = new Map(context);
  if (remaining.length) next.set(owner, remaining);
  else next.delete(owner);
  recalledContext.setState(next, true);
  for (const attachment of current) {
    if (attachments.includes(attachment)) {
      recalledWorkspaceSnapshots.get(attachment)?.();
      recalledWorkspaceSnapshots.set(attachment, null);
    }
  }
}

function retainRecalledWorkspaceAttachments(
  owner: string,
  attachments: WorkspaceComposerAttachment[],
) {
  if (!attachments.length) return;
  const next = new Map(recalledContext.getState());
  const snapshots = attachments.map((attachment) => {
    const snapshot = { ...attachment };
    const screenshot = attachment.kind === "browser_element" && attachment.attachment.screenshot;
    recalledWorkspaceSnapshots.set(
      snapshot,
      screenshot ? retainAttachmentForGarbageCollection(screenshot.id) : null,
    );
    return snapshot;
  });
  next.set(owner, [...(next.get(owner) ?? NO_RECALLED_CONTEXT), ...snapshots]);
  recalledContext.setState(next, true);
}

interface BurstTailReceiptInput {
  draftKey: string;
  draftOwner: string;
  text: string;
  attachmentScopeKeys: readonly string[];
}

function captureBurstTail({
  draftKey,
  draftOwner,
  text,
  attachmentScopeKeys,
}: BurstTailReceiptInput) {
  const store = useDraftStore.getState();
  // The editor publishes after paint. Pin the submitted text before capturing its revision.
  if (text !== (store.getDraftInput(draftKey)?.text ?? "")) {
    store.editDraftText({ draftKey, text });
  }
  const revision = useDraftStore.getState().drafts[draftKey];
  const replacement = store.textReplacementRequestByDraftKey[draftKey];
  const workspace = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
  const recalled = recalledContext.getState().get(draftOwner);
  return {
    revision,
    accept(clearDraft: ComposerContentProps["clearDraft"], clearAttachments: () => void): void {
      const current = useDraftStore.getState();
      if (current.drafts[draftKey] !== revision) return;
      if (current.textReplacementRequestByDraftKey[draftKey] !== replacement) return;
      if (text.trim()) current.replaceDraftText({ draftKey, text: "" });
      clearDraft("sent");
      const currentWorkspace = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
      if (
        recalledContext.getState().get(draftOwner) === recalled &&
        attachmentScopeKeys.every((scope) => currentWorkspace[scope] === workspace[scope])
      ) {
        clearAttachments();
      }
    },
  };
}

type DraftAwareTextSource = ComposerTextSource & Partial<DraftComposerTextSource>;

interface NormalSubmitDraftReceiptInput {
  shouldClearOnSubmit: boolean;
  latestDraftRef: React.RefObject<{
    draftKey: string;
    textSource: DraftAwareTextSource;
    attachments: UserComposerAttachment[];
  }>;
  deliveredReplacementRef: React.RefObject<{
    draftKey: string;
    request: number;
  }>;
  messageInputRef: React.RefObject<MessageInputRef | null>;
  restoreUserInput: (text: string) => void;
  setSelectedAttachments: ComposerContentProps["onChangeAttachments"];
}

function resolveConcurrentEditableDraft(input: {
  submittedDraftKey: string;
  isStoreBackedDraft: boolean;
  latest: {
    draftKey: string;
    textSource: DraftAwareTextSource;
    attachments: UserComposerAttachment[];
  };
  deliveredReplacement: { draftKey: string; request: number };
  liveDomText: string | undefined;
}): DraftInput {
  const { submittedDraftKey, isStoreBackedDraft, latest, deliveredReplacement, liveDomText } =
    input;
  const store = useDraftStore.getState();
  const latestReplacementRequest = isStoreBackedDraft
    ? (store.textReplacementRequestByDraftKey[submittedDraftKey] ?? 0)
    : 0;
  const deliveredRequest =
    deliveredReplacement.draftKey === submittedDraftKey ? deliveredReplacement.request : 0;
  const hasUndeliveredReplacement =
    isStoreBackedDraft && latestReplacementRequest > deliveredRequest;
  const undeliveredRecoveries = hasUndeliveredReplacement
    ? getPendingRecoveryReplacementsAfter(
        submittedDraftKey,
        deliveredRequest,
        latestReplacementRequest,
      )
    : [];
  const pendingText = latest.textSource.peekPendingText?.() ?? null;
  const currentStoreDraft = isStoreBackedDraft ? store.getDraftInput(submittedDraftKey) : undefined;
  const storeText = currentStoreDraft?.text ?? latest.textSource.getSnapshot();
  // Once the editor has already received the latest replacement revision, staged Web text or the
  // live DOM value IS the complete editable text (including deletions) and must not be merged back
  // with stale store text. Only recovery revisions strictly newer than what reached the editor are
  // merged as undelivered recovery deltas.
  const baseText = hasUndeliveredReplacement
    ? (pendingText ?? storeText)
    : (pendingText ?? liveDomText ?? storeText);
  const currentAttachments = isStoreBackedDraft
    ? (currentStoreDraft?.attachments ?? [])
    : composerWorkspaceAttachment.userAttachmentsOnly(latest.attachments);

  let currentDraft: DraftInput = { text: baseText, attachments: currentAttachments };
  for (const recovery of undeliveredRecoveries) {
    currentDraft = mergeRecoveredDraftInput(currentDraft, recovery);
  }
  return currentDraft;
}

function captureNormalSubmitDraftReceipt({
  shouldClearOnSubmit,
  latestDraftRef,
  deliveredReplacementRef,
  messageInputRef,
  restoreUserInput,
  setSelectedAttachments,
}: NormalSubmitDraftReceiptInput): AgentInputSubmitDraftReceipt<ComposerAttachment> {
  const initial = latestDraftRef.current;
  const submittedDraftKey = initial.draftKey;
  const isStoreBackedDraft = Boolean(initial.textSource.draftKey);

  // Pin staged Web after-paint text before snapshotting so a deferred flush of the pre-submit
  // clear (or pre-submit text in `preserve-and-lock`) never looks like a later user edit, and
  // concurrent background migrations see the cleared draft instead of re-attaching sent text.
  initial.textSource.flushPendingText?.();
  if (
    shouldClearOnSubmit &&
    isStoreBackedDraft &&
    useDraftStore.getState().getDraftInput(submittedDraftKey)?.text
  ) {
    useDraftStore.getState().editDraftText({ draftKey: submittedDraftKey, text: "" });
  }

  const storeSnapshot = useDraftStore.getState();
  const capturedRecord = isStoreBackedDraft ? storeSnapshot.drafts[submittedDraftKey] : undefined;
  const capturedReplacement = isStoreBackedDraft
    ? (storeSnapshot.textReplacementRequestByDraftKey[submittedDraftKey] ?? 0)
    : 0;
  const expectedLiveText = shouldClearOnSubmit
    ? ""
    : (messageInputRef.current?.getInputSnapshot().text ?? initial.textSource.getSnapshot());

  const isUnchanged = (): boolean => {
    const latest = latestDraftRef.current;
    if (latest.draftKey !== submittedDraftKey) return false;
    const pendingText = latest.textSource.peekPendingText?.() ?? null;
    if (pendingText !== null && pendingText !== expectedLiveText) return false;
    const liveInputText = messageInputRef.current?.getInputSnapshot().text;
    if (liveInputText !== undefined && liveInputText !== expectedLiveText) return false;
    if (isStoreBackedDraft) {
      const currentStore = useDraftStore.getState();
      return (
        currentStore.drafts[submittedDraftKey] === capturedRecord &&
        (currentStore.textReplacementRequestByDraftKey[submittedDraftKey] ?? 0) ===
          capturedReplacement
      );
    }
    if (latest.textSource.getSnapshot() !== expectedLiveText) return false;
    return !(shouldClearOnSubmit && latest.attachments.length > 0);
  };

  const restoreFailedDraft = ({
    message,
    attachments,
    unchanged,
  }: {
    message: string;
    attachments: ComposerAttachment[];
    unchanged: boolean;
  }) => {
    const failedUserAttachments = composerWorkspaceAttachment.userAttachmentsOnly(attachments);
    if (unchanged) {
      restoreUserInput(message);
      setSelectedAttachments(failedUserAttachments);
      return;
    }

    const failedDraft: DraftInput = { text: message, attachments: failedUserAttachments };
    const latest = latestDraftRef.current;
    if (latest.draftKey !== submittedDraftKey) {
      if (isStoreBackedDraft) {
        const store = useDraftStore.getState();
        const existingOnSubmitted = store.getDraftInput(submittedDraftKey);
        store.saveDraftInput({
          draftKey: submittedDraftKey,
          draft: mergeRecoveredDraftInput(existingOnSubmitted, failedDraft),
        });
      }
      return;
    }

    const currentDraft = resolveConcurrentEditableDraft({
      submittedDraftKey,
      isStoreBackedDraft,
      latest,
      deliveredReplacement: deliveredReplacementRef.current,
      liveDomText: messageInputRef.current?.getInputSnapshot().text,
    });
    const merged = mergeRecoveredDraftInput(currentDraft, failedDraft);

    latest.textSource.cancelPendingText?.();
    if (isStoreBackedDraft) {
      const store = useDraftStore.getState();
      store.saveDraftInput({ draftKey: submittedDraftKey, draft: merged });
      store.replaceDraftText({ draftKey: submittedDraftKey, text: merged.text });
      restoreUserInput(merged.text);
      return;
    }
    restoreUserInput(merged.text);
    setSelectedAttachments(merged.attachments);
  };

  return { isUnchanged, restoreFailedDraft };
}

interface BeginComposerBurstInput {
  serverId: string;
  agentId: string;
  lockScope: string;
  topicQueueKey: string | undefined;
}

function beginComposerBurst({
  serverId,
  agentId,
  lockScope,
  topicQueueKey,
}: BeginComposerBurstInput) {
  const finishWork = beginComposerWork(serverId, agentId, "submit");
  if (!finishWork) return null;
  const unlockBurst = beginBurstSubmission(lockScope);
  if (!unlockBurst) {
    finishWork();
    return null;
  }
  const unlockTopic = topicQueueKey ? beginTopicComposerDraftSubmit(topicQueueKey) : undefined;
  return () => {
    unlockTopic?.();
    unlockBurst();
    finishWork();
  };
}

const composerAttachmentWork = createStore<ReadonlyMap<string, number>>(() => new Map());

function agentHasPendingPermission(serverId: string, agentId: string) {
  const permissions = useSessionStore.getState().sessions[serverId]?.pendingPermissions;
  if (!permissions) return false;
  for (const permission of permissions.values()) {
    if (permission.agentId === agentId) return true;
  }
  return false;
}

function changeAttachmentWork(draftKey: string, delta: number) {
  composerAttachmentWork.setState((current) => {
    const next = new Map(current);
    const count = (next.get(draftKey) ?? 0) + delta;
    if (count > 0) next.set(draftKey, count);
    else next.delete(draftKey);
    return next;
  }, true);
}

function resolveDeliveryTurn(
  behavior: "steer" | "interrupt",
  session: Parameters<typeof selectAgentTurnPresentation>[0],
  agentId: string,
) {
  return behavior === "steer"
    ? (selectAgentTurnPresentation(session, agentId).turnId ?? undefined)
    : undefined;
}

function assertRouteWritable(delivery: MainControlRouteDelivery | undefined, message: string) {
  if (delivery && !delivery.canWrite()) throw new Error(message);
}

interface RecalledReportBinding {
  /** Frozen originating scope. Null means that the queued reply cannot resolve reports. */
  scope: SubagentReportResolutionScope | null;
  quoteIds: ReadonlySet<string>;
  inlinedBinding?: string;
}

const recalledReportBinding = new Map<string, RecalledReportBinding>();

function hasRecalledReportQuote(
  recalled: RecalledReportBinding | undefined,
  attachments: readonly ComposerAttachment[],
): boolean {
  return Boolean(
    recalled && attachments.some((item) => item.kind === "quote" && recalled.quoteIds.has(item.id)),
  );
}

function clearRecalledReportBinding(owner: string): void {
  recalledReportBinding.delete(owner);
}

function clearChangedInlinedReportBinding(owner: string, text: string): void {
  const recalled = recalledReportBinding.get(owner);
  if (
    recalled?.inlinedBinding &&
    !resolveBoundReplyReportId({ text, boundReportId: recalled.inlinedBinding })
  ) {
    if (recalled.quoteIds.size) {
      recalledReportBinding.set(owner, { scope: recalled.scope, quoteIds: recalled.quoteIds });
    } else {
      clearRecalledReportBinding(owner);
    }
  }
}

function resolveDraftReportReply(
  owner: string,
  tail: BurstInput<ComposerAttachment>,
  parts: readonly BurstInput<ComposerAttachment>[] = [tail],
  payload?: ComposerBurstPayload,
): Pick<MessagePayload, "boundReportId" | "reportResolutionScope"> {
  const recalled = recalledReportBinding.get(owner);
  const inlinedBinding = recalled?.inlinedBinding;
  const usesRecalledBinding =
    inlinedBinding && resolveBoundReplyReportId({ text: tail.text, boundReportId: inlinedBinding });
  const usesRecalledQuote = parts.some((part) =>
    hasRecalledReportQuote(recalled, part.attachments),
  );
  const scope = usesRecalledBinding || usesRecalledQuote ? recalled?.scope : undefined;
  if (payload && payload.count > 1) {
    // A recalled compound message is now a text part. Its original quote data is unavailable
    // when merging it again, so don't choose a report based only on the other parts.
    if (usesRecalledBinding) return { reportResolutionScope: null };
    return {
      boundReportId: createInlinedReportReplyBinding(payload.text, parts),
      reportResolutionScope: scope,
    };
  }
  return {
    boundReportId: usesRecalledBinding ? inlinedBinding : undefined,
    reportResolutionScope: scope,
  };
}

function resolveComposerReportResolutionScope(
  serverId: string,
  workspaceId: string | null | undefined,
  mainAgentId: string,
): SubagentReportResolutionScope | undefined {
  return normalizeSubagentReportResolutionScope(
    workspaceId ? { serverId, workspaceId, mainAgentId } : undefined,
  );
}

function resolveEffectiveSubmittedReportScope(input: {
  serverId: string;
  workspaceId: string | null | undefined;
  mainAgentId: string;
  explicitScope?: SubagentReportResolutionScope | null;
}): SubagentReportResolutionScope | undefined {
  if (input.explicitScope !== undefined) {
    return normalizeSubagentReportResolutionScope(input.explicitScope);
  }
  return resolveComposerReportResolutionScope(input.serverId, input.workspaceId, input.mainAgentId);
}

function buildComposerOverridePayload(input: {
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
  clientMessageId?: string;
  burstTopic?: MessagePayload["burstTopic"];
  boundReportId?: string;
  reportResolutionScope?: SubagentReportResolutionScope | null;
}): MessagePayload {
  return {
    text: input.text,
    attachments: input.attachments,
    cwd: input.cwd,
    ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
    ...(input.burstTopic ? { burstTopic: input.burstTopic } : {}),
    ...(input.boundReportId ? { boundReportId: input.boundReportId } : {}),
    ...(input.reportResolutionScope !== undefined
      ? { reportResolutionScope: input.reportResolutionScope }
      : {}),
  };
}

function getComposerDeliveryBehavior(
  delivery: MainControlRouteDelivery | undefined,
  cached: AppSettings | undefined,
  sendBehavior: AppSettings["sendBehavior"],
) {
  const behavior = delivery ? normalizeAppSettings(cached).sendBehavior : sendBehavior;
  return behavior === "steer" || (delivery && behavior === "queue") ? "steer" : "interrupt";
}

type ComposerBurstPayload = ReturnType<typeof buildComposerBurstPayload<ComposerAttachment>>;

// oxlint-disable-next-line complexity
function ComposerContentImpl({
  agentId,
  serverId,
  workspaceId,
  onSubmitMessage,
  mainControlRoute,
  supportsBurstSubmission = false,
  resolveBurstTopicDelivery,
  topicDraftKey,
  replyContext,
  getSubmitBlockReason,
  topicBurstDraftKey = topicDraftKey,
  topicQueue,
  onDeliverQueuedTopic,
  onClientSlashCommand,
  allowSideChat = false,
  hasExternalContent = false,
  allowEmptySubmit = false,
  submitButtonAccessibilityLabel,
  submitButtonTestID,
  submitIcon = "arrow",
  isSubmitLoading = false,
  waitForForgeAutoAttachOnSubmit = false,
  submitBehavior = "clear",
  blurOnSubmit = false,
  textSource,
  onChangeText,
  textReplacement,
  attachments,
  attachmentScopeKeys = EMPTY_ATTACHMENT_SCOPE_KEYS,
  onOpenWorkspaceAttachment,
  onChangeAttachments,
  onForgeChangeRequestDetected,
  onForgeChangeRequestAutoAttach,
  cwd,
  clearDraft,
  autoFocus = false,
  autoFocusKey,
  onFocusInput,
  commandDraft,
  onMessageSent,
  onMessageSubmitStart,
  onComposerUserActivity,
  onComposerHeightChange,
  onAttentionInputFocus,
  onAttentionPromptSend,
  agentControls,
  inputWrapperStyle,
  isCompactLayout: isCompactLayoutOverride,
  inputMode = "chat",
  editingSession: providedEditingSession,
  error: externalError,
  readOnly = false,
  submitLabel,
  placeholder,
}: ComposerContentProps) {
  const mode = resolveComposerInputMode(inputMode);
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const hostConnectionEpoch = useHostRuntimeConnectionEpoch(serverId);
  const agentDirectoryStatus = useHostRuntimeAgentDirectoryStatus(serverId);
  const toast = useToast();
  const toastErrorRef = useRef(toast.error);
  toastErrorRef.current = toast.error;
  const voice = useVoiceOptional();
  const voiceToggleKeys = useShortcutKeys("voice-toggle");
  const agentInterruptKeys = useShortcutKeys("agent-interrupt");
  const isDictationReady = useIsDictationReady({
    serverId,
    isConnected,
    agentDirectoryStatus,
  });

  const { settings: appSettings, updateSettings } = useAppSettings();
  const burstAvailable =
    inputMode === "chat" &&
    !readOnly &&
    !allowEmptySubmit &&
    !hasExternalContent &&
    !topicQueue?.target.decisionContext &&
    (supportsBurstSubmission || (!onSubmitMessage && !topicDraftKey));
  let burstScope = agentBurstScope(serverId, agentId);
  if (!burstAvailable) {
    burstScope = JSON.stringify(["unavailable-agent-composer", serverId, agentId]);
  } else if (topicBurstDraftKey) {
    burstScope = JSON.stringify(["compact-topic-composer", topicBurstDraftKey]);
  }
  const {
    segments: burstSegments,
    groupId: burstGroupId,
    destination: burstDestination,
    boxes: burstBoxes,
    selectDestination: selectBurstDestination,
    canUndo: canUndoBurst,
    stage: stageBurst,
    edit: editBurst,
    remove: removeBurst,
    clear: clearBurst,
    undo: undoBurst,
    resetIfCurrent: resetBurstIfCurrent,
  } = useBurstDraft<ComposerAttachment>(burstScope);
  const burstDraftKey = topicDraftKey ?? buildDraftStoreKey({ serverId, agentId });
  const draftAwareTextSource = textSource as DraftAwareTextSource;
  const activeDraftKey = draftAwareTextSource.draftKey ?? burstDraftKey;
  const latestComposerDraftRef = useRef({
    draftKey: activeDraftKey,
    textSource: draftAwareTextSource,
    attachments,
  });
  latestComposerDraftRef.current = {
    draftKey: activeDraftKey,
    textSource: draftAwareTextSource,
    attachments,
  };
  const deliveredReplacementRef = useRef({
    draftKey: activeDraftKey,
    request: draftAwareTextSource.getShownReplacementRequest?.() ?? 0,
  });
  useEffect(() => {
    deliveredReplacementRef.current = {
      draftKey: activeDraftKey,
      request: draftAwareTextSource.getShownReplacementRequest?.() ?? 0,
    };
  }, [activeDraftKey, draftAwareTextSource, textReplacement.key]);
  const draftOwner = JSON.stringify([workspaceId, burstDraftKey, topicBurstDraftKey]);
  const burstLockScope = JSON.stringify(["composer-draft", topicBurstDraftKey ?? burstDraftKey]);
  const burstLocked = useBurstSubmissionLocks((locks) => locks.has(burstLockScope));
  const burstError = useBurstSubmissionErrors((errors) => errors.get(burstScope));
  const burstEnabled = burstAvailable && appSettings.burstDraftEnabled;
  const usesBurstSend = burstEnabled;
  const hasAttachmentWork = useStore(composerAttachmentWork, (work) => work.has(burstDraftKey));
  const hasPendingAttachmentWork = useCallback(
    () => composerAttachmentWork.getState().has(burstDraftKey),
    [burstDraftKey],
  );
  const beginAttachmentWork = useCallback(() => {
    if (
      useBurstSubmissionLocks.getState().has(burstLockScope) ||
      (topicQueue && isTopicComposerDraftSubmitting(topicQueue.draftKey))
    )
      return null;
    const finish = beginComposerWork(serverId, agentId, "attachment");
    if (!finish) return null;
    changeAttachmentWork(burstDraftKey, 1);
    return () => {
      changeAttachmentWork(burstDraftKey, -1);
      finish();
    };
  }, [agentId, burstDraftKey, burstLockScope, serverId, topicQueue]);

  const agentState = useSessionStore(useShallow(buildAgentStateSelector(serverId, agentId)));

  const queuedMessagesRaw = useSessionStore((state) =>
    state.sessions[serverId]?.queuedMessages?.get(agentId),
  );
  const queuedMessages = queuedMessagesRaw ?? EMPTY_ARRAY;

  const setQueuedMessages = useSessionStore((state) => state.setQueuedMessages);

  const isCompactFormFactor = useIsCompactFormFactor();
  const isCompactLayout = resolveCompactLayout(isCompactLayoutOverride, isCompactFormFactor);
  const controlSizing = controlSizingForLayout(isCompactFormFactor);
  const toolbarGlyph = toolbarGlyphsFor(controlSizing).icon;
  const discGlyphSize = TOOLBAR_DISC_GLYPH_SIZES[controlSizing];
  const isDesktopWebBreakpoint = resolveIsDesktopWebBreakpoint(isCompactFormFactor);
  const { finePointer: hasFinePointer } = usePointerCapabilities();
  const isDesktopLayout = resolveIsDesktopWebBreakpoint(isCompactLayout);
  const messagePlaceholder = resolveMessagePlaceholder(inputMode, isDesktopLayout, t, placeholder);
  const handoffInputLocked = useHandoffInputLocked(serverId, agentId);
  const isHandoffLocked = useCallback(
    () => isHandoffInputLocked(serverId, agentId),
    [serverId, agentId],
  );
  const routePreviewRef = useRef<ReturnType<typeof useMainControlRoutePreview> | null>(null);
  const replacingSubmittedText = useRef(false);
  const lastMentionSyncTextRef = useRef(textSource.getSnapshot());
  const lastSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const setUserInput = useCallback<ComposerContentProps["onChangeText"]>(
    (text) => {
      if (!isHandoffLocked() && !useBurstSubmissionLocks.getState().has(burstLockScope)) {
        const prevText = lastMentionSyncTextRef.current;
        const prevSelection = lastSelectionRef.current ?? undefined;
        lastMentionSyncTextRef.current = text;
        const liveSnapshot = messageInputRef.current?.getInputSnapshot();
        if (liveSnapshot && liveSnapshot.text === text) {
          lastSelectionRef.current = liveSnapshot.selection;
        } else {
          lastSelectionRef.current = null;
        }
        if (!replacingSubmittedText.current) {
          clearChangedInlinedReportBinding(draftOwner, text);
          if (attachments.some((attachment) => attachment.kind === "mention_target")) {
            const cursorIndex =
              isWeb &&
              liveSnapshot &&
              liveSnapshot.text === text &&
              liveSnapshot.selection.start === liveSnapshot.selection.end
                ? liveSnapshot.selection.start
                : undefined;
            onChangeAttachments((prev) =>
              syncMentionAttachmentsWithTextEdit({
                prevText,
                nextText: text,
                attachments: prev,
                cursorIndex,
                prevSelection,
              }),
            );
          }
        }
        if (burstEnabled && !text.trim() && attachments.length === 0) {
          forgetBurstTail(burstDraftKey);
        }
        routePreviewRef.current?.dismiss();
        onChangeText(text);
      }
    },
    [
      attachments,
      burstDraftKey,
      burstEnabled,
      burstLockScope,
      draftOwner,
      isHandoffLocked,
      onChangeAttachments,
      onChangeText,
    ],
  );
  const workspaceAttachmentsForScopes = useWorkspaceAttachmentsForScopes(attachmentScopeKeys);
  const recalledWorkspaceAttachments = useStore(
    recalledContext,
    (context) => context.get(draftOwner) ?? NO_RECALLED_CONTEXT,
  );
  const workspaceAttachments = useMemo(() => {
    if (!burstEnabled) return [...workspaceAttachmentsForScopes, ...recalledWorkspaceAttachments];
    const stagedKeys = new Set(
      [...burstBoxes.values()].flatMap(({ segments }) =>
        segments.flatMap(({ attachments: stagedAttachments }) =>
          stagedAttachments
            .filter(composerWorkspaceAttachment.is)
            .filter(isLiveWorkspaceAttachment)
            .map(getAttachmentKey),
        ),
      ),
    );
    const live = stagedKeys.size
      ? workspaceAttachmentsForScopes.filter(
          (attachment) => !stagedKeys.has(getAttachmentKey(attachment)),
        )
      : workspaceAttachmentsForScopes;
    return [...live, ...recalledWorkspaceAttachments];
  }, [burstBoxes, burstEnabled, recalledWorkspaceAttachments, workspaceAttachmentsForScopes]);
  const {
    selectedAttachments,
    buildOutgoingAttachments,
    removeAttachment,
    openAttachment,
    beginSubmit,
    clearSentAttachments: clearSentLiveAttachments,
    resetSuppression,
  } = composerWorkspaceAttachment.useBinding({
    normalAttachments: attachments,
    workspaceAttachments,
    onOpenWorkspaceAttachment,
  });
  const clearSentAttachments = useCallback(
    (sent: readonly ComposerAttachment[]) => {
      clearRecalledReportBinding(draftOwner);
      removeRecalledWorkspaceAttachments(draftOwner, sent);
      clearSentLiveAttachments(sent.filter(isLiveWorkspaceAttachment));
    },
    [clearSentLiveAttachments, draftOwner],
  );
  const setSelectedAttachments = useCallback<ComposerContentProps["onChangeAttachments"]>(
    (updater) => {
      if (!isHandoffLocked() && !useBurstSubmissionLocks.getState().has(burstLockScope)) {
        onChangeAttachments(updater);
      }
    },
    [burstLockScope, isHandoffLocked, onChangeAttachments],
  );
  const checkoutStatusQuery = useCheckoutStatusQuery({ serverId, cwd });
  const supportsForgeSearch = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.forgeSearch === true,
  );
  const forgeAutoAttachRef = useRef<ReturnType<typeof useComposerForgeAutoAttach>>(null);
  const [isForgeResolving, setIsForgeResolving] = useState(false);
  const forgeDraftText = useRef(textSource.getSnapshot());
  const handleForgeResolvingChange = useCallback((resolving: boolean, text: string) => {
    forgeDraftText.current = text;
    setIsForgeResolving(resolving);
  }, []);
  const forgeConfiguration = useMemo(
    () => ({
      remoteUrl: resolveCheckoutRemoteUrl(checkoutStatusQuery.status),
      attachments,
      client,
      isConnected,
      serverId,
      cwd,
      supportsForgeSearch,
      setAttachments: setSelectedAttachments,
      onChangeRequestDetected: onForgeChangeRequestDetected,
      onChangeRequestAdded: onForgeChangeRequestAutoAttach,
    }),
    [
      checkoutStatusQuery.status,
      attachments,
      client,
      isConnected,
      serverId,
      cwd,
      supportsForgeSearch,
      setSelectedAttachments,
      onForgeChangeRequestDetected,
      onForgeChangeRequestAutoAttach,
    ],
  );
  const cursor = useMemo(() => createStore<number>(() => 0), []);
  const cursorPublication = useMemo(
    () => new AfterPaintPublication<number>((position) => cursor.setState(position)),
    [cursor],
  );
  useEffect(() => () => cursorPublication.cancel(), [cursorPublication]);
  const autocompleteRef = useRef<ComposerAutocompleteHandle>(null);
  const recall = useMemo(() => new ComposerRecall(), []);
  const [isProcessing, setIsProcessing] = useState(false);
  const [uploadingFiles, setUploadingFiles] = useState<PendingFileAttachment[]>([]);
  const pendingFiles = useMemo(
    () => uploadingFiles.filter((entry) => entry.owner === draftOwner),
    [draftOwner, uploadingFiles],
  );
  const nextPendingFileId = useRef(0);
  const isUploadingFile = pendingFiles.length > 0;
  const [pendingNativeImagePastes, setPendingNativeImagePastes] = useState(0);
  const editingSession = useComposerEditingSession(inputMode, providedEditingSession);
  const isFullscreen = useComposerFullscreen(editingSession);
  const [sendError, setSendError] = useState<string | { message: string; queuedId: string } | null>(
    null,
  );
  const quoteCommandProvider =
    agentControls?.selectedProvider ??
    (commandDraft?.status === "ready" ? commandDraft.config.provider : agentState.provider);
  const quoteCommandProviderMayBeAlias =
    !!quoteCommandProvider && !BUILTIN_PROVIDER_IDS.includes(quoteCommandProvider);
  const {
    entries: quoteProviderEntries,
    supportsSnapshot,
    error: quoteProviderError,
  } = useProvidersSnapshot(serverId, { cwd, enabled: quoteCommandProviderMayBeAlias });
  const quoteProviderBase = quoteProviderEntries?.find(
    (entry) => entry.provider === quoteCommandProvider,
  )?.derivedFromProviderId;
  const quoteProviderLookupPending =
    quoteCommandProviderMayBeAlias && supportsSnapshot && quoteProviderEntries === undefined;
  const rejectQuotedSlashCommand = useCallback(
    (text: string, outgoingAttachments: ComposerAttachment[]) => {
      if (!hasSlashCommandWithQuotes(text, outgoingAttachments)) return false;
      if (quoteProviderLookupPending) {
        setSendError(quoteProviderError ?? t("composer.errors.alreadyLoading"));
        return true;
      }
      if (!providerRequiresUnquotedSlashCommand(quoteProviderBase ?? quoteCommandProvider))
        return false;
      setSendError(t("composer.errors.removeQuotesForSlashCommand"));
      return true;
    },
    [quoteCommandProvider, quoteProviderBase, quoteProviderError, quoteProviderLookupPending, t],
  );
  const [isMessageInputFocused, setIsMessageInputFocused] = useState(false);
  const [isGithubPickerOpen, setIsGithubPickerOpen] = useState(false);
  const [githubSearchQuery, setGithubSearchQuery] = useState("");
  const [lightboxMetadata, setLightboxMetadata] = useState<AttachmentMetadata | null>(null);
  const attachButtonRef = useRef<View | null>(null);
  const messageInputRef = useRef<MessageInputRef>(null);
  const pluginAttachments = usePluginAttachmentPicker({
    serverId,
    client,
    connected: isConnected,
    attachments,
    onChangeAttachments: setSelectedAttachments,
    anchorRef: attachButtonRef,
  });
  const pluginClientSlashCommands = usePluginClientSlashCommands({
    serverId,
    workspaceId,
    agentId,
  });
  const sideChatCommandQuery = useAutocompleteCommands({
    serverId,
    agentId,
    enabled: allowSideChat,
  });
  const resolveSubmittedClientCommand = useCallback(
    (text: string, hasAttachments: boolean) => {
      const raw = textSource.getSnapshot();
      return resolveClientSlashCommand({
        text: raw.trim() === text ? raw : text,
        hasAttachments,
        allowSideChat,
        providerCommands: sideChatCommandQuery.commands,
        pluginCommands: pluginClientSlashCommands,
      });
    },
    [allowSideChat, pluginClientSlashCommands, sideChatCommandQuery.commands, textSource],
  );
  const isComposerLocked =
    handoffInputLocked || burstLocked || resolveIsComposerLocked(submitBehavior, isSubmitLoading);
  const keyboardHandlerIdRef = useRef(
    `message-input:${serverId}:${agentId}:${Math.random().toString(36).slice(2)}`,
  );

  const replaceUserInput = useCallback(
    (text: string, selection?: { start: number; end: number }) => {
      if (isHandoffLocked()) return;
      if (messageInputRef.current) {
        messageInputRef.current.replaceText(text, selection);
        return;
      }
      if (!replacingSubmittedText.current) clearChangedInlinedReportBinding(draftOwner, text);
      onChangeText(text);
    },
    [draftOwner, isHandoffLocked, onChangeText],
  );

  const insertUserInput = useCallback(
    (text: string) => {
      assertComposerInputUnlocked(serverId, agentId);
      const input = messageInputRef.current;
      if (!input) {
        onChangeText(textSource.getSnapshot() + text);
        return;
      }
      const inserted = insertAtSelection(input.getInputSnapshot(), text);
      input.replaceText(inserted.text, inserted.selection);
    },
    [agentId, onChangeText, serverId, textSource],
  );
  const isInputLive = useIsInputLive(messageInputRef);
  const isPanelActive = useRetainedPanelActive();
  const { isActiveComposer } = useComposerKeyboardScope();
  const inputRevealed = isPanelActive && isActiveComposer;
  const isActiveComposerRef = useRef(isActiveComposer);
  isActiveComposerRef.current = isActiveComposer;
  const isInputRevealed = useCallback(
    () => isInputLive() && isActiveComposerRef.current,
    [isInputLive],
  );
  const dismissOverlays = useDismissOverlays();
  const latestFocusRef = useRef<Promise<void> | null>(null);
  const takeInputFocus = useCallback(
    (options?: ComposerFocusOptions) => {
      const isFocused = () => messageInputRef.current?.isFocused() ?? false;
      const place = () => {
        messageInputRef.current?.focus();
        if (options?.selection) messageInputRef.current?.setSelection(options.selection);
      };
      // The sheets, menus and modals this composer opened would otherwise cover the cursor, or take
      // focus back as they close.
      const request: Promise<void> = closedWithin(dismissOverlays(), OVERLAY_CLOSE_TIMEOUT_MS).then(
        () => {
          // A newer request decides where the cursor goes, and this one ends with it.
          const latest = latestFocusRef.current;
          if (latest && latest !== request) return latest;
          if (isNative) {
            place();
            // A native input refuses focus without saying so, such as while dictation holds it.
            if (!isFocused()) throw new Error("The composer input could not take focus.");
            return;
          }
          return new Promise<void>((resolve, reject) => {
            focusWithRetries({
              focus: place,
              isFocused,
              onSuccess: resolve,
              onTimeout: () => reject(new Error("The composer input could not take focus.")),
            });
          });
        },
      );
      latestFocusRef.current = request;
      return request;
    },
    [dismissOverlays],
  );
  const isComposerLockedRef = useRef(isComposerLocked);
  isComposerLockedRef.current = isComposerLocked;
  const composerInput = useMemo<ComposerInput>(
    () => ({
      locked: isComposerLocked,
      isLocked: () =>
        isHandoffLocked() ||
        isComposerLockedRef.current ||
        isProcessing ||
        isUploadingFile ||
        pendingNativeImagePastes > 0,
      isLive: isInputLive,
      revealed: inputRevealed,
      isRevealed: isInputRevealed,
      isFocused: () => messageInputRef.current?.isFocused() ?? false,
      focus: takeInputFocus,
      textSource,
      setText: replaceUserInput,
      insertText: insertUserInput,
      attachments,
      changeAttachments: setSelectedAttachments,
    }),
    [
      attachments,
      inputRevealed,
      insertUserInput,
      isComposerLocked,
      isHandoffLocked,
      isProcessing,
      isUploadingFile,
      pendingNativeImagePastes,
      isInputLive,
      isInputRevealed,
      replaceUserInput,
      setSelectedAttachments,
      takeInputFocus,
      textSource,
    ],
  );

  const runClientSlashCommand = useCallback(
    (command: ClientSlashCommand): boolean => {
      if (command.execution !== "immediate" || !onClientSlashCommand) {
        return false;
      }
      if (command.kind === "side-chat") {
        if (!allowSideChat) return false;
        if (sideChatCommandQuery.isLoading || sideChatCommandQuery.isError) {
          setSendError(sideChatCommandQuery.error?.message ?? t("composer.errors.alreadyLoading"));
          return true;
        }
      }
      const finish = beginComposerWork(serverId, agentId, "submit");
      if (!finish) return true;

      if (blurOnSubmit) {
        messageInputRef.current?.blur();
      }
      const clearCommandDraft = () => {
        clearRecalledReportBinding(draftOwner);
        clearDraft("sent");
        replaceUserInput("");
        setSelectedAttachments([]);
        resetSuppression();
      };
      const isSideChat = command.kind === "side-chat";
      if (!isSideChat) clearCommandDraft();
      setSendError(null);
      setIsProcessing(true);
      const execute = async () => {
        try {
          await onClientSlashCommand(command);
          if (isSideChat) clearCommandDraft();
        } catch (error) {
          console.error("[Composer] Failed to run client slash command:", error);
          setSendError(error instanceof Error ? error.message : String(error));
        } finally {
          finish();
          setIsProcessing(false);
        }
      };
      void execute();
      return true;
    },
    [
      allowSideChat,
      blurOnSubmit,
      clearDraft,
      draftOwner,
      agentId,
      serverId,
      onClientSlashCommand,
      resetSuppression,
      setSelectedAttachments,
      replaceUserInput,
      sideChatCommandQuery.error,
      sideChatCommandQuery.isError,
      sideChatCommandQuery.isLoading,
      t,
    ],
  );

  const runPluginClientSlashCommand = useCallback(
    (resolved: { command: (typeof pluginClientSlashCommands)[number]; args: string }): boolean => {
      if (blurOnSubmit) messageInputRef.current?.blur();
      clearRecalledReportBinding(draftOwner);
      clearDraft("sent");
      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      setSendError(null);
      executePluginClientSlashCommand({
        command: resolved.command,
        args: resolved.args,
        onError(error) {
          console.error("[Composer] Failed to run plugin client slash command:", error);
          toastErrorRef.current(error instanceof Error ? error.message : String(error));
        },
      });
      return true;
    },
    [
      blurOnSubmit,
      clearDraft,
      draftOwner,
      replaceUserInput,
      resetSuppression,
      setSelectedAttachments,
    ],
  );

  const { pickImages } = useImageAttachmentPicker();
  const { pickFiles } = useFilePicker();
  const addImages = useCallback(
    (images: ImageAttachment[]) => {
      setSelectedAttachments((prev) => [
        ...prev,
        ...images.map((metadata) => ({ kind: "image" as const, metadata })),
      ]);
    },
    [setSelectedAttachments],
  );

  const addFiles = useCallback(
    (files: UserComposerAttachment[]) => {
      setSelectedAttachments((prev) => [...prev, ...files]);
    },
    [setSelectedAttachments],
  );

  const focusInput = useCallback(() => {
    if (isNative) return;
    focusWithRetries({
      focus: () => messageInputRef.current?.focus(),
      isFocused: () => {
        const el = messageInputRef.current?.getNativeElement?.() ?? null;
        return el != null && document.activeElement === el;
      },
    });
  }, []);

  const handleWorkspaceFileDropped = useCallback(
    (payload: WorkspaceFileDragPayload) => {
      if (!workspaceId) {
        return;
      }
      const attachment = resolveWorkspaceFileDrop({ payload, serverId, workspaceId });
      if (!attachment) {
        return;
      }
      setSelectedAttachments((current) => appendWorkspaceFileAttachment(current, attachment));
      focusInput();
    },
    [focusInput, serverId, setSelectedAttachments, workspaceId],
  );

  useEffect(() => {
    onFocusInput?.(focusInput);
  }, [focusInput, onFocusInput]);

  const queryClient = useQueryClient();
  const submitMessage = useCallback(
    async (
      text: string,
      submitAttachments: ComposerAttachment[],
      useOverride = true,
      clientMessageId?: string,
      burstTopic?: MessagePayload["burstTopic"],
      delivery?: MainControlRouteDelivery,
      boundReportId?: string,
      reportResolutionScope?: SubagentReportResolutionScope | null,
      onReportReplyDispatched?: (intent: PendingReportReplyIntent) => void,
    ) => {
      const onSubmitted = onMessageSubmitStart?.();
      if (!clientMessageId) onMessageSent?.();
      if (useOverride && onSubmitMessage) {
        await onSubmitMessage(
          buildComposerOverridePayload({
            text,
            attachments: submitAttachments,
            cwd,
            clientMessageId,
            burstTopic,
            boundReportId,
            reportResolutionScope,
          }),
        );
      } else {
        if (!client) {
          throw new Error(t("workspace.terminal.hostDisconnected"));
        }
        const session = useSessionStore.getState().sessions[serverId];
        const recipientAgentId = delivery?.target.id ?? agentId;
        const routeChanged = t("topicWorkbench.control.targetChanged");
        assertRouteWritable(delivery, routeChanged);
        const activeTurnBehavior = getComposerDeliveryBehavior(
          delivery,
          queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY),
          appSettings.sendBehavior,
        );
        const providerSnapshot = supportsSnapshot ? { client, serverId, cwd } : undefined;
        await dispatchComposerAgentMessage({
          client,
          agentId: recipientAgentId,
          provider: session?.agents.get(recipientAgentId)?.provider,
          providerSnapshot,
          text,
          attachments: submitAttachments,
          boundReportId,
          reportResolutionScope: resolveEffectiveSubmittedReportScope({
            serverId,
            workspaceId,
            mainAgentId: agentId,
            explicitScope: reportResolutionScope,
          }),
          attachmentSubmitFormat: resolveComposerAttachmentSubmitFormat({
            supportsForgeAttachments: supportsForgeSearch,
          }),
          encodeImages: clientMessageId
            ? async (images) => {
                const encoded = await encodeImages(images, t("composer.errors.failedToSend"));
                assertRouteWritable(delivery, routeChanged);
                return encoded;
              }
            : encodeImages,
          submission: createMessageSubmissionWriter(serverId),
          clientMessageId,
          onReportReplyDispatched,
          activeTurnBehavior,
          activeTurnId: resolveDeliveryTurn(activeTurnBehavior, session, recipientAgentId),
        });
        if (!delivery) onAttentionPromptSend?.();
      }
      onSubmitted?.();
      if (clientMessageId) onMessageSent?.();
    },
    [
      agentId,
      appSettings,
      client,
      cwd,
      onAttentionPromptSend,
      onMessageSent,
      onMessageSubmitStart,
      onSubmitMessage,
      queryClient,
      serverId,
      supportsForgeSearch,
      supportsSnapshot,
      t,
      workspaceId,
    ],
  );

  const isAppVisible = useAppVisible();
  const hasActiveTurn = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isActive,
  );
  const isCancellingAgent = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isCancelling,
  );
  const pendingCancellationRequestId = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const turn = session?.agents.get(agentId)?.turn ?? session?.agentDetails.get(agentId)?.turn;
    return turn?.cancellationRequestId ?? null;
  });
  const activeTurnId = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).turnId,
  );
  const activeTurnStartedAt = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).startedAt,
  );
  const isAgentRunning = hasActiveTurn;
  // Queueing behind a permission prompt would strand the message: the turn is
  // parked until the request is answered.
  const hasPendingPermission = useSessionStore((state) => {
    const pendingPermissions = state.sessions[serverId]?.pendingPermissions;
    if (!pendingPermissions) return false;
    for (const permission of pendingPermissions.values()) {
      if (permission.agentId === agentId) return true;
    }
    return false;
  });
  const allowsDraftTools = mode.showAttachments && !readOnly && !topicQueue?.target.decisionContext;
  const {
    text: stashedText,
    write: writeStash,
    restore: restoreStash,
  } = useBurstTextStash(draftOwner, allowsDraftTools && inputRevealed);
  const recoveredPaste = useRecoveredTextPaste(draftOwner);
  const draftVisit = useMemo(
    () => ({
      current: false,
      owner: draftOwner,
      source: textSource,
      canEdit: inputRevealed && !hasPendingPermission && !readOnly,
    }),
    [draftOwner, textSource, inputRevealed, hasPendingPermission, readOnly],
  );
  useLayoutEffect(() => {
    draftVisit.current = draftVisit.canEdit;
    return () => {
      draftVisit.current = false;
    };
  }, [draftVisit]);
  const canMutateDraft = useCallback(
    () =>
      draftVisit.current &&
      isInputRevealed() &&
      !agentHasPendingPermission(serverId, agentId) &&
      !isComposerLockedRef.current &&
      !isHandoffLocked() &&
      !useBurstSubmissionLocks.getState().has(burstLockScope) &&
      topicQueue?.canWrite?.() !== false,
    [agentId, burstLockScope, draftVisit, isHandoffLocked, isInputRevealed, serverId, topicQueue],
  );
  const activeSendBehavior = resolveActiveSendBehavior(
    appSettings.sendBehavior,
    hasPendingPermission,
  );
  const hasAgent = agentState.status !== null;

  const { eligible: isHostQueueSubmission, enabled: hostTopicQueueEnabled } = useHostTopicQueue(
    topicQueue?.target,
    onSubmitMessage,
    selectedAttachments,
    textSource,
  );

  const getSendBlockReason = useCallback(
    (text: string, hasTailAttachments: boolean) => {
      const firstStagedText = usesBurstSend ? burstSegments[0]?.text : undefined;
      const intentText = !text.trim() && !hasTailAttachments ? (firstStagedText ?? text) : text;
      return getSubmitBlockReason?.(intentText);
    },
    [burstSegments, getSubmitBlockReason, usesBurstSend],
  );
  const subscribeSubmitBlockReason = useCallback(
    (notify: () => void) => (getSubmitBlockReason ? textSource.subscribe(notify) : () => {}),
    [getSubmitBlockReason, textSource],
  );
  const getLiveSubmitBlockReason = useCallback(
    () => getSendBlockReason(textSource.getSnapshot(), selectedAttachments.length > 0),
    [getSendBlockReason, selectedAttachments.length, textSource],
  );
  const submitBlockReason = useSyncExternalStore(
    subscribeSubmitBlockReason,
    getLiveSubmitBlockReason,
    getLiveSubmitBlockReason,
  );

  const queueWriter = useMemo<QueueWriter>(
    () => ({
      read: (id) => useSessionStore.getState().sessions[serverId]?.queuedMessages?.get(id) ?? [],
      write: (updater) => setQueuedMessages(serverId, updater),
    }),
    [serverId, setQueuedMessages],
  );

  const queueMessage = useCallback(
    (queuedMessage: string, queuedAttachments: ComposerAttachment[]) => {
      const normalized = normalizeTextAndMentionAttachments({
        text: queuedMessage,
        attachments: queuedAttachments,
      });
      const normalizedMessage = normalized.text;
      const normalizedAttachments = normalized.attachments;
      if (getSubmitBlockReason?.(normalizedMessage) || topicQueue?.canWrite?.() === false)
        return false;
      if (topicQueue?.target.decisionContext) {
        try {
          assertTopicDecisionAttachments(normalizedAttachments);
        } catch (error) {
          setSendError(error instanceof Error ? error.message : String(error));
          return false;
        }
      }
      const topicReply =
        topicQueue && workspaceId
          ? {
              workspaceId,
              target: topicQueue.target,
              clientMessageId: rememberTopicSubmission(topicQueue.draftKey, topicQueue.target, {
                text: normalizedMessage,
                attachments: normalizedAttachments,
                cwd,
              }),
            }
          : undefined;
      const reportReply = resolveDraftReportReply(draftOwner, {
        text: normalizedMessage,
        attachments: normalizedAttachments,
      });
      const reportResolutionScope = resolveEffectiveSubmittedReportScope({
        serverId,
        workspaceId,
        mainAgentId: agentId,
        explicitScope: reportReply.reportResolutionScope,
      });
      const onSubmitted = onMessageSubmitStart?.();
      const result = queueComposerMessage({
        agentId,
        text: normalizedMessage,
        attachments: normalizedAttachments,
        topicReply,
        boundReportId: reportReply.boundReportId,
        reportResolutionScope,
        queue: queueWriter,
      });
      if (!result.queued) return false;

      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      clearSentAttachments(normalizedAttachments);
      if (topicReply) topicQueue?.onQueued(topicReply.clientMessageId);
      onSubmitted?.();
      return true;
    },
    [
      agentId,
      cwd,
      draftOwner,
      getSubmitBlockReason,
      onMessageSubmitStart,
      serverId,
      topicQueue,
      workspaceId,
      clearSentAttachments,
      queueWriter,
      resetSuppression,
      setSelectedAttachments,
      replaceUserInput,
    ],
  );

  const sendMessageWithContent = useCallback(
    async (
      outgoingMessage: string,
      outgoingAttachments: ComposerAttachment[],
      forceSend?: boolean,
    ) => {
      const finish = beginComposerWork(serverId, agentId, "submit");
      if (!finish) return;
      const unlockTopicDraft = topicQueue && beginTopicComposerDraftSubmit(topicQueue.draftKey);
      try {
        const normalizedOutgoing = normalizeTextAndMentionAttachments({
          text: outgoingMessage,
          attachments: outgoingAttachments,
        });
        const normalizedMessage = normalizedOutgoing.text;
        const reconciledOutgoingAttachments = normalizedOutgoing.attachments;
        const reportReply = resolveDraftReportReply(draftOwner, {
          text: normalizedMessage,
          attachments: reconciledOutgoingAttachments,
        });
        const hostQueues = isHostQueueSubmission(normalizedMessage, reconciledOutgoingAttachments);
        const effectiveSubmitBehavior = hostQueues ? "preserve-and-lock" : submitBehavior;
        const replaceSubmittedUserInput = (text: string) => {
          // The send path temporarily clears the editor and restores it on failure.
          replacingSubmittedText.current = true;
          try {
            replaceUserInput(text);
          } finally {
            replacingSubmittedText.current = false;
          }
        };
        const result = await submitAgentInput({
          message: normalizedMessage,
          attachments: reconciledOutgoingAttachments,
          hasExternalContent,
          allowEmptySubmit,
          forceSend: forceSend || hostQueues,
          submitBehavior: effectiveSubmitBehavior,
          isAgentRunning,
          // Parent-managed submits are still valid submit paths even when the
          // transport is disconnected, because the parent decides the failure mode.
          canSubmit: true,
          queueMessage: ({ message: queuedText, attachments: queuedAttachments }) => {
            return queueMessage(queuedText, queuedAttachments);
          },
          submitMessage: async ({ message: submitText, attachments: submitAttachments }) => {
            if (topicQueue || submitBehavior !== "preserve-and-lock") {
              beginSubmit(submitAttachments);
            }
            await submitMessage(
              submitText,
              submitAttachments,
              true,
              undefined,
              undefined,
              undefined,
              reportReply.boundReportId,
              reportReply.reportResolutionScope,
            );
          },
          clearDraft,
          setUserInput: replaceSubmittedUserInput,
          setAttachments: (nextAttachments) => {
            setSelectedAttachments(
              composerWorkspaceAttachment.userAttachmentsOnly(nextAttachments),
            );
          },
          captureDraftReceipt: () =>
            captureNormalSubmitDraftReceipt({
              shouldClearOnSubmit: effectiveSubmitBehavior !== "preserve-and-lock",
              latestDraftRef: latestComposerDraftRef,
              deliveredReplacementRef,
              messageInputRef,
              restoreUserInput: replaceSubmittedUserInput,
              setSelectedAttachments,
            }),
          setSendError,
          setIsProcessing,
          onSubmitError: (error) => {
            console.error("[AgentInput] Failed to send message:", error);
          },
          failedToSendMessage: t("composer.errors.failedToSend"),
        });
        if (result === "submitted") clearSentAttachments(outgoingAttachments);
        if (result === "queued" || result === "submitted" || result === "failed")
          resetSuppression();
      } finally {
        unlockTopicDraft?.();
        finish();
      }
    },
    [
      agentId,
      allowEmptySubmit,
      beginSubmit,
      clearDraft,
      clearSentAttachments,
      draftOwner,
      hasExternalContent,
      isHostQueueSubmission,
      isAgentRunning,
      queueMessage,
      resetSuppression,
      setSelectedAttachments,
      replaceUserInput,
      serverId,
      submitBehavior,
      submitMessage,
      topicQueue,
      t,
    ],
  );

  const handleSubmittedCommand = useCallback(
    (text: string, outgoingAttachments: ComposerAttachment[]) => {
      const hasAttachments = outgoingAttachments.length > 0;
      const clientCommand = resolveSubmittedClientCommand(text, hasAttachments);
      if (clientCommand && runClientSlashCommand(clientCommand)) return true;
      const pluginCommand = resolvePluginClientSlashCommand({
        text,
        hasAttachments,
        commands: pluginClientSlashCommands,
      });
      return Boolean(pluginCommand && runPluginClientSlashCommand(pluginCommand));
    },
    [
      pluginClientSlashCommands,
      resolveSubmittedClientCommand,
      runClientSlashCommand,
      runPluginClientSlashCommand,
    ],
  );

  const isForgePendingForText = useCallback(
    (text: string) => {
      if (forgeAutoAttachRef.current?.isResolving) return true;
      if (!client || !isConnected || !cwd.trim()) return false;
      const refs = extractForgeRefs(text, forgeConfiguration.remoteUrl);
      if (refs.length === 0) return false;
      // The input can run ahead of the draft publication. A remounted draft can also have
      // an outstanding search started by its previous editor.
      if (text.trim() !== forgeDraftText.current.trim()) return true;
      const transport = supportsForgeSearch ? "forge" : "github";
      return refs.some(({ number }) => {
        const key = forgeSearchQueryKey(serverId, cwd, String(number), undefined, transport);
        const status = queryClient.getQueryState(key)?.fetchStatus;
        return status === "fetching" || status === "paused";
      });
    },
    [
      client,
      cwd,
      forgeConfiguration.remoteUrl,
      isConnected,
      queryClient,
      serverId,
      supportsForgeSearch,
    ],
  );
  const burstBlocked =
    isProcessing ||
    isSubmitLoading ||
    isUploadingFile ||
    pendingNativeImagePastes > 0 ||
    isForgeResolving;
  const isBurstBlocked = useCallback(
    () =>
      burstBlocked ||
      hasPendingAttachmentWork() ||
      isHandoffLocked() ||
      useBurstSubmissionLocks.getState().has(burstLockScope) ||
      Boolean(topicQueue && isTopicComposerDraftSubmitting(topicQueue.draftKey)),
    [burstBlocked, burstLockScope, hasPendingAttachmentWork, isHandoffLocked, topicQueue],
  );

  const routeSegments = usesBurstSend ? burstSegments : NO_ROUTE_SEGMENTS;
  const routeModelKey = mainControlRoute?.modelKey;
  const scopeCanRequest = mainControlRoute?.canRequest;
  const routeContextKey = mainControlRoute?.contextKey;
  const routePrefsKey = JSON.stringify([
    appSettings.sendBehavior,
    appSettings.burstDraftEnabled,
    supportsForgeSearch,
  ]);
  const prefsAreCurrent = useCallback(() => {
    const current = normalizeAppSettings(
      queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY),
    );
    const features = useSessionStore.getState().sessions[serverId]?.serverInfo?.features;
    return (
      routePrefsKey ===
      JSON.stringify([
        current.sendBehavior,
        current.burstDraftEnabled,
        features?.forgeSearch === true,
      ])
    );
  }, [queryClient, routePrefsKey, serverId]);
  const canRequestRoute = useCallback(
    () => Boolean(scopeCanRequest?.() && prefsAreCurrent()),
    [prefsAreCurrent, scopeCanRequest],
  );
  const explicitRouteTarget = Boolean(
    replyContext ||
    burstDestination ||
    resolveQuotedTopicRoutingTarget({
      attachments: [...routeSegments.flatMap((part) => part.attachments), ...selectedAttachments],
    }),
  );
  const previewDraft = useMemo(() => {
    if (
      !(
        routeModelKey &&
        routeContextKey !== undefined &&
        !burstLocked &&
        client &&
        isConnected &&
        isActiveComposer &&
        workspaceId &&
        !isFullscreen &&
        !readOnly &&
        !hasAttachmentWork &&
        !handoffInputLocked &&
        !explicitRouteTarget
      )
    )
      return null;
    const readOwnAttachments = () => {
      const items = useDraftStore.getState().drafts[burstDraftKey]?.input.attachments;
      return items?.length ? items : undefined;
    };
    const ownAttachments = readOwnAttachments();
    const recalled = recalledContext.getState().get(draftOwner);
    const currentWorkspace = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
    const isCurrent = () => {
      const latest = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
      return (
        canRequestRoute() &&
        isActiveComposerRef.current &&
        !hasPendingAttachmentWork() &&
        (!usesBurstSend || isCurrentBurstSelection(burstScope, burstDestination, routeSegments)) &&
        readOwnAttachments() === ownAttachments &&
        recalledContext.getState().get(draftOwner) === recalled &&
        attachmentScopeKeys.every((scope) => currentWorkspace[scope] === latest[scope])
      );
    };
    return {
      client,
      workspaceId,
      mainAgentId: agentId,
      stage: routeSegments,
      attachments: selectedAttachments,
      canRequest: isCurrent,
      modelKey: routeModelKey,
      contextKey: routeContextKey,
    };
  }, [
    agentId,
    attachmentScopeKeys,
    burstDestination,
    burstDraftKey,
    burstLocked,
    burstScope,
    canRequestRoute,
    client,
    draftOwner,
    explicitRouteTarget,
    handoffInputLocked,
    hasAttachmentWork,
    hasPendingAttachmentWork,
    isActiveComposer,
    isConnected,
    isFullscreen,
    readOnly,
    routeContextKey,
    routeModelKey,
    routeSegments,
    selectedAttachments,
    usesBurstSend,
    workspaceId,
  ]);
  const routePreview = useMainControlRoutePreview(previewDraft, textSource);
  useLayoutEffect(() => {
    routePreviewRef.current = routePreview;
  }, [routePreview]);

  const rejectBurstTarget = useCallback(() => {
    setBurstSubmissionError(burstScope, t("topicWorkbench.control.targetChanged"));
  }, [burstScope, t]);
  const handleStageBurst = useCallback(
    (text: string) => {
      if (
        !burstEnabled ||
        isBurstBlocked() ||
        isForgePendingForText(text) ||
        getSubmitBlockReason?.(text)
      )
        return;
      const outgoingAttachments = reconcileMentionAttachmentsWithText(
        text,
        buildOutgoingAttachments(attachments),
      );
      if (handleSubmittedCommand(text, outgoingAttachments)) return;
      if (rejectQuotedSlashCommand(text, outgoingAttachments)) return;
      const input = { text, attachments: outgoingAttachments };
      const delivery = resolveBurstTopicDelivery?.(input);
      if (delivery === null || (delivery && topicQueue?.canWrite?.() === false)) {
        rejectBurstTarget();
        return;
      }
      if (!stageBurst(input, delivery?.scope ?? null)) return;
      clearChangedInlinedReportBinding(draftOwner, "");
      setBurstSubmissionError(burstScope);
      forgetBurstTail(burstDraftKey);
      moveWorkspaceAttachmentsToBurst(attachmentScopeKeys, outgoingAttachments);
      removeRecalledWorkspaceAttachments(draftOwner, outgoingAttachments);
      replaceUserInput("");
      setSelectedAttachments([]);
    },
    [
      attachmentScopeKeys,
      attachments,
      buildOutgoingAttachments,
      burstDraftKey,
      burstEnabled,
      burstScope,
      draftOwner,
      getSubmitBlockReason,
      handleSubmittedCommand,
      isBurstBlocked,
      isForgePendingForText,
      rejectBurstTarget,
      rejectQuotedSlashCommand,
      replaceUserInput,
      resolveBurstTopicDelivery,
      setSelectedAttachments,
      stageBurst,
      topicQueue,
    ],
  );

  const runBurstSubmission = useCallback(
    async ({
      tail,
      segments,
      group,
      target,
      payload,
      reportReply,
      deliver,
    }: {
      tail: BurstInput<ComposerAttachment>;
      segments: BurstSegment<ComposerAttachment>[];
      group: string | null;
      target: unknown;
      payload: ComposerBurstPayload;
      reportReply: ReturnType<typeof resolveDraftReportReply>;
      deliver: (messageId: string) => Promise<void>;
    }) => {
      if (payload.count === 0) return;
      const release = beginComposerBurst({
        serverId,
        agentId,
        lockScope: burstLockScope,
        topicQueueKey: topicQueue?.draftKey,
      });
      if (!release) return;
      setBurstSubmissionError(burstScope);
      setSendError(null);
      try {
        const receipt = captureBurstTail({
          draftKey: burstDraftKey,
          draftOwner,
          text: tail.text,
          attachmentScopeKeys,
        });
        const groupId = group ?? burstTailGroupId(burstDraftKey, receipt.revision);
        const id = rememberBurstSubmission(
          groupId,
          [serverId, workspaceId, agentId, target, reportReply],
          payload,
        );
        if (blurOnSubmit) messageInputRef.current?.blur();
        await deliver(id);
        if (group && !resetBurstIfCurrent(burstDestination, group, segments)) return;
        if (!group) forgetBurstTail(burstDraftKey, groupId);
        receipt.accept(clearDraft, () =>
          clearSentAttachments([...segments, tail].flatMap((part) => part.attachments)),
        );
      } catch (error) {
        setBurstSubmissionError(
          burstScope,
          error instanceof Error ? error.message : t("composer.errors.failedToSend"),
        );
      } finally {
        release();
      }
    },
    [
      agentId,
      attachmentScopeKeys,
      blurOnSubmit,
      burstDestination,
      burstDraftKey,
      burstLockScope,
      burstScope,
      clearDraft,
      clearSentAttachments,
      draftOwner,
      resetBurstIfCurrent,
      serverId,
      t,
      topicQueue,
      workspaceId,
    ],
  );

  const handleSubmitBurst = useCallback(
    (tail: BurstInput<ComposerAttachment>) => {
      if (isBurstBlocked()) return;
      const reconciledSegments = reconcileBurstSegmentsMentions(burstSegments);
      const reconciledTail = reconcileBurstPartMentions(tail);
      const parts =
        reconciledTail.text.trim() || reconciledTail.attachments.length
          ? [...reconciledSegments, reconciledTail]
          : reconciledSegments;
      const delivery = resolveBurstGroupDelivery({
        parts,
        destination: burstGroupId ? burstDestination : undefined,
        resolve: resolveBurstTopicDelivery,
        canWrite: topicQueue?.canWrite,
      });
      if (delivery === null) {
        rejectBurstTarget();
        return;
      }
      const payload = buildComposerBurstPayload(reconciledSegments, reconciledTail, {
        format: resolveComposerAttachmentSubmitFormat({
          supportsForgeAttachments: supportsForgeSearch,
        }),
        profile: delivery?.attachmentProfile,
        quoteFormat: delivery ? "blockquote" : undefined,
      });
      const reportReply = resolveDraftReportReply(draftOwner, reconciledTail, parts, payload);
      return runBurstSubmission({
        tail: reconciledTail,
        segments: burstSegments,
        group: burstGroupId,
        target: delivery?.scope,
        payload,
        reportReply,
        deliver: (id) =>
          submitMessage(
            payload.text,
            payload.attachments,
            !resolveBurstTopicDelivery || Boolean(delivery),
            id,
            delivery ? { delivery, parts, quotesInlined: payload.count > 1 } : undefined,
            undefined,
            reportReply.boundReportId,
            reportReply.reportResolutionScope,
          ),
      });
    },
    [
      burstDestination,
      burstGroupId,
      burstSegments,
      draftOwner,
      isBurstBlocked,
      rejectBurstTarget,
      resolveBurstTopicDelivery,
      runBurstSubmission,
      submitMessage,
      supportsForgeSearch,
      topicQueue,
    ],
  );
  const handleToggleBurst = useCallback(
    (enabled: boolean) => {
      void updateSettings({ burstDraftEnabled: enabled }).catch((error) => {
        setSendError(error instanceof Error ? error.message : String(error));
      });
    },
    [updateSettings],
  );
  const handleEditBurst = useCallback(
    (id: string, text: string) => {
      if (isBurstBlocked()) return;
      const segment = burstSegments.find((part) => part.id === id);
      const nextAttachments = segment
        ? syncMentionAttachmentsWithTextEdit({
            prevText: segment.text,
            nextText: text,
            attachments: segment.attachments,
          })
        : undefined;
      if (segment && resolveBurstTopicDelivery && !getSubmitBlockReason?.(text)) {
        const next = resolveBurstTopicDelivery({
          ...segment,
          text,
          attachments: nextAttachments ?? segment.attachments,
        });
        if (next === null || (next?.scope ?? null) !== burstDestination) {
          rejectBurstTarget();
          return;
        }
      }
      editBurst(id, text, nextAttachments);
    },
    [
      burstDestination,
      burstSegments,
      editBurst,
      getSubmitBlockReason,
      isBurstBlocked,
      rejectBurstTarget,
      resolveBurstTopicDelivery,
    ],
  );
  const handleRemoveBurst = useCallback(
    (id: string) => {
      if (!isBurstBlocked()) removeBurst(id);
    },
    [isBurstBlocked, removeBurst],
  );
  const handleClearBurst = useCallback(() => {
    if (!isBurstBlocked()) clearBurst();
  }, [clearBurst, isBurstBlocked]);
  const handleUndoBurst = useCallback(() => {
    if (!isBurstBlocked()) undoBurst();
  }, [isBurstBlocked, undoBurst]);
  const handleSelectBurstDestination = useCallback(
    (destination: string | null) => {
      if (isBurstBlocked()) return;
      setBurstSubmissionError(burstScope);
      selectBurstDestination(destination);
    },
    [burstScope, isBurstBlocked, selectBurstDestination],
  );
  const burstInput = useMemo(
    () =>
      usesBurstSend
        ? {
            segmentCount: burstSegments.length,
            onStage: burstEnabled ? handleStageBurst : undefined,
            compact: isCompactLayout,
          }
        : undefined,
    [burstEnabled, burstSegments.length, handleStageBurst, isCompactLayout, usesBurstSend],
  );

  const sendRoutedDraft = useCallback(
    (
      delivery: MainControlRouteDelivery,
      tail: BurstInput<ComposerAttachment>,
      guard: () => boolean,
      queueRequested = false,
    ) => {
      const canWrite = () => delivery.canWrite() && guard();
      const reconciledSegments = reconcileBurstSegmentsMentions(routeSegments);
      const reconciledTail = reconcileBurstPartMentions(tail);
      const routeParts =
        reconciledTail.text.trim() || reconciledTail.attachments.length
          ? [...reconciledSegments, reconciledTail]
          : reconciledSegments;
      const payload = buildComposerBurstPayload(reconciledSegments, reconciledTail, {
        format: resolveComposerAttachmentSubmitFormat({
          supportsForgeAttachments: supportsForgeSearch,
        }),
        profile: delivery.attachmentProfile,
        quoteFormat: delivery.target.kind === "topic" ? "blockquote" : undefined,
      });
      const reportReply = resolveDraftReportReply(draftOwner, reconciledTail, routeParts, payload);
      const routeQueuedReportScope = resolveEffectiveSubmittedReportScope({
        serverId,
        workspaceId,
        mainAgentId: agentId,
        explicitScope: reportReply.reportResolutionScope,
      });
      void runBurstSubmission({
        tail: reconciledTail,
        segments: routeSegments,
        group: usesBurstSend ? burstGroupId : null,
        target: delivery.key,
        payload,
        reportReply,
        deliver: async (clientMessageId) => {
          if (!canWrite()) throw new Error(t("topicWorkbench.control.targetChanged"));
          if (delivery.submit) {
            const onSubmitted = onMessageSubmitStart?.();
            await delivery.submit(
              {
                text: payload.text,
                attachments: payload.attachments,
                cwd,
                clientMessageId,
                ...reportReply,
              },
              payload.count > 1,
              canWrite,
            );
            onSubmitted?.();
            onMessageSent?.();
          } else {
            const session = useSessionStore.getState().sessions[serverId];
            const { sendBehavior } = normalizeAppSettings(
              queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY),
            );
            const recipientId = delivery.target.id;
            const recipientActive = selectAgentTurnPresentation(session, recipientId).isActive;
            const recipientQueue = queueWriter.read(recipientId);
            if (
              queueRequested ||
              (sendBehavior === "queue" && (recipientActive || recipientQueue.length))
            ) {
              if (!session) throw new Error(t("workspace.terminal.hostDisconnected"));
              const onSubmitted = onMessageSubmitStart?.();
              const { queued } = queueComposerMessage({
                agentId: recipientId,
                text: payload.text,
                attachments: payload.attachments,
                boundReportId: reportReply.boundReportId,
                reportResolutionScope: routeQueuedReportScope,
                queue: queueWriter,
              });
              if (!queued) throw new Error(t("composer.errors.failedToSend"));
              if (!recipientActive)
                getHostRuntimeStore().drainQueuedAgentMessage(serverId, recipientId);
              onSubmitted?.();
              return;
            }
            await submitMessage(
              payload.text,
              payload.attachments,
              false,
              clientMessageId,
              undefined,
              { ...delivery, canWrite },
              reportReply.boundReportId,
              reportReply.reportResolutionScope,
            );
          }
        },
      });
    },
    [
      agentId,
      burstGroupId,
      cwd,
      draftOwner,
      onMessageSent,
      onMessageSubmitStart,
      queryClient,
      queueWriter,
      routeSegments,
      runBurstSubmission,
      serverId,
      submitMessage,
      supportsForgeSearch,
      t,
      usesBurstSend,
      workspaceId,
    ],
  );

  const tryExplicitRoute = useCallback(
    (tail: BurstInput<ComposerAttachment>, queueRequested = false) => {
      if (!mainControlRoute || explicitRouteTarget || !isActiveComposerRef.current) return false;
      const reconciledSegments = reconcileBurstSegmentsMentions(routeSegments);
      const reconciledTail = reconcileBurstPartMentions(tail);
      const parts = [...reconciledSegments, reconciledTail];
      const route = mainControlRoute.classify(
        parts.map(toRouteDraftPart),
        parts.some((part) => part.attachments.length > 0),
      );
      if (route.kind !== "target") return false;
      const delivery = mainControlRoute.resolveTarget(route.target);
      if (!delivery || !prefsAreCurrent()) {
        rejectBurstTarget();
        return true;
      }
      sendRoutedDraft(delivery, reconciledTail, prefsAreCurrent, queueRequested);
      return true;
    },
    [
      explicitRouteTarget,
      mainControlRoute,
      prefsAreCurrent,
      rejectBurstTarget,
      routeSegments,
      sendRoutedDraft,
    ],
  );

  const handleRecommendedRoute = useCallback(
    (target: MainControlRouteTarget) => {
      if (explicitRouteTarget || isBurstBlocked() || !canRequestRoute()) return;
      const delivery = mainControlRoute?.resolveTarget(target);
      if (!delivery) return;
      const rawText = messageInputRef.current?.getInputSnapshot().text ?? textSource.getSnapshot();
      if (isForgePendingForText(rawText)) return;
      const reconciledSegments = reconcileBurstSegmentsMentions(routeSegments);
      const normalizedTail = normalizeTextAndMentionAttachments({
        text: rawText,
        attachments: buildOutgoingAttachments(attachments),
      });
      const text = normalizedTail.text;
      const outgoingAttachments = normalizedTail.attachments;
      if (getSendBlockReason(text, outgoingAttachments.length > 0)) return;
      if (
        resolveQuotedTopicRoutingTarget({
          attachments: [
            ...reconciledSegments.flatMap((part) => part.attachments),
            ...outgoingAttachments,
          ],
        })
      )
        return;
      if (!routePreviewRef.current?.consume(target)) return;
      sendRoutedDraft(delivery, { text, attachments: outgoingAttachments }, canRequestRoute);
    },
    [
      attachments,
      buildOutgoingAttachments,
      canRequestRoute,
      explicitRouteTarget,
      getSendBlockReason,
      isBurstBlocked,
      isForgePendingForText,
      mainControlRoute,
      routeSegments,
      sendRoutedDraft,
      textSource,
    ],
  );

  const handleSubmit = useCallback(
    (payload: MessagePayload) => {
      routePreviewRef.current?.dismiss();
      if (isHandoffLocked() || hasPendingAttachmentWork()) return;
      if ((usesBurstSend || mainControlRoute) && isBurstBlocked()) return;
      if (
        (waitForForgeAutoAttachOnSubmit || usesBurstSend) &&
        isForgePendingForText(payload.text)
      ) {
        return;
      }
      const normalized = normalizeTextAndMentionAttachments({
        text: payload.text,
        attachments: buildOutgoingAttachments(
          composerWorkspaceAttachment.userAttachmentsOnly(payload.attachments),
        ),
      });
      const normalizedText = normalized.text;
      const outgoingAttachments = normalized.attachments;
      if (getSendBlockReason(normalizedText, outgoingAttachments.length > 0)) return;
      if (handleSubmittedCommand(normalizedText, outgoingAttachments)) return;
      if (rejectQuotedSlashCommand(normalizedText, outgoingAttachments)) return;
      if (tryExplicitRoute({ text: normalizedText, attachments: outgoingAttachments })) return;
      if (usesBurstSend) {
        void handleSubmitBurst({ text: normalizedText, attachments: outgoingAttachments });
        return;
      }
      if (blurOnSubmit) messageInputRef.current?.blur();
      void sendMessageWithContent(normalizedText, outgoingAttachments, payload.forceSend);
    },
    [
      blurOnSubmit,
      buildOutgoingAttachments,
      getSendBlockReason,
      handleSubmitBurst,
      handleSubmittedCommand,
      hasPendingAttachmentWork,
      isBurstBlocked,
      isForgePendingForText,
      isHandoffLocked,
      mainControlRoute,
      rejectQuotedSlashCommand,
      sendMessageWithContent,
      tryExplicitRoute,
      usesBurstSend,
      waitForForgeAutoAttachOnSubmit,
    ],
  );

  const handlePickImage = useCallback(async () => {
    const finish = beginAttachmentWork();
    if (!finish) return;
    try {
      const newImages = await pickAndPersistImages({
        pickImages,
        persister: composerImageAttachmentPersister,
      });
      if (newImages.length > 0) addImages(newImages);
    } finally {
      finish();
    }
  }, [addImages, beginAttachmentWork, pickImages]);

  const handlePasteImage = useCallback(async () => {
    const finish = beginAttachmentWork();
    if (!finish) return;
    try {
      const newImages = await pickAndPersistImages({
        pickImages: async () => {
          const image = await readClipboardImage(Clipboard);
          return image ? [image] : null;
        },
        persister: composerImageAttachmentPersister,
      });
      if (newImages.length === 0) {
        toastErrorRef.current(t("composer.errors.noClipboardImage"));
        return;
      }
      addImages(newImages);
    } catch (error) {
      console.error("[Composer] Failed to paste clipboard image:", error);
      toastErrorRef.current(t("composer.errors.pasteImageFailed"));
    } finally {
      finish();
    }
  }, [addImages, beginAttachmentWork, t]);

  const handleWebPasteImages = useCallback(
    (files: readonly ClipboardImageFile[]) => {
      const finish = beginAttachmentWork();
      if (!finish) return;
      const valid = files.filter(({ file }) => file.size > 0 && file.size <= FILE_UPLOAD_MAX_BYTES);
      void filesToImageAttachments(valid)
        .then((images) => {
          if (images.length > 0) addImages(images);
          if (images.length < files.length)
            toastErrorRef.current(t("composer.errors.pasteImageFailed"));
          return undefined;
        })
        .finally(finish);
    },
    [addImages, beginAttachmentWork, t],
  );

  const handleNativePasteImages = useCallback(
    (files: readonly NativePastedFile[]) => {
      const finish = beginAttachmentWork();
      if (!finish) return;
      setPendingNativeImagePastes((pending) => pending + 1);
      void pickAndPersistImages({
        pickImages: async () => normalizeNativePastedImages(files),
        persister: composerImageAttachmentPersister,
      })
        .then((newImages) => {
          if (newImages.length > 0) {
            addImages(newImages);
          }
          return undefined;
        })
        .catch((error) => {
          console.error("[Composer] Failed to persist pasted image:", error);
          toastErrorRef.current(t("composer.errors.pasteImageFailed"));
        })
        .finally(() => {
          finish();
          setPendingNativeImagePastes((pending) => Math.max(0, pending - 1));
        });
    },
    [addImages, beginAttachmentWork, t],
  );

  const uploadSelectedFiles = useCallback(
    async (files: SelectedFile[], canCommitPaste?: () => boolean): Promise<boolean> => {
      if (files.length === 0 || topicQueue?.canWrite?.() === false) return false;
      if (!client) {
        toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
        return false;
      }
      const finish = beginAttachmentWork();
      if (!finish) return false;

      const placeholders = files.map((file) => ({
        id: nextPendingFileId.current++,
        file,
        owner: draftOwner,
      }));
      setUploadingFiles((pending) => [...pending, ...placeholders]);
      try {
        const uploaded = await uploadFileAttachments({
          client,
          files,
          canUpload: canCommitPaste ?? topicQueue?.canWrite,
        });
        if (canCommitPaste && !canCommitPaste()) return false;
        addFiles(uploaded);
        return true;
      } catch (error) {
        if (!canCommitPaste) {
          console.error("[Composer] Failed to upload file:", error);
          toastErrorRef.current(
            error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
          );
        }
        return false;
      } finally {
        finish();
        setUploadingFiles((pending) => pending.filter((entry) => !placeholders.includes(entry)));
      }
    },
    [addFiles, beginAttachmentWork, client, draftOwner, t, topicQueue],
  );

  const handleWebPasteFiles = useCallback(
    (files: File[]) => {
      if (client?.getConnectionState().status !== "connected") {
        toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
        return;
      }
      const selected = droppedItemsToSelectedFiles(
        files.map((file) => ({ kind: "web-file", file })),
      );
      void uploadSelectedFiles(selected);
    },
    [client, t, uploadSelectedFiles],
  );

  const handleWebTextPaste = useCallback(
    (text: string) => {
      const bytes = prepareLargeTextPaste(text, false);
      if (!bytes) return false;
      const canCommit = () =>
        canMutateDraft() && client?.getConnectionState().status === "connected";
      if (!canCommit()) {
        retainTextPaste(draftOwner, text);
        return true;
      }
      const latest =
        useDraftStore.getState().getDraftInput(burstDraftKey)?.attachments ?? attachments;
      const names = latest.flatMap((attachment) =>
        attachment.kind === "file" ? [attachment.attachment.fileName] : [],
      );
      const { file, release } = reservePastedTextFile(draftOwner, bytes, names);
      const attach = async () => {
        try {
          if (!(await uploadSelectedFiles([file], canCommit))) retainTextPaste(draftOwner, text);
        } finally {
          release();
        }
      };
      void attach();
      return true;
    },
    [attachments, burstDraftKey, canMutateDraft, client, draftOwner, uploadSelectedFiles],
  );

  const handleRecoverTextPaste = useCallback(() => {
    const input = messageInputRef.current;
    if (!input || !recoveredPaste || !canMutateDraft() || hasPendingAttachmentWork()) return;
    const snapshot = input.getInputSnapshot();
    // Recovery inserts after the selection, so the text that was selected survives.
    const at = snapshot.selection.end;
    const inserted = insertAtSelection(
      { ...snapshot, selection: { start: at, end: at } },
      recoveredPaste.text,
    );
    if (consumeTextPaste(draftOwner, recoveredPaste)) {
      replaceUserInput(inserted.text, snapshot.selection);
    }
  }, [canMutateDraft, draftOwner, hasPendingAttachmentWork, recoveredPaste, replaceUserInput]);

  const hasStashAttachments = useRef(selectedAttachments.length > 0);
  hasStashAttachments.current = selectedAttachments.length > 0;
  const handleStashText = useCallback(async () => {
    const input = messageInputRef.current;
    if (!input || !canMutateDraft() || hasPendingAttachmentWork()) return;
    if (hasStashAttachments.current) {
      toastErrorRef.current(
        t("composer.burst.stashAttachments", {
          defaultValue:
            "This draft has attachments. Keep it in the composer or store it as a part.",
        }),
      );
      return;
    }
    const { text } = input.getInputSnapshot();
    if (!text.trim()) {
      toastErrorRef.current(
        t("composer.burst.stashEmpty", { defaultValue: "Enter some text to stash." }),
      );
      return;
    }
    const finish = beginAttachmentWork();
    if (!finish) return;
    try {
      const result = await writeStash(draftOwner, text);
      if (!canMutateDraft()) return;
      if (result === "occupied") {
        toastErrorRef.current(
          t("composer.burst.stashOccupied", {
            defaultValue: "Restore the stashed text before stashing another draft.",
          }),
        );
      } else if (result === "failed") {
        toastErrorRef.current(
          t("composer.burst.stashWriteFailed", {
            defaultValue: "Could not stash this draft. Its text is still in the composer.",
          }),
        );
      } else if (
        result === "written" &&
        messageInputRef.current?.getInputSnapshot().text === text &&
        !hasStashAttachments.current
      ) {
        replaceUserInput("");
      }
    } finally {
      finish();
    }
  }, [
    beginAttachmentWork,
    canMutateDraft,
    draftOwner,
    hasPendingAttachmentWork,
    replaceUserInput,
    t,
    writeStash,
  ]);

  const handleRestoreStash = useCallback(async () => {
    const input = messageInputRef.current;
    if (!input || stashedText === undefined || !canMutateDraft() || hasPendingAttachmentWork())
      return;
    const original = input.getInputSnapshot().text;
    if (original.length) {
      const confirmed = await confirmDialog({
        title: t("composer.burst.stashAppendTitle", { defaultValue: "Append stashed text?" }),
        message: t("composer.burst.stashAppendBody", {
          defaultValue:
            "Your current draft will stay in the composer. The stashed text will go after it.",
        }),
        confirmLabel: t("composer.burst.stashAppend", { defaultValue: "Append" }),
      });
      if (!confirmed) return;
    }
    if (!canMutateDraft() || hasPendingAttachmentWork()) return;
    const finish = beginAttachmentWork();
    if (!finish) return;
    try {
      const result = await restoreStash(draftOwner, stashedText, (text) => {
        if (!canMutateDraft()) return false;
        if (messageInputRef.current?.getInputSnapshot().text !== original) return false;
        replaceUserInput(original.length ? `${original}\n\n${text}` : text);
        return true;
      });
      if (result === "failed" && canMutateDraft()) {
        toastErrorRef.current(
          t("composer.burst.stashRestoreFailed", {
            defaultValue: "Could not finish restoring the text. The stash is still available.",
          }),
        );
      }
    } finally {
      finish();
    }
  }, [
    beginAttachmentWork,
    canMutateDraft,
    draftOwner,
    hasPendingAttachmentWork,
    replaceUserInput,
    restoreStash,
    stashedText,
    t,
  ]);

  const handlePickFile = useCallback(async () => {
    if (!client) {
      toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
      return;
    }
    const finish = beginAttachmentWork();
    if (!finish) return;
    try {
      const files = await pickFiles();
      if (!files) return;
      await uploadSelectedFiles(files);
    } catch (error) {
      console.error("[Composer] Failed to upload file:", error);
      toastErrorRef.current(
        error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
      );
    } finally {
      finish();
    }
  }, [beginAttachmentWork, client, pickFiles, t, uploadSelectedFiles]);

  const handleFilesDropped = useCallback(
    async (items: DroppedItem[]) => {
      const finish = beginAttachmentWork();
      if (!finish) return;
      try {
        const files = droppedItemsToSelectedFiles(items);
        if (files.length && (!client || !isConnected)) {
          toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
        }
        // Capture both handlers at the drop, before either asynchronous conversion can finish.
        const upload = client && isConnected ? uploadSelectedFiles(files) : undefined;
        const images = burstAvailable
          ? Promise.allSettled(
              items.map(async (item) => {
                if (item.kind === "web-file") {
                  const mimeType = resolveRasterImageMimeType({
                    mimeType: item.file.type,
                    path: item.file.name,
                  });
                  if (!mimeType) return;
                  return await persistAttachmentFromBlob({
                    blob: item.file,
                    mimeType,
                    fileName: item.file.name,
                  });
                }
                const mimeType = resolveRasterImageMimeType({ path: item.path });
                if (mimeType)
                  return await persistAttachmentFromFileUri({ uri: item.path, mimeType });
              }),
            ).then((results) => {
              const persisted = results.flatMap((result) =>
                result.status === "fulfilled" && result.value ? [result.value] : [],
              );
              if (persisted.length) addImages(persisted);
              if (results.some((result) => result.status === "rejected")) {
                toastErrorRef.current(t("composer.errors.uploadFailed"));
              }
              return undefined;
            })
          : undefined;
        await Promise.all([images, upload]);
      } catch (error) {
        console.error("[Composer] Failed to upload dropped files:", error);
        toastErrorRef.current(
          error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
        );
      } finally {
        finish();
      }
    },
    [addImages, beginAttachmentWork, burstAvailable, client, isConnected, t, uploadSelectedFiles],
  );

  const handleToggleMentionIdentity = useCallback(
    (attachmentId: string) => {
      setSelectedAttachments((prev) => cycleMentionTargetIdentity(prev, attachmentId));
    },
    [setSelectedAttachments],
  );

  const handleSelectEntityMention = useCallback(
    ({ candidate, range }: { candidate: MentionCandidate; range: MentionTokenRange }) => {
      setSelectedAttachments((prev) => appendMentionTargetAttachment(prev, candidate, range));
    },
    [setSelectedAttachments],
  );

  const lastReconciledSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    const signature = `${draftOwner}:${textReplacement.key}`;
    if (lastReconciledSignatureRef.current === signature) {
      return;
    }
    lastReconciledSignatureRef.current = signature;
    const currentText = textReplacement.text;
    lastMentionSyncTextRef.current = currentText;
    lastSelectionRef.current = null;
    setSelectedAttachments((prev) => {
      if (!prev.some((attachment) => attachment.kind === "mention_target")) {
        return prev;
      }
      return reconcileMentionAttachmentsWithText(currentText, prev);
    });
  }, [draftOwner, setSelectedAttachments, textReplacement.key, textReplacement.text]);

  const handleRemoveAttachment = useCallback(
    (index: number) => {
      const attachment = selectedAttachments[index];
      if (attachment?.kind === "mention_target") {
        const editor = messageInputRef.current;
        const input = editor?.getInputSnapshot();
        const currentText = input?.text ?? textSource.getSnapshot();
        const removed = removeMentionTargetChip({
          text: currentText,
          attachments: selectedAttachments,
          chipId: attachment.id,
          selection: input?.selection,
        });
        setSelectedAttachments(
          (prev) =>
            removeMentionTargetChip({
              text: currentText,
              attachments: prev,
              chipId: attachment.id,
            }).attachments,
        );
        if (removed.text !== currentText) {
          lastMentionSyncTextRef.current = removed.text;
          lastSelectionRef.current = null;
          replaceUserInput(removed.text, removed.selection);
          const { selection } = removed;
          const element = isWeb ? editor?.getNativeElement?.() : null;
          if (element && selection) {
            // Chromium can clear the textarea selection as the remove button loses focus.
            requestAnimationFrame(() => {
              const currentEditor = messageInputRef.current;
              if (
                currentEditor?.getNativeElement?.() === element &&
                currentEditor.getInputSnapshot().text === removed.text
              ) {
                currentEditor.setSelection(selection);
                lastSelectionRef.current = selection;
              }
            });
          }
        }
        return;
      }
      if (composerWorkspaceAttachment.is(attachment) && !isLiveWorkspaceAttachment(attachment)) {
        removeRecalledWorkspaceAttachments(draftOwner, [attachment]);
        return;
      }
      forgeAutoAttachRef.current?.markForgeAttachmentRemoved(attachment);
      const didRemoveWorkspaceAttachment = removeAttachment({
        selectedAttachments,
        index,
      });
      if (didRemoveWorkspaceAttachment) {
        return;
      }
      setSelectedAttachments((prev) =>
        removeComposerAttachmentAtIndex({ attachments: prev, index, deleteAttachments }),
      );
    },
    [
      draftOwner,
      removeAttachment,
      replaceUserInput,
      selectedAttachments,
      setSelectedAttachments,
      textSource,
    ],
  );

  const handleOpenAttachment = useCallback(
    (attachment: ComposerAttachment) => {
      if (attachment.kind === "mention_target") {
        handleToggleMentionIdentity(attachment.id);
        return;
      }
      openComposerAttachment({
        attachment,
        setLightboxMetadata,
        openWorkspaceAttachment: openAttachment,
        openExternalUrl: (url) => {
          void openExternalUrl(url);
        },
      });
    },
    [handleToggleMentionIdentity, openAttachment],
  );

  const cancelConnectionToken = resolveCancellationConnectionToken(client, hostConnectionEpoch);
  const cancelClientRef = useRef(client);
  cancelClientRef.current = client;
  const cancelConnectionTokenRef = useRef(cancelConnectionToken);
  cancelConnectionTokenRef.current = cancelConnectionToken;
  const cancelConnectedRef = useRef(isConnected);
  cancelConnectedRef.current = isConnected;
  const cancelAppVisibleRef = useRef(isAppVisible);
  cancelAppVisibleRef.current = isAppVisible;
  const cancelControllerRef = useRef<CancellationRecoveryController | null>(null);

  useLayoutEffect(() => {
    const controller = createCancellationRecoveryController<FetchAgentSnapshotResult>({
      agentId,
      initialConnected: cancelConnectedRef.current,
      initialVisible: cancelAppVisibleRef.current,
      initialClientToken: cancelConnectionTokenRef.current,
      readState: () => readAgentLiveCancellationState(serverId, agentId),
      dispatchCancel: (live) =>
        cancelComposerAgent({
          client: cancelClientRef.current,
          agentId,
          isAgentRunning: live.isActive,
          isCancellingAgent: live.isCancelling,
          isConnected: live.isConnected,
        }),
      beginCancellation: () => getHostRuntimeStore().beginAgentCancellation(serverId, agentId),
      settleCancellation: (requestId) =>
        getHostRuntimeStore().settleAgentCancellation(serverId, agentId, requestId),
      fetchAuthoritativeSnapshot: async () => {
        const currentClient = cancelClientRef.current;
        if (!currentClient) {
          throw new Error("Host client unavailable for cancellation snapshot");
        }
        const runtime = getHostRuntimeStore();
        const connectionEpoch = runtime.getSnapshot(serverId)?.connectionEpoch;
        const fetched = await currentClient.fetchAgent({
          agentId,
          timeout: CANCEL_SNAPSHOT_TIMEOUT_MS,
        });
        const currentHost = runtime.getSnapshot(serverId);
        if (
          currentHost?.client !== currentClient ||
          currentHost.connectionEpoch !== connectionEpoch ||
          (fetched && fetched.agent.id !== agentId)
        ) {
          throw new Error("Cancellation snapshot source changed");
        }
        return { snapshot: fetched?.agent ?? null, artifact: fetched };
      },
      applyClearedSnapshot: (application) =>
        applyCancellationSnapshotResult(serverId, agentId, application),
      isConnectionLost: (error) =>
        error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST",
      onCancelError: (error) => {
        const message = resolveErrorMessage(error);
        if (message && message.trim().length > 0) {
          toastErrorRef.current(message);
        }
      },
      onDebugLog: logComposerCancellationEvent,
    });
    cancelControllerRef.current = controller;
    const live = readAgentLiveCancellationState(serverId, agentId);
    controller.syncPendingCancellation(
      live.liveness.cancellationRequestId,
      live.liveness.phase === "open" ? live.liveness.turnId : null,
      live.liveness.phase === "open" ? live.liveness.startedAt : null,
    );
    return () => {
      if (cancelControllerRef.current === controller) {
        cancelControllerRef.current = null;
      }
      controller.dispose();
    };
  }, [agentId, serverId]);

  useEffect(() => {
    cancelControllerRef.current?.syncPendingCancellation(
      pendingCancellationRequestId,
      activeTurnId,
      activeTurnStartedAt,
    );
  }, [activeTurnId, activeTurnStartedAt, pendingCancellationRequestId]);

  useLayoutEffect(() => {
    cancelControllerRef.current?.syncEnvironment({
      isConnected,
      isVisible: isAppVisible,
      clientToken: cancelConnectionToken,
    });
  }, [cancelConnectionToken, isAppVisible, isConnected]);

  const handleCancelAgent = useCallback(() => {
    if (!cancelControllerRef.current?.triggerCancel()) return;
    messageInputRef.current?.focus();
  }, []);

  const focusMessageInputForKeyboardAction = useCallback(() => {
    focusMessageInputWithPlatformStrategy(messageInputRef);
  }, []);

  const isVoiceModeForAgent = resolveIsVoiceModeForAgent(voice, serverId, agentId);

  const handleToggleRealtimeVoice = useCallback(() => {
    attemptStartRealtimeVoice({
      voice,
      isConnected,
      hasAgent,
      serverId,
      agentId,
      toastErrorRef,
    });
  }, [agentId, hasAgent, isConnected, serverId, voice]);

  const handleEditQueuedMessage = useCallback(
    (id: string, fromShortcut = false) => {
      const input = messageInputRef.current;
      if (!input || !canMutateDraft() || hasPendingAttachmentWork()) return false;
      const edited = editQueuedComposerMessage({
        agentId,
        messageId: id,
        queue: queueWriter,
        acceptDraft: (item) => {
          // Ordinary entries have no topic owner. Leave either kind queued if the
          // active draft cannot represent its delivery target and full content.
          if (item.topicReply || topicDraftKey || topicQueue || input.getInputSnapshot().text) {
            return false;
          }
          const inlinedBinding = resolveBoundReplyReportId({
            text: item.text,
            boundReportId: item.boundReportId,
          })
            ? item.boundReportId
            : undefined;
          const quoteIds = new Set(
            item.attachments.flatMap((attachment) =>
              attachment.kind === "quote" && attachment.reportId ? [attachment.id] : [],
            ),
          );
          const hasReportOwnership = Boolean(inlinedBinding || quoteIds.size);
          if (
            hasReportOwnership &&
            (hasBoundSubagentReportCandidate(selectedAttachments) ||
              [...burstBoxes.values()].some(({ segments }) =>
                segments.some((part) => hasBoundSubagentReportCandidate(part.attachments)),
              ))
          ) {
            return false;
          }
          const workspace = item.attachments.filter(composerWorkspaceAttachment.is);
          const currentContext = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
          const keys = new Set(
            [
              ...attachmentScopeKeys.flatMap((scope) => currentContext[scope] ?? []),
              ...(recalledContext.getState().get(draftOwner) ?? NO_RECALLED_CONTEXT),
            ].map(getAttachmentKey),
          );
          for (const attachment of workspace) {
            const key = getAttachmentKey(attachment);
            if (keys.has(key)) return false;
            keys.add(key);
          }
          // A pending send can still restore its own draft on rejection.
          const finish = beginComposerWork(serverId, agentId, "submit");
          if (!finish) return false;
          try {
            const normalizedItem = normalizeTextAndMentionAttachments({
              text: item.text,
              attachments: item.attachments,
            });
            const user = composerWorkspaceAttachment.userAttachmentsOnly(
              normalizedItem.attachments,
            );
            setSelectedAttachments((current) => [...current, ...user]);
            retainRecalledWorkspaceAttachments(draftOwner, workspace);
            if (hasReportOwnership) {
              recalledReportBinding.set(draftOwner, {
                scope:
                  item.boundReportId === undefined || resolveBoundReplyReportId(item)
                    ? (normalizeSubagentReportResolutionScope(item.reportResolutionScope) ?? null)
                    : null,
                quoteIds,
                inlinedBinding,
              });
            }
            // Web normally publishes editor text after paint. Save it before removing the item.
            lastMentionSyncTextRef.current = normalizedItem.text;
            lastSelectionRef.current = null;
            useDraftStore
              .getState()
              .editDraftText({ draftKey: burstDraftKey, text: normalizedItem.text });
            input.replaceText(normalizedItem.text);
            return true;
          } finally {
            finish();
          }
        },
      });
      if (!edited && !fromShortcut) {
        const item = queueWriter.read(agentId).find((queued) => queued.id === id);
        if (item?.reportReplyUncertainty) {
          setSendError({
            queuedId: id,
            message: t("composer.errors.checkQueuedReportReplyBeforeEditing", {
              defaultValue: "Send not confirmed. Use Send now to check this reply.",
            }),
          });
        } else {
          toastErrorRef.current(
            t("composer.errors.clearDraftToEditQueue", {
              defaultValue: "Open the matching empty draft to edit this queued message.",
            }),
          );
        }
      }
      return edited;
    },
    [
      agentId,
      attachmentScopeKeys,
      burstBoxes,
      burstDraftKey,
      canMutateDraft,
      draftOwner,
      hasPendingAttachmentWork,
      queueWriter,
      selectedAttachments,
      serverId,
      setSelectedAttachments,
      t,
      topicDraftKey,
      topicQueue,
    ],
  );

  const handleRecallQueued = useCallback(
    ({ text, selection }: ComposerInputSnapshot) => {
      if (
        text.length ||
        selection.start !== 0 ||
        selection.end !== 0 ||
        topicDraftKey ||
        !canMutateDraft()
      )
        return false;
      if (hasPendingAttachmentWork() || !messageInputRef.current?.isFocused()) return false;
      const queue = queueWriter.read(agentId);
      for (let index = queue.length - 1; index >= 0; index--) {
        const item = queue[index];
        if (!item.topicReply && handleEditQueuedMessage(item.id, true)) return true;
      }
      return false;
    },
    [
      agentId,
      canMutateDraft,
      handleEditQueuedMessage,
      hasPendingAttachmentWork,
      queueWriter,
      topicDraftKey,
    ],
  );

  const handleSendQueuedNow = useCallback(
    async (id: string) => {
      const finish = beginComposerWork(serverId, agentId, "submit");
      if (!finish) return;
      const runtime = getHostRuntimeStore();
      // Reuse the regular send path; server-side send atomically interrupts any active run.
      let recovered = false;
      const finishQueueWork = runtime.beginQueuedAgentMessageWork(serverId, agentId);
      try {
        if (!finishQueueWork) return;
        const result = await sendQueuedComposerMessageNow({
          agentId,
          messageId: id,
          queue: queueWriter,
          reportReplyOutcome: client ? { serverId, client } : undefined,
          unconfirmedReportReplyMessage: t("composer.errors.reportReplyUnconfirmed", {
            defaultValue: "Send not confirmed. Try checking again.",
          }),
          submitMessage: async (
            {
              text,
              attachments: queuedAttachments,
              topicReply,
              boundReportId,
              reportResolutionScope,
            },
            meta,
          ) => {
            if (topicReply) {
              if (!onDeliverQueuedTopic) throw new Error(t("composer.errors.failedToSend"));
              return onDeliverQueuedTopic(topicReply, {
                text,
                attachments: queuedAttachments,
                cwd,
                ...(boundReportId ? { boundReportId } : {}),
                reportResolutionScope: reportResolutionScope ?? null,
              });
            }
            const isReportReply = Boolean(boundReportId || reportResolutionScope);
            return submitMessage(
              text,
              queuedAttachments,
              !topicQueue,
              isReportReply ? meta.messageId : undefined,
              undefined,
              undefined,
              boundReportId,
              reportResolutionScope ?? null,
              isReportReply ? meta.markReportReplyDispatched : undefined,
            );
          },
          failedToSendMessage: t("composer.errors.failedToSend"),
        });
        if (result.status === "failed") {
          setSendError(result.errorMessage);
        } else if (result.status === "unconfirmed") {
          setSendError({ message: result.errorMessage, queuedId: id });
        } else if (result.status === "recovered") {
          setSendError(null);
        }
        recovered = result.status === "recovered";
      } finally {
        finish();
        if (recovered) runtime.resumeQueueAfterTopicRecovery(serverId, agentId);
        finishQueueWork?.();
      }
    },
    [
      agentId,
      client,
      cwd,
      onDeliverQueuedTopic,
      queueWriter,
      serverId,
      submitMessage,
      t,
      topicQueue,
    ],
  );

  const handleQueue = useCallback(
    (payload: MessagePayload) => {
      routePreviewRef.current?.dismiss();
      if (isHandoffLocked() || hasPendingAttachmentWork()) return false;
      if (mainControlRoute && isBurstBlocked()) return false;
      const normalized = normalizeTextAndMentionAttachments({
        text: payload.text,
        attachments: buildOutgoingAttachments(
          composerWorkspaceAttachment.userAttachmentsOnly(payload.attachments),
        ),
      });
      const normalizedText = normalized.text;
      const outgoingAttachments = normalized.attachments;
      if (handleSubmittedCommand(normalizedText, outgoingAttachments)) return true;
      if (rejectQuotedSlashCommand(normalizedText, outgoingAttachments)) return false;
      if (tryExplicitRoute({ text: normalizedText, attachments: outgoingAttachments }, true)) {
        return false;
      }
      return queueMessage(normalizedText, outgoingAttachments);
    },
    [
      buildOutgoingAttachments,
      handleSubmittedCommand,
      hasPendingAttachmentWork,
      isBurstBlocked,
      isHandoffLocked,
      mainControlRoute,
      queueMessage,
      rejectQuotedSlashCommand,
      tryExplicitRoute,
    ],
  );

  const handleCommandKeyPress = useCallback(
    (event: ComposerKeyPressEvent) => {
      if (autocompleteRef.current?.onKeyPress(event)) return true;
      const recalledText = recall.handleKeyPress(event, () =>
        selectAgentSentMessages(useSessionStore.getState().sessions[serverId], agentId),
      );
      if (recalledText === null) return false;
      event.preventDefault();
      replaceUserInput(recalledText);
      return true;
    },
    [agentId, recall, replaceUserInput, serverId],
  );

  const cancelButtonStyle = useCallback(
    (state: PressableStateCallbackType) =>
      buildCancelButtonStyle(state.pressed, isConnected, isCancellingAgent),
    [isConnected, isCancellingAgent],
  );

  const isVoiceSwitching = voice?.isVoiceSwitching ?? false;
  const voiceButtonDisabled = !isConnected || isVoiceSwitching;
  const realtimeVoiceButtonStyle = useCallback(
    (state: PressableStateCallbackType & { hovered?: boolean }) =>
      buildRealtimeVoiceButtonStyle(state.pressed, voiceButtonDisabled),
    [voiceButtonDisabled],
  );

  const activeActionContent = useMemo(
    () => (
      <ComposerCancelButton
        discGlyphSize={discGlyphSize}
        cancelButtonStyle={cancelButtonStyle}
        handleCancelAgent={handleCancelAgent}
        isConnected={isConnected}
        isCancellingAgent={isCancellingAgent}
        agentInterruptKeys={agentInterruptKeys}
        t={t}
      />
    ),
    [
      agentInterruptKeys,
      discGlyphSize,
      cancelButtonStyle,
      handleCancelAgent,
      isCancellingAgent,
      isConnected,
      t,
    ],
  );

  const voiceModeContent = useMemo(
    () =>
      offersVoiceMode({
        isVoiceModeForAgent,
        hasAgent,
        isAgentRunning,
        showVoice: mode.showVoice,
      }) ? (
        <View style={styles.rightControls}>
          <ComposerVoiceModeButton
            glyph={toolbarGlyph}
            handleToggleRealtimeVoice={handleToggleRealtimeVoice}
            isConnected={isConnected}
            isVoiceSwitching={isVoiceSwitching}
            realtimeVoiceButtonStyle={realtimeVoiceButtonStyle}
            voiceToggleKeys={voiceToggleKeys}
            t={t}
          />
        </View>
      ) : null,
    [
      toolbarGlyph,
      handleToggleRealtimeVoice,
      hasAgent,
      isAgentRunning,
      isConnected,
      isVoiceModeForAgent,
      isVoiceSwitching,
      mode.showVoice,
      realtimeVoiceButtonStyle,
      t,
      voiceToggleKeys,
    ],
  );

  const beforeVoiceContent = useMemo(
    () =>
      hasAgent ? (
        <View style={styles.contextWindowMeterSlot}>
          <ContextWindowMeter
            serverId={serverId}
            agentId={agentId}
            maxTokens={agentState.contextWindowMaxTokens}
            usedTokens={agentState.contextWindowUsedTokens}
            totalCostUsd={agentState.totalCostUsd}
            sessionMetrics={agentState.sessionMetrics}
            toolbarRing={TOOLBAR_RINGS[controlSizing]}
          />
        </View>
      ) : null,
    [
      hasAgent,
      serverId,
      agentId,
      agentState.contextWindowMaxTokens,
      agentState.contextWindowUsedTokens,
      agentState.totalCostUsd,
      agentState.sessionMetrics,
      controlSizing,
    ],
  );

  const hasGithubAttachment = useMemo(
    () =>
      selectedAttachments.some(
        (attachment) =>
          attachment.kind === "forge_change_request" ||
          attachment.kind === "forge_issue" ||
          attachment.kind === "github_pr" ||
          attachment.kind === "github_issue",
      ),
    [selectedAttachments],
  );
  // Composer stays mounted for each focused agent, so avoid a forge CLI call
  // until the forge-specific picker or attachment presentation is visible.
  const { forge } = useCheckoutPrStatusQuery({
    serverId,
    cwd,
    enabled: isConnected && cwd.trim().length > 0 && (isGithubPickerOpen || hasGithubAttachment),
  });
  const forgePresentation = useMemo(() => getForgePresentation(forge), [forge]);

  const githubSearchQueryTrimmed = githubSearchQuery.trim();
  const githubSearchResultsQuery = useForgeSearchQuery({
    client,
    serverId,
    cwd,
    query: githubSearchQueryTrimmed,
    supportsForgeSearch,
    enabled: resolveGithubSearchEnabled(isGithubPickerOpen, isConnected, cwd),
  });

  const githubSearchItemsRaw = githubSearchResultsQuery.data?.items;
  const githubSearchItems = useMemo(() => githubSearchItemsRaw ?? [], [githubSearchItemsRaw]);
  const githubSearchOptions: ComboboxOption[] = useMemo(
    () =>
      githubSearchItems.map((item) => {
        const presentation = getForgePresentation(item.forge ?? "github");
        const numberPrefix =
          item.kind === "change_request"
            ? presentation.numberPrefix
            : presentation.issueNumberPrefix;
        return {
          id: `${item.kind}:${item.number}`,
          label: `${numberPrefix}${item.number} ${item.title}`,
          description: githubSearchQueryTrimmed,
        };
      }),
    [githubSearchItems, githubSearchQueryTrimmed],
  );

  const attachmentMenuItems = useMemo<AttachmentMenuItem[]>(() => {
    const items: AttachmentMenuItem[] = [
      {
        id: "image",
        label: t("composer.attachments.addImage"),
        icon: <ThemedImageIcon size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePickImage();
        },
      },
    ];
    if (isNative) {
      items.push({
        id: "paste-image",
        label: t("composer.attachments.pasteImage"),
        icon: <ThemedClipboardPaste size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePasteImage();
        },
      });
    }
    items.push(
      {
        id: "github",
        label: t("composer.attachments.addIssueOrPr", {
          context: forgePresentation.changeRequestContext,
        }),
        icon: renderForgeAttachmentIcon(forgePresentation.icon),
        onSelect: () => {
          setIsGithubPickerOpen(true);
        },
      },
      ...pluginAttachments.menuItems,
      {
        id: "file",
        label: t("composer.attachments.addFile"),
        icon: <ThemedPaperclip size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePickFile();
        },
      },
    );
    if (allowsDraftTools) {
      items.push({
        id: "stash-text",
        label: t("composer.burst.stashText", { defaultValue: "Stash draft text" }),
        icon: <ThemedFileText size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handleStashText();
        },
      });
      if (stashedText !== undefined) {
        items.push({
          id: "restore-text",
          label: t("composer.burst.restoreText", { defaultValue: "Restore stashed text" }),
          icon: <ThemedClipboardPaste size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
          onSelect: () => {
            void handleRestoreStash();
          },
        });
      }
    }
    return items;
  }, [
    allowsDraftTools,
    forgePresentation,
    handlePasteImage,
    handlePickFile,
    handlePickImage,
    handleRestoreStash,
    handleStashText,
    pluginAttachments.menuItems,
    stashedText,
    t,
  ]);

  const handleToggleGithubItem = useCallback(
    (item: ForgeSearchItem) => {
      const nextAttachments = toggleForgeAttachmentFromPicker({
        current: attachments,
        item,
        markForgeAttachmentRemoved: (attachment) =>
          forgeAutoAttachRef.current?.markForgeAttachmentRemoved(attachment),
      });
      setSelectedAttachments(nextAttachments);
      setIsGithubPickerOpen(false);
      setGithubSearchQuery("");
    },
    [attachments, setSelectedAttachments, setGithubSearchQuery, setIsGithubPickerOpen],
  );

  const leftContent = useMemo(() => {
    const controls = renderLeftContent({
      agentControls,
      agentId,
      serverId,
      focusInput,
      isCompactLayout,
      showAgentControls: mode.showAgentControls,
      showToolbar: !isFullscreen,
    });
    return controls ? (
      <ComposerInputProvider value={composerInput}>{controls}</ComposerInputProvider>
    ) : null;
  }, [
    agentControls,
    agentId,
    composerInput,
    focusInput,
    isCompactLayout,
    isFullscreen,
    mode.showAgentControls,
    serverId,
  ]);

  const handleAttachButtonRef = useCallback((node: View | null) => {
    attachButtonRef.current = node;
  }, []);

  const handleSelectionChange = useCallback(
    (selection: { start: number; end: number }) => {
      // During composition the DOM caret can advance before the text edit is committed.
      if (
        !isWeb ||
        messageInputRef.current?.getInputSnapshot().text === lastMentionSyncTextRef.current
      ) {
        lastSelectionRef.current = selection;
      }
      if (isWeb) {
        cursorPublication.stage(selection.start);
      } else {
        cursor.setState(selection.start);
      }
    },
    [cursorPublication, cursor],
  );

  const handleFocusChange = useCallback(
    (focused: boolean) => {
      setIsMessageInputFocused(focused);
      if (focused) {
        onAttentionInputFocus?.();
      }
    },
    [onAttentionInputFocus],
  );

  const handleLightboxClose = useCallback(() => {
    setLightboxMetadata(null);
  }, []);
  const lightboxSource = useMemo<ImageLightboxSource | null>(
    () => (lightboxMetadata ? { type: "attachment", metadata: lightboxMetadata } : null),
    [lightboxMetadata],
  );

  const handleGithubPickerOpenChange = useCallback(
    (open: boolean) => {
      setIsGithubPickerOpen(open);
      if (!open) {
        setGithubSearchQuery("");
      }
    },
    [setGithubSearchQuery],
  );

  const renderGithubPickerOption = useCallback(
    ({ option, active }: { option: ComboboxOption; selected: boolean; active: boolean }) => {
      const item = findForgeItemByOption(githubSearchItems, option.id);
      if (!item) {
        return <View key={option.id} />;
      }
      const selected = isAttachmentSelectedForForgeItem(selectedAttachments, item);
      return (
        <GithubPickerOption
          key={option.id}
          testID={`composer-github-option-${option.id}`}
          label={option.label}
          selected={selected}
          active={active}
          item={item}
          onToggle={handleToggleGithubItem}
        />
      );
    },
    [githubSearchItems, selectedAttachments, handleToggleGithubItem],
  );

  // Fullscreen fills the dock slot: the chain down to the input stretches and drops
  // the inline padding, which the fullscreen presentation supplies itself.
  const inputAreaContainerStyle = useMemo(
    () => [
      styles.inputAreaContainer,
      isComposerLocked && styles.inputAreaLocked,
      isFullscreen && styles.inputAreaFullscreen,
    ],
    [isComposerLocked, isFullscreen],
  );
  const inputAreaContentStyle = useMemo(
    () => [styles.inputAreaContent, isFullscreen && styles.fullscreenFill],
    [isFullscreen],
  );
  const messageInputContainerStyle = useMemo(
    () => [styles.messageInputContainer, isFullscreen && styles.fullscreenFill],
    [isFullscreen],
  );

  const attachmentTray = useMemo(
    () =>
      renderAttachmentTray({
        serverId,
        selectedAttachments: isFullscreen
          ? selectedAttachments.filter(({ kind }) => kind === "quote")
          : selectedAttachments,
        replyContext,
        pendingFiles: isFullscreen ? [] : pendingFiles,
        isComposerLocked,
        handleOpenAttachment,
        handleRemoveAttachment,
        handleToggleMentionIdentity,
        labels: {
          openImage: t("composer.attachments.openImage"),
          removeImage: t("composer.attachments.removeImage"),
          removeFile: t("composer.attachments.removeFile"),
          openGithub: (kind: string, numberLabel: string) =>
            t("composer.attachments.openGithub", { kind, number: numberLabel }),
          removeGithub: (kind: string, numberLabel: string) =>
            t("composer.attachments.removeGithub", { kind, number: numberLabel }),
        },
      }),
    [
      handleOpenAttachment,
      handleRemoveAttachment,
      handleToggleMentionIdentity,
      isComposerLocked,
      isFullscreen,
      replyContext,
      serverId,
      selectedAttachments,
      pendingFiles,
      t,
    ],
  );

  const queueList = useMemo(
    () =>
      renderQueueTrack({
        queuedMessages,
        handleEditQueuedMessage,
        handleSendQueuedNow,
        editLabel: t("composer.attachments.editQueuedMessage"),
        sendNowLabel: t("composer.attachments.sendQueuedMessageNow"),
      }),
    [handleEditQueuedMessage, handleSendQueuedNow, queuedMessages, t],
  );

  const autocompleteConfiguration = useMemo(
    () => ({
      setUserInput: replaceUserInput,
      serverId,
      agentId,
      draft: commandDraft,
      canExecuteClientSlashCommand: buildOutgoingAttachments(attachments).length === 0,
      allowSideChat,
      onSelectEntityMention: handleSelectEntityMention,
      onClientSlashCommand: runClientSlashCommand,
      pluginClientSlashCommands,
    }),
    [
      replaceUserInput,
      allowSideChat,
      serverId,
      agentId,
      commandDraft,
      buildOutgoingAttachments,
      attachments,
      handleSelectEntityMention,
      runClientSlashCommand,
      pluginClientSlashCommands,
    ],
  );

  // Route unsupported decision attachments through submit so it can explain the attachment error.
  const canQueue =
    !topicQueue?.target.decisionContext ||
    buildOutgoingAttachments(attachments).every((attachment) => attachment.kind === "quote");
  const isSubmitLoadingVisible =
    isProcessing ||
    isSubmitLoading ||
    isUploadingFile ||
    hasAttachmentWork ||
    pendingNativeImagePastes > 0 ||
    burstLocked;
  const isSubmitDisabled =
    handoffInputLocked ||
    isSubmitLoadingVisible ||
    ((waitForForgeAutoAttachOnSubmit || usesBurstSend) && isForgeResolving);

  // Disable drops while submitting/uploading: the submit path clears and restores attachments,
  // so a drop in that window would be lost or land on a locked draft. `disabled` hides the
  // backdrop and rejects the drop atomically, instead of accepting a drop with no feedback.
  useFileDrop(
    {
      onFiles: burstAvailable ? undefined : addImages,
      onGenericFiles: handleFilesDropped,
      onWorkspaceFile: handleWorkspaceFileDropped,
    },
    { disabled: handoffInputLocked || isSubmitLoadingVisible },
  );

  // Focusing the composer on a touch screen raises the on-screen keyboard over the conversation.
  const messageInputAutoFocus = autoFocus && isDesktopWebBreakpoint && hasFinePointer;
  const burstToggle = useMemo(
    () =>
      burstAvailable ? (
        <BurstToggle
          enabled={burstEnabled}
          disabled={isSubmitDisabled}
          onChange={handleToggleBurst}
          segmentCount={burstSegments.length}
        />
      ) : null,
    [burstAvailable, burstEnabled, burstSegments.length, handleToggleBurst, isSubmitDisabled],
  );
  let visibleSendError: string | null = null;
  if (typeof sendError === "string") {
    visibleSendError = sendError;
  } else if (
    sendError &&
    queuedMessages.some((item) => item.id === sendError.queuedId && item.reportReplyUncertainty)
  ) {
    visibleSendError = sendError.message;
  }
  const displayError = submitBlockReason || externalError || burstError || visibleSendError;
  const sendErrorNode = useMemo(() => {
    if (!displayError && !recoveredPaste) return null;
    return (
      <>
        {displayError ? (
          <Alert variant="error" size="sm" description={displayError} testID="composer-error" />
        ) : null}
        {recoveredPaste ? (
          <Alert
            variant="warning"
            size="sm"
            description={t("composer.attachments.pastedTextNotAttached", {
              defaultValue: "Clipboard text could not be attached.",
            })}
            testID="composer-pasted-text-recovery"
          >
            <Button
              variant="ghost"
              size="sm"
              disabled={isSubmitDisabled || hasPendingPermission}
              onPress={handleRecoverTextPaste}
            >
              {t("composer.attachments.insertPastedText", { defaultValue: "Insert as text" })}
            </Button>
          </Alert>
        ) : null}
      </>
    );
  }, [
    displayError,
    handleRecoverTextPaste,
    hasPendingPermission,
    isSubmitDisabled,
    recoveredPaste,
    t,
  ]);
  const githubEmptyText = githubSearchResultsQuery.isFetching
    ? t("composer.github.searching")
    : t("composer.github.noResults");

  return (
    <>
      <ComposerKeyboardRegistration
        handlerId={keyboardHandlerIdRef.current}
        messageInputRef={messageInputRef}
        isAgentRunning={isAgentRunning}
        isCancellingAgent={isCancellingAgent}
        isConnected={isConnected}
        handleCancelAgent={handleCancelAgent}
        focusMessageInputForKeyboardAction={focusMessageInputForKeyboardAction}
        isMessageInputFocused={isMessageInputFocused}
      />
      <View
        style={
          isFullscreen ? animatedStaticStyles.fullscreenContainer : animatedStaticStyles.container
        }
      >
        <AttachmentLightbox source={lightboxSource} onClose={handleLightboxClose} />
        {/* Input area */}
        <View
          style={inputAreaContainerStyle}
          dataSet={isFullscreen ? undefined : CHAT_COLUMN_RAIL_DATASET}
        >
          <View style={inputAreaContentStyle}>
            {isFullscreen && attachmentTray ? (
              <View style={styles.fullscreenQuoteTray}>{attachmentTray}</View>
            ) : null}
            {isFullscreen ? null : queueList}
            {!isFullscreen && sendErrorNode}
            {routePreview.preview ? (
              <MainControlRouteRecommendations
                recommendations={routePreview.preview.recommendations.filter(({ target }) =>
                  mainControlRoute?.resolveTarget(target),
                )}
                onSelect={handleRecommendedRoute}
                onDismiss={routePreview.dismiss}
              />
            ) : null}
            {!isFullscreen && burstEnabled && (
              <BurstTray
                key={burstScope}
                boxes={burstBoxes}
                destination={burstDestination}
                onSelectDestination={handleSelectBurstDestination}
                segments={burstSegments}
                canUndo={canUndoBurst}
                disabled={isSubmitDisabled}
                onEdit={handleEditBurst}
                onRemove={handleRemoveBurst}
                onClear={handleClearBurst}
                onUndo={handleUndoBurst}
                onRestoreText={stashedText === undefined ? undefined : handleRestoreStash}
              />
            )}

            <ComposerAutocompleteBinding
              text={textSource}
              cursor={cursor}
              recall={recall}
              inputRef={messageInputRef}
              anchorStyle={messageInputContainerStyle}
              show={mode.showAutocomplete && !isFullscreen}
              ref={autocompleteRef}
              configuration={autocompleteConfiguration}
            >
              <ComposerForgeBinding
                text={textSource}
                configuration={forgeConfiguration}
                ref={forgeAutoAttachRef}
                onResolvingChange={handleForgeResolvingChange}
              />

              {/* MessageInput handles everything: text, dictation, attachments, all buttons */}
              <RenderProfile id="MessageInput">
                <StableMessageInput
                  ref={messageInputRef}
                  editingSession={editingSession}
                  submissionError={sendErrorNode}
                  value={textSource.getSnapshot()}
                  onChangeText={setUserInput}
                  onSubmit={handleSubmit}
                  burst={burstInput}
                  burstToggle={burstToggle}
                  hasExternalContent={hasExternalContent}
                  allowEmptySubmit={allowEmptySubmit}
                  submitButtonAccessibilityLabel={submitButtonAccessibilityLabel}
                  submitButtonTestID={submitButtonTestID}
                  submitIcon={submitIcon}
                  isSubmitDisabled={isSubmitDisabled || Boolean(submitBlockReason)}
                  isSubmitLoading={isSubmitLoadingVisible}
                  preserveHeightOnSubmit={
                    usesBurstSend || hostTopicQueueEnabled || submitBehavior === "preserve-and-lock"
                  }
                  attachments={selectedAttachments}
                  cwd={cwd}
                  attachmentMenuItems={attachmentMenuItems}
                  onAttachButtonRef={handleAttachButtonRef}
                  onAddImages={addImages}
                  onPasteWebImages={burstAvailable ? handleWebPasteImages : undefined}
                  onPasteWebFiles={allowsDraftTools ? handleWebPasteFiles : undefined}
                  onPasteWebText={allowsDraftTools ? handleWebTextPaste : undefined}
                  onRecallQueued={allowsDraftTools ? handleRecallQueued : undefined}
                  hasPendingAttachmentWork={hasPendingAttachmentWork}
                  onPasteImages={handleNativePasteImages}
                  client={client}
                  isReadyForDictation={isDictationReady}
                  placeholder={messagePlaceholder}
                  autoFocus={messageInputAutoFocus}
                  autoFocusKey={`${serverId}:${agentId}:${autoFocusKey ?? ""}`}
                  disabled={handoffInputLocked || isSubmitLoading || burstLocked}
                  leftContent={leftContent}
                  beforeVoiceContent={beforeVoiceContent}
                  voiceModeContent={voiceModeContent}
                  activeActionContent={isAgentRunning ? activeActionContent : null}
                  voiceServerId={serverId}
                  voiceAgentId={agentId}
                  isAgentRunning={isAgentRunning && !hostTopicQueueEnabled}
                  defaultSendBehavior={activeSendBehavior}
                  sendShortcut={appSettings.sendShortcut}
                  onQueue={
                    canQueue && !hostTopicQueueEnabled && !usesBurstSend ? handleQueue : undefined
                  }
                  onKeyPress={handleCommandKeyPress}
                  onSelectionChange={handleSelectionChange}
                  onFocusChange={handleFocusChange}
                  onUserInputActivity={onComposerUserActivity}
                  onHeightChange={onComposerHeightChange}
                  inputWrapperStyle={inputWrapperStyle}
                  attachmentSlot={isFullscreen ? undefined : attachmentTray}
                  inputMode={inputMode}
                  readOnly={readOnly}
                  textReplacement={textReplacement}
                  submitLabel={
                    hostTopicQueueEnabled ? t("topicWorkbench.control.queueSubmit") : submitLabel
                  }
                />
              </RenderProfile>
              <Combobox
                options={githubSearchOptions}
                value=""
                onSelect={noop}
                keepOpenOnSelect
                searchable
                searchPlaceholder={t("composer.github.searchPlaceholder", {
                  context: forgePresentation.changeRequestContext,
                })}
                title={t("composer.github.title", {
                  context: forgePresentation.changeRequestContext,
                })}
                open={isGithubPickerOpen}
                onOpenChange={handleGithubPickerOpenChange}
                onSearchQueryChange={setGithubSearchQuery}
                desktopPlacement="top-start"
                anchorRef={attachButtonRef}
                emptyText={githubEmptyText}
                renderOption={renderGithubPickerOption}
              />
              {pluginAttachments.picker}
            </ComposerAutocompleteBinding>
          </View>
        </View>
      </View>
    </>
  );
}

const animatedStaticStyles = RNStyleSheet.create({
  container: {
    flexDirection: "column",
    // Propagate the viewport's height constraint down to the scrolling input.
    flexShrink: 1,
    position: "relative",
  },
  fullscreenContainer: {
    flexDirection: "column",
    flex: 1,
    minHeight: 0,
    position: "relative",
  },
});

const styles = StyleSheet.create((theme: Theme) => ({
  borderSeparator: {
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.border,
  },
  inputAreaContainer: {
    flexShrink: 1,
    position: "relative",
    minHeight: FOOTER_HEIGHT,
    marginHorizontal: "auto",
    alignItems: "center",
    width: "100%",
    overflow: "visible",
    paddingHorizontal: theme.spacing[4],
  },
  inputAreaLocked: {
    opacity: 0.6,
  },
  inputAreaFullscreen: {
    flex: 1,
    minHeight: 0,
    alignItems: "stretch",
    paddingHorizontal: 0,
  },
  fullscreenFill: {
    flex: 1,
    minHeight: 0,
    maxWidth: "100%",
  },
  inputAreaContent: {
    flexShrink: 1,
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    gap: theme.spacing[3],
  },
  messageInputContainer: {
    flexShrink: 1,
    position: "relative",
    width: "100%",
    gap: theme.spacing[3],
  },
  cancelButton: {
    ...toolbarSlot(),
    alignItems: "center",
    justifyContent: "center",
  },
  cancelButtonDisc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.palette.red[600],
    alignItems: "center",
    justifyContent: "center",
  },
  rightControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: TOOLBAR_CONTROL_GAP,
  },
  contextWindowMeterSlot: {
    ...toolbarSlot(),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  voiceModeDisc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    alignItems: "center",
    justifyContent: "center",
  },
  realtimeVoiceButton: {
    ...toolbarSlot(),
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  realtimeVoiceButtonActive: {
    backgroundColor: theme.colors.palette.green[600],
    borderColor: theme.colors.palette.green[800],
  },
  discPressed: {
    opacity: 0.7,
  },
  fullscreenQuoteTray: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
  },
  attachmentSlotStack: {
    width: "100%",
    flexDirection: "column",
    gap: theme.spacing[2],
  },
  attachmentTray: {
    flexDirection: "row",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  queueTrack: {
    flexDirection: "column",
    gap: theme.spacing[2],
  },
  queueItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    gap: theme.spacing[2],
  },
  queueText: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  queueActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  queueActionButton: {
    width: 32,
    height: 32,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  queueSendButton: {
    backgroundColor: theme.colors.accent,
  },
})) as unknown as Record<string, object>;

const ThemedAttachmentSpinner = withUnistyles(LoadingSpinner);
const ThemedPencil = withUnistyles(Pencil);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedCircleDot = withUnistyles(CircleDot);
const ThemedAudioLines = withUnistyles(AudioLines);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedClipboardPaste = withUnistyles(ClipboardPaste);
const ThemedFileText = withUnistyles(FileText);
const ThemedUser = withUnistyles(User);
const ThemedUsers = withUnistyles(Users);
const ThemedArrowLeftRight = withUnistyles(ArrowLeftRight);
const iconForegroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const iconAccentForegroundMapping = (theme: Theme) => ({ color: theme.colors.accentForeground });

function renderForgeAttachmentIcon(icon: string): ReactElement {
  return (
    <ForgeBrandIcon iconKind={icon} size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />
  );
}

const githubPrPillIcon = (
  <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const githubIssuePillIcon = (
  <ThemedCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const filePillIcon = <ThemedFileText size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />;
const mentionPersonPillIcon = (
  <ThemedUser size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const mentionGroupPillIcon = (
  <ThemedUsers size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const mentionIdentitySwitchIcon = (
  <ThemedArrowLeftRight size={12} uniProps={iconForegroundMutedMapping} />
);

const pendingFilePillIcon = (
  <ThemedAttachmentSpinner size={18} uniProps={iconForegroundMutedMapping} />
);

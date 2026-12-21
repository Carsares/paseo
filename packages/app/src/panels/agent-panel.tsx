import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { classifyMainControlRouteDraft } from "@getpaseo/client";
import {
  parseServerInfoStatusPayload,
  type MutableDaemonConfig,
  type ServerInfoStatusPayload,
  type WorkspaceTaskSummary,
} from "@getpaseo/protocol/messages";
import type { MainControlRouteScope } from "@/composer/main-control-route";
import { useWorkspaceTasks, workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { daemonConfigQueryKey, fastRouteModelKey } from "@/data/daemon-config";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import {
  matchTopicControl,
  topicWriteGuard,
  topicControlCanWrite,
  useTopicControlObservation,
  type TopicControlObservation,
  type UnlocatedPermission,
  type WatchUnlocatedPermission,
} from "@/agent-stream/topic-card/topic-control-observation";
import {
  resolveTopicRoute,
  useVerifiedTopicRoute,
  type ResolvedTopicRoute,
} from "@/agent-stream/topic-card/topic-control-actions";
import { buildTopicControlSelectionKey } from "@/stores/topic-stream-view-store";
import { upsertBoundSubagentReportQuote, type QueuedTopicReply } from "@/composer/actions";
import { getHostRuntimeStore, isHostRuntimeConnected } from "@/runtime/host-runtime";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  getParentAddressFromLabels,
  isMainControlAgent,
  WORKSPACE_MAIN_ROLE,
} from "@getpaseo/protocol/agent-labels";
import type { TFunction } from "i18next";
import { SquarePen } from "lucide-react-native";
import { AgentLimitRecovery } from "./agent-limit-recovery";
import { TopicControlTransportNotice } from "@/agent-stream/topic-card/topic-control-surface";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import {
  buildTopicAgentKey,
  type ActiveTopicReplyTarget,
  useTopicStreamViewStore,
} from "@/stores/topic-stream-view-store";
import {
  compactTopicReplyDraftKey,
  deliverQueuedTopicReply,
  finishTopicSubmission,
  isTopicComposerDraftSubmitting,
  resolveReplyComposerDraftKey,
  rememberTopicSubmission,
  resolveTopicBurstRecipient,
  resolveTopicReplyRoute,
  type TopicReplyControl,
  submitActiveTopicReply,
} from "@/agent-stream/topic-card/submit-topic-reply";
import type {
  BurstTopicDelivery,
  MessagePayload,
  ResolveBurstTopicDelivery,
} from "@/composer/types";
import React, {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { shallow, useShallow } from "zustand/shallow";
import { create } from "zustand";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { TimelineQuoteTargetContext } from "@/agent-stream/source-header";
import { useAgentStreamTail } from "@/agent-stream/use-agent-stream-tail";
import {
  AgentStreamView,
  renderPendingPermissionsNode,
  type AgentStreamViewHandle,
} from "@/agent-stream/view";
import { AgentDurableItems, useAgentDurableReminders } from "@/durable-items/card";
import { CHAT_COLUMN_RAIL_DATASET, ChatColumnRailSurface } from "@/chat-rail";
import {
  ArchivedAgentCallout,
  type ArchivedAgentUnarchiveResult,
} from "@/components/archived-agent-callout";
import { getAgentPanelCopy } from "@/i18n/domains/agent-panel";
import { useKeyboardActionDispatcher } from "@/keyboard/keyboard-action-dispatcher-context";
import { ComposerDock } from "@/composer/dock";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppActivelyFocused, useAppVisible } from "@/hooks/use-app-visible";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  TopicViewportReadCapContext,
  type TopicViewportReadCap,
} from "@/agent-stream/topic-card/use-topic-viewport-read";
import {
  captureWorkspaceEntryReadSnapshot,
  clearWorkspaceEntryReadSnapshot,
  hydrateWorkspaceEntryReadSnapshot,
  type WorkspaceEntryReadSnapshot,
} from "@/components/sidebar/sidebar-unread-conclusions";
import { useWorkspaceTopicReadState, workspaceTopicReadQueryKey } from "@/topic-read/queries";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import { RetainedChatContent } from "./retained-chat-content";
import { Composer } from "@/composer";
import type { ComposerReplyContext } from "@/composer/quote-card";
import { isHandoffInputLocked } from "@/composer/handoff-input-lock";
import { AgentCommandsProvider } from "@/agent-commands";
import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "@/composer/editing-session";
import {
  resolveComposerTrackControlClearance,
  resolveComposerTrackTailClearance,
} from "@/composer/pill-styles";
import { getActiveMessageSubmissions } from "@/composer/submission/model";
import {
  RewindCommandCenterRegistration,
  RewindComposerRestoreProvider,
} from "@/components/rewind";
import { usePendingRewindFileRecovery } from "@/components/rewind/use-rewind-agent-mutation";
import { ToastApiProvider } from "@/contexts/toast-context";
import { useAgentDescriptor } from "@/agent-presentation";
import {
  ComposerQuoteProvider,
  type ComposerQuoteTarget,
} from "@/assistant-selection-copy/composer-quote";
import {
  useToastHost,
  type DismissToastById,
  type ToastApi,
  type ToastState,
} from "@/components/toast-host";
import { createQuoteAttachment } from "@/attachments/quote";
import {
  buildDecisionRecoveryScope,
  recoverPersistedDecisionDraftsForComposer,
  useDecisionRecoveryStore,
  useDraftStore,
} from "@/stores/draft-store";
import type {
  ComposerAttachment,
  QuoteTopicSourceMetadata,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import { useBurstDraft } from "@/composer/burst/model";
import { useWorkspaceAttachmentScopeKey } from "@/attachments/workspace-attachments-store";
import { COMPACT_CONTENT_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { useAgentAttentionClear } from "@/hooks/use-agent-attention-clear";
import { buildSideChatDraftSetup, openSideChatDraft } from "@/hooks/use-fork-agent";
import { useAgentInputDraft, type AgentInputDraft } from "@/composer/draft/input-draft";
import {
  type AgentScreenAgent,
  type AgentScreenContinuity,
  type AgentScreenMissingState,
  type AgentScreenViewState,
  useAgentScreenStateMachine,
  type AgentScreenReadySyncState,
} from "@/hooks/use-agent-screen-state-machine";
import { useQueryClient } from "@tanstack/react-query";
import { TopicEmptyState, useTopicWorkspace } from "@/panels/topic-empty-state";
import { hostSupportsFeature, useHostFeature } from "@/runtime/host-features";
import { applyTopicAnchorToCache, useWorkspaceTopicEntries } from "@/topic-threads/queries";
import { isAgentArchiving, useArchiveAgent } from "@/hooks/use-archive-agent";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { reconcileMissingAgentStateWithPresentAgent } from "@/panels/agent-panel-load-state";
import { TimelineSyncStatus } from "@/timeline/sync-status";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import type { PaneHost } from "@/panels/panel-manifest";
import { useAgentFactsLine } from "@/panels/agent-facts-line";
import { PaneSubtitle } from "@/panels/pane-subtitle";
import { definePanel } from "@/panels/panel-registry";
import { RenderProfile } from "@/utils/render-profiler";
import { buildDraftPanelDescriptor } from "@/panels/draft-panel-descriptor";
import {
  type HostRuntimeConnectionStatus,
  useHostRuntimeClient,
  useHostRuntimeConnectionStatus,
  useHostRuntimeIsConnected,
  useHostRuntimeLastError,
  useHosts,
} from "@/runtime/host-runtime";
import {
  deriveRouteBottomAnchorIntent,
  deriveRouteBottomAnchorRequest,
} from "@/screens/agent/agent-ready-screen-bottom-anchor";
import { WorkspaceDraftComposer } from "@/composer/draft/workspace-tab";
import { type DraftConversation, useDraftTimeline } from "@/composer/draft/timeline";
import { AgentTracks } from "@/panels/agent-tracks";
import type { CanSubmitComposer } from "@/plugins/buttons/model";
import { OverlayDismissalScope } from "@/components/ui/overlay-dismissal";
import { ParentAgentCallout, useParentAgentId } from "@/subagents/parent";
import { isWorkspaceRootAgent } from "@/subagents/workspace-root-agent";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { buildDraftStoreKey, generateDraftId } from "@/stores/draft-keys";
import { selectHostFeature } from "@/runtime/host-features";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  selectAgentTimelineState,
  selectAgentTimelineTurnPresentation,
  type Agent,
  useSessionStore,
} from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openWorkspaceChanges } from "@/workspace-tabs/open-supporting-view";
import { useSettings } from "@/hooks/use-settings";
import type { Theme } from "@/styles/theme";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import type { ViewedTimelineStatus, ViewedTimelineUiBridge } from "@/timeline/viewed-timeline-sync";
import { getInitDeferred, getInitKey } from "@/utils/agent-initialization";
import { derivePendingPermissionKey, normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import { buildDraftAgentSetup, type ClientSlashCommand } from "@/client-slash-commands";
import { getSideChatSourceAgentId } from "@/subagents/close-tab-policy";

interface ChatAgentStateShape {
  serverId: string | null;
  id: string | null;
  provider?: Agent["provider"];
  status: Agent["status"] | null;
  cwd: string | null;
  workspaceId?: string;
  capabilities?: Agent["capabilities"];
  currentModeId?: Agent["currentModeId"];
  model?: Agent["model"];
  thinkingOptionId?: Agent["thinkingOptionId"];
  runtimeInfo?: Agent["runtimeInfo"];
  options?: Agent["options"];
  subagentDraftOptions?: Agent["subagentDraftOptions"];
  controls?: Agent["controls"];
  lastError?: Agent["lastError"] | null;
}

interface ChatAgentSelectedState extends ChatAgentStateShape {
  archivedAt: Date | null;
  requiresAttention: boolean;
  attentionReason: Agent["attentionReason"] | null;
  attentionTimestampMs: number | null;
  attentionTimestampIso: string | null;
}

function resolveChatAgentFromSession(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string | undefined,
): Agent | null {
  if (!agentId) return null;
  const session = state.sessions[serverId];
  return session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null;
}

function isSideChatMainAgent(agent: Agent | null, workspaceId: string, serverId: string): boolean {
  return Boolean(
    agent &&
    isWorkspaceRootAgent(agent, workspaceId) &&
    isMainControlAgent(agent) &&
    !agent.parentAgentId &&
    !getParentAddressFromLabels(agent.labels, serverId),
  );
}

function readViewedTimelineError(input: {
  agentId: string | undefined;
  status: ViewedTimelineStatus;
  sync: ViewedTimelineUiBridge | null;
}): string | null {
  if (!input.agentId || input.status !== "error" || !input.sync) return null;
  return input.sync.getAgentTimelineError(input.agentId);
}

const EMPTY_CHAT_AGENT_STATE: ChatAgentSelectedState = {
  serverId: null,
  id: null,
  status: null,
  cwd: null,
  lastError: null,
  archivedAt: null,
  requiresAttention: false,
  attentionReason: null,
  attentionTimestampMs: null,
  attentionTimestampIso: null,
};

function selectChatAgentState(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string | undefined,
): ChatAgentSelectedState {
  const agent = resolveChatAgentFromSession(state, serverId, agentId);
  if (!agent) return EMPTY_CHAT_AGENT_STATE;
  const rawAttentionMs = agent.attentionTimestamp?.getTime() ?? Number.NaN;
  const attentionTimestampIso =
    agent.attentionTimestamp && Number.isFinite(rawAttentionMs) && rawAttentionMs > 0
      ? agent.attentionTimestamp.toISOString()
      : null;
  return {
    serverId: agent.serverId,
    id: agent.id,
    provider: agent.provider,
    status: agent.status,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    capabilities: agent.capabilities,
    currentModeId: agent.currentModeId,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    runtimeInfo: agent.runtimeInfo,
    options: agent.options,
    subagentDraftOptions: agent.subagentDraftOptions,
    controls: agent.controls,
    lastError: agent.lastError ?? null,
    archivedAt: agent.archivedAt ?? null,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestampMs: (agent.attentionTimestamp ?? agent.updatedAt)?.getTime() ?? null,
    attentionTimestampIso,
  };
}

function buildChatAgentFromState(
  state: ChatAgentStateShape,
  projectPlacement: Agent["projectPlacement"] | null,
): AgentScreenAgent | null {
  if (!state.serverId || !state.id || !state.status || !state.cwd) {
    return null;
  }
  return {
    serverId: state.serverId,
    id: state.id,
    provider: state.provider,
    status: state.status,
    cwd: state.cwd,
    workspaceId: state.workspaceId,
    capabilities: state.capabilities,
    currentModeId: state.currentModeId,
    model: state.model,
    thinkingOptionId: state.thinkingOptionId,
    runtimeInfo: state.runtimeInfo,
    options: state.options,
    subagentDraftOptions: state.subagentDraftOptions,
    controls: state.controls,
    lastError: state.lastError ?? null,
    projectPlacement,
  };
}

function AgentLoadErrorView({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <View style={styles.container} testID="agent-load-error">
      <View style={styles.errorContainer}>
        <Text style={styles.errorText}>{t("agentPanel.states.failedToLoad")}</Text>
        <Text style={styles.statusText}>{message}</Text>
        <View style={styles.errorAction}>
          <Button variant="secondary" onPress={onRetry} testID="agent-load-error-retry">
            {t("common.actions.retry")}
          </Button>
        </View>
      </View>
    </View>
  );
}

/** A draft has no agent to wait for; an agent shows its loading and error states until ready. */
function renderConversationNonReadyView(args: {
  draft: DraftConversation | null;
  agentId: string | undefined;
  cwd: string | null;
  viewState: AgentScreenViewState;
  effectiveAgent: AgentScreenAgent | null;
  t: TFunction;
  onRetryLoad: () => void;
}): React.ReactElement | null {
  if (args.draft) {
    return null;
  }
  const nonReadyView = renderChatAgentNonReadyView(args);
  if (nonReadyView) {
    return nonReadyView;
  }
  invariant(args.agentId, "agent id is defined when agent content is ready");
  invariant(args.effectiveAgent, "effectiveAgent is defined when the non-ready view is absent");
  invariant(args.cwd, "agent cwd is defined when agent content is ready");
  return null;
}

function renderChatAgentNonReadyView(args: {
  viewState: AgentScreenViewState;
  effectiveAgent: AgentScreenAgent | null;
  t: TFunction;
  onRetryLoad: () => void;
}): React.ReactElement | null {
  const { viewState, effectiveAgent, t, onRetryLoad } = args;
  if (viewState.tag === "not_found") {
    return (
      <View style={styles.container} testID="agent-not-found">
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>{t("agentPanel.states.notFound")}</Text>
        </View>
      </View>
    );
  }
  if (viewState.tag === "error") {
    return <AgentLoadErrorView message={viewState.message} onRetry={onRetryLoad} />;
  }
  if (viewState.tag === "boot" || !effectiveAgent) {
    return (
      <View style={styles.container} testID="agent-loading">
        <View style={styles.errorContainer}>
          <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
        </View>
      </View>
    );
  }
  return null;
}

function shouldStoreFetchedAgentInActiveDirectory(agent: Agent): boolean {
  return !agent.archivedAt && Boolean(agent.projectPlacement);
}

type FetchAgentResult = Awaited<ReturnType<DaemonClient["fetchAgent"]>>;

function storeFetchedAgentDetail(input: {
  serverId: string;
  result: NonNullable<FetchAgentResult>;
}): Agent {
  const normalized = normalizeAgentSnapshot(input.result.agent, input.serverId);
  const hydrated: Agent = applyLegacyDaemonWorkspaceOwnership({
    serverId: input.serverId,
    agent: {
      ...normalized,
      projectPlacement: input.result.project,
    },
  });
  const store = useSessionStore.getState();

  if (shouldStoreFetchedAgentInActiveDirectory(hydrated)) {
    getHostRuntimeStore().acceptAgentSnapshot(input.serverId, hydrated);
  } else {
    store.setAgentDetails(input.serverId, (previous) => {
      const next = new Map(previous);
      next.set(hydrated.id, hydrated);
      return next;
    });
  }

  store.setPendingPermissions(input.serverId, (previous) => {
    const next = new Map(previous);
    for (const [key, pending] of next.entries()) {
      if (pending.agentId === hydrated.id) {
        next.delete(key);
      }
    }
    for (const request of hydrated.pendingPermissions) {
      const key = derivePendingPermissionKey(hydrated.id, request);
      next.set(key, { key, agentId: hydrated.id, request });
    }
    return next;
  });

  return hydrated;
}

type ConversationTarget = Extract<WorkspaceTabTarget, { kind: "agent" } | { kind: "draft" }>;

/** The agent a conversation shows; a draft has none until its first prompt creates one. */
function resolveConversationAgentId(target: ConversationTarget): string | undefined {
  return target.kind === "agent" ? target.agentId.trim() || undefined : undefined;
}

/**
 * Drafts and agents render through one chain so the timeline stays mounted when the draft's
 * first prompt creates the agent and the tab retargets. The agent gates are idle for a draft.
 */
export function AgentConversationPanel() {
  const { serverId, workspaceId, tabId, target, openFileInWorkspace } = usePaneContext();
  const { isInteractive } = usePaneFocus();
  invariant(
    target.kind === "agent" || target.kind === "draft",
    "AgentConversationPanel requires an agent or draft target",
  );

  return (
    <RetainedChatContent>
      <AgentPanelContent
        serverId={serverId}
        workspaceId={workspaceId}
        target={target}
        isPaneFocused={isInteractive}
        onOpenWorkspaceFile={openFileInWorkspace}
      />
      {target.kind === "agent" ? (
        <OriginalPermissionSheet
          serverId={serverId}
          workspaceId={workspaceId}
          tabId={tabId}
          agentId={target.agentId}
          active={isInteractive}
        />
      ) : null}
    </RetainedChatContent>
  );
}

export const agentPanelRegistration = definePanel("agent", {
  component: AgentConversationPanel,
  useDescriptor: useAgentDescriptor,
});

export function useDraftPanelDescriptor(
  target: { kind: "draft"; draftId: string },
  context: { serverId: string },
) {
  const createDescriptorState = useCreateFlowStore(
    useShallow((state) => {
      const pending = state.pendingByDraftId[target.draftId];
      if (pending?.serverId !== context.serverId || pending.lifecycle !== "active") {
        return {
          isCreating: false,
          pendingPrompt: null,
        };
      }
      return {
        isCreating: true,
        pendingPrompt: pending.text,
      };
    }),
  );

  return buildDraftPanelDescriptor({
    ...createDescriptorState,
    icon: SquarePen,
  });
}

const EMPTY_STREAM_ITEMS: StreamItem[] = [];
const EMPTY_MESSAGE_SUBMISSIONS = [] as const;
const EMPTY_PENDING_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_PENDING_PERMISSION_LIST: PendingPermission[] = [];

type RouteBottomAnchorRequest = ReturnType<typeof deriveRouteBottomAnchorRequest>;

function findActiveCreateHandoff(input: {
  pendingByDraftId: ReturnType<typeof useCreateFlowStore.getState>["pendingByDraftId"];
  serverId: string;
  agentId?: string;
}): boolean {
  if (!input.agentId) {
    return false;
  }
  return Object.values(input.pendingByDraftId).some(
    (pending) =>
      pending.lifecycle === "sent" &&
      pending.serverId === input.serverId &&
      pending.agentId === input.agentId,
  );
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isNotFoundErrorMessage(message: string): boolean {
  return /agent not found|not found/i.test(message);
}

type AgentLookupState =
  | { tag: "idle" }
  | { tag: "loading" }
  | { tag: "not_found"; message: string }
  | { tag: "error"; message: string };

function AgentPanelContent({
  serverId,
  workspaceId,
  target,
  isPaneFocused,
  onOpenWorkspaceFile,
}: {
  serverId: string;
  workspaceId: string;
  target: ConversationTarget;
  isPaneFocused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const { t } = useTranslation();
  const resolvedAgentId = resolveConversationAgentId(target);
  const resolvedServerId = serverId.trim() || undefined;
  const daemons = useHosts();
  const runtimeServerId = resolvedServerId ?? "";
  const runtimeClient = useHostRuntimeClient(runtimeServerId);
  const runtimeIsConnected = useHostRuntimeIsConnected(runtimeServerId);
  const runtimeConnectionStatus = useHostRuntimeConnectionStatus(runtimeServerId);
  const runtimeLastError = useHostRuntimeLastError(runtimeServerId);
  const hasCachedAgent = useSessionStore((state) => {
    if (!resolvedServerId || !resolvedAgentId) return false;
    const session = state.sessions[resolvedServerId];
    return Boolean(
      session?.agents.has(resolvedAgentId) || session?.agentDetails.has(resolvedAgentId),
    );
  });

  const connectionServerId = resolvedServerId ?? null;
  const daemon = connectionServerId
    ? (daemons.find((entry) => entry.serverId === connectionServerId) ?? null)
    : null;
  const serverLabel =
    daemon?.label ?? connectionServerId ?? t("agentPanel.unavailable.selectedHost");
  const isUnknownDaemon = Boolean(connectionServerId && !daemon);
  const connectionStatus: HostRuntimeConnectionStatus =
    isUnknownDaemon && runtimeConnectionStatus === "connecting"
      ? "offline"
      : runtimeConnectionStatus;
  const lastConnectionError = runtimeLastError;

  if (target.kind === "agent" && (!resolvedServerId || (!runtimeClient && !hasCachedAgent))) {
    return (
      <AgentSessionUnavailableState
        serverLabel={serverLabel}
        connectionStatus={connectionStatus}
        lastError={lastConnectionError}
        isUnknownDaemon={isUnknownDaemon}
        t={t}
      />
    );
  }

  return (
    <AgentPanelBody
      serverId={resolvedServerId ?? serverId}
      workspaceId={workspaceId}
      target={target}
      isPaneFocused={isPaneFocused}
      client={runtimeClient}
      isConnected={runtimeIsConnected}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
    />
  );
}

function AgentPanelBody({
  serverId,
  workspaceId,
  target,
  isPaneFocused,
  client,
  isConnected,
  onOpenWorkspaceFile,
}: {
  serverId: string;
  workspaceId: string;
  target: ConversationTarget;
  isPaneFocused: boolean;
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const { t } = useTranslation();
  const agentId = resolveConversationAgentId(target);
  const supportsTopic = useHostFeature(serverId, "topicWorkbenchV1");
  const isMainBeforeFirstQuestion = useSessionStore((state) => {
    if (!supportsTopic) return false;
    const agent = resolveChatAgentFromSession(state, serverId, agentId);
    return Boolean(
      agent &&
      agent.status === "closed" &&
      !agent.lastUserMessageAt &&
      !agent.archivedAt &&
      isWorkspaceRootAgent(agent, workspaceId) &&
      isMainControlAgent(agent),
    );
  });
  const [openTopicConversation, setOpenTopicConversation] = useState<string>();
  const askFirstTopicQuestion = useCallback(() => setOpenTopicConversation(agentId), [agentId]);
  const { workspace: topicWorkspace, isLoading: isLoadingTopicWorkspace } = useTopicWorkspace({
    serverId,
    workspaceId,
    client,
    enabled: isMainBeforeFirstQuestion && isConnected,
  });
  const { isArchivingAgent: _isArchivingAgent } = useArchiveAgent();
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  const projectPlacement = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      if (!agentId) {
        return null;
      }
      const session = state.sessions[serverId];
      return (
        session?.agents?.get(agentId)?.projectPlacement ??
        session?.agentDetails?.get(agentId)?.projectPlacement ??
        null
      );
    },
    (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
  );
  const agentState = useSessionStore(
    useShallow((state) => selectChatAgentState(state, serverId, agentId)),
  );
  const [lookupState, setLookupState] = useState<AgentLookupState>({ tag: "idle" });
  const lookupAttemptTokenRef = useRef(0);
  const retryAgentLookup = useCallback(() => setLookupState({ tag: "idle" }), []);

  useEffect(() => {
    lookupAttemptTokenRef.current += 1;
    setLookupState({ tag: "idle" });
  }, [agentId, serverId]);

  useEffect(() => {
    if (!agentId) {
      return;
    }
    if (agentState.id) {
      if (lookupState.tag !== "idle") {
        setLookupState({ tag: "idle" });
      }
      return;
    }
    if (!client || !isConnected || !hasSession) {
      return;
    }
    if (lookupState.tag === "loading" || lookupState.tag === "not_found") {
      return;
    }

    setLookupState({ tag: "loading" });
    const attemptToken = ++lookupAttemptTokenRef.current;

    client
      .fetchAgent({ agentId })
      .then((result) => {
        if (attemptToken !== lookupAttemptTokenRef.current) {
          return;
        }
        if (!result) {
          setLookupState({
            tag: "not_found",
            message: `Agent not found: ${agentId}`,
          });
          return;
        }

        storeFetchedAgentDetail({ serverId, result });
        setLookupState({ tag: "idle" });
        return;
      })
      .catch((error) => {
        if (attemptToken !== lookupAttemptTokenRef.current) {
          return;
        }
        const message = toErrorMessage(error);
        if (isNotFoundErrorMessage(message)) {
          setLookupState({ tag: "not_found", message });
          return;
        }
        setLookupState({ tag: "error", message });
      });
  }, [agentId, agentState.id, client, hasSession, isConnected, lookupState.tag, serverId]);

  if (lookupState.tag === "not_found") {
    return (
      <View style={styles.container} testID="agent-not-found">
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>{t("agentPanel.states.notFound")}</Text>
        </View>
      </View>
    );
  }

  if (lookupState.tag === "error") {
    return <AgentLoadErrorView message={lookupState.message} onRetry={retryAgentLookup} />;
  }

  const agent: AgentScreenAgent | null =
    agentState.serverId && agentState.id && agentState.status && agentState.cwd
      ? {
          serverId: agentState.serverId,
          id: agentState.id,
          provider: agentState.provider,
          status: agentState.status,
          cwd: agentState.cwd,
          workspaceId: agentState.workspaceId,
          capabilities: agentState.capabilities,
          currentModeId: agentState.currentModeId,
          model: agentState.model,
          thinkingOptionId: agentState.thinkingOptionId,
          runtimeInfo: agentState.runtimeInfo,
          options: agentState.options,
          controls: agentState.controls,
          lastError: agentState.lastError ?? null,
          projectPlacement,
        }
      : null;

  if (
    (target.kind === "agent" && !agent) ||
    (isMainBeforeFirstQuestion && isLoadingTopicWorkspace)
  ) {
    return (
      <View style={styles.container} testID="agent-loading">
        <View style={styles.errorContainer}>
          <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
        </View>
      </View>
    );
  }

  if (
    isMainBeforeFirstQuestion &&
    agentId &&
    topicWorkspace?.topic?.mainAgentId === agentId &&
    openTopicConversation !== agentId
  ) {
    return <TopicEmptyState workspace={topicWorkspace} onAsk={askFirstTopicQuestion} />;
  }

  return (
    <ChatAgentContent
      serverId={serverId}
      workspaceId={workspaceId}
      target={target}
      isPaneFocused={isPaneFocused}
      client={client}
      isConnected={isConnected}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
    />
  );
}

function useSuppressTopicFocusClear(
  serverId: string,
  workspaceId: string,
  agentId: string | undefined,
): boolean {
  const isTopicMainControl = useSessionStore((state) => {
    const workspace = selectWorkspace(state, serverId, workspaceId);
    if (!workspace?.topic) return false;
    const agent = resolveChatAgentFromSession(state, serverId, agentId);
    return Boolean(agent && isWorkspaceRootAgent(agent, workspaceId) && isMainControlAgent(agent));
  });
  const supportsTopicReadState = useHostFeature(serverId, "workspaceTopicReadState");
  const supportsTopicReadEntries = useHostFeature(serverId, "workspaceTopicReadEntries");
  return isTopicMainControl && (supportsTopicReadState || supportsTopicReadEntries);
}

interface EntryReadSessionState {
  snapshot: WorkspaceEntryReadSnapshot;
  clearedKeys: Set<string>;
  inFlight: boolean;
  lastAttemptToken: string | null;
}

function isTopicReadQueriesReady(input: {
  useTopicRead: boolean;
  entriesSupported: boolean;
  hasSnapshot: boolean;
  isLoading: boolean;
  topicReadStatus: string | undefined;
  topicEntriesStatus: string | undefined;
  topicEntriesFetchStatus: string | undefined;
}): boolean {
  if (!input.useTopicRead) return true;
  if (input.entriesSupported) {
    return input.hasSnapshot && !input.isLoading && input.topicReadStatus !== "error";
  }
  return (
    input.hasSnapshot &&
    !input.isLoading &&
    input.topicReadStatus !== "error" &&
    input.topicEntriesStatus !== "error" &&
    input.topicEntriesFetchStatus !== "fetching"
  );
}

function hasPendingEntryReadTargets(session: EntryReadSessionState): boolean {
  return (
    session.snapshot.topicTargets.some((target) => !session.clearedKeys.has(target.key)) ||
    session.snapshot.agentTargets.some((target) => !session.clearedKeys.has(target.key))
  );
}

function createEntryReadSession(snapshot: WorkspaceEntryReadSnapshot): EntryReadSessionState {
  return {
    snapshot,
    clearedKeys: new Set(),
    inFlight: false,
    lastAttemptToken: null,
  };
}

const WorkspaceEntryReadContext = createContext<{
  sessionRef: React.RefObject<EntryReadSessionState | null>;
  settledSession: EntryReadSessionState | null;
  setSettledSession: (session: EntryReadSessionState) => void;
} | null>(null);

export function WorkspaceEntryReadProvider({
  serverId,
  workspaceId,
  active,
  children,
}: {
  serverId: string;
  workspaceId: string;
  active: boolean;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  // The session follows the workspace activation across all its tabs and panes.
  const sessionRef = useRef<EntryReadSessionState | null>(null);
  const [settledSession, setSettledSession] = useState<EntryReadSessionState | null>(null);
  useLayoutEffect(() => {
    if (!active || !workspaceId) return;
    const state = useSessionStore.getState();
    const session = state.sessions[serverId];
    const workspace = selectWorkspace(state, serverId, workspaceId);
    if (
      workspace?.topic?.mainAgentId &&
      hostSupportsFeature(session?.serverInfo, "workspaceTopicReadEntries")
    ) {
      // Entry-backed Main Control workspaces never auto-clear cold history on workspace entry.
      sessionRef.current = null;
      return;
    }
    const snapshot = captureWorkspaceEntryReadSnapshot({ serverId, workspaceId, queryClient });
    if (
      snapshot.topicMainAgentId &&
      queryClient.getQueryState(
        workspaceTopicEntriesQueryKey(serverId, workspaceId, snapshot.topicMainAgentId),
      )?.fetchStatus === "fetching"
    ) {
      snapshot.topicReadSnapshotLoaded = false;
    }
    sessionRef.current = createEntryReadSession(snapshot);
    return () => {
      sessionRef.current = null;
    };
  }, [active, queryClient, serverId, workspaceId]);
  const value = useMemo(
    () => ({ sessionRef, settledSession, setSettledSession }),
    [sessionRef, settledSession],
  );
  return (
    <WorkspaceEntryReadContext.Provider value={value}>
      {children}
    </WorkspaceEntryReadContext.Provider>
  );
}

function useWorkspaceEntrySession(input: {
  serverId: string;
  workspaceId: string;
  agentId: string | undefined;
  isWorkspaceFocused: boolean;
  isAgentDataReady: boolean;
  topicEntriesFetching: boolean;
}) {
  const {
    serverId,
    workspaceId,
    agentId,
    isWorkspaceFocused,
    isAgentDataReady,
    topicEntriesFetching,
  } = input;
  const queryClient = useQueryClient();
  const workspaceEntry = useContext(WorkspaceEntryReadContext);
  const localEntryRef = useRef<EntryReadSessionState | null>(null);
  const [localSettledSession, setLocalSettledSession] = useState<EntryReadSessionState | null>(
    null,
  );
  const hasWorkspaceEntry = workspaceEntry !== null;

  useEffect(() => {
    if (hasWorkspaceEntry) return;
    if (!isWorkspaceFocused || !workspaceId) {
      localEntryRef.current = null;
      return;
    }
    if (
      localEntryRef.current?.snapshot.serverId === serverId &&
      localEntryRef.current.snapshot.workspaceId === workspaceId
    ) {
      return;
    }
    const snapshot = captureWorkspaceEntryReadSnapshot({
      serverId,
      workspaceId,
      queryClient,
      activeAgentId: agentId,
      isAgentDataReady,
    });
    if (topicEntriesFetching) snapshot.topicReadSnapshotLoaded = false;
    localEntryRef.current = createEntryReadSession(snapshot);
  }, [
    agentId,
    hasWorkspaceEntry,
    isAgentDataReady,
    isWorkspaceFocused,
    queryClient,
    serverId,
    topicEntriesFetching,
    workspaceId,
  ]);

  return (
    workspaceEntry ?? {
      sessionRef: localEntryRef,
      settledSession: localSettledSession,
      setSettledSession: setLocalSettledSession,
    }
  );
}

function useTopicReadCacheSubscription(input: {
  queryClient: ReturnType<typeof useQueryClient>;
  enabled: boolean;
  entriesSupported: boolean;
  serverId: string;
  workspaceId: string;
  mainAgentId: string | null;
}): number {
  const { queryClient, enabled, entriesSupported, serverId, workspaceId, mainAgentId } = input;
  const [queryCacheRevision, setQueryCacheRevision] = useState(0);

  useEffect(() => {
    if (!enabled || !mainAgentId) return;
    return queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "updated" && type !== "removed") return;
      const [prefix, qServerId, qWorkspaceId, qMainAgentId] = query.queryKey;
      const isTopicQuery = entriesSupported
        ? prefix === "workspace-topic-read"
        : prefix === "workspace-topic-read" || prefix === "workspace-topic-entries";
      if (
        isTopicQuery &&
        qServerId === serverId &&
        qWorkspaceId === workspaceId &&
        qMainAgentId === mainAgentId
      ) {
        setQueryCacheRevision((value) => value + 1);
      }
    });
  }, [enabled, entriesSupported, mainAgentId, queryClient, serverId, workspaceId]);

  return queryCacheRevision;
}

function useLegacyWorkspaceEntryClearEffect(input: {
  disabled: boolean;
  serverId: string;
  workspaceId: string;
  agentId: string | undefined;
  queryClient: ReturnType<typeof useQueryClient>;
  sessionRef: React.RefObject<EntryReadSessionState | null>;
  setSettledSession: (session: EntryReadSessionState) => void;
  isConnected: boolean;
  isPaneFocused: boolean;
  isPaneVisible: boolean;
  isWorkspaceFocused: boolean;
  isAppActivelyFocused: boolean;
  isAgentDataReady: boolean;
  isTopicReadReady: boolean;
  isWorkspaceContentReady: boolean;
  historySyncGeneration: number;
  topicReadRevision: number | null;
  queryCacheRevision: number;
}) {
  const {
    disabled,
    serverId,
    workspaceId,
    agentId,
    queryClient,
    sessionRef,
    setSettledSession,
    isConnected,
    isPaneFocused,
    isPaneVisible,
    isWorkspaceFocused,
    isAppActivelyFocused,
    isAgentDataReady,
    isTopicReadReady,
    isWorkspaceContentReady,
    historySyncGeneration,
    topicReadRevision,
    queryCacheRevision,
  } = input;

  useEffect(() => {
    if (disabled || !isWorkspaceFocused || !isPaneFocused) return;
    const activeSession = sessionRef.current;
    if (
      !activeSession ||
      activeSession.snapshot.serverId !== serverId ||
      activeSession.snapshot.workspaceId !== workspaceId
    ) {
      return;
    }
    if (!activeSession.snapshot.topicReadSnapshotLoaded && isTopicReadReady && isAgentDataReady) {
      activeSession.snapshot = hydrateWorkspaceEntryReadSnapshot(activeSession.snapshot, {
        queryClient,
        activeAgentId: agentId,
      });
      activeSession.lastAttemptToken = null;
    }
    if (!isWorkspaceContentReady || !activeSession.snapshot.topicReadSnapshotLoaded) return;

    if (!hasPendingEntryReadTargets(activeSession)) {
      setSettledSession(activeSession);
      return;
    }
    if (activeSession.inFlight || !isPaneVisible || !isAppActivelyFocused) return;

    const attemptToken = JSON.stringify([
      isConnected,
      isAppActivelyFocused,
      historySyncGeneration,
      topicReadRevision,
      queryCacheRevision,
    ]);
    if (activeSession.lastAttemptToken === attemptToken) return;

    activeSession.inFlight = true;
    activeSession.lastAttemptToken = attemptToken;
    void clearWorkspaceEntryReadSnapshot({
      snapshot: activeSession.snapshot,
      queryClient,
      alreadyClearedKeys: activeSession.clearedKeys,
    }).then(
      (result) => {
        for (const key of result.clearedKeys) activeSession.clearedKeys.add(key);
        for (const key of result.skippedKeys) activeSession.clearedKeys.add(key);
        activeSession.inFlight = false;
        if (result.failedKeys.length === 0 && sessionRef.current === activeSession) {
          setSettledSession(activeSession);
        }
        return undefined;
      },
      () => {
        activeSession.inFlight = false;
        return undefined;
      },
    );
  }, [
    agentId,
    disabled,
    historySyncGeneration,
    isAgentDataReady,
    isAppActivelyFocused,
    isConnected,
    isPaneFocused,
    isPaneVisible,
    isTopicReadReady,
    isWorkspaceContentReady,
    isWorkspaceFocused,
    queryCacheRevision,
    queryClient,
    serverId,
    sessionRef,
    setSettledSession,
    topicReadRevision,
    workspaceId,
  ]);
}

function useWorkspaceTopicReadReadiness(input: {
  queryClient: ReturnType<typeof useQueryClient>;
  serverId: string;
  workspaceId: string;
  isPaneVisible: boolean;
}) {
  const { queryClient, serverId, workspaceId, isPaneVisible } = input;
  const workspaceTopicMainAgentId = useSessionStore(
    (state) => selectWorkspace(state, serverId, workspaceId)?.topic?.mainAgentId ?? null,
  );
  const supportsTopicReadState = useHostFeature(serverId, "workspaceTopicReadState");
  const supportsTopicReadEntries = useHostFeature(serverId, "workspaceTopicReadEntries");
  const useTopicRead =
    Boolean(workspaceTopicMainAgentId) && (supportsTopicReadState || supportsTopicReadEntries);
  const topicReadState = useWorkspaceTopicReadState(
    serverId,
    workspaceId,
    useTopicRead ? workspaceTopicMainAgentId : null,
    isPaneVisible && useTopicRead,
  );
  const useTopicReadEntries = Boolean(workspaceTopicMainAgentId) && topicReadState.entriesSupported;
  const queryCacheRevision = useTopicReadCacheSubscription({
    queryClient,
    enabled: useTopicRead,
    entriesSupported: useTopicReadEntries,
    serverId,
    workspaceId,
    mainAgentId: workspaceTopicMainAgentId,
  });

  const topicReadQueryState =
    useTopicRead && workspaceTopicMainAgentId
      ? queryClient.getQueryState(
          workspaceTopicReadQueryKey(serverId, workspaceId, workspaceTopicMainAgentId),
        )
      : undefined;
  const topicEntriesQueryState =
    useTopicRead && !useTopicReadEntries && workspaceTopicMainAgentId
      ? queryClient.getQueryState(
          workspaceTopicEntriesQueryKey(serverId, workspaceId, workspaceTopicMainAgentId),
        )
      : undefined;
  const isTopicReadReady = isTopicReadQueriesReady({
    useTopicRead,
    entriesSupported: useTopicReadEntries,
    hasSnapshot: topicReadState.snapshot !== null,
    isLoading: topicReadState.isLoading,
    topicReadStatus: topicReadQueryState?.status,
    topicEntriesStatus: topicEntriesQueryState?.status,
    topicEntriesFetchStatus: topicEntriesQueryState?.fetchStatus,
  });

  return {
    useTopicRead,
    useTopicReadEntries,
    isTopicReadReady,
    topicEntriesFetching: topicEntriesQueryState?.fetchStatus === "fetching",
    topicReadRevision: topicReadState.snapshot?.revision ?? null,
    queryCacheRevision,
  };
}

function useWorkspaceEntryAutoRead(input: {
  serverId: string;
  workspaceId: string;
  agentId: string | undefined;
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  isPaneFocused: boolean;
  isPaneVisible: boolean;
  isAgentDataReady: boolean;
  isViewReady: boolean;
  hasTimelineSyncError: boolean;
  historySyncGeneration: number;
}): TopicViewportReadCap {
  const {
    serverId,
    workspaceId,
    agentId,
    client,
    isConnected,
    isPaneFocused,
    isPaneVisible,
    isAgentDataReady,
    isViewReady,
    hasTimelineSyncError,
    historySyncGeneration,
  } = input;
  const queryClient = useQueryClient();
  const isAppActivelyFocused = useAppActivelyFocused();
  const {
    useTopicRead,
    useTopicReadEntries,
    isTopicReadReady,
    topicEntriesFetching,
    topicReadRevision,
    queryCacheRevision,
  } = useWorkspaceTopicReadReadiness({
    queryClient,
    serverId,
    workspaceId,
    isPaneVisible,
  });

  const isWorkspaceContentReady =
    Boolean(client && isConnected && isAgentDataReady) &&
    isViewReady &&
    !hasTimelineSyncError &&
    isTopicReadReady;

  const { isWorkspaceFocused } = usePaneFocus();
  const { sessionRef, settledSession, setSettledSession } = useWorkspaceEntrySession({
    serverId,
    workspaceId,
    agentId,
    isWorkspaceFocused: useTopicReadEntries ? false : isWorkspaceFocused,
    isAgentDataReady,
    topicEntriesFetching,
  });

  useLegacyWorkspaceEntryClearEffect({
    disabled: useTopicReadEntries,
    serverId,
    workspaceId,
    agentId,
    queryClient,
    sessionRef,
    setSettledSession,
    isConnected,
    isPaneFocused,
    isPaneVisible,
    isWorkspaceFocused,
    isAppActivelyFocused,
    isAgentDataReady,
    isTopicReadReady,
    isWorkspaceContentReady,
    historySyncGeneration,
    topicReadRevision,
    queryCacheRevision,
  });

  const currentSession = sessionRef.current;
  const legacySettled =
    settledSession === currentSession &&
    settledSession?.snapshot.serverId === serverId &&
    settledSession?.snapshot.workspaceId === workspaceId;
  return useMemo<TopicViewportReadCap>(
    () => ({
      active: useTopicRead,
      ready:
        isWorkspaceContentReady && isWorkspaceFocused && (useTopicReadEntries || legacySettled),
      topicsByKey: null,
    }),
    [isWorkspaceContentReady, isWorkspaceFocused, legacySettled, useTopicRead, useTopicReadEntries],
  );
}

function readAgentViewSyncFlags(
  viewState: AgentScreenViewState,
  visibilityCatchUpStatus: ViewedTimelineStatus,
) {
  const readySync = viewState.tag === "ready" ? viewState.sync : null;
  return {
    effectiveAgent: viewState.tag === "ready" ? viewState.agent : null,
    hasTimelineSyncError: visibilityCatchUpStatus === "error" || readySync?.status === "sync_error",
    showHistorySyncOverlay: readySync?.status === "catching_up" && readySync.ui === "overlay",
    showHistorySyncError: readySync?.status === "sync_error",
    isRetryingHistorySync: readySync?.status === "sync_error" && readySync.isRetrying,
  };
}

function ChatAgentContent({
  serverId,
  workspaceId,
  target,
  isPaneFocused,
  client,
  isConnected,
  onOpenWorkspaceFile,
}: {
  serverId: string;
  workspaceId: string;
  target: ConversationTarget;
  isPaneFocused: boolean;
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const { t } = useTranslation();
  const { tabId } = usePaneContext();
  const agentId = resolveConversationAgentId(target);
  const isPaneVisible = useRetainedPanelActive();
  const { api: toastApi, toast: toastState, dismiss: dismissToast } = useToastHost();
  const { isArchivingAgent } = useArchiveAgent();
  const streamViewRef = useRef<AgentStreamViewHandle>(null);
  const initAttemptTokenRef = useRef(0);
  const routeBottomAnchorRequestRef = useRef<{
    routeKey: string;
    reason: "initial-entry" | "resume";
  } | null>(null);
  const agentState = useSessionStore(
    useShallow((state) => selectChatAgentState(state, serverId, agentId)),
  );
  const projectPlacement = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      if (!agentId) {
        return null;
      }
      const session = state.sessions[serverId];
      return (
        session?.agents?.get(agentId)?.projectPlacement ??
        session?.agentDetails?.get(agentId)?.projectPlacement ??
        null
      );
    },
    (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
  );
  const isInitializingFromMap = useSessionStore((state) =>
    agentId ? (state.sessions[serverId]?.initializingAgents?.get(agentId) ?? false) : false,
  );
  const historySyncGeneration = useSessionStore(
    (state) => state.sessions[serverId]?.historySyncGeneration ?? 0,
  );
  const replicaTimelineStatus = useSessionStore((state) =>
    agentId
      ? selectAgentTimelineState(state.sessions[serverId], agentId).status
      : ("cold" as const),
  );
  const hasAppliedAuthoritativeHistory = replicaTimelineStatus === "synced";
  const agentHistorySyncGeneration = useSessionStore((state) =>
    agentId ? (state.sessions[serverId]?.agentHistorySyncGeneration?.get(agentId) ?? -1) : -1,
  );
  const viewedTimelineSync = useSessionStore(
    (state) => state.sessions[serverId]?.viewedTimelineSync ?? null,
  );
  const subscribeToVisibilityCatchUp = useCallback(
    (listener: () => void) => viewedTimelineSync?.subscribe(listener) ?? (() => {}),
    [viewedTimelineSync],
  );
  const readTimelineStatus = useCallback((): ViewedTimelineStatus => {
    if (!agentId) return "ready";
    // Until the owner is published nothing has confirmed this chat, so its check has not begun.
    return viewedTimelineSync?.getAgentTimelineStatus(agentId) ?? "checking";
  }, [agentId, viewedTimelineSync]);
  const timelineStatus = useSyncExternalStore(
    subscribeToVisibilityCatchUp,
    readTimelineStatus,
    readTimelineStatus,
  );
  const visibilityCatchUpStatus = isPaneVisible ? timelineStatus : "ready";
  const visibilityCatchUpError = readViewedTimelineError({
    agentId,
    status: visibilityCatchUpStatus,
    sync: viewedTimelineSync,
  });
  const hasActiveCreateHandoff = useCreateFlowStore((state) =>
    findActiveCreateHandoff({ pendingByDraftId: state.pendingByDraftId, serverId, agentId }),
  );
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  const [missingAgentState, setMissingAgentState] = useState<AgentScreenMissingState>({
    kind: "idle",
  });

  const hasHydratedHistoryBefore =
    hasAppliedAuthoritativeHistory || replicaTimelineStatus === "painted";

  const focusRequest = useWorkspaceLayoutStore((state) => {
    const request = state.focusRequest;
    return request?.workspaceKey === `${serverId}:${workspaceId}` && request.tabId === tabId
      ? request
      : null;
  });
  const reportAttentionError = useCallback(
    (error: unknown) => {
      toastApi.error(toErrorMessage(error));
    },
    [toastApi],
  );
  const suppressTopicFocusClear = useSuppressTopicFocusClear(serverId, workspaceId, agentId);
  const supportsGuardedAttentionClear = useHostFeature(serverId, "teamConclusionAttention");
  const isAgentDataReady = agentHistorySyncGeneration === historySyncGeneration;
  const attentionController = useAgentAttentionClear({
    agentId,
    workspaceId,
    client,
    isConnected,
    isAgentDataReady: isAgentDataReady && visibilityCatchUpStatus !== "error",
    requiresAttention: agentState.requiresAttention,
    attentionReason: agentState.attentionReason,
    attentionTimestampMs: agentState.attentionTimestampMs,
    attentionTimestampIso: agentState.attentionTimestampIso,
    supportsGuardedAttentionClear,
    isScreenFocused: isPaneFocused,
    focusRequest,
    suppressFocusClear: suppressTopicFocusClear,
    suppressAutoFocusClear: Boolean(workspaceId),
    onError: reportAttentionError,
  });
  const isArchivingCurrentAgent = Boolean(agentId && isArchivingAgent({ serverId, agentId }));

  const isInitializing = agentId ? isInitializingFromMap : false;
  const isHistorySyncing = useMemo(() => {
    if (!agentId || !isInitializing) {
      return false;
    }
    const initKey = getInitKey(serverId, agentId);
    return Boolean(getInitDeferred(initKey));
  }, [agentId, isInitializing, serverId]);
  const needsAuthoritativeSync = useMemo(() => {
    if (!agentId) {
      return false;
    }
    return agentHistorySyncGeneration < historySyncGeneration;
  }, [agentHistorySyncGeneration, agentId, historySyncGeneration]);

  const agent = useMemo<AgentScreenAgent | null>(
    () => buildChatAgentFromState(agentState, projectPlacement),
    [agentState, projectPlacement],
  );
  const continuity = useMemo<AgentScreenContinuity>(() => {
    if (!hasActiveCreateHandoff || !agentId) {
      return { kind: "none" };
    }
    return {
      kind: "optimistic-create",
      agent: {
        serverId,
        id: agentId,
        status: "running",
        cwd: agent?.cwd ?? ".",
        projectPlacement: agent?.projectPlacement ?? null,
      },
    };
  }, [agent, agentId, hasActiveCreateHandoff, serverId]);

  const viewState = useAgentScreenStateMachine({
    routeKey: `${serverId}:${agentId ?? ""}`,
    input: {
      agent: agent ?? null,
      isArchived: agentState.archivedAt !== null,
      missingAgentState,
      isConnected,
      isArchivingCurrentAgent,
      isHistorySyncing,
      needsAuthoritativeSync,
      visibilityCatchUpStatus,
      visibilityCatchUpError,
      continuity,
      hasHydratedHistoryBefore,
    },
  });

  const {
    effectiveAgent,
    hasTimelineSyncError,
    showHistorySyncOverlay,
    showHistorySyncError,
    isRetryingHistorySync,
  } = readAgentViewSyncFlags(viewState, visibilityCatchUpStatus);
  const topicViewportReadCap = useWorkspaceEntryAutoRead({
    serverId,
    workspaceId,
    agentId,
    client,
    isConnected,
    isPaneFocused,
    isPaneVisible,
    isAgentDataReady: target.kind === "draft" ? true : isAgentDataReady,
    isViewReady: target.kind === "draft" ? true : viewState.tag === "ready",
    hasTimelineSyncError,
    historySyncGeneration,
  });
  const routeEntryKey = agentId ? `${serverId}:${agentId}` : null;
  routeBottomAnchorRequestRef.current = deriveRouteBottomAnchorIntent({
    cachedIntent: routeBottomAnchorRequestRef.current,
    routeKey: routeEntryKey,
    hasAppliedAuthoritativeHistoryAtEntry: hasAppliedAuthoritativeHistory,
  });
  const routeBottomAnchorRequest = useMemo(
    () =>
      deriveRouteBottomAnchorRequest({
        intent: routeBottomAnchorRequestRef.current,
        effectiveAgentId: effectiveAgent?.id ?? null,
      }),
    [effectiveAgent?.id],
  );

  const handleComposerHeightChange = useCallback(
    (_height: number) => {
      if (!agentId) {
        return;
      }
      streamViewRef.current?.prepareForViewportChange();
    },
    [agentId],
  );

  const handleMessageSent = useCallback(() => {
    if (!agentId) {
      return;
    }
    streamViewRef.current?.scrollToBottom("message-sent");
  }, [agentId]);

  const handleMessageSubmitStart = useCallback(
    () => streamViewRef.current?.beginMessageSubmit(),
    [],
  );

  const handleComposerUserActivity = useCallback(() => {
    streamViewRef.current?.notifyComposerUserEngagement();
  }, []);

  const retryAgentLoad = useCallback(() => {
    setMissingAgentState({ kind: "idle" });
    if (!agentId || !viewedTimelineSync) return;
    viewedTimelineSync.retryVisibleAgentTimeline(agentId);
  }, [agentId, viewedTimelineSync]);

  const retryTimelineSync = useCallback(() => {
    if (!agentId || !viewedTimelineSync) return;
    viewedTimelineSync.retryVisibleAgentTimeline(agentId);
  }, [agentId, viewedTimelineSync]);

  useEffect(() => {
    initAttemptTokenRef.current += 1;
    setMissingAgentState({ kind: "idle" });
  }, [agentId, serverId]);

  useEffect(() => {
    if (!agentId) {
      return;
    }
    if (agentState.archivedAt) {
      return;
    }
    if (agentState.id && hasAppliedAuthoritativeHistory) {
      if (
        missingAgentState.kind === "resolving" ||
        missingAgentState.kind === "not_found" ||
        missingAgentState.kind === "error"
      ) {
        setMissingAgentState(reconcileMissingAgentStateWithPresentAgent);
      }
      return;
    }
    if (
      !client ||
      !viewedTimelineSync ||
      !isPaneVisible ||
      !isConnected ||
      !hasSession ||
      visibilityCatchUpStatus !== "ready"
    ) {
      return;
    }
    if (
      missingAgentState.kind === "resolving" ||
      missingAgentState.kind === "not_found" ||
      missingAgentState.kind === "error"
    ) {
      return;
    }

    setMissingAgentState({ kind: "resolving" });
    const attemptToken = ++initAttemptTokenRef.current;

    Promise.resolve()
      .then(async () => {
        if (attemptToken !== initAttemptTokenRef.current) {
          return;
        }
        const currentSession = useSessionStore.getState().sessions[serverId];
        const currentAgent =
          currentSession?.agents.get(agentId) ?? currentSession?.agentDetails.get(agentId);
        if (!currentAgent) {
          const result = await client.fetchAgent({ agentId });
          if (attemptToken !== initAttemptTokenRef.current) {
            return;
          }
          if (!result) {
            setMissingAgentState({
              kind: "not_found",
              message: `Agent not found: ${agentId}`,
            });
            return;
          }
          storeFetchedAgentDetail({ serverId, result });
        }
        if (attemptToken !== initAttemptTokenRef.current) {
          return;
        }
        setMissingAgentState({ kind: "idle" });
        return;
      })
      .catch((error) => {
        if (attemptToken !== initAttemptTokenRef.current) {
          return;
        }
        const message = toErrorMessage(error);
        if (isNotFoundErrorMessage(message)) {
          setMissingAgentState({ kind: "not_found", message });
          return;
        }
        setMissingAgentState({ kind: "error", message });
      });
  }, [
    agentState.id,
    agentState.archivedAt,
    hasAppliedAuthoritativeHistory,
    agentId,
    client,
    hasSession,
    isConnected,
    isPaneVisible,
    missingAgentState.kind,
    serverId,
    viewedTimelineSync,
    visibilityCatchUpStatus,
  ]);

  const draft = useMemo<DraftConversation | null>(
    () =>
      target.kind === "draft"
        ? { tabId, workspaceId, draftId: target.draftId, setup: target.setup }
        : null,
    [tabId, target, workspaceId],
  );
  const nonReadyView = renderConversationNonReadyView({
    draft,
    agentId,
    cwd: agentState.cwd,
    viewState,
    effectiveAgent,
    t,
    onRetryLoad: retryAgentLoad,
  });
  if (nonReadyView) return nonReadyView;

  return (
    <TopicViewportReadCapContext.Provider value={topicViewportReadCap}>
      <ChatAgentReadyContent
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId ?? tabId}
        draft={draft}
        isPaneFocused={isPaneFocused}
        isArchivingCurrentAgent={isArchivingCurrentAgent}
        agentState={agentState}
        effectiveAgent={effectiveAgent}
        routeBottomAnchorRequest={routeBottomAnchorRequest}
        hasAppliedAuthoritativeHistory={hasAppliedAuthoritativeHistory}
        hasCachedHistory={replicaTimelineStatus === "painted"}
        toastApi={toastApi}
        toast={toastState}
        dismiss={dismissToast}
        streamViewRef={streamViewRef}
        handleComposerHeightChange={handleComposerHeightChange}
        handleMessageSent={handleMessageSent}
        handleMessageSubmitStart={handleMessageSubmitStart}
        handleComposerUserActivity={handleComposerUserActivity}
        timelineSync={isPaneVisible && viewState.tag === "ready" ? viewState.sync : null}
        showHistorySyncOverlay={showHistorySyncOverlay}
        showHistorySyncError={showHistorySyncError}
        isRetryingHistorySync={isRetryingHistorySync}
        cwd={agentState.cwd ?? ""}
        retryTimelineSync={retryTimelineSync}
        onAttentionInputFocus={attentionController.clearOnInputFocus}
        onAttentionUserInteraction={attentionController.clearOnUserInteraction}
        onAttentionPromptSend={attentionController.clearOnPromptSend}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    </TopicViewportReadCapContext.Provider>
  );
}

function resolveChatReadyFlags(input: {
  mainAgentId: string | null;
  draft: DraftConversation | null;
  routeBottomAnchorReason: NonNullable<RouteBottomAnchorRequest>["reason"] | undefined;
  hasCachedHistory: boolean;
  showHistorySyncError: boolean;
}) {
  return {
    isMainControlStream: input.mainAgentId !== null && !input.draft,
    isInitialHistoryLoading:
      input.routeBottomAnchorReason === "initial-entry" &&
      !input.hasCachedHistory &&
      !input.showHistorySyncError,
    revealInitialHistory: input.hasCachedHistory || input.showHistorySyncError,
  };
}

function useSheetPromotionAndModelPickerHandoff(input: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  agentId: string;
  paneHost: PaneHost;
  showsComposer: boolean;
  isDraft: boolean;
  isArchiving: boolean;
  hasAgentComposer: boolean;
  archivedAt: Date | null;
  openTab: (target: WorkspaceTabTarget) => void;
  composerEditingSession: ComposerEditingSession;
  panelRootRef: React.RefObject<View | null>;
}) {
  const {
    serverId,
    workspaceId,
    tabId,
    agentId,
    paneHost,
    showsComposer,
    isDraft,
    isArchiving,
    hasAgentComposer,
    archivedAt,
    openTab,
    composerEditingSession,
    panelRootRef,
  } = input;
  const keyboardActionDispatcher = useKeyboardActionDispatcher();
  const [pendingOpenModelPickerAgentId, setPendingOpenModelPickerAgentId] = useState<string | null>(
    null,
  );

  const promoteCurrentSheetToTab = useCallback(() => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
    if (workspaceKey) {
      const layout = useWorkspaceLayoutStore.getState();
      const currentSheet = layout.sheetsByWorkspace[workspaceKey]?.find(
        (entry) => entry.tab.tabId === tabId,
      );
      if (currentSheet) {
        layout.openTabInFront(workspaceKey, currentSheet);
        return;
      }
    }
    openTab({ kind: "agent", agentId });
  }, [agentId, openTab, serverId, tabId, workspaceId]);

  const handleAgentUnarchived = useCallback(
    ({ openModelPicker }: ArchivedAgentUnarchiveResult) => {
      if (openModelPicker) {
        setPendingOpenModelPickerAgentId(agentId);
      }
      if (paneHost === "sheet") {
        promoteCurrentSheetToTab();
      }
    },
    [agentId, paneHost, promoteCurrentSheetToTab],
  );

  useEffect(() => {
    if (pendingOpenModelPickerAgentId !== agentId || !hasAgentComposer || archivedAt) {
      return;
    }
    setPendingOpenModelPickerAgentId(null);
    composerEditingSession.focus();
    const frame = requestAnimationFrame(() => {
      const dispatched = keyboardActionDispatcher.dispatch({
        id: "message-input.model-toggle",
        scope: "message-input",
      });
      if (!dispatched && isWeb) {
        const rootNode = panelRootRef.current as unknown;
        if (rootNode instanceof HTMLElement) {
          const trigger = rootNode.querySelector<HTMLElement>(
            '[data-testid="combined-model-selector"]',
          );
          trigger?.click();
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [
    agentId,
    archivedAt,
    composerEditingSession,
    hasAgentComposer,
    keyboardActionDispatcher,
    panelRootRef,
    pendingOpenModelPickerAgentId,
  ]);

  const canPromoteSheet = !showsComposer && !isDraft && !archivedAt && !isArchiving;
  const onOpenSheetAsTab = canPromoteSheet ? promoteCurrentSheetToTab : undefined;

  return { onOpenSheetAsTab, handleAgentUnarchived };
}

function SheetFooterCallout({
  serverId,
  agentId,
  parentAgentId,
  archivedAt,
  isPaneFocused,
  onUnarchived,
}: {
  serverId: string;
  agentId: string;
  parentAgentId: string | null;
  archivedAt: Date | null;
  isPaneFocused: boolean;
  onUnarchived: (result: ArchivedAgentUnarchiveResult) => void;
}) {
  if (!archivedAt) {
    return (
      <ParentAgentCallout
        serverId={serverId}
        parentAgentId={parentAgentId}
        childAgentId={agentId}
        paneFocused={isPaneFocused}
      />
    );
  }
  return (
    <View>
      <ArchivedAgentCallout serverId={serverId} agentId={agentId} onUnarchived={onUnarchived} />
      <ParentAgentCallout
        serverId={serverId}
        parentAgentId={parentAgentId}
        childAgentId={agentId}
        paneFocused={isPaneFocused}
      />
    </View>
  );
}

const ChatAgentReadyContent = memo(function ChatAgentReadyContent({
  serverId,
  workspaceId,
  agentId,
  draft,
  isPaneFocused,
  isArchivingCurrentAgent,
  agentState,
  effectiveAgent,
  routeBottomAnchorRequest,
  hasAppliedAuthoritativeHistory,
  hasCachedHistory,
  toastApi,
  toast,
  dismiss,
  streamViewRef,
  handleComposerHeightChange,
  handleMessageSent,
  handleMessageSubmitStart,
  handleComposerUserActivity,
  timelineSync,
  showHistorySyncOverlay,
  showHistorySyncError,
  isRetryingHistorySync,
  retryTimelineSync,
  cwd,
  onAttentionInputFocus,
  onAttentionUserInteraction,
  onAttentionPromptSend,
  onOpenWorkspaceFile,
}: {
  serverId: string;
  workspaceId: string;
  /** The agent's id, or the tab id while a draft has no agent yet. */
  agentId: string;
  draft: DraftConversation | null;
  isPaneFocused: boolean;
  isArchivingCurrentAgent: boolean;
  agentState: ChatAgentSelectedState;
  effectiveAgent: AgentScreenAgent | null;
  routeBottomAnchorRequest: RouteBottomAnchorRequest;
  hasAppliedAuthoritativeHistory: boolean;
  hasCachedHistory: boolean;
  toastApi: ToastApi;
  toast: ToastState | null;
  dismiss: DismissToastById;
  streamViewRef: React.RefObject<AgentStreamViewHandle | null>;
  handleComposerHeightChange: (height: number) => void;
  handleMessageSent: () => void;
  handleMessageSubmitStart: () => (() => void) | undefined;
  handleComposerUserActivity: () => void;
  timelineSync: AgentScreenReadySyncState | null;
  showHistorySyncOverlay: boolean;
  showHistorySyncError: boolean;
  isRetryingHistorySync: boolean;
  retryTimelineSync: () => void;
  cwd: string;
  onAttentionInputFocus: () => void;
  onAttentionUserInteraction: () => void;
  onAttentionPromptSend: () => void;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const { t, i18n } = useTranslation();
  // The workspace sheet is for looking; Open as tab brings the agent back with its composer.
  const { host: paneHost, tabId, openTab } = usePaneContext();
  const panelRootRef = useRef<View | null>(null);
  const panelInstanceIdRef = useRef<symbol | null>(null);
  if (panelInstanceIdRef.current === null) {
    panelInstanceIdRef.current = Symbol("agent-panel");
  }
  const panelInstanceId = panelInstanceIdRef.current;
  const showsComposer = draft !== null || paneHost !== "sheet";
  // The dock lays out fullscreen for the same session the composer edits in.
  const mainAgentId = useSessionStore((state) => {
    const agent = resolveChatAgentFromSession(state, serverId, effectiveAgent?.id);
    return agent && isWorkspaceRootAgent(agent, workspaceId) && isMainControlAgent(agent)
      ? agent.id
      : null;
  });
  const workspaceHasTopic = useSessionStore((state) =>
    Boolean(selectWorkspace(state, serverId, workspaceId)?.topic),
  );
  const composerEditingSession = useComposerEditingSession("chat");
  const isComposerFullscreen = useComposerFullscreen(composerEditingSession);
  const hasActiveComposer = !agentState.archivedAt && !isArchivingCurrentAgent;
  const hasAgentComposer = showsComposer && hasActiveComposer && !draft;
  const hasAgentTracks = hasActiveComposer && !draft;
  const reminders = useAgentDurableReminders(serverId, workspaceId, agentState.id, isPaneFocused);
  const compact = useIsCompactFormFactor();
  const queryClient = useQueryClient();
  const canSubmitComposer = useStableEvent<Parameters<CanSubmitComposer>, boolean>(
    (selectedAgentId, selectedWorkspaceId, scope) => {
      if (!hasAgentComposer || selectedAgentId !== agentId || selectedWorkspaceId !== workspaceId) {
        return false;
      }
      const agent =
        resolveChatAgentFromSession(useSessionStore.getState(), serverId, agentId) ?? undefined;
      if (scope === "editable-main-control") {
        const host = getHostRuntimeStore().getSnapshot(serverId);
        if (
          paneHost !== "main" ||
          !host?.client ||
          !isHostRuntimeConnected(host) ||
          !isWorkspaceRootAgent(agent, workspaceId) ||
          !isMainControlAgent(agent)
        ) {
          return false;
        }
      }
      return Boolean(
        agent &&
        agent.workspaceId === workspaceId &&
        !agent.archivedAt &&
        !isAgentArchiving({ queryClient, serverId, agentId }),
      );
    },
  );
  const focusRestoredComposer = useStableEvent(() => {
    if (isPaneFocused && showsComposer && hasActiveComposer) {
      composerEditingSession.focus();
    }
  });
  const handleRewindComplete = useCallback(
    (restoredComposerText: boolean) => {
      streamViewRef.current?.scrollToBottom("rewind");
      if (restoredComposerText) {
        // Defer focus so the editor can apply the restored draft and the menu can start closing.
        requestAnimationFrame(focusRestoredComposer);
      }
    },
    [focusRestoredComposer, streamViewRef],
  );
  const parentAgentId = useParentAgentId(serverId, agentId);
  const isSubagent = useSessionStore((state) => {
    const agent = resolveChatAgentFromSession(state, serverId, agentId);
    return Boolean(agent && getParentAddressFromLabels(agent.labels, serverId));
  });
  // With a composer the parent is a pill above it; without one, the box takes the composer's place.
  const rawAgentInputDraft = useAgentInputDraft({
    draftKey: buildDraftStoreKey({
      serverId,
      agentId,
    }),
  });
  // Stabilize the agentInputDraft object identity so that memo(AgentComposerSection) can bail out
  // when only toast state changes (which does not affect any draft field).
  const {
    textSource,
    editText,
    replaceText,
    textReplacement,
    attachments,
    setAttachments,
    clear,
    isHydrated,
    attachmentFocusRequestId,
    composerState,
  } = rawAgentInputDraft;
  const agentInputDraft = useMemo(
    (): AgentInputDraft => ({
      textSource,
      editText,
      replaceText,
      textReplacement,
      attachments,
      setAttachments,
      clear,
      isHydrated,
      attachmentFocusRequestId,
      composerState,
    }),
    [
      textSource,
      editText,
      replaceText,
      textReplacement,
      attachments,
      setAttachments,
      clear,
      isHydrated,
      attachmentFocusRequestId,
      composerState,
    ],
  );
  const { isMainControlStream, isInitialHistoryLoading, revealInitialHistory } =
    resolveChatReadyFlags({
      mainAgentId,
      draft,
      routeBottomAnchorReason: routeBottomAnchorRequest?.reason,
      hasCachedHistory,
      showHistorySyncError,
    });
  const topicControl = useMainTopicControl(serverId, workspaceId, agentId, {
    workspaceHasTopic,
    isMainControlStream,
  });
  const { reminderTrackClearance, streamTailClearance, streamControlClearance } =
    resolveAgentTrackClearances(
      compact,
      hasActiveComposer,
      hasAgentTracks,
      reminders.items.length > 0,
    );
  const [composerFocusRequestId, setComposerFocusRequestId] = useState(0);
  const { onOpenSheetAsTab, handleAgentUnarchived } = useSheetPromotionAndModelPickerHandoff({
    serverId,
    workspaceId,
    tabId,
    agentId,
    paneHost,
    showsComposer,
    isDraft: Boolean(draft),
    isArchiving: isArchivingCurrentAgent,
    hasAgentComposer,
    archivedAt: agentState.archivedAt,
    openTab,
    composerEditingSession,
    panelRootRef,
  });
  const agentComposerSection = showsComposer ? (
    <RenderProfile id={`AgentComposerSection:${agentId}`}>
      <AgentLimitRecovery serverId={serverId} workspaceId={workspaceId} agentId={agentId} />
      <AgentComposerSection
        agentId={agentId}
        serverId={serverId}
        panelInstanceId={panelInstanceId}
        isPaneFocused={isPaneFocused}
        isArchivingCurrentAgent={isArchivingCurrentAgent}
        archivedAt={agentState.archivedAt}
        cwd={cwd}
        isSubmitLoading={false}
        agentInputDraft={agentInputDraft}
        composerFocusRequestId={composerFocusRequestId}
        editingSession={composerEditingSession}
        workspaceHasTopic={workspaceHasTopic}
        onAttentionInputFocus={onAttentionInputFocus}
        onAttentionPromptSend={onAttentionPromptSend}
        onComposerHeightChange={handleComposerHeightChange}
        onMessageSent={handleMessageSent}
        onMessageSubmitStart={handleMessageSubmitStart}
        onComposerUserActivity={handleComposerUserActivity}
        onErrorToast={toastApi.error}
        onUnarchived={handleAgentUnarchived}
      />
    </RenderProfile>
  ) : (
    <SheetFooterCallout
      serverId={serverId}
      agentId={agentId}
      parentAgentId={parentAgentId}
      archivedAt={agentState.archivedAt}
      isPaneFocused={isPaneFocused}
      onUnarchived={handleAgentUnarchived}
    />
  );
  const composerSection = draft ? (
    <DraftComposerSection
      serverId={serverId}
      draft={draft}
      isPaneFocused={isPaneFocused}
      editingSession={composerEditingSession}
    />
  ) : (
    agentComposerSection
  );
  const handleAttentionInteraction = useCallback(() => {
    onAttentionUserInteraction();
    return false;
  }, [onAttentionUserInteraction]);
  const sideChatSourceId = useSessionStore((state) =>
    getSideChatSourceAgentId(resolveChatAgentFromSession(state, serverId, agentId)),
  );
  const quoteSideChatReply = useStableEvent(
    async (
      ordinary: boolean,
      quoteText: string,
      label?: string,
      metadata?: QuoteTopicSourceMetadata,
    ) => {
      if (!sideChatSourceId || !workspaceId) return;
      const quote = createQuoteAttachment(
        ordinary ? { text: quoteText, label, ...metadata } : { text: quoteText },
      );
      if (!quote.text) return;
      const draftKey = ordinary
        ? buildDraftStoreKey({ serverId, agentId: sideChatSourceId })
        : resolveVisibleReplyDraftKey(serverId, workspaceId, sideChatSourceId);
      if (!draftKey) {
        toastApi.error(t("topicWorkbench.control.targetChanged"));
        return;
      }
      const drafts = useDraftStore.getState();
      await drafts.hydrateDraftInput({ draftKey });
      const source = resolveChatAgentFromSession(
        useSessionStore.getState(),
        serverId,
        sideChatSourceId,
      );
      if (
        !isSideChatMainAgent(source, workspaceId, serverId) ||
        isHandoffInputLocked(serverId, sideChatSourceId) ||
        isTopicComposerDraftSubmitting(draftKey)
      ) {
        toastApi.error(
          isTopicComposerDraftSubmitting(draftKey)
            ? t("topicWorkbench.topicStream.quoteAfterSending")
            : t("message.actions.forkUnavailable"),
        );
        return;
      }
      drafts.updateDraftInput({
        draftKey,
        update: (current) => ({
          ...current,
          attachments: upsertBoundSubagentReportQuote(current.attachments, quote),
        }),
      });
      if (ordinary) {
        useTopicStreamViewStore
          .getState()
          .setActiveReplyTopic(buildTopicAgentKey(serverId, sideChatSourceId), null);
      }
      navigateToWorkspace({
        serverId,
        workspaceId,
        target: { kind: "agent", agentId: sideChatSourceId },
        asTab: true,
      });
    },
  );
  const addQuote = useStableEvent(
    (ordinary: boolean, quoteText: string, label?: string, metadata?: QuoteTopicSourceMetadata) => {
      if (sideChatSourceId) {
        void quoteSideChatReply(ordinary, quoteText, label, metadata).catch(() =>
          toastApi.error(t("message.actions.forkFailed")),
        );
        return;
      }
      if (isHandoffInputLocked(serverId, agentId)) return;
      const quote = createQuoteAttachment({ text: quoteText, label, ...metadata });
      if (!quote.text) return;
      const draftKey = ordinary
        ? buildDraftStoreKey({ serverId, agentId })
        : resolveVisibleReplyDraftKey(serverId, workspaceId, agentId, {
            sourceTabId: tabId,
            sourcePanelId: panelInstanceId,
          });
      if (!draftKey) {
        toastApi.error(t("topicWorkbench.control.targetChanged"));
        return;
      }
      if (isTopicComposerDraftSubmitting(draftKey)) {
        toastApi.error(t("topicWorkbench.topicStream.quoteAfterSending"));
        return;
      }
      useDraftStore.getState().updateDraftInput({
        draftKey,
        update: (current) => ({
          ...current,
          attachments: upsertBoundSubagentReportQuote(current.attachments, quote),
        }),
      });
      if (ordinary) {
        useTopicStreamViewStore
          .getState()
          .setActiveReplyTopic(buildTopicAgentKey(serverId, agentId), null);
        if (quote.reportId) {
          setComposerFocusRequestId((value) => value + 1);
        }
      }
    },
  );
  const quoteTarget = useMemo<ComposerQuoteTarget | null>(
    () =>
      hasAgentComposer ? { addQuoteAttachment: (...input) => addQuote(false, ...input) } : null,
    [addQuote, hasAgentComposer],
  );
  const timelineQuoteTarget = useMemo<ComposerQuoteTarget | undefined>(
    () =>
      hasAgentComposer ? { addQuoteAttachment: (...input) => addQuote(true, ...input) } : undefined,
    [addQuote, hasAgentComposer],
  );
  const streamContent = (
    <View style={animatedStaticStyles.content}>
      {showsComposer ? null : (
        <SheetAgentFacts
          serverId={serverId}
          agentId={agentId}
          language={i18n.language}
          onOpenAsTab={onOpenSheetAsTab}
        />
      )}
      <RenderProfile id={`AgentStreamSection:${agentId}`}>
        <AgentStreamSection
          isSubagent={isSubagent}
          workspaceHasTopic={workspaceHasTopic}
          topicControl={topicControl}
          isMainControl={isMainControlStream}
          hideSubagentReportsInStream={isMainControlStream}
          expandConclusionsByDefault={isMainControlStream || isSubagent}
          isPaneFocused={isPaneFocused}
          workspaceId={workspaceId}
          streamViewRef={streamViewRef}
          serverId={serverId}
          agentId={agentId}
          agent={effectiveAgent}
          draft={draft}
          routeBottomAnchorRequest={routeBottomAnchorRequest}
          hasAppliedAuthoritativeHistory={hasAppliedAuthoritativeHistory}
          isInitialHistoryLoading={isInitialHistoryLoading}
          revealInitialHistory={revealInitialHistory}
          bottomOverlayTailClearance={streamTailClearance}
          bottomOverlayControlClearance={streamControlClearance}
          toast={toastApi}
          quoteTarget={quoteTarget}
          timelineQuoteTarget={timelineQuoteTarget}
          canSubmitSelection={canSubmitComposer}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        />
      </RenderProfile>
      <AgentDurableItems
        serverId={serverId}
        reminders={reminders}
        trackClearance={reminderTrackClearance}
      />
      {hasAgentTracks ? (
        <AgentTracks
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
          parentAgentId={parentAgentId}
          showParent={showsComposer}
          paneFocused={isPaneFocused}
          reserveSpace={false}
          activeSubagentsOnly={isMainControlStream}
          hasAgentComposer={hasAgentComposer}
          editableMainControl={hasAgentComposer && paneHost === "main" && mainAgentId === agentId}
          canSubmitComposer={canSubmitComposer}
        />
      ) : null}
    </View>
  );

  const dockContent = (
    <View style={styles.contentContainer}>
      {streamContent}
      <AgentPendingRewindFiles
        serverId={serverId}
        workspaceId={workspaceId}
        agent={effectiveAgent}
        draft={draft}
        isArchiving={isArchivingCurrentAgent}
        cwd={cwd}
        toastApi={toastApi}
      />

      {showHistorySyncError ? (
        <TimelineSyncErrorCallout isRetrying={isRetryingHistorySync} onRetry={retryTimelineSync} />
      ) : null}
    </View>
  );

  const dockOverlay = (
    <>
      {showHistorySyncOverlay ? (
        <View style={styles.historySyncOverlay} testID="agent-history-overlay">
          <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
        </View>
      ) : null}

      <TimelineSyncStatus sync={timelineSync} toast={toast} onDismiss={dismiss} />
    </>
  );

  const dock = (
    <ChatSurface
      serverId={serverId}
      allowOutline
      disabled={isArchivingCurrentAgent}
      fullscreen={isComposerFullscreen}
    >
      {dockContent}
      {composerSection}
      {dockOverlay}
    </ChatSurface>
  );

  const chat = (
    <View
      ref={panelRootRef}
      style={styles.root}
      onStartShouldSetResponderCapture={handleAttentionInteraction}
    >
      {dock}

      {isArchivingCurrentAgent ? (
        <View style={styles.archivingOverlay} testID="agent-archiving-overlay">
          <ThemedLoadingSpinner size="large" uniProps={foregroundColorMapping} />
          <Text style={styles.archivingTitle}>{t("agentPanel.states.archivingTitle")}</Text>
          <Text style={styles.archivingSubtitle}>{t("agentPanel.states.archivingSubtitle")}</Text>
        </View>
      ) : null}
    </View>
  );
  const content = (
    <RewindComposerRestoreProvider
      textSource={agentInputDraft.textSource}
      setText={agentInputDraft.replaceText}
      onRewindComplete={handleRewindComplete}
    >
      {hasAgentComposer ? (
        <RewindCommandCenterRegistration
          serverId={serverId}
          agentId={agentId}
          capabilities={agentState.capabilities}
          timelineSync={timelineSync}
          enabled={isPaneFocused}
        />
      ) : null}
      {chat}
    </RewindComposerRestoreProvider>
  );
  return wrapAgentCommandProvider({
    enabled: hasAgentComposer,
    serverId,
    agentId,
    editingSession: composerEditingSession,
    children: content,
  });
});

function AgentPendingRewindFiles({
  agent,
  draft,
  isArchiving,
  toastApi,
  workspaceId,
  ...scope
}: {
  serverId: string;
  workspaceId: string;
  agent: AgentScreenAgent | null;
  draft: DraftConversation | null;
  isArchiving: boolean;
  cwd: string;
  toastApi: ToastApi;
}) {
  const canRecoverFiles = useSessionStore((state) => {
    const subject = resolveChatAgentFromSession(state, scope.serverId, agent?.id);
    if (!subject || isMainControlAgent(subject)) return false;
    const session = state.sessions[scope.serverId];
    const workspaces = session?.workspaces;
    const key = resolveWorkspaceMapKeyByIdentity({
      workspaces,
      workspaceId: subject.workspaceId ?? workspaceId,
    });
    const kind = key ? workspaces?.get(key)?.workspaceKind : undefined;
    if (kind !== undefined && kind !== "worktree") return false;
    const permissions = session?.client?.getLastServerInfoMessage?.()?.permissions;
    return permissions?.includes("workspace.write") ?? true;
  });
  if (!agent || draft || isArchiving || !canRecoverFiles) return null;
  return (
    <ToastApiProvider api={toastApi}>
      <AgentPendingRewindFileNotice {...scope} agentId={agent.id} />
    </ToastApiProvider>
  );
}

function AgentPendingRewindFileNotice({
  serverId,
  agentId,
  cwd,
}: {
  serverId: string;
  agentId: string;
  cwd: string;
}) {
  const active = useRetainedPanelActive();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const recovery = usePendingRewindFileRecovery({
    serverId,
    agentId,
    cwd,
    client,
    enabled: active && connected,
  });
  if (!recovery?.length) return null;
  return (
    <View
      style={styles.timelineSyncCalloutRail}
      dataSet={CHAT_COLUMN_RAIL_DATASET}
      testID="agent-pending-rewind-files"
    >
      <View style={styles.timelineSyncCalloutContent}>{recovery}</View>
    </View>
  );
}

function wrapAgentCommandProvider({
  enabled,
  serverId,
  agentId,
  editingSession,
  children,
}: {
  enabled: boolean;
  serverId: string;
  agentId: string;
  editingSession: ComposerEditingSession;
  children: ReactNode;
}) {
  return (
    <AgentCommandsProvider
      serverId={serverId}
      agentId={agentId}
      editingSession={editingSession}
      enabled={enabled}
    >
      {children}
    </AgentCommandsProvider>
  );
}

function ChatSurface({
  serverId,
  allowOutline,
  children,
  disabled,
  fullscreen,
}: {
  serverId: string;
  allowOutline: boolean;
  children: [ReactNode, ReactNode, ReactNode];
  disabled: boolean;
  fullscreen: boolean;
}) {
  // The tracks above the composer open their pages from outside it, so focusing the composer
  // closes everything the chat opened.
  return (
    <OverlayDismissalScope>
      <ChatColumnRailSurface serverId={serverId} allowOutline={allowOutline}>
        <FileDropZone style={styles.container} disabled={disabled}>
          <ComposerDock fullscreen={fullscreen}>{children}</ComposerDock>
        </FileDropZone>
      </ChatColumnRailSurface>
    </OverlayDismissalScope>
  );
}

function TimelineSyncErrorCallout({
  isRetrying,
  onRetry,
}: {
  isRetrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.timelineSyncCalloutRail} dataSet={CHAT_COLUMN_RAIL_DATASET}>
      <View style={styles.timelineSyncCalloutContent}>
        <View style={styles.timelineSyncCallout} testID="agent-timeline-sync-error">
          <Text style={styles.timelineSyncCalloutText}>
            {t("agentPanel.states.timelineSyncFailed")}
          </Text>
          <Button
            variant="secondary"
            onPress={onRetry}
            disabled={isRetrying}
            testID="agent-timeline-sync-retry"
          >
            {isRetrying ? t("agentPanel.states.timelineSyncRetrying") : t("common.actions.retry")}
          </Button>
        </View>
      </View>
    </View>
  );
}

/**
 * What the composer's controls and context meter would show, as one line, for an agent shown
 * without its composer, alongside a direct way to promote the sheet to a tab with shared controls.
 */
function SheetAgentFacts({
  serverId,
  agentId,
  language,
  onOpenAsTab,
}: {
  serverId: string;
  agentId: string;
  language?: string;
  onOpenAsTab?: () => void;
}) {
  const text = useAgentFactsLine(serverId, agentId);
  const copy = getAgentPanelCopy(language);
  if (!text && !onOpenAsTab) return null;
  if (!onOpenAsTab) {
    return text ? <PaneSubtitle text={text} testID="agent-pane-subtitle" /> : null;
  }
  return (
    <View style={styles.sheetFactsBar} testID="sheet-agent-facts-bar">
      <View style={styles.sheetFactsTextWrap}>
        {text ? (
          <Text style={styles.sheetFactsText} numberOfLines={1} testID="agent-pane-subtitle">
            {text}
          </Text>
        ) : (
          <Text style={styles.sheetFactsText} numberOfLines={1}>
            {copy.sheet.switchHint}
          </Text>
        )}
      </View>
      <Button
        variant="ghost"
        size="sm"
        onPress={onOpenAsTab}
        testID="sheet-agent-open-as-tab-switch"
      >
        {copy.sheet.openAsTabToSwitch}
      </Button>
    </View>
  );
}

function resolveAgentTrackClearances(
  isCompact: boolean,
  hasActiveComposer: boolean,
  hasAgentTracks: boolean,
  hasReminders: boolean,
) {
  // The floating track bar reserves a stable lane even when its pills come and go. The
  // reminders take over that lane when visible, leaving only the transcript's trailing gap.
  const trackControlClearance = hasActiveComposer
    ? resolveComposerTrackControlClearance(isCompact)
    : 0;
  const reminderTrackClearance = hasAgentTracks && hasReminders ? trackControlClearance : 0;
  return {
    reminderTrackClearance,
    streamControlClearance: trackControlClearance - reminderTrackClearance,
    streamTailClearance:
      (hasActiveComposer ? resolveComposerTrackTailClearance(isCompact) : 0) -
      reminderTrackClearance,
  };
}

// The navigation target carries the request identity alongside the existing agent tab route.
interface OriginalPermissionTarget {
  permission: UnlocatedPermission;
  workspaceId?: string;
  close: () => void;
  claim: () => void;
}

interface OriginalPermissionNavigation {
  workspaceId: string;
  watchNavigation(onOpen: (tabId: string) => void, onLeave: () => void): () => void;
}

const useOriginalPermissionTarget = create<{
  target: OriginalPermissionTarget | null;
  verified: boolean;
  tabId: string | null;
}>(() => ({ target: null, verified: false, tabId: null }));

function mayAccessOriginalPermission(permissions: ServerInfoStatusPayload["permissions"]) {
  return (
    !permissions ||
    (permissions.includes("workspace.read") && permissions.includes("workspace.write"))
  );
}

export function selectOriginalPermission(
  sourceServerId: string,
  permission: UnlocatedPermission,
  watch: WatchUnlocatedPermission,
  navigation?: OriginalPermissionNavigation,
) {
  const selection = useOriginalPermissionTarget;
  const runtime = getHostRuntimeStore();
  const source = runtime.getSnapshot(sourceServerId);
  const destination = runtime.getSnapshot(permission.targetServerId);
  if (!source?.client || !isHostRuntimeConnected(source)) return false;
  if (!destination?.client || !isHostRuntimeConnected(destination)) return false;
  if (!mayAccessOriginalPermission(source.client.getLastServerInfoMessage()?.permissions))
    return false;
  if (!mayAccessOriginalPermission(destination.client.getLastServerInfoMessage()?.permissions))
    return false;
  const target: OriginalPermissionTarget = {
    permission,
    workspaceId: navigation?.workspaceId,
    close,
    claim,
  };
  let stopWatchingNavigation: (() => void) | undefined;
  let closed = false;
  const release = watch(permission, (status) => {
    if (selection.getState().target !== target) return;
    if (status === "invalid") close();
    else selection.setState({ verified: status === "verified" });
  });
  if (!release) return false;
  const watchHost = (serverId: string, expected: typeof source) =>
    runtime.subscribe(serverId, () => {
      const current = runtime.getSnapshot(serverId);
      if (
        !isHostRuntimeConnected(current) ||
        current?.client !== expected.client ||
        current.connectionEpoch !== expected.connectionEpoch ||
        current.clientGeneration !== expected.clientGeneration
      )
        close();
    });
  const unsubscribeSource = watchHost(sourceServerId, source);
  const unsubscribeDestination =
    permission.targetServerId === sourceServerId
      ? undefined
      : watchHost(permission.targetServerId, destination);
  const watchAccess = (client: DaemonClient) =>
    client.on("status", ({ payload }) => {
      if (payload.status !== "server_info") return;
      const info = parseServerInfoStatusPayload(payload);
      if (info && !mayAccessOriginalPermission(info.permissions)) close();
    });
  const unsubscribeSourceAccess = watchAccess(source.client);
  const unsubscribeDestinationAccess =
    source.client === destination.client ? undefined : watchAccess(destination.client);
  stopWatchingNavigation = navigation?.watchNavigation((tabId) => {
    if (selection.getState().target === target) selection.setState({ tabId });
  }, close);
  if (closed) {
    stopWatchingNavigation?.();
    return false;
  }
  selection.getState().target?.close();
  selection.setState({ target, verified: true, tabId: null });
  return true;

  function claim() {
    stopWatchingNavigation?.();
    stopWatchingNavigation = undefined;
  }

  function close() {
    if (closed) return;
    closed = true;
    claim();
    release?.();
    unsubscribeSource();
    unsubscribeDestination?.();
    unsubscribeSourceAccess();
    unsubscribeDestinationAccess?.();
    if (selection.getState().target === target)
      selection.setState({ target: null, verified: false, tabId: null });
  }
}

function OriginalPermissionSheet({
  serverId,
  workspaceId,
  tabId,
  agentId,
  active,
}: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  agentId: string;
  active: boolean;
}) {
  const { t } = useTranslation();
  const target = useOriginalPermissionTarget((state) =>
    state.target?.permission.targetServerId === serverId &&
    state.target.permission.targetAgentId === agentId &&
    (state.target.workspaceId === undefined ||
      (state.target.workspaceId === workspaceId && state.tabId === tabId))
      ? state.target
      : null,
  );
  const verified = useOriginalPermissionTarget((state) => state.verified);
  const request = useSessionStore((state) => {
    if (!target) return undefined;
    for (const permission of state.sessions[serverId]?.pendingPermissions?.values() ?? []) {
      if (
        permission.agentId === agentId &&
        permission.request.id === target.permission.sourceRequestId
      ) {
        return permission;
      }
    }
    return undefined;
  });
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const address = target?.permission;
  const subscribeResponse = useCallback(
    (notify: () => void) =>
      client && address
        ? client.observeWorkspaceTopicPermissionResponse(address, notify)
        : () => {},
    [address, client],
  );
  const readResponse = useCallback(
    () => (client && address ? client.getWorkspaceTopicPermissionResponseState(address) : null),
    [address, client],
  );
  const response = useSyncExternalStore(subscribeResponse, readResponse);
  const knownRequest = useRef<OriginalPermissionTarget | null>(null);
  useLayoutEffect(() => {
    if (!target) return;
    if (request) knownRequest.current = target;
    if (
      (!request && knownRequest.current === target) ||
      response?.status === "resolved" ||
      response?.status === "expired"
    )
      target.close();
  }, [request, response, target]);
  useLayoutEffect(() => {
    if (!active || !target) return;
    if (!connected || !client) {
      target.close();
      return;
    }
    target.claim();
    return target.close;
  }, [active, client, connected, target]);
  const header = useMemo(
    () => ({ title: address?.sourceRequestId ?? "" }),
    [address?.sourceRequestId],
  );
  if (!active || !target || !verified || !connected) return null;
  return (
    <AdaptiveModalSheet
      visible
      onClose={target.close}
      header={header}
      testID="topic-original-permission"
    >
      {request && client ? (
        renderPendingPermissionsNode({ pendingPermissions: [request], client })
      ) : (
        <Text>{t("topicWorkbench.control.originalPermissionUnavailable")}</Text>
      )}
    </AdaptiveModalSheet>
  );
}

function useMainTopicControl(
  serverId: string,
  workspaceId: string,
  agentId: string,
  {
    workspaceHasTopic,
    isMainControlStream,
  }: { workspaceHasTopic: boolean; isMainControlStream: boolean },
) {
  const client = useHostRuntimeClient(serverId);
  const supported = useHostFeature(serverId, "workspaceTopicControlV1");
  const enabled = workspaceHasTopic && isMainControlStream;
  const active = useRetainedPanelActive();
  const appVisible = useAppVisible();
  return useTopicControlObservation(
    client,
    workspaceId,
    agentId,
    enabled && supported && active && appVisible,
  );
}

function TimelineTopicControlNotice({
  control,
}: {
  control: ReturnType<typeof useTopicControlObservation>;
}) {
  const active = useRetainedPanelActive();
  return active ? (
    <TopicControlTransportNotice observation={control.view} refresh={control.refresh} />
  ) : null;
}

function useTimelineSubagentSources(
  serverId: string,
  workspaceId: string,
  mainAgentId: string | null,
) {
  const paneActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const active = Boolean(mainAgentId && workspaceId && paneActive && appVisible);
  const supportsTaskLedger = useHostFeature(serverId, "workspaceTaskLedger");
  const { query: tasks } = useWorkspaceTasks(serverId, workspaceId, active && supportsTaskLedger);
  const { anchors, refetch } = useWorkspaceTopicEntries(serverId, workspaceId, mainAgentId, active);
  const client = useHostRuntimeClient(serverId);
  const supportsAnchorEvents = useHostFeature(serverId, "workspaceTopicAnchorEvents");
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!active || !client || !supportsAnchorEvents) return;
    const observation = client.observeEvents(["workspace.topic.anchor.updated"]);
    const unsubscribe = observation.subscribe({
      snapshot: () => {
        void refetch({ cancelRefetch: false }).catch(() => undefined);
      },
      update: (message) => {
        if (message.type !== "workspace.topic.anchor.updated") return;
        const { payload } = message;
        if (payload.workspaceId !== workspaceId || payload.mainAgentId !== mainAgentId) return;
        applyTopicAnchorToCache(queryClient, serverId, payload);
      },
    });
    void observation.ready.catch(() => undefined);
    return () => {
      unsubscribe();
      void observation.release().catch(() => undefined);
    };
  }, [
    active,
    client,
    mainAgentId,
    queryClient,
    refetch,
    serverId,
    supportsAnchorEvents,
    workspaceId,
  ]);
  return {
    anchors: anchors.length > 0 ? anchors : undefined,
    tasks: supportsTaskLedger ? tasks.data : undefined,
  };
}

const AgentStreamSection = memo(function AgentStreamSection({
  isSubagent,
  workspaceHasTopic,
  topicControl,
  isMainControl = false,
  hideSubagentReportsInStream = false,
  expandConclusionsByDefault,
  isPaneFocused = true,
  workspaceId = "",
  streamViewRef,
  serverId,
  agentId,
  agent,
  draft,
  routeBottomAnchorRequest,
  hasAppliedAuthoritativeHistory,
  isInitialHistoryLoading,
  revealInitialHistory,
  bottomOverlayTailClearance,
  bottomOverlayControlClearance,
  toast,
  quoteTarget,
  timelineQuoteTarget,
  canSubmitSelection,
  onOpenWorkspaceFile,
}: {
  isSubagent: boolean;
  workspaceHasTopic: boolean;
  topicControl: ReturnType<typeof useTopicControlObservation>;
  isMainControl?: boolean;
  hideSubagentReportsInStream?: boolean;
  expandConclusionsByDefault?: boolean;
  isPaneFocused?: boolean;
  workspaceId?: string;
  streamViewRef: React.RefObject<AgentStreamViewHandle | null>;
  serverId: string;
  agentId?: string;
  agent: AgentScreenAgent | null;
  draft: DraftConversation | null;
  routeBottomAnchorRequest: RouteBottomAnchorRequest;
  hasAppliedAuthoritativeHistory: boolean;
  isInitialHistoryLoading: boolean;
  revealInitialHistory: boolean;
  bottomOverlayTailClearance: number;
  bottomOverlayControlClearance: number;
  toast: ReturnType<typeof useToastHost>["api"];
  quoteTarget: ComposerQuoteTarget | null;
  timelineQuoteTarget?: ComposerQuoteTarget;
  canSubmitSelection?: (agentId: string, workspaceId: string) => boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const timelineSources = useTimelineSubagentSources(
    serverId,
    workspaceId,
    isMainControl ? (agent?.id ?? null) : null,
  );
  const streamItemsRaw = useAgentStreamTail(serverId, agentId);
  const pendingMessageSubmissions = useSessionStore(
    useShallow((state) =>
      agentId
        ? getActiveMessageSubmissions(state.sessions[serverId]?.messageSubmissions.get(agentId))
        : EMPTY_MESSAGE_SUBMISSIONS,
    ),
  );
  const turnPresentation = useSessionStore(
    useShallow((state) =>
      agentId
        ? selectAgentTimelineTurnPresentation(state.sessions[serverId], agentId)
        : { isActive: false, isCancelling: false, startedAt: null, turnId: null },
    ),
  );
  const streamItems = streamItemsRaw ?? EMPTY_STREAM_ITEMS;
  const pendingPermissionList = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      if (!agentId) {
        return EMPTY_PENDING_PERMISSION_LIST;
      }
      const allPendingPermissions = state.sessions[serverId]?.pendingPermissions;
      if (!allPendingPermissions) {
        return EMPTY_PENDING_PERMISSION_LIST;
      }
      const filtered: PendingPermission[] = [];
      for (const permission of allPendingPermissions.values()) {
        if (permission.agentId === agentId) {
          filtered.push(permission);
        }
      }
      return filtered.length > 0 ? filtered : EMPTY_PENDING_PERMISSION_LIST;
    },
    shallow,
  );
  const pendingPermissions = useMemo(() => {
    if (pendingPermissionList.length === 0) {
      return EMPTY_PENDING_PERMISSIONS;
    }
    return new Map(pendingPermissionList.map((permission) => [permission.key, permission]));
  }, [pendingPermissionList]);
  // A draft's timeline exists only while its first prompt creates the agent. The created agent's
  // timeline then replaces this input in the same mounted view.
  const draftTimeline = useDraftTimeline({ serverId, draft });
  const { isWorkspaceFocused, focusPane } = usePaneFocus();
  const handleFocusPane = useStableEvent(() => {
    if (isWorkspaceFocused) {
      focusPane();
    }
  });
  const subagentReportsConfig = useMemo(
    () =>
      isMainControl && workspaceId
        ? {
            workspaceId,
            workspaceHasTopic,
            isPaneFocused,
            onFocusPane: isWorkspaceFocused ? handleFocusPane : undefined,
          }
        : undefined,
    [
      handleFocusPane,
      isMainControl,
      isPaneFocused,
      isWorkspaceFocused,
      workspaceHasTopic,
      workspaceId,
    ],
  );

  if (draftTimeline) {
    return (
      <AgentStreamView
        ref={streamViewRef}
        agentId={draftTimeline.agent.id}
        serverId={serverId}
        context={draftTimeline.agent}
        streamItems={draftTimeline.streamItems}
        pendingPermissions={EMPTY_PENDING_PERMISSIONS}
        bottomOverlayTailClearance={bottomOverlayTailClearance}
        bottomOverlayControlClearance={bottomOverlayControlClearance}
        toast={toast}
        pendingMessageSubmissions={draftTimeline.pendingMessageSubmissions}
        turnPresentation={draftTimeline.turnPresentation}
        expandConclusionsByDefault={draftTimeline.workspaceRole === WORKSPACE_MAIN_ROLE}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    );
  }
  if (!agent) {
    return null;
  }
  return (
    <ComposerQuoteProvider target={quoteTarget}>
      <TimelineQuoteTargetContext.Provider value={timelineQuoteTarget}>
        <TimelineTopicControlNotice control={topicControl} />
        <AgentStreamView
          ref={streamViewRef}
          agentId={agent.id}
          serverId={serverId}
          context={agent}
          streamItems={streamItems}
          pendingPermissions={pendingPermissions}
          routeBottomAnchorRequest={routeBottomAnchorRequest}
          isAuthoritativeHistoryReady={hasAppliedAuthoritativeHistory}
          isInitialHistoryLoading={isInitialHistoryLoading}
          revealInitialHistory={revealInitialHistory}
          bottomOverlayTailClearance={bottomOverlayTailClearance}
          bottomOverlayControlClearance={bottomOverlayControlClearance}
          toast={toast}
          pendingMessageSubmissions={pendingMessageSubmissions}
          turnPresentation={turnPresentation}
          showAgentInteractions={isSubagent ? true : undefined}
          hideSubagentReportsInStream={hideSubagentReportsInStream}
          expandConclusionsByDefault={expandConclusionsByDefault}
          isMainControl={isMainControl}
          timelineSubagentAnchors={timelineSources.anchors}
          timelineSubagentTasks={timelineSources.tasks}
          subagentReportsConfig={subagentReportsConfig}
          canSubmitSelection={quoteTarget ? canSubmitSelection : undefined}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        />
      </TimelineQuoteTargetContext.Provider>
    </ComposerQuoteProvider>
  );
});

/** The draft's composer, which creates the agent and retargets this tab to it. */
function DraftComposerSection({
  serverId,
  draft,
  isPaneFocused,
  editingSession,
}: {
  serverId: string;
  draft: DraftConversation;
  isPaneFocused: boolean;
  editingSession: ComposerEditingSession;
}) {
  const { openImportSheet, retargetCurrentTab } = usePaneContext();
  const handleCreated = useCallback(
    (agentSnapshot: Parameters<typeof normalizeAgentSnapshot>[0]) => {
      const normalized = normalizeAgentSnapshot(agentSnapshot, serverId);
      const agent = applyLegacyDaemonWorkspaceOwnership({ serverId, agent: normalized });
      getHostRuntimeStore().acceptAgentSnapshot(serverId, agent);
      retargetCurrentTab({ kind: "agent", agentId: agentSnapshot.id });
    },
    [retargetCurrentTab, serverId],
  );

  return (
    <WorkspaceDraftComposer
      serverId={serverId}
      workspaceId={draft.workspaceId}
      tabId={draft.tabId}
      draftId={draft.draftId}
      initialSetup={draft.setup}
      isPaneFocused={isPaneFocused}
      editingSession={editingSession}
      onCreated={handleCreated}
      onOpenImportSheet={openImportSheet}
    />
  );
}

const AgentComposerSection = memo(function AgentComposerSection({
  agentId,
  serverId,
  panelInstanceId,
  isPaneFocused,
  isArchivingCurrentAgent,
  archivedAt,
  cwd,
  isSubmitLoading,
  agentInputDraft,
  composerFocusRequestId,
  editingSession,
  workspaceHasTopic,
  onAttentionInputFocus,
  onAttentionPromptSend,
  onComposerHeightChange,
  onMessageSent,
  onMessageSubmitStart,
  onComposerUserActivity,
  onErrorToast,
  onUnarchived,
}: {
  agentId?: string;
  serverId: string;
  panelInstanceId: symbol;
  isPaneFocused: boolean;
  isArchivingCurrentAgent: boolean;
  archivedAt: Date | null;
  cwd: string;
  isSubmitLoading: boolean;
  agentInputDraft: AgentInputDraft;
  composerFocusRequestId: number;
  editingSession: ComposerEditingSession;
  workspaceHasTopic: boolean;
  onAttentionInputFocus: () => void;
  onAttentionPromptSend: () => void;
  onComposerHeightChange: (height: number) => void;
  onMessageSent: () => void;
  onMessageSubmitStart: () => (() => void) | undefined;
  onComposerUserActivity: () => void;
  onErrorToast?: (message: string) => void;
  onUnarchived?: (result: ArchivedAgentUnarchiveResult) => void;
}) {
  if (!agentId) {
    return null;
  }
  if (archivedAt) {
    return (
      <ArchivedAgentCallout serverId={serverId} agentId={agentId} onUnarchived={onUnarchived} />
    );
  }
  if (isArchivingCurrentAgent) {
    return null;
  }

  return (
    <ActiveAgentComposer
      agentId={agentId}
      serverId={serverId}
      panelInstanceId={panelInstanceId}
      isPaneFocused={isPaneFocused}
      cwd={cwd}
      isSubmitLoading={isSubmitLoading}
      agentInputDraft={agentInputDraft}
      composerFocusRequestId={composerFocusRequestId}
      editingSession={editingSession}
      workspaceHasTopic={workspaceHasTopic}
      onAttentionInputFocus={onAttentionInputFocus}
      onAttentionPromptSend={onAttentionPromptSend}
      onComposerHeightChange={onComposerHeightChange}
      onMessageSent={onMessageSent}
      onMessageSubmitStart={onMessageSubmitStart}
      onComposerUserActivity={onComposerUserActivity}
      onErrorToast={onErrorToast}
    />
  );
});

function ActiveAgentComposer({
  agentId,
  serverId,
  panelInstanceId,
  isPaneFocused,
  cwd,
  isSubmitLoading,
  agentInputDraft,
  composerFocusRequestId,
  editingSession,
  workspaceHasTopic,
  onAttentionInputFocus,
  onAttentionPromptSend,
  onComposerHeightChange,
  onMessageSent,
  onMessageSubmitStart,
  onComposerUserActivity,
  onErrorToast,
}: {
  agentId: string;
  serverId: string;
  panelInstanceId: symbol;
  isPaneFocused: boolean;
  cwd: string;
  isSubmitLoading: boolean;
  agentInputDraft: AgentInputDraft;
  composerFocusRequestId: number;
  editingSession: ComposerEditingSession;
  workspaceHasTopic: boolean;
  onAttentionInputFocus: () => void;
  onAttentionPromptSend: () => void;
  onComposerHeightChange: (height: number) => void;
  onMessageSent: () => void;
  onMessageSubmitStart: () => (() => void) | undefined;
  onComposerUserActivity: () => void;
  onErrorToast?: (message: string) => void;
}) {
  const isCompactFormFactor = useIsCompactFormFactor();
  const { onLayout: onInputAreaLayout, isBelow: isCompactComposerLayout } = useContainerWidthBelow(
    COMPACT_CONTENT_WIDTH,
    { initialIsBelow: isCompactFormFactor },
  );
  const paneContext = usePaneContext();
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const { workspaceId, tabId, target, retargetCurrentTab } = paneContext;
  const { t } = useTranslation();
  const isCurrentAgentTab =
    paneContext.serverId === serverId && target.kind === "agent" && target.agentId === agentId;
  const allowSideChat = useSessionStore(
    (state) =>
      isCurrentAgentTab &&
      // COMPAT(agentSideChat): added in v0.17.0, remove gate after 2027-06-01.
      selectHostFeature(state, serverId, "agentSideChat") &&
      isSideChatMainAgent(
        resolveChatAgentFromSession(state, serverId, agentId),
        workspaceId,
        serverId,
      ),
  );
  const { archiveAgent } = useArchiveAgent();
  const closeWorkspaceTab = useWorkspaceLayoutStore((state) => state.closeTab);
  const hideWorkspaceAgent = useWorkspaceLayoutStore((state) => state.hideAgent);
  const unpinWorkspaceAgent = useWorkspaceLayoutStore((state) => state.unpinAgent);
  const workspaceAttachmentScopeKey = useWorkspaceAttachmentScopeKey({
    serverId,
    cwd,
    workspaceId,
  });
  const attachmentScopeKeys = useMemo(
    () => [workspaceAttachmentScopeKey],
    [workspaceAttachmentScopeKey],
  );
  const handleOpenWorkspaceAttachment = useCallback(
    (attachment: WorkspaceComposerAttachment) => {
      if (attachment.kind !== "review") {
        return;
      }
      openWorkspaceChanges({
        isCompact: isCompactFormFactor,
        workspaceKey: buildWorkspaceTabPersistenceKey({ serverId, workspaceId }),
        preferences: openInSidePane,
      });
    },
    [isCompactFormFactor, openInSidePane, serverId, workspaceId],
  );

  const handleClientSlashCommand = useCallback(
    async (command: ClientSlashCommand) => {
      const state = useSessionStore.getState();
      const agent = resolveChatAgentFromSession(state, serverId, agentId);
      if (!agent) {
        throw new Error("Agent not found");
      }
      if (command.kind === "side-chat") {
        if (
          !isCurrentAgentTab ||
          !selectHostFeature(state, serverId, "agentSideChat") ||
          !isSideChatMainAgent(agent, workspaceId, serverId) ||
          agent.cwd !== cwd
        ) {
          throw new Error(t("message.actions.forkUnavailable"));
        }
        const session = state.sessions[serverId];
        const setup = buildSideChatDraftSetup({
          agentId,
          agent,
          timeline: selectAgentTimelineState(session, agentId),
          liveItems: session?.agentStreamHead.get(agentId),
          text: command.argumentText,
        });
        if (!setup) throw new Error(t("message.actions.forkUnavailable"));
        openSideChatDraft({ serverId, workspaceId, setup });
        return;
      }

      const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
      if (workspaceKey) {
        unpinWorkspaceAgent(workspaceKey, agentId);
        hideWorkspaceAgent(workspaceKey, agentId);
      }

      if (command.kind === "replace-agent-with-draft") {
        retargetCurrentTab({
          kind: "draft",
          draftId: generateDraftId(),
          setup: buildDraftAgentSetup(agent),
        });
      } else if (workspaceKey) {
        closeWorkspaceTab(workspaceKey, tabId);
      }

      await archiveAgent({ serverId, agentId });
    },
    [
      agentId,
      archiveAgent,
      closeWorkspaceTab,
      cwd,
      hideWorkspaceAgent,
      isCurrentAgentTab,
      retargetCurrentTab,
      serverId,
      tabId,
      t,
      unpinWorkspaceAgent,
      workspaceId,
    ],
  );

  const {
    activeReplyTopic,
    topicDraftKey,
    topicBurstDraftKey,
    submittingTopicDraftKey,
    topicQueue,
    supportsBurstSubmission,
    resolveBurstTopicDelivery,
    replyContext,
    getSubmitBlockReason,
    handleSubmitTopicReply,
    sendQueuedTopicReply,
  } = useActiveTopicComposer({
    serverId,
    workspaceId,
    workspaceHasTopic,
    agentId,
    tabId,
    panelInstanceId,
    agentInputDraft,
    onErrorToast,
    onMessageSent,
    onMessageSubmitStart,
  });
  const mainControlRoute = useMainControlRouteScope(
    serverId,
    workspaceId,
    agentId,
    isCurrentAgentTab && isPaneFocused && !activeReplyTopic,
    workspaceHasTopic,
  );
  const DraftComposer = topicDraftKey ? ScopedTopicDraftComposer : Composer;

  return (
    <View style={animatedStaticStyles.inputAreaWrapper} onLayout={onInputAreaLayout}>
      <DraftComposer
        key={topicDraftKey ?? agentId}
        mainControlRoute={mainControlRoute}
        topicDraftKey={topicDraftKey}
        topicBurstDraftKey={topicBurstDraftKey}
        topicQueue={topicQueue}
        onDeliverQueuedTopic={sendQueuedTopicReply}
        agentId={agentId}
        serverId={serverId}
        workspaceId={workspaceId}
        blurOnSubmit={isNative}
        isPaneFocused={isPaneFocused}
        textSource={agentInputDraft.textSource}
        onChangeText={agentInputDraft.editText}
        textReplacement={agentInputDraft.textReplacement}
        attachments={agentInputDraft.attachments}
        attachmentScopeKeys={
          // Workspace-shared attachments stay in the root draft as topic recipients change.
          activeReplyTopic && !activeReplyTopic.decisionContext ? undefined : attachmentScopeKeys
        }
        onOpenWorkspaceAttachment={handleOpenWorkspaceAttachment}
        onChangeAttachments={agentInputDraft.setAttachments}
        cwd={cwd}
        clearDraft={agentInputDraft.clear}
        editingSession={editingSession}
        autoFocus
        autoFocusKey={`${agentInputDraft.attachmentFocusRequestId}:${composerFocusRequestId}`}
        isSubmitLoading={
          isSubmitLoading || Boolean(topicDraftKey && submittingTopicDraftKey === topicDraftKey)
        }
        replyContext={replyContext}
        getSubmitBlockReason={activeReplyTopic ? getSubmitBlockReason : undefined}
        onAttentionInputFocus={onAttentionInputFocus}
        onAttentionPromptSend={onAttentionPromptSend}
        onComposerHeightChange={onComposerHeightChange}
        onMessageSent={onMessageSent}
        onMessageSubmitStart={onMessageSubmitStart}
        onComposerUserActivity={onComposerUserActivity}
        onSubmitMessage={activeReplyTopic ? handleSubmitTopicReply : undefined}
        supportsBurstSubmission={supportsBurstSubmission}
        resolveBurstTopicDelivery={resolveBurstTopicDelivery}
        onClientSlashCommand={handleClientSlashCommand}
        allowSideChat={allowSideChat}
        isCompactLayout={isCompactComposerLayout}
      />
    </View>
  );
}

function useMainControlRouteScope(
  serverId: string,
  workspaceId: string,
  agentId: string,
  active: boolean,
  workspaceHasTopic: boolean,
): MainControlRouteScope | undefined {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const supportsAuxiliaryModel = useHostFeature(serverId, "mainControlAuxiliaryModel");
  const supportsTopicThreads = useHostFeature(serverId, "workspaceTopicThreads");
  const supportsTopicControl = useHostFeature(serverId, "workspaceTopicControlV1");
  const supportsForgeAttachments = useHostFeature(serverId, "forgeSearch");
  const main = useSessionStore(
    (state) =>
      active &&
      isSideChatMainAgent(
        resolveChatAgentFromSession(state, serverId, agentId),
        workspaceId,
        serverId,
      ),
  );
  const { config } = useDaemonConfig(main && supportsAuxiliaryModel ? serverId : null);
  const modelKey = fastRouteModelKey(config);
  const client = useHostRuntimeClient(serverId);
  const online = useHostRuntimeIsConnected(serverId);
  const observe =
    workspaceHasTopic &&
    main &&
    online &&
    supportsAuxiliaryModel &&
    supportsTopicThreads &&
    supportsTopicControl;
  const { view } = useTopicControlObservation(client, workspaceId, agentId, observe);
  const { query: tasksQuery } = useWorkspaceTasks(serverId, workspaceId, observe);
  const topicAgentKey = buildTopicAgentKey(serverId, agentId);
  const selections = useTopicStreamViewStore((state) => state.explicitControlRecipientByTopic);
  const session = useSessionStore((state) => (main ? state.sessions[serverId] : undefined));
  const topicContext = useRef<TopicControlObservation | null>(null);
  useLayoutEffect(() => {
    topicContext.current = view;
    return () => {
      topicContext.current = null;
    };
  }, [view]);

  const bindings = useCallback(
    (
      authority: TopicControlObservation | null,
      current: typeof session,
      tasks: readonly WorkspaceTaskSummary[] | undefined,
      explicit: typeof selections,
    ) => {
      const agents = [...(current?.agents.values() ?? [])].filter((agent) =>
        isRouteSpecialist(agent, serverId, workspaceId, agentId),
      );
      const titles = new Map<string, string>();
      for (const item of current?.agentStreamTail.get(agentId) ?? []) {
        if (item.kind === "user_message" && item.messageId) titles.set(item.messageId, item.text);
      }
      const topics = [...(authority?.topics?.values() ?? [])].flatMap((topic) => {
        const { scope } = topic;
        if (
          !topicControlCanWrite(authority, topic) ||
          scope.workspaceId !== workspaceId ||
          scope.mainAgentId !== agentId ||
          (!scope.taskId && !scope.rootMessageId)
        )
          return [];
        const task = tasks?.find(({ taskId }) => taskId === scope.taskId);
        const explicitDelegationId =
          explicit[buildTopicControlSelectionKey({ ...scope, serverId })];
        const recipient = resolveObservedTopicRecipient(
          topic,
          task,
          explicitDelegationId,
          serverId,
        );
        if (
          !recipient ||
          ![agentId, ...agents.map(({ id }) => id)].includes(recipient.targetAgentId)
        )
          return [];
        return [
          {
            scope,
            title: task?.title ?? titles.get(scope.rootMessageId ?? "") ?? "",
            recipient,
            explicitDelegationId,
            key: JSON.stringify([
              scope.workspaceId,
              scope.mainAgentId,
              scope.topicKey,
              scope.taskId,
              scope.rootMessageId,
              recipient.targetServerId,
              recipient.targetAgentId,
              explicitDelegationId,
              topic.delegations
                .map(({ delegationId, recipient: delegated, turn }) => [
                  delegationId,
                  delegated.targetAgentId,
                  delegated.targetServerId,
                  turn?.sessionGeneration,
                ])
                .sort(),
            ]),
          },
        ];
      });
      return { agents, topics };
    },
    [agentId, serverId, workspaceId],
  );

  const currentBindings = useCallback(() => {
    const state = useSessionStore.getState().sessions[serverId];
    const source = getHostRuntimeStore().getSnapshot(serverId);
    const tasks = queryClient.getQueryData<WorkspaceTaskSummary[]>(
      workspaceTasksQueryKey(
        serverId,
        workspaceId,
        source?.clientGeneration,
        source?.connectionEpoch,
      ),
    );
    return bindings(
      topicContext.current,
      state,
      tasks,
      useTopicStreamViewStore.getState().explicitControlRecipientByTopic,
    );
  }, [bindings, queryClient, serverId, workspaceId]);
  const contextKey = mainRouteContextKey(bindings(view, session, tasksQuery.data, selections));

  const isCurrent = useCallback(() => {
    const runtime = getHostRuntimeStore().getSnapshot(serverId);
    const state = useSessionStore.getState();
    const agent = resolveChatAgentFromSession(state, serverId, agentId);
    return (
      isHostRuntimeConnected(runtime) &&
      runtime?.client === client &&
      agent?.archivedAt == null &&
      isSideChatMainAgent(agent, workspaceId, serverId) &&
      !useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[topicAgentKey]
    );
  }, [agentId, client, serverId, topicAgentKey, workspaceId]);

  const scopeActive = useRef(false);
  useLayoutEffect(() => {
    scopeActive.current = main && online;
    return () => {
      scopeActive.current = false;
    };
  }, [main, online]);

  const canRequest = useCallback(() => {
    const configState = queryClient.getQueryState<MutableDaemonConfig>(
      daemonConfigQueryKey(serverId),
    );
    return (
      scopeActive.current &&
      isCurrent() &&
      selectHostFeature(useSessionStore.getState(), serverId, "mainControlAuxiliaryModel") &&
      !!modelKey &&
      configState?.status === "success" &&
      !configState.isInvalidated &&
      modelKey === fastRouteModelKey(configState.data) &&
      contextKey === mainRouteContextKey(currentBindings())
    );
  }, [contextKey, currentBindings, isCurrent, modelKey, queryClient, serverId]);

  const classify = useCallback<MainControlRouteScope["classify"]>(
    (parts, hasAttachments) => {
      const { agents, topics } = currentBindings();
      return classifyMainControlRouteDraft(
        parts,
        [
          ...agents.map(({ id, title }) => ({
            target: { kind: "agent" as const, id },
            title: title ?? "",
          })),
          ...topics.map(({ scope, title }) => ({
            target: { kind: "topic" as const, id: scope.topicKey },
            title,
          })),
        ],
        hasAttachments,
      );
    },
    [currentBindings],
  );

  const resolveTarget = useCallback<MainControlRouteScope["resolveTarget"]>(
    (target) => {
      if (!scopeActive.current || !isCurrent() || !client) return null;
      const { agents, topics } = currentBindings();
      if (target.kind === "agent") {
        const specialist = agents.find(({ id }) => id === target.id);
        const canSendToSpecialist = () => {
          const permissions = client.getLastServerInfoMessage()?.permissions;
          return (
            permissions?.includes("workspace.write") === true && permissions.includes("hub.execute")
          );
        };
        if (!specialist || !canSendToSpecialist()) return null;
        return {
          target,
          key: JSON.stringify([serverId, workspaceId, "agent", target.id]),
          canWrite: () =>
            scopeActive.current &&
            isCurrent() &&
            canSendToSpecialist() &&
            currentBindings().agents.some(({ id }) => id === target.id),
        };
      }
      const topic = topics.find(({ scope }) => scope.topicKey === target.id);
      if (!topic) return null;
      const { scope, recipient, explicitDelegationId, key } = topic;
      const signal = topicContext.current?.signal;
      const bindingIsCurrent = () =>
        scopeActive.current &&
        isCurrent() &&
        !signal?.aborted &&
        currentBindings().topics.some((binding) => binding.key === key);
      const isMainRecipient = recipient.targetAgentId === agentId;
      return {
        target,
        key,
        attachmentProfile: isMainRecipient ? "topic-thread" : undefined,
        canWrite: bindingIsCurrent,
        async submit(payload, quotesInlined, stillCurrent) {
          const canWrite = () => bindingIsCurrent() && stillCurrent();
          const changed = () => new Error(t("topicWorkbench.control.targetChanged"));
          if (!canWrite()) throw changed();
          const route =
            !isMainRecipient || explicitDelegationId
              ? await resolveTopicRoute(client, scope, "queue", explicitDelegationId)
              : null;
          if (
            (!isMainRecipient || explicitDelegationId) &&
            (!route ||
              route.recipient.targetAgentId !== recipient.targetAgentId ||
              route.recipient.targetServerId !== recipient.targetServerId)
          )
            throw changed();
          if (!canWrite()) throw changed();
          const routeMode = isMainRecipient ? "main" : "auto";
          const expectedBurstRecipient = resolveTopicBurstRecipient({
            routeMode,
            mainAgentId: agentId,
            hasLeadAgent: !isMainRecipient,
            verifiedRecipient: route,
          });
          if (!expectedBurstRecipient) throw changed();
          const sent = await submitActiveTopicReply({
            queryClient,
            serverId,
            workspaceId,
            agentId,
            payload,
            activeReplyTopic: {
              topicKey: scope.topicKey,
              taskId: scope.taskId,
              rootMessageId: scope.rootMessageId,
              promptPreview: topic.title,
              routeMode,
            },
            control: {
              route,
              explicitDelegationId,
              signal,
              canWrite,
              expectedBurstRecipient,
              burstQuotesInlined: quotesInlined,
            },
            supportsTopicThreads: true,
            supportsForgeAttachments,
            clientMessageId: payload.clientMessageId,
            disconnectedMessage: t("workspace.terminal.hostDisconnected"),
          });
          if (!sent) throw new Error(t("composer.errors.failedToSend"));
        },
      };
    },
    [
      agentId,
      client,
      currentBindings,
      isCurrent,
      queryClient,
      serverId,
      supportsForgeAttachments,
      t,
      workspaceId,
    ],
  );

  return useMemo(
    () =>
      main && online
        ? {
            modelKey: supportsAuxiliaryModel ? modelKey : undefined,
            contextKey,
            canRequest,
            classify,
            resolveTarget,
          }
        : undefined,
    [
      main,
      online,
      supportsAuxiliaryModel,
      modelKey,
      contextKey,
      canRequest,
      classify,
      resolveTarget,
    ],
  );
}

function resolveObservedTopicRecipient(
  topic: TopicControlView,
  task: WorkspaceTaskSummary | undefined,
  explicitDelegationId: string | undefined,
  serverId: string,
) {
  // A missing task or a vanished lead must never silently redirect a topic send to Main.
  if (topic.scope.taskId && (!task || ["completed", "deferred", "canceled"].includes(task.status)))
    return;
  const recipient = explicitDelegationId
    ? topic.delegations.find(({ delegationId }) => delegationId === explicitDelegationId)?.recipient
    : {
        targetAgentId: task?.leadAgentId ?? topic.scope.mainAgentId,
        targetServerId: task?.leadAgentId ? (task.leadServerId ?? serverId) : serverId,
      };
  return recipient?.targetServerId === serverId ? recipient : undefined;
}

function isRouteSpecialist(
  agent: Agent,
  serverId: string,
  workspaceId: string,
  mainAgentId: string,
) {
  const parent = getParentAddressFromLabels(agent.labels, serverId);
  return (
    agent.serverId === serverId &&
    agent.workspaceId === workspaceId &&
    !agent.archivedAt &&
    agent.id !== mainAgentId &&
    (parent
      ? parent.agentId === mainAgentId && parent.serverId === serverId
      : agent.parentAgentId === mainAgentId)
  );
}

function mainRouteContextKey(directory: {
  agents: readonly Agent[];
  topics: readonly { key: string; title: string }[];
}) {
  return JSON.stringify([
    directory.agents.map(({ id, title }) => [id, title]).sort(),
    directory.topics.map(({ key, title }) => [key, title]).sort(),
  ]);
}

function compactReplyRecipientLabel(
  t: ReturnType<typeof useTranslation>["t"],
  target: ActiveTopicReplyTarget,
  recipient?: ResolvedTopicRoute | null,
) {
  if (target.routeMode === "main") return t("topicWorkbench.topicStream.replyToMain");
  if (recipient === null) return t("topicWorkbench.control.recipientUnavailable");
  if (recipient)
    return t("topicWorkbench.control.sourceRecipient", {
      agent: recipient.recipient.targetAgentId,
      host: recipient.recipient.targetServerId,
    });
  return t("topicWorkbench.topicStream.replyToLead", {
    name: target.leadTitle || t("topicWorkbench.topicStream.leadFallbackName"),
  });
}

function topicSelectionKey(target: ActiveTopicReplyTarget) {
  return JSON.stringify([
    target.topicKey,
    target.rootMessageId,
    target.taskId,
    target.routeMode,
    target.leadServerId,
    target.leadAgentId,
  ]);
}

// External quote actions resolve the same confirmed scope as the visible composer.
interface VisibleTopicDraft {
  tabId: string;
  panelId: symbol;
  selection: string;
  delegationId?: string;
  key: string;
}

interface ResolveVisibleReplyDraftOptions {
  sourceTabId?: string;
  sourcePanelId?: symbol;
}

const visibleTopicDrafts = new Map<string, Set<VisibleTopicDraft>>();

function uniqueVisibleDraftKey(candidates: readonly VisibleTopicDraft[]): string | null {
  let resolvedKey: string | null = null;
  for (const candidate of candidates) {
    if (resolvedKey === null) {
      resolvedKey = candidate.key;
    } else if (resolvedKey !== candidate.key) {
      return null;
    }
  }
  return resolvedKey;
}

function resolveVisibleReplyDraftKey(
  serverId: string,
  workspaceId: string,
  agentId: string,
  options?: ResolveVisibleReplyDraftOptions,
): string | null {
  const state = useTopicStreamViewStore.getState();
  const target = state.activeReplyTopicByAgentKey[buildTopicAgentKey(serverId, agentId)] ?? null;
  if (!target || target.decisionContext) {
    return resolveReplyComposerDraftKey({ serverId, workspaceId, agentId, target });
  }
  const bindings = visibleTopicDrafts.get(JSON.stringify([serverId, workspaceId, agentId]));
  const session = useSessionStore.getState();
  const supportsTopicControl =
    Boolean(selectWorkspace(session, serverId, workspaceId)?.topic) &&
    selectHostFeature(session, serverId, "workspaceTopicControlV1");
  const delegationId = supportsTopicControl
    ? state.explicitControlRecipientByTopic[
        buildTopicControlSelectionKey({
          serverId,
          workspaceId,
          mainAgentId: agentId,
          topicKey: target.topicKey,
        })
      ]
    : undefined;
  const selection = topicSelectionKey(target);
  const matching = bindings
    ? [...bindings].filter(
        (binding) => binding.selection === selection && binding.delegationId === delegationId,
      )
    : [];

  if (options?.sourcePanelId) {
    const ownPanelMatches = matching.filter(
      (binding) =>
        binding.panelId === options.sourcePanelId &&
        (!options.sourceTabId || binding.tabId === options.sourceTabId),
    );
    return ownPanelMatches.length > 0 ? uniqueVisibleDraftKey(ownPanelMatches) : null;
  }

  if (options?.sourceTabId) {
    const ownTabMatches = matching.filter((binding) => binding.tabId === options.sourceTabId);
    if (ownTabMatches.length > 0) {
      return uniqueVisibleDraftKey(ownTabMatches);
    }
  } else if (matching.length > 0) {
    // Multiple visible panels for the same agent must agree on one exact draft key; never guess.
    return uniqueVisibleDraftKey(matching);
  }

  // Without a matching visible panel, bind only when the recipient is explicitly determined.
  const hasExplicitRecipient =
    !supportsTopicControl || target.routeMode === "main" || Boolean(delegationId);
  if (!hasExplicitRecipient) {
    return null;
  }
  return compactTopicReplyDraftKey(
    resolveReplyComposerDraftKey({ serverId, workspaceId, agentId, target }),
    target,
    supportsTopicControl ? { route: null, explicitDelegationId: delegationId } : undefined,
  );
}

function isCheckingTopicWriteAccess(
  authority: ReturnType<typeof useTopicControlObservation>["view"],
  topicKey?: string,
) {
  if (!authority) return true;
  return (
    authority.access === "write" &&
    (!authority.topics || Boolean(topicKey && authority.pending.has(topicKey)))
  );
}

function useTopicComposerAuthority({
  serverId,
  workspaceId,
  workspaceHasTopic,
  agentId,
  controlTarget,
  hasRecoveredDrafts,
}: {
  serverId: string;
  workspaceId: string;
  workspaceHasTopic: boolean;
  agentId: string;
  controlTarget: ActiveTopicReplyTarget | null;
  hasRecoveredDrafts: boolean;
}) {
  const supportsTopicControl =
    useHostFeature(serverId, "workspaceTopicControlV1") && workspaceHasTopic;
  const topicControlClient = useHostRuntimeClient(serverId);
  const topicControlOnline = useHostRuntimeIsConnected(serverId);
  const controlTopicKey = controlTarget?.topicKey;
  const explicitDelegationId = useTopicStreamViewStore((state) =>
    controlTopicKey
      ? state.explicitControlRecipientByTopic[
          buildTopicControlSelectionKey({
            serverId,
            workspaceId,
            mainAgentId: agentId,
            topicKey: controlTopicKey,
          })
        ]
      : undefined,
  );
  const { view: topicAuthority } = useTopicControlObservation(
    topicControlClient,
    workspaceId,
    agentId,
    supportsTopicControl && topicControlOnline && Boolean(controlTopicKey || hasRecoveredDrafts),
  );
  const topics = topicAuthority?.topics ?? null;
  const controlView = controlTarget ? matchTopicControl(topics, controlTarget) : undefined;
  const canWrite = useMemo(
    () => topicWriteGuard(supportsTopicControl, topicAuthority, controlView),
    [controlView, supportsTopicControl, topicAuthority],
  );
  const maySubmitTopicReply = canWrite();
  const verifiedTopicRoute = useVerifiedTopicRoute(
    topicControlClient,
    controlView?.scope ?? null,
    Boolean(controlTarget && !controlTarget.decisionContext && maySubmitTopicReply),
    explicitDelegationId,
    controlView?.revision,
    controlView,
  );
  const topicControlRecipient = supportsTopicControl ? verifiedTopicRoute : undefined;
  const controlRoute = useMemo(
    () => (supportsTopicControl ? { route: verifiedTopicRoute, explicitDelegationId } : undefined),
    [explicitDelegationId, supportsTopicControl, verifiedTopicRoute],
  );
  const checkingTopicWriteAccess =
    supportsTopicControl &&
    topicControlOnline &&
    isCheckingTopicWriteAccess(topicAuthority, controlView?.scope.topicKey ?? controlTopicKey);
  return {
    canWrite,
    checkingTopicWriteAccess,
    topicAuthority,
    controlRoute,
    topicControlRecipient,
  };
}

function topicDestinationKey(target: ActiveTopicReplyTarget) {
  return JSON.stringify([target.topicKey, target.rootMessageId, target.taskId]);
}

export function resolveCompactTopicDelivery(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  target: ActiveTopicReplyTarget;
  text: string;
  supportsTopicThreads: boolean;
  control?: TopicReplyControl;
}): BurstTopicDelivery | null {
  const { target, agentId, serverId, workspaceId, text, supportsTopicThreads, control } = input;
  if (!control) return null;
  const recipient = resolveTopicBurstRecipient({
    routeMode: resolveTopicReplyRoute(target, text),
    mainAgentId: agentId,
    hasLeadAgent: supportsTopicThreads && Boolean(target.leadAgentId),
    verifiedRecipient: control.route,
  });
  return (
    recipient && {
      scope: JSON.stringify([
        serverId,
        workspaceId,
        agentId,
        topicDestinationKey(target),
        recipient.kind,
        recipient.kind === "main" ? recipient.agentId : recipient.identity,
      ]),
      recipient,
      ...(recipient.kind === "main" && supportsTopicThreads
        ? { attachmentProfile: "topic-thread" }
        : {}),
    }
  );
}

export function prepareTopicComposerSubmission(
  target: ActiveTopicReplyTarget,
  payload: MessagePayload,
  control: TopicReplyControl | undefined,
  resolveDelivery: ResolveBurstTopicDelivery,
  unavailableMessage: string,
): { target: ActiveTopicReplyTarget; control?: TopicReplyControl } {
  if (!payload.burstTopic || target.decisionContext) return { target, control };
  const { delivery, parts, quotesInlined } = payload.burstTopic;
  if (
    !parts.length ||
    parts.some((part) => {
      const latest = resolveDelivery(part);
      return (
        latest?.scope !== delivery.scope || latest.attachmentProfile !== delivery.attachmentProfile
      );
    })
  ) {
    throw new Error(unavailableMessage);
  }
  return {
    target: { ...target, routeMode: delivery.recipient.kind === "main" ? "main" : "auto" },
    control: {
      ...(control ?? { route: null }),
      expectedBurstRecipient: delivery.recipient,
      burstQuotesInlined: quotesInlined,
    },
  };
}

function resolveVisibleCompactDraftKey({
  target,
  baseKey,
  pendingKey,
  draftRoute,
}: {
  target: ActiveTopicReplyTarget | null;
  baseKey?: string;
  pendingKey?: string;
  draftRoute?: ActiveTopicReplyTarget["control"];
}) {
  if (!target || !baseKey) return undefined;
  return pendingKey ?? compactTopicReplyDraftKey(baseKey, target, draftRoute);
}

function useCompactTopicDraftScope({
  serverId,
  workspaceId,
  agentId,
  tabId,
  panelInstanceId,
  activeReplyTopic,
  controlRoute,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  tabId: string;
  panelInstanceId: symbol;
  activeReplyTopic: ActiveTopicReplyTarget | null;
  controlRoute?: ActiveTopicReplyTarget["control"];
}) {
  const topicBurstDraftKey = activeReplyTopic
    ? resolveReplyComposerDraftKey({ serverId, workspaceId, agentId, target: activeReplyTopic })
    : undefined;
  const selectionKey =
    activeReplyTopic && !activeReplyTopic.decisionContext
      ? topicSelectionKey(activeReplyTopic)
      : undefined;
  const automaticRecipientKey =
    activeReplyTopic?.routeMode === "auto" && controlRoute && !controlRoute.explicitDelegationId
      ? selectionKey
      : undefined;
  const verifiedDelegationId = controlRoute?.route?.delegationId;
  const [knownRecipients, setKnownRecipients] = useState<ReadonlyMap<string, string>>(new Map());
  useLayoutEffect(() => {
    if (!automaticRecipientKey || !verifiedDelegationId) return;
    setKnownRecipients((previous) =>
      previous.get(automaticRecipientKey) === verifiedDelegationId
        ? previous
        : new Map(previous).set(automaticRecipientKey, verifiedDelegationId),
    );
  }, [automaticRecipientKey, verifiedDelegationId]);
  const unresolvedDraftKey =
    activeReplyTopic && topicBurstDraftKey && automaticRecipientKey
      ? compactTopicReplyDraftKey(topicBurstDraftKey, activeReplyTopic, { route: null })
      : undefined;
  const hasUnresolvedDraft = useDraftStore((state) => {
    if (!unresolvedDraftKey) return false;
    const draft = state.getDraftInput(unresolvedDraftKey);
    return Boolean(draft && (draft.text || draft.attachments.length));
  });
  const retainedDelegationId =
    automaticRecipientKey && !verifiedDelegationId
      ? knownRecipients.get(automaticRecipientKey)
      : undefined;
  const draftRoute = retainedDelegationId
    ? { route: null, explicitDelegationId: retainedDelegationId }
    : controlRoute;
  const topicDraftKey = resolveVisibleCompactDraftKey({
    target: activeReplyTopic,
    baseKey: topicBurstDraftKey,
    draftRoute,
    pendingKey: hasUnresolvedDraft ? unresolvedDraftKey : undefined,
  });
  const registrationKey = JSON.stringify([serverId, workspaceId, agentId]);
  const explicitDelegationId = controlRoute?.explicitDelegationId;
  const isRetainedPanelActive = useRetainedPanelActive();
  useLayoutEffect(() => {
    if (!isRetainedPanelActive || !selectionKey || !topicDraftKey) return;
    const binding: VisibleTopicDraft = {
      tabId,
      panelId: panelInstanceId,
      selection: selectionKey,
      delegationId: explicitDelegationId,
      key: topicDraftKey,
    };
    const bindings = visibleTopicDrafts.get(registrationKey) ?? new Set<VisibleTopicDraft>();
    bindings.add(binding);
    visibleTopicDrafts.set(registrationKey, bindings);
    return () => {
      bindings.delete(binding);
      if (!bindings.size) visibleTopicDrafts.delete(registrationKey);
    };
  }, [
    explicitDelegationId,
    isRetainedPanelActive,
    panelInstanceId,
    registrationKey,
    selectionKey,
    tabId,
    topicDraftKey,
  ]);

  const isCurrentTopicDraft = useCallback(
    () =>
      resolveVisibleReplyDraftKey(serverId, workspaceId, agentId, {
        sourceTabId: tabId,
        sourcePanelId: panelInstanceId,
      }) === topicDraftKey,
    [agentId, panelInstanceId, serverId, tabId, topicDraftKey, workspaceId],
  );
  return { topicDraftKey, topicBurstDraftKey, isCurrentTopicDraft };
}

function buildCompactTopicReplyContext(
  t: ReturnType<typeof useTranslation>["t"],
  target: ActiveTopicReplyTarget | null,
  recipient: ResolvedTopicRoute | null | undefined,
  mayChangeRoute: boolean,
  onChangeRoute: () => void,
  onCancel: () => void,
): ComposerReplyContext | undefined {
  if (!target || target.decisionContext) return undefined;
  return {
    title: t("topicWorkbench.topicStream.replyingContextBanner", {
      preview: target.promptPreview || target.topicKey,
    }),
    status: compactReplyRecipientLabel(t, target, recipient),
    onChangeRoute:
      mayChangeRoute && (target.leadAgentId || recipient !== undefined) ? onChangeRoute : undefined,
    onCancel,
  };
}

function compactTopicSubmitBlockReason({
  t,
  target,
  canWrite,
  checkingTopicWriteAccess,
  controlRoute,
  text,
}: {
  t: ReturnType<typeof useTranslation>["t"];
  target: ActiveTopicReplyTarget | null;
  canWrite: () => boolean;
  checkingTopicWriteAccess: boolean;
  controlRoute?: ActiveTopicReplyTarget["control"];
  text: string;
}) {
  if (!target) return undefined;
  if (!canWrite()) {
    if (checkingTopicWriteAccess) {
      return t("topicWorkbench.control.checkingWriteAccess");
    }
    return t("topicWorkbench.control.writeUnavailable");
  }
  if (target.decisionContext) {
    return t("topicWorkbench.control.writeUnavailable");
  }
  if (controlRoute && !controlRoute.route && resolveTopicReplyRoute(target, text) !== "main") {
    return t("topicWorkbench.control.targetChanged");
  }
  return undefined;
}

function useActiveTopicComposer({
  serverId,
  workspaceId,
  workspaceHasTopic,
  agentId,
  tabId,
  panelInstanceId,
  agentInputDraft,
  onErrorToast,
  onMessageSent,
  onMessageSubmitStart,
}: {
  serverId: string;
  workspaceId: string;
  workspaceHasTopic: boolean;
  agentId: string;
  tabId: string;
  panelInstanceId: symbol;
  agentInputDraft: AgentInputDraft;
  onErrorToast?: (message: string) => void;
  onMessageSent: () => void;
  onMessageSubmitStart: () => (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const supportsTopicThreads = useHostFeature(serverId, "workspaceTopicThreads");
  const supportsForgeAttachments = useHostFeature(serverId, "forgeSearch");
  const topicAgentKey = buildTopicAgentKey(serverId, agentId);
  const rawActiveReplyTopic = useTopicStreamViewStore(
    (state) => state.activeReplyTopicByAgentKey[topicAgentKey] ?? null,
  );
  // Silently ignore retired decisionContext targets so old decision flows can never reopen.
  const activeReplyTopic = rawActiveReplyTopic?.decisionContext ? null : rawActiveReplyTopic;
  const decisionRecoveryScope =
    serverId && workspaceId && agentId
      ? buildDecisionRecoveryScope(serverId, workspaceId, agentId)
      : null;
  const hasPersistedDecisionRecoveries = useDecisionRecoveryStore((state) =>
    decisionRecoveryScope ? (state.byScope[decisionRecoveryScope]?.length ?? 0) > 0 : false,
  );
  useEffect(() => {
    if (!hasPersistedDecisionRecoveries || !serverId || !workspaceId || !agentId) return;
    void recoverPersistedDecisionDraftsForComposer({ serverId, workspaceId, agentId });
  }, [agentId, hasPersistedDecisionRecoveries, serverId, workspaceId]);
  const {
    canWrite,
    checkingTopicWriteAccess,
    topicAuthority,
    controlRoute,
    topicControlRecipient,
  } = useTopicComposerAuthority({
    serverId,
    workspaceId,
    workspaceHasTopic,
    agentId,
    controlTarget: activeReplyTopic,
    hasRecoveredDrafts: false,
  });
  const supportsTopicControl = controlRoute !== undefined;
  const authoritySignal = topicAuthority?.signal;
  const setActiveReplyTopic = useTopicStreamViewStore((state) => state.setActiveReplyTopic);
  const clearActiveReplyTopicIfMatches = useTopicStreamViewStore(
    (state) => state.clearActiveReplyTopicIfMatches,
  );
  const setActiveReplyRouteMode = useTopicStreamViewStore((state) => state.setActiveReplyRouteMode);
  const resolveDelivery = useCallback(
    (target: ActiveTopicReplyTarget, text: string) =>
      resolveCompactTopicDelivery({
        serverId,
        workspaceId,
        agentId,
        target,
        text,
        supportsTopicThreads,
        control: controlRoute,
      }),
    [agentId, controlRoute, serverId, supportsTopicThreads, workspaceId],
  );
  const getSubmitBlockReason = useCallback(
    (text: string) =>
      compactTopicSubmitBlockReason({
        t,
        target: activeReplyTopic,
        canWrite,
        checkingTopicWriteAccess,
        controlRoute,
        text,
      }),
    [activeReplyTopic, canWrite, checkingTopicWriteAccess, controlRoute, t],
  );
  const resolveBurstTopicDelivery = useCallback<ResolveBurstTopicDelivery>(
    ({ text }) => {
      if (!activeReplyTopic) return undefined;
      if (getSubmitBlockReason(text)) return null;
      return resolveDelivery(activeReplyTopic, text);
    },
    [activeReplyTopic, getSubmitBlockReason, resolveDelivery],
  );
  const { topicDraftKey, topicBurstDraftKey, isCurrentTopicDraft } = useCompactTopicDraftScope({
    serverId,
    workspaceId,
    agentId,
    tabId,
    panelInstanceId,
    activeReplyTopic,
    controlRoute,
  });
  const compactBurstScope = JSON.stringify(["compact-topic-composer", topicBurstDraftKey]);
  const { boxes: compactBurstBoxes } = useBurstDraft<ComposerAttachment>(compactBurstScope);
  const [submittingTopicDraftKey, setSubmittingTopicDraftKey] = useState<string>();
  const handleCancelReplyTopic = useCallback(() => {
    setActiveReplyTopic(topicAgentKey, null);
  }, [setActiveReplyTopic, topicAgentKey]);
  const handleToggleReplyRouteMode = useCallback(() => {
    if (!activeReplyTopic || !canWrite()) return;
    setActiveReplyRouteMode(topicAgentKey, activeReplyTopic.routeMode === "main" ? "auto" : "main");
  }, [activeReplyTopic, canWrite, setActiveReplyRouteMode, topicAgentKey]);
  const clearSubmittedTarget = useCallback(
    (clientMessageId: string, submittedDestination?: string | null) => {
      if (!activeReplyTopic || !topicDraftKey) return;
      finishTopicSubmission(topicDraftKey, clientMessageId);
      if (!isCurrentTopicDraft()) return;
      const hasOtherBurstDestination =
        supportsTopicControl &&
        [...compactBurstBoxes].some(
          ([destination, box]) => destination !== submittedDestination && box.segments.length > 0,
        );
      if (hasOtherBurstDestination) return;
      clearActiveReplyTopicIfMatches(topicAgentKey, {
        topicKey: activeReplyTopic.topicKey,
        taskId: activeReplyTopic.taskId,
        selection: activeReplyTopic,
      });
    },
    [
      activeReplyTopic,
      clearActiveReplyTopicIfMatches,
      compactBurstBoxes,
      isCurrentTopicDraft,
      supportsTopicControl,
      topicAgentKey,
      topicDraftKey,
    ],
  );

  const sendQueuedTopicReply = useCallback(
    async (topicReply: QueuedTopicReply, payload: MessagePayload) => {
      const onSubmitted = onMessageSubmitStart();
      const result = await deliverQueuedTopicReply({
        queryClient,
        serverId,
        agentId,
        topicReply,
        payload,
        supportsTopicThreads,
        supportsButlerV1: false,
        supportsForgeAttachments,
      });
      if (result === "recovered") return result;
      onSubmitted?.();
      onMessageSent();
    },
    [
      agentId,
      onMessageSent,
      onMessageSubmitStart,
      queryClient,
      serverId,
      supportsForgeAttachments,
      supportsTopicThreads,
    ],
  );

  const handleSubmitTopicReply = useCallback(
    async (payload: MessagePayload) => {
      const blocked = getSubmitBlockReason(payload.text);
      if (blocked) throw new Error(blocked);
      const submittedTarget = activeReplyTopic;
      if (!submittedTarget || !topicDraftKey) throw new Error(t("composer.errors.failedToSend"));
      if (!isCurrentTopicDraft()) {
        throw new Error(t("topicWorkbench.control.targetChanged"));
      }
      const clientMessageId =
        payload.clientMessageId ??
        rememberTopicSubmission(
          topicDraftKey,
          { ...submittedTarget, control: controlRoute },
          payload,
        );
      setSubmittingTopicDraftKey(topicDraftKey);
      try {
        const prepared = prepareTopicComposerSubmission(
          submittedTarget,
          payload,
          controlRoute && { ...controlRoute, signal: authoritySignal, canWrite },
          resolveBurstTopicDelivery,
          t("topicWorkbench.control.targetChanged"),
        );
        const sent = await submitActiveTopicReply({
          queryClient,
          serverId,
          workspaceId,
          agentId,
          activeReplyTopic: prepared.target,
          payload,
          control: prepared.control,
          supportsTopicThreads,
          supportsButlerV1: false,
          supportsForgeAttachments,
          clientMessageId,
          disconnectedMessage: t("workspace.terminal.hostDisconnected"),
        });
        if (!sent) throw new Error(t("composer.errors.failedToSend"));
        clearSubmittedTarget(clientMessageId, payload.burstTopic?.delivery.scope);
      } catch (err) {
        onErrorToast?.(err instanceof Error ? err.message : String(err));
        throw err;
      } finally {
        setSubmittingTopicDraftKey((key) => (key === topicDraftKey ? undefined : key));
      }
    },
    [
      authoritySignal,
      canWrite,
      controlRoute,
      activeReplyTopic,
      agentId,
      clearSubmittedTarget,
      getSubmitBlockReason,
      isCurrentTopicDraft,
      onErrorToast,
      queryClient,
      resolveBurstTopicDelivery,
      serverId,
      supportsForgeAttachments,
      supportsTopicThreads,
      t,
      topicDraftKey,
      workspaceId,
    ],
  );

  const replyContext = buildCompactTopicReplyContext(
    t,
    activeReplyTopic,
    topicControlRecipient,
    canWrite(),
    handleToggleReplyRouteMode,
    handleCancelReplyTopic,
  );

  const topicQueue = useMemo(() => {
    if (activeReplyTopic && topicDraftKey) {
      return {
        draftKey: topicDraftKey,
        canWrite,
        target: controlRoute ? { ...activeReplyTopic, control: controlRoute } : activeReplyTopic,
        onQueued: clearSubmittedTarget,
        onEditOrdinary: (text: string, attachments: AgentInputDraft["attachments"]) => {
          agentInputDraft.replaceText(text);
          agentInputDraft.setAttachments(attachments);
          handleCancelReplyTopic();
        },
      };
    }
    return undefined;
  }, [
    activeReplyTopic,
    agentInputDraft,
    canWrite,
    clearSubmittedTarget,
    controlRoute,
    handleCancelReplyTopic,
    topicDraftKey,
  ]);
  return {
    activeReplyTopic,
    topicDraftKey,
    topicBurstDraftKey,
    submittingTopicDraftKey,
    topicQueue,
    supportsBurstSubmission: !activeReplyTopic || supportsTopicControl,
    resolveBurstTopicDelivery: activeReplyTopic ? resolveBurstTopicDelivery : undefined,
    replyContext,
    getSubmitBlockReason,
    handleSubmitTopicReply,
    sendQueuedTopicReply,
  };
}

function ScopedTopicDraftComposer({
  topicDraftKey,
  ...props
}: React.ComponentProps<typeof Composer> & { topicDraftKey?: string }) {
  invariant(topicDraftKey, "A topic composer requires a draft key");
  const draft = useAgentInputDraft({ draftKey: topicDraftKey });
  return (
    <Composer
      {...props}
      topicDraftKey={topicDraftKey}
      textSource={draft.textSource}
      onChangeText={draft.editText}
      textReplacement={draft.textReplacement}
      attachments={draft.attachments}
      onChangeAttachments={draft.setAttachments}
      clearDraft={draft.clear}
      autoFocusKey={String(draft.attachmentFocusRequestId)}
      submitBehavior="preserve-and-lock"
    />
  );
}

function AgentSessionUnavailableState({
  serverLabel,
  connectionStatus,
  lastError,
  isUnknownDaemon = false,
  t,
}: {
  serverLabel: string;
  connectionStatus: HostRuntimeConnectionStatus;
  lastError: string | null;
  isUnknownDaemon?: boolean;
  t: TFunction;
}) {
  if (isUnknownDaemon) {
    return (
      <View style={styles.container}>
        <View style={styles.centerState}>
          <Text style={styles.errorText}>
            {t("agentPanel.unavailable.unknownHost", { serverLabel })}
          </Text>
          <Text style={styles.statusText}>{t("agentPanel.unavailable.addHost")}</Text>
        </View>
      </View>
    );
  }

  const isConnecting = connectionStatus === "connecting";
  const isPreparingSession = connectionStatus === "online";

  return (
    <View style={styles.container}>
      <View style={styles.centerState}>
        {isConnecting || isPreparingSession ? (
          <>
            <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
            <Text style={styles.loadingText}>
              {isPreparingSession
                ? t("agentPanel.unavailable.preparingSession", { serverLabel })
                : t("agentPanel.unavailable.connecting", { serverLabel })}
            </Text>
            <Text style={styles.statusText}>
              {isPreparingSession
                ? t("agentPanel.unavailable.showSoon")
                : t("agentPanel.unavailable.showWhenOnline")}
            </Text>
          </>
        ) : (
          <>
            <Text style={styles.offlineTitle}>
              {t("agentPanel.unavailable.reconnectingTo", { serverLabel })}
            </Text>
            <Text style={styles.offlineDescription}>
              {t("agentPanel.unavailable.showAgainWhenReachable")}
            </Text>
            {lastError ? <Text style={styles.offlineDetails}>{lastError}</Text> : null}
          </>
        )}
      </View>
    </View>
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});

const animatedStaticStyles = RNStyleSheet.create({
  content: {
    flex: 1,
    minWidth: 0,
  },
  inputAreaWrapper: {
    width: "100%",
    minWidth: 0,
    flexShrink: 1,
    // Content-sized inline; fills the dock's fullscreen slot.
    flexGrow: 1,
  },
});

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minWidth: 0,
    backgroundColor: theme.colors.surface0,
  },
  container: {
    flex: 1,
    minWidth: 0,
    backgroundColor: theme.colors.surface0,
  },
  contentContainer: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    ...(isWeb ? { userSelect: "none" as const } : {}),
  },
  timelineSyncCalloutRail: {
    width: "100%",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
  },
  timelineSyncCalloutContent: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
  timelineSyncCallout: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.statusDanger,
    borderRadius: theme.borderRadius["2xl"],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
  },
  timelineSyncCalloutText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  historySyncOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 40,
  },
  archivingOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(8, 10, 14, 0.86)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[8],
    gap: theme.spacing[3],
    zIndex: 50,
  },
  archivingTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  archivingSubtitle: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  loadingText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
    gap: theme.spacing[3],
  },
  errorContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  errorText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  errorAction: {
    marginTop: theme.spacing[4],
  },
  statusText: {
    marginTop: theme.spacing[2],
    textAlign: "center",
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  offlineTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  offlineDescription: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  offlineDetails: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  topicReplyContextRail: {
    width: "100%",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[1.5],
  },
  topicReplyContextBar: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.statusSuccess,
    backgroundColor: theme.colors.surface1,
  },
  topicReplyContextText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  topicReplyRoutePill: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  topicReplyRouteText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  sheetFactsBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  sheetFactsTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  sheetFactsText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

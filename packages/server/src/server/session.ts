import { searchPluginMentions, type MentionRuntime } from "./plugins/entity-mentions.js";
import { getFrontendMentionIngress, withFrontendMentionIngress } from "./agent/agent-prompt.js";
import {
  isTopicControlRequest,
  type TopicControlContentUpdate,
  type TopicControlService,
} from "./topic-control/service.js";
import type { ProviderFailoverService } from "./agent/failover/failover-service.js";
import { listActiveAgentsForRepo } from "./git/active-agent-guard.js";
import { runRewindDirectoryWriter } from "./agent-rewind-scope.js";
import { DiffSession } from "./diff/index.js";
import { type WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import type {
  AgentMessageBehavior,
  AgentMessageDelivery,
  AgentPromptSource,
} from "./agent/agent-messages/index.js";
import {
  AgentMessageAdmissionError,
  type InterruptedBackgroundBatch,
} from "./agent/agent-messages/delivery.js";
import {
  hasMandatoryPeerDispatchMarker,
  isSystemInjectedEnvelope,
  parseAgentMessages,
} from "./agent/agent-messages/envelope.js";
import {
  coversFinishedAttention,
  reconcileDelegationFinishedAttention,
} from "./topic-read-state/attention.js";
import type { TopicThreadStore } from "./topic-threads/store.js";
import { AgentDirectory, type BackgroundVisibility } from "./agent/directory.js";
import { ConnectedHostSession } from "./connected-hosts/index.js";
import type { ConnectedHosts } from "./connected-hosts/index.js";
import {
  assertDirectParent,
  createToolHosts,
  DirectParentRequiredError,
  readDirectParentRoute,
} from "./agent/host-operations/index.js";
import {
  createWorkspaceBaseBranchService,
  type WorkspaceBaseBranchService,
} from "./session/workspace-base-branch/service.js";
import type {
  MainControlAutopilotAction,
  MainControlAutopilotScope,
  MainControlAutopilotState,
  TopicAnchorSummary,
  WorkspaceBaseBranchSetRequest,
} from "@getpaseo/protocol/messages";

import { searchTimeline } from "./agent/chat-search/index.js";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import { BrowserAutomationHostCapabilitySchema } from "@getpaseo/protocol/browser-automation/capabilities";
import type {
  AgentHistoryArchiveScope,
  SessionEventSubscription,
  UsageReportEntry,
  ProviderUsage,
} from "@getpaseo/protocol/messages";
import { relative } from "node:path";
import { isAbsolute } from "node:path";
import { CreationService, type CreatedAgent, type TopicPromptRetry } from "./creation/index.js";
import type {
  AgentActiveTurnBehavior,
  CreationSnapshot,
  AgentCreateRequest,
} from "@getpaseo/protocol/messages";
import {
  fingerprintMessageRequest,
  type MessageReceipts,
  type QueueHandoff,
  type RecoverableAgentMessage,
} from "./message-receipts/index.js";
import {
  isDaemonBackgroundWorkItem,
  type AgentBackgroundWorkItem,
} from "./agent/background-work/index.js";
import equal from "fast-deep-equal";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { SessionDelivery, type OwnedSubscription } from "./session/owned-subscriptions/index.js";
import { v4 as uuidv4 } from "uuid";
import { lstat, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "path";
import { homedir } from "node:os";
import { CLIENT_CAPS, type ClientCapability } from "@getpaseo/protocol/client-capabilities";
import { formatPluginSourceReference } from "@getpaseo/protocol/plugin-source-reference";
import {
  serializeAgentStreamEvent,
  type AgentSnapshotPayload,
  type AgentAttachment,
  type FirstAgentContext,
  type SessionInboundMessage,
  type SessionOutboundMessage,
  type ScriptStatusUpdateMessage,
  type StartWorkspaceScriptRequest,
  type WorkspaceScriptListRequest,
  type WorkspaceScriptStartRequest,
  type WorkspaceScriptStopRequest,
  type CloseItemsRequest,
  type DirectorySuggestionsRequest,
  type ProjectPlacementPayload,
  type WorkspaceSetupSnapshot,
  type WorkspaceDescriptorPayload,
} from "./messages.js";
import type {
  TerminalManager,
  TerminalWorkspaceContributionChangedEvent,
} from "../terminal/terminal-manager.js";
import { TerminalSessionController } from "../terminal/terminal-session-controller.js";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import type { BinaryFrame } from "@getpaseo/protocol/binary-frames/index";
import {
  encodePluginEventFrame,
  encodePluginOutputFrame,
  PluginFrameOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import { CursorError } from "./pagination/cursor.js";
import { SortablePager, type SortSpec } from "./pagination/sortable-pager.js";
import { matchesAgentHistoryQuery } from "./agent-history-search.js";
import type { SpeechToTextProvider, TextToSpeechProvider } from "./speech/speech-provider.js";
import type { TurnDetectionProvider } from "./speech/turn-detection-provider.js";
import {
  buildConfigOverrides,
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAt,
} from "./persistence-hooks.js";
import {
  AgentReadRequiresLaunchError,
  ensureAgentLoaded,
  ensureUnarchivedAgentLoaded,
} from "./agent/agent-loading.js";
import { summarizeWorkspaceAgents } from "./agent/workspace-agents-summary.js";
import { resolveClientMessageId } from "./client-message-id.js";
import {
  QueuedPromptLoadError,
  readArchivedTopicMainWorkspaceId,
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
  unarchiveAgentState,
} from "./agent/agent-prompt.js";
import type {
  FinishRegistration,
  FinishSubscriptions,
} from "./agent/finish-subscriptions/index.js";
import { ParentReportRecipientUnavailableError } from "./agent/finish-subscriptions/index.js";
import {
  resolveCreateAgentTitles,
  resolveFirstAgentPromptTitle,
} from "./agent/create-agent-title.js";
import {
  PermissionResponseAdmissionError,
  respondToAgentPermission,
} from "./agent/permission-response.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import {
  createWorkspaceScriptsService,
  type WorkspaceScriptsService,
} from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  toWireDaemonConfig,
  toWireDaemonConfigError,
  type DaemonConfigStore,
} from "./daemon-config-store.js";
import {
  prepareCustomProviderCliDiscovery,
  runCustomProviderCliOperation,
} from "./agent/custom-provider-cli.js";
import { resolveFixedLauncherUpdate } from "./agent/provider-installation/fixed-launcher.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { getErrorMessage, getErrorMessageOr } from "@getpaseo/protocol/error-utils";
import { getAgentStatusPriority } from "@getpaseo/protocol/agent-state-bucket";
import {
  EXPLICIT_PARENT_REPORTING,
  getAgentProfileIdFromLabels,
  getParentAddressFromLabels,
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  PARENT_SERVER_ID_LABEL,
  getParentAgentIdFromLabels,
  isExplicitParentReportingLabels,
  isMainControlAgentLabels,
  isSideChatAgentLabels,
  SIDE_CHAT_LABEL,
  SIDE_OF_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { applyRecordPatch } from "./record-patch.js";
import type { WorkspaceGitRuntimeSnapshot, WorkspaceGitService } from "./workspace-git-service.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  clearWorkspaceAutomationBlock,
  formatWorkspaceAutomationBlockedMessage,
  isCheckoutUntrusted,
} from "./workspace-automation-gate.js";
import {
  WorkspaceLabelError,
  WorkspaceLabelStorageUncertainError,
  type WorkspaceLabelService,
} from "./workspace-labels/index.js";

import {
  AgentCommandNotDispatchedError,
  AgentIdleArchiveError,
  AgentManager,
  AgentManagerShuttingDownError,
  AgentRunCancellationError,
  backgroundReportReplacementRunOptions,
  directHumanPromptRunOptions,
  REMOTE_CHILD_RESERVATION_LABEL,
} from "./agent/agent-manager.js";
import { buildTimelinePromptIndex } from "./agent/timeline-prompt-index.js";
import { locateTimelineAnchor } from "./agent/timeline-locate.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import type {
  AgentManagerEvent,
  AgentTimelineCursor,
  AgentTimelineFetchDirection,
  AgentTimelineFetchResult,
  ManagedAgent,
  ReadPublishedSeatCatalog,
} from "./agent/agent-manager.js";
import {
  createAgentCommand,
  registerParentFinishSubscription,
} from "./agent/create-agent/create.js";
import {
  AGENT_WORKSPACE_CREATION_ERROR,
  resolveAgentCreationBackground,
  resolveCreateAgentIntent,
  type CreateAgentIntent,
  type CreateAgentCaller,
} from "./agent/create-agent/intent.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
  moveAgentToWorkspaceCommand,
  updateAgentCommand,
} from "./agent/lifecycle-command.js";
import { buildStoredAgentPayload, toAgentPayload } from "./agent/agent-projections.js";
import {
  hasReservedHierarchyLabels,
  REMOTE_HIERARCHY_DEPTH_LABEL,
  RESERVED_HIERARCHY_LABELS,
  TopicMainArchiveError,
} from "./agent/hierarchy-policy.js";
import {
  assertPluginTimelineDataSize,
  assertPluginTimelineKind,
} from "./agent/agent-timeline-content.js";
import { parsePluginClientId } from "./plugins/plugin-session-identity.js";
import { buildAgentForkContextAttachment } from "./agent/activity-curator.js";
import { sliceTimelineRowsAtBoundary } from "./agent/timeline-prefix-store.js";
import type { AgentForkSource } from "@getpaseo/protocol/messages";
import { buildAgentPrompt } from "./agent/prompt-attachments.js";
import type { StructuredGenerationDaemonConfig } from "./agent/structured-generation-providers.js";
import {
  isDeterministicRoute,
  ROUTE_DEADLINE_MS,
  untilAbort,
  type MainControlAuxiliaryModel,
} from "./agent/main-control-auxiliary-model.js";
import {
  getAgentStreamEventTurnId,
  IdleAgentMessageAdmissionError,
  IdleAgentMessageRefusedError,
  type AgentPersistenceHandle,
  type AgentPermissionResponse,
  type AgentPromptInput,
  type AgentRunOptions,
  type AgentSessionConfig,
} from "./agent/agent-sdk-types.js";
import {
  SideChatDeleteRefusedError,
  type AgentStorage,
  type StoredAgentRecord,
} from "./agent/agent-storage.js";
import { AgentWorkspaceMoveJournal } from "./agent/agent-workspace-move-journal.js";
import {
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
} from "./agent/import-sessions.js";
import { WorkspaceTaskLedgerStore } from "./agent/task-ledger/index.js";
import { listWorkspaceTaskSummaries, setWorkspaceTaskStatus } from "./task-ledger-rpc.js";
import { retiredTopicDecision } from "./topic-threads/decide.js";
import { handleDurableItemRequest } from "./durable-items/requests.js";
import type { DurableItemStore } from "./durable-items/store.js";
import { locateRetainedMainOutput, readTopicReadOutputs } from "./topic-read-state/outputs.js";
import { handleTopicReadRequest } from "./topic-read-state/requests.js";
import type { TopicReadScope, TopicReadStateStore } from "./topic-read-state/store.js";
import { handleTodoRequest, type TodoRequest } from "./todos/requests.js";
import type { WorkspaceTodoStore } from "./todos/store.js";
import { TopicDecisionError, type TopicReplyRouter } from "./topic-threads/reply-router.js";
import type {
  WorkspaceTopicReadUpdatedMessage,
  WorkspaceTodoUpdatedMessage,
} from "@getpaseo/protocol/messages";
import { listProjectSuggestions, ProjectSuggestionsRequestError } from "./project-suggestions.js";
import {
  checkoutLiteFromGitSnapshot,
  checkoutFromPersistedWorkspacePlacement,
  deriveWorkspaceDisplayName,
  generateWorkspaceId,
} from "./workspace-registry-model.js";
import { resolveWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  captureWorkspaceArchivePermit,
  createPersistedWorkspaceRecord,
  isWorkspaceArchivePending,
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  resolveWorkspaceName,
  resolveWorkspaceTopic,
  trackWorkspaceArchive,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectMutation,
  type ProjectRegistry,
  type WorkspaceMutation,
  type WorkspaceRegistry,
} from "./workspace-registry.js";
import { wrapSpokenInput } from "./voice-config.js";
import { isVoicePermissionAllowed } from "./voice-permission-policy.js";
import {
  ProjectIconReader,
  removeProjectCustomIcon,
  setProjectCustomIcon,
} from "../utils/project-custom-icon.js";
import { VoiceSessions } from "./session/voice/index.js";
import { CheckoutSession } from "./session/checkout/checkout-session.js";
import {
  createWorkspaceGitObserverService,
  type WorkspaceGitObserverService,
} from "./session/workspace-git-observer/workspace-git-observer-service.js";
import {
  createAgentStructuredTextGeneration,
  createGitMetadataGenerator,
} from "./session/checkout/git-metadata-generator.js";
import { ScheduleSession } from "./session/schedule/schedule-session.js";
import { ProviderCatalogSession } from "./session/provider/provider-catalog-session.js";
import { UsageSession } from "./session/usage/usage-session.js";
import {
  SpeechModelsSession,
  type SpeechModelsSessionOptions,
} from "./session/speech/speech-models-session.js";
import { WorkspaceFilesSession } from "./session/files/workspace-files-session.js";
import { AgentConfigSession } from "./session/agent-config/agent-config-session.js";
import { ProjectConfigSession } from "./session/project-config/project-config-session.js";
import { DaemonSession, type DaemonRuntimeConfig } from "./session/daemon/daemon-session.js";
import type { DaemonWebSocketRuntimeDiagnosticSnapshot } from "./session/daemon/diagnostics.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import { HubExecutionController } from "./hub/execution-controller.js";
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import type { PushNotifications } from "./push/index.js";
import {
  archivePersistedWorkspaceRecord,
  archiveWorkspaceContents,
  unarchiveWorkspaceAgents,
} from "./workspace-archive-service.js";
import type { ServiceProxySubsystem } from "./service-proxy.js";
import { renameCurrentBranch as renameCurrentBranchDefault } from "../utils/checkout-git.js";
import {
  createGitMutationService,
  type GitMutationService,
} from "./session/git-mutation/git-mutation-service.js";
import {
  createWorkspaceProvisioningService,
  type WorkspaceProvisioningService,
} from "./session/workspace-provisioning/workspace-provisioning-service.js";
import {
  createWorkspaceRecoveryService,
  type WorkspaceRecoveryService,
} from "./session/workspace-recovery/workspace-recovery-service.js";
import {
  createAgentUpdatesService,
  matchesAgentUpdatesFilter,
  type AgentUpdatesService,
} from "./session/agent-updates/agent-updates-service.js";
import {
  createRealpathAwarePathMatcher,
  expandTilde,
  isRealpathInsideRoot,
  normalizePathForIdentity,
} from "../utils/path.js";
import {
  searchDirectoryEntries,
  WORKSPACE_SEARCH_HIDDEN_DIRECTORIES,
} from "../utils/directory-suggestions.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { Resolvable } from "./speech/provider-resolver.js";
import type { SpeechReadinessSnapshot } from "./speech/speech-runtime.js";
import type pino from "pino";
import { ScheduleService } from "./schedule/service.js";
import {
  createGitHubService,
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  type GitHubService,
} from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  resolveWorkspaceRootAgent,
  summarizeFetchWorkspacesEntries,
  workspaceIdsOnCheckout,
  WorkspaceDirectory,
  type WorkspaceUpdatesFilter,
} from "./workspace-directory.js";
import {
  type BootstrapUpdateSnapshot,
  shouldEmitPendingBootstrapUpdate,
} from "./workspace-bootstrap-dedupe.js";
import {
  createPaseoWorktree,
  type CreatePaseoWorktreeInput,
  type CreatePaseoWorktreeResult,
} from "./paseo-worktree-service.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import {
  createPaseoWorktreeWorkflow as createWorktreeWorkflow,
  type CreatePaseoWorktreeWorkflowResult,
  handleCreatePaseoWorktreeRequest as handleCreateWorktreeRequest,
  handlePaseoWorktreeArchiveRequest as handleWorktreeArchiveRequest,
  handlePaseoWorktreeListRequest as handleWorktreeListRequest,
  handleWorkspaceSetupStatusRequest as handleWorkspaceSetupStatusRequestMessage,
  handleWorkspaceSetupRunRequest as handleWorkspaceSetupRunRequestMessage,
} from "./worktree-session.js";
import {
  archiveByScope,
  resolveWorkspaceBackingPath,
  type ActiveWorkspaceRef,
} from "./workspace-archive-service.js";
import {
  WorkspaceArchiveOperations,
  type WorkspaceArchiveUndoInput,
} from "./workspace-archive-operations.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { SessionAuthorization, type DaemonPermission } from "./authorization/index.js";

// WorkspaceDirectory tracks what each session displays. Move admission needs to see
// archive operations from every session sharing the registry.
interface WorkspaceArchiveActivity {
  moves: Map<string, Set<Promise<void>>>;
  moveQueues: Map<string, Promise<void>>;
  removingProjects: Set<string>;
}

const workspaceArchiveActivityByRegistry = new WeakMap<
  WorkspaceRegistry,
  WorkspaceArchiveActivity
>();
const externalWorkspaceArchive = Symbol("external workspace archive");

function getWorkspaceArchiveActivity(registry: WorkspaceRegistry): WorkspaceArchiveActivity {
  const existing = workspaceArchiveActivityByRegistry.get(registry);
  if (existing) return existing;
  const activity = {
    moves: new Map(),
    moveQueues: new Map(),
    removingProjects: new Set<string>(),
  };
  workspaceArchiveActivityByRegistry.set(registry, activity);
  return activity;
}

export { isWorkspaceArchivePending } from "./workspace-registry.js";

export function trackExternalWorkspaceArchive(
  registry: WorkspaceRegistry,
  workspaceIds: Iterable<string>,
  active: boolean,
): void {
  for (const workspaceId of workspaceIds) {
    trackWorkspaceArchive(registry, workspaceId, externalWorkspaceArchive, active);
  }
}

function resolveWorkspaceSetupRuntime(
  runtime: WorkspaceSetupRuntime | undefined,
): WorkspaceSetupRuntime {
  return runtime ?? new WorkspaceSetupRuntime();
}

function resolveWorkspaceArchiveOperations(
  operations: WorkspaceArchiveOperations | undefined,
): WorkspaceArchiveOperations {
  return operations ?? new WorkspaceArchiveOperations();
}

function resolveWorkspaceBaseBranchService(
  service: WorkspaceBaseBranchService | undefined,
  options: Parameters<typeof createWorkspaceBaseBranchService>[0],
): WorkspaceBaseBranchService {
  return service ?? createWorkspaceBaseBranchService(options);
}
import { WorktreeRequestError, toWorktreeWireError } from "./worktree-errors.js";
import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import {
  createProjectDirectory,
  ProjectDirectoryRequestError,
} from "./project-directory-service.js";
import { runGitCommand } from "../utils/run-git-command.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import { assertFixedStartPointSource } from "./resolve-worktree-creation-intent.js";
import {
  resolveWorkspaceWorktreeStartPoint,
  resolveWorktreeSourceCwd,
} from "./workspace-source.js";

type ProviderSubagentManagerEvent = Extract<
  AgentManagerEvent,
  { type: "provider_subagent" }
>["event"];

// TODO: Remove once all app store clients are on >=0.1.45 and understand arbitrary provider strings.
// Clients before 0.1.45 validate providers with z.enum(["claude", "codex", "opencode"]) and reject
// the entire session message if they encounter an unknown provider.
const LEGACY_PROVIDER_IDS = new Set(["claude", "codex", "opencode"]);
const FULL_AGENT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MIN_VERSION_ALL_PROVIDERS = "0.1.45";
const MIN_VERSION_EXPLICIT_WORKSPACE_RECOVERY = "0.1.105";
function projectWorkspaceDeferral(workspace: PersistedWorkspaceRecord) {
  if (workspace.snoozedUntil) return { snoozedUntil: workspace.snoozedUntil };
  if (workspace.parkedAt) return { parkedAt: workspace.parkedAt };
  return {};
}

function errorToFriendlyMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

function isAppVersionAtLeast(appVersion: string | null, minVersion: string): boolean {
  if (!appVersion) return false;
  // Strip prerelease suffix: "0.1.45-beta.4" -> "0.1.45"
  const base = appVersion.replace(/-.*$/, "");
  const parts = base.split(".").map(Number);
  const minParts = minVersion.split(".").map(Number);
  for (let i = 0; i < minParts.length; i++) {
    const a = parts[i] ?? 0;
    const b = minParts[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

function clientSupportsAllProviders(appVersion: string | null): boolean {
  return isAppVersionAtLeast(appVersion, MIN_VERSION_ALL_PROVIDERS);
}

function clientUsesLegacyWorkspaceRestore(appVersion: string | null): boolean {
  return (
    appVersion !== null && !isAppVersionAtLeast(appVersion, MIN_VERSION_EXPLICIT_WORKSPACE_RECOVERY)
  );
}

const FETCH_AGENTS_SORT_KEYS = ["status_priority", "created_at", "updated_at", "title"] as const;
const FETCH_AGENT_HISTORY_SORT_KEYS = [...FETCH_AGENTS_SORT_KEYS, "archived_at"] as const;

export function resolveWaitForFinishError(options: {
  status: "permission" | "error" | "idle";
  final: AgentSnapshotPayload | null;
}): string | null {
  if (options.status !== "error") {
    return null;
  }
  const message = options.final?.lastError;
  return typeof message === "string" && message.trim().length > 0 ? message : "Agent failed";
}

export interface SessionRuntimeMetrics {
  terminalDirectorySubscriptionCount: number;
  terminalSubscriptionCount: number;
  workspaceGitWatchedDirectoryCount: number;
  workspaceGitWorkspaceRecordCount: number;
  workspaceGitSubscriptionCount: number;
  inflightRequests: number;
  peakInflightRequests: number;
}

type FetchAgentsRequestMessage = Extract<SessionInboundMessage, { type: "fetch_agents_request" }>;
type FetchAgentHistoryRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_agent_history_request" }
>;
type AgentDirectoryRequestMessage = FetchAgentsRequestMessage | FetchAgentHistoryRequestMessage;

/**
 * Only history carries a query. The active-agents directory filters on
 * structure and never ranks, so it always reads as no query at all.
 */
function agentDirectorySearchQuery(request: AgentDirectoryRequestMessage): string {
  if (request.type !== "fetch_agent_history_request") return "";
  return request.search?.trim() ?? "";
}
type FetchAgentsRequestFilter = NonNullable<FetchAgentsRequestMessage["filter"]>;
type FetchAgentsRequestSort = NonNullable<FetchAgentsRequestMessage["sort"]>[number];
type AgentHistorySearchScope = NonNullable<FetchAgentHistoryRequestMessage["searchScope"]>;
type AgentHistorySortKey = NonNullable<FetchAgentHistoryRequestMessage["sort"]>[number]["key"];
type FetchAgentsResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"];
type FetchAgentsResponseEntry = FetchAgentsResponsePayload["entries"][number];
type FetchAgentsResponsePageInfo = FetchAgentsResponsePayload["pageInfo"];
type AgentUpdatesFilter = FetchAgentsRequestFilter;

function agentDirectoryArchiveOptions(request: AgentDirectoryRequestMessage): {
  archiveScope: AgentHistoryArchiveScope;
  filter: AgentUpdatesFilter | undefined;
  workspaceIds?: string[];
} {
  if (request.type !== "fetch_agent_history_request") {
    return { archiveScope: "all", filter: request.filter };
  }
  const archiveScope = request.archiveScope ?? "all";
  const filter =
    archiveScope === "all" && request.filter?.includeArchived !== undefined
      ? request.filter
      : { ...request.filter, includeArchived: archiveScope !== "active" };
  return { archiveScope, filter, workspaceIds: request.filter?.workspaceIds };
}

type CreateAgentRequestMessage = Extract<SessionInboundMessage, { type: "create_agent_request" }>;

function isUserAgentCreation(request: CreateAgentRequestMessage): boolean {
  return (
    request.initialPromptOrigin === "user" ||
    (request.initialPromptOrigin === undefined && request.forkFrom !== undefined)
  );
}

function sessionAgentInitialPromptSource(request: CreateAgentRequestMessage) {
  const { callerAgentId } = request;
  if (callerAgentId === undefined) return {};
  return {
    callerAgentId,
    source:
      callerAgentId && !isUserAgentCreation(request)
        ? { kind: "agent-message" as const, agentId: callerAgentId }
        : undefined,
  };
}

interface ResolvedSessionCreateAgentIntent {
  config: AgentSessionConfig;
  intent: CreateAgentIntent;
  background: boolean;
  createdDirectoryWorkspace: boolean;
}

type FetchWorkspacesRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_workspaces_request" }
>;
type FetchWorkspacesRequestFilter = NonNullable<FetchWorkspacesRequestMessage["filter"]>;
type FetchWorkspacesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"];
type FetchWorkspacesResponseEntry = FetchWorkspacesResponsePayload["entries"][number];
type FetchWorkspacesResponsePageInfo = FetchWorkspacesResponsePayload["pageInfo"];
type WorkspaceProjectDescriptorPayload = FetchWorkspacesResponsePayload["emptyProjects"][number];
type WorkspaceGithubSearchRepositoriesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace.github.search_repositories.response" }
>["payload"];
type WorkspaceUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];
type WorkspaceBootstrapSnapshot = BootstrapUpdateSnapshot &
  Pick<FetchWorkspacesResponseEntry, "archivingAt" | "syncSeq">;

interface WorkspaceUpdatesSubscriptionState {
  subscriptionId: string;
  owner: OwnedSubscription;
  syncEnabled?: boolean;
  filter?: WorkspaceUpdatesFilter;
  isBootstrapping: boolean;
  pendingUpdatesByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  lastEmittedByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  visibleEmptyProjectIds?: Set<string>;
}

type AutopilotUnavailableReason = NonNullable<MainControlAutopilotState["unavailableReason"]>;

const autopilotUnavailableMessages: Record<AutopilotUnavailableReason, string> = {
  workspace_not_topic: "Automatic advancement requires a topic workspace.",
  main_control_unsupported:
    "The current Main Control provider or mode does not support automatic advancement.",
  main_control_unavailable: "Main Control is unavailable.",
  workspace_unavailable: "Workspace is unavailable.",
  topic_unavailable: "Topic is unavailable.",
  access_denied: "Automatic advancement access changed. Retry with a fresh request.",
};

class AutopilotUnavailableError extends Error {
  constructor(readonly reason: AutopilotUnavailableReason) {
    super(autopilotUnavailableMessages[reason]);
  }
}

function autopilotMainUnavailableReason(supported: false | undefined): AutopilotUnavailableReason {
  return supported === false ? "main_control_unsupported" : "main_control_unavailable";
}

class SessionRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionRequestError";
  }
}

type QueuedMessageContext = Pick<
  SessionOptions,
  "agentManager" | "agentStorage" | "agentMessages" | "finishSubscriptions" | "serverId" | "logger"
>;

export function retainQueuedAgentMessage(error: unknown): boolean {
  return (
    error instanceof AgentManagerShuttingDownError ||
    error instanceof AgentMessageAdmissionError ||
    error instanceof AgentCommandNotDispatchedError ||
    error instanceof QueuedPromptLoadError
  );
}

async function validateDirectParentPrompt(
  context: Pick<QueuedMessageContext, "agentStorage" | "agentManager" | "serverId">,
  agentId: string,
  parent: NonNullable<ReturnType<typeof readDirectParentRoute>>,
  allowArchived = false,
): Promise<void> {
  const stored = await context.agentStorage.get(agentId);
  const labels = stored?.archivedAt
    ? stored.labels
    : (context.agentManager.getAgent(agentId)?.labels ?? stored?.labels);
  if (!context.serverId || (stored?.archivedAt && !allowArchived))
    throw new DirectParentRequiredError();
  assertDirectParent(labels, context.serverId, parent);
}

async function usesDefaultParentReporting(context: QueuedMessageContext, agentId: string) {
  const labels =
    context.agentManager.getAgent(agentId)?.labels ??
    (await context.agentStorage.get(agentId))?.labels;
  return !isExplicitParentReportingLabels(labels);
}

function registerDirectParentPromptNotification(
  finishSubscriptions: FinishSubscriptions | undefined,
  agentId: string,
  parent: ReturnType<typeof readDirectParentRoute>,
  notify?: boolean,
  automaticParent = false,
) {
  if (!parent || notify !== true) return undefined;
  if (!finishSubscriptions) throw new Error("Finish subscriptions are unavailable");
  return finishSubscriptions.register(
    {
      childAgentId: agentId,
      callerAgentId: parent.agentId,
      callerServerId: parent.serverId,
      requireParentOwnership: true,
      automaticParent,
      followupReport: true,
    },
    true,
  );
}

function registerQueuedPromptNotification(
  finishSubscriptions: FinishSubscriptions | undefined,
  agentId: string,
  message: RecoverableAgentMessage,
  automaticParent: boolean,
) {
  if (!message.notifyLocalCaller) {
    return registerDirectParentPromptNotification(
      finishSubscriptions,
      agentId,
      message.directParent,
      message.notifyOnFinish,
      automaticParent,
    );
  }
  if (!finishSubscriptions) throw new Error("Finish subscriptions are not configured");
  return finishSubscriptions.register(
    {
      childAgentId: agentId,
      callerAgentId: message.source.agentId,
      ...(message.directParent ? { requireParentOwnership: true } : {}),
      automaticParent: !!message.directParent && message.notifyOnFinish === undefined,
    },
    true,
  );
}

export async function enqueueRecoverableAgentMessage(
  context: QueuedMessageContext,
  agentId: string,
  message: RecoverableAgentMessage,
  handoff: QueueHandoff,
  restoring = false,
  validateExtraDispatch?: () => Promise<void>,
) {
  const parent = message.directParent;
  const projectMainWorkspaceId = message.projectMainDispatchWorkspaceId;
  const scope = message.topicDelegation;
  const delegations = context.agentManager.topicDelegations;
  const dispatch =
    scope && context.serverId
      ? { ...scope, agentId, serverId: context.serverId, messageId: message.messageId }
      : undefined;
  const validateTopicDispatch =
    dispatch && delegations
      ? async () => {
          const read = async (id: string) => {
            const stored = await context.agentStorage.get(id);
            return stored?.archivedAt ? undefined : (context.agentManager.getAgent(id) ?? stored);
          };
          const [main, child] = await Promise.all([read(dispatch.mainAgentId), read(agentId)]);
          if (
            main?.workspaceId !== dispatch.workspaceId ||
            !isMainControlAgentLabels(main.labels) ||
            child?.workspaceId !== dispatch.workspaceId ||
            message.source.agentId !== dispatch.mainAgentId
          )
            throw new Error("The delegation no longer belongs to this workspace.");
          return (
            context.agentManager.getAgent(agentId)?.config.title ??
            (await context.agentStorage.get(agentId))?.title ??
            undefined
          );
        }
      : undefined;
  const validateDispatch =
    parent || restoring || validateExtraDispatch || projectMainWorkspaceId
      ? async () => {
          if (parent)
            await validateDirectParentPrompt(
              context,
              agentId,
              parent,
              !restoring && message.unarchive,
            );
          if (restoring) {
            const stored = await context.agentStorage.get(agentId);
            if (!stored || stored.archivedAt) throw new Error("Queued recipient is unavailable");
          }
          if (projectMainWorkspaceId) {
            await context.agentManager.assertProjectMainDispatch(
              message.source.agentId,
              agentId,
              projectMainWorkspaceId,
            );
          }
          await validateExtraDispatch?.();
        }
      : undefined;
  const rejectDelegation = async (error: unknown) => {
    if (dispatch && delegations && !retainQueuedAgentMessage(error)) {
      try {
        await delegations.reject(dispatch);
      } catch (err) {
        context.logger.warn({ err, agentId }, "Failed to record rejected delegation");
      }
    }
  };
  // A peer reservation must be settled by delivery even if the restored recipient disappeared.
  const notification = await (async () => {
    try {
      if (!restoring || !hasMandatoryPeerDispatchMarker(message.prompt)) await validateDispatch?.();
      const title = await validateTopicDispatch?.();
      if (dispatch && delegations)
        await delegations.admit(
          { ...dispatch, title, recoverable: !handoff.waitForForegroundConfirmation },
          restoring,
        );
      return await registerQueuedPromptNotification(
        context.finishSubscriptions,
        agentId,
        message,
        await usesDefaultParentReporting(context, agentId),
      );
    } catch (error) {
      await rejectDelegation(error);
      throw error;
    }
  })();
  const rejectNotification = () =>
    notification
      ?.reject()
      .catch((err) =>
        context.logger.warn({ err, agentId }, "Failed to remove rejected finish subscription"),
      );
  try {
    const receipt = context.agentMessages.enqueue({
      recipientId: agentId,
      messageId: message.messageId,
      prompt: message.prompt,
      source: { kind: "agent-message", ...message.source },
      sessionMode: message.sessionMode,
      // Old receipts represented queue as steer. Topic dispatches also need a separate turn.
      activeTurnBehavior:
        message.activeTurnBehavior === "steer" && (dispatch || !message.immediateSteer)
          ? "queue"
          : message.activeTurnBehavior,
      unarchive: !restoring && message.unarchive,
      heldAfterStop: message.heldAfterStop,
      waitForProviderOutcome: true,
      validateDispatch,
      // A topic delegation needs a turn of its own. This also keeps it out of a
      // human prompt's batch and the provider's out-of-band command path.
      beforeProviderDispatch:
        validateTopicDispatch &&
        (async () => {
          await validateTopicDispatch();
        }),
      handoff:
        dispatch && delegations
          ? {
              ...handoff,
              async begin() {
                await delegations.submitting(dispatch);
                await handoff.begin();
              },
              async declined() {
                await handoff.declined();
                await delegations.returnToQueue(dispatch);
              },
            }
          : handoff,
      onDispatch: () => notification?.accept(),
    });
    return {
      ...receipt,
      dispatched: receipt.dispatched.catch(async (error) => {
        await rejectDelegation(error);
        await rejectNotification();
        throw error;
      }),
    };
  } catch (error) {
    await rejectDelegation(error);
    await rejectNotification();
    throw error;
  }
}

export const DEFAULT_BACKGROUND_REPORT_GRACE_WAIT_MS = 4_000;

function resolveBackgroundReportGraceWaitMs(value?: number): number {
  return value ?? DEFAULT_BACKGROUND_REPORT_GRACE_WAIT_MS;
}

function isSlashCommandPrompt(prompt: AgentPromptInput): boolean {
  const first = typeof prompt === "string" ? prompt : prompt[0];
  if (typeof first !== "string" && first?.type !== "text") return false;
  const text = typeof first === "string" ? first : first.text;
  return /^\/[^\s/]+(\s|$)/.test(text.trim());
}

export interface SessionFileSystem {
  isDirectory(path: string): Promise<boolean>;
}

const nodeSessionFileSystem: SessionFileSystem = {
  async isDirectory(path) {
    const stats = await stat(path).catch(() => null);
    return stats?.isDirectory() ?? false;
  },
};

// Stub types for features under development (modules not yet available)
type AgentMcpTransportFactory = () => Promise<unknown>;

export interface SessionOptions {
  connectedHosts?: ConnectedHosts;
  sourceId?: string;
  routed?: boolean;
  isForegroundAppSource?: (source: object) => boolean;
  authenticateAgentNotificationEvent?: (sourceAgentServerId: string) => boolean;
  browserToolsBroker?: BrowserToolsBroker | null;
  clientId: string;
  permissions: readonly DaemonPermission[];
  appVersion?: string | null;
  clientCapabilities?: Record<string, unknown> | null;
  onMessage: (msg: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, msg: SessionOutboundMessage) => void | Promise<void>;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  getConnectedHostBufferedAmount?: () => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  prepareLifecycleIntent?: (intent: SessionLifecycleIntent) => Promise<void>;
  publishWorkspaceArchiveUpdates?: (workspaceIds: Iterable<string>) => Promise<void>;
  onWorkspaceRecovered?: (workspace: PersistedWorkspaceRecord) => Promise<void>;
  publishTopicReadUpdate?: (message: WorkspaceTopicReadUpdatedMessage) => void;
  publishTodoUpdate?: (message: WorkspaceTodoUpdatedMessage) => void;
  publishScriptStatusUpdate?: (message: ScriptStatusUpdateMessage) => void;
  logger: pino.Logger;
  downloadTokenStore: DownloadTokenStore;
  pushNotifications: PushNotifications;
  paseoHome: string;
  worktreesRoot?: string;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  messageReceipts: Pick<MessageReceipts, "send"> &
    Partial<Pick<MessageReceipts, "outcome" | "reportReplyOutcome">>;
  agentMessages: AgentMessageDelivery;
  /** Grace wait before interrupting a Main Control background report turn for a human prompt. */
  backgroundReportGraceWaitMs?: number;
  finishSubscriptions?: FinishSubscriptions;
  creationService: Pick<CreationService, "create" | "subscribe">;
  projectRegistry: ProjectRegistry;
  workspaceRegistry: WorkspaceRegistry;
  durableItems?: DurableItemStore;
  topicControl?: TopicControlService;
  topicReadState?: TopicReadStateStore;
  todos?: WorkspaceTodoStore;
  topicReplyRouter?: Pick<TopicReplyRouter, "list" | "reply" | "requireMain">;
  topicThreadStore?: TopicThreadStore;
  mainControlAuxiliaryModel?: MainControlAuxiliaryModel;
  persistTopicAnchor?: (
    anchor: Omit<TopicAnchorSummary, "createdAt" | "updatedAt">,
  ) => Promise<unknown>;
  workspaceBaseBranch?: WorkspaceBaseBranchService;
  directorySync?: DirectorySyncService;
  workspaceLabelService?: WorkspaceLabelService;
  filesystem?: SessionFileSystem;
  scheduleService: ScheduleService;
  checkoutDiffManager: CheckoutDiffManager;
  github?: ForgeService;
  createAgentMcpTransport?: AgentMcpTransportFactory;
  // Injected so tests can substitute the git branch rename without module mocks;
  // defaults to the real checkout-git implementation.
  renameCurrentBranch?: typeof renameCurrentBranchDefault;
  workspaceGitService: WorkspaceGitService;
  workspaceRuntimeStore: WorkspaceRuntimeStore;
  workspaceAutoName: WorkspaceAutoName;
  daemonConfigStore: DaemonConfigStore;
  pluginRuntime?: MentionRuntime & {
    wait: import("./plugins/lifecycle/index.js").PluginLifecycle["wait"];
    before: import("./plugins/lifecycle/index.js").PluginLifecycle["before"];
    emit: import("./plugins/lifecycle/index.js").PluginLifecycle["emit"];
    hasWorktreeManager: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["hasWorktreeManager"];
    createWorktree: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["createWorktree"];
    removeWorktree: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["removeWorktree"];
    restoreWorktree: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["restoreWorktree"];
    listPlugins(): Promise<import("@getpaseo/protocol/messages").PluginListItem[]>;
    getLogs(pluginId: string): import("@getpaseo/protocol/messages").PluginLogEntry[];
    installDirectory(input: {
      path: string;
      id?: string;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    inspectDirectory(path: string): Promise<{ id: string }>;
    installSource(input: {
      source: string;
      id?: string;
      ref?: string;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    statusSources(
      pluginId?: string,
    ): Promise<import("@getpaseo/protocol/messages").PluginSourceStatusItem[]>;
    listRegistry(): Promise<import("@getpaseo/protocol/plugin-registry").PluginRegistryIndex>;
    getRegistryPlugin(
      id: string,
    ): Promise<import("@getpaseo/protocol/plugin-registry").PublishedPluginDetail>;
    previewUpdates(input: {
      pluginId?: string;
      target?: import("@getpaseo/protocol/messages").PluginUpdateSelection;
    }): Promise<import("@getpaseo/protocol/messages").PluginUpdatePreview[]>;
    applyUpdates(
      proposals: import("@getpaseo/protocol/messages").PluginUpdateProposal[],
    ): Promise<import("@getpaseo/protocol/messages").PluginUpdateResult[]>;
    updateSources(
      pluginId?: string,
    ): Promise<import("@getpaseo/protocol/messages").PluginSourceUpdateItem[]>;
    reloadPlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    enablePlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    disablePlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    removePlugin(pluginId: string): Promise<void>;
    subscribe(listener: (pluginId: string) => void): () => void;
    subscribeSettings?(listener: (pluginId: string, settingsId: string) => void): () => void;
    catalog(): Array<{ id: string; clientBundle: string; clientBundleHash?: string }>;
    invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
    subscribePluginRpc(
      pluginId: string,
      method: string,
      input: unknown,
    ): import("./plugins/runtime-subscription.js").PluginRuntimeSubscription;
    listUsageReports(options?: {
      forceRefresh?: boolean;
      reportIds?: string[];
    }): Promise<UsageReportEntry[]>;
    listLegacyUsage(): Promise<{ fetchedAt: string; providers: ProviderUsage[] }>;
  };
  orchestrationSkills?: import("./orchestration-skills/index.js").OrchestrationSkills;
  mcpBaseUrl?: string | null;
  stt: Resolvable<SpeechToTextProvider | null>;
  sttLanguage?: string;
  tts: Resolvable<TextToSpeechProvider | null>;
  speechModels?: SpeechModelsSessionOptions["runtime"];
  terminalManager: TerminalManager | null;
  providerSnapshotManager: ProviderSnapshotManager;
  providerFailover?: ProviderFailoverService;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
  serviceProxy?: ServiceProxySubsystem;
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore;
  workspaceSetupObservation?: WorkspaceSetupObservation;
  workspaceSetupRuntime?: WorkspaceSetupRuntime;
  /** Shared by every session so an undo from any connection reaches the archive it cancels. */
  workspaceArchiveOperations?: WorkspaceArchiveOperations;
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  getDaemonTcpPort?: () => number | null;
  getDaemonTcpHost?: () => string | null;
  serviceProxyPublicBaseUrl?: string | null;
  resolveScriptHealth?: (hostname: string) => ScriptHealthState | null;
  voice?: {
    turnDetection?: Resolvable<TurnDetectionProvider | null>;
  };
  voiceBridge?: {
    registerVoiceSpeakHandler?: (agentId: string, handler: VoiceSpeakHandler) => void;
    unregisterVoiceSpeakHandler?: (agentId: string) => void;
    registerVoiceCallerContext?: (agentId: string, context: VoiceCallerContext) => void;
    unregisterVoiceCallerContext?: (agentId: string) => void;
  };
  dictation?: {
    finalTimeoutMs?: number;
    stt?: Resolvable<SpeechToTextProvider | null>;
    sttLanguage?: string;
    getSpeechReadiness?: () => SpeechReadinessSnapshot;
  };
  serverId?: string;
  daemonVersion?: string;
  daemonRuntimeConfig?: DaemonRuntimeConfig;
  getWebSocketRuntimeMetrics?: () => DaemonWebSocketRuntimeDiagnosticSnapshot | null;
}

export type SessionLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
      resumeAgents: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
      resumeAgents: boolean;
    };

function parseClientCapabilities(
  capabilities: Record<string, unknown> | null | undefined,
): ReadonlySet<ClientCapability> {
  if (!capabilities) {
    return new Set();
  }
  const known = new Set<ClientCapability>(Object.values(CLIENT_CAPS));
  const result: ClientCapability[] = [];
  for (const [key, value] of Object.entries(capabilities)) {
    if (value === true && known.has(key as ClientCapability)) {
      result.push(key as ClientCapability);
    }
  }
  return new Set(result);
}

function sessionRequestId(message: SessionInboundMessage): string | null {
  if ("requestId" in message && typeof message.requestId === "string") {
    return message.requestId;
  }
  if (
    "payload" in message &&
    typeof message.payload === "object" &&
    message.payload !== null &&
    "requestId" in message.payload &&
    typeof message.payload.requestId === "string"
  ) {
    return message.payload.requestId;
  }
  return null;
}

type RegistryTransition = "created" | "unarchived" | "existing";

interface ArchivedRecordSnapshot {
  archivedAt?: string | null;
}

interface WorkspaceUpdateOptions {
  removedProjectId?: string;
  optimisticStatus?: WorkspaceDescriptorPayload["status"];
  archivedWorkspace?: PersistedWorkspaceRecord;
}

interface WorkspaceRemoval {
  subscription: WorkspaceUpdatesSubscriptionState;
  workspaceId: string;
  workspace: WorkspaceDescriptorPayload | undefined;
  lastUpdate: WorkspaceUpdatePayload | undefined;
  options: WorkspaceUpdateOptions | undefined;
}

function resolveDirectorySync(service: DirectorySyncService | undefined): DirectorySyncService {
  return service ?? new DirectorySyncService();
}

function describeRegistryTransition(record: ArchivedRecordSnapshot | null): RegistryTransition {
  if (!record) {
    return "created";
  }
  return record.archivedAt ? "unarchived" : "existing";
}

/**
 * Session represents a single connected client session.
 * It owns all state management, orchestration logic, and message processing.
 * Session has no knowledge of WebSockets - it only emits and receives messages.
 */
function resolveWorkspaceLabelService(
  service: WorkspaceLabelService | undefined,
): WorkspaceLabelService | null {
  return service ?? null;
}

function resolveSessionProviderFailover(
  provided: ProviderFailoverService | undefined,
  agentManager: AgentManager,
): ProviderFailoverService | null {
  return provided ?? agentManager.getProviderFailover() ?? null;
}

function hasInitialCreationPrompt(
  request?: Pick<AgentCreateRequest, "initialPrompt" | "images" | "attachments">,
): boolean {
  return Boolean(
    request &&
    buildAgentPrompt(request.initialPrompt?.trim() ?? "", request.images, request.attachments)
      .length,
  );
}

function firstQuestionReceipt(
  request: Pick<AgentCreateRequest, "initialPrompt" | "images" | "attachments" | "clientMessageId">,
) {
  const { initialPrompt, images, attachments, clientMessageId } = request;
  const prompt = buildAgentPrompt(initialPrompt?.trim() ?? "", images, attachments);
  if (!prompt.length) return {};
  return {
    promptMessageId: resolveClientMessageId(clientMessageId),
    promptReceiptFingerprint: fingerprintMessageRequest({
      prompt,
      activeTurnBehavior: "interrupt",
    }),
  };
}

function workspaceCreationNamingContext(
  request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
): FirstAgentContext | undefined {
  if (request.topic) return undefined;
  if (request.agent) {
    return { prompt: request.agent.initialPrompt, attachments: request.agent.attachments };
  }
  return request.firstAgentContext;
}

function getFirstAgentContext(
  trimmedPrompt: string | undefined,
  attachments: AgentCreateRequest["attachments"],
): FirstAgentContext {
  return {
    ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
    ...(attachments?.length ? { attachments } : {}),
  };
}

function workspaceLabelErrorCode(error: unknown): string {
  if (
    error instanceof WorkspaceLabelError ||
    error instanceof WorkspaceLabelStorageUncertainError ||
    error instanceof SessionRequestError
  ) {
    return error.code;
  }
  return "workspace_label_failed";
}

interface ClientActivity {
  deviceType: "web" | "mobile";
  focusedAgentId: string | null;
  focusedTerminalId: string | null;
  lastActivityAt: Date;
  appVisible: boolean;
  appVisibilityChangedAt: Date;
}

export class SourceDeliveryClosedError extends Error {
  constructor(cause?: unknown) {
    super("Source is closed", { cause });
  }
}

interface TopicReadObserver {
  owner: OwnedSubscription;
  scope: TopicReadScope;
  latest?: WorkspaceTopicReadUpdatedMessage["payload"]["snapshot"];
  ready: boolean;
}

export class Session {
  private readonly connectedHostSession: ConnectedHostSession | null;
  private routed = false;
  isRouted(): boolean {
    return this.routed;
  }
  getHostSourceId(): string {
    return this.hostSourceId;
  }
  private hostSourceId: string;
  private routedOwner = false;
  setHostSource(sourceId: string, routedOwner = false): void {
    const previousAccess = this.topicControlAccess(this.getPermissions());
    if (this.hostSourceId !== sourceId) {
      this.workspaceWriteGeneration++;
      this.workspaceReadGeneration++;
      this.topicControlAccessGeneration++;
    }
    this.hostSourceId = sourceId;
    this.routedOwner = routedOwner;
    this.updateTopicControlAccess(previousAccess);
    this.connectedHostSession?.setSource(sourceId);
  }
  setRouted(routed: boolean): void {
    if (this.routed === routed) return;
    const previousAccess = this.topicControlAccess(this.getPermissions());
    this.workspaceWriteGeneration++;
    this.workspaceReadGeneration++;
    this.topicControlAccessGeneration++;
    this.routed = routed;
    this.updateTopicControlAccess(previousAccess);
  }
  readonly delivery = new SessionDelivery(
    (source, message) => {
      if (!this.authorization.allowsOutbound(message)) return;
      if (this.onMessageToSource) return this.onMessageToSource(source, message);
      this.onMessage(message);
    },
    (source, frame) => {
      if (this.onBinaryMessageToSource) {
        return this.onBinaryMessageToSource(source, frame);
      } else this.emitBinary(frame);
    },
    (source, message) => this.workspaceSetupMessageForClient(message, source),
    (request, message) =>
      this.sessionLogger.warn(
        {
          requestType: request.type,
          messageType: message.type,
          status: message.type === "status" ? message.payload.status : undefined,
        },
        "Unrecognized reply contract; application delivery denied",
      ),
  );
  private readonly browserToolsBroker: SessionOptions["browserToolsBroker"];
  private readonly clientId: string;
  private readonly serverId: string | undefined;
  private readonly authenticateAgentNotificationEvent?: SessionOptions["authenticateAgentNotificationEvent"];
  private readonly authorization: SessionAuthorization;
  private appVersion: string | null;
  private clientCapabilities: ReadonlySet<ClientCapability>;
  private readonly sessionId: string;
  private readonly onMessage: (msg: SessionOutboundMessage) => void;
  private readonly onMessageToSource:
    | ((source: object, msg: SessionOutboundMessage) => void | Promise<void>)
    | null;
  private readonly onBinaryMessage: ((frame: Uint8Array) => void) | null;
  private readonly onBinaryMessageToSource:
    | ((source: object, frame: Uint8Array) => Promise<void>)
    | null;
  private readonly getTransportBufferedAmount: (source?: object) => number | null;
  private readonly onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | null;
  private readonly prepareLifecycleIntent:
    | ((intent: SessionLifecycleIntent) => Promise<void>)
    | null;
  private readonly onWorkspaceArchiveUpdate: SessionOptions["publishWorkspaceArchiveUpdates"];
  private readonly onWorkspaceRecovered:
    | ((workspace: PersistedWorkspaceRecord) => Promise<void>)
    | null;
  private readonly sessionLogger: pino.Logger;
  private readonly paseoHome: string;
  private readonly projectIcons: ProjectIconReader;
  private readonly worktreesRoot: string | undefined;
  private readonly rewindInitiators = new Map<string, object | undefined>();

  private agentManager: AgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly projectRegistry: ProjectRegistry;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly taskLedger: WorkspaceTaskLedgerStore;
  private readonly durableItems: DurableItemStore | undefined;
  private readonly durableItemPrincipalId: string;
  private readonly agentDirectory: AgentDirectory;
  private readonly directorySync: DirectorySyncService;
  private readonly filesystem: SessionFileSystem;
  private readonly github: ForgeService;
  private readonly renameCurrentBranch: typeof renameCurrentBranchDefault;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceRuntimeStore: WorkspaceRuntimeStore;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly gitMutation: GitMutationService;
  private readonly workspaceProvisioning: WorkspaceProvisioningService;
  private readonly workspaceRecovery: WorkspaceRecoveryService;
  private workspaceBaseBranch: WorkspaceBaseBranchService | undefined;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly topicControl?: TopicControlService;
  private readonly topicControlSubscriptions = new Map<
    object,
    Map<
      string,
      {
        workspaceId: string;
        mainAgentId: string;
        owner: OwnedSubscription;
        revision: number;
        suspended: boolean;
      }
    >
  >();
  private topicControlAccessGeneration = 0;
  private workspaceWriteGeneration = 0;
  private workspaceReadGeneration = 0;
  private readonly autopilotReadScopes = new WeakMap<
    object,
    Map<string, MainControlAutopilotScope>
  >();
  private readonly topicReadState: TopicReadStateStore | undefined;
  private readonly topicReadSubscriptions = new Map<string, TopicReadObserver>();
  private readonly todos: WorkspaceTodoStore | undefined;
  private readonly topicReplyRouter: SessionOptions["topicReplyRouter"];
  private readonly topicThreadStore: TopicThreadStore | undefined;
  private readonly mainControlAuxiliaryModel: MainControlAuxiliaryModel | undefined;
  private readonly routeRequests = new WeakMap<
    object,
    {
      requestId: string;
      controller: AbortController;
    }
  >();
  private readonly persistTopicAnchor: SessionOptions["persistTopicAnchor"];
  private readonly publishTopicReadUpdate: SessionOptions["publishTopicReadUpdate"];
  private readonly publishTodoUpdate: SessionOptions["publishTodoUpdate"];
  private readonly isForegroundAppSource: SessionOptions["isForegroundAppSource"];
  private readonly pluginRuntime: SessionOptions["pluginRuntime"];
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];
  private unsubscribeAgentEvents: (() => void) | null = null;
  private unsubscribeMainWorkspaceChanges: (() => void) | null = null;
  private unsubscribeProjectMutations: (() => void) | null = null;
  private unsubscribePluginChanges: (() => void) | null = null;
  private unsubscribeProviderFailover: (() => void) | null = null;
  private unsubscribeWorkspaceMutations: (() => void) | null = null;
  private registryMutationQueue: Promise<void> = Promise.resolve();
  private projectUpdateQueue: Promise<void> = Promise.resolve();
  private isCleanedUp = false;
  private readonly timelineSubscriptions = new Map<
    string,
    { owner: OwnedSubscription; agentIds: Set<string> }
  >();
  private readonly clientSources = new Map<
    object,
    {
      capabilities: ReadonlySet<ClientCapability>;
      appVersion: string | null;
      activity: ClientActivity | null;
      pushToken: string | null;
    }
  >();
  private unsubscribeTerminalWorkspaceContributionEvents: (() => void) | null = null;
  private readonly agentUpdates: AgentUpdatesService;
  private readonly workspaceUpdatesSubscriptions = new Map<
    string,
    WorkspaceUpdatesSubscriptionState
  >();
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly eventSubscriptions = new Map<
    string,
    {
      owner: OwnedSubscription;
      events: Set<SessionEventSubscription>;
      notifications: boolean;
      workspaceBlockers: boolean;
    }
  >();
  private readonly workspaceUpdateTails = new Map<string, Promise<void>>();
  private readonly terminalManager: TerminalManager | null;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private readonly providerFailover: ProviderFailoverService | null;
  private readonly serviceProxy: ServiceProxySubsystem | null;
  private readonly scriptRuntimeStore: WorkspaceScriptRuntimeStore | null;
  private readonly getDaemonTcpPort: (() => number | null) | null;
  private readonly getDaemonTcpHost: (() => string | null) | null;
  private readonly serviceProxyPublicBaseUrl: string | null;
  private readonly resolveScriptHealth: ((hostname: string) => ScriptHealthState | null) | null;
  private readonly terminalController: TerminalSessionController;
  private inflightRequests = 0;
  private peakInflightRequests = 0;
  private readonly workspaceSetupObservation: WorkspaceSetupObservation;
  private readonly unsubscribeSetupObservation: () => void;
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  private readonly workspaceArchiveOperations: WorkspaceArchiveOperations;
  private readonly workspaceArchiveActivity: WorkspaceArchiveActivity;
  private readonly workspaceGitObserver: WorkspaceGitObserverService;
  private readonly workspaceDirectory: WorkspaceDirectory;
  private readonly voiceSessions: VoiceSessions;
  private readonly checkoutSession: CheckoutSession;
  private readonly diffSession: DiffSession;
  private readonly scheduleSession: ScheduleSession;
  private readonly providerCatalogSession: ProviderCatalogSession;
  private readonly usageSession: UsageSession;
  private readonly speechModelsSession: SpeechModelsSession;
  private readonly workspaceFilesSession: WorkspaceFilesSession;
  private readonly agentConfigSession: AgentConfigSession;
  private readonly readPublishedSeatCatalog: ReadPublishedSeatCatalog;
  private readonly projectConfigSession: ProjectConfigSession;
  private readonly daemonSession: DaemonSession;
  private readonly hubExecutionController: HubExecutionController | null;
  private readonly workspaceScripts: WorkspaceScriptsService;
  private readonly messageReceipts: SessionOptions["messageReceipts"];
  private readonly agentMessages: AgentMessageDelivery;
  private readonly backgroundReportGraceWaitMs: number;
  private readonly finishSubscriptions?: FinishSubscriptions;
  private readonly connectedHosts?: ConnectedHosts;
  private readonly createAgentLifecycleDispatch: CreateAgentLifecycleDispatch;
  private readonly creationService: Pick<CreationService, "create" | "subscribe">;

  constructor(options: SessionOptions) {
    const {
      clientId,
      permissions,
      appVersion,
      clientCapabilities,
      onMessage,
      onMessageToSource,
      onBinaryMessage,
      onBinaryMessageToSource,
      getTransportBufferedAmount,
      onLifecycleIntent,
      prepareLifecycleIntent,
      onWorkspaceRecovered,
      publishScriptStatusUpdate,
      logger,
      downloadTokenStore,
      pushNotifications,
      paseoHome,
      worktreesRoot,
      agentManager,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      directorySync,
      workspaceLabelService,
      filesystem,
      scheduleService,
      checkoutDiffManager,
      github,
      renameCurrentBranch,
      workspaceGitService,
      workspaceRuntimeStore,
      workspaceAutoName,
      daemonConfigStore,
      pluginRuntime,
      orchestrationSkills,
      stt,
      sttLanguage,
      tts,
      speechModels,
      terminalManager,
      providerSnapshotManager,
      serviceProxy,
      scriptRuntimeStore,
      workspaceSetupObservation,
      workspaceSetupRuntime,
      workspaceArchiveOperations,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      serviceProxyPublicBaseUrl,
      resolveScriptHealth,
      voice,
      voiceBridge,
      dictation,
      serverId,
      daemonVersion,
      daemonRuntimeConfig,
      getWebSocketRuntimeMetrics,
    } = options;
    this.browserToolsBroker = options.browserToolsBroker;
    this.clientId = clientId;
    this.serverId = serverId;
    this.authenticateAgentNotificationEvent = options.authenticateAgentNotificationEvent;
    this.authorization = new SessionAuthorization(permissions);

    this.appVersion = appVersion ?? null;
    this.clientCapabilities = parseClientCapabilities(clientCapabilities);
    this.sessionId = uuidv4();
    this.hostSourceId = hostSource(options);
    this.durableItemPrincipalId = this.hostSourceId;
    this.durableItems = options.durableItems;
    this.topicControl = options.topicControl;
    this.topicReadState = options.topicReadState;
    this.todos = options.todos;
    this.topicReplyRouter = options.topicReplyRouter;
    this.topicThreadStore = options.topicThreadStore;
    this.mainControlAuxiliaryModel = options.mainControlAuxiliaryModel;
    this.persistTopicAnchor = options.persistTopicAnchor;
    this.publishTopicReadUpdate = options.publishTopicReadUpdate;
    this.publishTodoUpdate = options.publishTodoUpdate;
    this.connectedHostSession = createHostSession(options, this);
    this.connectedHosts = options.connectedHosts;
    this.onMessage = onMessage;
    this.onMessageToSource = onMessageToSource
      ? (source, message) => this.observeSourceSend(() => onMessageToSource(source, message))
      : null;
    this.onBinaryMessage = onBinaryMessage ?? null;
    this.onBinaryMessageToSource = onBinaryMessageToSource
      ? (source, frame) => this.observeSourceSend(() => onBinaryMessageToSource(source, frame))
      : null;
    this.getTransportBufferedAmount = getTransportBufferedAmount ?? (() => 0);
    this.onLifecycleIntent = onLifecycleIntent ?? null;
    this.prepareLifecycleIntent = prepareLifecycleIntent ?? null;
    this.onWorkspaceArchiveUpdate = options.publishWorkspaceArchiveUpdates;
    this.onWorkspaceRecovered = onWorkspaceRecovered ?? null;
    this.pushNotifications = pushNotifications;
    this.paseoHome = paseoHome;
    this.taskLedger = new WorkspaceTaskLedgerStore(paseoHome);
    this.messageReceipts = options.messageReceipts;
    this.agentMessages = options.agentMessages;
    this.backgroundReportGraceWaitMs = resolveBackgroundReportGraceWaitMs(
      options.backgroundReportGraceWaitMs,
    );
    this.finishSubscriptions = options.finishSubscriptions;
    this.creationService = options.creationService;
    this.projectIcons = new ProjectIconReader(paseoHome);
    this.worktreesRoot = worktreesRoot;
    this.pluginRuntime = pluginRuntime;
    this.isForegroundAppSource = options.isForegroundAppSource;
    this.orchestrationSkills = orchestrationSkills;
    this.sessionLogger = logger.child({
      module: "session",
      clientId: this.clientId,
      sessionId: this.sessionId,
    });
    this.workspaceFilesSession = new WorkspaceFilesSession({
      host: {
        emit: (msg, source) => this.emitForSource(msg, source),
        emitBinary: (frame, source) => this.emitBinaryReply(frame, source),
        hasBinaryChannel: () => this.onBinaryMessage !== null,
      },
      downloadTokenStore,
      paseoHome,
      logger: this.sessionLogger,
    });
    this.agentManager = agentManager;
    this.agentStorage = agentStorage;
    this.projectRegistry = projectRegistry;
    this.workspaceRegistry = workspaceRegistry;
    this.workspaceArchiveActivity = getWorkspaceArchiveActivity(workspaceRegistry);
    this.directorySync = resolveDirectorySync(directorySync);
    this.workspaceLabelService = resolveWorkspaceLabelService(workspaceLabelService);
    this.filesystem = filesystem ?? nodeSessionFileSystem;
    this.github = github ?? createGitHubService();
    this.renameCurrentBranch = renameCurrentBranch ?? renameCurrentBranchDefault;
    this.workspaceGitService = workspaceGitService;
    this.workspaceRuntimeStore = workspaceRuntimeStore;
    this.workspaceBaseBranch = resolveWorkspaceBaseBranchService(options.workspaceBaseBranch, {
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      workspaceRegistry: this.workspaceRegistry,
      workspaceGitService: this.workspaceGitService,
    });

    this.gitMutation = createGitMutationService({
      workspaceGitService: this.workspaceGitService,
      logger: this.sessionLogger,
    });
    this.workspaceAutoName = workspaceAutoName;
    this.workspaceProvisioning = createWorkspaceProvisioningService({
      unarchiveWorkspaceAgents: (request) =>
        unarchiveWorkspaceAgents({
          ...request,
          agentStorage: this.agentStorage,
          unarchiveAgent: (id) => unarchiveAgentState(this.agentStorage, this.agentManager, id),
          sessionLogger: this.sessionLogger,
        }),
      withCheckoutLock: this.workspaceBaseBranch.withCheckoutLock,
      lifecycle: this.pluginRuntime,
      serverId,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      workspaceGitService: this.workspaceGitService,
      isDirectory: (path) => this.filesystem.isDirectory(path),
      logger: this.sessionLogger,
    });
    this.workspaceRecovery = createWorkspaceRecoveryService({
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      worktreeManagers: this.pluginRuntime,
      getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      getProject: (projectId) => this.projectRegistry.get(projectId),
      isDirectory: (path) => this.filesystem.isDirectory(path),
      unarchiveWorkspace: async (workspace) => {
        await this.workspaceProvisioning.ensureWorkspaceRecordUnarchived(workspace);
      },
      isCheckoutUntrusted: (checkoutPath) =>
        isCheckoutUntrusted(this.workspaceRegistry, checkoutPath),
      syncCheckoutWorktreeManager: async ({
        worktreeRoot,
        worktreeManagerPluginId,
        excludeWorkspaceId,
      }) => {
        const matchesCheckout = createRealpathAwarePathMatcher(worktreeRoot);
        const workspaces = await this.workspaceRegistry.listAll();
        const timestamp = new Date().toISOString();
        for (const candidate of workspaces) {
          if (candidate.workspaceId === excludeWorkspaceId) continue;
          if (!matchesCheckout(candidate.worktreeRoot ?? candidate.cwd)) continue;
          if ((candidate.worktreeManagerPluginId ?? null) === worktreeManagerPluginId) continue;
          const { worktreeManagerPluginId: _previous, ...withoutManager } = candidate;
          const updated: PersistedWorkspaceRecord = worktreeManagerPluginId
            ? { ...withoutManager, worktreeManagerPluginId, updatedAt: timestamp }
            : { ...withoutManager, updatedAt: timestamp };
          await this.workspaceRegistry.upsert(updated);
        }
      },
    });
    this.diffSession = new DiffSession(checkoutDiffManager.streams, this.sessionLogger);
    this.checkoutSession = new CheckoutSession({
      host: {
        emit: (msg) => this.emit(msg),
        emitWorkspaceUpdateForCwd: (cwd) => this.emitWorkspaceUpdateForCwd(cwd),
        handleWorkspaceGitBranchSnapshot: (cwd, branchName) =>
          this.workspaceGitObserver.handleBranchSnapshot(cwd, branchName),
        listActiveGitAgents: (root) =>
          listActiveAgentsForRepo({
            root,
            manager: this.agentManager,
            storage: this.agentStorage,
          }),
        withGitDirectoryWrite: (cwd, write) =>
          runRewindDirectoryWriter(this.agentManager, cwd, write),
        renameCurrentBranch: (cwd, branch) => this.renameCurrentBranch(cwd, branch),
      },
      gitMutation: this.gitMutation,
      workspaceGitService: this.workspaceGitService,
      github: this.github,
      checkoutDiffManager,
      gitMetadataGenerator: createGitMetadataGenerator({
        workspaceGitService: this.workspaceGitService,
        generation: createAgentStructuredTextGeneration({
          agentManager: this.agentManager,
          providerSnapshotManager,
          readDaemonConfig: () => this.readStructuredGenerationDaemonConfig(),
          getFocusedSelection: (cwd) => this.getFocusedAgentSelectionForCwd(cwd),
          logger: this.sessionLogger,
        }),
        logger: this.sessionLogger,
      }),
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.sessionLogger,
    });
    this.workspaceGitObserver = createWorkspaceGitObserverService({
      workspaceGitService: this.workspaceGitService,
      emitWorkspaceUpdateForCwd: (cwd) => this.emitWorkspaceUpdateForCwd(cwd),
      emitStatusUpdate: (cwd, snapshot) => this.checkoutSession.emitStatusUpdate(cwd, snapshot),
      onBranchChanged,
      logger: this.sessionLogger,
    });
    this.scheduleSession = new ScheduleSession({
      host: { emit: (msg) => this.emit(msg) },
      scheduleService,
      logger: this.sessionLogger,
    });
    this.providerCatalogSession = new ProviderCatalogSession({
      host: {
        emit: (msg) => this.emit(msg),
        isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
        supportsCustomModeIcons: () => this.supports(CLIENT_CAPS.customModeIcons),
        supportsCompactProviderSnapshots: () => this.supports(CLIENT_CAPS.compactProviderSnapshots),
        publishSnapshot: (project) => {
          const delivered = new Set<object>();
          for (const subscription of this.eventSubscriptions.values()) {
            if (!subscription.events.has("providers_snapshot_update")) continue;
            const message = this.delivery.forSource(subscription.owner.source, project);
            if (message) subscription.owner.emit(message);
            delivered.add(subscription.owner.source);
          }
          // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit provider delivery after 2027-03-09.
          for (const source of this.clientSources.keys()) {
            if (
              delivered.has(source) ||
              this.delivery.isModern(source) ||
              !this.wantsEvent("providers_snapshot_update", source)
            )
              continue;
            const message = this.delivery.forSource(source, project);
            if (message) this.onMessageToSource?.(source, message);
          }
        },
        supportsProviderSnapshotReferences: () =>
          this.supports(CLIENT_CAPS.providerSnapshotReferences),
        listProviderAvailability: () =>
          this.agentManager.listProviderAvailability(this.canLaunchProviderForRead),
        listDraftControls: (config) =>
          this.canLaunchProviderForRead(config.provider)
            ? this.agentManager.listDraftControls(config)
            : Promise.resolve({ controls: [], options: {} }),
      },
      providerSnapshotManager,
      logger: this.sessionLogger,
    });
    this.usageSession = new UsageSession({
      isEnabled: () => daemonConfigStore.get().usage?.enabled !== false,
      emit: (msg) => this.emit(msg),
      runtime: pluginRuntime,
      logger: this.sessionLogger,
    });
    this.speechModelsSession = new SpeechModelsSession({
      emit: (msg) => this.emit(msg),
      runtime: speechModels,
    });
    const readSeatCatalog: ReadPublishedSeatCatalog = (provider, cwd) => {
      const entry = providerSnapshotManager
        .peekSnapshot(cwd)
        ?.records.find((record) => record.entry.provider === provider)?.entry;
      if (!entry?.enabled || entry.status !== "ready") return undefined;
      return { models: entry.models ?? [], modes: entry.modes ?? [] };
    };
    this.readPublishedSeatCatalog = readSeatCatalog;
    this.agentConfigSession = new AgentConfigSession({
      host: {
        emit: (msg) => this.emit(msg),
      },
      operations: {
        ensureLoaded: async (agentId) => {
          if (!agentManager.getAgent(agentId)) {
            const stored = await agentStorage.get(agentId);
            if (stored && !stored.archivedAt && (await agentManager.isSilentTopicSeat(stored))) {
              return;
            }
          }
          await ensureUnarchivedAgentLoaded(agentId, {
            agentManager,
            agentStorage,
            logger: this.sessionLogger,
          });
        },
        setMode: (agentId, modeId) => agentManager.setAgentMode(agentId, modeId, readSeatCatalog),
        setModel: (agentId, modelId) =>
          agentManager.setAgentModel(agentId, modelId, readSeatCatalog),
        setOptions: (agentId, patch) => agentManager.setAgentOptions(agentId, patch),
        setThinking: (agentId, thinkingOptionId) =>
          agentManager.setAgentThinkingOption(agentId, thinkingOptionId, readSeatCatalog),
      },
      logger: this.sessionLogger,
    });
    this.projectConfigSession = new ProjectConfigSession({
      host: {
        emit: (msg) => this.emit(msg),
      },
      projectRegistry: this.projectRegistry,
      logger: this.sessionLogger,
    });
    this.daemonSession = new DaemonSession({
      host: {
        emit: (msg) => this.emit(msg),
        prepareLifecycleIntent: async (intent) => {
          await this.prepareLifecycleIntent?.({
            type: "restart",
            clientId: intent.clientId,
            requestId: intent.requestId,
            reason: intent.reason,
            keepTerminals: intent.keepTerminals,
            resumeAgents: intent.resumeAgents === true,
          });
        },
        emitLifecycleIntent: (intent) =>
          this.emitLifecycleIntent({
            ...intent,
            resumeAgents: "resumeAgents" in intent && intent.resumeAgents === true,
          }),
      },
      clientId: this.clientId,
      paseoHome: this.paseoHome,
      serverId,
      daemonVersion,
      daemonRuntimeConfig,
      getWebSocketRuntimeMetrics,
      getObservationMetrics: () => ({
        Registrations: this.delivery.registrationCount,
        "Source registrations": this.delivery.sourceRegistrationCount(),
        "Producer listeners": [
          this.unsubscribeAgentEvents,
          this.unsubscribeProjectMutations,
          this.unsubscribeWorkspaceMutations,
          this.unsubscribeMainWorkspaceChanges,
          this.unsubscribePluginChanges,
          this.unsubscribeProviderFailover,
          this.unsubscribeTerminalWorkspaceContributionEvents,
          this.providerCatalogSession.isObserving,
          this.hubExecutionController?.isObserving,
        ].filter(Boolean).length,
        "Git observations": this.workspaceGitObserver.getMetrics().subscriptionCount,
        "Terminal directories": this.terminalController.getMetrics().directorySubscriptionCount,
        "Terminal output": this.terminalController.getMetrics().streamSubscriptionCount,
      }),
      listProviderAvailability: () =>
        this.agentManager.listProviderAvailability(this.canLaunchProviderForRead),
      getTerminalsUnavailable: () => terminalManager?.getUnavailableError?.()?.message ?? null,
      listAgents: () => this.agentManager.listAgents(),
      listProjects: () => this.projectRegistry.list(),
      // Diagnostics report both the active count and total archived history.
      listWorkspaces: () => this.workspaceRegistry.listAll(),
      logger: this.sessionLogger,
      hubRelationships: options.hubRelationships,
      reloadConfig: async () => {
        try {
          return await daemonConfigStore.reload();
        } catch (error) {
          throw toWireDaemonConfigError(error, "Failed to reload daemon config");
        }
      },
    });
    this.hubExecutionController = options.hubExecutionAgents
      ? new HubExecutionController({
          agents: options.hubExecutionAgents,
          validateAgentConfiguration: (input) =>
            providerSnapshotManager.validateAgentConfiguration(input),
          send: (message) => this.emit(message),
        })
      : null;
    this.daemonConfigStore = daemonConfigStore;
    this.terminalManager = terminalManager;
    this.terminalController = new TerminalSessionController({
      terminalManager,
      emit: (msg) => this.emit(msg),
      hasBinaryChannel: () => this.onBinaryMessage !== null,
      supportsChunkedReplay: (source) =>
        this.supportsForSource(CLIENT_CAPS.terminalChunkedReplay, source),
      isPathWithinRoot: (rootPath, candidatePath) => this.isPathWithinRoot(rootPath, candidatePath),
      sessionLogger: this.sessionLogger,
      listTerminalWorkspaceRefs: () => this.listActiveWorkspaceRefs(),
      isScriptTerminal: (terminal) =>
        this.scriptRuntimeStore
          ?.listForWorkspace(terminal.workspaceId)
          .some((script) => script.terminalId === terminal.id) ?? false,
      subscribeTerminalMetadata: (listener) =>
        this.scriptRuntimeStore?.subscribe(listener) ?? (() => {}),
      getClientBufferedAmount: (source) => this.getTransportBufferedAmount(source),
    });
    this.agentDirectory = new AgentDirectory({
      manager: this.agentManager,
      storage: {
        get: async (id) => {
          const snapshots = this.agentManager.getStoredWorkspaceMoveSnapshots();
          return snapshots.get(id) ?? this.agentStorage.get(id);
        },
        listActive: (filter) => this.listWorkspaceMoveVisibleRecords(undefined, filter),
        listByWorkspaces: (ids, filter) => this.listWorkspaceMoveVisibleRecords(ids, filter),
        lastUserMessageAtByWorkspace: (ids, filter) =>
          this.agentStorage.lastUserMessageAtByWorkspace(ids, filter),
      },
      workspaces: this.workspaceRegistry,
      projectLive: (agent) => this.buildAgentPayload(agent),
      projectStored: (record) => this.buildStoredAgentPayload(record),
      isProviderVisible: (provider) => this.isProviderVisibleToClient(provider),
      isStoredProviderAvailable: (record) =>
        isStoredAgentProviderAvailable(
          record,
          new Set(this.providerSnapshotManager.listRegisteredProviderIds()),
        ),
    });
    this.agentUpdates = createAgentUpdatesService({
      includesWorkspace: (agent, backgroundVisibility) =>
        this.agentDirectory.includes(agent, backgroundVisibility),
      emit: (message) => this.emit(message),
      enrichAgentPayload: (payload) => this.enrichAgentPayload(payload),
      buildStoredAgentPayload: (record) => this.buildStoredAgentPayload(record),
      isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
      buildProjectPlacementForWorkspaceId: (workspaceId) =>
        this.buildProjectPlacementForWorkspaceId(workspaceId),
      emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
        this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
      sequenceAgentUpdate: (payload, agent, project, agentId, includeSequence, includeBackground) =>
        this.directorySync.sequenceAgentUpdate(
          payload,
          agent && project ? { agent, project } : null,
          agentId,
          includeSequence,
          includeBackground,
        ),
      logger: this.sessionLogger,
    });
    this.workspaceArchiveOperations = resolveWorkspaceArchiveOperations(workspaceArchiveOperations);
    this.createAgentLifecycleDispatch = new CreateAgentLifecycleDispatch({
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      worktreeManagers: this.pluginRuntime,
      workspaceArchiveOperations: this.workspaceArchiveOperations,
      getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      assertWorkspaceAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
      isCheckoutUntrusted: (checkoutPath) =>
        isCheckoutUntrusted(this.workspaceRegistry, checkoutPath),
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      createPaseoWorktreeWorkflow: (input, workflowOptions) =>
        this.createPaseoWorktreeWorkflow(input, workflowOptions),
      archiveAgentForClose: (agentId) => this.archiveAgentForClose(agentId),
      findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
      listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
      archiveWorkspaceRecord: (workspaceId) => this.archiveWorkspaceRecord(workspaceId),
      emit: (message) => this.emit(message),
      emitAgentRemove: (agentId) => this.agentUpdates.removeAgent(agentId),
      emitWorkspaceUpdatesForWorkspaceIds: this.publishWorkspaceArchiveUpdates,
      markWorkspaceArchiving: (workspaceIds, archivingAt) =>
        this.markWorkspaceArchiving(workspaceIds, archivingAt),
      clearWorkspaceArchiving: (workspaceIds) => this.clearWorkspaceArchiving(workspaceIds),
      killTerminalsForWorkspace: (workspaceId) =>
        this.terminalController.killTerminalsForWorkspace(workspaceId),
      logger: this.sessionLogger,
    });
    this.providerSnapshotManager = providerSnapshotManager;
    this.providerFailover = resolveSessionProviderFailover(options.providerFailover, agentManager);
    this.serviceProxy = serviceProxy ?? null;
    this.scriptRuntimeStore = scriptRuntimeStore ?? null;
    this.workspaceSetupObservation = workspaceSetupObservation ?? new WorkspaceSetupObservation();
    this.unsubscribeSetupObservation = this.workspaceSetupObservation.subscribe(
      (workspaceId, snapshot, statusChanged) => {
        if (statusChanged)
          void this.emitWorkspaceUpdateForWorkspaceId(workspaceId).catch((error) =>
            this.sessionLogger.warn({ err: error, workspaceId }, "Failed to publish setup status"),
          );
        this.emitSubscribedEvent({
          type: "workspace_setup_progress",
          payload: { workspaceId, ...snapshot },
        });
      },
    );
    this.workspaceSetupRuntime = resolveWorkspaceSetupRuntime(workspaceSetupRuntime);
    this.getDaemonTcpPort = getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = getDaemonTcpHost ?? null;
    this.serviceProxyPublicBaseUrl = serviceProxyPublicBaseUrl ?? null;
    this.resolveScriptHealth = resolveScriptHealth ?? null;
    this.workspaceScripts = createWorkspaceScriptsService({
      serviceProxy: this.serviceProxy,
      scriptRuntimeStore: this.scriptRuntimeStore,
      terminalManager: this.terminalManager,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      workspaceRuntimeStore: this.workspaceRuntimeStore,
      getDaemonTcpPort: this.getDaemonTcpPort,
      getDaemonTcpHost: this.getDaemonTcpHost,
      serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
      resolveScriptHealth: this.resolveScriptHealth,
      logger: this.sessionLogger,
      emit: (message) => this.emit(message),
      publishStatusUpdate: (message) => {
        if (publishScriptStatusUpdate) publishScriptStatusUpdate(message);
        else this.emit(message);
      },
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => this.daemonConfigStore.readServicePorts(),
    });
    this.workspaceDirectory = new WorkspaceDirectory({
      getArchivingAt: (workspaceId) => this.workspaceArchiveOperations.getArchivingAt(workspaceId),
      logger: this.sessionLogger,
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
      listAgentPayloads: (workspaceIds) =>
        this.listAgentPayloads({ workspaceIds, includeBackground: true, includeAncestors: true }),
      workspaceLastUserMessageTimes: (workspaceIds) =>
        this.agentDirectory.workspaceLastUserMessageTimes(workspaceIds),
      listProviderSubagentActivity: async () => this.agentManager.listProviderSubagentActivity(),
      listTerminalActivityContributions: () => this.listTerminalActivityContributions(),
      isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
      buildWorkspaceDescriptor: (input) => this.buildWorkspaceDescriptor(input),
    });

    this.voiceSessions = new VoiceSessions(
      {
        host: {
          emit: (msg) => this.emit(msg),
          loadAgent: (agentId) =>
            ensureAgentLoaded(agentId, {
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              logger: this.sessionLogger,
            }),
          reloadAgentSession: (agentId, overrides) =>
            this.agentManager.reloadAgentSession(agentId, overrides),
          sendSpokenInput: async (agentId, text) => {
            await this.handleSendAgentMessage(
              agentId,
              text,
              undefined,
              undefined,
              undefined,
              undefined,
              { spokenInput: true },
            );
          },
          interruptAgentIfRunning: (agentId) => this.interruptAgentIfRunning(agentId),
          hasActiveAgentRun: (agentId) => this.hasActiveAgentRun(agentId),
        },
        logger: this.sessionLogger,
        sessionId: this.sessionId,
        sttLanguage,
        tts,
        stt,
        voice,
        voiceBridge,
        dictation,
      },
      this.delivery,
      () => this.refreshObservationProducers(),
    );

    this.sessionLogger.trace({}, "agent.session.lifecycle.created");
  }

  updateAppVersion(appVersion: string | null): void {
    if (appVersion && appVersion !== this.appVersion) {
      this.appVersion = appVersion;
    }
  }

  updateClientCapabilities(
    capabilities: Record<string, unknown> | null,
    source?: object,
    appVersion = this.appVersion,
  ): void {
    this.clientCapabilities = parseClientCapabilities(capabilities);
    if (source) {
      this.delivery.attach(source, capabilities?.[CLIENT_CAPS.ownedSubscriptions] === true);
      this.clientSources.set(source, {
        capabilities: this.clientCapabilities,
        appVersion,
        activity: this.clientSources.get(source)?.activity ?? null,
        pushToken: this.clientSources.get(source)?.pushToken ?? null,
      });
      this.refreshObservationProducers();
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove capability-driven legacy host registration after 2027-03-09.
      if (
        !this.delivery.isModern(source) &&
        this.authorization.allowsPermission("workspace.write")
      ) {
        const host = BrowserAutomationHostCapabilitySchema.safeParse(capabilities?.browser_host);
        if (host.success && this.browserToolsBroker) {
          const request = {
            type: "browser.host.register.request" as const,
            requestId: uuidv4(),
            hostKind: host.data.hostKind,
            label: host.data.label,
            instanceId: host.data.instanceId,
            supportedCommands: host.data.supportedCommands,
          };
          void this.delivery
            .request(source, request, () => this.registerBrowserHost(request, false))
            .catch((error) =>
              this.sessionLogger.warn({ err: error }, "Failed to register legacy browser host"),
            );
        }
      }
    }
  }

  clearAgentTimelineSubscription(source: object): void {
    void this.delivery
      .detach(source)
      .catch((err) => this.sessionLogger.error({ err }, "Failed to release source subscriptions"));
    this.routeRequests.get(source)?.controller.abort();
    this.clientSources.delete(source);
    this.refreshObservationProducers();
  }

  private compareTimelineCursors(
    agentIds: string[],
    cursors: Record<string, AgentTimelineCursor>,
  ): Record<string, "current" | "behind"> {
    const timelines: Record<string, "current" | "behind"> = {};
    for (const agentId of agentIds) {
      const cursor = cursors[agentId];
      if (!cursor) continue;
      const head = this.agentManager.getLoadedTimelineHead(agentId);
      timelines[agentId] =
        head?.epoch === cursor.epoch && head.seq === cursor.seq ? "current" : "behind";
    }
    return timelines;
  }

  private async answerTimelineFreshness(
    agentIds: string[],
    cursors: Record<string, AgentTimelineCursor>,
  ): Promise<{
    timelines: Record<string, "current" | "behind">;
    agents: Record<string, AgentSnapshotPayload>;
  }> {
    const snapshots = await Promise.all(
      agentIds.flatMap((agentId) => {
        const agent = cursors[agentId] ? this.agentManager.getAgent(agentId) : null;
        return agent ? [this.buildAgentPayload(agent)] : [];
      }),
    );
    // Compared after the await, so a row appended while reading the snapshots answers behind.
    const timelines = this.compareTimelineCursors(agentIds, cursors);
    const agents: Record<string, AgentSnapshotPayload> = {};
    for (const snapshot of snapshots) {
      if (timelines[snapshot.id] === "current") agents[snapshot.id] = snapshot;
    }
    return { timelines, agents };
  }

  private async handleAgentTimelineSubscription(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.set_subscription.request" }>,
    source?: object,
  ): Promise<void> {
    const agentIds = [...new Set(msg.agentIds)].sort();
    // Attach before comparing: a row appended after the comparison reaches this owner live.
    const owner = this.subscribeAgentTimelines(agentIds);
    const freshness = msg.cursors ? await this.answerTimelineFreshness(agentIds, msg.cursors) : {};
    this.emitForSource(
      {
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds,
          requestId: msg.requestId,
          subscriptionId: owner.responseId,
          ...freshness,
        },
      },
      source,
    );
  }

  private subscribeAgentTimelines(agentIds: string[]): OwnedSubscription {
    const owner = this.delivery.begin("timelines", undefined, (id) => {
      this.timelineSubscriptions.delete(id);
      this.refreshObservationProducers();
    });
    this.timelineSubscriptions.set(owner.id, { owner, agentIds: new Set(agentIds) });
    this.refreshObservationProducers();
    return owner;
  }

  // COMPAT(timelineItemCapabilities): plugin items added in v0.8.0, notifications in v0.7.2.
  // Remove after 2027-03-07 once the supported client floor is >= v0.8.0.
  private supportsTimelineItem(item: { type: string }, source?: object): boolean {
    let capability: ClientCapability;
    if (item.type === "notification") capability = CLIENT_CAPS.timelineNotifications;
    else if (item.type === "plugin") capability = CLIENT_CAPS.pluginTimelineItems;
    else return true;
    return source ? this.supportsForSource(capability, source) : this.supports(capability);
  }

  private forwardAgentStream(
    event: Extract<AgentManagerEvent, { type: "agent_stream" }>,
    serializedEvent: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"],
  ): void {
    const attention = serializedEvent.type === "attention_required";
    if (attention) {
      this.emit({
        type: "agent_attention_required",
        payload: {
          agentId: event.agentId,
          reason: serializedEvent.reason,
          timestamp: serializedEvent.timestamp,
          shouldNotify: serializedEvent.shouldNotify,
          ...(serializedEvent.notification ? { notification: serializedEvent.notification } : {}),
        },
      });
    }
    const message: SessionOutboundMessage = {
      type: "agent_stream",
      payload: this.buildAgentStreamPayload(event, serializedEvent),
    };
    for (const subscription of this.timelineSubscriptions.values()) {
      const source = subscription.owner.source;
      if (!subscription.agentIds.has(event.agentId)) continue;
      if (
        attention &&
        (this.delivery.isModern(source) ||
          this.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, source))
      )
        continue;
      if (
        serializedEvent.type === "timeline" &&
        !this.supportsTimelineItem(serializedEvent.item, source)
      )
        continue;
      subscription.owner.emit(message);
    }
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit timeline delivery after 2027-03-09.
    for (const [source, { capabilities }] of this.clientSources) {
      if (this.delivery.isModern(source) || capabilities.has(CLIENT_CAPS.selectiveAgentTimeline))
        continue;
      if (
        serializedEvent.type === "timeline" &&
        !this.supportsTimelineItem(serializedEvent.item, source)
      )
        continue;
      const alreadyDelivered = [...this.timelineSubscriptions.values()].some(
        (subscription) =>
          subscription.owner.source === source && subscription.agentIds.has(event.agentId),
      );
      if (!alreadyDelivered) this.onMessageToSource?.(source, message);
    }
    if (
      this.clientSources.size === 0 &&
      !this.supports(CLIENT_CAPS.selectiveAgentTimeline) &&
      this.timelineSubscriptions.size === 0
    )
      this.emit(message);
  }

  supports(capability: ClientCapability): boolean {
    const source = this.delivery.currentSource;
    return source
      ? this.supportsForSource(capability, source)
      : this.clientCapabilities.has(capability);
  }

  supportsForSource(capability: ClientCapability, source: object): boolean {
    return (
      this.clientSources.get(source)?.capabilities.has(capability) ??
      this.clientCapabilities.has(capability)
    );
  }

  emitProjectUpdate(update: ProjectUpdate): Promise<void> {
    if (!this.wantsEvent("project.update")) return Promise.resolve();
    const queued = this.projectUpdateQueue
      .catch(() => undefined)
      .then(() => this.publishProjectUpdate(update));
    this.projectUpdateQueue = queued;
    return queued;
  }

  private async publishProjectUpdate(update: ProjectUpdate): Promise<void> {
    if (!this.wantsEvent("project.update")) return;
    const projectedPayload =
      update.kind === "upsert"
        ? { kind: "upsert" as const, project: await this.buildProjectDescriptor(update.project) }
        : update;
    if (!this.wantsEvent("project.update")) return;
    const message: SessionOutboundMessage = {
      type: "project.update",
      payload: this.directorySync.sequenceProjectUpdate(projectedPayload, true),
    };
    this.emit(message);
  }

  async syncWorkspaceGitObserverForWorkspace(workspace: PersistedWorkspaceRecord): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size === 0 && !this.wantsEvent("checkout_status_update"))
      return;
    const descriptor = await this.describeWorkspaceRecord(workspace);
    const demanded = [...this.workspaceUpdatesSubscriptions.values()].some((subscription) =>
      this.matchesWorkspaceFilter({ workspace: descriptor, filter: subscription.filter }),
    );
    if (demanded || this.wantsEvent("checkout_status_update"))
      this.workspaceGitObserver.syncObservers([descriptor]);
  }

  async emitWorkspaceUpdateForWorkspaceId(workspaceId: string): Promise<void> {
    await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
  }

  private async emitCreatedWorkspaceUpdate(
    workspace: WorkspaceDescriptorPayload,
    optimisticStatus?: WorkspaceDescriptorPayload["status"],
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size > 0) {
      await this.emitWorkspaceUpdatesForWorkspaceIds(
        [workspace.id],
        optimisticStatus ? { optimisticStatus } : undefined,
      );
      return;
    }
    // COMPAT(workspaceCreateCausalUpdate): added in v0.1.106, remove after 2027-01-12.
    // Older clients create before subscribing and require the causal update beside the response.
    if (workspace.background) return;
    this.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: optimisticStatus ? { ...workspace, status: optimisticStatus } : workspace,
      },
    });
  }

  private readonly publishWorkspaceArchiveUpdates = (
    workspaceIds: Iterable<string>,
  ): Promise<void> =>
    this.onWorkspaceArchiveUpdate?.(workspaceIds) ?? this.emitWorkspaceArchiveUpdates(workspaceIds);

  async emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void> {
    await this.emitWorkspaceArchiveUpdates(workspaceIds);
  }

  async syncWorkspaceGitObserversForExternalWorkspaceIds(
    workspaceIds: Iterable<string>,
  ): Promise<void> {
    if (!this.delivery.hasDemand("workspaces") && !this.wantsEvent("checkout_status_update"))
      return;
    await Promise.all(
      Array.from(new Set(workspaceIds)).map(async (workspaceId) => {
        const workspace = await this.workspaceRegistry.get(workspaceId);
        if (workspace && !workspace.archivedAt) {
          await this.syncWorkspaceGitObserverForWorkspace(workspace);
        }
      }),
    );
  }

  async warmWorkspaceGitDataForWorkspace(workspace: PersistedWorkspaceRecord): Promise<void> {
    await this.syncWorkspaceGitObserverForWorkspace(workspace);
    await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
  }

  async refreshRecoveredWorkspaceForExternalMutation(
    workspace: PersistedWorkspaceRecord,
  ): Promise<void> {
    try {
      await this.syncWorkspaceGitObserverForWorkspace(workspace);
      if (workspace.kind !== "directory" && this.wantsEvent("checkout_status_update")) {
        // Recovery can refresh Git before this session starts observing again.
        // Publish the current status to replace any read made while archived.
        const snapshot = await this.workspaceGitService.getSnapshot(workspace.cwd, {
          includeForge: false,
        });
        this.checkoutSession.emitStatusUpdate(workspace.cwd, snapshot, { force: true });
      }
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: workspace.workspaceId },
        "Failed to warm git observer after workspace recovery",
      );
      try {
        await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      } catch (emitError) {
        this.sessionLogger.warn(
          { err: emitError, workspaceId: workspace.workspaceId },
          "Failed to emit workspace update after recovery",
        );
      }
    }
  }

  /**
   * Get the client's current activity state
   */
  private currentClientMetadata() {
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Client control has no source");
    let metadata = this.clientSources.get(source);
    if (!metadata) {
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove socketless legacy session adapter after 2027-03-09.
      metadata = {
        capabilities: this.clientCapabilities,
        appVersion: this.appVersion,
        activity: null,
        pushToken: null,
      };
      this.clientSources.set(source, metadata);
    }
    return metadata;
  }

  public getClientActivity(source = this.delivery.currentSource): ClientActivity | null {
    return source ? (this.clientSources.get(source)?.activity ?? null) : null;
  }

  private getFocusedAgentSelectionForCwd(cwd: string):
    | {
        provider?: string | null;
        model?: string | null;
        thinkingOptionId?: string | null;
      }
    | undefined {
    const focusedAgentId = this.getClientActivity()?.focusedAgentId;
    if (!focusedAgentId) {
      return undefined;
    }

    const agent = this.agentManager.getAgent(focusedAgentId);
    if (!agent || agent.cwd !== cwd) {
      return undefined;
    }

    return {
      provider: agent.provider,
      model: agent.runtimeInfo?.model ?? agent.config.model ?? null,
      thinkingOptionId:
        agent.runtimeInfo?.thinkingOptionId ?? agent.config.thinkingOptionId ?? null,
    };
  }

  private readStructuredGenerationDaemonConfig(): StructuredGenerationDaemonConfig {
    return {
      metadataGeneration: this.daemonConfigStore.get().metadataGeneration,
    };
  }

  public getRuntimeMetrics(): SessionRuntimeMetrics {
    const terminalMetrics = this.terminalController.getMetrics();
    const workspaceGitMetrics = this.workspaceGitObserver.getMetrics();
    return {
      terminalDirectorySubscriptionCount: terminalMetrics.directorySubscriptionCount,
      terminalSubscriptionCount: terminalMetrics.streamSubscriptionCount,
      workspaceGitWatchedDirectoryCount: workspaceGitMetrics.watchedDirectoryCount,
      workspaceGitWorkspaceRecordCount: workspaceGitMetrics.workspaceRecordCount,
      workspaceGitSubscriptionCount: workspaceGitMetrics.subscriptionCount,
      inflightRequests: this.inflightRequests,
      peakInflightRequests: this.peakInflightRequests,
    };
  }

  public emitServerMessage(message: SessionOutboundMessage): void {
    this.emit(message);
  }

  public emitCapabilityMessage(
    capability: ClientCapability,
    message: SessionOutboundMessage,
  ): void {
    if (!this.authorization.allowsOutbound(message)) return;
    if (message.type === "workspace.topic.anchor.updated") {
      this.emitSubscribedEvent(message);
      return;
    }
    const blockerUpdate =
      message.type === "workspace.tasks.updated" ||
      message.type === "workspace.durable_item.updated";
    const delivered = new Set<object>();
    if (blockerUpdate) {
      for (const { owner, workspaceBlockers } of this.eventSubscriptions.values()) {
        if (!workspaceBlockers || !this.supportsForSource(capability, owner.source)) continue;
        owner.emit(message);
        delivered.add(owner.source);
      }
    }
    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      if (this.supports(capability)) this.emit(message);
      return;
    }
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        capabilities.has(capability) &&
        (!blockerUpdate || (!this.delivery.isModern(source) && !delivered.has(source)))
      )
        this.onMessageToSource(source, message);
    }
  }

  public emitCapabilityMessageToSource(
    capability: ClientCapability,
    source: object,
    message: SessionOutboundMessage,
  ): void {
    if (!this.authorization.allowsOutbound(message)) return;
    if (!this.supportsForSource(capability, source)) return;
    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      this.emit(message);
      return;
    }
    this.onMessageToSource(source, message);
  }

  /**
   * Send initial state to client after connection
   */
  public async sendInitialState(): Promise<void> {
    // No unsolicited agent list hydration. Callers must use fetch_agents_request.
  }

  /**
   * Interrupt the agent's active run so the next prompt starts a fresh turn.
   * Returns once the manager confirms the stream has been cancelled.
   */
  private async interruptAgentIfRunning(agentId: string): Promise<void> {
    const snapshot = this.agentManager.getAgent(agentId);
    if (!snapshot) {
      this.sessionLogger.trace({ agentId }, "agent.session.interrupt.not_found");
      throw new Error(`Agent ${agentId} not found`);
    }

    const hasInFlightRun = this.agentManager.hasInFlightRun(agentId);
    if (!hasInFlightRun) {
      this.sessionLogger.trace(
        {
          agentId,
          provider: snapshot.provider,
          lifecycle: snapshot.lifecycle,
          hasInFlightRun,
        },
        "agent.session.interrupt.skip_not_running",
      );
      return;
    }

    this.sessionLogger.debug(
      { agentId, lifecycle: snapshot.lifecycle, hasInFlightRun },
      "interruptAgentIfRunning: interrupting",
    );

    const t0 = Date.now();
    const cancellation = await this.agentManager.cancelAgentRun(agentId);
    this.sessionLogger.debug(
      { agentId, cancellation: cancellation.status, durationMs: Date.now() - t0 },
      "interruptAgentIfRunning: cancelAgentRun completed",
    );
    if (cancellation.status === "refused") {
      this.sessionLogger.warn(
        { agentId },
        "interruptAgentIfRunning: reported running but no active run was cancelled",
      );
      throw new AgentRunCancellationError(agentId, "stop");
    }
  }

  private hasActiveAgentRun(agentId: string | null): boolean {
    if (!agentId) {
      return false;
    }
    return this.agentManager.hasInFlightRun(agentId);
  }

  private handleAgentRunError(agentId: string, error: unknown, context: string): void {
    const message = errorToFriendlyMessage(error);
    this.sessionLogger.error({ err: error, agentId, context }, `${context} for agent ${agentId}`);
    this.emit({
      type: "activity_log",
      payload: {
        id: uuidv4(),
        timestamp: new Date(),
        type: "error",
        content: `${context}: ${message}`,
      },
    });
  }

  /**
   * Subscribe to AgentManager events and forward them to the client
   */
  private refreshObservationProducers(): void {
    const legacy = this.delivery.hasLegacySources();
    const workspaces =
      legacy || this.delivery.hasDemand("workspaces") || this.wantsEvent("checkout_status_update");
    const agents =
      workspaces ||
      this.delivery.hasDemand("agents") ||
      this.delivery.hasDemand("timelines") ||
      this.voiceSessions.hasDemand ||
      this.wantsEvent("agent_attention_required") ||
      this.wantsEvent("agent_permission_request") ||
      this.wantsEvent("agent_permission_resolved") ||
      this.wantsEvent("agent.provider_subagents.update") ||
      this.wantsEvent("agent.background_work.update");
    if (agents && !this.unsubscribeAgentEvents) this.subscribeToAgentEvents();
    if (!agents) {
      this.unsubscribeAgentEvents?.();
      this.unsubscribeAgentEvents = null;
    }
    this.refreshWorkspaceProducers(workspaces);
    this.refreshCatalogProducers(legacy);
  }

  private refreshWorkspaceProducers(observing: boolean): void {
    if (observing) {
      this.unsubscribeProjectMutations ??=
        this.projectRegistry.subscribeToMutations?.((mutation) =>
          this.enqueueRegistryMutation(() => this.handleProjectMutation(mutation)),
        ) ?? null;
      this.unsubscribeWorkspaceMutations ??=
        this.workspaceRegistry.subscribeToMutations?.((mutation) =>
          this.enqueueRegistryMutation(() => this.handleWorkspaceMutation(mutation)),
        ) ?? null;
      this.unsubscribeMainWorkspaceChanges ??=
        this.agentManager.subscribeToMainWorkspaceChanges?.((workspaceIds) => {
          void this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds).catch((error) => {
            this.sessionLogger.warn(
              { err: error, workspaceIds },
              "Failed to emit Main Control occupancy",
            );
          });
        }) ?? null;
      this.unsubscribeTerminalWorkspaceContributionEvents ??=
        this.terminalManager?.subscribeTerminalWorkspaceContributionChanged((event) => {
          void this.emitWorkspaceUpdateForTerminalContribution(event).catch((error) =>
            this.sessionLogger.warn(
              { err: error, terminalId: event.terminalId },
              "Failed to emit workspace terminal contribution",
            ),
          );
        }) ?? null;
    } else {
      this.unsubscribeProjectMutations?.();
      this.unsubscribeProjectMutations = null;
      this.unsubscribeWorkspaceMutations?.();
      this.unsubscribeWorkspaceMutations = null;
      this.unsubscribeMainWorkspaceChanges?.();
      this.unsubscribeMainWorkspaceChanges = null;
      this.unsubscribeTerminalWorkspaceContributionEvents?.();
      this.unsubscribeTerminalWorkspaceContributionEvents = null;
    }
  }

  private refreshCatalogProducers(legacy: boolean): void {
    this.hubExecutionController?.setObserving(
      legacy ||
        this.wantsEvent("hub.execution.agent.update") ||
        this.wantsEvent("hub.execution.agent.stream"),
    );
    if (this.wantsEvent("providers_snapshot_update")) this.providerCatalogSession.start();
    else this.providerCatalogSession.dispose();
    if (
      legacy ||
      this.wantsEvent("status.plugin_catalog_changed") ||
      this.wantsEvent("status.plugin_settings_changed")
    )
      this.unsubscribePluginChanges ??= this.subscribeToPluginChanges(this.pluginRuntime);
    else {
      this.unsubscribePluginChanges?.();
      this.unsubscribePluginChanges = null;
    }
    if (this.wantsEvent("provider.failover.status_changed") && this.providerFailover) {
      this.unsubscribeProviderFailover ??= this.providerFailover.onStatusChanged((status) => {
        this.emit({
          type: "provider.failover.status_changed",
          payload: { status },
        });
      });
    } else {
      this.unsubscribeProviderFailover?.();
      this.unsubscribeProviderFailover = null;
    }
  }

  private enqueueRegistryMutation(handleMutation: () => Promise<void>): Promise<void> {
    const next = this.registryMutationQueue.then(handleMutation);
    this.registryMutationQueue = next.catch(() => {});
    return next;
  }

  private async handleWorkspaceMutation(mutation: WorkspaceMutation): Promise<void> {
    try {
      if (this.isCleanedUp) {
        return;
      }
      if (
        mutation.kind === "archive" ||
        mutation.kind === "remove" ||
        mutation.workspace?.archivedAt
      ) {
        this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
      } else {
        await this.syncWorkspaceMutationObserver(mutation);
      }
      if (this.isCleanedUp) {
        return;
      }
      await this.emitWorkspaceUpdatesForWorkspaceIds([mutation.workspaceId], {
        optimisticStatus: mutation.expectsInitialAgent ? "running" : undefined,
        archivedWorkspace:
          mutation.kind === "archive" ? (mutation.workspace ?? undefined) : undefined,
      });
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: mutation.workspaceId, mutationKind: mutation.kind },
        "Failed to apply workspace mutation to session",
      );
    }
  }

  private async syncWorkspaceMutationObserver(mutation: WorkspaceMutation): Promise<void> {
    if (
      !mutation.workspace ||
      (this.workspaceUpdatesSubscriptions.size === 0 && !this.wantsEvent("checkout_status_update"))
    )
      return;
    const descriptorsByWorkspaceId = await this.buildWorkspaceDescriptorMap({
      workspaceIds: [mutation.workspaceId],
      includeGitData: false,
    });
    const descriptor = descriptorsByWorkspaceId.get(mutation.workspaceId);
    if (
      !descriptor ||
      (!this.wantsEvent("checkout_status_update") &&
        ![...this.workspaceUpdatesSubscriptions.values()].some((subscription) =>
          this.matchesWorkspaceFilter({ workspace: descriptor, filter: subscription.filter }),
        ))
    ) {
      this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
      return;
    }
    const currentWorkspace = await this.workspaceRegistry.get(mutation.workspaceId);
    if (!currentWorkspace || currentWorkspace.archivedAt) {
      this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
      return;
    }
    await this.syncWorkspaceGitObserverForWorkspace(currentWorkspace);
    if (this.isCleanedUp) {
      this.workspaceGitObserver.removeForWorkspaceId(mutation.workspaceId);
    }
  }

  private async handleProjectMutation(mutation: ProjectMutation): Promise<void> {
    for (const subscription of this.workspaceUpdatesSubscriptions.values()) {
      await this.handleProjectMutationForSubscription(mutation, subscription);
    }
  }

  private async handleProjectMutationForSubscription(
    mutation: ProjectMutation,
    subscription: WorkspaceUpdatesSubscriptionState,
  ): Promise<void> {
    try {
      if (this.isCleanedUp) {
        return;
      }
      const projectWorkspaceIds = (await this.workspaceRegistry.listActive())
        .filter((workspace) => workspace.projectId === mutation.projectId)
        .map((workspace) => workspace.workspaceId);

      if (mutation.kind === "remove") {
        // Archived workspaces can still represent an empty project in this subscription.
        for (const [workspaceId, update] of subscription.lastEmittedByWorkspaceId) {
          const projectId =
            update.kind === "upsert" ? update.workspace.projectId : update.emptyProject?.projectId;
          if (projectId === mutation.projectId && !projectWorkspaceIds.includes(workspaceId)) {
            projectWorkspaceIds.push(workspaceId);
          }
        }
        const visibleWorkspaceIds = projectWorkspaceIds.filter((workspaceId) => {
          const lastEmitted = subscription.lastEmittedByWorkspaceId.get(workspaceId);
          return (
            lastEmitted?.kind === "upsert" ||
            (lastEmitted?.kind === "remove" &&
              lastEmitted.emptyProject?.projectId === mutation.projectId)
          );
        });
        let updateIds = visibleWorkspaceIds;
        if (
          updateIds.length === 0 &&
          subscription.visibleEmptyProjectIds?.has(mutation.projectId)
        ) {
          updateIds = [mutation.projectId];
        }
        if (updateIds.length === 0) {
          return;
        }
        for (const workspaceId of projectWorkspaceIds) {
          this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
        }
        await this.enqueueWorkspaceUpdates(new Set(updateIds), subscription, {
          removedProjectId: mutation.projectId,
        });
        return;
      }

      if (mutation.kind === "archive" || mutation.project?.archivedAt) {
        for (const workspaceId of projectWorkspaceIds) {
          this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
        }
      }
      await this.enqueueWorkspaceUpdates(new Set(projectWorkspaceIds), subscription, undefined);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, projectId: mutation.projectId, mutationKind: mutation.kind },
        "Failed to apply project mutation to session",
      );
    }
  }

  private supportsSubagentTimelineItem(
    item: AgentTimelineFetchResult["rows"][number]["item"],
    source?: object,
  ): boolean {
    // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gate after 2027-03-14.
    const supportsProjection = source
      ? this.supportsForSource(CLIENT_CAPS.projectedSubagentTimeline, source)
      : this.supports(CLIENT_CAPS.projectedSubagentTimeline);
    return supportsProjection && this.supportsTimelineItem(item, source);
  }

  private forwardProviderSubagentUpdate(
    update: Extract<AgentManagerEvent, { type: "provider_subagent" }>["event"],
  ): void {
    let message: SessionOutboundMessage;
    if (update.type === "upsert") {
      message = {
        type: "agent.provider_subagents.update",
        payload: { kind: "upsert", subagent: update.subagent },
      };
    } else if (update.type === "timeline") {
      message = {
        type: "agent.provider_subagents.update",
        payload: {
          kind: "timeline",
          parentAgentId: update.parentAgentId,
          subagentId: update.subagentId,
          provider: update.provider,
          item: update.row.item,
          timestamp: update.row.timestamp,
          seq: update.row.seq,
          epoch: update.epoch,
        },
      };
    } else {
      message = {
        type: "agent.provider_subagents.update",
        payload: {
          kind: "remove",
          parentAgentId: update.parentAgentId,
          subagentId: update.subagentId,
        },
      };
    }

    const delivered = new Set<object>();
    for (const subscription of this.eventSubscriptions.values()) {
      if (!subscription.events.has("agent.provider_subagents.update")) continue;
      if (
        update.type === "timeline" &&
        !this.supportsSubagentTimelineItem(update.row.item, subscription.owner.source)
      )
        continue;
      subscription.owner.emit(message);
      delivered.add(subscription.owner.source);
    }
    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      if (
        this.supports(CLIENT_CAPS.providerSubagents) &&
        (update.type !== "timeline" || this.supportsSubagentTimelineItem(update.row.item))
      ) {
        this.emit(message);
      }
      return;
    }
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        delivered.has(source) ||
        this.delivery.isModern(source) ||
        !capabilities.has(CLIENT_CAPS.providerSubagents)
      )
        continue;
      if (update.type === "timeline" && !this.supportsSubagentTimelineItem(update.row.item, source))
        continue;
      this.onMessageToSource(source, message);
    }
  }

  private subscribeToAgentEvents(): void {
    if (this.unsubscribeAgentEvents) {
      this.unsubscribeAgentEvents();
    }

    this.unsubscribeAgentEvents = this.agentManager.subscribe(
      (event) => {
        if (event.type === "timeline_replacement") {
          this.deliverTimelineReplacement(event, this.rewindInitiators.get(event.agentId));
          return;
        }

        if (event.type === "agent_removed") {
          if (event.internal) return;
          void this.agentUpdates
            .removeAgent(event.agentId)
            .then(() => {
              if (event.workspaceId)
                return this.emitWorkspaceUpdateForWorkspaceId(event.workspaceId);
              return undefined;
            })
            .catch((error) => {
              this.sessionLogger.error(
                { err: error, agentId: event.agentId },
                "Failed to emit agent removal",
              );
            });
          return;
        }

        if (event.type === "agent_state") {
          this.sessionLogger.trace(
            {
              agentId: event.agent.id,
              provider: event.agent.provider,
              providerSessionId: event.agent.persistence?.sessionId ?? undefined,
              turnId: event.agent.activeForegroundTurnId ?? undefined,
              lifecycle: event.agent.lifecycle,
            },
            "agent.session.forward_update",
          );
          void this.agentUpdates.forwardLiveAgent(event.agent);
          return;
        }

        if (event.type === "provider_subagent") {
          this.forwardProviderSubagent(event.event);
          return;
        }

        if (event.type === "background_work") {
          void this.forwardBackgroundWork(event.agentId).catch((error) =>
            this.sessionLogger.error(
              { err: error, agentId: event.agentId },
              "Failed to emit background work update",
            ),
          );
          return;
        }

        if (
          this.voiceSessions.isActiveForAgent(event.agentId) &&
          event.event.type === "permission_requested" &&
          isVoicePermissionAllowed(event.event.request)
        ) {
          const requestId = event.event.request.id;
          void this.agentManager
            .respondToPermission(event.agentId, requestId, {
              behavior: "allow",
            })
            .catch((error) => {
              this.sessionLogger.warn(
                {
                  err: error,
                  agentId: event.agentId,
                  requestId,
                },
                "Failed to auto-allow speak tool permission in voice mode",
              );
            });
        }

        const serializedEvent = serializeAgentStreamEvent(event.event);
        if (!serializedEvent) {
          return;
        }
        this.sessionLogger.trace(
          {
            agentId: event.agentId,
            provider: event.event.provider,
            turnId: getAgentStreamEventTurnId(event.event),
            seq: event.seq,
            epoch: event.epoch,
            event: event.event,
          },
          "agent.session.forward_stream",
        );

        this.forwardAgentStream(event, serializedEvent);

        // An internal agent streams only to clients subscribed to it by id;
        // session-wide prompts would surface it everywhere.
        const internal = this.agentManager.getAgent(event.agentId)?.internal === true;
        if (event.event.type === "permission_requested" && !internal) {
          this.emit({
            type: "agent_permission_request",
            payload: {
              agentId: event.agentId,
              request: event.event.request,
            },
          });
        } else if (event.event.type === "permission_resolved") {
          // A provider event is not the outcome of whichever request is currently running.
          this.emitSubscribedEvent({
            type: "agent_permission_resolved",
            payload: {
              agentId: event.agentId,
              requestId: event.event.requestId,
              resolution: event.event.resolution,
            },
          });
        }

        // Title updates may be applied asynchronously after agent creation.
      },
      // Internal agents flow through so exact-id subscribers and opted-in
      // listings see them; everything else above filters them out.
      { replayState: false, includeInternal: true },
    );
  }

  private forwardProviderSubagent(event: ProviderSubagentManagerEvent): void {
    const parentAgentId =
      event.type === "upsert" ? event.subagent.parentAgentId : event.parentAgentId;
    if (this.agentManager.getAgent(parentAgentId)?.internal) return;
    this.emitProviderSubagentWorkspaceUpdate(event);
    this.forwardProviderSubagentUpdate(event);
  }

  private async forwardBackgroundWork(agentId: string): Promise<void> {
    const target = await this.resolveBackgroundWorkAgent(agentId);
    if ("error" in target) return;
    const { agent, record } = target;
    // The inventory may have changed while resolving a dormant agent.
    const items = this.agentManager.getAgentBackgroundWorkSummary(agentId)
      ? this.agentManager.listAgentBackgroundWork(agentId)
      : [];
    this.emit({
      type: "agent.background_work.update",
      payload: { agentId, items: this.projectBackgroundWorkItems(items) },
    });
    if (agent) await this.agentUpdates.forwardLiveAgent(agent);
    else if (record) await this.agentUpdates.forwardStoredAgent(record);
  }

  private projectBackgroundWorkItems(items: AgentBackgroundWorkItem[]): AgentBackgroundWorkItem[] {
    if (
      this.authorization.allowsPermission("automation.manage") &&
      this.authorization.allowsInbound({ type: "agent.background_work.stop.request" })
    ) {
      return items;
    }
    return items.map((item) => {
      if (!isDaemonBackgroundWorkItem(item)) return item;
      const { canStop: _canStop, stopToken: _stopToken, ...visible } = item;
      return visible;
    });
  }

  private emitProviderSubagentWorkspaceUpdate(event: ProviderSubagentManagerEvent): void {
    if (event.type === "timeline") {
      return;
    }
    const parentAgentId =
      event.type === "upsert" ? event.subagent.parentAgentId : event.parentAgentId;
    const parent = this.agentManager.getAgent(parentAgentId);
    if (!parent?.workspaceId) {
      return;
    }
    void this.emitWorkspaceUpdateForWorkspaceId(parent.workspaceId).catch((error) => {
      this.sessionLogger.error(
        { err: error, parentAgentId, workspaceId: parent.workspaceId },
        "Failed to emit provider subagent workspace update",
      );
    });
  }

  private buildAgentStreamPayload(
    event: Extract<AgentManagerEvent, { type: "agent_stream" }>,
    serializedEvent: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"],
  ): Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"] {
    return {
      agentId: event.agentId,
      event: serializedEvent,
      timestamp: event.timestamp ?? new Date().toISOString(),
      ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
      ...(typeof event.epoch === "string" ? { epoch: event.epoch } : {}),
    };
  }

  private async enrichAgentPayload(payload: AgentSnapshotPayload): Promise<AgentSnapshotPayload> {
    const storedRecord = await this.agentStorage.get(payload.id);
    payload.title = storedRecord?.title ?? null;
    payload.archivedAt = storedRecord?.archivedAt ?? null;
    this.projectProviderSwitchState(payload, storedRecord);
    if (!payload.internal && !storedRecord?.internal && !payload.archivedAt) {
      payload.backgroundWork = this.agentManager.getAgentBackgroundWorkSummary(payload.id);
    }
    return payload;
  }

  private buildAgentPayload(agent: ManagedAgent): Promise<AgentSnapshotPayload> {
    return this.enrichAgentPayload(toAgentPayload(agent));
  }

  private buildStoredAgentPayload(
    record: StoredAgentRecord,
    registeredProviderIds = new Set(this.providerSnapshotManager.listRegisteredProviderIds()),
  ): AgentSnapshotPayload {
    const payload = buildStoredAgentPayload(
      record,
      registeredProviderIds,
      (provider, own) => this.agentManager.effectiveOptionsFor(provider, own),
      this.agentManager.getAgentBackgroundWorkSummary(record.id),
      (provider) => this.agentManager.adapterOf(provider),
    );
    this.projectProviderSwitchState(payload, record);
    return payload;
  }

  private projectProviderSwitchState(
    payload: AgentSnapshotPayload,
    record: StoredAgentRecord | null,
  ): void {
    if (!payload.archivedAt && !record?.archivedAt) {
      const failoverState = this.providerFailover?.getAgentFailoverState(payload.id);
      if (failoverState) {
        payload.providerFailover = failoverState;
      }
    }
    if (!record || record.archivedAt) return;
    if (record.pendingProviderSwitch) {
      const { provider, model } = record.pendingProviderSwitch.target;
      payload.pendingProviderSwitch = { provider, model };
    }
    payload.providerSwitchFailure = record.providerSwitchFailure;
  }

  private isProviderVisibleToClient(provider: string): boolean {
    if (
      this.supports(CLIENT_CAPS.allProviders) ||
      clientSupportsAllProviders(
        this.delivery.currentSource
          ? (this.clientSources.get(this.delivery.currentSource)?.appVersion ?? null)
          : this.appVersion,
      )
    ) {
      return true;
    }
    return LEGACY_PROVIDER_IDS.has(provider);
  }

  private async buildProjectPlacementForWorkspace(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<ProjectPlacementPayload> {
    const project = projectRecord ?? (await this.projectRegistry.get(workspace.projectId));
    if (!project) {
      throw new Error(`Project not found for workspace ${workspace.workspaceId}`);
    }
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    const checkout = checkoutFromPersistedWorkspacePlacement({
      workspace,
      // COMPAT(workspacePlacementBackfill): added in v0.1.107, remove after 2027-01-15.
      // Legacy records can lack branch and worktreeRoot because persisted registries
      // are not migrated in place.
      fallbackBranch: snapshot?.git.currentBranch ?? null,
      fallbackWorktreeRoot: snapshot?.git.repoRoot,
    });
    return {
      projectKey: project.projectId,
      projectName: resolveProjectDisplayName(project),
      workspaceName: resolveWorkspaceDisplayName(workspace),
      checkout,
    };
  }

  private async buildProjectPlacementForWorkspaceId(
    workspaceId: string,
    includeHistoryMetadata = false,
    workspaces?: ReadonlyMap<string, PersistedWorkspaceRecord>,
  ): Promise<ProjectPlacementPayload | null> {
    const workspace = workspaces
      ? workspaces.get(workspaceId)
      : await this.workspaceRegistry.get(workspaceId);
    if (!workspace) return null;

    const project = await this.projectRegistry.get(workspace.projectId);
    if (!project) return null;
    const placement = await this.buildProjectPlacementForWorkspace(workspace, project);
    return includeHistoryMetadata
      ? {
          ...placement,
          projectEquivalenceKey: project.projectKey ?? null,
          workspaceArchivedAt: workspace.archivedAt,
        }
      : placement;
  }

  /**
   * Main entry point for processing session messages
   */
  public async handleMessage(
    msg: SessionInboundMessage,
    source?: object,
    receivedAt = performance.now(),
  ): Promise<void> {
    return this.delivery.request(source, msg, () => this.handleRequest(msg, source, receivedAt));
  }

  private async handleRequest(
    msg: SessionInboundMessage,
    source: object | undefined,
    receivedAt: number,
  ): Promise<void> {
    this.inflightRequests++;
    if (this.inflightRequests > this.peakInflightRequests) {
      this.peakInflightRequests = this.inflightRequests;
    }
    try {
      // Stringifying a binary plugin input costs its size; test logger stubs lack isLevelEnabled.
      if (this.sessionLogger.isLevelEnabled?.("trace"))
        this.sessionLogger.trace(
          {
            messageType: msg.type,
            payloadBytes: JSON.stringify(msg).length,
          },
          "agent.session.inbound",
        );
      if (!this.allowsInbound(msg)) {
        const requestId = sessionRequestId(msg);
        if (requestId) {
          this.emit({
            type: "rpc_error",
            payload: {
              requestId,
              requestType: msg.type,
              error: `Session is not authorized for ${msg.type}`,
              code: msg.type.startsWith("hosts.") ? "permission_denied" : "access_denied",
            },
          });
        }
        return;
      }
      try {
        if (msg.type === "workspace.main_control.recommend_route.request")
          await this.handleMainControlRoute(msg, source, receivedAt);
        else if (msg.type === "agent.message.get_report_reply_outcome.request")
          await this.handleAgentReportReplyOutcome(msg);
        else await this.dispatchInboundMessage(msg, source);
      } catch (error) {
        const configRequest =
          msg.type === "set_daemon_config_request" || msg.type === "get_daemon_config_request";
        let err: Error;
        if (configRequest) {
          err = toWireDaemonConfigError(error, "Failed to access daemon config");
        } else {
          err = error instanceof Error ? error : new Error(String(error));
        }
        this.sessionLogger.error({ err }, "Error handling message");

        const requestId =
          "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;
        if (typeof requestId === "string") {
          try {
            this.emit({
              type: "rpc_error",
              payload: {
                requestId,
                requestType: msg.type,
                error: `Request failed: ${err.message}`,
                code:
                  (msg.type === "delete_agent_request" || msg.type === "archive_agent_request") &&
                  err instanceof SessionRequestError
                    ? err.code
                    : "handler_error",
              },
            });
          } catch (emitError) {
            this.sessionLogger.error({ err: emitError }, "Failed to emit rpc_error");
          }
        }

        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "error",
            content: `Error: ${err.message}`,
          },
        });
      }
    } finally {
      this.inflightRequests--;
    }
  }

  public setPermissions(permissions: readonly DaemonPermission[]): void {
    const previousAccess = this.topicControlAccess(this.getPermissions());
    if (
      this.authorization.allowsPermission("workspace.write") !==
      permissions.includes("workspace.write")
    )
      this.workspaceWriteGeneration++;
    if (
      this.authorization.allowsPermission("workspace.read") !==
      permissions.includes("workspace.read")
    )
      this.workspaceReadGeneration++;
    this.authorization.replacePermissions(permissions);
    this.updateTopicControlAccess(previousAccess);
    this.connectedHostSession?.revoke();
    if (!this.authorization.allowsPermission("workspace.read")) {
      void this.delivery
        .releaseFamily("workspace-topic-read")
        .catch((error) =>
          this.sessionLogger.error(
            { err: error },
            "Failed to release revoked topic read subscriptions",
          ),
        );
    }
    if (!this.authorization.allowsPermission("workspace.write")) {
      void this.delivery
        .releaseFamily("browser-host")
        .catch((error) =>
          this.sessionLogger.error({ err: error }, "Failed to release revoked browser hosting"),
        );
    }
    // Binary plugin events skip the outbound permission check, so revocation ends the streams.
    if (!this.authorization.allowsPermission("daemon.manage")) {
      void this.delivery
        .releaseFamily("plugin-rpc")
        .catch((error) =>
          this.sessionLogger.error(
            { err: error },
            "Failed to release revoked plugin subscriptions",
          ),
        );
    }
  }

  public getPermissions(): DaemonPermission[] {
    return this.authorization.listPermissions();
  }

  public allowsInbound(message: SessionInboundMessage): boolean {
    return (
      (message.type === "workspace.topic.control.subscription.set.request" && !message.active) ||
      this.authorization.allowsInbound(message)
    );
  }

  public allowsPermission(permission: DaemonPermission): boolean {
    return this.authorization.allowsPermission(permission);
  }

  public subscribesToAgent(agent: ManagedAgent, source: object): Promise<boolean> {
    return this.agentUpdates.includesLiveAgent(
      agent,
      new Set(this.delivery.subscriptionIds(source, "agents")),
    );
  }

  public subscribesToTerminalDirectory(
    input: {
      cwd: string;
      workspaceId?: string;
    },
    source: object,
  ): Promise<boolean> {
    return this.terminalController.hasDirectorySubscription(input, source);
  }

  public publishToSource(source: object, message: SessionOutboundMessage): void {
    if (!this.authorization.allowsOutbound(message)) return;
    this.emitSubscribedEvent(message, source);
  }

  public wantsSourceEvent(source: object, event: SessionEventSubscription): boolean {
    return this.wantsEvent(event, source);
  }

  public wantsSourceNotification(source: object, event: SessionEventSubscription): boolean {
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove legacy notification selection after 2027-03-09.
    if (!this.delivery.isModern(source)) return true;
    return [...this.eventSubscriptions.values()].some(
      (subscription) =>
        subscription.owner.source === source &&
        subscription.notifications &&
        subscription.events.has(event),
    );
  }

  public publish(message: SessionOutboundMessage): void {
    this.emit(message);
  }

  private async registerBrowserHost(
    request: Extract<SessionInboundMessage, { type: "browser.host.register.request" }>,
    respond = true,
  ): Promise<void> {
    if (!this.browserToolsBroker) throw new Error("Browser hosting is unavailable");
    let unregister: (() => void) | undefined;
    const owner = this.delivery.begin("browser-host", undefined, () => unregister?.());
    try {
      unregister = this.browserToolsBroker.registerClient({
        id: owner.id,
        hostKind: request.hostKind,
        label: request.label,
        instanceId: request.instanceId,
        supportedCommands: request.supportedCommands,
        sendBrowserAutomationRequest: (message) => owner.emit(message),
      });
      if (respond)
        this.emit({
          type: "browser.host.register.response",
          payload: { requestId: request.requestId, subscriptionId: owner.responseId },
        });
    } catch (error) {
      await owner.release();
      throw error;
    }
  }

  private async subscribeMainControlAutopilot(requestId: string, source?: object): Promise<void> {
    const store = this.agentManager.mainControlAutopilot;
    const canRead = this.captureAutopilotRead(source);
    if (!store || !source || !canRead() || !this.delivery.isModern(source))
      throw new Error("Automatic advancement observation is unavailable.");
    const releases: (() => void)[] = [];
    const owner = this.delivery.begin("main-control-autopilot", undefined, () => {
      for (const release of releases) release();
    });
    const scopes = () => this.autopilotReadScopes.get(source)?.values() ?? [];
    const observesWorkspace = (id: string) => {
      for (const scope of scopes()) if (scope.workspaceId === id) return true;
      return false;
    };
    const pending = new Map<string, { scope: MainControlAutopilotScope; generation: number }>();
    let flushing = false;
    const emit = async (scope: MainControlAutopilotScope, generation: number) => {
      const eligibility = await this.describeAutopilotWorkspace(scope.workspaceId);
      if (
        !canRead() ||
        owner.signal.aborted ||
        generation !== this.workspaceReadGeneration ||
        !observesWorkspace(scope.workspaceId)
      )
        return;
      const state = this.projectAutopilotState(store, scope, eligibility);
      owner.emit({
        type: "main_control.autopilot.changed",
        payload: { ...state, subscriptionId: owner.id },
      });
    };
    const flush = async () => {
      try {
        for (const [key, { scope, generation }] of pending) {
          pending.delete(key);
          if (!canRead() || owner.signal.aborted) {
            pending.clear();
            return;
          }
          if (generation !== this.workspaceReadGeneration || !observesWorkspace(scope.workspaceId))
            continue;
          await emit(scope, generation).catch((err) =>
            this.sessionLogger.warn(
              { err, workspaceId: scope.workspaceId },
              "Could not publish automatic advancement state",
            ),
          );
        }
      } finally {
        flushing = false;
      }
    };
    const queue = ({ workspaceId, topicKey }: MainControlAutopilotScope) => {
      if (!canRead() || owner.signal.aborted) return;
      pending.set(JSON.stringify([workspaceId, topicKey]), {
        scope: { workspaceId, topicKey },
        generation: this.workspaceReadGeneration,
      });
      if (flushing) return;
      flushing = true;
      void flush();
    };
    const refresh = (workspaceId: string) => {
      for (const scope of scopes()) if (scope.workspaceId === workspaceId) queue(scope);
    };
    releases.push(
      store.observe((scope) => {
        if (observesWorkspace(scope.workspaceId)) queue(scope);
      }),
    );
    const releaseWorkspaces = this.workspaceRegistry.subscribeToMutations?.(({ workspaceId }) =>
      refresh(workspaceId),
    );
    if (releaseWorkspaces) releases.push(releaseWorkspaces);
    releases.push(
      this.agentManager.subscribeToMainWorkspaceChanges((workspaceIds) => {
        for (const workspaceId of workspaceIds) refresh(workspaceId);
      }),
    );
    const lastSupport = new Map<string, boolean | undefined>();
    releases.push(
      this.agentManager.subscribe(
        (event) => {
          if (
            event.type === "agent_removed" &&
            event.workspaceId &&
            lastSupport.delete(event.workspaceId)
          )
            refresh(event.workspaceId);
          if (event.type !== "agent_state") return;
          const { id, workspaceId, labels } = event.agent;
          if (!workspaceId || !isMainControlAgentLabels(labels) || !observesWorkspace(workspaceId))
            return;
          const supported = this.agentManager.getWorkspaceAutopilotSupport(id, workspaceId);
          if (lastSupport.has(workspaceId) && lastSupport.get(workspaceId) === supported) return;
          lastSupport.set(workspaceId, supported);
          refresh(workspaceId);
        },
        { replayState: false },
      ),
    );
    this.emitForSource(
      {
        type: "main_control.autopilot.subscribe.response",
        payload: { requestId, subscriptionId: owner.id },
      },
      source,
    );
  }

  private captureAutopilotRead(source: object | undefined): () => boolean {
    const client = source && this.clientSources.get(source);
    const host = this.getHostSourceId();
    return () =>
      !!client &&
      !!source &&
      this.clientSources.get(source) === client &&
      client.capabilities.has(CLIENT_CAPS.mainControlAutopilot) &&
      this.getHostSourceId() === host &&
      this.authorization.allowsPermission("workspace.read") &&
      !this.isCleanedUp;
  }

  private async handleMainControlAutopilot(
    msg: Extract<
      SessionInboundMessage,
      {
        type: "main_control.get_autopilot.request" | "main_control.update_autopilot.request";
      }
    >,
    source?: object,
  ): Promise<void> {
    const store = this.agentManager.mainControlAutopilot;
    const action = msg.type === "main_control.update_autopilot.request" ? msg.action : undefined;
    const expectedRevision =
      msg.type === "main_control.update_autopilot.request" ? msg.expectedRevision : undefined;
    const write = action !== undefined;
    const type = write
      ? "main_control.update_autopilot.response"
      : "main_control.get_autopilot.response";
    const canReadSource = this.captureAutopilotRead(source);
    const generation = this.workspaceReadGeneration;
    const canRead = () => canReadSource() && generation === this.workspaceReadGeneration;
    const { workspaceId, topicKey } = msg;
    const scope = { workspaceId, topicKey };
    const signal = this.delivery.requestSignal;
    const assertWrite = this.captureWorkspaceWrite(source);
    const assertAccess = () => {
      if (!canRead() || signal.aborted) throw new AutopilotUnavailableError("access_denied");
      if (write) {
        try {
          assertWrite();
        } catch (err) {
          if (err instanceof TopicDecisionError)
            throw new AutopilotUnavailableError("access_denied");
          throw err;
        }
      }
    };
    let workspaceChanged = false;
    let mainChanged = false;
    const archivePermit = captureWorkspaceArchivePermit(this.workspaceRegistry, workspaceId);
    const assertWorkspace = () => {
      assertAccess();
      if (workspaceChanged || !archivePermit())
        throw new AutopilotUnavailableError("workspace_unavailable");
    };
    const releaseWorkspace = this.workspaceRegistry.subscribeToMutations?.((mutation) => {
      if (
        mutation.workspaceId === workspaceId &&
        (mutation.kind === "remove" || !mutation.workspace?.topic || mutation.workspace.archivedAt)
      )
        workspaceChanged = true;
    });
    const preparing = action === "prepare";
    const releaseMain =
      action && ["enable", "resume", "inherit", "prepare"].includes(action)
        ? this.agentStorage.subscribeToMainWorkspaceChanges((ids) => {
            if (ids.includes(workspaceId)) mainChanged = true;
          })
        : undefined;
    const respond = (state: MainControlAutopilotState) => {
      assertAccess();
      if (source) {
        this.rememberAutopilotScope(source, {
          workspaceId,
          topicKey: state.unavailableReason === "workspace_not_topic" ? undefined : state.topicKey,
        });
      }
      const requestedTopicKey = topicKey !== state.topicKey ? topicKey : undefined;
      this.emitForSource(
        {
          type,
          payload: {
            requestId: msg.requestId,
            state: { ...state, requestedTopicKey },
            error: null,
          },
        },
        source,
      );
    };
    try {
      assertAccess();
      if (!store) throw new Error("Automatic advancement is unavailable on this connection.");
      let eligibility = await this.describeAutopilotWorkspace(workspaceId);
      assertWorkspace();
      if (eligibility.reason) {
        if (eligibility.reason === "workspace_not_topic" && !write) {
          respond({ ...scope, status: "off", ...this.autopilotSupport(workspaceId, eligibility) });
          return;
        }
        throw new AutopilotUnavailableError(eligibility.reason);
      }

      const assertMain = () => {
        assertWorkspace();
        if (mainChanged) throw new AutopilotUnavailableError("main_control_unavailable");
      };
      await this.applyAutopilotRequest(
        store,
        scope,
        action,
        expectedRevision,
        eligibility.mainAgentId,
        assertWorkspace,
        assertMain,
      );
      eligibility = await this.describeAutopilotWorkspace(workspaceId);
      if (eligibility.reason === "workspace_unavailable")
        throw new AutopilotUnavailableError(eligibility.reason);
      const state = this.projectAutopilotState(store, scope, eligibility);
      if (preparing) this.assertPreparedAutopilot(state, assertMain);
      respond(state);
    } catch (err) {
      if (signal.aborted) return;
      const error = canRead() ? err : new AutopilotUnavailableError("access_denied");
      this.emitAutopilotRejection(msg, type, source, error);
    } finally {
      releaseMain?.();
      releaseWorkspace?.();
    }
  }

  private assertPreparedAutopilot(state: MainControlAutopilotState, assertMain: () => void): void {
    assertMain();
    if (state.supported !== true)
      throw new AutopilotUnavailableError(state.unavailableReason ?? "main_control_unavailable");
  }

  private emitAutopilotRejection(
    msg: { requestId: string; type: string },
    type: "main_control.update_autopilot.response" | "main_control.get_autopilot.response",
    source: object | undefined,
    error: unknown,
  ): void {
    if (error instanceof AutopilotUnavailableError && error.reason === "access_denied") {
      this.emitForSource(
        {
          type: "rpc_error",
          payload: {
            requestId: msg.requestId,
            requestType: msg.type,
            code: "access_denied",
            error: error.message,
          },
        },
        source,
      );
    } else {
      this.emitForSource(
        {
          type,
          payload: {
            requestId: msg.requestId,
            state: null,
            error: error instanceof Error ? error.message : "Automatic advancement request failed.",
            ...(error instanceof AutopilotUnavailableError
              ? { unavailableReason: error.reason }
              : {}),
          },
        },
        source,
      );
    }
  }

  private rememberAutopilotScope(source: object, scope: MainControlAutopilotScope): void {
    const scopes =
      this.autopilotReadScopes.get(source) ?? new Map<string, MainControlAutopilotScope>();
    const key = JSON.stringify([scope.workspaceId, scope.topicKey]);
    scopes.delete(key);
    scopes.set(key, scope);
    if (scopes.size > 128) {
      const oldest = scopes.keys().next().value;
      if (oldest !== undefined) scopes.delete(oldest);
    }
    this.autopilotReadScopes.set(source, scopes);
  }

  private async applyAutopilotRequest(
    store: NonNullable<AgentManager["mainControlAutopilot"]>,
    scope: MainControlAutopilotScope,
    action: MainControlAutopilotAction | undefined,
    expectedRevision: number | undefined,
    mainAgentId: string | null,
    assertWorkspace: () => void,
    assertMain: () => void,
  ): Promise<void> {
    const { workspaceId } = scope;
    if (action === "prepare") {
      if (scope.topicKey) throw new AutopilotUnavailableError("topic_unavailable");
      const assertSupported = await this.prepareAutopilotEnable(
        workspaceId,
        mainAgentId,
        () => {
          assertMain();
          store.assertRevision(scope, expectedRevision);
        },
        false,
      );
      assertSupported();
      return;
    }
    await this.taskLedger.withTaskSnapshot(workspaceId, async (tasks) => {
      assertWorkspace();
      store.bindTopics(workspaceId, tasks);
      const persistedStop = (!action || action === "pause") && store.hasPersistedTopicStop(scope);
      if (!persistedStop) await this.assertAutopilotTopic(scope, mainAgentId, tasks);
      assertWorkspace();
      store.assertRevision(scope, expectedRevision);
    });
    if (!action) return;
    const assertUpdate =
      action === "enable" || action === "resume"
        ? await this.prepareAutopilotEnable(workspaceId, mainAgentId, assertMain)
        : assertWorkspace;
    const permit =
      action === "inherit" && mainAgentId
        ? await this.agentManager.authorizeWorkspaceAutopilot(workspaceId, mainAgentId)
        : undefined;
    let stop: ReturnType<typeof this.agentManager.captureMainControlAutopilotStop> | undefined;
    await store.update(
      scope,
      action,
      assertUpdate,
      () => this.agentManager.stopMainControlAutopilot(scope, stop),
      () => {
        stop = this.agentManager.captureMainControlAutopilotStop(scope);
        return stop.targets;
      },
      () => {
        assertMain();
        const supported =
          mainAgentId && permit?.()
            ? this.agentManager.getWorkspaceAutopilotSupport(mainAgentId, workspaceId)
            : undefined;
        if (supported !== true)
          throw new AutopilotUnavailableError(autopilotMainUnavailableReason(supported));
      },
      expectedRevision,
    );
  }

  private async prepareAutopilotEnable(
    workspaceId: string,
    mainAgentId: string | null,
    assertCurrent: () => void,
    reconcile = true,
  ): Promise<() => void> {
    assertCurrent();
    if (!mainAgentId) throw new AutopilotUnavailableError("main_control_unavailable");
    let support: Awaited<ReturnType<AgentManager["requireMainControlAutopilotSupport"]>>;
    try {
      support = await this.agentManager.requireMainControlAutopilotSupport(
        mainAgentId,
        workspaceId,
        assertCurrent,
        reconcile,
      );
    } catch (err) {
      assertCurrent();
      this.sessionLogger.warn({ err, workspaceId, mainAgentId }, "Could not open Main Control");
      throw new AutopilotUnavailableError("main_control_unavailable");
    }
    const eligibility = await this.describeAutopilotWorkspace(workspaceId);
    assertCurrent();
    if (eligibility.reason) throw new AutopilotUnavailableError(eligibility.reason);
    if (eligibility.mainAgentId !== mainAgentId)
      throw new AutopilotUnavailableError("main_control_unavailable");
    const assertSupported = () => {
      assertCurrent();
      const current = support();
      if (current !== true)
        throw new AutopilotUnavailableError(autopilotMainUnavailableReason(current));
    };
    assertSupported();
    return assertSupported;
  }

  private async describeAutopilotWorkspace(
    workspaceId: string,
  ): Promise<
    | { reason: "workspace_unavailable" | "workspace_not_topic"; mainAgentId?: never }
    | { reason?: never; mainAgentId: string | null; canPrepare: boolean }
  > {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (
      !workspace ||
      workspace.archivedAt ||
      isWorkspaceArchivePending(this.workspaceRegistry, workspaceId)
    )
      return { reason: "workspace_unavailable" };
    if (!workspace.topic) return { reason: "workspace_not_topic" };
    const main = await this.agentManager.getWorkspaceAutopilotMain(workspaceId);
    const latest = await this.workspaceRegistry.get(workspaceId);
    if (
      !latest ||
      latest.archivedAt ||
      isWorkspaceArchivePending(this.workspaceRegistry, workspaceId)
    )
      return { reason: "workspace_unavailable" };
    if (!latest.topic) return { reason: "workspace_not_topic" };
    return {
      mainAgentId: main?.id ?? null,
      canPrepare: !!main && this.agentManager.canPrepareWorkspaceAutopilot(main),
    };
  }

  private autopilotSupport(
    workspaceId: string,
    { reason, mainAgentId }: Awaited<ReturnType<Session["describeAutopilotWorkspace"]>>,
  ): { supported: boolean; unavailableReason?: AutopilotUnavailableReason } {
    if (reason) return { supported: false, unavailableReason: reason };
    const supported = mainAgentId
      ? this.agentManager.getWorkspaceAutopilotSupport(mainAgentId, workspaceId)
      : undefined;
    if (supported === true) return { supported: true };
    return {
      supported: false,
      unavailableReason: autopilotMainUnavailableReason(supported),
    };
  }

  private projectAutopilotState(
    store: NonNullable<AgentManager["mainControlAutopilot"]>,
    scope: MainControlAutopilotScope,
    eligibility: Awaited<ReturnType<Session["describeAutopilotWorkspace"]>>,
  ): MainControlAutopilotState {
    const support = this.autopilotSupport(scope.workspaceId, eligibility);
    if (eligibility.reason) return { ...scope, status: "off", ...support };
    return {
      ...store.get(scope),
      ...support,
      ...(!scope.topicKey &&
      eligibility.canPrepare &&
      support.unavailableReason === "main_control_unavailable"
        ? { canPrepare: true }
        : {}),
      topicStopKeys: store.topicStopKeys(scope.workspaceId),
    };
  }

  private async assertAutopilotTopic(
    { workspaceId, topicKey }: MainControlAutopilotScope,
    mainAgentId: string | null,
    tasks: readonly { taskId: string; rootMessageId?: string }[],
  ): Promise<void> {
    if (!topicKey) return;
    if (topicKey.startsWith("task:")) {
      if (tasks.some((task) => topicKey === `task:${task.taskId}`)) return;
    } else {
      const rootMessageId = topicKey.slice("msg:".length);
      if (!mainAgentId) {
        if (tasks.filter((task) => task.rootMessageId === rootMessageId).length === 1) return;
        throw new AutopilotUnavailableError("main_control_unavailable");
      }
      const scope = { workspaceId, mainAgentId };
      if ((await this.topicThreadStore?.listWithAnchors(scope, topicKey))?.anchors.length) return;
      const record = await this.agentStorage.get(mainAgentId);
      if (!record || record.archivedAt || record.workspaceId !== workspaceId)
        throw new AutopilotUnavailableError("main_control_unavailable");
      const rows = this.agentManager.getAgent(mainAgentId)
        ? await this.agentManager.getTimelineRows(mainAgentId)
        : (await this.agentManager.readStoredTimeline(record, { limit: 0 })).rows;
      if (
        rows.some(
          ({ item }) =>
            item.type === "user_message" &&
            (item.messageId === rootMessageId || item.clientMessageId === rootMessageId),
        )
      )
        return;
    }
    throw new AutopilotUnavailableError("topic_unavailable");
  }

  private async subscribeWorkspaceSetup(
    request: Extract<SessionInboundMessage, { type: "workspace.setup.subscribe.request" }>,
  ): Promise<void> {
    if (
      !this.supports(CLIENT_CAPS.workspaceSetupObservation) ||
      !this.delivery.isModern(this.delivery.currentSource)
    )
      throw new Error("Workspace setup observation requires owned subscriptions");
    // Resolve persisted blocked state first. Register and read the current cache in one
    // synchronous turn afterward, so a setup transition during this read cannot be lost.
    let initial: WorkspaceSetupSnapshot | null = null;
    await handleWorkspaceSetupStatusRequestMessage(
      {
        workspaceSetupSnapshots: this.workspaceSetupObservation,
        getWorkspace: (id) => this.workspaceRegistry.get(id),
        emit: (message) => {
          if (message.type === "workspace_setup_status_response")
            initial = message.payload.snapshot;
        },
      },
      { ...request, type: "workspace_setup_status_request" },
    );
    let stop: (() => void) | undefined;
    const owner = this.delivery.begin("workspace-setup", undefined, () => stop?.());
    stop = this.workspaceSetupObservation.subscribe((workspaceId, snapshot) => {
      if (workspaceId === request.workspaceId)
        owner.emit({ type: "workspace_setup_progress", payload: { workspaceId, ...snapshot } });
    });
    this.emit({
      type: "workspace.setup.subscribe.response",
      payload: {
        requestId: request.requestId,
        subscriptionId: owner.responseId,
        workspaceId: request.workspaceId,
        snapshot: this.workspaceSetupObservation.get(request.workspaceId) ?? initial,
      },
    });
  }

  private async subscribeProviderUpdates(
    request: Extract<
      SessionInboundMessage,
      { type: "provider.installation.update.subscribe.request" }
    >,
  ): Promise<void> {
    if (!this.delivery.isModern(this.delivery.currentSource))
      throw new Error("Provider update observation requires owned subscriptions");
    const installations = this.providerSnapshotManager.installations;
    let stop: (() => void) | undefined;
    const owner = this.delivery.begin("provider-update", undefined, () => stop?.());
    // Register and read in one synchronous turn so no progress falls between them.
    stop = installations.observeUpdates(request.provider, (event) => owner.emit(event));
    this.emit({
      type: "provider.installation.update.subscribe.response",
      payload: {
        requestId: request.requestId,
        subscriptionId: owner.responseId,
        provider: request.provider,
        update: installations.getUpdate(request.provider),
        error: null,
      },
    });
  }

  private dispatchSubscriptionMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "main_control.autopilot.subscribe.request")
      return this.subscribeMainControlAutopilot(msg.requestId, source);
    if (msg.type === "workspace.setup.subscribe.request") return this.subscribeWorkspaceSetup(msg);
    if (msg.type === "workspace.topic_read.subscribe.request")
      return this.subscribeWorkspaceTopicRead(msg);
    if (msg.type === "browser.host.register.request") return this.registerBrowserHost(msg);
    if (msg.type === "provider.installation.update.subscribe.request")
      return this.subscribeProviderUpdates(msg);
    if (msg.type === "browser.automation.execute.response") {
      if (source)
        this.browserToolsBroker?.receiveResponse(
          msg,
          this.delivery.subscriptionIds(source, "browser-host"),
        );
      return Promise.resolve();
    }
    if (msg.type === "subscription.release.request") {
      return this.delivery.release(msg.subscriptionId).then(() => {
        this.emit({
          type: "subscription.release.response",
          payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
        });
        return undefined;
      });
    }
    return undefined;
  }

  private async dispatchInboundMessage(msg: SessionInboundMessage, source?: object): Promise<void> {
    const dispatch = () => this.dispatchInboundMessageForSource(msg, source);
    if (source && this.supportsEntityMentionIngress(source))
      return withFrontendMentionIngress(
        this.workspaceFilesSession.getUploadAccess(this.hostSourceId),
        dispatch,
      );
    return dispatch();
  }

  private async dispatchInboundMessageForSource(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> {
    const promise =
      this.connectedHostSession?.dispatch(msg) ??
      this.dispatchSubscriptionMessage(msg, source) ??
      this.dispatchVoiceAndControlMessage(msg) ??
      this.dispatchAgentObservationMessage(msg, source) ??
      this.dispatchHubExecutionMessage(msg) ??
      this.dispatchCreationMessage(msg, source) ??
      this.dispatchAgentLifecycleMessage(msg) ??
      this.dispatchAgentConfigMessage(msg, source) ??
      this.dispatchCheckoutMessage(msg) ??
      this.dispatchWorkspaceLifecycleMessage(msg, source) ??
      this.dispatchWorkspaceFileMessage(msg, source) ??
      this.dispatchProviderMessage(msg) ??
      this.dispatchOrchestrationSkillsMessage(msg) ??
      this.dispatchPluginMessages(msg, source) ??
      this.dispatchHostServiceMessage(msg) ??
      this.dispatchMiscMessage(msg);
    if (promise) await promise;
  }

  private dispatchAgentObservationMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    return (
      this.dispatchAgentRewindMessage(msg, source) ??
      this.dispatchAgentRelationshipMessage(msg) ??
      this.dispatchAgentTimelineMessage(msg, source)
    );
  }

  private dispatchHostServiceMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    return (
      this.dispatchTerminalMessage(msg) ??
      this.dispatchScheduleMessage(msg) ??
      this.speechModelsSession.dispatch(msg)
    );
  }

  private dispatchWorkspaceLifecycleMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (
      msg.type === "workspace.durable_item.list.request" ||
      msg.type === "workspace.durable_item.decide.request" ||
      msg.type === "workspace.durable_item.dismiss.request"
    ) {
      return this.handleWorkspaceDurableItem(msg, source);
    }
    if (msg.type === "workspace.tasks.list.request") {
      return listWorkspaceTaskSummaries(msg, {
        workspaceRegistry: this.workspaceRegistry,
        taskLedger: this.taskLedger,
        logger: this.sessionLogger,
      }).then((response) => this.emit(response));
    }
    if (msg.type === "workspace.tasks.set_status.request") {
      return setWorkspaceTaskStatus(msg, {
        workspaceRegistry: this.workspaceRegistry,
        taskLedger: this.taskLedger,
        logger: this.sessionLogger,
        assertCurrent: this.captureBlockerDispositionWrite(msg.workspaceId, source),
      }).then((response) => this.emitForSource(response, source));
    }
    if (
      msg.type === "workspace.deferral.set.request" ||
      msg.type === "agent.limit.recovery.request"
    ) {
      return this.handleWorkspaceDeferralRequest(msg);
    }
    return (
      this.dispatchWorkspaceTopicMessage(msg, source) ??
      this.dispatchWorkspaceTopicReadMessage(msg, source) ??
      this.dispatchWorkspaceTodoMessage(msg, source) ??
      this.dispatchWorkspaceStateMessage(msg) ??
      this.dispatchWorkspaceLabelMessage(msg) ??
      this.dispatchWorkspaceSetupMessage(msg) ??
      this.dispatchMetadataMessage(msg) ??
      this.dispatchWorkspaceAndProjectMessage(msg)
    );
  }

  private captureWorkspaceWrite(source: object | undefined): () => void {
    const signal = this.delivery.requestSignal;
    const generation = this.workspaceWriteGeneration;
    const originalSource = source && this.clientSources.get(source);
    return () => {
      if (
        signal.aborted ||
        this.isCleanedUp ||
        generation !== this.workspaceWriteGeneration ||
        (source && originalSource !== this.clientSources.get(source)) ||
        !this.authorization.allowsPermission("workspace.write")
      )
        throw new TopicDecisionError("Workspace write access changed. Retry with a fresh request.");
    };
  }

  private captureBlockerDispositionWrite(workspaceId: string, source: object | undefined) {
    const assertWrite = this.captureWorkspaceWrite(source);
    const archivePermit = captureWorkspaceArchivePermit(this.workspaceRegistry, workspaceId);
    return () => {
      assertWrite();
      if (this.routed || this.hostSourceId.startsWith("plugin:") || !archivePermit())
        throw new TopicDecisionError("Workspace blocker write access is unavailable.");
    };
  }

  private async handleWorkspaceDurableItem(
    msg: Parameters<typeof handleDurableItemRequest>[0],
    source: object | undefined,
  ): Promise<void> {
    const { durableItems: store, serverId } = this;
    if (!store || !serverId) throw new Error("Durable items are unavailable.");
    let assertCurrent: (() => void) | undefined;
    if (msg.type === "workspace.durable_item.decide.request")
      assertCurrent = this.captureWorkspaceWrite(source);
    else if (msg.type === "workspace.durable_item.dismiss.request")
      assertCurrent = this.captureBlockerDispositionWrite(msg.workspaceId, source);
    this.emitForSource(
      await handleDurableItemRequest(msg, {
        store,
        serverId,
        principalId: this.durableItemPrincipalId,
        logger: this.sessionLogger,
        assertCurrent,
      }),
      source,
    );
  }

  private mayObserveTopicControl(source: object): boolean {
    return (
      !this.isCleanedUp &&
      this.clientSources.get(source)?.capabilities.has(CLIENT_CAPS.workspaceTopicControlV1) ===
        true &&
      this.authorization.allowsPermission("workspace.read")
    );
  }

  private topicControlAccess(permissions: readonly DaemonPermission[], routed = this.routed) {
    if (!permissions.includes("workspace.read")) return "none";
    if (
      routed ||
      this.hostSourceId.startsWith("plugin:") ||
      !permissions.includes("workspace.write")
    )
      return "read_only";
    return "write";
  }

  private updateTopicControlAccess(previous: ReturnType<Session["topicControlAccess"]>): void {
    const service = this.topicControl;
    const access = this.topicControlAccess(this.getPermissions());
    if (!service || previous === access) return;
    this.topicControlAccessGeneration++;
    for (const source of this.clientSources.keys())
      this.routeRequests.get(source)?.controller.abort();
    for (const [source, subscriptions] of this.topicControlSubscriptions) {
      if (!this.clientSources.get(source)?.capabilities.has(CLIENT_CAPS.workspaceTopicControlV1))
        continue;
      for (const [subscriptionId, entry] of subscriptions) {
        if (access === "none") entry.suspended = true;
        // The existing owner receives only scope metadata while access is revoked.
        entry.owner.emit({
          type: "workspace.topic.control.updated",
          payload: {
            workspaceId: entry.workspaceId,
            mainAgentId: entry.mainAgentId,
            subscriptionId,
            snapshotEpoch: service.epoch,
            revision: entry.revision,
            topicKey: "*",
            change: { kind: "access_changed", access },
          },
        });
      }
    }
  }

  publishTopicControl(update: TopicControlContentUpdate): void {
    if (!this.topicControl) return;
    for (const [source, subscriptions] of this.topicControlSubscriptions) {
      if (!this.mayObserveTopicControl(source)) continue;
      for (const [subscriptionId, entry] of subscriptions) {
        if (
          !entry.suspended &&
          entry.workspaceId === update.workspaceId &&
          entry.mainAgentId === update.mainAgentId
        ) {
          entry.revision = Math.max(entry.revision, update.revision);
          entry.owner.emit({
            type: "workspace.topic.control.updated",
            payload: { ...update, subscriptionId },
          });
        }
      }
    }
  }

  private async handleTopicControlRequest(
    msg:
      | Parameters<TopicControlService["handle"]>[0]
      | Extract<
          SessionInboundMessage,
          { type: "workspace.topic.control.subscription.set.request" }
        >,
    source: object | undefined,
  ): Promise<void> {
    const service = this.topicControl;
    if (!source || !service) throw new Error("Workspace topic control is unavailable.");
    const owner = this.getHostSourceId();
    const signal = this.delivery.requestSignal;
    const generation = this.topicControlAccessGeneration;
    const canRead = () =>
      !signal.aborted &&
      generation === this.topicControlAccessGeneration &&
      this.getHostSourceId() === owner &&
      this.mayObserveTopicControl(source);
    // A routed source has read authority through the link. It cannot stand in for
    // a verified human on the target host when selecting provider actions.
    const canWrite = () =>
      canRead() &&
      !this.isRouted() &&
      !owner.startsWith("plugin:") &&
      this.authorization.allowsPermission("workspace.write");
    if (msg.type === "workspace.topic.control.subscription.set.request")
      return this.setTopicControlSubscription(service, msg, source, canRead, canWrite);
    const response = await service.handle(msg, { owner, source, canRead, canWrite });
    if (canRead()) this.delivery.reply(response);
    else this.replyTopicAccessChanged(msg);
  }

  private replyTopicAccessChanged(msg: { type: string; requestId: string }): void {
    this.delivery.reply({
      type: "rpc_error",
      payload: {
        requestId: msg.requestId,
        requestType: msg.type,
        code: "access_denied",
        error: "Topic access changed.",
      },
    });
  }

  private async setTopicControlSubscription(
    service: TopicControlService,
    msg: Extract<
      SessionInboundMessage,
      { type: "workspace.topic.control.subscription.set.request" }
    >,
    source: object,
    canRead: () => boolean,
    canWrite: () => boolean,
  ): Promise<void> {
    const { requestId, workspaceId, mainAgentId, subscriptionId, active } = msg;
    const reply = (
      result: Extract<
        SessionOutboundMessage,
        { type: "workspace.topic.control.subscription.set.response" }
      >["payload"]["result"],
    ) =>
      this.delivery.reply({
        type: "workspace.topic.control.subscription.set.response",
        payload: { requestId, result },
      });
    if (!active) await this.releaseTopicControlSubscription(source, msg);
    if (!canRead()) return this.replyTopicAccessChanged(msg);
    if (!(await service.available({ workspaceId, mainAgentId }))) {
      reply({ status: "unavailable" });
      return;
    }
    const revision = await service.revision(workspaceId);
    if (!canRead()) return this.replyTopicAccessChanged(msg);
    let subscriptions = this.topicControlSubscriptions.get(source);
    const existing = subscriptions?.get(subscriptionId);
    if (
      existing &&
      (existing.workspaceId !== workspaceId || existing.mainAgentId !== mainAgentId)
    ) {
      reply({ status: "denied" });
      return;
    }
    if (active && existing) {
      existing.suspended = false;
      existing.revision = Math.max(existing.revision, revision);
    }
    if (active && !existing) {
      if ((subscriptions?.size ?? 0) >= 128) {
        reply({ status: "unavailable" });
        return;
      }
      const registered = this.delivery.begin(
        "topic-control",
        subscriptionId,
        () => {
          const current = this.topicControlSubscriptions.get(source);
          current?.delete(subscriptionId);
          if (!current?.size) this.topicControlSubscriptions.delete(source);
        },
        `topic-control:${subscriptionId}`,
        true,
      );
      if (!subscriptions) this.topicControlSubscriptions.set(source, (subscriptions = new Map()));
      subscriptions.set(subscriptionId, {
        workspaceId,
        mainAgentId,
        owner: registered,
        revision,
        suspended: false,
      });
    }
    reply({
      status: "ok",
      workspaceId,
      mainAgentId,
      subscriptionId,
      active,
      snapshotEpoch: service.epoch,
      revision,
      access: canWrite() ? "write" : "read_only",
    });
  }

  private async releaseTopicControlSubscription(
    source: object,
    {
      workspaceId,
      mainAgentId,
      subscriptionId,
    }: {
      workspaceId: string;
      mainAgentId: string;
      subscriptionId: string;
    },
  ): Promise<void> {
    const current = this.topicControlSubscriptions.get(source)?.get(subscriptionId);
    if (current?.workspaceId === workspaceId && current.mainAgentId === mainAgentId)
      await current.owner.release();
  }

  private dispatchWorkspaceTopicMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "workspace.main_control.recommend_route.cancel") {
      const current = source && this.routeRequests.get(source);
      if (current && current.requestId === msg.requestId) current.controller.abort();
      return Promise.resolve();
    }
    if (
      msg.type === "main_control.get_autopilot.request" ||
      msg.type === "main_control.update_autopilot.request"
    )
      return this.handleMainControlAutopilot(msg, source);
    if (isTopicControlRequest(msg)) return this.handleTopicControlRequest(msg, source);
    if (msg.type === "workspace.topic.decide.request") {
      this.emitForSource(
        { type: "workspace.topic.decide.response", payload: retiredTopicDecision(msg) },
        source,
      );
      return Promise.resolve();
    }
    if (
      msg.type !== "workspace.topic.reply.request" &&
      msg.type !== "workspace.topic.list_entries.request"
    )
      return undefined;
    if (!this.topicReplyRouter) throw new Error("Workspace topics are unavailable.");
    const response =
      msg.type === "workspace.topic.reply.request"
        ? this.topicReplyRouter.reply(
            msg,
            this.isDirectHumanPromptIngress(),
            this.workspaceFilesSession.getUploadAccess(this.hostSourceId),
            this.supportsAgentReportReplyReceipt()
              ? (entryId) => this.resolveAcceptedMainControlConfirmation(msg.mainAgentId, entryId)
              : undefined,
          )
        : this.topicReplyRouter.list(msg);
    return response.then((value) => this.emitForSource(value, source));
  }

  private async handleMainControlRoute(
    msg: Extract<SessionInboundMessage, { type: "workspace.main_control.recommend_route.request" }>,
    source: object | undefined,
    started: number,
  ): Promise<void> {
    if (!source) return;
    const previous = this.routeRequests.get(source);
    if (previous?.requestId === msg.requestId) return;
    previous?.controller.abort();
    const { requestId, draftVersion, workspaceId, mainAgentId } = msg;
    const respond = (
      recommendations: Awaited<ReturnType<MainControlAuxiliaryModel["recommend"]>>,
    ) =>
      this.delivery.reply({
        type: "workspace.main_control.recommend_route.response",
        payload: { requestId, draftVersion, recommendations },
      });
    const model = this.mainControlAuxiliaryModel;
    const control = this.topicControl;
    const featureSignal = model?.signalFor("fastRouteEnabled");
    if (!model || !control || !featureSignal || isDeterministicRoute(msg)) {
      respond([]);
      return;
    }
    const remaining = ROUTE_DEADLINE_MS - (performance.now() - started);
    if (remaining <= 0) {
      respond([]);
      return;
    }
    const request = { requestId, controller: new AbortController() };
    this.routeRequests.set(source, request);
    const deadline = new AbortController();
    const owner = this.getHostSourceId();
    const connection = this.delivery.requestSignal;
    const timer = setTimeout(() => deadline.abort(), remaining);
    const signal = AbortSignal.any([
      connection,
      request.controller.signal,
      deadline.signal,
      featureSignal,
    ]);
    const generation = this.topicControlAccessGeneration;
    const canRead = () =>
      !connection.aborted &&
      !this.isCleanedUp &&
      this.clientSources.has(source) &&
      generation === this.topicControlAccessGeneration &&
      this.getHostSourceId() === owner &&
      this.authorization.allowsPermission("workspace.read");
    const canContinue = () =>
      !signal.aborted && canRead() && performance.now() - started < ROUTE_DEADLINE_MS;
    const scope = { workspaceId, mainAgentId };
    try {
      const recommendations = await untilAbort(signal, async () => {
        if (!canContinue()) return [];
        const directory = await control.mainControlRouteDirectory(scope, signal);
        if (!canContinue() || !directory.length) return [];
        const proposed = await model.recommend(msg, directory, signal);
        if (!canContinue() || !proposed.length) return [];
        const current = await control.mainControlRouteDirectory(scope, signal);
        const keyFor = ({ target }: Pick<(typeof directory)[number], "target">) =>
          JSON.stringify([target.kind, target.id]);
        const original = new Map(directory.map((entry) => [keyFor(entry), entry.identity]));
        const eligible = new Map(current.map((entry) => [keyFor(entry), entry]));
        const checked: typeof proposed = [];
        for (const item of proposed) {
          const key = keyFor(item);
          const entry = eligible.get(key);
          if (!entry || original.get(key) !== entry.identity) return [];
          checked.push({ target: entry.target, title: entry.title, reason: item.reason });
        }
        return checked;
      }).catch(() => undefined);
      if (canRead()) respond(canContinue() ? (recommendations ?? []) : []);
      else if (!connection.aborted) this.replyTopicAccessChanged(msg);
    } finally {
      clearTimeout(timer);
      if (this.routeRequests.get(source) === request) this.routeRequests.delete(source);
    }
  }

  private async subscribeWorkspaceTopicRead(
    request: Extract<SessionInboundMessage, { type: "workspace.topic_read.subscribe.request" }>,
  ): Promise<void> {
    const store = this.topicReadState;
    if (
      !store ||
      !this.supports(CLIENT_CAPS.workspaceTopicReadEntries) ||
      !this.delivery.isModern(this.delivery.currentSource)
    )
      throw new Error("Workspace topic read observation requires owned subscriptions");
    const readGeneration = this.workspaceReadGeneration;
    const canRead = () => this.workspaceReadGeneration === readGeneration;
    const [scope] = await this.resolveTopicReadScopes(request);
    if (!scope) throw new Error("Workspace topic scope is unavailable.");
    if (this.delivery.requestSignal.aborted) return;
    if (!canRead()) return this.replyTopicAccessChanged(request);
    const owner = this.delivery.begin("workspace-topic-read", undefined, (id) => {
      this.topicReadSubscriptions.delete(id);
    });
    const observer: TopicReadObserver = {
      owner,
      scope,
      ready: false,
    };
    this.topicReadSubscriptions.set(owner.id, observer);
    try {
      const { snapshot, changed } = await store.refresh({
        ...scope,
        canContinue: () => canRead() && !owner.signal.aborted,
      });
      if (changed)
        this.publishTopicReadUpdate?.({
          type: "workspace.topic_read.updated",
          payload: { snapshot },
        });
      if (!canRead()) return this.replyTopicAccessChanged(request);
      if (owner.signal.aborted) return;
      const current =
        observer.latest && observer.latest.revision >= snapshot.revision
          ? observer.latest
          : snapshot;
      observer.latest = current;
      observer.ready = true;
      this.emit({
        type: "workspace.topic_read.subscribe.response",
        payload: {
          requestId: request.requestId,
          subscriptionId: owner.responseId,
          snapshot: current,
        },
      });
    } catch (error) {
      await owner.release();
      throw error;
    }
  }

  public publishWorkspaceTopicRead(message: WorkspaceTopicReadUpdatedMessage): void {
    if (!this.authorization.allowsOutbound(message)) return;
    const { snapshot } = message.payload;
    for (const observer of this.topicReadSubscriptions.values()) {
      if (
        observer.scope.workspaceId !== snapshot.workspaceId ||
        observer.scope.mainAgentId !== snapshot.mainAgentId ||
        (observer.latest && observer.latest.revision >= snapshot.revision)
      )
        continue;
      observer.latest = snapshot;
      if (observer.ready) observer.owner.emit(message);
    }
    // COMPAT(workspaceTopicReadEntries): existing clients consume capability-gated
    // updates without a subscription. Modern sources only receive owned updates.
    const { summary: _summary, ...legacySnapshot } = snapshot;
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        capabilities.has(CLIENT_CAPS.workspaceTopicReadState) &&
        !capabilities.has(CLIENT_CAPS.workspaceTopicReadEntries)
      )
        this.emitCapabilityMessageToSource(CLIENT_CAPS.workspaceTopicReadState, source, {
          ...message,
          payload: { snapshot: legacySnapshot },
        });
    }
  }

  private dispatchWorkspaceTopicReadMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (
      msg.type !== "workspace.topic_read.get_state.request" &&
      msg.type !== "workspace.topic_read.mark.request" &&
      msg.type !== "workspace.topic_read.resolve_confirmation.request" &&
      msg.type !== "workspace.topic_read.mark_all.request"
    )
      return undefined;
    if (!this.topicReadState) throw new Error("Workspace topic read state is unavailable.");
    const generation =
      msg.type === "workspace.topic_read.get_state.request"
        ? () => this.workspaceReadGeneration
        : () => this.workspaceWriteGeneration;
    const acceptedGeneration = generation();
    const readGeneration = this.workspaceReadGeneration;
    const confirmationSignal =
      msg.type === "workspace.topic_read.resolve_confirmation.request"
        ? this.delivery.requestSignal
        : undefined;
    const canContinue = () =>
      !confirmationSignal?.aborted &&
      generation() === acceptedGeneration &&
      this.workspaceReadGeneration === readGeneration &&
      this.allowsInbound(msg);
    const canRead = this.authorization.allowsPermission("workspace.read");
    if (
      !canRead &&
      (("entryId" in msg && msg.entryId !== undefined) ||
        ("observedRevision" in msg && msg.observedRevision !== undefined))
    ) {
      this.replyTopicAccessChanged(msg);
      return Promise.resolve();
    }
    return handleTopicReadRequest(msg, {
      store: this.topicReadState,
      resolveScopes: (selector) => this.resolveTopicReadScopes(selector),
      canContinue,
      includeSummary: canRead && this.supports(CLIENT_CAPS.workspaceTopicReadEntries),
      emitUpdated: (message) => this.publishTopicReadUpdate?.(message),
      reconcileFinishedAttention: (snapshot) => this.reconcileFinishedAttention(snapshot),
      onError: (error) => this.sessionLogger.warn({ err: error }, "Topic read update failed"),
    }).then((response) => {
      if (canContinue()) return this.emitForSource(response, source);
      return this.replyTopicAccessChanged(msg);
    });
  }

  private dispatchWorkspaceTodoMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (
      msg.type !== "workspace.todo.list.request" &&
      msg.type !== "workspace.todo.upsert.request" &&
      msg.type !== "workspace.todo.set_status.request" &&
      msg.type !== "workspace.todo.delete.request"
    )
      return undefined;
    if (!this.todos) throw new Error("Workspace todos are unavailable.");
    return handleTodoRequest(msg as TodoRequest, {
      store: this.todos,
      resolveWorkspaceIds: (workspaceId) => this.resolveTodoWorkspaceIds(workspaceId),
      emitUpdated: (message) => this.publishTodoUpdate?.(message),
      onError: (error) => this.sessionLogger.warn({ err: error }, "Todo update failed"),
    }).then((response) => this.emitForSource(response, source));
  }

  private async resolveTopicReadScopes(
    selector: Partial<Pick<TopicReadScope, "workspaceId" | "mainAgentId">>,
  ): Promise<readonly TopicReadScope[]> {
    const workspaces = await this.workspaceRegistry.listActive();
    const scopes: TopicReadScope[] = [];
    for (const workspace of workspaces) {
      if (selector.workspaceId !== undefined && workspace.workspaceId !== selector.workspaceId)
        continue;
      if (!workspace.topic) continue;
      const mainAgentId = (await this.describeWorkspaceMain(workspace)).topic?.mainAgentId;
      if (!mainAgentId) continue;
      if (selector.mainAgentId !== undefined && mainAgentId !== selector.mainAgentId) continue;
      scopes.push({
        workspaceId: workspace.workspaceId,
        mainAgentId,
        readOutputs: () =>
          readTopicReadOutputs(
            { workspaceId: workspace.workspaceId, mainAgentId },
            {
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              taskLedger: this.taskLedger,
              topicThreadStore: this.topicThreadStore,
            },
          ),
        readCoordinates: async () => {
          const readCurrentTimeline = async () => {
            const head = this.agentManager.getLoadedTimelineHead(mainAgentId);
            if (head) return this.agentManager.fetchTimeline(mainAgentId, { limit: 0 });
            const record = await this.agentStorage.get(mainAgentId);
            if (
              record?.workspaceId !== workspace.workspaceId ||
              record.internal ||
              record.archivedAt
            )
              return null;
            // Use the same persisted projection as history fetch, without loading a provider.
            return this.agentManager.readStoredTimeline(record, { direction: "tail", limit: 0 });
          };
          const loadedHead = this.agentManager.getLoadedTimelineHead(mainAgentId);
          if (loadedHead) {
            return {
              epoch: loadedHead.epoch,
              headSeq: loadedHead.seq,
              resolveLegacySeq: (input) => resolveLegacySeq(loadedHead.epoch, input),
            };
          }
          const record = await this.agentStorage.get(mainAgentId);
          if (record?.workspaceId !== workspace.workspaceId || record.internal || record.archivedAt)
            return { epoch: null };
          const timeline = await this.agentManager.readStoredTimeline(record, {
            direction: "tail",
            limit: 1,
          });
          const currentLoadedHead = this.agentManager.getLoadedTimelineHead(mainAgentId);
          const epoch = currentLoadedHead?.epoch ?? timeline.epoch;
          const headSeq = currentLoadedHead?.seq ?? timeline.window.maxSeq;
          return {
            epoch,
            headSeq,
            resolveLegacySeq: (input) => resolveLegacySeq(epoch, input),
          };

          async function resolveLegacySeq(
            observedEpoch: string,
            input: { seq: number | undefined; timestampMs: number | undefined },
          ) {
            if (input.seq === undefined || input.timestampMs === undefined) return undefined;
            const current = await readCurrentTimeline();
            if (!current || current.epoch !== observedEpoch) return undefined;
            if (input.seq < 0 || input.seq > current.window.maxSeq) return undefined;
            const hasSequence = current.rows.some((row) => row.seq === input.seq);
            const hasTimestamp = current.rows.some(
              (row) => Date.parse(row.timestamp) === input.timestampMs,
            );
            return hasSequence && hasTimestamp ? input.seq : undefined;
          }
        },
      });
    }
    return scopes;
  }

  private async resolveTodoWorkspaceIds(
    workspaceId: string | undefined,
  ): Promise<readonly string[]> {
    const workspaces = await this.workspaceRegistry.listActive();
    const ids = workspaces.map((workspace) => workspace.workspaceId);
    return workspaceId === undefined ? ids : ids.filter((id) => id === workspaceId);
  }

  private async reconcileFinishedAttention(
    snapshot: WorkspaceTopicReadUpdatedMessage["payload"]["snapshot"],
  ): Promise<void> {
    if (!this.topicReadState) return;
    const { mainAgentId, workspaceId } = snapshot;
    const scope = { workspaceId, mainAgentId };
    await this.topicReadState.withState(scope, async (current) => {
      await this.reconcileMainFinishedAttention(current);
      if (this.topicControl) {
        await reconcileDelegationFinishedAttention(current, {
          control: this.topicControl,
          manager: this.agentManager,
          storage: this.agentStorage,
          tasks: this.taskLedger,
          thread: this.topicThreadStore,
        });
      }
    });
  }

  private async reconcileMainFinishedAttention(
    snapshot: WorkspaceTopicReadUpdatedMessage["payload"]["snapshot"],
  ): Promise<void> {
    const { mainAgentId, workspaceId } = snapshot;
    const live = this.agentManager.getAgent(mainAgentId);
    const stored = live ? null : await this.agentStorage.get(mainAgentId);
    const agent = live ?? stored;
    const attention = live?.attention ?? stored;
    if (
      !agent ||
      !attention ||
      ("archivedAt" in agent && agent.archivedAt) ||
      !attention.requiresAttention ||
      attention.attentionReason !== "finished"
    )
      return;
    const currentAttentionTimestamp = live?.attention.requiresAttention
      ? live.attention.attentionTimestamp.toISOString()
      : stored?.attentionTimestamp;
    const attentionAt = currentAttentionTimestamp ? Date.parse(currentAttentionTimestamp) : NaN;
    if (!currentAttentionTimestamp || !Number.isFinite(attentionAt)) return;
    await this.agentManager.clearTeamConclusionAttention(
      mainAgentId,
      { workspaceId, attentionTimestamp: currentAttentionTimestamp, reason: "finished" },
      async () => {
        const [tasks, thread] = await Promise.all([
          this.taskLedger.list(workspaceId),
          this.topicThreadStore?.list({ workspaceId, mainAgentId }) ?? [],
        ]);
        const timeline = live
          ? this.agentManager.fetchTimeline(mainAgentId, { limit: 0 })
          : stored && (await this.agentManager.readStoredTimeline(stored, { limit: 0 }));
        if (!timeline) return false;
        const completion = live?.lastTurnCompletion?.event;
        return coversFinishedAttention({
          snapshot,
          epoch: timeline.epoch,
          rows: timeline.rows,
          tasks,
          thread,
          attentionAt,
          completedTurnId: completion?.type === "turn_completed" ? completion.turnId : undefined,
        });
      },
    );
  }

  private dispatchMetadataMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.metadata.update.request":
        return this.handleAgentMetadataUpdateRequest(msg);
      case "workspace.metadata.update.request":
        return this.handleWorkspaceMetadataUpdateRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchOrchestrationSkillsMessage(
    msg: SessionInboundMessage,
  ): Promise<void> | undefined {
    if (!this.orchestrationSkills || !msg.type.startsWith("agent.skills.")) return undefined;
    const emitStatus = (
      type:
        | "agent.skills.get_status.response"
        | "agent.skills.reconcile.response"
        | "agent.skills.uninstall.response",
      requestId: string,
      operation: Promise<import("./orchestration-skills/index.js").SkillsSnapshot>,
    ) =>
      operation.then((status) => {
        this.emit({ type, payload: { requestId, ...status } });
        return undefined;
      });
    switch (msg.type) {
      case "agent.skills.get_status.request":
        return emitStatus(
          "agent.skills.get_status.response",
          msg.requestId,
          this.orchestrationSkills.getStatus(),
        );
      case "agent.skills.reconcile.request":
        return emitStatus(
          "agent.skills.reconcile.response",
          msg.requestId,
          this.orchestrationSkills.reconcile(),
        );
      case "agent.skills.uninstall.request":
        return emitStatus(
          "agent.skills.uninstall.response",
          msg.requestId,
          this.orchestrationSkills.uninstall(),
        );
      case "agent.skills.save_selection.request":
        return this.orchestrationSkills
          .saveSelection(msg.selection, msg.confirmedRemovals)
          .then((result) => {
            this.emit({
              type: "agent.skills.save_selection.response",
              payload: { requestId: msg.requestId, ...result },
            });
            return undefined;
          });
      case "agent.skills.import_legacy_selection.request":
        return this.orchestrationSkills
          .importLegacySelectionIfUnset(msg.selection)
          .then((result) => {
            this.emit({
              type: "agent.skills.import_legacy_selection.response",
              payload: { requestId: msg.requestId, ...result },
            });
            return undefined;
          });
      default:
        return undefined;
    }
  }

  private dispatchPluginMessages(msg: SessionInboundMessage, source?: object) {
    return (
      this.dispatchPluginDirectoryMessage(msg) ??
      this.dispatchMentionMessage(msg, source) ??
      this.dispatchPluginMessage(msg) ??
      this.dispatchPluginRpcMessage(msg)
    );
  }

  private dispatchMentionMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "plugin.mention.search.request") return this.handleMentionSearch(msg, source);
    if (msg.type === "plugin.operator.exec.request") return this.handleMentionOperator(msg, source);
  }

  private async handleMentionSearch(
    msg: Extract<SessionInboundMessage, { type: "plugin.mention.search.request" }>,
    source?: object,
  ) {
    if (!this.pluginRuntime) throw new Error("Contact search is unavailable");
    const result = await searchPluginMentions(this.pluginRuntime, msg);
    this.emitForSource(
      {
        type: "plugin.mention.search.response",
        payload: { requestId: msg.requestId, ...result },
      },
      source,
    );
  }

  private async handleMentionOperator(
    msg: Extract<SessionInboundMessage, { type: "plugin.operator.exec.request" }>,
    source?: object,
  ) {
    if (!this.isDirectHumanPromptIngress())
      throw new SessionRequestError("access_denied", "Contact operator access is denied");
    const result = await this.agentManager.executeMentionOperator(msg);
    this.emitForSource(
      {
        type: "plugin.operator.exec.response",
        payload: { requestId: msg.requestId, result },
      },
      source,
    );
  }

  private dispatchPluginMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.list.request") {
      return (this.pluginRuntime?.listPlugins() ?? Promise.resolve([])).then((plugins) => {
        this.emit({
          type: "plugin.list.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.logs.get.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      this.emit({
        type: "plugin.logs.get.response",
        payload: {
          requestId: msg.requestId,
          pluginId: msg.pluginId,
          entries: this.pluginRuntime.getLogs(msg.pluginId),
        },
      });
      return undefined;
    }
    if (msg.type === "plugin.reload.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.reloadPlugin(msg.pluginId).then((plugin) => {
        this.emit({
          type: "plugin.reload.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.enable.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.enablePlugin(msg.pluginId).then((plugin) => {
        this.emit({
          type: "plugin.enable.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.disable.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.disablePlugin(msg.pluginId).then((plugin) => {
        this.emit({
          type: "plugin.disable.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.remove.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.removePlugin(msg.pluginId).then(() => {
        this.emit({ type: "plugin.remove.response", payload: { requestId: msg.requestId } });
        return undefined;
      });
    }
    if (msg.type === "plugin.catalog.get.request") {
      const cached = new Map(
        msg.cachedClientBundles?.map((entry) => [entry.id, entry.clientBundleHash]),
      );
      const plugins = (this.pluginRuntime?.catalog() ?? []).map(({ clientBundle, ...plugin }) =>
        plugin.clientBundleHash !== undefined && cached.get(plugin.id) === plugin.clientBundleHash
          ? plugin
          : Object.assign(plugin, { clientBundle }),
      );
      this.emit({
        type: "plugin.catalog.get.response",
        payload: { requestId: msg.requestId, plugins },
      });
      return undefined;
    }
    return undefined;
  }

  private dispatchPluginRpcMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.rpc.invoke.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .invokePluginRpc(msg.pluginId, msg.method, msg.input)
        .then((output) => this.replyPluginRpc(msg, output));
    }
    if (msg.type === "plugin.rpc.subscribe.request") return this.subscribePluginRpc(msg);
    return undefined;
  }

  /** A `Uint8Array` output is the binary form of `plugin.rpc.invoke.response`. */
  private async replyPluginRpc(
    request: Extract<SessionInboundMessage, { type: "plugin.rpc.invoke.request" }>,
    output: unknown,
  ): Promise<void> {
    const response: SessionOutboundMessage = {
      type: "plugin.rpc.invoke.response",
      payload: { requestId: request.requestId, output },
    };
    if (!(output instanceof Uint8Array)) {
      this.emit(response);
      return;
    }
    // The frame is the binary form of the response, so it needs the response's permission.
    if (!this.authorization.allowsOutbound(response)) return;
    if (!this.supports(CLIENT_CAPS.pluginBinaryPayloads) || this.onBinaryMessage === null)
      throw new Error(
        `Update Paseo to receive the binary output of plugin RPC ${request.pluginId}.${request.method}`,
      );
    await this.emitBinaryReply(
      encodePluginOutputFrame(request.requestId, output),
      this.delivery.currentSource,
    );
  }

  private async subscribePluginRpc(
    request: Extract<SessionInboundMessage, { type: "plugin.rpc.subscribe.request" }>,
  ): Promise<void> {
    if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
    const subscription = this.pluginRuntime.subscribePluginRpc(
      request.pluginId,
      request.method,
      request.input,
    );
    const owner = this.delivery.begin("plugin-rpc", undefined, () => subscription.release());
    try {
      await subscription.ready;
    } catch (error) {
      await owner.release();
      throw error;
    }
    if (owner.signal.aborted) return;
    this.emit({
      type: "plugin.rpc.subscribe.response",
      payload: { requestId: request.requestId, subscriptionId: owner.responseId },
    });
    const close = (reason?: string) => {
      owner.emit({
        type: "plugin.rpc.closed",
        payload: {
          subscriptionId: owner.responseId,
          ...(reason === undefined ? {} : { error: reason }),
        },
      });
      void owner.release().catch(() => undefined);
    };
    subscription.attach({
      event: (event) => {
        const message: SessionOutboundMessage = {
          type: "plugin.rpc.event",
          payload: { subscriptionId: owner.responseId, event },
        };
        if (!(event instanceof Uint8Array)) {
          owner.emit(message);
          return;
        }
        if (!this.authorization.allowsOutbound(message)) return;
        if (this.onBinaryMessage === null) {
          subscription.release();
          close("This connection cannot carry binary plugin events");
          return;
        }
        owner.emitBinary(encodePluginEventFrame(owner.responseId, event));
      },
      closed: close,
    });
  }

  private dispatchPluginRegistryMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.registry.list.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.listRegistry().then((index) => {
        this.emit({
          type: "plugin.registry.list.response",
          payload: { requestId: msg.requestId, index },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.registry.get.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.getRegistryPlugin(msg.id).then((plugin) => {
        this.emit({
          type: "plugin.registry.get.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    return undefined;
  }

  private dispatchPluginDirectoryMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.source.install.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .installSource({
          // COMPAT(plugin-source-path): accepted for v0.7 clients; remove after 2027-09-01.
          source: formatPluginSourceReference(msg.source, msg.pluginPath),
          ...(msg.id ? { id: msg.id } : {}),
          ...(msg.ref ? { ref: msg.ref } : {}),
        })
        .then((plugin) => {
          this.emit({
            type: "plugin.source.install.response",
            payload: { requestId: msg.requestId, plugin },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.status.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.statusSources(msg.pluginId).then((plugins) => {
        this.emit({
          type: "plugin.source.status.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.source.update.preview.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .previewUpdates({ pluginId: msg.pluginId, target: msg.target })
        .then((plugins) => {
          this.emit({
            type: "plugin.source.update.preview.response",
            payload: { requestId: msg.requestId, plugins },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.update.apply.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.applyUpdates(msg.proposals).then((plugins) => {
        this.emit({
          type: "plugin.source.update.apply.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.source.update.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.updateSources(msg.pluginId).then((plugins) => {
        this.emit({
          type: "plugin.source.update.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.directory.install.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.installDirectory({ path: msg.path, id: msg.id }).then((plugin) => {
        this.emit({
          type: "plugin.directory.install.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.directory.inspect.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.inspectDirectory(msg.path).then(({ id }) => {
        this.emit({
          type: "plugin.directory.inspect.response",
          payload: { requestId: msg.requestId, id },
        });
        return undefined;
      });
    }
    return this.dispatchPluginRegistryMessage(msg);
  }

  private subscribeToPluginChanges(
    pluginRuntime: SessionOptions["pluginRuntime"],
  ): (() => void) | null {
    if (!pluginRuntime) return null;
    const catalog = pluginRuntime.subscribe((pluginId) => {
      this.emit({ type: "status", payload: { status: "plugin_catalog_changed", pluginId } });
    });
    const settings = pluginRuntime.subscribeSettings?.((pluginId, settingsId) => {
      this.emit({
        type: "status",
        payload: { status: "plugin_settings_changed", pluginId, settingsId },
      });
    });
    return () => {
      catalog();
      settings?.();
    };
  }

  private dispatchVoiceAndControlMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "voice_audio_chunk":
      case "abort_request":
      case "audio_played":
      case "set_voice_mode":
      case "dictation_stream_start":
      case "dictation_stream_chunk":
      case "dictation_stream_finish":
      case "dictation_stream_cancel":
        return this.voiceSessions.handleMessage(msg);
      case "restart_server_request":
        return this.handleRestartServerRequest(msg.requestId, msg.reason, {
          keepTerminals: msg.killTerminals !== true,
          resumeAgents: msg.resumeAgents === true,
        });
      case "shutdown_server_request":
        return this.handleShutdownServerRequest(msg.requestId, {
          keepTerminals: msg.keepTerminals === true,
          resumeAgents: msg.resumeAgents === true,
        });
      case "client_heartbeat":
        this.handleClientHeartbeat(msg);
        return undefined;
      case "ping": {
        const now = Date.now();
        this.emit({
          type: "pong",
          payload: {
            requestId: msg.requestId,
            clientSentAt: msg.clientSentAt,
            serverReceivedAt: now,
            serverSentAt: now,
          },
        });
        return undefined;
      }
      default:
        return undefined;
    }
  }

  private dispatchAgentRewindMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.rewind.request":
        return this.handleAgentRewindRequest(msg, source);
      case "agent.rewind.checkpoint.get.request":
      case "agent.rewind.checkpoint.diff.get.request":
      case "agent.rewind.checkpoint.restore.request":
      case "agent.rewind.checkpoint.retry_files.request":
        return this.handleAgentRewindCheckpointRequest(msg, source);
      default:
        return undefined;
    }
  }

  private dispatchAgentRelationshipMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.detach.request":
        return this.handleDetachAgentRequest(msg.agentId, msg.requestId);
      case "agent.set_main.request":
        return this.handleSetAgentMainRequest(msg);
      case "agent.inbox.flush.request":
        return this.handleAgentInboxFlush(msg);
      case "agent.set_parent.request":
        return this.handleSetAgentParentRequest(msg);
      case "agent.resident.set.request":
        return this.handleSetAgentResidentRequest(msg);
      case "agent.resident.create.request":
        return this.handleCreateResidentAgentRequest(msg);
      case "agent.session.reset.request":
        return this.handleResetAgentSessionRequest(msg);
      case "agent.move_to_workspace.request":
        return this.handleMoveAgentToWorkspaceRequest(
          msg.agentId,
          msg.requestId,
          msg.idempotencyKey,
          msg.expectedWorkspaceId,
        );
      default:
        return undefined;
    }
  }

  private dispatchAgentTimelineMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_agent_timeline_request":
        return this.handleFetchAgentTimelineRequest(msg, source);
      case "agent.timeline.locate.request":
        return this.handleAgentTimelineLocateRequest(msg, source);
      case "agent.timeline.append.request":
        return this.handleAgentTimelineAppendRequest(msg);
      case "agent.timeline.search.request":
        return this.handleAgentTimelineSearchRequest(msg, source);
      case "agent.timeline.list_prompts.request":
        return this.handleAgentTimelineListPromptsRequest(msg, source);
      case "agent.provider_subagents.list.request":
        return this.handleProviderSubagentListRequest(msg);
      case "agent.background_work.list.request":
        return this.handleAgentBackgroundWorkListRequest(msg);
      case "agent.background_work.stop.request":
        return this.handleAgentBackgroundWorkStopRequest(msg);
      case "agent.provider_subagents.timeline.get.request":
        return this.handleProviderSubagentTimelineRequest(msg, source);
      case "session.events.set_subscription.request": {
        const owner = this.delivery.begin("events", undefined, async (id) => {
          this.eventSubscriptions.delete(id);
          this.refreshObservationProducers();
          if (msg.events.includes("checkout_status_update"))
            await this.reconcileWorkspaceGitObservers();
        });
        this.eventSubscriptions.set(owner.id, {
          owner,
          events: new Set(msg.events),
          notifications: msg.notifications === true,
          workspaceBlockers: msg.workspaceBlockers === true,
        });
        this.emitForSource(
          {
            type: "session.events.set_subscription.response",
            payload: { requestId: msg.requestId, subscriptionId: owner.responseId },
          },
          source,
        );
        this.refreshObservationProducers();
        if (!msg.events.includes("checkout_status_update")) return undefined;
        return this.reconcileWorkspaceGitObservers().catch(async (error) => {
          await owner.release();
          throw error;
        });
      }
      case "agent.timeline.set_subscription.request":
        return this.handleAgentTimelineSubscription(msg, source);
      case "agent.fork_context.request":
        return this.handleAgentForkContextRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchHubExecutionMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "hub.execution.agent.create.request") {
      if (readDirectParentRoute(this.getHostSourceId())) {
        this.emit({
          type: "hub.execution.agent.create.response",
          payload: {
            requestId: msg.requestId,
            executionId: msg.executionId,
            agentId: null,
            agent: null,
            success: false,
            error: { code: "create_failed", message: AGENT_WORKSPACE_CREATION_ERROR },
          },
        });
        return Promise.resolve();
      }
      return this.hubExecutionController?.createAgent(msg);
    }
    if (msg.type === "hub.execution.agent.validate.request") {
      return this.hubExecutionController?.validateAgent(msg);
    }
    if (msg.type === "hub.execution.control.request") {
      return this.hubExecutionController?.controlExecution(msg);
    }
    return undefined;
  }

  private dispatchCreationMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.create.request":
        return this.handleAgentCreation(msg, source);
      case "creation.subscribe.request":
        return this.handleCreationSubscription(msg, source);
      case "workspace.create.request":
        return this.handleWorkspaceCreation(msg, source);
      case "workspace.worktree.resolve_start_point.request":
        return this.handleWorkspaceWorktreeResolveStartPoint(msg, source);
      case "workspace.agents.summary.request":
        return this.handleWorkspaceAgentsSummary(msg, source);
      default:
        return undefined;
    }
  }

  private dispatchAgentLifecycleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_agents_request":
        return this.handleFetchAgents(msg);
      case "fetch_agent_history_request":
        return this.handleFetchAgentHistory(msg);
      case "fetch_recent_provider_sessions_request":
        return this.handleFetchRecentProviderSessions(msg);
      case "fetch_agent_request":
        return this.handleFetchAgent(msg.agentId, msg.requestId);
      case "delete_agent_request":
        return this.handleDeleteAgentRequest(msg.agentId, msg.requestId, msg.onlyIfEmptySideChat);
      case "archive_agent_request":
        return this.handleArchiveAgentRequest(msg);
      case "close_items_request":
        return this.handleCloseItemsRequest(msg);
      case "update_agent_request":
        return this.handleUpdateAgentRequest(
          msg.agentId,
          msg.name,
          msg.labels,
          msg.requestId,
          msg.expectedWorkspaceId,
        );
      case "project.rename.request":
        return this.handleProjectRenameRequest(msg.projectId, msg.customName, msg.requestId);
      case "project.icon.set.request":
        return this.handleProjectIconSetRequest(msg);
      case "send_agent_message_request":
        return this.handleSendAgentMessageRequest(msg);
      case "wait_for_finish_request":
        return this.handleWaitForFinish(msg.agentId, msg.requestId, msg.timeoutMs);
      case "create_agent_request":
        return this.handleCreateAgentRequest(msg);
      case "resume_agent_request":
        return this.handleResumeAgentRequest(msg);
      case "import_agent_request":
        return this.handleImportAgentRequest(msg);
      case "refresh_agent_request":
        return this.handleRefreshAgentRequest(msg);
      case "cancel_agent_request":
        return this.handleCancelAgentRequest(msg.agentId, msg.requestId);
      case "agent_permission_response":
        return this.handleAgentPermissionResponse(msg.agentId, msg.requestId, msg.response);
      case "clear_agent_attention":
        return this.handleClearAgentAttention(msg.agentId, msg.requestId, msg.teamConclusion);
      default:
        return undefined;
    }
  }

  private dispatchAgentConfigMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "set_agent_mode_request":
        return this.agentConfigSession.handleSetAgentModeRequest(msg);
      case "set_agent_model_request":
        return this.agentConfigSession.handleSetAgentModelRequest(msg);
      case "set_agent_feature_request":
        return this.agentConfigSession.handleSetAgentFeatureRequest(msg);
      case "set_agent_thinking_request":
        return this.agentConfigSession.handleSetAgentThinkingRequest(msg);
      case "agent.config.apply.request":
        return this.handleAgentConfigApplyRequest(msg);
      case "agent.provider.switch.request":
        return this.handleAgentProviderSwitchRequest(msg, source);
      case "get_daemon_config_request":
        this.emit({
          type: "get_daemon_config_response",
          payload: {
            requestId: msg.requestId,
            config: toWireDaemonConfig(this.daemonConfigStore.get()),
          },
        });
        return undefined;
      case "daemon.get_status.request":
        return this.daemonSession.handleGetStatusRequest(msg);
      case "daemon.get_pairing_offer.request":
        return this.daemonSession.handleGetPairingOfferRequest(msg);
      case "daemon.config.reload.request":
        return this.daemonSession.handleConfigReloadRequest(msg);
      case "hub.management.daemon.connect.request":
      case "hub.management.daemon.get_status.request":
      case "hub.management.daemon.disconnect.request":
      case "hub.management.daemon.permissions.update.request":
        return this.daemonSession.handleHubRelationshipRequest(msg);
      case "diagnostics.request":
        return this.daemonSession.handleDiagnosticsRequest(msg);
      case "daemon.update.request":
        return this.daemonSession.handleUpdateRequest(msg);
      case "set_daemon_config_request":
        return this.daemonConfigStore.patch(msg.config).then((config) => {
          return this.emit({
            type: "set_daemon_config_response",
            payload: {
              requestId: msg.requestId,
              config: toWireDaemonConfig(config),
            },
          });
        });
      case "read_project_config_request":
        return this.projectConfigSession.handleReadProjectConfigRequest(msg);
      case "write_project_config_request":
        return this.projectConfigSession.handleWriteProjectConfigRequest(msg);
      default:
        return undefined;
    }
  }

  // eslint-disable-next-line complexity
  private dispatchCheckoutMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "diff.subscribe.request":
        return this.diffSession.subscribe(msg, this.delivery, (reply) => this.emit(reply));
      case "diff.unsubscribe.request":
        return this.delivery.release(msg.subscriptionId);
      case "checkout_status_request":
        return this.checkoutSession.handleStatusRequest(msg);
      case "checkout.commits.list.request":
        return this.checkoutSession.handleCommitsListRequest(msg);
      case "checkout.worktrees.list.request":
        return this.checkoutSession.handleWorktreesListRequest(msg);
      case "checkout.commits.file_diff.request":
        return this.checkoutSession.handleCommitFileDiffRequest(msg, this.delivery.requestSignal);
      case "validate_branch_request":
        return this.checkoutSession.handleValidateBranchRequest(msg);
      case "branch_suggestions_request":
        return this.checkoutSession.handleBranchSuggestionsRequest(msg);
      case "directory_suggestions_request":
        return this.handleDirectorySuggestionsRequest(msg);
      case "checkout.diff.get.request":
        return this.checkoutSession.handleReadDiffRequest(msg);
      case "subscribe_checkout_diff_request":
        return this.checkoutSession.handleSubscribeDiffRequest(msg, this.delivery);
      case "unsubscribe_checkout_diff_request":
        return this.checkoutSession.handleUnsubscribeDiffRequest(msg, this.delivery);
      case "checkout.git.working_tree.get.request":
      case "checkout.git.stage.apply.request":
      case "checkout.git.unstage.apply.request":
      case "checkout.git.discard.apply.request":
      case "checkout.git.commit.create.request":
      case "checkout.git.commit.generate_message.request":
      case "checkout.git.stash.list.request":
      case "checkout.git.stash.create.request":
      case "checkout.git.stash.show.request":
      case "checkout.git.stash.apply.request":
      case "checkout.git.stash.drop.request":
        return this.checkoutSession.handleGitWorkbench(msg);
      case "checkout.git.repos.discover.request":
      case "checkout.git.refs.list.request":
      case "checkout.git.log.query.request":
      case "checkout.git.commit.get_detail.request":
      case "checkout.git.branch.mutate.request":
      case "checkout.git.rebase.build_plan.request":
      case "checkout.git.rebase.execute.request":
      case "checkout.git.rebase.act.request":
      case "checkout.git.blame.get.request":
      case "checkout.git.tag.mutate.request":
      case "checkout.git.push.prepare.request":
      case "checkout.git.push.force.request":
      case "checkout.git.conflict.inspect.request":
      case "checkout.git.conflict.resolve.request":
        return this.checkoutSession.handleGitWorkbenchP1(msg);
      case "checkout_switch_branch_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutSwitchBranchRequest(msg),
        );
      case "checkout.rename_branch.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutRenameBranchRequest(msg),
        );
      case "checkout_commit_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutCommitRequest(msg),
        );
      case "checkout_merge_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutMergeRequest(msg),
        );
      case "checkout_merge_from_base_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutMergeFromBaseRequest(msg),
        );
      case "checkout_pull_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutPullRequest(msg),
        );
      case "checkout_push_request":
        return this.checkoutSession.handleCheckoutPushRequest(msg);
      case "checkout.refresh.request":
        return this.checkoutSession.handleRefreshRequest(msg);
      case "checkout.discard_changes.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleCheckoutDiscardChangesRequest(msg),
        );
      case "checkout_pr_create_request":
        return this.checkoutSession.handleCheckoutPrCreateRequest(msg);
      case "checkout_pr_merge_request":
        return this.checkoutSession.handleCheckoutPrMergeRequest(msg);
      case "checkout.forge.set_auto_merge.request":
      case "checkout.github.set_auto_merge.request":
        return this.checkoutSession.handleCheckoutForgeSetAutoMergeRequest(msg);
      case "checkout.forge.get_review_guide.request":
      case "checkout.forge.get_review_viewed.request":
      case "checkout.forge.set_review_viewed.request":
      case "checkout.forge.publish_review_comment.request":
        return this.checkoutSession.handleReviewRequest(msg);
      case "checkout.forge.get_check_details.request":
      case "checkout.github.get_check_details.request":
        return this.checkoutSession.handleCheckoutForgeGetCheckDetailsRequest(msg);
      case "checkout_pr_status_request":
        return this.checkoutSession.handleCheckoutPrStatusRequest(msg);
      case "pull_request_timeline_request":
        return this.checkoutSession.handlePullRequestTimelineRequest(msg);
      case "forge.search.request":
      case "github_search_request":
        return this.checkoutSession.handleForgeSearchRequest(msg);
      case "stash_save_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleStashSaveRequest(msg),
        );
      case "stash_pop_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.checkoutSession.handleStashPopRequest(msg),
        );
      case "stash_list_request":
        return this.checkoutSession.handleStashListRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceAndProjectMessage(
    msg: SessionInboundMessage,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_workspaces_request":
        return this.handleFetchWorkspacesRequest(msg);
      case "project.list.request":
        return this.handleProjectListRequest(msg);
      case "project.suggestions.request":
        return this.handleProjectSuggestionsRequest(msg);
      case "paseo_worktree_list_request":
        return this.handlePaseoWorktreeListRequest(msg);
      case "paseo_worktree_archive_request":
        return this.handlePaseoWorktreeArchiveRequest(msg);
      case "create_paseo_worktree_request":
        return this.handleCreatePaseoWorktreeRequest(msg);
      // COMPAT(desktopEditorBridge): added in v0.1.88, remove after 2026-12-03 once old clients no longer call daemon editor RPCs.
      case "list_available_editors_request":
        return this.handleLegacyListAvailableEditorsRequest(msg);
      case "open_in_editor_request":
        return this.handleLegacyOpenInEditorRequest(msg);
      case "open_project_request":
        return this.handleOpenProjectRequest(msg);
      case "project.add.request":
        return this.handleProjectAddRequest(msg);
      case "project.create_directory.request":
        return this.handleProjectCreateDirectoryRequest(msg);
      case "workspace.github.search_repositories.request":
        return this.handleWorkspaceGithubSearchRepositoriesRequest(msg);
      case "project.github.clone.request":
        return this.handleProjectGithubCloneRequest(msg);
      case "archive_workspace_request":
        return this.handleArchiveWorkspaceRequest(msg);
      case "project.remove.request":
        return this.handleProjectRemoveRequest(msg);
      case "workspace.title.set.request":
        return this.handleWorkspaceTitleSetRequest(msg.workspaceId, msg.title, msg.requestId);
      case "workspace.topic.update.request":
        return this.handleWorkspaceTopicUpdateRequest(msg);
      case "workspace.pin.set.request":
        return this.handleWorkspacePinSetRequest(msg.workspaceId, msg.pinned, msg.requestId);
      case "workspace.base_branch.set.request":
        return this.handleWorkspaceBaseBranchSetRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceSetupMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "workspace_setup_status_request") {
      return this.handleWorkspaceSetupStatusRequest(msg);
    }
    if (msg.type === "workspace.setup.run.request") {
      return this.handleWorkspaceSetupRunRequest(msg);
    }
    return undefined;
  }

  private dispatchWorkspaceLabelMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "workspace.label.list.request":
        return this.handleWorkspaceLabelList(msg);
      case "workspace.label.assignment.set.request":
        return this.handleWorkspaceLabelAssignment(msg);
      case "workspace.label.update.request":
        return this.handleWorkspaceLabelUpdate(msg);
      case "workspace.label.delete.request":
        return this.handleWorkspaceLabelDelete(msg);
      case "workspace.label.delete.inspect.request":
        return this.handleWorkspaceLabelDeleteInspection(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceFileMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "file_explorer_request":
        return this.workspaceFilesSession.handleFileExplorerRequest(msg, source, this.hostSourceId);
      case "fs.file.subscribe.request":
        return this.workspaceFilesSession.handleFileSubscribeRequest(msg, this.delivery);
      case "fs.file.unsubscribe.request":
        return this.workspaceFilesSession.handleFileUnsubscribeRequest(msg, this.delivery);
      case "fs.file.write.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.workspaceFilesSession.handleFileWriteRequest(msg),
        );
      case "fs.entry.create.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.workspaceFilesSession.handleFileEntryCreateRequest(msg),
        );
      case "fs.entry.rename.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.workspaceFilesSession.handleFileEntryRenameRequest(msg),
        );
      case "fs.entry.duplicate.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.workspaceFilesSession.handleFileEntryDuplicateRequest(msg),
        );
      case "fs.entry.delete.request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, () =>
          this.workspaceFilesSession.handleFileEntryDeleteRequest(msg),
        );
      case "project_icon_request":
        return this.workspaceFilesSession.handleProjectIconRequest(msg);
      case "project.icon.get.request":
        return this.handleProjectIconGetRequest(msg.projectId, msg.requestId);
      case "file_download_token_request":
        return this.workspaceFilesSession.handleFileDownloadTokenRequest(msg);
      case "file.upload.request":
        this.workspaceFilesSession.handleFileUploadRequest(
          msg,
          this.delivery,
          this.hostSourceId,
          this.captureWorkspaceWrite(source),
        );
        return undefined;
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceStateMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "workspace.recovery.inspect.request":
        return this.handleWorkspaceRecoveryInspectRequest(msg);
      case "workspace.recovery.restore.request":
        return this.handleWorkspaceRecoveryRestoreRequest(msg);
      case "workspace.archive.undo.request":
        return this.handleWorkspaceArchiveUndoRequest(msg);
      case "workspace.clear_attention.request":
        return this.handleWorkspaceClearAttentionRequest(msg);
      case "workspace.mark_unread.request":
        return this.handleWorkspaceMarkUnreadRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchProviderMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "list_provider_models_request":
        return this.providerCatalogSession.handleListProviderModelsRequest(msg);
      case "list_provider_modes_request":
        return this.providerCatalogSession.handleListProviderModesRequest(msg);
      case "list_provider_features_request":
        return this.providerCatalogSession.handleListProviderFeaturesRequest(msg);
      case "provider.controls.list.request":
        return this.providerCatalogSession.handleProviderControlsListRequest(msg);
      case "list_available_providers_request":
        return this.providerCatalogSession.handleListAvailableProvidersRequest(msg);
      case "get_providers_snapshot_request":
        return this.providerCatalogSession.handleGetProvidersSnapshotRequest(msg);
      case "refresh_providers_snapshot_request":
        return this.handleProviderSnapshotRefresh(msg);
      case "provider_diagnostic_request":
        return this.providerCatalogSession.handleProviderDiagnosticRequest(msg);
      case "provider.installation.inspect.request":
        return this.providerCatalogSession.handleInspectProviderInstallationRequest(msg);
      case "provider.installation.check_updates.request":
        return this.providerCatalogSession.handleCheckProviderUpdatesRequest(msg);
      case "provider.installation.update.request":
      case "provider.installation.approved_update.request":
        return this.providerCatalogSession.handleUpdateProviderRequest(msg);
      case "provider.catalog_pin.update.request":
        return this.handleProviderCatalogPinUpdate(msg);
      case "provider.custom_cli.locate.request":
        return this.handleCustomProviderCliRequest("locate", msg);
      case "provider.custom_cli.test.request":
        return this.handleCustomProviderCliRequest("test", msg);
      case "provider.custom_cli.save.request":
        return this.handleCustomProviderCliRequest("save", msg);
      case "provider.usage.list.request":
        return this.usageSession.handleLegacyList(msg);
      case "usage.list_reports.request":
        return this.usageSession.handleListReports(msg);
      default:
        return this.dispatchProviderFailoverMessage(msg);
    }
  }

  private dispatchProviderFailoverMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "provider.failover.get_status.request":
        return this.handleProviderFailoverGetStatus(msg);
      case "provider.failover.reset_circuit.request":
        return this.handleProviderFailoverResetCircuit(msg);
      case "provider.failover.set_manual_override.request":
        return this.handleProviderFailoverSetManualOverride(msg);
      default:
        return undefined;
    }
  }

  private async handleProviderFailoverGetStatus(
    msg: Extract<SessionInboundMessage, { type: "provider.failover.get_status.request" }>,
  ): Promise<void> {
    if (!this.providerFailover) {
      this.emit({
        type: "provider.failover.get_status.response",
        payload: {
          requestId: msg.requestId,
          status: null,
          error: "Provider failover is not available on this host.",
        },
      });
      return;
    }
    try {
      this.emit({
        type: "provider.failover.get_status.response",
        payload: {
          requestId: msg.requestId,
          status: this.providerFailover.getStatus(),
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "provider.failover.get_status.response",
        payload: {
          requestId: msg.requestId,
          status: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleProviderFailoverResetCircuit(
    msg: Extract<SessionInboundMessage, { type: "provider.failover.reset_circuit.request" }>,
  ): Promise<void> {
    if (!this.providerFailover) {
      this.emit({
        type: "provider.failover.reset_circuit.response",
        payload: {
          requestId: msg.requestId,
          resetKeys: [],
          status: null,
          error: "Provider failover is not available on this host.",
        },
      });
      return;
    }
    try {
      const result = await this.providerFailover.resetCircuit({
        scope: msg.scope,
        key: msg.key,
        provider: msg.provider,
        ruleId: msg.ruleId,
        clearManualOverride: msg.clearManualOverride,
      });
      this.emit({
        type: "provider.failover.reset_circuit.response",
        payload: {
          requestId: msg.requestId,
          resetKeys: result.resetKeys,
          status: result.status,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "provider.failover.reset_circuit.response",
        payload: {
          requestId: msg.requestId,
          resetKeys: [],
          status: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleProviderFailoverSetManualOverride(
    msg: Extract<SessionInboundMessage, { type: "provider.failover.set_manual_override.request" }>,
  ): Promise<void> {
    if (!this.providerFailover) {
      this.emit({
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: msg.requestId,
          manualOverride: null,
          status: null,
          error: "Provider failover is not available on this host.",
        },
      });
      return;
    }
    try {
      const result = await this.providerFailover.setManualOverride({
        enabled: msg.enabled,
        scope: msg.scope,
        target: msg.target,
      });
      this.emit({
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: msg.requestId,
          manualOverride: result.manualOverride,
          status: result.status,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: msg.requestId,
          manualOverride: null,
          status: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleProviderSnapshotRefresh(
    msg: Extract<SessionInboundMessage, { type: "refresh_providers_snapshot_request" }>,
  ): Promise<void> {
    const provider = msg.providers?.length === 1 ? msg.providers[0] : undefined;
    if (
      provider &&
      this.allowsPermission("daemon.manage") &&
      this.requiresExplicitProviderDiscovery(provider)
    ) {
      const signal = this.delivery.requestSignal;
      await this.providerSnapshotManager.discoverDeferredProvider(
        provider,
        msg.cwd ? expandTilde(msg.cwd) : undefined,
        {
          kind: "refresh",
          prepare: async (cwd) => {
            const result = await prepareCustomProviderCliDiscovery(
              { mode: "edit", providerId: provider },
              { ...this.customProviderCliDependencies(), signal },
              cwd,
            );
            return !signal.aborted && result.status === "ok" ? result.run : undefined;
          },
        },
      );
      this.emit({
        type: "refresh_providers_snapshot_response",
        payload: { acknowledged: true, requestId: msg.requestId },
      });
      return;
    }
    await this.providerCatalogSession.handleRefreshProvidersSnapshotRequest(msg);
  }

  private requiresExplicitProviderDiscovery(provider: string): boolean {
    return (
      this.providerSnapshotManager.hasProvider(provider) &&
      this.providerSnapshotManager.isProviderDiscoveryDeferred(provider)
    );
  }

  private customProviderCliDependencies() {
    return {
      configStore: this.daemonConfigStore,
      isRegisteredProvider: (id: string) => this.providerSnapshotManager.hasProvider(id),
      isPluginProvider: (id: string) => this.providerSnapshotManager.isPluginProvider(id),
    };
  }

  private async handleCustomProviderCliRequest(
    operation: "locate" | "test" | "save",
    msg: Extract<
      SessionInboundMessage,
      { type: `provider.custom_cli.${typeof operation}.request` }
    >,
  ): Promise<void> {
    const signal = this.delivery.requestSignal;
    if (signal.aborted) return;
    let result: Awaited<ReturnType<typeof runCustomProviderCliOperation>>;
    try {
      result = await runCustomProviderCliOperation(operation, msg.draft, {
        ...this.customProviderCliDependencies(),
        signal,
      });
    } catch {
      result = { status: "failed" };
    }
    if (signal.aborted) return;
    this.emit({
      type: `provider.custom_cli.${operation}.response`,
      payload: { requestId: msg.requestId, result },
    });
  }

  private async handleProviderCatalogPinUpdate(
    msg: Extract<SessionInboundMessage, { type: "provider.catalog_pin.update.request" }>,
  ): Promise<void> {
    const { provider, requestId, expectedVersion, version } = msg;
    let status: "updated" | "conflict" | "unsupported" | "failed";
    try {
      status = await this.daemonConfigStore.patchProviderCatalogPin(provider, (command) =>
        this.providerSnapshotManager.isPluginProvider(provider)
          ? { status: "unsupported" }
          : resolveFixedLauncherUpdate({ provider, command, expectedVersion, version }),
      );
    } catch {
      status = "failed";
    }
    this.emit({
      type: "provider.catalog_pin.update.response",
      payload: { provider, requestId, status },
    });
  }

  private dispatchTerminalMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "start_workspace_script_request":
        return this.handleStartWorkspaceScriptRequest(msg);
      case "workspace.script.list.request":
        return this.handleWorkspaceScriptListRequest(msg);
      case "workspace.script.start.request":
        return this.handleWorkspaceScriptStartRequest(msg);
      case "workspace.script.stop.request":
        return this.handleWorkspaceScriptStopRequest(msg);
      case "create_terminal_request":
        return runRewindDirectoryWriter(this.agentManager, msg.cwd, async () => {
          await this.terminalController.dispatch(msg, this.delivery);
        });
      case "terminal_input": {
        const terminal = this.terminalManager?.getTerminal(msg.terminalId);
        if (!terminal) return this.terminalController.dispatch(msg, this.delivery);
        return runRewindDirectoryWriter(this.agentManager, terminal.cwd, async () => {
          await this.terminalController.dispatch(msg, this.delivery);
        });
      }
      default:
        return this.terminalController.dispatch(msg, this.delivery);
    }
  }

  private dispatchScheduleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "schedule/create":
        return this.scheduleSession.handleScheduleCreateRequest(msg);
      case "schedule/list":
        return this.scheduleSession.handleScheduleListRequest(msg);
      case "schedule/inspect":
        return this.scheduleSession.handleScheduleInspectRequest(msg);
      case "schedule/logs":
        return this.scheduleSession.handleScheduleLogsRequest(msg);
      case "schedule/pause":
        return this.scheduleSession.handleSchedulePauseRequest(msg);
      case "schedule/resume":
        return this.scheduleSession.handleScheduleResumeRequest(msg);
      case "schedule/delete":
        return this.scheduleSession.handleScheduleDeleteRequest(msg);
      case "schedule/run-once":
        return this.scheduleSession.handleScheduleRunOnceRequest(msg);
      case "schedule/update":
        return this.scheduleSession.handleScheduleUpdateRequest(msg);
      case "schedule.workbench.list_plans.request":
      case "schedule.workbench.list_runs.request":
      case "schedule.workbench.get_run_result.request":
      case "schedule.workbench.start_run.request":
      case "schedule.workbench.cancel_run.request":
      case "schedule.workbench.mark_run_read.request":
      case "schedule.workbench.update_plan.request":
        return this.scheduleSession.handleScheduleWorkbenchRequest(msg);
      default:
        return undefined;
    }
  }

  private async dispatchMiscMessage(msg: SessionInboundMessage): Promise<void> {
    switch (msg.type) {
      case "list_commands_request":
        await this.handleListCommandsRequest(msg);
        return;
      case "register_push_token":
        this.handleRegisterPushToken(msg.token);
        return;
      case "push.unregister.request":
        this.pushNotifications.revoke(msg.token);
        if (this.currentClientMetadata().pushToken?.trim() === msg.token.trim()) {
          this.currentClientMetadata().pushToken = null;
        }
        this.emit({
          type: "push.unregister.response",
          payload: { requestId: msg.requestId },
        });
        return;
    }
  }

  public resetPeakInflight(): void {
    this.peakInflightRequests = this.inflightRequests;
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public async handleBinaryFrame(binaryFrame: BinaryFrame, source: object): Promise<void> {
    if (binaryFrame.kind === "host_route") {
      this.connectedHostSession?.binary(binaryFrame.frame, source);
      return;
    }
    if (binaryFrame.kind === "plugin") {
      const frame = binaryFrame.frame;
      // The binary form of plugin.rpc.invoke.request; it authorizes and replies like the JSON form.
      if (frame.opcode !== PluginFrameOpcode.Input) return;
      await this.handleMessage(
        {
          type: "plugin.rpc.invoke.request",
          requestId: frame.requestId,
          pluginId: frame.pluginId,
          method: frame.method,
          input: frame.payload,
        },
        source,
      );
      return;
    }
    if (!this.authorization.allowsPermission("workspace.write")) {
      return;
    }
    if (binaryFrame.kind === "file_transfer") {
      await this.workspaceFilesSession.handleFileTransferFrame(binaryFrame.frame, source);
      return;
    }
    if (binaryFrame.kind === "terminal") {
      this.terminalController.handleBinaryFrame(binaryFrame.frame, source);
    }
  }

  private async handleRestartServerRequest(
    requestId: string,
    reason: string | undefined,
    options: { keepTerminals: boolean; resumeAgents: boolean },
  ): Promise<void> {
    const lifecycleReason = normalizeClientRestartRpcReason(reason);
    const intent: SessionLifecycleIntent = {
      type: "restart",
      clientId: this.clientId,
      requestId,
      reason: lifecycleReason,
      keepTerminals: options.keepTerminals,
      resumeAgents: options.resumeAgents,
    };

    try {
      await this.prepareLifecycleIntent?.(intent);
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error(
        { err: error, intent },
        "Failed to prepare restart lifecycle intent",
      );
      this.emit({
        type: "rpc_error",
        payload: {
          requestId,
          requestType: "restart_server_request",
          error: message,
          code: "lifecycle_prepare_failed",
        },
      });
      return;
    }

    const payload: { status: string } & Record<string, unknown> = {
      status: "restart_requested",
      clientId: this.clientId,
    };
    if (reason && reason.trim().length > 0) {
      payload.reason = reason;
    }
    payload.requestId = requestId;

    this.sessionLogger.warn(
      {
        reason: lifecycleReason,
        keepTerminals: options.keepTerminals,
        resumeAgents: options.resumeAgents,
      },
      "Restart requested via websocket",
    );
    this.emit({
      type: "status",
      payload,
    });
    this.emitLifecycleIntent(intent);
  }

  private async handleShutdownServerRequest(
    requestId: string,
    options: { keepTerminals: boolean; resumeAgents: boolean },
  ): Promise<void> {
    const reason = CLIENT_SHUTDOWN_RPC_REASON;
    const intent: SessionLifecycleIntent = {
      type: "shutdown",
      clientId: this.clientId,
      requestId,
      reason,
      keepTerminals: options.keepTerminals,
      resumeAgents: options.resumeAgents,
    };

    try {
      await this.prepareLifecycleIntent?.(intent);
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error(
        { err: error, intent },
        "Failed to prepare shutdown lifecycle intent",
      );
      this.emit({
        type: "rpc_error",
        payload: {
          requestId,
          requestType: "shutdown_server_request",
          error: message,
          code: "lifecycle_prepare_failed",
        },
      });
      return;
    }

    this.sessionLogger.warn(
      { reason, keepTerminals: options.keepTerminals, resumeAgents: options.resumeAgents },
      "Shutdown requested via websocket",
    );
    this.emit({
      type: "status",
      payload: {
        status: "shutdown_requested",
        clientId: this.clientId,
        requestId,
      },
    });
    this.emitLifecycleIntent(intent);
  }

  private emitLifecycleIntent(intent: SessionLifecycleIntent): void {
    if (!this.onLifecycleIntent) {
      return;
    }
    try {
      this.onLifecycleIntent(intent);
    } catch (error) {
      this.sessionLogger.error({ err: error, intent }, "Lifecycle intent handler failed");
    }
  }

  private async handleDeleteAgentRequest(
    agentId: string,
    requestId: string,
    onlyIfEmptySideChat?: true,
  ): Promise<void> {
    this.sessionLogger.info({ agentId }, `Deleting agent ${agentId} from registry`);

    const knownAgent =
      this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));

    try {
      await this.agentStorage.remove(agentId, {
        onlyIfEmptySideChat:
          onlyIfEmptySideChat || isSideChatAgentLabels(knownAgent?.labels)
            ? () =>
                !!this.agentManager.getAgent(agentId)?.lastUserMessageAt ||
                this.agentManager.hasInFlightRun(agentId)
            : undefined,
        prepare: async () => {
          try {
            await closeAgentCommand({ agentManager: this.agentManager }, agentId);
          } catch (error) {
            this.sessionLogger.warn({ err: error, agentId }, "Failed to close agent during delete");
          }
          // Drain queued persistence before the registry removes the durable snapshot.
          await this.agentManager.flush();
        },
      });
    } catch (error) {
      if (error instanceof SideChatDeleteRefusedError)
        throw new SessionRequestError("side_chat_not_empty", error.message);
      this.sessionLogger.error({ err: error, agentId }, "Failed to remove stored agent");
      throw new SessionRequestError("agent_delete_failed", "Could not delete the stored agent.");
    }

    try {
      await this.agentManager.deleteAgentState(agentId);
    } catch (error) {
      this.sessionLogger.error({ err: error, agentId }, "Failed to remove deleted agent history");
    }
    // Directory removal is daemon-wide; agent_deleted below stays a source-scoped RPC reply.
    if (knownAgent) this.agentManager.notifyAgentRemoved(knownAgent);

    this.emit({
      type: "agent_deleted",
      payload: {
        agentId,
        requestId,
      },
    });
  }

  private async handleArchiveAgentRequest({
    agentId,
    requestId,
    expectedWorkspaceId,
    explicitSideChatArchive,
    onlyIfIdle,
  }: Extract<SessionInboundMessage, { type: "archive_agent_request" }>): Promise<void> {
    this.sessionLogger.info({ agentId }, `Archiving agent ${agentId}`);

    let archivedAt: string;
    if (onlyIfIdle) {
      if (!expectedWorkspaceId) {
        throw new SessionRequestError("invalid_request", "Idle archive requires a workspace ID.");
      }
      const result = await this.agentManager
        .archiveIdleTaskAgentInWorkspace(agentId, expectedWorkspaceId)
        .catch((error) => {
          if (error instanceof AgentIdleArchiveError) {
            throw new SessionRequestError("agent_not_idle", error.message);
          }
          throw error;
        });
      archivedAt = result.archivedAt;
      await this.publishCloseArchive(result.record);
    } else {
      ({ archivedAt } = await this.archiveAgentForClose(
        agentId,
        expectedWorkspaceId,
        explicitSideChatArchive,
      ).catch((error) => {
        if (error instanceof TopicMainArchiveError) {
          throw new SessionRequestError("TOPIC_MAIN_ARCHIVE_PROTECTED", error.message);
        }
        throw error;
      }));
    }

    this.emit({
      type: "agent_archived",
      payload: {
        agentId,
        archivedAt,
        requestId,
      },
    });
  }

  private async archiveAgentForClose(
    agentId: string,
    expectedWorkspaceId?: string,
    explicitSideChatArchive?: true,
  ): Promise<{ agentId: string; archivedAt: string }> {
    // COMPAT(agentSideChat): older apps used the same archive RPC to close a root tab.
    if (!explicitSideChatArchive) {
      const agent = this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
      if (isSideChatAgentLabels(agent?.labels)) {
        throw new SessionRequestError("invalid_request", "Side chats require an explicit archive.");
      }
    }
    const { archivedAt, record: archivedRecord } = await archiveAgentCommand(
      {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      },
      agentId,
      expectedWorkspaceId,
    );

    await this.publishCloseArchive(archivedRecord);
    return { agentId, archivedAt };
  }

  private async publishCloseArchive(archivedRecord: StoredAgentRecord | null): Promise<void> {
    if (archivedRecord && this.agentUpdates.hasSubscription()) {
      const payload = await this.agentUpdates.emitStoredRecord(archivedRecord);
      if (payload.workspaceId) {
        await this.emitWorkspaceUpdateForWorkspaceId(payload.workspaceId);
      }
    }
  }

  private async requireResidentOperationWorkspace(agentId: string) {
    if (readDirectParentRoute(this.getHostSourceId())) {
      throw new Error(
        "A direct-parent route cannot manage resident agents, reset sessions, or switch providers with blank context.",
      );
    }
    const stored = await this.agentStorage.get(agentId);
    const agent = this.agentManager.getAgent(agentId) ?? stored;
    if (!agent?.workspaceId || agent.internal || stored?.archivedAt) {
      throw new Error("Agent is unavailable in an active workspace.");
    }
    return this.requireMoveSourceWorkspace(agent.workspaceId);
  }

  private async handleSetAgentResidentRequest({
    agentId,
    resident,
    requestId,
    type: _type,
    ...options
  }: Extract<SessionInboundMessage, { type: "agent.resident.set.request" }>) {
    let error: string | null = null;
    try {
      await this.requireResidentOperationWorkspace(agentId);
      await this.agentManager.setAgentResident(agentId, resident, options);
    } catch (failure) {
      error = getErrorMessageOr(failure, "Failed to change agent residency");
    }
    this.emit({
      type: "agent.resident.set.response",
      payload: { agentId, requestId, accepted: error === null, error },
    });
  }

  private async handleCreateResidentAgentRequest({
    parentAgentId,
    requestId,
    type: _type,
    ...options
  }: Extract<SessionInboundMessage, { type: "agent.resident.create.request" }>) {
    try {
      const workspace = await this.requireResidentOperationWorkspace(parentAgentId);
      const release = this.reserveWorkspaceMove(workspace.workspaceId);
      try {
        const result = await this.agentManager.createSilentResidentSubagent({
          ...options,
          parentAgentId,
          expectedWorkspaceId: workspace.workspaceId,
        });
        this.emit({
          type: "agent.resident.create.response",
          payload: { requestId, accepted: true, ...result, error: null },
        });
      } finally {
        release();
      }
    } catch (failure) {
      this.emit({
        type: "agent.resident.create.response",
        payload: {
          requestId,
          accepted: false,
          agentId: null,
          created: false,
          error: getErrorMessageOr(failure, "Failed to create resident agent"),
        },
      });
    }
  }

  private async handleResetAgentSessionRequest({
    agentId,
    requestId,
    interrupt,
    clearVisibleTimeline,
  }: Extract<SessionInboundMessage, { type: "agent.session.reset.request" }>) {
    let error: string | null = null;
    try {
      const workspace = await this.requireResidentOperationWorkspace(agentId);
      await this.agentManager.resetAgentSession(agentId, {
        interrupt,
        clearVisibleTimeline,
        expectedWorkspaceId: workspace.workspaceId,
      });
    } catch (failure) {
      error = getErrorMessageOr(failure, "Failed to reset agent session");
    }
    this.emit({
      type: "agent.session.reset.response",
      payload: { agentId, requestId, accepted: error === null, error },
    });
  }

  private async handleSetAgentMainRequest(
    request: Extract<SessionInboundMessage, { type: "agent.set_main.request" }>,
  ): Promise<void> {
    const { agentId, requestId, enabled } = request;
    let workspaceId: string | null = null;
    let failure: string | null = null;
    let archivedSource: boolean | undefined;
    try {
      if (enabled) {
        const current =
          this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
        if (isSideChatAgentLabels(current?.labels)) {
          throw new Error("Side chats cannot become Main Control.");
        }
      }
      const result = await this.agentManager.setAgentMainControl(agentId, enabled, {
        handoffFromAgentId: request.handoffFromAgentId,
        archiveSource: request.archiveSource,
        assertNoRemoteChildren: (ids) =>
          this.assertRemoteDepthCanChange(ids, "hand off Main Control", false),
        checkReservation: (destination, id) => this.checkRemoteChildReservation(destination, id),
      });
      workspaceId = result.record.workspaceId ?? null;
      archivedSource = result.archivedSource;
      if (workspaceId) {
        await this.emitWorkspaceUpdateForWorkspaceId(workspaceId).catch((error) =>
          this.sessionLogger.warn(
            { err: error, agentId },
            "Failed to publish Main Control workspace update",
          ),
        );
      }
    } catch (error) {
      failure = getErrorMessageOr(error, "Failed to change Main Control");
      this.sessionLogger.warn({ err: error, agentId, requestId }, "Failed to change Main Control");
    }
    this.emit({
      type: "agent.set_main.response",
      payload: {
        requestId,
        agentId,
        enabled,
        workspaceId,
        ...(archivedSource !== undefined ? { archivedSource } : {}),
        accepted: failure === null,
        error: failure,
      },
    });
  }

  private async handleAgentInboxFlush({
    agentId,
    requestId,
  }: Extract<SessionInboundMessage, { type: "agent.inbox.flush.request" }>): Promise<void> {
    // COMPAT(subagentInbox): added in v0.17.4, remove after 2027-06-04.
    // Older clients can still flush a valid Main Control. Reports use the recipient queue.
    let error: string | null = null;
    try {
      if (readDirectParentRoute(this.getHostSourceId()))
        throw new Error("A direct-parent route cannot flush a subagent inbox.");
      const stored = await this.agentStorage.get(agentId);
      const live = this.agentManager.getAgent(agentId);
      if (
        stored?.archivedAt ||
        stored?.internal ||
        live?.internal ||
        (!stored && !live) ||
        !isMainControlAgentLabels(live?.labels ?? stored?.labels)
      ) {
        throw new Error("Main Control inbox is unavailable.");
      }
    } catch (failure) {
      error = getErrorMessageOr(failure, "Failed to flush Main Control inbox");
    }
    this.emit({
      type: "agent.inbox.flush.response",
      payload: { agentId, requestId, success: error === null, error },
    });
  }

  private async handleSetAgentParentRequest(
    request: Extract<SessionInboundMessage, { type: "agent.set_parent.request" }>,
  ): Promise<void> {
    const { agentId, parentAgentId, requestId } = request;
    let failure: string | null = null;
    try {
      const subscriptions = this.finishSubscriptions;
      const result = await this.agentManager.setAgentParent(
        agentId,
        parentAgentId,
        this.serverId,
        subscriptions
          ? () =>
              subscriptions.register(
                {
                  childAgentId: agentId,
                  callerAgentId: parentAgentId,
                  requireParentOwnership: true,
                  automaticParent: true,
                },
                true,
              )
          : undefined,
        (localParentIds) => this.assertRemoteDepthCanChange(localParentIds),
        (destination, id) => this.checkRemoteChildReservation(destination, id),
      );
      try {
        if (!result.live) await this.agentUpdates.emitStoredRecord(result.record);
        const affected = new Set<string>();
        if (result.record.workspaceId) affected.add(result.record.workspaceId);
        if (result.previousParentAgentId) {
          const workspaceId = await this.resolveDelegationRootWorkspaceId(
            result.previousParentAgentId,
          );
          if (workspaceId) affected.add(workspaceId);
        }
        const rootWorkspaceId = await this.resolveDelegationRootWorkspaceId(parentAgentId);
        if (rootWorkspaceId) affected.add(rootWorkspaceId);
        await this.emitWorkspaceUpdatesForWorkspaceIds(affected);
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, agentId },
          "Failed to publish committed parent change",
        );
      }
    } catch (error) {
      failure = getErrorMessageOr(error, "Failed to change agent parent");
      this.sessionLogger.warn(
        { err: error, agentId, parentAgentId, requestId },
        "Failed to change agent parent",
      );
    }
    this.emit({
      type: "agent.set_parent.response",
      payload: {
        requestId,
        agentId,
        parentAgentId: failure === null ? parentAgentId : null,
        accepted: failure === null,
        error: failure,
      },
    });
  }

  private async checkRemoteChildReservation(destination: string, id: string): Promise<boolean> {
    if (!this.connectedHosts) return false;
    try {
      return await createToolHosts(this.connectedHosts).use(
        destination,
        async (client) => {
          const result = await client.fetchAgentHistory({
            filter: {
              includeArchived: true,
              includeBackground: true,
              labels: { [REMOTE_CHILD_RESERVATION_LABEL]: id },
            },
            page: { limit: 1 },
          });
          return result.entries.length > 0;
        },
        AbortSignal.timeout(5_000),
      );
    } catch {
      return false;
    }
  }

  private async assertRemoteDepthCanChange(
    localParentIds: ReadonlySet<string>,
    action = "change this hierarchy's depth",
    includeArchived = true,
  ): Promise<void> {
    const serverId = this.serverId;
    if (!this.connectedHosts || !serverId) return;
    const hosts = createToolHosts(this.connectedHosts);
    const unavailable = `Cannot ${action} because a connected host could not be checked.`;
    const { hosts: registered } = await hosts.directory();
    const remoteHosts = registered.filter((host) => host.serverId !== serverId);
    // Completion notifications are optional. An unreachable host can still
    // own an active child of this branch, even if no subscription exists.
    if (remoteHosts.some((host) => host.status !== "online" || !host.serverId)) {
      throw new Error(unavailable);
    }
    const destinationIds = new Set(
      remoteHosts.flatMap((host) => (host.serverId ? [host.serverId] : [])),
    );
    const results = await Promise.all(
      [...destinationIds].map(async (hostId) => {
        try {
          return await hosts.use(
            hostId,
            async (client) => {
              for (const parentId of localParentIds) {
                const response = await client.fetchAgentHistory({
                  filter: {
                    includeBackground: true,
                    // The destination can still restore an archived child using its old depth.
                    includeArchived,
                    labels: {
                      [PARENT_AGENT_ID_LABEL]: parentId,
                      [PARENT_SERVER_ID_LABEL]: serverId,
                    },
                  },
                  page: { limit: 1 },
                });
                if (response.entries.length > 0) return true;
              }
              return false;
            },
            AbortSignal.timeout(5_000),
          );
        } catch (error) {
          this.sessionLogger.debug({ err: error, hostId }, "Could not read remote hierarchy");
          return null;
        }
      }),
    );
    // A remote child stores its absolute depth. Changing the parent's depth
    // here would leave an outdated value at the destination.
    if (results.includes(true)) {
      throw new Error(`Cannot ${action} while it has subagents on another host.`);
    }
    if (results.includes(null)) throw new Error(unavailable);
  }

  private async handleDetachAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId, requestId }, "Detaching agent from parent");

    try {
      const result = await this.agentManager.detachAgent(
        agentId,
        (ids) => this.assertRemoteDepthCanChange(ids, "detach this agent"),
        (destination, id) => this.checkRemoteChildReservation(destination, id),
      );
      const affectedWorkspaceIds = new Set<string>();

      if (!result.live) {
        const payload = await this.agentUpdates.emitStoredRecord(result.record);
        if (payload.workspaceId) {
          affectedWorkspaceIds.add(payload.workspaceId);
        }
      } else if (result.record.workspaceId) {
        affectedWorkspaceIds.add(result.record.workspaceId);
      }

      if (result.previousParentAgentId) {
        const rootWorkspaceId = await this.resolveDelegationRootWorkspaceId(
          result.previousParentAgentId,
        );
        if (rootWorkspaceId) {
          affectedWorkspaceIds.add(rootWorkspaceId);
        }
      }

      await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);

      this.emit({
        type: "agent.detach.response",
        payload: {
          requestId,
          agentId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to detach agent");
      this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to detach agent");
      this.emit({
        type: "agent.detach.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: message,
        },
      });
    }
  }

  private async handleMoveAgentToWorkspaceRequest(
    agentId: string,
    requestId: string,
    idempotencyKey?: string,
    expectedWorkspaceId?: string,
  ): Promise<void> {
    if (
      !this.authorization.allowsPermission("workspace.write") ||
      !this.authorization.allowsPermission("workspace.manage")
    ) {
      this.emit({
        type: "rpc_error",
        payload: {
          requestId,
          requestType: "agent.move_to_workspace.request",
          error: "Moving an agent requires workspace.write and workspace.manage.",
          code: "access_denied",
        },
      });
      return;
    }
    let finishMove: (() => void) | undefined;
    let finishTargetMove: (() => void) | undefined;
    let protectionRetained = false;
    const releaseWorkspaceProtection = () => {
      finishTargetMove?.();
      finishMove?.();
    };
    try {
      this.assertWorkspaceCreationAllowed();
      const workspaceId = generateWorkspaceId();
      const journal = new AgentWorkspaceMoveJournal({
        paseoHome: this.paseoHome,
        workspaceRegistry: this.workspaceRegistry,
      });
      const preMoveAgent =
        this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
      const queuedWorkspaceId = preMoveAgent?.workspaceId?.trim() || undefined;
      const result = await this.withWorkspaceMoveQueue(queuedWorkspaceId, () =>
        moveAgentToWorkspaceCommand({ agentManager: this.agentManager }, agentId, {
          idempotencyKey,
          expectedWorkspaceId,
          serverId: this.serverId,
          getWorktreeRoot: async (cwd) =>
            (await this.workspaceGitService.getCheckout(cwd)).worktreeRoot,
          durable: {
            workspaceId,
            journal,
            retainWorkspaceProtection: () => {
              protectionRetained = true;
              return releaseWorkspaceProtection;
            },
            publishWorkspace: async (source, persistMembers) => {
              const sourceWorkspace = await this.requireMoveSourceWorkspace(
                source.sourceWorkspaceId,
              );
              const isSameWorkspaceSubagent = await this.isSameWorkspaceSubagent(
                source.previousParentAgentId,
                source.sourceWorkspaceId,
              );
              if (
                !isSameWorkspaceSubagent &&
                !(await this.hasSiblingWorkspaceRootAgent(source.sourceWorkspaceId, source.agentId))
              ) {
                throw new Error(
                  `Cannot move the only root agent in workspace: ${source.sourceWorkspaceId}`,
                );
              }

              this.assertProjectNotRemoving(sourceWorkspace.projectId);
              finishMove = this.reserveWorkspaceMove(source.sourceWorkspaceId);
              finishTargetMove = this.reserveWorkspaceMove(workspaceId);
              await this.workspaceProvisioning.createWorkspaceForDirectory(
                source.cwd,
                source.title,
                sourceWorkspace.projectId,
                {
                  workspaceId,
                  untrustedSource: sourceWorkspace.untrustedSource,
                  background: Boolean(source.background || sourceWorkspace.background),
                  beforeSave: async () => {
                    // An archive can start while checkout metadata is being read.
                    await this.requireMoveSourceWorkspace(source.sourceWorkspaceId);
                    await persistMembers();
                  },
                },
              );
            },
          },
        }).finally(() => {
          if (!protectionRetained) releaseWorkspaceProtection();
        }),
      );
      if (!result.replayed) {
        const affectedWorkspaceIds = new Set<string>([
          result.sourceWorkspaceId,
          result.workspaceId,
        ]);
        const warnUpdateFailure = (error: unknown) =>
          this.sessionLogger.warn(
            { err: error, agentId, workspaceId: result.workspaceId, requestId },
            "Failed to publish agent move update",
          );
        if (result.previousParentAgentId) {
          const rootWorkspaceId = await this.resolveDelegationRootWorkspaceId(
            result.previousParentAgentId,
          ).catch((error) => {
            warnUpdateFailure(error);
            return null;
          });
          if (rootWorkspaceId) {
            affectedWorkspaceIds.add(rootWorkspaceId);
          }
        }
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds).catch(
          warnUpdateFailure,
        );
      }

      this.emit({
        type: "agent.move_to_workspace.response",
        payload: {
          requestId,
          agentId,
          accepted: true,
          workspaceId: result.workspaceId,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "Failed to move agent to workspace",
      );
      this.emit({
        type: "agent.move_to_workspace.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          workspaceId: null,
          error: getErrorMessageOr(error, "Failed to move agent to workspace"),
        },
      });
    }
  }

  private async withWorkspaceMoveQueue<T>(
    workspaceId: string | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!workspaceId) {
      return operation();
    }
    const queues = this.workspaceArchiveActivity.moveQueues;
    const previous = queues.get(workspaceId);
    let release!: () => void;
    const current = new Promise<void>((finish) => {
      release = finish;
    });
    const tail = (previous ?? Promise.resolve()).then(() => current);
    queues.set(workspaceId, tail);
    try {
      if (previous) {
        await previous;
      }
      return await operation();
    } finally {
      release();
      if (queues.get(workspaceId) === tail) {
        queues.delete(workspaceId);
      }
    }
  }

  private async isSameWorkspaceSubagent(
    previousParentAgentId: string | null,
    sourceWorkspaceId: string,
  ): Promise<boolean> {
    if (!previousParentAgentId) {
      return false;
    }
    const parentLive = this.agentManager.getAgent(previousParentAgentId);
    const parentStored = parentLive ? null : await this.agentStorage.get(previousParentAgentId);
    if (parentStored?.archivedAt) {
      return false;
    }
    const parentWorkspaceId = (parentLive?.workspaceId ?? parentStored?.workspaceId)?.trim();
    return Boolean(parentWorkspaceId && parentWorkspaceId === sourceWorkspaceId);
  }

  private async listActiveVisibleAgentsInWorkspace(
    sourceWorkspaceId: string,
  ): Promise<Map<string, Record<string, string>>> {
    const [storedRecords, liveAgents] = [
      await this.agentStorage.listByWorkspaces([sourceWorkspaceId]),
      this.agentManager.listAgents(),
    ];
    const liveById = new Map(liveAgents.map((agent) => [agent.id, agent]));
    const candidates = new Map<string, Record<string, string>>();

    for (const record of storedRecords) {
      if (record.internal || record.archivedAt) {
        continue;
      }
      const live = liveById.get(record.id) ?? this.agentManager.getAgent(record.id);
      const effective = live ?? record;
      if (effective.internal || effective.background === true) {
        continue;
      }
      if ((live?.workspaceId ?? record.workspaceId)?.trim() !== sourceWorkspaceId) {
        continue;
      }
      candidates.set(record.id, effective.labels);
    }

    for (const live of liveAgents) {
      if (
        candidates.has(live.id) ||
        live.internal ||
        live.background === true ||
        live.workspaceId?.trim() !== sourceWorkspaceId
      ) {
        continue;
      }
      const stored = await this.agentStorage.get(live.id);
      if (!stored?.archivedAt) {
        candidates.set(live.id, live.labels);
      }
    }

    return candidates;
  }

  private async isWorkspaceRootCandidate(
    labels: Record<string, string>,
    sourceWorkspaceId: string,
  ): Promise<boolean> {
    const serverId = this.serverId ?? "self";
    const parentAddress = getParentAddressFromLabels(labels, serverId);
    if (!parentAddress || parentAddress.serverId !== serverId) {
      return true;
    }
    const parentId = parentAddress.agentId;
    const parent = this.agentManager.getAgent(parentId) ?? (await this.agentStorage.get(parentId));
    const parentArchived = Boolean(parent && "archivedAt" in parent && parent.archivedAt);
    const parentWorkspaceId = parent && !parentArchived ? parent.workspaceId?.trim() : undefined;
    return Boolean(parentWorkspaceId && parentWorkspaceId !== sourceWorkspaceId);
  }

  private async hasSiblingWorkspaceRootAgent(
    sourceWorkspaceId: string,
    excludedAgentId: string,
  ): Promise<boolean> {
    const candidates = await this.listActiveVisibleAgentsInWorkspace(sourceWorkspaceId);
    for (const [candidateId, labels] of candidates) {
      if (
        candidateId !== excludedAgentId &&
        (await this.isWorkspaceRootCandidate(labels, sourceWorkspaceId))
      ) {
        return true;
      }
    }
    return false;
  }

  private async requireMoveSourceWorkspace(workspaceId: string): Promise<PersistedWorkspaceRecord> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    if (workspace.archivedAt) throw new Error(`Workspace is archived: ${workspaceId}`);
    this.assertWorkspaceNotArchiving(workspaceId);
    this.assertProjectNotRemoving(workspace.projectId);
    return workspace;
  }

  private assertProjectNotRemoving(projectId: string): void {
    if (this.workspaceArchiveActivity.removingProjects.has(projectId)) {
      throw new Error(`Project is being removed: ${projectId}`);
    }
  }

  private assertWorkspaceNotArchiving(workspaceId: string): void {
    if (isWorkspaceArchivePending(this.workspaceRegistry, workspaceId)) {
      throw new Error(`Workspace is archiving: ${workspaceId}`);
    }
  }

  private reserveWorkspaceMove(workspaceId: string): () => void {
    // Teardown must wait for provisioning to roll back or persistence to commit
    // before it enumerates the workspace's agents and checks its backing directory.
    this.assertWorkspaceNotArchiving(workspaceId);
    const pending = this.workspaceArchiveActivity.moves;
    const moves = pending.get(workspaceId) ?? new Set<Promise<void>>();
    let finishMove!: () => void;
    const done = new Promise<void>((finish) => {
      finishMove = finish;
    });
    moves.add(done);
    pending.set(workspaceId, moves);
    return () => {
      moves.delete(done);
      if (moves.size === 0) pending.delete(workspaceId);
      finishMove();
    };
  }

  private async handleCloseItemsRequest(msg: CloseItemsRequest): Promise<void> {
    const archiveResults = await Promise.allSettled(
      msg.agentIds.map(async (agentId) => {
        const result = await this.agentManager.archiveAgentForLegacyClose(agentId, {
          clientId: this.clientId,
          expectedWorkspaceId: msg.expectedWorkspaceId,
        });
        if (!result) return null;
        await this.publishCloseArchive(result.record);
        return { agentId, archivedAt: result.archivedAt };
      }),
    );
    const agents = [];
    for (let i = 0; i < archiveResults.length; i += 1) {
      const result = archiveResults[i];
      if (result.status === "fulfilled") {
        if (result.value) agents.push(result.value);
      } else {
        this.sessionLogger.warn(
          { err: result.reason, agentId: msg.agentIds[i], requestId: msg.requestId },
          "Failed to archive agent during close_items batch",
        );
      }
    }

    const terminals = [];
    for (const terminalId of msg.terminalIds) {
      try {
        terminals.push(this.terminalController.killTerminalForClose(terminalId));
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, terminalId, requestId: msg.requestId },
          "Failed to kill terminal during close_items batch",
        );
        terminals.push({
          terminalId,
          success: false,
        });
      }
    }

    this.emit({
      type: "close_items_response",
      payload: {
        agents,
        terminals,
        requestId: msg.requestId,
      },
    });
  }

  private async unarchiveAgentByHandle(handle: AgentPersistenceHandle): Promise<{
    record: StoredAgentRecord;
    didUnarchive: boolean;
    originalArchivedAt: string | null;
    previousTopicMainWorkspaceId: string | undefined;
  } | null> {
    const records = await this.agentStorage.listByProviderSession(
      handle.provider,
      handle.sessionId,
    );
    const matched = records.reduce<StoredAgentRecord | null>((latest, candidate) => {
      if (!latest) {
        return candidate;
      }
      const updatedDelta =
        Date.parse(resolveStoredAgentUpdatedAt(candidate)) -
        Date.parse(resolveStoredAgentUpdatedAt(latest));
      if (updatedDelta !== 0) {
        return updatedDelta > 0 ? candidate : latest;
      }
      return Date.parse(candidate.createdAt) > Date.parse(latest.createdAt) ? candidate : latest;
    }, null);
    if (!matched) {
      return null;
    }
    const previousTopicMainWorkspaceId = await readArchivedTopicMainWorkspaceId(
      this.agentManager,
      matched,
    );
    const didUnarchive = await unarchiveAgentState(
      this.agentStorage,
      this.agentManager,
      matched.id,
    );
    return {
      record: matched,
      didUnarchive,
      originalArchivedAt: matched.archivedAt ?? null,
      previousTopicMainWorkspaceId,
    };
  }

  private async handleUpdateAgentRequest(
    agentId: string,
    name: string | undefined,
    labels: Record<string, string> | undefined,
    requestId: string,
    expectedWorkspaceId?: string,
  ): Promise<void> {
    this.sessionLogger.info(
      {
        agentId,
        requestId,
        hasName: typeof name === "string",
        labelCount: labels ? Object.keys(labels).length : 0,
      },
      "session: update_agent_request",
    );

    try {
      const title = name?.trim();
      const hasLabels = Boolean(labels && Object.keys(labels).length);
      const result = await (async () => {
        if (
          expectedWorkspaceId === undefined ||
          hasReservedHierarchyLabels(labels) ||
          (!title && !hasLabels)
        ) {
          return updateAgentCommand({ agentManager: this.agentManager }, { agentId, name, labels });
        }
        await this.agentManager.updateAgentMetadata(agentId, {
          title,
          labels: hasLabels ? labels : undefined,
          expectedWorkspaceId,
        });
        return { accepted: true, error: null };
      })();

      if (!result.accepted) {
        this.emit({
          type: "update_agent_response",
          payload: {
            requestId,
            agentId,
            accepted: false,
            error: result.error,
          },
        });
        return;
      }

      this.emit({
        type: "update_agent_response",
        payload: { requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "session: update_agent_request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to update agent: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "update_agent_response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to update agent"),
        },
      });
    }
  }

  private async handleProjectRenameRequest(
    projectId: string,
    customName: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { projectId, requestId, hasCustomName: typeof customName === "string" },
      "session: project.rename.request",
    );

    try {
      const existing = await this.projectRegistry.get(projectId);
      if (!existing) {
        this.emit({
          type: "project.rename.response",
          payload: {
            requestId,
            projectId,
            accepted: false,
            customName: null,
            error: "Project not found",
          },
        });
        return;
      }

      const trimmed = customName?.trim() ?? "";
      const nextCustomName = trimmed.length === 0 ? null : trimmed;

      const updated = {
        ...existing,
        customName: nextCustomName,
        updatedAt: new Date().toISOString(),
      };
      await this.projectRegistry.upsert(updated);

      this.emit({
        type: "project.rename.response",
        payload: {
          requestId,
          projectId,
          accepted: true,
          customName: nextCustomName,
          error: null,
        },
      });

      // Emit a project.update so clients that track the project as an empty
      // project (no workspaces yet) receive the resolved name immediately.
      await this.emitProjectUpdate({ kind: "upsert", project: updated });

      // Re-emit descriptors for every workspace under this project so the new
      // resolved name lands in the UI immediately.
      const workspaces = await this.workspaceRegistry.listActive();
      const affectedWorkspaceIds = workspaces
        .filter((workspace) => workspace.projectId === existing.projectId)
        .map((workspace) => workspace.workspaceId);
      if (affectedWorkspaceIds.length > 0) {
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
      }
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.rename.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to rename project: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "project.rename.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          customName: null,
          error: getErrorMessageOr(error, "Failed to rename project"),
        },
      });
    }
  }

  private async handleProjectIconSetRequest(
    request: Extract<SessionInboundMessage, { type: "project.icon.set.request" }>,
  ): Promise<void> {
    const { projectId, requestId } = request;
    try {
      const updated = await setProjectCustomIcon({
        paseoHome: this.paseoHome,
        projectId,
        source: request.source,
        projects: this.projectRegistry,
      });

      this.emit({
        type: "project.icon.set.response",
        payload: { requestId, projectId, accepted: true, error: null },
      });
      await this.emitProjectUpdate({ kind: "upsert", project: updated });

      const affectedWorkspaceIds = (await this.workspaceRegistry.listActive())
        .filter((workspace) => workspace.projectId === projectId)
        .map((workspace) => workspace.workspaceId);
      if (affectedWorkspaceIds.length > 0) {
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
      }
    } catch (error) {
      this.emit({
        type: "project.icon.set.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to update project icon"),
        },
      });
    }
  }

  private async handleProjectIconGetRequest(projectId: string, requestId: string): Promise<void> {
    try {
      const project = await this.projectRegistry.get(projectId);
      if (!project) throw new Error("Project not found");

      const icon = await this.projectIcons.read(project);
      this.emit({
        type: "project.icon.get.response",
        payload: { projectId, icon, error: null, requestId },
      });
    } catch (error) {
      this.emit({
        type: "project.icon.get.response",
        payload: { projectId, icon: null, error: getErrorMessage(error), requestId },
      });
    }
  }

  private async handleProjectRemoveRequest(
    request: Extract<SessionInboundMessage, { type: "project.remove.request" }>,
  ): Promise<void> {
    const { projectId, requestId } = request;
    this.sessionLogger.info({ projectId, requestId }, "session: project.remove.request");

    try {
      const project = await this.projectRegistry.get(projectId);
      const resolvedProjectId = project?.projectId ?? projectId;
      this.assertProjectNotRemoving(resolvedProjectId);
      const { removingProjects, moves } = this.workspaceArchiveActivity;
      const archiveSource = Symbol("project removal");
      removingProjects.add(resolvedProjectId);
      const listProjectWorkspaces = async () =>
        (await this.workspaceRegistry.listActive()).filter(
          (workspace) => !workspace.archivedAt && workspace.projectId === resolvedProjectId,
        );
      let activeWorkspaceIds: string[] = [];
      const removedWorkspaceIds: string[] = [];
      try {
        const beforeMoves = await listProjectWorkspaces();
        const pendingMoves: Promise<void>[] = [];
        for (const { workspaceId } of beforeMoves) {
          for (const move of moves.get(workspaceId) ?? []) pendingMoves.push(move);
        }
        if (pendingMoves.length > 0) await this.agentManager.recoverPendingWorkspaceMove();
        await Promise.all(pendingMoves);
        activeWorkspaceIds = (await listProjectWorkspaces()).map(({ workspaceId }) => workspaceId);
        if (activeWorkspaceIds.length > 0) {
          this.markWorkspaceArchiving(activeWorkspaceIds, new Date().toISOString(), archiveSource);
          await this.publishWorkspaceArchiveUpdates(activeWorkspaceIds);
        }
        for (const workspaceId of activeWorkspaceIds) {
          const archivedAt = new Date().toISOString();
          await archiveWorkspaceContents(
            {
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              killTerminalsForWorkspace: (id) =>
                this.terminalController.killTerminalsForWorkspace(id),
              sessionLogger: this.sessionLogger,
            },
            workspaceId,
            archivedAt,
          );
          await this.archiveWorkspaceRecord(workspaceId, archivedAt);
          removedWorkspaceIds.push(workspaceId);
        }

        await this.projectRegistry.remove(resolvedProjectId);
        await removeProjectCustomIcon({
          paseoHome: this.paseoHome,
          projectId: resolvedProjectId,
        }).catch((error) => {
          this.sessionLogger.warn(
            { err: error, projectId: resolvedProjectId },
            "Failed to clean up removed project icon",
          );
        });

        const archivedWorkspace =
          removedWorkspaceIds.length === 0
            ? (await this.workspaceRegistry.listAll()).find(
                (workspace) => workspace.projectId === resolvedProjectId,
              )
            : undefined;
        const updateIds =
          removedWorkspaceIds.length > 0
            ? removedWorkspaceIds
            : [archivedWorkspace?.workspaceId ?? projectId];
        await this.emitWorkspaceUpdatesForWorkspaceIds(updateIds, { removedProjectId: projectId });
      } finally {
        this.clearWorkspaceArchiving(activeWorkspaceIds, archiveSource);
        removingProjects.delete(resolvedProjectId);
        if (activeWorkspaceIds.length > 0) {
          await this.publishWorkspaceArchiveUpdates(activeWorkspaceIds);
        }
      }

      this.emit({
        type: "project.remove.response",
        payload: {
          requestId,
          projectId,
          accepted: true,
          removedWorkspaceIds,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.remove.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to remove project: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "project.remove.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          removedWorkspaceIds: [],
          error: getErrorMessageOr(error, "Failed to remove project"),
        },
      });
    }
  }

  private async handleWorkspaceTopicUpdateRequest({
    type: _type,
    requestId,
    ...input
  }: Extract<SessionInboundMessage, { type: "workspace.topic.update.request" }>): Promise<void> {
    let topic: ReturnType<typeof resolveWorkspaceTopic> = null;
    let error: string | null = null;
    const release = this.reserveWorkspaceMove(input.workspaceId);
    try {
      await this.requireMoveSourceWorkspace(input.workspaceId);
      const result = await this.agentManager.updateWorkspaceTopic(input, this.workspaceRegistry);
      topic = resolveWorkspaceTopic(result.workspace, result.mainAgentId);
    } catch (failure) {
      error = getErrorMessageOr(failure, "Failed to update workspace topic");
    } finally {
      release();
    }
    this.emit({
      type: "workspace.topic.update.response",
      payload: { requestId, workspaceId: input.workspaceId, topic, error },
    });
    if (!error) await this.emitWorkspaceUpdatesForWorkspaceIds([input.workspaceId]);
  }

  private async handleWorkspaceTitleSetRequest(
    workspaceId: string,
    title: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { workspaceId, requestId, hasTitle: typeof title === "string" },
      "session: workspace.title.set.request",
    );

    try {
      const trimmed = title?.trim() ?? "";
      const nextTitle = trimmed.length === 0 ? null : trimmed;
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        title: nextTitle,
        titleSource: "user",
        updatedAt,
      }));
      if (!updated) {
        this.emit({
          type: "workspace.title.set.response",
          payload: {
            requestId,
            workspaceId,
            accepted: false,
            title: null,
            error: "Workspace not found",
          },
        });
        return;
      }

      this.emit({
        type: "workspace.title.set.response",
        payload: {
          requestId,
          workspaceId,
          accepted: true,
          title: nextTitle,
          error: null,
        },
      });

      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { err: error, workspaceId, requestId },
        "session: workspace.title.set.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to set workspace title: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "workspace.title.set.response",
        payload: {
          requestId,
          workspaceId,
          accepted: false,
          title: null,
          error: getErrorMessageOr(error, "Failed to set workspace title"),
        },
      });
    }
  }

  private async handleAgentMetadataUpdateRequest(
    request: Extract<SessionInboundMessage, { type: "agent.metadata.update.request" }>,
  ): Promise<void> {
    const { agentId, patch, requestId } = request;
    this.sessionLogger.info({ agentId, requestId }, "session: agent.metadata.update.request");
    try {
      const metadata = await this.agentManager.setMetadata(agentId, patch);
      this.emit({
        type: "agent.metadata.update.response",
        payload: { requestId, agentId, accepted: true, metadata, error: null },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "session: agent.metadata.update.request error",
      );
      this.emit({
        type: "agent.metadata.update.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          metadata: null,
          error: getErrorMessageOr(error, "Failed to update agent metadata"),
        },
      });
    }
  }

  private async handleWorkspaceMetadataUpdateRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.metadata.update.request" }>,
  ): Promise<void> {
    const { workspaceId, patch, requestId } = request;
    this.sessionLogger.info(
      { workspaceId, requestId },
      "session: workspace.metadata.update.request",
    );
    const reject = (error: string) =>
      this.emit({
        type: "workspace.metadata.update.response",
        payload: { requestId, workspaceId, accepted: false, metadata: null, error },
      });
    try {
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        metadata: applyRecordPatch(existing.metadata, patch),
        updatedAt,
      }));
      if (!updated) {
        reject("Workspace not found");
        return;
      }
      this.emit({
        type: "workspace.metadata.update.response",
        payload: {
          requestId,
          workspaceId,
          accepted: true,
          metadata: updated.metadata,
          error: null,
        },
      });
      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { err: error, workspaceId, requestId },
        "session: workspace.metadata.update.request error",
      );
      reject(getErrorMessageOr(error, "Failed to update workspace metadata"));
    }
  }

  private async handleWorkspaceBaseBranchSetRequest(
    msg: WorkspaceBaseBranchSetRequest,
  ): Promise<void> {
    try {
      this.workspaceBaseBranch ??= createWorkspaceBaseBranchService({
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        workspaceRegistry: this.workspaceRegistry,
        workspaceGitService: this.workspaceGitService,
      });
      const baseRef = await this.workspaceBaseBranch.setBaseBranch(msg);
      this.emit({
        type: "workspace.base_branch.set.response",
        payload: {
          requestId: msg.requestId,
          workspaceId: msg.workspaceId,
          accepted: true,
          baseRef,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.base_branch.set.response",
        payload: {
          requestId: msg.requestId,
          workspaceId: msg.workspaceId,
          accepted: false,
          baseRef: null,
          error: getErrorMessage(error),
        },
      });
    }
  }

  supportsWorkspaceDeferral(): boolean {
    return Boolean(this.agentManager.workspaceDeferral && this.agentManager.limitRecovery);
  }

  private async handleWorkspaceDeferralRequest(
    request: Extract<
      SessionInboundMessage,
      {
        type: "workspace.deferral.set.request" | "agent.limit.recovery.request";
      }
    >,
  ): Promise<void> {
    const responseType =
      request.type === "workspace.deferral.set.request"
        ? "workspace.deferral.set.response"
        : "agent.limit.recovery.response";
    let error: string | null = null;
    try {
      if (readDirectParentRoute(this.getHostSourceId())) {
        throw new Error("Workspace deferral requires a workspace client.");
      }
      if (isWorkspaceArchivePending(this.workspaceRegistry, request.workspaceId)) {
        throw new Error("Workspace is being archived.");
      }
      if (request.type === "workspace.deferral.set.request") {
        const service = this.agentManager.workspaceDeferral;
        if (!service) throw new Error("Workspace deferral is unavailable.");
        await service.set(request);
      } else {
        const service = this.agentManager.limitRecovery;
        if (!service) throw new Error("Agent limit recovery is unavailable.");
        if (
          request.action !== "cancel" &&
          !this.authorization.allowsPermission("workspace.manage")
        ) {
          throw new Error("Deferring the workspace requires workspace.manage.");
        }
        await service.set(request);
      }
    } catch (cause) {
      error = errorToFriendlyMessage(cause);
    }
    this.emit({
      type: responseType,
      payload: { requestId: request.requestId, success: error === null, error },
    });
  }

  private async handleWorkspacePinSetRequest(
    workspaceId: string,
    pinned: boolean,
    requestId: string,
  ): Promise<void> {
    const logContext = { workspaceId, pinned, requestId };
    this.sessionLogger.info(logContext, "session: workspace.pin.set.request");
    const emitResponse = (accepted: boolean, pinnedAt: string | null, error: string | null) => {
      this.emit({
        type: "workspace.pin.set.response",
        payload: { requestId, workspaceId, accepted, pinnedAt, error },
      });
    };

    try {
      const nextPinnedAt = pinned ? new Date().toISOString() : null;
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        pinnedAt: nextPinnedAt,
        updatedAt,
      }));
      if (!updated) {
        emitResponse(false, null, "Workspace not found");
        return;
      }
      emitResponse(true, nextPinnedAt, null);
      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { ...logContext, err: error },
        "session: workspace.pin.set.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to pin workspace: ${getErrorMessage(error)}`,
        },
      });
      emitResponse(false, null, getErrorMessageOr(error, "Failed to pin workspace"));
    }
  }

  private async handleWorkspaceRecoveryInspectRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.recovery.inspect.request" }>,
  ): Promise<void> {
    const state = await this.workspaceRecovery.inspect(request.workspaceId);
    this.emit({
      type: "workspace.recovery.inspect.response",
      payload: {
        requestId: request.requestId,
        state,
      },
    });
  }

  private async handleWorkspaceRecoveryRestoreRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.recovery.restore.request" }>,
  ): Promise<void> {
    try {
      await this.restoreWorkspaceAndEmit(request.workspaceId);
      this.emit({
        type: "workspace.recovery.restore.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to recover workspace");
      this.sessionLogger.warn(
        { err: error, workspaceId: request.workspaceId, requestId: request.requestId },
        "session: workspace.recovery.restore.request rejected",
      );
      this.emit({
        type: "workspace.recovery.restore.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: false,
          error: message,
        },
      });
    }
  }

  /**
   * Handle text message to agent (with optional image attachments)
   */
  private async handleSendAgentMessage(
    agentId: string,
    text: string,
    messageId?: string,
    images?: Array<{ data: string; mimeType: string }>,
    attachments?: AgentAttachment[],
    runOptions?: AgentRunOptions,
    options?: { spokenInput?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    this.sessionLogger.info(
      {
        agentId,
        textPreview: text.substring(0, 50),
        imageCount: images?.length ?? 0,
        attachmentCount: attachments?.length ?? 0,
      },
      `Sending text to agent ${agentId}${
        images && images.length > 0 ? ` with ${images.length} image attachment(s)` : ""
      }${
        attachments && attachments.length > 0
          ? ` and ${attachments.length} structured attachment(s)`
          : ""
      }`,
    );

    const promptText = options?.spokenInput ? wrapSpokenInput(text) : text;
    const prompt = buildAgentPrompt(promptText, images, attachments);

    try {
      await this.acceptSideChatPrompt(agentId, prompt);
      await this.sendHumanPrompt({
        agentId,
        prompt,
        messageId,
        runOptions,
        // A typed or spoken message from the human answers any permission the
        // agent is blocked on.
        clearPendingPermissions: true,
      });
      return { ok: true };
    } catch (error) {
      this.handleAgentRunError(agentId, error, "Failed to send agent message");
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async acceptSideChatPrompt(
    agentId: string,
    prompt: ReturnType<typeof buildAgentPrompt>,
  ): Promise<void> {
    const agent = this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
    if (!isSideChatAgentLabels(agent?.labels)) return;
    if (!prompt.length) throw new Error("A side chat prompt cannot be empty.");
    await this.agentStorage.acceptSideChatPrompt(agentId);
  }

  supportsEntityMentionIngress(source: object): boolean {
    return this.isForegroundAppSource?.(source) === true && this.isDirectHumanPromptIngress();
  }

  private isDirectHumanPromptIngress(): boolean {
    // The direct owner session is authenticated by the daemon. Routed sessions,
    // plugins and Hub services can send prompts under delegated authority.
    return (
      !this.isRouted() &&
      this.hostSourceId === "owner" &&
      !this.hubExecutionController &&
      this.authorization.allowsPermission("workspace.write")
    );
  }

  supportsAgentReportReplyReceipt(): boolean {
    return (
      this.authorization.allowsPermission("workspace.read") &&
      (this.isDirectHumanPromptIngress() ||
        (this.isRouted() &&
          this.routedOwner &&
          !this.hubExecutionController &&
          this.authorization.allowsPermission("workspace.write")))
    );
  }

  private async isMainControlAgent(agentId: string): Promise<boolean> {
    const live = this.agentManager.getAgent(agentId);
    if (live) return isMainControlAgentLabels(live.labels);
    const stored = await this.agentStorage?.get?.(agentId).catch(() => null);
    return isMainControlAgentLabels(stored?.labels);
  }

  private async sendHumanPrompt(
    params: Omit<
      Parameters<typeof sendPromptToAgent>[0],
      "agentManager" | "agentStorage" | "agentMessages" | "logger" | "source"
    > & { isolateFromSourcedRiders?: boolean },
    allowHumanAuthority = true,
  ): ReturnType<typeof sendPromptToAgent> {
    const { isolateFromSourcedRiders: requestedIsolation, ...sendParams } = params;
    const isolateFromSourcedRiders =
      requestedIsolation ?? (await this.isMainControlAgent(sendParams.agentId));
    const agentMessages: Pick<AgentMessageDelivery, "sendDirect"> = isolateFromSourcedRiders
      ? {
          sendDirect: (direct, send) =>
            this.agentMessages.sendDirect({ ...direct, isolateFromSourcedRiders: true }, send),
        }
      : this.agentMessages;
    let registration: FinishRegistration | undefined;
    let dispatched = false;
    try {
      return await sendPromptToAgent({
        ...sendParams,
        runOptions:
          allowHumanAuthority && this.isDirectHumanPromptIngress()
            ? directHumanPromptRunOptions(sendParams.runOptions)
            : sendParams.runOptions,
        agentMessages,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
        beforeDispatch: async () => {
          this.agentManager.notifyHumanWorkspaceMessage(sendParams.agentId);
          registration = await registerParentFinishSubscription({
            agentId: sendParams.agentId,
            serverId: this.serverId,
            agentManager: this.agentManager,
            agentStorage: this.agentStorage,
            finishSubscriptions: this.finishSubscriptions,
            humanPrompt: true,
            logger: this.sessionLogger,
          });
          await sendParams.beforeDispatch?.();
        },
        onDispatch: (disposition) => {
          if (disposition !== "out_of_band") {
            dispatched = true;
            registration?.accept();
          }
          sendParams.onDispatch?.(disposition);
        },
      });
    } finally {
      if (!dispatched) {
        await registration?.reject().catch((error) => {
          this.sessionLogger.warn(
            { err: error, agentId: sendParams.agentId },
            "Failed to reject parent finish subscription",
          );
        });
      }
    }
  }

  /**
   * Handle create agent request
   */
  private creationUpdate(snapshot: CreationSnapshot): SessionOutboundMessage {
    return {
      type: snapshot.kind === "workspace" ? "workspace.create.update" : "agent.create.update",
      payload: snapshot,
    };
  }

  private readonly creationRecovery = {
    isTopicPromptBound: async (agentId: string, workspaceId: string) => {
      const workspace = await this.workspaceRegistry.get(workspaceId);
      if (!workspace?.topic || workspace.archivedAt || workspace.untrustedSource) return false;
      return (await this.describeWorkspaceMain(workspace)).topic?.mainAgentId === agentId;
    },
    readTopicWorkspace: async (id: string) => {
      const workspace = await this.workspaceRegistry.get(id);
      if (!workspace?.topic || workspace.archivedAt) return null;
      if (!(await this.filesystem.isDirectory(workspace.cwd))) {
        throw new SessionRequestError(
          "directory_not_found",
          `Directory not found: ${workspace.cwd}`,
        );
      }
      return {
        workspace: await this.describeWorkspaceRecord(workspace),
        setupSkippedReason: workspace.untrustedSource
          ? formatWorkspaceAutomationBlockedMessage(workspace.untrustedSource)
          : undefined,
      };
    },
    readMainAgent: async (id: string, workspaceId: string) => {
      const record = await this.agentStorage.get(id);
      if (!record) return null;
      if (
        record.internal ||
        record.archivedAt ||
        record.workspaceId !== workspaceId ||
        !isMainControlAgentLabels(record.labels)
      ) {
        throw new Error("The saved Main Session does not match this workspace creation.");
      }
      return this.buildStoredAgentPayload(record);
    },
    readPromptOutcome: async (agentId: string, messageId: string, expectedFingerprint: string) => {
      const outcome = this.messageReceipts.outcome?.bind(this.messageReceipts);
      if (!outcome) return "unknown" as const;
      try {
        const matching = await outcome(agentId, messageId, expectedFingerprint);
        if (matching !== "absent") return matching;
        // An occupied message ID with a different fingerprint is not absent.
        return (await outcome(agentId, messageId)) === "absent" ? "absent" : "unknown";
      } catch {
        return "unknown";
      }
    },
  };

  private topicPromptRetry(
    key: string | undefined,
    request:
      | Pick<
          AgentCreateRequest,
          "workspaceRole" | "initialPrompt" | "images" | "attachments" | "outputSchema"
        >
      | undefined,
  ) {
    if (!key || request?.workspaceRole !== "main") return;
    return (target: TopicPromptRetry) => this.retryTopicFirstQuestion(target, request);
  }

  private async retryTopicFirstQuestion(
    { agentId, workspaceId, messageId, fingerprint }: TopicPromptRetry,
    request: Pick<AgentCreateRequest, "initialPrompt" | "images" | "attachments" | "outputSchema">,
  ): Promise<void> {
    const prompt = buildAgentPrompt(
      request.initialPrompt?.trim() ?? "",
      request.images,
      request.attachments,
    );
    const message = { prompt, activeTurnBehavior: "interrupt" };
    if (!prompt.length || fingerprintMessageRequest(message) !== fingerprint) {
      throw new Error("The first question does not match its saved receipt.");
    }
    const validateBinding = async () => {
      const workspace = await this.requireMoveSourceWorkspace(workspaceId);
      const record = await this.agentStorage.get(agentId);
      if (
        !workspace.topic ||
        workspace.untrustedSource ||
        !record ||
        record.archivedAt ||
        record.internal ||
        record.workspaceId !== workspaceId ||
        !isMainControlAgentLabels(record.labels) ||
        (await this.describeWorkspaceMain(workspace)).topic?.mainAgentId !== agentId
      ) {
        throw new Error("The saved Main Session is no longer bound to a trusted topic workspace.");
      }
    };
    const assertLiveBinding = () => {
      const current = this.agentManager.getAgent(agentId);
      this.assertWorkspaceNotArchiving(workspaceId);
      if (
        !current ||
        current.internal ||
        current.workspaceId !== workspaceId ||
        !isMainControlAgentLabels(current.labels) ||
        this.agentManager.getStoredWorkspaceMoveSnapshots().has(agentId) ||
        this.agentManager.hasPendingPermissions(agentId)
      ) {
        throw new Error("The saved Main Session cannot accept the first question.");
      }
    };
    const release = this.reserveWorkspaceMove(workspaceId);
    try {
      await validateBinding();
      if (
        (await this.creationRecovery.readPromptOutcome(agentId, messageId, fingerprint)) !==
        "absent"
      )
        return;
      await this.messageReceipts.send({
        agentId,
        messageId,
        request: message,
        retryIfUnsent: (error) => error instanceof AgentCommandNotDispatchedError,
        send: async (begin, declined, onProviderOutcome) => {
          await validateBinding();
          if (this.agentManager.hasInFlightRun(agentId))
            throw new Error("The Main Session is busy.");
          const imageAttachments = await this.persistTopicPromptImages(request.images);
          let dispatched = false;
          const result = await this.sendHumanPrompt({
            agentId,
            messageId,
            prompt,
            idleOnly: true,
            unarchive: false,
            waitForCommandOutcome: true,
            runOptions:
              request.outputSchema || imageAttachments
                ? { outputSchema: request.outputSchema, imageAttachments }
                : undefined,
            handoff: { begin, declined, onProviderOutcome },
            validateDispatch: validateBinding,
            assertDispatchAllowed: assertLiveBinding,
            onDispatch: () => {
              dispatched = true;
            },
          });
          // A concurrent archive can cause the send helper to return without dispatch.
          if (!dispatched) throw new Error("The Main Session was not available for dispatch.");
          if (result.disposition === "turn_started") {
            await waitForAgentRunStartWithTimeout(this.agentManager, agentId, result.started);
          }
          if (result.disposition !== "out_of_band")
            await this.storeHumanTopicAnchor(
              agentId,
              messageId,
              request.initialPrompt?.trim() || undefined,
              imageAttachments,
            );
        },
      });
    } finally {
      release();
    }
  }

  private async handleCreationSubscription(
    request: Extract<SessionInboundMessage, { type: "creation.subscribe.request" }>,
    source?: object,
  ): Promise<void> {
    let unsubscribe = () => {};
    const owner =
      request.subscribe === false
        ? undefined
        : this.delivery.begin(
            "creation",
            undefined,
            () => unsubscribe(),
            JSON.stringify([request.kind, request.idempotencyKey]),
          );
    try {
      const observation = await this.creationService.subscribe(
        request.kind,
        request.idempotencyKey,
        (snapshot) => owner?.emit(this.creationUpdate(snapshot)),
        this.creationRecovery,
      );
      unsubscribe = observation.unsubscribe;
      if (!owner || owner.signal.aborted) unsubscribe();
      this.emitForSource(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: request.requestId,
            subscriptionId: owner?.responseId,
            snapshot: observation.snapshot,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      await owner?.release();
      this.emitForSource(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: request.requestId,
            snapshot: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private creationResourceExists = async (
    kind: "workspace" | "agent",
    id: string,
  ): Promise<boolean> =>
    kind === "workspace"
      ? (await this.workspaceRegistry.get(id)) !== null
      : this.agentManager.getAgent(id) != null || (await this.agentStorage.get(id)) !== null;

  private async createRequestedAgent(
    request: AgentCreateRequest,
    observer?: (snapshot: CreationSnapshot) => void,
  ): Promise<CreationSnapshot> {
    const { workspaceRole } = request;
    if (request.sideChatFromAgentId !== undefined) {
      await this.preflightSideChat({ ...request, type: "create_agent_request" }, workspaceRole);
    } else if (workspaceRole === "main") {
      this.assertExplicitMainCreationAllowed(request, !request.workspaceId || !!request.worktree);
    }
    const callerAgent = await this.preflightAgentWorkspace(request);
    const topic =
      workspaceRole === "main" && request.workspaceId && !request.worktree
        ? (await this.workspaceRegistry.get(request.workspaceId))?.topic
        : undefined;
    const promptReceipt = topic ? firstQuestionReceipt(request) : {};
    const {
      requestId,
      type: _type,
      subscribe: _subscribe,
      idempotencyKey,
      retryPromptRevision,
      ...intent
    } = request;
    return this.creationService.create(
      {
        kind: "agent",
        key: idempotencyKey ?? requestId,
        request: intent,
        workspaceId: request.workspaceId,
        agentId: request.agentId,
        hasAgent: true,
        hasPrompt: hasInitialCreationPrompt(request),
        ...promptReceipt,
        ...this.creationRecovery,
        retryPromptRevision,
        retryTopicPrompt: this.topicPromptRetry(idempotencyKey, topic ? request : undefined),
        validateAgentCreation: () => {
          resolveAgentCreationBackground(request.background, callerAgent !== null);
        },
        exists: this.creationResourceExists,
        readAgent: async (id) => {
          const record = await this.agentStorage.get(id);
          return record ? this.buildStoredAgentPayload(record) : null;
        },
        createAgent: async (id, _workspace, onReady) => {
          try {
            return await this.createSessionAgent(
              {
                ...request,
                type: "create_agent_request",
                clientMessageId: promptReceipt.promptMessageId ?? request.clientMessageId,
              },
              id,
              onReady,
              { workspaceRole },
            );
          } catch (error) {
            throw new WorktreeRequestError(toWorktreeWireError(error));
          }
        },
      },
      observer,
    );
  }

  private async handleAgentCreation(request: AgentCreateRequest, source?: object): Promise<void> {
    const { requestId, subscribe } = request;
    const progress = subscribe
      ? this.delivery.operation(
          (message) =>
            message.type === "workspace.create.update" || message.type === "agent.create.update",
          () => {},
        )
      : undefined;
    try {
      const creation = await this.createRequestedAgent(
        request,
        progress ? (snapshot) => progress.emit(this.creationUpdate(snapshot)) : undefined,
      );
      this.emitForSource(
        {
          type: "agent.create.response",
          payload: {
            requestId,
            agent: creation.agent ?? null,
            error: creation.error,
            errorCode: creation.errorCode,
            creation,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.create.response",
          payload: {
            requestId,
            agent: null,
            error: error instanceof Error ? error.message : String(error),
            errorCode: error instanceof SessionRequestError ? error.code : undefined,
          },
        },
        source,
      );
    } finally {
      await progress?.release();
    }
  }

  private async handleWorkspaceCreation(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    source?: object,
  ): Promise<void> {
    const {
      requestId,
      subscribe,
      type: _type,
      idempotencyKey,
      retryPromptRevision,
      ...intent
    } = request;
    const progress = subscribe
      ? this.delivery.operation(
          (message) =>
            message.type === "workspace.create.update" || message.type === "agent.create.update",
          () => {},
        )
      : undefined;
    try {
      if (request.purpose) this.assertProjectMainCreationAllowed(request);
      this.assertWorkspaceCreationWithAgentsAllowed(request);
      const agentInput = request.agent;
      const mainAgentInput = request.mainAgent;
      if (request.purpose === "project-main")
        this.agentManager.assertProjectMainProvider(mainAgentInput!.config.provider);
      const topicAgent = request.topic ? agentInput : undefined;
      const promptReceipt = topicAgent ? firstQuestionReceipt(topicAgent) : {};
      const resolveAgentCwd = async (
        config: AgentSessionConfig,
        workspace: WorkspaceDescriptorPayload | undefined,
      ): Promise<AgentSessionConfig> => {
        if (!workspace?.workspaceDirectory) throw new Error("Created workspace has no directory");
        const sourceCwd =
          request.source.kind === "directory"
            ? request.source.path
            : await resolveWorktreeSourceCwd(request.source, this.projectRegistry);
        const relativeCwd = relative(resolve(sourceCwd), resolve(config.cwd));
        if (relativeCwd === ".." || relativeCwd.startsWith(".." + sep) || isAbsolute(relativeCwd)) {
          throw new Error("Agent directory must be inside the workspace source");
        }
        return { ...config, cwd: resolve(workspace.workspaceDirectory, relativeCwd) };
      };
      const creation = await this.creationService.create(
        {
          kind: "workspace",
          key: idempotencyKey ?? requestId,
          request: intent,
          workspaceId: request.workspaceId,
          agentId: agentInput?.agentId,
          hasAgent: Boolean(agentInput),
          hasPrompt: hasInitialCreationPrompt(agentInput),
          ...promptReceipt,
          exists: this.creationResourceExists,
          ...this.creationRecovery,
          retryPromptRevision,
          retryTopicPrompt: this.topicPromptRetry(idempotencyKey, topicAgent),
          validateAgentCreation: () => {
            if (agentInput?.background !== undefined) {
              throw new Error(
                "Remove agent.background and retry. Set background on the workspace if needed.",
              );
            }
          },
          provision: async (id) => {
            const descriptor = await this.createRequestedWorkspace(
              {
                ...request,
                firstAgentContext: workspaceCreationNamingContext(request),
              },
              id,
            );
            const workspace = await this.workspaceRegistry.get(descriptor.id);
            return {
              workspace: descriptor,
              setupSkippedReason: workspace?.untrustedSource
                ? formatWorkspaceAutomationBlockedMessage(workspace.untrustedSource)
                : undefined,
            };
          },
          createMainAgent: mainAgentInput
            ? async (workspace, agentId) => {
                const config =
                  workspace.purpose === "project-main"
                    ? { ...mainAgentInput.config, cwd: workspace.workspaceDirectory! }
                    : await resolveAgentCwd(mainAgentInput.config, workspace);
                const finish = this.reserveWorkspaceMove(workspace.id);
                try {
                  const storedWorkspace = await this.requireMoveSourceWorkspace(workspace.id);
                  const record = await this.agentManager.createSilentWorkspaceMainAgent({
                    agentId,
                    config: { ...mainAgentInput.config, cwd: config.cwd },
                    workspaceId: workspace.id,
                    background: storedWorkspace.background,
                  });
                  return this.buildStoredAgentPayload(record);
                } finally {
                  finish();
                }
              }
            : undefined,
          createAgent: agentInput
            ? async (id, workspace, onReady, mainAgent) => {
                if (!workspace) throw new Error("Created workspace has no directory");
                return this.createSessionAgent(
                  {
                    ...agentInput,
                    type: "create_agent_request",
                    requestId,
                    config: await resolveAgentCwd(agentInput.config, workspace),
                    workspaceId: workspace.id,
                    clientMessageId: promptReceipt.promptMessageId ?? agentInput.clientMessageId,
                    ...(mainAgent
                      ? {
                          callerAgentId: mainAgent.id,
                          initialPromptOrigin: "user",
                          clientMessageId: resolveClientMessageId(agentInput.clientMessageId),
                        }
                      : {}),
                  },
                  id,
                  onReady,
                  {
                    workspaceRole: agentInput.workspaceRole,
                    notifyParentOnInitialPrompt: mainAgent ? false : undefined,
                  },
                );
              }
            : undefined,
        },
        progress ? (snapshot) => progress.emit(this.creationUpdate(snapshot)) : undefined,
      );
      this.emitForSource(
        {
          type: "workspace.create.response",
          payload: {
            requestId,
            workspace: creation.workspace ?? null,
            agent: creation.agent,
            mainAgent: creation.mainAgent,
            creation,
            setupSkippedReason: creation.setupSkippedReason,
            error: creation.error,
            errorCode: creation.errorCode,
            setupTerminalId: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "workspace.create.response",
          payload: {
            requestId,
            workspace: null,
            error: error instanceof Error ? error.message : String(error),
            errorCode:
              error instanceof Error && "code" in error && typeof error.code === "string"
                ? error.code
                : undefined,
            setupTerminalId: null,
          },
        },
        source,
      );
    } finally {
      await progress?.release();
    }
  }

  private async handleCreateAgentRequest(msg: CreateAgentRequestMessage): Promise<void> {
    try {
      let agent: AgentSnapshotPayload;
      if (msg.idempotencyKey !== undefined) {
        if (msg.initialPrompt !== undefined) {
          const callerAgent = await this.preflightAgentWorkspace(msg);
          resolveAgentCreationBackground(msg.background, callerAgent !== null);
          throw new Error("Idempotent creation requires sending the initial prompt separately");
        }
        const creation = await this.createRequestedAgent({ ...msg, type: "agent.create.request" });
        if (creation.error || !creation.agent)
          throw new SessionRequestError(
            creation.errorCode ?? "unknown",
            creation.error ?? "Agent creation failed",
          );
        const record = await this.agentStorage.get(creation.agent.id);
        if (!record) throw new Error("Previously created agent no longer exists");
        agent = this.buildStoredAgentPayload(record);
      } else {
        ({ agent } = await this.createSessionAgent(msg));
      }
      this.emit({
        type: "status",
        payload: {
          status: "agent_created",
          agentId: agent.id,
          requestId: msg.requestId,
          agent,
        },
      });
    } catch (error) {
      const wireError = error instanceof SessionRequestError ? error : toWorktreeWireError(error);
      this.sessionLogger.error({ err: error }, "Failed to create agent");
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: msg.requestId,
          error: wireError.message,
          errorCode: wireError.code,
        },
      });
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to create agent: ${wireError.message}`,
        },
      });
    }
  }

  private validatePublicAgentWorkspaceIntent(request: CreateAgentRequestMessage): void {
    if (request.git !== undefined || request.worktreeName !== undefined) {
      throw new Error(
        "Legacy git/worktreeName agent placement was removed. Use createWorkspace({ source, agent, idempotencyKey }) to create a workspace with an agent, or create the workspace first and pass workspaceId.",
      );
    }
    if (request.internal)
      throw new Error(
        "Public internal agents were removed; create a background workspace instead.",
      );
  }

  private async createSessionAgent(
    msg: CreateAgentRequestMessage,
    agentId?: string,
    onAgentReady?: (agent: AgentSnapshotPayload) => Promise<void>,
    options?: { notifyParentOnInitialPrompt?: boolean; workspaceRole?: "main" },
  ): Promise<CreatedAgent> {
    const sideChat = msg.sideChatFromAgentId !== undefined;
    if (sideChat) await this.preflightSideChat(msg, options?.workspaceRole);
    const callerAgent = await this.preflightAgentWorkspace(msg);
    resolveAgentCreationBackground(msg.background, callerAgent !== null);
    const forkedTimelineRows = await this.readForkedTimeline(msg.forkFrom, sideChat);
    const prepared = { callerAgent, forkedTimelineRows };
    if (!sideChat || !hasInitialCreationPrompt(msg)) {
      return this.registerSessionAgent(msg, prepared, agentId, onAgentReady, options);
    }
    const id = agentId ?? uuidv4();
    const release = this.agentStorage.reserveSideChatInitialPrompt(id);
    try {
      return await this.registerSessionAgent(
        msg,
        prepared,
        id,
        async (agent) => {
          await this.agentStorage.acceptSideChatPrompt(agent.id);
          await onAgentReady?.(agent);
        },
        options,
      );
    } finally {
      release();
    }
  }

  private async registerSessionAgent(
    msg: CreateAgentRequestMessage,
    prepared: {
      callerAgent: Awaited<ReturnType<Session["preflightAgentWorkspace"]>>;
      forkedTimelineRows: Awaited<ReturnType<Session["readForkedTimeline"]>>;
    },
    agentId?: string,
    onAgentReady?: (agent: AgentSnapshotPayload) => Promise<void>,
    options?: { notifyParentOnInitialPrompt?: boolean; workspaceRole?: "main" },
  ): Promise<CreatedAgent> {
    const { callerAgent, forkedTimelineRows } = prepared;
    const {
      config,
      worktreeName,
      initialPrompt,
      clientMessageId,
      outputSchema,
      worktree,
      autoArchive,
      images,
      attachments,
      env,
    } = msg;
    this.sessionLogger.info(
      { cwd: config.cwd, provider: config.provider, worktreeName },
      `Creating agent in ${config.cwd} (${config.provider})${
        worktreeName ? ` with worktree ${worktreeName}` : ""
      }`,
    );

    let createdWorktreeForCleanup: CreatePaseoWorktreeWorkflowResult | null = null;
    let createdAgentId: string | null = null;
    let releaseWorkspace: (() => void) | undefined;
    try {
      await this.validateRequestedAgentDirectory(msg);
      this.validatePublicAgentWorkspaceIntent(msg);
      const trimmedPrompt = initialPrompt?.trim();
      const { provisionalTitle } = resolveCreateAgentTitles({
        configTitle: config.title,
        initialPrompt: trimmedPrompt,
      });

      const firstAgentContext = getFirstAgentContext(trimmedPrompt, attachments);
      const workspacePromptTitle = resolveFirstAgentPromptTitle(firstAgentContext);
      const createdWorktree = await this.createAgentLifecycleDispatch.createWorktreeForRequest({
        cwd: config.cwd,
        target: worktree,
        firstAgentContext,
        background: msg.background,
      });
      createdWorktreeForCleanup = createdWorktree;
      const resolvedIntent = await this.resolveSessionCreateAgentIntent({
        request: msg,
        callerAgent,
        createdWorktree,
        workspacePromptTitle,
      });
      await this.requireAgentDirectory(resolvedIntent.config.cwd);

      const workspaceId = resolvedIntent.intent.workspaceId;
      const workspaceRole = options?.workspaceRole;
      const createAsMain = workspaceRole === "main";
      let imageAttachments: AgentRunOptions["imageAttachments"];
      if (createAsMain) {
        releaseWorkspace = this.reserveWorkspaceMove(workspaceId);
        const workspace = await this.requireMoveSourceWorkspace(workspaceId);
        imageAttachments = await this.persistTopicPromptImages(
          workspace.topic ? images : undefined,
        );
      }
      const { snapshot, liveSnapshot, initialPromptStarted } = await createAgentCommand(
        {
          serverId: this.serverId,
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          finishSubscriptions: this.finishSubscriptions,
          logger: this.sessionLogger,
          paseoHome: this.paseoHome,
          worktreesRoot: this.worktreesRoot,
          providerSnapshotManager: this.providerSnapshotManager,
          initialPromptReceipts: createAsMain ? this.messageReceipts : undefined,
        },
        {
          kind: "session",
          ...sessionAgentInitialPromptSource(msg),
          notifyParentOnInitialPrompt: options?.notifyParentOnInitialPrompt,
          onAgentReady: async (agent) => {
            createdAgentId = agent.id;
            if (createAsMain) {
              await this.createDefaultMainResidents(agent.id, workspaceId);
            }
            await onAgentReady?.(await this.buildAgentPayload(agent));
          },
          agentId,
          config: resolvedIntent.config,
          workspaceId,
          workspaceRole,
          ...(createAsMain
            ? { profileId: getAgentProfileIdFromLabels(msg.labels) ?? undefined }
            : {}),
          background: resolvedIntent.background,
          initialPrompt,
          forkedTimelineRows,
          clientMessageId,
          outputSchema,
          images,
          imageAttachments,
          attachments,
          labels: resolvedIntent.intent.labels,
          metadata: msg.metadata,
          env,
          provisionalTitle,
          firstAgentContext,
        },
        {
          inheritParentWorkspace: Boolean(callerAgent && msg.workspaceId === undefined),
        },
      );
      releaseWorkspace?.();
      releaseWorkspace = undefined;
      createdAgentId = snapshot.id;
      // `snapshot` predates the initial prompt; subscribers keep the last state they receive.
      await this.agentUpdates.forwardLiveAgent(
        this.agentManager.getAgent(snapshot.id) ?? liveSnapshot,
      );
      if (createAsMain && initialPromptStarted) {
        await this.storeHumanTopicAnchor(
          snapshot.id,
          msg.clientMessageId,
          trimmedPrompt || undefined,
          imageAttachments,
        );
      }
      if (resolvedIntent.createdDirectoryWorkspace && trimmedPrompt) {
        this.workspaceAutoName.scheduleForDirectory(
          {
            workspaceId: resolvedIntent.intent.workspaceId,
            cwd: resolvedIntent.config.cwd,
            firstAgentContext,
          },
          { currentSelection: this.getFocusedAgentSelectionForCwd(resolvedIntent.config.cwd) },
        );
      }
      this.createAgentLifecycleDispatch.registerAutoArchiveIfRequested({
        autoArchive,
        agentId: snapshot.id,
        createdWorktree,
      });
      this.sessionLogger.info(
        { agentId: snapshot.id, provider: snapshot.provider },
        "Created agent",
      );
      return { agent: await this.buildAgentPayload(liveSnapshot), initialPromptStarted };
    } catch (error) {
      releaseWorkspace?.();
      await this.createAgentLifecycleDispatch.cleanupCreatedWorktreeAfterFailedAgentCreate({
        createdWorktree: createdWorktreeForCleanup,
        createdAgentId,
      });
      throw error;
    }
  }

  private async validateRequestedAgentDirectory(request: CreateAgentRequestMessage): Promise<void> {
    if (request.worktree || (!request.workspaceId && !request.callerAgentId)) {
      await this.requireAgentDirectory(request.config.cwd);
    }
  }

  private async requireAgentDirectory(cwd: string): Promise<void> {
    const directory = resolve(cwd);
    if (!(await this.filesystem.isDirectory(directory))) {
      throw new Error(`Working directory does not exist or is not a directory: ${directory}`);
    }
  }

  private async createDefaultMainResidents(
    mainAgentId: string,
    workspaceId: string,
  ): Promise<void> {
    for (const profile of this.daemonConfigStore.get().agentProfiles ?? []) {
      if (!profile.defaultResident) continue;
      try {
        await this.agentManager.createSilentResidentSubagent({
          parentAgentId: mainAgentId,
          expectedWorkspaceId: workspaceId,
          profileId: profile.id,
          defaultForMain: true,
        });
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, mainAgentId, profileId: profile.id },
          "Failed to create default Main Control resident",
        );
      }
    }
  }

  private async resolveSessionCreateAgentIntent(input: {
    request: CreateAgentRequestMessage;
    callerAgent: CreateAgentCaller | null;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
    workspacePromptTitle: string | null;
  }): Promise<ResolvedSessionCreateAgentIntent> {
    const { request, callerAgent, createdWorktree } = input;

    let config = request.config;
    const sideChatFromAgentId = request.sideChatFromAgentId;
    const labels = { ...request.labels };
    if (sideChatFromAgentId !== undefined) {
      for (const label of RESERVED_HIERARCHY_LABELS) delete labels[label];
      delete labels[REMOTE_CHILD_RESERVATION_LABEL];
    }

    const intent = await resolveCreateAgentIntent({
      explicitWorkspaceId: createdWorktree?.workspace.workspaceId ?? request.workspaceId,
      caller: callerAgent,
      labels,
      serverId: this.serverId,
      resolveWorkspace: async (workspaceId) => {
        if (createdWorktree?.workspace.workspaceId === workspaceId) {
          return { workspaceId, cwd: createdWorktree.workspace.cwd };
        }
        const workspace = await this.workspaceRegistry.get(workspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace ${workspaceId} not found`);
        }
        if (sideChatFromAgentId !== undefined) return { workspaceId, cwd: config.cwd };
        return {
          workspaceId,
          cwd: callerAgent?.workspaceId === workspaceId ? callerAgent.cwd : workspace.cwd,
        };
      },
      createWorkspace: async () => ({
        workspaceId: await this.workspaceProvisioning.resolveOrCreateWorkspaceIdForCreateAgent({
          createdWorktree: null,
          cwd: config.cwd,
          initialTitle: input.workspacePromptTitle,
          background: request.background,
        }),
        cwd: config.cwd,
      }),
    });
    if (sideChatFromAgentId !== undefined) {
      intent.labels[SIDE_CHAT_LABEL] = "true";
      intent.labels[SIDE_OF_AGENT_ID_LABEL] = sideChatFromAgentId;
    } else if (getParentAgentIdFromLabels(intent.labels)) {
      const reporting = request.labels?.[PARENT_REPORTING_LABEL];
      if (isUserAgentCreation(request)) {
        intent.labels[PARENT_REPORTING_LABEL] = reporting ?? EXPLICIT_PARENT_REPORTING;
      } else if (reporting === "auto" || reporting === EXPLICIT_PARENT_REPORTING) {
        intent.labels[PARENT_REPORTING_LABEL] = reporting;
      } else if (request.forkFrom) {
        // An explicitly agent-originated fork also stores a timeline prefix.
        intent.labels[PARENT_REPORTING_LABEL] = "auto";
      }
    }
    config = { ...config, cwd: intent.cwd };

    return {
      config,
      intent,
      background: request.background ?? false,
      createdDirectoryWorkspace: !createdWorktree && !request.workspaceId && !callerAgent,
    };
  }

  private async handleResumeAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "resume_agent_request" }>,
  ): Promise<void> {
    const { handle, overrides, requestId } = msg;
    if (!handle) {
      this.sessionLogger.warn("Resume request missing persistence handle");
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: "Unable to resume agent: missing persistence handle",
            code: "agent_resume_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: "Unable to resume agent: missing persistence handle",
        },
      });
      return;
    }
    this.sessionLogger.info(
      { sessionId: handle.sessionId, provider: handle.provider },
      `Resuming agent ${handle.sessionId} (${handle.provider})`,
    );
    try {
      const matched = await this.unarchiveAgentByHandle(handle);
      const effectiveOverrides = matched
        ? { ...buildConfigOverrides(matched.record), ...overrides }
        : overrides;
      let snapshot: ManagedAgent;
      try {
        snapshot = await this.agentManager.resumeAgentFromPersistence(
          handle,
          effectiveOverrides,
          undefined,
          { workspaceId: matched?.record.workspaceId },
        );
      } catch (error) {
        if (matched?.didUnarchive && matched.originalArchivedAt) {
          await this.agentManager.restoreArchivedSnapshot(
            matched.record.id,
            matched.originalArchivedAt,
            matched.previousTopicMainWorkspaceId,
          );
        }
        throw error;
      }
      await unarchiveAgentState(this.agentStorage, this.agentManager, snapshot.id);
      await this.agentManager.hydrateTimelineFromProvider(snapshot.id);
      await this.agentUpdates.forwardLiveAgent(snapshot);
      const timelineSize = this.agentManager.getTimeline(snapshot.id).length;
      if (requestId) {
        const agentPayload = await this.buildAgentPayload(snapshot);
        this.emit({
          type: "status",
          payload: {
            status: "agent_resumed",
            agentId: snapshot.id,
            requestId,
            timelineSize,
            agent: agentPayload,
          },
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error }, "Failed to resume agent");
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: message,
            code: "agent_resume_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to resume agent: ${message}`,
        },
      });
    }
  }

  private async handleImportAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "import_agent_request" }>,
  ): Promise<void> {
    const normalized = normalizeImportAgentRequest(msg);
    if ("error" in normalized) {
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: msg.requestId,
          error: normalized.error,
        },
      });
      return;
    }
    const { provider, providerHandleId, requestId } = normalized;
    this.sessionLogger.info(
      { providerHandleId, provider },
      `Importing agent ${providerHandleId} (${provider})`,
    );

    try {
      this.assertWorkspaceCreationAllowed();
      if (this.hasRemoteCreationParent(normalized.labels)) {
        throw new Error(AGENT_WORKSPACE_CREATION_ERROR);
      }
      if (
        Object.hasOwn(normalized.labels ?? {}, SIDE_CHAT_LABEL) ||
        Object.hasOwn(normalized.labels ?? {}, SIDE_OF_AGENT_ID_LABEL)
      ) {
        throw new SessionRequestError("invalid_request", "Side chat labels are assigned by Paseo.");
      }
      if (!normalized.cwd) {
        throw new Error("Import requires cwd from the selected provider session");
      }
      const { snapshot, timelineSize, createdWorkspace } = await importProviderSession({
        request: normalized,
        workspaceProvisioning: this.workspaceProvisioning,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      if (createdWorkspace) {
        await this.registerWorkspaceForImportedAgent(createdWorkspace);
      }
      const agentPayload = await this.buildAgentPayload(snapshot);
      this.emit({
        type: "status",
        payload: {
          status: "agent_resumed",
          agentId: snapshot.id,
          requestId,
          timelineSize,
          agent: agentPayload,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sessionLogger.error({ err: error }, "Failed to import agent");
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId,
          error: message,
        },
      });
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to import agent: ${message}`,
        },
      });
    }
  }

  private async handleRefreshAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "refresh_agent_request" }>,
  ): Promise<void> {
    const { agentId, requestId } = msg;
    this.sessionLogger.info({ agentId }, `Refreshing agent ${agentId}`);

    try {
      await this.restoreOwningWorkspaceForLegacyAgentRefresh(agentId);
      await unarchiveAgentState(this.agentStorage, this.agentManager, agentId);
      let snapshot: ManagedAgent;
      const existing = this.agentManager.getAgent(agentId);
      if (existing) {
        await this.interruptAgentIfRunning(agentId);
        snapshot = await this.agentManager.reloadAgentSession(agentId, undefined, {
          rehydrateFromDisk: true,
        });
      } else {
        // The loader can open a fresh provider session from the stored config when no handle exists.
        // Share the loader's per-agent in-flight operation with timeline fetches.
        // Unarchiving publishes the record before provider resume finishes, so
        // the agent pane can otherwise race this request and resume it twice.
        snapshot = await ensureAgentLoaded(agentId, {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          broadcastTimeline: true,
          logger: this.sessionLogger,
        });
      }
      await this.agentManager.hydrateTimelineFromProvider(agentId, { broadcast: true });
      await this.agentUpdates.forwardLiveAgent(snapshot);
      const timelineSize = this.agentManager.getTimeline(agentId).length;
      if (requestId) {
        this.emit({
          type: "status",
          payload: {
            status: "agent_refreshed",
            agentId,
            requestId,
            timelineSize,
          },
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error, agentId }, `Failed to refresh agent ${agentId}`);
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: message,
            code: error instanceof WorktreeRequestError ? error.code : "agent_refresh_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to refresh agent: ${message}`,
        },
      });
    }
  }

  private async handleCancelAgentRequest(agentId: string, requestId?: string): Promise<void> {
    this.sessionLogger.info({ agentId }, `Cancel request received for agent ${agentId}`);

    try {
      await cancelAgentRunCommand(
        { agentManager: this.agentManager, logger: this.sessionLogger },
        agentId,
      );
      if (requestId) {
        const agent = this.agentManager.getAgent(agentId);
        const payload = agent ? await this.buildAgentPayload(agent) : null;
        this.emit({
          type: "cancel_agent_response",
          payload: {
            requestId,
            agentId,
            agent: payload,
            error: null,
          },
        });
      }
    } catch (error) {
      if (requestId) {
        this.sessionLogger.error(
          { err: error, agentId },
          `Failed to cancel running agent on request for agent ${agentId}`,
        );
        const agent = this.agentManager.getAgent(agentId);
        const payload = agent ? await this.buildAgentPayload(agent) : null;
        this.emit({
          type: "cancel_agent_response",
          payload: {
            requestId,
            agentId,
            agent: payload,
            error: errorToFriendlyMessage(error),
          },
        });
      } else {
        this.handleAgentRunError(agentId, error, "Failed to cancel running agent on request");
      }
    }
  }

  private async handleAgentRewindRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.rewind.request" }>,
    source?: object,
  ): Promise<void> {
    if (this.rewindInitiators.has(msg.agentId)) {
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: false,
            error: "Agent rewind is already active",
          },
        },
        source,
      );
      return;
    }
    try {
      this.rewindInitiators.set(msg.agentId, source);
      await this.agentManager.rewind(msg.agentId, msg.messageId, msg.mode);
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: true,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: false,
            error: error instanceof Error ? error.message : "Failed to rewind agent",
          },
        },
        source,
      );
    } finally {
      this.rewindInitiators.delete(msg.agentId);
    }
  }

  private async handleAgentRewindCheckpointRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type:
          | "agent.rewind.checkpoint.get.request"
          | "agent.rewind.checkpoint.diff.get.request"
          | "agent.rewind.checkpoint.restore.request"
          | "agent.rewind.checkpoint.retry_files.request";
      }
    >,
    source?: object,
  ): Promise<void> {
    const { requestId, agentId } = msg;
    const base = { requestId, agentId };
    const restore = msg.type === "agent.rewind.checkpoint.restore.request";
    const publishTimeline = restore && msg.mode === "both";
    let registered = false;
    try {
      if (publishTimeline) {
        if (this.rewindInitiators.has(agentId)) throw new Error("Agent rewind is already active");
        this.rewindInitiators.set(agentId, source);
        registered = true;
      }
      switch (msg.type) {
        case "agent.rewind.checkpoint.diff.get.request": {
          const result = await this.agentManager.getRewindCheckpointDiff(msg);
          this.emitForSource(
            {
              type: "agent.rewind.checkpoint.diff.get.response",
              payload: { ...base, ok: true, error: null, result },
            },
            source,
          );
          break;
        }
        case "agent.rewind.checkpoint.get.request": {
          const result = msg.pendingFiles
            ? await this.agentManager.getAgentRewindFileRecovery(agentId)
            : await this.agentManager.getRewindCheckpoint(msg);
          this.emitForSource(
            {
              type: "agent.rewind.checkpoint.get.response",
              payload: { ...base, ok: true, error: null, ...result },
            },
            source,
          );
          break;
        }
        case "agent.rewind.checkpoint.restore.request":
        case "agent.rewind.checkpoint.retry_files.request": {
          const result =
            msg.type === "agent.rewind.checkpoint.restore.request"
              ? await this.agentManager.restoreRewindCheckpoint(msg)
              : await this.agentManager.retryRewindFiles(msg);
          const type = restore
            ? "agent.rewind.checkpoint.restore.response"
            : "agent.rewind.checkpoint.retry_files.response";
          this.emitForSource(
            {
              type,
              payload: {
                ...base,
                ok: result.operation.status === "files_restored",
                ...result,
              },
            },
            source,
          );
          break;
        }
      }
    } catch (error) {
      const type = {
        "agent.rewind.checkpoint.get.request": "agent.rewind.checkpoint.get.response",
        "agent.rewind.checkpoint.diff.get.request": "agent.rewind.checkpoint.diff.get.response",
        "agent.rewind.checkpoint.restore.request": "agent.rewind.checkpoint.restore.response",
        "agent.rewind.checkpoint.retry_files.request":
          "agent.rewind.checkpoint.retry_files.response",
      } as const;
      this.emitForSource(
        {
          type: type[msg.type],
          payload: {
            ...base,
            ok: false,
            error: getErrorMessageOr(error, "Checkpoint rewind failed"),
          },
        },
        source,
      );
    } finally {
      if (registered) this.rewindInitiators.delete(agentId);
    }
  }

  private deliverTimelineReplacement(
    { agentId, epoch }: Extract<AgentManagerEvent, { type: "timeline_replacement" }>,
    initiatingSource?: object,
  ): void {
    if (!this.onMessageToSource) {
      if (
        !this.supports(CLIENT_CAPS.timelineReplacementInvalidation) &&
        (!this.supports(CLIENT_CAPS.selectiveAgentTimeline) ||
          [...this.timelineSubscriptions.values()].some(({ agentIds }) => agentIds.has(agentId)))
      ) {
        const agent = this.agentManager.getAgent(agentId);
        if (agent) {
          const { rows } = this.agentManager.fetchTimeline(agentId, { limit: 0 });
          this.emitReconstructedTimelineRows(agentId, agent.provider, rows, epoch);
        }
      }
      return;
    }

    if (this.clientSources.size === 0) return;

    // COMPAT(timelineReplacementInvalidation): added in v0.5.0, remove reconstructed replay after 2027-02-21.
    const replaySources = new Set<object>();
    for (const subscription of this.timelineSubscriptions.values()) {
      const source = subscription.owner.source;
      if (!subscription.agentIds.has(agentId)) continue;
      const modern = this.delivery.isModern(source);
      if (modern || this.supportsForSource(CLIENT_CAPS.timelineReplacementInvalidation, source)) {
        if (modern || source !== initiatingSource) {
          subscription.owner.emit({
            type: "agent.timeline.replacement",
            payload: { agentId, epoch },
          });
        }
      } else {
        replaySources.add(source);
      }
    }
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        !this.delivery.isModern(source) &&
        !capabilities.has(CLIENT_CAPS.selectiveAgentTimeline) &&
        !capabilities.has(CLIENT_CAPS.timelineReplacementInvalidation)
      ) {
        replaySources.add(source);
      }
    }
    if (replaySources.size === 0) return;
    const agent = this.agentManager.getAgent(agentId);
    if (!agent) return;
    const { rows } = this.agentManager.fetchTimeline(agentId, { limit: 0 });
    for (const source of replaySources) {
      this.emitReconstructedTimelineRows(agentId, agent.provider, rows, epoch, source);
    }
  }

  private emitReconstructedTimelineRows(
    agentId: string,
    provider: ManagedAgent["provider"],
    rows: AgentTimelineFetchResult["rows"],
    epoch: string,
    source?: object,
  ): void {
    for (const row of rows) {
      if (!this.supportsTimelineItem(row.item, source)) {
        continue;
      }
      const event = serializeAgentStreamEvent({
        type: "timeline",
        provider,
        item: row.item,
        ...(row.turnId ? { turnId: row.turnId } : {}),
        timestamp: row.timestamp,
      });
      if (!event) continue;
      this.emitForSource(
        {
          type: "agent_stream",
          payload: { agentId, event, timestamp: row.timestamp, seq: row.seq, epoch },
        },
        source,
      );
    }
  }

  private isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(candidatePath);
    if (resolvedCandidate === resolvedRoot) {
      return true;
    }
    return resolvedCandidate.startsWith(resolvedRoot + sep);
  }

  /**
   * Handle clearing agent attention flag
   */
  private async handleClearAgentAttention(
    agentId: string | string[],
    requestId?: string,
    teamConclusion?: { workspaceId: string; attentionTimestamp: string },
  ): Promise<void> {
    const agentIds = Array.isArray(agentId) ? agentId : [agentId];

    try {
      for (const id of agentIds) {
        if (!this.agentManager.getAgent(id) && !(await this.agentStorage.get(id))) {
          throw new Error(`Agent not found: ${id}`);
        }
      }
      if (teamConclusion) {
        if (typeof agentId !== "string") return;
        await this.agentManager.clearVisibleFinishedSessionAttention(agentId, teamConclusion);
      } else {
        await Promise.all(agentIds.map((id) => this.agentManager.clearAgentAttention(id)));
      }
      if (requestId) {
        const agents = (
          await Promise.all(
            agentIds.map(async (id) => {
              const agent = this.agentManager.getAgent(id);
              return agent ? this.buildAgentPayload(agent) : null;
            }),
          )
        ).filter((payload): payload is NonNullable<typeof payload> => payload !== null);
        this.emit({
          type: "clear_agent_attention_response",
          payload: {
            requestId,
            agentId,
            agents,
          },
        });
      }
    } catch (error) {
      this.sessionLogger.error({ err: error, agentIds }, "Failed to clear agent attention");
      // Don't throw - this is not critical
    }
  }

  /**
   * Handle client heartbeat for activity tracking
   */
  private handleClientHeartbeat(msg: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    focusedTerminalId?: string | null;
    lastActivityAt: string;
    appVisible: boolean;
    appVisibilityChangedAt?: string;
  }): void {
    const focusedTerminalId = msg.focusedTerminalId?.trim() || null;
    const appVisibilityChangedAt = msg.appVisibilityChangedAt
      ? new Date(msg.appVisibilityChangedAt)
      : new Date(msg.lastActivityAt);
    const metadata = this.currentClientMetadata();
    metadata.activity = {
      deviceType: msg.deviceType,
      focusedAgentId: msg.focusedAgentId,
      focusedTerminalId,
      lastActivityAt: new Date(msg.lastActivityAt),
      appVisible: msg.appVisible,
      appVisibilityChangedAt,
    };
    if (msg.appVisible && focusedTerminalId) {
      void this.clearFocusedTerminalAttention(focusedTerminalId);
    }
    if (metadata.pushToken) {
      this.pushNotifications.renew(metadata.pushToken);
    }
  }

  private async clearFocusedTerminalAttention(terminalId: string): Promise<void> {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return;
    }
    try {
      await terminalManager.clearTerminalAttention(terminalId);
    } catch (error) {
      this.sessionLogger.warn({ err: error, terminalId }, "Failed to clear terminal attention");
    }
  }

  /**
   * Handle push token registration
   */
  private handleRegisterPushToken(token: string): void {
    this.currentClientMetadata().pushToken = token;
    this.pushNotifications.renew(token);
    this.sessionLogger.info("Registered push token");
  }

  /**
   * Handle list commands request for an agent
   */
  private async handleListCommandsRequest(
    msg: Extract<SessionInboundMessage, { type: "list_commands_request" }>,
  ): Promise<void> {
    const { agentId, requestId, draftConfig } = msg;
    this.sessionLogger.debug(
      { agentId, draftConfig },
      `Handling list commands request for agent ${agentId}`,
    );

    try {
      const allowLaunch = this.allowsPermission("workspace.write");
      const existing = this.agentManager.getAgent(agentId);
      const stored = existing ? null : await this.agentStorage.get(agentId);
      if (stored && (await this.agentManager.isSilentTopicSeat(stored))) {
        this.emit({
          type: "list_commands_response",
          payload: { agentId, commands: [], error: null, requestId },
        });
        return;
      }
      const agent =
        allowLaunch && (existing || (stored && !stored.archivedAt))
          ? await this.loadAgentForRead(agentId)
          : existing;

      if (stored && !agent && !stored.archivedAt) {
        this.emit({
          type: "list_commands_response",
          payload: { agentId, commands: [], error: null, requestId },
        });
        return;
      }

      if (agent?.session?.listCommands) {
        const commands = dedupeSlashCommands(
          await agent.session.listCommands({
            allowLaunch: allowLaunch && this.canLaunchProviderForRead(agent.provider),
          }),
        );
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands,
            error: null,
            requestId,
          },
        });
        return;
      }

      if (!agent && draftConfig) {
        const commands = await this.listDraftCommands(draftConfig, allowLaunch);
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands,
            error: null,
            requestId,
          },
        });
        return;
      }

      this.emit({
        type: "list_commands_response",
        payload: {
          agentId,
          commands: [],
          error: agent ? `Agent does not support listing commands` : `Agent not found: ${agentId}`,
          requestId,
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error, agentId, draftConfig }, "Failed to list commands");
      this.emit({
        type: "list_commands_response",
        payload: {
          agentId,
          commands: [],
          error: getErrorMessage(error),
          requestId,
        },
      });
    }
  }

  private async listDraftCommands(
    draftConfig: NonNullable<
      Extract<SessionInboundMessage, { type: "list_commands_request" }>["draftConfig"]
    >,
    allowLaunch: boolean,
  ) {
    if (!allowLaunch || !this.canLaunchProviderForRead(draftConfig.provider)) return [];
    const sessionConfig: AgentSessionConfig = {
      provider: draftConfig.provider,
      cwd: expandTilde(draftConfig.cwd),
      ...(draftConfig.modeId ? { modeId: draftConfig.modeId } : {}),
      ...(draftConfig.model ? { model: draftConfig.model } : {}),
      ...(draftConfig.thinkingOptionId ? { thinkingOptionId: draftConfig.thinkingOptionId } : {}),
    };
    return dedupeSlashCommands(await this.agentManager.listDraftCommands(sessionConfig));
  }

  /**
   * Handle agent permission response from user
   */
  private async handleAgentPermissionResponse(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<void> {
    const source = this.delivery.currentSource;
    const assertCurrent = this.captureWorkspaceWrite(source);
    const authorize = () => {
      try {
        assertCurrent();
        return true;
      } catch {
        return false;
      }
    };
    try {
      await respondToAgentPermission({
        agentManager: this.agentManager,
        agentId,
        requestId,
        response,
        logger: this.sessionLogger,
        owner: this.getHostSourceId(),
        authorize,
      });
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09.
      // Legacy clients consume the single domain resolution; modern request outcomes
      // are independent of whether this socket (or its logical Session) observes it.
      if (this.delivery.isModern(this.delivery.currentSource)) {
        this.delivery.reply({
          type: "agent_permission_resolved",
          payload: { agentId, requestId, resolution: response },
        });
      }
    } catch (error) {
      const settlement = await this.agentManager.readTopicPermissionSettlement(agentId, requestId);
      if (this.delivery.isModern(source)) {
        if (settlement?.state === "resolved" && settlement.decision && authorize()) {
          this.delivery.reply({
            type: "agent_permission_resolved",
            payload: { agentId, requestId, resolution: { behavior: settlement.decision } },
          });
          return;
        }
        const expired =
          settlement?.state === "expired" ||
          (error instanceof PermissionResponseAdmissionError &&
            error.code === "permission_response_expired");
        const rejected =
          error instanceof PermissionResponseAdmissionError &&
          error.code === "permission_response_rejected";
        if (expired || rejected || settlement) {
          let code: PermissionResponseAdmissionError["code"] | undefined;
          let detail = "Permission response has not been confirmed.";
          if (expired) {
            code = "permission_response_expired";
            detail = "Permission request expired.";
          } else if (rejected) {
            code = error.code;
            detail = error.message;
          }
          this.delivery.reply({
            type: "rpc_error",
            payload: {
              requestId,
              requestType: "agent_permission_response",
              code,
              error: detail,
            },
          });
          return;
        }
      }
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "Failed to respond to permission",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to respond to permission: ${getErrorMessage(error)}`,
        },
      });
      throw error;
    }
  }

  private async handleDirectorySuggestionsRequest(msg: DirectorySuggestionsRequest): Promise<void> {
    const { query, limit, requestId, cwd, includeFiles, includeDirectories, matchMode } = msg;

    try {
      const workspaceCwd = cwd?.trim();
      const searchesWorkspace = Boolean(workspaceCwd);
      const homeRoot = process.env.HOME ?? homedir();
      // readdir on TCC-protected folders under ~/Library blocks forever for a process that cannot
      // show a consent prompt, and each blocked call holds a libuv threadpool thread.
      const excludedDiscoveryPaths =
        !searchesWorkspace && process.platform === "darwin" ? [join(homeRoot, "Library")] : [];
      const entries = await searchDirectoryEntries({
        root: workspaceCwd ? expandTilde(workspaceCwd) : homeRoot,
        query,
        pathFormat: searchesWorkspace ? "relative" : "absolute",
        pathQueryPolicy: searchesWorkspace ? "slashes" : "rooted",
        blankQueryBehavior: searchesWorkspace ? "children" : "none",
        rootAliases: searchesWorkspace ? [] : ["~"],
        traversableHiddenDirectoryNames: searchesWorkspace
          ? WORKSPACE_SEARCH_HIDDEN_DIRECTORIES
          : [],
        confidentResultScanThreshold: searchesWorkspace ? undefined : 5_000,
        respectGitIgnore: searchesWorkspace,
        excludedDiscoveryPaths,
        includeFiles,
        includeDirectories,
        matchMode,
        limit,
      });
      const directories = entries
        .filter((entry) => entry.kind === "directory")
        .map((entry) => entry.path);
      this.emit({
        type: "directory_suggestions_response",
        payload: {
          directories,
          entries,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.emit({
        type: "directory_suggestions_response",
        payload: {
          directories: [],
          entries: [],
          error: error instanceof Error ? error.message : String(error),
          requestId,
        },
      });
    }
  }

  private async handlePaseoWorktreeListRequest(
    msg: Extract<SessionInboundMessage, { type: "paseo_worktree_list_request" }>,
  ): Promise<void> {
    return handleWorktreeListRequest(
      {
        emit: (message) => this.emit(message),
        paseoHome: this.paseoHome,
        workspaceGitService: this.workspaceGitService,
      },
      msg,
    );
  }

  private async handlePaseoWorktreeArchiveRequest(
    msg: Extract<SessionInboundMessage, { type: "paseo_worktree_archive_request" }>,
  ): Promise<void> {
    return handleWorktreeArchiveRequest(
      {
        paseoHome: this.paseoHome,
        paseoWorktreesBaseRoot: this.worktreesRoot,
        worktreeManagers: this.pluginRuntime,
        workspaceArchiveOperations: this.workspaceArchiveOperations,
        github: this.github,
        workspaceGitService: this.workspaceGitService,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
        listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
        archiveWorkspaceRecord: (workspaceId, archivedAt) =>
          this.archiveWorkspaceRecord(workspaceId, archivedAt),
        emit: (message) => this.emit(message),
        emitWorkspaceUpdatesForWorkspaceIds: this.publishWorkspaceArchiveUpdates,
        markWorkspaceArchiving: (workspaceIds, archivingAt) =>
          this.markWorkspaceArchiving(workspaceIds, archivingAt),
        clearWorkspaceArchiving: (workspaceIds) => this.clearWorkspaceArchiving(workspaceIds),
        killTerminalsForWorkspace: (workspaceId) =>
          this.terminalController.killTerminalsForWorkspace(workspaceId),
        assertWorkspaceAutomationAllowed: (workspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
        isCheckoutUntrusted: (checkoutPath) =>
          isCheckoutUntrusted(this.workspaceRegistry, checkoutPath),
        sessionLogger: this.sessionLogger,
      },
      msg,
    );
  }

  private async listTerminalActivityContributions(): Promise<
    Array<{ cwd: string; workspaceId?: string; activity: TerminalActivity | null }>
  > {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return [];
    }
    const directories = terminalManager.listDirectories();
    const terminalsByDirectory = await Promise.all(
      directories.map((cwd) => terminalManager.getTerminals(cwd)),
    );
    return terminalsByDirectory.flat().map((session) => {
      const contribution: { cwd: string; workspaceId?: string; activity: TerminalActivity | null } =
        {
          cwd: session.cwd,
          activity: session.getActivity(),
        };
      if (session.workspaceId) {
        contribution.workspaceId = session.workspaceId;
      }
      return contribution;
    });
  }

  /**
   * Build the current agent list payload (live + persisted), optionally filtered by labels.
   */
  private listAgentPayloads(
    filter?: Parameters<AgentDirectory["list"]>[0],
  ): Promise<AgentSnapshotPayload[]> {
    return this.agentDirectory.list(filter);
  }

  private async listWorkspaceMoveVisibleRecords(
    workspaceIds?: Iterable<string>,
    filter?: { includeArchived?: boolean },
  ): Promise<StoredAgentRecord[]> {
    const requested = workspaceIds ? new Set(workspaceIds) : undefined;
    const before = this.agentManager.getStoredWorkspaceMoveSnapshots();
    const records = requested
      ? await this.agentStorage.listByWorkspaces(requested, filter)
      : await this.agentStorage.listActive(filter);
    const staged = new Map([...this.agentManager.getStoredWorkspaceMoveSnapshots(), ...before]);
    if (!staged.size) return records;
    return [
      ...records.filter(({ id }) => !staged.has(id)),
      ...[...staged.values()].filter(
        (record) =>
          (filter?.includeArchived || !record.archivedAt) &&
          (!requested || requested.has(record.workspaceId ?? "")),
      ),
    ];
  }

  private async resolveAgentIdentifier(
    identifier: string,
  ): Promise<{ ok: true; agentId: string } | { ok: false; notFound: boolean; error: string }> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      return { ok: false, notFound: false, error: "Agent identifier cannot be empty" };
    }

    // An internal agent, live or recently archived, is addressable by its exact
    // id and nothing else: the caller that created it holds the id, and no
    // listing ever includes it.
    if (this.agentManager.getAgent(trimmed) || this.agentManager.getRetiredInternalAgent(trimmed)) {
      return { ok: true, agentId: trimmed };
    }

    // Explicit identifier resolution admits archived agents by ID prefix.
    const stored = await this.agentStorage.listAll();
    const storedRecords = stored.filter((record) => !record.internal);
    const knownIds = new Set<string>();
    for (const record of storedRecords) {
      knownIds.add(record.id);
    }
    for (const agent of this.agentManager.listAgents()) {
      knownIds.add(agent.id);
    }

    if (knownIds.has(trimmed)) {
      return { ok: true, agentId: trimmed };
    }

    // A complete agent ID names one agent. When none has it, no prefix or
    // title answers for it, so a command never acts on a different agent.
    if (FULL_AGENT_ID_PATTERN.test(trimmed)) {
      return { ok: false, notFound: true, error: `Agent not found: ${trimmed}` };
    }

    const prefixMatches = Array.from(knownIds).filter((id) => id.startsWith(trimmed));
    if (prefixMatches.length === 1) {
      return { ok: true, agentId: prefixMatches[0] };
    }
    if (prefixMatches.length > 1) {
      return {
        ok: false,
        notFound: false,
        error: `Agent identifier "${trimmed}" is ambiguous (${prefixMatches
          .slice(0, 5)
          .map((id) => id.slice(0, 8))
          .join(", ")}${prefixMatches.length > 5 ? ", …" : ""})`,
      };
    }

    const titleMatches = storedRecords.filter((record) => record.title === trimmed);
    if (titleMatches.length === 1) {
      return { ok: true, agentId: titleMatches[0].id };
    }
    if (titleMatches.length > 1) {
      return {
        ok: false,
        notFound: false,
        error: `Agent title "${trimmed}" is ambiguous (${titleMatches
          .slice(0, 5)
          .map((r) => r.id.slice(0, 8))
          .join(", ")}${titleMatches.length > 5 ? ", …" : ""})`,
      };
    }

    return { ok: false, notFound: true, error: `Agent not found: ${trimmed}` };
  }

  /**
   * An agent that is no longer live, in its settled form: the retained snapshot
   * of a recently archived internal agent, else its stored record. Null when
   * neither exists, and for a stored internal record, which is never served.
   */
  private async readSettledAgent(
    agentId: string,
    forCompletion = false,
  ): Promise<{ record: StoredAgentRecord; lastMessage: string | null } | null> {
    const retired = this.agentManager.getRetiredInternalAgent(agentId);
    const record = retired?.record ?? (await this.agentStorage.get(agentId));
    if (!record || (!retired && record.internal)) {
      return null;
    }
    const unknownFailedTurn =
      forCompletion &&
      record.attentionReason !== "permission" &&
      (record.lastStatus === "error" ||
        (record.lastStatus === "closed" && Boolean(record.lastError)));
    if (unknownFailedTurn) return { record, lastMessage: null };
    if (retired) return { record, lastMessage: retired.lastMessage };
    return { record, lastMessage: await this.agentManager.getLastAssistantMessage(agentId) };
  }

  private async getAgentPayloadById(agentId: string): Promise<AgentSnapshotPayload | null> {
    const live = this.agentManager.getAgent(agentId);
    if (live) {
      const payload = await this.buildAgentPayload(live);
      return this.isProviderVisibleToClient(payload.provider) ? payload : null;
    }

    const settled = await this.readSettledAgent(agentId);
    if (!settled) {
      return null;
    }
    const payload = this.buildStoredAgentPayload(settled.record);
    return this.isProviderVisibleToClient(payload.provider) ? payload : null;
  }

  private async resolveDelegationRootWorkspaceId(agentId: string): Promise<string | null> {
    const seen = new Set<string>();
    let currentAgentId = agentId;

    while (true) {
      if (seen.has(currentAgentId)) {
        return null;
      }
      seen.add(currentAgentId);

      const live = this.agentManager.getAgent(currentAgentId);
      const source = live ?? (await this.agentStorage.get(currentAgentId));
      if (!source) {
        return null;
      }
      if ("archivedAt" in source && source.archivedAt) {
        return null;
      }

      const parentAgentId = getParentAgentIdFromLabels(source.labels);
      if (!parentAgentId) {
        return source.workspaceId ?? null;
      }
      currentAgentId = parentAgentId;
    }
  }

  private async buildActiveProjectPlacementsByWorkspaceId(): Promise<
    Map<string, ProjectPlacementPayload>
  > {
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.workspaceRegistry.listActive(),
      this.projectRegistry.list(),
    ]);
    const activeProjects = new Map(
      persistedProjects
        .filter((project) => !project.archivedAt)
        .map((project) => [project.projectId, project] as const),
    );
    const placementsByWorkspaceId = new Map<string, ProjectPlacementPayload>();

    const pairs = persistedWorkspaces.flatMap((workspace) => {
      if (workspace.archivedAt) return [];
      const project = activeProjects.get(workspace.projectId);
      if (!project) return [];
      return [{ workspace, project }];
    });
    const placements = await Promise.all(
      pairs.map(({ workspace, project }) =>
        this.buildProjectPlacementForWorkspace(workspace, project),
      ),
    );
    for (let i = 0; i < pairs.length; i += 1) {
      placementsByWorkspaceId.set(pairs[i].workspace.workspaceId, placements[i]);
    }

    return placementsByWorkspaceId;
  }

  private async collectFetchAgentsEntries(params: {
    candidates: AgentSnapshotPayload[];
    limit: number;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    filter: AgentUpdatesFilter | undefined;
    archiveScope: AgentHistoryArchiveScope;
    search?: string;
    searchScope?: AgentHistorySearchScope;
  }): Promise<FetchAgentsResponseEntry[]> {
    const { candidates, limit, getPlacement, filter, archiveScope, search, searchScope } = params;
    const matchedEntries: FetchAgentsResponseEntry[] = [];
    const batchSize = 25;
    for (
      let start = 0;
      start < candidates.length && matchedEntries.length <= limit;
      start += batchSize
    ) {
      const batch = candidates.slice(start, start + batchSize);
      const batchEntries = await Promise.all(
        batch.map(async (agent) => {
          const project = await getPlacement(agent.workspaceId);
          return project ? { agent, project } : null;
        }),
      );
      for (const entry of batchEntries) {
        if (!entry) {
          continue;
        }
        if (archiveScope !== "all") {
          const archived =
            entry.agent.archivedAt != null || entry.project.workspaceArchivedAt != null;
          if (archived !== (archiveScope === "archived")) continue;
        }
        if (
          !matchesAgentUpdatesFilter({
            agent: entry.agent,
            project: entry.project,
            filter,
          })
        ) {
          continue;
        }
        if (search && !matchesAgentHistoryQuery(search, entry, searchScope ?? "all")) continue;
        matchedEntries.push(entry);
        if (matchedEntries.length > limit) {
          break;
        }
      }
    }
    return matchedEntries;
  }

  private async collectAgentHistoryAncestors(params: {
    pagedEntries: FetchAgentsResponseEntry[];
    agents: AgentSnapshotPayload[];
    backgroundVisibility: BackgroundVisibility;
  }): Promise<FetchAgentsResponseEntry[]> {
    const { pagedEntries, agents, backgroundVisibility } = params;
    const serverId = this.serverId ?? "";
    const snapshots = new Map<string, AgentSnapshotPayload | null>(
      agents.map((agent) => [agent.id, agent]),
    );
    const includedIds = new Set(pagedEntries.map(({ agent }) => agent.id));
    const ancestors: FetchAgentsResponseEntry[] = [];

    const getParent = async (
      id: string,
      workspaceId: string,
    ): Promise<AgentSnapshotPayload | null> => {
      const cached = snapshots.get(id);
      if (cached !== undefined) return cached?.workspaceId === workspaceId ? cached : null;

      const live = this.agentManager.getAgent(id);
      const stored = live ? null : await this.agentStorage.get(id);
      const source = live ?? stored;
      if (source && source.workspaceId !== workspaceId) return null;

      let parent: AgentSnapshotPayload | null = null;
      if (
        source &&
        this.isProviderVisibleToClient(source.provider) &&
        (await this.agentDirectory.includes(source, backgroundVisibility))
      ) {
        if (live) parent = await this.buildAgentPayload(live);
        else if (stored) parent = this.buildStoredAgentPayload(stored);
      }
      snapshots.set(id, parent);
      return parent;
    };

    for (const { agent, project } of pagedEntries) {
      const seen = new Set([agent.id]);
      let current = agent;
      while (current.workspaceId) {
        const address = getParentAddressFromLabels(current.labels, serverId);
        if (!address || address.serverId !== serverId || seen.has(address.agentId)) break;

        const parent = await getParent(address.agentId, current.workspaceId);
        if (!parent) break;

        seen.add(parent.id);
        if (!includedIds.has(parent.id)) {
          ancestors.push({ agent: parent, project });
          includedIds.add(parent.id);
        }
        current = parent;
      }
    }
    return ancestors;
  }

  /**
   * Inclusive discovery for the requesting source. Exact-ID reads never pass through this.
   * COMPAT(backgroundAgents): added in v0.15.0, remove after 2027-05-03 once client floor
   * >= v0.15.0. Sources without the capability see background workspaces' agents only.
   */
  private resolveBackgroundVisibility(
    includeBackground: boolean | undefined,
  ): BackgroundVisibility {
    if (!includeBackground) return false;
    return this.supports(CLIENT_CAPS.backgroundAgents) ? true : "workspaces";
  }

  private async listFetchAgentsEntries(
    request: AgentDirectoryRequestMessage,
    backgroundVisibility: BackgroundVisibility,
  ) {
    if (request.type === "fetch_agent_history_request") {
      const workspaces = new Map(
        (await this.workspaceRegistry.listAll()).map((workspace) => [
          workspace.workspaceId,
          workspace,
        ]),
      );
      return this.pageFetchAgentsEntries(
        request,
        backgroundVisibility,
        this.createAgentHistoryPager(workspaces, request.sort),
        request.sort,
        workspaces,
      );
    }
    return this.pageFetchAgentsEntries(
      request,
      backgroundVisibility,
      this.agentsPager,
      request.sort,
    );
  }

  private async pageFetchAgentsEntries<K extends AgentHistorySortKey>(
    request: AgentDirectoryRequestMessage,
    backgroundVisibility: BackgroundVisibility,
    pager: SortablePager<AgentSnapshotPayload, K>,
    requestedSort: SortSpec<K>[] | undefined,
    workspaces?: ReadonlyMap<string, PersistedWorkspaceRecord>,
  ): Promise<{
    entries: FetchAgentsResponseEntry[];
    ancestors?: FetchAgentsResponseEntry[];
    pageInfo: FetchAgentsResponsePageInfo;
    searchTruncated?: boolean;
  }> {
    const { archiveScope, filter, workspaceIds } = agentDirectoryArchiveOptions(request);
    const isHistory = request.type === "fetch_agent_history_request";
    const scope = request.type === "fetch_agents_request" ? request.scope : undefined;
    const sort = pager.normalizeSort(requestedSort);

    let agents = await this.listAgentPayloads({
      labels: filter?.labels,
      includeArchived: filter?.includeArchived,
      includeBackground: backgroundVisibility,
      includeUnavailablePersisted: isHistory,
      workspaceIds,
    });
    const activePlacementsByWorkspaceId =
      scope === "active" ? await this.buildActiveProjectPlacementsByWorkspaceId() : null;
    if (activePlacementsByWorkspaceId) {
      agents = agents.filter(
        (agent) =>
          !agent.archivedAt &&
          agent.workspaceId != null &&
          activePlacementsByWorkspaceId.has(agent.workspaceId),
      );
    }

    const placementByWorkspaceId = new Map<string, Promise<ProjectPlacementPayload | null>>();
    const getPlacement = (
      workspaceId: string | undefined,
    ): Promise<ProjectPlacementPayload | null> => {
      if (!workspaceId) {
        return Promise.resolve(null);
      }
      if (activePlacementsByWorkspaceId) {
        return Promise.resolve(activePlacementsByWorkspaceId.get(workspaceId) ?? null);
      }
      const existing = placementByWorkspaceId.get(workspaceId);
      if (existing) {
        return existing;
      }
      const placementPromise = this.buildProjectPlacementForWorkspaceId(
        workspaceId,
        isHistory,
        workspaces,
      );
      placementByWorkspaceId.set(workspaceId, placementPromise);
      return placementPromise;
    };

    const search = agentDirectorySearchQuery(request);
    let candidates = [...agents];
    candidates.sort((left, right) => pager.compare(left, right, sort));
    const cursorToken = request.page?.cursor;
    if (cursorToken) {
      const cursor = this.decodeAgentCursor(pager, cursorToken, sort);
      candidates = candidates.filter((agent) => pager.compareWithCursor(agent, cursor, sort) > 0);
    }

    const limit = request.page?.limit ?? 200;

    const matchedEntries = await this.collectFetchAgentsEntries({
      candidates,
      limit,
      getPlacement,
      filter,
      archiveScope,
      search,
      searchScope: isHistory ? request.searchScope : undefined,
    });

    const pagedEntries = matchedEntries.slice(0, limit);
    const hasMore = matchedEntries.length > limit;
    const nextCursor =
      hasMore && pagedEntries.length > 0
        ? pager.encode(pagedEntries[pagedEntries.length - 1].agent, sort)
        : null;
    const ancestors =
      isHistory && pagedEntries.length > 0
        ? await this.collectAgentHistoryAncestors({
            pagedEntries,
            agents,
            backgroundVisibility,
          })
        : [];

    return {
      entries: pagedEntries,
      ...(ancestors.length > 0 ? { ancestors } : {}),
      pageInfo: {
        nextCursor,
        prevCursor: request.page?.cursor ?? null,
        hasMore,
      },
    };
  }

  private readonly agentsPager = new SortablePager<
    AgentSnapshotPayload,
    FetchAgentsRequestSort["key"]
  >({
    validKeys: FETCH_AGENTS_SORT_KEYS,
    defaultSort: [{ key: "updated_at", direction: "desc" }],
    label: "fetch_agents",
    getId: (agent) => agent.id,
    getSortValue: this.getAgentSortValue,
  });

  private createAgentHistoryPager(
    workspaces: ReadonlyMap<string, PersistedWorkspaceRecord>,
    sort: readonly SortSpec<AgentHistorySortKey>[] | undefined,
  ) {
    // Finite values round-trip through the cursor's JSON and lie outside the Date range.
    const archiveDirection = sort?.find(({ key }) => key === "archived_at")?.direction;
    const unknownArchiveTime =
      archiveDirection === "asc" ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER;
    return new SortablePager<AgentSnapshotPayload, AgentHistorySortKey>({
      validKeys: FETCH_AGENT_HISTORY_SORT_KEYS,
      defaultSort: [{ key: "updated_at", direction: "desc" }],
      label: "fetch_agents",
      getId: (agent) => agent.id,
      getSortValue: (agent, key) => {
        if (key !== "archived_at") return this.getAgentSortValue(agent, key);
        const workspaceArchivedAt = agent.workspaceId
          ? workspaces.get(agent.workspaceId)?.archivedAt
          : undefined;
        for (const timestamp of [agent.archivedAt, workspaceArchivedAt, agent.updatedAt]) {
          if (timestamp == null) continue;
          const parsed = Date.parse(timestamp);
          if (!Number.isNaN(parsed)) return parsed;
        }
        return unknownArchiveTime;
      },
    });
  }

  private getAgentSortValue(
    agent: AgentSnapshotPayload,
    key: FetchAgentsRequestSort["key"],
  ): number | string {
    switch (key) {
      case "status_priority":
        return getAgentStatusPriority({
          status: agent.status,
          pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
          requiresAttention: agent.requiresAttention,
          attentionReason: agent.attentionReason ?? null,
          backgroundWork: agent.backgroundWork,
        });
      case "created_at":
        return Date.parse(agent.createdAt);
      case "updated_at":
        return Date.parse(agent.updatedAt);
      case "title":
        return agent.title?.toLocaleLowerCase() ?? "";
    }
  }

  private decodeAgentCursor<K extends AgentHistorySortKey>(
    pager: SortablePager<AgentSnapshotPayload, K>,
    token: string,
    sort: SortSpec<K>[],
  ) {
    try {
      return pager.decode(token, sort);
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private async describeWorkspaceRecord(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload> {
    const resolvedProjectRecord =
      projectRecord ?? (await this.projectRegistry.get(workspace.projectId));

    const diffStat = this.workspaceRuntimeStore.get(workspace.cwd)?.git.diffStat ?? null;

    const worktreeSlug =
      workspace.isPaseoOwnedWorktree && workspace.worktreeRoot
        ? basename(workspace.worktreeRoot)
        : undefined;
    return {
      id: workspace.workspaceId,
      projectId: workspace.projectId,
      projectDisplayName: resolvedProjectRecord
        ? resolveProjectDisplayName(resolvedProjectRecord)
        : workspace.projectId,
      projectCustomName: resolvedProjectRecord?.customName ?? null,
      projectCustomIconRevision: resolvedProjectRecord?.customIconRevision ?? null,
      projectRootPath: resolvedProjectRecord?.rootPath ?? workspace.cwd,
      workspaceDirectory: workspace.cwd,
      purpose: workspace.purpose,
      setupStatus: this.workspaceSetupObservation.status(workspace),
      worktreeSlug,
      projectKind: (resolvedProjectRecord?.kind ?? "directory") === "git" ? "git" : "non_git",
      workspaceKind: workspace.kind,
      name: resolveWorkspaceDisplayName(workspace),
      title: workspace.title,
      ...(await this.describeWorkspaceMain(workspace)),
      pinnedAt: workspace.pinnedAt,
      ...projectWorkspaceDeferral(workspace),
      ...(workspace.labels && workspace.labels.length > 0 ? { labels: workspace.labels } : {}),
      metadata: workspace.metadata,
      background: workspace.background,
      parentWorkspaceId: workspace.parentWorkspaceId,
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      createdAt: workspace.createdAt,
      diffStat,
      scripts:
        workspace.purpose === "project-main"
          ? []
          : await this.buildWorkspaceScriptPayloadSnapshot(workspace, resolvedProjectRecord),
      ...(resolvedProjectRecord
        ? {
            project: await this.buildProjectPlacementForWorkspace(workspace, resolvedProjectRecord),
          }
        : {}),
    };
  }

  private async describeWorkspaceMain(workspace: PersistedWorkspaceRecord) {
    const main = (await this.listWorkspaceMoveVisibleRecords([workspace.workspaceId])).find(
      (agent) => !agent.internal && isMainControlAgentLabels(agent.labels),
    );
    const topic = resolveWorkspaceTopic(workspace, main?.id ?? null);
    return { hasActiveMainAgent: Boolean(main), ...(topic ? { topic } : {}) };
  }

  private buildWorkspaceGitRuntimePayload(
    snapshot: WorkspaceGitRuntimeSnapshot,
  ): NonNullable<WorkspaceDescriptorPayload["gitRuntime"]> | null {
    if (!snapshot.git.isGit) {
      return null;
    }

    return {
      currentBranch: snapshot.git.currentBranch,
      remoteUrl: snapshot.git.remoteUrl,
      isPaseoOwnedWorktree: snapshot.git.isPaseoOwnedWorktree,
      isDirty: snapshot.git.isDirty,
      aheadBehind: snapshot.git.aheadBehind,
      aheadOfOrigin: snapshot.git.aheadOfOrigin,
      behindOfOrigin: snapshot.git.behindOfOrigin,
    };
  }

  private buildWorkspaceGitHubRuntimePayload(
    snapshot: WorkspaceGitRuntimeSnapshot,
  ): NonNullable<WorkspaceDescriptorPayload["githubRuntime"]> {
    return {
      featuresEnabled: snapshot.forge.featuresEnabled,
      pullRequest: snapshot.forge.pullRequest,
      error: snapshot.forge.error,
    };
  }

  private async describeWorkspaceRecordWithGitData(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload> {
    const base = await this.describeWorkspaceRecord(workspace, projectRecord);
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    if (!snapshot) {
      return base;
    }

    const checkout = checkoutLiteFromGitSnapshot(workspace.cwd, snapshot.git);
    const displayName = deriveWorkspaceDisplayName({ cwd: workspace.cwd, checkout });

    return {
      ...base,
      name: resolveWorkspaceName({ title: workspace.title, derivedDisplayName: displayName }),
      diffStat: snapshot.git.diffStat ?? null,
      gitRuntime: this.buildWorkspaceGitRuntimePayload(snapshot) ?? undefined,
      githubRuntime: this.buildWorkspaceGitHubRuntimePayload(snapshot),
      // Reuse the forge already resolved on the snapshot (probe-aware; GitHub-only
      // resolves to "github") so the sidebar/hover-card brand mark matches the
      // status projection without a second resolve.
      forge: snapshot.forge.forge,
      forgeWeb: snapshot.forgeWeb,
    };
  }

  private async describeCreatedWorktreeWorkspace(
    result: CreatePaseoWorktreeResult,
  ): Promise<WorkspaceDescriptorPayload> {
    const projectRecord = await this.projectRegistry.get(result.workspace.projectId);
    const topic = resolveWorkspaceTopic(result.workspace, null);
    return {
      id: result.workspace.workspaceId,
      projectId: result.workspace.projectId,
      projectDisplayName: projectRecord
        ? resolveProjectDisplayName(projectRecord)
        : result.workspace.projectId,
      projectCustomName: projectRecord?.customName ?? null,
      projectCustomIconRevision: projectRecord?.customIconRevision ?? null,
      projectRootPath: projectRecord?.rootPath ?? result.repoRoot,
      workspaceDirectory: result.workspace.cwd,
      setupStatus: this.workspaceSetupObservation.status(result.workspace),
      worktreeSlug: basename(result.worktree.worktreePath),
      projectKind: projectRecord?.kind ?? "git",
      workspaceKind: result.workspace.kind,
      background: result.workspace.background,
      parentWorkspaceId: result.workspace.parentWorkspaceId,
      name: resolveWorkspaceName({
        title: result.workspace.title,
        derivedDisplayName: result.worktree.branchName || result.workspace.displayName,
      }),
      title: result.workspace.title,
      hasActiveMainAgent: false,
      ...(topic ? { topic } : {}),
      pinnedAt: result.workspace.pinnedAt,
      ...(result.workspace.labels && result.workspace.labels.length > 0
        ? { labels: result.workspace.labels }
        : {}),
      metadata: result.workspace.metadata,
      archivingAt: null,
      status: "done",
      statusEnteredAt: result.workspace.createdAt,
      activityAt: null,
      createdAt: result.workspace.createdAt,
      lastUserMessageAt: null,
      diffStat: { additions: 0, deletions: 0 },
      scripts: [],
      gitRuntime: {
        currentBranch: result.worktree.branchName || null,
        remoteUrl: null,
        isPaseoOwnedWorktree: true,
        isDirty: false,
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
      },
      githubRuntime: null,
    };
  }

  private async buildWorkspaceDescriptor(input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
  }): Promise<WorkspaceDescriptorPayload> {
    if (input.includeGitData && input.workspace.kind !== "directory") {
      return this.describeWorkspaceRecordWithGitData(input.workspace, input.projectRecord);
    }
    return this.describeWorkspaceRecord(input.workspace, input.projectRecord);
  }

  markWorkspaceArchiving(
    workspaceIds: Iterable<string>,
    archivingAt: string,
    source: object | symbol = this,
  ): void {
    const ids = Array.from(workspaceIds);
    for (const id of ids) this.trackWorkspaceArchive(id, source, true);
    this.workspaceArchiveOperations.markArchiving(ids, archivingAt);
  }

  clearWorkspaceArchiving(workspaceIds: Iterable<string>, source: object | symbol = this): void {
    const ids = Array.from(workspaceIds);
    for (const id of ids) this.trackWorkspaceArchive(id, source, false);
    this.workspaceArchiveOperations.clearArchiving(ids);
  }

  private trackWorkspaceArchive(
    workspaceId: string,
    source: object | symbol,
    active: boolean,
  ): void {
    const newlyArchiving = trackWorkspaceArchive(
      this.workspaceRegistry,
      workspaceId,
      source,
      active,
    );
    if (newlyArchiving) this.agentManager.limitRecovery?.onWorkspaceArchiveStarted(workspaceId);
  }

  private async emitWorkspaceArchiveUpdates(workspaceIds: Iterable<string>): Promise<void> {
    const ids = Array.from(workspaceIds);
    const { moves } = this.workspaceArchiveActivity;
    const pendingMoves = ids.flatMap((id) =>
      isWorkspaceArchivePending(this.workspaceRegistry, id) ? [...(moves.get(id) ?? [])] : [],
    );
    if (pendingMoves.length > 0) {
      await this.agentManager.recoverPendingWorkspaceMove();
      await Promise.all(pendingMoves);
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds(ids);
  }

  private async buildWorkspaceDescriptorMap(options: {
    includeGitData: boolean;
    workspaceIds?: Iterable<string>;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    return this.workspaceDirectory.buildDescriptorMap(options);
  }

  // external path→workspace adapter, not ownership. Used by archive-by-path flows
  // where the request carries a worktree path (unique to one workspace) rather
  // than a workspaceId. This is a directory lookup for an archive target, not a
  // status/ownership attribution.
  private async findWorkspaceIdForCwd(cwd: string): Promise<string | null> {
    // Explicit archive administration must prefer an archived exact match to an active ancestor.
    const workspaces = await this.workspaceRegistry.listAll();
    return resolveWorkspaceIdForPath(cwd, workspaces);
  }

  private matchesWorkspaceFilter(input: {
    workspace: WorkspaceDescriptorPayload;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    return this.workspaceDirectory.matchesFilter(input);
  }

  private async listFetchWorkspacesEntries(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ): Promise<{
    entries: FetchWorkspacesResponseEntry[];
    emptyProjects: WorkspaceProjectDescriptorPayload[];
    pageInfo: FetchWorkspacesResponsePageInfo;
  }> {
    try {
      return await this.workspaceDirectory.listFetchEntries({
        ...request,
        filter: {
          ...request.filter,
          ...(request.includeBackground ? { includeBackground: true } : {}),
        },
      });
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private bufferOrEmitWorkspaceUpdate(
    subscription: WorkspaceUpdatesSubscriptionState,
    payload: WorkspaceUpdatePayload,
  ): void {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription)
      return;
    if (payload.kind === "upsert") {
      subscription.visibleEmptyProjectIds?.delete(payload.workspace.projectId);
    } else {
      if (payload.emptyProject) {
        subscription.visibleEmptyProjectIds?.add(payload.emptyProject.projectId);
      }
      if (payload.removedProjectId) {
        subscription.visibleEmptyProjectIds?.delete(payload.removedProjectId);
      }
    }
    if (subscription.isBootstrapping) {
      const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
      subscription.pendingUpdatesByWorkspaceId.set(workspaceId, payload);
      return;
    }
    const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
    subscription.lastEmittedByWorkspaceId.set(workspaceId, payload);
    subscription.owner.emit({ type: "workspace_update", payload });
  }

  private flushBootstrappedWorkspaceUpdates(
    subscription: WorkspaceUpdatesSubscriptionState,
    options?: {
      snapshotByWorkspaceId?: Map<string, WorkspaceBootstrapSnapshot>;
    },
  ): void {
    if (
      this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription ||
      !subscription.isBootstrapping
    ) {
      return;
    }

    subscription.isBootstrapping = false;
    const pending = Array.from(subscription.pendingUpdatesByWorkspaceId.values());
    subscription.pendingUpdatesByWorkspaceId.clear();

    for (const payload of pending) {
      if (payload.kind === "upsert") {
        const snapshot = options?.snapshotByWorkspaceId?.get(payload.workspace.id);
        if (!this.shouldEmitBootstrappedWorkspaceUpsert(payload, snapshot)) continue;
      }
      const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
      subscription.lastEmittedByWorkspaceId.set(workspaceId, payload);
      subscription.owner.emit({ type: "workspace_update", payload });
    }
  }

  private shouldEmitBootstrappedWorkspaceUpsert(
    { workspace, seq }: Extract<WorkspaceUpdatePayload, { kind: "upsert" }>,
    snapshot: WorkspaceBootstrapSnapshot | undefined,
  ): boolean {
    if (!snapshot) return true;
    if ((snapshot.archivingAt ?? null) !== (workspace.archivingAt ?? null)) {
      return snapshot.syncSeq === undefined || seq === undefined || seq > snapshot.syncSeq;
    }

    const activityAtMs = workspace.activityAt ? Date.parse(workspace.activityAt) : null;
    return shouldEmitPendingBootstrapUpdate({
      snapshot,
      update: {
        status: workspace.status,
        hasActiveMainAgent: workspace.hasActiveMainAgent,
        statusEnteredAt: workspace.statusEnteredAt ?? null,
        activityAtMs: Number.isNaN(activityAtMs) ? null : activityAtMs,
      },
    });
  }

  private async buildProjectDescriptor(
    project: PersistedProjectRecord,
  ): Promise<WorkspaceProjectDescriptorPayload> {
    const icon = await this.projectIcons.snapshot(project);
    return {
      projectId: project.projectId,
      ...(project.projectKey ? { projectKey: project.projectKey } : {}),
      projectDisplayName: resolveProjectDisplayName(project),
      projectCustomName: project.customName ?? null,
      projectCustomIconRevision: project.customIconRevision ?? null,
      projectIconRevision: icon.revision,
      projectRootPath: project.rootPath,
      projectKind: project.kind,
    };
  }

  private async withWorkspaceCheckout<T>(
    workspaceId: string,
    run: (checkoutPath: string | null) => Promise<T>,
  ): Promise<T> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      return run(null);
    }
    const checkoutPath = await resolveWorkspaceBackingPath(workspace, {
      paseoHome: this.paseoHome,
      paseoWorktreesBaseRoot: this.worktreesRoot,
    });
    return this.workspaceArchiveOperations.withCheckout(checkoutPath, () => run(checkoutPath));
  }

  private async withCheckoutForDirectory<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    const normalizedCwd = resolve(cwd);
    const matchesCwd = createRealpathAwarePathMatcher(normalizedCwd);
    const workspaces = await this.workspaceRegistry.listAll();
    let matchingWorkspace = workspaces.find((workspace) => matchesCwd(workspace.cwd));
    if (!matchingWorkspace) {
      let bestDepth = -1;
      for (const workspace of workspaces) {
        if (
          workspace.worktreeRoot !== null &&
          isRealpathInsideRoot(workspace.worktreeRoot, normalizedCwd)
        ) {
          const depth = normalizePathForIdentity(workspace.worktreeRoot).length;
          if (depth > bestDepth) {
            bestDepth = depth;
            matchingWorkspace = workspace;
          }
        }
      }
    }
    let checkoutPath = normalizedCwd;
    if (matchingWorkspace) {
      checkoutPath = await resolveWorkspaceBackingPath(matchingWorkspace, {
        paseoHome: this.paseoHome,
        paseoWorktreesBaseRoot: this.worktreesRoot,
      });
    } else {
      const checkout = await this.workspaceGitService.getCheckout(normalizedCwd);
      if (checkout.isGit && checkout.worktreeRoot) {
        checkoutPath = resolve(checkout.worktreeRoot);
      }
    }
    return this.workspaceArchiveOperations.withCheckout(checkoutPath, run);
  }

  private async restoreWorkspaceAndEmit(workspaceId: string): Promise<void> {
    await this.workspaceArchiveOperations.restore(workspaceId, () =>
      this.withWorkspaceCheckout(workspaceId, async () => {
        await this.workspaceRecovery.restore(workspaceId);
        await this.publishRecoveredWorkspace(workspaceId);
      }),
    );
  }

  private async publishRecoveredWorkspace(workspaceId: string): Promise<void> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Recovered workspace record not found: ${workspaceId}`);
    }
    if (this.onWorkspaceRecovered) {
      try {
        await this.onWorkspaceRecovered(workspace);
        return;
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, workspaceId },
          "Failed to publish workspace recovery to active sessions",
        );
      }
    }
    await this.refreshRecoveredWorkspaceForExternalMutation(workspace);
  }

  private async restoreOwningWorkspaceForLegacyAgentRefresh(agentId: string): Promise<void> {
    // COMPAT(worktreeRestore): clients older than v0.1.105 used refresh_agent_request
    // as their explicit recovery RPC. Remove after 2027-01-11.
    if (!clientUsesLegacyWorkspaceRestore(this.appVersion)) {
      return;
    }
    const record = await this.agentStorage.get(agentId);
    if (!record?.workspaceId) {
      return;
    }
    const recovery = await this.workspaceRecovery.inspect(record.workspaceId);
    if (recovery.kind !== "recoverable") {
      return;
    }
    await this.restoreWorkspaceAndEmit(record.workspaceId);
  }

  private async createPaseoWorktree(
    input: CreatePaseoWorktreeInput,
    options?: {
      resolveDefaultBranch?: (repoRoot: string) => Promise<string>;
    },
  ): Promise<CreatePaseoWorktreeResult> {
    const result = await createPaseoWorktree(input, {
      lifecycle: this.pluginRuntime,
      worktreeManagers: this.pluginRuntime,
      github: this.github,
      ...(options?.resolveDefaultBranch
        ? { resolveDefaultBranch: options.resolveDefaultBranch }
        : {}),
      workspaceGitService: this.workspaceGitService,
      workspaceProvisioning: this.workspaceProvisioning,
    });
    void Promise.all([
      this.gitMutation.notifyGitMutation(input.cwd, "create-worktree"),
      this.gitMutation.notifyGitMutation(result.worktree.worktreePath, "create-worktree"),
    ]).catch((error) => {
      this.sessionLogger.warn(
        { err: error, cwd: input.cwd, worktreePath: result.worktree.worktreePath },
        "Failed to warm git snapshots after creating worktree",
      );
    });
    return result;
  }

  private async listActiveWorkspaceRefs(): Promise<ActiveWorkspaceRef[]> {
    const workspaces = await this.workspaceRegistry.listActive();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isPaseoOwnedWorktree: workspace.isPaseoOwnedWorktree,
        mainRepoRoot: workspace.mainRepoRoot,
        worktreeManagerPluginId: workspace.worktreeManagerPluginId,
        untrustedSource: workspace.untrustedSource,
      }));
  }

  private async archiveWorkspaceRecord(workspaceId: string, archivedAt?: string): Promise<void> {
    const archiveTimestamp = archivedAt ?? new Date().toISOString();
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      archivedAt: archiveTimestamp,
      workspaceRegistry: this.workspaceRegistry,
    });
    if (!existingWorkspace) {
      this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
      return;
    }

    if (!existingWorkspace.archivedAt) {
      const activeSiblings = (await this.workspaceRegistry.listActive()).filter(
        (workspace) => workspace.projectId === existingWorkspace.projectId && !workspace.archivedAt,
      );
      this.sessionLogger.info(
        {
          workspaceId,
          workspaceCwd: existingWorkspace.cwd,
          projectId: existingWorkspace.projectId,
          projectArchived: activeSiblings.length === 0,
          archivedAt: archiveTimestamp,
        },
        "Workspace archived",
      );
    }

    await this.teardownArchivedWorkspace(existingWorkspace.workspaceId);
  }

  private async teardownArchivedWorkspace(workspaceId: string): Promise<void> {
    this.workspaceGitObserver.removeForWorkspaceId(workspaceId);
    this.scriptRuntimeStore?.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  }

  private async emitWorkspaceUpdatesForWorkspaceIds(
    workspaceIds: Iterable<string>,
    options?: WorkspaceUpdateOptions,
  ): Promise<void> {
    const uniqueWorkspaceIds = new Set(workspaceIds);
    if (uniqueWorkspaceIds.size === 0) return;
    for (const subscription of this.workspaceUpdatesSubscriptions.values()) {
      await this.enqueueWorkspaceUpdates(uniqueWorkspaceIds, subscription, options);
    }
  }

  private enqueueWorkspaceUpdates(
    workspaceIds: ReadonlySet<string>,
    subscription: WorkspaceUpdatesSubscriptionState,
    options: WorkspaceUpdateOptions | undefined,
  ): Promise<void> {
    const previous = Array.from(workspaceIds, (workspaceId) =>
      (this.workspaceUpdateTails.get(workspaceId) ?? Promise.resolve()).catch(() => undefined),
    );
    const next = Promise.all(previous).then(() =>
      this.delivery.forSource(subscription.owner.source, () =>
        this.emitWorkspaceUpdateBatch(workspaceIds, subscription, options),
      ),
    );
    for (const workspaceId of workspaceIds) {
      this.workspaceUpdateTails.set(workspaceId, next);
    }

    const clearTail = () => {
      for (const workspaceId of workspaceIds) {
        if (this.workspaceUpdateTails.get(workspaceId) === next) {
          this.workspaceUpdateTails.delete(workspaceId);
        }
      }
    };
    void next.then(clearTail, clearTail);
    return next;
  }

  private async emitWorkspaceUpdateBatch(
    workspaceIds: ReadonlySet<string>,
    subscription: WorkspaceUpdatesSubscriptionState,
    options: WorkspaceUpdateOptions | undefined,
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
      return;
    }

    const descriptorsByWorkspaceId = await this.buildWorkspaceDescriptorMap({
      workspaceIds,
      includeGitData: true,
    });

    for (const workspaceId of workspaceIds) {
      if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
        return;
      }
      const workspace = descriptorsByWorkspaceId.get(workspaceId);
      const filteredWorkspace =
        workspace && this.matchesWorkspaceFilter({ workspace, filter: subscription.filter })
          ? workspace
          : null;
      const nextWorkspace = this.applyOptimisticWorkspaceStatus(
        filteredWorkspace,
        options?.optimisticStatus,
      );
      const lastUpdate =
        (subscription.syncEnabled && subscription.pendingUpdatesByWorkspaceId.get(workspaceId)) ||
        subscription.lastEmittedByWorkspaceId.get(workspaceId);
      this.workspaceGitObserver.recordDescriptorState(workspaceId, nextWorkspace);
      if (!nextWorkspace) {
        await this.emitWorkspaceRemoval({
          subscription,
          workspaceId,
          workspace,
          lastUpdate,
          options,
        });
        continue;
      }

      const nextPayload: WorkspaceUpdatePayload = this.directorySync.sequenceWorkspaceUpdate(
        { kind: "upsert", workspace: nextWorkspace },
        workspace ?? null,
        workspaceId,
        subscription.syncEnabled === true,
        subscription.filter?.includeBackground,
      );

      if (lastUpdate?.kind === "upsert" && equal(lastUpdate.workspace, nextWorkspace)) {
        continue;
      }

      this.bufferOrEmitWorkspaceUpdate(subscription, nextPayload);
    }
  }

  private async emitWorkspaceRemoval(input: WorkspaceRemoval): Promise<void> {
    const { subscription, workspaceId, workspace, lastUpdate, options } = input;
    const { archivedWorkspace, removedProjectId } = options ?? {};
    const { syncEnabled, filter } = subscription;
    const skipRemoval = this.shouldSkipWorkspaceRemoval(lastUpdate, removedProjectId);
    // Incremental bootstrap entries can omit a workspace the client already knows.
    // In that case the shared directory can sequence a removal for a known ID.
    const archiveCatchUp =
      syncEnabled &&
      !lastUpdate &&
      !workspace &&
      archivedWorkspace &&
      (!archivedWorkspace.background || filter?.includeBackground);
    if (skipRemoval && !archiveCatchUp) return;

    const removal = await this.buildWorkspaceRemoveUpdatePayload(workspaceId, removedProjectId);
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
      return;
    }
    const payload = this.directorySync.sequenceWorkspaceUpdate(
      removal,
      workspace ?? null,
      workspaceId,
      syncEnabled === true,
      filter?.includeBackground,
    );
    if (skipRemoval && payload.seq === undefined) return;
    subscription.lastEmittedByWorkspaceId.delete(workspaceId);
    this.bufferOrEmitWorkspaceUpdate(subscription, payload);
  }

  private applyOptimisticWorkspaceStatus(
    workspace: WorkspaceDescriptorPayload | null,
    optimisticStatus: WorkspaceDescriptorPayload["status"] | undefined,
  ): WorkspaceDescriptorPayload | null {
    if (!workspace || !optimisticStatus) {
      return workspace;
    }
    return { ...workspace, status: optimisticStatus };
  }

  private shouldSkipWorkspaceRemoval(
    lastEmitted: WorkspaceUpdatePayload | undefined,
    removedProjectId: string | undefined,
  ): boolean {
    if (lastEmitted?.kind === "remove") {
      return !removedProjectId || lastEmitted.removedProjectId === removedProjectId;
    }
    return !lastEmitted && !removedProjectId;
  }

  private async buildWorkspaceRemoveUpdatePayload(
    workspaceId: string,
    removedProjectId?: string,
  ): Promise<WorkspaceUpdatePayload> {
    if (removedProjectId) {
      return { kind: "remove", id: workspaceId, removedProjectId };
    }
    return {
      kind: "remove",
      id: workspaceId,
      ...(await this.resolveProjectWithoutActiveWorkspacesForArchivedWorkspace(workspaceId)),
    };
  }

  // When a workspace is archived its project may have no active workspaces left.
  // Resolve that project parent so the `remove` update can carry it, keeping the
  // sidebar in sync without a full re-hydration.
  private async resolveProjectWithoutActiveWorkspacesForArchivedWorkspace(
    workspaceId: string,
  ): Promise<{ emptyProject: WorkspaceProjectDescriptorPayload } | null> {
    const archivedWorkspace = await this.workspaceRegistry.get(workspaceId);
    if (!archivedWorkspace) {
      return null;
    }
    const projectWithoutActiveWorkspaces = (await this.workspaceDirectory.listEmptyProjects()).find(
      (project) => project.projectId === archivedWorkspace.projectId,
    );
    return projectWithoutActiveWorkspaces ? { emptyProject: projectWithoutActiveWorkspaces } : null;
  }

  private async emitWorkspaceUpdateForTerminalContribution(
    event: TerminalWorkspaceContributionChangedEvent,
  ): Promise<void> {
    // A terminal's activity contributes only to the workspace it carries. A
    // terminal with no workspaceId attributes to nothing — status is per-id.
    if (!event.workspaceId) {
      return;
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds([event.workspaceId]);
  }

  // A git fact (branch, diff, dirty, PR) changed at `cwd`. Every workspace whose
  // OWN cwd is this folder re-derives its git facts from that folder (id → cwd)
  // and emits its own per-id descriptor. This is a deliberate same-folder fan,
  // not a cwd → id ownership lookup: git never resolves which workspace owns a
  // path. See `workspaceIdsOnCheckout`.
  private async emitWorkspaceUpdateForCwd(cwd: string, options?: {}): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size === 0) return;
    const workspaceIds = workspaceIdsOnCheckout(await this.workspaceRegistry.listActive(), cwd);
    if (workspaceIds.length === 0) {
      return;
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds, options);
  }

  private async handleFetchAgents(
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
  ): Promise<void> {
    const owner = request.subscribe
      ? this.delivery.begin("agents", request.subscribe.subscriptionId, (id) => {
          this.agentUpdates.clearSubscription(id);
          this.refreshObservationProducers();
        })
      : null;
    const subscriptionId = owner?.responseId;
    const backgroundVisibility = this.resolveBackgroundVisibility(
      request.includeBackground || request.filter?.includeBackground,
    );
    try {
      if (owner) {
        this.agentUpdates.beginSubscription({
          subscriptionId: owner.id,
          isProviderVisible: (provider) =>
            this.delivery.forSource(owner.source, () => this.isProviderVisibleToClient(provider)),
          filter: request.filter,
          backgroundVisibility,
          syncEnabled: Boolean(request.sync),
          emit: (message) => {
            if (message.type === "agent_update") owner.emit(message);
          },
        });
        this.refreshObservationProducers();
      }

      const payload = request.sync
        ? await this.readAgentDirectorySync(request, backgroundVisibility)
        : await this.listFetchAgentsEntries(request, backgroundVisibility);
      const snapshotUpdatedAtByAgentId = new Map<string, number>();
      for (const entry of payload.entries) {
        const parsedUpdatedAt = Date.parse(entry.agent.updatedAt);
        if (!Number.isNaN(parsedUpdatedAt)) {
          snapshotUpdatedAtByAgentId.set(entry.agent.id, parsedUpdatedAt);
        }
      }

      this.emit({
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...payload,
        },
      });

      if (subscriptionId) {
        this.agentUpdates.flushBootstrapped(owner!.id, { snapshotUpdatedAtByAgentId });
      }
    } catch (error) {
      if (subscriptionId) {
        await owner?.release();
      }
      const code = error instanceof SessionRequestError ? error.code : "fetch_agents_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch agents";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_agents_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchAgentHistory(
    request: Extract<SessionInboundMessage, { type: "fetch_agent_history_request" }>,
  ): Promise<void> {
    try {
      const payload = await this.listFetchAgentsEntries(
        request,
        this.resolveBackgroundVisibility(request.filter?.includeBackground),
      );
      this.emit({
        type: "fetch_agent_history_response",
        payload: {
          requestId: request.requestId,
          ...payload,
        },
      });
    } catch (error) {
      const code = error instanceof SessionRequestError ? error.code : "fetch_agent_history_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch agent history";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_agent_history_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleWorkspaceWorktreeResolveStartPoint(
    request: Extract<
      SessionInboundMessage,
      { type: "workspace.worktree.resolve_start_point.request" }
    >,
    source?: object,
  ): Promise<void> {
    const { requestId } = request;
    let payload: {
      requestId: string;
      commitSha: string | null;
      refName: string | null;
      error: string | null;
    };
    try {
      const result = await resolveWorkspaceWorktreeStartPoint(
        request,
        this.projectRegistry,
        this.workspaceGitService,
      );
      payload = { requestId, ...result, error: null };
    } catch (error) {
      payload = {
        requestId,
        commitSha: null,
        refName: null,
        error: getErrorMessageOr(error, "Failed to resolve worktree start point"),
      };
    }
    this.emitForSource(
      { type: "workspace.worktree.resolve_start_point.response", payload },
      source,
    );
  }

  private async handleWorkspaceAgentsSummary(
    request: Extract<SessionInboundMessage, { type: "workspace.agents.summary.request" }>,
    source?: object,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    try {
      const summary = await summarizeWorkspaceAgents({
        workspaceId,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        workspaceRegistry: this.workspaceRegistry,
        logger: this.sessionLogger,
      });
      this.emitForSource(
        {
          type: "workspace.agents.summary.response",
          payload: { requestId, ...summary, error: null },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "workspace.agents.summary.response",
          payload: {
            requestId,
            workspaceId,
            summaryText: "",
            entries: [],
            attachment: null,
            error: getErrorMessageOr(error, "Failed to summarize workspace agents"),
          },
        },
        source,
      );
    }
  }

  private async handleFetchRecentProviderSessions(
    request: Extract<SessionInboundMessage, { type: "fetch_recent_provider_sessions_request" }>,
  ): Promise<void> {
    try {
      const result = await listImportableProviderSessions({
        request,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        providerSnapshotManager: this.providerSnapshotManager,
      });
      this.emit({
        type: "fetch_recent_provider_sessions_response",
        payload: {
          requestId: request.requestId,
          entries: result.entries,
          ...(result.filteredAlreadyImportedCount > 0
            ? { filteredAlreadyImportedCount: result.filteredAlreadyImportedCount }
            : {}),
          ...(result.providerErrors.length > 0 ? { providerErrors: result.providerErrors } : {}),
        },
      });
    } catch (error) {
      const code =
        error instanceof ImportSessionsRequestError
          ? error.code
          : "fetch_recent_provider_sessions_failed";
      const message =
        error instanceof Error ? error.message : "Failed to fetch recent provider sessions";
      this.sessionLogger.error(
        { err: error },
        "Failed to handle fetch_recent_provider_sessions_request",
      );
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchWorkspacesRequest(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ): Promise<void> {
    const owner = request.subscribe
      ? this.delivery.begin("workspaces", request.subscribe.subscriptionId, async (id) => {
          this.workspaceUpdatesSubscriptions.delete(id);
          this.refreshObservationProducers();
          await this.reconcileWorkspaceGitObservers();
        })
      : null;
    const subscriptionId = owner?.responseId;
    const subscription: WorkspaceUpdatesSubscriptionState | null = owner
      ? {
          subscriptionId: owner.id,
          owner,
          syncEnabled: Boolean(request.sync),
          filter: {
            ...request.filter,
            ...(request.includeBackground ? { includeBackground: true } : {}),
          },
          isBootstrapping: true,
          pendingUpdatesByWorkspaceId: new Map(),
          lastEmittedByWorkspaceId: new Map(),
          visibleEmptyProjectIds: new Set(),
        }
      : null;
    if (subscription) {
      this.workspaceUpdatesSubscriptions.set(subscription.subscriptionId, subscription);
      this.refreshObservationProducers();
    }
    try {
      this.sessionLogger.debug(
        {
          requestId: request.requestId,
          subscribeRequested: Boolean(request.subscribe),
          filter: request.filter ?? null,
          sort: request.sort ?? null,
          page: request.page ?? null,
        },
        "fetch_workspaces_request_received",
      );
      const payload = request.sync
        ? await this.readWorkspaceDirectorySync(request)
        : await this.listFetchWorkspacesEntries(request);

      this.sessionLogger.debug(
        {
          requestId: request.requestId,
          subscriptionId,
          pageInfo: payload.pageInfo,
          payload: summarizeFetchWorkspacesEntries(payload.entries),
        },
        "fetch_workspaces_response_ready",
      );
      const snapshot = this.buildBootstrapSnapshot(payload.entries);
      if (subscription) {
        this.seedWorkspaceSubscriptionSnapshot(
          subscription,
          payload.entries,
          payload.emptyProjects,
        );
      }

      this.emit({
        type: "fetch_workspaces_response",
        payload: {
          requestId: request.requestId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...payload,
        },
      });

      if (subscription) {
        await this.reconcileWorkspaceGitObservers();
        this.flushBootstrappedWorkspaceUpdates(subscription, snapshot);
      }
    } catch (error) {
      await owner?.release();
      const code = error instanceof SessionRequestError ? error.code : "fetch_workspaces_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch workspaces";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_workspaces_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleProjectListRequest(
    request: Extract<SessionInboundMessage, { type: "project.list.request" }>,
  ): Promise<void> {
    try {
      const records = await this.projectRegistry.list();
      const visible = request.includeArchived
        ? records
        : records.filter((project) => !project.archivedAt);
      const projects = await Promise.all(
        visible.map((project) => this.buildProjectDescriptor(project)),
      );
      const synchronized =
        request.sync && !request.includeArchived
          ? this.directorySync.synchronizeProjects(projects, request.sync)
          : null;
      this.emit({
        type: "project.list.response",
        payload: {
          requestId: request.requestId,
          ...(synchronized ?? { projects }),
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to handle project.list.request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: "project.list.request",
          error: error instanceof Error ? error.message : "Failed to list projects",
          code: "project_list_failed",
        },
      });
    }
  }

  private async handleProjectSuggestionsRequest(
    request: Extract<SessionInboundMessage, { type: "project.suggestions.request" }>,
  ): Promise<void> {
    try {
      const result = await listProjectSuggestions({
        request,
        agentManager: this.agentManager,
        projectRegistry: this.projectRegistry,
        workspaceGitService: this.workspaceGitService,
      });
      this.emit({
        type: "project.suggestions.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to handle project.suggestions.request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: error instanceof Error ? error.message : "Failed to list project suggestions",
          code:
            error instanceof ProjectSuggestionsRequestError
              ? error.code
              : "project_suggestions_failed",
        },
      });
    }
  }

  private requireWorkspaceLabels(): WorkspaceLabelService {
    if (!this.workspaceLabelService) {
      throw new SessionRequestError("workspace_labels_unavailable", "Workspace labels unavailable");
    }
    return this.workspaceLabelService;
  }

  private emitWorkspaceLabelError(
    request: { requestId: string; type: string },
    error: unknown,
  ): void {
    this.emit({
      type: "rpc_error",
      payload: {
        requestId: request.requestId,
        requestType: request.type,
        code: workspaceLabelErrorCode(error),
        error: error instanceof Error ? error.message : "Workspace label operation failed",
      },
    });
  }

  private async handleWorkspaceLabelList(
    request: Extract<SessionInboundMessage, { type: "workspace.label.list.request" }>,
  ): Promise<void> {
    const service = this.requireWorkspaceLabels();
    if (!request.subscribe) {
      this.emit({
        type: "workspace.label.list.response",
        payload: { requestId: request.requestId, ...(await service.list(request.sync)) },
      });
      return;
    }
    let bootstrap: ReturnType<typeof service.subscribe> | undefined;
    const owner = this.delivery.begin("labels", request.subscribe.subscriptionId, async () => {
      await bootstrap?.then(
        (subscription) => subscription.unsubscribe(),
        () => undefined,
      );
    });
    try {
      type LiveChange = Parameters<Parameters<typeof service.subscribe>[0]["onChange"]>[0];
      const pending = new Map<string, LiveChange>();
      let ready = false;
      const emitChange = (change: LiveChange): void => {
        owner.emit({
          type: "workspace.label.update",
          payload: change,
        });
      };
      bootstrap = service.subscribe({
        cursor: request.sync,
        onChange: (change) => {
          if (owner.signal.aborted) return;
          if (!ready)
            pending.set(change.kind === "upsert" ? change.label.name : change.name, change);
          else emitChange(change);
        },
      });
      const subscription = await bootstrap;
      if (owner.signal.aborted) return;
      this.emit({
        type: "workspace.label.list.response",
        payload: {
          requestId: request.requestId,
          subscriptionId: owner.responseId,
          ...subscription.snapshot,
        },
      });
      ready = true;
      for (const change of pending.values()) {
        if (change.seq > subscription.snapshot.sync.headSeq) emitChange(change);
      }
      pending.clear();
    } catch (error) {
      await owner.release();
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelAssignment(
    request: Extract<SessionInboundMessage, { type: "workspace.label.assignment.set.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().setAssignment(request);
      this.emit({
        type: "workspace.label.assignment.set.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelUpdate(
    request: Extract<SessionInboundMessage, { type: "workspace.label.update.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().update(request);
      this.emit({
        type: "workspace.label.update.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelDelete(
    request: Extract<SessionInboundMessage, { type: "workspace.label.delete.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().delete(request.name);
      this.emit({
        type: "workspace.label.delete.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelDeleteInspection(
    request: Extract<SessionInboundMessage, { type: "workspace.label.delete.inspect.request" }>,
  ): Promise<void> {
    try {
      const affectedWorkspaceCount = await this.requireWorkspaceLabels().countAffectedWorkspaces(
        request.name,
      );
      this.emit({
        type: "workspace.label.delete.inspect.response",
        payload: { requestId: request.requestId, affectedWorkspaceCount },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async readAgentDirectorySync(
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
    backgroundVisibility: BackgroundVisibility,
  ) {
    if (request.scope !== "active" || request.filter) {
      throw new SessionRequestError(
        "invalid_request",
        "Sequenced agent directory reads require scope=active and no filter.",
      );
    }
    // The canonical collection is complete; only the read below is scoped.
    const snapshot = await this.listFetchAgentsEntries(
      { ...request, page: { limit: Number.MAX_SAFE_INTEGER } },
      true,
    );
    const result = this.directorySync.synchronizeAgents(
      snapshot.entries,
      request.sync ?? {},
      backgroundVisibility,
    );
    const entries = await Promise.all(
      result.entries.map(async (entry) =>
        (await this.agentDirectory.includes(entry.agent, backgroundVisibility)) ? entry : null,
      ),
    );
    return { ...result, entries: entries.filter((entry) => entry !== null) };
  }

  private async readWorkspaceDirectorySync(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ) {
    if (request.filter)
      throw new SessionRequestError(
        "invalid_request",
        "Sequenced workspace directory reads do not support filters.",
      );
    const result = this.directorySync.synchronizeWorkspaces(
      await this.workspaceDirectory.listDescriptors(),
      request.sync ?? {},
      request.includeBackground,
    );
    return {
      ...result,
      entries: result.entries.filter(
        (workspace) => request.includeBackground || !workspace.background,
      ),
    };
  }

  private buildBootstrapSnapshot(entries: FetchWorkspacesResponseEntry[]): {
    snapshotByWorkspaceId: Map<string, WorkspaceBootstrapSnapshot>;
  } {
    const snapshotByWorkspaceId = new Map<string, WorkspaceBootstrapSnapshot>();
    for (const entry of entries) {
      const parsedActivity = entry.activityAt ? Date.parse(entry.activityAt) : null;
      snapshotByWorkspaceId.set(entry.id, {
        status: entry.status,
        archivingAt: entry.archivingAt,
        syncSeq: entry.syncSeq,
        hasActiveMainAgent: entry.hasActiveMainAgent,
        statusEnteredAt: entry.statusEnteredAt ?? null,
        activityAtMs: Number.isNaN(parsedActivity) ? null : parsedActivity,
      });
    }
    return { snapshotByWorkspaceId };
  }

  private async reconcileWorkspaceGitObservers(): Promise<void> {
    const all = this.wantsEvent("checkout_status_update")
      ? await this.workspaceDirectory.listObservationTargets()
      : [];
    const entries = [...this.workspaceUpdatesSubscriptions.values()].flatMap((subscription) =>
      [...subscription.lastEmittedByWorkspaceId.values()].flatMap((update) =>
        update.kind === "upsert" ? [update.workspace] : [],
      ),
    );
    this.workspaceGitObserver.reconcileObservers(
      this.wantsEvent("checkout_status_update") ? [...entries, ...all] : entries,
    );
  }

  private seedWorkspaceSubscriptionSnapshot(
    subscription: WorkspaceUpdatesSubscriptionState,
    entries: FetchWorkspacesResponseEntry[],
    emptyProjects: WorkspaceProjectDescriptorPayload[],
  ): void {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription)
      return;
    for (const entry of entries) {
      subscription.lastEmittedByWorkspaceId.set(entry.id, {
        kind: "upsert",
        workspace: entry,
      });
    }
    for (const project of emptyProjects) {
      subscription.visibleEmptyProjectIds?.add(project.projectId);
    }
  }

  private async registerWorkspaceForImportedAgent(
    workspace: PersistedWorkspaceRecord,
  ): Promise<void> {
    try {
      await this.syncWorkspaceGitObserverForWorkspace(workspace);
      await this.describeWorkspaceRecord(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: workspace.workspaceId, cwd: workspace.cwd },
        "Failed to register workspace for imported agent",
      );
    }
  }

  private async resolveCreationCaller(callerAgentId?: string): Promise<CreateAgentCaller | null> {
    if (callerAgentId === undefined) return null;
    const stored = await this.agentStorage.get(callerAgentId);
    const caller = this.agentManager.getAgent(callerAgentId) ?? stored;
    if (!caller || stored?.archivedAt) throw new Error(`Caller agent ${callerAgentId} not found`);
    return {
      id: caller.id,
      cwd: caller.cwd,
      workspaceId: caller.workspaceId,
    };
  }

  private hasRemoteCreationParent(labels?: Record<string, string>): boolean {
    const serverId = this.serverId ?? "";
    const parent = getParentAddressFromLabels(labels, serverId);
    return parent !== null && parent.serverId !== serverId;
  }

  private assertWorkspaceCreationAllowed(
    request?: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
  ): void {
    if (request?.callerAgentId !== undefined) {
      throw new SessionRequestError("invalid_request", AGENT_WORKSPACE_CREATION_ERROR);
    }
    if (
      readDirectParentRoute(this.getHostSourceId()) ||
      request?.agent?.callerAgentId !== undefined ||
      request?.agent?.initialPromptOrigin === "agent" ||
      this.hasRemoteCreationParent(request?.agent?.labels)
    ) {
      throw new Error(AGENT_WORKSPACE_CREATION_ERROR);
    }
  }

  private assertExplicitMainCreationAllowed(
    request: Pick<
      AgentCreateRequest,
      "callerAgentId" | "initialPromptOrigin" | "labels" | "internal"
    >,
    createsWorkspace: boolean,
  ): void {
    if (
      readDirectParentRoute(this.getHostSourceId()) ||
      request.callerAgentId !== undefined ||
      request.initialPromptOrigin === "agent" ||
      request.internal ||
      request.labels?.[PARENT_AGENT_ID_LABEL] !== undefined ||
      request.labels?.[PARENT_SERVER_ID_LABEL] !== undefined ||
      request.labels?.[PARENT_REPORTING_LABEL] !== undefined ||
      request.labels?.[REMOTE_HIERARCHY_DEPTH_LABEL] !== undefined ||
      request.labels?.[REMOTE_CHILD_RESERVATION_LABEL] !== undefined
    ) {
      throw new SessionRequestError(
        "invalid_request",
        "Only a user can create a workspace root agent as Main Control.",
      );
    }
    if (
      !this.authorization.allowsPermission("workspace.write") ||
      (createsWorkspace && !this.authorization.allowsPermission("workspace.manage"))
    ) {
      throw new SessionRequestError(
        "access_denied",
        createsWorkspace
          ? "Creating a workspace with a Main Session requires workspace.write and workspace.manage."
          : "Creating a Main Session requires workspace.write.",
      );
    }
  }

  private assertProjectMainCreationAllowed(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
  ): void {
    if (
      request.source.kind !== "directory" ||
      !request.source.projectId ||
      !request.mainAgent ||
      request.agent ||
      request.topic ||
      request.background ||
      request.firstAgentContext ||
      request.internal
    ) {
      throw new SessionRequestError(
        "invalid_request",
        "Project Main Control requires a project and one Main Session.",
      );
    }
  }

  private assertWorkspaceCreationWithAgentsAllowed(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
  ): void {
    if (
      request.topic &&
      request.agent &&
      (request.agent.workspaceRole !== "main" || !hasInitialCreationPrompt(request.agent))
    ) {
      throw new SessionRequestError(
        "invalid_request",
        "A topic's initial agent requires a Main Session and a question.",
      );
    }
    if (request.agent?.workspaceRole === "main") {
      if (request.mainAgent) {
        throw new SessionRequestError(
          "invalid_request",
          "Choose either an explicit Main Session or a separate default Main Session.",
        );
      }
      this.assertExplicitMainCreationAllowed(request.agent, true);
    }
    this.assertWorkspaceCreationAllowed(request);
    if (
      request.mainAgent &&
      (!this.authorization.allowsPermission("workspace.write") ||
        !this.authorization.allowsPermission("workspace.manage"))
    ) {
      throw new SessionRequestError(
        "access_denied",
        "Creating a Main Session requires workspace.write and workspace.manage.",
      );
    }
    if (
      request.agent &&
      !this.authorization.allowsPermission("workspace.write") &&
      !this.authorization.allowsPermission("hub.execute")
    ) {
      throw new Error("Session is not authorized to create an agent");
    }
  }

  private async preflightAgentWorkspace(request: CreateAgentRequestMessage | AgentCreateRequest) {
    this.assertWorkspaceCreationAllowed();
    if (request.sideChatFromAgentId !== undefined) return null;
    if (this.hasRemoteCreationParent(request.labels))
      throw new Error(AGENT_WORKSPACE_CREATION_ERROR);
    if (request.callerAgentId === undefined && request.initialPromptOrigin !== "agent") {
      return null;
    }
    const caller = await this.resolveCreationCaller(request.callerAgentId);
    if (
      request.worktree !== undefined ||
      request.worktreeName !== undefined ||
      request.git !== undefined
    ) {
      throw new Error(AGENT_WORKSPACE_CREATION_ERROR);
    }

    const workspaceId = caller?.workspaceId;
    if (
      !workspaceId ||
      (request.workspaceId !== undefined && request.workspaceId !== workspaceId)
    ) {
      throw new Error(AGENT_WORKSPACE_CREATION_ERROR);
    }
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace || workspace.archivedAt) throw new Error(`Workspace ${workspaceId} not found`);
    return caller;
  }

  private async preflightSideChat(request: CreateAgentRequestMessage, workspaceRole?: "main") {
    const { sideChatFromAgentId, workspaceId, forkFrom } = request;
    this.assertSideChatRequestAllowed(request, workspaceRole);
    if (
      !sideChatFromAgentId ||
      !workspaceId ||
      forkFrom?.sourceAgentId !== sideChatFromAgentId ||
      (!forkFrom.boundaryCursor && !forkFrom.boundaryMessageId)
    ) {
      throw new SessionRequestError(
        "invalid_request",
        "A side chat must fork its Main Control agent at a fixed timeline position.",
      );
    }
    const workspace = await this.workspaceRegistry.get(workspaceId);
    const record = await this.agentStorage.get(sideChatFromAgentId);
    const source = this.agentManager.getAgent(sideChatFromAgentId) ?? record;
    if (
      !workspace ||
      workspace.archivedAt ||
      !source ||
      record?.archivedAt ||
      source.internal ||
      source.background ||
      !isMainControlAgentLabels(source.labels) ||
      isSideChatAgentLabels(source.labels) ||
      getParentAgentIdFromLabels(source.labels) ||
      source.workspaceId !== workspaceId ||
      source.cwd !== request.config.cwd
    ) {
      throw new SessionRequestError(
        "invalid_request",
        "The side chat source must be an active Main Control agent in this workspace and directory.",
      );
    }
  }

  private assertSideChatRequestAllowed(request: CreateAgentRequestMessage, workspaceRole?: "main") {
    if (
      !this.authorization.allowsPermission("workspace.read") ||
      !this.authorization.allowsPermission("workspace.write") ||
      readDirectParentRoute(this.getHostSourceId()) ||
      parsePluginClientId(this.clientId)
    ) {
      throw new SessionRequestError(
        "access_denied",
        "Creating a side chat requires workspace read and write permissions from a user session.",
      );
    }
    if (
      request.callerAgentId !== undefined ||
      request.initialPromptOrigin === "agent" ||
      request.worktree ||
      request.worktreeName !== undefined ||
      request.git ||
      request.internal ||
      request.background ||
      request.autoArchive ||
      workspaceRole
    ) {
      throw new SessionRequestError("invalid_request", "Create a side chat as a user draft.");
    }
  }

  private async createRequestedWorkspace(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.internal)
      throw new Error(
        "Public internal workspaces were removed; use background workspace creation.",
      );
    if (request.purpose === "project-main") {
      const project = await this.projectRegistry.get(request.source.projectId!);
      if (!project || project.archivedAt) throw new Error("Project not found.");
      const now = new Date().toISOString();
      const workspace = createPersistedWorkspaceRecord({
        purpose: request.purpose,
        projectId: project.projectId,
        workspaceId: workspaceId ?? generateWorkspaceId(),
        cwd: project.rootPath,
        kind: "directory",
        displayName: "Project Main Control",
        createdAt: now,
        updatedAt: now,
      });
      await this.workspaceRegistry.upsert(workspace);
      const descriptor = await this.describeWorkspaceRecord(workspace, project);
      await this.emitCreatedWorkspaceUpdate(descriptor);
      return descriptor;
    }
    const originalSource = request.source;
    if (originalSource.kind === "worktree") assertFixedStartPointSource(originalSource);
    let creationRequest = request;
    // Hooks belong to the operation: retries fingerprint the caller's input
    // and must not rerun hooks or compare their potentially changing output.
    if (this.pluginRuntime) {
      const { type, requestId, ...input } = request;
      const transformed = await this.pluginRuntime.before("workspace.create.before", input);
      creationRequest = { ...transformed, type, requestId };
      if (originalSource.kind === "worktree" && originalSource.startPoint !== undefined) {
        const next = creationRequest.source;
        if (
          next.kind !== "worktree" ||
          next.cwd !== originalSource.cwd ||
          next.projectId !== originalSource.projectId ||
          next.refName !== originalSource.refName ||
          next.baseBranch !== originalSource.baseBranch ||
          (next.startPoint !== undefined && next.startPoint !== originalSource.startPoint)
        ) {
          throw new Error("workspace.create.before hooks cannot change a fixed worktree source");
        }
        creationRequest.source = { ...next, startPoint: originalSource.startPoint };
        assertFixedStartPointSource(creationRequest.source);
      }
      this.assertWorkspaceCreationAllowed(creationRequest);
    }
    return creationRequest.source.kind === "directory"
      ? this.handleWorkspaceCreateLocal(creationRequest, workspaceId)
      : this.handleWorkspaceCreateWorktree(creationRequest, workspaceId);
  }

  private async handleWorkspaceCreateLocal(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "directory") {
      throw new Error("Unexpected workspace source");
    }

    const cwd = expandTilde(request.source.path);
    const explicitTitle = request.title?.trim() || null;
    const promptTitle = resolveFirstAgentPromptTitle(request.firstAgentContext);
    const workspace = await this.withCheckoutForDirectory(cwd, async () => {
      const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
      if (!directoryExists) {
        throw new SessionRequestError("directory_not_found", `Directory not found: ${cwd}`);
      }
      return this.workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        explicitTitle ?? promptTitle,
        request.source.projectId,
        {
          titleSource: explicitTitle ? "user" : undefined,
          topic: request.topic,
          expectsInitialAgent: Boolean(!request.topic && request.firstAgentContext),
          workspaceId,
          metadata: request.metadata,
          background: request.background,
        },
      );
    });
    await this.syncWorkspaceGitObserverForWorkspace(workspace);
    const descriptor = await this.describeWorkspaceRecord(workspace);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      !request.topic && request.firstAgentContext ? "running" : undefined,
    );
    void this.workspaceGitService
      .getSnapshot(workspace.cwd, { force: true, includeForge: true, reason: "open_project" })
      .catch((error) => {
        this.sessionLogger.warn(
          { err: error, cwd: workspace.cwd },
          "Background snapshot refresh failed after workspace.create",
        );
      });
    if (!request.topic && request.firstAgentContext) {
      const firstAgentContext = request.firstAgentContext;
      this.workspaceAutoName.scheduleForDirectory(
        {
          workspaceId: workspace.workspaceId,
          cwd: workspace.cwd,
          firstAgentContext,
        },
        { currentSelection: this.getFocusedAgentSelectionForCwd(workspace.cwd) },
      );
    }
    return descriptor;
  }

  private async handleWorkspaceCreateWorktree(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "worktree") {
      throw new Error("Unexpected workspace source");
    }

    const source = request.source;

    if (!source.cwd && !source.projectId) {
      throw new SessionRequestError(
        "source_required",
        "cwd or projectId is required for a worktree-backed workspace",
      );
    }
    if (source.startPoint !== undefined && !source.refName?.trim() && source.baseBranch) {
      throw new Error("Select a worktree base branch with refName when using a fixed start point.");
    }

    const sourceCwd = await resolveWorktreeSourceCwd(source, this.projectRegistry);

    const result = await this.createPaseoWorktreeWorkflow(
      {
        cwd: sourceCwd,
        workspaceId,
        projectId: source.projectId,
        worktreeSlug: source.worktreeSlug,
        action: source.action,
        refName: source.refName,
        startPoint: source.startPoint,
        branchName: source.branchName,
        checkoutSource: source.checkoutSource,
        githubPrNumber: source.githubPrNumber,
        firstAgentContext: request.topic ? undefined : request.firstAgentContext,
        title: request.title,
        topic: request.topic,
        metadata: request.metadata,
        background: request.background,
      },
      source.baseBranch && source.startPoint === undefined
        ? { resolveDefaultBranch: async () => source.baseBranch as string }
        : undefined,
    );

    const descriptor = await this.describeCreatedWorktreeWorkspace(result);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      !request.topic && request.firstAgentContext ? "running" : undefined,
    );
    return descriptor;
  }

  private async handleOpenProjectRequest(
    request: Extract<SessionInboundMessage, { type: "open_project_request" }>,
  ): Promise<void> {
    const requestedCwd = request.cwd;
    const cwd = expandTilde(requestedCwd);

    try {
      this.assertWorkspaceCreationAllowed();
      const opened = await this.withCheckoutForDirectory(cwd, async () => {
        const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
        if (!directoryExists) {
          return null;
        }
        const projectsBefore = new Map<string, PersistedProjectRecord>();
        for (const project of await this.projectRegistry.list()) {
          projectsBefore.set(project.projectId, project);
        }
        const workspacesBefore = new Map<string, PersistedWorkspaceRecord>();
        for (const workspaceRecord of await this.workspaceRegistry.listActive()) {
          workspacesBefore.set(workspaceRecord.workspaceId, workspaceRecord);
        }
        const workspace = await this.workspaceProvisioning.findOrCreateWorkspaceForDirectory(cwd);
        return { workspace, projectsBefore, workspacesBefore };
      });
      if (!opened) {
        this.sessionLogger.info(
          { requestedCwd, resolvedCwd: cwd, reason: "directory_not_found" },
          "Open project rejected",
        );
        this.emit({
          type: "open_project_response",
          payload: {
            requestId: request.requestId,
            workspace: null,
            error: `Directory not found: ${cwd}`,
            errorCode: "directory_not_found",
          },
        });
        return;
      }
      const { workspace, projectsBefore, workspacesBefore } = opened;
      const project = await this.projectRegistry.get(workspace.projectId);
      await this.syncWorkspaceGitObserverForWorkspace(workspace);
      const descriptor = await this.describeWorkspaceRecord(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      this.sessionLogger.info(
        {
          requestedCwd,
          resolvedCwd: cwd,
          workspaceCwd: workspace.cwd,
          workspaceId: workspace.workspaceId,
          workspaceKind: workspace.kind,
          workspaceTransition: describeRegistryTransition(
            workspacesBefore.get(workspace.workspaceId) ?? null,
          ),
          projectId: workspace.projectId,
          projectKind: project?.kind ?? null,
          projectTransition: describeRegistryTransition(
            projectsBefore.get(workspace.projectId) ?? null,
          ),
        },
        "Project opened",
      );
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: descriptor,
          error: null,
        },
      });
      void this.workspaceGitService
        .getSnapshot(workspace.cwd, {
          force: true,
          includeForge: true,
          reason: "open_project",
        })
        .catch((error) => {
          this.sessionLogger.warn(
            { err: error, cwd: workspace.cwd },
            "Background snapshot refresh failed after open_project",
          );
        });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to open project";
      this.sessionLogger.error({ err: error, cwd }, "Failed to open project");
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: message,
        },
      });
    }
  }

  private async handleProjectAddRequest(
    request: Extract<SessionInboundMessage, { type: "project.add.request" }>,
  ): Promise<void> {
    const requestedCwd = request.cwd;
    const cwd = expandTilde(requestedCwd);
    try {
      this.assertWorkspaceCreationAllowed();
      const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
      if (!directoryExists) {
        this.sessionLogger.info(
          { requestedCwd, resolvedCwd: cwd, reason: "directory_not_found" },
          "Add project rejected",
        );
        this.emit({
          type: "project.add.response",
          payload: {
            requestId: request.requestId,
            project: null,
            error: `Directory not found: ${cwd}`,
            errorCode: "directory_not_found",
          },
        });
        return;
      }

      const projectsBefore = new Map<string, PersistedProjectRecord>();
      for (const project of await this.projectRegistry.list()) {
        projectsBefore.set(project.projectId, project);
      }
      const project = await this.workspaceProvisioning.findOrCreateProjectForDirectory(cwd);
      this.sessionLogger.info(
        {
          requestedCwd,
          resolvedCwd: cwd,
          projectId: project.projectId,
          projectKind: project.kind,
          projectTransition: describeRegistryTransition(
            projectsBefore.get(project.projectId) ?? null,
          ),
        },
        "Project added",
      );
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: await this.buildProjectDescriptor(project),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to add project";
      this.sessionLogger.error({ err: error, cwd }, "Failed to add project");
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: null,
          error: message,
        },
      });
    }
  }

  private async handleProjectCreateDirectoryRequest(
    request: Extract<SessionInboundMessage, { type: "project.create_directory.request" }>,
  ): Promise<void> {
    try {
      this.assertWorkspaceCreationAllowed();
      const result = await createProjectDirectory(
        { parentPath: request.parentPath, name: request.name },
        {
          registerProject: (directoryPath) =>
            this.workspaceProvisioning.findOrCreateProjectForDirectory(directoryPath),
        },
      );
      this.emit({
        type: "project.create_directory.response",
        payload: {
          requestId: request.requestId,
          directoryPath: result.directoryPath,
          project: await this.buildProjectDescriptor(result.project),
          error: null,
          errorCode: null,
        },
      });
    } catch (error) {
      const requestError =
        error instanceof ProjectDirectoryRequestError
          ? error
          : new ProjectDirectoryRequestError(
              "registration_failed",
              error instanceof Error ? error.message : "Failed to create project directory",
            );
      this.sessionLogger.error(
        {
          err: error,
          parentPath: request.parentPath,
          name: request.name,
          errorCode: requestError.code,
        },
        "Failed to create project directory",
      );
      this.emit({
        type: "project.create_directory.response",
        payload: {
          requestId: request.requestId,
          directoryPath: requestError.directoryPath,
          project: null,
          error: requestError.message,
          errorCode: requestError.code,
        },
      });
    }
  }

  private async handleWorkspaceGithubSearchRepositoriesRequest(
    request: Extract<
      SessionInboundMessage,
      { type: "workspace.github.search_repositories.request" }
    >,
  ): Promise<void> {
    try {
      const searchRepositories = (this.github as Partial<GitHubService>).searchRepositories;
      if (!searchRepositories) {
        throw new Error("GitHub repository search is unavailable");
      }
      const repositories = await searchRepositories.call(this.github, {
        cwd: homedir(),
        query: request.query,
        limit: request.limit,
      });
      this.emit({
        type: "workspace.github.search_repositories.response",
        payload: {
          requestId: request.requestId,
          repositories,
          status: "success",
          available: true,
          error: null,
        },
      });
    } catch (error) {
      const missing = error instanceof GitHubCliMissingError;
      const unauthenticated = error instanceof GitHubAuthenticationError;
      const commandError = error instanceof GitHubCommandError ? error.stderr.trim() : "";
      let message: string;
      if (missing) {
        message = "GitHub CLI (gh) is not installed or not in PATH";
      } else if (unauthenticated) {
        message = "GitHub CLI is not authenticated. Run gh auth login on the host.";
      } else if (commandError) {
        message = commandError;
      } else {
        message = error instanceof Error ? error.message : "GitHub search failed";
      }
      let payload: WorkspaceGithubSearchRepositoriesResponsePayload;
      if (missing) {
        payload = {
          status: "unavailable",
          requestId: request.requestId,
          repositories: [],
          reason: "gh_missing",
          available: false,
          error: message,
        };
      } else if (unauthenticated) {
        payload = {
          status: "unauthenticated",
          requestId: request.requestId,
          repositories: [],
          available: false,
          error: message,
        };
      } else {
        payload = {
          status: "error",
          requestId: request.requestId,
          repositories: [],
          available: true,
          error: message,
        };
      }
      this.sessionLogger.warn({ err: error }, "GitHub repository search failed");
      this.emit({
        type: "workspace.github.search_repositories.response",
        payload,
      });
    }
  }

  private async handleProjectGithubCloneRequest(
    request: Extract<SessionInboundMessage, { type: "project.github.clone.request" }>,
  ): Promise<void> {
    let normalizedRepo = request.repo;
    let checkoutPath: string | null = null;
    try {
      this.assertWorkspaceCreationAllowed();
      const repo = normalizeCloneRepository({
        repo: request.repo,
        cloneProtocol: request.cloneProtocol,
      });
      normalizedRepo = repo.displayName;
      const targetParent = resolve(expandTilde(request.targetDirectory.trim()));
      checkoutPath = resolve(targetParent, repo.name);
      if (!this.isPathWithinRoot(targetParent, checkoutPath)) {
        throw new Error("Resolved checkout path must stay inside the target directory");
      }

      await mkdir(targetParent, { recursive: true });
      try {
        await lstat(checkoutPath);
        throw new Error(`Checkout path already exists: ${checkoutPath}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      const cloneStagingPath = await mkdtemp(resolve(targetParent, ".paseo-clone-"));
      try {
        await runGitCommand(["clone", repo.cloneUrl, cloneStagingPath], {
          cwd: targetParent,
          timeout: 5 * 60 * 1000,
          maxOutputBytes: 1024 * 1024,
          logger: this.sessionLogger,
        });
        await rename(cloneStagingPath, checkoutPath);
      } catch (error) {
        await rm(cloneStagingPath, { recursive: true, force: true }).catch((cleanupError) => {
          this.sessionLogger.warn(
            { err: cleanupError, cloneStagingPath },
            "Failed to clean up partial GitHub clone",
          );
        });
        throw error;
      }

      const project =
        await this.workspaceProvisioning.findOrCreateProjectForDirectory(checkoutPath);

      this.emit({
        type: "project.github.clone.response",
        payload: {
          requestId: request.requestId,
          repo: repo.displayName,
          checkoutPath,
          project: await this.buildProjectDescriptor(project),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to clone GitHub repo";
      this.sessionLogger.error(
        { err: error, repo: request.repo, targetDirectory: request.targetDirectory },
        "Failed to clone GitHub project",
      );
      this.emit({
        type: "project.github.clone.response",
        payload: {
          requestId: request.requestId,
          repo: normalizedRepo,
          checkoutPath,
          project: null,
          error: message,
        },
      });
    }
  }

  // Named accessor: the workspace descriptor builder and the git-watch test both read a workspace's
  // scripts snapshot through here; the workspace-scripts module owns the payload assembly.
  private buildWorkspaceScriptPayloadSnapshot(
    workspace: PersistedWorkspaceRecord,
    project: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload["scripts"]> {
    return this.workspaceScripts.buildSnapshot(workspace, project);
  }

  private async handleStartWorkspaceScriptRequest(
    request: StartWorkspaceScriptRequest,
  ): Promise<void> {
    const workspace = await this.workspaceRegistry.get(request.workspaceId);
    if (!workspace) return this.workspaceScripts.start(request);
    return runRewindDirectoryWriter(this.agentManager, workspace.cwd, () =>
      this.workspaceScripts.start(request),
    );
  }

  private async handleWorkspaceScriptListRequest(
    request: WorkspaceScriptListRequest,
  ): Promise<void> {
    try {
      const scripts = await this.workspaceScripts.list(request.workspaceId);
      this.emit({
        type: "workspace.script.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scripts,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scripts: [],
          error: error instanceof Error ? error.message : "Failed to list workspace scripts",
        },
      });
    }
  }

  private async handleWorkspaceScriptStartRequest(
    request: WorkspaceScriptStartRequest,
  ): Promise<void> {
    try {
      const workspace = await this.workspaceRegistry.get(request.workspaceId);
      const launch = () => this.workspaceScripts.launch(request);
      const script = workspace
        ? await runRewindDirectoryWriter(this.agentManager, workspace.cwd, launch)
        : await launch();
      this.emit({
        type: "workspace.script.start.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.start.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to start workspace script",
        },
      });
    }
  }

  private async handleWorkspaceScriptStopRequest(
    request: WorkspaceScriptStopRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.stop(request);
      this.emit({
        type: "workspace.script.stop.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.stop.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to stop workspace script",
        },
      });
    }
  }

  // COMPAT(desktopEditorBridge): added in v0.1.88, remove after 2026-12-03 once old clients no longer call daemon editor RPCs.
  private async handleLegacyListAvailableEditorsRequest(
    request: Extract<SessionInboundMessage, { type: "list_available_editors_request" }>,
  ): Promise<void> {
    this.emit({
      type: "list_available_editors_response",
      payload: {
        requestId: request.requestId,
        editors: [],
        error: "Editor opening moved to the desktop app and is no longer supported by the daemon",
      },
    });
  }

  private async handleLegacyOpenInEditorRequest(
    request: Extract<SessionInboundMessage, { type: "open_in_editor_request" }>,
  ): Promise<void> {
    this.emit({
      type: "open_in_editor_response",
      payload: {
        requestId: request.requestId,
        error: "Editor opening moved to the desktop app and is no longer supported by the daemon",
      },
    });
  }

  private async handleCreatePaseoWorktreeRequest(
    request: Extract<SessionInboundMessage, { type: "create_paseo_worktree_request" }>,
  ): Promise<void> {
    if (readDirectParentRoute(this.getHostSourceId())) {
      this.emit({
        type: "create_paseo_worktree_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          setupTerminalId: null,
          error: AGENT_WORKSPACE_CREATION_ERROR,
        },
      });
      return;
    }
    return handleCreateWorktreeRequest(
      {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        describeWorkspaceRecord: (result) => this.describeCreatedWorktreeWorkspace(result),
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        createPaseoWorktreeWorkflow: (input) => this.createPaseoWorktreeWorkflow(input),
      },
      request,
    );
  }

  private async createPaseoWorktreeWorkflow(
    input: CreatePaseoWorktreeInput,
    options?: {
      resolveDefaultBranch?: (repoRoot: string) => Promise<string>;
    },
  ): Promise<CreatePaseoWorktreeWorkflowResult> {
    return createWorktreeWorkflow(
      {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        createPaseoWorktree: (workflowInput, serviceOptions) =>
          this.createPaseoWorktree(workflowInput, serviceOptions),
        warmWorkspaceGitData: (workspace) => this.warmWorkspaceGitDataForWorkspace(workspace),
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          this.workspaceAutoName.scheduleForWorktree(autoNameInput, {
            currentSelection: this.getFocusedAgentSelectionForCwd(autoNameInput.workspace.cwd),
          }),
        startWorkspaceSetup: (workspaceId, operation) =>
          this.workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (workspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
        emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
          this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) => {
          this.workspaceSetupObservation.cache(workspaceId, snapshot);
        },
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        terminalManager: this.terminalManager,
        serviceProxy: this.serviceProxy,
        scriptRuntimeStore: this.scriptRuntimeStore,
        getDaemonTcpPort: this.getDaemonTcpPort,
        getDaemonTcpHost: this.getDaemonTcpHost,
        serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
        onScriptsChanged: (workspaceId, workspaceDirectory) => {
          this.workspaceScripts.emitStatusUpdate(workspaceId, workspaceDirectory);
        },
      },
      input,
      options,
    );
  }

  private async handleWorkspaceSetupStatusRequest(
    request: Extract<SessionInboundMessage, { type: "workspace_setup_status_request" }>,
  ): Promise<void> {
    return handleWorkspaceSetupStatusRequestMessage(
      {
        emit: (message) => this.emit(message),
        workspaceSetupSnapshots: this.workspaceSetupObservation,
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      },
      request,
    );
  }

  private async handleWorkspaceSetupRunRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.setup.run.request" }>,
  ): Promise<void> {
    return handleWorkspaceSetupRunRequestMessage(
      {
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
        clearAutomationBlock: (workspaceId) =>
          this.withWorkspaceCheckout(workspaceId, async (checkoutPath) => {
            const current = await this.workspaceRegistry.get(workspaceId);
            if (!current || current.archivedAt) {
              throw new Error(`Workspace not found: ${workspaceId}`);
            }
            return clearWorkspaceAutomationBlock(this.workspaceRegistry, workspaceId, {
              checkoutPath,
            });
          }),
        startWorkspaceSetup: (workspaceId, operation) =>
          this.workspaceSetupRuntime.start(workspaceId, operation),
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
          this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          this.workspaceSetupObservation.cache(workspaceId, snapshot),
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        terminalManager: this.terminalManager,
        serviceProxy: this.serviceProxy,
        scriptRuntimeStore: this.scriptRuntimeStore,
        getDaemonTcpPort: this.getDaemonTcpPort,
        getDaemonTcpHost: this.getDaemonTcpHost,
        serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
        onScriptsChanged: (workspaceId, workspaceDirectory) =>
          this.workspaceScripts.emitStatusUpdate(workspaceId, workspaceDirectory),
      },
      request,
    );
  }

  private async handleArchiveWorkspaceRequest(
    request: Extract<SessionInboundMessage, { type: "archive_workspace_request" }>,
  ): Promise<void> {
    // The archive service clears its mark before this request finishes.
    const archiveSource = Symbol("workspace archive");
    this.trackWorkspaceArchive(request.workspaceId, request, true);
    try {
      // Claim the archive queue before any await, so an undo sent right behind this request
      // queues after it and cancels it instead of running first.
      const outcome = await this.workspaceArchiveOperations.archive(
        request.workspaceId,
        async (signal) => {
          const existing = await this.workspaceRegistry.get(request.workspaceId);
          if (!existing) {
            throw new Error(`Workspace not found: ${request.workspaceId}`);
          }
          return archiveByScope(
            {
              paseoHome: this.paseoHome,
              paseoWorktreesBaseRoot: this.worktreesRoot,
              worktreeManagers: this.pluginRuntime,
              workspaceArchiveOperations: this.workspaceArchiveOperations,
              github: this.github,
              workspaceGitService: this.workspaceGitService,
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
              getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
              listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
              archiveWorkspaceRecord: (workspaceId, archivedAt) =>
                this.archiveWorkspaceRecord(workspaceId, archivedAt),
              emitWorkspaceUpdatesForWorkspaceIds: this.publishWorkspaceArchiveUpdates,
              markWorkspaceArchiving: (workspaceIds, archivingAt) =>
                this.markWorkspaceArchiving(workspaceIds, archivingAt, archiveSource),
              clearWorkspaceArchiving: (workspaceIds) =>
                this.clearWorkspaceArchiving(workspaceIds, archiveSource),
              assertWorkspaceAutomationAllowed: (workspaceId) =>
                assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
              isCheckoutUntrusted: (checkoutPath) =>
                isCheckoutUntrusted(this.workspaceRegistry, checkoutPath),
              killTerminalsForWorkspace: (workspaceId) =>
                this.terminalController.killTerminalsForWorkspace(workspaceId),
              stopWorkspaceSetup: (workspaceId) => this.workspaceSetupRuntime.stop(workspaceId),
              sessionLogger: this.sessionLogger,
            },
            {
              scope: { kind: "workspace", workspaceId: existing.workspaceId },
              requestId: request.requestId,
              signal,
            },
          );
        },
      );

      if (outcome.kind === "canceled") {
        this.emit({
          type: "archive_workspace_response",
          payload: {
            requestId: request.requestId,
            workspaceId: request.workspaceId,
            archivedAt: null,
            error: "Workspace archive was undone",
            canceled: true,
          },
        });
        return;
      }

      const archivedWorkspace = await this.workspaceRegistry.get(request.workspaceId);
      const archivedAt = archivedWorkspace?.archivedAt ?? new Date().toISOString();
      this.emit({
        type: "archive_workspace_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          archivedAt,
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to archive workspace";
      this.sessionLogger.error(
        { err: error, workspaceId: request.workspaceId },
        "Failed to archive workspace",
      );
      this.emit({
        type: "archive_workspace_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          archivedAt: null,
          error: message,
        },
      });
    } finally {
      this.trackWorkspaceArchive(request.workspaceId, request, false);
    }
  }

  private async handleWorkspaceArchiveUndoRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.archive.undo.request" }>,
  ): Promise<void> {
    try {
      await this.workspaceArchiveOperations.undo(request.workspaceId, (input) =>
        this.withWorkspaceCheckout(request.workspaceId, () =>
          this.restoreArchivedWorkspaceAndAgents(request.workspaceId, input),
        ),
      );
      this.emit({
        type: "workspace.archive.undo.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: request.workspaceId, requestId: request.requestId },
        "session: workspace.archive.undo.request rejected",
      );
      this.emit({
        type: "workspace.archive.undo.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to undo the workspace archive"),
        },
      });
    }
  }

  // Runs on the archive lane after any in-flight archive has stopped, so the record reflects how
  // far it got: still active when it was canceled early, archived (directory kept or removed)
  // otherwise.
  private async restoreArchivedWorkspaceAndAgents(
    workspaceId: string,
    input: WorkspaceArchiveUndoInput,
  ): Promise<void> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }
    if (workspace.archivedAt) {
      await this.workspaceRecovery.restore(workspaceId);
    } else if (input.archivedAt) {
      await this.workspaceProvisioning.ensureWorkspaceRecordUnarchived(workspace, input.archivedAt);
    }
    await this.publishRecoveredWorkspace(workspaceId);
  }

  private async handleWorkspaceClearAttentionRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.clear_attention.request" }>,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    const requestedWorkspaceIds = Array.isArray(workspaceId) ? workspaceId : [workspaceId];
    let agents: AgentSnapshotPayload[];
    try {
      agents = await this.listAgentPayloads({
        workspaceIds: requestedWorkspaceIds,
        includeBackground: true,
      });
    } catch (error) {
      const message = getErrorMessage(error);
      const results = requestedWorkspaceIds.map((requestedWorkspaceId) => ({
        workspaceId: requestedWorkspaceId,
        clearedAgentIds: [],
        success: false,
        error: message,
      }));
      this.emit({
        type: "workspace.clear_attention.response",
        payload: {
          requestId,
          workspaceId,
          clearedAgentIds: [],
          results,
          success: false,
          error: message,
        },
      });
      return;
    }
    const results: Array<{
      workspaceId: string;
      clearedAgentIds: string[];
      success: boolean;
      error: string | null;
    }> = [];

    for (const requestedWorkspaceId of requestedWorkspaceIds) {
      const clearedAgentIds: string[] = [];
      try {
        const workspace = await this.workspaceRegistry.get(requestedWorkspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace not found: ${requestedWorkspaceId}`);
        }

        // Clearing attention is scoped to the workspace that OWNS the agent, by
        // workspaceId — never by comparing cwd strings. A sibling workspace
        // sharing the same directory keeps its own agents' attention.
        const clearableAgentIds = agents
          .filter((agent) => !agent.archivedAt)
          .filter((agent) => agent.workspaceId === workspace.workspaceId)
          .filter((agent) => agent.requiresAttention === true)
          .filter((agent) => (agent.pendingPermissions?.length ?? 0) === 0)
          .filter((agent) => agent.attentionReason !== "permission")
          .map((agent) => agent.id);

        for (const agentId of clearableAgentIds) {
          const liveAgent = this.agentManager.getAgent(agentId);
          if (liveAgent) {
            await this.agentManager.clearAgentAttention(agentId);
            clearedAgentIds.push(agentId);
            continue;
          }

          const record = await this.agentStorage.get(agentId);
          if (
            !record ||
            record.internal ||
            record.archivedAt ||
            record.requiresAttention !== true
          ) {
            continue;
          }
          await this.agentManager.clearAgentAttention(agentId);
          clearedAgentIds.push(agentId);
        }

        await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
        results.push({
          workspaceId: requestedWorkspaceId,
          clearedAgentIds,
          success: true,
          error: null,
        });
      } catch (error) {
        const message = getErrorMessage(error);
        this.sessionLogger.error(
          { err: error, workspaceId: requestedWorkspaceId },
          "Failed to clear workspace attention",
        );
        results.push({
          workspaceId: requestedWorkspaceId,
          clearedAgentIds,
          success: false,
          error: message,
        });
      }
    }

    const clearedAgentIds = results.flatMap((result) => result.clearedAgentIds);
    const failedResults = results.filter((result) => !result.success);
    this.emit({
      type: "workspace.clear_attention.response",
      payload: {
        requestId,
        workspaceId,
        clearedAgentIds,
        results,
        success: failedResults.length === 0,
        error:
          failedResults.length === 0
            ? null
            : failedResults
                .map((result) => result.error)
                .filter((error) => error !== null)
                .join("; "),
      },
    });
  }

  private async handleWorkspaceMarkUnreadRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.mark_unread.request" }>,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    let markedAgentId: string | null = null;
    try {
      const workspace = await this.workspaceRegistry.get(workspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }

      const agents = (
        await this.listAgentPayloads({
          workspaceIds: [workspaceId],
          includeBackground: true,
          includeAncestors: true,
        })
      ).filter((agent) => this.isProviderVisibleToClient(agent.provider));
      const agentsById = new Map(agents.map((agent) => [agent.id, agent] as const));
      const candidates = agents
        .filter((agent) => !agent.archivedAt && !agent.background)
        .filter((agent) => agent.workspaceId === workspace.workspaceId)
        .filter((agent) => resolveWorkspaceRootAgent(agent, agentsById)?.id === agent.id)
        .filter(
          (agent) =>
            agent.status === "idle" || agent.status === "closed" || agent.status === "error",
        )
        .filter((agent) => agent.requiresAttention !== true)
        .filter((agent) => (agent.pendingPermissions?.length ?? 0) === 0)
        .sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
        );
      const candidate = candidates[0];
      if (!candidate) {
        throw new Error(`Workspace has no read agent to mark unread: ${workspaceId}`);
      }

      await this.agentManager.markAgentUnread(candidate.id);
      markedAgentId = candidate.id;
      this.emit({
        type: "workspace.mark_unread.response",
        payload: {
          requestId,
          workspaceId,
          markedAgentId,
          success: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error, workspaceId }, "Failed to mark workspace unread");
      this.emit({
        type: "workspace.mark_unread.response",
        payload: {
          requestId,
          workspaceId,
          markedAgentId,
          success: false,
          error: message,
        },
      });
    }
  }

  private async handleFetchAgent(agentIdOrIdentifier: string, requestId: string): Promise<void> {
    // An unknown agent is a null agent, not an error. Errors are for empty or ambiguous identifiers.
    const resolved = await this.resolveAgentIdentifier(agentIdOrIdentifier);
    if (!resolved.ok) {
      this.emit({
        type: "fetch_agent_response",
        payload: {
          requestId,
          agent: null,
          project: null,
          error: resolved.notFound ? null : resolved.error,
        },
      });
      return;
    }

    const agent = await this.getAgentPayloadById(resolved.agentId);
    if (!agent) {
      this.emit({
        type: "fetch_agent_response",
        payload: { requestId, agent: null, project: null, error: null },
      });
      return;
    }

    const project = agent.workspaceId
      ? await this.buildProjectPlacementForWorkspaceId(agent.workspaceId)
      : null;
    this.emit({
      type: "fetch_agent_response",
      payload: { requestId, agent, project, error: null },
    });
  }

  private readonly canLaunchProviderForRead = (provider: string) =>
    this.providerSnapshotManager.canLaunchProviderForRead(provider);

  private async loadAgentForRead(
    agentId: string,
    options: { unarchived?: boolean; purpose?: "history" | "interactive" } = {},
  ) {
    const load = options.unarchived ? ensureUnarchivedAgentLoaded : ensureAgentLoaded;
    try {
      return await load(agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
        purpose: options.purpose,
        canLaunchForRead: this.canLaunchProviderForRead,
      });
    } catch (error) {
      if (error instanceof AgentReadRequiresLaunchError) return null;
      throw error;
    }
  }

  private async readLocalAgentTimeline(
    agentId: string,
    options: Parameters<AgentManager["fetchTimeline"]>[1],
  ) {
    const record = await this.agentStorage.get(agentId);
    if (!record) throw new Error(`Agent not found: ${agentId}`);
    const timeline = await this.agentManager.readStoredTimeline(record, options);
    return { record, timeline };
  }

  private async readAgentTimeline(
    agentId: string,
    options: Parameters<AgentManager["fetchTimeline"]>[1],
  ) {
    const quiet = await this.agentManager.readSilentTopicTimeline(agentId, options);
    const snapshot = quiet ? null : await this.loadAgentForRead(agentId, { purpose: "history" });
    if (!snapshot) {
      const { record, timeline } = quiet ?? (await this.readLocalAgentTimeline(agentId, options));
      return { agentPayload: this.buildStoredAgentPayload(record), timeline };
    }
    return {
      agentPayload: await this.buildAgentPayload(snapshot),
      timeline: this.agentManager.fetchTimeline(agentId, options),
    };
  }

  private async handleFetchAgentTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "fetch_agent_timeline_request" }>,
    source?: object,
  ): Promise<void> {
    const direction: AgentTimelineFetchDirection = msg.direction ?? (msg.cursor ? "after" : "tail");
    const projection = "projected" as const;
    const cursor: AgentTimelineCursor | undefined = msg.cursor
      ? {
          epoch: msg.cursor.epoch,
          seq: msg.cursor.seq,
        }
      : undefined;

    try {
      const options = {
        direction,
        cursor,
        limit: msg.limit,
        wholeTurns: msg.wholeTurns,
      };
      const { agentPayload, timeline: fetchedControlTimeline } = await this.readAgentTimeline(
        msg.agentId,
        options,
      );
      const selectedTimeline = {
        timeline: fetchedControlTimeline,
        entries: fetchedControlTimeline.rows,
        startSeq: fetchedControlTimeline.startSeq,
        endSeq: fetchedControlTimeline.endSeq,
        hasOlder: fetchedControlTimeline.hasOlder,
        hasNewer: fetchedControlTimeline.hasNewer,
      };
      const startCursor =
        selectedTimeline.startSeq !== null
          ? { epoch: selectedTimeline.timeline.epoch, seq: selectedTimeline.startSeq }
          : null;
      const endCursor =
        selectedTimeline.endSeq !== null
          ? { epoch: selectedTimeline.timeline.epoch, seq: selectedTimeline.endSeq }
          : null;
      const entries = selectedTimeline.entries.filter((entry) =>
        this.supportsTimelineItem(entry.item, source),
      );

      this.emitForSource(
        {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            agent: agentPayload,
            direction,
            projection,
            epoch: selectedTimeline.timeline.epoch,
            reset: fetchedControlTimeline.reset,
            staleCursor: fetchedControlTimeline.staleCursor,
            gap: fetchedControlTimeline.gap,
            window: selectedTimeline.timeline.window,
            startCursor,
            endCursor,
            hasOlder: selectedTimeline.hasOlder,
            hasNewer: selectedTimeline.hasNewer,
            ...(msg.mergeWindow === true ? { mergeWindow: true } : {}),
            entries: entries.map((entry) => {
              const payloadEntry: {
                provider: typeof agentPayload.provider;
                item: typeof entry.item;
                timestamp: string;
                seqStart: number;
                seqEnd: number;
                sourceSeqRanges: typeof entry.sourceSeqRanges;
                turnMetrics: typeof entry.turnMetrics;
                turnId: string | undefined;
                topicKey?: string;
                taskId?: string;
                rootMessageId?: string;
                collapsed: typeof entry.collapsed;
              } = {
                provider: agentPayload.provider,
                item: entry.item,
                timestamp: entry.timestamp,
                seqStart: entry.seqStart,
                seqEnd: entry.seqEnd,
                sourceSeqRanges: entry.sourceSeqRanges,
                turnMetrics: entry.turnMetrics,
                turnId: entry.turnId,
                collapsed: (
                  source
                    ? this.supportsForSource(CLIENT_CAPS.reasoningMergeEnum, source)
                    : this.supports(CLIENT_CAPS.reasoningMergeEnum)
                )
                  ? entry.collapsed
                  : entry.collapsed.filter((value) => value !== "reasoning_merge"),
              };
              if (entry.topicKey) payloadEntry.topicKey = entry.topicKey;
              if (entry.taskId) payloadEntry.taskId = entry.taskId;
              if (entry.rootMessageId) payloadEntry.rootMessageId = entry.rootMessageId;
              return payloadEntry;
            }),
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle fetch_agent_timeline_request",
      );
      this.emitForSource(
        {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            agent: null,
            direction,
            projection,
            epoch: "",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            ...(msg.mergeWindow === true ? { mergeWindow: true } : {}),
            entries: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentTimelineLocateRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.locate.request" }>,
    source?: object,
  ): Promise<void> {
    const { agentId, requestId, reportId, messageId, reportCorrelationId, rootMessageId } = msg;
    const reply = (
      result: Omit<
        Extract<SessionOutboundMessage, { type: "agent.timeline.locate.response" }>["payload"],
        "agentId" | "requestId"
      >,
    ) =>
      this.emitForSource(
        {
          type: "agent.timeline.locate.response",
          payload: { agentId, requestId, ...result },
        },
        source,
      );
    try {
      if (!reportId && !messageId && !reportCorrelationId && !rootMessageId) {
        reply({ error: "A report or message identity is required." });
        return;
      }
      if (!(await this.isReportReplyTargetVisible(agentId))) {
        reply({ error: "Agent history is unavailable." });
        return;
      }
      const { agentPayload, timeline } = await this.readAgentTimeline(agentId, {
        direction: "tail",
        limit: 0,
      });
      const anchor = reportId?.startsWith("main-output:")
        ? await this.locateRetainedMainOutput(
            agentId,
            agentPayload.workspaceId,
            reportId,
            timeline.rows,
          )
        : locateTimelineAnchor(timeline.rows, {
            reportId,
            messageId,
            reportCorrelationId,
            rootMessageId,
          });
      if (!(await this.isReportReplyTargetVisible(agentId))) {
        reply({ error: "Agent history is unavailable." });
        return;
      }
      const current = this.agentManager.getLoadedTimelineHead(agentId);
      if (current && current.epoch !== timeline.epoch) {
        reply({ error: "History changed. Locate this message again." });
        return;
      }
      reply({ epoch: timeline.epoch, anchor, error: null });
    } catch (error) {
      this.sessionLogger.warn({ err: error, agentId }, "Could not locate agent timeline anchor");
      reply({ error: "Could not locate the message in agent history." });
    }
  }

  private async locateRetainedMainOutput(
    mainAgentId: string,
    workspaceId: string | null | undefined,
    entryId: string,
    rows: Parameters<typeof locateRetainedMainOutput>[0],
  ) {
    if (!this.topicReadState || !workspaceId) return;
    const { summary } = await this.topicReadState.getState({ workspaceId, mainAgentId });
    if (!summary) return;
    return locateRetainedMainOutput(rows, summary.entries, entryId);
  }

  private async handleAgentTimelineAppendRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.append.request" }>,
  ): Promise<void> {
    const pluginId = parsePluginClientId(this.clientId);
    if (!pluginId) throw new Error("Only plugin sessions can append plugin timeline items");
    assertPluginTimelineKind(msg.item.kind);
    assertPluginTimelineDataSize(msg.item.data);
    const { seq, epoch } = await this.agentManager.appendTimelineItem(msg.agentId, {
      ...msg.item,
      pluginId,
    });
    this.emit({
      type: "agent.timeline.append.response",
      payload: { requestId: msg.requestId, seq, epoch },
    });
  }

  private async handleAgentTimelineSearchRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.search.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      const options = { direction: "tail", limit: 0 } as const;
      const quiet = await this.agentManager.readSilentTopicTimeline(msg.agentId, options);
      const loaded = quiet ? null : await this.loadAgentForRead(msg.agentId);
      const local = loaded
        ? null
        : (quiet ?? (await this.readLocalAgentTimeline(msg.agentId, options)));
      const agent = loaded ?? local?.record;
      const head = local?.timeline ?? this.agentManager.getLoadedTimelineHead(msg.agentId);
      if (!agent || !head) throw new Error("History changed; search again");
      const { epoch } = head;
      const rows = local?.timeline.rows ?? (await this.agentManager.getTimelineRows(msg.agentId));
      const result = await searchTimeline({
        rows,
        query: msg.query,
        cursor: msg.cursor,
        hideAgentInteractions: msg.hideAgentInteractions,
        includeAgentSourceBodies: msg.includeAgentSourceBodies,
        provider: agent.provider,
      });
      if (loaded && this.agentManager.getLoadedTimelineHead(msg.agentId)?.epoch !== epoch) {
        throw new Error("History changed; search again");
      }
      this.emitForSource(
        {
          type: "agent.timeline.search.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch,
            ...(msg.hideAgentInteractions ? { agentInteractionsHidden: true } : {}),
            ...result,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.timeline.search.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch: "",
            locations: [],
            nextCursor: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentTimelineListPromptsRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.list_prompts.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      const options = { direction: "tail", limit: 0 } as const;
      const quiet = await this.agentManager.readSilentTopicTimeline(msg.agentId, options);
      const loaded = quiet ? null : await this.loadAgentForRead(msg.agentId);
      const local = loaded
        ? null
        : (quiet ?? (await this.readLocalAgentTimeline(msg.agentId, options)));
      const rows = local?.timeline.rows ?? (await this.agentManager.getTimelineRows(msg.agentId));
      const timeline =
        local?.timeline ??
        this.agentManager.fetchTimeline(msg.agentId, {
          direction: "tail",
          limit: 1,
        });
      const index = buildTimelinePromptIndex(timeline.epoch, rows);
      this.emitForSource(
        {
          type: "agent.timeline.list_prompts.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ...index,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle agent.timeline.list_prompts.request",
      );
      this.emitForSource(
        {
          type: "agent.timeline.list_prompts.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch: "",
            prompts: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleProviderSubagentListRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.list.request" }>,
  ): Promise<void> {
    try {
      const parent = await this.loadAgentForRead(msg.parentAgentId, { unarchived: true });
      this.emit({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          subagents: parent ? this.agentManager.listProviderSubagents(msg.parentAgentId) : [],
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          subagents: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleAgentBackgroundWorkStopRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.background_work.stop.request" }>,
  ): Promise<void> {
    let error: string | null = null;
    try {
      const target = await this.resolveBackgroundWorkAgent(msg.agentId);
      if ("error" in target) throw new Error(target.error);
      await this.agentManager.stopAgentBackgroundWork({
        agentId: msg.agentId,
        itemId: msg.itemId,
        stopToken: msg.stopToken,
        canManageAutomation: this.authorization.allowsPermission("automation.manage"),
      });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    this.emit({
      type: "agent.background_work.stop.response",
      payload: {
        requestId: msg.requestId,
        agentId: msg.agentId,
        itemId: msg.itemId,
        error,
      },
    });
  }

  private async handleAgentBackgroundWorkListRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.background_work.list.request" }>,
  ): Promise<void> {
    try {
      this.emit({
        type: "agent.background_work.list.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          items: await this.readAgentBackgroundWork(msg.agentId),
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.background_work.list.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          items: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async readAgentBackgroundWork(agentId: string): Promise<AgentBackgroundWorkItem[]> {
    const target = await this.resolveBackgroundWorkAgent(agentId);
    if ("error" in target) throw new Error(target.error);
    if (!this.agentManager.getAgentBackgroundWorkSummary(agentId)) {
      throw new Error("Background work inventory is unavailable");
    }
    return this.projectBackgroundWorkItems(this.agentManager.listAgentBackgroundWork(agentId));
  }

  private async resolveBackgroundWorkAgent(
    agentId: string,
  ): Promise<{ agent: ManagedAgent | null; record: StoredAgentRecord | null } | { error: string }> {
    const record = await this.agentStorage.get(agentId);
    const agent = this.agentManager.getAgent(agentId);
    if ((!agent && !record) || agent?.internal || record?.internal) {
      return { error: `Unknown agent '${agentId}'` };
    }
    if (record?.archivedAt) {
      return { error: `Agent is archived: ${agentId}` };
    }
    return { agent, record };
  }

  private async handleProviderSubagentTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.timeline.get.request" }>,
    source?: object,
  ): Promise<void> {
    const direction: AgentTimelineFetchDirection = msg.direction ?? (msg.cursor ? "after" : "tail");
    try {
      const parent = await this.loadAgentForRead(msg.parentAgentId, { unarchived: true });
      const descriptor =
        parent && this.agentManager.getProviderSubagent(msg.parentAgentId, msg.subagentId);
      if (!descriptor) {
        throw new Error("Provider subagent not found");
      }
      // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove after 2027-03-14.
      const supportsProjection = source
        ? this.supportsForSource(CLIENT_CAPS.projectedSubagentTimeline, source)
        : this.supports(CLIENT_CAPS.projectedSubagentTimeline);
      const timeline = this.agentManager.fetchProviderSubagentTimeline(
        msg.parentAgentId,
        msg.subagentId,
        {
          direction,
          cursor: msg.cursor,
          limit: msg.limit ?? (direction === "after" ? 0 : 200),
        },
      );
      const rows = timeline.rows.filter((row) => this.supportsTimelineItem(row.item, source));
      this.emitForSource(
        {
          type: "agent.provider_subagents.timeline.get.response",
          payload: {
            requestId: msg.requestId,
            parentAgentId: msg.parentAgentId,
            subagentId: msg.subagentId,
            provider: descriptor.provider,
            direction,
            epoch: timeline.epoch,
            projection: "projected",
            startCursor:
              timeline.startSeq === null ? null : { epoch: timeline.epoch, seq: timeline.startSeq },
            endCursor:
              timeline.endSeq === null ? null : { epoch: timeline.epoch, seq: timeline.endSeq },
            reset: timeline.reset,
            staleCursor: timeline.staleCursor,
            gap: timeline.gap,
            window: timeline.window,
            hasOlder: supportsProjection && timeline.hasOlder,
            hasNewer: supportsProjection && timeline.hasNewer,
            rows: supportsProjection
              ? rows.map((row) => ({
                  item: row.item,
                  timestamp: row.timestamp,
                  seq: row.seqEnd,
                  seqStart: row.seqStart,
                  seqEnd: row.seqEnd,
                  sourceSeqRanges: row.sourceSeqRanges,
                }))
              : [
                  {
                    seq: timeline.window.maxSeq,
                    timestamp: new Date().toISOString(),
                    item: {
                      type: "assistant_message",
                      text: "Please upgrade the Paseo app to view this subagent conversation.",
                    },
                  },
                ],
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.provider_subagents.timeline.get.response",
          payload: {
            requestId: msg.requestId,
            parentAgentId: msg.parentAgentId,
            subagentId: msg.subagentId,
            provider: null,
            direction,
            epoch: "",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
            hasOlder: false,
            hasNewer: false,
            rows: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentConfigApplyRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.config.apply.request" }>,
  ): Promise<void> {
    const { agentId, config, requestId } = msg;
    try {
      if (
        !(await this.agentManager.tryApplySilentSeatConfig(
          agentId,
          config,
          this.readPublishedSeatCatalog,
        ))
      ) {
        return this.agentConfigSession.handleAgentConfigApplyRequest(msg);
      }
      this.emit({
        type: "agent.config.apply.response",
        payload: { agentId, requestId, accepted: true, error: null, notice: null },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to apply agent config");
      this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to apply agent config");
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to apply agent config: ${message}`,
        },
      });
      this.emit({
        type: "agent.config.apply.response",
        payload: { agentId, requestId, accepted: false, error: message },
      });
    }
  }

  private async handleAgentProviderSwitchRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider.switch.request" }>,
    source?: object,
  ): Promise<void> {
    const { requestId, agentId } = msg;
    if (
      msg.context === "blank" &&
      (!this.authorization.allowsPermission("workspace.write") ||
        !this.authorization.allowsPermission("hub.execute"))
    ) {
      this.emitForSource(
        {
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error:
              "Switching providers with blank context requires workspace.write and hub.execute.",
            code: "access_denied",
          },
        },
        source,
      );
      return;
    }
    try {
      if (msg.onlyIfSilent && msg.context !== "blank") {
        throw new Error("A silent-only provider switch requires blank context.");
      }
      const workspace =
        msg.context === "blank" ? await this.requireResidentOperationWorkspace(agentId) : null;
      const { type: _type, agentId: _agentId, requestId: _requestId, ...options } = msg;
      const input = {
        ...options,
        ...(workspace && { expectedWorkspaceId: workspace.workspaceId }),
      };
      const { agent, notice } = await this.agentManager.switchAgentProvider(agentId, input);
      const payload = await this.buildAgentPayload(agent);
      await this.agentUpdates.forwardLiveAgent(agent);
      this.emitForSource(
        {
          type: "agent.provider.switch.response",
          payload: {
            requestId,
            agentId,
            accepted: true,
            agent: payload,
            error: null,
            notice,
            pendingProviderSwitch: payload.pendingProviderSwitch,
          },
        },
        source,
      );
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "Failed to switch agent provider",
      );
      const message = getErrorMessage(error);
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to switch agent provider: ${message}`,
        },
      });
      this.emitForSource(
        {
          type: "agent.provider.switch.response",
          payload: {
            requestId,
            agentId,
            accepted: false,
            agent: null,
            error: message,
            notice: null,
          },
        },
        source,
      );
    }
  }

  private async readForkedTimeline(forkFrom?: AgentForkSource, sideChat = false) {
    if (!forkFrom) return undefined;
    // Creation authorizes the destination. Reading inherited messages also requires
    // the permission checked at ingress for an explicit fork-context read.
    if (!this.authorization.allowsPermission("workspace.read")) {
      throw new Error("Session is not authorized to read fork source history");
    }
    // This cursor is captured before the source has any visible rows.
    const cursor = forkFrom.boundaryCursor;
    if (sideChat && cursor?.epoch === "" && cursor.seq === 0) return [];
    const { timeline } = await this.loadForkSourceTimeline(forkFrom.sourceAgentId, "create");
    return sliceTimelineRowsAtBoundary(timeline.rows, {
      ...forkFrom,
      timelineEpoch: timeline.epoch,
    });
  }

  private async loadForkSourceTimeline(agentId: string, intent: "read" | "create") {
    const quiet = await this.agentManager.readSilentTopicTimeline(agentId, {
      direction: "tail",
      limit: 0,
    });
    if (quiet) return { snapshot: quiet.record, timeline: quiet.timeline };
    const source = this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
    if (!source || source.internal) throw new Error(`Agent not found: ${agentId}`);
    const snapshot =
      intent === "read"
        ? await this.loadAgentForRead(agentId, { purpose: "history" })
        : await ensureAgentLoaded(agentId, {
            agentManager: this.agentManager,
            agentStorage: this.agentStorage,
            logger: this.sessionLogger,
            purpose: "history",
          });
    if (!snapshot) {
      const local = await this.readLocalAgentTimeline(agentId, { direction: "tail", limit: 0 });
      return { snapshot: local.record, timeline: local.timeline };
    }
    return {
      snapshot,
      timeline: this.agentManager.fetchTimeline(agentId, { direction: "tail", limit: 0 }),
    };
  }

  private async handleAgentForkContextRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.fork_context.request" }>,
  ): Promise<void> {
    try {
      const readForkContext = async () => {
        await this.agentManager.waitForAgentClose(msg.agentId);
        const record = await this.agentStorage.get(msg.agentId);
        if (record?.archivedAt && !msg.boundaryCursor && !msg.boundaryMessageId) {
          const archived = this.agentManager.readArchivedForkContext(
            msg.agentId,
            record.archivedAt,
          );
          if (archived) return archived;
        }
        const { snapshot, timeline } = await this.loadForkSourceTimeline(msg.agentId, "read");
        return buildAgentForkContextAttachment({
          rows: timeline.rows,
          cursorBoundary: msg.boundaryCursor
            ? { timelineEpoch: timeline.epoch, cursor: msg.boundaryCursor }
            : null,
          boundaryMessageId: msg.boundaryMessageId,
          sourceAgentId: msg.agentId,
          sourceServerId: this.serverId,
          agentTitle: record?.title,
          cwd: snapshot.cwd,
        });
      };
      const forkContext = await readForkContext();

      this.emit({
        type: "agent.fork_context.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          attachment: forkContext.attachment,
          itemCount: forkContext.itemCount,
          boundaryCursor: forkContext.boundaryCursor,
          boundaryMessageId: forkContext.boundaryMessageId,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle agent.fork_context.request",
      );
      this.emit({
        type: "agent.fork_context.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          attachment: null,
          itemCount: 0,
          boundaryCursor: msg.boundaryCursor ?? null,
          boundaryMessageId: msg.boundaryMessageId ?? null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async prepareAgentMessage(agentId: string, text: string): Promise<void> {
    await ensureAgentLoaded(agentId, {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.sessionLogger,
    });
    await this.setProvisionalMessageTitle(agentId, text);
  }

  private async setProvisionalMessageTitle(agentId: string, text: string): Promise<void> {
    const stored = await this.agentStorage.get(agentId);
    if (stored && !stored.title && !stored.lastUserMessageAt) {
      const { provisionalTitle } = resolveCreateAgentTitles({ initialPrompt: text });
      if (provisionalTitle) await this.agentManager.setTitle(agentId, provisionalTitle);
    }
  }

  private async persistTopicPromptImages(
    images: readonly { data: string; mimeType: string }[] | undefined,
  ) {
    if (!images?.length) return;
    try {
      return await this.workspaceFilesSession.persistMessageImages(this.hostSourceId, images);
    } catch (error) {
      this.sessionLogger.warn({ err: error }, "Could not persist topic prompt images");
    }
  }

  private async storeHumanTopicAnchor(
    agentId: string,
    messageId: string | undefined,
    text: string | undefined,
    imageAttachments?: AgentRunOptions["imageAttachments"],
  ) {
    if (!this.persistTopicAnchor || !messageId || (text === undefined && !imageAttachments?.length))
      return;
    try {
      const agent = this.agentManager.getAgent(agentId);
      if (!agent?.workspaceId || agent.internal || !isMainControlAgentLabels(agent.labels)) return;
      const workspace = await this.workspaceRegistry.get(agent.workspaceId);
      if (
        !workspace?.topic ||
        workspace.archivedAt ||
        (await this.describeWorkspaceMain(workspace)).topic?.mainAgentId !== agentId
      )
        return;
      await this.persistTopicAnchor({
        workspaceId: workspace.workspaceId,
        mainAgentId: agentId,
        topicKey: `msg:${messageId}`,
        rootMessageId: messageId,
        rootPromptText: text ?? "",
        ...(imageAttachments?.length ? { imageAttachments } : {}),
      });
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, agentId, messageId },
        "Could not persist topic question",
      );
    }
  }

  private async readActiveTurnBackgroundMessages(
    agentId: string,
    turnId: string | undefined,
  ): Promise<Array<{ messageId: string; source: AgentPromptSource; prompt: string }>> {
    let rows: Array<{ item: { type: string; text?: string }; turnId?: string }> = [];
    if (typeof this.agentManager.getTimelineRows === "function") {
      rows = await this.agentManager.getTimelineRows(agentId).catch(() => []);
    } else if (typeof this.agentManager.getTimeline === "function") {
      rows = this.agentManager.getTimeline(agentId).map((item) => ({ item }));
    }
    const matchingRow = turnId
      ? rows.findLast(
          (row) =>
            row.turnId === turnId &&
            row.item.type === "user_message" &&
            typeof row.item.text === "string",
        )
      : rows.findLast(
          (row) => row.item.type === "user_message" && typeof row.item.text === "string",
        );
    const text = matchingRow?.item.text;
    if (!text || !isSystemInjectedEnvelope(text)) return [];
    const parsed = parseAgentMessages(text);
    if (
      !parsed?.length ||
      !parsed.every(
        ({ source }) => source?.kind === "agent-message" || source?.kind === "agent-notification",
      )
    )
      return [];
    return parsed.flatMap((entry) =>
      entry.source ? [{ messageId: entry.id, source: entry.source, prompt: entry.text }] : [],
    );
  }

  private async inspectRunningBackgroundReportTurn(agentId: string): Promise<{
    turnId: string | undefined;
    fallbackMessages: Array<{ messageId: string; source: AgentPromptSource; prompt: string }>;
  } | null> {
    if (!this.agentManager.hasInFlightRun(agentId)) return null;
    if (this.agentManager.isActiveTurnHumanInitiated?.(agentId) === true) return null;
    const live = this.agentManager.getAgent(agentId);
    const turnId = live?.activeForegroundTurnId ?? live?.activeTurnId ?? undefined;
    const trackedByDelivery = this.agentMessages.hasActiveBackgroundTurn?.(agentId) === true;
    const fallbackMessages = await this.readActiveTurnBackgroundMessages(agentId, turnId);
    if (!trackedByDelivery && !fallbackMessages.length) return null;
    return { turnId, fallbackMessages };
  }

  private waitForBackgroundReportTurnToFinish(
    agentId: string,
    timeoutMs: number,
  ): Promise<"finished" | "timed_out"> {
    if (!this.agentManager.hasInFlightRun(agentId)) return Promise.resolve("finished");
    if (timeoutMs <= 0) return Promise.resolve("timed_out");
    const signal = this.delivery.requestSignal;
    if (signal.aborted) {
      return Promise.reject(new DOMException("Wait aborted", "AbortError"));
    }
    return new Promise<"finished" | "timed_out">((resolveWait, rejectWait) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        unsubscribe?.();
        unsubscribe = null;
        signal.removeEventListener("abort", onAbort);
      };
      const finish = (outcome: "finished" | "timed_out") => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveWait(outcome);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectWait(new DOMException("Wait aborted", "AbortError"));
      };
      const checkIdle = () => {
        if (!this.agentManager.hasInFlightRun(agentId)) finish("finished");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (typeof this.agentManager.subscribe === "function") {
        unsubscribe = this.agentManager.subscribe(
          (event) => {
            if (event.type === "agent_removed" && event.agentId === agentId) {
              finish("finished");
              return;
            }
            if (event.type === "agent_state" && event.agent.id === agentId) {
              checkIdle();
              return;
            }
            if (
              event.type === "agent_stream" &&
              event.agentId === agentId &&
              (event.event.type === "turn_completed" ||
                event.event.type === "turn_canceled" ||
                event.event.type === "turn_failed")
            ) {
              checkIdle();
            }
          },
          { agentId, replayState: false },
        );
      }
      timer = setTimeout(() => finish("timed_out"), timeoutMs);
      checkIdle();
    });
  }

  private resolveHumanActiveTurnBehavior(
    requested: AgentActiveTurnBehavior | undefined,
    backgroundTurnRunning: boolean,
  ): "steer" | "interrupt" {
    if (backgroundTurnRunning) return "interrupt";
    return requested === "steer" ? "steer" : "interrupt";
  }

  private async resolveTopicPromptImages(
    targetAgent: { workspaceId?: string | null; internal?: boolean } | null | undefined,
    isMainControl: boolean,
    images: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>["images"],
    attachments?: readonly AgentAttachment[],
  ) {
    if (!images?.length || !targetAgent?.workspaceId || targetAgent.internal || !isMainControl) {
      return undefined;
    }
    const mention =
      getFrontendMentionIngress() &&
      attachments?.some((attachment) => attachment.type === "text" && attachment.mention);
    if (!mention && !(await this.workspaceRegistry.get(targetAgent.workspaceId))?.topic) {
      return undefined;
    }
    return this.persistTopicPromptImages(images);
  }

  private async waitAndCaptureInterruptedBackgroundReports(
    agentId: string,
    backgroundTurn: {
      turnId: string | undefined;
      fallbackMessages: Array<{ messageId: string; source: AgentPromptSource; prompt: string }>;
    },
  ): Promise<{
    interruptedDeliveryBatch?: InterruptedBackgroundBatch;
    fallbackRequeueMessages: Array<{
      messageId: string;
      source: AgentPromptSource;
      prompt: string;
    }>;
  }> {
    await this.waitForBackgroundReportTurnToFinish(agentId, this.backgroundReportGraceWaitMs);
    const liveAfterWait = this.agentManager.getAgent(agentId);
    const turnIdAfterWait =
      liveAfterWait?.activeForegroundTurnId ?? liveAfterWait?.activeTurnId ?? undefined;
    const stillRunningBackgroundTurn =
      this.agentManager.hasInFlightRun(agentId) &&
      this.agentManager.isActiveTurnHumanInitiated?.(agentId) !== true &&
      turnIdAfterWait === backgroundTurn.turnId;
    if (!stillRunningBackgroundTurn) {
      return { fallbackRequeueMessages: [] };
    }
    const interruptedDeliveryBatch = this.agentMessages.captureActiveBackgroundTurn?.(agentId);
    return {
      interruptedDeliveryBatch,
      fallbackRequeueMessages: interruptedDeliveryBatch ? [] : backgroundTurn.fallbackMessages,
    };
  }

  private requeueInterruptedBackgroundReports(
    agentId: string,
    captured: {
      interruptedDeliveryBatch?: InterruptedBackgroundBatch;
      fallbackRequeueMessages: Array<{
        messageId: string;
        source: AgentPromptSource;
        prompt: string;
      }>;
    },
  ): void {
    // Explicit reports have provider handoff receipts. Requeue only the other notifications.
    if (captured.interruptedDeliveryBatch) {
      const batch = captured.interruptedDeliveryBatch;
      const messages = batch.messages.filter(
        ({ childReported, source }) =>
          !childReported && !(source.kind === "agent-message" && source.reportStatus),
      );
      this.agentMessages.requeueBackgroundBatch?.({ ...batch, messages });
      return;
    }
    for (const entry of captured.fallbackRequeueMessages) {
      if (entry.source.kind === "agent-message" && entry.source.reportStatus) continue;
      this.agentMessages.enqueue({
        recipientId: agentId,
        messageId: entry.messageId,
        source: entry.source,
        prompt: entry.prompt,
        activeTurnBehavior: "queue",
      });
    }
  }

  private async dispatchHumanAgentMessage(
    agentId: string,
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
    prompt: AgentPromptInput,
    allowHumanAuthority: boolean,
    dispatch: Pick<
      Parameters<Session["sendHumanPrompt"]>[0],
      "handoff" | "waitForCommandOutcome" | "beforeDispatch"
    >,
    confirmationSignal: AbortSignal | undefined,
  ) {
    const targetAgent =
      this.agentManager.getAgent(agentId) ??
      (await this.agentStorage?.get?.(agentId).catch(() => null));
    const isMainControl = isMainControlAgentLabels(targetAgent?.labels);
    const imageAttachments = await this.resolveTopicPromptImages(
      targetAgent,
      isMainControl,
      msg.images,
      msg.attachments,
    );
    const backgroundTurn =
      isMainControl && !isSlashCommandPrompt(prompt)
        ? await this.inspectRunningBackgroundReportTurn(agentId)
        : null;
    const releaseBackgroundHold = backgroundTurn
      ? this.agentMessages.holdBackgroundDelivery?.(agentId)
      : undefined;
    try {
      const captured = backgroundTurn
        ? await this.waitAndCaptureInterruptedBackgroundReports(agentId, backgroundTurn)
        : undefined;
      const runOptions = imageAttachments ? { imageAttachments } : undefined;
      const reportReplacement =
        backgroundTurn &&
        captured &&
        (captured.interruptedDeliveryBatch || captured.fallbackRequeueMessages.length > 0);
      const signal = reportReplacement ? this.delivery.requestSignal : undefined;
      const replacementOptions = reportReplacement
        ? backgroundReportReplacementRunOptions(runOptions, backgroundTurn.turnId, () =>
            this.requeueInterruptedBackgroundReports(agentId, captured),
          )
        : runOptions;
      const result = await this.sendHumanPrompt(
        {
          agentId,
          prompt,
          messageId: msg.messageId,
          activeTurnBehavior: this.resolveHumanActiveTurnBehavior(
            msg.activeTurnBehavior,
            Boolean(reportReplacement),
          ),
          sessionMode: msg.sessionMode,
          runOptions: replacementOptions,
          ...(signal ? { admit: () => !signal.aborted } : {}),
          clearPendingPermissions: true,
          ...dispatch,
          isolateFromSourcedRiders: isMainControl,
        },
        allowHumanAuthority,
      );
      if (result.disposition === "turn_started") {
        await waitForAgentRunStartWithTimeout(
          this.agentManager,
          agentId,
          result.started,
          confirmationSignal,
        );
      }
      if (result.disposition !== "out_of_band") {
        await this.storeHumanTopicAnchor(agentId, msg.messageId, msg.text, imageAttachments);
      }
    } finally {
      releaseBackgroundHold?.();
    }
  }

  private recoverableAgentMessage(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
    prompt: AgentPromptInput,
    directParent: ReturnType<typeof readDirectParentRoute>,
    sourceAgentEvent: ReturnType<Session["authenticatedAgentNotificationEvent"]>,
    behavior: AgentMessageBehavior,
  ): RecoverableAgentMessage | undefined {
    if (!msg.sourceAgentId || sourceAgentEvent || msg.waitForDispatch) return undefined;
    return {
      messageId: msg.messageId ?? uuidv4(),
      prompt,
      source: {
        agentId: msg.sourceAgentId,
        serverId: msg.sourceAgentServerId,
        title: !msg.sourceAgentServerId
          ? (this.agentManager.getAgent(msg.sourceAgentId)?.config?.title ?? undefined)
          : undefined,
      },
      directParent,
      notifyOnFinish: msg.notifyDirectParentOnFinish,
      activeTurnBehavior: behavior,
      ...(behavior === "steer" ? { immediateSteer: true } : {}),
      sessionMode: msg.sessionMode,
      unarchive: !directParent,
    };
  }

  private async classifyReverseNotification(
    agentId: string,
    source: AgentPromptSource,
    messageId?: string,
  ) {
    const validateParent = this.agentMessages.validateParentOwnership;
    if (!validateParent || source.kind !== "agent-notification" || !source.serverId)
      return undefined;
    if (source.event === "finished" && !messageId?.startsWith("automatic-parent:"))
      return undefined;
    const subagentInbox = await this.agentMessages.classifyInbox?.(agentId, source);
    if (!subagentInbox) return undefined;
    // An older remote route can push before the parent's pull is bound.
    const validateDispatch = () =>
      validateParent({
        childAgentId: source.agentId,
        callerAgentId: agentId,
        serverId: source.serverId,
      });
    try {
      await validateDispatch();
      return { subagentInbox, validateDispatch };
    } catch {
      return undefined;
    }
  }

  private async prepareAgentMessageDispatch(
    agentId: string,
    source: AgentPromptSource,
    messageId?: string,
    validateDirectParent?: () => Promise<void>,
  ) {
    const inbox = await this.classifyReverseNotification(agentId, source, messageId);
    const verify = inbox?.validateDispatch ?? validateDirectParent;
    if (source.kind !== "agent-notification" || source.event !== "finished" || !messageId)
      return { subagentInbox: inbox?.subagentInbox, validateDispatch: verify };
    const address = {
      callerAgentId: agentId,
      childAgentId: source.agentId,
      serverId: source.serverId,
    };
    const assertNotSuperseded = () => {
      if (this.agentMessages.isRemoteFinishSuperseded?.(address, messageId))
        throw new ParentReportRecipientUnavailableError("Child already reported this result.");
    };
    assertNotSuperseded();
    return {
      subagentInbox: inbox?.subagentInbox,
      async validateDispatch() {
        await verify?.();
        assertNotSuperseded();
      },
    };
  }

  /** An agent sender's message waits for the running turn to end unless it asks otherwise. */
  private agentSenderBehavior(
    requested: AgentActiveTurnBehavior | undefined,
  ): AgentMessageBehavior {
    // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after 2027-05-22 once client
    // floor >= v0.17.2. Older CLIs and connected hosts send steer for every default agent send,
    // meaning wait for the turn to end, so only their interrupt stays an interrupt.
    if (!this.supports(CLIENT_CAPS.agentActiveTurnBehaviors))
      return requested === "interrupt" ? "interrupt" : "queue";
    return requested ?? "queue";
  }

  private humanSenderBehavior(requested?: AgentActiveTurnBehavior): "steer" | "interrupt" {
    return requested === "steer" ? "steer" : "interrupt";
  }

  private retryUnsentAgentMessage(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
    parent: ReturnType<typeof readDirectParentRoute>,
  ): ((error: unknown) => boolean) | undefined {
    if (!msg.sourceAgentId || (!msg.waitForDispatch && !parent)) return undefined;
    return (error) =>
      error instanceof AgentRunCancellationError ||
      error instanceof DirectParentRequiredError ||
      error instanceof ParentReportRecipientUnavailableError ||
      retainQueuedAgentMessage(error);
  }

  private async dispatchIdleAgentMessage(
    agentId: string,
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): Promise<void> {
    if (
      msg.sourceAgentId ||
      msg.sourceAgentServerId ||
      msg.sourceAgentEvent ||
      msg.sourceAgentReport ||
      msg.notifyDirectParentOnFinish
    ) {
      throw new Error("An idle-only message cannot be sent on behalf of another agent.");
    }
    const prompt = buildAgentPrompt(msg.text, msg.images, msg.attachments);
    const send = async (handoff?: QueueHandoff) => {
      const imageAttachments: AgentRunOptions["imageAttachments"] = msg.images?.length
        ? []
        : undefined;
      const { provisionalTitle } = resolveCreateAgentTitles({ initialPrompt: msg.text });
      await this.sendHumanPrompt({
        agentId,
        prompt,
        messageId: msg.messageId,
        requireIdleTurn: true,
        expectedMainControlWorkspaceId: msg.expectedMainControlWorkspaceId,
        runOptions: {
          imageAttachments,
          idleMessageProvisionalTitle: provisionalTitle ?? undefined,
        },
        handoff,
        beforeDispatch: async () => {
          if (imageAttachments) {
            const agent = this.agentManager.getAgent(agentId);
            const images = await this.resolveTopicPromptImages(
              agent,
              isMainControlAgentLabels(agent?.labels),
              msg.images,
            );
            if (images) imageAttachments.push(...images);
          }
          if (msg.sessionMode) await this.agentManager.setAgentMode(agentId, msg.sessionMode);
          await this.acceptSideChatPrompt(agentId, prompt);
          await handoff?.begin();
        },
      });
      await this.storeHumanTopicAnchor(agentId, msg.messageId, msg.text, imageAttachments);
    };
    if (msg.messageId) {
      await this.messageReceipts.send({
        agentId,
        messageId: msg.messageId,
        request: {
          prompt,
          idleOnly: true,
          sessionMode: msg.sessionMode,
          expectedMainControlWorkspaceId: msg.expectedMainControlWorkspaceId,
        },
        send: (begin, declined) => send({ begin, declined }),
      });
    } else {
      await send();
    }
  }

  private async handleIdleAgentMessageRequest(
    agentId: string,
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): Promise<void> {
    try {
      await this.dispatchIdleAgentMessage(agentId, msg);
      this.emit({
        type: "send_agent_message_response",
        payload: { requestId: msg.requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      if (this.delivery.requestSignal.aborted) return;
      const errorCode = error instanceof IdleAgentMessageAdmissionError ? error.code : undefined;
      if (!(error instanceof IdleAgentMessageRefusedError))
        this.handleAgentRunError(agentId, error, "Failed to send agent message");
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId,
          accepted: false,
          error: errorToFriendlyMessage(error),
          ...(errorCode ? { errorCode } : {}),
        },
      });
    }
  }

  private async handleSendAgentMessageRequest(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): Promise<void> {
    if (msg.expectedMainControlWorkspaceId !== undefined && msg.idleOnly !== true) {
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          accepted: false,
          error: "expectedMainControlWorkspaceId requires idleOnly.",
        },
      });
      return;
    }
    const resolved = await this.resolveAgentIdentifier(msg.agentId);
    if (!resolved.ok) {
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          accepted: false,
          error: resolved.error,
        },
      });
      return;
    }

    if (
      msg.reportReplyAttemptId !== undefined &&
      !(await this.canBindAgentReportReply(msg, resolved.agentId))
    ) {
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: resolved.agentId,
          accepted: false,
          error: "A report reply requires an authorized human message with exact binding IDs.",
        },
      });
      return;
    }

    // COMPAT(reportReplyWithoutAttempt): v0.18.0 sends without an attempt remain ordinary messages.
    if (msg.reportReplyAttemptId === undefined && msg.reportReplyId !== undefined) {
      msg = { ...msg, reportReplyId: undefined };
    }
    if (msg.idleOnly === true) return this.handleIdleAgentMessageRequest(resolved.agentId, msg);
    return this.handleOrdinaryAgentMessageRequest(resolved.agentId, msg);
  }

  private async canBindAgentReportReply(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
    agentId: string,
  ): Promise<boolean> {
    if (
      !msg.reportReplyId ||
      !msg.messageId ||
      msg.agentId !== agentId ||
      msg.idleOnly ||
      msg.sourceAgentId ||
      msg.sourceAgentServerId ||
      msg.sourceAgentEvent ||
      msg.sourceAgentReport ||
      msg.notifyDirectParentOnFinish ||
      !this.supportsAgentReportReplyReceipt()
    )
      return false;
    return this.isReportReplyTargetVisible(agentId);
  }

  private async isReportReplyTargetVisible(agentId: string): Promise<boolean> {
    const agent = this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
    return Boolean(agent && !agent.internal && this.isProviderVisibleToClient(agent.provider));
  }

  private async resolveAcceptedMainControlConfirmation(
    agentId: string,
    entryId: string | undefined,
  ): Promise<void> {
    const store = this.topicReadState;
    if (!store || !entryId?.startsWith("main-output:")) return;
    try {
      const agent = this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
      if (!agent?.workspaceId || agent.internal || !isMainControlAgentLabels(agent.labels)) return;
      const [scope] = await this.resolveTopicReadScopes({
        workspaceId: agent.workspaceId,
        mainAgentId: agentId,
      });
      if (!scope) return;
      const { snapshot, changed } = await store.resolveConfirmation(scope, entryId);
      if (changed)
        this.publishTopicReadUpdate?.({
          type: "workspace.topic_read.updated",
          payload: { snapshot },
        });
    } catch (error) {
      // The provider accepted the reply already. Receipt lookup or an idempotent resend
      // can finish publishing the resolution without submitting another provider turn.
      this.sessionLogger.warn(
        { err: error, agentId },
        "Failed to record Main Control confirmation reply",
      );
    }
  }

  private async handleAgentReportReplyOutcome(
    msg: Extract<SessionInboundMessage, { type: "agent.message.get_report_reply_outcome.request" }>,
  ): Promise<void> {
    const { agentId, messageId, reportReplyId, reportReplyAttemptId, requestId } = msg;
    let outcome: "accepted" | "unknown" | "absent" = "unknown";
    try {
      if (reportReplyAttemptId && this.supportsAgentReportReplyReceipt()) {
        outcome = (await this.isReportReplyTargetVisible(agentId))
          ? ((await this.messageReceipts.reportReplyOutcome?.(
              agentId,
              messageId,
              reportReplyId,
              reportReplyAttemptId,
            )) ?? "unknown")
          : "absent";
      }
    } catch (error) {
      this.sessionLogger.warn({ err: error, agentId }, "Failed to read report reply receipt");
    }
    if (outcome === "accepted")
      await this.resolveAcceptedMainControlConfirmation(agentId, reportReplyId);
    if (!this.authorization.allowsInbound(msg)) return;
    const response = {
      type: "agent.message.get_report_reply_outcome.response",
      payload: {
        requestId,
        outcome,
        ...(outcome === "accepted" ? { reportReplyAttemptId } : {}),
      },
    } as const;
    if (this.authorization.allowsOutbound(response)) this.delivery.reply(response);
  }

  private async handleOrdinaryAgentMessageRequest(
    agentId: string,
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): Promise<void> {
    try {
      const sourceAgentEvent = this.authenticatedAgentNotificationEvent(msg);
      const sourceAgentReport = this.authenticatedAgentReport(msg, sourceAgentEvent);

      const requested = msg.activeTurnBehavior;
      if (!msg.sourceAgentId && requested === "queue")
        throw new Error('activeTurnBehavior "queue" needs an agent sender');
      const prompt = buildAgentPrompt(msg.text, msg.images, msg.attachments);
      await this.acceptSideChatPrompt(agentId, prompt);
      this.sessionLogger.trace(
        {
          agentId,
          messageId: msg.messageId,
          activeTurnBehavior: msg.activeTurnBehavior,
          textPrefix: msg.text.slice(0, 80),
        },
        "agent.session.send_agent_message",
      );
      let queued!: () => void;
      const admitted = new Promise<void>((acceptAdmission) => {
        queued = acceptAdmission;
      });
      let queueAck:
        | { deliveryStatus: "queued"; activeTurnBehavior?: AgentMessageBehavior; guidance?: string }
        | undefined;
      const acknowledgeQueue = ({
        activeTurnBehavior,
        guidance,
      }: {
        activeTurnBehavior?: AgentMessageBehavior;
        guidance?: string;
      }) => {
        queueAck = { deliveryStatus: "queued", activeTurnBehavior, guidance };
        queued();
      };
      const directParent = readDirectParentRoute(this.getHostSourceId());
      const queuedContext = {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        agentMessages: this.agentMessages,
        finishSubscriptions: this.finishSubscriptions,
        serverId: this.serverId,
        logger: this.sessionLogger,
      };
      const behavior = msg.sourceAgentId
        ? this.agentSenderBehavior(requested)
        : this.humanSenderBehavior(requested);
      const allowHumanAuthority = !msg.sourceAgentServerId && !msg.sourceAgentEvent;
      const recoverable = this.recoverableAgentMessage(
        msg,
        prompt,
        directParent,
        sourceAgentEvent,
        behavior,
      );
      const send = async (handoff?: QueueHandoff) => {
        if (msg.sourceAgentId) {
          const validateDispatch = directParent
            ? () => validateDirectParentPrompt(queuedContext, agentId, directParent)
            : undefined;
          await validateDispatch?.();
          const confirmAtDispatch = Boolean(msg.waitForDispatch || directParent);
          if (!confirmAtDispatch) await handoff?.begin();
          const notification = await registerDirectParentPromptNotification(
            this.finishSubscriptions,
            agentId,
            directParent,
            msg.notifyDirectParentOnFinish,
            await usesDefaultParentReporting(queuedContext, agentId),
          );
          try {
            const source = {
              agentId: msg.sourceAgentId,
              serverId: msg.sourceAgentServerId,
              title: !msg.sourceAgentServerId
                ? (this.agentManager.getAgent(msg.sourceAgentId)?.config.title ?? undefined)
                : undefined,
            };
            const promptSource = sourceAgentEvent
              ? {
                  kind: "agent-notification" as const,
                  ...source,
                  event: sourceAgentEvent,
                  ...sourceAgentReport,
                }
              : { kind: "agent-message" as const, ...source };
            const admission = await this.prepareAgentMessageDispatch(
              agentId,
              promptSource,
              msg.messageId,
              validateDispatch,
            );
            const receipt = this.agentMessages.enqueue({
              recipientId: agentId,
              messageId: msg.messageId,
              handoff: confirmAtDispatch ? handoff : undefined,
              prompt,
              source: promptSource,
              ...admission,
              activeTurnBehavior: behavior,
              sessionMode: msg.sessionMode,
              clearPendingPermissions: false,
              unarchive: confirmAtDispatch ? false : undefined,
              waitForProviderOutcome: confirmAtDispatch,
              onDispatch: () => notification?.accept(),
            });
            acknowledgeQueue(receipt);
            await receipt.dispatched;
          } catch (error) {
            await notification?.reject().catch((cleanupError) => {
              this.sessionLogger.warn(
                { err: cleanupError, agentId },
                "Failed to remove rejected finish subscription",
              );
            });
            throw error;
          }
          return;
        }
        const reportReply = msg.reportReplyId !== undefined && handoff;
        await this.dispatchHumanAgentMessage(
          agentId,
          msg,
          prompt,
          allowHumanAuthority,
          reportReply
            ? {
                handoff: { ...reportReply, waitForForegroundConfirmation: true },
                waitForCommandOutcome: true,
              }
            : { beforeDispatch: handoff?.begin },
          reportReply ? undefined : this.delivery.requestSignal,
        );
      };
      const messageId = recoverable?.messageId ?? msg.messageId;
      const sent = messageId
        ? this.messageReceipts.send({
            agentId,
            messageId,
            reportReplyId: msg.reportReplyId,
            reportReplyAttemptId: msg.reportReplyAttemptId,
            queue: recoverable
              ? {
                  message: recoverable,
                  enqueue: (handoff) =>
                    enqueueRecoverableAgentMessage(queuedContext, agentId, recoverable, handoff),
                  onQueued: acknowledgeQueue,
                  retainOnError: retainQueuedAgentMessage,
                }
              : undefined,
            // Report metadata is outside the receipt shared with pull and older reverse senders.
            request: {
              prompt,
              sourceAgentId: msg.sourceAgentId,
              sourceAgentServerId: msg.sourceAgentServerId,
              sessionMode: msg.sessionMode,
              ...(directParent && msg.notifyDirectParentOnFinish === true
                ? { notifyDirectParentOnFinish: true }
                : {}),
              // Keep existing idempotency keys readable: legacy agent "steer" meant queue.
              activeTurnBehavior: behavior === "queue" ? "steer" : behavior,
              ...(msg.sourceAgentId && behavior === "steer" ? { immediateSteer: true } : {}),
            },
            send: async (begin, declined, onProviderOutcome) => {
              if (!msg.sourceAgentId) await this.prepareAgentMessage(agentId, msg.text);
              await send({ begin, declined, onProviderOutcome });
            },
            retryIfUnsent:
              msg.reportReplyId !== undefined
                ? (error) => error instanceof AgentCommandNotDispatchedError
                : this.retryUnsentAgentMessage(msg, directParent),
            retryIfNotAdmitted: (error) => !queueAck && error instanceof AgentMessageAdmissionError,
          })
        : send();
      void sent.catch((error) => {
        if (!msg.waitForDispatch && queueAck) {
          this.handleAgentRunError(agentId, error, "Failed to dispatch queued agent message");
        }
      });
      if (msg.waitForDispatch) await sent;
      else await Promise.race([sent, admitted]);
      await this.resolveAcceptedMainControlConfirmation(agentId, msg.reportReplyId);

      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId,
          accepted: true,
          ...(msg.waitForDispatch ? undefined : queueAck),
          ...(msg.reportReplyAttemptId !== undefined
            ? { reportReplyId: msg.reportReplyId, reportReplyAttemptId: msg.reportReplyAttemptId }
            : {}),
          error: null,
        },
      });
    } catch (error) {
      if (this.delivery.requestSignal.aborted) return;
      this.handleAgentRunError(agentId, error, "Failed to send agent message");
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId,
          accepted: false,
          error: errorToFriendlyMessage(error),
        },
      });
    }
  }

  private authenticatedAgentNotificationEvent(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): NonNullable<typeof msg.sourceAgentEvent> | undefined {
    if (
      !msg.sourceAgentEvent ||
      !msg.messageId ||
      !msg.sourceAgentServerId ||
      !this.authenticateAgentNotificationEvent?.(msg.sourceAgentServerId)
    )
      return undefined;
    return msg.sourceAgentEvent;
  }

  private authenticatedAgentReport(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
    event: ReturnType<Session["authenticatedAgentNotificationEvent"]>,
  ) {
    if (!msg.sourceAgentReport) return undefined;
    if (
      event !== "finished" ||
      !msg.sourceAgentId ||
      msg.waitForDispatch !== true ||
      this.agentSenderBehavior(msg.activeTurnBehavior) !== "queue"
    ) {
      throw new Error("Report metadata requires an authenticated queued completion notification.");
    }
    return msg.sourceAgentReport;
  }

  private async handleWaitForFinish(
    agentIdOrIdentifier: string,
    requestId: string,
    timeoutMs?: number,
  ): Promise<void> {
    const sourceSignal = this.delivery.requestSignal;
    sourceSignal.throwIfAborted();
    const resolved = await this.resolveAgentIdentifier(agentIdOrIdentifier);
    if (!resolved.ok) {
      this.emit({
        type: "wait_for_finish_response",
        payload: {
          requestId,
          status: "error",
          final: null,
          error: resolved.error,
          lastMessage: null,
        },
      });
      return;
    }

    const agentId = resolved.agentId;
    const abortController = new AbortController();
    const hasTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
    const timeoutHandle = hasTimeout
      ? setTimeout(() => {
          abortController.abort("timeout");
        }, timeoutMs)
      : null;

    try {
      await this.agentMessages.waitForDispatch(
        agentId,
        AbortSignal.any([abortController.signal, sourceSignal]),
      );

      const live = this.agentManager.getAgent(agentId);
      if (!live) {
        const settled = await this.readSettledAgent(agentId, true);
        if (!settled) {
          this.emit({
            type: "wait_for_finish_response",
            payload: {
              requestId,
              status: "error",
              final: null,
              error: `Agent not found: ${agentId}`,
              lastMessage: null,
            },
          });
          return;
        }
        const { record, lastMessage } = settled;
        const final = this.buildStoredAgentPayload(record);
        let status: "permission" | "error" | "idle";
        if (record.attentionReason === "permission") {
          status = "permission";
        } else if (record.lastStatus === "error") {
          status = "error";
        } else {
          status = "idle";
        }
        const error = resolveWaitForFinishError({ status, final });
        this.emit({
          type: "wait_for_finish_response",
          payload: { requestId, status, final, error, lastMessage },
        });
        return;
      }

      const result = await this.agentManager.waitForAgentEvent(agentId, {
        signal: AbortSignal.any([abortController.signal, sourceSignal]),
        waitForActive: true,
        completionResponse: true,
      });
      const final = await this.buildAgentPayload(result.completionSnapshot ?? live);
      if (!this.isProviderVisibleToClient(final.provider)) {
        throw new Error(`Agent ${agentId} disappeared while waiting`);
      }

      let status: "permission" | "error" | "idle";
      if (result.permission) {
        status = "permission";
      } else if (result.status === "error") {
        status = "error";
      } else {
        status = "idle";
      }
      const error = resolveWaitForFinishError({ status, final });

      this.emit({
        type: "wait_for_finish_response",
        payload: { requestId, status, final, error, lastMessage: result.lastMessage },
      });
    } catch (error) {
      if (sourceSignal.aborted) return;
      const isAbort =
        error instanceof Error &&
        (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"));
      if (!isAbort) {
        const message = errorToFriendlyMessage(error);
        this.sessionLogger.error({ err: error, agentId }, "wait_for_finish_request failed");
        const final = await this.getAgentPayloadById(agentId);
        this.emit({
          type: "wait_for_finish_response",
          payload: {
            requestId,
            status: "error",
            final,
            error: message,
            lastMessage: null,
          },
        });
        return;
      }

      const final = await this.getAgentPayloadById(agentId);
      if (!final) {
        throw new Error(`Agent ${agentId} disappeared while waiting`, { cause: error });
      }
      this.emit({
        type: "wait_for_finish_response",
        payload: { requestId, status: "timeout", final, error: null, lastMessage: null },
      });
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  /**
   * Emit a message to the client
   */
  // COMPAT(explicitEventSubscriptions): added in v0.8.0, remove legacy broadcasts after 2027-03-08.
  private wantsEvent(event: SessionEventSubscription, source?: object): boolean {
    // COMPAT(workspaceSetupObservation): added in v0.12.0, remove global setup delivery after 2027-04-19 once client floor >= v0.12.0.
    if (
      event === "workspace_setup_progress" &&
      source &&
      this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, source)
    )
      return false;
    for (const subscription of this.eventSubscriptions.values()) {
      if (
        (!source || subscription.owner.source === source) &&
        subscription.events.has(event) &&
        !(
          event === "workspace_setup_progress" &&
          this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, subscription.owner.source)
        )
      )
        return true;
    }
    if (!source && this.clientSources.size > 0) {
      return [...this.clientSources.keys()].some((candidate) => this.wantsEvent(event, candidate));
    }
    if (source && this.delivery.isModern(source)) return false;
    if (!source && !this.delivery.hasLegacySources()) return false;
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
    const capabilities = source
      ? (this.clientSources.get(source)?.capabilities ?? this.clientCapabilities)
      : this.clientCapabilities;
    return legacyWantsEvent(event, capabilities);
  }

  private emitEventToOwner(
    subscription: { owner: OwnedSubscription; notifications: boolean },
    message: SessionOutboundMessage,
    notified: Set<object>,
  ): void {
    if (
      message.type !== "agent_attention_required" &&
      message.type !== "terminal_attention_required"
    ) {
      subscription.owner.emit(message);
      return;
    }
    const shouldNotify =
      message.payload.shouldNotify &&
      subscription.notifications &&
      !notified.has(subscription.owner.source);
    subscription.owner.emit(
      message.type === "agent_attention_required"
        ? { ...message, payload: { ...message.payload, shouldNotify } }
        : { ...message, payload: { ...message.payload, shouldNotify } },
    );
    if (shouldNotify) notified.add(subscription.owner.source);
  }

  private emitSubscribedEvent(message: SessionOutboundMessage, onlySource?: object): boolean {
    const event = sessionEventCategory(message);
    if (!event) return false;
    if (!this.authorization.allowsOutbound(message)) return true;
    const delivered = new Set<object>();
    const notified = new Set<object>();
    for (const subscription of this.eventSubscriptions.values()) {
      const { source, signal } = subscription.owner;
      if (
        signal.aborted ||
        !subscription.events.has(event) ||
        (onlySource && source !== onlySource) ||
        !this.supportsSubscribedEvent(event, source)
      )
        continue;
      this.emitEventToOwner(subscription, message, notified);
      delivered.add(subscription.owner.source);
    }
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
    if (this.onMessageToSource && this.clientSources.size > 0) {
      for (const source of this.clientSources.keys()) {
        if (
          (!onlySource || source === onlySource) &&
          !delivered.has(source) &&
          this.wantsUnownedEvent(event, source)
        )
          this.onMessageToSource(source, this.workspaceSetupMessageForClient(message, source));
      }
    } else if (delivered.size === 0 && this.wantsUnownedEvent(event, onlySource))
      this.onMessage(message);
    return true;
  }

  private supportsSubscribedEvent(event: SessionEventSubscription, source: object): boolean {
    if (event === "workspace.topic.anchor.updated")
      return this.supportsForSource(CLIENT_CAPS.workspaceButlerV1, source);
    if (event === "workspace_setup_progress")
      return !this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, source);
    return true;
  }

  private wantsUnownedEvent(event: SessionEventSubscription, source?: object): boolean {
    // COMPAT(workspaceTopicAnchorEvents): added in v0.18.0, remove after 2027-06-01 once older raw listeners are gone.
    // Owned event support predates this category. Keep the original push until a
    // subscription on this source takes over.
    if (event === "workspace.topic.anchor.updated") {
      return source
        ? this.supportsForSource(CLIENT_CAPS.workspaceButlerV1, source)
        : this.supports(CLIENT_CAPS.workspaceButlerV1);
    }
    return !this.delivery.isModern(source) && this.wantsEvent(event, source);
  }

  private emit(msg: SessionOutboundMessage): void {
    if (!this.authorization.allowsOutbound(msg)) return;
    if (msg.type === "workspace_setup_progress") {
      const { workspaceId, subscriptionId: _subscriptionId, ...snapshot } = msg.payload;
      this.workspaceSetupObservation.publish(workspaceId, snapshot);
      return;
    }
    if (this.delivery.reply(msg)) return;
    if (this.emitSubscribedEvent(msg)) return;
    // JSON.stringify(msg) is only computed when trace is enabled — it runs for
    // every outbound message otherwise, and trace is disabled by default.
    // Optional-chained because test logger stubs don't implement isLevelEnabled.
    if (this.sessionLogger.isLevelEnabled?.("trace")) {
      this.sessionLogger.trace(
        {
          messageType: msg.type,
          payloadBytes: JSON.stringify(msg).length,
        },
        "agent.session.outbound",
      );
    }
    if (msg.type === "workspace_setup_status_response") {
      if (this.clientSources.size > 0 && this.onMessageToSource) {
        for (const [source] of this.clientSources) {
          this.onMessageToSource(source, this.workspaceSetupMessageForClient(msg, source));
        }
        return;
      }
      msg = this.workspaceSetupMessageForClient(msg);
    }
    this.onMessage(msg);
  }

  // COMPAT(workspaceSetupBlocked): added in v0.8.0, remove after 2027-03-07 once client floor >= v0.8.0.
  private workspaceSetupMessageForClient(
    message: SessionOutboundMessage,
    source?: object,
  ): SessionOutboundMessage {
    if (
      message.type !== "workspace_setup_progress" &&
      message.type !== "workspace_setup_status_response"
    )
      return message;
    const supportsBlocked = source
      ? this.supportsForSource(CLIENT_CAPS.workspaceSetupBlocked, source)
      : this.supports(CLIENT_CAPS.workspaceSetupBlocked);
    const snapshot =
      message.type === "workspace_setup_progress" ? message.payload : message.payload.snapshot;
    if (supportsBlocked || snapshot?.status !== "blocked") return message;
    const legacySnapshot = {
      ...snapshot,
      status: "failed" as const,
      error:
        "Workspace setup is blocked pending approval of code from a fork pull request. Update Paseo to review and run setup.",
    };
    return message.type === "workspace_setup_progress"
      ? { ...message, payload: { ...message.payload, ...legacySnapshot } }
      : { ...message, payload: { ...message.payload, snapshot: legacySnapshot } };
  }

  private emitBinary(frame: Uint8Array): void {
    if (!this.onBinaryMessage) {
      return;
    }
    try {
      this.onBinaryMessage(frame);
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to emit binary frame");
    }
  }

  private async emitBinaryReply(frame: Uint8Array, source?: object): Promise<void> {
    if (source && this.onBinaryMessageToSource) {
      this.delivery.authorizeBinaryReply(frame, source);
      await this.onBinaryMessageToSource(source, frame);
      return;
    }
    this.emitBinary(frame);
  }

  private observeSourceSend(send: () => void | Promise<void>): Promise<void> {
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(send());
    } catch (error) {
      pending = Promise.reject(error);
    }
    // Legacy producers fire and forget; owned streams await the same failure.
    void pending.catch((error) => {
      if (!(error instanceof SourceDeliveryClosedError)) {
        this.sessionLogger.warn({ err: error }, "Failed to emit source frame");
      }
    });
    return pending;
  }

  private emitForSource(msg: SessionOutboundMessage, source?: object): void {
    if (source && this.onMessageToSource) {
      msg = this.delivery.authorizeReply(msg, source);
      this.onMessageToSource(source, msg);
      return;
    }
    this.emit(msg);
  }

  /**
   * Clean up session resources
   */
  public async cleanup(): Promise<void> {
    this.sessionLogger.trace({}, "agent.session.lifecycle.cleanup");
    this.isCleanedUp = true;
    this.unsubscribeSetupObservation();
    await this.delivery.close();

    if (this.unsubscribeAgentEvents) {
      this.unsubscribeAgentEvents();
      this.unsubscribeAgentEvents = null;
    }
    this.unsubscribeProjectMutations?.();
    this.unsubscribeProjectMutations = null;
    this.unsubscribePluginChanges?.();
    this.unsubscribePluginChanges = null;
    this.unsubscribeProviderFailover?.();
    this.unsubscribeProviderFailover = null;
    this.unsubscribeWorkspaceMutations?.();
    this.unsubscribeWorkspaceMutations = null;
    this.unsubscribeMainWorkspaceChanges?.();
    this.unsubscribeMainWorkspaceChanges = null;
    this.agentUpdates.dispose();
    await this.hubExecutionController?.cleanup();
    if (this.unsubscribeTerminalWorkspaceContributionEvents) {
      this.unsubscribeTerminalWorkspaceContributionEvents();
      this.unsubscribeTerminalWorkspaceContributionEvents = null;
    }
    this.providerCatalogSession.dispose();

    this.terminalController.dispose();

    this.checkoutSession.cleanup();

    this.workspaceGitObserver.dispose();
  }
}

interface CloneRepositoryInput {
  name: string;
  displayName: string;
  cloneUrl: string;
}

function normalizeCloneRepository(input: {
  repo: string;
  cloneProtocol?: "https" | "ssh";
}): CloneRepositoryInput {
  const trimmed = input.repo.trim();
  if (!trimmed) {
    throw new Error("Repository is required");
  }

  const remote = parseGitRemoteLocation(trimmed);
  if (remote) {
    const segments = remote.path.split("/").filter(Boolean);
    const name = segments.at(-1);
    if (!name || !isValidGitHubRepoSegment(name)) {
      throw new Error("Repository name contains invalid characters");
    }
    return { name, displayName: remote.path, cloneUrl: trimmed };
  }

  const [owner, rawName, ...extra] = trimmed.split("/");
  if (!owner || !rawName || extra.length > 0) {
    throw new Error("Repository must use owner/repo format or a git remote URL");
  }
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (!isValidGitHubRepoSegment(owner) || !isValidGitHubRepoSegment(name)) {
    throw new Error("Repository contains invalid characters");
  }
  if (!input.cloneProtocol) {
    throw new Error("Clone protocol is required for owner/repo repository names");
  }
  const cloneUrl =
    input.cloneProtocol === "ssh"
      ? `git@github.com:${owner}/${name}.git`
      : `https://github.com/${owner}/${name}.git`;
  return {
    name,
    displayName: `${owner}/${name}`,
    cloneUrl,
  };
}

function isValidGitHubRepoSegment(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/u.test(value);
}

function sessionEventCategory(message: SessionOutboundMessage): SessionEventSubscription | null {
  switch (message.type) {
    case "project.update":
    case "workspace.topic.anchor.updated":
    case "providers_snapshot_update":
    case "agent_attention_required":
    case "agent_permission_request":
    case "agent_permission_resolved":
    case "checkout_status_update":
    case "script_status_update":
    case "workspace_setup_progress":
    case "agent.provider_subagents.update":
    case "agent.background_work.update":
    case "provider.failover.status_changed":
    case "terminal_attention_required":
    case "activity_log":
    case "hub.execution.agent.update":
    case "hub.execution.agent.stream":
      return message.type;
    case "status":
      return statusEventCategory(message.payload.status);
    default:
      return null;
  }
}

function statusEventCategory(status: string): SessionEventSubscription | null {
  switch (status) {
    case "server_info":
    case "daemon_config_changed":
    case "plugin_catalog_changed":
    case "plugin_settings_changed":
      return `status.${status}`;
    default:
      return null;
  }
}

// COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
function legacyWantsEvent(
  event: SessionEventSubscription,
  capabilities: ReadonlySet<ClientCapability>,
): boolean {
  if (event === "project.update" && !capabilities.has(CLIENT_CAPS.projectUpdates)) return false;
  switch (event) {
    case "project.update":
    case "providers_snapshot_update":
    case "agent_attention_required":
    case "agent_permission_request":
    case "agent_permission_resolved":
      return !capabilities.has(CLIENT_CAPS.explicitEventSubscriptions);
    case "workspace.topic.anchor.updated":
      return capabilities.has(CLIENT_CAPS.workspaceButlerV1);
    case "agent.provider_subagents.update":
      return capabilities.has(CLIENT_CAPS.providerSubagents);
    // Old apps parse outbound messages strictly and do not know this type.
    case "agent.background_work.update":
    case "provider.failover.status_changed":
      return false;
    default:
      return true;
  }
}

function createHostSession(options: SessionOptions, session: Session): ConnectedHostSession | null {
  if (!options.connectedHosts) return null;
  return new ConnectedHostSession(
    options.connectedHosts,
    session.delivery,
    { sourceId: options.sourceId ?? "owner", manageSources: false },
    () => session.getPermissions(),
    (message) => session.publish(message),
    () => session.isRouted(),
    session.getSessionId(),
    () => options.getConnectedHostBufferedAmount?.() ?? 0,
  );
}

function hostSource(options: SessionOptions): string {
  return options.sourceId ?? "owner";
}

function dedupeSlashCommands<T extends { name: string }>(commands: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    unique.push(command);
  }
  return unique;
}

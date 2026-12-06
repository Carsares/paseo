import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { useShallow } from "zustand/react/shallow";
import type {
  DaemonClient,
  FetchRecentProviderSessionEntry,
} from "@getpaseo/client/internal/daemon-client";
import {
  parseServerInfoStatusPayload,
  type ProviderSubagentDescriptorPayload,
  type ServerInfoStatusPayload,
} from "@getpaseo/protocol/messages";
import { AgentStreamView } from "@/agent-stream/view";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  requiresImportSessionsHostUpgrade,
  resolveImportTarget,
} from "@/components/import-session-sheet-view-model";
import { useProviderIcon } from "@/components/provider-icons";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  resolveComposerTrackControlClearance,
  resolveComposerTrackTailClearance,
} from "@/composer/pill-styles";
import { ComposerTrackBar } from "@/composer/tracks";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { getAgentPanelCopy, type AgentPanelCopy } from "@/i18n/domains/agent-panel";
import { usePaneContext } from "@/panels/pane-context";
import { PaneSubtitle } from "@/panels/pane-subtitle";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { SheetTab } from "@/stores/workspace-layout-store";
import { ParentAgentCallout } from "@/subagents/parent";
import { type SubagentRow, useSubagentsForParent } from "@/subagents/select";
import { useSubagentSheetTab } from "@/subagents/sheet-tab";
import { SubagentsTrack } from "@/subagents/track";
import {
  providerSubagentKey,
  providerSubagentLifecycleStatus,
  refreshProviderSubagents,
  observeProviderSubagentTimeline,
  loadOlderProviderSubagentTimeline,
  useProviderSubagentStore,
} from "@/subagents/provider-store";
import { useTranslation } from "react-i18next";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import { deriveSubagentStatusBucket } from "@/subagents";
import { TIMELINE_FETCH_PAGE_SIZE } from "@/timeline/timeline-fetch-policy";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";

const EMPTY_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_STREAM_ITEMS: StreamItem[] = [];
const NOOP_SUBAGENT = () => undefined;
const PUBLIC_IMPORT_VERIFY_LIMIT = 50;

export type ProviderSubagentUnavailableReason =
  | { kind: "offline" }
  | { kind: "missingDescriptor" }
  | { kind: "stillRunning" }
  | { kind: "missingReadPermission" }
  | { kind: "missingWritePermission" }
  | { kind: "hostUpgradeRequired" }
  | { kind: "projectionNotImportable" }
  | { kind: "lookupFailed"; message: string };

type ProviderSubagentContinuationState =
  | { kind: "closed" }
  | { kind: "already-managed"; managedAgentId: string; managedWorkspaceId: string | null }
  | {
      kind: "confirm";
      entry: FetchRecentProviderSessionEntry;
      isScopedListing: boolean;
      importError: string | null;
    }
  | { kind: "unavailable"; reason: ProviderSubagentUnavailableReason };

export function hasProviderSubagentReadPermission(
  permissions: readonly string[] | undefined,
): boolean {
  return !permissions || permissions.includes("workspace.read");
}

export function hasProviderSubagentImportPermission(
  permissions: readonly string[] | undefined,
): boolean {
  return !permissions || permissions.includes("workspace.write");
}

export function isToolCallOnlyProviderSubagent(
  descriptor: Pick<ProviderSubagentDescriptorPayload, "id" | "toolCallId"> | null,
): boolean {
  if (!descriptor) return false;
  const toolCallId = descriptor.toolCallId?.trim();
  return Boolean(toolCallId && descriptor.id.trim() === toolCallId);
}

export function findManagedAgentForProviderSubagent(
  agents: ReadonlyMap<string, Agent> | undefined,
  agentDetails: ReadonlyMap<string, Agent> | undefined,
  provider: string | null | undefined,
  projectionId: string,
): Agent | null {
  const normalizedProvider = provider?.trim();
  const normalizedProjectionId = projectionId.trim();
  if (!normalizedProvider || !normalizedProjectionId) return null;
  const matches = (agent: Agent) =>
    agent.provider === normalizedProvider &&
    Boolean(
      agent.persistence &&
      (agent.persistence.sessionId === normalizedProjectionId ||
        agent.persistence.nativeHandle === normalizedProjectionId),
    );
  for (const collection of [agents, agentDetails]) {
    if (!collection) continue;
    for (const agent of collection.values()) {
      if (matches(agent)) return agent;
    }
  }
  return null;
}

function acceptImportedAgentSnapshot(serverId: string, hydrated: Agent): void {
  try {
    getHostRuntimeStore().acceptAgentSnapshot(serverId, hydrated);
    return;
  } catch {
    // Isolated environments without a registered host directory fall back to direct store update.
  }
  useSessionStore.getState().setAgents(serverId, (previous) => {
    const next = new Map(previous);
    next.set(hydrated.id, hydrated);
    return next;
  });
}

type ProviderSubagentServerFeatures = Pick<ServerInfoStatusPayload, "features"> | null;

function readLivePermissions(
  client: Pick<DaemonClient, "getLastServerInfoMessage"> | null,
): readonly string[] | undefined {
  return client?.getLastServerInfoMessage?.()?.permissions;
}

function evaluateContinuationPrecheck(input: {
  client: DaemonClient | null;
  isConnected: boolean;
  descriptor: ProviderSubagentDescriptorPayload | null;
  permissions: readonly string[] | undefined;
  serverInfo: ProviderSubagentServerFeatures;
  targetWorkspaceId: string;
}): ProviderSubagentUnavailableReason | null {
  if (!input.client || !input.isConnected) return { kind: "offline" };
  if (!input.descriptor) return { kind: "missingDescriptor" };
  if (input.descriptor.status === "running") return { kind: "stillRunning" };
  if (!hasProviderSubagentReadPermission(input.permissions)) {
    return { kind: "missingReadPermission" };
  }
  if (!hasProviderSubagentImportPermission(input.permissions)) {
    return { kind: "missingWritePermission" };
  }
  if (
    requiresImportSessionsHostUpgrade({
      supportsSnapshot: input.serverInfo?.features?.providersSnapshot === true,
      workspaceId: input.targetWorkspaceId,
      supportsWorkspaceTarget: input.serverInfo?.features?.importSessionWorkspaceTarget === true,
    })
  ) {
    return { kind: "hostUpgradeRequired" };
  }
  // Tool-call sidechain projections (such as Claude Task `toolu_*` ids) never correspond to an
  // independent importable session handle; refuse without attempting a write against them.
  if (isToolCallOnlyProviderSubagent(input.descriptor)) {
    return { kind: "projectionNotImportable" };
  }
  return null;
}

function canRetryUnavailableReason(reason: ProviderSubagentUnavailableReason): boolean {
  return (
    reason.kind === "offline" ||
    reason.kind === "missingDescriptor" ||
    reason.kind === "stillRunning" ||
    reason.kind === "lookupFailed" ||
    reason.kind === "projectionNotImportable"
  );
}

function resolveContinuationSheetTitle(
  state: ProviderSubagentContinuationState,
  copy: AgentPanelCopy,
): string {
  if (state.kind === "confirm") return copy.providerSubagent.confirmTitle;
  if (state.kind === "already-managed") return copy.providerSubagent.alreadyManagedTitle;
  return copy.providerSubagent.unavailableTitle;
}

function resolveChildTrackClearance(childCount: number, isCompact: boolean) {
  if (childCount === 0) return { tail: 0, controls: 0 };
  return {
    tail: resolveComposerTrackTailClearance(isCompact),
    controls: resolveComposerTrackControlClearance(isCompact),
  };
}

function ProviderSubagentChildTrack({
  serverId,
  rows,
  onOpenProviderSubagent,
  sheetTabFor,
}: {
  serverId: string;
  rows: ReturnType<typeof useSubagentsForParent>;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  sheetTabFor: (row: SubagentRow) => SheetTab | null;
}) {
  if (rows.length === 0) return null;
  return (
    <ComposerTrackBar>
      <SubagentsTrack
        serverId={serverId}
        rows={rows}
        onOpenSubagent={NOOP_SUBAGENT}
        onOpenProviderSubagent={onOpenProviderSubagent}
        sheetTabFor={sheetTabFor}
        onArchiveSubagent={NOOP_SUBAGENT}
      />
    </ComposerTrackBar>
  );
}

function formatProviderLabel(provider: string): string {
  return provider
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function useProviderSubagentDescriptor(
  target: { kind: "provider_subagent"; parentAgentId: string; subagentId: string },
  context: { serverId: string },
): PanelDescriptor {
  const descriptor = useProviderSubagentStore((state) =>
    state.descriptors.get(
      providerSubagentKey(context.serverId, target.parentAgentId, target.subagentId),
    ),
  );
  const parentProvider = useSessionStore(
    (state) => state.sessions[context.serverId]?.agents.get(target.parentAgentId)?.provider,
  );
  const provider = descriptor?.provider ?? parentProvider ?? "agent";
  // The task names the tab; the subagent type is supporting detail beside the provider.
  const subagentType = descriptor?.title?.trim();
  const label = descriptor?.description?.trim() || subagentType || "Subagent";
  const providerLabel = `${formatProviderLabel(provider)} subagent`;
  return {
    label,
    subtitle:
      subagentType && subagentType !== label ? `${subagentType} · ${providerLabel}` : providerLabel,
    tooltip: label,
    titleState: descriptor ? "ready" : "loading",
    icon: useProviderIcon(provider, context.serverId),
    statusBucket: descriptor
      ? deriveSubagentStatusBucket(providerSubagentLifecycleStatus(descriptor.status))
      : null,
  };
}

function formatUnavailableReason(
  reason: ProviderSubagentUnavailableReason,
  providerLabel: string,
  projectionId: string,
  copy: AgentPanelCopy,
): string {
  switch (reason.kind) {
    case "offline":
      return copy.providerSubagent.reasons.offline;
    case "missingDescriptor":
      return copy.providerSubagent.reasons.missingDescriptor;
    case "stillRunning":
      return copy.providerSubagent.reasons.stillRunning;
    case "missingReadPermission":
      return copy.providerSubagent.reasons.missingReadPermission;
    case "missingWritePermission":
      return copy.providerSubagent.reasons.missingWritePermission;
    case "hostUpgradeRequired":
      return copy.providerSubagent.reasons.hostUpgradeRequired;
    case "projectionNotImportable":
      return copy.providerSubagent.reasons.projectionNotImportable(providerLabel, projectionId);
    case "lookupFailed":
      return copy.providerSubagent.reasons.lookupFailed(reason.message);
  }
}

function ConfirmContinuationBody({
  state,
  providerLabel,
  projectionId,
  copy,
  isImporting,
  canOpenImportSheet,
  onClose,
  onConfirmImport,
  onOpenParent,
  onOpenImportSheet,
}: {
  state: Extract<ProviderSubagentContinuationState, { kind: "confirm" }>;
  providerLabel: string;
  projectionId: string;
  copy: AgentPanelCopy;
  isImporting: boolean;
  canOpenImportSheet: boolean;
  onClose: () => void;
  onConfirmImport: () => void;
  onOpenParent: () => void;
  onOpenImportSheet: () => void;
}) {
  return (
    <>
      <Alert
        variant="info"
        title={copy.providerSubagent.readOnlyBadge}
        description={copy.providerSubagent.confirmDescription(providerLabel)}
        testID="provider-subagent-continuation-disclosure"
      />
      <View style={styles.identityCard} testID="provider-subagent-continuation-identity">
        <Text style={styles.identityLine}>
          {copy.providerSubagent.confirmProjectionLabel(projectionId)}
        </Text>
        <Text style={styles.identityLine}>
          {copy.providerSubagent.confirmHandleLabel(state.entry.providerHandleId)}
        </Text>
        {state.entry.cwd ? (
          <Text style={styles.identityLine}>
            {copy.providerSubagent.confirmCwdLabel(state.entry.cwd)}
          </Text>
        ) : null}
      </View>
      {state.importError ? (
        <Alert
          variant="error"
          description={copy.providerSubagent.reasons.importFailed(state.importError)}
          testID="provider-subagent-continuation-error"
        />
      ) : null}
      <View style={styles.sheetActions}>
        <Button
          variant="outline"
          onPress={onClose}
          disabled={isImporting}
          testID="provider-subagent-continuation-cancel"
        >
          {copy.providerSubagent.cancelButton}
        </Button>
        <Button
          variant="default"
          onPress={onConfirmImport}
          disabled={isImporting}
          testID="provider-subagent-continuation-confirm"
        >
          {isImporting
            ? copy.providerSubagent.importingButton
            : copy.providerSubagent.confirmButton}
        </Button>
      </View>
      {state.importError ? (
        <View style={styles.fallbackActions}>
          <Button
            variant="ghost"
            size="sm"
            onPress={onOpenParent}
            disabled={isImporting}
            testID="provider-subagent-fallback-open-parent"
          >
            {copy.providerSubagent.openParentAction}
          </Button>
          {canOpenImportSheet ? (
            <Button
              variant="ghost"
              size="sm"
              onPress={onOpenImportSheet}
              disabled={isImporting}
              testID="provider-subagent-fallback-open-import"
            >
              {copy.providerSubagent.openImportAction}
            </Button>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function AlreadyManagedBody({
  state,
  copy,
  onClose,
  onOpenManagedAgent,
}: {
  state: Extract<ProviderSubagentContinuationState, { kind: "already-managed" }>;
  copy: AgentPanelCopy;
  onClose: () => void;
  onOpenManagedAgent: (agentId: string, agentWorkspaceId: string | null) => void;
}) {
  const handleOpen = useCallback(() => {
    onOpenManagedAgent(state.managedAgentId, state.managedWorkspaceId);
  }, [onOpenManagedAgent, state.managedAgentId, state.managedWorkspaceId]);

  return (
    <>
      <Alert
        variant="info"
        description={copy.providerSubagent.alreadyManagedDescription(state.managedAgentId)}
        testID="provider-subagent-already-managed-alert"
      />
      <View style={styles.sheetActions}>
        <Button variant="outline" onPress={onClose} testID="provider-subagent-continuation-cancel">
          {copy.providerSubagent.cancelButton}
        </Button>
        <Button
          variant="default"
          onPress={handleOpen}
          testID="provider-subagent-open-managed-confirm"
        >
          {copy.providerSubagent.openManagedAction}
        </Button>
      </View>
    </>
  );
}

function UnavailableContinuationBody({
  reason,
  providerLabel,
  projectionId,
  copy,
  canOpenImportSheet,
  onOpenParent,
  onOpenImportSheet,
  onRetryCheck,
}: {
  reason: ProviderSubagentUnavailableReason;
  providerLabel: string;
  projectionId: string;
  copy: AgentPanelCopy;
  canOpenImportSheet: boolean;
  onOpenParent: () => void;
  onOpenImportSheet: () => void;
  onRetryCheck: () => void;
}) {
  return (
    <>
      <Alert
        variant="warning"
        title={copy.providerSubagent.unavailableTitle}
        description={formatUnavailableReason(reason, providerLabel, projectionId, copy)}
        testID="provider-subagent-unavailable-reason"
      />
      <View style={styles.sheetActions}>
        <Button
          variant="secondary"
          onPress={onOpenParent}
          testID="provider-subagent-fallback-open-parent"
        >
          {copy.providerSubagent.openParentAction}
        </Button>
        {canOpenImportSheet ? (
          <Button
            variant="outline"
            onPress={onOpenImportSheet}
            testID="provider-subagent-fallback-open-import"
          >
            {copy.providerSubagent.openImportAction}
          </Button>
        ) : null}
        {canRetryUnavailableReason(reason) ? (
          <Button variant="ghost" onPress={onRetryCheck} testID="provider-subagent-fallback-retry">
            {copy.providerSubagent.retryCheckAction}
          </Button>
        ) : null}
      </View>
    </>
  );
}

function ProviderSubagentContinuationSheet({
  state,
  providerLabel,
  projectionId,
  copy,
  isImporting,
  canOpenImportSheet,
  onClose,
  onConfirmImport,
  onOpenManagedAgent,
  onOpenParent,
  onOpenImportSheet,
  onRetryCheck,
}: {
  state: ProviderSubagentContinuationState;
  providerLabel: string;
  projectionId: string;
  copy: AgentPanelCopy;
  isImporting: boolean;
  canOpenImportSheet: boolean;
  onClose: () => void;
  onConfirmImport: () => void;
  onOpenManagedAgent: (agentId: string, agentWorkspaceId: string | null) => void;
  onOpenParent: () => void;
  onOpenImportSheet: () => void;
  onRetryCheck: () => void;
}) {
  const header = useMemo<SheetHeader>(
    () => ({ title: resolveContinuationSheetTitle(state, copy) }),
    [copy, state],
  );
  const handleClose = useCallback(() => {
    if (!isImporting) onClose();
  }, [isImporting, onClose]);

  if (state.kind === "closed") return null;

  return (
    <AdaptiveModalSheet
      visible
      onClose={handleClose}
      header={header}
      desktopMaxWidth={520}
      testID="provider-subagent-continuation-sheet"
    >
      <View style={styles.sheetContent}>
        {state.kind === "confirm" ? (
          <ConfirmContinuationBody
            state={state}
            providerLabel={providerLabel}
            projectionId={projectionId}
            copy={copy}
            isImporting={isImporting}
            canOpenImportSheet={canOpenImportSheet}
            onClose={onClose}
            onConfirmImport={onConfirmImport}
            onOpenParent={onOpenParent}
            onOpenImportSheet={onOpenImportSheet}
          />
        ) : null}
        {state.kind === "already-managed" ? (
          <AlreadyManagedBody
            state={state}
            copy={copy}
            onClose={onClose}
            onOpenManagedAgent={onOpenManagedAgent}
          />
        ) : null}
        {state.kind === "unavailable" ? (
          <UnavailableContinuationBody
            reason={state.reason}
            providerLabel={providerLabel}
            projectionId={projectionId}
            copy={copy}
            canOpenImportSheet={canOpenImportSheet}
            onOpenParent={onOpenParent}
            onOpenImportSheet={onOpenImportSheet}
            onRetryCheck={onRetryCheck}
          />
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

async function resolvePublicImportContinuationState(input: {
  client: DaemonClient;
  descriptor: ProviderSubagentDescriptorPayload;
  resolvedCwd: string | null;
}): Promise<ProviderSubagentContinuationState> {
  try {
    const response = await input.client.fetchRecentProviderSessions({
      providers: [input.descriptor.provider],
      ...(input.resolvedCwd ? { cwd: input.resolvedCwd } : {}),
      limit: PUBLIC_IMPORT_VERIFY_LIMIT,
    });
    const matchedEntry = response.entries.find(
      (entry) =>
        entry.providerId === input.descriptor.provider &&
        entry.providerHandleId === input.descriptor.id &&
        Boolean(entry.cwd?.trim()),
    );
    if (matchedEntry) {
      return {
        kind: "confirm",
        entry: matchedEntry,
        isScopedListing: Boolean(input.resolvedCwd),
        importError: null,
      };
    }
    const providerError = response.providerErrors?.find(
      (row) => row.provider === input.descriptor.provider,
    );
    return {
      kind: "unavailable",
      reason: providerError
        ? { kind: "lookupFailed", message: providerError.message }
        : { kind: "projectionNotImportable" },
    };
  } catch (error) {
    return {
      kind: "unavailable",
      reason: { kind: "lookupFailed", message: toErrorMessage(error) },
    };
  }
}

function resolveContinuationStartDecision(input: {
  serverId: string;
  storeKey: string;
  subagentId: string;
  descriptor: ProviderSubagentDescriptorPayload | null;
  parent: Agent | null;
  client: DaemonClient | null;
  isConnected: boolean;
  serverInfo: ProviderSubagentServerFeatures;
  targetWorkspaceId: string;
}):
  | { kind: "terminal"; state: ProviderSubagentContinuationState }
  | {
      kind: "fetch";
      client: DaemonClient;
      descriptor: ProviderSubagentDescriptorPayload;
      resolvedCwd: string | null;
    } {
  const currentSession = useSessionStore.getState().sessions[input.serverId];
  const currentDescriptor =
    useProviderSubagentStore.getState().descriptors.get(input.storeKey) ?? input.descriptor;
  const currentManaged = findManagedAgentForProviderSubagent(
    currentSession?.agents,
    currentSession?.agentDetails,
    currentDescriptor?.provider ?? input.parent?.provider,
    input.subagentId,
  );
  if (currentManaged) {
    return {
      kind: "terminal",
      state: {
        kind: "already-managed",
        managedAgentId: currentManaged.id,
        managedWorkspaceId: currentManaged.workspaceId ?? null,
      },
    };
  }
  const blocker = evaluateContinuationPrecheck({
    client: input.client,
    isConnected: input.isConnected,
    descriptor: currentDescriptor,
    permissions: readLivePermissions(input.client),
    serverInfo: currentSession?.serverInfo ?? input.serverInfo,
    targetWorkspaceId: input.targetWorkspaceId,
  });
  if (blocker || !input.client || !currentDescriptor) {
    return {
      kind: "terminal",
      state: {
        kind: "unavailable",
        reason: blocker ?? { kind: "missingDescriptor" },
      },
    };
  }
  return {
    kind: "fetch",
    client: input.client,
    descriptor: currentDescriptor,
    resolvedCwd: currentDescriptor.cwd?.trim() || input.parent?.cwd?.trim() || null,
  };
}

function useProviderSubagentContinuation(input: {
  serverId: string;
  workspaceId: string;
  parentAgentId: string;
  subagentId: string;
  storeKey: string;
  descriptor: ProviderSubagentDescriptorPayload | null;
  parent: Agent | null;
  client: DaemonClient | null;
  isConnected: boolean;
  serverInfo: ProviderSubagentServerFeatures;
  openTab: (target: WorkspaceTabTarget) => void;
  openImportedInPane: (target: WorkspaceTabTarget) => void;
  isSheetPane: boolean;
  openImportSheet: () => void;
}) {
  const {
    serverId,
    workspaceId,
    parentAgentId,
    subagentId,
    storeKey,
    descriptor,
    parent,
    client,
    isConnected,
    serverInfo,
    openTab,
    openImportedInPane,
    isSheetPane,
    openImportSheet,
  } = input;
  const [isCheckingContinuation, setIsCheckingContinuation] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [continuationState, setContinuationState] = useState<ProviderSubagentContinuationState>({
    kind: "closed",
  });
  const [, setPermissionRevision] = useState(0);
  const checkSeqRef = useRef(0);

  useEffect(() => {
    checkSeqRef.current += 1;
    setIsCheckingContinuation(false);
    setIsImporting(false);
    setContinuationState({ kind: "closed" });
  }, [parentAgentId, serverId, subagentId]);

  useEffect(() => {
    if (!client || typeof client.on !== "function") return;
    return client.on("status", ({ payload }) => {
      if (payload.status !== "server_info") return;
      if (parseServerInfoStatusPayload(payload)) {
        setPermissionRevision((revision) => revision + 1);
      }
    });
  }, [client]);

  const existingManagedAgent = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return findManagedAgentForProviderSubagent(
      session?.agents,
      session?.agentDetails,
      descriptor?.provider ?? parent?.provider,
      subagentId,
    );
  });

  const livePermissions = readLivePermissions(client);
  const targetWorkspaceId = parent?.workspaceId ?? workspaceId;
  const canOpenImportSheet = Boolean(
    client &&
    isConnected &&
    hasProviderSubagentReadPermission(livePermissions) &&
    hasProviderSubagentImportPermission(livePermissions) &&
    !requiresImportSessionsHostUpgrade({
      supportsSnapshot: serverInfo?.features?.providersSnapshot === true,
      workspaceId: targetWorkspaceId,
      supportsWorkspaceTarget: serverInfo?.features?.importSessionWorkspaceTarget === true,
    }),
  );

  const openManagedAgentTarget = useCallback(
    (managedAgentId: string, managedWorkspaceId: string | null) => {
      setContinuationState({ kind: "closed" });
      if (!managedWorkspaceId || managedWorkspaceId === workspaceId) {
        openTab({ kind: "agent", agentId: managedAgentId });
        return;
      }
      navigateToAgent({
        serverId,
        agentId: managedAgentId,
        workspaceId: managedWorkspaceId,
        asTab: true,
      });
    },
    [openTab, serverId, workspaceId],
  );

  const handleOpenManagedAgent = useCallback(() => {
    if (!existingManagedAgent) return;
    openManagedAgentTarget(existingManagedAgent.id, existingManagedAgent.workspaceId ?? null);
  }, [existingManagedAgent, openManagedAgentTarget]);

  const handleOpenParent = useCallback(() => {
    setContinuationState({ kind: "closed" });
    if (!parent?.workspaceId || parent.workspaceId === workspaceId) {
      openTab({ kind: "agent", agentId: parentAgentId });
      return;
    }
    navigateToAgent({
      serverId,
      agentId: parentAgentId,
      workspaceId: parent.workspaceId,
      asTab: true,
    });
  }, [openTab, parent?.workspaceId, parentAgentId, serverId, workspaceId]);

  const handleOpenImportSheetFallback = useCallback(() => {
    setContinuationState({ kind: "closed" });
    openImportSheet();
  }, [openImportSheet]);

  const handleCloseContinuation = useCallback(() => {
    if (isImporting) return;
    checkSeqRef.current += 1;
    setIsCheckingContinuation(false);
    setContinuationState({ kind: "closed" });
  }, [isImporting]);

  const handleStartContinueCheck = useCallback(async () => {
    if (isCheckingContinuation || isImporting) return;
    const requestSeq = ++checkSeqRef.current;

    const decision = resolveContinuationStartDecision({
      serverId,
      storeKey,
      subagentId,
      descriptor,
      parent,
      client,
      isConnected,
      serverInfo,
      targetWorkspaceId,
    });
    if (decision.kind === "terminal") {
      setContinuationState(decision.state);
      return;
    }

    setIsCheckingContinuation(true);
    try {
      const nextState = await resolvePublicImportContinuationState({
        client: decision.client,
        descriptor: decision.descriptor,
        resolvedCwd: decision.resolvedCwd,
      });
      if (checkSeqRef.current === requestSeq) {
        setContinuationState(nextState);
      }
    } finally {
      if (checkSeqRef.current === requestSeq) {
        setIsCheckingContinuation(false);
      }
    }
  }, [
    client,
    descriptor,
    isCheckingContinuation,
    isConnected,
    isImporting,
    parent,
    serverId,
    serverInfo,
    storeKey,
    subagentId,
    targetWorkspaceId,
  ]);

  const handleConfirmImport = useCallback(async () => {
    if (continuationState.kind !== "confirm" || isImporting) return;
    const currentDescriptor =
      useProviderSubagentStore.getState().descriptors.get(storeKey) ?? descriptor;
    const blocker = evaluateContinuationPrecheck({
      client,
      isConnected,
      descriptor: currentDescriptor,
      permissions: readLivePermissions(client),
      serverInfo: useSessionStore.getState().sessions[serverId]?.serverInfo ?? serverInfo,
      targetWorkspaceId,
    });
    const entryCwd = continuationState.entry.cwd?.trim();
    if (blocker || !client || !entryCwd) {
      setContinuationState({
        kind: "unavailable",
        reason: blocker ?? { kind: "projectionNotImportable" },
      });
      return;
    }

    const importTarget = resolveImportTarget({
      entryCwd,
      workspaceCwd: parent?.cwd ?? null,
      workspaceId: targetWorkspaceId,
      isScopedListing: continuationState.isScopedListing,
    });

    setIsImporting(true);
    setContinuationState((current) =>
      current.kind === "confirm" ? { ...current, importError: null } : current,
    );
    try {
      const imported = await client.importAgent({
        providerId: continuationState.entry.providerId,
        providerHandleId: continuationState.entry.providerHandleId,
        cwd: entryCwd,
        ...(importTarget.workspaceId ? { workspaceId: importTarget.workspaceId } : {}),
      });
      const normalized = normalizeAgentSnapshot(imported, serverId);
      const hydrated = applyLegacyDaemonWorkspaceOwnership({ serverId, agent: normalized });
      acceptImportedAgentSnapshot(serverId, hydrated);
      setContinuationState({ kind: "closed" });
      const importedWorkspaceId = imported.workspaceId ?? workspaceId;
      if (importedWorkspaceId === workspaceId) {
        const continueInPane = isSheetPane ? openTab : openImportedInPane;
        continueInPane({ kind: "agent", agentId: imported.id });
      } else {
        openManagedAgentTarget(imported.id, importedWorkspaceId);
      }
    } catch (error) {
      setContinuationState((current) =>
        current.kind === "confirm" ? { ...current, importError: toErrorMessage(error) } : current,
      );
    } finally {
      setIsImporting(false);
    }
  }, [
    client,
    continuationState,
    descriptor,
    isConnected,
    isImporting,
    isSheetPane,
    openImportedInPane,
    openTab,
    openManagedAgentTarget,
    parent?.cwd,
    serverId,
    serverInfo,
    storeKey,
    targetWorkspaceId,
    workspaceId,
  ]);

  return {
    existingManagedAgent,
    isCheckingContinuation,
    isImporting,
    continuationState,
    canOpenImportSheet,
    openManagedAgentTarget,
    handleOpenManagedAgent,
    handleOpenParent,
    handleOpenImportSheetFallback,
    handleCloseContinuation,
    handleStartContinueCheck,
    handleConfirmImport,
  };
}

function ProviderSubagentReadOnlyCallout({
  providerLabel,
  copy,
  hasManagedAgent,
  isBusy,
  isChecking,
  onOpenManagedAgent,
  onStartContinueCheck,
}: {
  providerLabel: string;
  copy: AgentPanelCopy;
  hasManagedAgent: boolean;
  isBusy: boolean;
  isChecking: boolean;
  onOpenManagedAgent: () => void;
  onStartContinueCheck: () => void;
}) {
  return (
    <View style={styles.readOnlyRail} dataSet={CHAT_COLUMN_RAIL_DATASET}>
      <View style={styles.readOnlyCard} testID="provider-subagent-readonly-callout">
        <View style={styles.readOnlyCopy}>
          <Text style={styles.readOnlyTitle}>{copy.providerSubagent.readOnlyBadge}</Text>
          <Text style={styles.readOnlySummary}>
            {copy.providerSubagent.readOnlySummary(providerLabel)}
          </Text>
        </View>
        <View style={styles.readOnlyActions}>
          {hasManagedAgent ? (
            <Button
              variant="secondary"
              size="sm"
              onPress={onOpenManagedAgent}
              testID="provider-subagent-open-managed"
            >
              {copy.providerSubagent.openManagedAction}
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              onPress={onStartContinueCheck}
              disabled={isBusy}
              testID="provider-subagent-continue-entry"
            >
              {isChecking
                ? copy.providerSubagent.checkingAction
                : copy.providerSubagent.continueAction}
            </Button>
          )}
        </View>
      </View>
    </View>
  );
}

function useProviderSubagentTimelineSession(input: {
  client: DaemonClient | null;
  supported: boolean;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  timeline: ReturnType<typeof useProviderSubagentStore.getState>["timelines"] extends Map<
    string,
    infer V
  >
    ? V | null
    : never;
}) {
  const { client, supported, serverId, parentAgentId, subagentId, timeline } = input;
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);

  useEffect(() => {
    if (!client || !supported) return;
    void refreshProviderSubagents(client, serverId, parentAgentId).catch(() => undefined);
  }, [client, parentAgentId, serverId, supported]);

  useEffect(() => {
    if (!client || !supported) return;
    return observeProviderSubagentTimeline({
      client,
      serverId,
      parentAgentId,
      subagentId,
      limit: TIMELINE_FETCH_PAGE_SIZE,
      reportError: (error) => {
        console.error("[ProviderSubagentTimeline] Failed to refresh child history", {
          error,
          serverId,
          parentAgentId,
          subagentId,
        });
      },
    });
  }, [client, parentAgentId, serverId, subagentId, supported]);

  const loadOlder = useCallback(async (): Promise<boolean> => {
    if (!client || !supported || isLoadingOlder || !timeline?.hasOlder || !timeline.epoch) {
      return false;
    }
    setIsLoadingOlder(true);
    try {
      return await loadOlderProviderSubagentTimeline({
        client,
        serverId,
        parentAgentId,
        subagentId,
        limit: TIMELINE_FETCH_PAGE_SIZE,
      });
    } catch {
      return false;
    } finally {
      setIsLoadingOlder(false);
    }
  }, [client, isLoadingOlder, parentAgentId, serverId, subagentId, supported, timeline]);

  const firstTimelineSeq = timeline?.cursor?.startSeq ?? null;
  const progressKey =
    timeline?.epoch && firstTimelineSeq !== null ? `${timeline.epoch}:${firstTimelineSeq}` : null;
  return useMemo(
    () => ({
      hasOlder: timeline?.hasOlder === true,
      isLoadingOlder,
      progressKey,
      onLoadOlder: loadOlder,
    }),
    [isLoadingOlder, loadOlder, progressKey, timeline?.hasOlder],
  );
}

function ProviderSubagentPanel() {
  const { t, i18n } = useTranslation();
  const copy = getAgentPanelCopy(i18n.language);
  const {
    serverId,
    workspaceId,
    tabId,
    target,
    host,
    openFileInWorkspace,
    openTab,
    openImportSheet,
    retargetCurrentTab,
  } = usePaneContext();
  invariant(target.kind === "provider_subagent", "ProviderSubagentPanel requires provider target");
  const key = providerSubagentKey(serverId, target.parentAgentId, target.subagentId);
  const streamId = `provider:${encodeURIComponent(target.parentAgentId)}:${encodeURIComponent(target.subagentId)}`;
  const { descriptor, timeline } = useProviderSubagentStore(
    useShallow((state) => ({
      descriptor: state.descriptors.get(key) ?? null,
      timeline: state.timelines.get(key) ?? null,
    })),
  );
  const parent = useSessionStore(
    (state) =>
      state.sessions[serverId]?.agents.get(target.parentAgentId) ??
      state.sessions[serverId]?.agentDetails.get(target.parentAgentId) ??
      null,
  );
  const runtimeClient = useHostRuntimeClient(serverId);
  const runtimeIsConnected = useHostRuntimeIsConnected(serverId);
  const sessionClient = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const client = runtimeClient ?? sessionClient;
  const isConnected = runtimeClient ? runtimeIsConnected : Boolean(sessionClient);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const providerLabel = formatProviderLabel(descriptor?.provider ?? parent?.provider ?? "agent");
  // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove after 2027-03-14.
  const supported = serverInfo?.features?.projectedSubagentTimeline === true;
  const isCompact = useIsCompactFormFactor();
  const childRows = useSubagentsForParent({
    serverId,
    parentAgentId: target.parentAgentId,
    providerParentSubagentId: target.subagentId,
  });
  const childTrackClearance = resolveChildTrackClearance(childRows.length, isCompact);
  const sheetTabFor = useSubagentSheetTab(
    buildWorkspaceTabPersistenceKey({ serverId, workspaceId }),
    tabId,
  );
  const openProviderChild = useCallback(
    (parentAgentId: string, subagentId: string) => {
      openTab({ kind: "provider_subagent", parentAgentId, subagentId });
    },
    [openTab],
  );

  const continuation = useProviderSubagentContinuation({
    serverId,
    workspaceId,
    parentAgentId: target.parentAgentId,
    subagentId: target.subagentId,
    storeKey: key,
    descriptor,
    parent,
    client,
    isConnected,
    serverInfo,
    openTab,
    openImportSheet,
    openImportedInPane: retargetCurrentTab,
    isSheetPane: host === "sheet",
  });

  const historyPagination = useProviderSubagentTimelineSession({
    client,
    supported,
    serverId,
    parentAgentId: target.parentAgentId,
    subagentId: target.subagentId,
    timeline,
  });
  const subtitle = descriptor?.subtitle?.trim();

  const streamContext = useMemo<AgentScreenAgent>(
    () => ({
      serverId,
      id: streamId,
      provider: descriptor?.provider ?? parent?.provider,
      status: descriptor ? providerSubagentLifecycleStatus(descriptor.status) : "initializing",
      cwd: descriptor?.cwd ?? parent?.cwd ?? "",
      workspaceId: parent?.workspaceId,
      projectPlacement: parent?.projectPlacement,
    }),
    [descriptor, parent, serverId, streamId],
  );
  const turnPresentation = useMemo<TurnPresentation>(
    () => ({
      isActive: descriptor?.status === "running",
      isCancelling: false,
      startedAt: null,
      turnId: null,
    }),
    [descriptor?.status],
  );

  if (serverInfo && !supported) {
    return (
      <View style={styles.unsupported} testID="provider-subagent-panel-unsupported">
        <Text style={styles.unsupportedText}>{t("message.actions.forkUnavailable")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.container} testID="provider-subagent-panel">
      {subtitle ? <PaneSubtitle text={subtitle} testID="provider-subagent-pane-subtitle" /> : null}
      <View style={styles.stream}>
        <AgentStreamView
          agentId={streamId}
          serverId={serverId}
          context={streamContext}
          streamItems={timeline?.tail ?? EMPTY_STREAM_ITEMS}
          streamHead={timeline?.head ?? EMPTY_STREAM_ITEMS}
          turnPresentation={turnPresentation}
          pendingPermissions={EMPTY_PERMISSIONS}
          isAuthoritativeHistoryReady
          onOpenWorkspaceFile={openFileInWorkspace}
          readOnly
          historyPagination={historyPagination}
          showAgentInteractions
          expandConclusionsByDefault
          bottomOverlayTailClearance={childTrackClearance.tail}
          bottomOverlayControlClearance={childTrackClearance.controls}
        />
        <ProviderSubagentChildTrack
          serverId={serverId}
          rows={childRows}
          onOpenProviderSubagent={openProviderChild}
          sheetTabFor={sheetTabFor}
        />
      </View>
      <ProviderSubagentReadOnlyCallout
        providerLabel={providerLabel}
        copy={copy}
        hasManagedAgent={Boolean(continuation.existingManagedAgent)}
        isBusy={continuation.isCheckingContinuation || continuation.isImporting}
        isChecking={continuation.isCheckingContinuation}
        onOpenManagedAgent={continuation.handleOpenManagedAgent}
        onStartContinueCheck={continuation.handleStartContinueCheck}
      />
      <ParentAgentCallout serverId={serverId} parentAgentId={target.parentAgentId} />
      <ProviderSubagentContinuationSheet
        state={continuation.continuationState}
        providerLabel={providerLabel}
        projectionId={target.subagentId}
        copy={copy}
        isImporting={continuation.isImporting}
        canOpenImportSheet={continuation.canOpenImportSheet}
        onClose={continuation.handleCloseContinuation}
        onConfirmImport={continuation.handleConfirmImport}
        onOpenManagedAgent={continuation.openManagedAgentTarget}
        onOpenParent={continuation.handleOpenParent}
        onOpenImportSheet={continuation.handleOpenImportSheetFallback}
        onRetryCheck={continuation.handleStartContinueCheck}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, minHeight: 0 },
  stream: { flex: 1, minHeight: 0 },
  unsupported: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  unsupportedText: { color: theme.colors.foregroundMuted, textAlign: "center" },
  readOnlyRail: {
    width: "100%",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[2],
  },
  readOnlyCard: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.xl,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
  readOnlyCopy: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 180,
    gap: theme.spacing[1],
  },
  readOnlyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  readOnlySummary: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  readOnlyActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  sheetContent: {
    gap: theme.spacing[4],
  },
  identityCard: {
    gap: theme.spacing[1.5],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  identityLine: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  sheetActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  fallbackActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));

export const providerSubagentPanelRegistration = definePanel("provider_subagent", {
  component: ProviderSubagentPanel,
  useDescriptor: useProviderSubagentDescriptor,
});

import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { create } from "zustand";
import { buildDraftStoreKey } from "@/stores/draft-keys";

export interface PendingProviderSwitchState {
  provider: string;
  model: string | null;
  sourceProvider?: string;
  sourceModel?: string | null;
  sourceLastError?: string | null;
}

export interface DeferredProviderSwitchFailure {
  targetProvider: string;
  targetModel: string | null;
  retainedProvider: string;
  retainedModel: string | null;
  error: string | null;
}

export interface SnapshotWithPendingProviderSwitch {
  id?: string;
  provider?: string;
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
  lastError?: string | null;
  providerSwitchFailure?: AgentSnapshotPayload["providerSwitchFailure"];
  turn?: { phase: "open" | "idle" };
  status?: string;
  pendingProviderSwitch?: {
    provider: string;
    model?: string | null;
  } | null;
}

export interface ProviderSwitchReconcileResult {
  suppressAutoDrain: boolean;
  failed: boolean;
}

const useHandoffInputLocks = create<ReadonlySet<string>>(() => new Set());
const usePendingProviderSwitches = create<ReadonlyMap<string, PendingProviderSwitchState>>(
  () => new Map(),
);
const useDeferredProviderSwitchFailures = create<
  ReadonlyMap<string, DeferredProviderSwitchFailure>
>(() => new Map());
const pendingSubmissions = new Set<string>();
const pendingAttachments = new Map<string, number>();
const inFlightProviderSwitches = new Set<string>();
const pausedAutoDrainAfterProviderSwitch = new Set<string>();

function deleteFromMapStore<T>(
  store: {
    getState: () => ReadonlyMap<string, T>;
    setState: (next: ReadonlyMap<string, T>, replace: true) => void;
  },
  key: string,
): void {
  const current = store.getState();
  if (!current.has(key)) return;
  const next = new Map(current);
  next.delete(key);
  store.setState(next, true);
}

function clearMapStorePrefix<T>(
  store: {
    getState: () => ReadonlyMap<string, T>;
    setState: (next: ReadonlyMap<string, T>, replace: true) => void;
  },
  prefix: string,
): void {
  const current = store.getState();
  let changed = false;
  const next = new Map(current);
  for (const key of next.keys()) {
    if (key.startsWith(prefix)) {
      next.delete(key);
      changed = true;
    }
  }
  if (changed) store.setState(next, true);
}

function rekeyMapStorePrefix<T>(
  store: {
    getState: () => ReadonlyMap<string, T>;
    setState: (next: ReadonlyMap<string, T>, replace: true) => void;
  },
  oldPrefix: string,
  newPrefix: string,
): void {
  const current = store.getState();
  let changed = false;
  const next = new Map<string, T>();
  for (const [key, value] of current) {
    if (key.startsWith(oldPrefix)) {
      next.set(`${newPrefix}${key.slice(oldPrefix.length)}`, value);
      changed = true;
    } else {
      next.set(key, value);
    }
  }
  if (changed) store.setState(next, true);
}

function keyPrefixForServer(serverId: string): string {
  return `agent:${serverId}:`;
}

function samePendingSwitch(
  left: PendingProviderSwitchState | undefined,
  right: PendingProviderSwitchState,
): boolean {
  return (
    left !== undefined &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.sourceProvider === right.sourceProvider &&
    left.sourceModel === right.sourceModel &&
    left.sourceLastError === right.sourceLastError
  );
}

function readSnapshotModel(agent: SnapshotWithPendingProviderSwitch | undefined): string | null {
  if (!agent) return null;
  const runtime = agent.runtimeInfo?.model?.trim() || null;
  const configured = agent.model?.trim() || null;
  return runtime ?? configured;
}

function matchesTargetModel(
  agent: SnapshotWithPendingProviderSwitch,
  targetModel: string | null | undefined,
): boolean {
  const expected = targetModel?.trim() || null;
  if (!expected) return true;
  return agent.model?.trim() === expected || agent.runtimeInfo?.model?.trim() === expected;
}

function readSnapshotTurnPhase(
  agent: SnapshotWithPendingProviderSwitch | undefined,
): "open" | "idle" {
  if (!agent) return "idle";
  if (agent.turn) return agent.turn.phase;
  return agent.status === "running" ? "open" : "idle";
}

function resolvePreviousPendingSwitch(
  key: string,
  previousAgent: SnapshotWithPendingProviderSwitch | undefined,
): PendingProviderSwitchState | null {
  const tracked = usePendingProviderSwitches.getState().get(key);
  if (tracked) return tracked;
  if (!previousAgent?.pendingProviderSwitch) return null;
  return {
    provider: previousAgent.pendingProviderSwitch.provider,
    model: previousAgent.pendingProviderSwitch.model ?? null,
    ...(previousAgent.provider ? { sourceProvider: previousAgent.provider } : {}),
    sourceModel: readSnapshotModel(previousAgent),
    sourceLastError: previousAgent.lastError ?? null,
  };
}

function didDeferredSwitchFail(
  previousPending: PendingProviderSwitchState,
  previousAgent: SnapshotWithPendingProviderSwitch | undefined,
  nextAgent: SnapshotWithPendingProviderSwitch & { provider: string },
): boolean {
  const sourceProvider = previousPending.sourceProvider ?? previousAgent?.provider;
  const isSameCliSwitch =
    sourceProvider !== undefined && previousPending.provider === sourceProvider;
  if (nextAgent.provider !== previousPending.provider) {
    return true;
  }
  if (!isSameCliSwitch) {
    return false;
  }
  const nextError = nextAgent.lastError?.trim() || null;
  const prevError =
    previousPending.sourceLastError?.trim() || previousAgent?.lastError?.trim() || null;
  const hasNewError = nextError !== null && nextError !== prevError;
  return hasNewError || !matchesTargetModel(nextAgent, previousPending.model);
}

export function setProviderSwitchInFlight(
  serverId: string,
  agentId: string,
  active: boolean,
): void {
  const key = buildDraftStoreKey({ serverId, agentId });
  if (active) {
    inFlightProviderSwitches.add(key);
    return;
  }
  inFlightProviderSwitches.delete(key);
}

export function isProviderSwitchInFlight(serverId: string, agentId: string): boolean {
  return inFlightProviderSwitches.has(buildDraftStoreKey({ serverId, agentId }));
}

export function setPendingProviderSwitch(
  serverId: string,
  agentId: string,
  pending: PendingProviderSwitchState | null,
): void {
  const key = buildDraftStoreKey({ serverId, agentId });
  const current = usePendingProviderSwitches.getState();
  if (!pending) {
    if (!current.has(key)) return;
    const next = new Map(current);
    next.delete(key);
    usePendingProviderSwitches.setState(next, true);
    return;
  }
  const normalized: PendingProviderSwitchState = {
    provider: pending.provider,
    model: pending.model ?? null,
    ...(pending.sourceProvider ? { sourceProvider: pending.sourceProvider } : {}),
    ...(pending.sourceModel !== undefined ? { sourceModel: pending.sourceModel } : {}),
    ...(pending.sourceLastError !== undefined ? { sourceLastError: pending.sourceLastError } : {}),
  };
  pausedAutoDrainAfterProviderSwitch.delete(key);
  deleteFromMapStore(useDeferredProviderSwitchFailures, key);
  if (samePendingSwitch(current.get(key), normalized)) return;
  const next = new Map(current);
  next.set(key, normalized);
  usePendingProviderSwitches.setState(next, true);
}

export function getPendingProviderSwitch(
  serverId: string,
  agentId: string,
): PendingProviderSwitchState | null {
  return (
    usePendingProviderSwitches.getState().get(buildDraftStoreKey({ serverId, agentId })) ?? null
  );
}

export function usePendingProviderSwitch(
  serverId: string,
  agentId: string,
): PendingProviderSwitchState | null {
  const key = buildDraftStoreKey({ serverId, agentId });
  return usePendingProviderSwitches((map) => map.get(key) ?? null);
}

export function getDeferredProviderSwitchFailure(
  serverId: string,
  agentId: string,
): DeferredProviderSwitchFailure | null {
  return (
    useDeferredProviderSwitchFailures.getState().get(buildDraftStoreKey({ serverId, agentId })) ??
    null
  );
}

export function useDeferredProviderSwitchFailure(
  serverId: string,
  agentId: string,
): DeferredProviderSwitchFailure | null {
  const key = buildDraftStoreKey({ serverId, agentId });
  return useDeferredProviderSwitchFailures((map) => map.get(key) ?? null);
}

export function consumeDeferredProviderSwitchFailure(
  serverId: string,
  agentId: string,
): DeferredProviderSwitchFailure | null {
  const key = buildDraftStoreKey({ serverId, agentId });
  const current = useDeferredProviderSwitchFailures.getState().get(key) ?? null;
  if (current) {
    deleteFromMapStore(useDeferredProviderSwitchFailures, key);
  }
  return current;
}

/**
 * Hydrates pending provider switch tracking from disk cache on cold start without
 * emitting failures or arming post-switch queue pauses.
 */
export function hydratePendingProviderSwitchFromCache(
  serverId: string,
  agent: SnapshotWithPendingProviderSwitch & { id: string; provider: string },
): void {
  if (!agent.pendingProviderSwitch) return;
  const key = buildDraftStoreKey({ serverId, agentId: agent.id });
  if (usePendingProviderSwitches.getState().has(key)) return;
  setPendingProviderSwitch(serverId, agent.id, {
    provider: agent.pendingProviderSwitch.provider,
    model: agent.pendingProviderSwitch.model ?? null,
    sourceProvider: agent.provider,
    sourceModel: readSnapshotModel(agent),
    sourceLastError: agent.lastError ?? null,
  });
}

function recordObservedPendingSwitch(
  serverId: string,
  previousPending: PendingProviderSwitchState | null,
  previousAgent: SnapshotWithPendingProviderSwitch | undefined,
  nextAgent: SnapshotWithPendingProviderSwitch & {
    id: string;
    provider: string;
    pendingProviderSwitch: NonNullable<SnapshotWithPendingProviderSwitch["pendingProviderSwitch"]>;
  },
): ProviderSwitchReconcileResult {
  const nextModel = nextAgent.pendingProviderSwitch.model ?? null;
  const sameIntent =
    previousPending !== null &&
    previousPending.provider === nextAgent.pendingProviderSwitch.provider &&
    previousPending.model === nextModel;
  const baseline = previousAgent ?? nextAgent;
  setPendingProviderSwitch(serverId, nextAgent.id, {
    provider: nextAgent.pendingProviderSwitch.provider,
    model: nextModel,
    sourceProvider: sameIntent
      ? (previousPending.sourceProvider ?? baseline.provider)
      : baseline.provider,
    sourceModel: sameIntent ? previousPending.sourceModel : readSnapshotModel(baseline),
    sourceLastError: sameIntent ? previousPending.sourceLastError : (baseline.lastError ?? null),
  });
  return { suppressAutoDrain: true, failed: false };
}

function settlePreviousPendingSwitch(
  serverId: string,
  key: string,
  previousPending: PendingProviderSwitchState,
  previousAgent: SnapshotWithPendingProviderSwitch | undefined,
  nextAgent: SnapshotWithPendingProviderSwitch & { id: string; provider: string },
): ProviderSwitchReconcileResult {
  setPendingProviderSwitch(serverId, nextAgent.id, null);
  pausedAutoDrainAfterProviderSwitch.add(key);
  const failed = didDeferredSwitchFail(previousPending, previousAgent, nextAgent);
  if (failed) {
    recordProviderSwitchFailure(
      key,
      previousPending,
      nextAgent,
      nextAgent.lastError?.trim() || null,
    );
  } else {
    deleteFromMapStore(useDeferredProviderSwitchFailures, key);
  }
  return { suppressAutoDrain: true, failed };
}

function recordProviderSwitchFailure(
  key: string,
  target: { provider: string; model?: string | null },
  agent: SnapshotWithPendingProviderSwitch & { provider: string },
  error: string | null,
): void {
  const failures = new Map(useDeferredProviderSwitchFailures.getState());
  failures.set(key, {
    targetProvider: target.provider,
    targetModel: target.model ?? null,
    retainedProvider: agent.provider,
    retainedModel: readSnapshotModel(agent),
    error,
  });
  useDeferredProviderSwitchFailures.setState(failures, true);
}

/**
 * Reconciles provider switch tracking, failure feedback, and queued auto-drain suppression
 * using pre-commit (`previousAgent`) and post-commit (`nextAgent`) directory state.
 */
export function reconcileAgentProviderSwitchState(
  serverId: string,
  previousAgent: SnapshotWithPendingProviderSwitch | undefined,
  nextAgent: SnapshotWithPendingProviderSwitch & { id: string; provider: string },
): ProviderSwitchReconcileResult {
  const key = buildDraftStoreKey({ serverId, agentId: nextAgent.id });
  const previousPending = resolvePreviousPendingSwitch(key, previousAgent);

  if (nextAgent.pendingProviderSwitch) {
    return recordObservedPendingSwitch(serverId, previousPending, previousAgent, {
      ...nextAgent,
      pendingProviderSwitch: nextAgent.pendingProviderSwitch,
    });
  }

  const failure = nextAgent.providerSwitchFailure;
  if (failure && failure.id !== previousAgent?.providerSwitchFailure?.id) {
    setPendingProviderSwitch(serverId, nextAgent.id, null);
    pausedAutoDrainAfterProviderSwitch.add(key);
    recordProviderSwitchFailure(key, failure, nextAgent, failure.error);
    return { suppressAutoDrain: true, failed: true };
  }

  if (previousPending) {
    return settlePreviousPendingSwitch(serverId, key, previousPending, previousAgent, nextAgent);
  }

  if (previousAgent?.provider && previousAgent.provider !== nextAgent.provider) {
    pausedAutoDrainAfterProviderSwitch.add(key);
    deleteFromMapStore(useDeferredProviderSwitchFailures, key);
    return { suppressAutoDrain: true, failed: false };
  }

  if (
    previousAgent?.provider === nextAgent.provider &&
    readSnapshotTurnPhase(previousAgent) === "idle" &&
    readSnapshotTurnPhase(nextAgent) === "open"
  ) {
    pausedAutoDrainAfterProviderSwitch.delete(key);
  }

  return {
    suppressAutoDrain: isProviderSwitchQueuePaused(serverId, nextAgent.id, nextAgent),
    failed: false,
  };
}

/**
 * Syncs client-side pending switch tracking with an authoritative agent snapshot.
 */
export function syncPendingProviderSwitchFromSnapshot(
  serverId: string,
  agent: SnapshotWithPendingProviderSwitch & { id: string; provider: string },
  previousAgent?: SnapshotWithPendingProviderSwitch,
): ProviderSwitchReconcileResult {
  return reconcileAgentProviderSwitchState(serverId, previousAgent, agent);
}

export function clearPendingProviderSwitchForAgent(serverId: string, agentId: string): void {
  const key = buildDraftStoreKey({ serverId, agentId });
  inFlightProviderSwitches.delete(key);
  pausedAutoDrainAfterProviderSwitch.delete(key);
  deleteFromMapStore(useDeferredProviderSwitchFailures, key);
  setPendingProviderSwitch(serverId, agentId, null);
}

export function clearPendingProviderSwitchesForServer(serverId: string): void {
  const prefix = keyPrefixForServer(serverId);
  for (const key of inFlightProviderSwitches) {
    if (key.startsWith(prefix)) inFlightProviderSwitches.delete(key);
  }
  for (const key of pausedAutoDrainAfterProviderSwitch) {
    if (key.startsWith(prefix)) pausedAutoDrainAfterProviderSwitch.delete(key);
  }
  clearMapStorePrefix(usePendingProviderSwitches, prefix);
  clearMapStorePrefix(useDeferredProviderSwitchFailures, prefix);
}

export function rekeyPendingProviderSwitchesForServer(
  oldServerId: string,
  newServerId: string,
): void {
  if (oldServerId === newServerId) return;
  const oldPrefix = keyPrefixForServer(oldServerId);
  const newPrefix = keyPrefixForServer(newServerId);
  const rekeySet = (set: Set<string>) => {
    const moved: string[] = [];
    for (const key of set) {
      if (!key.startsWith(oldPrefix)) continue;
      set.delete(key);
      moved.push(`${newPrefix}${key.slice(oldPrefix.length)}`);
    }
    for (const key of moved) set.add(key);
  };
  rekeySet(inFlightProviderSwitches);
  rekeySet(pausedAutoDrainAfterProviderSwitch);
  rekeyMapStorePrefix(usePendingProviderSwitches, oldPrefix, newPrefix);
  rekeyMapStorePrefix(useDeferredProviderSwitchFailures, oldPrefix, newPrefix);
}

export function isProviderSwitchQueuePaused(
  serverId: string,
  agentId: string,
  agent?: SnapshotWithPendingProviderSwitch | null,
): boolean {
  const key = buildDraftStoreKey({ serverId, agentId });
  return (
    useHandoffInputLocks.getState().has(key) ||
    inFlightProviderSwitches.has(key) ||
    Boolean(agent?.pendingProviderSwitch) ||
    usePendingProviderSwitches.getState().has(key) ||
    pausedAutoDrainAfterProviderSwitch.has(key)
  );
}

export function consumeProviderSwitchAutoDrainPause(
  serverId: string,
  agentId: string,
  agent?: SnapshotWithPendingProviderSwitch | null,
): boolean {
  const key = buildDraftStoreKey({ serverId, agentId });
  if (
    useHandoffInputLocks.getState().has(key) ||
    inFlightProviderSwitches.has(key) ||
    Boolean(agent?.pendingProviderSwitch) ||
    usePendingProviderSwitches.getState().has(key)
  ) {
    return true;
  }
  if (pausedAutoDrainAfterProviderSwitch.has(key)) {
    pausedAutoDrainAfterProviderSwitch.delete(key);
    return true;
  }
  return false;
}

export function clearProviderSwitchAutoDrainPause(serverId: string, agentId: string): void {
  pausedAutoDrainAfterProviderSwitch.delete(buildDraftStoreKey({ serverId, agentId }));
}

export function beginComposerWork(
  serverId: string,
  agentId: string,
  kind: "submit" | "attachment",
): (() => void) | null {
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  if (useHandoffInputLocks.getState().has(draftKey)) return null;
  if (kind === "submit") {
    if (pendingSubmissions.has(draftKey)) return null;
    pendingSubmissions.add(draftKey);
    return () => {
      pendingSubmissions.delete(draftKey);
    };
  }
  pendingAttachments.set(draftKey, (pendingAttachments.get(draftKey) ?? 0) + 1);
  return () => {
    const pending = pendingAttachments.get(draftKey) ?? 0;
    if (pending <= 1) pendingAttachments.delete(draftKey);
    else pendingAttachments.set(draftKey, pending - 1);
  };
}

export function useHandoffInputLocked(serverId: string, agentId: string): boolean {
  return useHandoffInputLocks((locks) => locks.has(buildDraftStoreKey({ serverId, agentId })));
}

export function isHandoffInputLocked(serverId: string, agentId: string): boolean {
  return useHandoffInputLocks.getState().has(buildDraftStoreKey({ serverId, agentId }));
}

export function assertComposerInputUnlocked(serverId: string, agentId: string): void {
  if (isHandoffInputLocked(serverId, agentId)) {
    throw new Error("The composer is locked. Try again after the handoff.");
  }
}

export function lockHandoffInput(draftKey: string): (() => void) | null {
  const locks = useHandoffInputLocks.getState();
  if (locks.has(draftKey) || pendingSubmissions.has(draftKey) || pendingAttachments.has(draftKey))
    return null;
  useHandoffInputLocks.setState(new Set([...locks, draftKey]), true);
  return () => {
    const current = new Set(useHandoffInputLocks.getState());
    current.delete(draftKey);
    useHandoffInputLocks.setState(current, true);
  };
}

export const CANCEL_WAIT_TIMEOUT_MS = 8_000;
export const CANCEL_SNAPSHOT_TIMEOUT_MS = 5_000;
const CANCEL_RESPONSE_LOST_TIMEOUT_MS = 60_000;

export interface ActiveTurnIdentity {
  turnId: string | null;
  startedAt: Date | null;
}

export type TurnLiveness =
  | { phase: "idle"; cancellationRequestId: number | null }
  | {
      phase: "open";
      turnId: string | null;
      startedAt: Date | null;
      cancellationRequestId: number | null;
    };

export type TurnLivenessTransition =
  | { type: "snapshot"; activeTurn: ActiveTurnIdentity | null }
  | { type: "stream_open"; turn: ActiveTurnIdentity }
  | { type: "stream_close"; turnId: string | null }
  | { type: "cancellation_started"; requestId: number }
  | { type: "cancellation_settled"; requestId: number }
  | { type: "destructive_close" };

export const TURN_LIVENESS_IDLE: TurnLiveness = {
  phase: "idle",
  cancellationRequestId: null,
};

export function readTurnLiveness(
  turns: ReadonlyMap<string, TurnLiveness>,
  agentId: string,
): TurnLiveness {
  return turns.get(agentId) ?? TURN_LIVENESS_IDLE;
}

export function applyTurnLivenessTransition(
  turns: ReadonlyMap<string, TurnLiveness>,
  agentId: string,
  transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
): Map<string, TurnLiveness> {
  const current = readTurnLiveness(turns, agentId);
  const transitions = Array.isArray(transition) ? transition : [transition];
  const next = transitions.reduce(reduceTurnLiveness, current);
  if (next === current) return turns as Map<string, TurnLiveness>;
  const updated = new Map(turns);
  if (next.phase === "idle" && next.cancellationRequestId === null) updated.delete(agentId);
  else updated.set(agentId, next);
  return updated;
}

export interface TurnPresentation {
  isActive: boolean;
  isCancelling: boolean;
  startedAt: Date | null;
  turnId: string | null;
}

/**
 * The turn a chat's messages were captured during, kept until the chat has caught up past it.
 * While it is held and the agent reads idle, the messages on screen may be older than the turn's
 * end, so the chat cannot claim the turn is finished yet.
 */
export interface UnsettledTurn {
  turnId: string | null;
  startedAt: Date | null;
}

export function resolveTurnPresentation(
  liveness: TurnLiveness,
  hasActiveSubmission: boolean,
): TurnPresentation {
  if (liveness.phase === "open") {
    return {
      isActive: true,
      isCancelling: liveness.cancellationRequestId !== null,
      startedAt: liveness.startedAt,
      turnId: liveness.turnId,
    };
  }
  return {
    isActive: hasActiveSubmission,
    isCancelling: hasActiveSubmission && liveness.cancellationRequestId !== null,
    startedAt: null,
    turnId: null,
  };
}

/**
 * What a chat shows for its turn. It differs from the true status only while the agent has
 * finished and the chat's messages have not caught up: the chat keeps showing the running turn, so
 * the completed footer can land with the messages it belongs to.
 */
export function resolveTimelineTurnPresentation(
  turn: TurnPresentation,
  unsettledTurn: UnsettledTurn | undefined,
): TurnPresentation {
  if (turn.isActive || !unsettledTurn) return turn;
  return {
    isActive: true,
    isCancelling: false,
    startedAt: unsettledTurn.startedAt,
    turnId: unsettledTurn.turnId,
  };
}

function closeTurn(current: TurnLiveness, turnId: string | null): TurnLiveness {
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  const targetsDifferentIdentifiedTurn =
    current.phase === "open" &&
    turnId !== null &&
    current.turnId !== null &&
    turnId !== current.turnId;
  return targetsDifferentIdentifiedTurn ? current : TURN_LIVENESS_IDLE;
}

function isSameOpenTurn(
  current: Extract<TurnLiveness, { phase: "open" }>,
  activeTurn: ActiveTurnIdentity,
): boolean {
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  if (activeTurn.turnId !== null || current.turnId !== null) {
    return activeTurn.turnId !== null && current.turnId === activeTurn.turnId;
  }
  if (current.startedAt !== null && activeTurn.startedAt !== null) {
    return current.startedAt.getTime() === activeTurn.startedAt.getTime();
  }
  return true;
}

function openTurn(current: TurnLiveness, activeTurn: ActiveTurnIdentity): TurnLiveness {
  const sameTurn = current.phase === "open" && isSameOpenTurn(current, activeTurn);
  return {
    phase: "open",
    turnId: activeTurn.turnId,
    startedAt: sameTurn ? (current.startedAt ?? activeTurn.startedAt) : activeTurn.startedAt,
    cancellationRequestId:
      sameTurn || current.phase === "idle" ? current.cancellationRequestId : null,
  };
}

export function reduceTurnLiveness(
  current: TurnLiveness,
  transition: TurnLivenessTransition,
): TurnLiveness {
  if (transition.type === "destructive_close") return TURN_LIVENESS_IDLE;

  if (transition.type === "cancellation_started") {
    if (current.cancellationRequestId === transition.requestId) return current;
    return { ...current, cancellationRequestId: transition.requestId };
  }

  if (transition.type === "cancellation_settled") {
    if (current.cancellationRequestId !== transition.requestId) return current;
    return { ...current, cancellationRequestId: null };
  }

  if (transition.type === "stream_close") {
    return closeTurn(current, transition.turnId);
  }

  const activeTurn = transition.type === "snapshot" ? transition.activeTurn : transition.turn;
  if (!activeTurn) return TURN_LIVENESS_IDLE;
  return openTurn(current, activeTurn);
}

export interface AuthoritativeAgentTurnSnapshot {
  status: string;
  activeTurn?: { turnId: string | null; startedAt: string | null } | null;
  lastUserMessageAt?: string | null;
  updatedAt?: string;
}

export type CancellationSnapshotClearReason =
  | "not_found"
  | "non_running"
  | "no_active_turn"
  | "turn_changed";

export type CancellationProbeTrigger = "timeout" | "reconnect" | "foreground";

export type CancellationDebugEvent =
  | {
      event: "cancel_sent";
      agentId: string;
      turnId: string | null;
      requestId: number;
    }
  | {
      event: "cancel_response_settled";
      agentId: string;
      turnId: string | null;
      requestId: number;
      ok: boolean;
    }
  | {
      event: "cancel_timeout";
      agentId: string;
      turnId: string | null;
      requestId: number;
    }
  | {
      event: "cancel_snapshot_cleared";
      agentId: string;
      turnId: string | null;
      requestId: number;
      trigger: CancellationProbeTrigger;
      reason: CancellationSnapshotClearReason;
      snapshotStatus: string | null;
      snapshotTurnId: string | null;
    };

export type CancellationSnapshotReconciliation =
  | { kind: "stale" }
  | { kind: "still_running_same_turn"; activeTurn: ActiveTurnIdentity }
  | {
      kind: "clear";
      reason: CancellationSnapshotClearReason;
      nextActiveTurn: ActiveTurnIdentity | null;
      transitions: readonly TurnLivenessTransition[];
    };

export function resolveAuthoritativeActiveTurn(
  snapshot: AuthoritativeAgentTurnSnapshot | null,
): ActiveTurnIdentity | null {
  if (!snapshot || snapshot.status !== "running") return null;
  if (snapshot.activeTurn === null) return null;
  if (snapshot.activeTurn) {
    return {
      turnId: snapshot.activeTurn.turnId,
      startedAt: snapshot.activeTurn.startedAt ? new Date(snapshot.activeTurn.startedAt) : null,
    };
  }
  return {
    turnId: null,
    startedAt: snapshot.lastUserMessageAt ? new Date(snapshot.lastUserMessageAt) : null,
  };
}

function didTurnIdentityChange(input: {
  current: TurnLiveness;
  targetTurnId: string | null;
  targetStartedAt: Date | null;
  nextActiveTurn: ActiveTurnIdentity;
}): boolean {
  const { current, targetTurnId, targetStartedAt, nextActiveTurn } = input;
  if (targetTurnId !== null) {
    return nextActiveTurn.turnId !== targetTurnId;
  }
  if (current.phase === "open" && current.turnId !== null) {
    return nextActiveTurn.turnId !== current.turnId;
  }
  if (current.phase === "open" && nextActiveTurn.turnId !== null) {
    return true;
  }
  const referenceStart = targetStartedAt ?? (current.phase === "open" ? current.startedAt : null);
  if (referenceStart !== null && nextActiveTurn.startedAt !== null) {
    return referenceStart.getTime() !== nextActiveTurn.startedAt.getTime();
  }
  return false;
}

function isFreshCancellationSnapshot(
  snapshot: AuthoritativeAgentTurnSnapshot | null,
  atRequest: number | undefined,
  latest: number | undefined,
): boolean {
  if (snapshot?.updatedAt === undefined) return latest === atRequest;
  const updatedAt = Date.parse(snapshot.updatedAt);
  return Number.isFinite(updatedAt) && updatedAt >= (latest ?? -Infinity);
}

function isSameLocalTurn(before: TurnLiveness, after: TurnLiveness): boolean {
  if (before.phase === "idle") return after.phase === "idle";
  return after.phase === "open" && isSameOpenTurn(before, after);
}

export function reconcileCancellationSnapshot(input: {
  current: TurnLiveness;
  requestId: number;
  targetTurnId: string | null;
  targetStartedAt: Date | null;
  snapshot: AuthoritativeAgentTurnSnapshot | null;
}): CancellationSnapshotReconciliation {
  const { current, requestId, targetTurnId, targetStartedAt, snapshot } = input;
  if (current.cancellationRequestId !== requestId) {
    return { kind: "stale" };
  }
  if (!snapshot) {
    return {
      kind: "clear",
      reason: "not_found",
      nextActiveTurn: null,
      transitions: [
        { type: "snapshot", activeTurn: null },
        { type: "cancellation_settled", requestId },
      ],
    };
  }
  if (snapshot.status !== "running") {
    return {
      kind: "clear",
      reason: "non_running",
      nextActiveTurn: null,
      transitions: [
        { type: "snapshot", activeTurn: null },
        { type: "cancellation_settled", requestId },
      ],
    };
  }
  const nextActiveTurn = resolveAuthoritativeActiveTurn(snapshot);
  if (!nextActiveTurn) {
    return {
      kind: "clear",
      reason: "no_active_turn",
      nextActiveTurn: null,
      transitions: [
        { type: "snapshot", activeTurn: null },
        { type: "cancellation_settled", requestId },
      ],
    };
  }
  if (didTurnIdentityChange({ current, targetTurnId, targetStartedAt, nextActiveTurn })) {
    return {
      kind: "clear",
      reason: "turn_changed",
      nextActiveTurn,
      transitions: [
        { type: "snapshot", activeTurn: nextActiveTurn },
        { type: "cancellation_settled", requestId },
      ],
    };
  }
  return { kind: "still_running_same_turn", activeTurn: nextActiveTurn };
}

export interface CancellationLiveState {
  isConnected: boolean;
  isActive: boolean;
  isCancelling: boolean;
  liveness: TurnLiveness;
  snapshotUpdatedAt?: number;
}

export interface CancellationSnapshotProbeResult<TArtifact = undefined> {
  snapshot: AuthoritativeAgentTurnSnapshot | null;
  artifact?: TArtifact;
}

export interface CancellationClearApplication<TArtifact = undefined> {
  reason: CancellationSnapshotClearReason;
  trigger: CancellationProbeTrigger;
  requestId: number;
  nextActiveTurn: ActiveTurnIdentity | null;
  transitions: readonly TurnLivenessTransition[];
  artifact?: TArtifact;
}

export interface CancellationRecoveryControllerOptions<TArtifact = undefined> {
  agentId: string;
  waitTimeoutMs?: number;
  initialConnected: boolean;
  initialVisible: boolean;
  initialClientToken: unknown;
  readState: () => CancellationLiveState;
  dispatchCancel: (live: CancellationLiveState) => Promise<void> | null;
  beginCancellation: () => number;
  settleCancellation: (requestId: number) => void;
  fetchAuthoritativeSnapshot: () => Promise<CancellationSnapshotProbeResult<TArtifact>>;
  applyClearedSnapshot: (application: CancellationClearApplication<TArtifact>) => void;
  isConnectionLost?: (error: unknown) => boolean;
  onCancelError?: (error: unknown) => void;
  onDebugLog?: (event: CancellationDebugEvent) => void;
}

export interface CancellationRecoveryController {
  triggerCancel: () => boolean;
  syncPendingCancellation: (
    requestId: number | null,
    turnId: string | null,
    startedAt: Date | null,
  ) => void;
  syncEnvironment: (input: {
    isConnected: boolean;
    isVisible: boolean;
    clientToken: unknown;
  }) => void;
  dispose: () => void;
}

interface PendingCancellationTarget {
  requestId: number;
  turnId: string | null;
  startedAt: Date | null;
  timeoutLogged: boolean;
  responseLost?: boolean;
}

export function createCancellationRecoveryController<TArtifact = undefined>(
  options: CancellationRecoveryControllerOptions<TArtifact>,
): CancellationRecoveryController {
  const waitTimeoutMs = options.waitTimeoutMs ?? CANCEL_WAIT_TIMEOUT_MS;
  let disposed = false;
  let previousConnected = options.initialConnected;
  let previousVisible = options.initialVisible;
  let previousClientToken = options.initialClientToken;
  let pendingTarget: PendingCancellationTarget | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  let lostResponseTimer: ReturnType<typeof setTimeout> | null = null;
  let probeGeneration = 0;
  let inFlightProbe: { probeId: number; requestId: number } | null = null;

  function clearWaitTimer(): void {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  function clearTrackedCancellation(requestId?: number): void {
    if (requestId !== undefined && pendingTarget?.requestId !== requestId) return;
    clearWaitTimer();
    if (lostResponseTimer !== null) {
      clearTimeout(lostResponseTimer);
      lostResponseTimer = null;
    }
    pendingTarget = null;
    probeGeneration += 1;
    inFlightProbe = null;
  }

  function settleLostResponse(target: PendingCancellationTarget): void {
    if (pendingTarget !== target || !target.responseLost) return;
    clearTrackedCancellation(target.requestId);
    options.settleCancellation(target.requestId);
  }

  function resolveCurrentTarget(
    requestId: number,
    live: CancellationLiveState,
  ): PendingCancellationTarget {
    const liveTurnId = live.liveness.phase === "open" ? live.liveness.turnId : null;
    const liveStartedAt = live.liveness.phase === "open" ? live.liveness.startedAt : null;
    if (pendingTarget && pendingTarget.requestId === requestId) {
      if (pendingTarget.turnId === null && liveTurnId !== null) {
        pendingTarget.turnId = liveTurnId;
      }
      if (pendingTarget.startedAt === null && liveStartedAt !== null) {
        pendingTarget.startedAt = liveStartedAt;
      }
      return pendingTarget;
    }
    const created: PendingCancellationTarget = {
      requestId,
      turnId: liveTurnId,
      startedAt: liveStartedAt,
      timeoutLogged: false,
    };
    pendingTarget = created;
    return created;
  }

  function probeSnapshot(
    trigger: CancellationProbeTrigger,
    requestId: number,
    supersedeInFlight = false,
  ): void {
    if (disposed) return;
    const live = options.readState();
    if (
      !live.isConnected ||
      !live.isCancelling ||
      live.liveness.cancellationRequestId !== requestId
    ) {
      return;
    }
    if (inFlightProbe && inFlightProbe.requestId === requestId && !supersedeInFlight) {
      return;
    }
    const target = resolveCurrentTarget(requestId, live);
    const clientToken = previousClientToken;
    const probeId = ++probeGeneration;
    inFlightProbe = { probeId, requestId };

    void (async () => {
      try {
        const result = await options.fetchAuthoritativeSnapshot();
        if (inFlightProbe?.probeId === probeId) {
          inFlightProbe = null;
        }
        if (disposed || probeId !== probeGeneration) return;
        const latest = options.readState();
        if (
          !latest.isConnected ||
          clientToken !== previousClientToken ||
          !isSameLocalTurn(live.liveness, latest.liveness)
        ) {
          return;
        }
        if (
          !isFreshCancellationSnapshot(
            result.snapshot,
            live.snapshotUpdatedAt,
            latest.snapshotUpdatedAt,
          )
        ) {
          return;
        }
        const outcome = reconcileCancellationSnapshot({
          current: latest.liveness,
          requestId,
          targetTurnId: target.turnId,
          targetStartedAt: target.startedAt,
          snapshot: result.snapshot,
        });
        if (outcome.kind !== "clear") return;
        clearTrackedCancellation(requestId);
        options.applyClearedSnapshot({
          reason: outcome.reason,
          trigger,
          requestId,
          nextActiveTurn: outcome.nextActiveTurn,
          transitions: outcome.transitions,
          artifact: result.artifact,
        });
        options.onDebugLog?.({
          event: "cancel_snapshot_cleared",
          agentId: options.agentId,
          turnId: target.turnId,
          requestId,
          trigger,
          reason: outcome.reason,
          snapshotStatus: result.snapshot?.status ?? null,
          snapshotTurnId: outcome.nextActiveTurn?.turnId ?? null,
        });
      } catch {
        // A failed read cannot change the current turn.
      } finally {
        if (inFlightProbe?.probeId === probeId) {
          inFlightProbe = null;
        }
        if (probeId === probeGeneration && options.readState().isConnected) {
          settleLostResponse(target);
        }
      }
    })();
  }

  function armWaitTimer(target: PendingCancellationTarget): void {
    clearWaitTimer();
    const { requestId } = target;
    waitTimer = setTimeout(() => {
      waitTimer = null;
      if (disposed) return;
      const live = options.readState();
      if (!live.isCancelling || live.liveness.cancellationRequestId !== requestId) {
        clearTrackedCancellation(requestId);
        return;
      }
      const currentTarget = resolveCurrentTarget(requestId, live);
      if (!currentTarget.timeoutLogged) {
        currentTarget.timeoutLogged = true;
        options.onDebugLog?.({
          event: "cancel_timeout",
          agentId: options.agentId,
          turnId: currentTarget.turnId,
          requestId,
        });
      }
      if (live.isConnected) {
        probeSnapshot("timeout", requestId);
      }
    }, waitTimeoutMs);
  }

  function triggerCancel(): boolean {
    if (disposed) return false;
    const live = options.readState();
    if (!live.isActive || live.isCancelling || !live.isConnected) {
      return false;
    }
    const cancellation = options.dispatchCancel(live);
    if (!cancellation) return false;

    const afterDispatch = options.readState();
    const current = afterDispatch.liveness;
    if (
      disposed ||
      !afterDispatch.isActive ||
      afterDispatch.isCancelling ||
      (live.liveness.phase === "open" &&
        (current.phase !== "open" || !isSameOpenTurn(live.liveness, current)))
    ) {
      // Dispatch already happened. Do not attach the old request to the replacement turn.
      void cancellation.catch(() => {});
      return true;
    }

    const requestId = options.beginCancellation();
    const turnId = current.phase === "open" ? current.turnId : null;
    const startedAt = current.phase === "open" ? current.startedAt : null;
    const target: PendingCancellationTarget = {
      requestId,
      turnId,
      startedAt,
      timeoutLogged: false,
    };
    pendingTarget = target;
    options.onDebugLog?.({
      event: "cancel_sent",
      agentId: options.agentId,
      turnId,
      requestId,
    });
    armWaitTimer(target);

    let failed = false;
    void cancellation
      .catch((error) => {
        failed = true;
        if (disposed) return;
        const latest = options.readState();
        if (latest.liveness.cancellationRequestId !== requestId) return;
        if (options.isConnectionLost?.(error) && pendingTarget === target) {
          // The request may have reached the daemon. Recover by reading, without resending stop.
          target.responseLost = true;
          lostResponseTimer = setTimeout(
            () => settleLostResponse(target),
            CANCEL_RESPONSE_LOST_TIMEOUT_MS,
          );
          return;
        }
        options.onCancelError?.(error);
      })
      .finally(() => {
        if (target.responseLost && !disposed) return;
        const latest = options.readState();
        const stillOwnsRequest = latest.liveness.cancellationRequestId === requestId;
        clearTrackedCancellation(requestId);
        if (stillOwnsRequest) {
          options.settleCancellation(requestId);
          if (!disposed) {
            options.onDebugLog?.({
              event: "cancel_response_settled",
              agentId: options.agentId,
              turnId: target.turnId,
              requestId,
              ok: !failed,
            });
          }
        }
      });

    return true;
  }

  function syncPendingCancellation(
    requestId: number | null,
    turnId: string | null,
    startedAt: Date | null,
  ): void {
    if (disposed) return;
    if (requestId === null) {
      clearTrackedCancellation();
      return;
    }
    if (pendingTarget?.requestId === requestId) {
      if (pendingTarget.turnId === null && turnId !== null) {
        pendingTarget.turnId = turnId;
      }
      if (pendingTarget.startedAt === null && startedAt !== null) {
        pendingTarget.startedAt = startedAt;
      }
      return;
    }
    clearTrackedCancellation();
    const target: PendingCancellationTarget = {
      requestId,
      turnId,
      startedAt,
      timeoutLogged: false,
    };
    pendingTarget = target;
    armWaitTimer(target);
  }

  function syncEnvironment(input: {
    isConnected: boolean;
    isVisible: boolean;
    clientToken: unknown;
  }): void {
    if (disposed) return;
    const reconnected =
      input.isConnected && (!previousConnected || input.clientToken !== previousClientToken);
    const returnedToForeground = input.isVisible && !previousVisible;
    previousConnected = input.isConnected;
    previousVisible = input.isVisible;
    previousClientToken = input.clientToken;

    if (!reconnected && !returnedToForeground) return;
    const live = options.readState();
    const requestId = live.liveness.cancellationRequestId;
    if (!live.isConnected || !live.isCancelling || requestId === null) return;
    if (reconnected) {
      probeSnapshot("reconnect", requestId, true);
      return;
    }
    probeSnapshot("foreground", requestId, false);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (pendingTarget) settleLostResponse(pendingTarget);
    clearTrackedCancellation();
  }

  return {
    triggerCancel,
    syncPendingCancellation,
    syncEnvironment,
    dispose,
  };
}

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANCEL_WAIT_TIMEOUT_MS,
  TURN_LIVENESS_IDLE,
  createCancellationRecoveryController,
  reconcileCancellationSnapshot,
  reduceTurnLiveness,
  resolveTurnPresentation,
  type AuthoritativeAgentTurnSnapshot,
  type CancellationDebugEvent,
  type TurnLiveness,
} from "./turn-liveness";

describe("turn activity", () => {
  const startedAt = new Date("2026-07-31T10:00:00.000Z");

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores a terminal event for another turn", () => {
    const open = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "stream_open",
      turn: { turnId: "turn-2", startedAt },
    });

    expect(reduceTurnLiveness(open, { type: "stream_close", turnId: "turn-1" })).toBe(open);
  });

  it("replaces activity from an authoritative snapshot", () => {
    const open = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "stream_open",
      turn: { turnId: "turn-1", startedAt },
    });

    expect(reduceTurnLiveness(open, { type: "snapshot", activeTurn: null })).toEqual(
      TURN_LIVENESS_IDLE,
    );
  });

  it("opens an autonomous turn from an authoritative snapshot", () => {
    expect(
      reduceTurnLiveness(TURN_LIVENESS_IDLE, {
        type: "snapshot",
        activeTurn: { turnId: "autonomous-turn-1", startedAt },
      }),
    ).toEqual({
      phase: "open",
      turnId: "autonomous-turn-1",
      startedAt,
      cancellationRequestId: null,
    });
  });

  it("does not let an old cancel completion clear the current request", () => {
    const first = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "cancellation_started",
      requestId: 1,
    });
    const second = reduceTurnLiveness(first, { type: "cancellation_started", requestId: 2 });

    expect(reduceTurnLiveness(second, { type: "cancellation_settled", requestId: 1 })).toBe(second);
  });

  it("keeps cancellation pending across submission-to-turn handoff", () => {
    const canceling = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "cancellation_started",
      requestId: 1,
    });

    expect(
      reduceTurnLiveness(canceling, {
        type: "stream_open",
        turn: { turnId: "turn-1", startedAt },
      }),
    ).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt,
      cancellationRequestId: 1,
    });
  });

  it("keeps submission-only activity untimed", () => {
    expect(resolveTurnPresentation(TURN_LIVENESS_IDLE, true)).toEqual({
      isActive: true,
      isCancelling: false,
      startedAt: null,
      turnId: null,
    });
  });

  it("never presents an idle turn without an active submission as cancelling", () => {
    expect(resolveTurnPresentation({ phase: "idle", cancellationRequestId: 9 }, false)).toEqual({
      isActive: false,
      isCancelling: false,
      startedAt: null,
      turnId: null,
    });
  });

  it("clears stale cancellation when a legacy null-turnId snapshot starts a newer turn", () => {
    const open: TurnLiveness = {
      phase: "open",
      turnId: null,
      startedAt: new Date("2026-07-31T10:00:00.000Z"),
      cancellationRequestId: 4,
    };
    const nextStartedAt = new Date("2026-07-31T10:01:00.000Z");

    expect(
      reduceTurnLiveness(open, {
        type: "snapshot",
        activeTurn: { turnId: null, startedAt: nextStartedAt },
      }),
    ).toEqual({
      phase: "open",
      turnId: null,
      startedAt: nextStartedAt,
      cancellationRequestId: null,
    });
  });
});

interface CancellationHarnessOptions {
  initialLiveness?: TurnLiveness;
  hasActiveSubmission?: boolean;
  isConnected?: boolean;
  isVisible?: boolean;
  initialClientToken?: unknown;
  onDispatch?: () => void;
  isConnectionLost?: (error: unknown) => boolean;
}

function createCancellationHarness(options: CancellationHarnessOptions = {}) {
  let liveness: TurnLiveness = options.initialLiveness ?? {
    phase: "open",
    turnId: "turn-1",
    startedAt: new Date("2026-07-31T10:00:00.000Z"),
    cancellationRequestId: null,
  };
  let hasActiveSubmission = options.hasActiveSubmission ?? false;
  let isConnected = options.isConnected ?? true;
  let isVisible = options.isVisible ?? true;
  let clientToken: unknown = options.initialClientToken ?? { id: "client-1" };
  let snapshotUpdatedAt: number | undefined;
  let nextRequestId = 0;

  const cancelDeferreds: Array<PromiseWithResolvers<void>> = [];
  const snapshotDeferreds: Array<PromiseWithResolvers<AuthoritativeAgentTurnSnapshot | null>> = [];
  const cancelErrors: unknown[] = [];
  const debugLogs: CancellationDebugEvent[] = [];

  const controller = createCancellationRecoveryController({
    agentId: "agent-1",
    initialConnected: isConnected,
    initialVisible: isVisible,
    initialClientToken: clientToken,
    readState: () => {
      const presentation = resolveTurnPresentation(liveness, hasActiveSubmission);
      return {
        isConnected,
        isActive: presentation.isActive,
        isCancelling: presentation.isCancelling,
        liveness,
        snapshotUpdatedAt,
      };
    },
    dispatchCancel: () => {
      const deferred = Promise.withResolvers<void>();
      cancelDeferreds.push(deferred);
      options.onDispatch?.();
      return deferred.promise;
    },
    beginCancellation: () => {
      const requestId = ++nextRequestId;
      liveness = reduceTurnLiveness(liveness, { type: "cancellation_started", requestId });
      return requestId;
    },
    settleCancellation: (requestId) => {
      liveness = reduceTurnLiveness(liveness, { type: "cancellation_settled", requestId });
    },
    fetchAuthoritativeSnapshot: async () => {
      const deferred = Promise.withResolvers<AuthoritativeAgentTurnSnapshot | null>();
      snapshotDeferreds.push(deferred);
      const snapshot = await deferred.promise;
      return { snapshot };
    },
    applyClearedSnapshot: (application) => {
      liveness = application.transitions.reduce(reduceTurnLiveness, liveness);
    },
    isConnectionLost: options.isConnectionLost,
    onCancelError: (error) => {
      cancelErrors.push(error);
    },
    onDebugLog: (event) => {
      debugLogs.push(event);
    },
  });

  return {
    controller,
    cancelDeferreds,
    snapshotDeferreds,
    cancelErrors,
    debugLogs,
    getLiveness: () => liveness,
    getPresentation: () => resolveTurnPresentation(liveness, hasActiveSubmission),
    setLiveness: (next: TurnLiveness) => {
      liveness = next;
    },
    setSnapshotUpdatedAt: (next: string) => {
      snapshotUpdatedAt = Date.parse(next);
    },
    setHasActiveSubmission: (next: boolean) => {
      hasActiveSubmission = next;
    },
    setEnvironment: (next: {
      isConnected?: boolean;
      isVisible?: boolean;
      clientToken?: unknown;
    }) => {
      if (next.isConnected !== undefined) isConnected = next.isConnected;
      if (next.isVisible !== undefined) isVisible = next.isVisible;
      if (next.clientToken !== undefined) clientToken = next.clientToken;
      controller.syncEnvironment({ isConnected, isVisible, clientToken });
    },
  };
}

describe("cancellation recovery controller", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not mark a replacement turn as cancelling when dispatch changes the live turn", async () => {
    vi.useFakeTimers();
    const replacement: TurnLiveness = {
      phase: "open",
      turnId: "turn-2",
      startedAt: new Date("2026-07-31T10:01:00.000Z"),
      cancellationRequestId: null,
    };
    const harness = createCancellationHarness({
      onDispatch: () => harness.setLiveness(replacement),
    });
    expect(harness.controller.triggerCancel()).toBe(true);
    expect(harness.getLiveness()).toEqual(replacement);
    harness.cancelDeferreds[0]!.reject(new Error("Old stop failed"));
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(harness.cancelErrors).toEqual([]);
    expect(harness.snapshotDeferreds).toHaveLength(0);
    harness.controller.dispose();
  });

  it("discards a reply from before disconnect and an older or invalid agent snapshot", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();
    const turn1UpdatedAt = "2026-07-31T10:01:00.000Z";
    const turn1StillRunning = "2026-07-31T10:02:00.000Z";
    harness.setSnapshotUpdatedAt(turn1UpdatedAt);
    expect(harness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);

    harness.setEnvironment({ isConnected: false });
    harness.snapshotDeferreds[0]!.resolve({ status: "idle", updatedAt: turn1UpdatedAt });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getPresentation().isCancelling).toBe(true);

    harness.setEnvironment({ isConnected: true });
    harness.setSnapshotUpdatedAt(turn1StillRunning);
    harness.snapshotDeferreds[1]!.resolve({ status: "idle", updatedAt: turn1UpdatedAt });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getPresentation().isCancelling).toBe(true);

    harness.setEnvironment({ isVisible: false });
    harness.setEnvironment({ isVisible: true });
    harness.snapshotDeferreds[2]!.resolve({ status: "idle", updatedAt: "invalid" });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getPresentation().isCancelling).toBe(true);

    harness.setEnvironment({ isVisible: false });
    harness.setEnvironment({ isVisible: true });
    harness.snapshotDeferreds[3]!.resolve({ status: "idle", updatedAt: turn1StillRunning });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getLiveness()).toEqual(TURN_LIVENESS_IDLE);
    harness.controller.dispose();
  });

  it("keeps a lost cancel response pending until reconnect finds the same turn still running", async () => {
    vi.useFakeTimers();
    const lost = new Error("Connection lost");
    const harness = createCancellationHarness({ isConnectionLost: (error) => error === lost });
    expect(harness.controller.triggerCancel()).toBe(true);
    harness.setEnvironment({ isConnected: false });
    harness.cancelDeferreds[0]!.reject(lost);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(harness.getPresentation().isCancelling).toBe(true);
    expect(harness.cancelErrors).toEqual([]);
    expect(harness.snapshotDeferreds).toHaveLength(0);

    harness.setEnvironment({ isConnected: true });
    expect(harness.snapshotDeferreds).toHaveLength(1);
    harness.snapshotDeferreds[0]!.resolve({
      status: "running",
      activeTurn: { turnId: "turn-1", startedAt: "2026-07-31T10:00:00.000Z" },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getLiveness()).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: null,
    });
    expect(harness.cancelDeferreds).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    harness.controller.dispose();
  });

  it("ignores an idle snapshot taken before a pending submission opened its turn", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness({
      initialLiveness: TURN_LIVENESS_IDLE,
      hasActiveSubmission: true,
    });
    expect(harness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    const turn = { turnId: "turn-1", startedAt: new Date("2026-07-31T10:00:00.000Z") };
    harness.setLiveness(reduceTurnLiveness(harness.getLiveness(), { type: "stream_open", turn }));
    harness.setHasActiveSubmission(false);
    harness.snapshotDeferreds[0]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getLiveness()).toEqual({ phase: "open", ...turn, cancellationRequestId: 1 });
    harness.controller.dispose();
  });

  it("handles normal cancellation response without polling snapshots and surfaces live errors", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();

    expect(harness.controller.triggerCancel()).toBe(true);
    expect(harness.cancelDeferreds).toHaveLength(1);
    expect(harness.getPresentation()).toMatchObject({
      isActive: true,
      isCancelling: true,
      turnId: "turn-1",
    });

    harness.cancelDeferreds[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getLiveness()).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: null,
    });
    expect(harness.getPresentation().isCancelling).toBe(false);

    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS + 1_000);
    expect(harness.snapshotDeferreds).toHaveLength(0);
    expect(harness.debugLogs).toEqual([
      { event: "cancel_sent", agentId: "agent-1", turnId: "turn-1", requestId: 1 },
      {
        event: "cancel_response_settled",
        agentId: "agent-1",
        turnId: "turn-1",
        requestId: 1,
        ok: true,
      },
    ]);

    // A subsequent cancel that fails immediately surfaces its error and settles.
    expect(harness.controller.triggerCancel()).toBe(true);
    const failure = new Error("Interrupt failed");
    harness.cancelDeferreds[1]!.reject(failure);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.cancelErrors).toEqual([failure]);
    expect(harness.getPresentation().isCancelling).toBe(false);
    harness.controller.dispose();
  });

  it("probes an authoritative idle snapshot after 8s timeout, clears spinner, and ignores late cancel rejection", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();

    expect(harness.controller.triggerCancel()).toBe(true);
    expect(harness.getPresentation().isCancelling).toBe(true);

    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS - 1);
    expect(harness.snapshotDeferreds).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(harness.snapshotDeferreds).toHaveLength(1);

    harness.snapshotDeferreds[0]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getLiveness()).toEqual(TURN_LIVENESS_IDLE);
    expect(harness.getPresentation()).toEqual({
      isActive: false,
      isCancelling: false,
      startedAt: null,
      turnId: null,
    });

    // Late 60s RPC timeout from the original cancel request must not show a stale toast or log again.
    harness.cancelDeferreds[0]!.reject(new Error("RPC timed out after 60000ms"));
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.cancelErrors).toEqual([]);
    expect(harness.debugLogs).toEqual([
      { event: "cancel_sent", agentId: "agent-1", turnId: "turn-1", requestId: 1 },
      { event: "cancel_timeout", agentId: "agent-1", turnId: "turn-1", requestId: 1 },
      {
        event: "cancel_snapshot_cleared",
        agentId: "agent-1",
        turnId: "turn-1",
        requestId: 1,
        trigger: "timeout",
        reason: "non_running",
        snapshotStatus: "idle",
        snapshotTurnId: null,
      },
    ]);
    harness.controller.dispose();
  });

  it("converges lost turn_completed when authoritative snapshot reports no activeTurn", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();

    expect(harness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(harness.snapshotDeferreds).toHaveLength(1);

    // Even if daemon status still reads running, activeTurn: null is authoritative idle.
    harness.snapshotDeferreds[0]!.resolve({ status: "running", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getLiveness()).toEqual(TURN_LIVENESS_IDLE);
    expect(harness.getPresentation()).toEqual({
      isActive: false,
      isCancelling: false,
      startedAt: null,
      turnId: null,
    });
    expect(harness.debugLogs.at(-1)).toMatchObject({
      event: "cancel_snapshot_cleared",
      agentId: "agent-1",
      turnId: "turn-1",
      requestId: 1,
      reason: "no_active_turn",
      snapshotStatus: "running",
      snapshotTurnId: null,
    });
    harness.controller.dispose();
  });

  it("converges lost turn_completed when authoritative snapshot reports a newer turnId", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();

    expect(harness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(harness.snapshotDeferreds).toHaveLength(1);

    const nextStartedAt = "2026-07-31T10:02:00.000Z";
    harness.snapshotDeferreds[0]!.resolve({
      status: "running",
      activeTurn: { turnId: "turn-2", startedAt: nextStartedAt },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getLiveness()).toEqual({
      phase: "open",
      turnId: "turn-2",
      startedAt: new Date(nextStartedAt),
      cancellationRequestId: null,
    });
    expect(harness.getPresentation()).toEqual({
      isActive: true,
      isCancelling: false,
      startedAt: new Date(nextStartedAt),
      turnId: "turn-2",
    });
    expect(harness.debugLogs.at(-1)).toMatchObject({
      event: "cancel_snapshot_cleared",
      agentId: "agent-1",
      turnId: "turn-1",
      requestId: 1,
      reason: "turn_changed",
      snapshotStatus: "running",
      snapshotTurnId: "turn-2",
    });
    harness.controller.dispose();
  });

  it("preserves cancellation when snapshot confirms the same turn is still running", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();

    expect(harness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(harness.snapshotDeferreds).toHaveLength(1);

    harness.snapshotDeferreds[0]!.resolve({
      status: "running",
      activeTurn: { turnId: "turn-1", startedAt: "2026-07-31T10:00:00.000Z" },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getLiveness()).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: 1,
    });
    expect(harness.getPresentation().isCancelling).toBe(true);

    // Normal server response arriving later still settles cleanly.
    harness.cancelDeferreds[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getPresentation().isCancelling).toBe(false);
    harness.controller.dispose();
  });

  it("refuses to enter cancelling state when already idle and blocks duplicate triggers", () => {
    const idleHarness = createCancellationHarness({
      initialLiveness: TURN_LIVENESS_IDLE,
      hasActiveSubmission: false,
    });
    expect(idleHarness.controller.triggerCancel()).toBe(false);
    expect(idleHarness.cancelDeferreds).toHaveLength(0);
    expect(idleHarness.getLiveness()).toEqual(TURN_LIVENESS_IDLE);
    expect(idleHarness.debugLogs).toEqual([]);
    idleHarness.controller.dispose();

    const runningHarness = createCancellationHarness();
    expect(runningHarness.controller.triggerCancel()).toBe(true);
    expect(runningHarness.controller.triggerCancel()).toBe(false);
    expect(runningHarness.cancelDeferreds).toHaveLength(1);
    runningHarness.controller.dispose();
  });

  it("probes once on reconnect and on foreground return while cancelling, deduplicating concurrent probes", async () => {
    vi.useFakeTimers();
    const harness = createCancellationHarness();

    expect(harness.controller.triggerCancel()).toBe(true);

    // Background then foreground pulls once.
    harness.setEnvironment({ isVisible: false });
    harness.setEnvironment({ isVisible: true });
    expect(harness.snapshotDeferreds).toHaveLength(1);

    // Another foreground bounce while probe #1 is in flight does not fire a duplicate.
    harness.setEnvironment({ isVisible: false });
    harness.setEnvironment({ isVisible: true });
    expect(harness.snapshotDeferreds).toHaveLength(1);

    // Reconnect supersedes probe #1 and fires one fresh probe on the new connection.
    harness.setEnvironment({ isConnected: false });
    harness.setEnvironment({ isConnected: true, clientToken: { id: "client-2" } });
    expect(harness.snapshotDeferreds).toHaveLength(2);

    // Late resolution of superseded probe #1 must be ignored.
    harness.snapshotDeferreds[0]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getPresentation().isCancelling).toBe(true);

    // Fresh probe #2 clears cancellation.
    harness.snapshotDeferreds[1]!.resolve({
      status: "error",
      activeTurn: { turnId: "turn-1", startedAt: null },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getLiveness()).toEqual(TURN_LIVENESS_IDLE);
    expect(harness.debugLogs.at(-1)).toMatchObject({
      event: "cancel_snapshot_cleared",
      trigger: "reconnect",
      reason: "non_running",
      snapshotStatus: "error",
    });
    harness.controller.dispose();
  });

  it("probes on same-client reconnect when connectionEpoch increments without an observed offline state", async () => {
    vi.useFakeTimers();
    const sameClient = { id: "shared-client" };
    const tokenFor = (client: object, connectionEpoch: number) =>
      `${client === sameClient ? "1" : "2"}:${connectionEpoch}`;

    // Case 1: in-flight timeout probe on epoch 1 is superseded when same client bumps to epoch 2 while staying online.
    const harness = createCancellationHarness({
      initialClientToken: tokenFor(sameClient, 1),
    });
    expect(harness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(harness.snapshotDeferreds).toHaveLength(1);

    // Re-syncing the same client and same connectionEpoch must not fire a duplicate probe.
    harness.setEnvironment({ isConnected: true, clientToken: tokenFor(sameClient, 1) });
    expect(harness.snapshotDeferreds).toHaveLength(1);

    // Same client object reconnects cleanly across connectionEpoch 1 -> 2 with isConnected staying true.
    harness.setEnvironment({ isConnected: true, clientToken: tokenFor(sameClient, 2) });
    expect(harness.snapshotDeferreds).toHaveLength(2);

    // Late resolution of superseded epoch-1 probe is ignored.
    harness.snapshotDeferreds[0]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getPresentation().isCancelling).toBe(true);

    // Epoch-2 reconnect probe converges the cancelling state to idle.
    harness.snapshotDeferreds[1]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.getLiveness()).toEqual(TURN_LIVENESS_IDLE);
    expect(harness.debugLogs.at(-1)).toMatchObject({
      event: "cancel_snapshot_cleared",
      trigger: "reconnect",
      reason: "non_running",
      snapshotStatus: "idle",
    });
    harness.controller.dispose();

    // Case 2: lost cancel response recovers immediately on same-client connectionEpoch bump while staying online.
    const lost = new Error("Connection lost");
    const lostHarness = createCancellationHarness({
      initialClientToken: tokenFor(sameClient, 1),
      isConnectionLost: (error) => error === lost,
    });
    expect(lostHarness.controller.triggerCancel()).toBe(true);
    lostHarness.cancelDeferreds[0]!.reject(lost);
    await Promise.resolve();
    await Promise.resolve();
    expect(lostHarness.getPresentation().isCancelling).toBe(true);
    expect(lostHarness.snapshotDeferreds).toHaveLength(0);

    lostHarness.setEnvironment({ isConnected: true, clientToken: tokenFor(sameClient, 2) });
    expect(lostHarness.snapshotDeferreds).toHaveLength(1);
    lostHarness.snapshotDeferreds[0]!.resolve({
      status: "running",
      activeTurn: { turnId: "turn-1", startedAt: "2026-07-31T10:00:00.000Z" },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(lostHarness.getLiveness()).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: null,
    });
    expect(lostHarness.cancelErrors).toEqual([]);
    lostHarness.controller.dispose();
  });

  it("protects next turn and unmounted/switched sessions from late snapshots", async () => {
    vi.useFakeTimers();

    // Case 1: next turn already started before late idle snapshot returns.
    const nextTurnHarness = createCancellationHarness();
    expect(nextTurnHarness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(nextTurnHarness.snapshotDeferreds).toHaveLength(1);

    const turn2Start = new Date("2026-07-31T10:05:00.000Z");
    nextTurnHarness.setLiveness({
      phase: "open",
      turnId: "turn-2",
      startedAt: turn2Start,
      cancellationRequestId: null,
    });

    nextTurnHarness.snapshotDeferreds[0]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();

    expect(nextTurnHarness.getLiveness()).toEqual({
      phase: "open",
      turnId: "turn-2",
      startedAt: turn2Start,
      cancellationRequestId: null,
    });
    nextTurnHarness.controller.dispose();

    // Case 2: dispose (unmount or session switch) discards in-flight snapshot.
    const switchedHarness = createCancellationHarness();
    expect(switchedHarness.controller.triggerCancel()).toBe(true);
    await vi.advanceTimersByTimeAsync(CANCEL_WAIT_TIMEOUT_MS);
    expect(switchedHarness.snapshotDeferreds).toHaveLength(1);

    switchedHarness.controller.dispose();
    switchedHarness.snapshotDeferreds[0]!.resolve({ status: "idle", activeTurn: null });
    await Promise.resolve();
    await Promise.resolve();

    expect(switchedHarness.getLiveness()).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: 1,
    });

    // Pure reconciliation guard rejects stale requestId directly.
    expect(
      reconcileCancellationSnapshot({
        current: {
          phase: "open",
          turnId: "turn-1",
          startedAt: turn2Start,
          cancellationRequestId: 2,
        },
        requestId: 1,
        targetTurnId: "turn-1",
        targetStartedAt: turn2Start,
        snapshot: { status: "idle", activeTurn: null },
      }),
    ).toEqual({ kind: "stale" });
  });
});

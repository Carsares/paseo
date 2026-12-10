import { describe, expect, it } from "vitest";
import {
  buildProviderCircuitKey,
  buildRouteCircuitKey,
  FailoverConfigValidationError,
  PROBE_MAX_STEP_DURATION_MS,
  ProviderFailoverEngine,
  validateProviderFailoverConfigBusinessRules,
} from "./failover-engine.js";

function createTestRule() {
  return {
    id: "codex-default",
    enabled: true,
    source: { provider: "codex" as const },
    targets: [
      { kind: "model" as const, provider: "codex" as const, model: "gpt-5.1-codex-mini" },
      { kind: "model" as const, provider: "claude" as const, model: "claude-sonnet-4-6" },
    ],
  };
}

describe("ProviderFailoverEngine", () => {
  it("deduplicates same-step reconnect clusters, upgrades heavy retries to 2, and caps each turn at 3", () => {
    let now = 1_000_000;
    const engine = new ProviderFailoverEngine(
      {
        enabled: true,
        windowMs: 60_000,
        tripThreshold: 10,
        providerTripThreshold: 20,
        heavyRetryCount: 3,
        heavyRetryDurationMs: 180_000,
        rules: [createTestRule()],
      },
      { now: () => now },
    );

    const routeKey = buildRouteCircuitKey("codex", "gpt-5.4");

    // Cluster 1: retries 1 and 2 stay weight 1 (deduped)
    engine.recordSignal({
      nowMs: now,
      agentId: "a1",
      signal: {
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        stepKey: "c1",
        retryCount: 1,
        retryDurationMs: 1_000,
        eligible: true,
      },
    });
    engine.recordSignal({
      nowMs: now + 1_000,
      agentId: "a1",
      signal: {
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        stepKey: "c1",
        retryCount: 2,
        retryDurationMs: 5_000,
        eligible: true,
      },
    });

    let route = engine.buildStatus({ nowMs: now + 1_000 }).circuits.find((c) => c.key === routeKey);
    expect(route?.score).toBe(1);
    expect(route?.eventCount).toBe(1);

    // Retry 3 hits heavyRetryCount -> upgrades cluster 1 from 1 to 2 (+1 delta)
    engine.recordSignal({
      nowMs: now + 2_000,
      agentId: "a1",
      signal: {
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        stepKey: "c1",
        retryCount: 3,
        retryDurationMs: 10_000,
        eligible: true,
      },
    });
    route = engine.buildStatus({ nowMs: now + 2_000 }).circuits.find((c) => c.key === routeKey);
    expect(route?.score).toBe(2);

    // Another upstream failure in the same turn adds +1 (reaching per-turn cap 3, not 4)
    engine.recordSignal({
      nowMs: now + 3_000,
      agentId: "a1",
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      },
    });
    engine.recordSignal({
      nowMs: now + 4_000,
      agentId: "a1",
      signal: {
        kind: "turn_start_timeout",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      },
    });
    route = engine.buildStatus({ nowMs: now + 4_000 }).circuits.find((c) => c.key === routeKey);
    expect(route?.score).toBe(3);

    // Heavy retry duration alone upgrades a cluster in a new turn to 2
    engine.recordSignal({
      nowMs: now + 5_000,
      agentId: "a1",
      signal: {
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t2",
        stepKey: "c2",
        retryCount: 1,
        retryDurationMs: 180_000,
        eligible: true,
      },
    });
    route = engine.buildStatus({ nowMs: now + 5_000 }).circuits.find((c) => c.key === routeKey);
    expect(route?.score).toBe(5);

    // Sliding window pruning removes old events after windowMs
    now += 70_000;
    route = engine.buildStatus({ nowMs: now }).circuits.find((c) => c.key === routeKey);
    expect(route?.score).toBe(0);
    expect(route?.eventCount).toBe(0);
  });

  it("trips route circuit, upgrades to provider OPEN on >=2 scoring routes or providerTripThreshold, and skips same-provider targets", () => {
    const now = 2_000_000;
    const engine = new ProviderFailoverEngine(
      {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 6,
        cooldownMs: 60_000,
        maxCooldownMs: 240_000,
        rules: [createTestRule()],
      },
      { now: () => now },
    );

    // Route 1 hits tripThreshold (2) -> route OPEN, provider still CLOSED
    const r1 = engine.recordSignal({
      nowMs: now,
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      },
    });
    expect(r1.routeTripped).toBe(true);
    expect(r1.providerTripped).toBe(false);

    const routeDecision = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: false, nowMs: now },
    );
    expect(routeDecision.action).toBe("failover");
    expect(routeDecision.trippedScope).toBe("route");
    expect(routeDecision.skipSameProvider).toBe(false);

    // Second distinct route scores -> >=2 scoring routes upgrades provider to OPEN
    const r2 = engine.recordSignal({
      nowMs: now + 1_000,
      signal: {
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.1-codex-mini",
        turnId: "t2",
        stepKey: "c-mini",
        retryCount: 1,
        eligible: true,
      },
    });
    expect(r2.providerTripped).toBe(true);

    const providerDecision = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: false, nowMs: now + 1_000 },
    );
    expect(providerDecision.action).toBe("failover");
    expect(providerDecision.trippedScope).toBe("provider");
    expect(providerDecision.skipSameProvider).toBe(true);
  });

  it("enforces single-flight HALF_OPEN probe, exponential backoff 1x/2x/4x capped at maxCooldownMs, and clean recovery", () => {
    let now = 3_000_000;
    const engine = new ProviderFailoverEngine(
      {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 10,
        cooldownMs: 60_000,
        maxCooldownMs: 180_000,
        rules: [createTestRule()],
      },
      { now: () => now },
    );
    const routeKey = buildRouteCircuitKey("codex", "gpt-5.4");

    // Trip route -> OPEN with 1x cooldown (60_000ms)
    engine.recordSignal({
      nowMs: now,
      signal: {
        kind: "turn_start_timeout",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      },
    });
    let entry = engine.buildStatus({ nowMs: now }).circuits.find((c) => c.key === routeKey);
    expect(entry?.state).toBe("OPEN");
    expect(entry?.cooldownUntil).toBe(new Date(now + 60_000).toISOString());

    // Advance past 1x cooldown -> first request gets single-flight HALF_OPEN probe
    now += 60_000;
    const probe1 = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: true, agentId: "probe-agent-1", nowMs: now },
    );
    expect(probe1.action).toBe("probe");
    expect(probe1.probeId).toBeTruthy();

    // Concurrent second request must NOT get a second probe slot; it routes to fallback
    const concurrent = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: true, agentId: "other-agent", nowMs: now },
    );
    expect(concurrent.action).toBe("failover");

    // Probe 1 exceeds 60s single step -> fails recovery -> 2x backoff (120_000ms)
    now += PROBE_MAX_STEP_DURATION_MS + 1_000;
    const settle1 = engine.settleProbesForAgent("probe-agent-1", "completed", now);
    expect(settle1[0]?.recovered).toBe(false);
    expect(engine.hasActiveProbe(routeKey)).toBe(false);
    entry = engine.buildStatus({ nowMs: now }).circuits.find((c) => c.key === routeKey);
    expect(entry?.state).toBe("OPEN");
    expect(entry?.escalationCount).toBe(1);
    expect(entry?.cooldownUntil).toBe(new Date(now + 120_000).toISOString());

    // Advance past 2x cooldown -> Probe 2 sees a reconnect -> fails recovery -> 4x capped at 180_000ms
    now += 120_000;
    const probe2 = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: true, agentId: "probe-agent-2", nowMs: now },
    );
    expect(probe2.action).toBe("probe");
    engine.recordSignal({
      nowMs: now + 5_000,
      agentId: "probe-agent-2",
      signal: {
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "tp2",
        stepKey: "cp2",
        retryCount: 1,
        eligible: true,
      },
    });
    const settle2 = engine.settleProbesForAgent("probe-agent-2", "completed", now + 10_000);
    expect(settle2[0]?.recovered).toBe(false);
    entry = engine.buildStatus({ nowMs: now + 10_000 }).circuits.find((c) => c.key === routeKey);
    expect(entry?.cooldownUntil).toBe(new Date(now + 10_000 + 180_000).toISOString());

    // Advance past capped cooldown -> Probe 3 completes cleanly with <60s steps & 0 reconnects -> CLOSED
    now += 190_000;
    const probe3 = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: true, agentId: "probe-agent-3", nowMs: now },
    );
    expect(probe3.action).toBe("probe");
    engine.recordProbeStepActivity("probe-agent-3", now + 20_000);
    const settle3 = engine.settleProbesForAgent("probe-agent-3", "completed", now + 35_000);
    expect(settle3[0]?.recovered).toBe(true);
    entry = engine.buildStatus({ nowMs: now + 35_000 }).circuits.find((c) => c.key === routeKey);
    expect(entry?.state).toBe("CLOSED");
    expect(entry?.score).toBe(0);
    expect(engine.hasActiveProbe()).toBe(false);
  });

  it("releases probe slots cleanly on cancel, manual release, and hot config reload/reset", () => {
    let now = 4_000_000;
    const engine = new ProviderFailoverEngine(
      {
        enabled: true,
        tripThreshold: 2,
        cooldownMs: 120_000,
        maxCooldownMs: 600_000,
        rules: [createTestRule()],
      },
      { now: () => now },
    );
    const routeKey = buildRouteCircuitKey("codex", "gpt-5.4");
    const providerKey = buildProviderCircuitKey("codex");

    engine.recordSignal({
      nowMs: now,
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      },
    });
    expect(engine.buildStatus({ nowMs: now }).circuits.find((c) => c.key === routeKey)?.state).toBe(
      "OPEN",
    );

    // Hot config reload shrinks cooldownMs -> open cooldown rescales immediately
    engine.updateConfig(
      {
        enabled: true,
        tripThreshold: 2,
        cooldownMs: 60_000,
        maxCooldownMs: 60_000,
        rules: [createTestRule()],
      },
      now + 10_000,
    );
    const rescaled = engine
      .buildStatus({ nowMs: now + 10_000 })
      .circuits.find((c) => c.key === routeKey);
    expect(rescaled?.cooldownUntil).toBe(new Date(now + 60_000).toISOString());

    // Advance past rescaled cooldown -> acquire probe -> releaseProbe frees slot cleanly
    now += 60_000;
    const probe = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: true, nowMs: now },
    );
    expect(probe.action).toBe("probe");
    expect(engine.hasActiveProbe(routeKey)).toBe(true);
    engine.bindProbeAgent(probe.probeId!, "ephemeral-agent");
    expect(engine.releaseProbesForAgent("ephemeral-agent")).toBe(1);
    expect(engine.hasActiveProbe(routeKey)).toBe(false);

    // Scoped reset clears provider & route circuits
    const reset = engine.resetCircuit({ scope: "provider", provider: "codex" });
    expect(reset.resetKeys).toEqual(expect.arrayContaining([routeKey, providerKey]));
    expect(engine.buildStatus({ nowMs: now }).circuits.find((c) => c.key === routeKey)?.state).toBe(
      "CLOSED",
    );
  });

  it("validates cross-field cooldown bounds and manual override target existence", () => {
    expect(() =>
      validateProviderFailoverConfigBusinessRules({
        cooldownMs: 300_000,
        maxCooldownMs: 120_000,
      }),
    ).toThrow(FailoverConfigValidationError);

    expect(() =>
      validateProviderFailoverConfigBusinessRules({
        manualOverride: { enabled: true, scope: "main_control_dispatches" },
      }),
    ).toThrow(FailoverConfigValidationError);

    expect(() =>
      validateProviderFailoverConfigBusinessRules(
        {
          manualOverride: {
            enabled: true,
            scope: "all",
            target: { kind: "profile", profileId: "missing-profile" },
          },
        },
        { hasAgentProfile: () => false },
      ),
    ).toThrow(FailoverConfigValidationError);

    expect(() =>
      validateProviderFailoverConfigBusinessRules(
        {
          cooldownMs: 60_000,
          maxCooldownMs: 300_000,
          manualOverride: {
            enabled: true,
            scope: "main_control_dispatches",
            target: { kind: "profile", profileId: "claude-pro" },
          },
        },
        {
          hasAgentProfile: (id) => id === "claude-pro",
          getProfileProvider: () => "claude",
          isProviderAvailable: () => true,
        },
      ),
    ).not.toThrow();
  });

  it("resets child route scores on provider probe recovery and explicit provider key reset", () => {
    let now = 5_000_000;
    const engine = new ProviderFailoverEngine(
      {
        enabled: true,
        tripThreshold: 4,
        providerTripThreshold: 4,
        cooldownMs: 60_000,
        maxCooldownMs: 240_000,
        rules: [createTestRule()],
      },
      { now: () => now },
    );
    const routeA = buildRouteCircuitKey("codex", "gpt-5.4");
    const routeB = buildRouteCircuitKey("codex", "gpt-5-mini");
    const providerKey = buildProviderCircuitKey("codex");

    // Two distinct scored routes (2 + 2 = 4) trip provider:codex
    engine.recordSignal({
      nowMs: now,
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      },
    });
    engine.recordSignal({
      nowMs: now + 1_000,
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5-mini",
        turnId: "t2",
        eligible: true,
      },
    });
    expect(
      engine.buildStatus({ nowMs: now + 1_000 }).circuits.find((c) => c.key === providerKey)?.state,
    ).toBe("OPEN");

    // Cooldown expires -> HALF_OPEN provider probe succeeds -> child routes MUST also be cleared
    now += 61_000;
    const probe = engine.evaluateAutoRouting(
      { provider: "codex", model: "gpt-5.4" },
      { allowProbe: true, agentId: "probe-provider", nowMs: now },
    );
    expect(probe.action).toBe("probe");
    engine.bindProbeTurn(probe.probeId!, {
      agentId: "probe-provider",
      turnId: "probe-turn-1",
      provider: "codex",
    });

    // Wrong provider or wrong turnId MUST NOT settle the probe
    expect(
      engine.settleProbesForAgent("probe-provider", "completed", now + 5_000, {
        provider: "claude",
        turnId: "probe-turn-1",
      }),
    ).toHaveLength(0);
    expect(
      engine.settleProbesForAgent("probe-provider", "completed", now + 5_000, {
        provider: "codex",
        turnId: "other-turn",
      }),
    ).toHaveLength(0);
    expect(engine.hasActiveProbe(providerKey)).toBe(true);

    // Exact match recovers provider AND clears child routes so a single new failure cannot re-trip immediately
    const settled = engine.settleProbesForAgent("probe-provider", "completed", now + 10_000, {
      provider: "codex",
      turnId: "probe-turn-1",
    });
    expect(settled[0]?.recovered).toBe(true);
    const statusAfterRecovery = engine.buildStatus({ nowMs: now + 10_000 });
    expect(statusAfterRecovery.circuits.find((c) => c.key === providerKey)?.state).toBe("CLOSED");
    expect(statusAfterRecovery.circuits.find((c) => c.key === routeA)?.score).toBe(0);
    expect(statusAfterRecovery.circuits.find((c) => c.key === routeB)?.score).toBe(0);

    // Re-trip provider and verify explicit reset by provider key also clears child routes
    engine.recordSignal({
      nowMs: now + 11_000,
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t3",
        eligible: true,
      },
    });
    engine.recordSignal({
      nowMs: now + 12_000,
      signal: {
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5-mini",
        turnId: "t4",
        eligible: true,
      },
    });
    const reset = engine.resetCircuit({ scope: "provider", key: providerKey }, now + 13_000);
    expect(reset.resetKeys).toEqual(expect.arrayContaining([providerKey, routeA, routeB]));
    const statusAfterReset = engine.buildStatus({ nowMs: now + 13_000 });
    expect(statusAfterReset.circuits.find((c) => c.key === routeA)?.score).toBe(0);
    expect(statusAfterReset.circuits.find((c) => c.key === routeB)?.score).toBe(0);
  });

  it("retains full active-window events above 50, supports window shrink-then-widen, evicts reconnect counts, and detects threshold config changes", () => {
    let now = 10_000_000;
    const engine = new ProviderFailoverEngine(
      {
        enabled: true,
        windowMs: 600_000,
        tripThreshold: 80,
        providerTripThreshold: 120,
        cooldownMs: 60_000,
        maxCooldownMs: 240_000,
        rules: [createTestRule()],
      },
      { now: () => now },
    );
    const routeKey = buildRouteCircuitKey("codex", "gpt-5.4");

    // Record 40 distinct turns x 2 points = 80 points (60+ events if 1-pt reconnects used: use 80 turns of 1 pt reconnects)
    for (let i = 0; i < 80; i++) {
      engine.recordSignal({
        nowMs: now + i * 1_000,
        signal: {
          kind: "stream_reconnect",
          provider: "codex",
          model: "gpt-5.4",
          turnId: `t-${i}`,
          stepId: `s-${i}`,
          attempt: 1,
          eligible: true,
        },
      });
    }
    const atEnd = now + 80_000;
    const circuit = engine.buildStatus({ nowMs: atEnd }).circuits.find((c) => c.key === routeKey);
    expect(circuit?.score).toBe(80);
    expect(circuit?.eventCount).toBe(80);
    expect(circuit?.reconnectCount).toBe(80);
    expect(circuit?.state).toBe("OPEN");
    // Display recentEvents stays capped at 50 even though scoring retained all 80
    expect(circuit?.recentEvents).toHaveLength(50);

    // Reset state to CLOSED on a fresh engine to verify shrink-then-widen window and sliding eviction
    const windowEngine = new ProviderFailoverEngine(
      {
        enabled: true,
        windowMs: 300_000,
        tripThreshold: 10,
        providerTripThreshold: 20,
        rules: [createTestRule()],
      },
      { now: () => now },
    );
    // 2 reconnects at t=0, 2 reconnects at t=200s
    for (const [idx, offset] of [0, 1_000, 200_000, 201_000].entries()) {
      windowEngine.recordSignal({
        nowMs: now + offset,
        signal: {
          kind: "stream_reconnect",
          provider: "codex",
          model: "gpt-5.4",
          turnId: `w-${idx}`,
          stepId: `s-${idx}`,
          attempt: 1,
          eligible: true,
        },
      });
    }
    // Shrink window to 60s at t=210s -> only 2 recent events remain in active window
    const shrinkRes = windowEngine.updateConfig(
      { enabled: true, windowMs: 60_000, tripThreshold: 10, rules: [createTestRule()] },
      now + 210_000,
    );
    expect(shrinkRes.statusChanged).toBe(true);
    let winEntry = windowEngine
      .buildStatus({ nowMs: now + 210_000 })
      .circuits.find((c) => c.key === routeKey);
    expect(winEntry?.score).toBe(2);
    expect(winEntry?.reconnectCount).toBe(2);
    expect(winEntry?.eventCount).toBe(2);

    // Widen window back to 600s -> earlier events within 24h retention are restored!
    const widenRes = windowEngine.updateConfig(
      { enabled: true, windowMs: 600_000, tripThreshold: 10, rules: [createTestRule()] },
      now + 211_000,
    );
    expect(widenRes.statusChanged).toBe(true);
    winEntry = windowEngine
      .buildStatus({ nowMs: now + 211_000 })
      .circuits.find((c) => c.key === routeKey);
    expect(winEntry?.score).toBe(4);
    expect(winEntry?.reconnectCount).toBe(4);
    expect(winEntry?.eventCount).toBe(4);

    // Advance past 600s for the first 2 events -> sliding eviction decrements BOTH eventCount and reconnectCount
    winEntry = windowEngine
      .buildStatus({ nowMs: now + 650_000 })
      .circuits.find((c) => c.key === routeKey);
    expect(winEntry?.score).toBe(2);
    expect(winEntry?.reconnectCount).toBe(2);
    expect(winEntry?.eventCount).toBe(2);

    // Threshold-only update while CLOSED still reports statusChanged: true so subscribers receive updated config
    const thresholdChange = windowEngine.updateConfig(
      { enabled: true, windowMs: 600_000, tripThreshold: 15, rules: [createTestRule()] },
      now + 651_000,
    );
    expect(thresholdChange.statusChanged).toBe(true);
  });
});

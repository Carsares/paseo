import {
  DEFAULT_PROVIDER_FAILOVER_CONFIG,
  PROVIDER_FAILOVER_LIMITS,
  resolveProviderFailoverConfig,
  type ProviderFailoverCircuitEntry,
  type ProviderFailoverCircuitState,
  type ProviderFailoverConfig,
  type ProviderFailoverManualOverrideConfig,
  type ProviderFailoverManualOverrideStatus,
  type ProviderFailoverRecentEvent,
  type ProviderFailoverResetScope,
  type ProviderFailoverRule,
  type ProviderFailoverStatus,
  type ProviderFailoverTarget,
  type ResolvedProviderFailoverConfig,
} from "@getpaseo/protocol/provider-failover";
import type { AgentProvider, ProviderHealthSignal } from "../agent-sdk-types.js";

export const PROBE_MAX_STEP_DURATION_MS = 60_000;
const TURN_SCORE_CAP = 3;
const MAX_RECENT_EVENTS = 50;
const MAX_RETENTION_WINDOW_MS = PROVIDER_FAILOVER_LIMITS.windowMs.max;

export class FailoverConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FailoverConfigValidationError";
  }
}

export interface FailoverTargetValidationContext {
  hasAgentProfile?: (profileId: string) => boolean;
  isProviderAvailable?: (provider: AgentProvider) => boolean;
  getProfileProvider?: (profileId: string) => AgentProvider | undefined;
}

export function validateProviderFailoverConfigBusinessRules(
  config: ProviderFailoverConfig | undefined,
  context?: FailoverTargetValidationContext,
): void {
  if (!config) return;
  const resolved = resolveProviderFailoverConfig(config);
  if (resolved.maxCooldownMs < resolved.cooldownMs) {
    throw new FailoverConfigValidationError(
      `Failover maxCooldownMs (${resolved.maxCooldownMs}) must be greater than or equal to cooldownMs (${resolved.cooldownMs}).`,
    );
  }
  if (
    resolved.windowMs < PROVIDER_FAILOVER_LIMITS.windowMs.min ||
    resolved.windowMs > PROVIDER_FAILOVER_LIMITS.windowMs.max
  ) {
    throw new FailoverConfigValidationError("Failover windowMs is outside the allowed range.");
  }
  const override = config.manualOverride;
  if (override?.enabled) {
    if (!override.target) {
      throw new FailoverConfigValidationError(
        "Manual override requires a valid target when enabled.",
      );
    }
    validateTargetResolvable(override.target, context, "Manual override target");
  }
}

function validateTargetResolvable(
  target: ProviderFailoverTarget,
  context: FailoverTargetValidationContext | undefined,
  label: string,
): void {
  if (target.kind === "profile") {
    if (context?.hasAgentProfile && !context.hasAgentProfile(target.profileId)) {
      throw new FailoverConfigValidationError(
        `${label} profile "${target.profileId}" does not exist.`,
      );
    }
    const profileProvider = context?.getProfileProvider?.(target.profileId);
    if (
      profileProvider &&
      context?.isProviderAvailable &&
      !context.isProviderAvailable(profileProvider)
    ) {
      throw new FailoverConfigValidationError(
        `${label} profile "${target.profileId}" uses unavailable provider "${profileProvider}".`,
      );
    }
    return;
  }
  if (context?.isProviderAvailable && !context.isProviderAvailable(target.provider)) {
    throw new FailoverConfigValidationError(
      `${label} provider "${target.provider}" is unavailable.`,
    );
  }
}

export function buildRouteCircuitKey(
  provider: AgentProvider,
  model?: string | null,
  serviceTier?: string | null,
): string {
  return `route:${provider}:${model?.trim() || "*"}:${serviceTier?.trim() || "*"}`;
}

export function buildProviderCircuitKey(provider: AgentProvider): string {
  return `provider:${provider}`;
}

export interface FailoverSourceDescriptor {
  provider: AgentProvider;
  model?: string | null;
  serviceTier?: string | null;
}

export function matchesFailoverRuleSource(
  rule: Pick<ProviderFailoverRule, "source">,
  source: FailoverSourceDescriptor,
): boolean {
  if (rule.source.provider !== source.provider) return false;
  if (rule.source.model !== undefined && rule.source.model !== (source.model ?? undefined)) {
    return false;
  }
  if (
    rule.source.serviceTier !== undefined &&
    rule.source.serviceTier !== (source.serviceTier ?? undefined)
  ) {
    return false;
  }
  return true;
}

interface WindowEventRecord {
  occurredAtMs: number;
  weight: number;
  kind: string;
  turnKey: string;
  stepKey?: string;
  agentId?: string;
  retryCount?: number;
  durationMs?: number;
}

interface ActiveProbe {
  probeId: string;
  circuitKey: string;
  provider: AgentProvider;
  agentId?: string;
  turnId?: string;
  startedAtMs: number;
  stepStartedAtMs: number;
  maxStepDurationMs: number;
  hadReconnect: boolean;
}

export interface ProbeMatchContext {
  turnId?: string;
  provider?: AgentProvider;
}

interface CircuitRecord {
  key: string;
  scope: "route" | "provider";
  provider: AgentProvider;
  model: string | null;
  serviceTier: string | null;
  ruleId: string | null;
  state: Exclude<ProviderFailoverCircuitState, "MANUAL_OVERRIDE">;
  openedAtMs: number | null;
  cooldownUntilMs: number | null;
  escalationCount: number;
  activeTarget: ProviderFailoverTarget | null;
  /** Full events retained up to MAX_RETENTION_WINDOW_MS (24h); display slices to MAX_RECENT_EVENTS. */
  events: WindowEventRecord[];
  /** Timestamps of eligible stream_reconnect signals retained up to MAX_RETENTION_WINDOW_MS. */
  reconnectTimestamps: number[];
  lastEventAtMs: number | null;
  activeProbe: ActiveProbe | null;
}

export interface EngineSignalInput {
  signal: ProviderHealthSignal;
  agentId?: string;
  nowMs?: number;
}

export interface EngineSignalResult {
  scored: boolean;
  addedWeight: number;
  routeKey: string;
  providerKey: string;
  routeTripped: boolean;
  providerTripped: boolean;
  statusChanged: boolean;
}

export interface EngineRouteEvaluation {
  action: "allow" | "probe" | "failover";
  routeKey: string;
  providerKey: string;
  matchedRule: ProviderFailoverRule | null;
  trippedScope: "route" | "provider" | null;
  skipSameProvider: boolean;
  probeId?: string;
  probeCircuitKey?: string;
}

export interface EngineResetOptions {
  scope?: ProviderFailoverResetScope;
  key?: string;
  provider?: AgentProvider;
  ruleId?: string;
}

export interface ProbeSettlementResult {
  settled: boolean;
  circuitKey?: string;
  recovered?: boolean;
  statusChanged: boolean;
}

export class ProviderFailoverEngine {
  private config: ResolvedProviderFailoverConfig;
  private readonly now: () => number;
  private readonly routes = new Map<string, CircuitRecord>();
  private readonly providers = new Map<string, CircuitRecord>();
  private readonly probes = new Map<string, ActiveProbe>();
  private probeSeq = 0;
  private manualOverrideUpdatedAtMs: number | null = null;

  constructor(config?: ProviderFailoverConfig, options?: { now?: () => number }) {
    this.config = resolveProviderFailoverConfig(config);
    this.now = options?.now ?? (() => Date.now());
  }

  getConfig(): ResolvedProviderFailoverConfig {
    return this.config;
  }

  updateConfig(
    nextConfig: ProviderFailoverConfig | undefined,
    nowMs = this.now(),
  ): { statusChanged: boolean } {
    const previousOverride = this.config.manualOverride;
    const next = resolveProviderFailoverConfig(nextConfig);
    const overrideChanged =
      previousOverride.enabled !== next.manualOverride.enabled ||
      previousOverride.scope !== next.manualOverride.scope ||
      JSON.stringify(previousOverride.target ?? null) !==
        JSON.stringify(next.manualOverride.target ?? null);
    if (overrideChanged) {
      this.manualOverrideUpdatedAtMs = nowMs;
    }

    const previousSnapshot = this.fingerprintState(nowMs);
    this.config = next;

    // Re-prune sliding windows, re-evaluate thresholds, and adjust open cooldowns immediately.
    for (const route of this.routes.values()) {
      this.pruneCircuit(route, nowMs);
      this.syncRouteRule(route);
      this.reconcileCircuitAfterConfigUpdate(route, next.tripThreshold, nowMs);
    }

    for (const provider of this.providers.values()) {
      this.reconcileProviderCircuitAfterConfigUpdate(provider, nowMs);
    }

    const nextSnapshot = this.fingerprintState(nowMs);
    return { statusChanged: overrideChanged || previousSnapshot !== nextSnapshot };
  }

  findMatchingRule(source: FailoverSourceDescriptor): ProviderFailoverRule | null {
    for (const rule of this.config.rules) {
      if (!rule.enabled) continue;
      if (matchesFailoverRuleSource(rule, source)) return rule;
    }
    return null;
  }

  recordSignal(input: EngineSignalInput): EngineSignalResult {
    const nowMs = input.nowMs ?? this.now();
    const { signal, agentId } = input;
    const rKey = buildRouteCircuitKey(signal.provider, signal.model, signal.serviceTier);
    const pKey = buildProviderCircuitKey(signal.provider);

    if (!signal.eligible) {
      return {
        scored: false,
        addedWeight: 0,
        routeKey: rKey,
        providerKey: pKey,
        routeTripped: false,
        providerTripped: false,
        statusChanged: false,
      };
    }

    const route = this.getOrCreateRoute(signal.provider, signal.model, signal.serviceTier);
    const providerCircuit = this.getOrCreateProvider(signal.provider);
    this.pruneCircuit(route, nowMs);
    this.advanceCooldown(route, nowMs);
    this.advanceCooldown(providerCircuit, nowMs);

    // Mark any active probe on this agent/route/provider if a stream_reconnect occurred.
    if (signal.kind === "stream_reconnect") {
      this.markProbeReconnect(route, providerCircuit, agentId, signal);
    }

    const turnKey = signal.turnId ?? agentId ?? `anon:${nowMs}`;
    const activeWindow = this.getActiveWindowEvents(route, nowMs);
    const rawDelta = this.computeSignalDelta(activeWindow, signal, turnKey);
    const currentTurnScore = activeWindow.reduce(
      (sum, event) => (event.turnKey === turnKey ? sum + event.weight : sum),
      0,
    );
    const addedWeight = Math.min(rawDelta, Math.max(0, TURN_SCORE_CAP - currentTurnScore));

    route.lastEventAtMs = nowMs;
    providerCircuit.lastEventAtMs = nowMs;
    if (signal.kind === "stream_reconnect") {
      route.reconnectTimestamps.push(nowMs);
    }

    if (addedWeight > 0) {
      route.events.push({
        occurredAtMs: nowMs,
        weight: addedWeight,
        kind: signal.kind,
        turnKey,
        stepKey: signal.stepKey,
        agentId,
        retryCount: signal.retryCount,
        durationMs: signal.retryDurationMs,
      });
    }

    let routeTripped = false;
    let providerTripped = false;

    const routeScore = this.computeRouteScore(route, nowMs);
    if (route.state === "CLOSED" && routeScore >= this.config.tripThreshold) {
      this.openCircuit(route, nowMs, false);
      routeTripped = true;
    }

    const { totalScore: providerScore, scoringRouteCount } = this.computeProviderAggregate(
      signal.provider,
      nowMs,
    );
    if (
      providerCircuit.state === "CLOSED" &&
      (scoringRouteCount >= 2 || providerScore >= this.config.providerTripThreshold)
    ) {
      this.openCircuit(providerCircuit, nowMs, false);
      providerTripped = true;
    }

    return {
      scored: addedWeight > 0,
      addedWeight,
      routeKey: rKey,
      providerKey: pKey,
      routeTripped,
      providerTripped,
      statusChanged: addedWeight > 0 || routeTripped || providerTripped,
    };
  }

  evaluateAutoRouting(
    source: FailoverSourceDescriptor,
    options?: { allowProbe?: boolean; agentId?: string; nowMs?: number },
  ): EngineRouteEvaluation {
    const nowMs = options?.nowMs ?? this.now();
    const rKey = buildRouteCircuitKey(source.provider, source.model, source.serviceTier);
    const pKey = buildProviderCircuitKey(source.provider);
    const matchedRule = this.findMatchingRule(source);

    if (!this.config.enabled) {
      return {
        action: "allow",
        routeKey: rKey,
        providerKey: pKey,
        matchedRule,
        trippedScope: null,
        skipSameProvider: false,
      };
    }

    const providerCircuit = this.providers.get(pKey);
    const routeCircuit = this.routes.get(rKey);
    if (providerCircuit) this.advanceCooldown(providerCircuit, nowMs);
    if (routeCircuit) {
      this.pruneCircuit(routeCircuit, nowMs);
      this.advanceCooldown(routeCircuit, nowMs);
    }

    const allowProbe = options?.allowProbe !== false;

    // Provider-level OPEN or HALF_OPEN takes precedence over route-level state.
    if (providerCircuit && providerCircuit.state !== "CLOSED") {
      if (providerCircuit.state === "HALF_OPEN") {
        if (allowProbe && !providerCircuit.activeProbe) {
          const probe = this.claimProbe(providerCircuit, options?.agentId, nowMs);
          return {
            action: "probe",
            routeKey: rKey,
            providerKey: pKey,
            matchedRule,
            trippedScope: "provider",
            skipSameProvider: false,
            probeId: probe.probeId,
            probeCircuitKey: providerCircuit.key,
          };
        }
        return {
          action: "failover",
          routeKey: rKey,
          providerKey: pKey,
          matchedRule,
          trippedScope: "provider",
          skipSameProvider: true,
        };
      }
      return {
        action: "failover",
        routeKey: rKey,
        providerKey: pKey,
        matchedRule,
        trippedScope: "provider",
        skipSameProvider: true,
      };
    }

    if (routeCircuit && routeCircuit.state !== "CLOSED") {
      if (routeCircuit.state === "HALF_OPEN") {
        if (allowProbe && !routeCircuit.activeProbe) {
          const probe = this.claimProbe(routeCircuit, options?.agentId, nowMs);
          return {
            action: "probe",
            routeKey: rKey,
            providerKey: pKey,
            matchedRule,
            trippedScope: "route",
            skipSameProvider: false,
            probeId: probe.probeId,
            probeCircuitKey: routeCircuit.key,
          };
        }
        return {
          action: "failover",
          routeKey: rKey,
          providerKey: pKey,
          matchedRule,
          trippedScope: "route",
          skipSameProvider: false,
        };
      }
      return {
        action: "failover",
        routeKey: rKey,
        providerKey: pKey,
        matchedRule,
        trippedScope: "route",
        skipSameProvider: false,
      };
    }

    return {
      action: "allow",
      routeKey: rKey,
      providerKey: pKey,
      matchedRule,
      trippedScope: null,
      skipSameProvider: false,
    };
  }

  isTargetHealthy(
    target: ProviderFailoverTarget,
    resolvedProvider: AgentProvider,
    nowMs = this.now(),
  ): boolean {
    const pKey = buildProviderCircuitKey(resolvedProvider);
    const providerCircuit = this.providers.get(pKey);
    if (providerCircuit) {
      this.advanceCooldown(providerCircuit, nowMs);
      if (providerCircuit.state === "OPEN") return false;
    }
    if (target.kind === "model") {
      const serviceTier =
        typeof target.options?.service_tier === "string" ? target.options.service_tier : null;
      const rKey = buildRouteCircuitKey(resolvedProvider, target.model ?? null, serviceTier);
      const routeCircuit = this.routes.get(rKey);
      if (routeCircuit) {
        this.pruneCircuit(routeCircuit, nowMs);
        this.advanceCooldown(routeCircuit, nowMs);
        if (routeCircuit.state === "OPEN") return false;
      }
    }
    return true;
  }

  bindProbeAgent(probeId: string, agentId: string): void {
    const probe = this.probes.get(probeId);
    if (probe) {
      probe.agentId = agentId;
    }
  }

  bindProbeTurn(
    probeId: string,
    params: { agentId: string; turnId?: string; provider?: AgentProvider },
  ): boolean {
    const probe = this.probes.get(probeId);
    if (!probe) return false;
    if (params.provider && params.provider !== probe.provider) {
      return false;
    }
    probe.agentId = params.agentId;
    if (params.turnId) {
      probe.turnId = params.turnId;
    }
    return true;
  }

  private probeMatchesContext(
    probe: ActiveProbe,
    agentId: string,
    match?: ProbeMatchContext,
  ): boolean {
    if (probe.agentId !== agentId) return false;
    if (match?.provider && probe.provider !== match.provider) return false;
    if (probe.turnId && match !== undefined && match.turnId !== probe.turnId) return false;
    return true;
  }

  recordProbeStepActivity(agentId: string, nowMs = this.now(), match?: ProbeMatchContext): void {
    for (const probe of this.probes.values()) {
      if (!this.probeMatchesContext(probe, agentId, match)) continue;
      const elapsed = Math.max(0, nowMs - probe.stepStartedAtMs);
      if (elapsed > probe.maxStepDurationMs) {
        probe.maxStepDurationMs = elapsed;
      }
      probe.stepStartedAtMs = nowMs;
    }
  }

  settleProbe(
    probeId: string,
    outcome: "completed" | "failed" | "canceled",
    nowMs = this.now(),
  ): ProbeSettlementResult {
    const probe = this.probes.get(probeId);
    if (!probe) {
      return { settled: false, statusChanged: false };
    }
    this.probes.delete(probeId);
    const circuit = this.findCircuitByKey(probe.circuitKey);
    if (!circuit) {
      return { settled: true, circuitKey: probe.circuitKey, statusChanged: false };
    }
    if (circuit.activeProbe?.probeId === probeId) {
      circuit.activeProbe = null;
    }

    const finalStepDuration = Math.max(0, nowMs - probe.stepStartedAtMs);
    const maxStepDurationMs = Math.max(probe.maxStepDurationMs, finalStepDuration);

    if (outcome === "canceled") {
      return { settled: true, circuitKey: circuit.key, recovered: false, statusChanged: false };
    }

    const recovered =
      outcome === "completed" &&
      !probe.hadReconnect &&
      maxStepDurationMs < PROBE_MAX_STEP_DURATION_MS;

    if (recovered) {
      this.closeCircuit(circuit);
      if (circuit.scope === "provider") {
        this.closeChildRoutesForProvider(circuit.provider);
      }
      return { settled: true, circuitKey: circuit.key, recovered: true, statusChanged: true };
    }

    // Probe failed, saw reconnects, or exceeded 60s single step -> exponential backoff 1x/2x/4x...
    this.openCircuit(circuit, nowMs, true);
    return { settled: true, circuitKey: circuit.key, recovered: false, statusChanged: true };
  }

  private closeChildRoutesForProvider(provider: AgentProvider): void {
    for (const route of this.routes.values()) {
      if (route.provider !== provider) continue;
      this.closeCircuit(route);
    }
  }

  settleProbesForAgent(
    agentId: string,
    outcome: "completed" | "failed" | "canceled",
    nowMs = this.now(),
    match?: ProbeMatchContext,
  ): ProbeSettlementResult[] {
    const matching = [...this.probes.values()].filter((probe) =>
      this.probeMatchesContext(probe, agentId, match),
    );
    return matching.map((probe) => this.settleProbe(probe.probeId, outcome, nowMs));
  }

  releaseProbe(probeId: string): boolean {
    const probe = this.probes.get(probeId);
    if (!probe) return false;
    this.probes.delete(probeId);
    const circuit = this.findCircuitByKey(probe.circuitKey);
    if (circuit?.activeProbe?.probeId === probeId) {
      circuit.activeProbe = null;
    }
    return true;
  }

  releaseProbesForAgent(agentId: string): number {
    let released = 0;
    const probeIds: string[] = [];
    for (const probe of this.probes.values()) {
      if (probe.agentId === agentId) probeIds.push(probe.probeId);
    }
    for (const probeId of probeIds) {
      if (this.releaseProbe(probeId)) released += 1;
    }
    return released;
  }

  hasActiveProbe(circuitKey?: string): boolean {
    if (!circuitKey) return this.probes.size > 0;
    const circuit = this.findCircuitByKey(circuitKey);
    return circuit?.activeProbe !== null && circuit?.activeProbe !== undefined;
  }

  recordActiveTarget(circuitKey: string, target: ProviderFailoverTarget): void {
    const circuit = this.findCircuitByKey(circuitKey);
    if (circuit) {
      circuit.activeTarget = target;
    }
  }

  private collectResetTargets(options: EngineResetOptions): Map<string, CircuitRecord> {
    const scope = options.scope ?? "all";
    const targetsByKey = new Map<string, CircuitRecord>();
    const addIfMatches = (circuit: CircuitRecord) => {
      if (options.key && circuit.key !== options.key) return;
      if (options.provider && circuit.provider !== options.provider) return;
      if (options.ruleId && circuit.ruleId !== options.ruleId) return;
      targetsByKey.set(circuit.key, circuit);
    };

    if (scope === "all" || scope === "route" || (scope === "provider" && !options.key)) {
      for (const route of this.routes.values()) addIfMatches(route);
    }
    if (scope === "all" || scope === "provider") {
      for (const provider of this.providers.values()) addIfMatches(provider);
    }

    // Resetting any provider circuit (even by explicit provider:<id> key) also clears its child
    // routes so residual route scores cannot immediately re-trip the provider.
    const providerTargets = Array.from(targetsByKey.values()).filter(
      (circuit) => circuit.scope === "provider",
    );
    for (const circuit of providerTargets) {
      for (const route of this.routes.values()) {
        if (route.provider === circuit.provider) {
          targetsByKey.set(route.key, route);
        }
      }
    }
    return targetsByKey;
  }

  private circuitHasTrackedState(circuit: CircuitRecord): boolean {
    return (
      circuit.state !== "CLOSED" ||
      circuit.events.length > 0 ||
      circuit.reconnectTimestamps.length > 0 ||
      circuit.escalationCount > 0 ||
      circuit.activeProbe !== null
    );
  }

  resetCircuit(
    options: EngineResetOptions = {},
    nowMs = this.now(),
  ): {
    resetKeys: string[];
    statusChanged: boolean;
  } {
    const targetsByKey = this.collectResetTargets(options);
    const resetKeys: string[] = [];
    let statusChanged = false;
    for (const circuit of targetsByKey.values()) {
      const hadState = this.circuitHasTrackedState(circuit);
      this.closeCircuit(circuit);
      resetKeys.push(circuit.key);
      if (hadState) statusChanged = true;
    }

    // Re-prune remaining entries so timestamps are consistent.
    for (const route of this.routes.values()) this.pruneCircuit(route, nowMs);
    return { resetKeys, statusChanged };
  }

  getManualOverrideStatus(
    isTargetValid: (target: ProviderFailoverTarget) => boolean = () => true,
  ): ProviderFailoverManualOverrideStatus {
    const override: ProviderFailoverManualOverrideConfig = this.config.manualOverride;
    const target = override.target ?? null;
    const active = Boolean(override.enabled && target && isTargetValid(target));
    return {
      enabled: override.enabled,
      active,
      scope: override.scope ?? DEFAULT_PROVIDER_FAILOVER_CONFIG.manualOverride.scope,
      target,
      updatedAt:
        this.manualOverrideUpdatedAtMs !== null
          ? new Date(this.manualOverrideUpdatedAtMs).toISOString()
          : null,
    };
  }

  buildStatus(params?: {
    nowMs?: number;
    isTargetValid?: (target: ProviderFailoverTarget) => boolean;
    affectedAgents?: ProviderFailoverStatus["affectedAgents"];
  }): ProviderFailoverStatus {
    const nowMs = params?.nowMs ?? this.now();
    const manualOverride = this.getManualOverrideStatus(params?.isTargetValid);
    const circuits: ProviderFailoverCircuitEntry[] = [];

    for (const route of this.routes.values()) {
      this.pruneCircuit(route, nowMs);
      this.advanceCooldown(route, nowMs);
      circuits.push(this.toCircuitEntry(route, nowMs, manualOverride));
    }

    for (const provider of this.providers.values()) {
      this.advanceCooldown(provider, nowMs);
      circuits.push(this.toCircuitEntry(provider, nowMs, manualOverride));
    }

    circuits.sort((a, b) => a.key.localeCompare(b.key));

    return {
      enabled: this.config.enabled,
      windowMs: this.config.windowMs,
      manualOverride,
      circuits,
      ...(params?.affectedAgents ? { affectedAgents: params.affectedAgents } : {}),
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  private toCircuitEntry(
    circuit: CircuitRecord,
    nowMs: number,
    manualOverride: ProviderFailoverManualOverrideStatus,
  ): ProviderFailoverCircuitEntry {
    const isProvider = circuit.scope === "provider";
    const providerAgg = isProvider ? this.computeProviderAggregate(circuit.provider, nowMs) : null;
    const activeRouteEvents = isProvider ? [] : this.getActiveWindowEvents(circuit, nowMs);
    const score = providerAgg ? providerAgg.totalScore : this.sumEventWeights(activeRouteEvents);
    const threshold = isProvider ? this.config.providerTripThreshold : this.config.tripThreshold;
    const eventCount = providerAgg ? providerAgg.eventCount : activeRouteEvents.length;
    const reconnectCount = providerAgg
      ? providerAgg.reconnectCount
      : this.countActiveReconnects(circuit, nowMs);
    const recentEvents: ProviderFailoverRecentEvent[] = isProvider
      ? this.collectProviderRecentEvents(circuit.provider, nowMs)
      : activeRouteEvents.slice(-MAX_RECENT_EVENTS).map((event) => this.toRecentEvent(event));

    const effectiveState: ProviderFailoverCircuitState = manualOverride.active
      ? "MANUAL_OVERRIDE"
      : circuit.state;

    return {
      key: circuit.key,
      scope: circuit.scope,
      provider: circuit.provider,
      ...(circuit.model !== null ? { model: circuit.model } : {}),
      ...(circuit.serviceTier !== null ? { serviceTier: circuit.serviceTier } : {}),
      ...(circuit.ruleId !== null ? { ruleId: circuit.ruleId } : {}),
      state: effectiveState,
      score,
      threshold,
      eventCount,
      reconnectCount,
      lastEventAt:
        circuit.lastEventAtMs !== null ? new Date(circuit.lastEventAtMs).toISOString() : null,
      openedAt: circuit.openedAtMs !== null ? new Date(circuit.openedAtMs).toISOString() : null,
      cooldownUntil:
        circuit.cooldownUntilMs !== null ? new Date(circuit.cooldownUntilMs).toISOString() : null,
      escalationCount: circuit.escalationCount,
      activeTarget: manualOverride.active ? manualOverride.target : circuit.activeTarget,
      ...(recentEvents.length > 0 ? { recentEvents } : {}),
    };
  }

  private toRecentEvent(event: WindowEventRecord): ProviderFailoverRecentEvent {
    return {
      occurredAt: new Date(event.occurredAtMs).toISOString(),
      weight: event.weight,
      kind: event.kind,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      ...(event.retryCount !== undefined ? { retryCount: event.retryCount } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    };
  }

  private collectProviderRecentEvents(
    provider: AgentProvider,
    nowMs: number,
  ): ProviderFailoverRecentEvent[] {
    const events: WindowEventRecord[] = [];
    for (const route of this.routes.values()) {
      if (route.provider !== provider) continue;
      this.pruneCircuit(route, nowMs);
      events.push(...this.getActiveWindowEvents(route, nowMs));
    }
    events.sort((a, b) => a.occurredAtMs - b.occurredAtMs);
    return events.slice(-MAX_RECENT_EVENTS).map((event) => this.toRecentEvent(event));
  }

  private computeSignalDelta(
    activeWindow: readonly WindowEventRecord[],
    signal: ProviderHealthSignal,
    turnKey: string,
  ): number {
    if (signal.kind === "stream_reconnect") {
      const targetStepKey = signal.stepKey ?? "default";
      const existing = activeWindow.reduce(
        (sum, event) =>
          event.kind === "stream_reconnect" &&
          event.turnKey === turnKey &&
          (event.stepKey ?? "default") === targetStepKey
            ? sum + event.weight
            : sum,
        0,
      );
      const isHeavy =
        (signal.retryCount ?? 1) >= this.config.heavyRetryCount ||
        (signal.retryDurationMs ?? 0) >= this.config.heavyRetryDurationMs;
      const targetStepScore = isHeavy ? 2 : 1;
      if (targetStepScore <= existing) return 0;
      return targetStepScore - existing;
    }
    if (signal.kind === "turn_start_timeout" || signal.kind === "upstream_turn_failed") {
      return 2;
    }
    return 0;
  }

  private getOrCreateRoute(
    provider: AgentProvider,
    model?: string | null,
    serviceTier?: string | null,
  ): CircuitRecord {
    const key = buildRouteCircuitKey(provider, model, serviceTier);
    const existing = this.routes.get(key);
    if (existing) {
      this.syncRouteRule(existing);
      return existing;
    }
    const matched = this.findMatchingRule({ provider, model, serviceTier });
    const created: CircuitRecord = {
      key,
      scope: "route",
      provider,
      model: model?.trim() || null,
      serviceTier: serviceTier?.trim() || null,
      ruleId: matched?.id ?? null,
      state: "CLOSED",
      openedAtMs: null,
      cooldownUntilMs: null,
      escalationCount: 0,
      activeTarget: null,
      events: [],
      reconnectTimestamps: [],
      lastEventAtMs: null,
      activeProbe: null,
    };
    this.routes.set(key, created);
    return created;
  }

  private getOrCreateProvider(provider: AgentProvider): CircuitRecord {
    const key = buildProviderCircuitKey(provider);
    const existing = this.providers.get(key);
    if (existing) return existing;
    const created: CircuitRecord = {
      key,
      scope: "provider",
      provider,
      model: null,
      serviceTier: null,
      ruleId: null,
      state: "CLOSED",
      openedAtMs: null,
      cooldownUntilMs: null,
      escalationCount: 0,
      activeTarget: null,
      events: [],
      reconnectTimestamps: [],
      lastEventAtMs: null,
      activeProbe: null,
    };
    this.providers.set(key, created);
    return created;
  }

  private syncRouteRule(route: CircuitRecord): void {
    const matched = this.findMatchingRule({
      provider: route.provider,
      model: route.model,
      serviceTier: route.serviceTier,
    });
    route.ruleId = matched?.id ?? null;
  }

  private pruneCircuit(circuit: CircuitRecord, nowMs: number): void {
    const retentionCutoff = nowMs - MAX_RETENTION_WINDOW_MS;
    if (circuit.events.length > 0 && circuit.events[0]!.occurredAtMs < retentionCutoff) {
      circuit.events = circuit.events.filter((event) => event.occurredAtMs >= retentionCutoff);
    }
    if (
      circuit.reconnectTimestamps.length > 0 &&
      circuit.reconnectTimestamps[0]! < retentionCutoff
    ) {
      circuit.reconnectTimestamps = circuit.reconnectTimestamps.filter(
        (timestamp) => timestamp >= retentionCutoff,
      );
    }
  }

  private getActiveWindowEvents(circuit: CircuitRecord, nowMs: number): WindowEventRecord[] {
    const cutoff = nowMs - this.config.windowMs;
    return circuit.events.filter((event) => event.occurredAtMs >= cutoff);
  }

  private countActiveReconnects(circuit: CircuitRecord, nowMs: number): number {
    const cutoff = nowMs - this.config.windowMs;
    let count = 0;
    for (const ts of circuit.reconnectTimestamps) {
      if (ts >= cutoff) count += 1;
    }
    return count;
  }

  private sumEventWeights(events: readonly WindowEventRecord[]): number {
    let score = 0;
    for (const event of events) {
      score += event.weight;
    }
    return score;
  }

  private computeRouteScore(route: CircuitRecord, nowMs: number): number {
    this.pruneCircuit(route, nowMs);
    return this.sumEventWeights(this.getActiveWindowEvents(route, nowMs));
  }

  private computeProviderAggregate(
    provider: AgentProvider,
    nowMs: number,
  ): {
    totalScore: number;
    scoringRouteCount: number;
    eventCount: number;
    reconnectCount: number;
  } {
    let totalScore = 0;
    let scoringRouteCount = 0;
    let eventCount = 0;
    let reconnectCount = 0;
    for (const route of this.routes.values()) {
      if (route.provider !== provider) continue;
      this.pruneCircuit(route, nowMs);
      const active = this.getActiveWindowEvents(route, nowMs);
      const routeScore = this.sumEventWeights(active);
      totalScore += routeScore;
      eventCount += active.length;
      reconnectCount += this.countActiveReconnects(route, nowMs);
      if (routeScore > 0) scoringRouteCount += 1;
    }
    return { totalScore, scoringRouteCount, eventCount, reconnectCount };
  }

  private computeCooldownDurationMs(escalationCount: number): number {
    const multiplier = 2 ** Math.max(0, escalationCount);
    return Math.min(this.config.maxCooldownMs, this.config.cooldownMs * multiplier);
  }

  private openCircuit(circuit: CircuitRecord, nowMs: number, escalate: boolean): void {
    if (escalate) {
      circuit.escalationCount += 1;
    } else if (circuit.state === "CLOSED") {
      circuit.escalationCount = 0;
    }
    const durationMs = this.computeCooldownDurationMs(circuit.escalationCount);
    circuit.state = "OPEN";
    circuit.openedAtMs = nowMs;
    circuit.cooldownUntilMs = nowMs + durationMs;
    if (circuit.activeProbe) {
      this.probes.delete(circuit.activeProbe.probeId);
      circuit.activeProbe = null;
    }
  }

  private closeCircuit(circuit: CircuitRecord): void {
    if (circuit.activeProbe) {
      this.probes.delete(circuit.activeProbe.probeId);
      circuit.activeProbe = null;
    }
    circuit.state = "CLOSED";
    circuit.openedAtMs = null;
    circuit.cooldownUntilMs = null;
    circuit.escalationCount = 0;
    circuit.activeTarget = null;
    circuit.events = [];
    circuit.reconnectTimestamps = [];
    circuit.lastEventAtMs = null;
  }

  private advanceCooldown(circuit: CircuitRecord, nowMs: number): void {
    if (
      circuit.state === "OPEN" &&
      circuit.cooldownUntilMs !== null &&
      nowMs >= circuit.cooldownUntilMs
    ) {
      circuit.state = "HALF_OPEN";
      circuit.cooldownUntilMs = null;
    }
  }

  private reconcileCircuitAfterConfigUpdate(
    circuit: CircuitRecord,
    threshold: number,
    nowMs: number,
  ): void {
    if (circuit.state === "OPEN" && circuit.openedAtMs !== null) {
      const adjustedDuration = this.computeCooldownDurationMs(circuit.escalationCount);
      circuit.cooldownUntilMs = circuit.openedAtMs + adjustedDuration;
      this.advanceCooldown(circuit, nowMs);
      return;
    }
    if (circuit.state === "CLOSED") {
      const score = this.computeRouteScore(circuit, nowMs);
      if (score >= threshold) {
        this.openCircuit(circuit, nowMs, false);
      }
    }
  }

  private reconcileProviderCircuitAfterConfigUpdate(
    providerCircuit: CircuitRecord,
    nowMs: number,
  ): void {
    if (providerCircuit.state === "OPEN" && providerCircuit.openedAtMs !== null) {
      const adjustedDuration = this.computeCooldownDurationMs(providerCircuit.escalationCount);
      providerCircuit.cooldownUntilMs = providerCircuit.openedAtMs + adjustedDuration;
      this.advanceCooldown(providerCircuit, nowMs);
      return;
    }
    if (providerCircuit.state === "CLOSED") {
      const { totalScore, scoringRouteCount } = this.computeProviderAggregate(
        providerCircuit.provider,
        nowMs,
      );
      if (scoringRouteCount >= 2 || totalScore >= this.config.providerTripThreshold) {
        this.openCircuit(providerCircuit, nowMs, false);
      }
    }
  }

  private claimProbe(
    circuit: CircuitRecord,
    agentId: string | undefined,
    nowMs: number,
  ): ActiveProbe {
    const probe: ActiveProbe = {
      probeId: `probe:${++this.probeSeq}`,
      circuitKey: circuit.key,
      provider: circuit.provider,
      agentId,
      startedAtMs: nowMs,
      stepStartedAtMs: nowMs,
      maxStepDurationMs: 0,
      hadReconnect: false,
    };
    circuit.activeProbe = probe;
    this.probes.set(probe.probeId, probe);
    return probe;
  }

  private markProbeReconnect(
    route: CircuitRecord,
    providerCircuit: CircuitRecord,
    agentId: string | undefined,
    signal: ProviderHealthSignal,
  ): void {
    for (const candidate of [route.activeProbe, providerCircuit.activeProbe]) {
      if (!candidate) continue;
      if (candidate.provider !== signal.provider) continue;
      if (agentId && candidate.agentId && candidate.agentId !== agentId) continue;
      if (signal.turnId && candidate.turnId && candidate.turnId !== signal.turnId) continue;
      candidate.hadReconnect = true;
    }
  }

  private findCircuitByKey(key: string): CircuitRecord | undefined {
    return this.routes.get(key) ?? this.providers.get(key);
  }

  private fingerprintState(nowMs: number): string {
    return JSON.stringify({
      enabled: this.config.enabled,
      windowMs: this.config.windowMs,
      tripThreshold: this.config.tripThreshold,
      providerTripThreshold: this.config.providerTripThreshold,
      cooldownMs: this.config.cooldownMs,
      maxCooldownMs: this.config.maxCooldownMs,
      heavyRetryCount: this.config.heavyRetryCount,
      heavyRetryDurationMs: this.config.heavyRetryDurationMs,
      applyToIdleSessions: this.config.applyToIdleSessions,
      inFlightPolicy: this.config.inFlightPolicy,
      manualOverride: this.config.manualOverride,
      routes: [...this.routes.values()].map((r) => ({
        k: r.key,
        s: r.state,
        c: r.cooldownUntilMs,
        sc: this.computeRouteScore(r, nowMs),
        rc: this.countActiveReconnects(r, nowMs),
      })),
      providers: [...this.providers.values()].map((p) => {
        const agg = this.computeProviderAggregate(p.provider, nowMs);
        return {
          k: p.key,
          s: p.state,
          c: p.cooldownUntilMs,
          sc: agg.totalScore,
          rc: agg.reconnectCount,
        };
      }),
    });
  }
}

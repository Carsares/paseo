import { isDeepStrictEqual } from "node:util";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import {
  getParentAgentIdFromLabels,
  isMainControlAgentLabels,
} from "@getpaseo/protocol/agent-labels";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type {
  AgentProviderFailoverState,
  ProviderFailoverAffectedAgent,
  ProviderFailoverConfig,
  ProviderFailoverManualOverrideScope,
  ProviderFailoverManualOverrideStatus,
  ProviderFailoverResetCircuitRequest,
  ProviderFailoverRouteRef,
  ProviderFailoverSetManualOverrideRequest,
  ProviderFailoverStatus,
  ProviderFailoverTarget,
  ProviderFailoverTriggerKind,
} from "@getpaseo/protocol/provider-failover";
import type { Logger } from "pino";
import type { AgentProvider, ProviderHealthSignal } from "../agent-sdk-types.js";
import { isProjectMain } from "../hierarchy-policy.js";
import {
  FailoverConfigValidationError,
  ProviderFailoverEngine,
  validateProviderFailoverConfigBusinessRules,
  type FailoverSourceDescriptor,
  type FailoverTargetValidationContext,
  type ProbeMatchContext,
} from "./failover-engine.js";
import type { FailoverPermissionAdmissionResult } from "./failover-permissions.js";

export { FailoverConfigValidationError } from "./failover-engine.js";

export interface FailoverProviderAvailability {
  isProviderAvailable(provider: AgentProvider): boolean;
  supportsSessionPersistence(provider: AgentProvider): boolean;
}

export interface FailoverConfigStoreAdapter {
  get(): {
    failover?: ProviderFailoverConfig;
    agentProfiles?: AgentProfile[];
  };
  onApply(
    listener: (
      next: { failover?: ProviderFailoverConfig; agentProfiles?: AgentProfile[] },
      previous: { failover?: ProviderFailoverConfig; agentProfiles?: AgentProfile[] },
    ) => () => void,
  ): () => void;
  onChange(
    listener: (config: {
      failover?: ProviderFailoverConfig;
      agentProfiles?: AgentProfile[];
    }) => void,
  ): () => void;
  setProviderFailoverManualOverride(input: {
    enabled: boolean;
    scope?: ProviderFailoverManualOverrideScope;
    target?: ProviderFailoverTarget | null;
  }): Promise<{ failover?: ProviderFailoverConfig }>;
}

export interface ResolvedFailoverTarget {
  target: ProviderFailoverTarget;
  provider: AgentProvider;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  options?: ProviderOptions;
  rolePrompt?: string;
  profileId?: string;
  profileName?: string;
}

export interface FailoverRoutingContext {
  kind: "create" | "dispatch";
  agentId?: string;
  isMainControlDispatch?: boolean;
  projectMainReadOnly?: boolean;
  requireSessionPersistence?: boolean;
  allowProbe?: boolean;
  currentThinkingOptionId?: string | null;
  currentModeId?: string | null;
  currentOptions?: ProviderOptions;
  currentSystemPrompt?: string | null;
  /**
   * Optional post-selection permission/mode admission hook.
   * Returns a clamped/validated target or `null` to skip this candidate target.
   */
  admitTarget?: (candidate: ResolvedFailoverTarget) => ResolvedFailoverTarget | null;
  /**
   * Optional structured permission/mode admission hook returning both the clamped target
   * (or `null` to skip) and the exact decision reason for diagnostic logging.
   */
  evaluateTargetAdmission?: (
    candidate: ResolvedFailoverTarget,
  ) => FailoverPermissionAdmissionResult;
  nowMs?: number;
}

export type FailoverRoutingDecision =
  | { action: "none" }
  | {
      action: "probe";
      probeId: string;
      probeCircuitKey: string;
    }
  | {
      action: "switch";
      trigger: ProviderFailoverTriggerKind;
      resolvedTarget: ResolvedFailoverTarget;
      from: ProviderFailoverRouteRef;
      to: ProviderFailoverRouteRef;
      ruleId?: string;
      circuitKey?: string;
      manualOverrideScope?: ProviderFailoverManualOverrideScope;
      reasonCode: string;
      notificationMessage: string;
    };

export interface ProviderFailoverServiceOptions {
  configStore?: FailoverConfigStoreAdapter;
  initialConfig?: ProviderFailoverConfig;
  getAgentProfiles?: () => AgentProfile[] | undefined;
  providerAvailability?: FailoverProviderAvailability;
  logger?: Logger;
  now?: () => number;
}

export function isAgentInMainControlChain(
  agentId: string,
  readAgent: (id: string) => { labels?: Record<string, string> } | null | undefined,
): boolean {
  const visited = new Set<string>();
  let currentId: string | undefined = agentId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const agent = readAgent(currentId);
    if (!agent) return false;
    if (isMainControlAgentLabels(agent.labels) || isProjectMain(agent.labels)) return true;
    currentId = getParentAgentIdFromLabels(agent.labels) ?? undefined;
  }
  return false;
}

export async function isAgentInMainControlChainAsync(
  agentId: string,
  readAgent: (id: string) => Promise<{ labels?: Record<string, string> } | null | undefined>,
): Promise<boolean> {
  const visited = new Set<string>();
  let currentId: string | undefined = agentId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const agent = await readAgent(currentId);
    if (!agent) return false;
    if (isMainControlAgentLabels(agent.labels) || isProjectMain(agent.labels)) return true;
    currentId = getParentAgentIdFromLabels(agent.labels) ?? undefined;
  }
  return false;
}

function formatRouteLabel(ref: ProviderFailoverRouteRef): string {
  const parts = [ref.provider];
  if (ref.model) parts.push(ref.model);
  if (ref.serviceTier) parts.push(`(${ref.serviceTier})`);
  return parts.join("/");
}

export function formatFailoverNotificationMessage(params: {
  trigger: ProviderFailoverTriggerKind;
  from: ProviderFailoverRouteRef;
  to: ProviderFailoverRouteRef;
  profileName?: string;
}): string {
  const fromLabel = formatRouteLabel(params.from);
  const toLabel = params.profileName
    ? `${params.profileName} (${formatRouteLabel(params.to)})`
    : formatRouteLabel(params.to);
  if (params.trigger === "manual_override") {
    return `一键强切：已从 ${fromLabel} 切换到 ${toLabel}`;
  }
  return `自动切换：因 ${fromLabel} 持续异常，已切换到 ${toLabel}`;
}

export class ProviderFailoverService {
  private readonly engine: ProviderFailoverEngine;
  private readonly configStore?: FailoverConfigStoreAdapter;
  private readonly getAgentProfilesFn: () => AgentProfile[] | undefined;
  private providerAvailability?: FailoverProviderAvailability;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly statusListeners = new Set<(status: ProviderFailoverStatus) => void>();
  private readonly agentStateListeners = new Set<(agentId: string) => void>();
  private readonly deferredCancelHandlers = new Set<(agentId: string) => void>();
  private readonly agentStates = new Map<string, AgentProviderFailoverState>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: ProviderFailoverServiceOptions = {}) {
    this.configStore = options.configStore;
    this.providerAvailability = options.providerAvailability;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.getAgentProfilesFn =
      options.getAgentProfiles ?? (() => options.configStore?.get().agentProfiles);
    const initialConfig = options.initialConfig ?? options.configStore?.get().failover;
    this.engine = new ProviderFailoverEngine(initialConfig, { now: this.now });

    if (options.configStore) {
      let pendingBroadcast = false;
      let pendingManualOverrideCanceled = false;
      let pendingManualOverrideChanged = false;
      let pendingAutoFailoverDisabled = false;

      this.unsubscribers.push(
        options.configStore.onApply((next, previous) => {
          this.validateConfig(next.failover, next.agentProfiles);
          const prevConfig = previous.failover;
          const prevOverrideEnabled = prevConfig?.manualOverride?.enabled === true;
          const nextOverrideEnabled = next.failover?.manualOverride?.enabled === true;
          const prevAutoEnabled = prevConfig?.enabled === true;
          const nextAutoEnabled = next.failover?.enabled === true;
          const overrideSpecChanged = !isDeepStrictEqual(
            prevConfig?.manualOverride ?? null,
            next.failover?.manualOverride ?? null,
          );

          const result = this.engine.updateConfig(next.failover, this.now());
          pendingBroadcast = result.statusChanged || overrideSpecChanged;
          pendingManualOverrideCanceled = prevOverrideEnabled && !nextOverrideEnabled;
          pendingManualOverrideChanged = overrideSpecChanged;
          pendingAutoFailoverDisabled = prevAutoEnabled && !nextAutoEnabled;

          return () => {
            this.engine.updateConfig(prevConfig, this.now());
            pendingBroadcast = false;
            pendingManualOverrideCanceled = false;
            pendingManualOverrideChanged = false;
            pendingAutoFailoverDisabled = false;
          };
        }),
      );

      this.unsubscribers.push(
        options.configStore.onChange(() => {
          const canceledOverride = pendingManualOverrideCanceled;
          const changedOverride = pendingManualOverrideChanged;
          const disabledAuto = pendingAutoFailoverDisabled;
          const shouldBroadcast = pendingBroadcast;
          pendingBroadcast = false;
          pendingManualOverrideCanceled = false;
          pendingManualOverrideChanged = false;
          pendingAutoFailoverDisabled = false;

          let statesChanged = false;
          if (canceledOverride) {
            statesChanged = this.clearAgentStatesMatching(
              (state) => state.trigger === "manual_override",
            );
          } else if (changedOverride) {
            // Re-evaluate deferred switches against the latest scope/target on the next turn.
            statesChanged = this.clearAgentStatesMatching(
              (state) =>
                state.trigger === "manual_override" && state.phase === "deferred_until_idle",
            );
          }
          if (disabledAuto) {
            statesChanged =
              this.clearAgentStatesMatching(
                (state) =>
                  state.trigger === "auto_failover" && state.phase === "deferred_until_idle",
              ) || statesChanged;
          }
          if (shouldBroadcast || statesChanged) {
            this.emitStatusChanged();
          }
        }),
      );
    }
  }

  setProviderAvailability(availability: FailoverProviderAvailability): void {
    this.providerAvailability = availability;
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
    this.statusListeners.clear();
    this.agentStateListeners.clear();
    this.deferredCancelHandlers.clear();
  }

  onStatusChanged(listener: (status: ProviderFailoverStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onAgentStateChanged(listener: (agentId: string) => void): () => void {
    this.agentStateListeners.add(listener);
    return () => {
      this.agentStateListeners.delete(listener);
    };
  }

  onDeferredSwitchCanceled(handler: (agentId: string) => void): () => void {
    this.deferredCancelHandlers.add(handler);
    return () => {
      this.deferredCancelHandlers.delete(handler);
    };
  }

  validateConfig(
    config: ProviderFailoverConfig | undefined,
    profiles: AgentProfile[] | undefined = this.getAgentProfilesFn(),
  ): void {
    const context = this.buildValidationContext(profiles);
    validateProviderFailoverConfigBusinessRules(config, context);
  }

  getConfig() {
    return this.engine.getConfig();
  }

  getStatus(nowMs = this.now()): ProviderFailoverStatus {
    const affectedAgents: ProviderFailoverAffectedAgent[] = [];
    for (const [agentId, state] of this.agentStates.entries()) {
      affectedAgents.push({ ...state, agentId });
    }
    return this.engine.buildStatus({
      nowMs,
      isTargetValid: (target) => this.resolveTarget(target, {}) !== null,
      affectedAgents,
    });
  }

  getAgentFailoverState(agentId: string): AgentProviderFailoverState | undefined {
    return this.agentStates.get(agentId);
  }

  recordAgentFailoverState(agentId: string, state: AgentProviderFailoverState): void {
    this.agentStates.set(agentId, state);
    this.notifyAgentStateChanged(agentId);
    this.emitStatusChanged();
  }

  clearAgentFailoverState(agentId: string, options?: { silentStatus?: boolean }): boolean {
    const existing = this.agentStates.get(agentId);
    if (!existing) return false;
    this.agentStates.delete(agentId);
    if (existing.phase === "deferred_until_idle") {
      this.notifyDeferredSwitchCanceled(agentId);
    }
    this.notifyAgentStateChanged(agentId);
    if (!options?.silentStatus) {
      this.emitStatusChanged();
    }
    return true;
  }

  ingestHealthSignal(signal: ProviderHealthSignal, agentId?: string, nowMs = this.now()): void {
    const result = this.engine.recordSignal({ signal, agentId, nowMs });
    if (result.routeTripped || result.providerTripped) {
      this.logger?.warn(
        {
          provider: signal.provider,
          model: signal.model ?? null,
          serviceTier: signal.serviceTier ?? null,
          routeKey: result.routeKey,
          providerKey: result.providerKey,
          routeTripped: result.routeTripped,
          providerTripped: result.providerTripped,
          signalKind: signal.kind,
          errorCategory: signal.errorCategory ?? null,
        },
        "Provider failover circuit tripped",
      );
    }
    if (result.statusChanged) {
      this.emitStatusChanged();
    }
  }

  bindProbeAgent(probeId: string, agentId: string): void {
    this.engine.bindProbeAgent(probeId, agentId);
  }

  bindProbeTurn(
    probeId: string,
    params: { agentId: string; turnId?: string; provider?: AgentProvider },
  ): boolean {
    return this.engine.bindProbeTurn(probeId, params);
  }

  recordProbeStepActivity(agentId: string, match?: ProbeMatchContext, nowMs = this.now()): void {
    this.engine.recordProbeStepActivity(agentId, nowMs, match);
  }

  onTurnCompleted(agentId: string, match?: ProbeMatchContext, nowMs = this.now()): void {
    const results = this.engine.settleProbesForAgent(agentId, "completed", nowMs, match);
    if (results.some((entry) => entry.statusChanged)) {
      this.emitStatusChanged();
    }
  }

  onTurnFailed(agentId: string, match?: ProbeMatchContext, nowMs = this.now()): void {
    const results = this.engine.settleProbesForAgent(agentId, "failed", nowMs, match);
    if (results.some((entry) => entry.statusChanged)) {
      this.emitStatusChanged();
    }
  }

  onTurnCanceled(agentId: string, match?: ProbeMatchContext, nowMs = this.now()): void {
    const results = this.engine.settleProbesForAgent(agentId, "canceled", nowMs, match);
    if (results.some((entry) => entry.statusChanged)) {
      this.emitStatusChanged();
    }
  }

  releaseProbe(probeId: string): void {
    this.engine.releaseProbe(probeId);
  }

  onAgentDisposed(agentId: string): void {
    this.engine.releaseProbesForAgent(agentId);
    this.clearAgentFailoverState(agentId);
  }

  onAgentManualRouteChanged(agentId: string): void {
    this.clearAgentFailoverState(agentId);
  }

  async resetCircuit(
    request: Pick<
      ProviderFailoverResetCircuitRequest,
      "scope" | "key" | "provider" | "ruleId" | "clearManualOverride"
    >,
  ): Promise<{ resetKeys: string[]; status: ProviderFailoverStatus }> {
    const { resetKeys, statusChanged } = this.engine.resetCircuit({
      scope: request.scope,
      key: request.key,
      provider: request.provider,
      ruleId: request.ruleId,
    });
    const resetSet = new Set(resetKeys);
    let statesChanged = this.clearAgentStatesMatching(
      (state) =>
        state.trigger === "auto_failover" &&
        state.phase === "deferred_until_idle" &&
        (state.circuitKey ? resetSet.has(state.circuitKey) : resetKeys.length > 0),
    );

    if (request.clearManualOverride === true) {
      if (this.configStore) {
        await this.configStore.setProviderFailoverManualOverride({ enabled: false });
      } else {
        const current = this.engine.getConfig();
        this.engine.updateConfig({
          ...current,
          manualOverride: { ...current.manualOverride, enabled: false },
        });
        statesChanged =
          this.clearAgentStatesMatching((state) => state.trigger === "manual_override") ||
          statesChanged;
      }
    }

    if (statusChanged || statesChanged) {
      this.emitStatusChanged();
    }
    return { resetKeys, status: this.getStatus() };
  }

  async setManualOverride(
    request: Pick<ProviderFailoverSetManualOverrideRequest, "enabled" | "scope" | "target">,
  ): Promise<{
    manualOverride: ProviderFailoverManualOverrideStatus;
    status: ProviderFailoverStatus;
  }> {
    if (this.configStore) {
      await this.configStore.setProviderFailoverManualOverride({
        enabled: request.enabled,
        scope: request.scope,
        target: request.target,
      });
    } else {
      const current = this.engine.getConfig();
      let nextTarget: ProviderFailoverTarget | undefined;
      if (request.target === null) {
        nextTarget = undefined;
      } else if (request.target !== undefined) {
        nextTarget = request.target;
      } else {
        nextTarget = current.manualOverride.target;
      }
      const nextConfig: ProviderFailoverConfig = {
        ...current,
        manualOverride: {
          enabled: request.enabled,
          scope: request.scope ?? current.manualOverride.scope,
          ...(nextTarget ? { target: nextTarget } : {}),
        },
      };
      this.validateConfig(nextConfig);
      const wasEnabled = current.manualOverride.enabled;
      this.engine.updateConfig(nextConfig, this.now());
      if (wasEnabled && !request.enabled) {
        this.clearAgentStatesMatching((state) => state.trigger === "manual_override");
      }
      this.emitStatusChanged();
    }

    const status = this.getStatus();
    return { manualOverride: status.manualOverride, status };
  }

  evaluateRouting(
    source: FailoverSourceDescriptor,
    context: FailoverRoutingContext,
  ): FailoverRoutingDecision {
    const nowMs = context.nowMs ?? this.now();
    const from: ProviderFailoverRouteRef = {
      provider: source.provider,
      ...(source.model ? { model: source.model } : {}),
      ...(source.serviceTier ? { serviceTier: source.serviceTier } : {}),
    };

    const manualDecision = this.evaluateManualOverrideRouting(source, from, context);
    if (manualDecision) {
      return manualDecision;
    }

    return this.evaluateAutoFailoverRouting(source, from, context, nowMs);
  }

  private evaluateManualOverrideRouting(
    source: FailoverSourceDescriptor,
    from: ProviderFailoverRouteRef,
    context: FailoverRoutingContext,
  ): FailoverRoutingDecision | null {
    const override = this.engine.getConfig().manualOverride;
    if (!override.enabled || !override.target) return null;
    const scopeMatches =
      override.scope === "all" ||
      (override.scope === "main_control_dispatches" && context.isMainControlDispatch === true);
    if (!scopeMatches) return null;

    const resolution = this.resolveTargetWithReason(override.target, {
      projectMainReadOnly: context.projectMainReadOnly,
      requireSessionPersistence: context.requireSessionPersistence,
    });
    if (!resolution.resolved) {
      this.logRoutingSkip({
        level: "warn",
        trigger: "manual_override",
        context,
        from,
        target: override.target,
        reason: resolution.reason,
        manualOverrideScope: override.scope,
      });
      return { action: "none" };
    }
    const admission = this.admitCandidate(resolution.resolved, context);
    if (!admission.admitted) {
      this.logRoutingSkip({
        level: "warn",
        trigger: "manual_override",
        context,
        from,
        target: override.target,
        candidate: resolution.resolved,
        reason: admission.reason,
        ceilingSource: admission.ceilingSource,
        manualOverrideScope: override.scope,
      });
      return { action: "none" };
    }
    const resolvedTarget = admission.admitted;
    if (context.kind === "dispatch" && this.alreadyMatchesTarget(source, context, resolvedTarget)) {
      this.logRoutingSkip({
        level: "debug",
        trigger: "manual_override",
        context,
        from,
        target: override.target,
        candidate: resolvedTarget,
        reason: "already_matches_target",
        manualOverrideScope: override.scope,
      });
      return { action: "none" };
    }
    const to = this.toRouteRef(resolvedTarget);
    this.logRoutingApplied({
      trigger: "manual_override",
      context,
      from,
      to,
      resolvedTarget,
      admission,
      manualOverrideScope: override.scope,
    });
    return {
      action: "switch",
      trigger: "manual_override",
      resolvedTarget,
      from,
      to,
      manualOverrideScope: override.scope,
      reasonCode: "manual_override",
      notificationMessage: formatFailoverNotificationMessage({
        trigger: "manual_override",
        from,
        to,
        profileName: resolvedTarget.profileName,
      }),
    };
  }

  private evaluateAutoFailoverRouting(
    source: FailoverSourceDescriptor,
    from: ProviderFailoverRouteRef,
    context: FailoverRoutingContext,
    nowMs: number,
  ): FailoverRoutingDecision {
    const config = this.engine.getConfig();
    if (!config.enabled) return { action: "none" };
    if (context.kind === "dispatch" && !config.applyToIdleSessions) return { action: "none" };

    const evaluation = this.engine.evaluateAutoRouting(source, {
      allowProbe: context.allowProbe,
      agentId: context.agentId,
      nowMs,
    });
    if (evaluation.action === "allow") return { action: "none" };
    if (evaluation.action === "probe") {
      return {
        action: "probe",
        probeId: evaluation.probeId!,
        probeCircuitKey: evaluation.probeCircuitKey!,
      };
    }
    const circuitKey =
      evaluation.trippedScope === "provider" ? evaluation.providerKey : evaluation.routeKey;
    if (!evaluation.matchedRule) {
      this.logRoutingSkip({
        level: "info",
        trigger: "auto_failover",
        context,
        from,
        reason: "no_matching_rule",
        circuitKey,
      });
      return { action: "none" };
    }

    const skipProvider = evaluation.skipSameProvider ? source.provider : undefined;
    for (const candidate of evaluation.matchedRule.targets) {
      const resolution = this.resolveTargetWithReason(candidate, {
        projectMainReadOnly: context.projectMainReadOnly,
        requireSessionPersistence: context.requireSessionPersistence,
        skipProvider,
      });
      if (!resolution.resolved) {
        this.logRoutingSkip({
          level: "info",
          trigger: "auto_failover",
          context,
          from,
          target: candidate,
          reason: resolution.reason,
          ruleId: evaluation.matchedRule.id,
          circuitKey,
          candidateOnly: true,
        });
        continue;
      }
      if (!this.engine.isTargetHealthy(candidate, resolution.resolved.provider, nowMs)) {
        this.logRoutingSkip({
          level: "info",
          trigger: "auto_failover",
          context,
          from,
          target: candidate,
          candidate: resolution.resolved,
          reason: "target_unhealthy",
          ruleId: evaluation.matchedRule.id,
          circuitKey,
          candidateOnly: true,
        });
        continue;
      }
      const admission = this.admitCandidate(resolution.resolved, context);
      if (!admission.admitted) {
        this.logRoutingSkip({
          level: "info",
          trigger: "auto_failover",
          context,
          from,
          target: candidate,
          candidate: resolution.resolved,
          reason: admission.reason,
          ceilingSource: admission.ceilingSource,
          ruleId: evaluation.matchedRule.id,
          circuitKey,
          candidateOnly: true,
        });
        continue;
      }
      const resolvedTarget = admission.admitted;
      if (
        context.kind === "dispatch" &&
        this.alreadyMatchesTarget(source, context, resolvedTarget)
      ) {
        this.logRoutingSkip({
          level: "debug",
          trigger: "auto_failover",
          context,
          from,
          target: candidate,
          candidate: resolvedTarget,
          reason: "already_matches_target",
          ruleId: evaluation.matchedRule.id,
          circuitKey,
        });
        return { action: "none" };
      }

      this.engine.recordActiveTarget(circuitKey, candidate);
      const to = this.toRouteRef(resolvedTarget);
      this.logRoutingApplied({
        trigger: "auto_failover",
        context,
        from,
        to,
        resolvedTarget,
        admission,
        ruleId: evaluation.matchedRule.id,
        circuitKey,
      });
      return {
        action: "switch",
        trigger: "auto_failover",
        resolvedTarget,
        from,
        to,
        ruleId: evaluation.matchedRule.id,
        circuitKey,
        reasonCode:
          evaluation.trippedScope === "provider" ? "provider_circuit_open" : "route_circuit_open",
        notificationMessage: formatFailoverNotificationMessage({
          trigger: "auto_failover",
          from,
          to,
          profileName: resolvedTarget.profileName,
        }),
      };
    }

    this.logRoutingSkip({
      level: "warn",
      trigger: "auto_failover",
      context,
      from,
      reason: "no_admitted_candidate",
      ruleId: evaluation.matchedRule.id,
      circuitKey,
    });
    return { action: "none" };
  }

  private admitCandidate(
    candidate: ResolvedFailoverTarget,
    context: FailoverRoutingContext,
  ): FailoverPermissionAdmissionResult {
    if (context.evaluateTargetAdmission) {
      return context.evaluateTargetAdmission(candidate);
    }
    if (context.admitTarget) {
      const admitted = context.admitTarget(candidate);
      if (!admitted) {
        return { admitted: null, reason: "unsupported_target_mode" };
      }
      const clamped = admitted.modeId !== candidate.modeId;
      return {
        admitted,
        reason: clamped ? "clamped_mode" : "admitted",
        ...(clamped ? { clampedFromMode: candidate.modeId, clampedToMode: admitted.modeId } : {}),
      };
    }
    return { admitted: candidate, reason: "admitted" };
  }

  private logRoutingApplied(params: {
    trigger: ProviderFailoverTriggerKind;
    context: FailoverRoutingContext;
    from: ProviderFailoverRouteRef;
    to: ProviderFailoverRouteRef;
    resolvedTarget: ResolvedFailoverTarget;
    admission: FailoverPermissionAdmissionResult;
    ruleId?: string;
    circuitKey?: string;
    manualOverrideScope?: ProviderFailoverManualOverrideScope;
  }): void {
    const clamped =
      params.admission.reason === "clamped_mode" || params.admission.reason === "clamped_read_only";
    this.logger?.info(
      {
        kind: params.context.kind,
        agentId: params.context.agentId ?? null,
        trigger: params.trigger,
        decision: clamped ? "switch_clamped" : "switch",
        reason: params.admission.reason,
        ...(params.admission.ceilingSource
          ? { ceilingSource: params.admission.ceilingSource }
          : {}),
        ...(params.admission.clampedFromMode !== undefined
          ? { clampedFromMode: params.admission.clampedFromMode }
          : {}),
        ...(params.admission.clampedToMode !== undefined
          ? { clampedToMode: params.admission.clampedToMode }
          : {}),
        from: params.from,
        to: params.to,
        ...(params.resolvedTarget.modeId ? { targetModeId: params.resolvedTarget.modeId } : {}),
        ...(params.resolvedTarget.profileId ? { profileId: params.resolvedTarget.profileId } : {}),
        ...(params.ruleId ? { ruleId: params.ruleId } : {}),
        ...(params.circuitKey ? { circuitKey: params.circuitKey } : {}),
        ...(params.manualOverrideScope ? { manualOverrideScope: params.manualOverrideScope } : {}),
        isMainControlDispatch: Boolean(params.context.isMainControlDispatch),
      },
      clamped
        ? "Provider failover routing applied with clamped mode"
        : "Provider failover routing applied",
    );
  }

  private logRoutingSkip(params: {
    level: "debug" | "info" | "warn";
    trigger: ProviderFailoverTriggerKind;
    context: FailoverRoutingContext;
    from: ProviderFailoverRouteRef;
    target?: ProviderFailoverTarget;
    candidate?: ResolvedFailoverTarget;
    reason: string;
    ceilingSource?: string;
    ruleId?: string;
    circuitKey?: string;
    manualOverrideScope?: ProviderFailoverManualOverrideScope;
    candidateOnly?: boolean;
  }): void {
    let targetDetail: Record<string, unknown> = {};
    if (params.candidate) {
      targetDetail = {
        candidate: {
          provider: params.candidate.provider,
          ...(params.candidate.model ? { model: params.candidate.model } : {}),
          ...(params.candidate.modeId ? { modeId: params.candidate.modeId } : {}),
          ...(params.candidate.profileId ? { profileId: params.candidate.profileId } : {}),
        },
      };
    } else if (params.target) {
      targetDetail = { target: params.target };
    }
    const payload = {
      kind: params.context.kind,
      agentId: params.context.agentId ?? null,
      trigger: params.trigger,
      decision: "skip" as const,
      reason: params.reason,
      ...(params.ceilingSource ? { ceilingSource: params.ceilingSource } : {}),
      from: params.from,
      ...targetDetail,
      ...(params.ruleId ? { ruleId: params.ruleId } : {}),
      ...(params.circuitKey ? { circuitKey: params.circuitKey } : {}),
      ...(params.manualOverrideScope ? { manualOverrideScope: params.manualOverrideScope } : {}),
      isMainControlDispatch: Boolean(params.context.isMainControlDispatch),
      projectMainReadOnly: Boolean(params.context.projectMainReadOnly),
    };
    const msg = params.candidateOnly
      ? "Provider failover routing skipped candidate"
      : "Provider failover routing skipped";
    this.logger?.[params.level](payload, msg);
  }

  resolveTarget(
    target: ProviderFailoverTarget,
    constraints: {
      projectMainReadOnly?: boolean;
      requireSessionPersistence?: boolean;
      skipProvider?: AgentProvider;
    },
  ): ResolvedFailoverTarget | null {
    return this.resolveTargetWithReason(target, constraints).resolved;
  }

  private resolveTargetWithReason(
    target: ProviderFailoverTarget,
    constraints: {
      projectMainReadOnly?: boolean;
      requireSessionPersistence?: boolean;
      skipProvider?: AgentProvider;
    },
  ): { resolved: ResolvedFailoverTarget | null; reason: string } {
    const resolved =
      target.kind === "profile"
        ? this.resolveProfileTarget(target)
        : this.resolveModelTarget(target);
    if (!resolved) {
      return { resolved: null, reason: "profile_not_found" };
    }
    const constraintFailure = this.checkTargetConstraints(resolved.provider, constraints);
    if (constraintFailure) {
      return { resolved: null, reason: constraintFailure };
    }
    return { resolved, reason: "ok" };
  }

  private resolveProfileTarget(
    target: Extract<ProviderFailoverTarget, { kind: "profile" }>,
  ): ResolvedFailoverTarget | null {
    const profile = this.getAgentProfilesFn()?.find((entry) => entry.id === target.profileId);
    if (!profile) return null;
    return {
      target,
      provider: profile.provider,
      ...(profile.model ? { model: profile.model } : {}),
      ...(profile.modeId ? { modeId: profile.modeId } : {}),
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
      ...(profile.options || profile.featureValues
        ? { options: { ...profile.featureValues, ...profile.options } }
        : {}),
      ...(profile.rolePrompt ? { rolePrompt: profile.rolePrompt } : {}),
      profileId: profile.id,
      profileName: profile.name,
    };
  }

  private resolveModelTarget(
    target: Extract<ProviderFailoverTarget, { kind: "model" }>,
  ): ResolvedFailoverTarget {
    return {
      target,
      provider: target.provider,
      ...(target.model ? { model: target.model } : {}),
      ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
      ...(target.options ? { options: { ...target.options } } : {}),
    };
  }

  private checkTargetConstraints(
    provider: AgentProvider,
    constraints: {
      projectMainReadOnly?: boolean;
      requireSessionPersistence?: boolean;
      skipProvider?: AgentProvider;
    },
  ): string | null {
    if (constraints.projectMainReadOnly && provider !== "codex") return "project_main_codex_only";
    if (constraints.skipProvider && provider === constraints.skipProvider) {
      return "skip_same_provider";
    }
    if (!this.providerAvailability) return null;
    if (!this.providerAvailability.isProviderAvailable(provider)) return "provider_unavailable";
    if (
      constraints.requireSessionPersistence &&
      !this.providerAvailability.supportsSessionPersistence(provider)
    ) {
      return "session_persistence_required";
    }
    return null;
  }

  private alreadyMatchesTarget(
    source: FailoverSourceDescriptor,
    context: FailoverRoutingContext,
    target: ResolvedFailoverTarget,
  ): boolean {
    if (source.provider !== target.provider) return false;
    if (target.model !== undefined && (source.model ?? undefined) !== target.model) return false;
    if (
      target.thinkingOptionId !== undefined &&
      (context.currentThinkingOptionId ?? undefined) !== target.thinkingOptionId
    ) {
      return false;
    }
    if (target.rolePrompt?.trim()) {
      const currentPrompt = context.currentSystemPrompt?.trim() ?? "";
      if (!currentPrompt.includes(target.rolePrompt.trim())) return false;
    }
    if (context.projectMainReadOnly) {
      // Read-only Project Main locks modeId and providerOptions; same-provider failover only
      // mutates model, thinkingOptionId, and rolePrompt.
      return true;
    }
    if (target.modeId !== undefined && (context.currentModeId ?? undefined) !== target.modeId) {
      return false;
    }
    return this.optionsMatchTarget(context.currentOptions, target.options);
  }

  private optionsMatchTarget(
    currentOptions: ProviderOptions | undefined,
    targetOptions: ProviderOptions | undefined,
  ): boolean {
    if (!targetOptions) return true;
    for (const [key, targetValue] of Object.entries(targetOptions)) {
      const currentValue = currentOptions?.[key];
      if (key === "service_tier") {
        if (
          normalizeServiceTierForComparison(currentValue) !==
          normalizeServiceTierForComparison(targetValue)
        ) {
          return false;
        }
        continue;
      }
      if (!isDeepStrictEqual(currentValue, targetValue)) return false;
    }
    return true;
  }

  private toRouteRef(resolved: ResolvedFailoverTarget): ProviderFailoverRouteRef {
    const serviceTier =
      typeof resolved.options?.service_tier === "string"
        ? resolved.options.service_tier
        : undefined;
    return {
      provider: resolved.provider,
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
      ...(resolved.profileId ? { profileId: resolved.profileId } : {}),
    };
  }

  private buildValidationContext(
    profiles: AgentProfile[] | undefined,
  ): FailoverTargetValidationContext {
    const profileMap = new Map((profiles ?? []).map((entry) => [entry.id, entry]));
    return {
      hasAgentProfile: (profileId) => profileMap.has(profileId),
      getProfileProvider: (profileId) => profileMap.get(profileId)?.provider,
      isProviderAvailable: this.providerAvailability
        ? (provider) => this.providerAvailability!.isProviderAvailable(provider)
        : undefined,
    };
  }

  private clearAgentStatesMatching(
    predicate: (state: AgentProviderFailoverState) => boolean,
  ): boolean {
    const matched: Array<[string, AgentProviderFailoverState]> = [];
    for (const [agentId, state] of this.agentStates.entries()) {
      if (predicate(state)) matched.push([agentId, state]);
    }
    for (const [agentId, state] of matched) {
      this.agentStates.delete(agentId);
      if (state.phase === "deferred_until_idle") {
        this.notifyDeferredSwitchCanceled(agentId);
      }
      this.notifyAgentStateChanged(agentId);
    }
    return matched.length > 0;
  }

  private notifyAgentStateChanged(agentId: string): void {
    for (const listener of this.agentStateListeners) {
      try {
        listener(agentId);
      } catch (error) {
        this.logger?.warn({ err: error, agentId }, "Provider failover agent state listener failed");
      }
    }
  }

  private notifyDeferredSwitchCanceled(agentId: string): void {
    for (const handler of this.deferredCancelHandlers) {
      try {
        handler(agentId);
      } catch (error) {
        this.logger?.warn({ err: error, agentId }, "Provider failover deferred cancel failed");
      }
    }
  }

  private emitStatusChanged(): void {
    if (this.statusListeners.size === 0) return;
    const status = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch (error) {
        this.logger?.warn({ err: error }, "Provider failover status listener failed");
      }
    }
  }
}

export function normalizeServiceTierForComparison(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "standard" || normalized === "default") return null;
  return normalized;
}

export function isFailoverConfigValidationError(
  error: unknown,
): error is FailoverConfigValidationError {
  return error instanceof FailoverConfigValidationError;
}

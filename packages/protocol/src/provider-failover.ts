import { z } from "zod";
import { AgentProviderSchema } from "./provider-manifest.js";

export const PROVIDER_FAILOVER_LIMITS = {
  windowMs: { min: 60_000, max: 86_400_000 },
  tripThreshold: { min: 1, max: 1_000 },
  providerTripThreshold: { min: 1, max: 1_000 },
  cooldownMs: { min: 60_000, max: 86_400_000 },
  maxCooldownMs: { min: 60_000, max: 86_400_000 },
  heavyRetryCount: { min: 1, max: 100 },
  heavyRetryDurationMs: { min: 1_000, max: 3_600_000 },
} as const;

export const ProviderFailoverInFlightPolicySchema = z.enum(["defer_until_idle"]);
export type ProviderFailoverInFlightPolicy = z.infer<typeof ProviderFailoverInFlightPolicySchema>;

export const ProviderFailoverCircuitStateSchema = z.enum([
  "CLOSED",
  "OPEN",
  "HALF_OPEN",
  "MANUAL_OVERRIDE",
]);
export type ProviderFailoverCircuitState = z.infer<typeof ProviderFailoverCircuitStateSchema>;

export const ProviderFailoverCircuitEntryScopeSchema = z.enum(["route", "provider"]);
export type ProviderFailoverCircuitEntryScope = z.infer<
  typeof ProviderFailoverCircuitEntryScopeSchema
>;

export const ProviderFailoverResetScopeSchema = z.enum(["all", "route", "provider"]);
export type ProviderFailoverResetScope = z.infer<typeof ProviderFailoverResetScopeSchema>;

export const ProviderFailoverManualOverrideScopeSchema = z.enum(["main_control_dispatches", "all"]);
export type ProviderFailoverManualOverrideScope = z.infer<
  typeof ProviderFailoverManualOverrideScopeSchema
>;

export const ProviderFailoverTriggerKindSchema = z.enum(["auto_failover", "manual_override"]);
export type ProviderFailoverTriggerKind = z.infer<typeof ProviderFailoverTriggerKindSchema>;

export const ProviderFailoverSessionPhaseSchema = z.enum(["switched", "deferred_until_idle"]);
export type ProviderFailoverSessionPhase = z.infer<typeof ProviderFailoverSessionPhaseSchema>;

const ProviderFailoverTargetOptionsSchema = z.record(z.string(), z.unknown());

export const ProviderFailoverProfileTargetSchema = z.object({
  kind: z.literal("profile"),
  profileId: z.string().min(1),
});
export type ProviderFailoverProfileTarget = z.infer<typeof ProviderFailoverProfileTargetSchema>;

export const ProviderFailoverModelTargetSchema = z.object({
  kind: z.literal("model"),
  provider: AgentProviderSchema.min(1),
  model: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
  options: ProviderFailoverTargetOptionsSchema.optional(),
});
export type ProviderFailoverModelTarget = z.infer<typeof ProviderFailoverModelTargetSchema>;

export const ProviderFailoverTargetSchema = z.discriminatedUnion("kind", [
  ProviderFailoverProfileTargetSchema,
  ProviderFailoverModelTargetSchema,
]);
export type ProviderFailoverTarget = z.infer<typeof ProviderFailoverTargetSchema>;

export const ProviderFailoverRuleSourceSchema = z.object({
  provider: AgentProviderSchema.min(1),
  model: z.string().min(1).optional(),
  serviceTier: z.string().min(1).optional(),
});
export type ProviderFailoverRuleSource = z.infer<typeof ProviderFailoverRuleSourceSchema>;

export const ProviderFailoverRuleSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().optional(),
  source: ProviderFailoverRuleSourceSchema,
  targets: z.array(ProviderFailoverTargetSchema),
});
export type ProviderFailoverRule = z.infer<typeof ProviderFailoverRuleSchema>;

/**
 * Pure structural wire/config schema for `agents.failover.manualOverride`.
 * Business validation (e.g. requiring a valid target when `enabled: true`) is enforced on server save/RPC paths.
 */
export const ProviderFailoverManualOverrideConfigSchema = z.object({
  enabled: z.boolean(),
  scope: ProviderFailoverManualOverrideScopeSchema.optional(),
  target: ProviderFailoverTargetSchema.optional(),
});
export type ProviderFailoverManualOverrideConfig = z.infer<
  typeof ProviderFailoverManualOverrideConfigSchema
>;

/**
 * Pure structural Zod schema shared by persisted `agents.failover` and mutable daemon config `failover`.
 * All fields are optional so configs remain forward-compatible and partial patches stay minimal.
 */
export const ProviderFailoverConfigSchema = z.object({
  enabled: z.boolean().optional(),
  applyToIdleSessions: z.boolean().optional(),
  inFlightPolicy: ProviderFailoverInFlightPolicySchema.optional(),
  windowMs: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.windowMs.min)
    .max(PROVIDER_FAILOVER_LIMITS.windowMs.max)
    .optional(),
  tripThreshold: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.tripThreshold.min)
    .max(PROVIDER_FAILOVER_LIMITS.tripThreshold.max)
    .optional(),
  providerTripThreshold: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.providerTripThreshold.min)
    .max(PROVIDER_FAILOVER_LIMITS.providerTripThreshold.max)
    .optional(),
  cooldownMs: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.cooldownMs.min)
    .max(PROVIDER_FAILOVER_LIMITS.cooldownMs.max)
    .optional(),
  maxCooldownMs: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.maxCooldownMs.min)
    .max(PROVIDER_FAILOVER_LIMITS.maxCooldownMs.max)
    .optional(),
  heavyRetryCount: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.heavyRetryCount.min)
    .max(PROVIDER_FAILOVER_LIMITS.heavyRetryCount.max)
    .optional(),
  heavyRetryDurationMs: z
    .number()
    .int()
    .min(PROVIDER_FAILOVER_LIMITS.heavyRetryDurationMs.min)
    .max(PROVIDER_FAILOVER_LIMITS.heavyRetryDurationMs.max)
    .optional(),
  rules: z.array(ProviderFailoverRuleSchema).optional(),
  manualOverride: ProviderFailoverManualOverrideConfigSchema.optional(),
});
export type ProviderFailoverConfig = z.infer<typeof ProviderFailoverConfigSchema>;

export interface ResolvedProviderFailoverManualOverride {
  enabled: boolean;
  scope: ProviderFailoverManualOverrideScope;
  target?: ProviderFailoverTarget;
}

export interface ResolvedProviderFailoverRule {
  id: string;
  enabled: boolean;
  source: ProviderFailoverRuleSource;
  targets: ProviderFailoverTarget[];
}

export interface ResolvedProviderFailoverConfig {
  enabled: boolean;
  applyToIdleSessions: boolean;
  inFlightPolicy: ProviderFailoverInFlightPolicy;
  windowMs: number;
  tripThreshold: number;
  providerTripThreshold: number;
  cooldownMs: number;
  maxCooldownMs: number;
  heavyRetryCount: number;
  heavyRetryDurationMs: number;
  rules: ResolvedProviderFailoverRule[];
  manualOverride: ResolvedProviderFailoverManualOverride;
}

export const DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE: Readonly<ResolvedProviderFailoverManualOverride> =
  {
    enabled: false,
    scope: "main_control_dispatches",
  };

export const DEFAULT_PROVIDER_FAILOVER_CONFIG: Readonly<ResolvedProviderFailoverConfig> = {
  enabled: false,
  applyToIdleSessions: true,
  inFlightPolicy: "defer_until_idle",
  windowMs: 3_600_000,
  tripThreshold: 5,
  providerTripThreshold: 6,
  cooldownMs: 1_800_000,
  maxCooldownMs: 14_400_000,
  heavyRetryCount: 3,
  heavyRetryDurationMs: 180_000,
  rules: [],
  manualOverride: { ...DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE },
};

export function resolveProviderFailoverManualOverride(
  manualOverride?: ProviderFailoverManualOverrideConfig,
): ResolvedProviderFailoverManualOverride {
  return {
    enabled: manualOverride?.enabled ?? DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE.enabled,
    scope: manualOverride?.scope ?? DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE.scope,
    ...(manualOverride?.target ? { target: manualOverride.target } : {}),
  };
}

function resolveProviderFailoverRule(rule: ProviderFailoverRule): ResolvedProviderFailoverRule {
  return {
    id: rule.id,
    enabled: rule.enabled ?? true,
    source: rule.source,
    targets: rule.targets,
  };
}

function mergeDefined<T extends object>(base: Readonly<T>, patch: Partial<T>): T {
  const result: T = { ...base };
  for (const key of Object.keys(patch) as Array<keyof T>) {
    const value = patch[key];
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function resolveProviderFailoverConfig(
  config?: ProviderFailoverConfig,
): ResolvedProviderFailoverConfig {
  const base: ResolvedProviderFailoverConfig = {
    ...DEFAULT_PROVIDER_FAILOVER_CONFIG,
    rules: [],
    manualOverride: { ...DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE },
  };
  if (!config) {
    return base;
  }
  const { rules, manualOverride, ...scalars } = config;
  return {
    ...mergeDefined(base, scalars),
    rules: rules ? rules.map(resolveProviderFailoverRule) : [],
    manualOverride: resolveProviderFailoverManualOverride(manualOverride),
  };
}

export const ProviderFailoverRouteRefSchema = z.object({
  provider: AgentProviderSchema.min(1),
  model: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),
});
export type ProviderFailoverRouteRef = z.infer<typeof ProviderFailoverRouteRefSchema>;

/**
 * Structured per-session failover/manual-override state attached to `AgentSnapshotPayload`
 * so the composer shows a warning only for actually affected sessions without parsing text.
 */
export const AgentProviderFailoverStateSchema = z.object({
  trigger: ProviderFailoverTriggerKindSchema,
  phase: ProviderFailoverSessionPhaseSchema,
  switchedAt: z.string(),
  from: ProviderFailoverRouteRefSchema,
  to: ProviderFailoverRouteRefSchema,
  ruleId: z.string().nullable().optional(),
  circuitKey: z.string().nullable().optional(),
  manualOverrideScope: ProviderFailoverManualOverrideScopeSchema.optional(),
  reasonCode: z.string().min(1).optional(),
});
export type AgentProviderFailoverState = z.infer<typeof AgentProviderFailoverStateSchema>;

export const ProviderFailoverAffectedAgentSchema = AgentProviderFailoverStateSchema.extend({
  agentId: z.string().min(1),
});
export type ProviderFailoverAffectedAgent = z.infer<typeof ProviderFailoverAffectedAgentSchema>;

export const ProviderFailoverRecentEventSchema = z.object({
  occurredAt: z.string(),
  weight: z.number().nonnegative(),
  kind: z.string().min(1),
  agentId: z.string().optional(),
  retryCount: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type ProviderFailoverRecentEvent = z.infer<typeof ProviderFailoverRecentEventSchema>;

export const ProviderFailoverCircuitEntrySchema = z.object({
  key: z.string().min(1),
  scope: ProviderFailoverCircuitEntryScopeSchema,
  provider: AgentProviderSchema.min(1),
  model: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(),
  ruleId: z.string().nullable().optional(),
  state: ProviderFailoverCircuitStateSchema,
  score: z.number().nonnegative(),
  threshold: z.number().int().positive(),
  eventCount: z.number().int().nonnegative(),
  reconnectCount: z.number().int().nonnegative().optional(),
  lastEventAt: z.string().nullable().optional(),
  openedAt: z.string().nullable().optional(),
  cooldownUntil: z.string().nullable().optional(),
  escalationCount: z.number().int().nonnegative().optional(),
  activeTarget: ProviderFailoverTargetSchema.nullable().optional(),
  recentEvents: z.array(ProviderFailoverRecentEventSchema).optional(),
});
export type ProviderFailoverCircuitEntry = z.infer<typeof ProviderFailoverCircuitEntrySchema>;

export const ProviderFailoverManualOverrideStatusSchema = z.object({
  enabled: z.boolean(),
  active: z.boolean(),
  scope: ProviderFailoverManualOverrideScopeSchema,
  target: ProviderFailoverTargetSchema.nullable(),
  updatedAt: z.string().nullable().optional(),
});
export type ProviderFailoverManualOverrideStatus = z.infer<
  typeof ProviderFailoverManualOverrideStatusSchema
>;

export const ProviderFailoverStatusSchema = z.object({
  enabled: z.boolean(),
  windowMs: z.number().int().positive(),
  manualOverride: ProviderFailoverManualOverrideStatusSchema,
  circuits: z.array(ProviderFailoverCircuitEntrySchema),
  affectedAgents: z.array(ProviderFailoverAffectedAgentSchema).optional(),
  updatedAt: z.string(),
});
export type ProviderFailoverStatus = z.infer<typeof ProviderFailoverStatusSchema>;

export const ProviderFailoverGetStatusRequestSchema = z.object({
  type: z.literal("provider.failover.get_status.request"),
  requestId: z.string(),
});
export type ProviderFailoverGetStatusRequest = z.infer<
  typeof ProviderFailoverGetStatusRequestSchema
>;

export const ProviderFailoverGetStatusResponsePayloadSchema = z.object({
  requestId: z.string(),
  status: ProviderFailoverStatusSchema.nullable(),
  error: z.string().nullable(),
});
export type ProviderFailoverGetStatusResponsePayload = z.infer<
  typeof ProviderFailoverGetStatusResponsePayloadSchema
>;

export const ProviderFailoverGetStatusResponseSchema = z.object({
  type: z.literal("provider.failover.get_status.response"),
  payload: ProviderFailoverGetStatusResponsePayloadSchema,
});
export type ProviderFailoverGetStatusResponse = z.infer<
  typeof ProviderFailoverGetStatusResponseSchema
>;

export const ProviderFailoverResetCircuitRequestSchema = z.object({
  type: z.literal("provider.failover.reset_circuit.request"),
  requestId: z.string(),
  scope: ProviderFailoverResetScopeSchema.optional(),
  key: z.string().min(1).optional(),
  provider: AgentProviderSchema.min(1).optional(),
  ruleId: z.string().min(1).optional(),
  /** Defaults to false: resetting circuits stays independent from disabling manual override unless opted in. */
  clearManualOverride: z.boolean().optional(),
});
export type ProviderFailoverResetCircuitRequest = z.infer<
  typeof ProviderFailoverResetCircuitRequestSchema
>;

export const ProviderFailoverResetCircuitResponsePayloadSchema = z.object({
  requestId: z.string(),
  resetKeys: z.array(z.string()),
  status: ProviderFailoverStatusSchema.nullable(),
  error: z.string().nullable(),
});
export type ProviderFailoverResetCircuitResponsePayload = z.infer<
  typeof ProviderFailoverResetCircuitResponsePayloadSchema
>;

export const ProviderFailoverResetCircuitResponseSchema = z.object({
  type: z.literal("provider.failover.reset_circuit.response"),
  payload: ProviderFailoverResetCircuitResponsePayloadSchema,
});
export type ProviderFailoverResetCircuitResponse = z.infer<
  typeof ProviderFailoverResetCircuitResponseSchema
>;

export const ProviderFailoverSetManualOverrideRequestSchema = z.object({
  type: z.literal("provider.failover.set_manual_override.request"),
  requestId: z.string(),
  enabled: z.boolean(),
  scope: ProviderFailoverManualOverrideScopeSchema.optional(),
  /** Provide a target to set it, omit to preserve the stored target, or pass null to clear it. */
  target: ProviderFailoverTargetSchema.nullable().optional(),
});
export type ProviderFailoverSetManualOverrideRequest = z.infer<
  typeof ProviderFailoverSetManualOverrideRequestSchema
>;

export const ProviderFailoverSetManualOverrideResponsePayloadSchema = z.object({
  requestId: z.string(),
  manualOverride: ProviderFailoverManualOverrideStatusSchema.nullable(),
  status: ProviderFailoverStatusSchema.nullable(),
  error: z.string().nullable(),
});
export type ProviderFailoverSetManualOverrideResponsePayload = z.infer<
  typeof ProviderFailoverSetManualOverrideResponsePayloadSchema
>;

export const ProviderFailoverSetManualOverrideResponseSchema = z.object({
  type: z.literal("provider.failover.set_manual_override.response"),
  payload: ProviderFailoverSetManualOverrideResponsePayloadSchema,
});
export type ProviderFailoverSetManualOverrideResponse = z.infer<
  typeof ProviderFailoverSetManualOverrideResponseSchema
>;

// Event push delivered through session.events.set_subscription; it has no .request/.response pair.
export const ProviderFailoverStatusChangedMessageSchema = z.object({
  type: z.literal("provider.failover.status_changed"),
  payload: z.object({
    subscriptionId: z.string().optional(),
    status: ProviderFailoverStatusSchema,
  }),
});
export type ProviderFailoverStatusChangedMessage = z.infer<
  typeof ProviderFailoverStatusChangedMessageSchema
>;

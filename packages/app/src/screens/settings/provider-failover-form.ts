import {
  DEFAULT_PROVIDER_FAILOVER_CONFIG,
  PROVIDER_FAILOVER_LIMITS,
  resolveProviderFailoverConfig,
  type ProviderFailoverConfig,
  type ProviderFailoverRouteRef,
  type ProviderFailoverRule,
  type ProviderFailoverTarget,
} from "@getpaseo/protocol/provider-failover";
import type { AgentProfile } from "@getpaseo/protocol/messages";

const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60_000;

export const PROVIDER_FAILOVER_FRIENDLY_LIMITS = {
  windowMinutes: {
    min: Math.round(PROVIDER_FAILOVER_LIMITS.windowMs.min / MS_PER_MINUTE),
    max: Math.round(PROVIDER_FAILOVER_LIMITS.windowMs.max / MS_PER_MINUTE),
  },
  tripThreshold: PROVIDER_FAILOVER_LIMITS.tripThreshold,
  providerTripThreshold: PROVIDER_FAILOVER_LIMITS.providerTripThreshold,
  cooldownMinutes: {
    min: Math.round(PROVIDER_FAILOVER_LIMITS.cooldownMs.min / MS_PER_MINUTE),
    max: Math.round(PROVIDER_FAILOVER_LIMITS.cooldownMs.max / MS_PER_MINUTE),
  },
  maxCooldownMinutes: {
    min: Math.round(PROVIDER_FAILOVER_LIMITS.maxCooldownMs.min / MS_PER_MINUTE),
    max: Math.round(PROVIDER_FAILOVER_LIMITS.maxCooldownMs.max / MS_PER_MINUTE),
  },
  heavyRetryCount: PROVIDER_FAILOVER_LIMITS.heavyRetryCount,
  heavyRetryDurationSeconds: {
    min: Math.round(PROVIDER_FAILOVER_LIMITS.heavyRetryDurationMs.min / MS_PER_SECOND),
    max: Math.round(PROVIDER_FAILOVER_LIMITS.heavyRetryDurationMs.max / MS_PER_SECOND),
  },
} as const;

export type ProviderFailoverTargetDraft =
  | { key: string; kind: "profile"; profileId: string }
  | {
      key: string;
      kind: "model";
      provider: string;
      model: string;
      thinkingOptionId: string;
      options?: Record<string, unknown>;
    };

export interface ProviderFailoverRuleDraft {
  id: string;
  enabled: boolean;
  sourceProvider: string;
  sourceModel: string;
  sourceServiceTier: string;
  targets: ProviderFailoverTargetDraft[];
}

export interface ProviderFailoverFormDraft {
  enabled: boolean;
  applyToIdleSessions: boolean;
  windowMinutes: string;
  tripThreshold: string;
  providerTripThreshold: string;
  cooldownMinutes: string;
  maxCooldownMinutes: string;
  heavyRetryCount: string;
  heavyRetryDurationSeconds: string;
  rules: ProviderFailoverRuleDraft[];
}

export type ThresholdFieldKey =
  | "windowMinutes"
  | "tripThreshold"
  | "providerTripThreshold"
  | "cooldownMinutes"
  | "maxCooldownMinutes"
  | "heavyRetryCount"
  | "heavyRetryDurationSeconds";

export type FieldValidationCode =
  | { code: "integerRequired" }
  | { code: "outOfRange"; min: number; max: number }
  | { code: "maxCooldownBelowCooldown" };

export interface RuleValidationError {
  duplicateId?: "duplicateRuleId";
  sourceProvider?: "sourceProviderRequired";
  targets?: "targetsRequired" | "targetInvalid";
}

export interface ProviderFailoverValidationErrors {
  fields: Partial<Record<ThresholdFieldKey, FieldValidationCode>>;
  rules: Record<string, RuleValidationError>;
}

export type ProviderFailoverValidationResult =
  | {
      valid: true;
      value: Omit<ProviderFailoverConfig, "manualOverride">;
      errors: ProviderFailoverValidationErrors;
    }
  | {
      valid: false;
      errors: ProviderFailoverValidationErrors;
    };

function generateUniqueId(prefix: string, existingIds: ReadonlySet<string>): string {
  const prefixPattern = new RegExp(`^${prefix}-(\\d+)$`);
  let maxNumber = 0;
  for (const id of existingIds) {
    const match = prefixPattern.exec(id);
    if (match) {
      const parsed = Number.parseInt(match[1] ?? "0", 10);
      if (Number.isSafeInteger(parsed) && parsed > maxNumber) {
        maxNumber = parsed;
      }
    }
  }
  let candidateIndex = maxNumber + 1;
  let candidate = `${prefix}-${candidateIndex}`;
  while (existingIds.has(candidate)) {
    candidateIndex += 1;
    candidate = `${prefix}-${candidateIndex}`;
  }
  return candidate;
}

function toTargetDraft(target: ProviderFailoverTarget, index: number): ProviderFailoverTargetDraft {
  if (target.kind === "profile") {
    return {
      key: `target-${index + 1}`,
      kind: "profile",
      profileId: target.profileId,
    };
  }
  return {
    key: `target-${index + 1}`,
    kind: "model",
    provider: target.provider,
    model: target.model ?? "",
    thinkingOptionId: target.thinkingOptionId ?? "",
    ...(target.options ? { options: target.options } : {}),
  };
}

export function createProviderFailoverDraft(
  config?: ProviderFailoverConfig,
): ProviderFailoverFormDraft {
  const resolved = resolveProviderFailoverConfig(config);
  return {
    enabled: resolved.enabled,
    applyToIdleSessions: resolved.applyToIdleSessions,
    windowMinutes: String(Math.round(resolved.windowMs / MS_PER_MINUTE)),
    tripThreshold: String(resolved.tripThreshold),
    providerTripThreshold: String(resolved.providerTripThreshold),
    cooldownMinutes: String(Math.round(resolved.cooldownMs / MS_PER_MINUTE)),
    maxCooldownMinutes: String(Math.round(resolved.maxCooldownMs / MS_PER_MINUTE)),
    heavyRetryCount: String(resolved.heavyRetryCount),
    heavyRetryDurationSeconds: String(Math.round(resolved.heavyRetryDurationMs / MS_PER_SECOND)),
    rules: resolved.rules.map((rule) => ({
      id: rule.id,
      enabled: rule.enabled,
      sourceProvider: rule.source.provider,
      sourceModel: rule.source.model ?? "",
      sourceServiceTier: rule.source.serviceTier ?? "",
      targets: rule.targets.map((target, index) => toTargetDraft(target, index)),
    })),
  };
}

export function restoreProviderFailoverDefaults(
  draft: ProviderFailoverFormDraft,
): ProviderFailoverFormDraft {
  const defaults = createProviderFailoverDraft(DEFAULT_PROVIDER_FAILOVER_CONFIG);
  return {
    ...defaults,
    rules: draft.rules,
  };
}

function parseIntegerField(
  raw: string,
  limits: { min: number; max: number },
): { ok: true; value: number } | { ok: false; error: FieldValidationCode } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, error: { code: "integerRequired" } };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    return { ok: false, error: { code: "integerRequired" } };
  }
  if (parsed < limits.min || parsed > limits.max) {
    return { ok: false, error: { code: "outOfRange", min: limits.min, max: limits.max } };
  }
  return { ok: true, value: parsed };
}

function serializeTargetDraft(draft: ProviderFailoverTargetDraft): ProviderFailoverTarget | null {
  if (draft.kind === "profile") {
    const profileId = draft.profileId.trim();
    if (!profileId) {
      return null;
    }
    return { kind: "profile", profileId };
  }
  const provider = draft.provider.trim();
  if (!provider) {
    return null;
  }
  const model = draft.model.trim();
  const thinkingOptionId = draft.thinkingOptionId.trim();
  return {
    kind: "model",
    provider,
    ...(model ? { model } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(draft.options ? { options: draft.options } : {}),
  };
}

interface ParsedThresholds {
  windowMinutes: number;
  tripThreshold: number;
  providerTripThreshold: number;
  cooldownMinutes: number;
  maxCooldownMinutes: number;
  heavyRetryCount: number;
  heavyRetryDurationSeconds: number;
}

const THRESHOLD_KEYS: readonly ThresholdFieldKey[] = [
  "windowMinutes",
  "tripThreshold",
  "providerTripThreshold",
  "cooldownMinutes",
  "maxCooldownMinutes",
  "heavyRetryCount",
  "heavyRetryDurationSeconds",
];

function validateThresholdFields(draft: ProviderFailoverFormDraft): {
  parsed: ParsedThresholds | null;
  errors: Partial<Record<ThresholdFieldKey, FieldValidationCode>>;
} {
  const partial: Partial<ParsedThresholds> = {};
  const errors: Partial<Record<ThresholdFieldKey, FieldValidationCode>> = {};

  for (const key of THRESHOLD_KEYS) {
    const result = parseIntegerField(draft[key], PROVIDER_FAILOVER_FRIENDLY_LIMITS[key]);
    if (result.ok) {
      partial[key] = result.value;
    } else {
      errors[key] = result.error;
    }
  }

  if (
    partial.cooldownMinutes !== undefined &&
    partial.maxCooldownMinutes !== undefined &&
    partial.maxCooldownMinutes < partial.cooldownMinutes
  ) {
    errors.maxCooldownMinutes = { code: "maxCooldownBelowCooldown" };
  }

  if (Object.keys(errors).length > 0) {
    return { parsed: null, errors };
  }

  return { parsed: partial as ParsedThresholds, errors };
}

function validateFailoverRule(
  rule: ProviderFailoverRuleDraft,
  isDuplicateId: boolean,
): {
  serialized: ProviderFailoverRule | null;
  error: RuleValidationError | null;
} {
  const error: RuleValidationError = {};
  if (isDuplicateId) {
    error.duplicateId = "duplicateRuleId";
  }
  const sourceProvider = rule.sourceProvider.trim();
  if (!sourceProvider) {
    error.sourceProvider = "sourceProviderRequired";
  }

  const targets: ProviderFailoverTarget[] = [];
  if (rule.targets.length === 0) {
    error.targets = "targetsRequired";
  } else {
    for (const targetDraft of rule.targets) {
      const serialized = serializeTargetDraft(targetDraft);
      if (!serialized) {
        error.targets = "targetInvalid";
        break;
      }
      targets.push(serialized);
    }
  }

  if (error.duplicateId || error.sourceProvider || error.targets) {
    return { serialized: null, error };
  }

  const sourceModel = rule.sourceModel.trim();
  const sourceServiceTier = rule.sourceServiceTier.trim();
  return {
    serialized: {
      id: rule.id,
      enabled: rule.enabled,
      source: {
        provider: sourceProvider,
        ...(sourceModel ? { model: sourceModel } : {}),
        ...(sourceServiceTier ? { serviceTier: sourceServiceTier } : {}),
      },
      targets,
    },
    error: null,
  };
}

export function validateProviderFailoverDraft(
  draft: ProviderFailoverFormDraft,
): ProviderFailoverValidationResult {
  const { parsed, errors: fieldErrors } = validateThresholdFields(draft);
  const ruleErrors: Record<string, RuleValidationError> = {};
  const serializedRules: ProviderFailoverRule[] = [];
  const seenRuleIds = new Set<string>();

  for (const rule of draft.rules) {
    const isDuplicate = seenRuleIds.has(rule.id);
    seenRuleIds.add(rule.id);
    const result = validateFailoverRule(rule, isDuplicate);
    if (result.error) {
      ruleErrors[rule.id] = { ...ruleErrors[rule.id], ...result.error };
    } else if (result.serialized) {
      serializedRules.push(result.serialized);
    }
  }

  const errors: ProviderFailoverValidationErrors = { fields: fieldErrors, rules: ruleErrors };
  if (!parsed || Object.keys(ruleErrors).length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors,
    value: {
      enabled: draft.enabled,
      applyToIdleSessions: draft.applyToIdleSessions,
      inFlightPolicy: "defer_until_idle",
      windowMs: parsed.windowMinutes * MS_PER_MINUTE,
      tripThreshold: parsed.tripThreshold,
      providerTripThreshold: parsed.providerTripThreshold,
      cooldownMs: parsed.cooldownMinutes * MS_PER_MINUTE,
      maxCooldownMs: parsed.maxCooldownMinutes * MS_PER_MINUTE,
      heavyRetryCount: parsed.heavyRetryCount,
      heavyRetryDurationMs: parsed.heavyRetryDurationSeconds * MS_PER_SECOND,
      rules: serializedRules,
    },
  };
}

export function addFailoverRule(
  draft: ProviderFailoverFormDraft,
  seed: { sourceProvider?: string; defaultTarget?: ProviderFailoverTargetDraft } = {},
): ProviderFailoverFormDraft {
  const existingIds = new Set(draft.rules.map((rule) => rule.id));
  const newRule: ProviderFailoverRuleDraft = {
    id: generateUniqueId("rule", existingIds),
    enabled: true,
    sourceProvider: seed.sourceProvider ?? "",
    sourceModel: "",
    sourceServiceTier: "",
    targets: seed.defaultTarget ? [seed.defaultTarget] : [],
  };
  return {
    ...draft,
    rules: [...draft.rules, newRule],
  };
}

export function updateFailoverRule(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
  patch: Partial<Omit<ProviderFailoverRuleDraft, "id">>,
): ProviderFailoverFormDraft {
  return {
    ...draft,
    rules: draft.rules.map((rule) => (rule.id === ruleId ? { ...rule, ...patch } : rule)),
  };
}

export function removeFailoverRule(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
): ProviderFailoverFormDraft {
  return {
    ...draft,
    rules: draft.rules.filter((rule) => rule.id !== ruleId),
  };
}

function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= items.length ||
    toIndex < 0 ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

export function moveFailoverRule(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
  direction: "up" | "down",
): ProviderFailoverFormDraft {
  const index = draft.rules.findIndex((rule) => rule.id === ruleId);
  if (index < 0) return draft;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  return {
    ...draft,
    rules: moveItem(draft.rules, index, targetIndex),
  };
}

export function addFailoverTarget(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
  target:
    | { kind: "profile"; profileId?: string }
    | {
        kind: "model";
        provider?: string;
        model?: string;
        thinkingOptionId?: string;
        options?: Record<string, unknown>;
      },
): ProviderFailoverFormDraft {
  return {
    ...draft,
    rules: draft.rules.map((rule) => {
      if (rule.id !== ruleId) return rule;
      const existingKeys = new Set(rule.targets.map((entry) => entry.key));
      const key = generateUniqueId("target", existingKeys);
      const nextTarget: ProviderFailoverTargetDraft =
        target.kind === "profile"
          ? {
              key,
              kind: "profile",
              profileId: target.profileId ?? "",
            }
          : {
              key,
              kind: "model",
              provider: target.provider ?? "",
              model: target.model ?? "",
              thinkingOptionId: target.thinkingOptionId ?? "",
              ...(target.options ? { options: target.options } : {}),
            };
      return { ...rule, targets: [...rule.targets, nextTarget] };
    }),
  };
}

export function updateFailoverTarget(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
  targetKey: string,
  updater: (current: ProviderFailoverTargetDraft) => ProviderFailoverTargetDraft,
): ProviderFailoverFormDraft {
  return {
    ...draft,
    rules: draft.rules.map((rule) =>
      rule.id === ruleId
        ? {
            ...rule,
            targets: rule.targets.map((target) =>
              target.key === targetKey ? updater(target) : target,
            ),
          }
        : rule,
    ),
  };
}

/**
 * Updates a model target's provider/model while preserving `thinkingOptionId` and `options`
 * only when the provider and model remain unchanged; switching clears stale provider-specific params.
 */
export function selectFailoverModelTarget(
  current: ProviderFailoverTargetDraft,
  nextProvider: string,
  nextModel: string,
): ProviderFailoverTargetDraft {
  const sameModel =
    current.kind === "model" && current.provider === nextProvider && current.model === nextModel;
  return {
    key: current.key,
    kind: "model",
    provider: nextProvider,
    model: nextModel,
    thinkingOptionId: sameModel ? current.thinkingOptionId : "",
    ...(sameModel && current.options ? { options: current.options } : {}),
  };
}

export function removeFailoverTarget(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
  targetKey: string,
): ProviderFailoverFormDraft {
  return {
    ...draft,
    rules: draft.rules.map((rule) =>
      rule.id === ruleId
        ? { ...rule, targets: rule.targets.filter((target) => target.key !== targetKey) }
        : rule,
    ),
  };
}

export function moveFailoverTarget(
  draft: ProviderFailoverFormDraft,
  ruleId: string,
  targetKey: string,
  direction: "up" | "down",
): ProviderFailoverFormDraft {
  return {
    ...draft,
    rules: draft.rules.map((rule) => {
      if (rule.id !== ruleId) return rule;
      const index = rule.targets.findIndex((target) => target.key === targetKey);
      if (index < 0) return rule;
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      return {
        ...rule,
        targets: moveItem(rule.targets, index, targetIndex),
      };
    }),
  };
}

export interface ProviderLabelLookup {
  provider: string;
  label?: string;
  models?: readonly { id: string; label?: string }[];
}

export function formatFailoverTargetLabel(
  target: ProviderFailoverTarget | null | undefined,
  profiles?: readonly Pick<AgentProfile, "id" | "name">[] | null,
  providers?: readonly ProviderLabelLookup[] | null,
): string {
  if (!target) {
    return "";
  }
  if (target.kind === "profile") {
    const profile = profiles?.find((entry) => entry.id === target.profileId);
    return profile?.name ?? target.profileId;
  }
  const providerEntry = providers?.find((entry) => entry.provider === target.provider);
  const providerLabel = providerEntry?.label ?? target.provider;
  if (!target.model) {
    return providerLabel;
  }
  const modelEntry = providerEntry?.models?.find((entry) => entry.id === target.model);
  const modelLabel = modelEntry?.label ?? target.model;
  return `${providerLabel} · ${modelLabel}`;
}

export function formatFailoverRouteRefLabel(
  ref: ProviderFailoverRouteRef | null | undefined,
  profiles?: readonly Pick<AgentProfile, "id" | "name">[] | null,
  providers?: readonly ProviderLabelLookup[] | null,
): string {
  if (!ref) {
    return "";
  }
  if (ref.profileId) {
    const profile = profiles?.find((entry) => entry.id === ref.profileId);
    if (profile?.name) {
      return profile.name;
    }
  }
  const providerEntry = providers?.find((entry) => entry.provider === ref.provider);
  const providerLabel = providerEntry?.label ?? ref.provider;
  if (!ref.model) {
    return providerLabel;
  }
  const modelEntry = providerEntry?.models?.find((entry) => entry.id === ref.model);
  const modelLabel = modelEntry?.label ?? ref.model;
  return `${providerLabel} · ${modelLabel}`;
}

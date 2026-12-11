import { isDeepStrictEqual } from "node:util";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { resolveInheritedHierarchyMode } from "../hierarchy-policy.js";
import type { AgentMode } from "../agent-sdk-types.js";
import type { ResolvedFailoverTarget } from "./failover-service.js";

export const FAILOVER_CHILD_PERMISSION_OPTIONS = new Set([
  "sandbox_mode",
  "sandbox_workspace_write",
  "approval_policy",
  "approvals_reviewer",
  "disallowedTools",
  "allowedTools",
  "permission",
  "mainControlReadOnly",
  "auto_accept",
]);

const PEER_ALLOWED_EXPLICIT_MODES = new Set(["read-only", "plan"]);
const EDIT_AUTO_APPROVE_MODES = new Set(["acceptEdits", "accept-edits"]);
const ELEVATED_INTERACTIVE_MODES = new Set([
  "full-access",
  "bypassPermissions",
  "acceptEdits",
  "accept-edits",
  "auto-accept",
  "yolo",
]);
const STANDARD_INTERACTIVE_MODES = new Set(["auto", "default", "build", "agent", "always-ask"]);

export type FailoverPermissionDecisionReason =
  | "admitted"
  | "clamped_mode"
  | "clamped_read_only"
  | "project_main_codex_only"
  | "peer_read_only_disallowed_target"
  | "peer_read_only_unsupported_target"
  | "missing_parent_ceiling"
  | "elevated_target_options"
  | "mode_clamp_disabled"
  | "no_safe_read_only_mode"
  | "no_safe_interactive_mode"
  | "unsupported_target_mode"
  | "unmappable_restricted_ceiling"
  | "disallowed_child_permission_option";

export type FailoverPermissionCeilingSource =
  | "project_main"
  | "peer_read_only"
  | "parent"
  | "session";

export interface FailoverPermissionAdmissionResult {
  admitted: ResolvedFailoverTarget | null;
  reason: FailoverPermissionDecisionReason;
  clampedFromMode?: string;
  clampedToMode?: string;
  ceilingSource?: FailoverPermissionCeilingSource;
}

export interface FailoverPermissionCeiling {
  provider: string;
  adapter: string;
  modeId?: string | null;
  labels?: Record<string, string>;
  availableModes?: readonly AgentMode[];
  options?: ProviderOptions | null;
  /** When true (e.g. unattended scheduled sessions), omitted mode defaults to unrestricted unless restricted options exist. */
  unattended?: boolean;
}

export interface FailoverPermissionAdmissionInput {
  target: ResolvedFailoverTarget;
  targetAdapter: string;
  targetAvailableModes?: readonly AgentMode[];
  targetAvailableModeIds?: ReadonlySet<string>;
  targetDefaultModeId?: string | null;
  projectMainReadOnly?: boolean;
  peerReadOnly?: boolean;
  /** True when the session belongs to a parent hierarchy (even if the parent record cannot be loaded). */
  hasParentHierarchy?: boolean;
  parentCeiling?: FailoverPermissionCeiling | null;
  sessionCeiling?: FailoverPermissionCeiling | null;
  /**
   * True when the target's `modeId` came from a failover profile (rather than explicit user request)
   * and may be clamped down to a safe ceiling mode instead of rejecting.
   */
  allowSameAdapterModeClamp?: boolean;
}

export function isUnrestrictedFailoverOption(key: string, value: unknown): boolean {
  switch (key) {
    case "sandbox_mode":
      return value === "danger-full-access";
    case "approval_policy":
      return value === "never";
    case "auto_accept":
      return value === true;
    case "mainControlReadOnly":
      return value === false;
    default:
      return false;
  }
}

export function maySetFailoverChildPermission(
  key: string,
  value: unknown,
  inherited: unknown,
  parentMode: string | null | undefined,
  unrestricted: boolean,
): boolean {
  if (isDeepStrictEqual(value, inherited)) return true;
  if (inherited === undefined && unrestricted) return true;
  switch (key) {
    case "sandbox_mode":
      if (value === "read-only") return true;
      if (inherited === "read-only" || parentMode === "read-only" || parentMode === "plan") {
        return false;
      }
      return value === "workspace-write";
    case "approval_policy":
      return value === "untrusted" || (inherited === "never" && value === "on-request");
    case "disallowedTools":
      return (
        Array.isArray(value) &&
        (inherited === undefined ||
          (Array.isArray(inherited) && inherited.every((tool) => value.includes(tool))))
      );
    case "allowedTools":
      return (
        Array.isArray(value) &&
        value.every((tool) => Array.isArray(inherited) && inherited.includes(tool))
      );
    case "auto_accept":
      return value === false;
    case "mainControlReadOnly":
      return value === true;
    default:
      return false;
  }
}

export function isFailoverPeerModeDisallowed(modeId: unknown): boolean {
  if (typeof modeId !== "string") return false;
  const trimmed = modeId.trim().toLowerCase();
  if (!trimmed) return false;
  return !PEER_ALLOWED_EXPLICIT_MODES.has(trimmed);
}

export function hasFailoverPeerDisallowedOptions(optionsRecord: unknown): boolean {
  if (!optionsRecord || typeof optionsRecord !== "object") return false;
  const record = optionsRecord as Record<string, unknown>;
  if (record.sandbox_mode !== undefined && record.sandbox_mode !== "read-only") return true;
  if (record.mainControlReadOnly === false) return true;
  if (record.auto_accept === true) return true;
  if (record.disallowedTools !== undefined || record.permission !== undefined) return true;
  return false;
}

export function buildFailoverReadOnlyProviderOptions(
  adapter: string | null | undefined,
  existing: ProviderOptions | undefined,
): { supported: boolean; providerOptions?: ProviderOptions } {
  switch (adapter) {
    case "codex":
      return {
        supported: true,
        providerOptions: { ...existing, sandbox_mode: "read-only", approval_policy: "never" },
      };
    case "claude":
      return {
        supported: true,
        providerOptions: {
          ...existing,
          disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"],
        },
      };
    case "opencode":
      return {
        supported: true,
        providerOptions: {
          ...existing,
          permission: { edit: "deny", write: "deny", bash: "deny" },
        },
      };
    case "pi":
      return {
        supported: true,
        providerOptions: { ...existing, mainControlReadOnly: true },
      };
    default:
      return { supported: false, providerOptions: existing };
  }
}

export function pickFailoverReadOnlyMode(
  explicitMode: string | undefined,
  availableModeIds: ReadonlySet<string>,
  adapter: string | null | undefined,
): string | undefined {
  if (explicitMode) {
    if (availableModeIds.size > 0 && !availableModeIds.has(explicitMode)) {
      return undefined;
    }
    return explicitMode;
  }
  for (const candidate of ["read-only", "plan", "always-ask", "default"]) {
    if (availableModeIds.has(candidate)) return candidate;
  }
  if (availableModeIds.size === 0) {
    if (adapter === "codex") return "read-only";
    if (adapter === "claude") return "plan";
  }
  return undefined;
}

function extractPermissionOptions(options: ProviderOptions | null | undefined): ProviderOptions {
  if (!options) return {};
  const result: ProviderOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (FAILOVER_CHILD_PERMISSION_OPTIONS.has(key) && value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function stripPermissionOptions(options: ProviderOptions | undefined): ProviderOptions | undefined {
  if (!options) return undefined;
  const result: ProviderOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (!FAILOVER_CHILD_PERMISSION_OPTIONS.has(key)) {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function isFailoverCeilingUnrestricted(ceiling: FailoverPermissionCeiling): boolean {
  const effectiveMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  const inherited = extractPermissionOptions(ceiling.options);
  const hasRestrictedOptions = Object.entries(inherited).some(
    ([key, value]) => !isUnrestrictedFailoverOption(key, value),
  );
  if (hasRestrictedOptions) return false;
  if (ceiling.unattended) return true;
  if (effectiveMode) {
    if (effectiveMode === "full-access" || effectiveMode === "bypassPermissions") return true;
    return Boolean(
      ceiling.availableModes?.some((mode) => mode.id === effectiveMode && mode.isUnattended),
    );
  }
  if (inherited.auto_accept === true) return true;
  if (inherited.sandbox_mode === "danger-full-access" && inherited.approval_policy === "never") {
    return true;
  }
  return false;
}

function isStandardInteractiveOption(key: string, value: unknown): boolean {
  if (key === "sandbox_mode") return value === "workspace-write";
  if (key === "approval_policy") return value === "on-request" || value === "on-failure";
  if (key === "auto_accept") return value === false;
  return false;
}

function isStandardInteractiveCeiling(ceiling: FailoverPermissionCeiling): boolean {
  const effectiveMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  const inherited = extractPermissionOptions(ceiling.options);
  for (const [key, value] of Object.entries(inherited)) {
    if (!isStandardInteractiveOption(key, value)) {
      return false;
    }
  }
  if (!effectiveMode) return true;
  if (STANDARD_INTERACTIVE_MODES.has(effectiveMode)) return true;
  if (EDIT_AUTO_APPROVE_MODES.has(effectiveMode)) return true;
  return Boolean(
    ceiling.availableModes?.some(
      (mode) =>
        mode.id === effectiveMode &&
        !mode.isUnattended &&
        !PEER_ALLOWED_EXPLICIT_MODES.has(mode.id),
    ),
  );
}

function isElevatedTargetMode(
  modeId: string | undefined,
  targetAvailableModes: readonly AgentMode[] | undefined,
): boolean {
  if (!modeId) return false;
  if (ELEVATED_INTERACTIVE_MODES.has(modeId)) return true;
  return Boolean(targetAvailableModes?.some((mode) => mode.id === modeId && mode.isUnattended));
}

function isOmittedTargetModeElevated(params: {
  targetAdapter: string;
  targetDefaultModeId?: string | null;
  targetAvailableModes: readonly AgentMode[] | undefined;
}): boolean {
  if (params.targetDefaultModeId) {
    return isElevatedTargetMode(params.targetDefaultModeId, params.targetAvailableModes);
  }
  if (params.targetAdapter === "antigravity") {
    return true;
  }
  return Boolean(
    params.targetAvailableModes &&
    params.targetAvailableModes.length > 0 &&
    params.targetAvailableModes.every((mode) => mode.isUnattended),
  );
}

function hasElevatedTargetPermissionOptions(options: ProviderOptions | undefined): boolean {
  if (!options) return false;
  for (const [key, value] of Object.entries(options)) {
    if (FAILOVER_CHILD_PERMISSION_OPTIONS.has(key) && isUnrestrictedFailoverOption(key, value)) {
      return true;
    }
  }
  return false;
}

function defaultInteractiveModeForAdapter(
  targetAdapter: string,
  sourceAllowsAutoEdit: boolean,
): string | null {
  switch (targetAdapter) {
    case "claude":
      return sourceAllowsAutoEdit ? "acceptEdits" : "default";
    case "codex":
      return "auto";
    case "opencode":
      return "build";
    case "antigravity":
      return "default";
    default:
      return null;
  }
}

function preferredInteractiveModesForAdapter(
  targetAdapter: string,
  sourceAllowsAutoEdit: boolean,
): readonly string[] {
  switch (targetAdapter) {
    case "claude":
      return sourceAllowsAutoEdit ? ["acceptEdits", "default"] : ["default"];
    case "codex":
      return ["auto"];
    case "opencode":
      return ["build", "default"];
    case "antigravity":
      return sourceAllowsAutoEdit ? ["accept-edits", "default"] : ["default"];
    default:
      return sourceAllowsAutoEdit
        ? ["accept-edits", "acceptEdits", "default", "auto", "build", "agent"]
        : ["default", "auto", "build", "agent"];
  }
}

function pickSafeInteractiveTargetMode(
  targetAdapter: string,
  targetAvailableModes: readonly AgentMode[] | undefined,
  targetAvailableModeIds: ReadonlySet<string>,
  sourceAllowsAutoEdit = false,
): string | null {
  const preferred = preferredInteractiveModesForAdapter(targetAdapter, sourceAllowsAutoEdit);
  for (const candidate of preferred) {
    const modeRecord = targetAvailableModes?.find((mode) => mode.id === candidate);
    if (modeRecord?.isUnattended) continue;
    if (modeRecord || targetAvailableModeIds.has(candidate)) return candidate;
  }
  if (targetAvailableModes && targetAvailableModes.length > 0) {
    const fallback = targetAvailableModes.find(
      (mode) =>
        !mode.isUnattended &&
        !ELEVATED_INTERACTIVE_MODES.has(mode.id) &&
        !PEER_ALLOWED_EXPLICIT_MODES.has(mode.id),
    );
    return fallback?.id ?? null;
  }
  if (targetAvailableModeIds.size === 0) {
    return defaultInteractiveModeForAdapter(targetAdapter, sourceAllowsAutoEdit);
  }
  return null;
}

function clampInteractiveTargetMode(params: {
  target: ResolvedFailoverTarget;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  targetDefaultModeId?: string | null;
  sourceAllowsAutoEdit: boolean;
  ceilingSource: FailoverPermissionCeilingSource;
  allowEmptyFallback: boolean;
}): FailoverPermissionAdmissionResult {
  const safeModeId = pickSafeInteractiveTargetMode(
    params.targetAdapter,
    params.targetAvailableModes,
    params.targetAvailableModeIds,
    params.sourceAllowsAutoEdit,
  );
  if (!safeModeId) {
    if (params.allowEmptyFallback && !params.targetAvailableModes?.length) {
      return { admitted: params.target, reason: "admitted" };
    }
    return {
      admitted: null,
      reason: "no_safe_interactive_mode",
      ceilingSource: params.ceilingSource,
    };
  }
  const clampedFromMode = params.target.modeId ?? params.targetDefaultModeId ?? undefined;
  return {
    admitted: { ...params.target, modeId: safeModeId },
    reason: "clamped_mode",
    ...(clampedFromMode !== undefined ? { clampedFromMode } : {}),
    clampedToMode: safeModeId,
    ceilingSource: params.ceilingSource,
  };
}

function admitInteractiveCrossAdapterTarget(params: {
  target: ResolvedFailoverTarget;
  ceiling: FailoverPermissionCeiling;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  targetDefaultModeId?: string | null;
  allowModeClamp: boolean;
  requireExplicitMode: boolean;
  ceilingSource: FailoverPermissionCeilingSource;
}): FailoverPermissionAdmissionResult {
  const {
    target,
    ceiling,
    targetAdapter,
    targetAvailableModes,
    targetAvailableModeIds,
    targetDefaultModeId,
    allowModeClamp,
    requireExplicitMode,
    ceilingSource,
  } = params;
  if (!isStandardInteractiveCeiling(ceiling)) {
    return { admitted: null, reason: "unmappable_restricted_ceiling", ceilingSource };
  }
  if (hasElevatedTargetPermissionOptions(target.options)) {
    return { admitted: null, reason: "elevated_target_options", ceilingSource };
  }

  const sourceMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  const sourceAllowsAutoEdit =
    typeof sourceMode === "string" && EDIT_AUTO_APPROVE_MODES.has(sourceMode);
  const targetIsAutoEdit =
    target.modeId !== undefined && EDIT_AUTO_APPROVE_MODES.has(target.modeId);
  const modeIsElevated =
    isElevatedTargetMode(target.modeId, targetAvailableModes) &&
    !(targetIsAutoEdit && sourceAllowsAutoEdit);
  const omittedModeElevated =
    !target.modeId &&
    isOmittedTargetModeElevated({ targetAdapter, targetDefaultModeId, targetAvailableModes });

  if (modeIsElevated || omittedModeElevated) {
    if (!allowModeClamp) {
      return { admitted: null, reason: "mode_clamp_disabled", ceilingSource };
    }
    return clampInteractiveTargetMode({
      target,
      targetAdapter,
      targetAvailableModes,
      targetAvailableModeIds,
      targetDefaultModeId,
      sourceAllowsAutoEdit,
      ceilingSource,
      allowEmptyFallback: false,
    });
  }

  if (!target.modeId && requireExplicitMode) {
    if (targetAvailableModes && targetAvailableModes.length === 0) {
      return { admitted: target, reason: "admitted" };
    }
    return clampInteractiveTargetMode({
      target,
      targetAdapter,
      targetAvailableModes,
      targetAvailableModeIds,
      sourceAllowsAutoEdit,
      ceilingSource,
      allowEmptyFallback: true,
    });
  }

  if (
    target.modeId &&
    targetAvailableModeIds.size > 0 &&
    !targetAvailableModeIds.has(target.modeId)
  ) {
    return { admitted: null, reason: "unsupported_target_mode", ceilingSource };
  }
  return { admitted: target, reason: "admitted" };
}

export function isFailoverCeilingStrictReadOnly(ceiling: FailoverPermissionCeiling): boolean {
  const effectiveMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  if (effectiveMode === "read-only" || effectiveMode === "plan") return true;
  const opts = ceiling.options;
  if (!opts) return false;
  if (opts.sandbox_mode === "read-only" || opts.mainControlReadOnly === true) return true;
  if (Array.isArray(opts.disallowedTools) && opts.disallowedTools.length > 0) return true;
  const permission = opts.permission;
  if (permission && typeof permission === "object" && !Array.isArray(permission)) {
    const rec = permission as Record<string, unknown>;
    if (rec.edit === "deny" && rec.write === "deny" && rec.bash === "deny") return true;
  }
  return false;
}

function enforceProjectMainTarget(
  target: ResolvedFailoverTarget,
  targetAdapter: string,
): FailoverPermissionAdmissionResult {
  if (target.provider !== "codex" || targetAdapter !== "codex") {
    return {
      admitted: null,
      reason: "project_main_codex_only",
      ceilingSource: "project_main",
    };
  }
  const safeNonPermission = stripPermissionOptions(target.options);
  return {
    admitted: {
      ...target,
      modeId: undefined,
      options: {
        ...safeNonPermission,
        sandbox_mode: "read-only",
        approval_policy: "never",
      },
    },
    reason: target.modeId ? "clamped_read_only" : "admitted",
    ...(target.modeId
      ? { clampedFromMode: target.modeId, ceilingSource: "project_main" as const }
      : {}),
  };
}

function enforcePeerReadOnlyTarget(
  target: ResolvedFailoverTarget,
  targetAdapter: string,
  targetAvailableModeIds: ReadonlySet<string>,
): FailoverPermissionAdmissionResult {
  if (
    isFailoverPeerModeDisallowed(target.modeId) ||
    hasFailoverPeerDisallowedOptions(target.options)
  ) {
    return {
      admitted: null,
      reason: "peer_read_only_disallowed_target",
      ceilingSource: "peer_read_only",
    };
  }
  const nonPermission = stripPermissionOptions(target.options);
  const restrictions = buildFailoverReadOnlyProviderOptions(targetAdapter, nonPermission);
  const hasStrictMode =
    targetAvailableModeIds.has("read-only") || targetAvailableModeIds.has("plan");
  if (!restrictions.supported && !hasStrictMode) {
    return {
      admitted: null,
      reason: "peer_read_only_unsupported_target",
      ceilingSource: "peer_read_only",
    };
  }
  const modeId = pickFailoverReadOnlyMode(target.modeId, targetAvailableModeIds, targetAdapter);
  if (target.modeId && !modeId) {
    return {
      admitted: null,
      reason: "unsupported_target_mode",
      ceilingSource: "peer_read_only",
    };
  }
  return {
    admitted: {
      ...target,
      modeId,
      options: restrictions.providerOptions,
    },
    reason: modeId !== target.modeId ? "clamped_read_only" : "admitted",
    ...(modeId !== target.modeId
      ? {
          clampedFromMode: target.modeId,
          clampedToMode: modeId,
          ceilingSource: "peer_read_only" as const,
        }
      : {}),
  };
}

function pickStrictModeOnly(
  explicitMode: string | undefined,
  availableModeIds: ReadonlySet<string>,
): string | undefined {
  if (explicitMode) {
    if (!PEER_ALLOWED_EXPLICIT_MODES.has(explicitMode)) return undefined;
    if (availableModeIds.size > 0 && !availableModeIds.has(explicitMode)) return undefined;
    return explicitMode;
  }
  if (availableModeIds.has("read-only")) return "read-only";
  if (availableModeIds.has("plan")) return "plan";
  return undefined;
}

function enforceStrictReadOnlyTarget(params: {
  target: ResolvedFailoverTarget;
  targetAdapter: string;
  targetAvailableModeIds: ReadonlySet<string>;
  allowModeClamp: boolean;
  ceilingSource: FailoverPermissionCeilingSource;
}): FailoverPermissionAdmissionResult {
  const { target, targetAdapter, targetAvailableModeIds, allowModeClamp, ceilingSource } = params;
  if (hasFailoverPeerDisallowedOptions(target.options)) {
    return { admitted: null, reason: "elevated_target_options", ceilingSource };
  }
  const modeDisallowed = isFailoverPeerModeDisallowed(target.modeId);
  if (modeDisallowed && !allowModeClamp) {
    return { admitted: null, reason: "mode_clamp_disabled", ceilingSource };
  }
  const nonPermission = stripPermissionOptions(target.options);
  const restrictions = buildFailoverReadOnlyProviderOptions(targetAdapter, nonPermission);
  const hasStrictMode =
    targetAvailableModeIds.has("read-only") || targetAvailableModeIds.has("plan");
  if (!restrictions.supported && !hasStrictMode) {
    return { admitted: null, reason: "no_safe_read_only_mode", ceilingSource };
  }
  const explicitReadOnlyMode = modeDisallowed ? undefined : target.modeId;
  const modeId = restrictions.supported
    ? pickFailoverReadOnlyMode(explicitReadOnlyMode, targetAvailableModeIds, targetAdapter)
    : pickStrictModeOnly(explicitReadOnlyMode, targetAvailableModeIds);
  if (!modeId && !restrictions.supported) {
    return { admitted: null, reason: "no_safe_read_only_mode", ceilingSource };
  }
  if (explicitReadOnlyMode && !modeId) {
    return { admitted: null, reason: "unsupported_target_mode", ceilingSource };
  }
  const clamped = modeDisallowed || modeId !== target.modeId;
  return {
    admitted: {
      ...target,
      modeId,
      options: restrictions.providerOptions,
    },
    reason: clamped ? "clamped_read_only" : "admitted",
    ...(clamped
      ? {
          clampedFromMode: target.modeId,
          clampedToMode: modeId,
          ceilingSource,
        }
      : {}),
  };
}

function applyCrossAdapterCeiling(params: {
  current: ResolvedFailoverTarget;
  ceiling: FailoverPermissionCeiling;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  targetDefaultModeId?: string | null;
  allowModeClamp: boolean;
  requireExplicitMode: boolean;
  peerReadOnlyEnforced: boolean;
  unrestricted: boolean;
  ceilingSource: FailoverPermissionCeilingSource;
}): FailoverPermissionAdmissionResult {
  if (params.unrestricted) return { admitted: params.current, reason: "admitted" };
  if (params.peerReadOnlyEnforced) return { admitted: params.current, reason: "admitted" };
  if (isFailoverCeilingStrictReadOnly(params.ceiling)) {
    return enforceStrictReadOnlyTarget({
      target: params.current,
      targetAdapter: params.targetAdapter,
      targetAvailableModeIds: params.targetAvailableModeIds,
      allowModeClamp: params.allowModeClamp,
      ceilingSource: params.ceilingSource,
    });
  }
  return admitInteractiveCrossAdapterTarget({
    target: params.current,
    ceiling: params.ceiling,
    targetAdapter: params.targetAdapter,
    targetAvailableModes: params.targetAvailableModes,
    targetAvailableModeIds: params.targetAvailableModeIds,
    targetDefaultModeId: params.targetDefaultModeId,
    allowModeClamp: params.allowModeClamp,
    requireExplicitMode: params.requireExplicitMode,
    ceilingSource: params.ceilingSource,
  });
}

function mergeSameAdapterPermissionOptions(params: {
  inherited: ProviderOptions;
  targetOptions: ProviderOptions | undefined;
  nextMode: string | undefined;
  targetAdapter: string;
  effectiveCeilingMode: string | null | undefined;
  unrestricted: boolean;
}): ProviderOptions | null {
  const mergedOptions: ProviderOptions = { ...params.inherited };
  if (params.nextMode === "read-only" && params.targetAdapter === "codex") {
    mergedOptions.sandbox_mode = "read-only";
  }
  if (params.nextMode === "auto" && mergedOptions.sandbox_mode === "danger-full-access") {
    mergedOptions.sandbox_mode = "workspace-write";
  }

  for (const [key, value] of Object.entries(params.targetOptions ?? {})) {
    if (
      FAILOVER_CHILD_PERMISSION_OPTIONS.has(key) &&
      !maySetFailoverChildPermission(
        key,
        value,
        mergedOptions[key],
        params.effectiveCeilingMode,
        params.unrestricted,
      )
    ) {
      return null;
    }
    mergedOptions[key] = value;
  }
  return mergedOptions;
}

function applySingleCeiling(params: {
  current: ResolvedFailoverTarget;
  ceiling: FailoverPermissionCeiling;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  targetDefaultModeId?: string | null;
  allowSameAdapterModeClamp: boolean;
  requireExplicitMode: boolean;
  peerReadOnlyEnforced: boolean;
  ceilingSource: FailoverPermissionCeilingSource;
}): FailoverPermissionAdmissionResult {
  const {
    current,
    ceiling,
    targetAdapter,
    targetAvailableModes,
    targetAvailableModeIds,
    targetDefaultModeId,
    allowSameAdapterModeClamp,
    requireExplicitMode,
    peerReadOnlyEnforced,
    ceilingSource,
  } = params;
  const effectiveCeilingMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  const inherited = extractPermissionOptions(ceiling.options);
  const unrestricted = isFailoverCeilingUnrestricted(ceiling);
  if (targetAdapter !== ceiling.adapter) {
    return applyCrossAdapterCeiling({
      current,
      ceiling,
      targetAdapter,
      targetAvailableModes,
      targetAvailableModeIds,
      targetDefaultModeId,
      allowModeClamp: allowSameAdapterModeClamp,
      requireExplicitMode,
      peerReadOnlyEnforced,
      unrestricted,
      ceilingSource,
    });
  }

  let nextMode = current.modeId;
  let modeClamped = false;
  const isNarrowReadOnly = nextMode === "read-only" || nextMode === "plan";
  if (nextMode && nextMode !== effectiveCeilingMode && !unrestricted && !isNarrowReadOnly) {
    if (!allowSameAdapterModeClamp) {
      return { admitted: null, reason: "mode_clamp_disabled", ceilingSource };
    }
    nextMode = effectiveCeilingMode ?? undefined;
    modeClamped = true;
  }

  const mergedOptions = mergeSameAdapterPermissionOptions({
    inherited,
    targetOptions: current.options,
    nextMode,
    targetAdapter,
    effectiveCeilingMode,
    unrestricted,
  });
  if (!mergedOptions) {
    return { admitted: null, reason: "disallowed_child_permission_option", ceilingSource };
  }

  let reason: FailoverPermissionDecisionReason = "admitted";
  if (modeClamped) {
    reason = isFailoverCeilingStrictReadOnly(ceiling) ? "clamped_read_only" : "clamped_mode";
  }
  return {
    admitted: {
      ...current,
      modeId: nextMode,
      options: Object.keys(mergedOptions).length > 0 ? mergedOptions : undefined,
    },
    reason,
    ...(modeClamped
      ? {
          clampedFromMode: current.modeId,
          clampedToMode: nextMode,
          ceilingSource,
        }
      : {}),
  };
}

function resolveTargetAvailableModeIds(
  input: FailoverPermissionAdmissionInput,
): ReadonlySet<string> {
  if (input.targetAvailableModeIds && input.targetAvailableModeIds.size > 0) {
    return input.targetAvailableModeIds;
  }
  if (input.targetAvailableModes && input.targetAvailableModes.length > 0) {
    return new Set(input.targetAvailableModes.map((mode) => mode.id));
  }
  return new Set<string>();
}

interface AdmissionTracker {
  current: ResolvedFailoverTarget;
  reason: FailoverPermissionDecisionReason;
  ceilingSource?: FailoverPermissionCeilingSource;
  clampedFromMode?: string;
}

function applyAdmissionStep(
  tracker: AdmissionTracker,
  step: FailoverPermissionAdmissionResult,
): FailoverPermissionAdmissionResult | null {
  if (!step.admitted) return step;
  tracker.current = step.admitted;
  if (step.reason !== "admitted") {
    tracker.reason = step.reason;
    tracker.ceilingSource = step.ceilingSource;
    tracker.clampedFromMode ??= step.clampedFromMode;
  }
  return null;
}

/**
 * Evaluates Paseo's permission ceiling and read-only constraints against a candidate failover
 * target and returns both the safely clamped target (or `null` to skip) and the structured reason.
 */
export function evaluateFailoverTargetPermissions(
  input: FailoverPermissionAdmissionInput,
): FailoverPermissionAdmissionResult {
  const targetAvailableModes = input.targetAvailableModes;
  const targetAvailableModeIds = resolveTargetAvailableModeIds(input);
  const originalRequestedMode = input.target.modeId;
  const tracker: AdmissionTracker = { current: input.target, reason: "admitted" };

  if (input.projectMainReadOnly) {
    // Project-main read-only enforces Codex with forced read-only sandbox + never approval policy.
    return enforceProjectMainTarget(tracker.current, input.targetAdapter);
  }

  if (input.peerReadOnly) {
    const rejected = applyAdmissionStep(
      tracker,
      enforcePeerReadOnlyTarget(tracker.current, input.targetAdapter, targetAvailableModeIds),
    );
    if (rejected) return rejected;
  }

  const hasParentHierarchy = Boolean(input.hasParentHierarchy || input.parentCeiling);
  if (hasParentHierarchy && !input.parentCeiling) {
    // Missing parent record must fail closed on cross-adapter switches rather than being
    // treated as an unconstrained top-level interactive session.
    const sourceAdapter = input.sessionCeiling?.adapter;
    if (!sourceAdapter || input.targetAdapter !== sourceAdapter) {
      return { admitted: null, reason: "missing_parent_ceiling", ceilingSource: "parent" };
    }
  }

  const allowClamp = input.allowSameAdapterModeClamp !== false;
  const peerReadOnlyEnforced = input.peerReadOnly === true;
  const ceilings: Array<{
    ceiling: FailoverPermissionCeiling;
    source: FailoverPermissionCeilingSource;
    requireExplicitMode: boolean;
  }> = [];
  if (input.parentCeiling) {
    ceilings.push({ ceiling: input.parentCeiling, source: "parent", requireExplicitMode: true });
  }
  if (input.sessionCeiling) {
    ceilings.push({
      ceiling: input.sessionCeiling,
      source: "session",
      requireExplicitMode: hasParentHierarchy,
    });
  }

  for (const entry of ceilings) {
    const rejected = applyAdmissionStep(
      tracker,
      applySingleCeiling({
        current: tracker.current,
        ceiling: entry.ceiling,
        targetAdapter: input.targetAdapter,
        targetAvailableModes,
        targetAvailableModeIds,
        targetDefaultModeId: input.targetDefaultModeId,
        allowSameAdapterModeClamp: allowClamp,
        requireExplicitMode: entry.requireExplicitMode,
        peerReadOnlyEnforced,
        ceilingSource: entry.source,
      }),
    );
    if (rejected) return rejected;
  }

  if (tracker.reason !== "admitted") {
    const clampedFromMode = originalRequestedMode ?? tracker.clampedFromMode;
    return {
      admitted: tracker.current,
      reason: tracker.reason,
      ...(clampedFromMode !== undefined ? { clampedFromMode } : {}),
      ...(tracker.current.modeId !== undefined ? { clampedToMode: tracker.current.modeId } : {}),
      ...(tracker.ceilingSource ? { ceilingSource: tracker.ceilingSource } : {}),
    };
  }

  return { admitted: tracker.current, reason: "admitted" };
}

/**
 * Re-applies Paseo's permission ceiling and read-only constraints against a candidate failover
 * target after routing selects it. Returns a safely clamped target or `null` to skip the target.
 */
export function admitFailoverTargetWithPermissions(
  input: FailoverPermissionAdmissionInput,
): ResolvedFailoverTarget | null {
  return evaluateFailoverTargetPermissions(input).admitted;
}

export function mergeFailoverRoleSystemPrompt(
  existing: string | undefined,
  rolePrompt: string | undefined,
): string | undefined {
  const trimmedRole = rolePrompt?.trim();
  if (!trimmedRole) return existing;
  const trimmedExisting = existing?.trim();
  if (!trimmedExisting) return trimmedRole;
  if (trimmedExisting.includes(trimmedRole)) return existing;
  return `${trimmedRole}\n\n${trimmedExisting}`;
}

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
const ELEVATED_INTERACTIVE_MODES = new Set([
  "full-access",
  "bypassPermissions",
  "acceptEdits",
  "auto-accept",
  "yolo",
]);
const STANDARD_INTERACTIVE_MODES = new Set(["auto", "default", "build", "agent", "always-ask"]);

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

function isTopLevelStandardInteractiveCeiling(ceiling: FailoverPermissionCeiling): boolean {
  const effectiveMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  const inherited = extractPermissionOptions(ceiling.options);
  for (const [key, value] of Object.entries(inherited)) {
    if (!isStandardInteractiveOption(key, value)) {
      return false;
    }
  }
  if (!effectiveMode) return true;
  if (STANDARD_INTERACTIVE_MODES.has(effectiveMode)) return true;
  if (effectiveMode === "acceptEdits") return true;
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

function hasElevatedTargetPermissionOptions(options: ProviderOptions | undefined): boolean {
  if (!options) return false;
  for (const [key, value] of Object.entries(options)) {
    if (FAILOVER_CHILD_PERMISSION_OPTIONS.has(key) && isUnrestrictedFailoverOption(key, value)) {
      return true;
    }
  }
  return false;
}

function pickSafeInteractiveTargetMode(
  targetAdapter: string,
  targetAvailableModes: readonly AgentMode[] | undefined,
  targetAvailableModeIds: ReadonlySet<string>,
): string | null {
  const preferredByAdapter: Record<string, readonly string[]> = {
    claude: ["default"],
    codex: ["auto"],
    opencode: ["build", "default"],
  };
  const preferred = preferredByAdapter[targetAdapter] ?? ["default", "auto", "build", "agent"];
  for (const candidate of preferred) {
    const modeRecord = targetAvailableModes?.find((mode) => mode.id === candidate);
    if (modeRecord && !modeRecord.isUnattended) return candidate;
    if (targetAvailableModeIds.has(candidate) && !modeRecord?.isUnattended) return candidate;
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
    if (targetAdapter === "claude") return "default";
    if (targetAdapter === "codex") return "auto";
    if (targetAdapter === "opencode") return "build";
  }
  return null;
}

function admitTopLevelInteractiveCrossAdapterTarget(params: {
  target: ResolvedFailoverTarget;
  ceiling: FailoverPermissionCeiling;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  allowModeClamp: boolean;
}): ResolvedFailoverTarget | null {
  const {
    target,
    ceiling,
    targetAdapter,
    targetAvailableModes,
    targetAvailableModeIds,
    allowModeClamp,
  } = params;
  if (!isTopLevelStandardInteractiveCeiling(ceiling)) return null;
  if (hasElevatedTargetPermissionOptions(target.options)) return null;

  const sourceMode = resolveInheritedHierarchyMode(ceiling.modeId, ceiling.labels);
  const modeIsElevated =
    isElevatedTargetMode(target.modeId, targetAvailableModes) &&
    !(target.modeId === "acceptEdits" && sourceMode === "acceptEdits");

  if (modeIsElevated) {
    if (!allowModeClamp) return null;
    const safeModeId = pickSafeInteractiveTargetMode(
      targetAdapter,
      targetAvailableModes,
      targetAvailableModeIds,
    );
    if (!safeModeId) return null;
    return { ...target, modeId: safeModeId };
  }

  if (
    target.modeId &&
    targetAvailableModeIds.size > 0 &&
    !targetAvailableModeIds.has(target.modeId)
  ) {
    return null;
  }
  if (
    !target.modeId &&
    targetAvailableModes &&
    targetAvailableModes.length > 0 &&
    targetAvailableModes.every((mode) => mode.isUnattended)
  ) {
    return null;
  }
  return target;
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
): ResolvedFailoverTarget | null {
  if (target.provider !== "codex" || targetAdapter !== "codex") return null;
  const safeNonPermission = stripPermissionOptions(target.options);
  return {
    ...target,
    modeId: undefined,
    options: {
      ...safeNonPermission,
      sandbox_mode: "read-only",
      approval_policy: "never",
    },
  };
}

function enforcePeerReadOnlyTarget(
  target: ResolvedFailoverTarget,
  targetAdapter: string,
  targetAvailableModeIds: ReadonlySet<string>,
): ResolvedFailoverTarget | null {
  if (
    isFailoverPeerModeDisallowed(target.modeId) ||
    hasFailoverPeerDisallowedOptions(target.options)
  ) {
    return null;
  }
  const nonPermission = stripPermissionOptions(target.options);
  const restrictions = buildFailoverReadOnlyProviderOptions(targetAdapter, nonPermission);
  const hasStrictMode =
    targetAvailableModeIds.has("read-only") || targetAvailableModeIds.has("plan");
  if (!restrictions.supported && !hasStrictMode) return null;
  const modeId = pickFailoverReadOnlyMode(target.modeId, targetAvailableModeIds, targetAdapter);
  if (target.modeId && !modeId) return null;
  return {
    ...target,
    modeId,
    options: restrictions.providerOptions,
  };
}

function applyCrossAdapterCeiling(params: {
  current: ResolvedFailoverTarget;
  ceiling: FailoverPermissionCeiling;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  allowModeClamp: boolean;
  allowTopLevelInteractive: boolean;
  peerReadOnlyEnforced: boolean;
  unrestricted: boolean;
}): ResolvedFailoverTarget | null {
  if (params.unrestricted) return params.current;
  if (params.peerReadOnlyEnforced) return params.current;
  if (isFailoverCeilingStrictReadOnly(params.ceiling)) {
    return enforcePeerReadOnlyTarget(
      params.current,
      params.targetAdapter,
      params.targetAvailableModeIds,
    );
  }
  if (params.allowTopLevelInteractive) {
    return admitTopLevelInteractiveCrossAdapterTarget({
      target: params.current,
      ceiling: params.ceiling,
      targetAdapter: params.targetAdapter,
      targetAvailableModes: params.targetAvailableModes,
      targetAvailableModeIds: params.targetAvailableModeIds,
      allowModeClamp: params.allowModeClamp,
    });
  }
  // Restricted non-read-only permission settings cannot be safely mapped across adapters.
  return null;
}

function applySingleCeiling(params: {
  current: ResolvedFailoverTarget;
  ceiling: FailoverPermissionCeiling;
  targetAdapter: string;
  targetAvailableModes: readonly AgentMode[] | undefined;
  targetAvailableModeIds: ReadonlySet<string>;
  allowSameAdapterModeClamp: boolean;
  allowTopLevelInteractive: boolean;
  peerReadOnlyEnforced: boolean;
}): ResolvedFailoverTarget | null {
  const {
    current,
    ceiling,
    targetAdapter,
    targetAvailableModes,
    targetAvailableModeIds,
    allowSameAdapterModeClamp,
    allowTopLevelInteractive,
    peerReadOnlyEnforced,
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
      allowModeClamp: allowSameAdapterModeClamp,
      allowTopLevelInteractive,
      peerReadOnlyEnforced,
      unrestricted,
    });
  }

  let nextMode = current.modeId;
  const isNarrowReadOnly = nextMode === "read-only" || nextMode === "plan";
  if (nextMode && nextMode !== effectiveCeilingMode && !unrestricted && !isNarrowReadOnly) {
    if (!allowSameAdapterModeClamp) return null;
    nextMode = effectiveCeilingMode ?? undefined;
  }

  const mergedOptions: ProviderOptions = { ...inherited };
  if (nextMode === "read-only" && targetAdapter === "codex") {
    mergedOptions.sandbox_mode = "read-only";
  }
  if (nextMode === "auto" && mergedOptions.sandbox_mode === "danger-full-access") {
    mergedOptions.sandbox_mode = "workspace-write";
  }

  for (const [key, value] of Object.entries(current.options ?? {})) {
    if (
      FAILOVER_CHILD_PERMISSION_OPTIONS.has(key) &&
      !maySetFailoverChildPermission(
        key,
        value,
        mergedOptions[key],
        effectiveCeilingMode,
        unrestricted,
      )
    ) {
      return null;
    }
    mergedOptions[key] = value;
  }

  return {
    ...current,
    modeId: nextMode,
    options: Object.keys(mergedOptions).length > 0 ? mergedOptions : undefined,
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

/**
 * Re-applies Paseo's permission ceiling and read-only constraints against a candidate failover
 * target after routing selects it. Returns a safely clamped target or `null` to skip the target.
 */
export function admitFailoverTargetWithPermissions(
  input: FailoverPermissionAdmissionInput,
): ResolvedFailoverTarget | null {
  const targetAvailableModes = input.targetAvailableModes;
  const targetAvailableModeIds = resolveTargetAvailableModeIds(input);
  let current: ResolvedFailoverTarget | null = input.target;

  if (input.projectMainReadOnly) {
    // Project-main read-only enforces Codex with forced read-only sandbox + never approval policy.
    return enforceProjectMainTarget(current, input.targetAdapter);
  }

  if (input.peerReadOnly) {
    current = enforcePeerReadOnlyTarget(current, input.targetAdapter, targetAvailableModeIds);
    if (!current) return null;
  }

  const hasParentHierarchy = Boolean(input.hasParentHierarchy || input.parentCeiling);
  if (hasParentHierarchy && !input.parentCeiling) {
    // Missing parent record must fail closed on cross-adapter switches rather than being
    // treated as an unconstrained top-level interactive session.
    const sourceAdapter = input.sessionCeiling?.adapter;
    if (!sourceAdapter || input.targetAdapter !== sourceAdapter) {
      return null;
    }
  }

  const allowClamp = input.allowSameAdapterModeClamp !== false;
  const peerReadOnlyEnforced = input.peerReadOnly === true;
  if (input.parentCeiling) {
    current = applySingleCeiling({
      current,
      ceiling: input.parentCeiling,
      targetAdapter: input.targetAdapter,
      targetAvailableModes,
      targetAvailableModeIds,
      allowSameAdapterModeClamp: allowClamp,
      allowTopLevelInteractive: false,
      peerReadOnlyEnforced,
    });
    if (!current) return null;
  }

  if (input.sessionCeiling) {
    current = applySingleCeiling({
      current,
      ceiling: input.sessionCeiling,
      targetAdapter: input.targetAdapter,
      targetAvailableModes,
      targetAvailableModeIds,
      allowSameAdapterModeClamp: allowClamp,
      allowTopLevelInteractive: !hasParentHierarchy && !peerReadOnlyEnforced,
      peerReadOnlyEnforced,
    });
    if (!current) return null;
  }

  return current;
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

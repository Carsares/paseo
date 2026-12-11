import { describe, expect, it } from "vitest";
import {
  admitFailoverTargetWithPermissions,
  evaluateFailoverTargetPermissions,
  isFailoverCeilingStrictReadOnly,
  isFailoverCeilingUnrestricted,
  mergeFailoverRoleSystemPrompt,
} from "./failover-permissions.js";
import type { ResolvedFailoverTarget } from "./failover-service.js";

function makeTarget(overrides: Partial<ResolvedFailoverTarget> = {}): ResolvedFailoverTarget {
  return {
    provider: "claude",
    model: "claude-sonnet-4-6",
    ...overrides,
  };
}

describe("failover-permissions", () => {
  it("enforces project-main read-only to Codex only with forced read-only sandbox", () => {
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "claude", model: "sonnet" }),
        targetAdapter: "claude",
        projectMainReadOnly: true,
      }),
    ).toBeNull();

    const admitted = admitFailoverTargetWithPermissions({
      target: makeTarget({
        provider: "codex",
        model: "gpt-5-mini",
        modeId: "full-access",
        options: {
          service_tier: "flex",
          sandbox_mode: "danger-full-access",
          approval_policy: "on-request",
        },
      }),
      targetAdapter: "codex",
      projectMainReadOnly: true,
    });
    expect(admitted).toEqual({
      provider: "codex",
      model: "gpt-5-mini",
      modeId: undefined,
      options: {
        service_tier: "flex",
        sandbox_mode: "read-only",
        approval_policy: "never",
      },
    });
  });

  it("enforces peer read-only restrictions and skips write-capable targets", () => {
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "claude", modeId: "bypassPermissions" }),
        targetAdapter: "claude",
        peerReadOnly: true,
      }),
    ).toBeNull();

    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "codex",
          options: { sandbox_mode: "workspace-write" },
        }),
        targetAdapter: "codex",
        peerReadOnly: true,
      }),
    ).toBeNull();

    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "claude",
          options: { auto_accept: true },
        }),
        targetAdapter: "claude",
        peerReadOnly: true,
      }),
    ).toBeNull();

    const claudeSafe = admitFailoverTargetWithPermissions({
      target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
      targetAdapter: "claude",
      targetAvailableModeIds: new Set(["default", "plan", "bypassPermissions"]),
      peerReadOnly: true,
    });
    expect(claudeSafe).toEqual({
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "plan",
      options: {
        disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"],
      },
    });

    const opencodeSafe = admitFailoverTargetWithPermissions({
      target: makeTarget({ provider: "opencode", model: "gpt-4.1" }),
      targetAdapter: "opencode",
      targetAvailableModeIds: new Set(["build", "plan"]),
      peerReadOnly: true,
    });
    expect(opencodeSafe).toEqual({
      provider: "opencode",
      model: "gpt-4.1",
      modeId: "plan",
      options: {
        permission: { edit: "deny", write: "deny", bash: "deny" },
      },
    });

    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "unknown-acp", model: "m1" }),
        targetAdapter: "acp",
        targetAvailableModeIds: new Set(["agent"]),
        peerReadOnly: true,
      }),
    ).toBeNull();
  });

  it("clamps or rejects same-adapter ceiling widening and preserves inherited restrictions", () => {
    const restrictedCodexParent = {
      provider: "codex",
      adapter: "codex",
      modeId: "auto",
      options: { sandbox_mode: "workspace-write", approval_policy: "on-request" },
    };
    expect(isFailoverCeilingUnrestricted(restrictedCodexParent)).toBe(false);
    expect(isFailoverCeilingStrictReadOnly(restrictedCodexParent)).toBe(false);

    // Clamps wider profile modeId down to parent mode when allowSameAdapterModeClamp=true
    const clamped = admitFailoverTargetWithPermissions({
      target: makeTarget({
        provider: "codex",
        model: "gpt-5-mini",
        modeId: "full-access",
        options: { service_tier: "flex" },
      }),
      targetAdapter: "codex",
      parentCeiling: restrictedCodexParent,
      allowSameAdapterModeClamp: true,
    });
    expect(clamped).toEqual({
      provider: "codex",
      model: "gpt-5-mini",
      modeId: "auto",
      options: {
        sandbox_mode: "workspace-write",
        approval_policy: "on-request",
        service_tier: "flex",
      },
    });

    // Rejects wider mode when clamping is disabled
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "codex", modeId: "full-access" }),
        targetAdapter: "codex",
        parentCeiling: restrictedCodexParent,
        allowSameAdapterModeClamp: false,
      }),
    ).toBeNull();

    // Rejects explicit permission widening options
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "codex",
          options: { sandbox_mode: "danger-full-access" },
        }),
        targetAdapter: "codex",
        parentCeiling: restrictedCodexParent,
      }),
    ).toBeNull();

    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "codex",
          options: { approval_policy: "never" },
        }),
        targetAdapter: "codex",
        parentCeiling: restrictedCodexParent,
      }),
    ).toBeNull();

    // Allows narrowing to read-only
    const narrowed = admitFailoverTargetWithPermissions({
      target: makeTarget({
        provider: "codex",
        modeId: "read-only",
        options: { sandbox_mode: "read-only" },
      }),
      targetAdapter: "codex",
      parentCeiling: restrictedCodexParent,
    });
    expect(narrowed?.modeId).toBe("read-only");
    expect(narrowed?.options?.sandbox_mode).toBe("read-only");
  });

  it("clamps standard interactive and strict read-only cross-adapter ceilings safely, blocks unmappable restrictions, and allows unrestricted ceilings", () => {
    // Standard interactive parent (auto + workspace-write) clamps cross-adapter Claude safely to "default"
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
        targetAdapter: "claude",
        parentCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          options: { sandbox_mode: "workspace-write" },
        },
      }),
    ).toEqual({
      admitted: {
        provider: "claude",
        model: "claude-sonnet-4-6",
        modeId: "default",
      },
      reason: "clamped_mode",
      clampedToMode: "default",
      ceilingSource: "parent",
    });

    // Non-standard restricted options (e.g. tool allowlist) still fail closed across adapters
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
        targetAdapter: "claude",
        parentCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          options: { allowedTools: ["Read"] },
        },
      }),
    ).toEqual({
      admitted: null,
      reason: "unmappable_restricted_ceiling",
      ceilingSource: "parent",
    });

    // Strict read-only session clamps bypassPermissions Claude target down to plan + read-only disallowedTools
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({ provider: "claude", modeId: "bypassPermissions" }),
        targetAdapter: "claude",
        targetAvailableModeIds: new Set(["default", "plan", "bypassPermissions"]),
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "read-only",
        },
      }),
    ).toEqual({
      admitted: {
        provider: "claude",
        model: "claude-sonnet-4-6",
        modeId: "plan",
        options: {
          disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"],
        },
      },
      reason: "clamped_read_only",
      clampedFromMode: "bypassPermissions",
      clampedToMode: "plan",
      ceilingSource: "session",
    });

    // Strict read-only rejects bypassPermissions when clamping is explicitly disabled
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({ provider: "claude", modeId: "bypassPermissions" }),
        targetAdapter: "claude",
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "read-only",
        },
        allowSameAdapterModeClamp: false,
      }),
    ).toEqual({
      admitted: null,
      reason: "mode_clamp_disabled",
      ceilingSource: "session",
    });

    const mappedReadOnly = admitFailoverTargetWithPermissions({
      target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
      targetAdapter: "claude",
      targetAvailableModeIds: new Set(["default", "plan", "bypassPermissions"]),
      sessionCeiling: {
        provider: "codex",
        adapter: "codex",
        modeId: "read-only",
      },
    });
    expect(mappedReadOnly).toEqual({
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "plan",
      options: {
        disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"],
      },
    });

    // Unrestricted parent + unrestricted session allows cross-adapter switch
    const unrestricted = admitFailoverTargetWithPermissions({
      target: makeTarget({
        provider: "claude",
        model: "claude-sonnet-4-6",
        modeId: "bypassPermissions",
      }),
      targetAdapter: "claude",
      parentCeiling: {
        provider: "codex",
        adapter: "codex",
        modeId: "full-access",
      },
      sessionCeiling: {
        provider: "codex",
        adapter: "codex",
        modeId: "full-access",
      },
    });
    expect(unrestricted).toEqual({
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "bypassPermissions",
    });
  });

  it("merges role prompts without duplicating existing prompt text", () => {
    expect(mergeFailoverRoleSystemPrompt(undefined, "You are backup.")).toBe("You are backup.");
    expect(mergeFailoverRoleSystemPrompt("Base instructions", "You are backup.")).toBe(
      "You are backup.\n\nBase instructions",
    );
    expect(mergeFailoverRoleSystemPrompt("You are backup.\n\nBase", "You are backup.")).toBe(
      "You are backup.\n\nBase",
    );
  });

  it("allows top-level interactive cross-adapter failover without escalating permissions and fails closed when parent record is missing", () => {
    const claudeModes = [
      { id: "default", label: "Always Ask" },
      { id: "acceptEdits", label: "Accept Edits" },
      { id: "plan", label: "Plan" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ];
    const codexModes = [
      { id: "auto", label: "Auto" },
      { id: "read-only", label: "Read Only" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ];

    // modeId null is NOT permanently unrestricted
    expect(
      isFailoverCeilingUnrestricted({
        provider: "codex",
        adapter: "codex",
        modeId: null,
        availableModes: codexModes,
      }),
    ).toBe(false);
    expect(
      isFailoverCeilingUnrestricted({
        provider: "claude",
        adapter: "claude",
        modeId: null,
        availableModes: claudeModes,
      }),
    ).toBe(false);

    // Top-level Codex auto -> Claude model target (omitted mode) succeeds
    const codexToClaude = admitFailoverTargetWithPermissions({
      target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
      targetAdapter: "claude",
      targetAvailableModes: claudeModes,
      sessionCeiling: {
        provider: "codex",
        adapter: "codex",
        modeId: "auto",
        availableModes: codexModes,
        options: { sandbox_mode: "workspace-write" },
      },
    });
    expect(codexToClaude).toEqual({
      provider: "claude",
      model: "claude-sonnet-4-6",
    });

    // Top-level Codex auto -> Claude bypassPermissions profile clamps to safe interactive "default"
    const codexToClaudeBypassClamped = admitFailoverTargetWithPermissions({
      target: makeTarget({
        provider: "claude",
        model: "claude-sonnet-4-6",
        modeId: "bypassPermissions",
      }),
      targetAdapter: "claude",
      targetAvailableModes: claudeModes,
      sessionCeiling: {
        provider: "codex",
        adapter: "codex",
        modeId: "auto",
        availableModes: codexModes,
      },
      allowSameAdapterModeClamp: true,
    });
    expect(codexToClaudeBypassClamped).toEqual({
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "default",
    });

    // Top-level Codex auto -> Claude bypassPermissions blocked when clamping is disabled
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "claude",
          model: "claude-sonnet-4-6",
          modeId: "bypassPermissions",
        }),
        targetAdapter: "claude",
        targetAvailableModes: claudeModes,
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
        },
        allowSameAdapterModeClamp: false,
      }),
    ).toBeNull();

    // Top-level Claude default -> Codex auto / omitted mode succeeds, full-access clamps to "auto"
    const claudeToCodex = admitFailoverTargetWithPermissions({
      target: makeTarget({ provider: "codex", model: "gpt-5.4", modeId: "full-access" }),
      targetAdapter: "codex",
      targetAvailableModes: codexModes,
      sessionCeiling: {
        provider: "claude",
        adapter: "claude",
        modeId: "default",
        availableModes: claudeModes,
      },
      allowSameAdapterModeClamp: true,
    });
    expect(claudeToCodex).toEqual({
      provider: "codex",
      model: "gpt-5.4",
      modeId: "auto",
    });

    // Top-level interactive rejects elevated permission options (auto_accept, danger-full-access, approval_policy: never)
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "opencode",
          model: "gpt-4.1",
          options: { auto_accept: true },
        }),
        targetAdapter: "opencode",
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
        },
      }),
    ).toBeNull();

    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({
          provider: "codex",
          model: "gpt-5.4",
          options: { approval_policy: "never" },
        }),
        targetAdapter: "codex",
        targetAvailableModes: codexModes,
        sessionCeiling: {
          provider: "claude",
          adapter: "claude",
          modeId: "default",
          availableModes: claudeModes,
        },
      }),
    ).toBeNull();

    // Child with missing parent record (hasParentHierarchy: true, parentCeiling: null) MUST NOT be treated as top-level
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
        targetAdapter: "claude",
        targetAvailableModes: claudeModes,
        hasParentHierarchy: true,
        parentCeiling: null,
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
        },
      }),
    ).toBeNull();

    // Child whose parent has modeId: null (default interactive, NOT unrestricted) clamps cross-adapter target to safe "default" without escalating
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "claude",
          model: "claude-sonnet-4-6",
          modeId: "bypassPermissions",
        }),
        targetAdapter: "claude",
        targetAvailableModes: claudeModes,
        hasParentHierarchy: true,
        parentCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: null,
          availableModes: codexModes,
        },
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
        },
      }),
    ).toEqual({
      admitted: {
        provider: "claude",
        model: "claude-sonnet-4-6",
        modeId: "default",
      },
      reason: "clamped_mode",
      clampedFromMode: "bypassPermissions",
      clampedToMode: "default",
      ceilingSource: "parent",
    });
  });

  it("clamps read-only and restricted subagents switching to Antigravity full-access profiles and skips when no safe mode exists", () => {
    const antigravityModes = [
      { id: "default", label: "Default" },
      { id: "accept-edits", label: "Accept edits" },
      { id: "plan", label: "Plan" },
      { id: "full-access", label: "Full access", isUnattended: true },
    ];
    const antigravityWithoutPlan = [
      { id: "default", label: "Default" },
      { id: "accept-edits", label: "Accept edits" },
      { id: "full-access", label: "Full access", isUnattended: true },
    ];
    const unattendedOnlyModes = [{ id: "full-access", label: "Full access", isUnattended: true }];
    const codexModes = [
      { id: "auto", label: "Auto" },
      { id: "read-only", label: "Read Only" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ];

    // 1) Read-only subagent under unrestricted parent -> Antigravity full-access clamps to "plan"
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
          profileId: "neon-assistant",
        }),
        targetAdapter: "antigravity",
        targetAvailableModes: antigravityModes,
        targetDefaultModeId: "full-access",
        hasParentHierarchy: true,
        parentCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "full-access",
          availableModes: codexModes,
        },
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "read-only",
          availableModes: codexModes,
          options: { sandbox_mode: "read-only" },
        },
      }),
    ).toEqual({
      admitted: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "plan",
        profileId: "neon-assistant",
      },
      reason: "clamped_read_only",
      clampedFromMode: "full-access",
      clampedToMode: "plan",
      ceilingSource: "session",
    });

    // 2) Auto / workspace-write subagent -> Antigravity full-access clamps to "default" (never full-access)
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
        }),
        targetAdapter: "antigravity",
        targetAvailableModes: antigravityModes,
        targetDefaultModeId: "full-access",
        hasParentHierarchy: true,
        parentCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
          options: { sandbox_mode: "workspace-write" },
        },
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
          options: { sandbox_mode: "workspace-write" },
        },
      }),
    ).toEqual({
      admitted: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "default",
      },
      reason: "clamped_mode",
      clampedFromMode: "full-access",
      clampedToMode: "default",
      ceilingSource: "parent",
    });

    // 3) Claude acceptEdits subagent -> Antigravity full-access clamps to "accept-edits"
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
        }),
        targetAdapter: "antigravity",
        targetAvailableModes: antigravityModes,
        hasParentHierarchy: true,
        parentCeiling: {
          provider: "claude",
          adapter: "claude",
          modeId: "bypassPermissions",
        },
        sessionCeiling: {
          provider: "claude",
          adapter: "claude",
          modeId: "acceptEdits",
        },
      }),
    ).toEqual({
      admitted: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "accept-edits",
      },
      reason: "clamped_mode",
      clampedFromMode: "full-access",
      clampedToMode: "accept-edits",
      ceilingSource: "session",
    });

    // 4) Antigravity model target with omitted modeId (default full-access) MUST still clamp to "default"
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "antigravity",
          model: "gemini-4-neon",
        }),
        targetAdapter: "antigravity",
        targetAvailableModes: antigravityModes,
        targetDefaultModeId: "full-access",
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
        },
      }),
    ).toEqual({
      admitted: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "default",
      },
      reason: "clamped_mode",
      clampedFromMode: "full-access",
      clampedToMode: "default",
      ceilingSource: "session",
    });

    // 5) Read-only subagent skips when Antigravity has no strict read-only ("plan"/"read-only") mode
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
        }),
        targetAdapter: "antigravity",
        targetAvailableModes: antigravityWithoutPlan,
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "read-only",
          availableModes: codexModes,
        },
      }),
    ).toEqual({
      admitted: null,
      reason: "no_safe_read_only_mode",
      ceilingSource: "session",
    });

    // 6) Interactive subagent skips when target only exposes unattended modes
    expect(
      evaluateFailoverTargetPermissions({
        target: makeTarget({
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
        }),
        targetAdapter: "antigravity",
        targetAvailableModes: unattendedOnlyModes,
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          availableModes: codexModes,
        },
      }),
    ).toEqual({
      admitted: null,
      reason: "no_safe_interactive_mode",
      ceilingSource: "session",
    });
  });
});

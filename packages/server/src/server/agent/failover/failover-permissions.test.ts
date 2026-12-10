import { describe, expect, it } from "vitest";
import {
  admitFailoverTargetWithPermissions,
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

  it("blocks cross-adapter switch from restricted non-read-only ceilings, maps strict read-only safely, and allows unrestricted ceilings", () => {
    // Restricted non-read-only parent cannot cross adapters
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
        targetAdapter: "claude",
        parentCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "auto",
          options: { sandbox_mode: "workspace-write" },
        },
      }),
    ).toBeNull();

    // Strict read-only session maps safely to read-only Claude and rejects bypassPermissions target
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "claude", modeId: "bypassPermissions" }),
        targetAdapter: "claude",
        sessionCeiling: {
          provider: "codex",
          adapter: "codex",
          modeId: "read-only",
        },
      }),
    ).toBeNull();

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

    // Child whose parent has modeId: null (default interactive, NOT unrestricted) cannot cross adapters
    expect(
      admitFailoverTargetWithPermissions({
        target: makeTarget({ provider: "claude", model: "claude-sonnet-4-6" }),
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
    ).toBeNull();
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PARENT_AGENT_ID_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { PROJECT_MAIN_ROLE_LABEL } from "../hierarchy-policy.js";
import { DaemonConfigStore } from "../../daemon-config-store.js";
import type { MutableDaemonConfig } from "../../messages.js";
import {
  FailoverConfigValidationError,
  isAgentInMainControlChain,
  ProviderFailoverService,
} from "./failover-service.js";
import { evaluateFailoverTargetPermissions } from "./failover-permissions.js";

const logger = pino({ level: "silent" });
const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-failover-svc-"));
  tempDirs.push(dir);
  return dir;
}

function makeInitialMutableConfig(
  overrides: Partial<MutableDaemonConfig> = {},
): MutableDaemonConfig {
  return {
    relay: { enabled: false, requireProtectedSecurity: false },
    mcp: { enabled: true, injectIntoAgents: true },
    cors: { allowedOrigins: [] },
    trustedProxies: ["loopback"],
    app: { baseUrl: "https://app.paseo.sh" },
    usage: { enabled: true },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    idleRuntimeCleanup: true,
    resumeOnStartup: false,
    resumePrompt: "Resume working.",
    appendSystemPrompt: "",
    mainControlAppendSystemPrompt: "",
    pluginsEnabled: false,
    plugins: {},
    skills: {},
    agentProfiles: [
      {
        id: "claude-team",
        name: "Claude Team",
        provider: "claude",
        model: "claude-sonnet-4-6",
        modeId: "bypassPermissions",
        thinkingOptionId: "high",
        options: { effort: "high" },
        rolePrompt: "Act as backup engineer.",
      },
      {
        id: "codex-mini",
        name: "Codex Mini",
        provider: "codex",
        model: "gpt-5.1-codex-mini",
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ProviderFailoverService", () => {
  it("prioritizes manual override over auto failover (even when auto failover is disabled) and respects scopes", async () => {
    const home = await makeTempHome();
    const store = new DaemonConfigStore(home, makeInitialMutableConfig(), logger);
    const service = new ProviderFailoverService({
      configStore: store,
      providerAvailability: {
        isProviderAvailable: (provider) => provider === "codex" || provider === "claude",
        supportsSessionPersistence: (provider) => provider === "codex" || provider === "claude",
      },
      logger,
    });

    try {
      await service.setManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "claude-team" },
      });

      expect(service.getStatus().manualOverride).toMatchObject({
        enabled: true,
        active: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "claude-team" },
      });

      // Normal non-Main-Control create is untouched under main_control_dispatches scope
      const directUserDecision = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        { kind: "create", isMainControlDispatch: false },
      );
      expect(directUserDecision.action).toBe("none");

      // Main Control dispatch switches to Claude Team profile with full fields + 一键强切 notice
      const mcDecision = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        { kind: "create", isMainControlDispatch: true },
      );
      expect(mcDecision.action).toBe("switch");
      if (mcDecision.action === "switch") {
        expect(mcDecision.trigger).toBe("manual_override");
        expect(mcDecision.notificationMessage).toContain("一键强切");
        expect(mcDecision.resolvedTarget).toMatchObject({
          provider: "claude",
          model: "claude-sonnet-4-6",
          modeId: "bypassPermissions",
          thinkingOptionId: "high",
          options: { effort: "high" },
          rolePrompt: "Act as backup engineer.",
          profileId: "claude-team",
        });
      }

      // Idle dispatch that already matches target skips redundant switch
      const alreadyMatched = service.evaluateRouting(
        { provider: "claude", model: "claude-sonnet-4-6" },
        {
          kind: "dispatch",
          isMainControlDispatch: true,
          currentThinkingOptionId: "high",
          currentModeId: "bypassPermissions",
          currentOptions: { effort: "high" },
          currentSystemPrompt: "Act as backup engineer.",
        },
      );
      expect(alreadyMatched.action).toBe("none");

      // projectMainReadOnly refuses cross-provider Claude override
      const readOnlyMainDecision = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        { kind: "create", isMainControlDispatch: true, projectMainReadOnly: true },
      );
      expect(readOnlyMainDecision.action).toBe("none");

      // Switching scope to "all" covers direct creates too
      await service.setManualOverride({ enabled: true, scope: "all" });
      const allScopeDecision = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        { kind: "create", isMainControlDispatch: false },
      );
      expect(allScopeDecision.action).toBe("switch");
    } finally {
      service.dispose();
    }
  });

  it("keeps reset_circuit independent of manual override unless clearManualOverride=true, and clears warnings on cancel", async () => {
    const home = await makeTempHome();
    const store = new DaemonConfigStore(
      home,
      makeInitialMutableConfig({
        failover: {
          enabled: true,
          tripThreshold: 2,
          rules: [
            {
              id: "r1",
              enabled: true,
              source: { provider: "codex" },
              targets: [{ kind: "profile", profileId: "claude-team" }],
            },
          ],
          manualOverride: {
            enabled: true,
            scope: "all",
            target: { kind: "profile", profileId: "claude-team" },
          },
        },
      }),
      logger,
    );
    const service = new ProviderFailoverService({
      configStore: store,
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      logger,
    });

    try {
      const stateChanges: string[] = [];
      service.onAgentStateChanged((agentId) => stateChanges.push(agentId));

      service.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      });
      service.recordAgentFailoverState("agent-manual", {
        trigger: "manual_override",
        phase: "switched",
        switchedAt: new Date().toISOString(),
        from: { provider: "codex", model: "gpt-5.4" },
        to: { provider: "claude", model: "claude-sonnet-4-6" },
        manualOverrideScope: "all",
      });

      // Reset circuit alone does NOT disable manual override
      const resetOnly = await service.resetCircuit({ scope: "all" });
      expect(resetOnly.resetKeys.length).toBeGreaterThan(0);
      expect(resetOnly.status.manualOverride.enabled).toBe(true);
      expect(service.getAgentFailoverState("agent-manual")).toBeDefined();

      // Reset with clearManualOverride=true disables manual override & clears manual_override warning
      const resetAndClear = await service.resetCircuit({
        scope: "all",
        clearManualOverride: true,
      });
      expect(resetAndClear.status.manualOverride.enabled).toBe(false);
      // Target is preserved when disabling without target: null
      expect(resetAndClear.status.manualOverride.target).toEqual({
        kind: "profile",
        profileId: "claude-team",
      });
      expect(service.getAgentFailoverState("agent-manual")).toBeUndefined();
      expect(stateChanges).toContain("agent-manual");

      // Passing target: null explicitly clears stored target
      const cleared = await service.setManualOverride({ enabled: false, target: null });
      expect(cleared.manualOverride.target).toBeNull();
    } finally {
      service.dispose();
    }
  });

  it("rolls back DaemonConfigStore when failover validation rejects an update", async () => {
    const home = await makeTempHome();
    const store = new DaemonConfigStore(home, makeInitialMutableConfig(), logger);
    const service = new ProviderFailoverService({
      configStore: store,
      providerAvailability: {
        isProviderAvailable: (provider) => provider === "codex",
        supportsSessionPersistence: () => true,
      },
      logger,
    });

    try {
      // Enabling manual override pointing to unavailable provider claude fails in service.onApply & rolls back
      await expect(
        service.setManualOverride({
          enabled: true,
          scope: "all",
          target: { kind: "profile", profileId: "claude-team" },
        }),
      ).rejects.toThrow(FailoverConfigValidationError);

      expect(store.get().failover?.manualOverride?.enabled).not.toBe(true);
      expect(service.getStatus().manualOverride.enabled).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("traces trusted Main Control ancestor chains without cycles", () => {
    const agents: Record<string, { labels?: Record<string, string> }> = {
      "mc-root": { labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE } },
      "pm-root": { labels: { [PROJECT_MAIN_ROLE_LABEL]: "main" } },
      "child-1": { labels: { [PARENT_AGENT_ID_LABEL]: "mc-root" } },
      "grandchild-1": { labels: { [PARENT_AGENT_ID_LABEL]: "child-1" } },
      "pm-child": { labels: { [PARENT_AGENT_ID_LABEL]: "pm-root" } },
      standalone: { labels: {} },
      "cycle-a": { labels: { [PARENT_AGENT_ID_LABEL]: "cycle-b" } },
      "cycle-b": { labels: { [PARENT_AGENT_ID_LABEL]: "cycle-a" } },
    };

    expect(isAgentInMainControlChain("mc-root", (id) => agents[id])).toBe(true);
    expect(isAgentInMainControlChain("pm-root", (id) => agents[id])).toBe(true);
    expect(isAgentInMainControlChain("child-1", (id) => agents[id])).toBe(true);
    expect(isAgentInMainControlChain("grandchild-1", (id) => agents[id])).toBe(true);
    expect(isAgentInMainControlChain("pm-child", (id) => agents[id])).toBe(true);
    expect(isAgentInMainControlChain("standalone", (id) => agents[id])).toBe(false);
    expect(isAgentInMainControlChain("cycle-a", (id) => agents[id])).toBe(false);
  });

  it("skips targets rejected by admitTarget, deep-compares options with default service_tier normalization, and checks rolePrompt", async () => {
    const home = await makeTempHome();
    const store = new DaemonConfigStore(
      home,
      makeInitialMutableConfig({
        failover: {
          enabled: true,
          tripThreshold: 2,
          rules: [
            {
              id: "r1",
              enabled: true,
              source: { provider: "codex" },
              targets: [
                { kind: "profile", profileId: "claude-team" },
                {
                  kind: "model",
                  provider: "codex",
                  model: "gpt-5-mini",
                  options: { service_tier: "standard", nested: { a: 1, b: 2 } },
                },
              ],
            },
          ],
        },
      }),
      logger,
    );
    const service = new ProviderFailoverService({
      configStore: store,
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      logger,
    });

    try {
      service.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      });

      const fallbackDecision = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        {
          kind: "create",
          admitTarget: (candidate) => (candidate.provider === "claude" ? null : candidate),
        },
      );
      expect(fallbackDecision.action).toBe("switch");
      if (fallbackDecision.action === "switch") {
        expect(fallbackDecision.resolvedTarget.provider).toBe("codex");
        expect(fallbackDecision.resolvedTarget.model).toBe("gpt-5-mini");
      }

      await service.setManualOverride({
        enabled: true,
        scope: "all",
        target: {
          kind: "model",
          provider: "codex",
          model: "gpt-5-mini",
          options: { service_tier: "standard", nested: { b: 2, a: 1 } },
        },
      });
      const alreadyMatched = service.evaluateRouting(
        { provider: "codex", model: "gpt-5-mini" },
        {
          kind: "dispatch",
          currentOptions: { nested: { a: 1, b: 2 } },
        },
      );
      expect(alreadyMatched.action).toBe("none");

      const nestedMismatch = service.evaluateRouting(
        { provider: "codex", model: "gpt-5-mini" },
        {
          kind: "dispatch",
          currentOptions: { nested: { a: 1, b: 999 } },
        },
      );
      expect(nestedMismatch.action).toBe("switch");

      await service.setManualOverride({
        enabled: true,
        scope: "all",
        target: { kind: "profile", profileId: "claude-team" },
      });
      const missingRole = service.evaluateRouting(
        { provider: "claude", model: "claude-sonnet-4-6" },
        {
          kind: "dispatch",
          currentThinkingOptionId: "high",
          currentModeId: "bypassPermissions",
          currentSystemPrompt: "Base prompt only",
        },
      );
      expect(missingRole.action).toBe("switch");

      const matchingRole = service.evaluateRouting(
        { provider: "claude", model: "claude-sonnet-4-6" },
        {
          kind: "dispatch",
          currentThinkingOptionId: "high",
          currentModeId: "bypassPermissions",
          currentOptions: { effort: "high" },
          currentSystemPrompt: "Act as backup engineer.\n\nBase prompt only",
        },
      );
      expect(matchingRole.action).toBe("none");
    } finally {
      service.dispose();
    }
  });

  it("emits structured routing logs for direct switch, clamped-mode switch, and permission-based skip", async () => {
    const info = vi.fn();
    const warn = vi.fn();
    const debug = vi.fn();
    const spyLogger = { info, warn, debug } as unknown as pino.Logger;
    const service = new ProviderFailoverService({
      initialConfig: {
        enabled: false,
        manualOverride: {
          enabled: true,
          scope: "main_control_dispatches",
          target: { kind: "profile", profileId: "neon-assistant" },
        },
      },
      getAgentProfiles: () => [
        {
          id: "neon-assistant",
          name: "neon 助手",
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
        },
      ],
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      logger: spyLogger,
    });

    try {
      // 1) Direct switch without clamping
      const direct = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        {
          kind: "create",
          isMainControlDispatch: true,
          evaluateTargetAdmission: (candidate) =>
            evaluateFailoverTargetPermissions({
              target: candidate,
              targetAdapter: candidate.provider,
              targetAvailableModes: [
                { id: "default", label: "Default" },
                { id: "plan", label: "Plan" },
                { id: "full-access", label: "Full access", isUnattended: true },
              ],
              sessionCeiling: {
                provider: "codex",
                adapter: "codex",
                modeId: "full-access",
              },
            }),
        },
      );
      expect(direct.action).toBe("switch");
      expect(info).toHaveBeenLastCalledWith(
        expect.objectContaining({
          trigger: "manual_override",
          decision: "switch",
          reason: "admitted",
          targetModeId: "full-access",
          profileId: "neon-assistant",
        }),
        "Provider failover routing applied",
      );

      // 2) Clamped switch for read-only subagent
      const clamped = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        {
          kind: "create",
          isMainControlDispatch: true,
          evaluateTargetAdmission: (candidate) =>
            evaluateFailoverTargetPermissions({
              target: candidate,
              targetAdapter: candidate.provider,
              targetAvailableModes: [
                { id: "default", label: "Default" },
                { id: "plan", label: "Plan" },
                { id: "full-access", label: "Full access", isUnattended: true },
              ],
              sessionCeiling: {
                provider: "codex",
                adapter: "codex",
                modeId: "read-only",
              },
            }),
        },
      );
      expect(clamped.action).toBe("switch");
      if (clamped.action === "switch") {
        expect(clamped.resolvedTarget.modeId).toBe("plan");
      }
      expect(info).toHaveBeenLastCalledWith(
        expect.objectContaining({
          trigger: "manual_override",
          decision: "switch_clamped",
          reason: "clamped_read_only",
          ceilingSource: "session",
          clampedFromMode: "full-access",
          clampedToMode: "plan",
          targetModeId: "plan",
        }),
        "Provider failover routing applied with clamped mode",
      );

      // 3) Skipped when target has no safe read-only mode
      const skipped = service.evaluateRouting(
        { provider: "codex", model: "gpt-5.4" },
        {
          kind: "dispatch",
          agentId: "sub-ro-1",
          isMainControlDispatch: true,
          evaluateTargetAdmission: (candidate) =>
            evaluateFailoverTargetPermissions({
              target: candidate,
              targetAdapter: candidate.provider,
              targetAvailableModes: [
                { id: "default", label: "Default" },
                { id: "full-access", label: "Full access", isUnattended: true },
              ],
              sessionCeiling: {
                provider: "codex",
                adapter: "codex",
                modeId: "read-only",
              },
            }),
        },
      );
      expect(skipped.action).toBe("none");
      expect(warn).toHaveBeenLastCalledWith(
        expect.objectContaining({
          kind: "dispatch",
          agentId: "sub-ro-1",
          trigger: "manual_override",
          decision: "skip",
          reason: "no_safe_read_only_mode",
          ceilingSource: "session",
        }),
        "Provider failover routing skipped",
      );
    } finally {
      service.dispose();
    }
  });
});

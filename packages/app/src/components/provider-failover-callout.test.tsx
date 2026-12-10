import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import type { ProviderFailoverStatus } from "@getpaseo/protocol/provider-failover";
import { buildProviderFailoverCalloutPolicy } from "./provider-failover-callout-policy";
import {
  hasDaemonManagePermission,
  hasDaemonReadPermission,
  resolveAgentFailoverState,
} from "@/data/provider-failover";

const fakeT = ((key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key) as unknown as TFunction;

function buildStatus(overrides: Partial<ProviderFailoverStatus> = {}): ProviderFailoverStatus {
  return {
    enabled: true,
    windowMs: 3_600_000,
    manualOverride: {
      enabled: false,
      active: false,
      scope: "main_control_dispatches",
      target: null,
    },
    circuits: [],
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

describe("provider-failover-callout-policy", () => {
  it("returns null when all circuits are closed and manual override is inactive", () => {
    const status = buildStatus({
      circuits: [
        {
          key: "provider:codex",
          scope: "provider",
          provider: "codex",
          state: "CLOSED",
          score: 1,
          threshold: 6,
          eventCount: 1,
        },
      ],
    });
    expect(buildProviderFailoverCalloutPolicy({ serverId: "srv-1", status, t: fakeT })).toBeNull();
  });

  it("produces a persistent non-dismissible callout when manual override is enabled (active or invalid target)", () => {
    const activeStatus = buildStatus({
      manualOverride: {
        enabled: true,
        active: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "prof-claude" },
      },
    });

    const activePolicy = buildProviderFailoverCalloutPolicy({
      serverId: "srv-1",
      status: activeStatus,
      t: fakeT,
      profiles: [{ id: "prof-claude", name: "Claude Rescue" }],
    });

    expect(activePolicy?.kind).toBe("manual_override");
    expect(activePolicy?.dismissible).toBe(false);
    expect(activePolicy?.primaryActionLabel).toBe("providerFailover.callout.manualCancel");
    expect(activePolicy?.description).toContain("Claude Rescue");
    expect(activePolicy?.settingsRoute).toBe("/settings/hosts/srv-1/failover");

    const invalidTargetPolicy = buildProviderFailoverCalloutPolicy({
      serverId: "srv-1",
      status: buildStatus({
        manualOverride: {
          enabled: true,
          active: false,
          scope: "all",
          target: { kind: "profile", profileId: "deleted-profile" },
        },
      }),
      t: fakeT,
    });
    expect(invalidTargetPolicy?.kind).toBe("manual_override");
    expect(invalidTargetPolicy?.dismissible).toBe(false);
    expect(invalidTargetPolicy?.variant).toBe("error");
    expect(invalidTargetPolicy?.primaryActionLabel).toBe("providerFailover.callout.manualCancel");

    const readOnlyPolicy = buildProviderFailoverCalloutPolicy({
      serverId: "srv-1",
      status: activeStatus,
      canManageDaemon: false,
      t: fakeT,
    });
    expect(readOnlyPolicy?.primaryActionLabel).toBeNull();
  });

  it("produces a circuit callout when a route or provider is OPEN or HALF_OPEN and clears on recovery", () => {
    const trippedStatus = buildStatus({
      circuits: [
        {
          key: "route:codex:gpt-5.4",
          scope: "route",
          provider: "codex",
          model: "gpt-5.4",
          state: "OPEN",
          score: 5,
          threshold: 5,
          eventCount: 5,
          activeTarget: { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
        },
      ],
    });

    const policy = buildProviderFailoverCalloutPolicy({
      serverId: "srv-1",
      status: trippedStatus,
      t: fakeT,
      providers: [
        {
          provider: "claude",
          label: "Claude Code",
          models: [{ id: "claude-sonnet-4-5", label: "Sonnet 4.5" }],
        },
      ],
    });
    expect(policy?.kind).toBe("circuit");
    expect(policy?.variant).toBe("error");
    expect(policy?.description).toContain("codex · gpt-5.4");
    expect(policy?.description).toContain("Claude Code · Sonnet 4.5");

    const recovered = buildStatus({
      circuits: [{ ...trippedStatus.circuits[0]!, state: "CLOSED", score: 0, eventCount: 0 }],
    });
    expect(
      buildProviderFailoverCalloutPolicy({ serverId: "srv-1", status: recovered, t: fakeT }),
    ).toBeNull();
  });

  it("uses agent snapshot providerFailover as sole authority and checks daemon permissions", () => {
    const autoState = {
      trigger: "auto_failover" as const,
      phase: "switched" as const,
      switchedAt: "2026-12-10T10:00:00.000Z",
      from: { provider: "codex", model: "gpt-5.4" },
      to: { provider: "claude", model: "claude-sonnet-4-5" },
    };

    expect(
      resolveAgentFailoverState({
        supported: false,
        agentProviderFailover: autoState,
      }),
    ).toBeNull();

    expect(
      resolveAgentFailoverState({
        supported: true,
        agentProviderFailover: autoState,
      }),
    ).toEqual(autoState);

    expect(
      resolveAgentFailoverState({
        supported: true,
        agentProviderFailover: null,
      }),
    ).toBeNull();

    expect(hasDaemonReadPermission(undefined)).toBe(true);
    expect(hasDaemonReadPermission(["workspace.read"])).toBe(false);
    expect(hasDaemonReadPermission(["daemon.read"])).toBe(true);
    expect(hasDaemonManagePermission(["daemon.read"])).toBe(false);
    expect(hasDaemonManagePermission(["daemon.read", "daemon.manage"])).toBe(true);
  });
});

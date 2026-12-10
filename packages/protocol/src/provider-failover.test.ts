import { describe, expect, test } from "vitest";
import {
  AgentProviderFailoverStateSchema,
  AgentSnapshotPayloadSchema,
  DEFAULT_PROVIDER_FAILOVER_CONFIG,
  DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE,
  MutableDaemonConfigPatchSchema,
  MutableDaemonConfigSchema,
  PROVIDER_FAILOVER_LIMITS,
  ProviderFailoverCircuitEntryScopeSchema,
  ProviderFailoverCircuitStateSchema,
  ProviderFailoverConfigSchema,
  ProviderFailoverInFlightPolicySchema,
  ProviderFailoverManualOverrideConfigSchema,
  ProviderFailoverManualOverrideScopeSchema,
  ProviderFailoverResetScopeSchema,
  ProviderFailoverSessionPhaseSchema,
  ProviderFailoverStatusSchema,
  ProviderFailoverTargetSchema,
  ProviderFailoverTriggerKindSchema,
  ServerInfoStatusPayloadSchema,
  SessionEventSubscriptionSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WSInboundMessageSchema,
  WSOutboundMessageSchema,
  resolveProviderFailoverConfig,
  resolveProviderFailoverManualOverride,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

const SAMPLE_TIMESTAMP = "2026-12-10T12:00:00.000Z";
const SAMPLE_COOLDOWN_UNTIL = "2026-12-10T12:30:00.000Z";

const SAMPLE_PROFILE_TARGET = {
  kind: "profile" as const,
  profileId: "profile-fallback-1",
};

const SAMPLE_MODEL_TARGET = {
  kind: "model" as const,
  provider: "claude",
  model: "claude-sonnet-4-5",
  thinkingOptionId: "high",
  options: { fast_mode: true, service_tier: "default" },
};

const SAMPLE_AFFECTED_AUTO = {
  agentId: "agent-auto-1",
  trigger: "auto_failover" as const,
  phase: "switched" as const,
  switchedAt: SAMPLE_TIMESTAMP,
  from: { provider: "codex", model: "gpt-5.4", serviceTier: "fast" },
  to: { provider: "claude", model: "claude-sonnet-4-5", thinkingOptionId: "high" },
  ruleId: "rule-codex-fast",
  circuitKey: "route:rule-codex-fast",
  reasonCode: "circuit_open",
};

const SAMPLE_AFFECTED_MANUAL = {
  agentId: "agent-manual-1",
  trigger: "manual_override" as const,
  phase: "deferred_until_idle" as const,
  switchedAt: SAMPLE_TIMESTAMP,
  from: { provider: "codex", model: "gpt-5.4" },
  to: { provider: "claude", profileId: "profile-fallback-1" },
  manualOverrideScope: "main_control_dispatches" as const,
  reasonCode: "manual_override",
};

const SAMPLE_STATUS = {
  enabled: true,
  windowMs: DEFAULT_PROVIDER_FAILOVER_CONFIG.windowMs,
  manualOverride: {
    enabled: true,
    active: true,
    scope: "main_control_dispatches" as const,
    target: SAMPLE_PROFILE_TARGET,
    updatedAt: SAMPLE_TIMESTAMP,
  },
  circuits: [
    {
      key: "route:rule-codex-fast",
      scope: "route" as const,
      provider: "codex",
      model: "gpt-5.4",
      serviceTier: "fast",
      ruleId: "rule-codex-fast",
      state: "OPEN" as const,
      score: 5,
      threshold: 5,
      eventCount: 5,
      reconnectCount: 3,
      lastEventAt: SAMPLE_TIMESTAMP,
      openedAt: SAMPLE_TIMESTAMP,
      cooldownUntil: SAMPLE_COOLDOWN_UNTIL,
      escalationCount: 1,
      activeTarget: SAMPLE_MODEL_TARGET,
      recentEvents: [
        {
          occurredAt: SAMPLE_TIMESTAMP,
          weight: 2,
          kind: "heavy_retry",
          agentId: "agent-auto-1",
          retryCount: 3,
          durationMs: 185_000,
        },
      ],
    },
    {
      key: "provider:codex",
      scope: "provider" as const,
      provider: "codex",
      state: "MANUAL_OVERRIDE" as const,
      score: 6,
      threshold: 6,
      eventCount: 4,
      cooldownUntil: null,
      activeTarget: SAMPLE_PROFILE_TARGET,
    },
  ],
  affectedAgents: [SAMPLE_AFFECTED_AUTO, SAMPLE_AFFECTED_MANUAL],
  updatedAt: SAMPLE_TIMESTAMP,
};

describe("provider failover config schema and defaults", () => {
  test("accepts an empty config object and resolves shared defaults", () => {
    const parsed = ProviderFailoverConfigSchema.parse({});
    expect(parsed).toEqual({});

    const resolved = resolveProviderFailoverConfig(parsed);
    expect(resolved).toEqual({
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
      manualOverride: {
        enabled: false,
        scope: "main_control_dispatches",
      },
    });
    expect(DEFAULT_PROVIDER_FAILOVER_MANUAL_OVERRIDE).toEqual({
      enabled: false,
      scope: "main_control_dispatches",
    });
  });

  test("accepts a full config with rules, ordered targets, and manualOverride", () => {
    const config = {
      enabled: true,
      applyToIdleSessions: false,
      inFlightPolicy: "defer_until_idle" as const,
      windowMs: PROVIDER_FAILOVER_LIMITS.windowMs.min,
      tripThreshold: 3,
      providerTripThreshold: 8,
      cooldownMs: PROVIDER_FAILOVER_LIMITS.cooldownMs.min,
      maxCooldownMs: PROVIDER_FAILOVER_LIMITS.maxCooldownMs.max,
      heavyRetryCount: 4,
      heavyRetryDurationMs: 120_000,
      rules: [
        {
          id: "rule-1",
          source: { provider: "codex", model: "gpt-5.4", serviceTier: "fast" },
          targets: [SAMPLE_PROFILE_TARGET, SAMPLE_MODEL_TARGET],
        },
        {
          id: "rule-2",
          enabled: false,
          source: { provider: "codex" },
          targets: [{ kind: "model" as const, provider: "opencode" }],
        },
      ],
      manualOverride: {
        enabled: true,
        scope: "all" as const,
        target: SAMPLE_MODEL_TARGET,
      },
    };

    const parsed = ProviderFailoverConfigSchema.parse(config);
    expect(parsed).toEqual(config);

    const resolved = resolveProviderFailoverConfig(parsed);
    expect(resolved.rules[0]?.enabled).toBe(true);
    expect(resolved.rules[1]?.enabled).toBe(false);
    expect(resolved.manualOverride).toEqual({
      enabled: true,
      scope: "all",
      target: SAMPLE_MODEL_TARGET,
    });
  });

  test("resolves manualOverride default scope to main_control_dispatches", () => {
    const parsed = ProviderFailoverManualOverrideConfigSchema.parse({
      enabled: true,
      target: SAMPLE_PROFILE_TARGET,
    });
    expect(resolveProviderFailoverManualOverride(parsed)).toEqual({
      enabled: true,
      scope: "main_control_dispatches",
      target: SAMPLE_PROFILE_TARGET,
    });
  });

  test.each([
    ["windowMs below 1 min", { windowMs: 59_999 }],
    ["windowMs above 24 h", { windowMs: 86_400_001 }],
    ["windowMs non-integer", { windowMs: 60_000.5 }],
    ["tripThreshold zero", { tripThreshold: 0 }],
    ["tripThreshold negative", { tripThreshold: -2 }],
    ["tripThreshold non-integer", { tripThreshold: 2.5 }],
    ["providerTripThreshold zero", { providerTripThreshold: 0 }],
    ["providerTripThreshold above max", { providerTripThreshold: 1_001 }],
    ["cooldownMs below 1 min", { cooldownMs: 59_999 }],
    ["cooldownMs above 24 h", { cooldownMs: 86_400_001 }],
    ["maxCooldownMs below 1 min", { maxCooldownMs: 30_000 }],
    ["maxCooldownMs above 24 h", { maxCooldownMs: 86_400_001 }],
    ["heavyRetryCount zero", { heavyRetryCount: 0 }],
    ["heavyRetryCount negative", { heavyRetryCount: -1 }],
    ["heavyRetryCount above max", { heavyRetryCount: 101 }],
    ["heavyRetryDurationMs below min", { heavyRetryDurationMs: 999 }],
    ["heavyRetryDurationMs above max", { heavyRetryDurationMs: 3_600_001 }],
    ["heavyRetryDurationMs non-integer", { heavyRetryDurationMs: 1_500.25 }],
  ])("rejects invalid threshold: %s", (_label, invalidConfig) => {
    expect(ProviderFailoverConfigSchema.safeParse(invalidConfig).success).toBe(false);
  });
});

describe("provider failover target discriminated union and enums", () => {
  test("discriminates profile and model targets accurately", () => {
    expect(ProviderFailoverTargetSchema.parse(SAMPLE_PROFILE_TARGET)).toEqual(
      SAMPLE_PROFILE_TARGET,
    );
    expect(ProviderFailoverTargetSchema.parse(SAMPLE_MODEL_TARGET)).toEqual(SAMPLE_MODEL_TARGET);
    expect(
      ProviderFailoverTargetSchema.parse({ kind: "model", provider: "custom-provider" }),
    ).toEqual({ kind: "model", provider: "custom-provider" });

    for (const invalidTarget of [
      { kind: "profile" },
      { kind: "profile", profileId: "" },
      { kind: "model" },
      { kind: "model", provider: "" },
      { kind: "unknown", provider: "claude" },
      { profileId: "profile-1" },
    ]) {
      expect(ProviderFailoverTargetSchema.safeParse(invalidTarget).success).toBe(false);
    }
  });

  test("validates all failover enums and rejects unknown values", () => {
    expect(ProviderFailoverInFlightPolicySchema.parse("defer_until_idle")).toBe("defer_until_idle");
    expect(ProviderFailoverInFlightPolicySchema.safeParse("cancel_now").success).toBe(false);

    for (const state of ["CLOSED", "OPEN", "HALF_OPEN", "MANUAL_OVERRIDE"] as const) {
      expect(ProviderFailoverCircuitStateSchema.parse(state)).toBe(state);
    }
    expect(ProviderFailoverCircuitStateSchema.safeParse("PAUSED").success).toBe(false);

    for (const scope of ["route", "provider"] as const) {
      expect(ProviderFailoverCircuitEntryScopeSchema.parse(scope)).toBe(scope);
    }
    expect(ProviderFailoverCircuitEntryScopeSchema.safeParse("all").success).toBe(false);

    for (const scope of ["all", "route", "provider"] as const) {
      expect(ProviderFailoverResetScopeSchema.parse(scope)).toBe(scope);
    }
    expect(ProviderFailoverResetScopeSchema.safeParse("agent").success).toBe(false);

    for (const scope of ["main_control_dispatches", "all"] as const) {
      expect(ProviderFailoverManualOverrideScopeSchema.parse(scope)).toBe(scope);
    }
    expect(ProviderFailoverManualOverrideScopeSchema.safeParse("workspace").success).toBe(false);

    for (const trigger of ["auto_failover", "manual_override"] as const) {
      expect(ProviderFailoverTriggerKindSchema.parse(trigger)).toBe(trigger);
    }
    expect(ProviderFailoverTriggerKindSchema.safeParse("manual").success).toBe(false);

    for (const phase of ["switched", "deferred_until_idle"] as const) {
      expect(ProviderFailoverSessionPhaseSchema.parse(phase)).toBe(phase);
    }
    expect(ProviderFailoverSessionPhaseSchema.safeParse("queued").success).toBe(false);
  });
});

describe("provider failover RPCs, subscriptions, and compatibility", () => {
  test("validates inbound requests for get_status, reset_circuit, and set_manual_override", () => {
    const requests = [
      { type: "provider.failover.get_status.request", requestId: "req-1" },
      { type: "provider.failover.reset_circuit.request", requestId: "req-2" },
      {
        type: "provider.failover.reset_circuit.request",
        requestId: "req-3",
        scope: "route",
        key: "route:rule-codex-fast",
        provider: "codex",
        ruleId: "rule-codex-fast",
        clearManualOverride: true,
      },
      {
        type: "provider.failover.set_manual_override.request",
        requestId: "req-4",
        enabled: true,
        scope: "main_control_dispatches",
        target: SAMPLE_PROFILE_TARGET,
      },
      {
        type: "provider.failover.set_manual_override.request",
        requestId: "req-5",
        enabled: false,
        target: null,
      },
    ];

    for (const message of requests) {
      expect(SessionInboundMessageSchema.parse(message)).toEqual(message);
      expect(WSInboundMessageSchema.parse({ type: "session", message })).toEqual({
        type: "session",
        message,
      });
    }

    expect(
      SessionInboundMessageSchema.safeParse({
        type: "provider.failover.set_manual_override.request",
        requestId: "req-bad",
        scope: "all",
      }).success,
    ).toBe(false);
  });

  test("validates outbound responses and status_changed push in both Zod and zod-aot", () => {
    const messages = [
      {
        type: "provider.failover.get_status.response",
        payload: { requestId: "req-1", status: SAMPLE_STATUS, error: null },
      },
      {
        type: "provider.failover.get_status.response",
        payload: { requestId: "req-1-err", status: null, error: "Failover unavailable" },
      },
      {
        type: "provider.failover.reset_circuit.response",
        payload: {
          requestId: "req-2",
          resetKeys: ["route:rule-codex-fast"],
          status: SAMPLE_STATUS,
          error: null,
        },
      },
      {
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: "req-4",
          manualOverride: SAMPLE_STATUS.manualOverride,
          status: SAMPLE_STATUS,
          error: null,
        },
      },
      {
        type: "provider.failover.status_changed",
        payload: { subscriptionId: "sub-1", status: SAMPLE_STATUS },
      },
      {
        type: "provider.failover.status_changed",
        payload: { status: SAMPLE_STATUS },
      },
    ];

    for (const message of messages) {
      const envelope = { type: "session", message };
      expect(SessionOutboundMessageSchema.parse(message)).toEqual(message);
      expect(WSOutboundMessageSchema.parse(envelope)).toEqual(envelope);
      expect(validateWSOutboundMessage(envelope)).toEqual({ success: true, data: envelope });
    }

    const malformed = {
      type: "session",
      message: {
        type: "provider.failover.status_changed",
        payload: {
          status: {
            ...SAMPLE_STATUS,
            circuits: [{ ...SAMPLE_STATUS.circuits[0], state: "UNKNOWN_STATE" }],
          },
        },
      },
    };
    expect(WSOutboundMessageSchema.safeParse(malformed).success).toBe(false);
    expect(validateWSOutboundMessage(malformed).success).toBe(false);
  });

  test("registers provider.failover.status_changed in SessionEventSubscriptionSchema and gates feature on server_info", () => {
    expect(SessionEventSubscriptionSchema.parse("provider.failover.status_changed")).toBe(
      "provider.failover.status_changed",
    );

    const legacyServerInfo = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv-legacy",
      features: {},
    });
    expect(legacyServerInfo.features?.providerFailover).toBeUndefined();

    const capableServerInfo = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv-new",
      features: { providerFailover: true },
    });
    expect(capableServerInfo.features?.providerFailover).toBe(true);
  });

  test("keeps failover optional on mutable daemon config and patch schemas for older hosts", () => {
    const legacyConfig = { mcp: { injectIntoAgents: false } };
    const parsedLegacy = MutableDaemonConfigSchema.parse(legacyConfig);
    expect(parsedLegacy.failover).toBeUndefined();

    const failover = {
      enabled: true,
      windowMs: 1_800_000,
      manualOverride: { enabled: true, target: SAMPLE_PROFILE_TARGET },
    };
    const parsedWithFailover = MutableDaemonConfigSchema.parse({ ...legacyConfig, failover });
    expect(parsedWithFailover.failover).toEqual(failover);

    const legacyOmitted = MutableDaemonConfigSchema.omit({ failover: true });
    expect(legacyOmitted.parse({ ...legacyConfig, failover })).toMatchObject(legacyConfig);

    expect(MutableDaemonConfigPatchSchema.parse({ failover }).failover).toEqual(failover);
  });

  test("attaches optional structured providerFailover state on AgentSnapshotPayload distinguishing manual vs auto", () => {
    const baseSnapshot = {
      id: "agent-1",
      provider: "claude",
      cwd: "/repo",
      model: "claude-sonnet-4-5",
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
      lastUserMessageAt: null,
      status: "idle" as const,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: "default",
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: "Session",
    };

    expect(AgentSnapshotPayloadSchema.parse(baseSnapshot).providerFailover).toBeUndefined();

    const { agentId: _autoId, ...autoState } = SAMPLE_AFFECTED_AUTO;
    const { agentId: _manualId, ...manualState } = SAMPLE_AFFECTED_MANUAL;

    expect(AgentProviderFailoverStateSchema.parse(autoState)).toEqual(autoState);
    expect(AgentProviderFailoverStateSchema.parse(manualState)).toEqual(manualState);

    const withAuto = AgentSnapshotPayloadSchema.parse({
      ...baseSnapshot,
      providerFailover: autoState,
    });
    expect(withAuto.providerFailover?.trigger).toBe("auto_failover");

    const withManual = AgentSnapshotPayloadSchema.parse({
      ...baseSnapshot,
      providerFailover: manualState,
    });
    expect(withManual.providerFailover?.trigger).toBe("manual_override");

    const envelope = {
      type: "session",
      message: {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: withManual,
        },
      },
    };
    expect(validateWSOutboundMessage(envelope).success).toBe(true);
    expect(ProviderFailoverStatusSchema.parse(SAMPLE_STATUS).affectedAgents).toHaveLength(2);
  });
});

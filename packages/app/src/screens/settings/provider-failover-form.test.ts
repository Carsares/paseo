import { describe, expect, it } from "vitest";
import { DEFAULT_PROVIDER_FAILOVER_CONFIG } from "@getpaseo/protocol/provider-failover";
import { buildProviderFailoverConfigPatch } from "@/data/daemon-config";
import {
  addFailoverRule,
  addFailoverTarget,
  createProviderFailoverDraft,
  formatFailoverRouteRefLabel,
  formatFailoverTargetLabel,
  moveFailoverRule,
  moveFailoverTarget,
  removeFailoverRule,
  removeFailoverTarget,
  restoreProviderFailoverDefaults,
  selectFailoverModelTarget,
  updateFailoverRule,
  updateFailoverTarget,
  validateProviderFailoverDraft,
} from "./provider-failover-form";

describe("provider-failover-form", () => {
  it("converts defaults and persisted ms values to friendly minutes/seconds and serializes back without manualOverride", () => {
    const draft = createProviderFailoverDraft({
      enabled: true,
      applyToIdleSessions: false,
      windowMs: 1_800_000,
      tripThreshold: 4,
      providerTripThreshold: 8,
      cooldownMs: 600_000,
      maxCooldownMs: 3_600_000,
      heavyRetryCount: 2,
      heavyRetryDurationMs: 45_000,
      rules: [
        {
          id: "rule-a",
          enabled: true,
          source: { provider: "codex", model: "gpt-5.4", serviceTier: "priority" },
          targets: [
            { kind: "profile", profileId: "profile-claude" },
            { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
          ],
        },
      ],
      manualOverride: {
        enabled: true,
        scope: "all",
        target: { kind: "profile", profileId: "profile-claude" },
      },
    });

    expect(draft.windowMinutes).toBe("30");
    expect(draft.cooldownMinutes).toBe("10");
    expect(draft.maxCooldownMinutes).toBe("60");
    expect(draft.heavyRetryDurationSeconds).toBe("45");

    const validated = validateProviderFailoverDraft(draft);
    expect(validated.valid).toBe(true);
    if (!validated.valid) return;

    expect(validated.value.windowMs).toBe(1_800_000);
    expect(validated.value.cooldownMs).toBe(600_000);
    expect(validated.value.maxCooldownMs).toBe(3_600_000);
    expect(validated.value.heavyRetryDurationMs).toBe(45_000);
    expect("manualOverride" in validated.value).toBe(false);

    const patch = buildProviderFailoverConfigPatch(validated.value);
    expect(patch.failover).toBeDefined();
    expect("manualOverride" in (patch.failover ?? {})).toBe(false);
  });

  it("enforces shared range limits and cross-field constraints", () => {
    const base = createProviderFailoverDraft(DEFAULT_PROVIDER_FAILOVER_CONFIG);

    const badRange = validateProviderFailoverDraft({
      ...base,
      windowMinutes: "0",
      heavyRetryDurationSeconds: "9999",
      tripThreshold: "abc",
    });
    expect(badRange.valid).toBe(false);
    expect(badRange.errors.fields.windowMinutes).toEqual({
      code: "outOfRange",
      min: 1,
      max: 1440,
    });
    expect(badRange.errors.fields.heavyRetryDurationSeconds).toEqual({
      code: "outOfRange",
      min: 1,
      max: 3600,
    });
    expect(badRange.errors.fields.tripThreshold).toEqual({ code: "integerRequired" });

    const badCross = validateProviderFailoverDraft({
      ...base,
      cooldownMinutes: "60",
      maxCooldownMinutes: "30",
    });
    expect(badCross.valid).toBe(false);
    expect(badCross.errors.fields.maxCooldownMinutes).toEqual({
      code: "maxCooldownBelowCooldown",
    });

    // providerTripThreshold < tripThreshold is intentionally allowed (>= 1 independently).
    const providerLowerThanRoute = validateProviderFailoverDraft({
      ...base,
      tripThreshold: "10",
      providerTripThreshold: "3",
    });
    expect(providerLowerThanRoute.valid).toBe(true);
    if (providerLowerThanRoute.valid) {
      expect(providerLowerThanRoute.value.tripThreshold).toBe(10);
      expect(providerLowerThanRoute.value.providerTripThreshold).toBe(3);
    }
  });

  it("restores threshold defaults while keeping configured fallback rules", () => {
    let draft = createProviderFailoverDraft({
      enabled: true,
      applyToIdleSessions: false,
      windowMs: 600_000,
      tripThreshold: 2,
    });
    draft = addFailoverRule(draft, {
      sourceProvider: "codex",
      defaultTarget: { key: "t1", kind: "profile", profileId: "p1" },
    });

    const restored = restoreProviderFailoverDefaults(draft);
    expect(restored.enabled).toBe(DEFAULT_PROVIDER_FAILOVER_CONFIG.enabled);
    expect(restored.applyToIdleSessions).toBe(DEFAULT_PROVIDER_FAILOVER_CONFIG.applyToIdleSessions);
    expect(restored.windowMinutes).toBe("60");
    expect(restored.tripThreshold).toBe("5");
    expect(restored.rules).toHaveLength(1);
  });

  it("supports adding, updating, reordering, and deleting rules and ordered targets", () => {
    let draft = createProviderFailoverDraft();
    draft = addFailoverRule(draft, { sourceProvider: "codex" });
    draft = addFailoverRule(draft, { sourceProvider: "claude" });
    const [firstRule, secondRule] = draft.rules;
    expect(draft.rules).toHaveLength(2);

    draft = moveFailoverRule(draft, secondRule.id, "up");
    expect(draft.rules.map((r) => r.id)).toEqual([secondRule.id, firstRule.id]);

    draft = updateFailoverRule(draft, firstRule.id, {
      sourceModel: "gpt-5.4",
      sourceServiceTier: "flex",
    });
    draft = addFailoverTarget(draft, firstRule.id, { kind: "profile", profileId: "preset-a" });
    draft = addFailoverTarget(draft, firstRule.id, {
      kind: "model",
      provider: "claude",
      model: "claude-sonnet-4-5",
    });

    const ruleAfterTargets = draft.rules.find((r) => r.id === firstRule.id);
    expect(ruleAfterTargets?.targets).toHaveLength(2);
    const [t1, t2] = ruleAfterTargets!.targets;

    draft = moveFailoverTarget(draft, firstRule.id, t2.key, "up");
    expect(draft.rules.find((r) => r.id === firstRule.id)?.targets.map((t) => t.key)).toEqual([
      t2.key,
      t1.key,
    ]);

    draft = updateFailoverTarget(draft, firstRule.id, t1.key, () => ({
      key: t1.key,
      kind: "profile",
      profileId: "preset-b",
    }));
    expect(draft.rules.find((r) => r.id === firstRule.id)?.targets[1]).toMatchObject({
      kind: "profile",
      profileId: "preset-b",
    });

    draft = removeFailoverTarget(draft, firstRule.id, t2.key);
    expect(draft.rules.find((r) => r.id === firstRule.id)?.targets).toHaveLength(1);

    draft = removeFailoverRule(draft, secondRule.id);
    expect(draft.rules).toHaveLength(1);
  });

  it("rejects rules missing source provider or valid targets", () => {
    let draft = createProviderFailoverDraft();
    draft = addFailoverRule(draft, { sourceProvider: "" });
    const ruleId = draft.rules[0]!.id;

    const invalidEmpty = validateProviderFailoverDraft(draft);
    expect(invalidEmpty.valid).toBe(false);
    expect(invalidEmpty.errors.rules[ruleId]).toEqual({
      sourceProvider: "sourceProviderRequired",
      targets: "targetsRequired",
    });

    draft = updateFailoverRule(draft, ruleId, { sourceProvider: "codex" });
    draft = addFailoverTarget(draft, ruleId, { kind: "profile", profileId: "" });
    const invalidTarget = validateProviderFailoverDraft(draft);
    expect(invalidTarget.valid).toBe(false);
    expect(invalidTarget.errors.rules[ruleId]).toEqual({
      targets: "targetInvalid",
    });
  });

  it("formats target and route labels from host profiles and provider metadata", () => {
    const profiles = [{ id: "prof-1", name: "Fast Reviewer" }];
    const providers = [
      {
        provider: "claude",
        label: "Claude Code",
        models: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
      },
    ];

    expect(
      formatFailoverTargetLabel({ kind: "profile", profileId: "prof-1" }, profiles, providers),
    ).toBe("Fast Reviewer");
    expect(
      formatFailoverTargetLabel(
        { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
        profiles,
        providers,
      ),
    ).toBe("Claude Code · Claude Sonnet 4.5");
    expect(
      formatFailoverRouteRefLabel(
        { provider: "claude", model: "claude-sonnet-4-5", profileId: "prof-1" },
        profiles,
        providers,
      ),
    ).toBe("Fast Reviewer");
  });

  it("generates unique rule IDs skipping persisted rule-1 and flags duplicate persisted rule IDs", () => {
    const persisted = createProviderFailoverDraft({
      rules: [
        {
          id: "rule-1",
          enabled: true,
          source: { provider: "codex" },
          targets: [{ kind: "profile", profileId: "p1" }],
        },
      ],
    });
    const withSecond = addFailoverRule(persisted, { sourceProvider: "claude" });
    expect(withSecond.rules.map((r) => r.id)).toEqual(["rule-1", "rule-2"]);

    const duplicatePersisted = createProviderFailoverDraft({
      rules: [
        {
          id: "rule-1",
          enabled: true,
          source: { provider: "codex" },
          targets: [{ kind: "profile", profileId: "p1" }],
        },
        {
          id: "rule-1",
          enabled: true,
          source: { provider: "claude" },
          targets: [{ kind: "profile", profileId: "p2" }],
        },
      ],
    });
    const validated = validateProviderFailoverDraft(duplicatePersisted);
    expect(validated.valid).toBe(false);
    expect(validated.errors.rules["rule-1"]?.duplicateId).toBe("duplicateRuleId");
  });

  it("preserves options and thinkingOptionId on unchanged model targets and clears them when switching", () => {
    const draft = createProviderFailoverDraft({
      rules: [
        {
          id: "rule-1",
          enabled: true,
          source: { provider: "codex" },
          targets: [
            {
              kind: "model",
              provider: "codex",
              model: "gpt-5.4",
              thinkingOptionId: "xhigh",
              options: { service_tier: "priority" },
            },
          ],
        },
      ],
    });

    const unchanged = validateProviderFailoverDraft(draft);
    expect(unchanged.valid).toBe(true);
    if (unchanged.valid) {
      expect(unchanged.value.rules?.[0]?.targets[0]).toEqual({
        kind: "model",
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "xhigh",
        options: { service_tier: "priority" },
      });
    }

    const originalTarget = draft.rules[0]!.targets[0]!;
    const switched = selectFailoverModelTarget(originalTarget, "claude", "claude-sonnet-4-5");
    expect(switched).toEqual({
      key: originalTarget.key,
      kind: "model",
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: "",
    });
  });
});

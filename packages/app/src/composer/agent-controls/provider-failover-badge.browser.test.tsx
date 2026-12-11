import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProviderFailoverState } from "@getpaseo/protocol/provider-failover";
import { i18n } from "@/i18n/i18next";
import { ComposerProviderFailoverBadge } from "./provider-failover-badge";

beforeEach(() => {
  vi.stubGlobal("React", React);
  void i18n.language;
});
afterEach(cleanup);

const PROFILES = [{ id: "preset-claude", name: "Claude Rescue" }];
const PROVIDERS = [
  {
    provider: "codex",
    label: "Codex",
    models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
  },
  {
    provider: "claude",
    label: "Claude Code",
    models: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
  },
];

const AUTO_STATE: AgentProviderFailoverState = {
  trigger: "auto_failover",
  phase: "switched",
  switchedAt: "2026-12-10T10:00:00.000Z",
  from: { provider: "codex", model: "gpt-5.4" },
  to: { provider: "claude", model: "claude-sonnet-4-5" },
};

const MANUAL_DEFERRED_STATE: AgentProviderFailoverState = {
  trigger: "manual_override",
  phase: "deferred_until_idle",
  switchedAt: "2026-12-10T10:05:00.000Z",
  from: { provider: "codex", model: "gpt-5.4" },
  to: { provider: "claude", model: "claude-sonnet-4-5", profileId: "preset-claude" },
  manualOverrideScope: "main_control_dispatches",
};

describe("ComposerProviderFailoverBadge (browser)", () => {
  it("renders nothing for unaffected sessions", () => {
    const { container } = render(
      <ComposerProviderFailoverBadge
        failoverState={null}
        profiles={PROFILES}
        providers={PROVIDERS}
      />,
    );
    expect(container.textContent).toBe("");
    expect(screen.queryByTestId("composer-provider-failover-badge-auto")).toBeNull();
    expect(screen.queryByTestId("composer-provider-failover-badge-manual")).toBeNull();
  });

  it("distinguishes auto failover from manual override and syncs when cleared", () => {
    const { rerender } = render(
      <ComposerProviderFailoverBadge
        failoverState={AUTO_STATE}
        profiles={PROFILES}
        providers={PROVIDERS}
      />,
    );

    const autoBadge = screen.getByTestId("composer-provider-failover-badge-auto");
    expect(autoBadge.textContent).toContain("Auto failover");

    rerender(
      <ComposerProviderFailoverBadge
        failoverState={MANUAL_DEFERRED_STATE}
        profiles={PROFILES}
        providers={PROVIDERS}
      />,
    );

    expect(screen.queryByTestId("composer-provider-failover-badge-auto")).toBeNull();
    const manualBadge = screen.getByTestId("composer-provider-failover-badge-manual");
    expect(manualBadge.textContent).toContain("Override pending");

    rerender(
      <ComposerProviderFailoverBadge
        failoverState={null}
        profiles={PROFILES}
        providers={PROVIDERS}
      />,
    );
    expect(screen.queryByTestId("composer-provider-failover-badge-manual")).toBeNull();
  });

  it("opens failover settings when pressed", () => {
    const onPress = vi.fn();
    render(
      <ComposerProviderFailoverBadge
        failoverState={MANUAL_DEFERRED_STATE}
        profiles={PROFILES}
        providers={PROVIDERS}
        onPress={onPress}
      />,
    );

    const badge = screen.getByTestId("composer-provider-failover-badge-manual");
    fireEvent.click(badge);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

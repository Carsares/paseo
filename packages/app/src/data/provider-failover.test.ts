import { describe, expect, it } from "vitest";
import {
  hasDaemonManagePermission,
  hasDaemonReadPermission,
  resolveAgentFailoverState,
} from "@/data/provider-failover";

describe("provider-failover helpers", () => {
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

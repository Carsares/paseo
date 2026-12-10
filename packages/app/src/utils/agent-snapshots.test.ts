import { describe, expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { isControlActive, readSelectOption } from "@/agent-controls/option-controls";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "./agent-snapshots";

function snapshotOptionalFields(
  input: Pick<
    Partial<AgentSnapshotPayload>,
    "pendingSubagentInbox" | "controls" | "options" | "sessionMetrics"
  >,
) {
  return {
    ...(input.pendingSubagentInbox ? { pendingSubagentInbox: input.pendingSubagentInbox } : {}),
    ...(input.controls ? { controls: input.controls } : {}),
    ...(input.options ? { options: input.options } : {}),
    ...(input.sessionMetrics ? { sessionMetrics: input.sessionMetrics } : {}),
  };
}

function createSnapshot(
  input: Partial<Omit<AgentSnapshotPayload, "labels">> & {
    labels?: Record<string, unknown>;
  } = {},
): AgentSnapshotPayload {
  return {
    id: input.id ?? "agent-1",
    provider: input.provider ?? "codex",
    cwd: input.cwd ?? "/repo",
    model: input.model ?? null,
    createdAt: input.createdAt ?? "2026-04-20T00:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-04-20T00:01:00.000Z",
    lastUserMessageAt: input.lastUserMessageAt ?? null,
    status: input.status ?? "idle",
    activeTurn: input.activeTurn,
    pendingProviderSwitch: input.pendingProviderSwitch,
    providerFailover: input.providerFailover,
    capabilities: input.capabilities ?? {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: input.currentModeId ?? null,
    availableModes: input.availableModes ?? [],
    pendingPermissions: input.pendingPermissions ?? [],
    persistence: input.persistence ?? null,
    title: input.title ?? null,
    labels: (input.labels ?? {}) as AgentSnapshotPayload["labels"],
    ...snapshotOptionalFields(input),
  };
}

describe("normalizeAgentSnapshot", () => {
  it("keeps a closed agent's stored options and controls, so its Fast control draws", () => {
    const speed = {
      type: "select" as const,
      key: "service_tier",
      label: "Speed",
      defaultValue: "default",
      choices: [
        { value: "default", label: "Normal" },
        { value: "priority", label: "Fast" },
      ],
    };
    const agent = normalizeAgentSnapshot(
      createSnapshot({
        status: "closed",
        controls: [speed],
        options: { service_tier: "priority", sandbox_mode: "read-only" },
      }),
      "server-1",
    );

    expect(agent.status).toBe("closed");
    expect(agent.controls).toEqual([speed]);
    expect(agent.options).toEqual({ service_tier: "priority", sandbox_mode: "read-only" });
    expect(readSelectOption(speed, agent.options ?? {})).toBe("priority");
    expect(isControlActive(speed, agent.options ?? {})).toBe(true);
  });

  it("round-trips identified active turns through the canonical snapshot boundary", () => {
    const snapshot = createSnapshot({
      status: "running",
      activeTurn: { turnId: "turn-1", startedAt: "2026-07-31T12:00:00.000Z" },
    });

    expect(projectAgentSnapshot(normalizeAgentSnapshot(snapshot, "server-1"))).toMatchObject({
      status: "running",
      activeTurn: snapshot.activeTurn,
    });
  });

  it("round-trips session metrics through the canonical snapshot boundary", () => {
    const sessionMetrics = [{ label: "Cost", value: "$0.42", tone: "warning" as const }];

    const agent = normalizeAgentSnapshot(createSnapshot({ sessionMetrics }), "server-1");

    expect(agent.sessionMetrics).toEqual(sessionMetrics);
    expect(projectAgentSnapshot(agent).sessionMetrics).toEqual(sessionMetrics);
  });

  it("retains a pending CLI switch from a cold snapshot and clears it when the host settles", () => {
    const pendingProviderSwitch = { provider: "claude", model: "sonnet" };
    const pending = normalizeAgentSnapshot(
      createSnapshot({ status: "running", pendingProviderSwitch }),
      "server-1",
    );
    expect(pending.pendingProviderSwitch).toEqual(pendingProviderSwitch);
    expect(projectAgentSnapshot(pending).pendingProviderSwitch).toEqual(pendingProviderSwitch);

    const settled = normalizeAgentSnapshot(createSnapshot({ provider: "claude" }), "server-1");
    expect({ ...pending, ...settled }.pendingProviderSwitch).toBeUndefined();
  });

  it("round-trips structured providerFailover state and clears it when absent", () => {
    const providerFailover = {
      trigger: "manual_override" as const,
      phase: "switched" as const,
      switchedAt: "2026-07-31T12:05:00.000Z",
      from: { provider: "codex", model: "gpt-5.4" },
      to: { provider: "claude", model: "claude-sonnet-4-5" },
      manualOverrideScope: "main_control_dispatches" as const,
    };
    const affected = normalizeAgentSnapshot(
      createSnapshot({ status: "idle", providerFailover }),
      "server-1",
    );
    expect(affected.providerFailover).toEqual(providerFailover);
    expect(projectAgentSnapshot(affected).providerFailover).toEqual(providerFailover);

    const cleared = normalizeAgentSnapshot(createSnapshot({ status: "idle" }), "server-1");
    expect({ ...affected, ...cleared }.providerFailover).toBeUndefined();
  });

  it("normalizes identified and legacy active turns at the snapshot boundary", () => {
    const startedAt = "2026-07-31T12:00:00.000Z";
    expect(
      normalizeAgentSnapshot(
        createSnapshot({
          status: "running",
          activeTurn: { turnId: "turn-1", startedAt },
        }),
        "server-1",
      ).turn,
    ).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt: new Date(startedAt),
      cancellationRequestId: null,
    });

    expect(
      normalizeAgentSnapshot(
        createSnapshot({ status: "running", lastUserMessageAt: startedAt }),
        "server-1",
      ).turn,
    ).toEqual({
      phase: "open",
      turnId: null,
      startedAt: new Date(startedAt),
      cancellationRequestId: null,
    });
  });

  it("round-trips pending subagent inbox summaries without losing source status", () => {
    const pendingSubagentInbox = {
      count: 2,
      items: [
        {
          agentId: "child-1",
          title: "Reviewer",
          event: "finished",
          reportStatus: "completed" as const,
        },
        { agentId: "child-2", event: "errored", reportStatus: "blocked" as const },
      ],
    };
    const snapshot = createSnapshot({ pendingSubagentInbox });
    const agent = normalizeAgentSnapshot(snapshot, "server-1");

    expect(agent.pendingSubagentInbox).toEqual(pendingSubagentInbox);
    expect(projectAgentSnapshot(agent).pendingSubagentInbox).toEqual(pendingSubagentInbox);

    const cleared = normalizeAgentSnapshot(createSnapshot(), "server-1");
    expect({ ...agent, ...cleared }.pendingSubagentInbox).toBeUndefined();
    expect(JSON.stringify(projectAgentSnapshot(cleared))).not.toContain("pendingSubagentInbox");
  });

  it("derives parentAgentId from the parent label while preserving labels", () => {
    const labels = {
      [PARENT_AGENT_ID_LABEL]: "parent-1",
      "custom.label": "still-here",
    };

    const agent = normalizeAgentSnapshot(createSnapshot({ labels }), "server-1");

    expect(agent.parentAgentId).toBe("parent-1");
    expect(agent.labels).toEqual(labels);
  });

  it("trims whitespace around the parent label", () => {
    const agent = normalizeAgentSnapshot(
      createSnapshot({ labels: { [PARENT_AGENT_ID_LABEL]: "  parent-1 \n" } }),
      "server-1",
    );

    expect(agent.parentAgentId).toBe("parent-1");
  });

  it("maps missing, empty, and non-string parent labels to null", () => {
    const missing = normalizeAgentSnapshot(createSnapshot(), "server-1");
    const empty = normalizeAgentSnapshot(
      createSnapshot({ labels: { [PARENT_AGENT_ID_LABEL]: "   " } }),
      "server-1",
    );
    const nonString = normalizeAgentSnapshot(
      createSnapshot({ labels: { [PARENT_AGENT_ID_LABEL]: 42 } }),
      "server-1",
    );

    expect(missing.parentAgentId).toBeNull();
    expect(empty.parentAgentId).toBeNull();
    expect(nonString.parentAgentId).toBeNull();
  });
});

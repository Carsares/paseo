import { describe, expect, it } from "vitest";
import type { DaemonClient, FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  selectAgentTimelineState,
  selectAgentTurnPresentation,
  useSessionStore,
} from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";
import { useDraftStore } from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import {
  clearPendingProviderSwitchesForServer,
  consumeDeferredProviderSwitchFailure,
  getDeferredProviderSwitchFailure,
  getPendingProviderSwitch,
  isProviderSwitchQueuePaused,
} from "@/composer/handoff-input-lock";
import { AgentDirectoryReplica } from "./agent-replica";

function payload(title: string): AgentSnapshotPayload {
  return {
    id: "agent",
    provider: "codex",
    cwd: "/repo",
    model: null,
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:01:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title,
    labels: {},
  };
}

function entry(agent: AgentSnapshotPayload): FetchAgentsEntry {
  return {
    agent,
    project: {
      projectKey: "/repo",
      projectName: "repo",
      checkout: {
        cwd: "/repo",
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    },
  };
}

describe("AgentDirectoryReplica", () => {
  it.each(["delta", "snapshot"] as const)(
    "preserves history and unsent drafts when the active directory removes an agent by %s",
    (removal) => {
      const serverId = `agent-replica-history-${removal}`;
      const store = useSessionStore.getState();
      store.initializeSession(serverId, null);
      const replica = new AgentDirectoryReplica(
        serverId,
        () => undefined,
        () => undefined,
      );
      const draftKey = buildDraftStoreKey({ serverId, agentId: "agent" });
      const draft = {
        text: "Keep this unsent draft",
        attachments: [
          {
            kind: "workspace_file" as const,
            path: "README.md",
            selection: { kind: "whole_file" as const },
          },
        ],
      };
      useDraftStore.getState().saveDraftInput({ draftKey, draft });
      const archived = { ...payload("archived"), archivedAt: "2026-09-11T00:00:00.000Z" };
      replica.submitTimelineAgent(replica.captureTimeline("agent"), archived);
      store.applyAgentTimelineResponseState(serverId, "agent", {
        items: [
          {
            kind: "assistant_message",
            id: "reply",
            text: "server history",
            timestamp: new Date(),
            timelineCursor: { epoch: "e", seq: 1 },
          },
        ],
        head: [],
        range: { epoch: "e", startSeq: 1, endSeq: 1 },
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
      if (removal === "delta") replica.applyDelta({ kind: "remove", agentId: "agent" });
      else replica.commitSnapshot([], []);
      expect(selectAgentTimelineState(store.getSession(serverId), "agent")).toMatchObject({
        status: "synced",
        items: [{ text: "server history" }],
      });
      expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual(draft);
      replica.remove("agent");
      expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
      expect(selectAgentTimelineState(store.getSession(serverId), "agent")).toMatchObject({
        status: "cold",
      });
      store.clearSession(serverId);
    },
  );

  it("does not let a late cache read replace newer live turn state", () => {
    const serverId = "agent-replica-late-cache";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );
    replica.commitSnapshot([entry(payload("live"))], []);
    replica.applyTurnLiveness("agent", {
      type: "stream_open",
      turn: { turnId: "turn-live", startedAt: null },
    });

    replica.commitCached(new Map([["agent", normalizeAgentSnapshot(payload("cached"), serverId)]]));

    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").turnId).toBe(
      "turn-live",
    );
    store.clearSession(serverId);
  });

  it("accepts the requested agent from the authoritative timeline after a cache miss", () => {
    const serverId = "agent-replica-cache-miss";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );

    expect(replica.submitTimelineAgent(replica.captureTimeline("agent"), payload("network"))).toBe(
      true,
    );
    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.title).toBe(
      "network",
    );
    store.clearSession(serverId);
  });

  it("persists stream-only turn transitions through the agent owner", () => {
    const serverId = "agent-replica-stream-turn";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const commits: DirectoryReplicaMutation[][] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      (mutations) => commits.push([...mutations]),
    );
    replica.commitSnapshot([entry(payload("agent"))], []);
    commits.length = 0;

    replica.applyTurnLiveness("agent", {
      type: "stream_open",
      turn: { turnId: "turn-1", startedAt: new Date("2026-08-31T12:00:00.000Z") },
    });

    expect(commits).toEqual([
      [
        expect.objectContaining({
          kind: "agent",
          type: "upsert",
          id: "agent",
          value: expect.objectContaining({
            status: "idle",
            turn: {
              phase: "open",
              cancellationRequestId: null,
              turnId: "turn-1",
              startedAt: new Date("2026-08-31T12:00:00.000Z"),
            },
          }),
        }),
      ],
    ]);
    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").isActive).toBe(true);
    store.clearSession(serverId);
  });

  it("notifies the queue owner exactly once when a stream turn closes", () => {
    const serverId = "agent-replica-stream-stop";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const stopped: string[] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      (agentId) => stopped.push(agentId),
      () => undefined,
    );
    replica.commitSnapshot([entry(payload("agent"))], []);
    replica.applyTurnLiveness("agent", {
      type: "stream_open",
      turn: { turnId: "turn-1", startedAt: null },
    });

    replica.applyTurnLiveness("agent", { type: "stream_close", turnId: "turn-1" });
    replica.applyTurnLiveness("agent", { type: "stream_close", turnId: "turn-1" });

    expect(stopped).toEqual(["agent"]);
    store.clearSession(serverId);
  });

  it("preserves cancellation state when the same active turn is snapshotted", () => {
    const serverId = "agent-replica-cancellation-snapshot";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );
    replica.commitSnapshot(
      [
        entry({
          ...payload("running"),
          activeTurn: { turnId: "turn-1", startedAt: null },
        }),
      ],
      [],
    );
    replica.applyTurnLiveness("agent", { type: "cancellation_started", requestId: 7 });

    replica.applyDelta({
      kind: "upsert",
      agent: {
        ...payload("same running turn"),
        activeTurn: { turnId: "turn-1", startedAt: null },
      },
      project: entry(payload("project")).project,
    });

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.turn).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: 7,
    });

    replica.commitSnapshot(
      [
        entry({
          ...payload("same turn from refresh"),
          activeTurn: { turnId: "turn-1", startedAt: null },
        }),
      ],
      [],
    );
    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.turn).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: 7,
    });
    store.clearSession(serverId);
  });

  it("uses turn liveness for stopped transitions even when protocol status disagrees", () => {
    const serverId = "agent-replica-mismatched-status";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const stopped: string[] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      (agentId) => stopped.push(agentId),
      () => undefined,
    );
    replica.commitSnapshot(
      [
        entry({
          ...payload("open despite idle"),
          activeTurn: { turnId: "turn-1", startedAt: null },
        }),
      ],
      [],
    );

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")).toMatchObject({
      status: "idle",
      turn: { phase: "open", turnId: "turn-1" },
    });

    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("idle turn despite running"), status: "running", activeTurn: null },
      project: entry(payload("project")).project,
    });
    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("status-only update"), status: "idle", activeTurn: null },
      project: entry(payload("project")).project,
    });

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")).toMatchObject({
      status: "idle",
      turn: { phase: "idle" },
    });
    expect(stopped).toEqual(["agent"]);
    store.clearSession(serverId);
  });

  it("preserves an unchanged running agent's turn identity during catch-up", () => {
    const serverId = "agent-replica-catch-up";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );
    replica.commitSnapshot(
      [
        entry({
          ...payload("running"),
          status: "running",
          activeTurn: { turnId: "turn-1", startedAt: "2026-07-17T00:01:00.000Z" },
        }),
      ],
      [],
    );

    replica.commitChanges([], [], []);

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.turn).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt: new Date("2026-07-17T00:01:00.000Z"),
      cancellationRequestId: null,
    });
    store.clearSession(serverId);
  });

  it("keeps membership authoritative across remove, stale timeline, and re-add", () => {
    const serverId = "agent-replica";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );
    replica.commitSnapshot([entry(payload("directory"))], []);
    const directoryPlacement = useSessionStore
      .getState()
      .sessions[serverId]?.agents.get("agent")?.projectPlacement;
    expect(directoryPlacement).toBeDefined();
    const staleToken = replica.captureTimeline("agent");

    replica.remove("agent");
    expect(replica.submitTimelineAgent(staleToken, payload("stale"))).toBe(false);
    expect(useSessionStore.getState().sessions[serverId]?.agents.has("agent")).toBe(false);

    replica.applyDelta({
      kind: "upsert",
      agent: payload("re-added"),
      project: entry(payload("x")).project,
    });
    expect(replica.submitTimelineAgent(staleToken, payload("still stale"))).toBe(false);
    const currentToken = replica.captureTimeline("agent");
    expect(replica.submitTimelineAgent(currentToken, payload("current"))).toBe(true);
    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.title).toBe(
      "current",
    );
    expect(
      useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.projectPlacement,
    ).toEqual(directoryPlacement);
    store.clearSession(serverId);
  });

  it("keeps a timeline-hydrated agent when a sequenced catch-up carries no entries", () => {
    const serverId = "agent-replica-timeline-membership";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );

    // A conversation opened from history arrives over its timeline, without the
    // project placement the directory carries, and is a member from then on.
    replica.submitTimelineAgent(replica.captureTimeline("agent"), payload("timeline only"));
    expect(useSessionStore.getState().sessions[serverId]?.agents.has("agent")).toBe(true);

    replica.commitChanges([], [], []);

    expect(useSessionStore.getState().sessions[serverId]?.agents.has("agent")).toBe(true);
    store.clearSession(serverId);
  });
  it("keeps unchanged agent fields when an update changes only the status", () => {
    const serverId = "agent-replica-unchanged-fields";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      () => undefined,
    );
    const agentInStore = () => useSessionStore.getState().sessions[serverId]?.agents.get("agent");
    replica.commitSnapshot([entry(payload("agent"))], []);
    const before = agentInStore();

    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("agent"), status: "running", updatedAt: "2026-07-17T00:02:00.000Z" },
      project: entry(payload("agent")).project,
    });
    const afterDelta = agentInStore();
    replica.commitSnapshot(
      [entry({ ...payload("agent"), status: "idle", updatedAt: "2026-07-17T00:03:00.000Z" })],
      [],
    );
    const afterSnapshot = agentInStore();

    expect(afterDelta?.status).toBe("running");
    expect(afterSnapshot?.status).toBe("idle");
    for (const agent of [afterDelta, afterSnapshot]) {
      expect(agent?.capabilities).toBe(before?.capabilities);
      expect(agent?.availableModes).toBe(before?.availableModes);
      expect(agent?.labels).toBe(before?.labels);
      expect(agent?.projectPlacement).toBe(before?.projectPlacement);
    }
    store.clearSession(serverId);
  });

  it("suppresses onStoppedRunning and pauses queue when bulk commit detects a cross-CLI switch without ever observing pendingProviderSwitch, while preserving normal drain when unchanged", () => {
    const serverId = "agent-replica-reconnect-cross-cli";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const stopped: string[] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      (agentId) => stopped.push(agentId),
      () => undefined,
    );

    try {
      // Seed two running Codex sessions before disconnect; neither ever observed pendingProviderSwitch.
      const switchedBefore: AgentSnapshotPayload = {
        ...payload("switched"),
        id: "agent-switched",
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        activeTurn: { turnId: "t-1", startedAt: "2026-07-17T00:01:00.000Z" },
      };
      const unchangedBefore: AgentSnapshotPayload = {
        ...payload("unchanged"),
        id: "agent-unchanged",
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        activeTurn: { turnId: "t-2", startedAt: "2026-07-17T00:01:00.000Z" },
      };
      replica.commitSnapshot([entry(switchedBefore), entry(unchangedBefore)], []);

      // Reconnect bulk commit: agent-switched moved to Claude on another client, agent-unchanged finished normally on Codex.
      replica.commitSnapshot(
        [
          entry({
            ...switchedBefore,
            provider: "claude",
            model: "claude-sonnet-4-5",
            status: "idle",
            activeTurn: null,
            updatedAt: "2026-07-17T00:02:00.000Z",
          }),
          entry({
            ...unchangedBefore,
            status: "idle",
            activeTurn: null,
            updatedAt: "2026-07-17T00:02:00.000Z",
          }),
        ],
        [],
      );

      expect(stopped).toEqual(["agent-unchanged"]);
      expect(isProviderSwitchQueuePaused(serverId, "agent-switched")).toBe(true);
      expect(isProviderSwitchQueuePaused(serverId, "agent-unchanged")).toBe(false);
      expect(getDeferredProviderSwitchFailure(serverId, "agent-switched")).toBeNull();

      // Once a subsequent turn starts and completes on Claude, normal auto-drain resumes.
      replica.applyDelta({
        kind: "upsert",
        agent: {
          ...switchedBefore,
          provider: "claude",
          model: "claude-sonnet-4-5",
          status: "running",
          activeTurn: { turnId: "t-3", startedAt: "2026-07-17T00:03:00.000Z" },
          updatedAt: "2026-07-17T00:03:00.000Z",
        },
        project: entry(switchedBefore).project,
      });
      expect(isProviderSwitchQueuePaused(serverId, "agent-switched")).toBe(false);
      replica.applyDelta({
        kind: "upsert",
        agent: {
          ...switchedBefore,
          provider: "claude",
          model: "claude-sonnet-4-5",
          status: "idle",
          activeTurn: null,
          updatedAt: "2026-07-17T00:04:00.000Z",
        },
        project: entry(switchedBefore).project,
      });
      expect(stopped).toEqual(["agent-unchanged", "agent-switched"]);
    } finally {
      clearPendingProviderSwitchesForServer(serverId);
      store.clearSession(serverId);
    }
  });

  it.each(["claude", "codex"])(
    "keeps the queue paused after reconnecting to an unseen failed %s switch",
    (targetProvider) => {
      const serverId = `agent-replica-reconnect-switch-failure-${targetProvider}`;
      const store = useSessionStore.getState();
      store.initializeSession(serverId, null as unknown as DaemonClient);
      const stopped: string[] = [];
      const replica = new AgentDirectoryReplica(
        serverId,
        (agentId) => stopped.push(agentId),
        () => undefined,
      );
      const before: AgentSnapshotPayload = {
        ...payload("switch-failed-while-disconnected"),
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        activeTurn: { turnId: "turn-1", startedAt: "2026-07-17T00:01:00.000Z" },
      };
      const targetModel = targetProvider === "codex" ? "gpt-5.4-mini" : "sonnet";
      const after: AgentSnapshotPayload = {
        ...before,
        status: "idle",
        activeTurn: null,
        updatedAt: "2026-07-17T00:02:00.000Z",
        providerSwitchFailure: {
          id: "switch-1",
          provider: targetProvider,
          model: targetModel,
          error: "Selected target could not be started",
        },
      };
      try {
        replica.commitSnapshot([entry(before)], []);
        expect(getPendingProviderSwitch(serverId, before.id)).toBeNull();
        replica.commitSnapshot([entry(after)], []);
        expect(stopped).toEqual([]);
        expect(isProviderSwitchQueuePaused(serverId, before.id)).toBe(true);
        expect(getDeferredProviderSwitchFailure(serverId, before.id)).toMatchObject({
          targetProvider,
          targetModel,
          retainedProvider: "codex",
          retainedModel: "gpt-5.4",
          error: "Selected target could not be started",
        });

        replica.commitSnapshot(
          [
            entry({
              ...after,
              status: "running",
              activeTurn: { turnId: "turn-2", startedAt: "2026-07-17T00:03:00.000Z" },
              updatedAt: "2026-07-17T00:03:00.000Z",
            }),
          ],
          [],
        );
        expect(isProviderSwitchQueuePaused(serverId, before.id)).toBe(false);
      } finally {
        clearPendingProviderSwitchesForServer(serverId);
        store.clearSession(serverId);
      }
    },
  );

  it("clears failed pendingProviderSwitch during bulk reconciliation for both cross-CLI and same-CLI model switches, surfaces failure, and distinguishes same-CLI success", () => {
    const serverId = "agent-replica-reconcile-failures";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const stopped: string[] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      (agentId) => stopped.push(agentId),
      () => undefined,
    );

    try {
      const crossCliPending: AgentSnapshotPayload = {
        ...payload("cross-fail"),
        id: "agent-cross-fail",
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        activeTurn: { turnId: "t-1", startedAt: "2026-07-17T00:01:00.000Z" },
        pendingProviderSwitch: { provider: "claude", model: "claude-sonnet-4-5" },
      };
      const sameCliFailPending: AgentSnapshotPayload = {
        ...payload("same-fail"),
        id: "agent-same-fail",
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        activeTurn: { turnId: "t-2", startedAt: "2026-07-17T00:01:00.000Z" },
        pendingProviderSwitch: { provider: "codex", model: "gpt-5.4-mini" },
      };
      const sameCliOkPending: AgentSnapshotPayload = {
        ...payload("same-ok"),
        id: "agent-same-ok",
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        activeTurn: { turnId: "t-3", startedAt: "2026-07-17T00:01:00.000Z" },
        pendingProviderSwitch: { provider: "codex", model: "gpt-5.4-mini" },
      };

      replica.commitSnapshot(
        [entry(crossCliPending), entry(sameCliFailPending), entry(sameCliOkPending)],
        [],
      );
      expect(getPendingProviderSwitch(serverId, "agent-cross-fail")?.provider).toBe("claude");
      expect(getPendingProviderSwitch(serverId, "agent-same-fail")?.model).toBe("gpt-5.4-mini");
      expect(getPendingProviderSwitch(serverId, "agent-same-ok")?.model).toBe("gpt-5.4-mini");

      // Idempotent duplicate snapshot keeps the same pending state and original source baseline.
      replica.commitSnapshot(
        [entry(crossCliPending), entry(sameCliFailPending), entry(sameCliOkPending)],
        [],
      );
      expect(getPendingProviderSwitch(serverId, "agent-same-fail")).toMatchObject({
        provider: "codex",
        model: "gpt-5.4-mini",
        sourceProvider: "codex",
        sourceModel: "gpt-5.4",
      });

      // Bulk reconcile settles all three: cross-CLI fails, same-CLI #1 fails (model unchanged + lastError), same-CLI #2 succeeds (model updated).
      replica.commitSnapshot(
        [
          entry({
            ...crossCliPending,
            pendingProviderSwitch: undefined,
            status: "idle",
            activeTurn: null,
            lastError: "Provider switch failed: Claude CLI unavailable",
            updatedAt: "2026-07-17T00:02:00.000Z",
          }),
          entry({
            ...sameCliFailPending,
            pendingProviderSwitch: undefined,
            model: "gpt-5.4",
            status: "idle",
            activeTurn: null,
            lastError: "Provider switch failed: unknown model gpt-5.4-mini",
            updatedAt: "2026-07-17T00:02:00.000Z",
          }),
          entry({
            ...sameCliOkPending,
            pendingProviderSwitch: undefined,
            model: "gpt-5.4-mini",
            status: "idle",
            activeTurn: null,
            updatedAt: "2026-07-17T00:02:00.000Z",
          }),
        ],
        [],
      );

      expect(stopped).toEqual([]);
      expect(getPendingProviderSwitch(serverId, "agent-cross-fail")).toBeNull();
      expect(getPendingProviderSwitch(serverId, "agent-same-fail")).toBeNull();
      expect(getPendingProviderSwitch(serverId, "agent-same-ok")).toBeNull();
      expect(isProviderSwitchQueuePaused(serverId, "agent-cross-fail")).toBe(true);
      expect(isProviderSwitchQueuePaused(serverId, "agent-same-fail")).toBe(true);
      expect(isProviderSwitchQueuePaused(serverId, "agent-same-ok")).toBe(true);

      expect(consumeDeferredProviderSwitchFailure(serverId, "agent-cross-fail")).toEqual({
        targetProvider: "claude",
        targetModel: "claude-sonnet-4-5",
        retainedProvider: "codex",
        retainedModel: "gpt-5.4",
        error: "Provider switch failed: Claude CLI unavailable",
      });
      expect(consumeDeferredProviderSwitchFailure(serverId, "agent-same-fail")).toEqual({
        targetProvider: "codex",
        targetModel: "gpt-5.4-mini",
        retainedProvider: "codex",
        retainedModel: "gpt-5.4",
        error: "Provider switch failed: unknown model gpt-5.4-mini",
      });
      expect(getDeferredProviderSwitchFailure(serverId, "agent-same-ok")).toBeNull();
    } finally {
      clearPendingProviderSwitchesForServer(serverId);
      store.clearSession(serverId);
    }
  });
});

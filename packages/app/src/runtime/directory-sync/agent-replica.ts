import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { clearArchiveAgentPending } from "@/hooks/use-archive-agent";
import { queryClient } from "@/data/query-client";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  clearPendingProviderSwitchForAgent,
  clearProviderSwitchAutoDrainPause,
  hydratePendingProviderSwitchFromCache,
  isProviderSwitchQueuePaused,
  reconcileAgentProviderSwitchState,
} from "@/composer/handoff-input-lock";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";
import { type AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import { reconcileAgentDirectory } from "@/utils/agent-directory-reconciliation";
import { resolveProjectPlacement } from "@/utils/project-placement";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import { AgentStoreProjection } from "./internal/agent-store";

// A member hydrated from its timeline or restored from the replica cache carries
// no placement. Every other path in this flow derives one from the working
// directory, so this one does too; returning nothing here would drop the member
// from the merged directory and delete the conversation on the next catch-up.
function projectAgentDirectoryEntry(agent: Agent): FetchAgentsEntry {
  return {
    agent: projectAgentSnapshot(agent),
    project: resolveProjectPlacement({ projectPlacement: agent.projectPlacement, cwd: agent.cwd }),
  };
}

export interface AgentLifecycleToken {
  readonly agentId: string;
  readonly version: number;
}

export class AgentDirectoryReplica {
  private readonly lifecycleVersions = new Map<string, number>();
  private readonly members = new Set<string>();
  private readonly pendingCacheReads = new Set<string>();
  private readonly storeProjection: AgentStoreProjection;

  constructor(
    private readonly serverId: string,
    private readonly onStoppedRunning: (agentId: string) => void,
    private readonly persist: (mutations: readonly DirectoryReplicaMutation[]) => void,
  ) {
    this.storeProjection = new AgentStoreProjection(serverId);
  }

  captureTimeline(agentId: string): AgentLifecycleToken {
    return { agentId, version: this.lifecycleVersions.get(agentId) ?? 0 };
  }

  snapshot(): Map<string, Agent> {
    return this.storeProjection.snapshot();
  }

  captureCache(agentId: string): AgentLifecycleToken {
    this.pendingCacheReads.add(agentId);
    return this.captureTimeline(agentId);
  }

  commitCached(agents: Map<string, Agent>): void {
    const merged = this.storeProjection.commitCached(agents);
    this.members.clear();
    for (const [agentId, agent] of merged) {
      this.members.add(agentId);
      hydratePendingProviderSwitchFromCache(this.serverId, agent);
    }
  }

  commitCachedAgent(token: AgentLifecycleToken, agent: Agent): boolean {
    this.pendingCacheReads.delete(token.agentId);
    if (token.version !== (this.lifecycleVersions.get(token.agentId) ?? 0)) return false;
    if (this.members.has(agent.id)) return false;
    this.members.add(agent.id);
    this.storeProjection.accept(agent);
    hydratePendingProviderSwitchFromCache(this.serverId, agent);
    this.storeProjection.publishActivity(agent);
    return true;
  }

  submitTimelineAgent(token: AgentLifecycleToken, payload: AgentSnapshotPayload): boolean {
    if (token.version !== (this.lifecycleVersions.get(token.agentId) ?? 0)) {
      return false;
    }
    const existing = this.storeProjection.get(token.agentId);
    const timelineAgent = applyLegacyDaemonWorkspaceOwnership({
      serverId: this.serverId,
      agent: normalizeAgentSnapshot(payload, this.serverId),
    });
    const normalized: Agent = {
      ...timelineAgent,
      projectPlacement: timelineAgent.projectPlacement ?? existing?.projectPlacement,
    };
    const accepted = this.storeProjection.accept(normalized);
    reconcileAgentProviderSwitchState(this.serverId, existing, accepted);
    this.members.add(accepted.id);
    this.storeProjection.replacePendingPermissions(accepted);
    this.storeProjection.publishActivity(accepted);
    if (accepted.archivedAt) {
      clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId: accepted.id });
    }
    this.persist([this.agentUpsert(accepted)]);
    return true;
  }

  applyDelta(delta: AgentDirectoryDelta): void {
    const targetId = delta.kind === "remove" ? delta.agentId : delta.agent.id;
    const before = this.members.has(targetId);
    const previousAgent = this.storeProjection.get(targetId);
    const result = this.storeProjection.applyDelta(delta);
    if (delta.kind === "remove") {
      this.members.delete(delta.agentId);
      this.advance(delta.agentId);
      clearPendingProviderSwitchForAgent(this.serverId, delta.agentId);
    } else {
      this.members.add(delta.agent.id);
      if (!before) this.advance(delta.agent.id);
    }
    const transition = result.agent
      ? reconcileAgentProviderSwitchState(this.serverId, previousAgent, result.agent)
      : null;
    if (result.stoppedRunning && !transition?.suppressAutoDrain) {
      this.onStoppedRunning(result.agentId);
    }
    this.persist(
      result.agent
        ? [this.agentUpsert(result.agent)]
        : [{ kind: "agent", type: "delete", id: result.agentId }],
    );
  }

  accept(agent: Agent): Agent {
    const previousAgent = this.storeProjection.get(agent.id);
    const accepted = this.storeProjection.accept(agent);
    reconcileAgentProviderSwitchState(this.serverId, previousAgent, accepted);
    this.members.add(accepted.id);
    this.persist([this.agentUpsert(accepted)]);
    return accepted;
  }

  commitSnapshot(
    entries: FetchAgentsEntry[],
    deltas: readonly AgentDirectoryDelta[],
    persist = true,
  ): Map<string, Agent> {
    const previous = this.storeProjection.snapshot();
    const previousDetails =
      useSessionStore.getState().sessions[this.serverId]?.agentDetails ?? new Map<string, Agent>();
    const reconciled = reconcileAgentDirectory({ snapshot: entries, deltas });
    const nextIds = new Set(reconciled.map((entry) => entry.agent.id));
    for (const agentId of this.pendingCacheReads) {
      if (!nextIds.has(agentId)) this.advance(agentId);
    }
    for (const agentId of this.members) {
      if (!nextIds.has(agentId)) this.advance(agentId);
    }
    for (const agentId of nextIds) {
      if (!this.members.has(agentId)) this.advance(agentId);
    }
    for (const agentId of previous.keys()) {
      if (!nextIds.has(agentId)) {
        this.storeProjection.removeFromDirectory(agentId);
        clearPendingProviderSwitchForAgent(this.serverId, agentId);
      }
    }
    this.members.clear();
    this.pendingCacheReads.clear();
    for (const agentId of nextIds) this.members.add(agentId);
    const agents = this.storeProjection.replaceFetched(reconciled);
    const suppressedAutoDrainIds = this.reconcileCommittedProviderSwitches(
      previous,
      previousDetails,
      agents,
    );
    this.notifyStoppedRunningAgents(previous, agents, suppressedAutoDrainIds);
    if (persist) {
      this.persist([
        ...Array.from(previous.keys())
          .filter((agentId) => !agents.has(agentId))
          .map((id): DirectoryReplicaMutation => ({ kind: "agent", type: "delete", id })),
        ...Array.from(agents.values(), (value) => this.agentUpsert(value)),
      ]);
    }
    return agents;
  }

  private reconcileCommittedProviderSwitches(
    previous: ReadonlyMap<string, Agent>,
    previousDetails: ReadonlyMap<string, Agent>,
    agents: ReadonlyMap<string, Agent>,
  ): Set<string> {
    const suppressedAutoDrainIds = new Set<string>();
    for (const [agentId, nextAgent] of agents) {
      const previousAgent = previous.get(agentId) ?? previousDetails.get(agentId);
      const transition = reconcileAgentProviderSwitchState(this.serverId, previousAgent, nextAgent);
      if (transition.suppressAutoDrain) suppressedAutoDrainIds.add(agentId);
    }
    return suppressedAutoDrainIds;
  }

  private notifyStoppedRunningAgents(
    previous: ReadonlyMap<string, Agent>,
    agents: ReadonlyMap<string, Agent>,
    suppressedAutoDrainIds: ReadonlySet<string>,
  ): void {
    for (const [agentId, previousAgent] of previous) {
      if (
        previousAgent.turn.phase === "open" &&
        agents.get(agentId)?.turn.phase === "idle" &&
        !suppressedAutoDrainIds.has(agentId)
      ) {
        this.onStoppedRunning(agentId);
      }
    }
  }

  commitChanges(
    entries: FetchAgentsEntry[],
    removals: readonly { id: string }[],
    deltas: readonly AgentDirectoryDelta[],
  ): Map<string, Agent> {
    const previous = this.storeProjection.snapshot();
    const merged = new Map<string, FetchAgentsEntry>();
    for (const agent of previous.values()) {
      merged.set(agent.id, projectAgentDirectoryEntry(agent));
    }
    for (const entry of entries) merged.set(entry.agent.id, entry);
    const removalsAsDeltas: AgentDirectoryDelta[] = removals.map(({ id }) => ({
      kind: "remove",
      agentId: id,
    }));
    const agents = this.commitSnapshot(
      Array.from(merged.values()),
      [...removalsAsDeltas, ...deltas],
      false,
    );
    const touchedIds = new Set([
      ...entries.map((entry) => entry.agent.id),
      ...removals.map(({ id }) => id),
      ...deltas.map((delta) => (delta.kind === "remove" ? delta.agentId : delta.agent.id)),
    ]);
    this.persist(
      Array.from(touchedIds, (id): DirectoryReplicaMutation => {
        const value = agents.get(id);
        return value ? this.agentUpsert(value) : { kind: "agent", type: "delete", id };
      }),
    );
    return agents;
  }

  archive(agentId: string, archivedAt: string): void {
    this.advance(agentId);
    const archived = this.storeProjection.archive(agentId, archivedAt);
    clearPendingProviderSwitchForAgent(this.serverId, agentId);
    if (archived) this.persist([this.agentUpsert(archived)]);
    clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId });
  }

  remove(agentId: string): void {
    this.members.delete(agentId);
    this.advance(agentId);
    this.storeProjection.remove(agentId);
    clearPendingProviderSwitchForAgent(this.serverId, agentId);
    this.persist([{ kind: "agent", type: "delete", id: agentId }]);
  }

  applyTurnLiveness(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): void {
    const previous = this.storeProjection.get(agentId);
    const wasRunning = previous?.turn.phase === "open";
    const accepted = this.storeProjection.applyTurn(agentId, transition);
    if (!accepted) return;
    if (
      previous?.turn.phase === "idle" &&
      accepted.turn.phase === "open" &&
      !accepted.pendingProviderSwitch
    ) {
      clearProviderSwitchAutoDrainPause(this.serverId, agentId);
    }
    this.persist([this.agentUpsert(accepted)]);
    if (
      wasRunning &&
      accepted.turn.phase === "idle" &&
      !isProviderSwitchQueuePaused(this.serverId, agentId, accepted)
    ) {
      this.onStoppedRunning(agentId);
    }
  }

  private agentUpsert(agent: Agent): DirectoryReplicaMutation {
    return {
      kind: "agent",
      type: "upsert",
      id: agent.id,
      value: agent,
    };
  }

  private advance(agentId: string): void {
    this.lifecycleVersions.set(agentId, (this.lifecycleVersions.get(agentId) ?? 0) + 1);
  }
}

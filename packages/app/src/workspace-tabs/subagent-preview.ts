import { isMainControlAgent, isResidentAgent } from "@getpaseo/protocol/agent-labels";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { hasAgentBurstDraft } from "@/composer/burst/model";
import { getWorkspacePanelAttributes } from "@/panels/panel-instance-attributes";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import {
  selectAgentTurnPresentation,
  useSessionStore,
  type Agent,
  type SessionState,
} from "@/stores/session-store";
import { useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { providerSubagentKey, useProviderSubagentStore } from "@/subagents/provider-store";
import type { WorkspaceTab, WorkspaceTabTarget } from "./model";

export interface WorkspaceSubagentTab extends WorkspaceTab {
  subagentPreview?: true;
  keepSubagentTab?: true;
  lastSelectedAt?: number;
}

export function areSubagentDraftStoresHydrated(): boolean {
  return useDraftStore.persist.hasHydrated();
}

export function subscribeToSubagentDraftHydration(listener: () => void): () => void {
  const unsubscribe = [
    useDraftStore.persist.onHydrate(listener),
    useDraftStore.persist.onFinishHydration(listener),
  ];
  return () => unsubscribe.forEach((dispose) => dispose());
}

function parseTopicDraftDecisionFlag(key: string): boolean {
  if (!key.startsWith("topic:")) return false;
  const body = key.slice("topic:".length);
  const parseDecisionTuple = (json: string): boolean | null => {
    try {
      const parsed: unknown = JSON.parse(json);
      if (Array.isArray(parsed) && parsed.length >= 5 && typeof parsed[4] === "boolean") {
        return parsed[4];
      }
      return null;
    } catch {
      return null;
    }
  };
  const direct = parseDecisionTuple(body);
  if (direct !== null) return direct;
  for (const marker of ["]:recovery:", "]:recipient:"]) {
    for (let index = body.indexOf(marker); index !== -1; index = body.indexOf(marker, index + 1)) {
      const parsed = parseDecisionTuple(body.slice(0, index + 1));
      if (parsed !== null) return parsed;
    }
  }
  return false;
}

export function isRetiredDecisionDraftKey(key: string): boolean {
  return key.startsWith("decision:") || parseTopicDraftDecisionFlag(key);
}

function hasPendingAgentWork(session: SessionState, agent: Agent): boolean {
  const agentId = agent.id;
  const turn = selectAgentTurnPresentation(session, agentId);
  return (
    agent.pendingPermissions.length > 0 ||
    [...session.pendingPermissions.values()].some((entry) => entry.agentId === agentId) ||
    agent.attentionReason === "permission" ||
    (agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) > 0 ||
    (agent.pendingSubagentInbox?.count ?? 0) > 0 ||
    session.initializingAgents.get(agentId) === true ||
    (session.queuedMessages.get(agentId)?.length ?? 0) > 0 ||
    turn.isActive ||
    turn.isCancelling
  );
}

function isQuietWorkspaceSubagent(session: SessionState, workspaceId: string, agentId: string) {
  // Use the directory, where ownership is authoritative. A detail can outlive a move or restart.
  const agent = session.agents.get(agentId);
  const parent = agent?.parentAgentId && session.agents.get(agent.parentAgentId);
  if (
    !agent ||
    agent.workspaceId !== workspaceId ||
    !parent ||
    parent.workspaceId !== workspaceId ||
    isResidentAgent(agent) ||
    isMainControlAgent(agent) ||
    (agent.status !== "idle" && agent.status !== "error") ||
    hasPendingAgentWork(session, agent)
  )
    return undefined;

  return agent;
}

function hasNoSubagentDraft(
  serverId: string,
  workspaceId: string,
  agentId: string,
  cwd: string,
): boolean {
  if (!areSubagentDraftStoresHydrated()) return false;
  if (hasAgentBurstDraft({ serverId, workspaceId, agentId })) return false;

  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const topicPrefix = `topic:${JSON.stringify([serverId, workspaceId, agentId]).slice(0, -1)},`;
  const matchesDraft = (key: string) =>
    !isRetiredDecisionDraftKey(key) && (key === draftKey || key.startsWith(topicPrefix));
  if (
    Object.entries(useDraftStore.getState().drafts).some(
      ([key, draft]) => matchesDraft(key) && draft.lifecycle === "active",
    )
  )
    return false;
  if (
    Object.entries(useTopicStreamViewStore.getState().inlineReplyDrafts).some(
      ([key, draft]) =>
        matchesDraft(key) &&
        (draft.text.length > 0 ||
          draft.attachments.length > 0 ||
          Boolean(draft.requestedCorrection)),
    )
  )
    return false;
  const workspaceScopeKey = buildWorkspaceAttachmentScopeKey({
    serverId,
    workspaceId,
    cwd,
  });
  return !Object.entries(useWorkspaceAttachmentsStore.getState().attachmentsByScope).some(
    ([key, attachments]) =>
      (matchesDraft(key) || key === workspaceScopeKey) && attachments.length > 0,
  );
}

export function canReleaseSubagentTab(
  workspaceKey: string,
  target: WorkspaceTabTarget,
  tabId?: string,
): boolean {
  if (target.kind !== "agent" && target.kind !== "provider_subagent") return false;
  const { sessions } = useSessionStore.getState();
  const serverId = Object.keys(sessions)
    .filter((id) => workspaceKey.startsWith(`${id}:`))
    .sort((a, b) => b.length - a.length)[0];
  const session = serverId && sessions[serverId];
  if (!session || !session.hasHydratedAgents || session.client?.isConnected === false) return false;
  const workspaceId = workspaceKey.slice(serverId.length + 1);
  if (target.kind === "provider_subagent") {
    const parent = session.agents.get(target.parentAgentId);
    if (parent?.workspaceId !== workspaceId) return false;
    const descriptor = useProviderSubagentStore
      .getState()
      .descriptors.get(providerSubagentKey(serverId, target.parentAgentId, target.subagentId));
    return (
      descriptor?.status === "completed" ||
      descriptor?.status === "failed" ||
      descriptor?.status === "canceled"
    );
  }
  const agentId = target.agentId;
  const agent = isQuietWorkspaceSubagent(session, workspaceId, agentId);
  return Boolean(
    agent &&
    !(tabId && getWorkspacePanelAttributes(workspaceKey, tabId).modified) &&
    hasNoSubagentDraft(serverId, workspaceId, agentId, agent.cwd),
  );
}

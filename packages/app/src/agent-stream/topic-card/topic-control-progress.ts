import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { sameTopicTurn } from "./topic-control-actions";

type Milestone = TopicControlView["milestones"][number];
type Delegation = TopicControlView["delegations"][number];

export function isActiveTopicRun({ state }: Delegation) {
  return state === "queued" || state === "running" || state === "waiting_permission";
}

export function milestonesForTopicRun(
  milestones: TopicControlView["milestones"],
  delegation: Delegation,
) {
  const { delegationId, turn, recipient } = delegation;
  if (
    !turn ||
    turn.targetServerId !== recipient.targetServerId ||
    turn.targetAgentId !== recipient.targetAgentId
  )
    return [];
  const byIdentity = new Map<string, Milestone>();
  for (const event of milestones) {
    if (
      event.delegationId !== delegationId ||
      !sameTopicTurn(event.turn, turn) ||
      !sameTopicTurn(event.turn, event.evidenceRef) ||
      !Number.isFinite(Date.parse(event.observedAt))
    )
      continue;
    const key = JSON.stringify([event.phase, event.evidenceRef.evidenceId]);
    const previous = byIdentity.get(key);
    if (!previous || event.evidenceRef.evidenceRevision > previous.evidenceRef.evidenceRevision)
      byIdentity.set(key, event);
  }
  return Array.from(byIdentity, ([key, event]) => ({ key, event })).sort(
    (a, b) => b.event.evidenceRef.evidenceRevision - a.event.evidenceRef.evidenceRevision,
  );
}

import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { describe, expect, it } from "vitest";
import { type TopicUnit, projectTopicUnits } from "@/agent-stream/topic-card/model";
import { collectPendingTopicAttention, readWatermarkForConclusion } from "./attention";

const timelineCursor = (seq: number) => ({ epoch: "epoch", seq });
const topics = projectTopicUnits({
  items: [
    {
      kind: "user_message",
      id: "root-a",
      messageId: "a",
      text: "Read the first delivery",
      timestamp: new Date(1000),
      timelineCursor: timelineCursor(1),
    },
    {
      kind: "assistant_message",
      id: "answer-a",
      messageId: "answer-a",
      text: "First delivery",
      timestamp: new Date(2000),
      timelineCursor: timelineCursor(2),
    },
    {
      kind: "user_message",
      id: "root-b",
      messageId: "b",
      text: "Approve the second task",
      timestamp: new Date(3000),
      timelineCursor: timelineCursor(3),
    },
  ],
}).topics;

const topicA = topics.find((topic) => topic.topicKey === "msg:a")!;
const topicB = topics.find((topic) => topic.topicKey === "msg:b")!;

function permissionControl(topic: TopicUnit): TopicControlView {
  const recipient = { targetAgentId: "same-specialist", targetServerId: "host" };
  const turn = { ...recipient, turnId: "turn-b", sessionGeneration: "gen-b" };
  const permission = {
    delegationId: "delegation-b",
    turn,
    sourceRequestId: "request-b",
    revision: 1,
    requestedAt: new Date(4000).toISOString(),
    visibility: "status_only",
    state: "pending",
  } as const;
  return {
    scope: {
      mainAgentId: "main",
      workspaceId: "workspace",
      topicKey: topic.topicKey,
      rootMessageId: topic.rootMessageId,
    },
    revision: 1,
    delegations: [{ delegationId: "delegation-b", recipient, turn, state: "waiting_permission" }],
    // A mirrored reminder appears twice in the observation.
    permissions: [permission, permission],
    inputs: [],
    milestones: [],
    reportCoverage: { revision: 1, required: 0, received: 0, reports: [] },
    acceptance: { state: "not_requested" },
  };
}

describe("topic attention routing", () => {
  it("deduplicates the request into B and ignores stale or conflicting attribution", () => {
    const controlB = permissionControl(topicB);
    const controls = new Map([[topicB.topicKey, controlB]]);
    expect(collectPendingTopicAttention(topics, controls, () => true, true)).toEqual([
      expect.objectContaining({
        topic: topicB,
        target: { kind: "permission", requestKey: '["host","same-specialist","request-b"]' },
      }),
    ]);
    expect(collectPendingTopicAttention(topics, controls, () => false, true)).toEqual([]);
    controls.set(topicA.topicKey, permissionControl(topicA));
    expect(collectPendingTopicAttention(topics, controls, () => true, true)).toEqual([]);
  });

  it("refuses to mark a later conclusion across an unread reply or an out-of-order sequence", () => {
    const answer = topicA.replies[0];
    if (answer?.kind !== "main_conclusion") throw new Error("Expected a main conclusion");
    const first = { ...answer, isUnread: true };
    const later = { ...first, id: "second-answer", timestampMs: 3000, seq: 3 };
    const topic = { ...topicA, replies: [first, later] };
    expect(readWatermarkForConclusion(topic, later.id, "epoch")).toBeNull();
    expect(readWatermarkForConclusion(topic, first.id, "epoch")).toEqual({
      seq: 2,
      timestampMs: 0,
      fallbackItemIds: [first.id],
    });
    expect(
      readWatermarkForConclusion(
        { ...topic, replies: [first, { ...later, seq: 1 }] },
        first.id,
        "epoch",
      ),
    ).toBeNull();
  });
});

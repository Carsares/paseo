import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlSnapshot,
  TopicControlTurn,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { describe, expect, it, vi } from "vitest";
import { queueVerifiedTopicInput, type ResolvedTopicRoute } from "./topic-control-actions";
import { matchesTopicEvidence, selectCurrentConclusion } from "./topic-control-details";
import {
  matchTopicControl,
  observeTopicControl,
  topicPermissions,
} from "./topic-control-observation";
import { stopExactTopicTurn } from "./topic-control-operations";
import { topicPermissionAction } from "./topic-control-permission";
import { milestonesForTopicRun } from "./topic-control-progress";
import { classifyTopicCardReplies, type TopicReplyItem } from "./model";

const scope = { workspaceId: "workspace", mainAgentId: "main" };
const time = "2026-11-27T02:00:00Z";
const recipient = { targetServerId: "host", targetAgentId: "shared-specialist" };
const turnA = { ...recipient, turnId: "turn-A", sessionGeneration: "session-A" };
const turnB = { ...recipient, turnId: "turn-B", sessionGeneration: "session-B" };
const evidence = { ...turnA, evidenceId: "evidence-A", evidenceRevision: 4 };

function topic(topicKey: string, turn: TopicControlTurn): TopicControlView {
  return {
    scope: { ...scope, topicKey, rootMessageId: `root-${topicKey}` },
    revision: 1,
    delegations: [{ delegationId: `delegation-${topicKey}`, recipient, state: "completed", turn }],
    permissions: [],
    inputs: [],
    milestones: [],
    reportCoverage: { revision: 1, required: 1, received: 0, reports: [] },
    acceptance: { state: "not_requested" },
  };
}

it("uses the newest confirmed revision for the current delegation and full turn identity", () => {
  const view = topic("A", turnA);
  const delegation = view.delegations[0]!;
  const started = {
    delegationId: delegation.delegationId,
    turn: turnA,
    evidenceRef: evidence,
    observedAt: time,
    summary: "Started",
    phase: "started",
  };
  const repeated = { ...started, evidenceRef: { ...evidence, evidenceRevision: 7 } };
  const stale = {
    ...started,
    turn: turnB,
    evidenceRef: { ...turnB, evidenceId: "old", evidenceRevision: 99 },
  };
  const misaddressed = { ...started, evidenceRef: { ...stale.evidenceRef, turnId: turnA.turnId } };
  const prior = {
    ...started,
    summary: "Legacy fact",
    phase: undefined,
    evidenceRef: { ...evidence, evidenceId: "legacy", evidenceRevision: 5 },
    observedAt: "2026-11-27T03:00:00Z",
  };
  expect(
    milestonesForTopicRun([stale, prior, started, misaddressed, repeated], delegation).map(
      ({ event }) => event,
    ),
  ).toEqual([repeated, prior]);
  expect(milestonesForTopicRun([], delegation)).toEqual([]);
});

it("deduplicates only exact report addresses within their topic across required reports and activity", () => {
  const view = topic("A", turnA);
  const received = {
    delegationId: "delegation-A",
    state: "received" as const,
    recipient,
    sourceMessageId: JSON.stringify([recipient.targetServerId, recipient.targetAgentId, "report"]),
  };
  view.reportCoverage.reports = [received];
  const raw = {
    kind: "subagent_report",
    id: "raw",
    senderId: recipient.targetAgentId,
    senderServerId: recipient.targetServerId,
    senderTitle: "Specialist",
    reportMessageId: "report",
    status: "completed",
    text: "Same text",
    rootMessageId: view.scope.rootMessageId,
    epoch: null,
    seq: null,
    timestampMs: 0,
    isUnread: false,
  } satisfies TopicReplyItem;
  const thread = {
    kind: "thread_entry",
    id: "thread",
    threadSeq: 1,
    seq: null,
    timestampMs: 0,
    isUnread: false,
    entry: {
      ...view.scope,
      entryId: "thread",
      seq: 1,
      role: "agent_reply",
      origin: "subagent_report",
      authorAgentId: recipient.targetAgentId,
      routedAgentId: recipient.targetAgentId,
      sourceMessageId: received.sourceMessageId,
      text: raw.text,
      status: "completed",
      createdAt: time,
      updatedAt: time,
    },
  } satisfies TopicReplyItem;
  const inputs = [
    raw,
    thread,
    { ...raw, id: "other-report", reportMessageId: "another-report" },
    { ...raw, id: "other-host", senderServerId: "other-host" },
    { ...thread, id: "other-topic", entry: { ...thread.entry, topicKey: "B" } },
    { ...thread, id: "unknown-host", entry: { ...thread.entry, sourceMessageId: "report" } },
  ];
  const classified = classifyTopicCardReplies(inputs, undefined, undefined, view, "host");
  expect(classified.activity.map(({ id }) => id)).toEqual([
    "other-report",
    "other-host",
    "other-topic",
    "unknown-host",
  ]);
  expect(classified.requiredReports.get(received.delegationId)).toEqual({
    reply: thread,
    replyIds: [raw.id, thread.id],
    sourceKey: received.sourceMessageId,
  });
  view.reportCoverage.reports = [{ delegationId: "delegation-A", recipient, state: "received" }];
  const legacy = classifyTopicCardReplies(inputs, undefined, undefined, view, "host");
  expect(legacy.activity).toEqual(inputs);
  expect(legacy.requiredReports.size).toBe(0);
});

const permission = {
  visibility: "actionable" as const,
  state: "pending" as const,
  delegationId: "delegation-B",
  turn: turnB,
  sourceRequestId: "request-B",
  revision: 3,
  requestedAt: time,
  request: { id: "request-B", provider: "codex", name: "question", kind: "question" as const },
  actions: [
    { id: "ask-answer", label: "Answer", behavior: "allow" as const, scope: "request" as const },
    {
      id: "other-session",
      label: "Session",
      behavior: "allow" as const,
      scope: "session" as const,
      scopeSummary: "Scope",
    },
  ],
};

function snapshotPayload(snapshotEpoch: string, revision: number, topics: TopicControlView[]) {
  const snapshot: TopicControlSnapshot = {
    ...scope,
    snapshotEpoch,
    revision,
    topics,
    nextCursor: null,
  };
  return { requestId: "list", result: { status: "ok" as const, snapshot } };
}

describe("topic control isolation", () => {
  it("discards both partial lists when a cursor becomes stale", async () => {
    type Listener = Parameters<
      ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
    >[0];
    let listener!: Listener;
    const first = { ...recipient, sourceRequestId: "first" };
    const last = { ...recipient, sourceRequestId: "last" };
    const stale = { ...recipient, sourceRequestId: "stale" };
    const oldTopic = topic("old", turnA);
    const newTopic = topic("new", turnB);
    const nextPage = Promise.withResolvers<void>();
    const withPage = (
      revision: number,
      topics: TopicControlView[],
      unlocatedPermissions: (typeof first)[],
      nextCursor: string | null,
    ) => {
      const payload = snapshotPayload("epoch", revision, topics);
      Object.assign(payload.result.snapshot, { unlocatedPermissions, nextCursor });
      return payload;
    };
    const list = vi
      .fn<DaemonClient["listWorkspaceTopicControl"]>()
      .mockResolvedValueOnce(withPage(1, [oldTopic], [stale], "stale"))
      .mockResolvedValueOnce({ requestId: "list", result: { status: "stale_cursor" } })
      .mockResolvedValueOnce(withPage(2, [], [first], "fresh"))
      .mockImplementationOnce(async () => {
        await nextPage.promise;
        return withPage(2, [newTopic], [first, last], null);
      });
    const publish = vi.fn();
    const watcher = observeTopicControl(
      {
        listWorkspaceTopicControl: list,
        subscribeWorkspaceTopicControl: () => ({
          subscriptionId: "sub",
          ready: new Promise<never>(() => {}),
          subscribe(observer) {
            listener = observer;
            return () => {};
          },
          release: async () => {},
        }),
      },
      scope,
      publish,
    );
    try {
      listener.snapshot({
        ...scope,
        subscriptionId: "sub",
        snapshotEpoch: "epoch",
        revision: 1,
        active: true,
        status: "ok",
        access: "read_only",
      });
      await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith({ ...scope, cursor: "fresh" }));
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ topics: null, unlocatedPermissions: [] }),
      );
      nextPage.resolve();
      await vi.waitFor(() =>
        expect(publish).toHaveBeenLastCalledWith(
          expect.objectContaining({
            topics: new Map([["new", newTopic]]),
            unlocatedPermissions: [first, last],
          }),
        ),
      );
    } finally {
      watcher.stop();
    }
  });

  it("reads B approval in B only and drops a late snapshot after reconnect or loss of access", async () => {
    type Subscription = ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>;
    let observer!: Parameters<Subscription["subscribe"]>[0];
    let completeOld!: (value: ReturnType<typeof snapshotPayload>) => void;
    const lateOld = new Promise<ReturnType<typeof snapshotPayload>>((resolve) => {
      completeOld = resolve;
    });
    const a = topic("A", turnA);
    const b = { ...topic("B", turnB), permissions: [permission] };
    const release = vi.fn().mockResolvedValue(undefined);
    const list = vi
      .fn()
      .mockReturnValueOnce(lateOld)
      .mockResolvedValueOnce(snapshotPayload("current", 1, [a, b]))
      .mockResolvedValueOnce({ requestId: "list", result: { status: "denied" } });
    const client = {
      subscribeWorkspaceTopicControl: vi.fn(() => ({
        subscriptionId: null,
        ready: new Promise<never>(() => {}),
        subscribe: (value: typeof observer) => {
          observer = value;
          return vi.fn();
        },
        release,
      })),
      listWorkspaceTopicControl: list,
    };
    const publish = vi.fn();
    const stop = observeTopicControl(client, scope, publish);
    observer.snapshot({
      ...scope,
      active: true,
      subscriptionId: "old",
      snapshotEpoch: "old",
      revision: 7,
      status: "ok",
    });
    observer.snapshot({
      ...scope,
      active: true,
      subscriptionId: "new",
      snapshotEpoch: "current",
      revision: 1,
      status: "ok",
      access: "write",
    });
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([
            ["A", a],
            ["B", b],
          ]),
        }),
      ),
    );
    const shown = publish.mock.lastCall?.[0]?.topics;
    expect(matchTopicControl(shown, a.scope)?.permissions).toEqual([]);
    expect(matchTopicControl(shown, b.scope)?.permissions).toEqual([permission]);
    expect(topicPermissions(b)).toEqual([permission]);
    expect(topicPermissions({ ...a, permissions: [permission] })).toEqual([]);
    expect(topicPermissions({ ...b, permissions: [{ ...permission, turn: turnA }] })).toEqual([]);
    expect(matchTopicControl(shown, { ...b.scope, rootMessageId: "root-A" })).toBeUndefined();
    completeOld(snapshotPayload("old", 8, [{ ...a, permissions: [permission] }]));
    await lateOld;
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ topics: shown }));

    observer.update({
      type: "workspace.topic.control.updated",
      payload: {
        ...scope,
        subscriptionId: "new",
        snapshotEpoch: "current",
        revision: 2,
        topicKey: "B",
        change: { kind: "refresh" },
      },
    });
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ topics: shown, pending: new Set(["B"]) }),
    );
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ topics: null, access: "none" }),
      ),
    );
    stop.stop();
    expect(release).toHaveBeenCalledOnce();
  });

  it("accepts only same-run summaries and the pinned evidence version", () => {
    const a = topic("A", turnA);
    const summary = {
      resultKind: "report_summary" as const,
      delegationId: a.delegations[0]!.delegationId,
      turn: turnA,
      evidenceRef: evidence,
      preview: "A report",
      verificationGaps: ["Native check pending"],
    };
    const delegation = { ...a.delegations[0]!, conclusion: summary };
    expect(selectCurrentConclusion(delegation)).toEqual(summary);
    expect(selectCurrentConclusion({ ...delegation, turn: turnB })).toBeUndefined();
    expect(
      selectCurrentConclusion({
        ...delegation,
        conclusion: { ...summary, evidenceRef: { ...evidence, ...turnB } },
      }),
    ).toBeUndefined();

    const source = { scope: a.scope, delegationId: delegation.delegationId, ref: evidence };
    const page = {
      status: "ok" as const,
      scope: a.scope,
      delegationId: delegation.delegationId,
      evidenceRef: evidence,
      content: { kind: "body" as const, text: "A only" },
      nextCursor: null,
    };
    expect(matchesTopicEvidence(source, page)).toBe(true);
    expect(
      matchesTopicEvidence(source, { ...page, evidenceRef: { ...evidence, evidenceRevision: 5 } }),
    ).toBe(false);
    expect(matchesTopicEvidence(source, { ...page, scope: topic("B", turnB).scope })).toBe(false);
  });

  it("sends only server-offered actions using normalized question answers", () => {
    expect(
      topicPermissionAction(permission, {
        behavior: "allow",
        updatedInput: { answers: { "q-1": "Yes" }, privateContext: "never sent" },
      }),
    ).toEqual(
      expect.objectContaining({
        action: expect.objectContaining({ id: "ask-answer" }),
        answers: [{ questionId: "q-1", value: "Yes" }],
      }),
    );
    expect(
      topicPermissionAction(permission, { behavior: "allow", selectedActionId: "expired-action" }),
    ).toBeNull();
    expect(
      topicPermissionAction(permission, { behavior: "deny", selectedActionId: "ask-answer" }),
    ).toBeNull();
  });

  it("queues the verified delegation and refuses a change to the same specialist's other topic", async () => {
    const a = topic("A", turnA);
    const route: ResolvedTopicRoute = {
      status: "resolved",
      scope: a.scope,
      recipient,
      delegationId: "delegation-A",
      routeRevision: "route-A",
      allowedIntents: ["queue"],
    };
    const receipt = {
      operationId: "operation",
      clientMessageId: "message",
      delegationId: "delegation-A",
      recipient,
      deliveryState: "queued" as const,
      revision: 2,
      updatedAt: time,
    };
    const client = {
      resolveWorkspaceTopicControlTarget: vi
        .fn()
        .mockResolvedValueOnce({
          result: { ...route, scope: topic("B", turnB).scope, delegationId: "delegation-B" },
        })
        .mockResolvedValueOnce({ result: route }),
      sendWorkspaceTopicControlInput: vi
        .fn()
        .mockResolvedValue({ result: { status: "accepted", receipt } }),
    };
    const input = { clientMessageId: "message", text: "Follow up on A" };
    await expect(
      queueVerifiedTopicInput(client, route, input, route.delegationId),
    ).rejects.toThrow();
    expect(client.sendWorkspaceTopicControlInput).not.toHaveBeenCalled();
    await expect(
      queueVerifiedTopicInput(client, route, input, route.delegationId),
    ).resolves.toEqual(receipt);
    expect(client.sendWorkspaceTopicControlInput).toHaveBeenCalledExactlyOnceWith({
      ...a.scope,
      ...input,
      delegationId: "delegation-A",
      routeRevision: "route-A",
      intent: "queue",
    });
  });

  it("sends stop only after confirmation for the exact still-current turn", async () => {
    const a = topic("A", turnA);
    const delegation = { ...a.delegations[0]!, state: "running" as const };
    const activeA = { ...a, delegations: [delegation] };
    const client = {
      stopWorkspaceTopicControl: vi.fn().mockResolvedValue({ result: { status: "accepted" } }),
    };
    await expect(
      stopExactTopicTurn(
        client,
        activeA,
        delegation,
        turnA,
        async () => false,
        () => activeA,
      ),
    ).resolves.toBeNull();
    await expect(
      stopExactTopicTurn(
        client,
        activeA,
        delegation,
        turnA,
        async () => true,
        () => ({ ...activeA, delegations: [{ ...delegation, turn: turnB }] }),
      ),
    ).resolves.toBe("stale");
    expect(client.stopWorkspaceTopicControl).not.toHaveBeenCalled();
    await expect(
      stopExactTopicTurn(
        client,
        activeA,
        delegation,
        turnA,
        async () => true,
        () => activeA,
      ),
    ).resolves.toBe("accepted");
    expect(client.stopWorkspaceTopicControl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...a.scope,
        delegationId: "delegation-A",
        expectedTurnId: "turn-A",
        expectedSessionGeneration: "session-A",
        confirmed: true,
      }),
    );
  });
});

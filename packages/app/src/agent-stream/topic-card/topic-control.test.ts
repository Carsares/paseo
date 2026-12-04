import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlSnapshot,
  TopicControlTurn,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queueVerifiedTopicInput, type ResolvedTopicRoute } from "./topic-control-actions";
import {
  TOPIC_CONTROL_REFRESH_COALESCE_MS,
  matchTopicControl,
  observeTopicControl,
  topicControlCanWrite,
  topicPermissions,
  type TopicControlObservation,
} from "./topic-control-observation";
import { classifyTopicCardReplies, type TopicReplyItem } from "./model";

const scope = { workspaceId: "workspace", mainAgentId: "main" };
const time = "2026-11-27T02:00:00Z";
const recipient = { targetServerId: "host", targetAgentId: "shared-specialist" };
const turnA = { ...recipient, turnId: "turn-A", sessionGeneration: "session-A" };
const turnB = { ...recipient, turnId: "turn-B", sessionGeneration: "session-B" };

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
    expect(list).toHaveBeenCalledTimes(1);
    completeOld(snapshotPayload("old", 8, [{ ...a, permissions: [permission] }]));
    await lateOld;
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ topics: null }));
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
});

type TopicSubscriptionListener = Parameters<
  ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
>[0];
type TopicSubscriptionSnapshot = Parameters<TopicSubscriptionListener["snapshot"]>[0];
type TopicListResult = Awaited<ReturnType<DaemonClient["listWorkspaceTopicControl"]>>;

function createTopicControlTestClient(customScope = scope) {
  let observer: TopicSubscriptionListener | null = null;
  const listDeferreds: Array<PromiseWithResolvers<TopicListResult>> = [];
  const unsubscribe = vi.fn();
  const release = vi.fn().mockResolvedValue(undefined);
  const subscribeWorkspaceTopicControl = vi.fn(() => ({
    subscriptionId: "sub-1",
    ready: new Promise<never>(() => {}),
    subscribe(listener: TopicSubscriptionListener) {
      observer = listener;
      return unsubscribe;
    },
    release,
  }));
  const listWorkspaceTopicControl = vi.fn<DaemonClient["listWorkspaceTopicControl"]>(() => {
    const deferred = Promise.withResolvers<TopicListResult>();
    listDeferreds.push(deferred);
    return deferred.promise;
  });

  const emitAck = (overrides?: {
    subscriptionId?: string;
    snapshotEpoch?: string;
    revision?: number;
    access?: TopicSubscriptionSnapshot["access"];
    omitAccess?: boolean;
  }) => {
    const ack: TopicSubscriptionSnapshot = {
      ...customScope,
      active: true,
      subscriptionId: overrides?.subscriptionId ?? "sub-1",
      snapshotEpoch: overrides?.snapshotEpoch ?? "epoch-1",
      revision: overrides?.revision ?? 1,
      status: "ok",
      ...(overrides?.omitAccess ? {} : { access: overrides?.access ?? "write" }),
    };
    observer?.snapshot(ack);
  };

  const emitUpdate = (
    revision: number,
    topicKey: string,
    options?: {
      subscriptionId?: string;
      snapshotEpoch?: string;
      change?: { kind: "refresh" } | { kind: "removed" };
    },
  ) => {
    observer?.update({
      type: "workspace.topic.control.updated",
      payload: {
        ...customScope,
        subscriptionId: options?.subscriptionId ?? "sub-1",
        snapshotEpoch: options?.snapshotEpoch ?? "epoch-1",
        revision,
        topicKey,
        change: options?.change ?? { kind: "refresh" },
      },
    });
  };

  return {
    client: { subscribeWorkspaceTopicControl, listWorkspaceTopicControl },
    listDeferreds,
    subscribeWorkspaceTopicControl,
    listWorkspaceTopicControl,
    unsubscribe,
    release,
    emitAck,
    emitUpdate,
    getObserver: () => observer,
  };
}

function makeSnapshot(
  revision: number,
  topics: TopicControlView[],
  overrides?: {
    workspaceId?: string;
    mainAgentId?: string;
    snapshotEpoch?: string;
    unlocatedPermissions?: TopicControlSnapshot["unlocatedPermissions"];
  },
): TopicListResult {
  return {
    requestId: `list-${revision}`,
    result: {
      status: "ok",
      snapshot: {
        workspaceId: overrides?.workspaceId ?? scope.workspaceId,
        mainAgentId: overrides?.mainAgentId ?? scope.mainAgentId,
        snapshotEpoch: overrides?.snapshotEpoch ?? "epoch-1",
        revision,
        topics,
        ...(overrides?.unlocatedPermissions
          ? { unlocatedPermissions: overrides.unlocatedPermissions }
          : {}),
        nextCursor: null,
      },
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("topic control observation coalescing and boundaries", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for the same workspace list to settle when the last subscriber remounts", async () => {
    const harness = createTopicControlTestClient();
    const prior = vi.fn<(obs: TopicControlObservation) => void>();
    const first = observeTopicControl(harness.client, scope, prior);
    harness.emitAck({ revision: 1 });
    first.stop();
    const next = vi.fn<(obs: TopicControlObservation) => void>();
    const second = observeTopicControl(harness.client, scope, next);
    try {
      harness.emitAck({ revision: 2 });
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);
      const oldTopic = topic("A", turnA);
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [oldTopic]));
      await flushMicrotasks();
      expect(prior).toHaveBeenLastCalledWith(expect.objectContaining({ topics: null }));
      expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ topics: null }));
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);
      const newTopic = topic("B", turnB);
      harness.listDeferreds[1]!.resolve(makeSnapshot(2, [newTopic]));
      await flushMicrotasks();
      expect(next).toHaveBeenLastCalledWith(
        expect.objectContaining({ topics: new Map([["B", newTopic]]) }),
      );
    } finally {
      second.stop();
    }
  });

  it("coalesces bursts of event-driven updates within 300ms into a single list request", async () => {
    vi.useFakeTimers();
    const harness = createTopicControlTestClient();
    const publish = vi.fn<(obs: TopicControlObservation) => void>();
    const watcher = observeTopicControl(harness.client, scope, publish);

    try {
      const topicV1 = topic("A", turnA);
      const topicV5 = { ...topic("A", turnB), revision: 5 };
      const topicB = { ...topic("B", turnB), revision: 5 };

      harness.emitAck({ revision: 1 });
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [topicV1]));
      await flushMicrotasks();

      // Five rapid events inside the 300ms window must not trigger immediate refetches.
      harness.emitUpdate(2, "A");
      await vi.advanceTimersByTimeAsync(50);
      harness.emitUpdate(3, "A");
      await vi.advanceTimersByTimeAsync(100);
      harness.emitUpdate(4, "B");
      await vi.advanceTimersByTimeAsync(100);
      harness.emitUpdate(5, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS - 251);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);

      // Crossing the 300ms mark fires one coalesced request.
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      harness.listDeferreds[1]!.resolve(makeSnapshot(5, [topicV5, topicB]));
      await flushMicrotasks();

      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([
            ["A", topicV5],
            ["B", topicB],
          ]),
          pending: new Set(),
        }),
      );
    } finally {
      watcher.stop();
    }
  });

  it("keeps a single in-flight request, retains one follow-up for mid-flight changes, and delivers latest state", async () => {
    vi.useFakeTimers();
    const harness = createTopicControlTestClient();
    const publish = vi.fn<(obs: TopicControlObservation) => void>();
    const watcher = observeTopicControl(harness.client, scope, publish);

    try {
      const a1 = topic("A", turnA);
      const a2 = { ...topic("A", turnA), revision: 2 };
      const a5 = { ...topic("A", turnB), revision: 5 };
      const b5 = { ...topic("B", turnB), revision: 5 };

      harness.emitAck({ revision: 1 });
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [a1]));
      await flushMicrotasks();

      // Trigger one coalesced request (call #2).
      harness.emitUpdate(2, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      // Multiple events arrive while call #2 is still in flight; still only one request in flight.
      await vi.advanceTimersByTimeAsync(100);
      harness.emitUpdate(3, "A");
      await vi.advanceTimersByTimeAsync(100);
      harness.emitUpdate(4, "B");
      await vi.advanceTimersByTimeAsync(200);
      harness.emitUpdate(5, "B");
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      // Call #2 finishes with rev 2; because 300ms elapsed since first mid-flight event,
      // exactly one follow-up (call #3) launches immediately and pending stays set for dirty keys.
      harness.listDeferreds[1]!.resolve(makeSnapshot(2, [a2]));
      await flushMicrotasks();

      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(3);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([["A", a2]]),
          pending: new Set(["A", "B"]),
        }),
      );

      harness.listDeferreds[2]!.resolve(makeSnapshot(5, [a5, b5]));
      await flushMicrotasks();

      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(3);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([
            ["A", a5],
            ["B", b5],
          ]),
          pending: new Set(),
        }),
      );
    } finally {
      watcher.stop();
    }
  });

  it("does not drop a final event arriving right as the in-flight request settles", async () => {
    vi.useFakeTimers();
    const harness = createTopicControlTestClient();
    const a1 = topic("A", turnA);
    const a2 = { ...topic("A", turnA), revision: 2 };
    const a3 = { ...topic("A", turnB), revision: 3 };
    let injectedTailEvent = false;
    const publish = vi.fn<(obs: TopicControlObservation) => void>((obs) => {
      if (!injectedTailEvent && obs.topics?.get("A")?.revision === 2) {
        injectedTailEvent = true;
        // Tail event arrives synchronously right as call #2 is emitting its final state.
        harness.emitUpdate(3, "A");
      }
    });
    const watcher = observeTopicControl(harness.client, scope, publish);

    try {
      harness.emitAck({ revision: 1 });
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [a1]));
      await flushMicrotasks();

      harness.emitUpdate(2, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      harness.listDeferreds[1]!.resolve(makeSnapshot(2, [a2]));
      await flushMicrotasks();
      expect(injectedTailEvent).toBe(true);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(3);

      harness.listDeferreds[2]!.resolve(makeSnapshot(3, [a3]));
      await flushMicrotasks();

      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([["A", a3]]),
          pending: new Set(),
        }),
      );
    } finally {
      watcher.stop();
    }
  });

  it("handles transport and fatal failures without retry storms and recovers on subsequent updates", async () => {
    vi.useFakeTimers();
    const harness = createTopicControlTestClient();
    const publish = vi.fn<(obs: TopicControlObservation) => void>();
    const watcher = observeTopicControl(harness.client, scope, publish);

    try {
      const a1 = topic("A", turnA);
      const a3 = { ...topic("A", turnB), revision: 3 };

      harness.emitAck({ revision: 1 });
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [a1]));
      await flushMicrotasks();

      // Update triggers request #2; another update arrives mid-flight before request #2 rejects.
      harness.emitUpdate(2, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);
      harness.emitUpdate(3, "A");

      harness.listDeferreds[1]!.reject(new DaemonConnectionError("request timed out"));
      await flushMicrotasks();

      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: null,
          access: "write",
          transportFailed: true,
        }),
      );
      // The newer update gets one follow-up even if no other event or manual refresh occurs.
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(3);
      harness.listDeferreds[2]!.resolve(makeSnapshot(3, [a3]));
      await flushMicrotasks();
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([["A", a3]]),
          access: "write",
        }),
      );
      expect(publish.mock.lastCall?.[0]?.transportFailed).toBeUndefined();

      // A timeout without any newer update waits for a future trigger.
      watcher.refresh();
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(4);
      harness.listDeferreds[3]!.reject(new DaemonConnectionError("request timed out"));
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS * 3);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(4);

      // Non-connection error resets to access "none" and cancels pending work.
      harness.emitUpdate(4, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(5);
      harness.listDeferreds[4]!.reject(new Error("unexpected failure"));
      await flushMicrotasks();
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: null,
          access: "none",
        }),
      );
    } finally {
      watcher.stop();
    }
  });

  it("schedules exactly one bounded follow-up when 3 stale_cursor retries exhaust with a mid-flight update on attempt 3", async () => {
    vi.useFakeTimers();
    const harness = createTopicControlTestClient();
    const publish = vi.fn<(obs: TopicControlObservation) => void>();
    const watcher = observeTopicControl(harness.client, scope, publish);

    try {
      const a1 = topic("A", turnA);
      const a3 = { ...topic("A", turnB), revision: 3 };
      const staleResult: TopicListResult = {
        requestId: "list-stale",
        result: { status: "stale_cursor" },
      };

      harness.emitAck({ revision: 1 });
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [a1]));
      await flushMicrotasks();

      // Trigger refresh for rev 2; attempts 1 and 2 hit stale_cursor.
      harness.emitUpdate(2, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      harness.listDeferreds[1]!.resolve(staleResult);
      await flushMicrotasks();
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(3);

      harness.listDeferreds[2]!.resolve(staleResult);
      await flushMicrotasks();
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(4);

      // While attempt 3 is in flight, a newer update arrives and no further events follow.
      harness.emitUpdate(3, "A");
      harness.listDeferreds[3]!.resolve(staleResult);
      await flushMicrotasks();

      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: null,
          access: "write",
        }),
      );
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(4);

      // Exactly one coalesced follow-up runs without needing another event, converging to rev 3.
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(5);
      harness.listDeferreds[4]!.resolve(makeSnapshot(3, [a3]));
      await flushMicrotasks();

      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([["A", a3]]),
          pending: new Set(),
          access: "write",
        }),
      );
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS * 5);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(5);

      // If the single follow-up itself exhausts 3 stale_cursor retries with no new updates, it stops instead of looping.
      harness.emitUpdate(4, "A");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(6);

      harness.listDeferreds[5]!.resolve(staleResult);
      await flushMicrotasks();
      harness.listDeferreds[6]!.resolve(staleResult);
      await flushMicrotasks();
      harness.emitUpdate(5, "A");
      harness.listDeferreds[7]!.resolve(staleResult);
      await flushMicrotasks();
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(8);

      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(9);
      harness.listDeferreds[8]!.resolve(staleResult);
      await flushMicrotasks();
      harness.listDeferreds[9]!.resolve(staleResult);
      await flushMicrotasks();
      harness.listDeferreds[10]!.resolve(staleResult);
      await flushMicrotasks();
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(11);

      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS * 5);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(11);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: null,
          access: "write",
        }),
      );
    } finally {
      watcher.stop();
    }
  });

  it("shares one subscription across subscribers, cancels timers on last unmount, and isolates workspace/client switches", async () => {
    vi.useFakeTimers();
    const harnessA = createTopicControlTestClient({ workspaceId: "ws-a", mainAgentId: "main-a" });
    const harnessB = createTopicControlTestClient({ workspaceId: "ws-b", mainAgentId: "main-b" });
    const pub1 = vi.fn<(obs: TopicControlObservation) => void>();
    const pub2 = vi.fn<(obs: TopicControlObservation) => void>();
    const pubB = vi.fn<(obs: TopicControlObservation) => void>();

    const scopeA = { workspaceId: "ws-a", mainAgentId: "main-a" };
    const scopeB = { workspaceId: "ws-b", mainAgentId: "main-b" };
    const topicA: TopicControlView = {
      ...topic("A", turnA),
      scope: { ...scopeA, topicKey: "A", rootMessageId: "root-A" },
    };
    const topicB: TopicControlView = {
      ...topic("B", turnB),
      scope: { ...scopeB, topicKey: "B", rootMessageId: "root-B" },
    };
    const unlocated = { ...recipient, sourceRequestId: "unlocated-1" };

    const sub1 = observeTopicControl(harnessA.client, scopeA, pub1);
    const sub2 = observeTopicControl(harnessA.client, scopeA, pub2);
    expect(harnessA.subscribeWorkspaceTopicControl).toHaveBeenCalledTimes(1);

    harnessA.emitAck({ revision: 1 });
    expect(harnessA.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);
    harnessA.listDeferreds[0]!.resolve(
      makeSnapshot(1, [topicA], { ...scopeA, unlocatedPermissions: [unlocated] }),
    );
    await flushMicrotasks();

    const sub1Signal = pub1.mock.lastCall?.[0]?.signal;
    const sub2Signal = pub2.mock.lastCall?.[0]?.signal;
    expect(sub1Signal?.aborted).toBe(false);
    expect(sub2Signal?.aborted).toBe(false);

    // Retain a permission watcher on sub2, then unmount sub1 first.
    const onPermStatus = vi.fn();
    const releasePermWatch = pub2.mock.lastCall?.[0]?.watchUnlocatedPermission?.(
      unlocated,
      onPermStatus,
    );
    expect(releasePermWatch).toBeTypeOf("function");

    sub1.stop();
    expect(sub1Signal?.aborted).toBe(true);
    expect(sub2Signal?.aborted).toBe(false);
    expect(harnessA.release).not.toHaveBeenCalled();

    // Unmount sub2 while permission watcher is still retained: subscription stays live.
    sub2.stop();
    expect(sub2Signal?.aborted).toBe(true);
    expect(harnessA.release).not.toHaveBeenCalled();

    // Queue an event timer, then release the final permission watcher: timer is cancelled and released once.
    harnessA.emitUpdate(2, "A");
    releasePermWatch?.();
    expect(harnessA.release).toHaveBeenCalledTimes(1);
    expect(harnessA.unsubscribe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS * 2);
    expect(harnessA.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);

    // Switch to another workspace/client and verify cross-source stale snapshots are dropped.
    const subB = observeTopicControl(harnessB.client, scopeB, pubB);
    try {
      harnessB.emitAck({ revision: 1 });
      expect(harnessB.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);
      // Returning a snapshot belonging to ws-a on ws-b's client must be rejected (never published to ws-b).
      harnessB.listDeferreds[0]!.resolve(makeSnapshot(1, [topicA], { ...scopeA }));
      await flushMicrotasks();
      expect(pubB.mock.lastCall?.[0]?.topics).toBeNull();

      // Next retry delivers the matching ws-b snapshot cleanly.
      expect(harnessB.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);
      harnessB.listDeferreds[1]!.resolve(makeSnapshot(1, [topicB], { ...scopeB }));
      await flushMicrotasks();
      expect(pubB).toHaveBeenLastCalledWith(
        expect.objectContaining({
          topics: new Map([["B", topicB]]),
        }),
      );
    } finally {
      subB.stop();
    }
  });

  it("stays compatible with legacy Main Control workspaces that have no topics", async () => {
    vi.useFakeTimers();
    const legacyScope = { workspaceId: "legacy-main-ws", mainAgentId: "legacy-main-agent" };
    const harness = createTopicControlTestClient(legacyScope);
    const publish = vi.fn<(obs: TopicControlObservation) => void>();
    const watcher = observeTopicControl(harness.client, legacyScope, publish);

    try {
      // Legacy hosts may omit `access` on ack and return an empty topic list.
      harness.emitAck({ revision: 0, omitAccess: true });
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(1);
      harness.listDeferreds[0]!.resolve(makeSnapshot(0, [], legacyScope));
      await flushMicrotasks();

      const view = publish.mock.lastCall?.[0] ?? null;
      expect(view).toMatchObject({
        access: "read_only",
        topics: new Map(),
        unlocatedPermissions: [],
      });
      expect(
        matchTopicControl(view?.topics ?? null, {
          topicKey: "msg:legacy-1",
          rootMessageId: "legacy-1",
        }),
      ).toBeUndefined();
      expect(topicControlCanWrite(view, undefined)).toBe(false);

      // Even if bursts of empty-workspace updates arrive, they coalesce to 1 request and stay empty.
      harness.emitUpdate(1, "scope:unlocated-permissions");
      harness.emitUpdate(2, "scope:unlocated-permissions");
      await vi.advanceTimersByTimeAsync(TOPIC_CONTROL_REFRESH_COALESCE_MS);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      harness.listDeferreds[1]!.resolve(makeSnapshot(2, [], legacyScope));
      await flushMicrotasks();
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          access: "read_only",
          topics: new Map(),
          pending: new Set(),
        }),
      );
    } finally {
      watcher.stop();
    }
  });

  it("refreshes immediately for unlocated-permission updates while a permission watcher is retained", async () => {
    vi.useFakeTimers();
    const harness = createTopicControlTestClient();
    const publish = vi.fn<(obs: TopicControlObservation) => void>();
    const unlocated = { ...recipient, sourceRequestId: "unlocated-settled" };
    const watcher = observeTopicControl(harness.client, scope, publish);

    let releasePermWatch: (() => void) | undefined;
    try {
      harness.emitAck({ revision: 1 });
      harness.listDeferreds[0]!.resolve(makeSnapshot(1, [], { unlocatedPermissions: [unlocated] }));
      await flushMicrotasks();

      const statuses: string[] = [];
      releasePermWatch = publish.mock.lastCall?.[0]?.watchUnlocatedPermission?.(
        unlocated,
        (status) => {
          statuses.push(status);
          if (status === "invalid") {
            const release = releasePermWatch;
            releasePermWatch = undefined;
            release?.();
          }
        },
      );
      expect(releasePermWatch).toBeTypeOf("function");

      // Unmount subscriber so only the permission watcher retains the subscription.
      watcher.stop();
      expect(harness.release).not.toHaveBeenCalled();

      // Permission refresh while a watcher is active must fetch immediately without waiting 300ms.
      harness.emitUpdate(2, "scope:unlocated-permissions");
      expect(statuses).toEqual(["checking"]);
      expect(harness.listWorkspaceTopicControl).toHaveBeenCalledTimes(2);

      harness.listDeferreds[1]!.resolve(makeSnapshot(2, [], { unlocatedPermissions: [] }));
      await flushMicrotasks();

      expect(statuses).toEqual(["checking", "invalid"]);
      expect(harness.release).toHaveBeenCalledTimes(1);
      expect(harness.unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      releasePermWatch?.();
      watcher.stop();
    }
  });
});

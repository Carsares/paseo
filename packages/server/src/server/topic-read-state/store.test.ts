import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TopicReadEntrySchema,
  WorkspaceTopicReadSnapshotSchema,
  WSOutboundMessageSchema,
} from "@getpaseo/protocol/messages";
import { validateWSOutboundMessage } from "@getpaseo/protocol/validation/ws-outbound";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableItemStore } from "../durable-items/store.js";
import { WorkspaceTodoStore } from "../todos/store.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import { InMemoryAgentTimelineStore } from "../agent/agent-timeline-store.js";
import { locateTimelineAnchor } from "../agent/timeline-locate.js";
import { locateRetainedMainOutput } from "./outputs.js";
import { handleTopicReadRequest } from "./requests.js";
import { TopicReadStateStore } from "./store.js";

const scope = { workspaceId: "ws-1", mainAgentId: "main-1", epoch: "epoch-1", headSeq: 30 };
const key = { workspaceId: scope.workspaceId, mainAgentId: scope.mainAgentId, epoch: scope.epoch };
const now = Date.parse("2026-11-26T12:00:00.000Z");
let dir: string;
let store: TopicReadStateStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "paseo-topic-read-"));
  store = new TopicReadStateStore(join(dir, "topic-read"), () => now);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("TopicReadStateStore", () => {
  it("leaves the confirmation unread and publishes nothing if access changes during the file write", async () => {
    const entry = {
      entryId: "main-output:message:pending",
      kind: "confirmation" as const,
      preview: "Confirm the deployment time",
      timestampMs: now,
    };
    const initial = await store.refresh({
      ...scope,
      readOutputs: async () => ({ epoch: scope.epoch, entries: [entry] }),
    });
    let allowed = true;
    const write = fs.writeFile;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
      await write(...args);
      allowed = false;
    });
    const emitUpdated = vi.fn();
    try {
      const response = await handleTopicReadRequest(
        {
          type: "workspace.topic_read.resolve_confirmation.request",
          workspaceId: scope.workspaceId,
          mainAgentId: scope.mainAgentId,
          entryId: entry.entryId,
          requestId: "late-access-change",
        },
        { store, resolveScopes: async () => [scope], canContinue: () => allowed, emitUpdated },
      );
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(response.payload).toMatchObject({ applied: false, snapshot: initial.snapshot });
      expect(emitUpdated).not.toHaveBeenCalled();
      const reloaded = new TopicReadStateStore(join(dir, "topic-read"));
      expect(await reloaded.getState(scope)).toEqual(initial.snapshot);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it.each([
    "acp:history:session:agent_message_chunk:1104",
    "history:antigravity:session:assistant:1168",
  ])("locates an unambiguous retained formal output replayed as %s", (messageId) => {
    const timeline = new InMemoryAgentTimelineStore();
    timeline.initialize(scope.mainAgentId);
    const entry = {
      entryId: "main-output:message:agent_message_chunk:906",
      messageId: "agent_message_chunk:906",
      kind: "finding" as const,
      preview: "The merge passed verification.",
      timestampMs: 100,
      turnId: "acp:delivery-1",
    };
    const append = (id: string, prose: string) =>
      timeline.append(scope.mainAgentId, {
        type: "assistant_message",
        messageId: id,
        text: prose + "\n\n<!-- paseo-main-output:finding -->",
      });
    const trigger = (id: string) =>
      timeline.append(scope.mainAgentId, {
        type: "tool_call",
        name: "agent_message",
        callId: `paseo-agent-message:${id}`,
        status: "completed",
        error: null,
        agentMessage: { event: "message", sender: { id: "helper" }, text: "Report" },
      });
    trigger("different-delivery");
    append(entry.messageId, "A different result reused the temporary ID.");
    append("acp:history:session:other-turn", entry.preview);
    const rows = () => timeline.fetch(scope.mainAgentId, { limit: 0 }).rows;
    expect(locateRetainedMainOutput(rows(), [entry], entry.entryId)).toBeUndefined();
    trigger("delivery-1");
    append(messageId, entry.preview);
    expect(locateTimelineAnchor(rows(), { messageId: entry.messageId })).toBeUndefined();
    expect(locateRetainedMainOutput(rows(), [entry], entry.entryId)).toEqual({
      kind: "assistant_reply",
      seq: 5,
      messageId,
    });
    append("acp:history:session:duplicate", entry.preview);
    expect(locateRetainedMainOutput(rows(), [entry], entry.entryId)).toBeUndefined();
  });

  it("keeps stable marks after an epoch change and rejects stale all-read", async () => {
    const first = {
      entryId: "main-output:message:first",
      kind: "finding" as const,
      topicKey: "msg:first",
      preview: "Finding: first",
      timestampMs: 100,
      seq: 3,
    };
    const pending = { ...first, entryId: "main-output:message:pending", seq: 5, turnId: "pending" };
    let epoch = scope.epoch;
    let entries = [first];
    const outputScope = { ...scope, readOutputs: async () => ({ epoch, entries }) };
    const observed = (await store.refresh(outputScope)).snapshot;
    const mark = {
      ...key,
      mode: "read" as const,
      entryId: first.entryId,
      topicKey: first.topicKey,
      seq: 3,
    };
    expect((await store.mark(outputScope, mark)).applied).toBe(true);

    epoch = "epoch-2";
    entries = [{ ...first, seq: 11 }, pending];
    const reloaded = new TopicReadStateStore(join(dir, "topic-read"));
    const denied = await reloaded.mark(
      { ...outputScope, outputChange: { turnId: "pending" } },
      mark,
    );
    expect(denied).toMatchObject({
      applied: false,
      snapshot: { summary: { epoch, unreadEntryIds: [pending.entryId] } },
    });
    expect(denied.snapshot.revision).toBeGreaterThan(observed.revision);
    expect(
      await reloaded.markAll(outputScope, { epoch, observedRevision: observed.revision }),
    ).toMatchObject({ applied: false, snapshot: denied.snapshot });

    entries = [
      ...entries,
      {
        ...pending,
        entryId: "main-output:message:concurrent",
        turnId: "concurrent",
        timestampMs: 200,
      },
    ];
    const raced = await reloaded.markAll(
      { ...outputScope, outputChange: { turnId: "concurrent" } },
      {
        epoch,
        observedRevision: denied.snapshot.revision,
      },
    );
    expect(raced).toMatchObject({
      applied: false,
      snapshot: {
        summary: { unreadEntryIds: [pending.entryId, "main-output:message:concurrent"] },
      },
    });
    expect(
      await reloaded.markAll(outputScope, { epoch, observedRevision: raced.snapshot.revision }),
    ).toMatchObject({ applied: true, snapshot: { summary: { unreadEntryIds: [] } } });
  });

  it("retains both topics through cold replacement and rebinds only verified coordinates", async () => {
    const finding = {
      entryId: "main-output:message:first",
      messageId: "first",
      turnId: "turn-a",
      topicKey: "msg:a",
      kind: "finding" as const,
      timestampMs: 100,
      preview: "已完成。",
      seq: 3,
    };
    const pending = {
      ...finding,
      entryId: "main-output:message:pending",
      messageId: "pending",
      turnId: "turn-b",
      topicKey: "msg:b",
      timestampMs: 150,
      seq: 5,
      kind: "confirmation" as const,
    };
    let epoch = scope.epoch;
    let entries = [finding, pending];
    const fixture = {
      ...scope,
      readCoordinates: async () => ({ epoch, headSeq: 20 }),
      readOutputs: async () => ({ entries, epoch }),
    };
    await store.refresh(fixture);
    const accepted = await store.mark(fixture, {
      ...key,
      mode: "read",
      topicKey: finding.topicKey,
      seq: finding.seq,
    });
    expect(accepted.snapshot.summary?.unreadEntryIds).toEqual([pending.entryId]);
    epoch = "new-epoch";
    entries = [];
    const reloaded = new TopicReadStateStore(join(dir, "topic-read"));
    const cold = await reloaded.refresh({ ...fixture, outputChange: { replacement: true } });
    const { seq: _findingSeq, ...retainedFinding } = finding;
    const { seq: _pendingSeq, ...retainedPending } = pending;
    expect(cold.snapshot.summary).toEqual({
      epoch,
      entries: [retainedFinding, retainedPending],
      unreadEntryIds: [pending.entryId],
    });
    entries = [
      { ...finding, seq: 7 },
      { ...pending, seq: 12 },
    ];
    const stale = await reloaded.markAll(fixture, {
      epoch: scope.epoch,
      maxSeq: 20,
      maxTimestampMs: 200,
    });
    expect(stale.applied).toBe(false);
    expect(stale.snapshot.summary?.unreadEntryIds).toEqual([pending.entryId]);
    expect(stale.snapshot.summary?.entries.map(({ seq }) => seq)).toEqual([7, 12]);
    const bounded = await reloaded.markAll(fixture, { epoch, maxSeq: 7, maxTimestampMs: 200 });
    expect(bounded.applied).toBe(true);
    expect(bounded.snapshot.summary?.unreadEntryIds).toEqual([pending.entryId]);
    const removed = await reloaded.refresh({
      ...fixture,
      outputChange: {
        replacement: true,
        removedAssistantMessages: { turnId: "turn-a", messageIds: ["first"] },
      },
    });
    expect(removed.snapshot.summary?.entries.map(({ entryId }) => entryId)).toEqual([
      pending.entryId,
    ]);
    const replay = await reloaded.refresh({ ...fixture, outputChange: { turnId: "turn-a" } });
    expect(replay.snapshot).toEqual(removed.snapshot);
  });

  it("imports legacy coverage once and does not announce historical hydration", async () => {
    await store.mark(scope, {
      ...key,
      mode: "read",
      topicKey: "msg:old",
      seq: 3,
      timestampMs: 100,
    });
    const base = { kind: "finding" as const, preview: "Finding: old", timestampMs: 100, seq: 4 };
    const old = { ...base, entryId: "old", topicKey: "msg:old" };
    const other = { ...base, entryId: "other", topicKey: "msg:other" };
    const hydrated = { ...base, entryId: "hydrated", topicKey: "msg:old", turnId: "readback" };
    const epoch = "replayed-epoch";
    let entries = [old, other];
    const fixture = { ...scope, readOutputs: async () => ({ entries, epoch }) };
    const migrated = await store.refresh(fixture);
    expect(migrated.snapshot.summary?.unreadEntryIds).toEqual(["other"]);
    entries = [...entries, hydrated];
    const readback = await store.refresh(fixture);
    expect(readback).toMatchObject({ changed: false, snapshot: migrated.snapshot });
  });

  it("preserves card and workspace boundaries during concurrent writes", async () => {
    const secondScope = { ...scope, mainAgentId: "main-2", epoch: "other-epoch" };
    await Promise.all([
      store.mark(scope, { ...key, topicKey: "high", mode: "read", seq: 25, timestampMs: 250 }),
      store.mark(scope, { ...key, topicKey: "high", mode: "read", seq: 20, timestampMs: 200 }),
      store.mark(scope, { ...key, topicKey: "low", mode: "unread", seq: 8, timestampMs: 80 }),
      store.mark(secondScope, { ...secondScope, topicKey: "high", mode: "read", seq: 2 }),
    ]);
    const { snapshot } = await store.markAll(scope, {
      epoch: scope.epoch,
      maxSeq: 10,
      maxTimestampMs: 100,
    });
    expect(snapshot).toMatchObject({
      watermarkEpoch: scope.epoch,
      watermarkSeq: 10,
      watermarkTimestampMs: 100,
      revision: 4,
      topics: [
        { topicKey: "high", readUpToSeq: 25, readUpToTimestampMs: 250 },
        { topicKey: "low", markedUnreadAtMs: null },
      ],
    });
    const reloaded = new TopicReadStateStore(join(dir, "topic-read"));
    expect(await reloaded.getState(scope)).toEqual(snapshot);
    expect(await reloaded.getState(secondScope)).toMatchObject({
      revision: 1,
      watermarkSeq: -1,
      topics: [{ readUpToSeq: 2 }],
    });
  });

  it("keeps an unread override outside the client snapshot, even if an older watermark is higher", async () => {
    await store.markAll(scope, { epoch: scope.epoch, maxSeq: 20, maxTimestampMs: 200 });
    await store.mark(scope, { ...key, topicKey: "new", mode: "unread", seq: 18, timestampMs: 180 });
    const { snapshot } = await store.markAll(scope, {
      epoch: scope.epoch,
      maxSeq: 10,
      maxTimestampMs: 100,
    });
    expect(snapshot).toMatchObject({
      watermarkSeq: 20,
      watermarkTimestampMs: 200,
      topics: [{ readUpToSeq: 17, markedUnreadAtMs: now }],
    });
    const covered = await store.markAll(scope, {
      epoch: scope.epoch,
      maxSeq: 18,
      maxTimestampMs: 180,
    });
    expect(covered.snapshot.topics[0]?.markedUnreadAtMs).toBeNull();
  });

  it("ignores obsolete epochs and keeps sequence and time bounds at the observation", async () => {
    const initial = await store.markAll(scope, {
      epoch: scope.epoch,
      maxSeq: 12,
      maxTimestampMs: 120,
    });
    expect(initial.snapshot).toMatchObject({ watermarkSeq: 12, watermarkTimestampMs: 120 });
    const rebased = { ...scope, epoch: "epoch-2", headSeq: 100 };
    const stale = await store.markAll(rebased, {
      epoch: scope.epoch,
      maxSeq: 95,
      maxTimestampMs: 950,
    });
    expect(stale).toEqual({ snapshot: initial.snapshot, applied: false, changed: false });
    const next = await store.markAll(rebased, {
      epoch: rebased.epoch,
      maxSeq: 4,
      maxTimestampMs: 140,
    });
    expect(next.snapshot).toMatchObject({
      watermarkEpoch: "epoch-2",
      watermarkSeq: 4,
      watermarkTimestampMs: 140,
    });
  });

  it("ignores delayed card marks from a replaced timeline and accepts legacy timestamps only", async () => {
    const old = await store.mark(scope, { ...key, topicKey: "topic", mode: "read", seq: 25 });
    const rebased = { ...scope, epoch: "epoch-2", headSeq: 4 };
    for (const epoch of [scope.epoch, undefined, null]) {
      const result = await store.mark(rebased, {
        ...key,
        epoch,
        topicKey: "topic",
        mode: "read",
        seq: 30,
      });
      expect(result).toEqual({ snapshot: old.snapshot, changed: false, applied: false });
    }
    const legacy = await store.mark(rebased, {
      ...key,
      epoch: undefined,
      topicKey: "topic",
      mode: "read",
      seq: 30,
      timestampMs: 250,
    });
    expect(legacy.snapshot).toMatchObject({
      watermarkEpoch: "epoch-2",
      topics: [{ readUpToSeq: -1, readUpToTimestampMs: 250, readUpToTimelineTimestampMs: 250 }],
    });
    const current = await store.mark(rebased, {
      ...key,
      epoch: "epoch-2",
      topicKey: "topic",
      mode: "read",
      seq: 20,
    });
    expect(current.snapshot.topics[0]).toMatchObject({ readUpToSeq: 4 });
  });

  it("stores explicit time independently of sequence and thread timestamps", async () => {
    const topic = { ...key, topicKey: "topic", mode: "read" as const };
    await store.mark(scope, { ...topic, seq: 10, timestampMs: 200 });
    await store.markAll(scope, { epoch: scope.epoch, maxSeq: 8, maxTimestampMs: 200 });
    await store.mark(scope, { ...topic, epoch: null, timestampMs: 300 });
    const sequenced = await store.getState(scope);
    expect(sequenced.watermarkTimelineTimestampMs).toBeUndefined();
    expect(sequenced.topics[0]?.readUpToTimelineTimestampMs).toBeUndefined();
    expect(sequenced.topics[0]?.readUpToTimestampMs).toBe(300);

    await store.mark(scope, { ...topic, epoch: undefined, seq: 11, timestampMs: 150 });
    await store.markAll(scope, { maxTimestampMs: 120 });
    await store.mark(scope, { ...topic, seq: 12, timestampMs: 400 });
    await store.markAll(scope, { epoch: scope.epoch, maxSeq: 9, maxTimestampMs: 400 });
    const mixed = await new TopicReadStateStore(join(dir, "topic-read")).getState(scope);
    expect(mixed).toMatchObject({
      watermarkSeq: 9,
      watermarkTimestampMs: 400,
      watermarkTimelineTimestampMs: 120,
      topics: [
        {
          readUpToSeq: 12,
          readUpToTimestampMs: 400,
          readUpToTimelineTimestampMs: 150,
        },
      ],
    });

    const message = {
      type: "session",
      message: {
        type: "workspace.topic_read.updated",
        payload: { snapshot: mixed },
      },
    };
    expect(WSOutboundMessageSchema.parse(message)).toEqual(message);
    expect(validateWSOutboundMessage(message)).toEqual({ success: true, data: message });
    const oldSchema = WorkspaceTopicReadSnapshotSchema.omit({
      watermarkTimelineTimestampMs: true,
    }).extend({ topics: TopicReadEntrySchema.omit({ readUpToTimelineTimestampMs: true }).array() });
    expect(WorkspaceTopicReadSnapshotSchema.parse(oldSchema.parse(mixed))).toEqual(
      oldSchema.parse(mixed),
    );

    const rebased = { ...scope, epoch: "epoch-2", headSeq: 12 };
    const stale = await store.mark(rebased, { ...topic, seq: 12, timestampMs: 900 });
    expect(stale).toEqual({ snapshot: mixed, applied: false, changed: false });
    const next = await store.markAll(rebased, { epoch: rebased.epoch, maxSeq: 2 });
    expect(next.snapshot).toMatchObject({
      watermarkEpoch: rebased.epoch,
      watermarkSeq: 2,
      watermarkTimelineTimestampMs: 120,
      topics: [{ readUpToSeq: -1, readUpToTimelineTimestampMs: 150 }],
    });
  });

  it("keeps sequence zero beyond an empty snapshot and uses timestamps without a shared epoch", async () => {
    await store.mark(scope, { ...key, topicKey: "first", mode: "unread", seq: 0, timestampMs: 20 });
    await store.mark(scope, { ...key, topicKey: "seen", mode: "unread", seq: 1, timestampMs: 10 });
    const empty = await store.markAll(scope, { epoch: scope.epoch, maxSeq: -1 });
    expect(empty.snapshot.topics.map((topic) => topic.markedUnreadAtMs)).toEqual([now, now]);
    const byTimestamp = await store.markAll(scope, { maxTimestampMs: 10 });
    expect(byTimestamp.snapshot).toMatchObject({
      watermarkSeq: -1,
      watermarkTimestampMs: 10,
      topics: [
        { topicKey: "first", markedUnreadAtMs: now },
        { topicKey: "seen", markedUnreadAtMs: null },
      ],
    });
  });

  it("keeps a time-only unread override when a bulk mark observes only sequences", async () => {
    await store.mark(scope, {
      ...key,
      epoch: null,
      topicKey: "time-only",
      mode: "unread",
      timestampMs: 100,
    });
    const result = await store.markAll(scope, { epoch: scope.epoch, maxSeq: 10 });
    expect(result.snapshot.topics[0]?.markedUnreadAtMs).toBe(now);
    const covered = await store.markAll(scope, { maxTimestampMs: 100 });
    expect(covered.snapshot.topics[0]?.markedUnreadAtMs).toBeNull();
  });

  it("loads empty and prior flat files and evicts the least recently marked card", async () => {
    const topicDir = join(dir, "topic-read");
    await mkdir(topicDir);
    const file = join(topicDir, "ws-1.json");
    await writeFile(file, "");
    expect(await store.getState(scope)).toMatchObject({ revision: 0, topics: [] });
    const topics = Array.from({ length: 500 }, (_, index) => ({
      topicKey: `topic-${index}`,
      readUpToSeq: index,
      readUpToTimestampMs: 0,
      markedUnreadAtMs: null,
      updatedAt: new Date(now).toISOString(),
    }));
    await writeFile(
      file,
      JSON.stringify({ mainAgentId: scope.mainAgentId, topics, watermarkEpoch: scope.epoch }),
    );
    await store.mark(scope, { ...key, topicKey: "topic-0", mode: "read", seq: 12 });
    await store.mark(scope, { ...key, topicKey: "new", mode: "read", seq: 13 });
    const reloaded = await store.getState(scope);
    expect(reloaded.topics).toHaveLength(500);
    expect(reloaded.topics.map((topic) => topic.topicKey)).not.toContain("topic-1");
    expect(reloaded.topics.slice(-2).map((topic) => topic.topicKey)).toEqual(["topic-0", "new"]);
  });

  it("reconciles attention only for bounded bulk reads and leaves durable items and Todos intact", async () => {
    const todoStore = new WorkspaceTodoStore(join(dir, "todos"));
    const todo = await todoStore.upsert({ workspaceId: scope.workspaceId, title: "Follow up" });
    const nowIso = new Date(now).toISOString();
    const durableItems = new DurableItemStore({
      filePath: join(dir, "durable-items.json"),
      serverId: "local",
      getWorkspace: async () =>
        createPersistedWorkspaceRecord({
          workspaceId: scope.workspaceId,
          projectId: "project",
          cwd: dir,
          kind: "directory",
          displayName: "Workspace",
          createdAt: nowIso,
          updatedAt: nowIso,
        }),
      getSourceAgent: async () => ({
        id: scope.mainAgentId,
        workspaceId: scope.workspaceId,
        cwd: dir,
        provider: "claude",
        title: null,
        labels: {},
        metadata: {},
        createdAt: nowIso,
        updatedAt: nowIso,
        lastStatus: "closed",
      }),
      now: () => now,
    });
    const item = await durableItems.create({
      serverId: "local",
      workspaceId: scope.workspaceId,
      requestId: "decision-1",
      sourceAgentId: scope.mainAgentId,
      sourceTurnId: "turn-1",
      kind: "acceptance",
      title: "Accept release",
      evidence: [],
    });
    const emitUpdated = vi.fn();
    const reconcileFinishedAttention = vi.fn(async () => {});
    const deps = {
      store,
      resolveScopes: async () => [scope],
      emitUpdated,
      reconcileFinishedAttention,
    };
    const type = "workspace.topic_read.mark_all.request";
    const unbounded = await handleTopicReadRequest({ type, requestId: "unbounded" }, deps);
    expect(unbounded.payload).toMatchObject({ snapshots: [{ watermarkSeq: -1 }], error: null });
    expect(reconcileFinishedAttention).not.toHaveBeenCalled();
    const bounded = await handleTopicReadRequest(
      { type, requestId: "bounded", ...key, epoch: scope.epoch, maxSeq: 8, maxTimestampMs: 80 },
      deps,
    );
    expect(bounded.payload).toMatchObject({ snapshots: [{ watermarkSeq: 8 }], error: null });
    expect(emitUpdated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "workspace.topic_read.updated" }),
    );
    expect(reconcileFinishedAttention).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ watermarkSeq: 8 }),
    );
    expect(await todoStore.list({ workspaceIds: [scope.workspaceId] })).toEqual([todo]);
    expect(
      await durableItems.get({
        serverId: "local",
        workspaceId: item.workspaceId,
        requestId: item.requestId,
      }),
    ).toEqual(item);
  });
});

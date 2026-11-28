import { describe, expect, it } from "vitest";
import type { AgentToolCallData, StreamItem, ToolCallItem } from "@/types/stream";
import { applyStreamEvent, hydrateStreamState } from "@/types/stream";
import { layoutStream } from "../layout";
import { buildAgentStreamRenderModel } from "../model";
import { resolveStreamRenderStrategy } from "../strategy-resolver";
import {
  createResultVisibility,
  createScopedZenTurnObserver,
  createZenBoundaryStorage,
  isSuccessfulTool,
} from "./model";

const timestamp = new Date("2026-01-01T00:00:00.000Z");

function call(id: string, overrides: Partial<AgentToolCallData> = {}): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp,
    payload: {
      source: "agent",
      data: {
        callId: id,
        name: "Bash",
        provider: "codex",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "pwd", exitCode: 0 },
        ...overrides,
      },
    },
  };
}

const ids = (items: StreamItem[]) => items.map((item) => item.id);
const options = {
  getSource: (row: StreamItem) => row,
  expandedHostIds: new Set<string>(),
  isTurnActive: false,
  head: [],
};

describe("successful tool visibility", () => {
  it.each(["latest", "split", "historical"] as const)(
    "keeps timing and one statistic when a plugin replaces the %s terminal tool",
    (position) => {
      const project = createResultVisibility();
      const prompt: StreamItem = { kind: "user_message", id: "prompt", text: "Run", timestamp };
      const tool = {
        ...call("tool"),
        timestamp: new Date(timestamp.getTime() + 5_000),
        turnMetrics: [{ label: "Completed work", value: "12 files" }],
      };
      const plugin: StreamItem = {
        kind: "plugin",
        id: "rendered-tool",
        sourceId: tool.id,
        sourceKind: "tool_call",
        timestamp: tool.timestamp,
        pluginId: "test-plugin",
        pluginItemId: "tool",
        itemKind: "tool",
        version: 1,
        data: {},
      };
      const platform = "web";
      const isMobileBreakpoint = false;
      const strategy = resolveStreamRenderStrategy({ platform, isMobileBreakpoint });
      const head: StreamItem[] = [];
      if (position === "split") head.push(plugin);
      if (position === "historical") head.push({ ...prompt, id: "next" });
      for (const expanded of [false, true]) {
        const result = project({
          ...options,
          display: "hideSuccessful",
          tail: position === "split" ? [prompt] : [prompt, plugin],
          head,
          expandedHostIds: new Set(expanded ? [tool.id] : []),
          getSource: (row) => (row === plugin ? tool : row),
        });
        const rendered = buildAgentStreamRenderModel({
          isTurnActive: false,
          activeTurnStartedAt: null,
          tail: result.tail.rows,
          head: result.head.rows,
          platform,
          isMobileBreakpoint,
        });
        const layout = layoutStream({
          strategy,
          isTurnActive: false,
          history: rendered.history,
          liveHead: rendered.segments.liveHead,
          timingByItemId: rendered.turnTiming.byItemId,
        });
        const inline = [...layout.history, ...layout.liveHead].flatMap((row) =>
          row.completedFooter ? [row.completedFooter] : [],
        );
        const auxiliary = layout.auxiliaryTurnFooter;
        const footers = auxiliary ? [...inline, auxiliary] : inline;
        expect(footers).toMatchObject([
          {
            itemId: expanded ? plugin.id : `turn-summary:${tool.id}`,
            turnMetrics: tool.turnMetrics,
            timing: { completedAt: tool.timestamp, durationMs: 5_000 },
          },
        ]);
        expect(inline).toHaveLength(position === "historical" ? 1 : 0);
      }
    },
  );

  it.each<[string, Partial<AgentToolCallData>]>([
    ["running", { status: "running" }],
    ["failed", { status: "failed" }],
    ["canceled", { status: "canceled" }],
    ["structured error", { error: { message: "failed" } }],
    ["command failure", { detail: { type: "shell", command: "pwd", exitCode: 1 } }],
    ["command exit unknown", { detail: { type: "shell", command: "pwd", exitCode: null } }],
    ["fetch failure", { detail: { type: "fetch", url: "https://example.test", code: 403 } }],
    ["opaque result", { detail: { type: "unknown", input: null, output: { ok: true } } }],
    ["external result", { name: "tool.remote.shell" }],
    ["waiting for input", { name: "request_user_input", status: "running" }],
    ["approval", { name: "plan_approval" }],
    ["main control tool", { name: "mcp__paseo__send_agent_prompt" }],
    ["structured risk", { metadata: { risk: true } }],
    ["unverified result", { metadata: { verified: false } }],
    ["tool result error", { metadata: { isError: true } }],
  ])("keeps %s visible", (_, overrides) => {
    expect(isSuccessfulTool(call("call", overrides))).toBe(false);
  });

  it("folds the same call only when it succeeds and separates it from exceptional calls", () => {
    const project = createResultVisibility();
    const display = "hideSuccessful" as const;
    const before = call("before");
    const running = call("same", { status: "running" });
    const success = call("same");
    const failure = call("failure", { status: "failed" });
    const another = call("another");
    const unresolved = call("question", { status: "running", name: "request_user_input" });
    const render = (latest: StreamItem, expandedHostIds = options.expandedHostIds) =>
      project({
        ...options,
        display,
        tail: [before, latest, failure, another, unresolved],
        expandedHostIds,
      }).tail;

    expect(ids(render(running).rows)).toEqual([
      "turn-summary:before",
      "same",
      "failure",
      "turn-summary:another",
      "question",
    ]);
    const finished = render(success);
    expect(ids(finished.rows)).toEqual([
      "turn-summary:before",
      "failure",
      "turn-summary:another",
      "question",
    ]);
    expect(finished.summaryRowsByHostId.get("before")?.tools.commandCount).toBe(2);
    expect(finished.hostIdByHiddenRowId.get(running.id)).toBe("turn-summary:before");
    expect(finished.hostIdByHiddenRowId.has(failure.id)).toBe(false);
    expect(ids(render(success, new Set(["before"])).rows)).toEqual([
      "turn-summary:before",
      "before",
      "same",
      "failure",
      "turn-summary:another",
      "question",
    ]);
  });
});

describe("Zen turn visibility", () => {
  function user(id: string, turnId?: string): StreamItem {
    return { kind: "user_message", id, turnId, text: id, timestamp };
  }

  function reply(id: string, turnId?: string): StreamItem {
    return { kind: "assistant_message", id, turnId, text: id, timestamp };
  }

  it("restores only a confirmed boundary in the same server, agent and epoch", async () => {
    let saved: string | null = null;
    const storage = {
      async getItem() {
        return saved;
      },
      async setItem(_key: string, value: string) {
        saved = value;
      },
    };
    const scope = JSON.stringify(["host", "agent", "epoch"]);
    const store = createZenBoundaryStorage(storage);
    const observer = createScopedZenTurnObserver((boundary) => {
      void store.remember(scope, boundary);
    });
    const old = reply("old");
    const startedAt = new Date(timestamp.getTime() + 1_000);
    const draft = { ...reply("draft"), timestamp: startedAt };
    const final = { ...reply("final"), timestamp: startedAt };
    const sourceTail = [old];
    const sourceHead = [draft, final];
    observer.observe({
      sourceTail,
      sourceHead,
      isTurnActive: true,
      activeTurnStartedAt: startedAt,
    });
    expect(await store.read(scope)).toEqual([]);
    observer.observe({ sourceTail, sourceHead, isTurnActive: false });
    await store.read(scope);

    const remount = createZenBoundaryStorage(storage);
    const input = { ...options, display: "zen" as const, tail: [old, draft, final] };
    const restored = createScopedZenTurnObserver();
    expect(restored.restore(await remount.read(scope))).toBe(true);
    const project = createResultVisibility(restored.read);
    expect(project(input).tail.rows).toEqual([old, final]);
    const unrelatedDraft = { ...draft, id: "unrelated-draft" };
    expect(project({ ...input, tail: [old, unrelatedDraft, final] }).tail.rows).toEqual([final]);

    for (const other of [
      ["other-host", "agent", "epoch"],
      ["host", "other-agent", "epoch"],
      ["host", "agent", "other-epoch"],
    ]) {
      expect(await remount.read(JSON.stringify(other))).toEqual([]);
    }
  });

  it("decides the final answer once for a turn split between retained and live rows", () => {
    const project = createResultVisibility();
    const display = "zen" as const;
    const tail = [user("question", "turn"), reply("process", "turn")];
    const head = [reply("answer", "turn")];
    const running = project({
      ...options,
      display,
      tail,
      head,
      isTurnActive: true,
      activeTurnId: "turn",
    });
    expect(ids(running.tail.rows)).toEqual(["question"]);
    expect(running.head.rows).toEqual([]);
    expect(running.head.hostIdByHiddenRowId.get("answer")).toBe("question");
    const nextChunk = project({
      ...options,
      display,
      tail,
      head: [...head],
      isTurnActive: true,
      activeTurnId: "turn",
    });
    expect(nextChunk.tail).toBe(running.tail);
    const finished = project({ ...options, display, tail, head });
    expect(ids(finished.tail.rows)).toEqual(["question"]);
    expect(ids(finished.head.rows)).toEqual(["answer"]);
  });

  it("uses user boundaries for legacy turns and keeps the result of a tool-only turn", () => {
    const project = createResultVisibility();
    const tail = [
      user("first"),
      reply("process one"),
      reply("answer one"),
      user("second"),
      call("read"),
      call("result"),
      user("third"),
      reply("process three"),
    ];
    const result = project({
      ...options,
      display: "zen",
      tail,
      head: [reply("answer three")],
      isTurnActive: false,
    });
    expect(ids(result.tail.rows)).toEqual(["first", "answer one", "second", "result", "third"]);
    expect(ids(result.head.rows)).toEqual(["answer three"]);
  });

  it("preserves the last completed answer before a separately identified run starts", () => {
    const project = createResultVisibility();
    const tail = [user("question", "finished"), reply("answer", "finished")];
    const result = project({
      ...options,
      display: "zen",
      tail,
      isTurnActive: true,
      activeTurnId: "new",
    });
    expect(result.tail.rows).toEqual(tail);
  });

  it("keeps a legacy answer until the new run writes a row with evidence of its start", () => {
    const project = createResultVisibility();
    const first = reply("old");
    const tail = [user("old-prompt"), first];
    const next = { ...reply("active"), timestamp: new Date(timestamp.getTime() + 1_500) };
    const input = { ...options, display: "zen" as const, tail, isTurnActive: true };
    expect(ids(project(input).tail.rows)).toEqual(["old-prompt", "old"]);
    const activeTurnStartedAt = new Date(timestamp.getTime() + 1_000);
    expect(ids(project({ ...input, activeTurnStartedAt }).tail.rows)).toEqual([
      "old-prompt",
      "old",
    ]);
    const started = project({ ...input, activeTurnStartedAt, head: [next] });
    expect(ids(started.tail.rows)).toEqual(["old-prompt", "old"]);
    expect(started.head.rows).toEqual([]);
    const nextPrompt = { ...user("new-prompt"), timestamp: activeTurnStartedAt };
    const finished = project({
      ...input,
      activeTurnStartedAt,
      head: [nextPrompt, next],
      isTurnActive: false,
    });
    expect(ids(finished.tail.rows)).toEqual(["old-prompt", "old"]);
    expect(finished.head.rows).toEqual([nextPrompt, next]);
  });

  it("keeps an observed legacy boundary after completion and after the live rows move to history", () => {
    const project = createResultVisibility();
    const old = reply("old");
    const startedAt = new Date(timestamp.getTime() + 1_000);
    const draft = {
      ...reply("draft"),
      timestamp: new Date(timestamp.getTime() + 2_000),
    };
    const final = { ...draft, id: "final", text: "Final background answer" };
    const input = { ...options, display: "zen" as const, tail: [old] };
    const active = { isTurnActive: true, activeTurnStartedAt: startedAt };
    expect(project({ ...input, ...active, head: [draft] }).tail.rows).toEqual([old]);

    const head = [draft, final];
    const running = project({ ...input, ...active, head });
    expect(running.tail.rows).toEqual([old]);
    expect(running.head.rows).toEqual([]);
    const done = project({ ...input, head });
    expect(done.tail.rows).toEqual([old]);
    expect(done.head.rows).toEqual([final]);
    expect(done.head.hostIdByHiddenRowId.get(draft.id)).toBe(old.id);

    const moved = { ...input, tail: [old, ...head] };
    project({ ...moved, display: "hideSuccessful" });
    expect(project(moved).tail.rows).toEqual([old, final]);
    expect(createResultVisibility()(moved).tail.rows).toEqual([final]);
  });

  it("keeps the previous answer when an observed legacy turn starts with a notification", () => {
    const startedAt = new Date(timestamp.getTime() + 1_000);
    const old = { ...reply("old"), timelineCursor: { epoch: "current", seq: 1 } };
    const notice: StreamItem = {
      kind: "notification",
      sourceType: "notification",
      id: "notice",
      timestamp: startedAt,
      level: "info",
      message: "Background work started",
      timelineCursor: { epoch: "current", seq: 2 },
    };
    const final = {
      ...reply("final"),
      timestamp: new Date(startedAt.getTime() + 1_000),
      timelineCursor: { epoch: "current", seq: 3 },
    };
    const input = { ...options, display: "zen" as const, tail: [old, notice], head: [final] };
    const observer = createScopedZenTurnObserver();
    const project = createResultVisibility(observer.read);
    observer.observe({
      isTurnActive: true,
      activeTurnStartedAt: startedAt,
      sourceTail: [old],
      sourceHead: [],
    });
    observer.observe({ isTurnActive: false, sourceTail: input.tail, sourceHead: input.head });
    expect(project(input).tail.rows).toEqual([old, notice]);
    expect(project(input).head.rows).toEqual([final]);

    expect(createResultVisibility()(input).tail.rows).toEqual([notice]);

    const otherEpochReply = { ...final, timelineCursor: { epoch: "other", seq: 3 } };
    const otherEpoch = { ...input, head: [otherEpochReply] };
    const otherObserver = createScopedZenTurnObserver();
    otherObserver.observe({
      isTurnActive: true,
      activeTurnStartedAt: startedAt,
      sourceTail: [old],
      sourceHead: [],
    });
    otherObserver.observe({
      isTurnActive: false,
      sourceTail: otherEpoch.tail,
      sourceHead: otherEpoch.head,
    });
    expect(createResultVisibility(otherObserver.read)(otherEpoch).tail.rows).toEqual([notice]);

    const draft = { ...reply("draft"), timestamp: final.timestamp };
    for (const [last, keepsOld] of [
      [otherEpochReply, false],
      [{ ...final, timelineCursor: { epoch: "current", seq: 2 } }, false],
      [final, true],
    ] as const) {
      const mixedCursorObserver = createScopedZenTurnObserver();
      mixedCursorObserver.observe({
        isTurnActive: true,
        activeTurnStartedAt: startedAt,
        sourceTail: [old],
        sourceHead: [],
      });
      const head = [draft, last];
      mixedCursorObserver.observe({
        isTurnActive: false,
        sourceTail: input.tail,
        sourceHead: head,
      });
      expect(
        createResultVisibility(mixedCursorObserver.read)({ ...input, head }).tail.rows,
      ).toEqual(keepsOld ? [old, notice] : [notice]);
    }
  });

  it.each([
    ["with a cursor", { epoch: "epoch", seq: 2 }],
    ["without a cursor", undefined],
  ] as const)("restores a reindexed notification from history %s", async (_, noticeCursor) => {
    let saved: string | null = null;
    const storage = {
      async getItem() {
        return saved;
      },
      async setItem(_key: string, value: string) {
        saved = value;
      },
    };
    const scope = JSON.stringify(["host", "agent", "epoch"]);
    const store = createZenBoundaryStorage(storage);
    const observer = createScopedZenTurnObserver((boundary) => {
      void store.remember(scope, boundary);
    });
    const startedAt = new Date(timestamp.getTime() + 1_000);
    const oldEvent = {
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", text: "Old answer", messageId: "old" },
    } as const;
    const noticeEvent = {
      type: "timeline",
      provider: "codex",
      item: { type: "notification", level: "info", message: "Aa" },
    } as const;
    const finalEvent = {
      ...oldEvent,
      item: { ...oldEvent.item, text: "Background answer", messageId: "final" },
    };
    const completedAt = new Date(startedAt.getTime() + 1_000);
    const retained = [reply("older"), reply("old")];
    observer.observe({
      isTurnActive: true,
      activeTurnStartedAt: startedAt,
      sourceTail: retained,
      sourceHead: [],
    });
    const live = applyStreamEvent({
      tail: retained,
      head: [],
      event: noticeEvent,
      timestamp: startedAt,
    });
    const liveNotice = live.tail.at(-1)!;
    observer.observe({
      isTurnActive: false,
      sourceTail: live.tail,
      sourceHead: [{ ...reply("final"), timestamp: completedAt }],
    });
    expect(await store.read(scope)).toHaveLength(1);

    const loadHistory = (message: string = noticeEvent.item.message) =>
      hydrateStreamState(
        [
          { event: oldEvent, timestamp, timelineCursor: { epoch: "epoch", seq: 1 } },
          {
            event: { ...noticeEvent, item: { ...noticeEvent.item, message } },
            timestamp: startedAt,
            timelineCursor: noticeCursor,
          },
          { event: finalEvent, timestamp: completedAt, timelineCursor: { epoch: "epoch", seq: 3 } },
        ],
        { source: "canonical" },
      );
    const history = loadHistory();
    expect(history[1]!.id).not.toBe(liveNotice.id);
    const restored = createScopedZenTurnObserver();
    expect(restored.restore(await createZenBoundaryStorage(storage).read(scope))).toBe(true);
    const project = createResultVisibility(restored.read);
    const input = { ...options, display: "zen" as const, tail: history };
    expect(project(input).tail.rows).toEqual(history);

    const collision = loadHistory("BB");
    // The reducer's row IDs collide for these messages at the same timestamp and position.
    expect(collision[1]!.id).toBe(history[1]!.id);
    expect(project({ ...input, tail: collision }).tail.rows).toEqual(collision.slice(1));

    if (noticeCursor) {
      await store.remember(scope, [startedAt.getTime(), "seq:2"]);
      const restoredSeq = createScopedZenTurnObserver();
      expect(restoredSeq.restore(await createZenBoundaryStorage(storage).read(scope))).toBe(true);
      expect(createResultVisibility(restoredSeq.read)(input).tail.rows).toEqual(history);
    }
  });

  it.each([
    ["switch epochs", { epoch: "A", seq: 3 }, { epoch: "B", seq: 4 }, true],
    ["go backwards", { epoch: "A", seq: 4 }, { epoch: "A", seq: 3 }, false],
  ] as const)(
    "does not confirm a legacy boundary when work cursors %s",
    (_, first, last, hasNotice) => {
      const startedAt = new Date(timestamp.getTime() + 1_000);
      const old = { ...reply("old"), timelineCursor: { epoch: "A", seq: 1 } };
      const work = (id: string, offset: number) => ({
        ...reply(id),
        timestamp: new Date(startedAt.getTime() + offset),
      });
      const notice: StreamItem = {
        kind: "notification",
        sourceType: "notification",
        id: "notice",
        timestamp: startedAt,
        level: "info",
        message: "Background work started",
      };
      const sourceTail = hasNotice ? [old, notice] : [old];
      const sourceHead = [
        { ...work("first", 1), timelineCursor: first },
        work("unsequenced", 2),
        { ...work("last", 3), timelineCursor: last },
      ];
      const observer = createScopedZenTurnObserver();
      observer.observe({
        isTurnActive: true,
        activeTurnStartedAt: startedAt,
        sourceTail: [old],
        sourceHead: [],
      });
      observer.observe({ isTurnActive: false, sourceTail, sourceHead });

      expect(observer.read()).toEqual([]);
      const result = createResultVisibility(observer.read)({
        ...options,
        display: "zen",
        tail: sourceTail,
        head: sourceHead,
      });
      expect(result.tail.rows).toEqual(hasNotice ? [notice] : []);
      expect(result.head.rows).toEqual([sourceHead[2]]);
    },
  );

  it("can observe a legacy reply at completion outside Zen when the start time was known", () => {
    const old = reply("old");
    const startedAt = new Date(timestamp.getTime() + 1_000);
    const final = { ...reply("final"), timestamp: startedAt };
    const input = { ...options, display: "zen" as const, tail: [old], head: [final] };
    for (const start of [startedAt, null, new Date(Number.NaN)]) {
      const project = createResultVisibility();
      project.observeTurn({
        isTurnActive: true,
        activeTurnStartedAt: start,
        sourceTail: input.tail,
        sourceHead: [],
      });
      project.observeTurn({
        isTurnActive: false,
        sourceTail: input.tail,
        sourceHead: input.head,
      });
      expect(project(input).tail.rows).toEqual(start === startedAt ? [old] : []);
      expect(project(input).head.rows).toEqual([final]);
    }
  });
});

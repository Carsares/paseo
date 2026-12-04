import { expect, it } from "vitest";
import { hydrateStreamState, type StreamItem } from "@/types/stream";
import { createAgentInteractionProjection } from "../agent-interactions";
import { ChatFindModel, type ChatFindOperations } from "./model";

function response(locations: Array<{ seq: number; role: "user" | "assistant"; count?: number }>) {
  return {
    agentId: "agent",
    requestId: "request",
    epoch: "epoch",
    locations,
    nextCursor: null,
    error: null,
  };
}
function message(seq: number, text = "target"): StreamItem {
  return {
    id: `row-${seq}`,
    kind: "assistant_message",
    text,
    timestamp: new Date(0),
    timelineCursor: { epoch: "epoch", seq },
  };
}

it("finds all loaded source bodies by their exact cursor, even when an older host omits them", async () => {
  const reports = hydrateStreamState(
    ["one", "two"].map((name, index) => ({
      event: {
        type: "timeline" as const,
        provider: "codex" as const,
        item: {
          type: "tool_call" as const,
          callId: name,
          name: "agent_message",
          status: "completed" as const,
          error: null,
          detail: { type: "unknown" as const, input: null, output: null },
          agentMessage: {
            event: "message" as const,
            sender: { id: name },
            reportStatus: "completed" as const,
            text: `Report ${name}. Deep [needle](https://example.com).`,
          },
        },
      },
      timestamp: new Date(0),
      timelineCursor: { epoch: "epoch", seq: index + 7 },
    })),
    { source: "canonical" },
  );
  const revealed: string[] = [];
  const model = new ChatFindModel({
    async search() {
      // Mixed-version result: the first report is already indexed, the second is missing.
      return { ...response([{ seq: 7, role: "user" }]), agentInteractionsHidden: true };
    },
    async load() {
      throw new Error("These reports are already loaded");
    },
    async reveal(id) {
      revealed.push(id);
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", reports, true);
    model.open();
    model.setQuery("needle");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot().count).toBe(2);
    model.next();
    await expect.poll(() => revealed).toEqual(reports.map((row) => row.id));
  } finally {
    model.close();
  }
});

it("loads an older location and searches a response merged across suppressed tasks once", async () => {
  const source = [
    { type: "assistant_message" as const, text: "first **target** " },
    {
      type: "tool_call" as const,
      callId: "task",
      name: "TaskCreate",
      status: "completed" as const,
      detail: { type: "unknown" as const, input: {}, output: null },
      error: null,
    },
    { type: "assistant_message" as const, text: "second target" },
  ];
  const history = hydrateStreamState(
    source.map((item, index) => ({
      event: { type: "timeline" as const, provider: "claude" as const, item },
      timestamp: new Date(0),
      timelineCursor: { epoch: "epoch", seq: index + 1 },
    })),
    { source: "canonical" },
  );
  expect(history).toHaveLength(1);
  const loaded: number[] = [];
  const revealed: number[] = [];
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 1, role: "assistant" },
        { seq: 3, role: "assistant" },
      ]);
    },
    async load(_epoch, seq) {
      loaded.push(seq);
      model.updateHistory("epoch", history);
    },
    async reveal(_id, _query, occurrence) {
      revealed.push(occurrence);
      return { count: 2, occurrence: occurrence < 0 ? 1 : occurrence };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", []);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    model.next();
    await expect.poll(() => model.getSnapshot().occurrence).toBe(1);
    model.next();
    await expect.poll(() => revealed).toEqual([0, 1, 0]);
    model.previous();
    await expect.poll(() => model.getSnapshot().occurrence).toBe(1);
    expect(loaded).toEqual([1]);
  } finally {
    model.close();
  }
});

function mergedReply(fragments: string[], firstSeq = 1): StreamItem[] {
  const tail = fragments.flatMap((text, index): StreamItem[] => {
    const seq = firstSeq + index * 2;
    const reply = { ...message(seq, text), messageId: "reply", turnId: "turn" };
    return index === 0
      ? [reply]
      : [
          {
            id: `interaction-${seq - 1}`,
            kind: "user_message",
            text: "Hidden interaction",
            timestamp: new Date(0),
            timelineCursor: { epoch: "epoch", seq: seq - 1 },
            sender: { id: "child" },
          },
          reply,
        ];
  });
  return createAgentInteractionProjection()({ tail, head: [] }).tail;
}

it("uses all loaded fragment cursors and visits the merged row once", async () => {
  const history = mergedReply(["first target ", "second ", "target"]);
  const loaded: number[] = [];
  const revealed: string[] = [];
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 1, role: "assistant" },
        { seq: 5, role: "assistant" },
      ]);
    },
    async load(_epoch, seq) {
      loaded.push(seq);
    },
    async reveal(id, _query, occurrence) {
      revealed.push(id);
      return { count: 2, occurrence: occurrence < 0 ? 1 : occurrence };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", history);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(loaded).toEqual([]);
    expect(revealed).toEqual(["row-1"]);
    expect(model.getSnapshot()).toMatchObject({ selectedItemId: "row-1", count: 2 });
    model.next();
    await expect.poll(() => model.getSnapshot().occurrence).toBe(1);
    model.next();
    await expect.poll(() => model.getSnapshot().occurrence).toBe(0);
    expect(loaded).toEqual([]);
    expect(revealed).toEqual(["row-1", "row-1", "row-1"]);
  } finally {
    model.close();
  }
});

it("loads an unseen merged match using the final fragment sequence from the host", async () => {
  const loaded: number[] = [];
  const revealed: string[] = [];
  const model = new ChatFindModel({
    async search() {
      return {
        ...response([{ seq: 3, role: "assistant", count: 1 }]),
        agentInteractionsHidden: true as const,
      };
    },
    async load(epoch, seq) {
      loaded.push(seq);
      model.updateHistory(epoch, [...mergedReply(["A TAR", "GET."]), message(100)]);
    },
    async reveal(id, query) {
      revealed.push(id);
      expect(query).toBe("target");
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [message(100)]);
    model.open();
    model.setQuery("target");
    await expect
      .poll(() => model.getSnapshot())
      .toMatchObject({
        phase: "ready",
        selectedItemId: "row-1",
        count: 1,
      });
    expect(loaded).toEqual([3]);
    expect(revealed).toEqual(["row-1"]);
  } finally {
    model.close();
  }
});

it("inserts a case-insensitive cross-fragment match in timeline order", async () => {
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 1, role: "assistant" },
        { seq: 8, role: "assistant" },
      ]);
    },
    async load() {
      throw new Error("All results are loaded");
    },
    async reveal(_id, _query, occurrence) {
      return { count: 1, occurrence: Math.max(0, occurrence) };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [
      message(1),
      ...mergedReply(["A TAR", "GET."], 2),
      ...mergedReply(["Unrelated ", "text."], 5),
      message(8),
    ]);
    model.open();
    model.setQuery("TaRgEt");
    await expect
      .poll(() => model.getSnapshot())
      .toMatchObject({
        phase: "ready",
        selectedItemId: "row-1",
        count: 3,
        occurrence: 0,
      });
    model.next();
    await expect
      .poll(() => model.getSnapshot())
      .toMatchObject({
        phase: "ready",
        selectedItemId: "row-2",
        occurrence: 1,
      });
    model.next();
    await expect
      .poll(() => model.getSnapshot())
      .toMatchObject({
        phase: "ready",
        selectedItemId: "row-8",
        occurrence: 2,
      });
  } finally {
    model.close();
  }
});

it.each([
  ["alpha **be", "ta** and alpha\t**beta**"],
  ["alpha [`be", "ta`](https://example.com) and alpha\n_beta_"],
])("finds visible phrases across loaded fragments (%j, %j)", async (first, second) => {
  const model = new ChatFindModel({
    async search() {
      return response([{ seq: 1, role: "assistant" }]);
    },
    async load() {
      throw new Error("All results are loaded");
    },
    async reveal(id) {
      return { count: id === "row-2" ? 2 : 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    const query = "ALPHA \t BETA";
    model.updateHistory("epoch", [message(1, "alpha beta"), ...mergedReply([first, second], 2)]);
    model.open();
    model.setQuery(query);
    await expect
      .poll(() => model.getSnapshot())
      .toMatchObject({
        phase: "ready",
        selectedItemId: "row-1",
        count: 3,
      });
    model.next();
    await expect
      .poll(() => model.getSnapshot())
      .toMatchObject({
        phase: "ready",
        selectedItemId: "row-2",
        occurrence: 1,
        count: 3,
      });
  } finally {
    model.close();
  }
});

it("skips a source-only candidate and highlights a displayed match", async () => {
  const revealed: string[] = [];
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 1, role: "assistant" },
        { seq: 2, role: "assistant" },
      ]);
    },
    async load() {
      throw new Error("Already loaded");
    },
    async reveal(id) {
      revealed.push(id);
      return { count: id === "row-1" ? 0 : 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [message(1), message(2)]);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().selectedItemId).toBe("row-2");
    expect(revealed).toEqual(["row-1", "row-2"]);
    expect(model.getSnapshot().phase).toBe("ready");
  } finally {
    model.close();
  }
});

it("ignores replies after closing and does not navigate", async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  const calls: string[] = [];
  const model = new ChatFindModel({
    search() {
      calls.push("search");
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    async load() {
      calls.push("load");
    },
    async reveal() {
      calls.push("reveal");
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  model.updateHistory("epoch", [message(1)]);
  model.open();
  model.setQuery("target");
  await expect.poll(() => calls).toEqual(["search"]);
  model.close();
  finish(response([{ seq: 1, role: "assistant" }]));
  await Promise.resolve();
  expect(calls).toEqual(["search"]);
  expect(model.getSnapshot()).toMatchObject({ open: false, phase: "idle" });
});

it("retains a failed search for retry and distinguishes failure from zero matches", async () => {
  let disconnected = true;
  const operations: ChatFindOperations = {
    async search() {
      if (disconnected) throw new Error("Host disconnected");
      return response([]);
    },
    async load() {},
    async reveal() {
      return { count: 0, occurrence: 0 };
    },
    clear() {},
  };
  const model = new ChatFindModel(operations);
  try {
    model.updateHistory("epoch", []);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("error");
    expect(model.getSnapshot().failure).toBe("connection");
    disconnected = false;
    model.retry();
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot()).toMatchObject({ count: 0, failure: null });
  } finally {
    model.close();
  }
});

// `load` is a host RPC like `search`, so its failure is a connection failure and the
// widget must say so rather than blaming the reveal.
it("reports a failed timeline load as a connection failure", async () => {
  const model = new ChatFindModel({
    async search() {
      return response([{ seq: 1, role: "assistant" }]);
    },
    async load() {
      throw new Error("Host disconnected");
    },
    async reveal() {
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", []);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("error");
    expect(model.getSnapshot().failure).toBe("connection");
  } finally {
    model.close();
  }
});

it("reports a search result that outlived its epoch as a changed history", async () => {
  const model = new ChatFindModel({
    async search() {
      return response([{ seq: 1, role: "assistant" }]);
    },
    async load() {},
    async reveal() {
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [message(1)]);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    model.updateHistory("epoch-2", [message(1)]);
    expect(model.getSnapshot()).toMatchObject({ phase: "error", failure: "historyChanged" });
  } finally {
    model.close();
  }
});

it("can load a search location before the initial chat history has arrived", async () => {
  const model = new ChatFindModel({
    async search() {
      return response([{ seq: 1, role: "assistant" }]);
    },
    async load() {
      model.updateHistory("epoch", [message(1)]);
    },
    async reveal() {
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory(null, []);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot()).toMatchObject({ selectedItemId: "row-1", count: 1, failure: null });
  } finally {
    model.close();
  }
});

// The scope of the search is the whole chat, so the position spans every located
// message: the host's estimate until a message is on screen, the rendered count after.
it("reports the position across the whole chat and corrects it with rendered counts", async () => {
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 1, role: "assistant", count: 2 },
        { seq: 2, role: "assistant", count: 3 },
      ]);
    },
    async load() {},
    async reveal(id, _query, occurrence) {
      const count = id === "row-1" ? 2 : 1;
      return { count, occurrence: occurrence < 0 ? count - 1 : occurrence };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [message(1), message(2)]);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot()).toMatchObject({ selectedItemId: "row-1", occurrence: 0, count: 5 });
    model.next();
    await expect.poll(() => model.getSnapshot().occurrence).toBe(1);
    expect(model.getSnapshot().count).toBe(5);
    model.next();
    await expect.poll(() => model.getSnapshot().selectedItemId).toBe("row-2");
    expect(model.getSnapshot()).toMatchObject({ occurrence: 2, count: 3 });
    model.previous();
    await expect.poll(() => model.getSnapshot().selectedItemId).toBe("row-1");
    expect(model.getSnapshot()).toMatchObject({ occurrence: 1, count: 3 });
  } finally {
    model.close();
  }
});

// COMPAT(timelineSearchCount): a host that reports no counts is worth one match per
// located message until a reveal replaces the estimate with the rendered count.
it("counts one match per message from a host that reports no counts", async () => {
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 1, role: "assistant" },
        { seq: 2, role: "assistant" },
      ]);
    },
    async load() {},
    async reveal(id, _query, occurrence) {
      const count = id === "row-1" ? 2 : 1;
      return { count, occurrence: occurrence < 0 ? count - 1 : occurrence };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [message(1), message(2)]);
    model.open();
    model.setQuery("target");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot()).toMatchObject({ selectedItemId: "row-1", occurrence: 0, count: 3 });
    model.next();
    await expect.poll(() => model.getSnapshot().occurrence).toBe(1);
    model.next();
    await expect.poll(() => model.getSnapshot().selectedItemId).toBe("row-2");
    expect(model.getSnapshot()).toMatchObject({ occurrence: 2, count: 3 });
  } finally {
    model.close();
  }
});

it("skips hidden subagent report sequences so search never resurrects them", async () => {
  const revealed: string[] = [];
  const model = new ChatFindModel({
    async search() {
      return response([
        { seq: 2, role: "user", count: 1 },
        { seq: 3, role: "assistant", count: 1 },
      ]);
    },
    async load() {
      model.updateHistory("epoch", [message(3)], true, new Set([2]));
    },
    async reveal(id) {
      revealed.push(id);
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [message(3)], true, new Set([2]));
    model.open();
    model.setQuery("secret");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot()).toMatchObject({
      selectedItemId: "row-3",
      count: 1,
      occurrence: 0,
      failure: null,
    });
    expect(revealed).toEqual(["row-3"]);
  } finally {
    model.close();
  }
});

it("reports zero matches cleanly when an unloaded search hit turns out to be a hidden report", async () => {
  const revealed: string[] = [];
  const model = new ChatFindModel({
    async search() {
      return response([{ seq: 2, role: "user", count: 1 }]);
    },
    async load() {
      model.updateHistory("epoch", [message(3)], true, new Set([2]));
    },
    async reveal(id) {
      revealed.push(id);
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  try {
    model.updateHistory("epoch", [], true);
    model.open();
    model.setQuery("secret");
    await expect.poll(() => model.getSnapshot().phase).toBe("ready");
    expect(model.getSnapshot()).toMatchObject({
      selectedItemId: null,
      count: 0,
      occurrence: 0,
      failure: null,
    });
    expect(revealed).toEqual([]);
  } finally {
    model.close();
  }
});

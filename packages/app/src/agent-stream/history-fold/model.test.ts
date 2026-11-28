import { describe, expect, it } from "vitest";
import type { StreamItem, ToolCallItem, UserMessageItem } from "@/types/stream";
import { createStreamPresentation } from "../presentation";
import {
  indexFoldOwnership,
  keepsMainTimelineDetailVisible,
  projectMainHistoryFold,
} from "./model";

const epoch = "main-epoch";
const timestamp = new Date("2026-11-28T00:00:00Z");

function prompt(seq: number, extra: Partial<UserMessageItem> = {}): UserMessageItem {
  return {
    id: `message-${seq}`,
    kind: "user_message",
    text: `Original message ${seq}`,
    timestamp,
    turnId: `turn-${seq}`,
    timelineCursor: { epoch, seq },
    ...extra,
  };
}

function tool(seq: number, turnId: string, status: "completed" | "failed"): ToolCallItem {
  return {
    id: `tool-${seq}`,
    kind: "tool_call",
    timestamp,
    turnId,
    timelineCursor: { epoch, seq },
    payload: {
      source: "agent",
      data: {
        callId: `call-${seq}`,
        name: "Read",
        provider: "codex",
        status,
        error: status === "failed" ? "read failed" : null,
        detail: { type: "read", filePath: "/file.txt" },
      },
    },
  };
}

function recent(seq: number) {
  return Array.from({ length: 6 }, (_, index) => prompt(seq + index));
}

function project(
  source: StreamItem[],
  overrides: Partial<
    Pick<
      Parameters<typeof projectMainHistoryFold>[0],
      "range" | "pending" | "activeTurnId" | "epoch"
    >
  > = {},
  display: "full" | "collapseTurns" = "full",
) {
  const present = createStreamPresentation();
  const presentation = present({
    tail: source,
    head: [],
    display,
    transform: undefined,
    expandedTurnHostIds: new Set(),
    isTurnActive: false,
    keepTurnDetailVisible: keepsMainTimelineDetailVisible,
  });
  return projectMainHistoryFold({
    history: presentation.tail,
    turns: presentation.turns,
    ownership: indexFoldOwnership(source),
    epoch,
    pending: false,
    activeTurnId: null,
    range: undefined,
    ...overrides,
  });
}

describe("Main timeline history fold", () => {
  it("restores older no-topic history repeatedly while leaving newly fetched rows visible", () => {
    const tail = [prompt(3), tool(4, "turn-3", "completed"), ...recent(5)];
    const expanded = project(tail);
    const range = expanded.control!.range;
    const collapsed = project([prompt(1), prompt(2), ...tail], { range });
    expect(collapsed.control).toMatchObject({ count: 2, collapsed: true, rowId: "message-5" });
    expect(collapsed.rows.map(({ id }) => id)).toEqual([
      "message-1",
      "message-2",
      ...recent(5).map(({ id }) => id),
    ]);
    expect(collapsed.hiddenRows?.get("message-3")).toBe("message-5");
    expect(collapsed.hiddenMessages?.has("tool-4")).toBe(true);
    expect(project(tail).rows).toEqual(expanded.rows);
    expect(project(tail, { range }).control?.count).toBe(2);
    expect(project(tail, { range, epoch: "another-epoch" }).rows).toEqual(expanded.rows);
  });

  it("keeps failure, opaque ownership, and pending user action visible", () => {
    const unstructuredReply: StreamItem = {
      kind: "assistant_message",
      id: "reply-4",
      timelineCursor: { epoch, seq: 4 },
      turnId: "turn-3",
      text: "I need your answer before proceeding",
      timestamp,
    };
    const tail = [
      prompt(1),
      tool(2, "turn-1", "failed"),
      prompt(3, { taskId: "another-task" }),
      unstructuredReply,
      tool(5, "missing-prompt", "completed"),
      prompt(6),
      ...recent(7),
    ];
    const range = project(tail).control!.range;
    expect(project(tail, { range }).rows.map(({ id }) => id)).toEqual(
      tail.filter(({ id }) => id !== "message-6").map(({ id }) => id),
    );
    expect(project(tail, { range, pending: true }).rows).toEqual(tail);
    expect(project(tail, { range, activeTurnId: "turn-6" }).rows).toEqual(tail);
  });

  it("indexes the original of a safe built-in turn summary", () => {
    const tail = [
      prompt(1, { clientMessageId: "one", topicKey: "msg:one", rootMessageId: "one" }),
      { ...tool(2, "turn-1", "completed"), topicKey: "msg:one", rootMessageId: "one" },
      {
        kind: "assistant_message" as const,
        id: "closing-text",
        text: "Here are the results.",
        timelineCursor: { epoch, seq: 3 },
        turnId: "turn-1",
        timestamp,
      },
      ...recent(4),
    ];
    const expanded = project(tail, {}, "collapseTurns");
    expect(expanded.rows.some(({ kind }) => kind === "turn_summary")).toBe(true);
    const range = expanded.control!.range;
    const collapsed = project(tail, { range }, "collapseTurns");
    expect(collapsed.control?.count).toBe(2);
    expect(collapsed.hiddenMessages?.has("tool-2")).toBe(true);
    expect(collapsed.rows.map(({ id }) => id)).toEqual([
      "closing-text",
      ...recent(4).map(({ id }) => id),
    ]);
  });

  it("keeps a failed tool and a request for a reply out of built-in Main Control summaries", () => {
    const tail: StreamItem[] = [
      prompt(1),
      tool(2, "turn-1", "failed"),
      {
        kind: "assistant_message",
        id: "request-for-reply",
        text: "Please confirm we can proceed.",
        timelineCursor: { epoch, seq: 3 },
        turnId: "turn-1",
        timestamp,
      },
      {
        kind: "assistant_message",
        id: "closing-text",
        text: "Here are the current checks.",
        timelineCursor: { epoch, seq: 4 },
        turnId: "turn-1",
        timestamp,
      },
      ...recent(5),
    ];
    const output = project(tail, {}, "collapseTurns");
    expect(output.control).toBeNull();
    expect(output.rows.map(({ id }) => id)).toEqual(tail.map(({ id }) => id));
  });
});

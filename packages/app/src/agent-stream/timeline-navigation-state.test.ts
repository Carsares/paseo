import { describe, expect, it } from "vitest";
import { createUnreadTimelineReplies } from "./timeline-navigation-state";

const context = { epoch: "history", knownEndSeq: 100, existingTurnId: "already-running" };
const provider = "codex" as const;

describe("unread timeline replies", () => {
  it("counts only new live replies and deduplicates chunks, repeated starts and tool activity", () => {
    const replies = createUnreadTimelineReplies();
    const start = (turnId: string) =>
      replies.receive({ event: { type: "turn_started", provider, turnId } }, context);
    const text = (turnId: string, seq: number, epoch = "history") =>
      replies.receive(
        {
          epoch,
          seq,
          event: {
            type: "timeline",
            provider,
            turnId,
            item: { type: "assistant_message", text: "Reply" },
          },
        },
        context,
      );

    start("already-running");
    text("already-running", 101);
    text("unknown-turn", 102);
    start("new-turn");
    replies.receive(
      {
        epoch: "history",
        seq: 103,
        event: {
          type: "timeline",
          provider,
          turnId: "new-turn",
          item: { type: "reasoning", text: "Thinking" },
        },
      },
      context,
    );
    text("new-turn", 99);
    text("new-turn", 104, "other-history");
    expect(replies.count).toBe(0);

    text("new-turn", 104);
    text("new-turn", 105);
    start("new-turn");
    text("new-turn", 106);
    start("another-turn");
    text("another-turn", 107);
    expect(replies.count).toBe(2);

    replies.interrupt();
    start("third-turn");
    text("third-turn", 108);
    expect(replies.count).toBe(0);

    replies.reset();
    text("new-turn", 109);
    expect(replies.count).toBe(0);
    start("fourth-turn");
    text("fourth-turn", 110);
    expect(replies.count).toBe(1);
  });
});

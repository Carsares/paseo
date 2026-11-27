import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";

interface LiveTimelineEvent {
  event: AgentStreamEventPayload;
  epoch?: string;
  seq?: number;
}

/**
 * Count one reply per observed live turn. A running turn from before the reader
 * left the end can keep appending text, even while the viewed window is detached.
 */
export function createUnreadTimelineReplies() {
  const startedWhileReading = new Set<string>();
  const counted = new Set<string>();
  let lastSeq = -1;
  let hasContinuousDelivery = true;
  return {
    get count() {
      return hasContinuousDelivery ? counted.size : 0;
    },
    reset() {
      startedWhileReading.clear();
      counted.clear();
      lastSeq = -1;
      hasContinuousDelivery = true;
    },
    interrupt() {
      hasContinuousDelivery = false;
    },
    receive(
      { event, epoch, seq }: LiveTimelineEvent,
      context: { epoch: string; knownEndSeq: number; existingTurnId: string | null },
    ) {
      if (!hasContinuousDelivery || !("turnId" in event) || !event.turnId) return;
      const turnId = event.turnId;
      switch (event.type) {
        case "turn_started":
          if (turnId !== context.existingTurnId && !counted.has(turnId)) {
            startedWhileReading.add(turnId);
          }
          return;
        case "turn_completed":
        case "turn_failed":
        case "turn_canceled":
          startedWhileReading.delete(turnId);
          return;
        case "timeline":
          if (
            epoch !== context.epoch ||
            seq === undefined ||
            seq <= Math.max(lastSeq, context.knownEndSeq)
          )
            return;
          lastSeq = seq;
          if (
            event.item.type === "assistant_message" &&
            event.item.text.trim() &&
            startedWhileReading.delete(turnId)
          ) {
            counted.add(turnId);
          }
      }
    },
  };
}

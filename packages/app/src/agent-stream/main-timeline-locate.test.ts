import { describe, expect, it, vi } from "vitest";
import { processTimelineResponse, type TimelineCursor } from "@/timeline/session-stream-reducers";
import type { StreamItem } from "@/types/stream";
import {
  TIMELINE_LOCATE_WINDOW_LIMIT,
  buildSubagentReportLocatePlan,
  findLoadedAnchorItem,
  locateAndMergeTimelineAnchor,
  planTimelineLocateWindowFetch,
  type AppliedTimelineSnapshot,
  type TimelineLocateClient,
  type TimelineLocateFetch,
  type TimelinePresentationLists,
} from "./main-timeline-locate";

function makeAssistantItem(
  id: string,
  seq: number,
  epoch = "epoch-1",
  messageId?: string,
): StreamItem {
  return {
    kind: "assistant_message",
    id,
    ...(messageId ? { messageId } : {}),
    text: `Reply ${id}`,
    timestamp: new Date("2026-06-01T00:00:00.000Z"),
    timelineCursor: { epoch, seq },
  };
}

function makeUserItem(id: string, seq: number, epoch = "epoch-1", messageId?: string): StreamItem {
  return {
    kind: "user_message",
    id,
    ...(messageId ? { messageId } : {}),
    text: `Prompt ${id}`,
    timestamp: new Date("2026-06-01T00:00:00.000Z"),
    timelineCursor: { epoch, seq },
  };
}

function makeHiddenReportItem(id: string, seq: number, epoch = "epoch-1"): StreamItem {
  return {
    kind: "tool_call",
    id,
    timestamp: new Date("2026-06-01T00:00:00.000Z"),
    timelineCursor: { epoch, seq },
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        name: "agent_message",
        status: "completed",
        callId: `paseo-agent-message:${id}`,
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: {
          event: "message",
          sender: { id: "sub-1", serverId: "host-1" },
          text: "Raw subagent report",
          reportKind: "finding",
          reportStatus: "completed",
        },
      },
    },
  };
}

function emptyPresentation(items: StreamItem[] = []): TimelinePresentationLists {
  return {
    sourceTail: items,
    sourceHead: [],
    tail: items,
    head: [],
  };
}

describe("buildSubagentReportLocatePlan", () => {
  it("prefers reportCorrelationId over sourceMessageId", () => {
    const plan = buildSubagentReportLocatePlan({
      id: "report:corr-42",
      reportCorrelationId: "corr-42",
      sourceMessageId: "src-1",
      rootMessageId: "root-1",
    });
    expect(plan).toEqual({
      reportIdentity: {
        reportId: "report:corr-42",
        reportCorrelationId: "corr-42",
        rootMessageId: "root-1",
      },
      questionRootMessageId: "root-1",
    });
  });

  it("uses sourceMessageId for stream:/thread: UI rows when correlation ID is absent", () => {
    const plan = buildSubagentReportLocatePlan({
      id: "thread:entry-9",
      sourceMessageId: "src-msg-9",
      rootMessageId: "root-9",
    });
    expect(plan).toEqual({
      reportIdentity: {
        reportId: "thread:entry-9",
        messageId: "src-msg-9",
        rootMessageId: "root-9",
      },
      questionRootMessageId: "root-9",
    });
  });

  it("rejects bare stream:/thread: UI IDs without stable source identity", () => {
    expect(buildSubagentReportLocatePlan({ id: "stream:row-1" })).toEqual({
      reportIdentity: null,
      questionRootMessageId: null,
    });
    expect(
      buildSubagentReportLocatePlan({ id: "thread:entry-2", rootMessageId: "root-2" }),
    ).toEqual({
      reportIdentity: null,
      questionRootMessageId: "root-2",
    });
  });
});

describe("findLoadedAnchorItem", () => {
  it("matches assistant_reply and user_question by (epoch, seq) even with no messageId", () => {
    const reply = makeAssistantItem("synthetic-assistant-1", 12, "epoch-1");
    const prompt = makeUserItem("synthetic-user-1", 10, "epoch-1");
    const hiddenReport = makeHiddenReportItem("hidden-rep", 11, "epoch-1");
    const presentation = emptyPresentation([prompt, hiddenReport, reply]);

    expect(
      findLoadedAnchorItem(presentation, {
        epoch: "epoch-1",
        anchor: { kind: "assistant_reply", seq: 12 },
      }),
    ).toBe(reply);
    expect(
      findLoadedAnchorItem(presentation, {
        epoch: "epoch-1",
        anchor: { kind: "user_question", seq: 10 },
      }),
    ).toBe(prompt);
    expect(
      findLoadedAnchorItem(presentation, {
        epoch: "epoch-1",
        anchor: { kind: "assistant_reply", seq: 11 },
      }),
    ).toBeUndefined();
  });
});

describe("locateAndMergeTimelineAnchor", () => {
  it("returns update_host on older hosts lacking agentTimelineLocate without calling RPC", async () => {
    const locateAgentTimeline = vi.fn();
    const fetchAgentTimeline = vi.fn();
    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:c1", reportCorrelationId: "c1" }),
      supportsLocate: false,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation(),
      isCurrentRequest: () => true,
    });

    expect(result).toEqual({ status: "update_host" });
    expect(locateAgentTimeline).not.toHaveBeenCalled();
    expect(fetchAgentTimeline).not.toHaveBeenCalled();
  });

  it("fetches exact before+mergeWindow page and validates entry.seqEnd without messageId", async () => {
    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-1",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 15 },
    });
    let canApplyResult = false;
    const fetchAgentTimeline = vi.fn(async (_serverId, _agentId, _request, options) => {
      const page = {
        requestId: "fetch-1",
        agentId: "main-1",
        direction: "before" as const,
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 15,
            seqEnd: 15,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex" as const,
            item: { type: "assistant_message" as const, text: "Old conclusion without messageId" },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 15 },
        endCursor: { epoch: "epoch-1", seq: 15 },
        hasOlder: false,
        hasNewer: true,
        window: { minSeq: 1, maxSeq: 120 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      canApplyResult = options?.canApply(page as never) ?? false;
      return page as never;
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:corr-15", reportCorrelationId: "corr-15" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([makeUserItem("recent", 120)]),
      isCurrentRequest: () => true,
    });

    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-1", anchor: { kind: "assistant_reply", seq: 15 } },
    });
    expect(canApplyResult).toBe(true);
    expect(fetchAgentTimeline).toHaveBeenCalledExactlyOnceWith(
      "host-1",
      "main-1",
      planTimelineLocateWindowFetch({
        epoch: "epoch-1",
        anchor: { kind: "assistant_reply", seq: 15 },
      }),
      expect.any(Object),
    );
    expect(fetchAgentTimeline.mock.calls[0]?.[2]).toEqual({
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 16 },
      limit: TIMELINE_LOCATE_WINDOW_LIMIT,
      projection: "projected",
      wholeTurns: true,
      mergeWindow: true,
    });
  });

  it("hits the first of two consecutive projected assistant replies without messageId after mergeWindow", async () => {
    let appliedTail: StreamItem[] = [makeUserItem("recent", 120)];
    let appliedHead: StreamItem[] = [];
    let appliedCursor: TimelineCursor = { epoch: "epoch-1", startSeq: 120, endSeq: 120 };

    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-1",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 10 },
    });

    const fetchAgentTimeline = vi.fn(async (_serverId, _agentId, _request, options) => {
      const page = {
        requestId: "fetch-1",
        agentId: "main-1",
        direction: "before" as const,
        projection: "projected" as const,
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 10,
            seqEnd: 10,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex" as const,
            item: {
              type: "assistant_message" as const,
              text: "First turn reply without messageId",
            },
          },
          {
            seqStart: 12,
            seqEnd: 12,
            timestamp: "2026-06-01T00:00:05.000Z",
            provider: "codex" as const,
            item: {
              type: "assistant_message" as const,
              text: "Second turn reply without messageId",
            },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 10 },
        endCursor: { epoch: "epoch-1", seq: 12 },
        hasOlder: false,
        hasNewer: true,
        window: { minSeq: 1, maxSeq: 120, nextSeq: 121 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      if (options?.canApply(page as never)) {
        const reduced = processTimelineResponse({
          payload: page,
          currentTail: appliedTail,
          currentHead: appliedHead,
          currentCursor: appliedCursor,
          isInitializing: false,
          hasActiveInitDeferred: false,
          initRequestDirection: "tail",
          sendingClientMessageIds: [],
        });
        if (reduced.commit === "apply") {
          appliedTail = reduced.tail;
          appliedHead = reduced.head;
          if (reduced.cursor) appliedCursor = reduced.cursor;
        }
      }
      return page as never;
    });

    const getPresentation = () => ({
      sourceTail: appliedTail,
      sourceHead: appliedHead,
      tail: appliedTail,
      head: appliedHead,
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:corr-10", reportCorrelationId: "corr-10" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation,
      readAppliedTimeline: () => ({
        cursor: appliedCursor,
        tail: appliedTail,
        head: appliedHead,
      }),
      isCurrentRequest: () => true,
    });

    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-1", anchor: { kind: "assistant_reply", seq: 10 } },
    });
    const matched = findLoadedAnchorItem(getPresentation(), {
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 10 },
    });
    expect(matched).toMatchObject({
      kind: "assistant_message",
      text: "First turn reply without messageId",
      timelineCursor: { epoch: "epoch-1", seq: 10 },
    });
  });

  it("locates an overlapping tail assistant reply updated by mergeWindow without losing or duplicating it", async () => {
    let appliedTail: StreamItem[] = [
      makeUserItem("prompt", 18),
      {
        kind: "assistant_message",
        id: "cached-tail-reply",
        text: "Cached prefix",
        timestamp: new Date("2026-06-01T00:00:00.000Z"),
        timelineCursor: { epoch: "epoch-1", seq: 20 },
      },
    ];
    let appliedHead: StreamItem[] = [];
    let appliedCursor: TimelineCursor = { epoch: "epoch-1", startSeq: 18, endSeq: 20 };

    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-overlap",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 22 },
    });

    const fetchAgentTimeline = vi.fn(async (_serverId, _agentId, _request, options) => {
      const page = {
        requestId: "fetch-overlap",
        agentId: "main-1",
        direction: "before" as const,
        projection: "projected" as const,
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 20,
            seqEnd: 22,
            sourceSeqRanges: [{ startSeq: 20, endSeq: 22 }],
            timestamp: "2026-06-01T00:00:02.000Z",
            provider: "codex" as const,
            item: { type: "assistant_message" as const, text: "Cached prefix completed" },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 20 },
        endCursor: { epoch: "epoch-1", seq: 22 },
        hasOlder: false,
        hasNewer: false,
        window: { minSeq: 1, maxSeq: 22, nextSeq: 23 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      if (options?.canApply(page as never)) {
        const reduced = processTimelineResponse({
          payload: page,
          currentTail: appliedTail,
          currentHead: appliedHead,
          currentCursor: appliedCursor,
          isInitializing: false,
          hasActiveInitDeferred: false,
          initRequestDirection: "tail",
          sendingClientMessageIds: [],
        });
        if (reduced.commit === "apply") {
          appliedTail = reduced.tail;
          appliedHead = reduced.head;
          if (reduced.cursor) appliedCursor = reduced.cursor;
        }
      }
      return page as never;
    });

    const getPresentation = () => ({
      sourceTail: appliedTail,
      sourceHead: appliedHead,
      tail: appliedTail,
      head: appliedHead,
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:corr-22", reportCorrelationId: "corr-22" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation,
      readAppliedTimeline: () => ({
        cursor: appliedCursor,
        tail: appliedTail,
        head: appliedHead,
      }),
      isCurrentRequest: () => true,
    });

    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-1", anchor: { kind: "assistant_reply", seq: 22 } },
    });
    const assistants = appliedTail.filter((item) => item.kind === "assistant_message");
    expect(assistants).toHaveLength(1);
    expect(
      findLoadedAnchorItem(getPresentation(), {
        epoch: "epoch-1",
        anchor: { kind: "assistant_reply", seq: 22 },
      }),
    ).toMatchObject({
      id: "cached-tail-reply",
      kind: "assistant_message",
      text: "Cached prefix completed",
      timelineCursor: { epoch: "epoch-1", seq: 22 },
    });
  });

  it("still locates seq 22 when a later identical-text projected reply at seq 24 shares the same timestamp and no messageId", async () => {
    const sharedTimestamp = "2026-06-01T00:00:05.000Z";
    let appliedTail: StreamItem[] = [
      makeUserItem("prompt", 18),
      {
        kind: "assistant_message",
        id: "cached-tail-reply",
        text: "Done",
        timestamp: new Date(sharedTimestamp),
        timelineCursor: { epoch: "epoch-1", seq: 20 },
      },
    ];
    let appliedHead: StreamItem[] = [];
    let appliedCursor: TimelineCursor = { epoch: "epoch-1", startSeq: 18, endSeq: 20 };

    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-dup-text",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 22 },
    });

    const fetchAgentTimeline = vi.fn(async (_serverId, _agentId, _request, options) => {
      const page = {
        requestId: "fetch-dup-text",
        agentId: "main-1",
        direction: "before" as const,
        projection: "projected" as const,
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 20,
            seqEnd: 22,
            sourceSeqRanges: [{ startSeq: 20, endSeq: 22 }],
            timestamp: sharedTimestamp,
            provider: "codex" as const,
            item: { type: "assistant_message" as const, text: "Done." },
          },
          {
            seqStart: 24,
            seqEnd: 24,
            timestamp: sharedTimestamp,
            provider: "codex" as const,
            item: { type: "assistant_message" as const, text: "Done." },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 20 },
        endCursor: { epoch: "epoch-1", seq: 24 },
        hasOlder: false,
        hasNewer: false,
        window: { minSeq: 1, maxSeq: 24, nextSeq: 25 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      if (options?.canApply(page as never)) {
        const reduced = processTimelineResponse({
          payload: page,
          currentTail: appliedTail,
          currentHead: appliedHead,
          currentCursor: appliedCursor,
          isInitializing: false,
          hasActiveInitDeferred: false,
          initRequestDirection: "tail",
          sendingClientMessageIds: [],
        });
        if (reduced.commit === "apply") {
          appliedTail = reduced.tail;
          appliedHead = reduced.head;
          if (reduced.cursor) appliedCursor = reduced.cursor;
        }
      }
      return page as never;
    });

    const getPresentation = () => ({
      sourceTail: appliedTail,
      sourceHead: appliedHead,
      tail: appliedTail,
      head: appliedHead,
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:corr-22", reportCorrelationId: "corr-22" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation,
      readAppliedTimeline: () => ({
        cursor: appliedCursor,
        tail: appliedTail,
        head: appliedHead,
      }),
      isCurrentRequest: () => true,
    });

    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-1", anchor: { kind: "assistant_reply", seq: 22 } },
    });
    const assistants = appliedTail.filter((item) => item.kind === "assistant_message");
    expect(assistants.map((item) => item.timelineCursor?.seq)).toEqual([22, 24]);
    expect(
      findLoadedAnchorItem(getPresentation(), {
        epoch: "epoch-1",
        anchor: { kind: "assistant_reply", seq: 22 },
      }),
    ).toMatchObject({
      id: "cached-tail-reply",
      text: "Done.",
      timelineCursor: { epoch: "epoch-1", seq: 22 },
    });
  });

  it.each([
    { reason: "epoch mismatch", override: { epoch: "epoch-2" } },
    { reason: "staleCursor", override: { staleCursor: true } },
    { reason: "reset", override: { reset: true } },
  ])("discards window and re-locates once on $reason", async ({ override }) => {
    const locateAgentTimeline = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: "loc-1",
        agentId: "main-1",
        epoch: "epoch-1",
        anchor: { kind: "assistant_reply", seq: 20 },
      })
      .mockResolvedValueOnce({
        requestId: "loc-2",
        agentId: "main-1",
        epoch: "epoch-2",
        anchor: { kind: "assistant_reply", seq: 25 },
      });

    const applyFlags: boolean[] = [];
    const fetchAgentTimeline = vi
      .fn()
      .mockImplementationOnce(async (_s, _a, _req, options) => {
        const page = {
          requestId: "f-1",
          agentId: "main-1",
          direction: "before",
          epoch: "epoch-1",
          entries: [
            {
              seqStart: 20,
              seqEnd: 20,
              timestamp: "2026-06-01T00:00:00.000Z",
              provider: "codex",
              item: { type: "assistant_message", text: "Stale" },
            },
          ],
          startCursor: { epoch: "epoch-1", seq: 20 },
          endCursor: { epoch: "epoch-1", seq: 20 },
          hasOlder: false,
          hasNewer: true,
          window: { minSeq: 1, maxSeq: 50 },
          reset: false,
          staleCursor: false,
          mergeWindow: true,
          error: null,
          ...override,
        };
        applyFlags.push(options?.canApply(page as never) ?? false);
        return page as never;
      })
      .mockImplementationOnce(async (_s, _a, _req, options) => {
        const page = {
          requestId: "f-2",
          agentId: "main-1",
          direction: "before",
          epoch: "epoch-2",
          entries: [
            {
              seqStart: 25,
              seqEnd: 25,
              timestamp: "2026-06-01T00:00:00.000Z",
              provider: "codex",
              item: { type: "assistant_message", text: "Fresh" },
            },
          ],
          startCursor: { epoch: "epoch-2", seq: 25 },
          endCursor: { epoch: "epoch-2", seq: 25 },
          hasOlder: false,
          hasNewer: true,
          window: { minSeq: 1, maxSeq: 50 },
          reset: false,
          staleCursor: false,
          mergeWindow: true,
          error: null,
        };
        applyFlags.push(options?.canApply(page as never) ?? false);
        return page as never;
      });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:c20", reportCorrelationId: "c20" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation(),
      isCurrentRequest: () => true,
    });

    expect(applyFlags).toEqual([false, true]);
    expect(locateAgentTimeline).toHaveBeenCalledTimes(2);
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-2", anchor: { kind: "assistant_reply", seq: 25 } },
    });
  });

  it("falls back to rootMessageId user_question when report locate has no completed reply", async () => {
    const locateAgentTimeline = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: "loc-report",
        agentId: "main-1",
        epoch: "epoch-1",
      })
      .mockResolvedValueOnce({
        requestId: "loc-question",
        agentId: "main-1",
        epoch: "epoch-1",
        anchor: { kind: "user_question", seq: 7 },
      });

    const fetchAgentTimeline = vi.fn(async (_s, _a, _req, options) => {
      const page = {
        requestId: "fetch-q",
        agentId: "main-1",
        direction: "before",
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 7,
            seqEnd: 7,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex",
            item: { type: "user_message", text: "Origin question" },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 7 },
        endCursor: { epoch: "epoch-1", seq: 7 },
        hasOlder: false,
        hasNewer: true,
        window: { minSeq: 1, maxSeq: 80 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      expect(options?.canApply(page as never)).toBe(true);
      return page as never;
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({
        id: "report:no-reply",
        reportCorrelationId: "no-reply",
        rootMessageId: "root-7",
      }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation(),
      isCurrentRequest: () => true,
    });

    expect(locateAgentTimeline).toHaveBeenNthCalledWith(1, {
      agentId: "main-1",
      reportId: "report:no-reply",
      reportCorrelationId: "no-reply",
      rootMessageId: "root-7",
    });
    expect(locateAgentTimeline).toHaveBeenNthCalledWith(2, {
      agentId: "main-1",
      rootMessageId: "root-7",
    });
    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-1", anchor: { kind: "user_question", seq: 7 } },
    });
  });

  it("aborts late responses cleanly when superseded by a newer click", async () => {
    let current = true;
    const deferred = Promise.withResolvers<unknown>();
    const locateAgentTimeline = vi.fn().mockReturnValue(deferred.promise);
    const fetchAgentTimeline = vi.fn();

    const promise = locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:c1", reportCorrelationId: "c1" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation(),
      isCurrentRequest: () => current,
    });

    current = false;
    deferred.resolve({
      requestId: "loc-late",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 5 },
    });

    await expect(promise).resolves.toEqual({ status: "cancelled" });
    expect(fetchAgentTimeline).not.toHaveBeenCalled();
  });

  it("switches epoch via tail fetch before merging a historical window across epochs", async () => {
    let snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("old-epoch-tail", 63, "epoch-1")],
      head: [],
    };
    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-cross-epoch",
      agentId: "main-1",
      epoch: "epoch-2",
      anchor: { kind: "assistant_reply", seq: 12 },
    });
    const fetchAgentTimeline = vi
      .fn()
      .mockImplementationOnce(async (_s, _a, request, options) => {
        expect(request.direction).toBe("tail");
        const page = {
          requestId: "f-tail",
          agentId: "main-1",
          direction: "tail",
          epoch: "epoch-2",
          entries: [
            {
              seqStart: 50,
              seqEnd: 50,
              timestamp: "2026-06-01T00:00:00.000Z",
              provider: "codex",
              item: { type: "assistant_message", text: "Epoch 2 tail" },
            },
          ],
          startCursor: { epoch: "epoch-2", seq: 50 },
          endCursor: { epoch: "epoch-2", seq: 50 },
          hasOlder: true,
          hasNewer: false,
          window: { minSeq: 1, maxSeq: 50 },
          reset: false,
          staleCursor: false,
          error: null,
        };
        if (options?.canApply(page as never)) {
          snapshot = {
            cursor: { epoch: "epoch-2", startSeq: 50, endSeq: 50 },
            tail: [makeAssistantItem("epoch-2-tail", 50, "epoch-2")],
            head: [],
          };
        }
        return page as never;
      })
      .mockImplementationOnce(async (_s, _a, request, options) => {
        expect(request).toEqual(
          planTimelineLocateWindowFetch({
            epoch: "epoch-2",
            anchor: { kind: "assistant_reply", seq: 12 },
          }),
        );
        const page = {
          requestId: "f-merge",
          agentId: "main-1",
          direction: "before",
          epoch: "epoch-2",
          entries: [
            {
              seqStart: 12,
              seqEnd: 12,
              timestamp: "2026-06-01T00:00:00.000Z",
              provider: "codex",
              item: { type: "assistant_message", text: "Epoch 2 historical target" },
            },
          ],
          startCursor: { epoch: "epoch-2", seq: 12 },
          endCursor: { epoch: "epoch-2", seq: 12 },
          hasOlder: false,
          hasNewer: true,
          window: { minSeq: 1, maxSeq: 50 },
          reset: false,
          staleCursor: false,
          mergeWindow: true,
          error: null,
        };
        if (options?.canApply(page as never)) {
          snapshot = {
            cursor: { epoch: "epoch-2", startSeq: 12, endSeq: 50 },
            tail: [makeAssistantItem("epoch-2-target", 12, "epoch-2"), ...snapshot.tail],
            head: [],
          };
        }
        return page as never;
      });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:cross", reportCorrelationId: "cross" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
    });

    expect(fetchAgentTimeline).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      status: "ready",
      located: { epoch: "epoch-2", anchor: { kind: "assistant_reply", seq: 12 } },
    });
  });

  it("fails closed when the reducer discards or fails to commit a mergeWindow", async () => {
    const snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("recent-63", 63, "epoch-1")],
      head: [],
    };
    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-discarded",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 15 },
    });
    const fetchAgentTimeline = vi.fn(async (_s, _a, _req, options) => {
      const page = {
        requestId: "f-discarded",
        agentId: "main-1",
        direction: "before",
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 15,
            seqEnd: 15,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex",
            item: { type: "assistant_message", text: "Discarded by reducer/owner switch" },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 15 },
        endCursor: { epoch: "epoch-1", seq: 15 },
        hasOlder: false,
        hasNewer: true,
        window: { minSeq: 1, maxSeq: 63 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      // Pre-reducer canApply passes, but the reducer/store does NOT commit the entry.
      expect(options?.canApply(page as never)).toBe(true);
      return page as never;
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({ id: "report:disc", reportCorrelationId: "disc" }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
    });

    expect(result).toEqual({ status: "error" });
  });

  it("cancels silently without fetching history when an external writer switches epoch while locate is in flight", async () => {
    let snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("e1-tail", 63, "epoch-1")],
      head: [],
    };
    const deferredLocate = Promise.withResolvers<unknown>();
    const locateAgentTimeline = vi.fn().mockReturnValue(deferredLocate.promise);
    const fetchAgentTimeline = vi.fn();

    const promise = locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({
        id: "report:stale-e1",
        reportCorrelationId: "stale-e1",
      }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
      epochGuard: { expectedEpoch: "epoch-1" },
    });

    // External writer moves the same agent to epoch-2 before the held epoch-1 locate resolves.
    snapshot = {
      cursor: { epoch: "epoch-2", startSeq: 1, endSeq: 10 },
      tail: [makeAssistantItem("e2-tail", 10, "epoch-2")],
      head: [],
    };
    deferredLocate.resolve({
      requestId: "loc-stale-e1",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 12 },
    });

    await expect(promise).resolves.toEqual({ status: "cancelled" });
    expect(fetchAgentTimeline).not.toHaveBeenCalled();
    expect(snapshot.cursor?.epoch).toBe("epoch-2");
  });

  it("cancels silently and rejects canApply when an external writer switches epoch while before-window fetch is in flight", async () => {
    let snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("e1-tail", 63, "epoch-1")],
      head: [],
    };
    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-e1",
      agentId: "main-1",
      epoch: "epoch-1",
      anchor: { kind: "assistant_reply", seq: 12 },
    });
    const fetchGate = Promise.withResolvers<void>();
    let canApplyResult: boolean | null = null;
    const fetchAgentTimeline = vi.fn(async (_s, _a, _req, options) => {
      await fetchGate.promise;
      const page = {
        requestId: "f-before-e1",
        agentId: "main-1",
        direction: "before",
        epoch: "epoch-1",
        entries: [
          {
            seqStart: 12,
            seqEnd: 12,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex",
            item: { type: "assistant_message", text: "Stale E1 history" },
          },
        ],
        startCursor: { epoch: "epoch-1", seq: 12 },
        endCursor: { epoch: "epoch-1", seq: 12 },
        hasOlder: false,
        hasNewer: true,
        window: { minSeq: 1, maxSeq: 63 },
        reset: false,
        staleCursor: false,
        mergeWindow: true,
        error: null,
      };
      canApplyResult = options?.canApply(page as never) ?? false;
      return page as never;
    });

    const promise = locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({
        id: "report:mid-before",
        reportCorrelationId: "mid-before",
      }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
      epochGuard: { expectedEpoch: "epoch-1" },
    });

    await vi.waitFor(() => expect(fetchAgentTimeline).toHaveBeenCalledTimes(1));
    // External writer applies epoch-2 after the epoch-1 before-window fetch is already dispatched.
    snapshot = {
      cursor: { epoch: "epoch-2", startSeq: 1, endSeq: 5 },
      tail: [makeAssistantItem("e2-tail", 5, "epoch-2")],
      head: [],
    };
    fetchGate.resolve();

    await expect(promise).resolves.toEqual({ status: "cancelled" });
    expect(canApplyResult).toBe(false);
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(1);
    expect(snapshot.cursor?.epoch).toBe("epoch-2");
  });

  it("cancels silently when an external writer switches epoch while a jump-owned tail fetch is in flight", async () => {
    let snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("e1-tail", 63, "epoch-1")],
      head: [],
    };
    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-e2",
      agentId: "main-1",
      epoch: "epoch-2",
      anchor: { kind: "assistant_reply", seq: 12 },
    });
    const tailGate = Promise.withResolvers<void>();
    const onBeginOwnedEpochSwitch = vi.fn();
    const onCommitOwnedEpochSwitch = vi.fn();
    const onAbortOwnedEpochSwitch = vi.fn();
    let canApplyResult: boolean | null = null;
    const fetchAgentTimeline = vi.fn(async (_s, _a, request, options) => {
      expect(request.direction).toBe("tail");
      await tailGate.promise;
      const page = {
        requestId: "f-tail-e2",
        agentId: "main-1",
        direction: "tail",
        epoch: "epoch-2",
        entries: [
          {
            seqStart: 50,
            seqEnd: 50,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex",
            item: { type: "assistant_message", text: "Epoch 2 tail" },
          },
        ],
        startCursor: { epoch: "epoch-2", seq: 50 },
        endCursor: { epoch: "epoch-2", seq: 50 },
        hasOlder: true,
        hasNewer: false,
        window: { minSeq: 1, maxSeq: 50 },
        reset: false,
        staleCursor: false,
        error: null,
      };
      canApplyResult = options?.canApply(page as never) ?? false;
      return page as never;
    });

    const promise = locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({
        id: "report:mid-tail",
        reportCorrelationId: "mid-tail",
      }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
      epochGuard: {
        expectedEpoch: "epoch-1",
        onBeginOwnedEpochSwitch,
        onCommitOwnedEpochSwitch,
        onAbortOwnedEpochSwitch,
      },
    });

    await vi.waitFor(() => expect(fetchAgentTimeline).toHaveBeenCalledTimes(1));
    snapshot = {
      cursor: { epoch: "epoch-3", startSeq: 1, endSeq: 3 },
      tail: [makeAssistantItem("e3-tail", 3, "epoch-3")],
      head: [],
    };
    tailGate.resolve();

    await expect(promise).resolves.toEqual({ status: "cancelled" });
    expect(canApplyResult).toBe(false);
    expect(onBeginOwnedEpochSwitch).not.toHaveBeenCalled();
    expect(onCommitOwnedEpochSwitch).not.toHaveBeenCalled();
    expect(snapshot.cursor?.epoch).toBe("epoch-3");
  });

  it("allows at most one jump-owned epoch refresh and notifies epochGuard lifecycle hooks", async () => {
    let snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("e1-tail", 63, "epoch-1")],
      head: [],
    };
    const locateAgentTimeline = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: "loc-1",
        agentId: "main-1",
        epoch: "epoch-2",
        anchor: { kind: "assistant_reply", seq: 12 },
      })
      .mockResolvedValueOnce({
        requestId: "loc-2",
        agentId: "main-1",
        epoch: "epoch-3",
        anchor: { kind: "assistant_reply", seq: 14 },
      });
    const onBeginOwnedEpochSwitch = vi.fn();
    const onCommitOwnedEpochSwitch = vi.fn();
    const onAbortOwnedEpochSwitch = vi.fn();
    const fetchAgentTimeline = vi
      .fn()
      .mockImplementationOnce(async (_s, _a, request, options) => {
        expect(request.direction).toBe("tail");
        const page = {
          requestId: "f-tail-e2",
          agentId: "main-1",
          direction: "tail",
          epoch: "epoch-2",
          entries: [
            {
              seqStart: 50,
              seqEnd: 50,
              timestamp: "2026-06-01T00:00:00.000Z",
              provider: "codex",
              item: { type: "assistant_message", text: "Epoch 2 tail" },
            },
          ],
          startCursor: { epoch: "epoch-2", seq: 50 },
          endCursor: { epoch: "epoch-2", seq: 50 },
          hasOlder: true,
          hasNewer: false,
          window: { minSeq: 1, maxSeq: 50 },
          reset: false,
          staleCursor: false,
          error: null,
        };
        if (options?.canApply(page as never)) {
          snapshot = {
            cursor: { epoch: "epoch-2", startSeq: 50, endSeq: 50 },
            tail: [makeAssistantItem("e2-tail", 50, "epoch-2")],
            head: [],
          };
        }
        return page as never;
      })
      .mockImplementationOnce(async (_s, _a, request, options) => {
        expect(request.direction).toBe("before");
        const page = {
          requestId: "f-before-stale",
          agentId: "main-1",
          direction: "before",
          epoch: "epoch-3",
          entries: [],
          startCursor: { epoch: "epoch-3", seq: 1 },
          endCursor: { epoch: "epoch-3", seq: 1 },
          hasOlder: false,
          hasNewer: false,
          window: { minSeq: 1, maxSeq: 20 },
          reset: false,
          staleCursor: true,
          mergeWindow: true,
          error: null,
        };
        expect(options?.canApply(page as never)).toBe(false);
        return page as never;
      });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({
        id: "report:single-switch",
        reportCorrelationId: "single-switch",
      }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
      epochGuard: {
        expectedEpoch: "epoch-1",
        onBeginOwnedEpochSwitch,
        onCommitOwnedEpochSwitch,
        onAbortOwnedEpochSwitch,
      },
    });

    expect(onBeginOwnedEpochSwitch).toHaveBeenCalledExactlyOnceWith("epoch-2");
    expect(onCommitOwnedEpochSwitch).toHaveBeenCalledExactlyOnceWith("epoch-2");
    expect(onAbortOwnedEpochSwitch).not.toHaveBeenCalled();
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: "error" });
    expect(snapshot.cursor?.epoch).toBe("epoch-2");
  });

  it("aborts owned epoch switch and fails closed when reducer discards a jump-owned tail fetch", async () => {
    const snapshot: AppliedTimelineSnapshot = {
      cursor: { epoch: "epoch-1", startSeq: 40, endSeq: 63 },
      tail: [makeAssistantItem("e1-tail", 63, "epoch-1")],
      head: [],
    };
    const locateAgentTimeline = vi.fn().mockResolvedValue({
      requestId: "loc-e2",
      agentId: "main-1",
      epoch: "epoch-2",
      anchor: { kind: "assistant_reply", seq: 12 },
    });
    const onBeginOwnedEpochSwitch = vi.fn();
    const onCommitOwnedEpochSwitch = vi.fn();
    const onAbortOwnedEpochSwitch = vi.fn();
    const fetchAgentTimeline = vi.fn(async (_s, _a, _req, options) => {
      const page = {
        requestId: "f-tail-discarded",
        agentId: "main-1",
        direction: "tail",
        epoch: "epoch-2",
        entries: [
          {
            seqStart: 50,
            seqEnd: 50,
            timestamp: "2026-06-01T00:00:00.000Z",
            provider: "codex",
            item: { type: "assistant_message", text: "Discarded tail" },
          },
        ],
        startCursor: { epoch: "epoch-2", seq: 50 },
        endCursor: { epoch: "epoch-2", seq: 50 },
        hasOlder: true,
        hasNewer: false,
        window: { minSeq: 1, maxSeq: 50 },
        reset: false,
        staleCursor: false,
        error: null,
      };
      expect(options?.canApply(page as never)).toBe(true);
      return page as never;
    });

    const result = await locateAndMergeTimelineAnchor({
      serverId: "host-1",
      agentId: "main-1",
      plan: buildSubagentReportLocatePlan({
        id: "report:tail-discard",
        reportCorrelationId: "tail-discard",
      }),
      supportsLocate: true,
      client: { locateAgentTimeline } as unknown as TimelineLocateClient,
      runtime: { fetchAgentTimeline } as unknown as TimelineLocateFetch,
      getPresentation: () => emptyPresentation([...snapshot.tail]),
      readAppliedTimeline: () => snapshot,
      isCurrentRequest: () => true,
      epochGuard: {
        expectedEpoch: "epoch-1",
        onBeginOwnedEpochSwitch,
        onCommitOwnedEpochSwitch,
        onAbortOwnedEpochSwitch,
      },
    });

    expect(onBeginOwnedEpochSwitch).toHaveBeenCalledExactlyOnceWith("epoch-2");
    expect(onCommitOwnedEpochSwitch).not.toHaveBeenCalled();
    expect(onAbortOwnedEpochSwitch).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: "error" });
  });
});

import type { AgentMessage, AgentReportKind } from "@getpaseo/protocol/agent-message";
import type { TopicThreadEntry, WorkspaceTopicReadSummary } from "@getpaseo/protocol/messages";
import { beforeEach, describe, expect, it } from "vitest";
import {
  composePromptTextWithQuotes,
  createQuoteAttachment,
  resolveReplyQuoteSource,
  resolveSharedQuoteTopic,
} from "@/attachments/quote";
import { CHAT_COLUMN_BASE_GUTTER, resolveChatColumnGutters } from "@/chat-rail/gutters";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import type {
  AssistantMessageItem,
  StreamItem,
  ToolCallItem,
  UserMessageItem,
} from "@/types/stream";
import {
  SUBAGENT_REPORT_MIN_DOCK_AVAILABLE_WIDTH,
  SUBAGENT_REPORT_RAIL_MAX_WIDTH,
  SUBAGENT_REPORT_RAIL_MIN_WIDTH,
  areDynamicReportPageCapacitiesEqual,
  buildCanonicalSubagentReportId,
  buildDirectoryTabsFromGroups,
  buildSortedReportGroups,
  buildSubagentReportCanonicalIdLookup,
  canDockSubagentReportRail,
  clampDirectoryGroupPages,
  clampReportGroupPages,
  createInlinedReportReplyBinding,
  extractSubagentReportCorrelationId,
  isCanonicalSubagentReportId,
  isMainOutputReportId,
  locateReportInGroups,
  normalizeReportSourceMessageId,
  planMainOutputReportJump,
  planUnloadedTimelineSubagentReportJump,
  projectSubagentReports,
  resolveAnchoredDynamicReportPage,
  resolveBoundReplyReportId,
  resolveBoundReplyReportIdFromParts,
  resolveCanonicalSubagentReportIdForStreamItem,
  resolveDefaultDirectoryTab,
  resolveDynamicReportPageCapacity,
  resolveMainOutputTimelineAnchor,
  resolveSubagentReportContentGutters,
  resolveSubagentReportDrawerStageGeometry,
  resolveSubagentReportRailEnd,
  resolveSubagentReportRailInset,
  resolveSubagentReportRailLeft,
  resolveSubagentReportRailWidth,
  resolveVisibleReportIds,
  resolveVisibleUnreadMainOutputEntries,
  sliceDynamicReportPage,
  sliceReportGroupPage,
  type WorkspaceTopicReadOutputWithResolved,
} from "./model";
import { buildSubagentReportScopeKey, useSubagentReportsStore } from "./store";
import { resolveSubagentReportDirectoryEnabled } from "./use-subagent-reports-controller";

function makeAgentReportToolCall(input: {
  id: string;
  callId: string;
  reportKind: AgentReportKind;
  reportCorrelationId?: string;
  senderId: string;
  senderServerId?: string;
  senderTitle?: string;
  text: string;
  timestampIso: string;
  reportCreatedAt?: string;
  reportLastActiveAt?: string;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  epoch?: string;
  seq?: number;
}): ToolCallItem {
  const agentMessage = {
    event: "message",
    sender: {
      id: input.senderId,
      ...(input.senderServerId ? { serverId: input.senderServerId } : {}),
      ...(input.senderTitle ? { title: input.senderTitle } : {}),
    },
    text: input.text,
    reportKind: input.reportKind,
    ...(input.reportCorrelationId ? { reportCorrelationId: input.reportCorrelationId } : {}),
    ...(input.reportCreatedAt ? { reportCreatedAt: input.reportCreatedAt } : {}),
    ...(input.reportLastActiveAt ? { reportLastActiveAt: input.reportLastActiveAt } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
  } as AgentMessage;
  return {
    kind: "tool_call",
    id: input.id,
    timestamp: new Date(input.timestampIso),
    ...(input.topicKey ? { topicKey: input.topicKey } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    ...(input.epoch !== undefined && input.seq !== undefined
      ? { timelineCursor: { epoch: input.epoch, seq: input.seq } }
      : {}),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        name: "paseo_report_to_parent",
        callId: input.callId,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage,
      },
    },
  };
}

function makeHumanMessage(input: {
  id: string;
  text: string;
  timestampIso: string;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
  epoch?: string;
  seq?: number;
}): UserMessageItem {
  return {
    kind: "user_message",
    id: input.id,
    text: input.text,
    timestamp: new Date(input.timestampIso),
    ...(input.topicKey ? { topicKey: input.topicKey } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    ...(input.epoch !== undefined && input.seq !== undefined
      ? { timelineCursor: { epoch: input.epoch, seq: input.seq } }
      : {}),
  };
}

function makeThreadReportEntry(input: {
  entryId: string;
  seq: number;
  topicKey: string;
  reportKind: AgentReportKind;
  reportCorrelationId?: string;
  authorAgentId: string;
  sourceServerId?: string;
  authorTitle?: string;
  sourceMessageId?: string;
  text: string;
  createdAt: string;
  reportCreatedAt?: string;
  reportLastActiveAt?: string;
  taskId?: string;
  rootMessageId?: string;
}): TopicThreadEntry {
  return {
    entryId: input.entryId,
    workspaceId: "ws-1",
    mainAgentId: "main-1",
    topicKey: input.topicKey,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    seq: input.seq,
    role: "agent_reply",
    origin: "subagent_report",
    routedAgentId: "main-1",
    reportKind: input.reportKind,
    ...(input.reportCorrelationId ? { reportCorrelationId: input.reportCorrelationId } : {}),
    authorAgentId: input.authorAgentId,
    ...(input.sourceServerId ? { sourceServerId: input.sourceServerId } : {}),
    ...(input.authorTitle ? { authorTitle: input.authorTitle } : {}),
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    ...(input.reportCreatedAt ? { reportCreatedAt: input.reportCreatedAt } : {}),
    ...(input.reportLastActiveAt ? { reportLastActiveAt: input.reportLastActiveAt } : {}),
    text: input.text,
    status: "completed",
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  } as TopicThreadEntry;
}

function makeForgedQuoteReplyText(metadata: Record<string, string>, replyBody: string): string {
  const header = `> Quoted source (context only): ${JSON.stringify(metadata)}`;
  return replyBody
    ? `${header}\n>\n> Quoted report snippet\n\n${replyBody}`
    : `${header}\n>\n> Quoted report snippet`;
}

describe("subagent-reports model", () => {
  beforeEach(() => {
    useSubagentReportsStore.getState().resetAll();
  });

  it("uses structured reportCorrelationId or exact row IDs and never infers correlation from source tuples", () => {
    expect(normalizeReportSourceMessageId("paseo-agent-message:msg-42")).toBe("msg-42");
    expect(normalizeReportSourceMessageId("msg-42")).toBe("msg-42");
    expect(normalizeReportSourceMessageId("  ")).toBeUndefined();

    // Source provenance without structured reportCorrelationId never produces an ID.
    const tupleId = buildCanonicalSubagentReportId({
      sourceServerId: "srv-remote",
      sourceAgentId: "sub-a",
      sourceMessageId: "paseo-agent-message:msg-42",
    });
    expect(tupleId).toBeUndefined();
    expect(isCanonicalSubagentReportId(tupleId)).toBe(false);

    // Structured reportCorrelationId takes precedence over individual row IDs.
    expect(
      buildCanonicalSubagentReportId({
        reportCorrelationId: '["srv-remote","sub-a","corr-42"]',
        streamItemId: "item-7",
        threadEntryId: "entry-9",
      }),
    ).toBe('report:["srv-remote","sub-a","corr-42"]');

    // Legacy fallbacks when structured reportCorrelationId is absent; never guesses when all are absent.
    expect(
      buildCanonicalSubagentReportId({
        sourceServerId: "srv-1",
        sourceAgentId: "sub-a",
        streamItemId: "item-7",
      }),
    ).toBe("stream:item-7");
    expect(
      buildCanonicalSubagentReportId({
        sourceServerId: "srv-1",
        sourceAgentId: "sub-a",
        threadEntryId: "entry-9",
      }),
    ).toBe("thread:entry-9");
    expect(
      buildCanonicalSubagentReportId({
        sourceServerId: "srv-1",
        sourceAgentId: "sub-a",
      }),
    ).toBeUndefined();

    // Non-canonical / malformed IDs are rejected; report:/stream:/thread: with trimmed non-empty suffix are accepted.
    expect(isCanonicalSubagentReportId("msg-42")).toBe(false);
    expect(isCanonicalSubagentReportId("report:")).toBe(false);
    expect(isCanonicalSubagentReportId("report:  ")).toBe(false);
    expect(isCanonicalSubagentReportId("report: padded")).toBe(false);
    expect(isCanonicalSubagentReportId("other:msg-42")).toBe(false);
    expect(isCanonicalSubagentReportId("stream:")).toBe(false);
    expect(isCanonicalSubagentReportId("thread:  ")).toBe(false);
    expect(isCanonicalSubagentReportId('report:["srv-1","sub-a","corr-1"]')).toBe(true);
    expect(isCanonicalSubagentReportId("report:corr-1")).toBe(true);
    expect(isCanonicalSubagentReportId("stream:item-7")).toBe(true);
    expect(isCanonicalSubagentReportId("thread:entry-9")).toBe(true);
  });

  it("merges dual-written correlated Timeline and Topic copies under one shared report:<correlationId> while keeping both jump targets and load-order consistency", () => {
    const time = "2026-12-03T10:15:00.000Z";
    const corrA = JSON.stringify(["srv-remote", "sub-a", "corr-uuid-a"]);
    const corrB = JSON.stringify(["srv-remote", "sub-a", "corr-uuid-b"]);
    const sharedIdA = `report:${corrA}`;
    const sharedIdB = `report:${corrB}`;

    const streamA = makeAgentReportToolCall({
      id: "stream-row-a",
      callId: `paseo-agent-message:${corrA}`,
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      senderId: "sub-a",
      senderServerId: "srv-remote",
      text: "Report to parent (completed):\n\nPlease confirm deployment A.",
      timestampIso: time,
      reportCreatedAt: "2026-12-03T10:10:00.000Z",
      reportLastActiveAt: time,
      epoch: "ep-1",
      seq: 11,
    });
    const threadA = makeThreadReportEntry({
      entryId: "thread-entry-a",
      seq: 2,
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      authorAgentId: "sub-a",
      sourceServerId: "srv-remote",
      sourceMessageId: corrA,
      text: "Please confirm deployment A.",
      createdAt: time,
      reportCreatedAt: "2026-12-03T10:10:00.000Z",
      reportLastActiveAt: time,
    });
    const streamB = makeAgentReportToolCall({
      id: "stream-row-b",
      callId: `paseo-agent-message:${corrB}`,
      reportKind: "confirmation",
      reportCorrelationId: corrB,
      senderId: "sub-a",
      senderServerId: "srv-remote",
      text: "Please confirm deployment B.",
      timestampIso: "2026-12-03T10:16:00.000Z",
      reportLastActiveAt: "2026-12-03T10:16:00.000Z",
      epoch: "ep-1",
      seq: 12,
    });

    // Only Timeline loaded -> shared report:<corrA> identity.
    const timelineOnly = projectSubagentReports({
      serverId: "srv-local",
      items: [streamA],
      threadEntries: [],
      readReportIds: { [sharedIdA]: true },
    });
    expect(timelineOnly).toHaveLength(1);
    expect(timelineOnly[0]).toMatchObject({
      id: sharedIdA,
      reportCorrelationId: corrA,
      streamItemId: "stream-row-a",
      epoch: "ep-1",
      seq: 11,
      isRead: true,
      hasWarning: false,
    });
    expect(timelineOnly[0]!.threadEntryId).toBeUndefined();
    expect(
      resolveCanonicalSubagentReportIdForStreamItem({
        serverId: "srv-local",
        items: [streamA],
        streamItemId: "stream-row-a",
      }),
    ).toBe(sharedIdA);

    // Only Topic loaded -> exact same shared report:<corrA> identity.
    const topicOnly = projectSubagentReports({
      serverId: "srv-local",
      items: [],
      threadEntries: [threadA],
      readReportIds: { [sharedIdA]: true },
    });
    expect(topicOnly).toHaveLength(1);
    expect(topicOnly[0]).toMatchObject({
      id: sharedIdA,
      reportCorrelationId: corrA,
      threadEntryId: "thread-entry-a",
      threadEntrySeq: 2,
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      isRead: true,
      hasWarning: false,
    });
    expect(topicOnly[0]!.streamItemId).toBeUndefined();

    // Both loaded -> ONE merged directory entry preserving BOTH Timeline and Topic jump targets.
    const merged = projectSubagentReports({
      serverId: "srv-local",
      items: [streamA, streamB],
      threadEntries: [threadA],
      resolvedReportIds: { [sharedIdA]: true },
    });
    expect(merged).toHaveLength(2);
    const mergedA = merged.find((entry) => entry.id === sharedIdA);
    const mergedB = merged.find((entry) => entry.id === sharedIdB);
    expect(mergedA).toMatchObject({
      id: sharedIdA,
      reportCorrelationId: corrA,
      streamItemId: "stream-row-a",
      threadEntryId: "thread-entry-a",
      threadEntrySeq: 2,
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      epoch: "ep-1",
      seq: 11,
      isResolved: true,
      hasWarning: false,
    });
    // Independent confirmation B stays unresolved with warning active.
    expect(mergedB).toMatchObject({
      id: sharedIdB,
      isResolved: false,
      hasWarning: true,
    });

    // Lookup maps BOTH stream row and thread entry to the exact shared report:<corrA>.
    const lookup = buildSubagentReportCanonicalIdLookup(merged);
    expect(lookup.byStreamItemId.get("stream-row-a")).toBe(sharedIdA);
    expect(lookup.byThreadEntryId.get("thread-entry-a")).toBe(sharedIdA);
    expect(lookup.byStreamItemId.get("stream-row-b")).toBe(sharedIdB);
    expect(
      resolveCanonicalSubagentReportIdForStreamItem({
        serverId: "srv-local",
        items: [streamA, streamB],
        threadEntries: [threadA],
        streamItemId: "stream-row-a",
      }),
    ).toBe(sharedIdA);

    // Legacy persisted stream:/thread: confirmation IDs still honor exact matching merged entry without leaking to B.
    const resolvedByLegacyThreadId = projectSubagentReports({
      serverId: "srv-local",
      items: [streamA, streamB],
      threadEntries: [threadA],
      resolvedReportIds: { "thread:thread-entry-a": true },
    });
    expect(resolvedByLegacyThreadId.find((r) => r.id === sharedIdA)?.isResolved).toBe(true);
    expect(resolvedByLegacyThreadId.find((r) => r.id === sharedIdB)?.isResolved).toBe(false);

    // Same-lane anomalous duplicate reportCorrelationId fails closed to per-row stream: IDs.
    const dupStreamA = makeAgentReportToolCall({
      id: "stream-row-a-dup",
      callId: `paseo-agent-message:${corrA}`,
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      senderId: "sub-a",
      senderServerId: "srv-remote",
      text: "Duplicate replay",
      timestampIso: time,
    });
    const collided = projectSubagentReports({
      serverId: "srv-local",
      items: [streamA, dupStreamA],
      threadEntries: [threadA],
    });
    expect(collided.map((r) => r.id)).toEqual([
      "stream:stream-row-a",
      "stream:stream-row-a-dup",
      "thread:thread-entry-a",
    ]);
  });

  it("keeps both saved rows of a host report addressable when their histories load separately", () => {
    const time = "2026-12-03T10:15:00.000Z";
    // dispatchFinishReport uses this delivery ID for the provider envelope and the Topic copy.
    const messageId = JSON.stringify([
      "srv-remote",
      "sub-a",
      "1d531dec-9302-45a7-8105-5edb3822ae93",
    ]);
    const callId = `paseo-agent-message:${messageId}`;
    const stream = makeAgentReportToolCall({
      id: `agent_tool_${callId}`,
      callId,
      reportKind: "confirmation",
      senderId: "sub-a",
      senderServerId: "srv-remote",
      text: "Report to parent (completed):\n\nPlease confirm deployment.",
      timestampIso: time,
      reportLastActiveAt: time,
    });
    const thread = makeThreadReportEntry({
      entryId: "43b1ba52-d5bd-4fee-9083-d8bfa4db4075",
      seq: 2,
      topicKey: "task:T-1",
      taskId: "T-1",
      reportKind: "confirmation",
      authorAgentId: "sub-a",
      sourceServerId: "srv-remote",
      sourceMessageId: messageId,
      text: "Please confirm deployment.",
      createdAt: time,
      reportLastActiveAt: time,
    });
    const streamId = `stream:${stream.id}`;
    const threadId = `thread:${thread.entryId}`;
    const project = (items: StreamItem[], threadEntries: TopicThreadEntry[]) =>
      projectSubagentReports({
        serverId: "srv-local",
        items,
        threadEntries,
        resolvedReportIds: { [threadId]: true },
      });
    const streamRow = { id: streamId, sourceMessageId: messageId, hasWarning: true };
    const threadRow = { id: threadId, sourceMessageId: messageId, hasWarning: false };
    expect(project([], [thread])).toMatchObject([threadRow]);
    expect(project([stream], [])).toMatchObject([streamRow]);
    const both = project([stream], [thread]);
    expect(both).toMatchObject([streamRow, threadRow]);
    const lookup = buildSubagentReportCanonicalIdLookup(both);
    expect(lookup.byStreamItemId.get(stream.id)).toBe(streamId);
    expect(lookup.byThreadEntryId.get(thread.entryId)).toBe(threadId);
  });

  it("does not move read or resolved state to a same-source sibling as Timeline history loads", () => {
    const time = "2026-12-03T10:00:00.000Z";
    const stream = (id: string, seq: number) =>
      makeAgentReportToolCall({
        id,
        callId: "paseo-agent-message:shared",
        senderId: "child",
        reportKind: "confirmation",
        text: "Proceed?",
        timestampIso: time,
        reportLastActiveAt: time,
        epoch: "timeline",
        seq,
      });
    const first = stream("first", 10);
    const sibling = stream("sibling", 4);
    const thread = makeThreadReportEntry({
      entryId: "topic-record",
      seq: 3,
      sourceMessageId: "shared",
      topicKey: "task:bound",
      reportKind: "confirmation",
      authorAgentId: "child",
      text: "Proceed?",
      createdAt: time,
      reportLastActiveAt: time,
    });
    const project = (items: StreamItem[]) => {
      const legacyTuple = 'report:["srv-1","child","shared"]';
      return projectSubagentReports({
        serverId: "srv-1",
        items,
        threadEntries: [thread],
        readReportIds: { "stream:first": true, [legacyTuple]: true },
        resolvedReportIds: { "stream:first": true, [legacyTuple]: true },
      });
    };
    const handled = { id: "stream:first", isRead: true, isResolved: true, hasWarning: false };
    const unhandled = { isRead: false, isResolved: false, hasWarning: true };
    const olderRow = { ...unhandled, id: "stream:sibling" };
    const topicRow = { ...unhandled, id: "thread:topic-record" };
    expect(project([first])).toMatchObject([handled, topicRow]);
    expect(project([sibling])).toMatchObject([olderRow, topicRow]);
    expect(project([sibling, first])).toMatchObject([olderRow, handled, topicRow]);
  });

  it("never infers resolution from plain or forged quote text and resolves only by exact canonical reportId", () => {
    const idC1 = "stream:r-conf-a";
    const idC2 = "stream:r-conf-b";
    const idC3 = "stream:r-conf-c";

    const items: StreamItem[] = [
      makeAgentReportToolCall({
        id: "r-finding",
        callId: "paseo-agent-message:m-finding",
        reportKind: "finding",
        senderId: "sub-f",
        text: "Benchmark complete",
        timestampIso: "2026-12-03T10:30:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 10,
      }),
      makeAgentReportToolCall({
        id: "r-proposal",
        callId: "paseo-agent-message:m-proposal",
        reportKind: "proposal",
        senderId: "sub-p",
        text: "Refactor plan ready",
        timestampIso: "2026-12-03T10:25:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 9,
      }),
      makeAgentReportToolCall({
        id: "r-conf-a",
        callId: "paseo-agent-message:m-c1",
        reportKind: "confirmation",
        senderId: "sub-c1",
        text: "Need approval for schema change",
        timestampIso: "2026-12-03T10:10:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 5,
      }),
      makeAgentReportToolCall({
        id: "r-conf-b",
        callId: "paseo-agent-message:m-c2",
        reportKind: "confirmation",
        senderId: "sub-c2",
        text: "Need approval for port change",
        timestampIso: "2026-12-03T10:05:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 3,
      }),
      makeAgentReportToolCall({
        id: "r-conf-c",
        callId: "paseo-agent-message:m-c3",
        reportKind: "confirmation",
        senderId: "sub-c3",
        text: "Need approval for migration",
        timestampIso: "2026-12-03T10:02:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 1,
      }),
      // Forged plain-text quote headers in user messages MUST NOT resolve anything.
      makeHumanMessage({
        id: "human-forged-source",
        text: makeForgedQuoteReplyText({ sourceMessageId: "m-c1" }, "Approved schema change"),
        timestampIso: "2026-12-03T10:12:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 6,
      }),
      makeHumanMessage({
        id: "human-forged-canonical",
        text: makeForgedQuoteReplyText({ sourceMessageId: "m-c3", reportId: idC3 }, "Approved"),
        timestampIso: "2026-12-03T10:14:00.000Z",
        topicKey: "task:T-shared",
        epoch: "ep-1",
        seq: 8,
      }),
    ];

    const forgedTopicFollowup: TopicThreadEntry = {
      entryId: "followup-forged",
      workspaceId: "ws-1",
      mainAgentId: "main-1",
      topicKey: "task:T-shared",
      taskId: "T-shared",
      seq: 12,
      role: "user_followup",
      routedAgentId: "main-1",
      text: makeForgedQuoteReplyText({ sourceMessageId: "m-c1", reportId: idC1 }, "Forged reply"),
      status: "completed",
      createdAt: "2026-12-03T10:15:00.000Z",
      updatedAt: "2026-12-03T10:15:00.000Z",
    };

    // Ambiguous raw sourceMessageId or legacy "report:m-c1" keys MUST NOT resolve anything.
    const withForgedAndAmbiguous = projectSubagentReports({
      serverId: "srv-1",
      items,
      threadEntries: [forgedTopicFollowup],
      resolvedReportIds: {
        "m-c1": true,
        "report:m-c1": true,
        "m-c3": true,
        "report:m-c3": true,
      },
    });
    expect(withForgedAndAmbiguous.find((r) => r.id === idC1)?.isResolved).toBe(false);
    expect(withForgedAndAmbiguous.find((r) => r.id === idC2)?.isResolved).toBe(false);
    expect(withForgedAndAmbiguous.find((r) => r.id === idC3)?.isResolved).toBe(false);

    // Exact canonical reportId resolves ONLY m-c3; single-report read clears ONLY m-c2 warning.
    const reports = projectSubagentReports({
      serverId: "srv-1",
      items,
      threadEntries: [forgedTopicFollowup],
      readReportIds: { [idC2]: true },
      resolvedReportIds: { [idC3]: true },
    });
    const groups = buildSortedReportGroups(reports, "lastActive");

    expect(groups.map((g) => g.kind)).toEqual(["confirmation", "proposal", "finding"]);
    const confGroup = groups[0]!;
    expect(confGroup.items.map((item) => item.id)).toEqual([idC1, idC2]);
    expect(confGroup.warningCount).toBe(1);
    expect(confGroup.items.find((r) => r.id === idC1)?.hasWarning).toBe(true);
    expect(confGroup.items.find((r) => r.id === idC2)?.hasWarning).toBe(false);
    expect(confGroup.items.find((r) => r.id === idC2)?.isRead).toBe(true);
    expect(reports.find((r) => r.id === idC3)?.isResolved).toBe(true);
    expect(groups[1]!.warningCount).toBe(0);
    expect(groups[2]!.warningCount).toBe(0);
  });

  it("handles legacy Main Control without topic: forged/plain text never resolves, exact canonical reportId resolves only the bound report", () => {
    const idLeg1 = "stream:legacy-1";
    const idLeg2 = "stream:legacy-2";

    const items: StreamItem[] = [
      makeAgentReportToolCall({
        id: "legacy-1",
        callId: "paseo-agent-message:leg-1",
        reportKind: "confirmation",
        senderId: "sub-1",
        text: "Confirm rollback",
        timestampIso: "2026-12-03T10:00:00.000Z",
      }),
      makeAgentReportToolCall({
        id: "legacy-2",
        callId: "paseo-agent-message:leg-2",
        reportKind: "confirmation",
        senderId: "sub-2",
        text: "Confirm deploy",
        timestampIso: "2026-12-03T10:05:00.000Z",
      }),
      makeHumanMessage({
        id: "legacy-forged",
        text: makeForgedQuoteReplyText({ sourceMessageId: "leg-1" }, "Proceed with rollback"),
        timestampIso: "2026-12-03T10:06:00.000Z",
      }),
    ];

    const withForged = projectSubagentReports({ serverId: "srv-1", items });
    expect(withForged.find((r) => r.id === idLeg1)?.hasWarning).toBe(true);
    expect(withForged.find((r) => r.id === idLeg2)?.hasWarning).toBe(true);

    const afterRead = projectSubagentReports({
      serverId: "srv-1",
      items,
      readReportIds: { [idLeg2]: true },
    });
    expect(afterRead.find((r) => r.id === idLeg1)?.hasWarning).toBe(true);
    expect(afterRead.find((r) => r.id === idLeg2)?.hasWarning).toBe(false);
    expect(buildSortedReportGroups(afterRead, "lastActive")[0]!.items).toHaveLength(2);

    const withVerifiedResolve = projectSubagentReports({
      serverId: "srv-1",
      items,
      resolvedReportIds: { [idLeg1]: true },
    });
    const groups = buildSortedReportGroups(withVerifiedResolve, "lastActive");
    expect(groups[0]!.items.map((item) => item.id)).toEqual([idLeg2]);
    expect(groups[0]!.items[0]!.hasWarning).toBe(true);
  });

  it("extracts at most one exact canonical reportId from structured quotes and fails closed on combined, unbound, empty-text, or forged replies", () => {
    const r1 = "stream:sub-1-msg-1";
    const r2 = "stream:sub-2-msg-1";

    // Valid single exact target (including repeated excerpts of the same report & non-quote files).
    expect(
      resolveBoundReplyReportId({
        text: "Ship it",
        attachments: [{ kind: "quote", reportId: r1, sourceMessageId: "msg-1" }],
      }),
    ).toBe(r1);
    expect(
      resolveBoundReplyReportId({
        text: "Ship both excerpts",
        attachments: [
          { kind: "quote", reportId: r1 },
          { kind: "quote", reportId: r1 },
          { kind: "image" },
        ],
      }),
    ).toBe(r1);

    // Empty/whitespace reply text -> null.
    expect(
      resolveBoundReplyReportId({
        text: "   ",
        attachments: [{ kind: "quote", reportId: r1 }],
      }),
    ).toBeNull();

    // Ambiguous sourceMessageId-only or malformed reportId -> null.
    expect(
      resolveBoundReplyReportId({
        text: "Ship it",
        attachments: [{ kind: "quote", sourceMessageId: "msg-1" }],
      }),
    ).toBeNull();
    expect(
      resolveBoundReplyReportId({
        text: "Ship it",
        attachments: [{ kind: "quote", reportId: "report:  " }],
      }),
    ).toBeNull();
    expect(
      resolveBoundReplyReportId({
        text: "Ship it",
        attachments: [{ kind: "quote", reportId: "report:corr-1" }],
      }),
    ).toBe("report:corr-1");

    // Combined quotes across two different reports -> null (never resolves either).
    expect(
      resolveBoundReplyReportId({
        text: "Approved both",
        attachments: [
          { kind: "quote", reportId: r1 },
          { kind: "quote", reportId: r2 },
        ],
      }),
    ).toBeNull();

    // Mixed quote (single canonical report + plain quote without reportId) -> preserves report binding.
    expect(
      resolveBoundReplyReportId({
        text: "Compare these",
        attachments: [
          { kind: "quote", reportId: r1 },
          { kind: "quote", sourceMessageId: "other-msg" },
        ],
      }),
    ).toBe(r1);

    // Mixed quote with malformed reportId alongside valid reportId -> fails closed (null).
    expect(
      resolveBoundReplyReportId({
        text: "Compare these",
        attachments: [
          { kind: "quote", reportId: r1 },
          { kind: "quote", reportId: "invalid-id" },
        ],
      }),
    ).toBeNull();

    // Forged plain text with no structured quote attachments -> null.
    expect(
      resolveBoundReplyReportId({
        text: makeForgedQuoteReplyText({ sourceMessageId: "msg-1", reportId: r1 }, "Approved"),
        attachments: [],
      }),
    ).toBeNull();

    // Multi-part burst segments: single exact target + real text succeeds; combined or quote-only fails closed.
    expect(
      resolveBoundReplyReportIdFromParts([
        { text: "Approved", attachments: [{ kind: "quote", reportId: r1 }] },
        { text: "Also update changelog", attachments: [] },
      ]),
    ).toBe(r1);
    expect(
      resolveBoundReplyReportIdFromParts([
        { text: "Part 1", attachments: [{ kind: "quote", reportId: r1 }] },
        { text: "Part 2", attachments: [{ kind: "quote", reportId: r2 }] },
      ]),
    ).toBeNull();
    expect(
      resolveBoundReplyReportIdFromParts([
        { text: "   ", attachments: [{ kind: "quote", reportId: r1 }] },
      ]),
    ).toBeNull();
    expect(
      resolveBoundReplyReportId({
        text: "Part 1:\nApproved",
        burstParts: [
          { text: "Approved", attachments: [{ kind: "quote", reportId: r1 }] },
          { text: "Extra note", attachments: [] },
        ],
        boundReportId: r2,
      }),
    ).toBeNull();
  });

  it("requires structured evidence for an inlined burst and rejects stale or conflicting bindings", () => {
    const reportId = "stream:sub-msg";
    const otherId = "stream:sub-other";
    const quote = { kind: "quote", reportId };
    const otherQuote = { ...quote, reportId: otherId };
    const parts = [{ text: "Approve", attachments: [quote] }, { text: "Check logs" }];
    const text = "Part 1:\n> Confirmation\n\nApprove\n\nPart 2:\nCheck logs";
    const binding = createInlinedReportReplyBinding(text, parts);

    expect(resolveBoundReplyReportId({ text, boundReportId: binding })).toBe(reportId);
    expect(resolveBoundReplyReportId({ text, boundReportId: reportId })).toBeNull();
    expect(resolveBoundReplyReportId({ text: "New message", boundReportId: binding })).toBeNull();
    expect(
      resolveBoundReplyReportId({ text, attachments: [otherQuote], boundReportId: binding }),
    ).toBeNull();
    expect(
      resolveBoundReplyReportId({ text, attachments: [otherQuote], burstParts: parts }),
    ).toBeNull();
    expect(
      createInlinedReportReplyBinding(text, [...parts, { text: "", attachments: [otherQuote] }]),
    ).toBeUndefined();
  });

  it("keeps client-only reportId isolated from prompt text serialization while preserving quote routing", () => {
    const r1 = "stream:sub-1-msg-1";
    const r2 = "stream:sub-2-msg-2";

    const quote1 = createQuoteAttachment({
      id: "q-1",
      text: "Need schema confirmation",
      label: "Worker A",
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      sourceMessageId: "msg-1",
      reportId: r1,
    });
    expect(quote1.reportId).toBe(r1);

    // Wire/prompt text must NEVER contain client-only reportId.
    const promptWithSource = composePromptTextWithQuotes("Approved", [quote1], "with-source");
    expect(promptWithSource).not.toContain("reportId");
    expect(promptWithSource).not.toContain(r1);
    expect(promptWithSource).toContain('"topicKey":"task:T-1"');
    expect(promptWithSource).toContain('"sourceMessageId":"msg-1"');

    // Quote carrying ONLY client-only reportId formats as a plain blockquote (no empty JSON header).
    const reportIdOnlyQuote = createQuoteAttachment({
      id: "q-only",
      text: "Legacy report text",
      reportId: r1,
    });
    expect(composePromptTextWithQuotes("Approved", [reportIdOnlyQuote], "with-source")).toBe(
      "> Legacy report text\n\nApproved",
    );

    // Shared topic resolution preserves reportId ONLY when all excerpts agree on the same report.
    const sameTopicSameReport = resolveSharedQuoteTopic([
      quote1,
      { topicKey: "task:T-1", rootMessageId: "root-1", reportId: r1 },
    ]);
    expect(sameTopicSameReport?.reportId).toBe(r1);
    const sameTopicDifferentReports = resolveSharedQuoteTopic([
      quote1,
      { topicKey: "task:T-1", rootMessageId: "root-1", reportId: r2 },
    ]);
    expect(sameTopicDifferentReports?.topicKey).toBe("task:T-1");
    expect(sameTopicDifferentReports?.reportId).toBeUndefined();

    // Non-topic fallback quote source preserves reportId only when all rows match.
    expect(
      resolveReplyQuoteSource([
        { sourceTitle: "Worker A", reportId: r1 },
        { sourceTitle: "Worker A", reportId: r1 },
      ]),
    ).toEqual({ sourceTitle: "Worker A", reportId: r1 });
    expect(
      resolveReplyQuoteSource([
        { sourceTitle: "Worker A", reportId: r1 },
        { sourceTitle: "Worker A", reportId: r2 },
      ]),
    ).toEqual({ sourceTitle: "Worker A" });
  });

  it("sorts descending by lastActive vs created, paginates independently at 7/page, and clamps on bound resolution shrink (9 -> 8 -> 7)", () => {
    const items: StreamItem[] = Array.from({ length: 9 }, (_, index) =>
      makeAgentReportToolCall({
        id: `c-${index + 1}`,
        callId: `paseo-agent-message:mc-${index + 1}`,
        reportKind: "confirmation",
        senderId: `sub-${index + 1}`,
        text: `Confirmation ${index + 1}`,
        timestampIso: `2026-12-03T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
        reportCreatedAt: `2026-12-03T09:${String(50 - index).padStart(2, "0")}:00.000Z`,
        reportLastActiveAt: `2026-12-03T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
      }),
    );

    const id9 = "stream:c-9";
    const id8 = "stream:c-8";

    const projected9 = projectSubagentReports({ serverId: "srv-1", items });
    const byLastActive = buildSortedReportGroups(projected9, "lastActive");
    expect(byLastActive[0]!.items[0]!.streamItemId).toBe("c-9");

    const byCreated = buildSortedReportGroups(projected9, "created");
    expect(byCreated[0]!.items[0]!.streamItemId).toBe("c-1");

    const page1 = sliceReportGroupPage(byLastActive[0]!.items, 1, 7);
    expect(page1.items).toHaveLength(7);
    expect(page1.showPager).toBe(true);
    expect(page1.totalPages).toBe(2);

    const page2 = sliceReportGroupPage(byLastActive[0]!.items, 2, 7);
    expect(page2.items).toHaveLength(2);
    expect(page2.page).toBe(2);

    const projected8 = projectSubagentReports({
      serverId: "srv-1",
      items,
      resolvedReportIds: { [id9]: true },
    });
    const groups8 = buildSortedReportGroups(projected8, "lastActive");
    expect(groups8[0]!.items).toHaveLength(8);
    expect(clampReportGroupPages(groups8, { confirmation: 2 }, 7).confirmation).toBe(2);
    expect(sliceReportGroupPage(groups8[0]!.items, 2, 7).showPager).toBe(true);

    const projected7 = projectSubagentReports({
      serverId: "srv-1",
      items,
      resolvedReportIds: { [id9]: true, [id8]: true },
    });
    const groups7 = buildSortedReportGroups(projected7, "lastActive");
    expect(groups7[0]!.items).toHaveLength(7);
    expect(clampReportGroupPages(groups7, { confirmation: 2 }, 7).confirmation).toBe(1);
    expect(sliceReportGroupPage(groups7[0]!.items, 2, 7).showPager).toBe(false);

    const scopeKey = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    const store = useSubagentReportsStore.getState();
    store.setGroupPage(scopeKey, "confirmation", 2);
    store.setGroupPage(scopeKey, "proposal", 3);
    store.setSortBy(scopeKey, "created");
    expect(useSubagentReportsStore.getState().scopes[scopeKey]?.groupPages).toEqual({
      confirmation: 1,
      proposal: 1,
      finding: 1,
    });
  });

  it("docks across laptop (960/1120px) and ultra-wide (1280/1440px) panes, rejects narrow/compact/native panes, and computes non-overlapping gutters", () => {
    // Practical laptop wide widths (960px+, 1120px, 1280px, 1440px) dock across default/wide/full content widths.
    expect(
      canDockSubagentReportRail({
        panelWidth: SUBAGENT_REPORT_MIN_DOCK_AVAILABLE_WIDTH,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1120,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1120,
        contentMaxWidth: 1200,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1120,
        contentMaxWidth: undefined,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1280,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1440,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);

    // Truly narrow (< 960px available after right-edge outlineInset), compact, and native fall back to overflow drawer.
    expect(
      canDockSubagentReportRail({
        panelWidth: 959,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(false);
    expect(
      canDockSubagentReportRail({
        panelWidth: 760,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(false);
    expect(
      canDockSubagentReportRail({
        panelWidth: 980,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 24,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(false);
    expect(
      canDockSubagentReportRail({
        panelWidth: 984,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 24,
        isCompact: false,
        isNative: false,
      }),
    ).toBe(true);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1280,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: true,
        isNative: false,
      }),
    ).toBe(false);
    expect(
      canDockSubagentReportRail({
        panelWidth: 1280,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        outlineInset: 0,
        isCompact: false,
        isNative: true,
      }),
    ).toBe(false);

    // Adaptive rail width stays within [204, 224] (<= 228) and always sits flush at 12px on the left
    // because ChatOutlineRail now lives on the right edge.
    expect(resolveSubagentReportRailWidth(1120, 0)).toBe(SUBAGENT_REPORT_RAIL_MIN_WIDTH);
    expect(resolveSubagentReportRailWidth(1280, 0)).toBe(SUBAGENT_REPORT_RAIL_MIN_WIDTH);
    expect(resolveSubagentReportRailWidth(1440, 0)).toBe(SUBAGENT_REPORT_RAIL_MAX_WIDTH);
    expect(resolveSubagentReportRailLeft(0)).toBe(12);
    expect(resolveSubagentReportRailLeft(24)).toBe(12);

    // Empty reports reserve zero extra left inset.
    expect(
      resolveSubagentReportRailInset({
        docked: true,
        hasReports: false,
        outlineInset: 24,
        panelWidth: 1280,
      }),
    ).toBe(0);

    // Docked rail reserves railEnd on the left and baseGutter + outlineInset on the right so the
    // content column centers cleanly between the left docked rail and right outline rail without
    // overflowing the right edge across 1120px, 1280px, and 1440px.
    const railWidth1120 = resolveSubagentReportRailWidth(1120, 24);
    const railEnd1120 = resolveSubagentReportRailEnd(24, railWidth1120);
    const effectiveLeftInset1120 = resolveSubagentReportRailInset({
      docked: true,
      hasReports: true,
      outlineInset: 24,
      panelWidth: 1120,
    });
    expect(CHAT_COLUMN_BASE_GUTTER + effectiveLeftInset1120).toBe(railEnd1120);
    const gutters1120 = resolveSubagentReportContentGutters({
      docked: true,
      hasReports: true,
      panelWidth: 1120,
      contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
      outlineInset: 24,
    });
    expect(gutters1120).toEqual({
      paddingLeft: railEnd1120,
      paddingRight: CHAT_COLUMN_BASE_GUTTER + 24,
    });
    expect(1120 - gutters1120.paddingLeft - gutters1120.paddingRight).toBeGreaterThanOrEqual(
      DEFAULT_CONTENT_MAX_WIDTH,
    );

    const railEnd1280 = resolveSubagentReportRailEnd(24, resolveSubagentReportRailWidth(1280, 24));
    const gutters1280 = resolveSubagentReportContentGutters({
      docked: true,
      hasReports: true,
      panelWidth: 1280,
      contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
      outlineInset: 24,
    });
    expect(gutters1280).toEqual({
      paddingLeft: railEnd1280,
      paddingRight: CHAT_COLUMN_BASE_GUTTER + 24,
    });

    const railEnd1440 = resolveSubagentReportRailEnd(0, resolveSubagentReportRailWidth(1440, 0));
    const gutters1440 = resolveSubagentReportContentGutters({
      docked: true,
      hasReports: true,
      panelWidth: 1440,
      contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
      outlineInset: 0,
    });
    expect(gutters1440).toEqual({
      paddingLeft: railEnd1440,
      paddingRight: CHAT_COLUMN_BASE_GUTTER,
    });

    const webGutters1280 = resolveChatColumnGutters({
      gutter: CHAT_COLUMN_BASE_GUTTER,
      leftInset: resolveSubagentReportRailInset({
        docked: true,
        hasReports: true,
        outlineInset: 24,
        panelWidth: 1280,
      }),
      rightInset: 24,
      contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
    });
    expect(webGutters1280).toEqual({
      paddingLeft: railEnd1280,
      paddingRight: CHAT_COLUMN_BASE_GUTTER + 24,
    });

    const items: StreamItem[] = [
      makeAgentReportToolCall({
        id: "row-1",
        callId: "paseo-agent-message:m1",
        reportKind: "proposal",
        senderId: "sub-1",
        text: "First proposal",
        timestampIso: "2026-12-03T10:00:00.000Z",
      }),
      makeHumanMessage({
        id: "row-2",
        text: "Unrelated later message",
        timestampIso: "2026-12-03T10:01:00.000Z",
      }),
      makeAgentReportToolCall({
        id: "row-3",
        callId: "paseo-agent-message:m2",
        reportKind: "finding",
        senderId: "sub-2",
        text: "Final finding",
        timestampIso: "2026-12-03T10:02:00.000Z",
      }),
    ];
    const id1 = "stream:row-1";
    const id2 = "stream:row-3";
    const reports = projectSubagentReports({ serverId: "srv-1", items });
    const groups = buildSortedReportGroups(reports, "lastActive");

    expect(
      resolveVisibleReportIds({ visibleRowIds: ["row-2"], displayedRows: items, reports }),
    ).toEqual([]);
    expect(
      resolveVisibleReportIds({ visibleRowIds: ["row-2", "row-3"], displayedRows: items, reports }),
    ).toEqual([id2]);
    expect(
      resolveVisibleReportIds({
        visibleRowIds: ["row-1", "row-2", "row-3"],
        displayedRows: items,
        reports,
      }),
    ).toEqual([id1, id2]);
    expect(locateReportInGroups(groups, id2)?.kind).toBe("finding");
  });

  it("P1 #2 (planUnloadedTimelineSubagentReportJump): keeps Timeline active for unloaded correlated reports and preserves true Topic-only semantics", () => {
    const corrA = JSON.stringify(["srv-1", "sub-1", "corr-unloaded-a"]);

    expect(extractSubagentReportCorrelationId({ id: `report:${corrA}` })).toBe(corrA);
    expect(
      extractSubagentReportCorrelationId({
        id: "thread:entry-only",
        reportCorrelationId: undefined,
      }),
    ).toBeUndefined();

    // 1. Correlated dual-written report whose Timeline copy is on an unloaded history page:
    // directory only sees the Topic copy (no streamItemId, epoch/seq null). Must paginate older
    // Timeline history while available, and otherwise stay safely in Timeline (NEVER open_topic).
    const correlatedTopicCopyOnly = {
      id: `report:${corrA}`,
      reportCorrelationId: corrA,
      threadEntryId: "entry-dual-a",
      topicKey: "msg:root-1",
      rootMessageId: "root-1",
      epoch: null,
      seq: null,
    };
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: correlatedTopicCopyOnly,
        workspaceHasTopic: true,
        hasOlderTimeline: true,
        cursorFetchSettled: false,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "load_older_for_correlation", reportCorrelationId: corrA });
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: correlatedTopicCopyOnly,
        workspaceHasTopic: true,
        hasOlderTimeline: false,
        cursorFetchSettled: false,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "stay_timeline" });
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: correlatedTopicCopyOnly,
        workspaceHasTopic: true,
        hasOlderTimeline: true,
        cursorFetchSettled: false,
        olderHistoryExhausted: true,
      }),
    ).toEqual({ kind: "stay_timeline" });

    // 2. Explicit Timeline cursor fetches that cursor first, then stays safely in Timeline if settled.
    const cursorBearing = {
      id: `report:${corrA}`,
      reportCorrelationId: corrA,
      streamItemId: "stream-a",
      threadEntryId: "entry-dual-a",
      topicKey: "msg:root-1",
      epoch: "ep-1",
      seq: 5,
    };
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: cursorBearing,
        workspaceHasTopic: true,
        hasOlderTimeline: true,
        cursorFetchSettled: false,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "fetch_cursor", epoch: "ep-1", seq: 5 });
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: cursorBearing,
        workspaceHasTopic: true,
        hasOlderTimeline: true,
        cursorFetchSettled: true,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "stay_timeline" });

    // 3. Explicit Timeline row without cursor stays in Timeline.
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: {
          id: "stream:row-1",
          streamItemId: "row-1",
          topicKey: "msg:root-1",
          epoch: null,
          seq: null,
        },
        workspaceHasTopic: true,
        hasOlderTimeline: true,
        cursorFetchSettled: false,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "stay_timeline" });

    // 4. True Topic-only report (no reportCorrelationId, no stream row, no cursor) opens Topic
    // when workspaceHasTopic is true, and stays in Timeline on legacy non-topic workspaces.
    const trueTopicOnly = {
      id: "thread:entry-topic-only",
      threadEntryId: "entry-topic-only",
      topicKey: "msg:root-1",
      rootMessageId: "root-1",
      epoch: null,
      seq: null,
    };
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: trueTopicOnly,
        workspaceHasTopic: true,
        hasOlderTimeline: true,
        cursorFetchSettled: false,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "open_topic" });
    expect(
      planUnloadedTimelineSubagentReportJump({
        report: trueTopicOnly,
        workspaceHasTopic: false,
        hasOlderTimeline: false,
        cursorFetchSettled: false,
        olderHistoryExhausted: false,
      }),
    ).toEqual({ kind: "stay_timeline" });
  });

  it("projects two fixed directory tabs with combined proposal+finding sorting, read-vs-resolved confirmation semantics, and combined conclusion pagination clamping", () => {
    const cUnread = makeAgentReportToolCall({
      id: "tab-c-unread",
      callId: "paseo-agent-message:tc-1",
      reportKind: "confirmation",
      senderId: "sub-c1",
      text: "Need deploy approval",
      timestampIso: "2026-12-03T10:10:00.000Z",
      reportCreatedAt: "2026-12-03T09:10:00.000Z",
      reportLastActiveAt: "2026-12-03T10:10:00.000Z",
    });
    const cReadUnresolved = makeAgentReportToolCall({
      id: "tab-c-read",
      callId: "paseo-agent-message:tc-2",
      reportKind: "confirmation",
      senderId: "sub-c2",
      text: "Viewed but not yet replied",
      timestampIso: "2026-12-03T10:20:00.000Z",
      reportCreatedAt: "2026-12-03T09:05:00.000Z",
      reportLastActiveAt: "2026-12-03T10:20:00.000Z",
    });
    const cResolved = makeAgentReportToolCall({
      id: "tab-c-resolved",
      callId: "paseo-agent-message:tc-3",
      reportKind: "confirmation",
      senderId: "sub-c3",
      text: "Already confirmed via reply",
      timestampIso: "2026-12-03T10:30:00.000Z",
      reportCreatedAt: "2026-12-03T09:30:00.000Z",
      reportLastActiveAt: "2026-12-03T10:30:00.000Z",
    });
    const pMid = makeAgentReportToolCall({
      id: "tab-p-mid",
      callId: "paseo-agent-message:tp-1",
      reportKind: "proposal",
      senderId: "sub-p1",
      text: "Migration proposal",
      timestampIso: "2026-12-03T10:15:00.000Z",
      reportCreatedAt: "2026-12-03T09:50:00.000Z",
      reportLastActiveAt: "2026-12-03T10:15:00.000Z",
    });
    const fNewest = makeAgentReportToolCall({
      id: "tab-f-newest",
      callId: "paseo-agent-message:tf-1",
      reportKind: "finding",
      senderId: "sub-f1",
      text: "Root cause finding",
      timestampIso: "2026-12-03T10:25:00.000Z",
      reportCreatedAt: "2026-12-03T09:20:00.000Z",
      reportLastActiveAt: "2026-12-03T10:25:00.000Z",
    });
    const pOldest = makeAgentReportToolCall({
      id: "tab-p-oldest",
      callId: "paseo-agent-message:tp-2",
      reportKind: "proposal",
      senderId: "sub-p2",
      text: "Rollback proposal",
      timestampIso: "2026-12-03T10:05:00.000Z",
      reportCreatedAt: "2026-12-03T09:55:00.000Z",
      reportLastActiveAt: "2026-12-03T10:05:00.000Z",
    });

    const reports = projectSubagentReports({
      serverId: "srv-1",
      items: [cUnread, cReadUnresolved, cResolved, pMid, fNewest, pOldest],
      readReportIds: { "stream:tab-c-read": true },
      resolvedReportIds: { "stream:tab-c-resolved": true },
    });

    // Recent activity sort: confirmations keep read-but-unresolved item; conclusions interleave finding + proposal.
    const recentGroups = buildSortedReportGroups(reports, "lastActive");
    const recentTabs = buildDirectoryTabsFromGroups(recentGroups, "lastActive");
    expect(recentTabs.confirmations.items.map((item) => item.id)).toEqual([
      "stream:tab-c-read",
      "stream:tab-c-unread",
    ]);
    expect(recentTabs.confirmations.warningCount).toBe(1);
    expect(recentTabs.conclusions.items.map((item) => [item.id, item.reportKind])).toEqual([
      ["stream:tab-f-newest", "finding"],
      ["stream:tab-p-mid", "proposal"],
      ["stream:tab-p-oldest", "proposal"],
    ]);
    expect(recentTabs.conclusions.warningCount).toBe(0);

    // Created time sort re-orders both tabs cleanly.
    const createdGroups = buildSortedReportGroups(reports, "created");
    const createdTabs = buildDirectoryTabsFromGroups(createdGroups, "created");
    expect(createdTabs.confirmations.items.map((item) => item.id)).toEqual([
      "stream:tab-c-unread",
      "stream:tab-c-read",
    ]);
    expect(createdTabs.conclusions.items.map((item) => item.id)).toEqual([
      "stream:tab-p-oldest",
      "stream:tab-p-mid",
      "stream:tab-f-newest",
    ]);

    // Default tab selection chooses confirmations when non-empty, conclusions when confirmations empty,
    // and always respects explicit manual tab selection.
    expect(resolveDefaultDirectoryTab(recentTabs, null)).toBe("confirmations");
    expect(resolveDefaultDirectoryTab(recentTabs, "conclusions")).toBe("conclusions");
    const conclusionsOnlyTabs = buildDirectoryTabsFromGroups(
      recentGroups.filter((group) => group.kind !== "confirmation"),
      "lastActive",
    );
    expect(resolveDefaultDirectoryTab(conclusionsOnlyTabs, null)).toBe("conclusions");
    expect(resolveDefaultDirectoryTab(conclusionsOnlyTabs, "confirmations")).toBe("confirmations");

    // Combined conclusions pagination clamping allows page 2 when 5 proposals + 5 findings = 10 items at pageSize=7.
    const tenConclusionItems = Array.from({ length: 10 }, (_, index) =>
      makeAgentReportToolCall({
        id: `conc-${index + 1}`,
        callId: `paseo-agent-message:conc-${index + 1}`,
        reportKind: index < 5 ? "proposal" : "finding",
        senderId: `sub-${index + 1}`,
        text: `Conclusion item ${index + 1}`,
        timestampIso: `2026-12-03T10:${String(index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const tenConclusionGroups = buildSortedReportGroups(
      projectSubagentReports({ serverId: "srv-1", items: tenConclusionItems }),
      "lastActive",
    );
    expect(
      clampDirectoryGroupPages(
        tenConclusionGroups,
        { confirmation: 3, proposal: 2, finding: 2 },
        7,
      ),
    ).toEqual({
      confirmation: 1,
      proposal: 1,
      finding: 2,
    });
    expect(
      clampDirectoryGroupPages(
        tenConclusionGroups,
        { confirmation: 1, proposal: 1, finding: 5 },
        7,
      ),
    ).toEqual({
      confirmation: 1,
      proposal: 1,
      finding: 2,
    });
    // Legacy 2-arg call (before controller removes clamping) does not impose a fixed-7 cap.
    expect(
      clampDirectoryGroupPages(tenConclusionGroups, { confirmation: 1, proposal: 1, finding: 5 }),
    ).toEqual({
      confirmation: 1,
      proposal: 1,
      finding: 5,
    });
  });

  it("computes dynamic full-page capacity from viewport metrics, hides pager when all items fit, preserves 2-arg locateReportInGroups membership, and re-anchors pages on resize", () => {
    // Desktop pointer metrics: P=16 (8+8), G=2, R=44, F=24 (4px paddingTop + 20px pointer button).
    const desktopBase = { verticalPadding: 16, rowGap: 2, rowHeight: 44, pagerHeight: 24 };
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 379 })).toEqual({
      maxItemsWithoutPager: 7,
      pageSizeWithPager: 7,
    });
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 659 })).toEqual({
      maxItemsWithoutPager: 14,
      pageSizeWithPager: 13,
    });
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 909 })).toEqual({
      maxItemsWithoutPager: 19,
      pageSizeWithPager: 18,
    });

    // Exact tight boundaries: 3 rows without pager = 16 + 3*44 + 2*2 = 152; 3 rows + pager = 16 + 3*(44+2) + 24 = 178.
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 152 })).toEqual({
      maxItemsWithoutPager: 3,
      pageSizeWithPager: 2,
    });
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 151 })).toEqual({
      maxItemsWithoutPager: 2,
      pageSizeWithPager: 2,
    });
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 178 })).toEqual({
      maxItemsWithoutPager: 3,
      pageSizeWithPager: 3,
    });
    expect(resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 177 })).toEqual({
      maxItemsWithoutPager: 3,
      pageSizeWithPager: 2,
    });

    // Sub-pixel rounding floors safely and capacity equality ignores same-capacity pixel jitter.
    const cap659 = resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 659.9 });
    const cap650 = resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 650 });
    expect(cap659).toEqual({ maxItemsWithoutPager: 14, pageSizeWithPager: 13 });
    expect(
      areDynamicReportPageCapacitiesEqual(cap659, {
        maxItemsWithoutPager: 14,
        pageSizeWithPager: 13,
      }),
    ).toBe(true);
    expect(areDynamicReportPageCapacitiesEqual(cap659, cap650)).toBe(false);

    // Compact touch metrics: F=48 (4px paddingTop + 44px touch button).
    const compactBase = { verticalPadding: 16, rowGap: 2, rowHeight: 44, pagerHeight: 48 };
    expect(resolveDynamicReportPageCapacity({ ...compactBase, availableHeight: 395 })).toEqual({
      maxItemsWithoutPager: 8,
      pageSizeWithPager: 7,
    });
    expect(resolveDynamicReportPageCapacity({ ...compactBase, availableHeight: 500 })).toEqual({
      maxItemsWithoutPager: 10,
      pageSizeWithPager: 9,
    });

    // Tiny viewport clamps pageSizeWithPager to 1; single item never shows a pager.
    const tinyCap = resolveDynamicReportPageCapacity({ ...desktopBase, availableHeight: 40 });
    expect(tinyCap).toEqual({ maxItemsWithoutPager: 0, pageSizeWithPager: 1 });

    const twentyItems = Array.from({ length: 20 }, (_, index) =>
      makeAgentReportToolCall({
        id: `dyn-${index + 1}`,
        callId: `paseo-agent-message:dyn-${index + 1}`,
        reportKind: "finding",
        senderId: `sub-dyn-${index + 1}`,
        text: `Dynamic finding ${index + 1}`,
        timestampIso: `2026-12-03T10:${String(index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const twentyReports = buildSortedReportGroups(
      projectSubagentReports({ serverId: "srv-1", items: twentyItems }),
      "lastActive",
    )[0]!.items;

    // 1 item on tiny viewport -> no pager.
    const singleSlice = sliceDynamicReportPage(twentyReports.slice(0, 1), 3, tinyCap);
    expect(singleSlice).toMatchObject({ page: 1, totalPages: 1, showPager: false });
    expect(singleSlice.items).toHaveLength(1);

    // 14 items at H=659 (maxWithoutPager=14, pageSizeWithPager=13) -> fits WITHOUT pager!
    const fourteenSlice = sliceDynamicReportPage(twentyReports.slice(0, 14), 2, cap659);
    expect(fourteenSlice).toMatchObject({
      page: 1,
      totalPages: 1,
      startIndex: 0,
      endIndex: 14,
      total: 14,
      showPager: false,
    });

    // 15 items at H=659 -> shows pager with 13 on page 1, 2 on page 2.
    const fifteenP1 = sliceDynamicReportPage(twentyReports.slice(0, 15), 1, cap659);
    expect(fifteenP1).toMatchObject({
      page: 1,
      totalPages: 2,
      startIndex: 0,
      endIndex: 13,
      showPager: true,
    });
    const fifteenP2 = sliceDynamicReportPage(twentyReports.slice(0, 15), 2, cap659);
    expect(fifteenP2).toMatchObject({
      page: 2,
      totalPages: 2,
      startIndex: 13,
      endIndex: 15,
      showPager: true,
    });

    // Anchored resize: old page top item stays on the new page across shrink/grow; missing item falls back to old index.
    const anchorItem = twentyReports[12]!; // 13th item (0-based index 12)
    expect(
      resolveAnchoredDynamicReportPage({
        items: twentyReports,
        anchorReportId: anchorItem.id,
        anchorIndex: 12,
        capacity: { maxItemsWithoutPager: 10, pageSizeWithPager: 9 },
      }),
    ).toBe(2); // floor(12 / 9) + 1 = 2
    expect(
      resolveAnchoredDynamicReportPage({
        items: twentyReports,
        anchorReportId: anchorItem.id,
        anchorIndex: 12,
        capacity: { maxItemsWithoutPager: 6, pageSizeWithPager: 5 },
      }),
    ).toBe(3); // floor(12 / 5) + 1 = 3
    // Missing anchor falls back to original order index and clamps atomically.
    expect(
      resolveAnchoredDynamicReportPage({
        items: twentyReports.slice(0, 11),
        anchorReportId: "stream:deleted-report",
        anchorIndex: 15,
        capacity: { maxItemsWithoutPager: 6, pageSizeWithPager: 5 },
      }),
    ).toBe(3); // clamped index 10 -> floor(10 / 5) + 1 = 3 (totalPages = 3)
    // Fits without pager collapses to page 1.
    expect(
      resolveAnchoredDynamicReportPage({
        items: twentyReports.slice(0, 14),
        anchorReportId: anchorItem.id,
        anchorIndex: 12,
        capacity: cap659,
      }),
    ).toBe(1);

    // locateReportInGroups: 2-arg membership compat (no fixed-7 math) & 3-arg explicit pageSize.
    const twentyGroups = buildSortedReportGroups(
      projectSubagentReports({ serverId: "srv-1", items: twentyItems }),
      "lastActive",
    );
    expect(locateReportInGroups(twentyGroups, twentyReports[18]!.id)).toEqual({
      kind: "finding",
      page: 1,
      totalPages: 1,
      index: 18,
    });
    expect(locateReportInGroups(twentyGroups, twentyReports[18]!.id, 5)).toEqual({
      kind: "finding",
      page: 4,
      totalPages: 4,
      index: 18,
    });
    expect(locateReportInGroups(twentyGroups, "stream:missing")).toBeNull();
  });

  it("resolves web and native drawer stage geometry above the task bar across portrait, tablet, rotation, ultra-short, and no-task-bar viewports", () => {
    // Web 820x800 right drawer: hostBottom 668 - clearance 52 = 616 -> bottomInset 184.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 0,
        overlayBottom: 800,
        hostBottom: 668,
        bottomClearance: 52,
        compact: false,
      }),
    ).toEqual({ topInset: 0, bottomInset: 184, compactPanelHeight: null });

    // Web 390x800 phone bottom drawer: hostBottom 664 - clearance 48 = 616 -> height round(616 * 0.85) = 524.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 0,
        overlayBottom: 800,
        hostBottom: 664,
        bottomClearance: 48,
        compact: true,
      }),
    ).toEqual({ topInset: 0, bottomInset: 184, compactPanelHeight: 524 });

    // Native iPhone (393x852, notch top 59, hostBottom 653, clearance 48 -> safeBottomY 605):
    // topInset 59, bottomInset 247, availableHeight 546 -> compactPanelHeight round(546 * 0.85) = 464.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 59,
        overlayBottom: 852,
        hostBottom: 653,
        bottomClearance: 48,
        compact: true,
      }),
    ).toEqual({ topInset: 59, bottomInset: 247, compactPanelHeight: 464 });

    // Native tablet (820x1180, status bar 24, hostBottom 1048, clearance 52): right drawer below status bar & above task bar.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 24,
        overlayBottom: 1180,
        hostBottom: 1048,
        bottomClearance: 52,
        compact: false,
      }),
    ).toEqual({ topInset: 24, bottomInset: 184, compactPanelHeight: null });

    // Native landscape rotation (852x393, hostBottom 260, clearance 48): uses full 212px above task bar with zero overlap.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 0,
        overlayBottom: 393,
        hostBottom: 260,
        bottomClearance: 48,
        compact: true,
      }),
    ).toEqual({ topInset: 0, bottomInset: 181, compactPanelHeight: 212 });

    // Ultra-short viewport (390x240, hostBottom 120, clearance 48 -> safeBottomY 72):
    // never sacrifices task-bar zero overlap for a 120px floor.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 0,
        overlayBottom: 240,
        hostBottom: 120,
        bottomClearance: 48,
        compact: true,
      }),
    ).toEqual({ topInset: 0, bottomInset: 168, compactPanelHeight: 72 });

    // No composer / no task bar (full-height host, clearance 0): falls back to bottomInset 0.
    expect(
      resolveSubagentReportDrawerStageGeometry({
        overlayTop: 59,
        overlayBottom: 852,
        hostBottom: 852,
        bottomClearance: 0,
        compact: true,
      }),
    ).toEqual({ topInset: 59, bottomInset: 0, compactPanelHeight: null });
  });

  it("gates both directory enablement and raw-report hiding on the same subagentReportKinds capability", () => {
    expect(
      resolveSubagentReportDirectoryEnabled({
        enabled: true,
        serverId: "srv-legacy",
        workspaceId: "ws-no-topic",
        mainAgentId: "main-1",
        supportsSubagentReportKinds: false,
      }),
    ).toBe(false);
    expect(
      resolveSubagentReportDirectoryEnabled({
        enabled: true,
        serverId: "srv-modern",
        workspaceId: "ws-no-topic",
        mainAgentId: "main-1",
        supportsSubagentReportKinds: true,
      }),
    ).toBe(true);
    expect(
      resolveSubagentReportDirectoryEnabled({
        enabled: true,
        serverId: "srv-modern",
        workspaceId: "",
        mainAgentId: "main-1",
        supportsSubagentReportKinds: true,
      }),
    ).toBe(false);
    expect(
      resolveSubagentReportDirectoryEnabled({
        enabled: false,
        serverId: "srv-modern",
        workspaceId: "ws-no-topic",
        mainAgentId: "main-1",
        supportsSubagentReportKinds: true,
      }),
    ).toBe(false);
    expect(
      resolveSubagentReportDirectoryEnabled({
        enabled: true,
        serverId: "srv-entries-only",
        workspaceId: "ws-topic",
        mainAgentId: "main-1",
        supportsSubagentReportKinds: false,
        supportsWorkspaceTopicReadEntries: true,
      }),
    ).toBe(true);
  });

  it("projects authoritative main_output entries even when summary arrives before timeline rows, never marks raw subagent reports unread, and keeps viewed confirmations in Pending until reply resolves them", () => {
    const rawReport = makeAgentReportToolCall({
      id: "stream-raw-1",
      callId: "call-raw-1",
      reportKind: "finding",
      senderId: "sub-1",
      senderTitle: "Worker A",
      text: "Raw subagent finding",
      timestampIso: "2026-06-01T10:00:00.000Z",
      seq: 3,
    });

    const summary: WorkspaceTopicReadSummary = {
      epoch: "epoch-1",
      entries: [
        {
          entryId: "main-output:epoch-1:seq:10",
          kind: "confirmation",
          preview: "Confirmation: Approve production cutover?",
          timestampMs: Date.parse("2026-06-01T10:05:00.000Z"),
          seq: 10,
          messageId: "msg-confirm-10",
        },
        {
          entryId: "main-output:epoch-1:seq:12",
          kind: "proposal",
          preview: "Proposal: Roll out canary to 10%",
          timestampMs: Date.parse("2026-06-01T10:06:00.000Z"),
          seq: 12,
          messageId: "msg-proposal-12",
        },
        {
          entryId: "main-output:epoch-1:seq:14",
          kind: "finding",
          preview: "Finding: Cold history summary verified",
          timestampMs: Date.parse("2026-06-01T10:07:00.000Z"),
          seq: 14,
        },
      ],
      unreadEntryIds: ["main-output:epoch-1:seq:10", "main-output:epoch-1:seq:14"],
    };

    // Summary-first: timeline has only the raw subagent report (no main assistant messages yet).
    const projected = projectSubagentReports({
      serverId: "srv-1",
      mainAgentId: "main-1",
      items: [rawReport],
      topicReadSummary: summary,
      timelineEpoch: "epoch-1",
      fallbackMainControlTitle: "Main Control",
    });

    const rawEntry = projected.find((entry) => entry.entrySource === "subagent_report");
    expect(rawEntry).toBeDefined();
    expect(rawEntry?.isUnread).toBe(false);
    expect(rawEntry?.readEntryId).toBeUndefined();

    const confirmEntry = projected.find((entry) => entry.id === "main-output:epoch-1:seq:10");
    const proposalEntry = projected.find((entry) => entry.id === "main-output:epoch-1:seq:12");
    const findingEntry = projected.find((entry) => entry.id === "main-output:epoch-1:seq:14");
    expect(confirmEntry).toMatchObject({
      entrySource: "main_output",
      readEntryId: "main-output:epoch-1:seq:10",
      reportKind: "confirmation",
      isUnread: true,
      isRead: false,
      isResolved: false,
      hasWarning: true,
      epoch: "epoch-1",
      seq: 10,
      streamMessageId: "msg-confirm-10",
    });
    expect(proposalEntry).toMatchObject({
      entrySource: "main_output",
      readEntryId: "main-output:epoch-1:seq:12",
      reportKind: "proposal",
      isUnread: false,
      isRead: true,
    });
    expect(findingEntry).toMatchObject({
      entrySource: "main_output",
      readEntryId: "main-output:epoch-1:seq:14",
      reportKind: "finding",
      isUnread: true,
      isRead: false,
    });

    const groups = buildSortedReportGroups(projected, "lastActive");
    const tabs = buildDirectoryTabsFromGroups(groups, "lastActive");
    expect(tabs.confirmations.items.map((item) => item.id)).toEqual(["main-output:epoch-1:seq:10"]);
    expect(tabs.confirmations.unreadCount).toBe(1);
    expect(tabs.conclusions.unreadCount).toBe(1);

    expect(tabs.conclusions.items).toContain(rawEntry);
    const mainTabs = buildDirectoryTabsFromGroups(
      buildSortedReportGroups(projected, "lastActive", true),
      "lastActive",
    );
    expect(mainTabs.confirmations).toEqual(tabs.confirmations);
    expect(mainTabs.conclusions.items).toEqual([findingEntry, proposalEntry]);
    expect(mainTabs.conclusions.unreadCount).toBe(1);

    // Once the confirmation is marked read in the authoritative summary, its green dot clears
    // while it stays in the Pending (confirmations) tab until resolved by user reply.
    const viewedSummary: WorkspaceTopicReadSummary = {
      ...summary,
      unreadEntryIds: ["main-output:epoch-1:seq:14"],
    };
    const afterViewed = projectSubagentReports({
      serverId: "srv-1",
      mainAgentId: "main-1",
      items: [rawReport],
      topicReadSummary: viewedSummary,
      timelineEpoch: "epoch-1",
    });
    const viewedConfirm = afterViewed.find((entry) => entry.id === "main-output:epoch-1:seq:10");
    expect(viewedConfirm?.isUnread).toBe(false);
    expect(viewedConfirm?.isRead).toBe(true);
    expect(viewedConfirm?.isResolved).toBe(false);
    expect(viewedConfirm?.hasWarning).toBe(false);
    const tabsAfterView = buildDirectoryTabsFromGroups(
      buildSortedReportGroups(afterViewed, "lastActive"),
      "lastActive",
    );
    expect(tabsAfterView.confirmations.items.map((item) => item.id)).toEqual([
      "main-output:epoch-1:seq:10",
    ]);
    expect(tabsAfterView.confirmations.unreadCount).toBe(0);

    // Local client-only resolvedReportIds MUST NOT hide/resolve a server-backed main_output
    // confirmation (prevents single-window local bypass and two-window divergence).
    expect(isCanonicalSubagentReportId("main-output:epoch-1:seq:10")).toBe(true);
    expect(isMainOutputReportId("main-output:epoch-1:seq:10")).toBe(true);
    const windowAWithLocalBypass = projectSubagentReports({
      serverId: "srv-1",
      mainAgentId: "main-1",
      items: [rawReport],
      topicReadSummary: viewedSummary,
      timelineEpoch: "epoch-1",
      resolvedReportIds: { "main-output:epoch-1:seq:10": true },
    });
    const windowBWithoutLocal = projectSubagentReports({
      serverId: "srv-1",
      mainAgentId: "main-1",
      items: [rawReport],
      topicReadSummary: viewedSummary,
      timelineEpoch: "epoch-1",
    });
    expect(
      buildDirectoryTabsFromGroups(
        buildSortedReportGroups(windowAWithLocalBypass, "lastActive"),
        "lastActive",
      ).confirmations.items.map((item) => item.id),
    ).toEqual(["main-output:epoch-1:seq:10"]);
    expect(
      buildDirectoryTabsFromGroups(
        buildSortedReportGroups(windowBWithoutLocal, "lastActive"),
        "lastActive",
      ).confirmations.items.map((item) => item.id),
    ).toEqual(["main-output:epoch-1:seq:10"]);

    // Authoritative server resolved: true removes the confirmation from Pending across both windows.
    const resolvedFirstEntry: WorkspaceTopicReadOutputWithResolved = {
      ...viewedSummary.entries[0]!,
      resolved: true,
    };
    const serverResolvedSummary: WorkspaceTopicReadSummary = {
      ...viewedSummary,
      entries: [resolvedFirstEntry, ...viewedSummary.entries.slice(1)],
    };
    const windowAAfterServerResolve = projectSubagentReports({
      serverId: "srv-1",
      mainAgentId: "main-1",
      items: [rawReport],
      topicReadSummary: serverResolvedSummary,
      timelineEpoch: "epoch-1",
    });
    const windowBAfterServerResolve = projectSubagentReports({
      serverId: "srv-1",
      mainAgentId: "main-1",
      items: [rawReport],
      topicReadSummary: serverResolvedSummary,
      timelineEpoch: "epoch-1",
    });
    expect(
      buildDirectoryTabsFromGroups(
        buildSortedReportGroups(windowAAfterServerResolve, "lastActive"),
        "lastActive",
      ).confirmations.items,
    ).toEqual([]);
    expect(
      buildDirectoryTabsFromGroups(
        buildSortedReportGroups(windowBAfterServerResolve, "lastActive"),
        "lastActive",
      ).confirmations.items,
    ).toEqual([]);
  });

  it("keeps a formal reply unread across epoch rollover when progress shares its turn, preview and sequence", () => {
    const preview = "Finding: ".padEnd(320, "x");
    const timestamp = new Date("2026-06-01T10:10:00.000Z");
    const output = {
      entryId: "main-output:message:formal",
      kind: "finding" as const,
      preview,
      timestampMs: timestamp.getTime(),
      messageId: "formal",
      turnId: "same-turn",
      seq: 10,
    };
    const summary = { epoch: "old", entries: [output], unreadEntryIds: [output.entryId] };
    const progress: AssistantMessageItem = {
      kind: "assistant_message",
      id: "progress",
      messageId: "progress",
      text: preview,
      timestamp,
      turnId: output.turnId,
      timelineCursor: { epoch: "current", seq: 10 },
    };
    const exact = {
      ...progress,
      id: "formal",
      messageId: "formal",
      text: preview + " verified\n<!-- paseo-main-output:finding -->",
      timelineCursor: { epoch: "current", seq: 20 },
    };
    const input = {
      displayedRows: [progress, exact],
      topicReadSummary: summary,
      timelineEpoch: "current",
    };
    expect(
      resolveVisibleUnreadMainOutputEntries({ ...input, visibleRowIds: [progress.id] }),
    ).toEqual([]);
    expect(resolveVisibleUnreadMainOutputEntries({ ...input, visibleRowIds: [exact.id] })).toEqual([
      output,
    ]);
    // The host retains unprojected outputs after a partial refresh, with the new
    // summary epoch and no sequence. The preview and turn still match progress.
    const { seq: _oldSeq, ...retained } = output;
    const refreshed = {
      ...input,
      topicReadSummary: { ...summary, epoch: "current", entries: [retained] },
    };
    expect(
      resolveVisibleUnreadMainOutputEntries({
        ...refreshed,
        displayedRows: [progress],
        visibleRowIds: [progress.id],
      }),
    ).toEqual([]);
    expect(
      resolveVisibleUnreadMainOutputEntries({ ...refreshed, visibleRowIds: [exact.id] }),
    ).toEqual([retained]);
    expect(
      planMainOutputReportJump({
        report: projectSubagentReports({
          serverId: "server",
          mainAgentId: "main",
          items: [progress],
          topicReadSummary: refreshed.topicReadSummary,
          timelineEpoch: "current",
        })[0],
        items: [progress],
        timelineEpoch: "current",
        supportsTimelineLocate: true,
      }),
    ).toMatchObject({ status: "run", needsRemoteLocate: true, locateMessageId: "formal" });
    expect(
      resolveMainOutputTimelineAnchor({
        output: { ...output, messageId: undefined },
        summaryEpoch: "old",
        timelineEpoch: "current",
        items: [progress],
      }),
    ).toBeUndefined();
    const sameEpoch = { ...exact, timelineCursor: { epoch: "old", seq: 10 } };
    expect(
      resolveMainOutputTimelineAnchor({
        output: { ...output, messageId: undefined },
        summaryEpoch: "old",
        timelineEpoch: "old",
        items: [sameEpoch],
      }),
    ).toBe(sameEpoch);
  });

  it("binds main_output anchors, rejects canceled/raw/topic-root rows, plans exact jumps only, and resolves visible unread entries accurately", () => {
    const makeAssistant = (
      overrides: Partial<AssistantMessageItem> & { id: string },
    ): AssistantMessageItem => ({
      kind: "assistant_message",
      text: "Finding: Main conclusion",
      timestamp: new Date("2026-06-01T10:10:00.000Z"),
      ...overrides,
    });

    const topicRootPrompt: UserMessageItem = {
      kind: "user_message",
      id: "user-root-1",
      messageId: "root-msg-1",
      text: "Please check deployment",
      timestamp: new Date("2026-06-01T10:09:00.000Z"),
      timelineCursor: { epoch: "epoch-2", seq: 9 },
    };
    const rowSeqMatch = makeAssistant({
      id: "row-seq-10",
      text: "Confirmation: Deploy release?",
      timelineCursor: { epoch: "epoch-2", seq: 10 },
      messageId: "msg-10",
      turnId: "turn-10",
    });
    const rowWrongEpoch = makeAssistant({
      id: "row-old-epoch",
      text: "Confirmation: Deploy release?",
      timelineCursor: { epoch: "epoch-1", seq: 10 },
      messageId: "msg-10-old",
    });
    const rowCanceled = makeAssistant({
      id: "row-canceled",
      text: "Finding: Canceled output",
      timelineCursor: { epoch: "epoch-2", seq: 11 },
      messageId: "msg-11",
      turnCanceled: true,
    });
    const rowMessageMatch = makeAssistant({
      id: "row-msg-12",
      text: "Proposal: Use option B",
      timelineCursor: { epoch: "epoch-2", seq: 12 },
      messageId: "msg-12",
    });
    const rowTurnMatch = makeAssistant({
      id: "row-turn-13",
      text: "Finding: Turn-bound summary with unique text",
      timelineCursor: { epoch: "epoch-2", seq: 13 },
      turnId: "turn-13",
      timestamp: new Date("2026-06-01T10:13:00.000Z"),
    });
    const rowThreadReply = makeAssistant({
      id: "thread:te-reply-15",
      text: "Finding: Thread reply rendered directly",
      timelineCursor: { epoch: "epoch-2", seq: 15 },
      timestamp: new Date("2026-06-01T10:15:00.000Z"),
    });
    const rawSubagentRow = makeAgentReportToolCall({
      id: "row-raw-sub",
      callId: "call-raw-sub",
      reportKind: "finding",
      senderId: "sub-2",
      text: "Raw worker output",
      timestampIso: "2026-06-01T10:14:00.000Z",
      epoch: "epoch-2",
      seq: 14,
    });

    const displayedRows: StreamItem[] = [
      topicRootPrompt,
      rowWrongEpoch,
      rowSeqMatch,
      rowCanceled,
      rowMessageMatch,
      rowTurnMatch,
      rawSubagentRow,
      rowThreadReply,
    ];

    // Cross-epoch summary fails closed (returns undefined).
    expect(
      resolveMainOutputTimelineAnchor({
        output: {
          entryId: "main-output:epoch-1:seq:10",
          seq: 10,
        },
        summaryEpoch: "epoch-1",
        items: displayedRows,
        timelineEpoch: "epoch-2",
      }),
    ).toBeUndefined();

    // Canceled assistant row is never accepted as an anchor.
    expect(
      resolveMainOutputTimelineAnchor({
        output: {
          entryId: "main-output:epoch-2:seq:11",
          seq: 11,
          messageId: "msg-11",
        },
        summaryEpoch: "epoch-2",
        items: displayedRows,
        timelineEpoch: "epoch-2",
      }),
    ).toBeUndefined();

    const summary: WorkspaceTopicReadSummary = {
      epoch: "epoch-2",
      entries: [
        {
          entryId: "main-output:epoch-2:seq:10",
          kind: "confirmation",
          preview: "Confirmation: Deploy release?",
          timestampMs: Date.parse("2026-06-01T10:10:00.000Z"),
          seq: 10,
        },
        {
          entryId: "main-output:epoch-2:msg:msg-12",
          kind: "proposal",
          preview: "Proposal: Use option B",
          timestampMs: Date.parse("2026-06-01T10:12:00.000Z"),
          messageId: "msg-12",
        },
        {
          entryId: "main-output:epoch-2:turn:turn-13",
          kind: "finding",
          preview: "Finding: Turn-bound summary with unique text",
          timestampMs: Date.parse("2026-06-01T10:13:00.000Z"),
          turnId: "turn-13",
          seq: 13,
        },
        {
          entryId: "main-output:thread:te-reply-15",
          kind: "finding",
          preview: "Finding: Thread reply rendered directly",
          timestampMs: Date.parse("2026-06-01T10:15:00.000Z"),
          threadEntryId: "te-reply-15",
          topicKey: "msg:root-msg-1",
        },
        {
          entryId: "main-output:thread:te-unrendered-only",
          kind: "finding",
          preview: "Finding: Thread-only without rendered reply",
          timestampMs: Date.parse("2026-06-01T10:16:00.000Z"),
          threadEntryId: "te-unrendered-only",
          topicKey: "msg:root-msg-1",
        },
      ],
      unreadEntryIds: [
        "main-output:epoch-2:seq:10",
        "main-output:epoch-2:turn:turn-13",
        "main-output:thread:te-reply-15",
        "main-output:thread:te-unrendered-only",
      ],
    };

    // Topic root user_message alone NEVER triggers viewport unread resolution for thread-only or
    // unloaded entries.
    expect(
      resolveVisibleUnreadMainOutputEntries({
        visibleRowIds: ["user-root-1"],
        displayedRows,
        topicReadSummary: summary,
        timelineEpoch: "epoch-2",
      }),
    ).toEqual([]);

    // Only visible + unread current-epoch main_output entries are returned (msg-12 is read,
    // turn-13 is off-screen, raw-sub is not a main_output).
    const visible = resolveVisibleUnreadMainOutputEntries({
      visibleRowIds: ["row-seq-10", "row-msg-12", "row-raw-sub", "row-old-epoch"],
      displayedRows,
      topicReadSummary: summary,
      timelineEpoch: "epoch-2",
    });
    expect(visible.map((entry) => entry.entryId)).toEqual(["main-output:epoch-2:seq:10"]);

    // When turn-13 or rendered thread reply scrolls into view, they resolve accurately;
    // unrendered thread-only output stays excluded.
    const visibleTurnAndThread = resolveVisibleUnreadMainOutputEntries({
      visibleRowIds: ["row-turn-13", "thread:te-reply-15", "user-root-1"],
      displayedRows,
      topicReadSummary: summary,
      timelineEpoch: "epoch-2",
    });
    expect(visibleTurnAndThread.map((entry) => entry.entryId)).toEqual([
      "main-output:epoch-2:turn:turn-13",
      "main-output:thread:te-reply-15",
    ]);

    // P1 #4: Directory click jump planning for main_output:
    // 1. Topic-root-only (only rootMessageId/topicKey, no formal reply anchor) MUST reject (never mark read).
    expect(
      planMainOutputReportJump({
        report: {
          id: "main-output:thread:te-unrendered-only",
          epoch: null,
          seq: null,
          threadEntryId: "te-unrendered-only",
        },
        items: [topicRootPrompt],
        timelineEpoch: "epoch-2",
        supportsTimelineLocate: true,
      }),
    ).toEqual({ status: "reject" });

    // 2. Anchorless summary-only entry MUST reject (no silent mark_read_only).
    expect(
      planMainOutputReportJump({
        report: {
          id: "main-output:anchorless",
          epoch: null,
          seq: null,
        },
        items: displayedRows,
        timelineEpoch: "epoch-2",
        supportsTimelineLocate: true,
      }),
    ).toEqual({ status: "reject" });

    // 3. Exact loaded formal assistant reply lands directly and marks read on land.
    expect(
      planMainOutputReportJump({
        report: {
          id: "main-output:epoch-2:seq:10",
          epoch: "epoch-2",
          seq: 10,
        },
        items: displayedRows,
        timelineEpoch: "epoch-2",
        supportsTimelineLocate: true,
      }),
    ).toEqual({
      status: "run",
      needsRemoteLocate: false,
      resolvedLocalItemId: "row-seq-10",
      directAnchor: null,
      locateMessageId: null,
      markReadOnLand: true,
    });

    // 4. Unloaded formal reply with server (epoch, seq) fetches exact assistant_reply window.
    expect(
      planMainOutputReportJump({
        report: {
          id: "main-output:epoch-2:seq:99",
          epoch: "epoch-2",
          seq: 99,
        },
        items: displayedRows,
        timelineEpoch: "epoch-2",
        supportsTimelineLocate: true,
      }),
    ).toEqual({
      status: "run",
      needsRemoteLocate: true,
      resolvedLocalItemId: null,
      directAnchor: { epoch: "epoch-2", anchor: { kind: "assistant_reply", seq: 99 } },
      locateMessageId: null,
      markReadOnLand: true,
    });

    // 5. Unloaded formal reply with streamMessageId (no seq) locates strictly by messageId (no root prompt fallback).
    expect(
      planMainOutputReportJump({
        report: {
          id: "main-output:message:msg-unloaded",
          streamMessageId: "msg-unloaded",
          epoch: null,
          seq: null,
        },
        items: displayedRows,
        timelineEpoch: "epoch-2",
        supportsTimelineLocate: true,
      }),
    ).toEqual({
      status: "run",
      needsRemoteLocate: true,
      resolvedLocalItemId: null,
      directAnchor: null,
      locateMessageId: "msg-unloaded",
      markReadOnLand: true,
    });
  });
});

/** @vitest-environment jsdom */
import type {
  DaemonClient,
  TopicControlPermissionResponseState,
} from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlPermissionView,
  TopicControlSnapshot,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DisclosureRow } from "@/agent-stream/disclosure";
import type { StreamViewportHandle } from "@/agent-stream/strategy";
import { useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import type { TopicUnit } from "./model";
import {
  matchTopicControl,
  useTopicControlObservation,
  type TopicControlObservation,
} from "./topic-control-observation";
import { confirmDialog } from "@/utils/confirm-dialog";
import { TopicControlPermission } from "./topic-control-permission";
import {
  computeSeenTopicWatermark,
  resolveFlushableTaskId,
  TopicThreadCard,
} from "./topic-thread-card";

vi.mock("expo-router/react-navigation", async () => {
  const { createContext } = await import("react");
  return { NavigationContext: createContext(null), NavigationRouteContext: createContext(null) };
});

vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      key.includes("Confirm") ? [key, ...Object.values(values ?? {})].join(" ") : key,
    i18n: { resolvedLanguage: "en" },
  }),
}));

vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: vi.fn() }));

vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));

vi.mock("@/utils/app-visibility", () => ({
  getIsAppVisible: () => true,
  getIsAppActivelyVisible: () => true,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    testID,
  }: {
    children: ReactNode;
    onSelect?: () => void;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} onClick={onSelect}>
      {children}
    </button>
  ),
}));

beforeEach(() => {
  useTopicStreamViewStore.setState({
    expandedProcessByTopicKey: {},
    expandedHistoryByTopicKey: {},
    expandedConflictsByTopicKey: {},
    decisionDraftByTopicKey: {},
    decisionDraftMetaByTopicKey: {},
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function render(node: ReactNode) {
  const queryClient = new QueryClient();
  return renderComponent(node, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

function makeTopic(): TopicUnit {
  return {
    topicKey: "task:T-100",
    taskId: "T-100",
    rootItemId: "u-100",
    rootMessageId: "m-100",
    rootPrompt: {
      id: "u-100",
      messageId: "m-100",
      text: "Audit the WebSocket reconnect path",
      timestampMs: 1_700_000_000_000,
      seq: 1,
      epoch: "ep-1",
      item: null,
    },
    task: null,
    leadAgentId: "lead-ws",
    leadTitle: "Network Lead",
    processSteps: [
      {
        kind: "thought",
        id: "th-1",
        text: "Dispatching network specialist to inspect reconnect backoff",
        status: "ready",
        timestampMs: 1_700_000_001_000,
        item: {
          kind: "thought",
          id: "th-1",
          text: "Dispatching network specialist to inspect reconnect backoff",
          status: "ready",
          timestamp: new Date(1_700_000_001_000),
        },
      },
    ],
    replies: [
      {
        kind: "subagent_report",
        id: "rep-1",
        senderId: "lead-ws",
        senderTitle: "Network Lead",
        status: "completed",
        text: "Found missing jitter in reconnect backoff.",
        taskId: "T-100",
        epoch: "ep-1",
        seq: 2,
        timestampMs: 1_700_000_002_000,
        isUnread: true,
      },
      {
        kind: "main_conclusion",
        id: "mc-1",
        messageId: "mc-1",
        text: "Accepted jitter fix; ready for canary.",
        epoch: "ep-1",
        seq: 3,
        timestampMs: 1_700_000_003_000,
        isUnread: true,
        item: {
          kind: "assistant_message",
          id: "mc-1",
          messageId: "mc-1",
          text: "Accepted jitter fix; ready for canary.",
          timestamp: new Date(1_700_000_003_000),
        },
      },
    ],
    pendingInboxItems: [
      {
        agentId: "lead-ws",
        title: "Network Lead",
        event: "finished",
        reportStatus: "completed",
        taskId: "T-100",
      },
    ],
    linkedTodos: [],
    linkedDurableItems: [],
    linkedPermissions: [],
    fileConflicts: [],
    activeBlockingPrompt: null,
    unreadReplyCount: 2,
    firstUnreadReplyIndex: 0,
    isMarkedUnread: false,
    hasUnread: true,
    latestSeq: 3,
    latestTimestampMs: 1_700_000_003_000,
    latestEpoch: "ep-1",
    lifecycleStatus: "aggregating",
    retryCandidate: null,
  };
}

function createViewportRef(holdRow: StreamViewportHandle["holdRow"]) {
  return { current: { holdRow } as unknown as StreamViewportHandle };
}

it("renders user prompt first, toggles process via useDisclosureHold, flushes topic inbox, and opens lead beside", async () => {
  const holdRow = vi.fn((_rowId: string, apply: () => void) => apply());
  const viewportRef = createViewportRef(holdRow);
  const onAutoMarkRead = vi.fn();
  const onOpenAgentBeside = vi.fn();
  const onFlushTopicInbox = vi.fn();
  const onMarkTopicMode = vi.fn();
  const onSubmitDesktopReply = vi.fn(() => true);
  const onActivateCompactReply = vi.fn();
  const onConvertToTodo = vi.fn();
  const onToggleTodoStatus = vi.fn();
  const onEditTodo = vi.fn();
  const topic = makeTopic();

  render(
    <DisclosureRow rowId="topic-row" viewportRef={viewportRef}>
      <TopicThreadCard
        agentKey="srv-1:mc-1"
        topic={topic}
        isPaneFocused={false}
        isVisibleInViewport={true}
        onAutoMarkRead={onAutoMarkRead}
        onMarkTopicMode={onMarkTopicMode}
        onFlushTopicInbox={onFlushTopicInbox}
        onOpenAgentBeside={onOpenAgentBeside}
        onSubmitDesktopReply={onSubmitDesktopReply}
        onActivateCompactReply={onActivateCompactReply}
        onConvertToTodo={onConvertToTodo}
        onToggleTodoStatus={onToggleTodoStatus}
        onEditTodo={onEditTodo}
      />
    </DisclosureRow>,
  );

  expect(screen.getByTestId("topic-card-root-prompt").textContent).toBe(
    "Audit the WebSocket reconnect path",
  );
  expect(screen.queryByTestId("topic-reply-subagent-rep-1")).toBeNull();
  fireEvent.click(screen.getByTestId("topic-reports-toggle-task:T-100"));
  expect(holdRow).toHaveBeenCalledTimes(1);
  holdRow.mockClear();
  expect(screen.getByTestId("topic-new-replies-divider")).toBeTruthy();
  const reportText = await screen.findByText("Found missing jitter in reconnect backoff.");
  expect(screen.getByTestId("topic-reply-subagent-rep-1").contains(reportText)).toBe(true);
  expect(screen.queryByTestId("topic-process-steps-task:T-100")).toBeNull();

  fireEvent.click(screen.getByTestId("topic-process-toggle-task:T-100"));
  expect(holdRow).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("topic-process-steps-task:T-100").textContent).toContain(
    "Dispatching network specialist",
  );

  fireEvent.click(screen.getByTestId("topic-card-open-beside-task:T-100"));
  expect(onOpenAgentBeside).toHaveBeenCalledWith(
    expect.objectContaining({ targetAgentId: "lead-ws" }),
  );

  fireEvent.click(screen.getByTestId("topic-flush-inbox-task:T-100"));
  expect(onFlushTopicInbox).toHaveBeenCalledWith(topic);

  fireEvent.click(screen.getByTestId("topic-card-toggle-read-task:T-100"));
  expect(onMarkTopicMode).toHaveBeenCalledWith(topic, "read");

  fireEvent.click(screen.getByTestId("topic-card-convert-todo-task:T-100"));
  expect(onConvertToTodo).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Audit the WebSocket reconnect path" }),
  );
});

it("keeps unmeasured cards unread and only advances watermark to actually visible unread replies", () => {
  const topic = makeTopic();
  // Unmeasured viewport / card must never mark read.
  expect(
    computeSeenTopicWatermark({
      topic,
      viewportBounds: { scrollY: 0, height: 0, measured: false },
      cardLayout: null,
      railBodyOffsetY: 40,
      replyLayouts: new Map(),
    }),
  ).toBeNull();

  // Tall card where only rep-1 (seq 2) is inside viewport [0..300] and mc-1 (seq 3) is below fold at y=420.
  const partialSeen = computeSeenTopicWatermark({
    topic,
    viewportBounds: { scrollY: 0, height: 300, measured: true },
    cardLayout: { y: 20, height: 600 },
    railBodyOffsetY: 60,
    replyLayouts: new Map([
      ["rep-1", { y: 10, height: 100 }],
      ["mc-1", { y: 360, height: 120 }],
    ]),
  });
  expect(partialSeen).toEqual({
    seq: 2,
    timestampMs: 1_700_000_002_000,
    fallbackItemIds: ["rep-1"],
  });

  // Strict contiguous prefix: when earlier unread seq 5 is above viewport (unseen) and later
  // unread seq 6 is visible, MUST return null so seq 5 is NEVER swallowed by committing seq 6!
  const firstReply = topic.replies[0];
  const secondReply = topic.replies[1];
  if (firstReply?.kind !== "subagent_report" || secondReply?.kind !== "main_conclusion") {
    throw new Error("Expected subagent_report and main_conclusion fixture replies");
  }
  const scrolledPastEarlyTopic: TopicUnit = {
    ...topic,
    replies: [
      { ...firstReply, id: "rep-5", seq: 5, timestampMs: 1_700_000_005_000, isUnread: true },
      { ...secondReply, id: "mc-6", seq: 6, timestampMs: 1_700_000_006_000, isUnread: true },
    ],
    latestSeq: 6,
    latestTimestampMs: 1_700_000_006_000,
  };
  const skippedEarlier = computeSeenTopicWatermark({
    topic: scrolledPastEarlyTopic,
    viewportBounds: { scrollY: 300, height: 300, measured: true },
    cardLayout: { y: 0, height: 600 },
    railBodyOffsetY: 40,
    replyLayouts: new Map([
      // rep-5 sits at absY 40..140 (completely above scrollY 300 -> unseen!)
      ["rep-5", { y: 0, height: 100 }],
      // mc-6 sits at absY 340..440 (inside viewport 300..600 -> visible!)
      ["mc-6", { y: 300, height: 100 }],
    ]),
  });
  expect(skippedEarlier).toBeNull();

  const outOfSequence = computeSeenTopicWatermark({
    topic: {
      ...scrolledPastEarlyTopic,
      replies: [
        { ...secondReply, id: "mc-6", seq: 6, timestampMs: 1_700_000_005_000, isUnread: true },
        { ...firstReply, id: "rep-5", seq: 5, timestampMs: 1_700_000_006_000, isUnread: true },
      ],
    },
    viewportBounds: { scrollY: 0, height: 300, measured: true },
    cardLayout: { y: 0, height: 600 },
    railBodyOffsetY: 40,
    replyLayouts: new Map([
      ["mc-6", { y: 0, height: 100 }],
      ["rep-5", { y: 300, height: 100 }],
    ]),
  });
  expect(outOfSequence?.seq).toBeNull();
});

function makeTopicWithoutTask(): TopicUnit {
  return {
    ...makeTopic(),
    topicKey: "msg:m-no-task",
    taskId: undefined,
    pendingInboxItems: [{ agentId: "lead-ws", title: "Lead", event: "finished" }],
    lifecycleStatus: "interrupted",
    retryCandidate: { entryId: "retry-entry", text: "Retry original reply" },
  };
}

it("hides per-topic flush button when no concrete taskId exists and preserves draft on failed reply", async () => {
  const topicWithoutTask = makeTopicWithoutTask();
  expect(resolveFlushableTaskId(topicWithoutTask)).toBeNull();

  const onSubmitDesktopReply = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const onRetryTopic = vi.fn();
  render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicWithoutTask}
      isPaneFocused={false}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={onSubmitDesktopReply}
      onRetryTopic={onRetryTopic}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  // Flush button must NOT be rendered when taskId is absent (prevents accidental global flush).
  expect(screen.queryByTestId("topic-flush-inbox-msg:m-no-task")).toBeNull();

  fireEvent.click(screen.getByTestId("topic-card-retry-msg:m-no-task"));
  expect(onRetryTopic).toHaveBeenCalledExactlyOnceWith(topicWithoutTask, {
    entryId: "retry-entry",
    text: "Retry original reply",
  });
  expect(onSubmitDesktopReply).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId("topic-inline-reply-trigger-msg:m-no-task"));
  const input = screen.getByTestId("topic-inline-reply-input-msg:m-no-task");
  fireEvent.change(input, { target: { value: "Keep my draft on error" } });
  const sendBtn = screen.getByTestId("topic-inline-reply-send-msg:m-no-task");
  fireEvent.click(sendBtn);
  await vi.waitFor(() => {
    expect(onSubmitDesktopReply).toHaveBeenCalledTimes(1);
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
  });
  const firstClientMessageId = onSubmitDesktopReply.mock.calls[0]![3];
  expect(typeof firstClientMessageId).toBe("string");
  expect(firstClientMessageId.length).toBeGreaterThan(0);

  // Retrying the same draft reuses the EXACT SAME clientMessageId for server idempotency.
  fireEvent.click(sendBtn);
  await vi.waitFor(() => {
    expect(onSubmitDesktopReply).toHaveBeenCalledTimes(2);
  });
  expect(onSubmitDesktopReply.mock.calls[1]![3]).toBe(firstClientMessageId);
});

it("keeps a long report behind the reports disclosure and restores the opened group on remount", async () => {
  const longText = "Detailed analysis line. ".repeat(20).trimEnd();
  const topicWithLongReply: TopicUnit = {
    ...makeTopic(),
    replies: [
      {
        ...(makeTopic().replies[0] as Extract<
          TopicUnit["replies"][number],
          { kind: "subagent_report" }
        >),
        id: "rep-long",
        text: longText,
      },
    ],
  };
  const props = {
    agentKey: "srv-1:mc-1",
    topic: topicWithLongReply,
    isPaneFocused: false,
    onAutoMarkRead: vi.fn(),
    onMarkTopicMode: vi.fn(),
    onFlushTopicInbox: vi.fn(),
    onOpenAgentBeside: vi.fn(),
    onSubmitDesktopReply: vi.fn(() => true),
    onActivateCompactReply: vi.fn(),
    onConvertToTodo: vi.fn(),
    onToggleTodoStatus: vi.fn(),
    onEditTodo: vi.fn(),
  };

  const firstMount = render(<TopicThreadCard {...props} />);
  expect(screen.queryByTestId("topic-reply-subagent-rep-long")).toBeNull();
  fireEvent.click(screen.getByTestId("topic-reports-toggle-task:T-100"));
  expect(screen.queryByTestId("topic-reply-expand-rep-long")).toBeNull();
  expect(await screen.findByText(longText)).toBeTruthy();
  firstMount.unmount();

  render(<TopicThreadCard {...props} />);
  expect(await screen.findByText(longText)).toBeTruthy();
});

function makeTopicWithConflicts(): TopicUnit {
  return {
    ...makeTopic(),
    fileConflicts: [
      {
        path: "packages/app/src/panels/agent-panel.tsx",
        peers: [
          {
            taskId: "T-PEER-1",
            title: "Composer refactor",
            leadAgentId: "lead-ui",
            leadTitle: "UI Lead",
            status: "in_progress",
          },
        ],
      },
    ],
  };
}

function makeTopicWithQuestion(
  generation = "11111111-1111-4111-8111-111111111111",
  question = "Which transport?\n1. Keep WebSocket\n2. Switch to SSE",
): TopicUnit {
  return {
    ...makeTopic(),
    lifecycleStatus: "blocked",
    activeBlockingPrompt: {
      kind: "task_blocking_question",
      taskId: "T-100",
      question,
      blockingQuestionGeneration: generation,
      options: ["Keep WebSocket", "Switch to SSE"],
    },
  };
}

function makeTopicWithLegacyDurableItem(): TopicUnit {
  return {
    ...makeTopic(),
    lifecycleStatus: "blocked",
    activeBlockingPrompt: {
      kind: "durable_item",
      canDecideInTopic: false,
      item: {
        workspaceId: "ws-1",
        requestId: "dur-legacy",
        sourceAgentId: "lead-ws",
        sourceTurnId: "turn-old",
        kind: "decision",
        title: "Legacy unbound approval",
        summary: "Created before exact task binding existed",
        evidence: [],
        createdAt: "2026-06-01T00:00:00.000Z",
        revision: 1,
        status: "pending",
      },
    },
  };
}

function makeTopicWithDurableAndSilentReport(): TopicUnit {
  return {
    ...makeTopic(),
    lifecycleStatus: "blocked",
    replies: [
      {
        kind: "thread_entry",
        id: "thread:te-silent",
        entry: {
          entryId: "te-silent",
          workspaceId: "ws-1",
          mainAgentId: "mc-1",
          topicKey: "task:T-100",
          taskId: "T-100",
          role: "agent_reply",
          origin: "subagent_report",
          reportStatus: "completed",
          authorAgentId: "lead-ws",
          authorTitle: "Network Lead",
          routedAgentId: "lead-ws",
          text: "Silent report summary.",
          status: "completed",
          seq: 1,
          createdAt: new Date(1_700_000_005_000).toISOString(),
          updatedAt: new Date(1_700_000_005_000).toISOString(),
        },
        threadSeq: 1,
        seq: null,
        timestampMs: 1_700_000_005_000,
        isUnread: true,
      },
    ],
    activeBlockingPrompt: {
      kind: "durable_item",
      canDecideInTopic: true,
      item: {
        workspaceId: "ws-1",
        requestId: "dur-1",
        sourceAgentId: "lead-ws",
        sourceTurnId: "turn-1",
        taskId: "T-100",
        kind: "acceptance",
        title: "Accept reconnect fix",
        summary: "Verified backoff jitter tests",
        evidence: [{ type: "file", path: "reconnect.ts", fingerprint: "sha256:abc" }],
        createdAt: "2026-06-01T00:00:00.000Z",
        revision: 2,
        status: "pending",
      },
    },
  };
}

it("renders TopicConflictBanner, expands conflicting files via useDisclosureHold, and jumps to peer topic", () => {
  const holdRow = vi.fn((_rowId: string, apply: () => void) => apply());
  const viewportRef = createViewportRef(holdRow);
  const onJumpToPeerTopic = vi.fn();
  const topicWithConflicts = makeTopicWithConflicts();

  render(
    <DisclosureRow rowId="conflict-row" viewportRef={viewportRef}>
      <TopicThreadCard
        agentKey="srv-1:mc-1"
        topic={topicWithConflicts}
        isPaneFocused={false}
        onJumpToPeerTopic={onJumpToPeerTopic}
        onAutoMarkRead={vi.fn()}
        onMarkTopicMode={vi.fn()}
        onFlushTopicInbox={vi.fn()}
        onOpenAgentBeside={vi.fn()}
        onSubmitDesktopReply={vi.fn(() => true)}
        onActivateCompactReply={vi.fn()}
        onConvertToTodo={vi.fn()}
        onToggleTodoStatus={vi.fn()}
        onEditTodo={vi.fn()}
      />
    </DisclosureRow>,
  );

  expect(screen.getByTestId("topic-conflict-banner-task:T-100")).toBeTruthy();
  expect(screen.queryByTestId("topic-conflict-files-task:T-100")).toBeNull();

  fireEvent.click(screen.getByTestId("topic-conflict-toggle-task:T-100"));
  expect(holdRow).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("topic-conflict-files-task:T-100").textContent).toContain(
    "packages/app/src/panels/agent-panel.tsx",
  );

  fireEvent.click(screen.getByTestId("topic-conflict-jump-T-PEER-1"));
  expect(onJumpToPeerTopic).toHaveBeenCalledWith("T-PEER-1");
});

it("renders TopicDecisionSlot for blockingQuestion with quick options, preserves draft on failure, and degrades on legacy host", async () => {
  const topicWithQuestion = makeTopicWithQuestion();

  const legacyRender = render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicWithQuestion}
      isPaneFocused={false}
      supportsButlerV1={false}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );
  expect(screen.getByTestId("topic-decision-legacy-notice-task:T-100")).toBeTruthy();
  legacyRender.unmount();

  const onSubmitTopicDecision = vi
    .fn()
    .mockResolvedValueOnce({ outcome: "error" as const, message: "Temporary error" })
    .mockResolvedValueOnce({ outcome: "saved" as const });

  render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicWithQuestion}
      isPaneFocused={false}
      supportsButlerV1={true}
      onSubmitTopicDecision={onSubmitTopicDecision}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByTestId("topic-decision-option-0"));
  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));

  await vi.waitFor(() => {
    expect(onSubmitTopicDecision).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("topic-decision-feedback-task:T-100").textContent).toBe(
      "Temporary error",
    );
  });
  const firstClientMessageId = onSubmitTopicDecision.mock.calls[0]![0].clientMessageId;
  expect(onSubmitTopicDecision.mock.calls[0]![0]).toMatchObject({
    resolutionKind: "task_blocking_question",
    note: "Keep WebSocket",
  });

  // Draft preserved after error; retrying sends the exact same clientMessageId.
  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));
  await vi.waitFor(() => {
    expect(onSubmitTopicDecision).toHaveBeenCalledTimes(2);
  });
  expect(onSubmitTopicDecision.mock.calls[1]![0].clientMessageId).toBe(firstClientMessageId);
});

it("binds acceptance to the current delivery and keeps the note when the snapshot changes", async () => {
  const onSubmitTopicDecision = vi
    .fn()
    .mockResolvedValueOnce({ outcome: "evidenceStale" as const })
    .mockResolvedValueOnce({ outcome: "saved" as const });
  const onRefreshDurableItems = vi.fn();
  const onOpenAgentBeside = vi.fn();
  const topicWithDurableAndSilentReport = makeTopicWithDurableAndSilentReport();
  const activePrompt = topicWithDurableAndSilentReport.activeBlockingPrompt;
  if (activePrompt?.kind !== "durable_item") throw new Error("Expected an acceptance request");
  const oldItem = { ...activePrompt.item, requestId: "old-request", sourceTurnId: "old-turn" };
  const topicWithSupersededPrompt: TopicUnit = {
    ...topicWithDurableAndSilentReport,
    activeBlockingPrompt: { ...activePrompt, item: oldItem },
    linkedDurableItems: [oldItem, activePrompt.item],
  };
  const acceptance = {
    state: "awaiting_acceptance" as const,
    decisionItemId: "dur-1",
    decisionRevision: 2,
    delivery: {
      targetServerId: "srv-1",
      targetAgentId: "lead-ws",
      turnId: "turn-1",
      sessionGeneration: "session-1",
      evidenceId: "conclusion-1",
      evidenceRevision: 1,
    },
  };
  const current: TopicControlView = {
    scope: { workspaceId: "ws-1", mainAgentId: "mc-1", topicKey: "task:T-100" },
    revision: 3,
    delegations: [],
    inputs: [],
    permissions: [],
    milestones: [],
    reportCoverage: { revision: 1, required: 1, received: 1, reports: [] },
    acceptance,
  };

  const observeTestTopic = (control?: TopicControlView): TopicControlObservation | null =>
    control
      ? {
          topics: new Map([[control.scope.topicKey, control]]),
          access: "write",
          pending: new Set(),
          signal: new AbortController().signal,
        }
      : null;
  const renderCard = (controlEnabled: boolean, control?: TopicControlView) => {
    const observation = observeTestTopic(control);
    return (
      <TopicThreadCard
        agentKey="srv-1:mc-1"
        serverId="srv-1"
        workspaceId="ws-1"
        topic={controlEnabled ? topicWithSupersededPrompt : topicWithDurableAndSilentReport}
        controlEnabled={controlEnabled}
        control={control}
        controlObservation={observation}
        isPaneFocused={false}
        supportsButlerV1={true}
        durableItemsOnline={true}
        durableItemsConfirmed={true}
        onRefreshDurableItems={onRefreshDurableItems}
        onSubmitTopicDecision={onSubmitTopicDecision}
        onAutoMarkRead={vi.fn()}
        onMarkTopicMode={vi.fn()}
        onFlushTopicInbox={vi.fn()}
        onOpenAgentBeside={onOpenAgentBeside}
        onSubmitDesktopReply={vi.fn(() => true)}
        onActivateCompactReply={vi.fn()}
        onConvertToTodo={vi.fn()}
        onToggleTodoStatus={vi.fn()}
        onEditTodo={vi.fn()}
      />
    );
  };
  const view = render(renderCard(false));
  const approve = "topic-decision-action-approve-task:T-100";
  const note = "topic-decision-note-input-task:T-100";

  fireEvent.click(screen.getByTestId("topic-reports-toggle-task:T-100"));
  expect(screen.getByTestId("topic-reply-thread-te-silent").textContent).toContain(
    "Silent report summary.",
  );
  fireEvent.click(screen.getByTestId("topic-reply-open-beside-te-silent"));
  expect(onOpenAgentBeside).toHaveBeenCalledWith(
    expect.objectContaining({ targetAgentId: "lead-ws" }),
  );

  fireEvent.change(screen.getByTestId(note), {
    target: { value: "Please rebase first" },
  });
  view.rerender(renderCard(true));
  expect(screen.queryByTestId(approve)).toBeNull();
  for (const stale of [
    { ...acceptance, decisionItemId: "dur-2" },
    { ...acceptance, decisionRevision: 1 },
    { ...acceptance, delivery: { ...acceptance.delivery, turnId: "turn-2" } },
    { ...acceptance, state: "accepted" as const, resolvedAt: "2026-06-01T00:00:00.000Z" },
  ]) {
    view.rerender(renderCard(true, { ...current, acceptance: stale }));
    expect(screen.queryByTestId(approve)).toBeNull();
  }
  expect(onSubmitTopicDecision).not.toHaveBeenCalled();
  view.rerender(renderCard(true, current));
  expect((screen.getByTestId(note) as HTMLInputElement).value).toBe("Please rebase first");
  fireEvent.click(screen.getByTestId(approve));

  await vi.waitFor(() => {
    expect(screen.getByTestId("topic-decision-refresh-task:T-100")).toBeTruthy();
    expect(
      (screen.getByTestId("topic-decision-action-approve-task:T-100") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
  fireEvent.click(screen.getByTestId("topic-decision-refresh-task:T-100"));
  expect(onRefreshDurableItems).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByTestId("topic-decision-action-request_changes-task:T-100"));
  await vi.waitFor(() => {
    expect(onSubmitTopicDecision).toHaveBeenCalledTimes(2);
  });
  expect(onSubmitTopicDecision.mock.calls[1]![0]).toMatchObject({
    resolutionKind: "durable_item",
    durableItem: { requestId: "dur-1", revision: 2, sourceTurnId: "turn-1" },
    decision: "request_changes",
    note: "Please rebase first",
  });
});

it("forwards expectedBlockingQuestionGeneration, preserves draft on stale_blocking_question, and retries against refreshed generation", async () => {
  const gen1 = "11111111-1111-4111-8111-111111111111";
  const gen2 = "22222222-2222-4222-8222-222222222222";
  const onSubmitTopicDecision = vi
    .fn()
    .mockResolvedValueOnce({ outcome: "staleBlockingQuestion" as const })
    .mockResolvedValueOnce({ outcome: "saved" as const });
  const topicV1 = makeTopicWithQuestion(gen1, "Question v1?");
  const topicV2 = makeTopicWithQuestion(gen2, "Question v2 updated?");

  const view = render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicV1}
      isPaneFocused={false}
      supportsButlerV1={true}
      onSubmitTopicDecision={onSubmitTopicDecision}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  fireEvent.change(screen.getByTestId("topic-decision-input-task:T-100"), {
    target: { value: "Use option 1" },
  });
  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));

  await vi.waitFor(() => {
    expect(screen.getByTestId("topic-decision-feedback-task:T-100").textContent).toBe(
      "topicWorkbench.topicStream.decisionBlockingQuestionStale",
    );
  });
  expect(onSubmitTopicDecision.mock.calls[0]![0]).toMatchObject({
    resolutionKind: "task_blocking_question",
    expectedBlockingQuestionGeneration: gen1,
    note: "Use option 1",
  });
  // Draft must remain preserved in store after stale rejection.
  expect(useTopicStreamViewStore.getState().decisionDraftByTopicKey["srv-1:mc-1\0task:T-100"]).toBe(
    "Use option 1",
  );

  // Re-render with server-refreshed generation v2 and submit again -> sends new generation & fresh clientMessageId.
  view.rerender(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicV2}
      isPaneFocused={false}
      supportsButlerV1={true}
      onSubmitTopicDecision={onSubmitTopicDecision}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  expect(screen.getByTestId("topic-decision-question-task:T-100").textContent).toBe(
    "Question v2 updated?",
  );
  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));
  await vi.waitFor(() => {
    expect(onSubmitTopicDecision).toHaveBeenCalledTimes(2);
  });
  expect(onSubmitTopicDecision.mock.calls[1]![0]).toMatchObject({
    expectedBlockingQuestionGeneration: gen2,
    note: "Use option 1",
  });
  expect(onSubmitTopicDecision.mock.calls[1]![0].clientMessageId).not.toBe(
    onSubmitTopicDecision.mock.calls[0]![0].clientMessageId,
  );
});

it("shows legacy decision details when no submission handler is available", () => {
  const legacyTopic = makeTopicWithLegacyDurableItem();

  render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={legacyTopic}
      isPaneFocused={false}
      supportsButlerV1={true}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  expect(screen.queryByTestId("topic-decision-action-approve-task:T-100")).toBeNull();
  expect(screen.getByTestId("topic-decision-slot-task:T-100").textContent).toContain(
    "Legacy unbound approval",
  );
});

it("preserves original generation across unmount/remount on desktop and never downgrades when stale response lacks a next generation", async () => {
  const gen1 = "11111111-1111-4111-8111-111111111111";
  const gen2 = "22222222-2222-4222-8222-222222222222";
  const onSubmitTopicDecision = vi
    .fn()
    .mockResolvedValueOnce({
      outcome: "staleBlockingQuestion" as const,
      hasLatestTask: true,
      latestBlockingQuestionGeneration: undefined,
    })
    .mockResolvedValueOnce({
      outcome: "staleBlockingQuestion" as const,
      hasLatestTask: true,
      latestBlockingQuestionGeneration: gen2,
    })
    .mockResolvedValueOnce({ outcome: "saved" as const });

  const topicV1 = makeTopicWithQuestion(gen1, "Question v1?");
  const topicV2 = makeTopicWithQuestion(gen2, "Question v2 updated?");

  const firstRender = render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicV1}
      isPaneFocused={false}
      supportsButlerV1={true}
      onSubmitTopicDecision={onSubmitTopicDecision}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  fireEvent.change(screen.getByTestId("topic-decision-input-task:T-100"), {
    target: { value: "Answer written under v1" },
  });
  firstRender.unmount();

  // Remount with v2 without user editing the persisted draft -> must still send v1!
  render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicV2}
      isPaneFocused={false}
      supportsButlerV1={true}
      onSubmitTopicDecision={onSubmitTopicDecision}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));
  await vi.waitFor(() => expect(onSubmitTopicDecision).toHaveBeenCalledTimes(1));
  expect(onSubmitTopicDecision.mock.calls[0]![0]).toMatchObject({
    expectedBlockingQuestionGeneration: gen1,
    note: "Answer written under v1",
  });

  // First stale response carried hasLatestTask: true without a new generation -> must NOT downgrade
  // to versionless or auto-adopt gen2; retrying still sends gen1!
  await vi.waitFor(() => {
    expect(screen.getByTestId("topic-decision-feedback-task:T-100").textContent).toBe(
      "topicWorkbench.topicStream.decisionBlockingQuestionStale",
    );
  });
  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));
  await vi.waitFor(() => expect(onSubmitTopicDecision).toHaveBeenCalledTimes(2));
  expect(onSubmitTopicDecision.mock.calls[1]![0]).toMatchObject({
    expectedBlockingQuestionGeneration: gen1,
    note: "Answer written under v1",
  });

  // Second stale response carried valid latestBlockingQuestionGeneration: gen2 -> wait for
  // submission to settle and confirm next submit uses gen2 with a fresh clientMessageId.
  await vi.waitFor(() => {
    expect(
      (screen.getByTestId("topic-decision-submit-task:T-100") as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      useTopicStreamViewStore.getState().decisionDraftMetaByTopicKey["srv-1:mc-1\0task:T-100"]
        ?.blockingQuestionGeneration,
    ).toBe(gen2);
  });
  fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-100"));
  await vi.waitFor(() => expect(onSubmitTopicDecision).toHaveBeenCalledTimes(3));
  expect(onSubmitTopicDecision.mock.calls[2]![0]).toMatchObject({
    expectedBlockingQuestionGeneration: gen2,
    note: "Answer written under v1",
  });
  expect(onSubmitTopicDecision.mock.calls[2]![0].clientMessageId).not.toBe(
    onSubmitTopicDecision.mock.calls[1]![0].clientMessageId,
  );
});

function makeRedirectedTopic(): TopicUnit {
  return {
    ...makeTopic(),
    topicKey: "msg:m-follow-1",
    taskId: undefined,
    rootItemId: "u-follow-1",
    rootMessageId: "m-follow-1",
    replies: [],
    processSteps: [],
    hasUnread: false,
    unreadReplyCount: 0,
    lifecycleStatus: null,
    redirectedTo: {
      topicKey: "task:T-100",
      taskId: "T-100",
      rootMessageId: "m-100",
      title: "Audit the WebSocket reconnect path",
      mode: "attach",
    },
  };
}

function makeAttributedTopic(): TopicUnit {
  const base = makeTopic();
  return {
    ...base,
    replies: [
      ...base.replies,
      {
        kind: "attributed_user_message",
        id: "attributed:u-follow-1",
        sourceMessageId: "m-follow-1",
        mode: "merge",
        attributedFromTopicKey: "msg:m-follow-1",
        text: "Also verify reconnect backoff ceiling",
        epoch: "ep-1",
        seq: 4,
        timestampMs: 1_700_000_004_000,
        isUnread: false,
        item: {
          kind: "user_message",
          id: "u-follow-1",
          messageId: "m-follow-1",
          text: "Also verify reconnect backoff ceiling",
          timestamp: new Date(1_700_000_004_000),
        },
      },
    ],
  };
}

it("renders a compact redirect strip for attributed topics and jumps to target on click", () => {
  const onJumpToTopic = vi.fn();
  const redirectedTopic = makeRedirectedTopic();

  render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={redirectedTopic}
      isPaneFocused={false}
      onJumpToTopic={onJumpToTopic}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  expect(screen.getByTestId("topic-redirect-card-msg:m-follow-1")).toBeTruthy();
  expect(screen.queryByTestId("topic-thread-card-msg:m-follow-1")).toBeNull();
  fireEvent.click(screen.getByTestId("topic-redirect-jump-msg:m-follow-1"));
  expect(onJumpToTopic).toHaveBeenCalledWith(redirectedTopic.redirectedTo);
});

it("renders attributed user messages inside the target topic card", () => {
  const topicWithAttributed = makeAttributedTopic();

  render(
    <TopicThreadCard
      agentKey="srv-1:mc-1"
      topic={topicWithAttributed}
      isPaneFocused={false}
      onAutoMarkRead={vi.fn()}
      onMarkTopicMode={vi.fn()}
      onFlushTopicInbox={vi.fn()}
      onOpenAgentBeside={vi.fn()}
      onSubmitDesktopReply={vi.fn(() => true)}
      onActivateCompactReply={vi.fn()}
      onConvertToTodo={vi.fn()}
      onToggleTodoStatus={vi.fn()}
      onEditTodo={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByTestId(`topic-activity-toggle-${topicWithAttributed.topicKey}`));
  const attributedRow = screen.getByTestId("topic-reply-attributed-attributed:u-follow-1");
  expect(attributedRow.textContent).toContain("Also verify reconnect backoff ceiling");
  expect(attributedRow.textContent).toContain("topicWorkbench.topicStream.mergedMessageLabel");
});

it("withdraws the permission controls after the host expires this exact request", async () => {
  const approved = vi.fn().mockResolvedValue({ result: { status: "stale" } });
  const shared = (): TopicControlPermissionResponseState | null => null;
  const client = {
    getWorkspaceTopicPermissionResponseState: shared,
    observeWorkspaceTopicPermissionResponse: vi.fn(() => () => {}),
    respondToWorkspaceTopicPermission: approved,
  } as unknown as DaemonClient;
  const scope = { workspaceId: "ws", mainAgentId: "main", topicKey: "msg:B", rootMessageId: "B" };
  const turn = {
    targetServerId: "host",
    targetAgentId: "agent",
    turnId: "run-B",
    sessionGeneration: "session-B",
  };
  const permission: TopicControlPermissionView = {
    visibility: "actionable",
    state: "pending",
    turn,
    delegationId: "delegation-B",
    sourceRequestId: "request-B",
    revision: 4,
    requestedAt: "2026-11-27T03:00:00Z",
    request: {
      id: "request-B",
      provider: "codex",
      kind: "tool",
      name: "Read files",
      title: "Read files for B",
    },
    actions: [{ id: "accept", label: "Allow once", behavior: "allow", scope: "request" }],
  };
  const renderProps = { client, scope, permission, refresh: vi.fn(), openSource: vi.fn() };
  render(<TopicControlPermission {...renderProps} />);
  fireEvent.click(screen.getByTestId("permission-request-accept"));
  expect(await screen.findByText("topicWorkbench.control.permissionState.expired")).toBeTruthy();
  expect(screen.queryByTestId("permission-request-accept")).toBeNull();
  expect(screen.queryByText("Read files for B")).toBeNull();
  expect(approved).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      ...scope,
      ...turn,
      delegationId: "delegation-B",
      sourceRequestId: "request-B",
      actionId: "accept",
      expectedRevision: 4,
    }),
  );
});

const controlTopic = makeTopic();
const controlScope = {
  workspaceId: "ws",
  mainAgentId: "mc-1",
  topicKey: controlTopic.topicKey,
  taskId: controlTopic.taskId,
  rootMessageId: controlTopic.rootMessageId,
};
const controlTurn = {
  targetServerId: "srv-1",
  targetAgentId: controlScope.mainAgentId,
  turnId: "current-turn",
  sessionGeneration: "current-session",
};
const pinnedRef = { ...controlTurn, evidenceId: "pinned-A", evidenceRevision: 4 };
const controlDelegation = {
  delegationId: "A",
  recipient: controlTurn,
  turn: controlTurn,
  state: "running" as const,
};
const controlCardProps: ComponentProps<typeof TopicThreadCard> = {
  agentKey: "srv-1:mc-1",
  topic: controlTopic,
  isPaneFocused: true,
  controlEnabled: true,
  onAutoMarkRead: vi.fn(),
  onMarkTopicMode: vi.fn(),
  onFlushTopicInbox: vi.fn(),
  onOpenAgentBeside: vi.fn(),
  onSubmitDesktopReply: vi.fn(() => true),
  onActivateCompactReply: vi.fn(),
  onConvertToTodo: vi.fn(),
  onToggleTodoStatus: vi.fn(),
  onEditTodo: vi.fn(),
};
const action: TopicControlPermissionView = {
  visibility: "actionable",
  state: "pending",
  turn: controlTurn,
  delegationId: "A",
  sourceRequestId: "request-A",
  revision: 4,
  requestedAt: "2026-11-27T03:00:00Z",
  request: {
    id: "request-A",
    provider: "codex",
    kind: "tool",
    name: "Read",
    title: "Private approval A",
  },
  actions: [{ id: "accept", label: "Allow once", behavior: "allow", scope: "request" }],
};
const controlView: TopicControlView = {
  scope: controlScope,
  revision: 4,
  delegations: [
    {
      ...controlDelegation,
      conclusion: {
        resultKind: "report_summary",
        turn: controlTurn,
        delegationId: "A",
        evidenceRef: pinnedRef,
        preview: "Same round summary A",
        verificationGaps: ["Unverified on device"],
      },
    },
  ],
  permissions: [action],
  inputs: [],
  reportCoverage: { revision: 4, required: 0, received: 0, reports: [] },
  milestones: [],
  acceptance: {
    state: "accepted",
    decisionItemId: "decision-A",
    decisionRevision: 1,
    delivery: pinnedRef,
    resolvedAt: "2026-11-27T03:00:00Z",
  },
};

function makeControlFeed() {
  type Subscription = ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>;
  type Listener = Parameters<Subscription["subscribe"]>[0];
  const ready = Promise.withResolvers<Awaited<Subscription["ready"]>>();
  let subscriptionId: Subscription["subscriptionId"] = null;
  let listener!: Listener;
  const remote = {
    workspaceId: controlScope.workspaceId,
    mainAgentId: controlScope.mainAgentId,
    subscriptionId: "sub",
    snapshotEpoch: "ep",
  };
  const payload = (revision: number, topics: TopicControlView[] = [controlView]) => {
    const snapshot: TopicControlSnapshot = { ...remote, revision, topics, nextCursor: null };
    return { requestId: "list", result: { status: "ok" as const, snapshot } };
  };
  const list = vi
    .fn()
    .mockResolvedValueOnce(payload(4))
    .mockResolvedValueOnce(payload(5, [{ ...controlView, revision: 5 }]));
  const evidencePage = {
    result: {
      status: "ok" as const,
      scope: controlScope,
      delegationId: "A",
      evidenceRef: pinnedRef,
      content: { kind: "body" as const, text: "Pinned evidence body A" },
      nextCursor: "page-2",
    },
  };
  const evidence = vi.fn().mockResolvedValueOnce(evidencePage);
  const client = {
    subscribeWorkspaceTopicControl: (): Subscription => ({
      get subscriptionId() {
        return subscriptionId;
      },
      ready: ready.promise,
      subscribe: (input: Listener) => {
        listener = input;
        return vi.fn();
      },
      release: vi.fn().mockResolvedValue(undefined),
    }),
    listWorkspaceTopicControl: list,
    getWorkspaceTopicControlEvidence: evidence,
    resolveWorkspaceTopicControlTarget: vi.fn().mockResolvedValue({ result: { status: "denied" } }),
    getWorkspaceTopicPermissionResponseState: () => null,
    observeWorkspaceTopicPermissionResponse: vi.fn(() => () => {}),
  } as unknown as DaemonClient;
  return {
    client,
    evidence,
    evidencePage,
    list,
    payload,
    acknowledge: () => {
      const snapshot = {
        ...remote,
        revision: 4,
        active: true,
        status: "ok",
        access: "write",
      } as const;
      subscriptionId = snapshot.subscriptionId;
      listener.snapshot(snapshot);
      ready.resolve(snapshot);
    },
    update: (topicKey: string, revision: number, change: object) =>
      listener.update({
        type: "workspace.topic.control.updated",
        payload: { ...remote, topicKey, revision, change },
      } as Parameters<Listener["update"]>[0]),
  };
}

function ObservedControlCard({ client }: { client: DaemonClient }) {
  const { view, refresh } = useTopicControlObservation(client, "ws", "mc-1", true);
  return (
    <TopicThreadCard
      {...controlCardProps}
      controlClient={client}
      control={matchTopicControl(view?.topics ?? null, controlTopic)}
      controlObservation={view}
      refreshControl={refresh}
    />
  );
}

it("keeps A's pinned evidence through B's refresh and clears old reads on lower-revision access changes", async () => {
  const feed = makeControlFeed();
  const laterSnapshot = Promise.withResolvers<ReturnType<typeof feed.payload>>();
  const readOnlySnapshot = Promise.withResolvers<ReturnType<typeof feed.payload>>();
  const laterEvidence = Promise.withResolvers<typeof feed.evidencePage>();
  feed.list
    .mockReturnValueOnce(laterSnapshot.promise)
    .mockReturnValueOnce(readOnlySnapshot.promise);
  feed.evidence.mockReturnValueOnce(laterEvidence.promise);
  render(<ObservedControlCard client={feed.client} />);
  act(() => feed.acknowledge());
  expect(await screen.findByText("Same round summary A")).toBeTruthy();
  expect(screen.getByTestId("topic-conclusions-toggle-task:T-100")).toBeTruthy();
  expect(screen.queryByText("topicWorkbench.control.currentConclusion")).toBeNull();
  expect(screen.getByTestId("permission-request-accept")).toBeTruthy();
  fireEvent.click(screen.getByText("topicWorkbench.control.evidenceVersion"));
  expect(await screen.findByText("Pinned evidence body A")).toBeTruthy();

  act(() => feed.update("B", 5, { kind: "refresh" }));
  await waitFor(() => expect(feed.list).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Pinned evidence body A")).toBeTruthy();
  expect(feed.evidence).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByText("topicWorkbench.control.loadMore"));
  expect(feed.evidence).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...pinnedRef, cursor: "page-2" }),
  );
  act(() => feed.update(controlScope.topicKey, 6, { kind: "refresh" }));
  await act(async () => {
    feed.update("*", 1, { kind: "access_changed", access: "read_only" });
    laterSnapshot.resolve(feed.payload(7));
    laterEvidence.resolve({
      result: { ...feed.evidencePage.result, content: { kind: "body", text: "Late private page" } },
    });
  });
  expect(screen.queryByTestId("topic-control-evidence-sheet")).toBeNull();
  expect(screen.queryByTestId("permission-request-accept")).toBeNull();
  expect(screen.queryByText("Same round summary A")).toBeNull();
  expect(screen.queryByText("Late private page")).toBeNull();

  await act(async () => readOnlySnapshot.resolve(feed.payload(6)));
  expect(await screen.findByText("Same round summary A")).toBeTruthy();
  expect(screen.queryByTestId("permission-request-accept")).toBeNull();

  feed.evidence.mockResolvedValueOnce(feed.evidencePage);
  fireEvent.click(screen.getByText("topicWorkbench.control.evidenceVersion"));
  expect(await screen.findByText("Pinned evidence body A")).toBeTruthy();
  act(() => feed.update("*", 0, { kind: "access_changed", access: "none" }));
  expect(screen.queryByTestId("topic-control-evidence-sheet")).toBeNull();
  expect(screen.queryByText("Same round summary A")).toBeNull();
  expect(feed.list).toHaveBeenCalledTimes(4);
});

const runningCorrectionView = { ...controlView, permissions: [] };
const changedCorrectionView = {
  ...runningCorrectionView,
  delegations: [{ ...controlDelegation, turn: { ...controlTurn, turnId: "replacement" } }],
};
it.each(["confirmed", "changed while confirming"])(
  "keeps the failed correction and checks the exact queued operation before interrupting when %s",
  async (scenario) => {
    const confirm = vi.mocked(confirmDialog);
    confirm.mockResolvedValueOnce(false);
    const confirmation = Promise.withResolvers<boolean>();
    confirm.mockReturnValueOnce(confirmation.promise);
    const resolve = vi.fn(async ({ intent }: { intent: string }) => ({
      result: {
        status: "resolved",
        scope: controlScope,
        recipient: controlTurn,
        turn: controlTurn,
        delegationId: "A",
        routeRevision: "verified",
        allowedIntents: [intent],
      },
    }));
    const admitted = Promise.withResolvers<void>();
    const send = vi.fn(async (input: { intent: string; clientMessageId: string }) => {
      if (input.intent === "steer") return { result: { status: "steer_unavailable" } };
      if (input.intent === "queue") await admitted.promise;
      return {
        result: {
          status: "accepted",
          receipt: {
            operationId: "original-queue-operation",
            clientMessageId: input.clientMessageId,
            delegationId: "A",
            recipient: controlTurn,
            deliveryState: "queued",
          },
        },
      };
    });
    const client = {
      resolveWorkspaceTopicControlTarget: resolve,
      sendWorkspaceTopicControlInput: send,
    } as unknown as DaemonClient;
    const props = { ...controlCardProps, controlClient: client, refreshControl: vi.fn() };
    const signal = new AbortController().signal;
    const observation = (pending: boolean): TopicControlObservation => ({
      access: "write",
      topics: null,
      signal,
      pending: new Set(pending ? [controlScope.topicKey] : []),
    });
    const cardWith = (control: TopicControlView, controlObservation: TopicControlObservation) => (
      <TopicThreadCard {...props} control={control} controlObservation={controlObservation} />
    );
    const card = render(cardWith(runningCorrectionView, observation(false)));
    fireEvent.click(screen.getByText("topicWorkbench.control.steer"));
    const draft = await screen.findByPlaceholderText(
      "topicWorkbench.control.correctionPlaceholder",
    );
    fireEvent.change(draft, { target: { value: "Check the trace first" } });
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "topicWorkbench.control.steer" }));
    const upgrade = await within(sheet).findByText("topicWorkbench.control.queueThenInterrupt");
    expect(within(sheet).getByText("topicWorkbench.control.queueCorrection")).toBeTruthy();
    expect(draft).toHaveProperty("value", "Check the trace first");

    await act(async () => fireEvent.click(upgrade));
    expect(send).toHaveBeenCalledOnce();
    expect(draft).toHaveProperty("value", "Check the trace first");

    fireEvent.click(upgrade);
    expect(confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(
          /queueThenInterruptConfirm.*Audit the WebSocket reconnect path.*mc-1.*srv-1.*current-turn/,
        ),
      }),
    );
    expect(send).toHaveBeenCalledOnce();
    if (scenario === "changed while confirming") {
      card.rerender(cardWith(changedCorrectionView, observation(false)));
      await act(async () => confirmation.resolve(true));
      expect(send).toHaveBeenCalledOnce();
      expect(draft).toHaveProperty("value", "Check the trace first");
    } else {
      await act(async () => confirmation.resolve(true));
      expect(send.mock.calls.map(([request]) => request.intent)).toEqual(["steer", "queue"]);
      card.rerender(cardWith(runningCorrectionView, observation(true)));
      expect(screen.queryByText("topicWorkbench.control.queueThenInterrupt")).toBeTruthy();
      await act(async () => admitted.resolve());
      expect(send.mock.calls.map(([request]) => request.intent)).toEqual([
        "steer",
        "queue",
        "interrupt_confirmed",
      ]);
      expect(send).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          ...controlScope,
          intent: "queue",
          text: "Check the trace first",
        }),
      );
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ...controlScope,
          intent: "interrupt_confirmed",
          queuedOperationId: "original-queue-operation",
          expectedTurnId: controlTurn.turnId,
          expectedSessionGeneration: controlTurn.sessionGeneration,
        }),
      );
    }
  },
);

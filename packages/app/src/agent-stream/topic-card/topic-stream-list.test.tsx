/** @vitest-environment jsdom */
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type { MainControlAutopilotState } from "@getpaseo/client";
import { MainControlAutopilotRequestError } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicThreadEntry,
  WorkspaceDurableItem,
  WorkspaceTaskSummary,
} from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSidebarAttention } from "@/components/sidebar/sidebar-unread-conclusions";
import { applyWorkspaceTasksUpdateToCache } from "@/composer/workspace-task-ledger/query";
import { queryClient as sharedQueryClient } from "@/data/query-client";
import { durableItemsQueryKey } from "@/durable-items/queries";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { submitActiveTopicReply } from "./submit-topic-reply";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { encodeImages } from "@/utils/encode-images";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicAgentKey,
  buildTopicReplyDraftKey,
  useTopicStreamViewStore,
} from "@/stores/topic-stream-view-store";
import {
  buildSubagentReportScopeKey,
  projectSubagentReports,
  useSubagentReportsStore,
} from "../subagent-reports";
import {
  cancelPendingTopicReportHighlight,
  consumePendingTopicReportHighlight,
  registerPendingTopicReportHighlight,
} from "../subagent-reports/use-subagent-reports-controller";
import {
  createTopicMessageJumpStore,
  TopicMessageJumpProvider,
} from "@/agent-stream/topic-message-jump-store";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import {
  applyTopicAnchorToCache,
  workspaceTopicAnchorsQueryKey,
  workspaceTopicEntriesQueryKey,
} from "@/topic-threads/queries";
import type { StreamItem } from "@/types/stream";
import { classifyTopicCardReplies, projectTopicUnits, type TopicUnit } from "./model";
import { computeSeenTopicWatermark } from "./topic-thread-card";
import {
  ATTENTION_JUMP_OVERALL_DEADLINE_MS,
  buildTopicJumpHighlightTarget,
  canHandoffUntopicedReportToTimeline,
  findTopicReplyForAttention,
  findUniqueReplyForSubagentReport,
  isNativeWindowRectVisibleInViewport,
  type NativeScrollSignals,
  type NativeWindowRect,
  pendingHighlightMatchesTopicReveal,
  resolveHiddenReportTopicTarget,
  resolveTopicTargetForSubagentReport,
  startNativeAttentionReveal,
  topicMatchesScrollTarget,
  TopicStreamList,
  useTopicStreamMarkAllRead,
} from "./topic-stream-list";

vi.mock("expo-router/react-navigation", async () => {
  const { createContext } = await import("react");
  return { NavigationContext: createContext(null), NavigationRouteContext: createContext(null) };
});

vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: "en" } }),
}));

let mockIsCompactFormFactor = false;

vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => mockIsCompactFormFactor,
}));

vi.mock("@/utils/app-visibility", () => ({
  getIsAppVisible: () => true,
  getIsAppActivelyVisible: () => true,
  getIsAppActivelyFocused: () => true,
  subscribeAppActiveFocus: () => () => {},
}));

vi.mock("@/utils/encode-images", () => ({
  encodeImages: vi.fn(async () => []),
}));

vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent: vi.fn(),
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

const SERVER_ID = "srv-list-1";
const WORKSPACE_ID = "ws-list-1";
const MAIN_AGENT_ID = "mc-list-1";

function seedSession(options: {
  supportsTopicThreads: boolean;
  supportsTopicReadState: boolean;
  supportsAutopilot?: boolean;
  supportsButlerV1?: boolean;
  supportsTaskLedger?: boolean;
  supportsDurableItems?: boolean;
  requiresAttention?: boolean;
  workspaceDirectory?: string;
}) {
  const agents = new Map([
    [
      MAIN_AGENT_ID,
      {
        id: MAIN_AGENT_ID,
        workspaceId: WORKSPACE_ID,
        parentAgentId: null,
        title: "Main Control",
        status: "idle",
        requiresAttention: options.requiresAttention ?? false,
        attentionReason: options.requiresAttention ? "finished" : null,
        labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
        updatedAt: new Date(5_000),
      },
    ],
    [
      "lead-1",
      {
        id: "lead-1",
        workspaceId: WORKSPACE_ID,
        parentAgentId: MAIN_AGENT_ID,
        title: "Backend Lead",
        status: "idle",
        updatedAt: new Date(5_000),
      },
    ],
  ]);

  useSessionStore.setState({
    sessions: {
      [SERVER_ID]: {
        agents,
        agentDetails: new Map(),
        agentAuthoritativeHistoryApplied: new Map([[MAIN_AGENT_ID, true]]),
        agentTimelineCursor: new Map([[MAIN_AGENT_ID, { epoch: "ep-1", startSeq: 1, endSeq: 10 }]]),
        agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, false]]),
        agentTimelineHasNewer: new Map([[MAIN_AGENT_ID, false]]),
        agentStreamHead: new Map(),
        agentStreamTail: new Map(),
        agentTimelineOlderFetchInFlight: new Map(),
        queuedMessages: new Map(),
        pendingPermissions: new Map(),
        workspaces: new Map(
          options.workspaceDirectory
            ? [
                [
                  WORKSPACE_ID,
                  {
                    workspaceId: WORKSPACE_ID,
                    workspaceDirectory: options.workspaceDirectory,
                  },
                ],
              ]
            : [],
        ),
        serverInfo: {
          features: {
            workspaceTopicThreads: options.supportsTopicThreads,
            workspaceTopicReadState: options.supportsTopicReadState,
            mainControlAutopilot: options.supportsAutopilot,
            workspaceTaskLedger: options.supportsTaskLedger ?? false,
            workspaceDurableItemsV1: options.supportsDurableItems ?? false,
            workspaceTodos: false,
            ...(options.supportsButlerV1 !== undefined
              ? { workspaceButlerV1: options.supportsButlerV1 }
              : {}),
          },
        },
      },
    } as never,
  });
}

function makeStreamItems(): StreamItem[] {
  return [
    {
      kind: "user_message",
      id: "u-1",
      messageId: "m-1",
      text: "Check API latency spike",
      timestamp: new Date(1_000),
      timelineCursor: { epoch: "ep-1", seq: 1 },
    },
    {
      kind: "assistant_message",
      id: "a-1",
      messageId: "a-1",
      text: "Investigating now",
      timestamp: new Date(2_000),
      timelineCursor: { epoch: "ep-1", seq: 2 },
    },
  ];
}

function makePaneContextValue(): PaneContextValue {
  return {
    host: "main",
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    tabId: "tab-1",
    target: { kind: "agent", agentId: MAIN_AGENT_ID },
    openTab: vi.fn(),
    openPreferredTarget: vi.fn(),
    closeCurrentTab: vi.fn(),
    retargetCurrentTab: vi.fn(),
    setCurrentTabState: vi.fn(),
    openFileInWorkspace: vi.fn(),
    openImportSheet: vi.fn(),
  };
}

function openTopic(topicKey: string) {
  fireEvent.click(screen.getByTestId(`topic-overview-row-${topicKey}`));
}
function closeTopic() {
  fireEvent.click(screen.getByTestId("topic-detail-back"));
}

describe("TopicStreamList & read-watermark integration", () => {
  beforeEach(() => {
    mockIsCompactFormFactor = false;
    useTopicStreamViewStore.setState({
      viewModeByAgentKey: {},
      archivedTopicsByScope: {},
      archivedOnlyByScope: {},
      unreadOnlyByAgentKey: {},
      expandedProcessByTopicKey: {},
      expandedHistoryByTopicKey: {},
      expandedConflictsByTopicKey: {},
      decisionDraftByTopicKey: {},
      decisionDraftMetaByTopicKey: {},
      durableDecisionIntents: {},
      inlineReplyDrafts: {},
      activeReplyTopicByAgentKey: {},
      pendingScrollTopicByAgentKey: {},
      returnTopicAnchorByAgentKey: {},
      todoEditorRequest: null,
    });
    sharedQueryClient.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps a topic brake pending until the host confirms and rereads after reconnect", async () => {
    seedSession({
      supportsTopicThreads: false,
      supportsTopicReadState: false,
      supportsAutopilot: true,
    });
    const scope = { workspaceId: WORKSPACE_ID, topicKey: "msg:m-1" };
    const initial: MainControlAutopilotState = {
      ...scope,
      status: "active",
      inherited: true,
      supported: true,
    };
    const pause: MainControlAutopilotState = {
      ...scope,
      supported: true,
      status: "paused",
      pauseReason: "manual_pause",
      inherited: false,
    };
    const failingPause = Promise.withResolvers<MainControlAutopilotState>();
    const staleRead = Promise.withResolvers<MainControlAutopilotState>();
    const getMainControlAutopilot = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(staleRead.promise)
      .mockResolvedValueOnce(pause);
    const updateMainControlAutopilot = vi.fn().mockReturnValue(failingPause.promise);
    const listeners = new Set<(state: MainControlAutopilotState) => void>();
    const onMainControlAutopilotChanged = vi.fn(
      (handler: (state: MainControlAutopilotState) => void) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    );
    const runtime = getHostRuntimeStore();
    const snapshot = {
      connectionStatus: "online",
      clientGeneration: 1,
      connectionEpoch: 1,
      client: {
        getLastServerInfoMessage: () => ({ permissions: ["workspace.write"] }),
        getMainControlAutopilot,
        updateMainControlAutopilot,
        onMainControlAutopilotChanged,
      },
    };
    vi.spyOn(runtime, "getSnapshot").mockImplementation(() => snapshot as never);
    const subscribers = new Set<() => void>();
    vi.spyOn(runtime, "subscribe").mockImplementation((_serverId, handler) => {
      subscribers.add(handler);
      return () => subscribers.delete(handler);
    });
    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems().slice(0, 1)}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive
            isPaneFocused
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("msg:m-1");
    const card = within(await screen.findByTestId("topic-thread-card-msg:m-1"));
    fireEvent.click(await card.findByRole("button", { name: "mainControlAutopilot.pause" }));
    expect(updateMainControlAutopilot).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      action: "pause",
    });
    expect(card.getByText("mainControlAutopilot.pausing")).toBeTruthy();
    expect(card.queryByText("mainControlAutopilot.paused")).toBeNull();
    await act(async () => failingPause.reject(new Error("request interrupted")));
    expect(card.getByText("mainControlAutopilot.pauseError")).toBeTruthy();
    expect(card.queryByText("mainControlAutopilot.paused")).toBeNull();

    const oldListener = [...listeners][0];
    if (!oldListener) throw new Error("Expected the topic to observe autopilot updates");
    act(() => oldListener({ workspaceId: WORKSPACE_ID, status: "off" }));
    expect(getMainControlAutopilot).toHaveBeenCalledTimes(2);
    await act(async () => {
      snapshot.connectionEpoch = 2;
      for (const notify of subscribers) notify();
    });
    expect(await card.findByText("mainControlAutopilot.paused")).toBeTruthy();
    await act(async () => {
      staleRead.resolve(initial);
      oldListener(initial);
      for (const listener of listeners) {
        listener({ ...initial, workspaceId: "other-workspace" });
        listener({ ...initial, topicKey: "task:T-other" });
      }
    });
    expect(card.getByText("mainControlAutopilot.paused")).toBeTruthy();
    expect(getMainControlAutopilot.mock.calls).toEqual([[scope], [scope], [scope]]);
  });

  it("verifies the topic alias and requires another click after the host rejects an old revision", async () => {
    seedSession({
      supportsTopicThreads: false,
      supportsTopicReadState: false,
      supportsAutopilot: true,
    });
    const messageScope = { workspaceId: WORKSPACE_ID, topicKey: "msg:m-1" };
    const taskScope = { workspaceId: WORKSPACE_ID, topicKey: "task:T-1" };
    const cancelled: MainControlAutopilotState = {
      ...taskScope,
      supported: true,
      status: "paused",
      pauseReason: "manual_pause",
      revision: 7,
    };
    const pausing = { ...cancelled, pausePending: true, revision: 5 };
    const retrying = { ...pausing, revision: 6 };
    const readAlias = Promise.withResolvers<MainControlAutopilotState>();
    const getMainControlAutopilot = vi
      .fn()
      .mockResolvedValueOnce({ ...taskScope, requestedTopicKey: "msg:other", status: "active" })
      .mockReturnValueOnce(readAlias.promise)
      .mockResolvedValueOnce(pausing)
      .mockResolvedValueOnce(retrying);
    const updateMainControlAutopilot = vi
      .fn()
      .mockRejectedValueOnce(new MainControlAutopilotRequestError("Autopilot changed"))
      .mockResolvedValueOnce(cancelled);
    let publish: (state: MainControlAutopilotState) => void = () => {};
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      clientGeneration: 1,
      connectionEpoch: 1,
      client: {
        getLastServerInfoMessage: () => ({ permissions: ["workspace.write"] }),
        getMainControlAutopilot,
        updateMainControlAutopilot,
        onMainControlAutopilotChanged: (callback: typeof publish) => {
          publish = callback;
          return () => {};
        },
      },
    } as never);
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems().slice(0, 1)}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive
            isPaneFocused
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("msg:m-1");
    const card = within(await screen.findByTestId("topic-thread-card-msg:m-1"));
    expect(await card.findByText("mainControlAutopilot.readError")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "mainControlAutopilot.retry" }));
    await act(async () => {
      publish(pausing);
      readAlias.resolve({
        ...taskScope,
        requestedTopicKey: messageScope.topicKey,
        status: "active",
      });
    });
    expect(await card.findByText("mainControlAutopilot.pausing")).toBeTruthy();
    expect(getMainControlAutopilot.mock.calls).toEqual([
      [messageScope],
      [messageScope],
      [taskScope],
    ]);
    expect(card.queryByRole("button", { name: "mainControlAutopilot.resume" })).toBeNull();
    expect(card.queryByRole("switch")).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "mainControlAutopilot.retryPause" }));
    expect(await card.findByText("mainControlAutopilot.pauseError")).toBeTruthy();
    expect(card.queryByText("mainControlAutopilot.paused")).toBeNull();
    expect(updateMainControlAutopilot).toHaveBeenCalledExactlyOnceWith({
      ...taskScope,
      action: "pause",
      expectedRevision: 5,
    });
    expect(getMainControlAutopilot).toHaveBeenCalledTimes(4);
    fireEvent.click(card.getByRole("button", { name: "mainControlAutopilot.retryPause" }));
    expect(await card.findByText("mainControlAutopilot.paused")).toBeTruthy();
    expect(updateMainControlAutopilot.mock.calls).toEqual([
      [{ ...taskScope, action: "pause", expectedRevision: 5 }],
      [{ ...taskScope, action: "pause", expectedRevision: 6 }],
    ]);
    act(() => publish({ ...taskScope, status: "paused" }));
    expect(card.getByText("mainControlAutopilot.requestUnavailable")).toBeTruthy();
    expect(card.queryByRole("button", { name: "mainControlAutopilot.resume" })).toBeNull();
    expect(card.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    act(() =>
      publish({
        ...taskScope,
        status: "off",
        supported: false,
        unavailableReason: "main_control_unsupported",
      }),
    );
    expect(card.getByText("mainControlAutopilot.unsupported")).toBeTruthy();
    expect(card.queryByRole("switch")).toBeNull();
  });

  it("previews topic images through the host's authenticated file API", async () => {
    const workspaceDirectory = "/workspace/topic";
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: false, workspaceDirectory });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const image = {
      id: "upload_58cc15d3-4380-4726-bf78-603537c9b213",
      fileName: "example.png",
      mimeType: "image/png",
      size: 4,
    };
    qc.setQueryData(workspaceTopicAnchorsQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
      {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "msg:m-1",
        rootMessageId: "m-1",
        rootPromptText: "Check API latency spike",
        imageAttachments: [image],
        createdAt: new Date(1000).toISOString(),
        updatedAt: new Date(1000).toISOString(),
      },
    ]);
    const readFile = vi.fn().mockResolvedValue({
      bytes: Uint8Array.of(1, 2, 3, 4),
      mime: image.mimeType,
      size: image.size,
    });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: {
        readFile,
        listWorkspaceTopicEntries: vi.fn().mockResolvedValue({ entries: [], error: null }),
      },
    } as never);
    const streamItems = makeStreamItems();

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={streamItems}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("msg:m-1");
    await vi.waitFor(() =>
      expect(readFile).toHaveBeenCalledExactlyOnceWith(
        workspaceDirectory,
        `paseo-attachment:${image.id}`,
        undefined,
        image.size,
      ),
    );
    expect(
      await screen.findByRole("button", { name: "composer.attachments.openImage" }),
    ).toBeTruthy();
  });

  it("reconciles a missed image and completion update without settling another follow-up", async () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: false,
      workspaceDirectory: "/workspace/topic",
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const image = {
      id: "upload_58cc15d3-4380-4726-bf78-603537c9b213",
      fileName: "example.png",
      mimeType: "image/png",
      size: 4,
    };
    const first: TopicThreadEntry = {
      entryId: "first",
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      role: "user_followup",
      topicKey: "msg:m-1",
      rootMessageId: "m-1",
      routedAgentId: MAIN_AGENT_ID,
      text: "Please review the attached image.",
      status: "running",
      seq: 1,
      createdAt: new Date(3000).toISOString(),
      updatedAt: new Date(3000).toISOString(),
    };
    const second: TopicThreadEntry = {
      ...first,
      entryId: "second",
      status: "queued",
      text: "Second follow-up",
      seq: 2,
    };
    const queryKey = workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID);
    qc.setQueryData(queryKey, [first, second]);
    const readFile = vi.fn().mockResolvedValue({
      bytes: Uint8Array.of(1, 2, 3, 4),
      mime: image.mimeType,
      size: image.size,
    });
    const listWorkspaceTopicEntries = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      entries: [{ ...first, status: "completed", imageAttachments: [image] }, second],
      error: null,
    });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { listWorkspaceTopicEntries, readFile },
    } as never);
    vi.useFakeTimers();

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("msg:m-1");
    fireEvent.click(screen.getByTestId("topic-activity-toggle-msg:m-1"));
    const status = "topicWorkbench.topicStream.status.dispatching";
    expect(within(screen.getByTestId("topic-reply-thread-first")).getByText(status)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    await act(() => vi.advanceTimersByTimeAsync(100));

    const completed = within(screen.getByTestId("topic-reply-thread-first"));
    expect(completed.queryByText(status)).toBeNull();
    expect(completed.getByRole("button", { name: "composer.attachments.openImage" })).toBeTruthy();
    expect(within(screen.getByTestId("topic-reply-thread-second")).getByText(status)).toBeTruthy();
  });

  it.each([
    { compact: false, historical: false },
    { compact: false, historical: true },
    { compact: true, historical: false },
    { compact: true, historical: true },
  ])(
    "quotes only into the selected topic draft (compact=$compact, historical=$historical)",
    async ({ compact, historical }) => {
      mockIsCompactFormFactor = compact;
      seedSession({ supportsTopicThreads: true, supportsTopicReadState: true });
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const scope = { serverId: SERVER_ID, workspaceId: WORKSPACE_ID };
      const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
      const topicKey = "msg:m-1";
      const compactDraftKey = buildTopicReplyDraftKey({
        ...scope,
        agentId: MAIN_AGENT_ID,
        topicKey,
      });
      const focus = vi.fn(() => {
        expect(
          useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey]?.topicKey,
        ).toBe(topicKey);
      });
      const streamItems = makeStreamItems();
      const answer = streamItems.find((item) => item.kind === "assistant_message");
      if (!answer) throw new Error("Missing initial conclusion");
      answer.turnId = "first-run";
      if (historical) {
        streamItems.push({
          kind: "assistant_message",
          id: "a-2",
          messageId: "a-2",
          turnId: "later-run",
          rootMessageId: "m-1",
          text: "Follow-up conclusion",
          timestamp: new Date(2_500),
        });
      }
      render(
        <QueryClientProvider client={qc}>
          <PaneProvider value={makePaneContextValue()}>
            <TopicStreamList
              {...scope}
              workspaceHasTopic
              mainAgentId={MAIN_AGENT_ID}
              streamItems={[
                ...streamItems,
                {
                  kind: "user_message",
                  id: "u-2",
                  messageId: "m-2",
                  text: "Another topic",
                  timestamp: new Date(3_000),
                  timelineCursor: { epoch: "ep-1", seq: 3 },
                },
              ]}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused={false}
              onFocusCompactComposer={focus}
            />
          </PaneProvider>
        </QueryClientProvider>,
      );
      openTopic("msg:m-1");
      const card = within(screen.getByTestId("topic-thread-card-msg:m-1"));
      expect(card.queryByTestId("topic-reply-quote-a-1")).toBeNull();
      fireEvent.click(
        card.getByRole("button", { name: "topicWorkbench.control.disclosure.conclusions" }),
      );
      if (historical) {
        expect(card.queryByTestId("topic-reply-quote-a-1")).toBeNull();
        fireEvent.click(card.getByRole("button", { name: "topicWorkbench.control.historicalRun" }));
      }
      fireEvent.click(await card.findByTestId("topic-reply-quote-a-1"));
      const attachment = {
        kind: "quote",
        text: expect.stringContaining("Investigating now"),
        topicKey: "msg:m-1",
        rootMessageId: "m-1",
        sourceMessageId: "a-1",
      };
      try {
        const topicState = useTopicStreamViewStore.getState();
        const inlineAttachments = Object.values(topicState.inlineReplyDrafts).flatMap(
          (draft) => draft.attachments,
        );
        if (compact) {
          expect(screen.queryByTestId("composer-quote-card")).toBeNull();
          expect(focus).toHaveBeenCalledOnce();
          expect(inlineAttachments).toEqual([]);
          expect(useDraftStore.getState().getDraftInput(compactDraftKey)?.attachments).toEqual([
            expect.objectContaining(attachment),
          ]);
        } else {
          expect(focus).not.toHaveBeenCalled();
          expect(topicState.activeReplyTopicByAgentKey[agentKey]).toBeUndefined();
          expect(inlineAttachments).toEqual([expect.objectContaining(attachment)]);
          expect(card.getByTestId("composer-quote-card")).toBeInstanceOf(HTMLElement);
          expect(document.activeElement).toBe(
            screen.getByTestId(`topic-inline-reply-input-${topicKey}`),
          );
        }
      } finally {
        if (compact) useDraftStore.getState().clearDraftInput({ draftKey: compactDraftKey });
      }
    },
  );

  it("mounts the full TopicStreamList canvas with real Zustand 5 stores without unstable snapshot loops", () => {
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: true });
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("topic-stream-list")).toBeTruthy();
    expect(screen.getByTestId("topic-overview-row-msg:m-1").textContent).toContain(
      "Check API latency spike",
    );
    expect(screen.queryByTestId("topic-card-root-prompt")).toBeNull();
    expect(screen.queryByTestId("topic-inline-reply-trigger-msg:m-1")).toBeNull();
    const snapshotWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("getSnapshot"),
    );
    expect(snapshotWarnings).toHaveLength(0);
  });

  it("does not prematurely acknowledge pendingScroll before card layout is measured, and preserves the unread filter while revealing the target", () => {
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: true });
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    useTopicStreamViewStore.getState().setUnreadOnly(agentKey, true);
    useTopicStreamViewStore.getState().requestScrollToTopic(agentKey, "msg:m-1", true, {
      workspaceId: WORKSPACE_ID,
      attention: { kind: "reply", itemId: "a-1" },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    // Since card layout has NOT been measured yet in jsdom, pendingScroll MUST stay pending!
    expect(
      useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey],
    ).not.toBeNull();
    expect(screen.getByTestId("topic-thread-card-msg:m-1")).toBeInstanceOf(HTMLElement);
    closeTopic();
    expect(useTopicStreamViewStore.getState().unreadOnlyByAgentKey[agentKey]).toBe(true);
  });

  it("sends a real quoted message on legacy hosts and preserves draft when send fails", async () => {
    seedSession({ supportsTopicThreads: false, supportsTopicReadState: false });
    const sendAgentMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { sendAgentMessage },
    } as never);
    const onErrorToast = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
            onErrorToast={onErrorToast}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("msg:m-1");
    fireEvent.click(screen.getByTestId("topic-inline-reply-trigger-msg:m-1"));
    const input = screen.getByTestId("topic-inline-reply-input-msg:m-1");
    fireEvent.change(input, { target: { value: "Follow up on latency" } });

    const sendButton = screen.getByTestId("topic-inline-reply-send-msg:m-1");
    fireEvent.click(sendButton);

    await vi.waitFor(() => {
      expect(onErrorToast).toHaveBeenCalledWith("Network down");
      expect((sendButton as HTMLButtonElement).disabled).toBe(false);
    });
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage.mock.calls[0]![1]).toContain("> Check API latency spike");
    expect(sendAgentMessage.mock.calls[0]![1]).toContain("Follow up on latency");

    // Clicking Send again re-submits the preserved draft and clears it once accepted.
    fireEvent.click(sendButton);
    await vi.waitFor(() => {
      expect(sendAgentMessage).toHaveBeenCalledTimes(2);
      expect((sendButton as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it.each([
    { leadAgentId: undefined, leadServerId: undefined },
    { leadAgentId: "lead-1", leadServerId: "lead-host" },
  ])("keeps the compact reply route and its projected lead metadata (%j)", (lead) => {
    mockIsCompactFormFactor = true;
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: false });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const topicKey = "msg:m-1";
    applyTopicAnchorToCache(queryClient, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      anchor: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey,
        rootMessageId: "m-1",
        rootPromptText: "Check API latency spike",
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(1_000).toISOString(),
        ...lead,
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic(topicKey);
    fireEvent.click(screen.getByTestId(`topic-inline-reply-compact-${topicKey}`));
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    expect(useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey]).toMatchObject({
      topicKey,
      rootMessageId: "m-1",
      routeMode: "auto",
      ...lead,
    });
  });

  it("restores the inline draft and transmission ID after reopening the detail", async () => {
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: false });
    const replyWorkspaceTopic = vi
      .fn()
      .mockRejectedValueOnce(new Error("Acknowledgement missing"))
      .mockResolvedValueOnce({ error: null, entry: null });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { replyWorkspaceTopic },
    } as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onErrorToast = vi.fn();
    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
            onErrorToast={onErrorToast}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );
    const inputId = "topic-inline-reply-input-msg:m-1";
    const sendId = "topic-inline-reply-send-msg:m-1";
    openTopic("msg:m-1");
    fireEvent.click(screen.getByTestId("topic-inline-reply-trigger-msg:m-1"));
    fireEvent.change(screen.getByTestId(inputId), { target: { value: "Preserve this answer" } });
    fireEvent.click(screen.getByTestId(sendId));
    await vi.waitFor(() => expect(onErrorToast).toHaveBeenCalledWith("Acknowledgement missing"));

    closeTopic();
    expect(screen.queryByTestId(inputId)).toBeNull();
    openTopic("msg:m-1");
    expect((screen.getByTestId(inputId) as HTMLTextAreaElement).value).toBe("Preserve this answer");
    fireEvent.click(screen.getByTestId(sendId));
    await vi.waitFor(() => expect(replyWorkspaceTopic).toHaveBeenCalledTimes(2));
    expect(replyWorkspaceTopic.mock.calls[1]?.[0]).toMatchObject({
      topicKey: "msg:m-1",
      text: "Preserve this answer",
      clientMessageId: replyWorkspaceTopic.mock.calls[0]?.[0]?.clientMessageId,
    });
  });

  it("sends a single wide topic reply on a legacy host without lead metadata", async () => {
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: false });
    const replyWorkspaceTopic = vi.fn().mockResolvedValue({ error: null, entry: null });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { replyWorkspaceTopic },
    } as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(APP_SETTINGS_QUERY_KEY, { ...DEFAULT_APP_SETTINGS, burstDraftEnabled: true });
    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("msg:m-1");
    fireEvent.click(screen.getByTestId("topic-inline-reply-trigger-msg:m-1"));
    const input = screen.getByTestId("topic-inline-reply-input-msg:m-1");
    const text = "Legacy wide follow-up";
    fireEvent.change(input, { target: { value: text } });
    expect(screen.queryByTestId("composer-burst-toggle")).toBeNull();
    fireEvent.click(screen.getByTestId("topic-inline-reply-send-msg:m-1"));
    await vi.waitFor(() =>
      expect(replyWorkspaceTopic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          topicKey: "msg:m-1",
          rootMessageId: "m-1",
          routeMode: "auto",
          text,
        }),
      ),
    );
  });

  it("marks a single card with the observed epoch and omits sequence from a different epoch", async () => {
    seedSession({ supportsTopicThreads: false, supportsTopicReadState: true });
    const markWorkspaceTopicRead = vi.fn().mockResolvedValue({ error: null, snapshot: null });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { markWorkspaceTopicRead },
    } as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(workspaceTopicReadQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      watermarkEpoch: "ep-2",
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 1,
    });
    const oldTopic = makeStreamItems();
    const currentTopic: StreamItem = {
      kind: "user_message",
      id: "new-prompt",
      messageId: "new-prompt",
      text: "Current history",
      timestamp: new Date(3000),
      timelineCursor: { epoch: "ep-2", seq: 1 },
    };
    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[...oldTopic, currentTopic]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );
    openTopic("msg:m-1");
    fireEvent.click(screen.getByTestId("topic-card-toggle-read-msg:m-1"));
    expect(markWorkspaceTopicRead).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey: "msg:m-1",
        epoch: "ep-2",
        timestampMs: 2000,
      }),
    );
    expect(markWorkspaceTopicRead.mock.calls[0]?.[0]).not.toHaveProperty("seq");
  });

  it.each(["standard", "reupload"] as const)(
    "handles retry acknowledgement and attachments (%s)",
    async (scenario) => {
      seedSession({ supportsTopicThreads: true, supportsTopicReadState: false });
      const replyWorkspaceTopic = vi.fn();
      if (scenario === "standard") {
        replyWorkspaceTopic
          .mockRejectedValueOnce(new Error("No acknowledgement"))
          .mockResolvedValueOnce({ error: "Refused", entry: null });
      } else {
        replyWorkspaceTopic
          .mockResolvedValueOnce({
            error: 'topic_attachments_reupload_required:["old.png"]',
            entry: null,
          })
          .mockRejectedValueOnce(new Error("No acknowledgement"));
      }
      replyWorkspaceTopic.mockResolvedValueOnce({ error: null, entry: null });
      const attachment = {
        type: "uploaded_file",
        id: "upload-id",
        fileName: "old.png",
        mimeType: "image/png",
        size: 1,
        path: "/uploads/old.png",
      };
      const uploadFile = vi.fn().mockResolvedValue({ file: attachment, error: null });
      vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
        connectionStatus: "online",
        client: { replyWorkspaceTopic, uploadFile },
      } as never);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const entry: TopicThreadEntry = {
        entryId: "safe-entry",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        role: "user_followup",
        topicKey: "msg:m-1",
        rootMessageId: "m-1",
        routedAgentId: MAIN_AGENT_ID,
        text: "[attachment]",
        status: "error",
        retryable: true,
        seq: 1,
        createdAt: new Date(3000).toISOString(),
        updatedAt: new Date(3000).toISOString(),
      };
      qc.setQueryData(workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
        entry,
        { ...entry, entryId: "unknown-entry", retryable: false, seq: 2 },
      ]);
      const onErrorToast = vi.fn();
      const list = (
        <QueryClientProvider client={qc}>
          <PaneProvider value={makePaneContextValue()}>
            <TopicStreamList
              workspaceHasTopic
              serverId={SERVER_ID}
              workspaceId={WORKSPACE_ID}
              mainAgentId={MAIN_AGENT_ID}
              streamItems={makeStreamItems()}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused={true}
              onErrorToast={onErrorToast}
            />
          </PaneProvider>
        </QueryClientProvider>
      );
      const mounted = render(list);
      openTopic("msg:m-1");
      fireEvent.click(await screen.findByTestId("topic-activity-toggle-msg:m-1"));
      expect(screen.queryByTestId("topic-reply-retry-unknown-entry")).toBeNull();
      if (scenario === "reupload") {
        const picker = vi
          .spyOn(HTMLInputElement.prototype, "click")
          .mockImplementation(function (this: HTMLInputElement) {
            const file = new File(["x"], "old.png", { type: "image/png" });
            file.arrayBuffer = async () => Uint8Array.of(120).buffer;
            Object.defineProperty(this, "files", { value: [file] });
            this.dispatchEvent(new Event("change"));
          });
        fireEvent.click(screen.getByTestId("topic-reply-retry-safe-entry"));
        const reupload = await screen.findByTestId("topic-reply-reupload-safe-entry");
        expect(picker).not.toHaveBeenCalled();
        fireEvent.click(reupload);
        expect(picker).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(onErrorToast).toHaveBeenCalledWith("No acknowledgement"));
        fireEvent.click(reupload);
        await vi.waitFor(() => expect(replyWorkspaceTopic).toHaveBeenCalledTimes(3));
        const [first, replacement, resend] = replyWorkspaceTopic.mock.calls.map(
          ([request]) => request,
        );
        expect(first).not.toHaveProperty("attachments");
        expect(replacement).toMatchObject({
          retryOfEntryId: "safe-entry",
          text: "[attachment]",
          attachments: [attachment],
        });
        expect(replacement.clientMessageId).not.toBe(first.clientMessageId);
        expect(resend).toEqual(replacement);
        expect(uploadFile).toHaveBeenCalledOnce();
        expect(picker).toHaveBeenCalledOnce();
        return;
      }
      fireEvent.click(screen.getByTestId("topic-reply-retry-safe-entry"));
      await vi.waitFor(() => expect(onErrorToast).toHaveBeenCalledWith("No acknowledgement"));
      mounted.unmount();
      render(list);
      openTopic("msg:m-1");
      const retry = screen.getByTestId("topic-reply-retry-safe-entry");
      fireEvent.click(retry);
      await vi.waitFor(() => expect(onErrorToast).toHaveBeenCalledWith("Refused"));
      fireEvent.click(retry);
      await vi.waitFor(() => expect(replyWorkspaceTopic).toHaveBeenCalledTimes(3));
      const [first, resend, newAttempt] = replyWorkspaceTopic.mock.calls.map(
        ([request]) => request,
      );
      expect(first).toMatchObject({
        retryOfEntryId: "safe-entry",
        topicKey: "msg:m-1",
        text: "[attachment]",
      });
      expect(resend.clientMessageId).toBe(first.clientMessageId);
      expect(newAttempt.clientMessageId).not.toBe(first.clientMessageId);
    },
  );

  it.each(["partial", "total", "decision"] as const)(
    "keeps attachments out of an incomplete topic send (%s)",
    async (failure) => {
      const replyWorkspaceTopic = vi.fn();
      const decideWorkspaceTopic = vi.fn();
      const uploadFile = vi.fn();
      vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
        connectionStatus: "online",
        client: { replyWorkspaceTopic, decideWorkspaceTopic, uploadFile },
      } as never);
      vi.mocked(encodeImages).mockResolvedValueOnce(
        failure === "partial" ? [{ data: "AA==", mimeType: "image/png" }] : [],
      );
      const attachments = ["first", "second"].map((id) => ({
        kind: "image" as const,
        metadata: {
          id,
          mimeType: "image/png",
          fileName: `${id}.png`,
          storageType: "web-indexeddb" as const,
          storageKey: id,
          createdAt: 0,
        },
      }));
      await expect(
        submitActiveTopicReply({
          queryClient: new QueryClient(),
          serverId: SERVER_ID,
          workspaceId: WORKSPACE_ID,
          agentId: MAIN_AGENT_ID,
          activeReplyTopic: {
            topicKey: "msg:m-1",
            promptPreview: "First question",
            routeMode: "auto",
            ...(failure === "decision"
              ? {
                  decisionContext: { kind: "task_blocking_question", question: "Approve?" },
                }
              : {}),
          },
          payload: { text: failure === "decision" ? "Yes" : "", attachments, cwd: "/repo" },
          supportsTopicThreads: true,
          supportsButlerV1: true,
          supportsForgeAttachments: true,
          disconnectedMessage: "offline",
        }),
      ).rejects.toThrow();
      expect(uploadFile).not.toHaveBeenCalled();
      expect(replyWorkspaceTopic).not.toHaveBeenCalled();
      expect(decideWorkspaceTopic).not.toHaveBeenCalled();
      if (failure === "decision") vi.mocked(encodeImages).mockReset().mockResolvedValue([]);
    },
  );

  it("counts attention and cached thread entries for mark-all-read", () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      requiresAttention: true,
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const entries: TopicThreadEntry[] = [
      {
        entryId: "te-1",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "msg:m-1",
        role: "agent_reply",
        routedAgentId: "lead-1",
        text: "New thread update",
        status: "completed",
        seq: 1,
        createdAt: new Date(9_000).toISOString(),
        updatedAt: new Date(9_000).toISOString(),
      },
    ];
    qc.setQueryData(workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), entries);

    const items = makeStreamItems();
    const { result } = renderHook(
      () =>
        useTopicStreamMarkAllRead({
          serverId: SERVER_ID,
          workspaceId: WORKSPACE_ID,
          mainAgentId: MAIN_AGENT_ID,
          streamItems: items,
          streamHead: [],
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );

    expect(result.current.totalUnreadTopics).toBeGreaterThan(0);
  });

  it("marks only a captured topic conclusion and never clears a permission or unlocated row", async () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      requiresAttention: true,
    });
    const markWorkspaceTopicRead = vi.fn().mockResolvedValue({ snapshot: null, error: null });
    const clearAgentAttention = vi.fn().mockResolvedValue(undefined);
    const respondToPermission = vi.fn();
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { markWorkspaceTopicRead, clearAgentAttention, respondToPermission },
    } as never);

    const base = {
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      workspaceKey: `${SERVER_ID}:${WORKSPACE_ID}`,
      agentId: MAIN_AGENT_ID,
      title: "Main Control",
      workspaceName: "Topic WS",
      projectName: "Paseo",
      timestampMs: 8_000,
    };
    const conclusion = {
      ...base,
      kind: "finished" as const,
      topic: {
        topicKey: "msg:m-1",
        itemId: "a-1",
        epoch: "ep-1",
        markRead: { seq: 2, timestampMs: 0, fallbackItemIds: ["a-1"] },
      },
    };
    await clearSidebarAttention([
      conclusion,
      conclusion,
      { ...base, kind: "finished", navigationOnly: true },
      { ...base, kind: "permission", agentId: "perm-agent" },
    ]);

    expect(markWorkspaceTopicRead).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey: "msg:m-1",
      mode: "read",
      epoch: "ep-1",
      seq: 2,
    });
    expect(clearAgentAttention).not.toHaveBeenCalled();
    expect(respondToPermission).not.toHaveBeenCalled();
  });

  it("forwards attachments on compact topic replies via workspace.topic.reply and via quoted send on legacy hosts", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const replyWorkspaceTopic = vi.fn().mockResolvedValue({
      routedTo: "lead",
      targetAgentId: "lead-1",
      entry: null,
      error: null,
    });
    const sendAgentMessage = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { replyWorkspaceTopic, sendAgentMessage },
    } as never);

    const fileAttachment = {
      kind: "file" as const,
      attachment: {
        type: "uploaded_file" as const,
        id: "upload-1",
        path: "/tmp/trace.log",
        fileName: "trace.log",
        mimeType: "text/plain",
        size: 128,
      },
    };
    const activeReplyTopic = {
      topicKey: "task:T-9",
      taskId: "T-9",
      rootMessageId: "m-9",
      leadAgentId: "lead-1",
      leadTitle: "Backend Lead",
      promptPreview: "Investigate trace",
      routeMode: "auto" as const,
    };

    const sentNewHost = await submitActiveTopicReply({
      queryClient: qc,
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      activeReplyTopic,
      payload: { text: "See attached trace", attachments: [fileAttachment], cwd: "/repo" },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });

    expect(sentNewHost).toBe(true);
    expect(replyWorkspaceTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        topicKey: "task:T-9",
        text: "See attached trace",
        attachments: [fileAttachment.attachment],
      }),
    );

    const sentLegacyHost = await submitActiveTopicReply({
      queryClient: qc,
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      activeReplyTopic,
      payload: { text: "Legacy follow-up", attachments: [fileAttachment], cwd: "/repo" },
      supportsTopicThreads: false,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });

    expect(sentLegacyHost).toBe(true);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      MAIN_AGENT_ID,
      expect.stringContaining("> Investigate trace"),
      expect.objectContaining({
        attachments: [fileAttachment.attachment],
      }),
    );

    // Retrying compact topic reply with identical draft reuses the persisted clientMessageId.
    let persistedSig: string | undefined;
    let persistedId: string | undefined;
    const persistIntent = (sig: string, id: string) => {
      persistedSig = sig;
      persistedId = id;
    };
    replyWorkspaceTopic.mockReset();
    replyWorkspaceTopic.mockRejectedValueOnce(new Error("Dropped ACK")).mockResolvedValueOnce({
      routedTo: "lead",
      targetAgentId: "lead-1",
      entry: null,
      error: null,
    });

    await expect(
      submitActiveTopicReply({
        queryClient: qc,
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        activeReplyTopic,
        payload: { text: "Idempotent compact retry", attachments: [], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
        onPersistSubmissionIntent: persistIntent,
      }),
    ).rejects.toThrow("Dropped ACK");

    expect(persistedId).toBeTruthy();
    await submitActiveTopicReply({
      queryClient: qc,
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      activeReplyTopic: {
        ...activeReplyTopic,
        pendingSubmissionSignature: persistedSig,
        pendingClientMessageId: persistedId,
      },
      payload: { text: "Idempotent compact retry", attachments: [], cwd: "/repo" },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
      onPersistSubmissionIntent: persistIntent,
    });
    expect(replyWorkspaceTopic.mock.calls[0]![0].clientMessageId).toBe(persistedId);
    expect(replyWorkspaceTopic.mock.calls[1]![0].clientMessageId).toBe(persistedId);
  });

  it("matches msg:<root> scroll targets after topic upgrades to task:<id> and preserves jumps during cold start", () => {
    // 1) Multi-key equivalence: topic bound to task:T-42 still matches legacy msg:m-42 target!
    expect(
      topicMatchesScrollTarget(
        {
          topicKey: "task:T-42",
          taskId: "T-42",
          rootItemId: "u-42",
          rootMessageId: "m-42",
          rootPrompt: {
            id: "u-42",
            messageId: "m-42",
            text: "Upgrade test",
            timestampMs: 1_000,
            seq: 1,
            epoch: "ep-1",
            item: null,
          },
          task: null,
          processSteps: [],
          replies: [],
          pendingInboxItems: [],
          linkedTodos: [],
          linkedDurableItems: [],
          linkedPermissions: [],
          fileConflicts: [],
          activeBlockingPrompt: null,
          unreadReplyCount: 0,
          firstUnreadReplyIndex: null,
          isMarkedUnread: false,
          hasUnread: false,
          latestSeq: 1,
          latestTimestampMs: 1_000,
          latestEpoch: "ep-1",
          lifecycleStatus: "replied",
          retryCandidate: null,
        },
        { topicKey: "msg:m-42" },
      ),
    ).toBe(true);

    // 2) Cold start (timeline not yet synced): pending scroll for an unloaded topic MUST NOT be dropped!
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: true });
    useSessionStore.setState((prev) => ({
      sessions: {
        ...prev.sessions,
        [SERVER_ID]: {
          ...prev.sessions[SERVER_ID]!,
          agentAuthoritativeHistoryApplied: new Map([[MAIN_AGENT_ID, false]]),
          agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, false]]),
        },
      },
    }));
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    useTopicStreamViewStore.getState().requestScrollToTopic(agentKey, "task:T-UNLOADED", true);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    expect(
      useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.topicKey,
    ).toBe("task:T-UNLOADED");
  });

  it("keeps a team jump pending when the targeted history fetch fails and older pages remain", async () => {
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: true });
    useSessionStore.setState((prev) => ({
      sessions: {
        ...prev.sessions,
        [SERVER_ID]: {
          ...prev.sessions[SERVER_ID]!,
          agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, true]]),
          agentTimelineOlderFetchInFlight: new Map([[MAIN_AGENT_ID, true]]),
        },
      },
    }));
    const fetchTimeline = vi
      .spyOn(getHostRuntimeStore(), "fetchAgentTimeline")
      .mockRejectedValue(new Error("Connection dropped"));
    const jumps = createTopicMessageJumpStore();
    const requestId = jumps.requestJump({
      serverId: SERVER_ID,
      agentId: MAIN_AGENT_ID,
      itemId: "missing",
      messageId: null,
      epoch: "ep-1",
      seq: 0,
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicMessageJumpProvider store={jumps}>
            <TopicStreamList
              workspaceHasTopic
              serverId={SERVER_ID}
              workspaceId={WORKSPACE_ID}
              mainAgentId={MAIN_AGENT_ID}
              streamItems={[]}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused={true}
            />
          </TopicMessageJumpProvider>
        </PaneProvider>
      </QueryClientProvider>,
    );

    await vi.waitFor(() => expect(fetchTimeline).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(jumps.getIntent()?.requestId).toBe(requestId);
  });

  it("keeps a direct jump pending after four automatic history pages", async () => {
    seedSession({ supportsTopicThreads: true, supportsTopicReadState: true });
    useSessionStore.setState((prev) => ({
      sessions: {
        ...prev.sessions,
        [SERVER_ID]: {
          ...prev.sessions[SERVER_ID]!,
          client: {} as never,
          agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, true]]),
        },
      },
    }));
    const fetchTimeline = vi
      .spyOn(getHostRuntimeStore(), "fetchAgentTimeline")
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {} as never;
      });
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    useTopicStreamViewStore.getState().requestScrollToTopic(agentKey, "task:past-cap", true);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    await vi.waitFor(() => {
      expect(fetchTimeline).toHaveBeenCalledTimes(4);
      expect(
        useSessionStore
          .getState()
          .sessions[SERVER_ID]?.agentTimelineOlderFetchInFlight.get(MAIN_AGENT_ID),
      ).toBe(false);
    });
    expect(
      useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.topicKey,
    ).toBe("task:past-cap");
  });

  it("renders anchor-restored cards with real-time pushed tasks, triggers conflict jump, and submits blocking decisions", async () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      supportsTaskLedger: true,
      supportsButlerV1: true,
    });
    const decideWorkspaceTopic = vi.fn().mockResolvedValue({
      requestId: "req-dec-1",
      workspaceId: WORKSPACE_ID,
      topicKey: "task:T-pushed",
      durableItem: null,
      task: {
        taskId: "T-pushed",
        title: "Pushed topic",
        tier: "T2",
        status: "in_progress",
        participants: [{ agentId: "lead-1" }],
        leadAgentId: "lead-1",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:05:00.000Z",
      },
      routedTo: "lead",
      targetAgentId: "lead-1",
      entry: {
        entryId: "te-dec-1",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-pushed",
        taskId: "T-pushed",
        role: "user_followup",
        origin: "decision_reply",
        routedAgentId: "lead-1",
        text: "Proceed with option A",
        status: "completed",
        seq: 1,
        createdAt: "2026-06-01T00:05:00.000Z",
        updatedAt: "2026-06-01T00:05:00.000Z",
      },
      error: null,
    });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { decideWorkspaceTopic },
    } as never);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    applyTopicAnchorToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      anchor: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-pushed",
        taskId: "T-pushed",
        rootPromptText: "Restored topic after session reset",
        leadAgentId: "lead-1",
        leadTitle: "Backend Lead",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    });
    applyTopicAnchorToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      anchor: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-peer-2",
        taskId: "T-peer-2",
        rootPromptText: "Peer topic modifying agent-panel",
        createdAt: "2026-06-01T00:00:30.000Z",
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    });
    applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      tasks: [
        {
          taskId: "T-pushed",
          title: "Pushed topic",
          tier: "T2",
          status: "awaiting_decision",
          participants: [{ agentId: "lead-1" }],
          leadAgentId: "lead-1",
          blockingQuestion: "Pick next step:\n1. Proceed with option A\n2. Roll back",
          fileConflicts: [
            {
              path: "packages/app/src/panels/agent-panel.tsx",
              peers: [
                {
                  taskId: "T-peer-2",
                  title: "Peer topic",
                  status: "in_progress",
                },
              ],
            },
          ],
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:02:00.000Z",
        },
      ],
    });

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("topic-overview-row-task:T-peer-2")).toBeInstanceOf(HTMLElement);
    openTopic("task:T-pushed");
    expect(screen.getAllByTestId("topic-card-root-prompt")[0]!.textContent).toBe(
      "Restored topic after session reset",
    );

    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    fireEvent.click(screen.getByTestId("topic-conflict-jump-T-peer-2"));
    expect(
      useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.topicKey,
    ).toBe("task:T-peer-2");

    expect(screen.getByTestId("topic-thread-card-task:T-peer-2")).toBeInstanceOf(HTMLElement);
    closeTopic();
    openTopic("task:T-pushed");
    expect(screen.queryByTestId("topic-decision-slot-task:T-pushed")).toBeNull();
    expect(screen.queryByTestId("topic-decision-option-0")).toBeNull();
    expect(decideWorkspaceTopic).not.toHaveBeenCalled();
  });

  it("keeps exact overview slots when a shared root becomes unambiguous", async () => {
    seedSession({
      supportsTopicThreads: false,
      supportsTopicReadState: false,
      supportsTaskLedger: true,
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const streamItems: StreamItem[] = ["b", "a"].map((messageId, index) => ({
      kind: "user_message",
      id: messageId,
      messageId,
      text: `Topic ${messageId}`,
      timestamp: new Date((index + 1) * 1000),
    }));
    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={streamItems}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused
          />
        </PaneProvider>
      </QueryClientProvider>,
    );
    const rowOrder = () =>
      within(screen.getByTestId("topic-overview-section-active"))
        .getAllByTestId(/^topic-overview-row-/)
        .map((row) => row.getAttribute("data-testid")?.replace("topic-overview-row-", ""));
    expect(rowOrder()).toEqual(["msg:a", "msg:b"]);
    openTopic("msg:a");
    closeTopic();

    const task: WorkspaceTaskSummary = {
      taskId: "T-shared-root-a",
      title: "Shared root task A",
      tier: "T1",
      status: "in_progress",
      participants: [{ agentId: MAIN_AGENT_ID }],
      rootMessageId: "a",
      createdAt: new Date(2_000).toISOString(),
      updatedAt: new Date(2_000).toISOString(),
    };
    const sibling: WorkspaceTaskSummary = {
      ...task,
      taskId: "T-shared-root-b",
      title: "Shared root task B",
      status: "in_progress",
    };
    const siblingTestId = `topic-overview-row-task:${sibling.taskId}`;
    const publish = (tasks: WorkspaceTaskSummary[]) =>
      act(() =>
        applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, { workspaceId: WORKSPACE_ID, tasks }),
      );
    publish([task, sibling]);
    await within(await screen.findByTestId("topic-overview-section-active")).findByTestId(
      siblingTestId,
    );
    expect(rowOrder()).toEqual(["msg:b", `task:${task.taskId}`, `task:${sibling.taskId}`]);

    publish([task]);
    await vi.waitFor(() => expect(screen.queryByTestId(siblingTestId)).toBeNull());
    expect(rowOrder()).toEqual(["msg:b", `task:${task.taskId}`]);
  });

  it("keeps sibling tasks under one rootMessageId distinct in scroll matching and omits retired legacy approvals", () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      supportsTaskLedger: true,
      supportsButlerV1: true,
    });
    const decideWorkspaceTopic = vi.fn();
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { decideWorkspaceTopic },
    } as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData<WorkspaceDurableItem[]>(durableItemsQueryKey(SERVER_ID, WORKSPACE_ID), [
      {
        workspaceId: WORKSPACE_ID,
        requestId: "dur-legacy-unbound",
        sourceAgentId: "lead-1",
        sourceTurnId: "turn-legacy",
        kind: "acceptance",
        title: "Legacy unbound acceptance",
        evidence: [],
        createdAt: "2026-06-01T00:01:00.000Z",
        revision: 1,
        status: "pending",
      },
    ]);
    applyTopicAnchorToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      anchor: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-A",
        taskId: "T-A",
        rootMessageId: "m-multi",
        rootPromptText: "Shared root question",
        leadAgentId: "lead-1",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:01.000Z",
      },
    });
    applyTopicAnchorToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      anchor: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-B",
        taskId: "T-B",
        rootMessageId: "m-multi",
        rootPromptText: "Shared root question",
        leadAgentId: "lead-2",
        createdAt: "2026-06-01T00:00:02.000Z",
        updatedAt: "2026-06-01T00:00:02.000Z",
      },
    });
    applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      tasks: [
        {
          taskId: "T-A",
          title: "Task A",
          tier: "T2",
          status: "in_progress",
          participants: [{ agentId: "lead-1" }],
          rootMessageId: "m-multi",
          leadAgentId: "lead-1",
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:01.000Z",
        },
        {
          taskId: "T-B",
          title: "Task B",
          tier: "T2",
          status: "in_progress",
          participants: [{ agentId: "lead-2" }],
          rootMessageId: "m-multi",
          leadAgentId: "lead-2",
          createdAt: "2026-06-01T00:00:02.000Z",
          updatedAt: "2026-06-01T00:00:02.000Z",
        },
      ],
    });

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("task:T-A");
    const first = within(screen.getByTestId("topic-thread-card-task:T-A"));
    expect(first.queryByTestId("topic-decision-slot-task:T-A")).toBeNull();
    expect(first.queryByTestId("topic-decision-note-input-task:T-A")).toBeNull();
    closeTopic();
    openTopic("task:T-B");
    const second = within(screen.getByTestId("topic-thread-card-task:T-B"));
    expect(second.queryByTestId("topic-decision-slot-task:T-B")).toBeNull();
    expect(decideWorkspaceTopic).not.toHaveBeenCalled();

    // Scroll matching with explicit taskId never collides with sibling sharing rootMessageId.
    expect(
      topicMatchesScrollTarget(
        {
          topicKey: "task:T-A",
          taskId: "T-A",
          rootItemId: "u-multi:T-A",
          rootMessageId: "m-multi",
          rootPrompt: {
            id: "u-multi",
            messageId: "m-multi",
            text: "Shared root question",
            timestampMs: 1_000,
            seq: 1,
            epoch: "ep-1",
            item: null,
          },
          task: null,
          processSteps: [],
          replies: [],
          pendingInboxItems: [],
          linkedTodos: [],
          linkedDurableItems: [],
          linkedPermissions: [],
          fileConflicts: [],
          activeBlockingPrompt: null,
          unreadReplyCount: 0,
          firstUnreadReplyIndex: null,
          isMarkedUnread: false,
          hasUnread: false,
          latestSeq: 1,
          latestTimestampMs: 1_000,
          latestEpoch: "ep-1",
          lifecycleStatus: "replied",
          retryCandidate: null,
        },
        { topicKey: "task:T-B", taskId: "T-B", rootMessageId: "m-multi" },
      ),
    ).toBe(false);
  });

  it("guards compact async decision refreshes against switched targets and never downgrades missing next generation to versionless", () => {
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    const genA1 = "11111111-1111-4111-8111-111111111111";
    const genA2 = "22222222-2222-4222-8222-222222222222";
    const genB1 = "33333333-3333-4333-8333-333333333333";

    const store = useTopicStreamViewStore.getState();
    // User enters compact decision reply for T-A (genA1), then switches to T-B (genB1) while T-A is in flight.
    store.setActiveReplyTopic(agentKey, {
      topicKey: "task:T-B",
      taskId: "T-B",
      promptPreview: "Task B",
      routeMode: "auto",
      pendingClientMessageId: "cm-b",
      pendingSubmissionSignature: "sig-b",
      decisionContext: {
        kind: "task_blocking_question",
        taskId: "T-B",
        question: "Task B question?",
        blockingQuestionGeneration: genB1,
      },
    });

    // Late stale response for T-A must NOT mutate or clear T-B.
    store.refreshActiveDecisionContext(agentKey, {
      expectedTarget: {
        topicKey: "task:T-A",
        taskId: "T-A",
        decisionKind: "task_blocking_question",
        decisionTaskId: "T-A",
        blockingQuestionGeneration: genA1,
      },
      question: "Task A new question?",
      blockingQuestionGeneration: genA2,
      staleNotice: "Stale notice A",
    });
    store.clearActiveReplyTopicIfMatches(agentKey, {
      topicKey: "task:T-A",
      taskId: "T-A",
      decisionKind: "task_blocking_question",
      decisionTaskId: "T-A",
      blockingQuestionGeneration: genA1,
    });
    expect(useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey]).toMatchObject({
      topicKey: "task:T-B",
      pendingClientMessageId: "cm-b",
      decisionContext: {
        question: "Task B question?",
        blockingQuestionGeneration: genB1,
      },
    });
    expect(
      useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey]?.decisionContext
        ?.staleNotice,
    ).toBeUndefined();

    // Now stay on T-A (genA1) and receive a stale response with NO next generation (e.g. already resolved):
    // must keep genA1 locked & preserve submission intent (never downgrade to undefined/versionless).
    store.setActiveReplyTopic(agentKey, {
      topicKey: "task:T-A",
      taskId: "T-A",
      promptPreview: "Task A",
      routeMode: "auto",
      pendingClientMessageId: "cm-a1",
      pendingSubmissionSignature: "sig-a1",
      decisionContext: {
        kind: "task_blocking_question",
        taskId: "T-A",
        question: "Task A v1?",
        blockingQuestionGeneration: genA1,
      },
    });
    store.refreshActiveDecisionContext(agentKey, {
      expectedTarget: {
        topicKey: "task:T-A",
        taskId: "T-A",
        decisionKind: "task_blocking_question",
        decisionTaskId: "T-A",
        blockingQuestionGeneration: genA1,
      },
      question: undefined,
      blockingQuestionGeneration: undefined,
      staleNotice: "Stale resolved notice",
    });
    expect(useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey]).toMatchObject({
      topicKey: "task:T-A",
      pendingClientMessageId: "cm-a1",
      pendingSubmissionSignature: "sig-a1",
      decisionContext: {
        question: "Task A v1?",
        blockingQuestionGeneration: genA1,
        staleNotice: "Stale resolved notice",
      },
    });

    // When a valid new generation (genA2) arrives for the matching target, refresh generation & clear idempotency key.
    store.refreshActiveDecisionContext(agentKey, {
      expectedTarget: {
        topicKey: "task:T-A",
        taskId: "T-A",
        decisionKind: "task_blocking_question",
        decisionTaskId: "T-A",
        blockingQuestionGeneration: genA1,
      },
      question: "Task A v2?",
      blockingQuestionGeneration: genA2,
      staleNotice: "Stale updated notice",
    });
    expect(useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[agentKey]).toMatchObject({
      topicKey: "task:T-A",
      pendingClientMessageId: undefined,
      pendingSubmissionSignature: undefined,
      decisionContext: {
        question: "Task A v2?",
        blockingQuestionGeneration: genA2,
        staleNotice: "Stale updated notice",
      },
    });
  });

  it("omits retired durable business decisions on an older host", () => {
    mockIsCompactFormFactor = true;
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      supportsTaskLedger: true,
      supportsButlerV1: false,
      supportsDurableItems: true,
    });
    const decideWorkspaceTopic = vi.fn();
    const decideWorkspaceDurableItem = vi.fn();
    const item = {
      workspaceId: WORKSPACE_ID,
      requestId: "dur-main-decision",
      taskId: "T-main",
      sourceAgentId: MAIN_AGENT_ID,
      sourceTurnId: "turn-main-1",
      kind: "decision",
      title: "Main control decision",
      evidence: [],
      createdAt: "2026-06-01T00:01:00.000Z",
      revision: 1,
      status: "pending",
    } satisfies WorkspaceDurableItem;
    const listWorkspaceDurableItems = vi.fn(async () => ({
      requestId: "durable-list",
      items: [item],
      nextCursor: null,
      error: null,
    }));
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { decideWorkspaceTopic, decideWorkspaceDurableItem, listWorkspaceDurableItems },
    } as never);
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    qc.setQueryData(durableItemsQueryKey(SERVER_ID, WORKSPACE_ID), [item]);
    applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      tasks: [
        {
          taskId: "T-main",
          title: "Main task",
          tier: "T1",
          status: "in_progress",
          participants: [{ agentId: MAIN_AGENT_ID }],
          rootMessageId: "m-1",
          leadAgentId: MAIN_AGENT_ID,
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:01.000Z",
        },
      ],
    });

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={makeStreamItems()}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("task:T-main");
    expect(screen.queryByTestId("topic-decision-slot-task:T-main")).toBeNull();
    expect(decideWorkspaceDurableItem).not.toHaveBeenCalled();
    expect(decideWorkspaceTopic).not.toHaveBeenCalled();
  });

  it("renders a lightweight redirect strip for attributed bottom-bar prompts and scrolls to the target topic card on click", () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    qc.setQueryData(workspaceTopicAnchorsQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
      {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-orig",
        taskId: "T-orig",
        rootMessageId: "m-orig",
        rootPromptText: "Original database migration",
        title: "DB migration",
        attributedMessages: [
          {
            sourceMessageId: "m-extra",
            mode: "attach",
            attributedAt: "2026-06-01T00:00:05.000Z",
          },
        ],
        createdAt: "2026-06-01T00:00:01.000Z",
        updatedAt: "2026-06-01T00:00:05.000Z",
      },
    ]);
    qc.setQueryData(workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), []);

    const streamItems: StreamItem[] = [
      {
        kind: "user_message",
        id: "u-orig",
        messageId: "m-orig",
        text: "Original database migration",
        timestamp: new Date(1_000),
        timelineCursor: { epoch: "ep-1", seq: 1 },
      },
      {
        kind: "user_message",
        id: "u-extra",
        messageId: "m-extra",
        text: "Also add rollback index",
        timestamp: new Date(5_000),
        timelineCursor: { epoch: "ep-1", seq: 2 },
      },
      {
        kind: "assistant_message",
        id: "a-extra",
        messageId: "a-extra",
        topicKey: "task:T-orig",
        taskId: "T-orig",
        rootMessageId: "m-orig",
        text: "Added rollback index to the migration.",
        timestamp: new Date(6_000),
        timelineCursor: { epoch: "ep-1", seq: 3 },
      },
    ];

    render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={streamItems}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    openTopic("task:T-orig");
    const origCard = screen.getByTestId("topic-thread-card-task:T-orig");
    expect(origCard.textContent).toContain("Added rollback index to the migration.");
    expect(within(origCard).queryByText("Also add rollback index")).toBeNull();
    fireEvent.click(within(origCard).getByTestId("topic-activity-toggle-task:T-orig"));
    expect(within(origCard).getByText("Also add rollback index")).toBeTruthy();

    closeTopic();
    openTopic("msg:m-extra");
    expect(screen.queryByTestId("topic-thread-card-msg:m-extra")).toBeNull();
    expect(screen.getByTestId("topic-thread-card-task:T-orig")).toBeInstanceOf(HTMLElement);
    expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]).toMatchObject(
      {
        topicKey: "task:T-orig",
        taskId: "T-orig",
        rootMessageId: "m-orig",
        highlight: true,
      },
    );
  });

  it("isolates pending topic report highlights by requestId so stale requests never consume or cancel newer ones", () => {
    const scopeKey = buildSubagentReportScopeKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
    });
    useSubagentReportsStore.getState().resetAll();

    registerPendingTopicReportHighlight(scopeKey, 101, {
      reportId: "rep-1",
      threadEntryId: "entry-1",
    });
    registerPendingTopicReportHighlight(scopeKey, 102, {
      reportId: "rep-2",
      threadEntryId: "entry-2",
    });

    // Stale request 101 must neither cancel nor consume request 102's highlight.
    cancelPendingTopicReportHighlight(scopeKey, 101);
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]?.requestId).toBe(
      102,
    );
    expect(consumePendingTopicReportHighlight(scopeKey, 101)).toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]?.reportId).toBe(
      "rep-2",
    );

    // Mismatched predicate on request 102 does not consume it.
    expect(consumePendingTopicReportHighlight(scopeKey, 102, () => false)).toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]?.reportId).toBe(
      "rep-2",
    );

    // Exact request 102 consumes once and clears the slot.
    const consumed = consumePendingTopicReportHighlight(scopeKey, 102, () => true);
    expect(consumed?.reportId).toBe("rep-2");
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
    expect(consumePendingTopicReportHighlight(scopeKey, 102)).toBeNull();
  });

  it("prioritizes exact reply row, requires unique complete source identity for historical alias, and rejects ambiguous bare sourceMessageId", () => {
    const replyA: TopicUnit["replies"][number] = {
      kind: "thread_entry",
      id: "thread:entry-a",
      threadSeq: 1,
      seq: null,
      timestampMs: 1000,
      isUnread: true,
      entry: {
        entryId: "entry-a",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-dup",
        taskId: "T-dup",
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-a",
        sourceServerId: SERVER_ID,
        sourceMessageId: "shared-msg-1",
        text: "Report A body",
        status: "completed",
        seq: 1,
        createdAt: "2026-12-03T10:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
      },
    };
    const replyB: TopicUnit["replies"][number] = {
      ...replyA,
      id: "thread:entry-b",
      threadSeq: 2,
      entry: {
        ...replyA.entry,
        entryId: "entry-b",
        authorAgentId: "sub-b",
        sourceMessageId: "shared-msg-1",
        text: "Report B body",
        seq: 2,
      },
    };
    const topic: TopicUnit = {
      topicKey: "task:T-dup",
      taskId: "T-dup",
      rootItemId: "m-dup",
      rootMessageId: "m-dup",
      rootPrompt: {
        id: "m-dup",
        text: "Dup test",
        epoch: null,
        seq: null,
        timestampMs: 900,
        item: null,
      },
      task: null,
      replies: [replyA, replyB],
      processSteps: [],
      pendingInboxItems: [],
      linkedTodos: [],
      linkedDurableItems: [],
      linkedPermissions: [],
      fileConflicts: [],
      activeBlockingPrompt: null,
      latestSeq: null,
      latestTimestampMs: 1000,
      latestEpoch: null,
      unreadReplyCount: 2,
      firstUnreadReplyIndex: 0,
      isMarkedUnread: false,
      hasUnread: true,
      lifecycleStatus: "unread",
      retryCandidate: null,
    };

    // Exact row wins cleanly even when sourceMessageId collides across two subagents.
    const targetB = resolveTopicTargetForSubagentReport(
      [topic],
      {
        id: `report:${JSON.stringify([SERVER_ID, "sub-b", "shared-msg-1"])}`,
        reportKind: "confirmation",
        title: "Report B",
        sourceServerId: SERVER_ID,
        sourceAgentId: "sub-b",
        sourceAgentTitle: "Sub B",
        sourceMessageId: "shared-msg-1",
        threadEntryId: "entry-b",
        topicKey: "task:T-dup",
        taskId: "T-dup",
        epoch: null,
        seq: null,
        reportCreatedAtMs: 1000,
        reportLastActiveAtMs: 1000,
        isMultiTurn: false,
        hasWarning: true,
        isRead: false,
        isResolved: false,
        orderIndex: 1,
      },
      SERVER_ID,
    );
    expect(targetB?.replyItemId).toBe("thread:entry-b");

    // Historical alias succeeds ONLY when complete (serverId, agentId, messageId) matches uniquely.
    const aliasA = findUniqueReplyForSubagentReport(
      topic.replies,
      {
        sourceServerId: SERVER_ID,
        sourceAgentId: "sub-a",
        sourceMessageId: "shared-msg-1",
      },
      SERVER_ID,
    );
    expect(aliasA?.id).toBe("thread:entry-a");

    // Incomplete identity (missing sourceAgentId) returns undefined rather than guessing.
    expect(
      findUniqueReplyForSubagentReport(
        topic.replies,
        {
          sourceServerId: SERVER_ID,
          sourceAgentId: "",
          sourceMessageId: "shared-msg-1",
        },
        SERVER_ID,
      ),
    ).toBeUndefined();

    // Duplicate complete source identity is rejected as ambiguous instead of picking the first.
    const duplicateTopic: TopicUnit = {
      ...topic,
      replies: [
        replyA,
        { ...replyA, id: "thread:entry-a-dup", entry: { ...replyA.entry, entryId: "entry-a-dup" } },
      ],
    };
    expect(
      findTopicReplyForAttention(
        duplicateTopic,
        JSON.stringify([SERVER_ID, "sub-a", "shared-msg-1"]),
        SERVER_ID,
      ),
    ).toEqual({ status: "ambiguous" });

    // Bare non-tuple sourceMessageId is NEVER matched by findTopicReplyForAttention or pendingHighlightMatchesTopicReveal.
    expect(findTopicReplyForAttention(topic, "shared-msg-1", SERVER_ID)).toEqual({
      status: "missing",
    });
    expect(
      pendingHighlightMatchesTopicReveal(
        {
          reportId: "rep-a",
          threadEntryId: "entry-a",
          sourceServerId: SERVER_ID,
          sourceAgentId: "sub-a",
          sourceMessageId: "shared-msg-1",
        },
        { kind: "reply", itemId: "shared-msg-1" },
      ),
    ).toBe(false);
    expect(
      pendingHighlightMatchesTopicReveal(
        {
          reportId: "rep-a",
          threadEntryId: "entry-a",
          sourceServerId: SERVER_ID,
          sourceAgentId: "sub-a",
          sourceMessageId: "shared-msg-1",
        },
        { kind: "reply", itemId: JSON.stringify([SERVER_ID, "sub-a", "shared-msg-1"]) },
      ),
    ).toBe(true);
  });

  it("Native settle controller never bypasses via 450ms timer and enforces arrival, rest, re-measure, late-callback, drag, blur, and timeout invariants", () => {
    vi.useFakeTimers();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number | null | undefined) => {
      if (typeof id === "number") rafCallbacks.delete(id);
    };
    const flushRaf = () => {
      const batch = [...rafCallbacks.entries()];
      rafCallbacks.clear();
      for (const [, cb] of batch) cb(performance.now());
    };

    try {
      const makeSignals = (): NativeScrollSignals => ({
        onProgress: new Set(),
        onUserDrag: new Set(),
        onMomentumEnd: new Set(),
      });

      // Case 1: 450ms passes with NO scroll progress while NOT arrived -> MUST fail/cancel, NEVER bypass to land!
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        const scrollTo = vi.fn();
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => cb({ x: 0, y: 500, width: 360, height: 80 }),
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo,
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        expect(scrollTo).toHaveBeenCalledWith(388);
        vi.advanceTimersByTime(460);
        expect(landed).not.toHaveBeenCalled();
        expect(cancelled).toHaveBeenCalledTimes(1);
      }

      // Case 2: Scroll progresses past 450ms -> arrives at clamped target -> rests 140ms -> re-measures visible -> lands ONCE!
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        let scrollY = 0;
        let rowY = 500;
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => cb({ x: 0, y: rowY, width: 360, height: 80 }),
          getScrollMetrics: () => ({ scrollY, viewportHeight: 300, contentHeight: 600 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        // Clamped maxScrollY = 600 - 300 = 300 (desiredY = 388 -> clampedTargetY = 300).
        // Progress every 200ms (crosses 450ms mark while still scrolling — must NOT land or fail early).
        vi.advanceTimersByTime(200);
        scrollY = 120;
        rowY = 380;
        for (const fn of signals.onProgress) fn();
        vi.advanceTimersByTime(200);
        scrollY = 240;
        rowY = 260;
        for (const fn of signals.onProgress) fn();
        vi.advanceTimersByTime(100);
        expect(landed).not.toHaveBeenCalled();
        expect(cancelled).not.toHaveBeenCalled();

        // Final arrival at clamped maxScrollY = 300 (rowY = 200 inside viewport [100, 400]).
        scrollY = 300;
        rowY = 200;
        for (const fn of signals.onProgress) fn();
        // Before 140ms quiet window completes, still NOT landed!
        vi.advanceTimersByTime(100);
        expect(landed).not.toHaveBeenCalled();
        vi.advanceTimersByTime(50);
        expect(landed).toHaveBeenCalledTimes(1);
        expect(cancelled).not.toHaveBeenCalled();
      }

      // Case 3: Late measureInWindow callback arriving AFTER user drag or Android AppState blur is discarded!
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        const lateState: {
          pendingRowCb: ((rect: NativeWindowRect | null) => void) | null;
          focusListener: ((focused: boolean) => void) | null;
        } = { pendingRowCb: null, focusListener: null };
        let focused = true;
        let scrollY = 0;
        let calls = 0;
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => {
            calls += 1;
            if (calls === 1) cb({ x: 0, y: 500, width: 360, height: 80 });
            else lateState.pendingRowCb = cb;
          },
          getScrollMetrics: () => ({ scrollY, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => focused,
          subscribeFocus: (listener) => {
            lateState.focusListener = listener;
            return () => {
              lateState.focusListener = null;
            };
          },
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        scrollY = 388;
        for (const fn of signals.onProgress) fn();
        vi.advanceTimersByTime(150);
        expect(lateState.pendingRowCb).not.toBeNull();
        // Android foreground AppState "blur" arrives while measureInWindow is in flight!
        focused = false;
        lateState.focusListener?.(false);
        expect(cancelled).toHaveBeenCalledTimes(1);
        // Late measureInWindow callback now resolves with visible rect -> MUST be ignored!
        lateState.pendingRowCb?.({ x: 0, y: 112, width: 360, height: 80 });
        expect(landed).not.toHaveBeenCalled();
        expect(cancelled).toHaveBeenCalledTimes(1);
      }

      // Case 4: User drag mid-animation cancels immediately; hard timeout cancels endless motion.
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => cb({ x: 0, y: 500, width: 360, height: 80 }),
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        for (const fn of signals.onUserDrag) fn();
        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(landed).not.toHaveBeenCalled();
        flushRaf();
        expect(landed).not.toHaveBeenCalled();
      }

      // Case 5: Endless scroll progress hits 2500ms hard timeout and cancels cleanly.
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        let scrollY = 0;
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => cb({ x: 0, y: 900, width: 360, height: 80 }),
          getScrollMetrics: () => ({ scrollY, viewportHeight: 300, contentHeight: 2000 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        for (let step = 0; step < 10; step += 1) {
          vi.advanceTimersByTime(260);
          scrollY += 20;
          for (const fn of signals.onProgress) fn();
        }
        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(landed).not.toHaveBeenCalled();
      }
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      vi.useRealTimers();
    }
  });

  it("Native settle controller handles dropped initial/aligned measurement callbacks, shifted alignment, and newer request isolation", () => {
    vi.useFakeTimers();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number | null | undefined) => {
      if (typeof id === "number") rafCallbacks.delete(id);
    };
    const flushRaf = () => {
      const batch = [...rafCallbacks.entries()];
      rafCallbacks.clear();
      for (const [, cb] of batch) cb(performance.now());
    };
    const makeSignals = (): NativeScrollSignals => ({
      onProgress: new Set(),
      onUserDrag: new Set(),
      onMomentumEnd: new Set(),
    });

    try {
      // Case 1: Dropped initial measureViewport callback MUST still exit cleanly at bounded timeout.
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        startNativeAttentionReveal({
          measureViewport: () => {
            // Never invokes callback (e.g. unmounted/detached native view)
          },
          measureRow: () => {},
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        vi.advanceTimersByTime(460);
        expect(landed).not.toHaveBeenCalled();
        expect(cancelled).toHaveBeenCalledTimes(1);
      }

      // Case 2: Already-aligned branch with dropped verification measureRow callback MUST exit cleanly.
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        let rowCalls = 0;
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => {
            rowCalls += 1;
            if (rowCalls === 1) {
              // Row is already aligned at viewportTop + 12 (desiredY === currentScrollY === 0).
              cb({ x: 0, y: 112, width: 360, height: 80 });
            }
            // Second verification measureInWindow callback is lost.
          },
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        flushRaf();
        expect(rowCalls).toBe(2);
        expect(landed).not.toHaveBeenCalled();
        vi.advanceTimersByTime(460);
        expect(landed).not.toHaveBeenCalled();
        expect(cancelled).toHaveBeenCalledTimes(1);
      }

      // Case 3: Already-aligned branch where row shifts offscreen before verification cancels cleanly.
      {
        const signals = makeSignals();
        const landed = vi.fn();
        const cancelled = vi.fn();
        let rowCalls = 0;
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => {
            rowCalls += 1;
            if (rowCalls === 1) cb({ x: 0, y: 112, width: 360, height: 80 });
            else cb({ x: 0, y: 600, width: 360, height: 80 });
          },
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => true,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: landed,
          onCancelledOrFailed: cancelled,
        });
        flushRaf();
        expect(landed).not.toHaveBeenCalled();
        expect(cancelled).toHaveBeenCalledTimes(1);
      }

      // Case 4: Newer request supersedes stale request; stale timeout MUST NOT cancel/clobber newer request.
      {
        const signals = makeSignals();
        let activeRequestId = 1;
        const staleLanded = vi.fn();
        const staleCancelled = vi.fn();
        const newerLanded = vi.fn();
        const newerCancelled = vi.fn();
        startNativeAttentionReveal({
          measureViewport: () => {},
          measureRow: () => {},
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => activeRequestId === 1,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: staleLanded,
          onCancelledOrFailed: staleCancelled,
        });
        activeRequestId = 2;
        startNativeAttentionReveal({
          measureViewport: (cb) => cb({ x: 0, y: 100, width: 360, height: 300 }),
          measureRow: (cb) => cb({ x: 0, y: 112, width: 360, height: 80 }),
          getScrollMetrics: () => ({ scrollY: 0, viewportHeight: 300, contentHeight: 1200 }),
          scrollTo: () => {},
          nativeScrollSignals: signals,
          isCurrent: () => activeRequestId === 2,
          isAppFocused: () => true,
          subscribeFocus: () => () => {},
          onLanded: newerLanded,
          onCancelledOrFailed: newerCancelled,
        });
        flushRaf();
        vi.advanceTimersByTime(500);
        expect(staleLanded).not.toHaveBeenCalled();
        expect(newerLanded).toHaveBeenCalledTimes(1);
        expect(newerCancelled).not.toHaveBeenCalled();
      }

      expect(
        isNativeWindowRectVisibleInViewport(
          { x: 0, y: 100, width: 360, height: 300 },
          { x: 400, y: 150, width: 360, height: 80 },
        ),
      ).toBe(false);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      vi.useRealTimers();
    }
  });

  it("same-full-source independent reports stay separated in reply classification, offscreen fallback, and highlight matching", () => {
    const explicitSourceMessageId = JSON.stringify([SERVER_ID, "sub-same", "same-msg-id"]);
    const reply1: Extract<TopicUnit["replies"][number], { kind: "thread_entry" }> = {
      kind: "thread_entry",
      id: "thread:entry-1",
      threadSeq: 1,
      seq: null,
      timestampMs: 1000,
      isUnread: true,
      entry: {
        entryId: "entry-1",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-same",
        taskId: "T-same",
        rootMessageId: "root-same",
        seq: 1,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-same",
        authorTitle: "Same Subagent",
        sourceServerId: SERVER_ID,
        sourceMessageId: explicitSourceMessageId,
        reportKind: "confirmation",
        text: "First report body",
        status: "completed",
        createdAt: "2026-06-01T00:00:01.000Z",
        updatedAt: "2026-06-01T00:00:01.000Z",
      },
    };
    const reply2: Extract<TopicUnit["replies"][number], { kind: "thread_entry" }> = {
      ...reply1,
      id: "thread:entry-2",
      threadSeq: 2,
      timestampMs: 2000,
      entry: {
        ...reply1.entry,
        entryId: "entry-2",
        seq: 2,
        text: "Second report body",
        createdAt: "2026-06-01T00:00:02.000Z",
        updatedAt: "2026-06-01T00:00:02.000Z",
      },
    };
    const controlView = {
      scope: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-same",
        taskId: "T-same",
        rootMessageId: "root-same",
      },
      revision: 1,
      delegations: [],
      reportCoverage: {
        revision: 1,
        required: 1,
        received: 1,
        reports: [
          {
            delegationId: "del-same",
            state: "received" as const,
            recipient: { targetServerId: SERVER_ID, targetAgentId: "sub-same" },
            sourceMessageId: explicitSourceMessageId,
          },
        ],
      },
      acceptance: { state: "not_requested" as const },
      inputs: [],
      permissions: [],
      milestones: [],
    };

    // Two same-lane thread entries with the exact same (serverId, agentId, sourceMessageId) MUST stay independent
    // rather than collapsing into a single merged requiredReport slot.
    const classified = classifyTopicCardReplies(
      [reply1, reply2],
      undefined,
      undefined,
      controlView,
      SERVER_ID,
      true,
    );
    expect(classified.requiredReports.size).toBe(0);
    expect(classified.activity.map((r) => r.id)).toEqual(["thread:entry-1", "thread:entry-2"]);

    // A stream report + thread mirror with the same unique source still merge cleanly.
    const streamMirror: Extract<TopicUnit["replies"][number], { kind: "subagent_report" }> = {
      kind: "subagent_report",
      id: "stream-mirror-1",
      senderId: "sub-same",
      senderServerId: SERVER_ID,
      senderTitle: "Same Subagent",
      status: "completed",
      reportKind: "confirmation",
      reportMessageId: "same-msg-id",
      taskId: "T-same",
      rootMessageId: "root-same",
      text: "Mirror text",
      epoch: "ep-1",
      seq: 1,
      timestampMs: 1000,
      isUnread: true,
    };
    const mergedClassified = classifyTopicCardReplies(
      [streamMirror, reply1],
      undefined,
      undefined,
      controlView,
      SERVER_ID,
      true,
    );
    expect(mergedClassified.requiredReports.get("del-same")?.replyIds).toEqual([
      "stream-mirror-1",
      "thread:entry-1",
    ]);

    // An offscreen degraded report (`thread:entry-offscreen`) MUST NOT hijack loaded sibling `thread:entry-1`
    // that happens to share the same (serverId, agentId, sourceMessageId); it preserves a legal offscreen jump.
    const singleLoadedTopic: TopicUnit = {
      topicKey: "task:T-same",
      taskId: "T-same",
      rootItemId: "root-1",
      rootMessageId: "root-same",
      rootPrompt: {
        id: "root-1",
        text: "Same source topic",
        timestampMs: 900,
        seq: 0,
        epoch: "ep-1",
        item: {
          kind: "user_message",
          id: "root-1",
          text: "Same source topic",
          timestamp: new Date(900),
        },
      },
      task: null,
      replies: [reply1],
      processSteps: [],
      pendingInboxItems: [],
      linkedTodos: [],
      linkedDurableItems: [],
      linkedPermissions: [],
      fileConflicts: [],
      activeBlockingPrompt: null,
      latestSeq: null,
      latestTimestampMs: 1000,
      latestEpoch: null,
      unreadReplyCount: 1,
      firstUnreadReplyIndex: 0,
      isMarkedUnread: false,
      hasUnread: true,
      lifecycleStatus: "unread",
      retryCandidate: null,
    };
    const offscreenTarget = resolveTopicTargetForSubagentReport(
      [singleLoadedTopic],
      {
        id: "thread:entry-offscreen",
        reportKind: "confirmation",
        title: "Offscreen sibling",
        sourceServerId: SERVER_ID,
        sourceAgentId: "sub-same",
        sourceAgentTitle: "Same Subagent",
        sourceMessageId: "same-msg-id",
        threadEntryId: "entry-offscreen",
        topicKey: "task:T-same",
        taskId: "T-same",
        epoch: null,
        seq: null,
        reportCreatedAtMs: 3000,
        reportLastActiveAtMs: 3000,
        isMultiTurn: false,
        hasWarning: true,
        isRead: false,
        isResolved: false,
        orderIndex: 1,
      },
      SERVER_ID,
    );
    expect(offscreenTarget).toEqual({
      topicKey: "task:T-same",
      taskId: "T-same",
      rootMessageId: "root-same",
      replyItemId: "thread:entry-offscreen",
    });

    // Pending highlight with exact threadEntryId rejects a mismatched same-lane resolvedReplyId,
    // while cross-representation unique alias (streamItemId -> thread:entry-1) and pure historical
    // alias match cleanly; buildTopicJumpHighlightTarget normalizes to verified row ID while keeping reportId.
    expect(
      pendingHighlightMatchesTopicReveal(
        {
          reportId: "thread:entry-2",
          threadEntryId: "entry-2",
          sourceServerId: SERVER_ID,
          sourceAgentId: "sub-same",
          sourceMessageId: "same-msg-id",
        },
        { kind: "reply", itemId: JSON.stringify([SERVER_ID, "sub-same", "same-msg-id"]) },
        "thread:entry-1",
      ),
    ).toBe(false);
    expect(
      pendingHighlightMatchesTopicReveal(
        {
          reportId: `report:${JSON.stringify([SERVER_ID, "sub-same", "same-msg-id"])}`,
          sourceServerId: SERVER_ID,
          sourceAgentId: "sub-same",
          sourceMessageId: "same-msg-id",
        },
        { kind: "reply", itemId: JSON.stringify([SERVER_ID, "sub-same", "same-msg-id"]) },
        "thread:entry-1",
      ),
    ).toBe(true);
    expect(
      pendingHighlightMatchesTopicReveal(
        {
          reportId: "stream:stream-cross-1",
          streamItemId: "stream-cross-1",
          sourceServerId: SERVER_ID,
          sourceAgentId: "sub-same",
          sourceMessageId: "same-msg-id",
        },
        { kind: "reply", itemId: JSON.stringify([SERVER_ID, "sub-same", "same-msg-id"]) },
        "thread:entry-1",
      ),
    ).toBe(true);

    // Cross-representation report (streamItemId only, any stable report.id format) resolves uniquely
    // to thread:entry-1 and buildTopicJumpHighlightTarget records threadEntryId without stale streamItemId.
    const crossRepTarget = resolveTopicTargetForSubagentReport(
      [singleLoadedTopic],
      {
        id: "stream:stream-cross-1",
        reportKind: "confirmation",
        title: "Cross-rep report",
        sourceServerId: SERVER_ID,
        sourceAgentId: "sub-same",
        sourceAgentTitle: "Same Subagent",
        sourceMessageId: "same-msg-id",
        streamItemId: "stream-cross-1",
        topicKey: "task:T-same",
        taskId: "T-same",
        epoch: null,
        seq: null,
        reportCreatedAtMs: 1000,
        reportLastActiveAtMs: 1000,
        isMultiTurn: false,
        hasWarning: true,
        isRead: false,
        isResolved: false,
        orderIndex: 0,
      },
      SERVER_ID,
    );
    expect(crossRepTarget?.replyItemId).toBe("thread:entry-1");
    expect(
      buildTopicJumpHighlightTarget(
        {
          reportId: "stream:stream-cross-1",
          sourceServerId: SERVER_ID,
          sourceAgentId: "sub-same",
          sourceMessageId: "same-msg-id",
        },
        crossRepTarget!.replyItemId!,
      ),
    ).toEqual({
      reportId: "stream:stream-cross-1",
      threadEntryId: "entry-1",
      sourceServerId: SERVER_ID,
      sourceAgentId: "sub-same",
      sourceMessageId: "same-msg-id",
    });
  });

  it("computeSeenTopicWatermark advances normal topic watermark past confirmation replies without creating an unread barrier", () => {
    const confirmationReply: Extract<TopicUnit["replies"][number], { kind: "thread_entry" }> = {
      kind: "thread_entry",
      id: "thread:conf-1",
      threadSeq: 1,
      seq: null,
      timestampMs: 1000,
      isUnread: true,
      entry: {
        entryId: "conf-1",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-wm",
        taskId: "T-wm",
        rootMessageId: "root-wm",
        seq: 1,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-1",
        authorTitle: "Sub 1",
        sourceServerId: SERVER_ID,
        sourceMessageId: "msg-conf-1",
        reportKind: "confirmation",
        text: "Please confirm deployment",
        status: "completed",
        createdAt: "2026-06-01T00:00:01.000Z",
        updatedAt: "2026-06-01T00:00:01.000Z",
      },
    };
    const normalReplyAfterConfirmation: Extract<
      TopicUnit["replies"][number],
      { kind: "thread_entry" }
    > = {
      kind: "thread_entry",
      id: "thread:norm-2",
      threadSeq: 2,
      seq: null,
      timestampMs: 2000,
      isUnread: true,
      entry: {
        entryId: "norm-2",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-wm",
        taskId: "T-wm",
        rootMessageId: "root-wm",
        seq: 2,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-1",
        authorTitle: "Sub 1",
        sourceServerId: SERVER_ID,
        sourceMessageId: "msg-norm-2",
        reportKind: "finding",
        text: "Normal finding after confirmation",
        status: "completed",
        createdAt: "2026-06-01T00:00:02.000Z",
        updatedAt: "2026-06-01T00:00:02.000Z",
      },
    };
    const makeTopic = (replies: TopicUnit["replies"]): TopicUnit => ({
      topicKey: "task:T-wm",
      taskId: "T-wm",
      rootItemId: "root-wm",
      rootMessageId: "root-wm",
      rootPrompt: {
        id: "root-wm",
        text: "Watermark topic",
        timestampMs: 500,
        seq: 0,
        epoch: "ep-1",
        item: {
          kind: "user_message",
          id: "root-wm",
          text: "Watermark topic",
          timestamp: new Date(500),
        },
      },
      task: null,
      replies,
      processSteps: [],
      pendingInboxItems: [],
      linkedTodos: [],
      linkedDurableItems: [],
      linkedPermissions: [],
      fileConflicts: [],
      activeBlockingPrompt: null,
      latestSeq: null,
      latestTimestampMs: 2000,
      latestEpoch: null,
      unreadReplyCount: replies.length,
      firstUnreadReplyIndex: 0,
      isMarkedUnread: false,
      hasUnread: true,
      lifecycleStatus: "unread",
      retryCandidate: null,
    });

    // Normal topic read watermark advances across confirmation + subsequent normal reply without blocking.
    // Directory confirmation `hasWarning` is governed solely by `useSubagentReportsStore`.
    expect(
      computeSeenTopicWatermark({
        topic: makeTopic([confirmationReply, normalReplyAfterConfirmation]),
        railBodyOffsetY: 0,
        replyLayouts: new Map(),
        isVisibleInViewport: true,
      }),
    ).toEqual({
      seq: null,
      timestampMs: 2000,
      fallbackItemIds: ["thread:conf-1", "thread:norm-2"],
    });
  });

  it("terminates missing-topic and missing-reply attention jumps immediately after bounded pagination exhaustion and allows subsequent jumps", async () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
    });
    useSessionStore.setState((prev) => ({
      sessions: {
        ...prev.sessions,
        [SERVER_ID]: {
          ...prev.sessions[SERVER_ID]!,
          client: {} as never,
          agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, true]]),
        },
      },
    }));
    const fetchTimeline = vi
      .spyOn(getHostRuntimeStore(), "fetchAgentTimeline")
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return {} as never;
      });
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    const scopeKey = buildSubagentReportScopeKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
    });

    const missingReqId = useTopicStreamViewStore
      .getState()
      .requestScrollToTopic(agentKey, "task:missing-topic", true, {
        workspaceId: WORKSPACE_ID,
        attention: { kind: "reply", itemId: "thread:missing-row" },
      });
    registerPendingTopicReportHighlight(scopeKey, missingReqId, {
      reportId: "thread:missing-row",
      threadEntryId: "missing-row",
    });

    const qc = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );

    // Exhausts bounded 4-page history fetches and immediately terminates pending scroll + pending highlight.
    await vi.waitFor(() => {
      expect(fetchTimeline).toHaveBeenCalledTimes(4);
      expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]).toBeNull();
    });
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();

    // Subsequent valid jump works cleanly after prior exhaustion.
    const validEntry: TopicThreadEntry = {
      entryId: "entry-valid-after",
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey: "task:T-valid-after",
      taskId: "T-valid-after",
      rootMessageId: "root-valid-after",
      seq: 1,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: MAIN_AGENT_ID,
      authorAgentId: "sub-after",
      authorTitle: "Sub After",
      sourceServerId: SERVER_ID,
      sourceMessageId: "msg-after",
      reportKind: "confirmation",
      text: "Valid report after exhaustion",
      status: "completed",
      createdAt: "2026-06-01T00:01:00.000Z",
      updatedAt: "2026-06-01T00:01:00.000Z",
    };
    qc.setQueryData(workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
      validEntry,
    ]);
    qc.setQueryData(workspaceTopicAnchorsQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
      {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-valid-after",
        taskId: "T-valid-after",
        rootMessageId: "root-valid-after",
        rootPromptText: "Valid topic after exhaustion",
        createdAt: "2026-06-01T00:00:30.000Z",
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    ]);
    useTopicStreamViewStore.getState().requestScrollToTopic(agentKey, "task:T-valid-after", true, {
      workspaceId: WORKSPACE_ID,
      attention: { kind: "reply", itemId: "thread:entry-valid-after" },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <PaneProvider value={makePaneContextValue()}>
          <TopicStreamList
            workspaceHasTopic
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            mainAgentId={MAIN_AGENT_ID}
            streamItems={[]}
            streamHead={[]}
            pendingPermissions={[]}
            isTurnActive={false}
            isPaneFocused={true}
          />
        </PaneProvider>
      </QueryClientProvider>,
    );
    await vi.waitFor(() => {
      expect(screen.getByText("Valid report after exhaustion")).toBeTruthy();
    });
  });

  it("enforces requestId/CAS overall deadline across unready topic list, unmeasured container layout, concurrent superseding request, and unmount/remount", async () => {
    vi.useFakeTimers();
    try {
      seedSession({
        supportsTopicThreads: true,
        supportsTopicReadState: true,
      });
      const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
      const scopeKey = buildSubagentReportScopeKey({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
      });

      // Case 1: Pre-measurement stall when topic list is NOT ready (`isTimelineSynced = false`).
      useSessionStore.setState((prev) => ({
        sessions: {
          ...prev.sessions,
          [SERVER_ID]: {
            ...prev.sessions[SERVER_ID]!,
            agentAuthoritativeHistoryApplied: new Map([[MAIN_AGENT_ID, false]]),
            agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, false]]),
          },
        },
      }));
      const reqUnready = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(agentKey, "task:never-synced", true, {
          workspaceId: WORKSPACE_ID,
          attention: { kind: "reply", itemId: "thread:unready-row" },
        });
      registerPendingTopicReportHighlight(scopeKey, reqUnready, {
        reportId: "thread:unready-row",
        threadEntryId: "unready-row",
      });

      const qc1 = new QueryClient();
      const firstMount = render(
        <QueryClientProvider client={qc1}>
          <PaneProvider value={makePaneContextValue()}>
            <TopicStreamList
              workspaceHasTopic
              serverId={SERVER_ID}
              workspaceId={WORKSPACE_ID}
              mainAgentId={MAIN_AGENT_ID}
              streamItems={[]}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused={true}
            />
          </PaneProvider>
        </QueryClientProvider>,
      );

      act(() => {
        vi.advanceTimersByTime(ATTENTION_JUMP_OVERALL_DEADLINE_MS - 100);
      });
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.requestId,
      ).toBe(reqUnready);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]).toBeNull();
      expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
      firstMount.unmount();

      // Case 2: Pre-measurement stall when topic exists & opens detail, but container/card layout never fires (`!layout`).
      useSessionStore.setState((prev) => ({
        sessions: {
          ...prev.sessions,
          [SERVER_ID]: {
            ...prev.sessions[SERVER_ID]!,
            agentAuthoritativeHistoryApplied: new Map([[MAIN_AGENT_ID, true]]),
            agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, false]]),
          },
        },
      }));
      const qc2 = new QueryClient();
      const layoutStallEntry: TopicThreadEntry = {
        entryId: "entry-layout-stall",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-layout-stall",
        taskId: "T-layout-stall",
        rootMessageId: "root-layout-stall",
        seq: 1,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-stall",
        authorTitle: "Stall Sub",
        sourceServerId: SERVER_ID,
        sourceMessageId: "msg-layout-stall",
        reportKind: "confirmation",
        text: "Unmeasured container report",
        status: "completed",
        createdAt: "2026-06-01T00:01:00.000Z",
        updatedAt: "2026-06-01T00:01:00.000Z",
      };
      qc2.setQueryData(workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
        layoutStallEntry,
      ]);
      qc2.setQueryData(workspaceTopicAnchorsQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID), [
        {
          workspaceId: WORKSPACE_ID,
          mainAgentId: MAIN_AGENT_ID,
          topicKey: "task:T-layout-stall",
          taskId: "T-layout-stall",
          rootMessageId: "root-layout-stall",
          rootPromptText: "Layout stall topic",
          createdAt: "2026-06-01T00:00:30.000Z",
          updatedAt: "2026-06-01T00:01:00.000Z",
        },
      ]);
      const reqLayoutStall = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(agentKey, "task:T-layout-stall", true, {
          workspaceId: WORKSPACE_ID,
          attention: { kind: "reply", itemId: "thread:entry-layout-stall" },
        });
      registerPendingTopicReportHighlight(scopeKey, reqLayoutStall, {
        reportId: "thread:entry-layout-stall",
        threadEntryId: "entry-layout-stall",
      });
      const secondMount = render(
        <QueryClientProvider client={qc2}>
          <PaneProvider value={makePaneContextValue()}>
            <TopicStreamList
              workspaceHasTopic
              serverId={SERVER_ID}
              workspaceId={WORKSPACE_ID}
              mainAgentId={MAIN_AGENT_ID}
              streamItems={[]}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused={true}
            />
          </PaneProvider>
        </QueryClientProvider>,
      );

      // In jsdom onLayout never fires, so !layout stalls forever without the overall deadline.
      act(() => {
        vi.advanceTimersByTime(ATTENTION_JUMP_OVERALL_DEADLINE_MS + 100);
      });
      expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]).toBeNull();
      expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();

      // Case 3: Concurrent newer request supersedes Request A halfway through deadline:
      // Request A's old timer MUST NOT clobber Request B or Request B's pending highlight!
      let reqA = 0;
      let reqB = 0;
      act(() => {
        reqA = useTopicStreamViewStore
          .getState()
          .requestScrollToTopic(agentKey, "task:T-layout-stall", true, {
            workspaceId: WORKSPACE_ID,
            attention: { kind: "reply", itemId: "thread:entry-layout-stall" },
          });
        registerPendingTopicReportHighlight(scopeKey, reqA, {
          reportId: "thread:entry-layout-stall",
          threadEntryId: "entry-layout-stall",
        });
      });
      act(() => {
        vi.advanceTimersByTime(ATTENTION_JUMP_OVERALL_DEADLINE_MS - 1000);
      });
      act(() => {
        reqB = useTopicStreamViewStore
          .getState()
          .requestScrollToTopic(agentKey, "task:T-layout-stall", true, {
            workspaceId: WORKSPACE_ID,
            attention: { kind: "reply", itemId: "thread:entry-layout-stall" },
          });
        registerPendingTopicReportHighlight(scopeKey, reqB, {
          reportId: "thread:entry-layout-stall",
          threadEntryId: "entry-layout-stall",
        });
      });
      // Advance past reqA's original deadline (+1500ms), still well within reqB's deadline:
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.requestId,
      ).toBe(reqB);
      expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]?.requestId).toBe(
        reqB,
      );

      // Case 4: Unmount before reqB expires, then remount with reqC:
      // reqB's cancelled timer MUST NOT clobber reqC!
      secondMount.unmount();
      await Promise.resolve();
      let reqC = 0;
      act(() => {
        reqC = useTopicStreamViewStore
          .getState()
          .requestScrollToTopic(agentKey, "task:T-layout-stall", true, {
            workspaceId: WORKSPACE_ID,
            attention: { kind: "reply", itemId: "thread:entry-layout-stall" },
          });
        registerPendingTopicReportHighlight(scopeKey, reqC, {
          reportId: "thread:entry-layout-stall",
          threadEntryId: "entry-layout-stall",
        });
      });
      const thirdMount = render(
        <QueryClientProvider client={qc2}>
          <PaneProvider value={makePaneContextValue()}>
            <TopicStreamList
              workspaceHasTopic
              serverId={SERVER_ID}
              workspaceId={WORKSPACE_ID}
              mainAgentId={MAIN_AGENT_ID}
              streamItems={[]}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused={true}
            />
          </PaneProvider>
        </QueryClientProvider>,
      );
      // Advance past when reqB would have expired (+3500ms) but before reqC expires:
      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]?.requestId,
      ).toBe(reqC);
      expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]?.requestId).toBe(
        reqC,
      );
      // Once reqC's own deadline expires, reqC cleans up cleanly.
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]).toBeNull();
      expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
      thirdMount.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prioritizes exact threadEntryId before streamItemId for merged dual-written reports while keeping per-ID ambiguity protection and offscreen fallback", () => {
    const corrA = JSON.stringify([SERVER_ID, "sub-a", "corr-dual-1"]);
    const streamReplyA: Extract<TopicUnit["replies"][number], { kind: "subagent_report" }> = {
      kind: "subagent_report",
      id: "stream-dual-1",
      senderId: "sub-a",
      senderServerId: SERVER_ID,
      senderTitle: "Worker A",
      reportMessageId: corrA,
      reportKind: "confirmation",
      status: "completed",
      text: "Approve migration?",
      rootMessageId: "root-dual",
      epoch: "ep-1",
      seq: 2,
      timestampMs: 2000,
      isUnread: true,
    };
    const threadReplyA: Extract<TopicUnit["replies"][number], { kind: "thread_entry" }> = {
      kind: "thread_entry",
      id: "thread:entry-dual-1",
      entry: {
        entryId: "entry-dual-1",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "msg:root-dual",
        rootMessageId: "root-dual",
        seq: 1,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-a",
        sourceServerId: SERVER_ID,
        authorTitle: "Worker A",
        sourceMessageId: corrA,
        reportKind: "confirmation",
        reportCorrelationId: corrA,
        text: "Approve migration?",
        status: "completed",
        createdAt: "2026-12-03T10:00:02.000Z",
        updatedAt: "2026-12-03T10:00:02.000Z",
      },
      threadSeq: 1,
      seq: null,
      timestampMs: 2000,
      isUnread: true,
    };
    const baseTopic: TopicUnit = {
      topicKey: "msg:root-dual",
      rootItemId: "root-item",
      rootMessageId: "root-dual",
      task: null,
      rootPrompt: {
        id: "root-item",
        messageId: "root-dual",
        text: "Run dual-write test",
        epoch: "ep-1",
        seq: 1,
        timestampMs: 1000,
        item: null,
      },
      leadAgentId: "sub-a",
      leadTitle: "Worker A",
      replies: [streamReplyA, threadReplyA],
      processSteps: [],
      pendingInboxItems: [],
      linkedTodos: [],
      linkedDurableItems: [],
      linkedPermissions: [],
      fileConflicts: [],
      activeBlockingPrompt: null,
      latestSeq: 2,
      latestTimestampMs: 2000,
      latestEpoch: "ep-1",
      unreadReplyCount: 2,
      firstUnreadReplyIndex: 0,
      isMarkedUnread: false,
      hasUnread: true,
      lifecycleStatus: "unread",
      retryCandidate: null,
    };
    const mergedReport = {
      id: `report:${corrA}`,
      reportCorrelationId: corrA,
      reportKind: "confirmation" as const,
      title: "Approve migration?",
      sourceServerId: SERVER_ID,
      sourceAgentId: "sub-a",
      sourceAgentTitle: "Worker A",
      sourceMessageId: corrA,
      streamItemId: "stream-dual-1",
      threadEntryId: "entry-dual-1",
      topicKey: "msg:root-dual",
      rootMessageId: "root-dual",
      epoch: "ep-1",
      seq: 2,
      reportCreatedAtMs: 2000,
      reportLastActiveAtMs: 2000,
      isMultiTurn: false,
      hasWarning: true,
      isRead: false,
      isResolved: false,
      orderIndex: 0,
    };

    // When both rows are present on the topic, exact threadEntryId wins cleanly instead of returning ambiguous/null.
    expect(resolveTopicTargetForSubagentReport([baseTopic], mergedReport, SERVER_ID)).toEqual({
      topicKey: "msg:root-dual",
      taskId: undefined,
      rootMessageId: "root-dual",
      replyItemId: "thread:entry-dual-1",
    });
    expect(findUniqueReplyForSubagentReport(baseTopic.replies, mergedReport, SERVER_ID)?.id).toBe(
      "thread:entry-dual-1",
    );

    // When only streamItemId is present in the topic, falls back cleanly to streamItemId.
    const streamOnlyTopic: TopicUnit = { ...baseTopic, replies: [streamReplyA] };
    expect(resolveTopicTargetForSubagentReport([streamOnlyTopic], mergedReport, SERVER_ID)).toEqual(
      {
        topicKey: "msg:root-dual",
        taskId: undefined,
        rootMessageId: "root-dual",
        replyItemId: "stream-dual-1",
      },
    );

    // Ambiguity within the SAME threadEntryId or SAME streamItemId still fails closed (returns null / undefined).
    const dupThreadTopic: TopicUnit = {
      ...baseTopic,
      replies: [threadReplyA, { ...threadReplyA }],
    };
    expect(
      resolveTopicTargetForSubagentReport([dupThreadTopic], mergedReport, SERVER_ID),
    ).toBeNull();
    expect(
      findUniqueReplyForSubagentReport(dupThreadTopic.replies, mergedReport, SERVER_ID),
    ).toBeUndefined();

    const dupStreamTopic: TopicUnit = {
      ...baseTopic,
      replies: [streamReplyA, { ...streamReplyA }],
    };
    expect(
      resolveTopicTargetForSubagentReport([dupStreamTopic], mergedReport, SERVER_ID),
    ).toBeNull();
    expect(
      findUniqueReplyForSubagentReport(dupStreamTopic.replies, mergedReport, SERVER_ID),
    ).toBeUndefined();

    // Offscreen merged report falls back legally to thread:<threadEntryId>.
    const emptyRepliesTopic: TopicUnit = { ...baseTopic, replies: [] };
    expect(
      resolveTopicTargetForSubagentReport([emptyRepliesTopic], mergedReport, SERVER_ID),
    ).toEqual({
      topicKey: "msg:root-dual",
      taskId: undefined,
      rootMessageId: "root-dual",
      replyItemId: "thread:entry-dual-1",
    });
  });

  it("projectTopicUnits prefers the Topic row only for explicitly correlated same-topic dual-writes while keeping legacy and independent reports separate", () => {
    const corrA = JSON.stringify([SERVER_ID, "sub-a", "corr-a"]);
    const corrB = JSON.stringify([SERVER_ID, "sub-a", "corr-b"]);
    const rootItem: StreamItem = {
      kind: "user_message",
      id: "root-item-corr",
      messageId: "root-corr",
      text: "Verify dual-written reports",
      timestamp: new Date("2026-12-03T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-1", seq: 1 },
    };
    const makeStreamReport = (input: {
      id: string;
      callId: string;
      text: string;
      seq: number;
      reportCorrelationId?: string;
    }): StreamItem => ({
      kind: "tool_call",
      id: input.id,
      timestamp: new Date(`2026-12-03T10:00:0${input.seq}.000Z`),
      timelineCursor: { epoch: "ep-1", seq: input.seq },
      rootMessageId: "root-corr",
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          name: "paseo_report_to_parent",
          callId: input.callId,
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            event: "message",
            sender: { id: "sub-a", serverId: SERVER_ID, title: "Worker A" },
            text: input.text,
            reportStatus: "completed",
            reportKind: "confirmation",
            rootMessageId: "root-corr",
            ...(input.reportCorrelationId
              ? { reportCorrelationId: input.reportCorrelationId }
              : {}),
          },
        },
      },
    });
    const makeThreadReport = (input: {
      entryId: string;
      seq: number;
      sourceMessageId: string;
      text: string;
      reportCorrelationId?: string;
    }): TopicThreadEntry => ({
      entryId: input.entryId,
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey: "msg:root-corr",
      rootMessageId: "root-corr",
      seq: input.seq,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: MAIN_AGENT_ID,
      authorAgentId: "sub-a",
      sourceServerId: SERVER_ID,
      authorTitle: "Worker A",
      sourceMessageId: input.sourceMessageId,
      reportStatus: "completed",
      reportKind: "confirmation",
      ...(input.reportCorrelationId ? { reportCorrelationId: input.reportCorrelationId } : {}),
      text: input.text,
      status: "completed",
      createdAt: `2026-12-03T10:00:0${input.seq}.000Z`,
      updatedAt: `2026-12-03T10:00:0${input.seq}.000Z`,
    });

    // Report A has explicit reportCorrelationId on both Timeline & Topic copies (same topic) ->
    // Topic card keeps ONLY the Topic row (thread:entry-a), eliminating duplicate rendering.
    // Report B is a same-source independent correlated report (stream-only) -> stays as stream-b.
    // Legacy report C lacks reportCorrelationId (same sourceMessageId) -> never guessed via sourceMessageId.
    const projected = projectTopicUnits({
      items: [
        rootItem,
        makeStreamReport({
          id: "stream-a",
          callId: `paseo-agent-message:${corrA}`,
          text: "Report A",
          seq: 2,
          reportCorrelationId: corrA,
        }),
        makeStreamReport({
          id: "stream-b",
          callId: `paseo-agent-message:${corrB}`,
          text: "Report B",
          seq: 3,
          reportCorrelationId: corrB,
        }),
        makeStreamReport({
          id: "stream-legacy-c",
          callId: "paseo-agent-message:legacy-shared-id",
          text: "Legacy C stream",
          seq: 4,
        }),
      ],
      threadEntries: [
        makeThreadReport({
          entryId: "entry-a",
          seq: 2,
          sourceMessageId: corrA,
          text: "Report A",
          reportCorrelationId: corrA,
        }),
        makeThreadReport({
          entryId: "entry-legacy-c",
          seq: 4,
          sourceMessageId: "legacy-shared-id",
          text: "Legacy C thread",
        }),
      ],
      localServerId: SERVER_ID,
    });

    expect(projected.topics).toHaveLength(1);
    const topic = projected.topics[0]!;
    expect(topic.leadAgentId).toBe("sub-a");
    expect(topic.replies.map((reply) => reply.id)).toEqual([
      "thread:entry-a",
      "stream-b",
      "stream-legacy-c",
      "thread:entry-legacy-c",
    ]);
  });

  it("P1 #1 (strict correlation jump): never lets a report:<corr> entry hijack a different correlated or legacy sibling sharing an old sourceMessageId", () => {
    const sharedOldSourceMessageId = "shared-old-msg-1";
    const corrA = JSON.stringify([SERVER_ID, "sub-a", "corr-independent-a"]);
    const corrB = JSON.stringify([SERVER_ID, "sub-a", "corr-independent-b"]);
    const reportIdA = `report:${corrA}`;

    const loadedThreadB: TopicUnit["replies"][number] = {
      kind: "thread_entry",
      id: "thread:entry-b",
      entry: {
        entryId: "entry-b",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "msg:root-shared",
        rootMessageId: "root-shared",
        seq: 2,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        authorAgentId: "sub-a",
        sourceServerId: SERVER_ID,
        authorTitle: "Worker A",
        sourceMessageId: sharedOldSourceMessageId,
        reportCorrelationId: corrB,
        reportKind: "confirmation",
        text: "Independent report B",
        status: "completed",
        createdAt: "2026-12-03T10:01:00.000Z",
        updatedAt: "2026-12-03T10:01:00.000Z",
      },
      threadSeq: 2,
      seq: null,
      timestampMs: 2_000,
      isUnread: false,
    };

    const loadedStreamLegacy: TopicUnit["replies"][number] = {
      kind: "subagent_report",
      id: "stream-legacy-shared",
      senderId: "sub-a",
      senderServerId: SERVER_ID,
      senderTitle: "Worker A",
      reportMessageId: sharedOldSourceMessageId,
      reportKind: "confirmation",
      status: "completed",
      text: "Legacy report sharing old sourceMessageId",
      rootMessageId: "root-shared",
      epoch: "ep-1",
      seq: 3,
      timestampMs: 3_000,
      isUnread: false,
    };

    const topicWithSiblingBOnly: TopicUnit = {
      topicKey: "msg:root-shared",
      rootItemId: "root-item-shared",
      rootMessageId: "root-shared",
      rootPrompt: {
        id: "root-item-shared",
        messageId: "root-shared",
        text: "Verify strict correlation jump",
        timestampMs: 1_000,
        epoch: "ep-1",
        seq: 1,
        item: null,
      },
      leadAgentId: "sub-a",
      leadTitle: "Worker A",
      task: null,
      processSteps: [],
      replies: [loadedThreadB],
      pendingInboxItems: [],
      linkedTodos: [],
      linkedDurableItems: [],
      linkedPermissions: [],
      fileConflicts: [],
      activeBlockingPrompt: null,
      latestSeq: 3,
      latestTimestampMs: 3_000,
      latestEpoch: "ep-1",
      unreadReplyCount: 1,
      firstUnreadReplyIndex: 0,
      isMarkedUnread: false,
      hasUnread: true,
      lifecycleStatus: "awaitingReport",
      retryCandidate: null,
    };

    type ReportArg = Parameters<typeof resolveTopicTargetForSubagentReport>[1];

    // Report A is offscreen (its own threadEntryId/streamItemId is not mounted), while Report B
    // from the SAME sender shares the same old sourceMessageId but has a DIFFERENT reportCorrelationId.
    const reportAOffscreen: ReportArg = {
      id: reportIdA,
      reportCorrelationId: corrA,
      reportKind: "confirmation",
      sourceAgentId: "sub-a",
      sourceServerId: SERVER_ID,
      sourceAgentTitle: "Worker A",
      title: "Independent report A",
      sourceMessageId: sharedOldSourceMessageId,
      threadEntryId: "entry-a-offscreen",
      streamItemId: "stream-a-offscreen",
      topicKey: "msg:root-shared",
      rootMessageId: "root-shared",
      epoch: "ep-1",
      seq: 1,
      reportCreatedAtMs: 1_000,
      reportLastActiveAtMs: 1_000,
      isMultiTurn: false,
      isRead: false,
      isResolved: false,
      hasWarning: true,
      orderIndex: 0,
    };

    // Must NOT hijack thread:entry-b; must fall back legally to report A's offscreen row ID.
    expect(
      findUniqueReplyForSubagentReport(topicWithSiblingBOnly.replies, reportAOffscreen, SERVER_ID),
    ).toBeUndefined();
    expect(
      resolveTopicTargetForSubagentReport([topicWithSiblingBOnly], reportAOffscreen, SERVER_ID),
    ).toEqual({
      topicKey: "msg:root-shared",
      taskId: undefined,
      rootMessageId: "root-shared",
      replyItemId: "thread:entry-a-offscreen",
    });

    // Even if only a non-correlated legacy row with the same old sourceMessageId is loaded,
    // report:<corrA> MUST NOT jump to it.
    const topicWithLegacyOnly: TopicUnit = {
      ...topicWithSiblingBOnly,
      replies: [loadedStreamLegacy],
    };
    expect(
      findUniqueReplyForSubagentReport(topicWithLegacyOnly.replies, reportAOffscreen, SERVER_ID),
    ).toBeUndefined();
    expect(
      resolveTopicTargetForSubagentReport([topicWithLegacyOnly], reportAOffscreen, SERVER_ID),
    ).toEqual({
      topicKey: "msg:root-shared",
      taskId: undefined,
      rootMessageId: "root-shared",
      replyItemId: "thread:entry-a-offscreen",
    });

    // Conversely, a legacy report without reportCorrelationId MUST NOT hijack correlated thread:entry-b.
    const legacyOffscreenReport: ReportArg = {
      ...reportAOffscreen,
      id: "stream:stream-legacy-offscreen",
      reportCorrelationId: undefined,
      threadEntryId: undefined,
      streamItemId: "stream-legacy-offscreen",
    };
    expect(
      findUniqueReplyForSubagentReport(
        topicWithSiblingBOnly.replies,
        legacyOffscreenReport,
        SERVER_ID,
      ),
    ).toBeUndefined();
    expect(
      resolveTopicTargetForSubagentReport(
        [topicWithSiblingBOnly],
        legacyOffscreenReport,
        SERVER_ID,
      ),
    ).toEqual({
      topicKey: "msg:root-shared",
      taskId: undefined,
      rootMessageId: "root-shared",
      replyItemId: "stream-legacy-offscreen",
    });

    // When a candidate with the EXACT matching reportCorrelationId IS loaded (even if row IDs differ),
    // strict correlation locates it cleanly without touching sibling B.
    const loadedStreamA: TopicUnit["replies"][number] = {
      ...loadedStreamLegacy,
      id: "stream-a-projected",
      reportCorrelationId: corrA,
      text: "Independent report A",
    };
    const reportAOnlyThreadId: ReportArg = {
      ...reportAOffscreen,
      streamItemId: undefined,
    };
    const topicWithBoth: TopicUnit = {
      ...topicWithSiblingBOnly,
      replies: [loadedStreamA, loadedThreadB],
    };
    expect(
      findUniqueReplyForSubagentReport(topicWithBoth.replies, reportAOnlyThreadId, SERVER_ID)?.id,
    ).toBe("stream-a-projected");
    expect(
      resolveTopicTargetForSubagentReport([topicWithBoth], reportAOnlyThreadId, SERVER_ID),
    ).toEqual({
      topicKey: "msg:root-shared",
      taskId: undefined,
      rootMessageId: "root-shared",
      replyItemId: "stream-a-projected",
    });
  });

  it("P1 #1 (attachThreadEntries): never swallows an independent correlated Topic report sharing an old sourceMessageId, while preserving dual-write dedup and legacy reports", () => {
    const sharedOldSourceMessageId = "shared-old-source-msg-1";
    const legacyDualSourceMessageId = "legacy-dual-source-msg-2";
    const corrA = JSON.stringify([SERVER_ID, "sub-a", "corr-stream-a"]);
    const corrB = JSON.stringify([SERVER_ID, "sub-a", "corr-topic-b"]);
    const corrDual = JSON.stringify([SERVER_ID, "sub-a", "corr-dual-c"]);

    const rootItem: StreamItem = {
      kind: "user_message",
      id: "root-item-p1-1",
      messageId: "root-p1-1",
      text: "Verify attachThreadEntries strict correlation isolation",
      timestamp: new Date("2026-12-03T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-1", seq: 1 },
    };

    const makeStreamReport = (input: {
      id: string;
      callId: string;
      text: string;
      seq: number;
      reportCorrelationId?: string;
    }): StreamItem => ({
      kind: "tool_call",
      id: input.id,
      timestamp: new Date(`2026-12-03T10:00:0${input.seq}.000Z`),
      timelineCursor: { epoch: "ep-1", seq: input.seq },
      rootMessageId: "root-p1-1",
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          name: "paseo_report_to_parent",
          callId: input.callId,
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            event: "message",
            sender: { id: "sub-a", serverId: SERVER_ID, title: "Worker A" },
            text: input.text,
            reportStatus: "completed",
            reportKind: "confirmation",
            rootMessageId: "root-p1-1",
            ...(input.reportCorrelationId
              ? { reportCorrelationId: input.reportCorrelationId }
              : {}),
          },
        },
      },
    });

    const makeThreadReport = (input: {
      entryId: string;
      seq: number;
      sourceMessageId: string;
      text: string;
      reportCorrelationId?: string;
    }): TopicThreadEntry => ({
      entryId: input.entryId,
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey: "msg:root-p1-1",
      rootMessageId: "root-p1-1",
      seq: input.seq,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: MAIN_AGENT_ID,
      authorAgentId: "sub-a",
      sourceServerId: SERVER_ID,
      authorTitle: "Worker A",
      sourceMessageId: input.sourceMessageId,
      reportStatus: "completed",
      reportKind: "confirmation",
      ...(input.reportCorrelationId ? { reportCorrelationId: input.reportCorrelationId } : {}),
      text: input.text,
      status: "completed",
      createdAt: `2026-12-03T10:00:0${input.seq}.000Z`,
      updatedAt: `2026-12-03T10:00:0${input.seq}.000Z`,
    });

    // Case 1: Stream report A (`corrA`) and independent Topic report B (`corrB`) share the exact
    // same raw `sourceMessageId` (`sharedOldSourceMessageId`). Explicit correlation matching fails
    // for B -> B MUST NOT be swallowed via `projectedAgentMessageIds` fallback!
    // Case 2: Dual-written report C (`corrDual`) appears in both stream and thread -> deduplicates
    // to a single Topic reply (`thread:entry-dual-c`) AND a single directory entry (`report:<corrDual>`).
    // Case 3: Legacy dual-written report D (no `reportCorrelationId`) sharing raw `sourceMessageId`
    // (`legacyDualSourceMessageId`) still deduplicates via the legacy path without losing the report,
    // and a legacy Topic-only report E (no `reportCorrelationId`, distinct `sourceMessageId`) stays visible.
    const streamItems: StreamItem[] = [
      rootItem,
      makeStreamReport({
        id: "stream-corr-a",
        callId: sharedOldSourceMessageId,
        text: "Correlated stream report A",
        seq: 2,
        reportCorrelationId: corrA,
      }),
      makeStreamReport({
        id: "stream-dual-c",
        callId: `paseo-agent-message:${corrDual}`,
        text: "Dual-written report C",
        seq: 3,
        reportCorrelationId: corrDual,
      }),
      makeStreamReport({
        id: "stream-legacy-d",
        callId: legacyDualSourceMessageId,
        text: "Legacy report D",
        seq: 4,
      }),
    ];
    const threadEntries: TopicThreadEntry[] = [
      makeThreadReport({
        entryId: "entry-corr-b",
        seq: 2,
        sourceMessageId: sharedOldSourceMessageId,
        text: "Independent correlated Topic report B",
        reportCorrelationId: corrB,
      }),
      makeThreadReport({
        entryId: "entry-dual-c",
        seq: 3,
        sourceMessageId: corrDual,
        text: "Dual-written report C",
        reportCorrelationId: corrDual,
      }),
      makeThreadReport({
        entryId: "entry-legacy-d",
        seq: 4,
        sourceMessageId: legacyDualSourceMessageId,
        text: "Legacy report D",
      }),
      makeThreadReport({
        entryId: "entry-legacy-e-topic-only",
        seq: 5,
        sourceMessageId: "legacy-topic-only-e",
        text: "Legacy Topic-only report E",
      }),
    ];

    const projected = projectTopicUnits({
      items: streamItems,
      threadEntries,
      localServerId: SERVER_ID,
    });
    expect(projected.topics).toHaveLength(1);
    const replyIds = projected.topics[0]!.replies.map((reply) => reply.id);
    // Independent Topic report B MUST be preserved alongside stream A; dual-write C keeps only
    // thread:entry-dual-c; legacy D keeps stream-legacy-d; legacy Topic-only E stays visible.
    expect(replyIds).toEqual([
      "stream-corr-a",
      "thread:entry-corr-b",
      "thread:entry-dual-c",
      "stream-legacy-d",
      "thread:entry-legacy-e-topic-only",
    ]);

    // Directory projection keeps A and B separate, collapses dual-write C into ONE directory item,
    // and keeps legacy rows addressable.
    const directoryReports = projectSubagentReports({
      serverId: SERVER_ID,
      items: streamItems,
      threadEntries,
    });
    expect(directoryReports.map((report) => report.id)).toEqual([
      `report:${corrA}`,
      `report:${corrDual}`,
      "stream:stream-legacy-d",
      `report:${corrB}`,
      "thread:entry-legacy-d",
      "thread:entry-legacy-e-topic-only",
    ]);

    // Case 4: Even when a legacy non-correlated stream report uses `sharedOldSourceMessageId`,
    // a correlated Topic report B (`corrB`) sharing that old ID MUST still NOT be swallowed.
    const legacyStreamPlusCorrelatedTopic = projectTopicUnits({
      items: [
        rootItem,
        makeStreamReport({
          id: "stream-legacy-shared",
          callId: sharedOldSourceMessageId,
          text: "Legacy stream sharing old ID",
          seq: 2,
        }),
      ],
      threadEntries: [
        makeThreadReport({
          entryId: "entry-corr-b-vs-legacy",
          seq: 3,
          sourceMessageId: sharedOldSourceMessageId,
          text: "Independent correlated Topic report B",
          reportCorrelationId: corrB,
        }),
      ],
      localServerId: SERVER_ID,
    });
    expect(legacyStreamPlusCorrelatedTopic.topics[0]!.replies.map((reply) => reply.id)).toEqual([
      "stream-legacy-shared",
      "thread:entry-corr-b-vs-legacy",
    ]);

    // Case 5: Conversely, a correlated stream report A (`corrA`) sharing `sharedOldSourceMessageId`
    // MUST NOT swallow a legacy Topic report (no `reportCorrelationId`) sharing that old ID.
    const correlatedStreamPlusLegacyTopic = projectTopicUnits({
      items: [
        rootItem,
        makeStreamReport({
          id: "stream-corr-a-only",
          callId: sharedOldSourceMessageId,
          text: "Correlated stream A",
          seq: 2,
          reportCorrelationId: corrA,
        }),
      ],
      threadEntries: [
        makeThreadReport({
          entryId: "entry-legacy-vs-corr",
          seq: 3,
          sourceMessageId: sharedOldSourceMessageId,
          text: "Legacy Topic report sharing old ID",
        }),
      ],
      localServerId: SERVER_ID,
    });
    expect(correlatedStreamPlusLegacyTopic.topics[0]!.replies.map((reply) => reply.id)).toEqual([
      "stream-corr-a-only",
      "thread:entry-legacy-vs-corr",
    ]);
  });

  it("B1 (canHandoffUntopicedReportToTimeline): allows only un-topiced exact timeline reports and keeps topic-attributed reports on the topic path", () => {
    const timelineReportItem: StreamItem = {
      kind: "tool_call",
      id: "stream-untopiced-1",
      turnId: "turn-1",
      timestamp: new Date("2026-12-03T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-1", seq: 5 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "paseo-agent-message:msg-untopiced-1",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            event: "message",
            sender: { id: "sub-1", serverId: SERVER_ID, title: "Worker" },
            reportKind: "confirmation",
            text: "Un-topiced confirmation report",
          },
        },
      },
    };

    expect(
      canHandoffUntopicedReportToTimeline(
        {
          streamItemId: "stream-untopiced-1",
          epoch: null,
          seq: null,
        },
        [timelineReportItem],
      ),
    ).toBe(true);

    expect(
      canHandoffUntopicedReportToTimeline(
        {
          streamMessageId: "stream-untopiced-1",
          epoch: null,
          seq: null,
        },
        [timelineReportItem],
      ),
    ).toBe(true);

    expect(
      canHandoffUntopicedReportToTimeline(
        {
          streamItemId: "stream-unloaded-cursor",
          epoch: "ep-1",
          seq: 2,
        },
        [timelineReportItem],
      ),
    ).toBe(true);

    // Unreachable un-topiced report without loaded item or cursor must NOT switch to Timeline.
    expect(
      canHandoffUntopicedReportToTimeline(
        {
          streamItemId: "stream-missing",
          epoch: null,
          seq: null,
        },
        [timelineReportItem],
      ),
    ).toBe(false);

    // Topic-attributed reports must NEVER hijack to Timeline even if a matching stream row exists.
    for (const attributed of [
      { topicKey: "msg:root-1" },
      { taskId: "task-1" },
      { rootMessageId: "root-1" },
      { threadEntryId: "entry-1" },
    ]) {
      expect(
        canHandoffUntopicedReportToTimeline(
          {
            ...attributed,
            streamItemId: "stream-untopiced-1",
            epoch: "ep-1",
            seq: 5,
          },
          [timelineReportItem],
        ),
      ).toBe(false);
    }

    // CAS request/acknowledge semantics for pending timeline report handoff.
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    const makeReport = (id: string) => ({
      id: `stream:${id}`,
      reportKind: "confirmation" as const,
      sourceAgentId: "sub-1",
      sourceServerId: SERVER_ID,
      sourceAgentTitle: "Worker",
      title: `Report ${id}`,
      streamItemId: id,
      epoch: "ep-1",
      seq: 1,
      reportCreatedAtMs: 1_000,
      reportLastActiveAtMs: 1_000,
      isMultiTurn: false,
      isRead: false,
      isResolved: false,
      hasWarning: true,
      orderIndex: 0,
    });
    const viewStore = useTopicStreamViewStore.getState();
    const firstId = viewStore.requestTimelineReportJump(agentKey, {
      workspaceId: WORKSPACE_ID,
      tabId: "tab-1",
      report: makeReport("item-1"),
    });
    const secondId = viewStore.requestTimelineReportJump(agentKey, {
      workspaceId: WORKSPACE_ID,
      tabId: "tab-1",
      report: makeReport("item-2"),
    });
    expect(secondId).toBeGreaterThan(firstId);
    viewStore.acknowledgeTimelineReportJump(agentKey, firstId);
    expect(
      useTopicStreamViewStore.getState().pendingTimelineReportJumpByAgentKey[agentKey],
    ).toMatchObject({
      requestId: secondId,
      workspaceId: WORKSPACE_ID,
      tabId: "tab-1",
      report: { id: "stream:item-2" },
    });
    viewStore.acknowledgeTimelineReportJump(agentKey, secondId);
    expect(
      useTopicStreamViewStore.getState().pendingTimelineReportJumpByAgentKey[agentKey],
    ).toBeNull();
  });

  it("resolves hidden topic-card report jumps to the same-turn finished main_conclusion or falls back to topic_header", () => {
    const ts = new Date("2026-12-04T09:00:00.000Z");
    const rootItem: StreamItem = {
      kind: "user_message",
      id: "u-topic-hide",
      messageId: "m-topic-hide",
      turnId: "turn-1",
      text: "请对比两套方案",
      timestamp: ts,
      timelineCursor: { epoch: "ep-1", seq: 1 },
    };
    const reportItemA: StreamItem = {
      kind: "tool_call",
      id: "stream-rep-a",
      turnId: "turn-1",
      timestamp: new Date(ts.getTime() + 1_000),
      timelineCursor: { epoch: "ep-1", seq: 2 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "paseo-agent-message:msg-rep-a",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Report A" },
          agentMessage: {
            event: "message",
            reportStatus: "completed",
            reportKind: "finding",
            sender: { id: "sub-a", serverId: SERVER_ID, title: "Worker A" },
            text: "Finding A",
            rootMessageId: "m-topic-hide",
          },
        },
      },
    };
    const reportItemB: StreamItem = {
      ...reportItemA,
      id: "stream-rep-b",
      timestamp: new Date(ts.getTime() + 2_000),
      timelineCursor: { epoch: "ep-1", seq: 3 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "paseo-agent-message:msg-rep-b",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Report B" },
          agentMessage: {
            event: "message",
            reportStatus: "completed",
            reportKind: "proposal",
            sender: { id: "sub-b", serverId: SERVER_ID, title: "Worker B" },
            text: "Proposal B",
            rootMessageId: "m-topic-hide",
          },
        },
      },
    };
    const mainConclusion1: StreamItem = {
      kind: "assistant_message",
      id: "a-topic-final-1",
      turnId: "turn-1",
      topicKey: "msg:m-topic-hide",
      rootMessageId: "m-topic-hide",
      text: "主控最终翻译结论：推荐使用方案 A。",
      timestamp: new Date(ts.getTime() + 3_000),
      timelineCursor: { epoch: "ep-1", seq: 4 },
    };
    const reportItemPending: StreamItem = {
      ...reportItemA,
      id: "stream-rep-pending",
      turnId: "turn-2",
      timestamp: new Date(ts.getTime() + 5_000),
      timelineCursor: { epoch: "ep-1", seq: 5 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "paseo-agent-message:msg-rep-pending",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Need confirmation" },
          agentMessage: {
            event: "message",
            reportStatus: "blocked",
            reportKind: "confirmation",
            sender: { id: "sub-c", serverId: SERVER_ID, title: "Worker C" },
            text: "Confirm deploy?",
            rootMessageId: "m-topic-hide",
          },
        },
      },
    };
    const streamingReply2: StreamItem = {
      kind: "assistant_message",
      id: "a-topic-streaming-2",
      turnId: "turn-2",
      topicKey: "msg:m-topic-hide",
      rootMessageId: "m-topic-hide",
      text: "正在汇总第二轮…",
      timestamp: new Date(ts.getTime() + 6_000),
      timelineCursor: { epoch: "ep-1", seq: 6 },
    };

    const items: StreamItem[] = [
      rootItem,
      reportItemA,
      reportItemB,
      mainConclusion1,
      reportItemPending,
      streamingReply2,
    ];
    const topics = projectTopicUnits({ items }).topics;
    const reports = projectSubagentReports({ serverId: SERVER_ID, items });
    const entryA = reports.find((entry) => entry.streamItemId === "stream-rep-a")!;
    const entryB = reports.find((entry) => entry.streamItemId === "stream-rep-b")!;
    const entryPending = reports.find((entry) => entry.streamItemId === "stream-rep-pending")!;

    // Multiple reports in the same finished turn point to the shared finished main_conclusion.
    expect(
      resolveHiddenReportTopicTarget({
        topics,
        report: entryA,
        localServerId: SERVER_ID,
        items,
        streamHead: [streamingReply2],
        isTurnActive: true,
        streamingConclusionId: streamingReply2.id,
      }),
    ).toEqual({
      kind: "main_conclusion",
      topicKey: "msg:m-topic-hide",
      taskId: undefined,
      rootMessageId: "m-topic-hide",
      replyItemId: "a-topic-final-1",
    });
    expect(
      resolveHiddenReportTopicTarget({
        topics,
        report: entryB,
        localServerId: SERVER_ID,
        items,
        streamHead: [streamingReply2],
        isTurnActive: true,
        streamingConclusionId: streamingReply2.id,
      }),
    ).toEqual({
      kind: "main_conclusion",
      topicKey: "msg:m-topic-hide",
      taskId: undefined,
      rootMessageId: "m-topic-hide",
      replyItemId: "a-topic-final-1",
    });

    // When the turn's Main Control conclusion is still streaming (unfinished), fall back to topic_header.
    expect(
      resolveHiddenReportTopicTarget({
        topics,
        report: entryPending,
        localServerId: SERVER_ID,
        items,
        streamHead: [streamingReply2],
        isTurnActive: true,
        streamingConclusionId: streamingReply2.id,
      }),
    ).toEqual({
      kind: "topic_header",
      topicKey: "msg:m-topic-hide",
      taskId: undefined,
      rootMessageId: "m-topic-hide",
    });
  });
});

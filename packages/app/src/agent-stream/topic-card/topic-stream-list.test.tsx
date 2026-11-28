/** @vitest-environment jsdom */
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type { MainControlAutopilotState } from "@getpaseo/client";
import { MainControlAutopilotRequestError } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicThreadEntry,
  WorkspaceDurableItem,
  WorkspaceTaskSummary,
  WorkspaceTopicDecideResponse,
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
import { applyDurableItemUpdateToCache, durableItemsQueryKey } from "@/durable-items/queries";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { submitActiveTopicReply, TopicDecisionStaleQuestionError } from "./submit-topic-reply";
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
import {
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
    fireEvent.click(screen.getByTestId("topic-decision-option-0"));
    fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-pushed"));

    await vi.waitFor(() => {
      expect(decideWorkspaceTopic).toHaveBeenCalledTimes(1);
    });
    expect(decideWorkspaceTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-pushed",
        taskId: "T-pushed",
        resolutionKind: "task_blocking_question",
        note: "Proceed with option A",
      }),
    );

    // Compact decision submission via submitActiveTopicReply also routes to decideWorkspaceTopic.
    decideWorkspaceTopic.mockClear();
    await submitActiveTopicReply({
      queryClient: qc,
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      activeReplyTopic: {
        topicKey: "task:T-pushed",
        taskId: "T-pushed",
        promptPreview: "Restored topic after session reset",
        routeMode: "auto",
        decisionContext: {
          kind: "task_blocking_question",
          taskId: "T-pushed",
          question: "Pick next step",
        },
      },
      payload: { text: "Compact decision answer", attachments: [], cwd: "/repo" },
      supportsTopicThreads: true,
      supportsButlerV1: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });
    expect(decideWorkspaceTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        resolutionKind: "task_blocking_question",
        note: "Compact decision answer",
      }),
    );
  });

  it.each([
    ["resume_required", null],
    ["lost_response", "The approval was recorded, but the task changed before follow-up delivery."],
  ] as const)(
    "resumes the original approval after the approval closes and a new question appears (%s)",
    async (firstOutcome, warning) => {
      seedSession({
        supportsTopicThreads: true,
        supportsTopicReadState: false,
        supportsTaskLedger: true,
        supportsDurableItems: true,
        supportsButlerV1: true,
      });
      const taskId = "T-resume";
      const topicKey = `task:${taskId}`;
      const createdAt = "2026-06-01T00:00:00.000Z";
      const updatedAt = "2026-06-01T00:01:00.000Z";
      const approval: WorkspaceDurableItem = {
        workspaceId: WORKSPACE_ID,
        requestId: "saved-approval",
        sourceAgentId: "lead-1",
        sourceTurnId: "turn-1",
        kind: "decision",
        title: "Approve original plan",
        evidence: [],
        createdAt,
        revision: 3,
        status: "pending",
        taskId,
        topicKey,
        rootMessageId: "m-1",
      };
      const approved: WorkspaceDurableItem = {
        ...approval,
        revision: 4,
        status: "decided",
        decision: "approve",
        note: "Original conditions",
        decidedAt: updatedAt,
      };
      const task: WorkspaceTaskSummary = {
        taskId,
        rootMessageId: "m-1",
        title: "Approval with a follow-up",
        tier: "T2",
        status: "awaiting_decision",
        participants: [{ agentId: "lead-1" }],
        leadAgentId: "lead-1",
        createdAt,
        updatedAt: createdAt,
      };
      const newQuestion: WorkspaceTaskSummary = {
        ...task,
        blockingQuestion: "How should we handle the new constraint?",
        blockingQuestionGeneration: "f5808620-b229-4dd4-9393-f07ce7892f0b",
        updatedAt,
      };
      const first = Promise.withResolvers<WorkspaceTopicDecideResponse["payload"]>();
      const response = {
        requestId: "approval-response",
        workspaceId: WORKSPACE_ID,
        topicKey,
        accepted: false,
        durableItem: approved,
        task: null,
        routedTo: "none",
        targetAgentId: null,
        entry: null,
        error: "The approval was saved, but the follow-up needs to be resumed.",
        errorCode: "topic_decision_resume_required",
      } satisfies WorkspaceTopicDecideResponse["payload"];
      const decideWorkspaceTopic = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({
          ...response,
          accepted: warning === null,
          errorCode: undefined,
          error: warning,
          task,
          entry: {
            entryId: "recorded-approval",
            workspaceId: WORKSPACE_ID,
            mainAgentId: MAIN_AGENT_ID,
            topicKey,
            taskId,
            rootMessageId: "m-1",
            role: "system_note",
            routedAgentId: MAIN_AGENT_ID,
            text: "Approval recorded",
            status: "completed",
            seq: 1,
            createdAt: updatedAt,
            updatedAt,
            origin: "decision_reply",
            durableItemRequestId: approval.requestId,
            decision: "approve",
          },
        } satisfies WorkspaceTopicDecideResponse["payload"]);
      const listWorkspaceDurableItems = vi.fn().mockResolvedValue({
        items: [approval],
        nextCursor: null,
        error: null,
      });
      vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
        connectionStatus: "online",
        client: { decideWorkspaceTopic, listWorkspaceDurableItems },
      } as never);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, {
        workspaceId: WORKSPACE_ID,
        tasks: [task],
      });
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
      fireEvent.click(await screen.findByTestId(`topic-overview-row-${topicKey}`));
      const approveId = `topic-decision-action-approve-${topicKey}`;
      const resumeId = `topic-decision-resume-${topicKey}`;
      const questionInputId = `topic-decision-input-${topicKey}`;
      fireEvent.change(await screen.findByTestId(`topic-decision-note-input-${topicKey}`), {
        target: { value: "Original conditions" },
      });
      fireEvent.click(screen.getByTestId(approveId));
      expect(decideWorkspaceTopic).toHaveBeenCalledExactlyOnceWith({
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey,
        taskId,
        rootMessageId: "m-1",
        clientMessageId: expect.any(String),
        resolutionKind: "durable_item",
        durableItemRequestId: approval.requestId,
        expectedRevision: 3,
        decision: "approve",
        note: "Original conditions",
      });
      const [originalRequest] = decideWorkspaceTopic.mock.calls[0]!;

      listWorkspaceDurableItems.mockResolvedValue({
        items: [approved],
        nextCursor: null,
        error: null,
      });
      await act(async () => {
        if (firstOutcome === "resume_required") first.resolve(response);
        else {
          applyDurableItemUpdateToCache(qc, SERVER_ID, {
            workspaceId: WORKSPACE_ID,
            item: approved,
          });
          first.reject(new Error("Connection closed before a response"));
        }
      });
      expect(screen.queryByTestId(approveId)).toBeNull();
      expect((screen.getByTestId(resumeId) as HTMLButtonElement).disabled).toBe(false);
      expect(screen.getByTestId(`topic-decision-resume-feedback-${topicKey}`).textContent).toBe(
        firstOutcome === "resume_required"
          ? "topicWorkbench.topicStream.decisionResumeRequired"
          : "topicWorkbench.topicStream.decisionDeliveryUnconfirmed",
      );

      mounted.unmount();
      applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, {
        workspaceId: WORKSPACE_ID,
        tasks: [newQuestion],
      });
      render(list);
      openTopic(topicKey);
      const questionInput = screen.getByTestId(questionInputId) as HTMLTextAreaElement;
      expect(questionInput.value).toBe("");
      fireEvent.change(questionInput, { target: { value: "Draft for the new question" } });
      fireEvent.click(screen.getByTestId(resumeId));

      await vi.waitFor(() => expect(screen.queryByTestId(resumeId)).toBeNull());
      expect(decideWorkspaceTopic.mock.calls).toEqual([[originalRequest], [originalRequest]]);
      expect(onErrorToast.mock.calls).toEqual(warning === null ? [] : [[warning]]);
      expect(screen.getByTestId(`topic-decision-question-${topicKey}`).textContent).toBe(
        newQuestion.blockingQuestion,
      );
      expect((screen.getByTestId(questionInputId) as HTMLTextAreaElement).value).toBe(
        "Draft for the new question",
      );
    },
  );

  it("handles stale_blocking_question end-to-end on desktop and compact paths without dropping draft", async () => {
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      supportsTaskLedger: true,
      supportsButlerV1: true,
    });
    const gen1 = "11111111-1111-4111-8111-111111111111";
    const gen2 = "22222222-2222-4222-8222-222222222222";
    const markWorkspaceTopicRead = vi.fn();
    const updatedTask = {
      taskId: "T-stale",
      title: "Stale question test",
      tier: "T2" as const,
      status: "awaiting_decision" as const,
      participants: [{ agentId: "lead-1" }],
      leadAgentId: "lead-1",
      blockingQuestion: "Updated question v2?",
      blockingQuestionGeneration: gen2,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:03:00.000Z",
    };
    const decideWorkspaceTopic = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: "req-stale-1",
        workspaceId: WORKSPACE_ID,
        topicKey: "task:T-stale",
        durableItem: null,
        task: updatedTask,
        routedTo: "none",
        targetAgentId: null,
        entry: null,
        error: "The blocking question changed.",
        errorCode: "stale_blocking_question",
      })
      .mockResolvedValueOnce({
        requestId: "req-ok-2",
        workspaceId: WORKSPACE_ID,
        topicKey: "task:T-stale",
        durableItem: null,
        task: { ...updatedTask, status: "in_progress", blockingQuestion: undefined },
        routedTo: "lead",
        targetAgentId: "lead-1",
        entry: null,
        error: null,
      });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { decideWorkspaceTopic, markWorkspaceTopicRead },
    } as never);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    applyTopicAnchorToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      anchor: {
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-stale",
        taskId: "T-stale",
        rootPromptText: "Check blocking conflict",
        leadAgentId: "lead-1",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    });
    applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, {
      workspaceId: WORKSPACE_ID,
      tasks: [
        {
          ...updatedTask,
          blockingQuestion: "Original question v1?",
          blockingQuestionGeneration: gen1,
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

    openTopic("task:T-stale");
    const agentKey = buildTopicAgentKey(SERVER_ID, MAIN_AGENT_ID);
    expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey]).toMatchObject(
      {
        workspaceId: WORKSPACE_ID,
        topicKey: "task:T-stale",
        attention: { kind: "blocking_question", taskId: "T-stale", generation: gen1 },
      },
    );
    expect(decideWorkspaceTopic).not.toHaveBeenCalled();
    expect(markWorkspaceTopicRead).not.toHaveBeenCalled();

    const input = screen.getByTestId("topic-decision-input-task:T-stale");
    fireEvent.change(input, { target: { value: "My draft decision" } });
    fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-stale"));

    // After stale_blocking_question: feedback shown, cache updated to v2 question, draft preserved!
    await vi.waitFor(() => {
      expect(screen.getByTestId("topic-decision-question-task:T-stale").textContent).toBe(
        "Updated question v2?",
      );
      expect(screen.getByTestId("topic-decision-feedback-task:T-stale").textContent).toBe(
        "topicWorkbench.topicStream.decisionBlockingQuestionStale",
      );
    });
    expect(decideWorkspaceTopic.mock.calls[0]![0]).toMatchObject({
      expectedBlockingQuestionGeneration: gen1,
      note: "My draft decision",
    });

    // Re-submit after inspecting updated question -> sends gen2!
    fireEvent.click(screen.getByTestId("topic-decision-submit-task:T-stale"));
    await vi.waitFor(() => {
      expect(decideWorkspaceTopic).toHaveBeenCalledTimes(2);
    });
    expect(decideWorkspaceTopic.mock.calls[1]![0]).toMatchObject({
      expectedBlockingQuestionGeneration: gen2,
      note: "My draft decision",
    });

    // Compact path: submitActiveTopicReply locks gen1 and throws TopicDecisionStaleQuestionError with latestTask.
    decideWorkspaceTopic.mockReset();
    decideWorkspaceTopic.mockResolvedValueOnce({
      requestId: "req-compact-stale",
      workspaceId: WORKSPACE_ID,
      topicKey: "task:T-stale",
      durableItem: null,
      task: updatedTask,
      routedTo: "none",
      targetAgentId: null,
      entry: null,
      error: "The blocking question changed.",
      errorCode: "stale_blocking_question",
    });
    await expect(
      submitActiveTopicReply({
        queryClient: qc,
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        activeReplyTopic: {
          topicKey: "task:T-stale",
          taskId: "T-stale",
          promptPreview: "Check blocking conflict",
          routeMode: "auto",
          decisionContext: {
            kind: "task_blocking_question",
            taskId: "T-stale",
            question: "Original question v1?",
            blockingQuestionGeneration: gen1,
          },
        },
        payload: { text: "Compact draft", attachments: [], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsButlerV1: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
      }),
    ).rejects.toBeInstanceOf(TopicDecisionStaleQuestionError);
    expect(decideWorkspaceTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedBlockingQuestionGeneration: gen1,
        note: "Compact draft",
      }),
    );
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
      status: "awaiting_decision",
      blockingQuestion: "Approve task B?",
    };
    const siblingTestId = `topic-overview-row-task:${sibling.taskId}`;
    const publish = (tasks: WorkspaceTaskSummary[]) =>
      act(() =>
        applyWorkspaceTasksUpdateToCache(qc, SERVER_ID, { workspaceId: WORKSPACE_ID, tasks }),
      );
    publish([task, sibling]);
    await within(await screen.findByTestId("topic-overview-section-needs-you")).findByTestId(
      siblingTestId,
    );
    expect(rowOrder()).toEqual(["msg:b", `task:${task.taskId}`]);

    publish([task]);
    await vi.waitFor(() => expect(screen.queryByTestId(siblingTestId)).toBeNull());
    expect(rowOrder()).toEqual(["msg:b", `task:${task.taskId}`]);
  });

  it("keeps sibling tasks under one rootMessageId distinct in scroll matching and renders the legacy approval only on its owning card", () => {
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
    expect(first.getByTestId("topic-decision-slot-task:T-A").textContent).toContain(
      "Legacy unbound acceptance",
    );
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

  it("submits the draft note and durable item identity on an older host", async () => {
    mockIsCompactFormFactor = true;
    seedSession({
      supportsTopicThreads: true,
      supportsTopicReadState: true,
      supportsTaskLedger: true,
      supportsButlerV1: false,
      supportsDurableItems: true,
    });
    const decideWorkspaceTopic = vi.fn();
    const decideWorkspaceDurableItem = vi.fn(() => Promise.withResolvers<never>().promise);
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
    const slot = within(screen.getByTestId("topic-decision-slot-task:T-main"));
    expect(slot.getByText("Main control decision")).toBeTruthy();
    const approve = slot.getByTestId<HTMLButtonElement>(
      "topic-decision-action-approve-task:T-main",
    );
    await vi.waitFor(() => expect(approve.disabled).toBe(false));
    fireEvent.change(slot.getByTestId("topic-decision-note-input-task:T-main"), {
      target: { value: "  Ready for the canary  " },
    });
    fireEvent.click(approve);
    await vi.waitFor(() =>
      expect(decideWorkspaceDurableItem).toHaveBeenCalledExactlyOnceWith({
        workspaceId: WORKSPACE_ID,
        durableItemRequestId: "dur-main-decision",
        expectedRevision: 1,
        decision: "approve",
        note: "Ready for the canary",
      }),
    );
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
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  MainControlAutopilotAction,
  MainControlAutopilotScope,
  MainControlAutopilotState,
} from "@getpaseo/client";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { PortalProvider } from "@gorhom/portal";
import { within } from "@testing-library/dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { MessageImageReader } from "@/components/read-only-message-images";
import { DisclosureRow } from "@/agent-stream/disclosure";
import { PermissionRequestCard } from "@/agent-stream/permission-request-card";
import type { StreamViewportHandle } from "@/agent-stream/strategy";
import { type HostRuntimeSnapshot, getHostRuntimeStore } from "@/runtime/host-runtime";
import { i18n } from "@/i18n/i18next";
import { buildTopicDisclosureKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { useSessionStore } from "@/stores/session-store";
import {
  WorkspaceAutopilotProvider,
  WorkspaceAutopilotStatus,
} from "@/panels/main-control-autopilot";
import { collectPendingTopicAttention, topicAttentionKey } from "@/topic-read/attention";
import { TopicAttentionLayoutContext } from "@/topic-read/attention-layout";
import type { TopicUnit } from "./model";
import { TopicThreadCard } from "./topic-thread-card";
import { TopicControlPermission } from "./topic-control-permission";
import { TopicControlDetails } from "./topic-control-details";
import {
  DaemonClient,
  type TopicControlPermissionResponseState,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type {
  TopicControlPermissionView,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import {
  matchTopicControl,
  useTopicControlObservation,
  type TopicControlObservation,
} from "./topic-control-observation";
import type { ComponentProps } from "react";

let container: HTMLDivElement;
let root: Root;
let view: ReturnType<typeof within>;
let queryClient: QueryClient;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useTopicStreamViewStore.setState({
    viewModeByAgentKey: {},
    expandedProcessByTopicKey: {},
    expandedHistoryByTopicKey: {},
    expandedConflictsByTopicKey: {},
    decisionDraftByTopicKey: {},
    decisionDraftMetaByTopicKey: {},
    inlineReplyDrafts: {},
  });
  container = document.body.appendChild(document.createElement("div"));
  container.style.width = "900px";
  root = createRoot(container);
  view = within(container);
  queryClient = new QueryClient();
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  container.remove();
});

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

function makeImageReader(read: MessageImageReader["read"]): MessageImageReader {
  return { serverId: "srv-1", workspaceId: "workspace", read };
}

const browserCardProps = {
  agentKey: "srv-1:main",
  serverId: "srv-1",
  workspaceId: "workspace",
  mainAgentId: "main",
  controlEnabled: true,
  isPaneFocused: true,
  onAutoMarkRead: vi.fn(),
  onMarkTopicMode: vi.fn(),
  onFlushTopicInbox: vi.fn(),
  onOpenAgentBeside: vi.fn(),
  onSubmitDesktopReply: vi.fn(() => true),
  onActivateCompactReply: vi.fn(),
  onConvertToTodo: vi.fn(),
  onToggleTodoStatus: vi.fn(),
  onEditTodo: vi.fn(),
} satisfies Omit<ComponentProps<typeof TopicThreadCard>, "topic">;

function renderBrowserCard(
  card: React.ReactNode,
  registerAttentionRow: ComponentProps<typeof TopicAttentionLayoutContext.Provider>["value"] = null,
) {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <TopicAttentionLayoutContext.Provider value={registerAttentionRow}>
            {card}
          </TopicAttentionLayoutContext.Provider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
}

function makeMessageTopic(): TopicUnit {
  return {
    ...makeTopic(),
    topicKey: "msg:m-200",
    taskId: undefined,
    rootMessageId: "m-200",
    rootItemId: "u-200",
    replies: [],
    pendingInboxItems: [],
  };
}

function makeHistoricalTopic(): TopicUnit {
  return {
    ...makeTopic(),
    topicKey: "msg:old-report",
    taskId: undefined,
    rootMessageId: "old-report",
    lifecycleStatus: "completed",
  };
}

function grantAutopilotWrite(client: DaemonClient, serverId: string) {
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId,
    version: null,
    hostname: null,
    permissions: ["workspace.write"],
  });
}

function makeOnlineHostSnapshot(serverId: string, client: DaemonClient): HostRuntimeSnapshot {
  return {
    serverId,
    activeConnectionId: null,
    activeConnection: null,
    connectionStatus: "online",
    client,
    lastError: null,
    lastOnlineAt: null,
    agentDirectoryStatus: "idle",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: false,
    probeByConnectionId: new Map(),
    clientGeneration: 1,
    connectionEpoch: 1,
  };
}

it.each([1000, 390])(
  "shares workspace observation and brakes a single topic at %ipx",
  async (width) => {
    await page.viewport(width, 844);
    container.style.width = "100%";
    const serverId = "autopilot-browser-host";
    const workspaceId = "autopilot-browser-workspace";
    const first = makeTopic();
    const second = makeMessageTopic();
    const states = new Map<string | undefined, MainControlAutopilotState>([
      [undefined, { workspaceId, status: "off", supported: true }],
    ]);
    const listeners = new Set<(state: MainControlAutopilotState) => void>();
    const pause = Promise.withResolvers<void>();
    const read = (scope: MainControlAutopilotScope): MainControlAutopilotState =>
      states.get(scope.topicKey) ?? {
        ...scope,
        status: states.get(undefined)?.status ?? "off",
        inherited: true,
        supported: true,
      };
    const publish = (state: MainControlAutopilotState) => {
      states.set(state.topicKey, state);
      for (const handler of listeners) handler(state);
    };
    const getMainControlAutopilot = vi.fn(async (scope: MainControlAutopilotScope) => read(scope));
    const updateMainControlAutopilot = vi.fn(
      async ({
        action,
        ...scope
      }: MainControlAutopilotScope & { action: MainControlAutopilotAction }) => {
        if (action === "inherit") {
          states.delete(scope.topicKey);
          const next = read(scope);
          for (const handler of listeners) handler(next);
          return next;
        }
        let status: MainControlAutopilotState["status"] = "active";
        if (action === "pause") {
          await pause.promise;
          status = "paused";
        }
        if (action === "disable") status = "off";
        const state: MainControlAutopilotState = {
          ...scope,
          status,
          supported: true,
          ...(action === "pause" ? { pauseReason: "manual_pause" } : {}),
          ...(scope.topicKey ? { inherited: false } : {}),
        };
        publish(state);
        return state;
      },
    );
    const client = Object.assign(
      new DaemonClient({ url: "ws://unused.test", clientId: serverId }),
      {
        getMainControlAutopilot,
        updateMainControlAutopilot,
        onMainControlAutopilotChanged: (handler: (state: MainControlAutopilotState) => void) => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
      },
    );
    const respondToPermission = vi
      .spyOn(client, "respondToWorkspaceTopicPermission")
      .mockResolvedValue({
        requestId: "approval",
        result: {
          status: "applied",
          decision: "allow",
          resolvedAt: "2026-11-27T02:01:00Z",
          revision: 3,
        },
      });
    const refreshControl = vi.fn();
    const historical = makeHistoricalTopic();
    const paint = (control?: TopicControlView, observation?: TopicControlObservation) =>
      renderBrowserCard(
        <WorkspaceAutopilotProvider serverId={serverId} workspaceId={workspaceId} enabled>
          <WorkspaceAutopilotStatus compact={width < 600} />
          <TopicThreadCard
            {...browserCardProps}
            serverId={serverId}
            workspaceId={workspaceId}
            workspaceHasTopic
            controlEnabled={Boolean(control)}
            topic={first}
            control={control}
            controlObservation={observation}
            controlClient={control ? client : undefined}
            refreshControl={refreshControl}
          />
          <TopicThreadCard
            {...browserCardProps}
            serverId={serverId}
            workspaceId={workspaceId}
            workspaceHasTopic
            controlEnabled={false}
            topic={second}
          />
          <TopicThreadCard
            {...browserCardProps}
            serverId={serverId}
            workspaceId={workspaceId}
            workspaceHasTopic
            topic={historical}
          />
        </WorkspaceAutopilotProvider>,
      );
    const runtime = getHostRuntimeStore();
    const getSnapshot = runtime.getSnapshot.bind(runtime);
    const snapshot = makeOnlineHostSnapshot(serverId, client);
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === serverId ? snapshot : getSnapshot(id),
    );
    const { sessions: previousSessions, initializeSession } = useSessionStore.getState();
    function setSupport(enabled: boolean) {
      client["handleSessionMessage"]({
        type: "status",
        payload: {
          status: "server_info",
          serverId,
          features: enabled ? { mainControlAutopilot: true } : {},
          permissions: ["workspace.read", "workspace.write"],
        },
      });
      useSessionStore.setState(({ sessions }) => ({
        sessions: {
          ...sessions,
          [serverId]: {
            ...sessions[serverId],
            serverInfo: {
              serverId,
              hostname: null,
              version: null,
              features: enabled ? { mainControlAutopilot: true } : {},
            },
          },
        },
      }));
    }

    try {
      initializeSession(serverId, client);
      setSupport(false);
      paint();
      await expect.element(page.getByText("Update host for auto-progress")).toBeVisible();
      expect(view.queryAllByTestId("topic-autopilot")).toHaveLength(0);
      expect(getMainControlAutopilot).not.toHaveBeenCalled();

      act(() => setSupport(true));
      const workspaceControl = page.getByTestId("workspace-autopilot");
      const firstCard = page.getByTestId(`topic-thread-card-${first.topicKey}`);
      const secondCard = page.getByTestId(`topic-thread-card-${second.topicKey}`);
      act(() => publish({ workspaceId, status: "active", supported: true, topicStopKeys: [] }));
      await expect.element(workspaceControl.getByText("Workspace auto-progress on")).toBeVisible();
      await expect.element(firstCard.getByText("Auto-progress on")).toBeVisible();
      await expect.element(secondCard.getByText("Auto-progress on")).toBeVisible();
      expect(listeners.size).toBe(1);
      expect(getMainControlAutopilot).not.toHaveBeenCalledWith({
        workspaceId,
        topicKey: historical.topicKey,
      });
      const historicalCard = page.getByTestId(`topic-thread-card-${historical.topicKey}`);
      await historicalCard.getByTestId(`topic-activity-toggle-${historical.topicKey}`).click();
      await expect
        .element(historicalCard.getByText("Found missing jitter in reconnect backoff."))
        .toBeVisible();

      await firstCard.getByRole("button", { name: "Pause and take over" }).click();
      expect(updateMainControlAutopilot).toHaveBeenLastCalledWith({
        workspaceId,
        topicKey: first.topicKey,
        action: "pause",
      });
      await expect.element(firstCard.getByText("Pausing…")).toBeVisible();
      await expect.element(secondCard.getByText("Auto-progress on")).toBeVisible();
      await act(async () => pause.resolve());
      await expect.element(firstCard.getByText("Paused for manual control")).toBeVisible();
      await firstCard.getByRole("button", { name: "Resume auto-progress" }).click();
      expect(updateMainControlAutopilot).toHaveBeenLastCalledWith({
        workspaceId,
        topicKey: first.topicKey,
        action: "resume",
      });
      await expect.element(firstCard.getByText("Auto-progress on")).toBeVisible();

      act(() => publish({ workspaceId, status: "off", supported: true, topicStopKeys: [] }));
      await expect.element(workspaceControl).not.toBeInTheDocument();
      await expect.element(secondCard.getByText("Auto-progress off")).toBeVisible();
      await expect.element(firstCard.getByText("Auto-progress on")).toBeVisible();
      await firstCard.getByRole("button", { name: "Use workspace default" }).click();
      expect(updateMainControlAutopilot).toHaveBeenLastCalledWith({
        workspaceId,
        topicKey: first.topicKey,
        action: "inherit",
      });
      await expect.element(firstCard.getByText("Auto-progress off")).toBeVisible();
      await firstCard.getByRole("switch", { name: "Automatic progression for this topic" }).click();
      expect(updateMainControlAutopilot).toHaveBeenLastCalledWith({
        workspaceId,
        topicKey: first.topicKey,
        action: "enable",
      });
      await expect.element(firstCard.getByText("Auto-progress on")).toBeVisible();
      await expect.element(secondCard.getByText("Auto-progress off")).toBeVisible();

      act(() => {
        publish({
          workspaceId,
          topicKey: first.topicKey,
          status: "paused",
          supported: true,
          pauseReason: "redline_gate",
        });
        publish({
          workspaceId,
          topicKey: second.topicKey,
          status: "paused",
          supported: true,
          pauseReason: "autopilot_budget_exhausted",
        });
      });
      await expect.element(firstCard.getByText("Waiting for authorization")).toBeVisible();
      await expect
        .element(firstCard.getByRole("button", { name: "Resume auto-progress" }))
        .not.toBeInTheDocument();
      const control = browserControl(first);
      control.scope.workspaceId = workspaceId;
      control.permissions = [
        {
          visibility: "actionable",
          state: "pending",
          delegationId: "main-run",
          turn: browserTurn,
          sourceRequestId: "autopilot-approval",
          revision: 2,
          requestedAt: "2026-11-27T02:00:00Z",
          request: {
            id: "autopilot-approval",
            name: "Permission",
            provider: "codex",
            kind: "tool",
          },
          actions: [{ id: "accept", label: "Approve once", behavior: "allow", scope: "request" }],
        },
      ];
      paint(control, {
        topics: new Map([[first.topicKey, control]]),
        access: "write",
        pending: new Set(),
        signal: new AbortController().signal,
      });
      const updateCount = updateMainControlAutopilot.mock.calls.length;
      await firstCard.getByRole("button", { name: "Approve once" }).click();
      expect(respondToPermission).toHaveBeenCalledOnce();
      expect(updateMainControlAutopilot).toHaveBeenCalledTimes(updateCount);
      await expect.element(secondCard.getByText("Correction limit reached")).toBeVisible();
      await expect
        .element(secondCard.getByRole("button", { name: "Resume auto-progress" }))
        .toBeEnabled();
    } finally {
      act(() => useSessionStore.setState({ sessions: previousSessions }));
      await page.viewport(1000, 760);
    }
  },
);

it("reconciles a message pause after its card remounts under the task key", async () => {
  const { serverId, workspaceId } = browserCardProps;
  const message = makeMessageTopic();
  const task = { ...makeTopic(), rootMessageId: message.rootMessageId };
  const messageScope = { workspaceId, topicKey: message.topicKey };
  const taskScope = { workspaceId, topicKey: task.topicKey };
  const ready: MainControlAutopilotState = { ...taskScope, status: "active", supported: true };
  const stopped: MainControlAutopilotState = {
    ...taskScope,
    status: "paused",
    supported: true,
    pauseReason: "manual_pause",
  };
  const delayed = Promise.withResolvers<MainControlAutopilotState>();
  const stale = Promise.withResolvers<MainControlAutopilotState>();
  const getMainControlAutopilot = vi
    .fn()
    .mockResolvedValueOnce({ ...messageScope, status: "active" })
    .mockResolvedValueOnce(ready)
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce({ ...taskScope, status: "off", supported: true });
  const updateMainControlAutopilot = vi.fn().mockReturnValue(delayed.promise);
  let push: (state: MainControlAutopilotState) => void = () => {};
  const client = Object.assign(new DaemonClient({ url: "ws://unused.test", clientId: serverId }), {
    getMainControlAutopilot,
    updateMainControlAutopilot,
    onMainControlAutopilotChanged: (listener: typeof push) => {
      push = listener;
      return () => {};
    },
  });
  grantAutopilotWrite(client, serverId);
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const host = makeOnlineHostSnapshot(serverId, client);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? host : getSnapshot(id),
  );
  const subscribe = runtime.subscribe.bind(runtime);
  const connectionListeners = new Set<() => void>();
  vi.spyOn(runtime, "subscribe").mockImplementation((id, notify) => {
    if (id !== serverId) return subscribe(id, notify);
    connectionListeners.add(notify);
    return () => connectionListeners.delete(notify);
  });
  const { sessions: previousSessions, initializeSession } = useSessionStore.getState();
  const paint = (topic: TopicUnit) =>
    renderBrowserCard(
      <TopicThreadCard
        key={topic.topicKey}
        {...browserCardProps}
        workspaceHasTopic
        controlEnabled={false}
        topic={topic}
      />,
    );
  try {
    initializeSession(serverId, client);
    useSessionStore.setState(({ sessions }) => ({
      sessions: {
        ...sessions,
        [serverId]: {
          ...sessions[serverId],
          serverInfo: {
            serverId,
            hostname: null,
            version: null,
            features: { mainControlAutopilot: true },
          },
        },
      },
    }));
    paint(message);
    const msgCard = page.getByTestId(`topic-thread-card-${message.topicKey}`);
    await msgCard.getByRole("button", { name: "Pause and take over" }).click();
    expect(updateMainControlAutopilot).toHaveBeenCalledExactlyOnceWith({
      ...messageScope,
      action: "pause",
    });
    await expect.element(msgCard.getByText("Pausing…")).toBeVisible();

    paint(task);
    const taskCard = page.getByTestId(`topic-thread-card-${task.topicKey}`);
    await expect.element(taskCard.getByText("Auto-progress on")).toBeVisible();
    await act(async () =>
      delayed.resolve({ ...stopped, pausePending: true, requestedTopicKey: message.topicKey }),
    );
    expect(getMainControlAutopilot.mock.calls).toEqual([[messageScope], [taskScope], [taskScope]]);
    act(() => push({ ...stopped, pausePending: true }));
    await expect.element(taskCard.getByText("Pausing…")).toBeVisible();
    await expect
      .element(taskCard.getByRole("button", { name: "Resume auto-progress" }))
      .not.toBeInTheDocument();
    act(() => push(stopped));
    await act(async () => stale.resolve(ready));
    await expect.element(taskCard.getByText("Paused for manual control")).toBeVisible();

    const previousPush = push;
    await act(async () => {
      host.connectionEpoch += 1;
      for (const notify of connectionListeners) notify();
    });
    expect(getMainControlAutopilot).toHaveBeenLastCalledWith(taskScope);
    act(() => previousPush(stopped));
    await expect.element(taskCard.getByText("Auto-progress off")).toBeVisible();
  } finally {
    act(() => useSessionStore.setState({ sessions: previousSessions }));
  }
});

function observeAttentionRows() {
  const rows = new Map<string, View>();
  const register = (key: string, row: View | null) => {
    if (row) rows.set(key, row);
    else rows.delete(key);
  };
  return { rows, render: (card: React.ReactNode) => renderBrowserCard(card, register) };
}

const browserScope = { workspaceId: "workspace", mainAgentId: "main" };
const browserTurn = {
  targetAgentId: "main",
  targetServerId: "srv-1",
  turnId: "current-run",
  sessionGeneration: "session",
};
const browserEvidence = { ...browserTurn, evidenceId: "current-evidence", evidenceRevision: 2 };

function browserControl(topic: TopicUnit): TopicControlView {
  return {
    scope: {
      ...browserScope,
      topicKey: topic.topicKey,
      taskId: topic.taskId,
      rootMessageId: topic.rootMessageId,
    },
    revision: 2,
    delegations: [
      {
        delegationId: "main-run",
        recipient: browserTurn,
        state: "waiting_permission",
        turn: browserTurn,
        conclusion: {
          resultKind: "final_body",
          delegationId: "main-run",
          turn: browserTurn,
          evidenceRef: browserEvidence,
          preview: "Current host summary",
          verificationGaps: ["Android reconnect still unverified"],
        },
      },
    ],
    reportCoverage: { revision: 2, required: 0, received: 0, reports: [] },
    acceptance: { state: "not_requested" },
    inputs: [],
    permissions: [],
    milestones: [],
  };
}

function observedBrowserCard(client: DaemonClient, topic: TopicUnit) {
  return function ObservedCard() {
    const { view: observation, refresh } = useTopicControlObservation(
      client,
      browserScope.workspaceId,
      browserScope.mainAgentId,
      true,
    );
    return (
      <TopicThreadCard
        {...browserCardProps}
        topic={topic}
        controlClient={client}
        control={matchTopicControl(observation?.topics ?? null, topic)}
        controlObservation={observation}
        refreshControl={refresh}
      />
    );
  };
}

it("focuses the mounted desktop editor after quoting from a collapsed topic", async () => {
  const topic = makeTopic();
  renderBrowserCard(<TopicThreadCard {...browserCardProps} topic={topic} controlEnabled={false} />);
  const editor = page.getByTestId("topic-inline-reply-input-task:T-100");
  await expect.element(editor).not.toBeInTheDocument();
  await page.getByTestId("topic-reports-toggle-task:T-100").click();
  await page.getByTestId("topic-reply-quote-rep-1").click();
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("Follow up");
  await expect.element(editor).toHaveValue("Follow up");
  await expect
    .element(page.getByTestId("composer-quote-card"))
    .toHaveTextContent("Found missing jitter in reconnect backoff.");
});

it("shows the current summary and same-run gaps, and opens each long conclusion separately", async () => {
  const topic = makeTopic();
  const original = topic.replies.find((reply) => reply.kind === "main_conclusion");
  if (!original) throw new Error("Missing conclusion fixture");
  const run = (id: string, turnId: string, text: string) => ({
    ...original,
    id,
    text,
    item: { ...original.item, id, turnId, text },
  });
  const longBody = "Long verified observations about the reconnect sequence. ".repeat(24);
  topic.replies = [
    run("old", "earlier-run", `Earlier summary\n\n${longBody}\n\n**Earlier body tail**`),
    run("current", browserTurn.turnId, `Latest answer\n\n${longBody}\n\n**Current body tail**`),
  ];
  const control = browserControl(topic);
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "topic-card-test" });
  const { rows, render } = observeAttentionRows();
  const currentKey = topicAttentionKey(topic.topicKey, { kind: "reply", itemId: "current" });
  const oldKey = topicAttentionKey(topic.topicKey, { kind: "reply", itemId: "old" });
  const renderCard = (next: TopicControlView) =>
    render(
      <TopicThreadCard {...browserCardProps} topic={topic} controlClient={client} control={next} />,
    );
  renderCard(control);
  expect(view.getByText("Current host summary").textContent).toBe("Current host summary");
  expect(view.getByText("Android reconnect still unverified").textContent).toBe(
    "Android reconnect still unverified",
  );
  expect(view.getByText("View evidence · v2").textContent).toBe("View evidence · v2");
  expect(view.queryByTestId("topic-reply-conclusion-current")).toBeNull();
  expect(view.queryByTestId("topic-reply-conclusion-old")).toBeNull();
  expect(rows.size).toBe(0);

  act(() => view.getByTestId("topic-conclusions-toggle-task:T-100").click());
  await expect.element(page.getByText("Current body tail", { exact: true })).toBeVisible();
  expect(rows.get(currentKey)).toContainElement(view.getByTestId("topic-reply-conclusion-current"));
  expect(rows.has(oldKey)).toBe(false);
  expect(view.queryByTestId("topic-reply-conclusion-old")).toBeNull();
  const historical = view.getByTestId("topic-historical-conclusion-old");
  expect(historical.textContent).toContain("Run earlier-run · Earlier summary");
  act(() => historical.click());
  await expect.element(page.getByText("Earlier body tail", { exact: true })).toBeVisible();
  expect(rows.get(oldKey)).toBeDefined();
  act(() => historical.click());
  expect(view.queryByTestId("topic-reply-conclusion-old")).toBeNull();
  expect(rows.has(oldKey)).toBe(false);

  const missingTurn = { ...browserTurn, turnId: "new-empty-run" };
  renderCard({
    ...control,
    delegations: [
      {
        ...control.delegations[0]!,
        turn: missingTurn,
        conclusion: {
          resultKind: "missing",
          delegationId: "main-run",
          turn: missingTurn,
          verificationGaps: [],
        },
      },
    ],
  });
  expect(view.getByText("Run ended without a conclusion").textContent).toBe(
    "Run ended without a conclusion",
  );
  expect(view.queryByText("Current host summary")).toBeNull();
  expect(view.queryByTestId("topic-reply-conclusion-current")).toBeNull();
  expect(rows.size).toBe(0);
});

it("registers the first-screen summary when it shows the complete current reply", async () => {
  const topic = makeTopic();
  const reply = topic.replies.find((item) => item.kind === "main_conclusion")!;
  topic.replies = [{ ...reply, item: { ...reply.item, turnId: browserTurn.turnId } }];
  const control = browserControl(topic);
  const current = control.delegations[0]!;
  if (current.conclusion?.resultKind !== "final_body") throw new Error("Missing current delivery");
  control.delegations = [
    { ...current, conclusion: { ...current.conclusion, preview: reply.text } },
  ];
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "attention-summary" });
  const { rows, render } = observeAttentionRows();
  const key = topicAttentionKey(topic.topicKey, { kind: "reply", itemId: reply.id });
  render(
    <TopicThreadCard
      {...browserCardProps}
      topic={topic}
      controlClient={client}
      control={control}
    />,
  );
  const summary = view.getByTestId("topic-control-conclusion-main-run");
  expect(summary).toHaveTextContent(reply.text);
  expect(rows.get(key)).toBe(summary);

  const toggle = page.getByTestId("topic-conclusions-toggle-task:T-100");
  const body = page.getByTestId(`topic-reply-conclusion-${reply.id}`);
  await toggle.click();
  await expect.element(body).toBeVisible();
  expect(rows.get(key)).not.toBe(summary);
  expect(rows.get(key)).toContainElement(body.element());
  await toggle.click();
  await expect.element(body).not.toBeInTheDocument();
  expect(rows.get(key)).toBe(summary);

  render(null);
  expect(rows.size).toBe(0);
});

it("prefers the verified current specialist delivery until the main turn concludes", async () => {
  await page.viewport(1000, 760);
  const topic = makeTopic();
  const original = topic.replies.find((reply) => reply.kind === "main_conclusion");
  if (!original) throw new Error("Missing conclusion fixture");
  const previousTurn = { ...browserTurn, turnId: "previous-main" };
  const specialistTurn = {
    ...browserTurn,
    targetAgentId: "specialist",
    targetServerId: "remote-host",
    turnId: "specialist-current",
  };
  const delivery = {
    mainTurn: browserTurn,
    delegationId: "specialist-run",
    turn: specialistTurn,
    conclusion: {
      resultKind: "report_summary" as const,
      delegationId: "specialist-run",
      turn: specialistTurn,
      evidenceRef: { ...specialistTurn, evidenceId: "specialist-proof", evidenceRevision: 8 },
      preview: "Current specialist verified reconnect",
      verificationGaps: ["Canary still unverified"],
    },
  };
  const complete = browserControl(topic);
  const main = complete.delegations[0]!;
  const waiting: TopicControlView = {
    ...complete,
    delegations: [{ ...main, conclusion: undefined, state: "running" }],
  };
  const past = {
    ...original,
    id: "previous",
    item: { ...original.item, id: "previous", turnId: previousTurn.turnId },
  };
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "topic-card-test" });
  const readEvidence = vi.spyOn(client, "getWorkspaceTopicControlEvidence").mockResolvedValue({
    requestId: "evidence",
    result: {
      status: "ok",
      scope: complete.scope,
      delegationId: delivery.delegationId,
      evidenceRef: delivery.conclusion.evidenceRef,
      content: { kind: "body", text: "The verified specialist evidence body" },
      nextCursor: null,
    },
  });
  const renderCard = (control: TopicControlView, replies: TopicUnit["replies"] = [past]) =>
    renderBrowserCard(
      createElement(TopicThreadCard, {
        ...browserCardProps,
        topic: { ...topic, replies },
        controlClient: client,
        control,
        controlEnabled: true,
      }),
    );

  renderCard({
    ...waiting,
    currentSpecialistDelivery: {
      ...delivery,
      mainTurn: previousTurn,
      conclusion: { ...delivery.conclusion, preview: "Old specialist delivery" },
    },
  });
  expect(view.queryByText("Old specialist delivery")).toBeNull();
  expect(view.queryByText(original.text)).toBeNull();

  renderCard({ ...waiting, currentSpecialistDelivery: delivery });
  const shown = within(view.getByTestId("topic-control-conclusion-specialist-run"));
  expect(shown.getByText("Current specialist verified reconnect")).toBeTruthy();
  expect(shown.getByText("Canary still unverified")).toBeTruthy();
  expect(shown.getByText("View evidence · v8")).toBeTruthy();
  expect(shown.getByText(/specialist @ remote-host.*specialist-current/)).toBeTruthy();
  expect(view.queryByText(original.text)).toBeNull();
  act(() => shown.getByRole("button", { name: "View evidence · v8" }).click());
  const evidence = page.getByTestId("topic-control-evidence-sheet");
  await expect.element(evidence.getByText("The verified specialist evidence body")).toBeVisible();
  expect(readEvidence).toHaveBeenCalledExactlyOnceWith({
    ...complete.scope,
    ...delivery.conclusion.evidenceRef,
    delegationId: delivery.delegationId,
    cursor: undefined,
  });
  await evidence.getByRole("button", { name: "Close", exact: true }).click();
  act(() => view.getByTestId("topic-conclusions-toggle-task:T-100").click());
  expect(view.queryByTestId("topic-reply-conclusion-previous")).toBeNull();
  act(() => view.getByTestId("topic-historical-conclusion-previous").click());
  await expect.element(page.getByTestId("topic-reply-conclusion-previous")).toBeVisible();

  renderCard({ ...complete, currentSpecialistDelivery: delivery }, [
    past,
    {
      ...original,
      id: "new-main",
      text: "The new main body",
      item: {
        ...original.item,
        id: "new-main",
        turnId: browserTurn.turnId,
        text: "The new main body",
      },
    },
  ]);
  expect(view.getByText("Current host summary")).toBeTruthy();
  expect(view.getByText("Android reconnect still unverified")).toBeTruthy();
  expect(view.getByText("View evidence · v2")).toBeTruthy();
  expect(view.queryByText("Canary still unverified")).toBeNull();
  await expect.element(page.getByTestId("topic-reply-conclusion-new-main")).toBeVisible();
});

it("counts only the 32 visible required reports and puts auxiliary reports in activity", async () => {
  const topic = makeTopic();
  const rawReport = topic.replies.find((reply) => reply.kind === "subagent_report");
  if (!rawReport) throw new Error("Missing report fixture");
  topic.replies = [
    {
      ...rawReport,
      id: "duplicate",
      senderId: "actual-writer",
      senderServerId: "remote-host",
      reportMessageId: "known-source",
      text: "Duplicate raw report",
    },
    {
      ...rawReport,
      id: "auxiliary",
      reportMessageId: "known-source",
      text: "Auxiliary raw report",
    },
  ];
  const control = browserControl(topic);
  const receivedReport = {
    delegationId: "main-run",
    state: "received" as const,
    recipient: { targetAgentId: "actual-writer", targetServerId: "remote-host" },
    sourceMessageId: "known-source",
  };
  control.reportCoverage = {
    revision: 2,
    required: 36,
    received: 3,
    reports: [
      receivedReport,
      { delegationId: "legacy-row", state: "blocked" },
      ...Array.from({ length: 30 }, (_, index) => ({
        delegationId: `report-${index}`,
        state: "pending" as const,
        recipient: { targetAgentId: `writer-${index}`, targetServerId: "remote-host" },
      })),
    ],
  };
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "topic-card-test" });
  renderBrowserCard(
    <TopicThreadCard
      {...browserCardProps}
      topic={topic}
      controlClient={client}
      control={control}
    />,
  );
  expect(view.getByTestId("topic-control-report-coverage").textContent).toBe(
    "Reports received 3/36",
  );
  expect(view.getByTestId("topic-control-report-detail-count").textContent).toBe(
    "Showing 32 of 36 report entries",
  );
  expect(view.queryByTestId("topic-control-report-main-run")).toBeNull();
  expect(view.queryByText("Auxiliary raw report")).toBeNull();
  act(() => view.getByTestId("topic-reports-toggle-task:T-100").click());
  const required = within(view.getByTestId("topic-required-report-details"));
  const received = within(required.getByTestId("topic-control-report-main-run"));
  expect(received.getByText("Recipient: actual-writer @ remote-host")).toBeTruthy();
  expect(received.getByText("Report received")).toBeTruthy();
  expect(await received.findByText("Duplicate raw report")).toBeTruthy();
  expect(required.getByTestId("topic-control-report-legacy-row").textContent).toBe(
    "Source unavailable · legacy-rowReport blocked",
  );
  expect(required.getAllByTestId(/^topic-control-report-/)).toHaveLength(32);
  expect(required.queryByText("Auxiliary raw report")).toBeNull();
  act(() => view.getByTestId("topic-activity-toggle-task:T-100").click());
  expect(view.getByText("Auxiliary raw report")).toBeTruthy();
  expect(view.getAllByText("Duplicate raw report")).toHaveLength(1);
  expect(required.getAllByTestId(/^topic-control-report-/)).toHaveLength(32);
});

it("keeps raw reports in activity while the control snapshot is pending or revoked", async () => {
  const topic = makeTopic();
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "topic-card-test" });
  type Listener = Parameters<
    ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
  >[0];
  let observer!: Listener;
  const address = { ...browserScope, subscriptionId: "reports", snapshotEpoch: "report-epoch" };
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
    subscriptionId: address.subscriptionId,
    ready: new Promise<never>(() => {}),
    subscribe(listener) {
      observer = listener;
      listener.snapshot({
        ...address,
        revision: 1,
        active: true,
        status: "ok",
        access: "read_only",
      });
      return () => {};
    },
    release: async () => {},
  });
  const list =
    Promise.withResolvers<Awaited<ReturnType<DaemonClient["listWorkspaceTopicControl"]>>>();
  const listControl = vi.spyOn(client, "listWorkspaceTopicControl").mockReturnValue(list.promise);
  const ObservedCard = observedBrowserCard(client, topic);
  renderBrowserCard(<ObservedCard />);
  expect(listControl).toHaveBeenCalledExactlyOnceWith({ ...browserScope, cursor: undefined });
  expect(view.queryByText("Required report status unavailable")).toBeNull();
  expect(view.queryByTestId("topic-reports-toggle-task:T-100")).toBeNull();
  expect(view.queryByTestId("topic-control-report-coverage")).toBeNull();
  act(() => view.getByTestId("topic-activity-toggle-task:T-100").click());
  expect(view.getByTestId("topic-reply-subagent-rep-1")).toBeTruthy();

  const control = browserControl(topic);
  control.reportCoverage = {
    revision: 2,
    required: 1,
    received: 1,
    reports: [{ delegationId: "confirmed", state: "received" }],
  };
  await act(async () =>
    list.resolve({
      requestId: "list",
      result: {
        status: "ok",
        snapshot: {
          ...browserScope,
          snapshotEpoch: address.snapshotEpoch,
          revision: 2,
          topics: [control],
          nextCursor: null,
        },
      },
    }),
  );
  expect(view.queryByText("Required report status unavailable")).toBeNull();
  expect(view.getByTestId("topic-control-report-coverage").textContent).toBe(
    "Reports received 1/1",
  );
  act(() => view.getByTestId("topic-reports-toggle-task:T-100").click());
  expect(
    within(view.getByTestId("topic-required-report-details")).getByTestId(
      "topic-control-report-confirmed",
    ),
  ).toBeTruthy();
  expect(view.getByTestId("topic-reply-subagent-rep-1")).toBeTruthy();

  await act(async () =>
    observer.update({
      type: "workspace.topic.control.updated",
      payload: {
        ...address,
        revision: 3,
        topicKey: "*",
        change: { kind: "access_changed", access: "none" },
      },
    }),
  );
  expect(view.queryByText("Required report status unavailable")).toBeNull();
  expect(view.queryByTestId("topic-reports-toggle-task:T-100")).toBeNull();
  expect(view.queryByTestId("topic-control-report-coverage")).toBeNull();
  expect(view.getByTestId("topic-reply-subagent-rep-1")).toBeTruthy();
});

it.each([undefined, "read_only"] as const)(
  "gates wide card controls and keeps the draft across access changes starting with %s",
  async (initialAccess) => {
    const topic = makeTopic();
    topic.linkedTodos = [
      {
        todoId: "reconnect-todo",
        workspaceId: browserScope.workspaceId,
        title: "Check reconnect",
        status: "pending",
        checklist: [],
        dueAt: null,
        remindBeforeMinutes: null,
        snoozedUntil: null,
        lastDueNotifiedAt: null,
        source: null,
        assignedAgentId: null,
        revision: 1,
        createdAt: "2026-11-27T02:00:00Z",
        updatedAt: "2026-11-27T02:00:00Z",
        completedAt: null,
      },
    ];
    const control = browserControl(topic);
    const permission: TopicControlPermissionView = {
      visibility: "actionable",
      state: "pending",
      delegationId: "main-run",
      turn: browserTurn,
      sourceRequestId: "read-request",
      revision: 2,
      requestedAt: "2026-11-27T02:00:00Z",
      request: { id: "read-request", name: "Read", kind: "tool", provider: "codex" },
      actions: [{ id: "accept", label: "Approve read", behavior: "allow", scope: "request" }],
    };
    const { request, actions, ...permissionStatus } = permission;
    control.permissions = [
      permission,
      { ...permissionStatus, visibility: "status_only", sourceRequestId: "status-only" },
      {
        ...permission,
        sourceRequestId: "file-edit",
        request: {
          ...request,
          id: "file-edit",
          name: "CodexFileChange",
          title: "Apply file changes: src/client.ts",
          description: "Provider asked to apply changes\n\nsrc/client.ts",
        },
        actions,
      },
      {
        ...permission,
        sourceRequestId: "file-rename",
        request: {
          ...request,
          id: "file-rename",
          provider: "opencode",
          name: "rename_file",
          description: "Rename generated files",
        },
        actions,
      },
      {
        ...permission,
        sourceRequestId: "file-edit-with-summary",
        request: {
          ...request,
          id: "file-edit-with-summary",
          name: "CodexFileChange",
          title: "Apply file changes: src/client.ts",
          description: "File changes:\nsrc/client.ts\n\n@@ -1 +1 @@\n- delay(10)\n+ delay(20)",
        },
        actions: [
          { id: "approve-file", label: "Approve file edit", behavior: "allow", scope: "request" },
        ],
      },
    ];
    const client = new DaemonClient({ url: "ws://unused.test", clientId: "topic-card-test" });
    type Listener = Parameters<
      ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
    >[0];
    let listener!: Listener;
    const bootstrap = vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
      subscriptionId: "subscription",
      ready: new Promise<never>(() => {}),
      subscribe(next) {
        listener = next;
        return () => {};
      },
      release: async () => {},
    });
    const address = { ...browserScope, subscriptionId: "subscription", snapshotEpoch: "epoch" };
    const listResult = (revision: number) => ({
      requestId: "list",
      result: {
        status: "ok" as const,
        snapshot: {
          ...browserScope,
          snapshotEpoch: "epoch",
          revision,
          topics: [control],
          nextCursor: null,
        },
      },
    });
    const stale = Promise.withResolvers<ReturnType<typeof listResult>>();
    const fresh = Promise.withResolvers<ReturnType<typeof listResult>>();
    const list = vi
      .spyOn(client, "listWorkspaceTopicControl")
      .mockResolvedValueOnce(listResult(2))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise)
      .mockResolvedValueOnce(listResult(5))
      .mockResolvedValueOnce(listResult(6));
    const verifyRecipient = vi
      .spyOn(client, "resolveWorkspaceTopicControlTarget")
      .mockResolvedValue({
        requestId: "resolve",
        result: {
          status: "resolved",
          scope: control.scope,
          delegationId: "main-run",
          recipient: browserTurn,
          allowedIntents: ["queue"],
          routeRevision: "verified",
        },
      });
    const ObservedCard = observedBrowserCard(client, topic);
    renderBrowserCard(<ObservedCard />);
    const trigger = page.getByTestId("topic-inline-reply-trigger-task:T-100");
    const editor = page.getByTestId("topic-inline-reply-input-task:T-100");
    const sendButton = page.getByTestId("topic-inline-reply-send-task:T-100");
    browserCardProps.onSubmitDesktopReply.mockClear();
    await trigger.click();
    await editor.fill("Draft while loading");
    await expect.element(sendButton).toBeDisabled();
    await expect
      .element(
        page.getByText("Sending to this topic is unavailable. You can keep editing your draft."),
      )
      .toBeVisible();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(browserCardProps.onSubmitDesktopReply).not.toHaveBeenCalled();
    act(() =>
      listener.snapshot({
        ...address,
        active: true,
        status: "ok",
        revision: 2,
        access: initialAccess,
      }),
    );
    await expect.element(page.getByText("Current host summary")).toBeVisible();
    expect(view.queryByTestId("permission-request-accept")).toBeNull();
    const expectReadOnlyCard = () => {
      expect(view.queryByTestId("topic-flush-inbox-task:T-100")).toBeNull();
      expect(view.queryByTestId("topic-linked-todo-toggle-reconnect-todo")).toBeNull();
      expect(view.queryByRole("button", { name: "Check reconnect" })).toBeNull();
      expect(view.getByText("Check reconnect").textContent).toBe("Check reconnect");
      expect(view.getByTestId("topic-pending-inbox-task:T-100")).toBeTruthy();
    };
    expectReadOnlyCard();

    act(() =>
      listener.update({
        type: "workspace.topic.control.updated",
        payload: {
          ...address,
          revision: 3,
          topicKey: topic.topicKey,
          change: { kind: "refresh" },
        },
      }),
    );
    act(() =>
      listener.update({
        type: "workspace.topic.control.updated",
        payload: {
          ...address,
          revision: 0,
          topicKey: "*",
          change: { kind: "access_changed", access: "none" },
        },
      }),
    );
    await act(async () => stale.resolve(listResult(3)));
    expect(view.queryByText("Current host summary")).toBeNull();
    await expect.element(editor).toHaveValue("Draft while loading");
    await editor.fill("Draft during invalidation");
    await expect.element(sendButton).toBeDisabled();

    await page.getByTestId("topic-inline-reply-cancel-task:T-100").click();
    await expect.element(editor).not.toBeInTheDocument();
    await trigger.click();
    await expect.element(editor).toHaveValue("Draft during invalidation");

    act(() =>
      listener.snapshot({ ...address, active: true, status: "ok", revision: 4, access: "write" }),
    );
    expect(view.queryByTestId("permission-request-accept")).toBeNull();
    await act(async () => fresh.resolve(listResult(4)));
    const approval = view.getByTestId("topic-control-permission-read-request");
    expect(within(approval).getByTestId("permission-request-accept").textContent).toBe(
      "Approve read",
    );
    for (const requestId of ["status-only", "file-edit", "file-rename"]) {
      const row = within(view.getByTestId(`topic-control-permission-${requestId}`));
      expect(row.queryByTestId("permission-request-accept")).toBeNull();
      expect(row.getByText("Open original source").textContent).toBe("Open original source");
    }
    const editWithSummary = within(
      view.getByTestId("topic-control-permission-file-edit-with-summary"),
    );
    expect(editWithSummary.getByText(/delay\(20\)/).textContent).toContain("+ delay(20)");
    expect(editWithSummary.getByTestId("permission-request-action-approve-file").textContent).toBe(
      "Approve file edit",
    );
    await expect.element(editor).toHaveValue("Draft during invalidation");
    await expect.element(sendButton).toBeDisabled();
    await page.getByRole("button", { name: /^Use recipient:/ }).click();
    await expect.element(editor).toHaveValue("Draft during invalidation");
    await expect.element(sendButton).toBeEnabled();
    await editor.fill("Keep this recipient's draft");
    const flush = view.getByTestId("topic-flush-inbox-task:T-100");
    const complete = view.getByTestId("topic-linked-todo-toggle-reconnect-todo");
    expect(view.getByRole("button", { name: "Check reconnect" })).toBeTruthy();
    const send = view.getByTestId("topic-inline-reply-send-task:T-100");
    browserCardProps.onSubmitDesktopReply.mockClear();
    browserCardProps.onFlushTopicInbox.mockClear();
    browserCardProps.onToggleTodoStatus.mockClear();

    const changeReadableAccess = (access: "read_only" | "write", revision: number) =>
      listener.update({
        type: "workspace.topic.control.updated",
        payload: {
          ...address,
          revision,
          topicKey: "*",
          change: { kind: "access_changed", access },
        },
      });
    await act(async () => {
      changeReadableAccess("read_only", 5);
      // The previous handlers may still be mounted until React commits the update.
      flush.click();
      complete.click();
      send.click();
    });
    expectReadOnlyCard();
    expect(browserCardProps.onFlushTopicInbox).not.toHaveBeenCalled();
    expect(browserCardProps.onToggleTodoStatus).not.toHaveBeenCalled();
    expect(browserCardProps.onSubmitDesktopReply).not.toHaveBeenCalled();
    expect(view.queryByTestId("permission-request-accept")).toBeNull();
    expect(view.getByText("Current host summary").textContent).toBe("Current host summary");
    await expect.element(editor).toHaveValue("Keep this recipient's draft");
    await expect.element(sendButton).toBeDisabled();
    await editor.fill("Edited while read only");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(browserCardProps.onSubmitDesktopReply).not.toHaveBeenCalled();
    await act(async () =>
      listener.snapshot({ ...address, active: true, status: "ok", revision: 6, access: "write" }),
    );
    await expect.element(editor).toHaveValue("Edited while read only");
    await expect.element(sendButton).toBeEnabled();
    await sendButton.click();
    expect(browserCardProps.onSubmitDesktopReply).toHaveBeenCalledExactlyOnceWith(
      topic,
      "Edited while read only",
      "auto",
      expect.any(String),
      [],
      expect.objectContaining({ route: expect.objectContaining({ delegationId: "main-run" }) }),
    );
    expect(verifyRecipient).toHaveBeenCalled();
    expect(view.getByTestId("permission-request-accept").textContent).toBe("Approve read");
    expect(list).toHaveBeenCalledTimes(5);
    expect(bootstrap).toHaveBeenCalledOnce();
    useTopicStreamViewStore.getState().setViewMode(browserCardProps.agentKey, "topics");
    act(() =>
      within(view.getByTestId("topic-control-permission-file-edit"))
        .getByText("Open original source")
        .click(),
    );
    expect(useTopicStreamViewStore.getState().viewModeByAgentKey[browserCardProps.agentKey]).toBe(
      "timeline",
    );
  },
);

const refusalActions = [
  { id: "accept", label: "Approve once", behavior: "allow", scope: "request" },
  { id: "deny", label: "Deny request", behavior: "deny", scope: "request" },
] as const;
const refusalRequest = {
  id: "rejected-request",
  provider: "codex",
  kind: "tool",
  name: "Read",
  actions: [...refusalActions],
} satisfies AgentPermissionRequest;
const refusalPending = {
  agentId: browserTurn.targetAgentId,
  key: refusalRequest.id,
  request: refusalRequest,
};
const refusalScope = { ...browserScope, topicKey: "task:T-100" };
const refusalPermission: TopicControlPermissionView = {
  visibility: "actionable",
  state: "pending",
  sourceRequestId: refusalRequest.id,
  delegationId: "main-run",
  turn: browserTurn,
  revision: 2,
  requestedAt: "2026-11-27T02:00:00Z",
  request: refusalRequest,
  actions: [...refusalActions],
};

it.each(["timeline", "topic"] as const)(
  "shows the refusal in the %s and still accepts a different published action",
  async (surface) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: "topic-card-test" });
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId: browserTurn.targetServerId,
      version: null,
      hostname: null,
    });
    vi.spyOn(client, "supportsWorkspaceTopicControl").mockReturnValue(true);
    let state: TopicControlPermissionResponseState | null = null;
    let notify = () => {};
    vi.spyOn(client, "getWorkspaceTopicPermissionResponseState").mockImplementation(() => state);
    vi.spyOn(client, "observeWorkspaceTopicPermissionResponse").mockImplementation(
      (_address, callback) => {
        notify = () => callback(state);
        return () => {};
      },
    );
    const setState = (next: TopicControlPermissionResponseState) => {
      state = next;
      notify();
    };
    const direct = vi
      .spyOn(client, "respondToPermissionAndWait")
      .mockImplementation(async (_agent, requestId, response) => {
        if (response.behavior === "allow") {
          setState({ status: "rejected", error: "Host refused this action" });
          throw new Error("Host refused this action");
        }
        setState({ status: "resolved", decision: "deny" });
        return { agentId: browserTurn.targetAgentId, requestId, resolution: response };
      });
    const topic = vi
      .spyOn(client, "respondToWorkspaceTopicPermission")
      .mockImplementation(async (input) => {
        if (input.actionId === "accept") {
          setState({ status: "rejected", error: "Host refused this action" });
          throw Object.assign(new Error("Host refused this action"), {
            code: "permission_response_rejected",
          });
        }
        setState({ status: "resolved", decision: "deny" });
        return {
          requestId: "rpc",
          result: {
            status: "applied",
            decision: "deny",
            revision: 3,
            resolvedAt: "2026-11-27T02:01:00Z",
          },
        };
      });
    renderBrowserCard(
      surface === "timeline" ? (
        <PermissionRequestCard client={client} permission={refusalPending} />
      ) : (
        <TopicControlPermission
          client={client}
          scope={refusalScope}
          permission={refusalPermission}
          refresh={vi.fn()}
          openSource={vi.fn()}
        />
      ),
    );
    await page.getByTestId("permission-request-accept").click();
    await expect
      .element(page.getByTestId("permission-request-error"))
      .toHaveTextContent("Host refused this action");
    await page.getByTestId("permission-request-deny").click();
    await expect.element(page.getByTestId("permission-request-error")).not.toBeInTheDocument();
    if (surface === "timeline") {
      expect(direct).toHaveBeenLastCalledWith(
        browserTurn.targetAgentId,
        refusalRequest.id,
        expect.objectContaining({ selectedActionId: "deny" }),
        15000,
      );
    } else {
      expect(topic).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceRequestId: refusalRequest.id, actionId: "deny" }),
      );
    }
  },
);

it("renders user prompt first, collapses process steps behind useDisclosureHold, and triggers split-open & flush", async () => {
  const holdRow = vi.fn((_rowId: string, apply: () => void) => apply());
  const viewportRef = createViewportRef(holdRow);
  const onAutoMarkRead = vi.fn();
  const onMarkTopicMode = vi.fn();
  const onOpenAgentBeside = vi.fn();
  const onFlushTopicInbox = vi.fn();
  const onSubmitDesktopReply = vi.fn(() => true);
  const onActivateCompactReply = vi.fn();
  const onConvertToTodo = vi.fn();
  const onToggleTodoStatus = vi.fn();
  const onEditTodo = vi.fn();
  const topic = makeTopic();
  const image = { id: "image", fileName: "example.png", mimeType: "image/png", size: 68 };
  const read = vi.fn(
    async () =>
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqfQAAAAASUVORK5CYII=",
  );
  const imageReader = makeImageReader(read);
  topic.rootPrompt.imageAttachments = [image];
  topic.replies.push({
    kind: "thread_entry",
    id: "thread:followup",
    seq: null,
    threadSeq: 1,
    timestampMs: 1_700_000_004_000,
    isUnread: false,
    entry: {
      entryId: "followup",
      workspaceId: "workspace",
      mainAgentId: "main",
      routedAgentId: "main",
      topicKey: topic.topicKey,
      role: "user_followup",
      text: "Please check this image.",
      status: "completed",
      imageAttachments: [image],
      seq: 1,
      createdAt: new Date(1_700_000_004_000).toISOString(),
      updatedAt: new Date(1_700_000_004_000).toISOString(),
    },
  });
  const conclusion = topic.replies.find((reply) => reply.kind === "main_conclusion");
  if (!conclusion) throw new Error("Missing conclusion fixture.");
  topic.replies.push({
    ...conclusion,
    id: "progress",
    kind: "main_progress",
    dispatched: true,
    isUnread: true,
  });
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_CLIENT_SETTINGS,
    userMessageAlignment: "left",
  });

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <DisclosureRow rowId="topic-row" viewportRef={viewportRef}>
            <TopicThreadCard
              agentKey="srv-1:mc-1"
              topic={topic}
              imageReader={imageReader}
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
          </DisclosureRow>
        </PortalProvider>
      </QueryClientProvider>,
    );
  });

  // Row 1 shows the real user question
  expect(view.getByTestId("topic-card-root-prompt").textContent).toBe(
    "Audit the WebSocket reconnect path",
  );
  expect(view.getAllByTestId("topic-user-message")).toHaveLength(1);
  expect(view.queryByTestId("topic-reply-progress-progress")).toBeNull();
  expect(view.queryByTestId("topic-reply-subagent-rep-1")).toBeNull();
  act(() => {
    view.getByTestId("topic-activity-toggle-task:T-100").click();
    view.getByTestId("topic-reports-toggle-task:T-100").click();
  });
  expect(holdRow).toHaveBeenCalledTimes(2);
  holdRow.mockClear();
  const bubbles: HTMLElement[] = view.getAllByTestId("topic-user-message");
  expect(bubbles).toHaveLength(2);
  expect(bubbles.map((bubble) => getComputedStyle(bubble).alignSelf)).toEqual([
    "flex-start",
    "flex-start",
  ]);
  expect(bubbles.every((bubble) => within(bubble).getByText("You"))).toBe(true);
  const progress = within(view.getByTestId("topic-reply-progress-progress"));
  expect(progress.getByText("Dispatched")).toBeTruthy();
  expect(progress.getByTestId("topic-progress-unread")).toBeTruthy();
  await vi.waitFor(() => {
    expect(bubbles.map((bubble) => bubble.querySelectorAll("img").length)).toEqual([1, 1]);
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(image);

  // New replies divider is rendered
  expect(view.getByTestId("topic-new-replies-divider")).toBeTruthy();
  // Subagent report renders inside topic card rail (never as a right-side user message bubble)
  expect(view.getByTestId("topic-reply-subagent-rep-1").textContent).toContain(
    "Found missing jitter in reconnect backoff.",
  );

  // Process steps start collapsed, and expanding runs through useDisclosureHold
  expect(view.queryByTestId("topic-process-steps-task:T-100")).toBeNull();
  act(() => {
    view.getByTestId("topic-process-toggle-task:T-100").click();
  });
  expect(holdRow).toHaveBeenCalledTimes(1);
  expect(view.getByTestId("topic-process-steps-task:T-100").textContent).toContain(
    "Dispatching network specialist",
  );

  // One-click split-open button calls onOpenAgentBeside with leadAgentId
  act(() => {
    view.getByTestId("topic-card-open-beside-task:T-100").click();
  });
  expect(onOpenAgentBeside).toHaveBeenCalledWith(
    expect.objectContaining({ targetAgentId: "lead-ws" }),
  );

  // In-card pending inbox flush button triggers scoped flush
  act(() => {
    view.getByTestId("topic-flush-inbox-task:T-100").click();
  });
  expect(onFlushTopicInbox).toHaveBeenCalledWith(topic);
});

function makeConflictDecisionTopic(): TopicUnit {
  return {
    ...makeTopic(),
    lifecycleStatus: "blocked",
    fileConflicts: [
      {
        path: "packages/app/src/panels/agent-panel.tsx",
        peers: [
          {
            taskId: "T-200",
            title: "Parallel panel cleanup",
            leadTitle: "Frontend Lead",
            status: "in_progress",
          },
        ],
      },
    ],
    activeBlockingPrompt: {
      kind: "task_blocking_question",
      taskId: "T-100",
      question: "Pick rollout order:\n1. Canary first\n2. Direct prod",
      options: ["Canary first", "Direct prod"],
    },
  };
}

it("retains a legacy decision note when another request arrives and submits each note separately", async () => {
  const topic = makeConflictDecisionTopic();
  const makeDecision = (
    requestId: string,
    title: string,
  ): TopicUnit["linkedDurableItems"][number] => ({
    requestId,
    title,
    workspaceId: browserCardProps.workspaceId,
    taskId: topic.taskId,
    sourceAgentId: browserCardProps.mainAgentId,
    sourceTurnId: "test-turn",
    createdAt: "2026-11-27T02:00:00Z",
    revision: 1,
    kind: "decision",
    status: "pending",
    evidence: [],
  });
  const first = makeDecision("legacy-first", "Legacy first decision");
  const second = makeDecision("legacy-second", "Legacy second decision");
  const submit = vi.fn(async () => ({ outcome: "saved" as const }));
  const paint = (projected: TopicUnit) => {
    renderBrowserCard(
      <TopicThreadCard
        {...browserCardProps}
        topic={projected}
        controlEnabled={false}
        onSubmitTopicDecision={submit}
      />,
    );
  };
  const withItems = (items: TopicUnit["linkedDurableItems"]): TopicUnit => ({
    ...topic,
    linkedDurableItems: items,
    activeBlockingPrompt: { kind: "durable_item", canDecideInTopic: true, item: first },
  });
  const legacyKey = buildTopicDisclosureKey(browserCardProps.agentKey, topic.topicKey);
  await act(async () => {
    useTopicStreamViewStore.getState().setDecisionDraft(legacyKey, "Earlier saved note");
  });
  paint(withItems([first]));
  const rows = page.getByTestId(`topic-decision-slot-${topic.topicKey}`);
  const firstRow = rows.filter({ hasText: first.title });
  const secondRow = rows.filter({ hasText: second.title });
  const note = `topic-decision-note-input-${topic.topicKey}`;
  await expect.element(firstRow.getByTestId(note)).toHaveValue("Earlier saved note");
  await firstRow.getByTestId(note).fill("Edited note for the first decision");

  paint(withItems([first, second]));
  await expect
    .element(firstRow.getByTestId(note))
    .toHaveValue("Edited note for the first decision");
  await expect.element(secondRow.getByTestId(note)).toHaveValue("");
  await secondRow.getByTestId(note).fill("Separate note for the second decision");
  const approve = `topic-decision-action-approve-${topic.topicKey}`;
  await secondRow.getByTestId(approve).click();
  await firstRow.getByTestId(approve).click();
  expect(submit).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      durableItem: second,
      decision: "approve",
      note: "Separate note for the second decision",
    }),
  );
  expect(submit).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      durableItem: first,
      decision: "approve",
      note: "Edited note for the first decision",
    }),
  );
});

it("registers the measurable rows for the original permission and current decisions", async () => {
  const topic = makeConflictDecisionTopic();
  const prompt = {
    kind: "task_blocking_question",
    taskId: topic.taskId!,
    question: "Approve the canary?",
    options: ["Canary first"],
    blockingQuestionGeneration: "question-1",
  } as const;
  const approval = {
    requestId: "release-review",
    workspaceId: browserScope.workspaceId,
    taskId: topic.taskId,
    sourceAgentId: browserTurn.targetAgentId,
    sourceTurnId: browserTurn.turnId,
    status: "pending",
    kind: "acceptance",
    title: "Review live canary results",
    summary: "Inspect the canary before accepting.",
    evidence: [],
    revision: 2,
    createdAt: "2026-11-27T02:00:00Z",
  } satisfies TopicUnit["linkedDurableItems"][number];
  const currentAcceptance = {
    state: "awaiting_acceptance",
    decisionItemId: approval.requestId,
    decisionRevision: approval.revision,
    delivery: browserEvidence,
  } as const;
  const control = browserControl(topic);
  const permission = {
    visibility: "actionable",
    state: "pending",
    delegationId: "main-run",
    turn: browserTurn,
    sourceRequestId: "canary-read",
    revision: 2,
    requestedAt: "2026-11-27T02:00:00Z",
    request: { id: "canary-read", name: "Read", kind: "tool", provider: "codex" },
    actions: [{ id: "accept", label: "Read canary report", behavior: "allow", scope: "request" }],
  } satisfies TopicControlPermissionView;
  const { rows, render } = observeAttentionRows();
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "attention-decisions" });
  const authority = new AbortController();
  const refreshControl = vi.fn();
  const submitDecision = vi.fn(async () => ({ outcome: "saved" as const }));
  const controlObservation = (snapshot: TopicControlView): TopicControlObservation => ({
    topics: new Map([[topic.topicKey, snapshot]]),
    access: "write",
    pending: new Set(),
    signal: authority.signal,
    isCurrentTopic: (topicKey) => topicKey === topic.topicKey,
  });
  const paint = (nextTopic: TopicUnit, snapshot: TopicControlView) =>
    render(
      <TopicThreadCard
        {...browserCardProps}
        topic={nextTopic}
        control={snapshot}
        controlObservation={controlObservation(snapshot)}
        controlClient={client}
        refreshControl={refreshControl}
        supportsButlerV1
        onSubmitTopicDecision={submitDecision}
      />,
    );
  const activeTopic: TopicUnit = {
    ...topic,
    activeBlockingPrompt: { ...prompt, options: [...prompt.options] },
    linkedDurableItems: [approval],
  };
  const snapshot: TopicControlView = {
    ...control,
    permissions: [permission],
    acceptance: currentAcceptance,
  };
  paint(activeTopic, snapshot);
  const targets = collectPendingTopicAttention(
    [activeTopic],
    controlObservation(snapshot).topics,
    controlObservation(snapshot).isCurrentTopic,
    true,
  );
  expect(targets.map(({ target }) => target.kind)).toEqual([
    "permission",
    "blocking_question",
    "durable_item",
  ]);
  const bodyLabels = ["Read canary report", prompt.question, approval.summary];
  const keys = targets.map(({ target }) => topicAttentionKey(topic.topicKey, target));
  for (const [index, key] of keys.entries()) {
    const row = rows.get(key);
    if (!row) throw new Error(`Missing row for ${key}`);
    await expect.element(page.getByText(bodyLabels[index]!, { exact: true })).toBeVisible();
    expect(row).toContainElement(view.getByText(bodyLabels[index]!, { exact: true }));
    const height = await new Promise<number>((resolve) => {
      row.measureInWindow((_x, _y, _width, measuredHeight) => resolve(measuredHeight));
    });
    expect(height).toBeGreaterThan(0);
  }

  const decision = {
    ...approval,
    requestId: "new-decision",
    kind: "decision",
    title: "Check the next rollout stage",
  } as const;
  paint(
    {
      ...activeTopic,
      activeBlockingPrompt: { kind: "durable_item", canDecideInTopic: true, item: decision },
    },
    { ...snapshot, permissions: [], acceptance: { ...currentAcceptance, decisionRevision: 3 } },
  );
  const decisionKey = topicAttentionKey(topic.topicKey, {
    kind: "durable_item",
    requestId: decision.requestId,
  });
  expect([...rows.keys()]).toEqual([decisionKey]);
  expect(rows.get(decisionKey)).toContainElement(view.getByText(decision.title));
  render(null);
  expect(rows.size).toBe(0);
});

it("renders conflict banner and blocking decision slot in browser layout", () => {
  const onJumpToPeerTopic = vi.fn();
  const topic = makeConflictDecisionTopic();

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <TopicThreadCard
            agentKey="srv-1:mc-1"
            topic={topic}
            isPaneFocused={false}
            supportsButlerV1={true}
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
        </PortalProvider>
      </QueryClientProvider>,
    );
  });

  expect(view.getByTestId("topic-conflict-banner-task:T-100")).toBeTruthy();
  expect(view.getByTestId("topic-decision-slot-task:T-100")).toBeTruthy();
  act(() => {
    view.getByTestId("topic-conflict-jump-T-200").click();
  });
  expect(onJumpToPeerTopic).toHaveBeenCalledWith("T-200");
});

it("locks the wide reply recipient during send and retains attachments only on failure", async () => {
  await page.viewport(1000, 760);
  const uploadFile = vi.fn(
    async ({
      fileName,
      mimeType,
      bytes,
    }: {
      fileName: string;
      mimeType: string;
      bytes: Uint8Array;
    }) => ({
      error: null,
      file: {
        type: "uploaded_file",
        id: fileName,
        mimeType,
        fileName,
        size: bytes.length,
        path: `/tmp/${fileName}`,
      },
    }),
  );
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const snapshot = {
    connectionStatus: "online",
    client: { uploadFile },
  } as unknown as HostRuntimeSnapshot;
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === "inline-host" ? snapshot : getSnapshot(id),
  );
  const accepted = Promise.withResolvers<boolean>();
  const onSubmitDesktopReply = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockReturnValueOnce(accepted.promise);
  const topic = makeTopic();
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <TopicThreadCard
            agentKey="inline:main"
            serverId="inline-host"
            workspaceId="inline-workspace"
            topic={topic}
            isPaneFocused={false}
            onAutoMarkRead={vi.fn()}
            onMarkTopicMode={vi.fn()}
            onFlushTopicInbox={vi.fn()}
            onOpenAgentBeside={vi.fn()}
            onSubmitDesktopReply={onSubmitDesktopReply}
            onActivateCompactReply={vi.fn()}
            onConvertToTodo={vi.fn()}
            onToggleTodoStatus={vi.fn()}
            onEditTodo={vi.fn()}
          />
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  act(() => view.getByTestId("topic-inline-reply-trigger-task:T-100").click());
  const originalClick = HTMLInputElement.prototype.click;
  const pickLocalFiles = vi
    .spyOn(HTMLInputElement.prototype, "click")
    .mockImplementation(function (this: HTMLInputElement) {
      if (this.type !== "file") return originalClick.call(this);
      const selected = new DataTransfer();
      selected.items.add(new File([new Uint8Array([1, 2, 3])], "trace.png", { type: "image/png" }));
      selected.items.add(new File(["trace data"], "trace.txt", { type: "text/plain" }));
      this.files = selected.files;
      this.dispatchEvent(new Event("change"));
      this.remove();
    });
  await act(async () => {
    view.getByTestId("topic-inline-reply-attach-task:T-100").click();
  });
  pickLocalFiles.mockRestore();
  await vi.waitFor(() => {
    expect(view.getByText("trace.png")).toBeTruthy();
    expect(view.getByText("trace.txt")).toBeTruthy();
  });
  const send = view.getByTestId("topic-inline-reply-send-task:T-100");
  await act(async () => {
    send.click();
  });
  const [first] = onSubmitDesktopReply.mock.calls;
  expect(first).toEqual([
    topic,
    "",
    "auto",
    expect.any(String),
    [
      expect.objectContaining({
        kind: "image",
        metadata: expect.objectContaining({ fileName: "trace.png" }),
      }),
      expect.objectContaining({
        kind: "file",
        attachment: expect.objectContaining({ fileName: "trace.txt" }),
      }),
    ],
  ]);
  expect(view.getByText("trace.png")).toBeTruthy();
  expect(view.getByText("trace.txt")).toBeTruthy();
  const routeToggle = page.getByTestId("topic-inline-route-toggle-task:T-100");
  await expect.element(routeToggle).toBeEnabled();
  act(() => {
    send.click();
    // A click in the same React batch still reaches the old enabled button.
    (routeToggle.element() as HTMLElement).click();
  });
  await expect.element(routeToggle).toBeDisabled();
  expect(onSubmitDesktopReply.mock.calls[1]).toEqual(first);
  await act(async () => accepted.resolve(true));
  await expect.element(routeToggle).toBeEnabled();
  expect(view.queryByText("trace.png")).toBeNull();
  expect(view.queryByText("trace.txt")).toBeNull();
});

it("opens each report artifact in its own pinned bottom drawer and restores its trigger", async () => {
  await page.viewport(390, 844);
  container.style.width = "100%";
  const topic = makeTopic();
  const control = browserControl(topic);
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "fixed-evidence" });
  const artifacts = [
    {
      trigger: "File · src/client.ts",
      ref: { ...browserEvidence, evidenceId: "fixed-file", evidenceRevision: 3 },
      entry: { kind: "file", label: "src/client.ts", text: "const delay = 20;" },
    },
    {
      trigger: "Changes · reconnect.patch",
      ref: { ...browserEvidence, evidenceId: "fixed-diff", evidenceRevision: 4 },
      entry: { kind: "diff", label: "reconnect.patch", text: "-delay(10)\n+delay(20)" },
    },
    {
      trigger: "Screenshot · Fixed capture",
      ref: { ...browserEvidence, evidenceId: "fixed-capture", evidenceRevision: 5 },
      entry: {
        kind: "screenshot",
        label: "Fixed capture",
        text: "",
        image: {
          mimeType: "image/png",
          dataBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQSFgAAAHcASkY5PBIAAAAAElFTkSuQmCC",
        },
      },
    },
  ] as const;
  control.reportCoverage = {
    revision: 5,
    required: 1,
    received: 1,
    reports: [
      {
        delegationId: "main-run",
        state: "received",
        recipient: browserTurn,
        evidenceRef: browserEvidence,
        artifacts: artifacts.map(({ entry, ref }) => ({
          kind: entry.kind,
          label: entry.label,
          evidenceRef: ref,
        })),
      },
    ],
  };
  const read = vi
    .spyOn(client, "getWorkspaceTopicControlEvidence")
    .mockImplementation(async ({ evidenceId, cursor }) => {
      const artifact = artifacts.find(({ ref }) => ref.evidenceId === evidenceId);
      if (!artifact || cursor) return { requestId: "missing", result: { status: "unavailable" } };
      const { entry, ref } = artifact;
      return {
        requestId: "fixed",
        result: {
          status: "ok",
          scope: control.scope,
          delegationId: "main-run",
          evidenceRef: ref,
          content: {
            kind: "entries",
            entries:
              entry.kind === "screenshot"
                ? [
                    entry,
                    {
                      kind: "screenshot",
                      label: "Non-fixed capture",
                      text: "https://unused.test/live.png",
                    },
                  ]
                : [entry],
          },
          nextCursor: entry.kind === "file" ? "p2" : null,
        },
      };
    });
  const openBeside = vi.fn();
  renderBrowserCard(
    <TopicThreadCard
      {...browserCardProps}
      topic={topic}
      control={control}
      controlClient={client}
      onOpenAgentBeside={openBeside}
    />,
  );
  await page.getByRole("button", { name: "Required reports (1)" }).click();
  const sheet = page.getByTestId("topic-control-evidence-sheet");
  for (const { trigger, ref, entry } of artifacts) {
    const opener = page.getByRole("button", { name: trigger, exact: true });
    const request = { ...control.scope, delegationId: "main-run", ...ref };
    await opener.click();
    await expect.element(sheet.getByText(trigger, { exact: true })).toBeVisible();
    expect(read).toHaveBeenLastCalledWith({ ...request, cursor: undefined });

    if (entry.kind === "screenshot") {
      const preview = sheet.getByAltText(entry.label);
      await expect
        .element(preview)
        .toHaveAttribute("src", `data:image/png;base64,${entry.image.dataBase64}`);
      await expect.poll(() => (preview.element() as HTMLImageElement).naturalWidth).toBe(1);
      await expect.element(sheet.getByText("This evidence version is unavailable.")).toBeVisible();
      await expect.element(sheet.getByAltText("Non-fixed capture")).not.toBeInTheDocument();
    } else {
      await expect.element(sheet.getByText(entry.text, { exact: true })).toBeVisible();
    }
    await expect.element(sheet.getByRole("link")).not.toBeInTheDocument();

    const panel = sheet.element();
    const { ownerDocument } = panel;
    const { clientWidth, clientHeight } = ownerDocument.documentElement;
    const bounds = panel.getBoundingClientRect();
    expect([clientWidth, clientHeight]).toEqual([390, 844]);
    expect(bounds.width).toBe(clientWidth);
    expect(bounds.bottom).toBe(clientHeight);
    expect(bounds.top).toBeGreaterThan(0);
    expect(panel.contains(ownerDocument.elementFromPoint(clientWidth / 2, clientHeight - 1))).toBe(
      true,
    );

    if (entry.kind === "file") {
      await sheet.getByRole("button", { name: "Load more evidence" }).click();
      await expect.element(sheet.getByText("This evidence version is unavailable.")).toBeVisible();
      await expect.element(sheet.getByText(entry.text)).not.toBeInTheDocument();
      expect(read).toHaveBeenLastCalledWith({ ...request, cursor: "p2" });
    }
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(sheet).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  }
  expect(read).toHaveBeenCalledTimes(4);
  expect(openBeside).not.toHaveBeenCalled();
});

it("discards evidence after revocation and an explicit jump to another topic", async () => {
  await page.viewport(1000, 760);
  const control = browserControl(makeTopic());
  const { scope } = control;
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "discard-evidence" });
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof client.getWorkspaceTopicControlEvidence>>>();
  const response = {
    requestId: "read",
    result: {
      status: "ok",
      scope,
      delegationId: "main-run",
      evidenceRef: browserEvidence,
      nextCursor: null,
      content: { kind: "body", text: "Fixed private evidence" },
    },
  } as const;
  const read = vi
    .spyOn(client, "getWorkspaceTopicControlEvidence")
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(response);
  const paint = (authority: AbortSignal) =>
    renderBrowserCard(
      <TopicControlDetails
        client={client}
        control={control}
        canOpenEvidence
        reportsExpanded={false}
        serverId="srv-1"
        controlSignal={authority}
        openSource={vi.fn()}
      >
        {null}
      </TopicControlDetails>,
    );
  const authority = new AbortController();
  paint(authority.signal);
  const opener = page.getByRole("button", { name: "View evidence · v2" });
  const sheet = page.getByTestId("topic-control-evidence-sheet");
  await opener.click();
  await expect.element(sheet.getByText("Checking with the host…")).toBeVisible();
  act(() => authority.abort());
  await act(async () => pending.resolve(response));
  await expect.element(sheet).not.toBeInTheDocument();

  paint(new AbortController().signal);
  await expect.element(sheet).not.toBeInTheDocument();
  await opener.click();
  await expect.element(sheet.getByText("Fixed private evidence")).toBeVisible();
  act(() =>
    useTopicStreamViewStore
      .getState()
      .requestScrollToTopic("srv-1:main", "task:another", true, { taskId: "another" }),
  );
  await expect.element(sheet).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([390, 420])(
  "keeps session approval, correction and stopping in the topic at %ipx",
  async (width) => {
    await page.viewport(width, 844);
    container.style.width = "100%";
    const topic = makeTopic();
    const control = browserControl(topic);
    control.delegations[0] = {
      ...control.delegations[0]!,
      conclusion: undefined,
    };
    control.permissions = [
      {
        visibility: "actionable",
        state: "pending",
        delegationId: "main-run",
        turn: browserTurn,
        sourceRequestId: "long-command",
        revision: 2,
        requestedAt: "2026-11-27T02:00:00Z",
        request: {
          id: "long-command",
          name: "Bash",
          provider: "codex",
          kind: "tool",
          description: `printf %s ${"long-command-argument".repeat(21)}`,
        },
        actions: [
          { id: "accept", label: "Approve once", behavior: "allow", scope: "request" },
          {
            id: "allow-session",
            label: "Allow for session",
            behavior: "allow",
            scope: "session",
            scopeSummary: "Allow bash commands for this session",
          },
        ],
      },
    ];
    const client = new DaemonClient({ url: "ws://unused.test", clientId: "compact-topic-card" });
    const permit = vi.spyOn(client, "respondToWorkspaceTopicPermission").mockResolvedValue({
      requestId: "permission",
      result: {
        status: "applied",
        decision: "allow",
        resolvedAt: "2026-11-27T02:01:00Z",
        revision: 3,
      },
    });
    vi.spyOn(client, "resolveWorkspaceTopicControlTarget").mockImplementation(async () => ({
      requestId: "resolve",
      result: { status: "unavailable" },
    }));
    const send = vi.spyOn(client, "sendWorkspaceTopicControlInput");
    const stop = vi.spyOn(client, "stopWorkspaceTopicControl").mockResolvedValue({
      requestId: "stop",
      result: { status: "stale" },
    });
    const authority = new AbortController();
    const refreshControl = vi.fn();
    const observe = (snapshot: TopicControlView): TopicControlObservation => ({
      topics: new Map([[topic.topicKey, snapshot]]),
      access: "write",
      pending: new Set(),
      signal: authority.signal,
    });
    const paint = (snapshot: TopicControlView) => {
      renderBrowserCard(
        <TopicThreadCard
          {...browserCardProps}
          topic={topic}
          control={snapshot}
          controlObservation={observe(snapshot)}
          controlClient={client}
          refreshControl={refreshControl}
        />,
      );
    };
    paint(control);
    const permission = page.getByTestId("topic-control-permission-long-command");
    await expect.element(permission.getByRole("button", { name: "Approve once" })).toBeVisible();
    const allowSession = permission.getByRole("button", { name: "Allow for session" });
    await allowSession.click();
    const approval = page.getByTestId("topic-control-permission-confirmation");
    await expect.element(approval.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(approval).not.toBeInTheDocument();
    await expect.element(allowSession).toHaveFocus();
    expect(permit).not.toHaveBeenCalled();
    await allowSession.click();
    await approval.getByRole("button", { name: "Allow for session" }).click();
    expect(permit).toHaveBeenCalledWith(
      expect.objectContaining({
        ...control.scope,
        sourceRequestId: "long-command",
        delegationId: "main-run",
        turnId: browserTurn.turnId,
        actionId: "allow-session",
      }),
    );
    await expect.poll(() => refreshControl.mock.calls.length).toBe(1);
    paint({
      ...control,
      revision: control.revision + 1,
      delegations: [{ ...control.delegations[0]!, state: "running" }],
      permissions: [],
    });

    await page.getByRole("button", { name: "Correct run", exact: true }).click();
    const sheet = page.getByTestId("topic-control-run-sheet");
    const draft = sheet.getByPlaceholder("What should change in this run?");
    await draft.fill("Check the trace first");
    await sheet.getByRole("button", { name: "Correct run" }).click();
    await sheet.getByRole("button", { name: "Queue, then interrupt…" }).click();
    await expect.element(sheet.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await expect.element(sheet.getByText(/then interrupt run current-run/)).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(draft).toHaveValue("Check the trace first");
    await expect
      .element(sheet.getByRole("button", { name: "Queue, then interrupt…" }))
      .toHaveFocus();
    expect(send).not.toHaveBeenCalled();
    await sheet.getByRole("button", { name: "Close", exact: true }).click();

    await page.getByRole("button", { name: "Stop run", exact: true }).click();
    await expect.element(sheet.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await sheet.getByRole("button", { name: "Stop run", exact: true }).click();
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({
        ...control.scope,
        delegationId: "main-run",
        expectedTurnId: browserTurn.turnId,
        expectedSessionGeneration: browserTurn.sessionGeneration,
        confirmed: true,
      }),
    );
  },
);

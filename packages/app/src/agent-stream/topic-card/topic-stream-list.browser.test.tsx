import type { MainControlAutopilotState } from "@getpaseo/client";
import {
  DaemonClient,
  MainControlAutopilotRequestError,
} from "@getpaseo/client/internal/daemon-client";
import type {
  TopicThreadEntry,
  WorkspaceDurableItem,
  WorkspaceTaskSummary,
  WorkspaceTodoItem,
} from "@getpaseo/protocol/messages";
import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  createContext,
  Profiler,
  StrictMode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import type { View, ViewProps, ViewStyle } from "react-native";
import { getWebProps } from "react-native-unistyles/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { applyWorkspaceTasksUpdateToCache } from "@/composer/workspace-task-ledger/query";
import { durableItemsQueryKey } from "@/durable-items/queries";
import { i18n } from "@/i18n/i18next";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { workspaceTodosQueryKey } from "@/todos/queries";
import {
  workspaceTopicAnchorsQueryKey,
  workspaceTopicEntriesQueryKey,
} from "@/topic-threads/queries";
import type { StreamItem } from "@/types/stream";
import {
  buildCanonicalSubagentReportId,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "../subagent-reports";
import { registerPendingTopicReportHighlight } from "../subagent-reports/use-subagent-reports-controller";
import { resolveReplyComposerDraftKey } from "./submit-topic-reply";
import { TopicStreamList } from "./topic-stream-list";

const serverId = "legacy-topic-host";
const workspaceId = "workspace";
const mainAgentId = "main";
const topicKey = "task:T-test";
const createdAt = "2026-11-28T00:00:00.000Z";
const task = {
  taskId: "T-test",
  title: "Canary task",
  tier: "T1",
  status: "in_progress",
  participants: [{ agentId: mainAgentId }],
  rootMessageId: "root-message",
  leadAgentId: mainAgentId,
  createdAt,
  updatedAt: createdAt,
} satisfies WorkspaceTaskSummary;
const messages: StreamItem[] = [
  {
    kind: "user_message",
    id: "root-user",
    messageId: task.rootMessageId,
    text: "Review the canary",
    timestamp: new Date(createdAt),
  },
];
const noop = () => {};
const pane: PaneContextValue = {
  serverId,
  workspaceId,
  tabId: "tab",
  host: "main",
  target: { kind: "agent", agentId: mainAgentId },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let previousSessions: ReturnType<typeof useSessionStore.getState>["sessions"];
let compactTestLayout = false;
const RefRefresh = createContext("0:0");
const observedViewId = "observed-topic-layout-view";
const observedViewStyle = { minWidth: 1 };
let refObservation: ReturnType<typeof observeRefs> | undefined;
let cardRenders: number | undefined;
let previousCardProps: Record<string, unknown> | undefined;
let changedCardProps: string[] = [];

function observeRefs() {
  return {
    calls: 0,
    listCommits: 0,
    forwardingRef: false,
    strictLifecycle: [] as string[],
    sameNodeReattaches: new Map<Element, number>(),
    detached: new Set<Element>(),
  };
}

function recordListCommit() {
  if (refObservation) refObservation.listCommits++;
}

function StrictLifecycleProbe() {
  useLayoutEffect(() => {
    const observation = refObservation;
    observation?.strictLifecycle.push("setup");
    return () => {
      observation?.strictLifecycle.push("cleanup");
    };
  }, []);
  return null;
}

function ObservedLayoutView({
  observation,
  baseView,
  ref,
  ...props
}: ViewProps & {
  ref: (node: View | null) => void;
  observation: ReturnType<typeof observeRefs>;
  baseView: typeof View;
}) {
  // Exercise the wrapper on every unrelated parent update, even if the real memo card bails out.
  const [nodeVersion] = useContext(RefRefresh).split(":");
  const BaseView = baseView;
  const lastNode = useRef<Element | null>(null);
  const setRef = useCallback(
    (node: View | null) => {
      const element = node as unknown as Element | null;
      const previous = lastNode.current;
      if (element) {
        if (++observation.calls > 120) throw new Error("Topic ref attachments did not settle");
        if (previous === element && observation.detached.has(element)) {
          const repeats = observation.sameNodeReattaches.get(element) ?? 0;
          observation.sameNodeReattaches.set(element, repeats + 1);
        }
        observation.detached.delete(element);
        lastNode.current = element;
      } else if (previous) {
        observation.detached.add(previous);
      }
      observation.forwardingRef = true;
      try {
        ref(node);
      } finally {
        observation.forwardingRef = false;
      }
    },
    [observation, ref],
  );
  // This public web API uses the same ref factory and CSS registry as Metro's View wrapper.
  const { className, ref: styledRef } = getWebProps(observedViewStyle, setRef);
  const style = { $$css: true, unistyles: className } as ViewStyle;
  return (
    <BaseView
      key={nodeVersion}
      {...props}
      ref={styledRef}
      testID={observedViewId}
      style={[props.style, style]}
    />
  );
}

vi.mock("react-native", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-native")>();
  return {
    ...original,
    View: function TestView(props: ViewProps & { ref?: React.Ref<View> }) {
      if (
        refObservation &&
        props.testID === undefined &&
        props.collapsable === false &&
        props.onLayout &&
        typeof props.ref === "function"
      ) {
        return (
          <ObservedLayoutView
            {...props}
            ref={props.ref}
            observation={refObservation}
            baseView={original.View}
          />
        );
      }
      return <original.View {...props} />;
    },
  };
});

vi.mock("lucide-react-native", async (importOriginal) => {
  const original = await importOriginal<typeof import("lucide-react-native")>();
  return {
    ...original,
    // The browser stub renders no icon, leaving this icon-only button without a hit area.
    Square: () => (cardRenders === undefined ? null : <span aria-hidden>□</span>),
    Check: () => (cardRenders === undefined ? null : <span aria-hidden>✓</span>),
  };
});

vi.mock("./topic-thread-card", async (importOriginal) => {
  const original = await importOriginal<typeof import("./topic-thread-card")>();
  type Props = React.ComponentProps<typeof original.TopicThreadCard>;
  const memoCard = original.TopicThreadCard as React.MemoExoticComponent<
    React.ComponentType<Props>
  >;
  const RenderCard = memoCard.type;
  return {
    ...original,
    TopicThreadCard: {
      ...memoCard,
      // Count inside the original memo boundary so parent commits are not counted as card renders.
      type: function ObservedTopicThreadCard(props: Props) {
        if (cardRenders !== undefined) {
          cardRenders++;
          changedCardProps = Object.entries(props)
            .filter(([key, value]) => !Object.is(previousCardProps?.[key], value))
            .map(([key]) => key);
          previousCardProps = { ...props };
        }
        return <RenderCard {...props} />;
      },
    },
  };
});

vi.mock("@/constants/layout", async (importOriginal) => {
  const layout = await importOriginal<typeof import("@/constants/layout")>();
  return { ...layout, useIsCompactFormFactor: () => compactTestLayout };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await page.viewport(1000, 760);
  compactTestLayout = false;
  previousSessions = useSessionStore.getState().sessions;
  container = document.body.appendChild(document.createElement("div"));
  useTopicStreamViewStore.setState({
    archivedTopicsByScope: {},
    topicDraftAliasesByScope: {},
    pendingScrollTopicByAgentKey: {},
    activeReplyTopicByAgentKey: {},
    inlineReplyDrafts: {},
    archivedOnlyByScope: {},
    unreadOnlyByAgentKey: {},
  });
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  queryClient.clear();
  refObservation = undefined;
  cardRenders = undefined;
  useSessionStore.setState({ sessions: previousSessions });
  vi.restoreAllMocks();
  container.remove();
});

function setup(
  features: {
    workspaceDurableItemsV1?: true;
    mainControlAutopilot?: true;
    workspaceTopicControlV1?: true;
    workspaceTopicThreads?: true;
    workspaceTodos?: true;
    subagentReportKinds?: true;
  },
  tasks: WorkspaceTaskSummary[] = [task],
) {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const info = {
    status: "server_info" as const,
    serverId,
    hostname: null,
    version: null,
    permissions: ["workspace.read", "workspace.write"] as const,
    features: { workspaceTaskLedger: true, ...features },
  };
  client["handleSessionMessage"]({
    type: "status",
    payload: { ...info, permissions: [...info.permissions] },
  });
  useSessionStore.getState().initializeSession(serverId, client);
  useSessionStore.setState(({ sessions }) => ({
    sessions: { ...sessions, [serverId]: { ...sessions[serverId], serverInfo: info } },
  }));
  const host: HostRuntimeSnapshot = {
    serverId,
    client,
    connectionStatus: "online",
    clientGeneration: 1,
    connectionEpoch: 1,
    activeConnectionId: null,
    activeConnection: null,
    lastError: null,
    lastOnlineAt: null,
    agentDirectoryStatus: "idle",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: false,
    probeByConnectionId: new Map(),
  };
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? host : getSnapshot(id),
  );
  vi.spyOn(client, "listWorkspaceTasks").mockResolvedValue(tasks);
  applyWorkspaceTasksUpdateToCache(queryClient, serverId, { workspaceId, tasks });
  return client;
}

function topicTestPane(tabId = pane.tabId) {
  return { ...pane, tabId };
}

const empty = [] as const;

async function paint(
  streamItems: readonly StreamItem[] = messages,
  options: {
    unmount?: boolean;
    tabId?: string;
    onErrorToast?: (message: string) => void;
    refresh?: number;
    nodeVersion?: number;
  } = {},
) {
  const paneValue = topicTestPane(options.tabId);
  const viewRevision = `${options.nodeVersion ?? 0}:${options.refresh ?? 0}`;
  const list = options.unmount ? null : (
    <TopicStreamList
      serverId={serverId}
      workspaceId={workspaceId}
      mainAgentId={mainAgentId}
      workspaceHasTopic
      streamItems={streamItems}
      streamHead={empty}
      pendingPermissions={empty}
      isTurnActive={false}
      isPaneFocused
      onErrorToast={options.onErrorToast}
    />
  );
  await act(async () => {
    const tree = (
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <PaneProvider value={paneValue}>
            <RefRefresh.Provider value={viewRevision}>
              {refObservation && list ? (
                <Profiler id="topic-stream-list" onRender={recordListCommit}>
                  {list}
                  <StrictLifecycleProbe />
                </Profiler>
              ) : (
                list
              )}
            </RefRefresh.Provider>
          </PaneProvider>
        </PortalProvider>
      </QueryClientProvider>
    );
    root.render(refObservation ? <StrictMode>{tree}</StrictMode> : tree);
  });
}

it("omits retired durable business decisions on a legacy host", async () => {
  const client = setup({ workspaceDurableItemsV1: true });
  const item: WorkspaceDurableItem = {
    workspaceId,
    requestId: "review-canary",
    taskId: task.taskId,
    sourceAgentId: mainAgentId,
    sourceTurnId: "review-turn",
    kind: "decision",
    title: "Review canary results",
    evidence: [],
    createdAt,
    revision: 1,
    status: "pending",
  };
  vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list",
    nextCursor: null,
    items: [item],
    error: null,
  });
  const decide = vi.spyOn(client, "decideWorkspaceDurableItem");
  const topicDecide = vi.spyOn(client, "decideWorkspaceTopic");
  await paint();
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  await expect.element(page.getByTestId(`topic-thread-card-${topicKey}`)).toBeVisible();
  expect(page.getByTestId(`topic-decision-slot-${topicKey}`).query()).toBeNull();
  expect(decide).not.toHaveBeenCalled();
  expect(topicDecide).not.toHaveBeenCalled();
});

it("keeps the real memoized topic card stable while its parent updates and can still complete a todo", async () => {
  const client = setup({
    workspaceTodos: true,
    workspaceDurableItemsV1: true,
    workspaceTopicThreads: true,
  });
  queryClient.setQueryData(workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId), []);
  queryClient.setQueryData(workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId), []);
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "list-topic-entries",
    workspaceId,
    entries: [],
    error: null,
  });
  vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list-durable-items",
    nextCursor: null,
    items: [],
    error: null,
  });
  queryClient.setQueryData(durableItemsQueryKey(serverId, workspaceId), []);
  const todo: WorkspaceTodoItem = {
    todoId: "canary-todo",
    workspaceId,
    title: "Verify the canary",
    status: "pending",
    checklist: [],
    dueAt: null,
    remindBeforeMinutes: null,
    snoozedUntil: null,
    lastDueNotifiedAt: null,
    source: { mainAgentId, topicKey, taskId: task.taskId, topicTitlePreview: task.title },
    assignedAgentId: null,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
  };
  const completed = { ...todo, status: "completed" as const, revision: 2, completedAt: createdAt };
  queryClient.setQueryData(workspaceTodosQueryKey(serverId, workspaceId), [todo]);
  vi.spyOn(client, "listWorkspaceTodos").mockResolvedValue({
    requestId: "list-todos",
    items: [todo],
    error: null,
  });
  const setStatus = vi.spyOn(client, "setWorkspaceTodoStatus").mockResolvedValue({
    requestId: "complete-todo",
    item: completed,
    error: null,
  });
  cardRenders = 0;
  await paint();
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  const toggle = page.getByTestId(`topic-linked-todo-toggle-${todo.todoId}`);
  await expect.element(toggle).toBeVisible();
  await expect.element(toggle).toHaveTextContent("□");
  const mountedRenders = cardRenders;
  expect(mountedRenders).toBeGreaterThan(0);

  for (let update = 1; update <= 16; update++) await paint();
  expect(cardRenders, changedCardProps.join(", ")).toBe(mountedRenders);

  await toggle.click();
  expect(setStatus).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    todoId: todo.todoId,
    expectedRevision: 1,
    status: "completed",
  });
  await expect.element(toggle).toHaveTextContent("✓");
});

it("settles real Unistyles ref churn and jumps to a late report by its source alias", async () => {
  setListViewport(310);
  const client = setup({ workspaceTopicThreads: true, workspaceTopicControlV1: true });
  const observation = observeRefs();
  refObservation = observation;
  const authorAgentId = "canary-reporter";
  const sourceMessageId = JSON.stringify([serverId, authorAgentId, "canary-report"]);
  const entry: TopicThreadEntry = {
    entryId: "report-entry",
    workspaceId,
    mainAgentId,
    topicKey,
    taskId: task.taskId,
    rootMessageId: task.rootMessageId,
    role: "agent_reply",
    authorAgentId,
    routedAgentId: mainAgentId,
    sourceMessageId,
    text: "Canary metrics verified",
    status: "completed",
    origin: "subagent_report",
    seq: 1,
    createdAt,
    updatedAt: createdAt,
  };
  const scope = { workspaceId, mainAgentId };
  const address = { ...scope, subscriptionId: "report-control", snapshotEpoch: "report-epoch" };
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
    subscriptionId: address.subscriptionId,
    ready: new Promise<never>(() => {}),
    subscribe(listener) {
      listener.snapshot({
        ...address,
        active: true,
        status: "ok",
        revision: 1,
        access: "read_only",
      });
      return noop;
    },
    release: async () => {},
  });
  const paddingReports = Array.from({ length: 6 }, (_, index) => ({
    delegationId: `other-report-${index}`,
    state: "pending" as const,
  }));
  const control: TopicControlView = {
    scope: { ...scope, topicKey, taskId: task.taskId, rootMessageId: task.rootMessageId },
    revision: 1,
    delegations: [],
    reportCoverage: {
      revision: 1,
      required: 13,
      received: 1,
      reports: [
        ...paddingReports,
        {
          delegationId: "target-report",
          state: "received",
          recipient: { targetAgentId: authorAgentId, targetServerId: serverId },
          sourceMessageId,
        },
        ...paddingReports.map(({ delegationId, state }) => ({
          delegationId: `${delegationId}-after`,
          state,
        })),
      ],
    },
    acceptance: { state: "not_requested" },
    inputs: [],
    permissions: [],
    milestones: [],
  };
  vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
    requestId: "list-report-control",
    result: {
      status: "ok",
      snapshot: {
        ...scope,
        snapshotEpoch: address.snapshotEpoch,
        revision: 1,
        topics: [control],
        nextCursor: null,
      },
    },
  });
  const entriesKey = workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId);
  queryClient.setQueryData(entriesKey, []);
  queryClient.setQueryData(workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId), []);
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "list-report-entries",
    workspaceId,
    entries: [],
    error: null,
  });
  const pendingScroll = () =>
    useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey];
  const jumpToSource = () =>
    useTopicStreamViewStore.getState().requestScrollToTopic(mainKey, topicKey, false, {
      workspaceId,
      attention: { kind: "reply", itemId: sourceMessageId },
    });
  const publishEntry = (entries: TopicThreadEntry[]) =>
    act(async () => {
      queryClient.setQueryData(entriesKey, entries);
    });
  await paint();
  expect(observation.strictLifecycle).toEqual(["setup", "cleanup", "setup"]);
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  const disclosure = page.getByTestId(`topic-reports-toggle-${topicKey}`);
  await expect.element(disclosure).toBeVisible();
  const scroller = page.getByTestId("topic-detail").element() as HTMLElement;
  const report = page.getByTestId(`topic-reply-thread-${entry.entryId}`);
  const observedSelector = `[data-testid="${observedViewId}"]`;
  const currentSlot = () => {
    const slot = report.element().closest(observedSelector);
    if (!(slot instanceof HTMLElement)) throw new Error("Expected the styled ReplyLayoutSlot");
    return slot;
  };

  // Keep scroll events out of the commit-count assertions below.
  await act(async () => (disclosure.element() as HTMLElement).click());
  await publishEntry([entry]);
  await expect.element(report).toBeInTheDocument();
  const slot = currentSlot();
  expect(getComputedStyle(slot).minWidth).toBe("1px");
  await act(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  const repeats = observation.sameNodeReattaches.get(slot) ?? 0;
  const calls = observation.calls;
  const commits = observation.listCommits;
  for (let refresh = 1; refresh <= 16; refresh++) await paint(messages, { refresh });
  await new Promise(requestAnimationFrame);
  expect((observation.sameNodeReattaches.get(slot) ?? 0) - repeats).toBe(16);
  expect(observation.calls - calls).toBeLessThan(48);
  expect(observation.listCommits - commits, "one list commit per parent refresh").toBe(16);

  expect([...scroller.querySelectorAll(observedSelector)]).toEqual([slot]);
  const queued: VoidFunction[] = [];
  const queue = globalThis.queueMicrotask;
  let holdRefNotifications = true;
  vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) => {
    if (holdRefNotifications && observation.forwardingRef) queued.push(callback);
    else queue(callback);
  });
  const beforeReplacement = observation.listCommits;
  await paint(messages, { nodeVersion: 1 });
  const replacement = currentSlot();
  expect(replacement).not.toBe(slot);
  expect(slot.isConnected).toBe(false);
  expect(observation.detached.has(slot)).toBe(true);
  expect([...scroller.querySelectorAll(observedSelector)]).toEqual([replacement]);
  expect(queued).toHaveLength(1);
  expect(observation.listCommits - beforeReplacement).toBe(1);

  holdRefNotifications = false;
  const beforePublish = observation.listCommits;
  await act(async () => queued.shift()?.());
  expect(observation.listCommits - beforePublish, "one layout commit for the new DOM node").toBe(1);
  expect(queued).toHaveLength(0);

  await publishEntry([]);
  await expect.element(report).not.toBeInTheDocument();
  expect(replacement.isConnected).toBe(false);
  expect(observation.detached.has(replacement)).toBe(true);
  let requestId: number | undefined;
  await act(async () => {
    requestId = jumpToSource();
  });
  expect(pendingScroll()?.requestId).toBe(requestId);
  await publishEntry([entry]);
  await expect.element(report).toBeInViewport();
  await expect.poll(pendingScroll).toBeNull();
  const remounted = currentSlot();
  expect(remounted).not.toBe(replacement);
  const reportOffset = () =>
    remounted.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  await expect.poll(() => Math.abs(reportOffset() - 12)).toBeLessThanOrEqual(1);

  holdRefNotifications = true;
  await paint(messages, { nodeVersion: 2 });
  expect(currentSlot()).not.toBe(remounted);
  expect(queued).toHaveLength(1);
  await paint(messages, { unmount: true });
  await expect.element(report).not.toBeInTheDocument();
  expect(observation.strictLifecycle).toEqual(["setup", "cleanup", "setup", "cleanup"]);
  expect(queued).toHaveLength(1);

  // React ignores updates after unmount. Look for a snapshot read inside the stale callback
  // itself so a silent dispatch cannot pass merely because the profiler sees no commit.
  const readMapSize = vi.spyOn(Map.prototype, "size", "get");
  try {
    queued.shift()?.();
    expect(readMapSize).not.toHaveBeenCalled();
  } finally {
    readMapSize.mockRestore();
  }
});

it("locates the exact read-only approval without exposing write actions", async () => {
  setListViewport(310);
  const client = setup({ workspaceTopicControlV1: true, workspaceDurableItemsV1: true });
  const scope = { workspaceId, mainAgentId };
  const address = { ...scope, subscriptionId: "read-only-control", snapshotEpoch: "epoch" };
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
    subscriptionId: address.subscriptionId,
    ready: new Promise<never>(() => {}),
    subscribe(listener) {
      listener.snapshot({
        ...address,
        active: true,
        status: "ok",
        revision: 1,
        access: "read_only",
      });
      return noop;
    },
    release: async () => {},
  });
  const turn = {
    targetAgentId: mainAgentId,
    targetServerId: serverId,
    turnId: "permission-turn",
    sessionGeneration: "session",
  };
  const delegationId = "main-run";
  const permission = (sourceRequestId: string) => ({
    delegationId,
    turn,
    sourceRequestId,
    revision: 1,
    requestedAt: createdAt,
    visibility: "status_only" as const,
    state: "pending" as const,
  });
  const control: TopicControlView = {
    scope: { ...scope, topicKey, taskId: task.taskId, rootMessageId: task.rootMessageId },
    revision: 1,
    delegations: [{ delegationId, recipient: turn, state: "waiting_permission", turn }],
    reportCoverage: { revision: 1, required: 0, received: 0, reports: [] },
    acceptance: { state: "not_requested" },
    inputs: [],
    permissions: [
      permission("first-approval"),
      permission("mid-approval-1"),
      permission("mid-approval-2"),
      permission("mid-approval-3"),
      permission("mid-approval-4"),
      permission("target-approval"),
    ],
    milestones: [],
  };
  vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
    requestId: "list-control",
    result: {
      status: "ok",
      snapshot: {
        ...scope,
        snapshotEpoch: address.snapshotEpoch,
        revision: 1,
        topics: [control],
        nextCursor: null,
      },
    },
  });
  const decision: WorkspaceDurableItem = {
    workspaceId,
    requestId: "release-decision",
    taskId: task.taskId,
    sourceAgentId: mainAgentId,
    sourceTurnId: turn.turnId,
    kind: "decision",
    title: "Approve the release",
    evidence: [],
    createdAt,
    revision: 1,
    status: "pending",
  };
  vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list-decisions",
    nextCursor: null,
    items: [decision],
    error: null,
  });
  const respond = vi.spyOn(client, "respondToWorkspaceTopicPermission");
  const decide = vi.spyOn(client, "decideWorkspaceTopic");
  const legacyDecide = vi.spyOn(client, "decideWorkspaceDurableItem");
  await paint();
  const overview = page.getByTestId(`topic-overview-row-${topicKey}`);
  await expect.element(overview).toHaveTextContent("first-approval");
  await overview.click();
  const detail = page.getByTestId("topic-detail");
  const locate = detail.getByRole("button", { name: /target-approval/ });
  const target = detail.getByTestId("topic-control-permission-target-approval");
  await expect.element(locate).toBeVisible();
  const request = () => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey];
  await expect.poll(request).toBeNull();
  await expect.element(target).not.toBeInViewport();
  await locate.click();
  await expect.poll(request).toBeNull();
  await expect.element(target).toBeInViewport();
  const card = detail.getByTestId(`topic-thread-card-${topicKey}`);
  expect(card.getByText(decision.title).query()).toBeNull();
  for (const testId of [
    "permission-request-accept",
    "permission-request-deny",
    `topic-decision-action-approve-${topicKey}`,
    `topic-decision-action-request_changes-${topicKey}`,
    `topic-decision-action-reject-${topicKey}`,
    `topic-decision-note-input-${topicKey}`,
  ]) {
    expect(card.getByTestId(testId).query()).toBeNull();
  }
  expect(respond).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  expect(legacyDecide).not.toHaveBeenCalled();
});

it("keeps an obsolete topic pause actionable and sends the new revision only on retry", async () => {
  const client = setup({ mainControlAutopilot: true });
  const scope = { workspaceId, topicKey };
  const active: MainControlAutopilotState = {
    ...scope,
    revision: 4,
    status: "active",
    supported: true,
  };
  const refreshed = Promise.withResolvers<MainControlAutopilotState>();
  const read = vi
    .spyOn(client, "getMainControlAutopilot")
    .mockResolvedValueOnce(active)
    .mockReturnValueOnce(refreshed.promise);
  vi.spyOn(client, "onMainControlAutopilotChanged").mockReturnValue(noop);
  const pause = vi
    .spyOn(client, "updateMainControlAutopilot")
    .mockRejectedValueOnce(new MainControlAutopilotRequestError("Autopilot changed"))
    .mockResolvedValueOnce({
      ...active,
      revision: 6,
      status: "paused",
      pauseReason: "manual_pause",
    });
  await paint();
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  const card = page.getByTestId(`topic-thread-card-${topicKey}`);
  await card.getByRole("button", { name: "Pause and take over" }).click();
  await expect.element(card.getByText("Could not confirm the stop.")).toBeVisible();
  const retry = card.getByRole("button", { name: "Retry pause" });
  await expect.element(retry).toBeDisabled();
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => refreshed.resolve({ ...active, revision: 5 }));
  expect(pause).toHaveBeenCalledExactlyOnceWith({ ...scope, action: "pause", expectedRevision: 4 });
  await retry.click();
  await expect.element(card.getByText("Paused for manual control")).toBeVisible();
  expect(pause).toHaveBeenNthCalledWith(2, { ...scope, action: "pause", expectedRevision: 5 });
});

function setupMutableTopicControl(client: DaemonClient) {
  const scope = { workspaceId, mainAgentId };
  const address = { ...scope, subscriptionId: "urgent-control", snapshotEpoch: "epoch" };
  let revision = 1;
  let topics: TopicControlView[] = [];
  let activeListener: {
    snapshot: (event: {
      workspaceId: string;
      mainAgentId: string;
      subscriptionId: string;
      snapshotEpoch: string;
      active: boolean;
      status: "ok";
      revision: number;
      access: "write";
    }) => void;
    update?: (event: unknown) => void;
  } | null = null;
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
    subscriptionId: address.subscriptionId,
    ready: Promise.resolve({
      ...address,
      active: true,
      status: "ok" as const,
      revision,
      access: "write" as const,
    }),
    subscribe(listener) {
      activeListener = listener as typeof activeListener;
      listener.snapshot({
        ...address,
        active: true,
        status: "ok",
        revision,
        access: "write",
      });
      return () => {
        activeListener = null;
      };
    },
    release: async () => {},
  });
  vi.spyOn(client, "listWorkspaceTopicControl").mockImplementation(async () => ({
    requestId: `list-control-${revision}`,
    result: {
      status: "ok" as const,
      snapshot: {
        ...scope,
        snapshotEpoch: address.snapshotEpoch,
        revision,
        topics,
        nextCursor: null,
      },
    },
  }));
  const publishPermission = (sourceRequestId: string, label = sourceRequestId) => {
    revision += 1;
    const turn = {
      targetAgentId: mainAgentId,
      targetServerId: serverId,
      turnId: "permission-turn",
      sessionGeneration: "session",
    };
    const control: TopicControlView = {
      scope: { ...scope, topicKey, taskId: task.taskId, rootMessageId: task.rootMessageId },
      revision,
      delegations: [
        { delegationId: "main-run", recipient: turn, state: "waiting_permission", turn },
      ],
      reportCoverage: { revision: 1, required: 0, received: 0, reports: [] },
      acceptance: { state: "not_requested" },
      inputs: [],
      permissions: [
        {
          delegationId: "main-run",
          turn,
          sourceRequestId,
          revision: 1,
          requestedAt: createdAt,
          visibility: "actionable",
          state: "pending",
          request: { id: sourceRequestId, name: label, kind: "tool", provider: "codex" },
          actions: [{ id: "allow", label: `Allow ${label}`, behavior: "allow", scope: "request" }],
        },
      ],
      milestones: [],
    };
    topics = [control];
    activeListener?.snapshot({
      ...address,
      active: true,
      status: "ok",
      revision,
      access: "write",
    });
  };
  return { publishPermission };
}

it("keeps urgent topics above the archived filter and removes their saved archive flag", async () => {
  const client = setup({ workspaceTopicControlV1: true });
  const { publishPermission } = setupMutableTopicControl(client);
  const scope = JSON.stringify([serverId, workspaceId, mainAgentId]);
  const agentKey = buildTopicAgentKey(serverId, mainAgentId);
  const completed = { ...task, status: "completed" } as const;
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([{ ...completed }]);
  const updateTask = (next: WorkspaceTaskSummary) =>
    applyWorkspaceTasksUpdateToCache(queryClient, serverId, { workspaceId, tasks: [next] });
  updateTask({ ...completed });
  await paint();
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  await page.getByTestId("topic-detail-archive").click();
  await expect.element(page.getByTestId(`topic-overview-row-${topicKey}`)).not.toBeInTheDocument();
  await page.getByTestId("topic-overview-archived-filter").click();
  const archived = page.getByTestId("topic-overview-section-archived");
  await expect.element(archived.getByTestId(`topic-overview-row-${topicKey}`)).toBeVisible();
  await archived.getByTestId(`topic-overview-row-${topicKey}`).click();
  await page.getByTestId("topic-detail-restore").click();
  await expect.element(archived).not.toBeInTheDocument();
  await page.getByTestId("topic-overview-archived-filter").click();

  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  await page.getByTestId("topic-detail-archive").click();
  await page.getByTestId("topic-overview-archived-filter").click();
  act(() => {
    useTopicStreamViewStore.getState().setUnreadOnly(agentKey, true);
    publishPermission("scope-perm", "Run deploy");
  });
  const pending = page.getByTestId("topic-overview-section-needs-you");
  await expect.element(pending.getByTestId(`topic-overview-row-${topicKey}`)).toBeVisible();
  await expect
    .poll(() => useTopicStreamViewStore.getState().archivedTopicsByScope[scope])
    .toBeUndefined();
  await expect.element(archived).not.toBeInTheDocument();
  await pending.getByTestId(`topic-overview-row-${topicKey}`).click();
  await expect.element(page.getByTestId("topic-control-permission-scope-perm")).toBeVisible();
  await page.getByTestId("topic-detail-back").click();
  await expect.element(pending.getByTestId(`topic-overview-row-${topicKey}`)).toBeVisible();
  expect(useTopicStreamViewStore.getState().archivedOnlyByScope[scope]).toBe(true);
  expect(useTopicStreamViewStore.getState().unreadOnlyByAgentKey[agentKey]).toBe(true);
});

it("keeps ordinary rows in place until the user applies new changes", async () => {
  const topics = (newA: boolean): StreamItem[] =>
    ["a", "b"].map((id, index) => ({
      kind: "user_message",
      id,
      messageId: id,
      text: `Topic ${id}`,
      timestamp: new Date(Date.parse(createdAt) + index * 1000 + (id === "a" && newA ? 2000 : 0)),
    }));
  setup({});
  await paint(topics(false));
  const active = page.getByTestId("topic-overview-section-active");
  const order = () =>
    Array.from(active.element().querySelectorAll("[data-testid^='topic-overview-row-']")).map(
      (row) => row.getAttribute("data-testid"),
    );
  const before = ["topic-overview-row-msg:b", "topic-overview-row-msg:a"];
  await expect.poll(order).toEqual(before);
  await paint(topics(true));
  const changes = page.getByTestId("topic-overview-new-changes");
  await expect.element(changes).toBeVisible();
  expect(order()).toEqual(before);
  await changes.click();
  await expect.poll(order).toEqual(before.toReversed());
  await expect.element(changes).not.toBeInTheDocument();
});

const archiveScope = JSON.stringify([serverId, workspaceId, mainAgentId]);
const mainKey = buildTopicAgentKey(serverId, mainAgentId);
const rootKey = `msg:${task.rootMessageId}`;

function publishTasks(tasks: WorkspaceTaskSummary[]) {
  applyWorkspaceTasksUpdateToCache(queryClient, serverId, { workspaceId, tasks });
}

function frozenOverviewMessages(clientMessageId?: string): StreamItem[] {
  return ["c", "b", task.rootMessageId].map((id, index) => ({
    kind: "user_message",
    id,
    messageId: id,
    clientMessageId: id === task.rootMessageId ? clientMessageId : undefined,
    text: `Topic ${id}`,
    timestamp: new Date(Date.parse(createdAt) + index * 1000),
  }));
}

function activeOverviewOrder() {
  const active = page.getByTestId("topic-overview-section-active").element();
  return Array.from(active.querySelectorAll("[data-testid^='topic-overview-row-']"), (row) =>
    row.getAttribute("data-testid")?.replace("topic-overview-row-", ""),
  );
}

it("keeps the frozen overview order when a late task identifies its root", async () => {
  const client = setup({}, []);
  await paint(frozenOverviewMessages());
  await expect.poll(activeOverviewOrder).toEqual([rootKey, "msg:b", "msg:c"]);
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([task]);
  act(() => publishTasks([task]));
  await expect.poll(activeOverviewOrder).toEqual([topicKey, "msg:b", "msg:c"]);
  const promoted = page.getByTestId(`topic-overview-row-${topicKey}`);
  await expect.element(promoted).toHaveTextContent(task.title);
  await promoted.click();
  await expect.element(page.getByTestId(`topic-thread-card-${topicKey}`)).toBeVisible();
});

it("keeps the frozen slot when the task binds by client message ID", async () => {
  const client = setup({}, []);
  const clientMessageId = "client-id-for-root";
  await paint(frozenOverviewMessages(clientMessageId));
  await expect.poll(activeOverviewOrder).toEqual([rootKey, "msg:b", "msg:c"]);

  const linkedTask = { ...task, rootMessageId: clientMessageId };
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([linkedTask]);
  act(() => publishTasks([linkedTask]));
  await expect
    .element(page.getByTestId(`topic-overview-row-${topicKey}`))
    .toHaveTextContent(task.title);
  await expect.poll(activeOverviewOrder).toEqual([topicKey, "msg:b", "msg:c"]);
});

it("restores the frozen slot after an urgent promotion and a later same-root task", async () => {
  const client = setup({}, []);
  await paint(frozenOverviewMessages());
  await expect.poll(activeOverviewOrder).toEqual([rootKey, "msg:b", "msg:c"]);

  const urgent = { ...task, verificationState: "failed" } as const;
  const sibling = { ...task, taskId: "T-sibling", title: "Sibling topic" };
  const siblingKey = `task:${sibling.taskId}`;
  const publish = (tasks: WorkspaceTaskSummary[]) => {
    vi.mocked(client.listWorkspaceTasks).mockResolvedValue(tasks);
    act(() => publishTasks(tasks));
  };
  const needsYou = page.getByTestId("topic-overview-section-needs-you");
  publish([urgent]);
  await expect.element(needsYou.getByTestId(`topic-overview-row-${topicKey}`)).toBeVisible();
  publish([urgent, sibling]);
  await expect.poll(activeOverviewOrder).toEqual(["msg:b", "msg:c", siblingKey]);
  publish([task, sibling]);
  await expect.poll(activeOverviewOrder).toEqual([topicKey, "msg:b", "msg:c", siblingKey]);
});

function conclusion(rootId: string, index = 1): StreamItem {
  return {
    kind: "assistant_message",
    id: `conclusion-${rootId}`,
    messageId: `conclusion-${rootId}`,
    rootMessageId: rootId,
    text: "The canary is complete.",
    timestamp: new Date(Date.parse(createdAt) + index * 1000),
  };
}

it("keeps the open detail and its unsent draft when the task ledger identifies the root", async () => {
  const client = setup({}, []);
  await paint();
  await page.getByTestId(`topic-overview-row-${rootKey}`).click();
  await page.getByTestId(`topic-inline-reply-trigger-${rootKey}`).click();
  const oldInput = page.getByTestId(`topic-inline-reply-input-${rootKey}`);
  await oldInput.fill("Keep this unfinished draft");
  const detail = page.getByTestId("topic-detail").element();
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([task]);
  act(() => publishTasks([task]));
  await expect.element(page.getByTestId(`topic-thread-card-${topicKey}`)).toBeVisible();
  await expect
    .element(page.getByTestId(`topic-inline-reply-input-${topicKey}`))
    .toHaveValue("Keep this unfinished draft");
  expect(page.getByTestId("topic-detail").element()).toBe(detail);
});

it("recovers a root draft after the task arrives while Topics is unmounted", async () => {
  const client = setup({}, []);
  await paint();
  await page.getByTestId(`topic-overview-row-${rootKey}`).click();
  await page.getByTestId(`topic-inline-reply-trigger-${rootKey}`).click();
  await page.getByTestId(`topic-inline-reply-input-${rootKey}`).fill("Resume this draft");
  await paint([], { unmount: true });
  const withLead = { ...task, leadAgentId: "new-lead" };
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([withLead]);
  act(() => publishTasks([withLead]));
  await paint();
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  await expect
    .element(page.getByTestId(`topic-inline-reply-input-${topicKey}`))
    .toHaveValue("Resume this draft");
});

it("keeps a compact root draft scoped to Main after a lead is discovered", async () => {
  await page.viewport(390, 844);
  compactTestLayout = true;
  const client = setup({}, []);
  await paint();
  await page.getByTestId(`topic-overview-row-${rootKey}`).click();
  await page.getByTestId(`topic-inline-reply-compact-${rootKey}`).click();
  const active = () =>
    useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[mainKey] ?? null;
  const draft = () =>
    resolveReplyComposerDraftKey({ serverId, workspaceId, agentId: mainAgentId, target: active() });
  const originalDraft = draft();
  expect(active()?.topicKey).toBe(rootKey);
  const withLead = { ...task, leadAgentId: "new-lead" };
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([withLead]);
  act(() => publishTasks([withLead]));
  await expect.poll(active).toMatchObject({ topicKey, routeMode: "main", leadAgentId: "new-lead" });
  expect(draft()).toBe(originalDraft);
  act(() => {
    useTopicStreamViewStore.getState().setActiveReplyRouteMode(mainKey, "auto");
  });
  expect(draft()).not.toBe(originalDraft);
});

it("carries a root archive through a delayed task and clears it when a new permission arrives", async () => {
  const client = setup({ workspaceTopicControlV1: true }, []);
  const { publishPermission } = setupMutableTopicControl(client);
  const entries = [...messages, conclusion(task.rootMessageId)];
  await paint(entries);
  await page.getByTestId(`topic-overview-row-${rootKey}`).click();
  await page.getByTestId("topic-detail-archive").click();
  await page.getByTestId("topic-overview-archived-filter").click();
  act(() => {
    useTopicStreamViewStore.getState().setUnreadOnly(mainKey, true);
  });
  const completed = { ...task, status: "completed" } as const;
  vi.mocked(client.listWorkspaceTasks).mockResolvedValue([completed]);
  act(() => publishTasks([completed]));
  const archived = page.getByTestId("topic-overview-section-archived");
  await expect.element(archived.getByTestId(`topic-overview-row-${topicKey}`)).toBeVisible();
  act(() => publishPermission("delayed-perm", "Run verification"));
  await expect
    .element(
      page
        .getByTestId("topic-overview-section-needs-you")
        .getByTestId(`topic-overview-row-${topicKey}`),
    )
    .toBeVisible();
  await expect
    .poll(() => useTopicStreamViewStore.getState().archivedTopicsByScope[archiveScope])
    .toBeUndefined();
  expect(useTopicStreamViewStore.getState().archivedOnlyByScope[archiveScope]).toBe(true);
  expect(useTopicStreamViewStore.getState().unreadOnlyByAgentKey[mainKey]).toBe(true);
});

function listTopics(count: number, changedIndex?: number): StreamItem[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user_message",
    id: `row-${index}`,
    messageId: `row-${index}`,
    text: `Topic ${index}`,
    timestamp: new Date(Date.parse(createdAt) + (index === changedIndex ? 100_000 : index * 1000)),
  }));
}

function setListViewport(height: number) {
  Object.assign(container.style, {
    height: `${height}px`,
    display: "flex",
    flexDirection: "column",
  });
}

it("shows new activity from the middle without shifting ordinary rows until applied", async () => {
  setup({});
  setListViewport(500);
  await paint(listTopics(35), { tabId: "new-activity" });
  const scroll = page.getByTestId("topic-overview").element() as HTMLElement;
  scroll.scrollTop = 450;
  const row = page.getByTestId("topic-overview-row-msg:row-24");
  const before = row.element().getBoundingClientRect().top;
  expect(scroll.scrollTop).toBe(450);
  await paint(listTopics(35, 0), { tabId: "new-activity" });
  const changes = page.getByTestId("topic-overview-new-changes");
  await expect.element(changes).toBeVisible();
  expect(changes.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    scroll.getBoundingClientRect().top,
  );
  expect(row.element().getBoundingClientRect().top).toBe(before);
  expect(scroll.scrollTop).toBe(450);
  await changes.click();
  const active = page.getByTestId("topic-overview-section-active");
  expect(
    active
      .element()
      .querySelector("[data-testid^='topic-overview-row-']")
      ?.getAttribute("data-testid"),
  ).toBe("topic-overview-row-msg:row-0");
});

function applyHistoryState(older: "available" | "none") {
  useSessionStore.getState().applyAgentTimelineResponseState(serverId, mainAgentId, {
    items: [],
    head: [],
    range: null,
    older,
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
}

it.each(["restore", "user scroll", "clamp at end of history"] as const)(
  "handles two data batches for a deep archived filter (%s)",
  async (behavior) => {
    setup({});
    setListViewport(440);
    const tabId = `archived-batches-${behavior}`;
    const entries = (count: number) =>
      listTopics(count).flatMap((item, index) => [item, conclusion(item.id, index)]);
    const roots = listTopics(40).map(({ id }) => `msg:${id}`);
    act(() => {
      applyHistoryState("available");
      const store = useTopicStreamViewStore.getState();
      store.setTopicArchived(archiveScope, roots, true);
      store.setArchivedOnly(archiveScope, true);
    });
    await paint(entries(40), { tabId });
    let scroll = page.getByTestId("topic-overview").element() as HTMLElement;
    scroll.scrollTop = 950;
    await expect.poll(() => scroll.scrollTop).toBe(950);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    await paint([], { tabId, unmount: true });
    await paint(entries(11), { tabId });
    scroll = page.getByTestId("topic-overview").element() as HTMLElement;
    expect(scroll.scrollHeight - scroll.clientHeight).toBeGreaterThan(0);
    expect(scroll.scrollHeight - scroll.clientHeight).toBeLessThan(950);
    expect(scroll.scrollTop).toBe(0);
    if (behavior === "clamp at end of history") {
      act(() => applyHistoryState("none"));
      await expect.poll(() => scroll.scrollTop).toBeGreaterThan(0);
      expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
      return;
    }
    if (behavior === "user scroll") {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 80, bubbles: true }));
      scroll.scrollTop = 80;
    }
    await paint(entries(40), { tabId });
    await expect.poll(() => scroll.scrollTop).toBe(behavior === "restore" ? 950 : 80);
    act(() => applyHistoryState("none"));
    await expect.poll(() => scroll.scrollTop).toBe(behavior === "restore" ? 950 : 80);
  },
);

it("provides 44-pixel hit areas for loading history and locating a pending request", async () => {
  await page.viewport(390, 844);
  setListViewport(600);
  const client = setup({ workspaceTopicControlV1: true }, [task]);
  const { publishPermission } = setupMutableTopicControl(client);
  publishPermission("detail-perm", "Run check");
  act(() => applyHistoryState("available"));
  await paint();
  const older = page.getByTestId("topic-stream-load-older");
  await expect.element(older).toBeVisible();
  const olderRect = older.element().getBoundingClientRect();
  expect(olderRect.height).toBeGreaterThanOrEqual(44);
  expect(
    older
      .element()
      .contains(document.elementFromPoint(olderRect.x + olderRect.width / 2, olderRect.y + 42)),
  ).toBe(true);
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  const locate = page.getByTestId("topic-detail-locate-request");
  await expect.element(locate).toBeVisible();
  expect(locate.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await locate.click({
    position: { x: locate.element().getBoundingClientRect().width / 2, y: 42 },
  });
  await expect
    .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
    .toBeNull();
});

it("cleans up missing reply jumps, cancels on wheel/blur, and honors consecutive/same-report requestId order", async () => {
  await page.viewport(1280, 720);
  setListViewport(340);
  useSubagentReportsStore.getState().resetAll();
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  try {
    const client = setup({ workspaceTopicThreads: true, subagentReportKinds: true }, [task]);
    const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });
    const entriesKey = workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId);
    const fillerParagraph = `${"Long filler section for scroll distance. ".repeat(14)}\n\n`;
    const entryA: TopicThreadEntry = {
      entryId: "rep-entry-a",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 1,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-a",
      sourceServerId: serverId,
      authorTitle: "Worker A",
      sourceMessageId: "src-msg-a",
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:05:00.000Z",
      text: `Report A heading\n\n${fillerParagraph.repeat(5)}Report A tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:05:00.000Z",
    };
    const entryB: TopicThreadEntry = {
      entryId: "rep-entry-b",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 2,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-b",
      sourceServerId: serverId,
      authorTitle: "Worker B",
      sourceMessageId: "src-msg-b",
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:06:00.000Z",
      text: `Report B heading\n\n${fillerParagraph.repeat(5)}Report B tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:06:00.000Z",
    };
    queryClient.setQueryData(entriesKey, [entryA, entryB]);
    queryClient.setQueryData(workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId), []);
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "list-entries-p1",
      workspaceId,
      entries: [entryA, entryB],
      error: null,
    });
    act(() => applyHistoryState("none"));
    await paint();

    const reportIdA = buildCanonicalSubagentReportId({
      threadEntryId: entryA.entryId,
    })!;
    const reportIdB = buildCanonicalSubagentReportId({
      threadEntryId: entryB.entryId,
    })!;

    // 1. Missing exact reply row: must clean up BOTH pendingScroll and pendingHighlight without highlighting!
    await act(async () => {
      const missingReqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: "thread:missing-reply-id" },
        });
      registerPendingTopicReportHighlight(scopeKey, missingReqId, {
        reportId: "thread:missing-reply-id",
        threadEntryId: "missing-reply-id",
      });
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
    expect(container.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 2. User wheel interruption mid-scroll: cancels settle & cleans up pendingHighlight without highlighting.
    const scroller = page.getByTestId("topic-detail").element() as HTMLElement;
    const origScrollTo = scroller.scrollTo.bind(scroller);
    let blockScroll = true;
    vi.spyOn(scroller, "scrollTo").mockImplementation(
      (...args: Parameters<HTMLElement["scrollTo"]>) => {
        if (blockScroll) return;
        return origScrollTo(...args);
      },
    );
    scroller.scrollTop = 0;
    await act(async () => {
      const reqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: `thread:${entryB.entryId}` },
        });
      registerPendingTopicReportHighlight(scopeKey, reqId, {
        reportId: reportIdB,
        threadEntryId: entryB.entryId,
        sourceMessageId: entryB.sourceMessageId,
      });
    });
    // Pending scroll stays active while animation has not settled!
    expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey]).not.toBeNull();
    expect(container.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
    // User scrolls via wheel -> immediately cancels and cleans up!
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
    expect(container.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 3. Window blur cancellation mid-scroll: cleans up and never highlights on refocus!
    await act(async () => {
      const reqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: `thread:${entryB.entryId}` },
        });
      registerPendingTopicReportHighlight(scopeKey, reqId, {
        reportId: reportIdB,
        threadEntryId: entryB.entryId,
        sourceMessageId: entryB.sourceMessageId,
      });
    });
    await act(async () => {
      hasFocusSpy.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
    await act(async () => {
      hasFocusSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    expect(container.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 4. Consecutive requests (A -> B) + rapid re-jump to already-visible B: only final target settles & highlights!
    blockScroll = false;
    await act(async () => {
      const reqA = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: `thread:${entryA.entryId}` },
        });
      registerPendingTopicReportHighlight(scopeKey, reqA, {
        reportId: reportIdA,
        threadEntryId: entryA.entryId,
        sourceMessageId: entryA.sourceMessageId,
      });
      const reqB = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: `thread:${entryB.entryId}` },
        });
      registerPendingTopicReportHighlight(scopeKey, reqB, {
        reportId: reportIdB,
        threadEntryId: entryB.entryId,
        sourceMessageId: entryB.sourceMessageId,
      });
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    const replyB = page.getByTestId(`topic-reply-thread-${entryB.entryId}`);
    await expect.element(replyB).toBeInViewport();
    await expect
      .poll(() => replyB.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    const replyA = page.getByTestId(`topic-reply-thread-${entryA.entryId}`);
    expect(replyA.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    // Rapid same-report re-jump while B is already visible in viewport settles cleanly and stays highlighted.
    await act(async () => {
      const reqB2 = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: `thread:${entryB.entryId}` },
        });
      registerPendingTopicReportHighlight(scopeKey, reqB2, {
        reportId: reportIdB,
        threadEntryId: entryB.entryId,
        sourceMessageId: entryB.sourceMessageId,
      });
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    expect(replyB.element().closest('[data-subagent-report-highlighted="true"]')).not.toBeNull();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
    useSubagentReportsStore.getState().resetAll();
  }
});

it("uses real directory entry for same-sourceMessageId reports, bounds control-expected missing rows, and preserves plain topic jumps across blur", async () => {
  await page.viewport(1280, 720);
  setListViewport(340);
  useSubagentReportsStore.getState().resetAll();
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  try {
    const client = setup(
      { workspaceTopicThreads: true, workspaceTopicControlV1: true, subagentReportKinds: true },
      [task],
    );
    const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });
    const entriesKey = workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId);
    const fillerParagraph = `${"Long paragraph for real scroll separation. ".repeat(14)}\n\n`;
    const sharedSourceMessageId = "shared-dup-source-msg";
    const missingSourceMessageId = JSON.stringify([serverId, "sub-missing", "ghost-report"]);

    const entryDupA: TopicThreadEntry = {
      entryId: "dup-entry-a",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 1,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-a",
      sourceServerId: serverId,
      authorTitle: "Worker Alpha",
      sourceMessageId: sharedSourceMessageId,
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:05:00.000Z",
      text: `Alpha duplicate-id report\n\n${fillerParagraph.repeat(5)}Alpha tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:05:00.000Z",
    };
    const entryDupB: TopicThreadEntry = {
      entryId: "dup-entry-b",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 2,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-b",
      sourceServerId: serverId,
      authorTitle: "Worker Beta",
      sourceMessageId: sharedSourceMessageId,
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:06:00.000Z",
      text: `Beta duplicate-id report\n\n${fillerParagraph.repeat(5)}Beta tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:06:00.000Z",
    };

    const scope = { workspaceId, mainAgentId };
    const address = { ...scope, subscriptionId: "dup-control", snapshotEpoch: "dup-epoch" };
    vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
      subscriptionId: address.subscriptionId,
      ready: new Promise<never>(() => {}),
      subscribe(listener) {
        listener.snapshot({
          ...address,
          active: true,
          status: "ok",
          revision: 1,
          access: "read_only",
        });
        return () => {};
      },
      release: async () => {},
    });
    const control: TopicControlView = {
      scope: { ...scope, topicKey, taskId: task.taskId, rootMessageId: task.rootMessageId },
      revision: 1,
      delegations: [],
      reportCoverage: {
        revision: 1,
        required: 3,
        received: 3,
        reports: [
          {
            delegationId: "del-a",
            state: "received",
            recipient: { targetAgentId: "sub-a", targetServerId: serverId },
            sourceMessageId: sharedSourceMessageId,
          },
          {
            delegationId: "del-b",
            state: "received",
            recipient: { targetAgentId: "sub-b", targetServerId: serverId },
            sourceMessageId: sharedSourceMessageId,
          },
          {
            delegationId: "del-ghost",
            state: "received",
            recipient: { targetAgentId: "sub-missing", targetServerId: serverId },
            sourceMessageId: missingSourceMessageId,
          },
        ],
      },
      acceptance: { state: "not_requested" },
      inputs: [],
      permissions: [],
      milestones: [],
    };
    vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
      requestId: "list-dup-control",
      result: {
        status: "ok",
        snapshot: {
          ...scope,
          snapshotEpoch: address.snapshotEpoch,
          revision: 1,
          topics: [control],
          nextCursor: null,
        },
      },
    });

    queryClient.setQueryData(entriesKey, [entryDupA, entryDupB]);
    queryClient.setQueryData(workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId), []);
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "list-dup-entries",
      workspaceId,
      entries: [entryDupA, entryDupB],
      error: null,
    });

    const reportIdA = buildCanonicalSubagentReportId({
      threadEntryId: entryDupA.entryId,
    })!;
    const reportIdB = buildCanonicalSubagentReportId({
      threadEntryId: entryDupB.entryId,
    })!;

    // 1. Plain topic jump (no attention) requested while window is blurred MUST NOT be discarded by blur,
    //    and still opens the topic detail & clears once active.
    await act(async () => {
      hasFocusSpy.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      useTopicStreamViewStore.getState().requestScrollToTopic(mainKey, topicKey, true, {
        workspaceId,
        taskId: task.taskId,
        rootMessageId: task.rootMessageId,
      });
    });
    await paint();
    await expect.element(page.getByTestId("topic-detail")).toBeVisible();
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();

    // Restore focus so real directory rail interactions work normally.
    await act(async () => {
      hasFocusSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });

    // 2. Real directory clicks (via on-demand drawer, zero persistent rail) for TWO reports sharing
    //    the EXACT same sourceMessageId: clicking Report A highlights ONLY dup-entry-a; clicking Report B highlights ONLY dup-entry-b!
    expect(document.body.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    const jumpBtnASelector = `[data-testid="${CSS.escape(`subagent-report-jump-${reportIdA}`)}"]`;
    const jumpBtnBSelector = `[data-testid="${CSS.escape(`subagent-report-jump-${reportIdB}`)}"]`;
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(jumpBtnASelector)).not.toBeNull();
    await expect.poll(() => document.body.querySelector(jumpBtnBSelector)).not.toBeNull();

    await act(async () => {
      (document.body.querySelector(jumpBtnASelector) as HTMLElement).click();
    });
    const replyA = page.getByTestId(`topic-reply-thread-${entryDupA.entryId}`);
    const replyB = page.getByTestId(`topic-reply-thread-${entryDupB.entryId}`);
    await expect.element(replyA).toBeInViewport();
    await expect
      .poll(() => replyA.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    expect(replyB.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(jumpBtnBSelector)).not.toBeNull();
    await act(async () => {
      (document.body.querySelector(jumpBtnBSelector) as HTMLElement).click();
    });
    await expect.element(replyB).toBeInViewport();
    await expect
      .poll(() => replyB.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    expect(replyA.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 3. Control plane still lists ghost-report in reportCoverage.reports, while exact reply row NEVER arrives:
    //    MUST bounded-wait and cancel/clean up both pendingScroll and pendingHighlight without hanging!
    await act(async () => {
      const ghostReqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: missingSourceMessageId },
        });
      registerPendingTopicReportHighlight(scopeKey, ghostReqId, {
        reportId: buildCanonicalSubagentReportId({
          threadEntryId: "ghost-entry",
        })!,
        sourceServerId: serverId,
        sourceAgentId: "sub-missing",
        sourceMessageId: "ghost-report",
      });
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey], {
        timeout: 2000,
      })
      .toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
    useSubagentReportsStore.getState().resetAll();
  }
});

it("isolates same-full-source independent reports, consumes unique historical alias highlights, rejects ambiguous aliases, and terminates missing-row pagination cleanly", async () => {
  await page.viewport(1280, 760);
  setListViewport(380);
  const client = setup({
    workspaceTopicThreads: true,
    subagentReportKinds: true,
  });
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const scopeKey = buildSubagentReportScopeKey({
    serverId,
    workspaceId,
    mainAgentId,
  });
  try {
    useSubagentReportsStore.getState().resetAll();
    const entriesKey = workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId);
    const fillerParagraph = "Long report filler paragraph to separate same-full-source rows.\n\n";
    const sameSourceMessageId = "same-full-msg-1";
    const uniqueAliasMessageId = "unique-alias-msg-1";

    const entrySame1: TopicThreadEntry = {
      entryId: "same-full-entry-1",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 1,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-same",
      sourceServerId: serverId,
      authorTitle: "Worker Same",
      sourceMessageId: sameSourceMessageId,
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:05:00.000Z",
      text: `First same-full-source report\n\n${fillerParagraph.repeat(5)}First tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:05:00.000Z",
    };
    const entrySame2: TopicThreadEntry = {
      entryId: "same-full-entry-2",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 2,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-same",
      sourceServerId: serverId,
      authorTitle: "Worker Same",
      sourceMessageId: sameSourceMessageId,
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:06:00.000Z",
      text: `Second same-full-source report\n\n${fillerParagraph.repeat(5)}Second tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:06:00.000Z",
    };
    const entryAlias: TopicThreadEntry = {
      entryId: "unique-alias-entry",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 3,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      reportKind: "confirmation",
      authorAgentId: "sub-unique",
      sourceServerId: serverId,
      authorTitle: "Worker Unique",
      sourceMessageId: uniqueAliasMessageId,
      reportCreatedAt: createdAt,
      reportLastActiveAt: "2026-11-28T00:07:00.000Z",
      text: `Unique alias report\n\n${fillerParagraph.repeat(5)}Unique tail`,
      status: "completed",
      createdAt,
      updatedAt: "2026-11-28T00:07:00.000Z",
    };

    queryClient.setQueryData(entriesKey, [entrySame1, entrySame2, entryAlias]);
    queryClient.setQueryData(workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId), []);
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "list-same-full-entries",
      workspaceId,
      entries: [entrySame1, entrySame2, entryAlias],
      error: null,
    });

    await paint();
    await page.getByTestId(`topic-overview-row-${topicKey}`).click();
    await expect.element(page.getByTestId("topic-detail")).toBeVisible();

    expect(document.body.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    const sameBtn1Selector = `[data-testid="${CSS.escape("subagent-report-jump-thread:same-full-entry-1")}"]`;
    const sameBtn2Selector = `[data-testid="${CSS.escape("subagent-report-jump-thread:same-full-entry-2")}"]`;
    const sameAccent1Selector = `[data-testid="${CSS.escape("subagent-report-accent-thread:same-full-entry-1")}"]`;
    const sameAccent2Selector = `[data-testid="${CSS.escape("subagent-report-accent-thread:same-full-entry-2")}"]`;
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(sameBtn1Selector)).not.toBeNull();
    await expect.poll(() => document.body.querySelector(sameBtn2Selector)).not.toBeNull();

    // 1. Clicking Report 1 clears ONLY Report 1's warning and highlights ONLY same-full-entry-1.
    await act(async () => {
      (document.body.querySelector(sameBtn1Selector) as HTMLElement).click();
    });
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[scopeKey]?.[
        "thread:same-full-entry-1"
      ],
    ).toBe(true);
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[scopeKey]?.[
        "thread:same-full-entry-2"
      ],
    ).toBeUndefined();
    const replySame1 = page.getByTestId(`topic-reply-thread-${entrySame1.entryId}`);
    const replySame2 = page.getByTestId(`topic-reply-thread-${entrySame2.entryId}`);
    await expect.element(replySame1).toBeInViewport();
    await expect
      .poll(() => replySame1.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    expect(replySame2.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 2. Reopening drawer shows Report 1 acknowledged & Report 2 warned; clicking Report 2 clears its warning and highlights ONLY same-full-entry-2.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(sameBtn2Selector)).not.toBeNull();
    expect(
      document.body.querySelector(sameAccent1Selector)?.getAttribute("data-warning"),
    ).toBeNull();
    expect(document.body.querySelector(sameAccent2Selector)?.getAttribute("data-warning")).toBe(
      "true",
    );
    await act(async () => {
      (document.body.querySelector(sameBtn2Selector) as HTMLElement).click();
    });
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[scopeKey]?.[
        "thread:same-full-entry-2"
      ],
    ).toBe(true);
    await expect.element(replySame2).toBeInViewport();
    await expect
      .poll(() => replySame2.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    expect(replySame1.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 3. Unique historical alias lands, highlights ONLY unique-alias-entry, and consumes/clears pendingHighlight.
    const uniqueAliasTuple = JSON.stringify([serverId, "sub-unique", uniqueAliasMessageId]);
    await act(async () => {
      const aliasReqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: uniqueAliasTuple },
        });
      registerPendingTopicReportHighlight(scopeKey, aliasReqId, {
        reportId: `report:${uniqueAliasTuple}`,
        sourceServerId: serverId,
        sourceAgentId: "sub-unique",
        sourceMessageId: uniqueAliasMessageId,
      });
    });
    const replyAlias = page.getByTestId(`topic-reply-thread-${entryAlias.entryId}`);
    await expect.element(replyAlias).toBeInViewport();
    await expect
      .poll(() => replyAlias.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    expect(replySame1.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(replySame2.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();

    // 4. Ambiguous historical alias for colliding same-full-source pair terminates cleanly without highlighting either.
    const ambiguousAliasTuple = JSON.stringify([serverId, "sub-same", sameSourceMessageId]);
    await act(async () => {
      const ambReqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: ambiguousAliasTuple },
        });
      registerPendingTopicReportHighlight(scopeKey, ambReqId, {
        reportId: `report:${ambiguousAliasTuple}`,
        sourceServerId: serverId,
        sourceAgentId: "sub-same",
        sourceMessageId: sameSourceMessageId,
      });
    });
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();
    expect(replySame1.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(replySame2.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 5. Missing reply row with hasOlder=true exhausts 4 bounded history fetches, terminates immediately,
    //    and a subsequent valid jump to Report 1 still lands and highlights cleanly!
    useSessionStore.setState((prev) => ({
      sessions: {
        ...prev.sessions,
        [serverId]: {
          ...prev.sessions[serverId]!,
          agentAuthoritativeHistoryApplied: new Map([[mainAgentId, true]]),
          agentTimelineCursor: new Map([[mainAgentId, { epoch: "ep-1", startSeq: 1, endSeq: 10 }]]),
          agentTimelineHasOlder: new Map([[mainAgentId, true]]),
        },
      },
    }));
    const fetchTimeline = vi
      .spyOn(getHostRuntimeStore(), "fetchAgentTimeline")
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return {} as never;
      });
    await act(async () => {
      const missingReqId = useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(mainKey, topicKey, true, {
          workspaceId,
          taskId: task.taskId,
          rootMessageId: task.rootMessageId,
          attention: { kind: "reply", itemId: "thread:never-exists" },
        });
      registerPendingTopicReportHighlight(scopeKey, missingReqId, {
        reportId: "thread:never-exists",
        threadEntryId: "never-exists",
      });
    });
    await expect.poll(() => fetchTimeline.mock.calls.length).toBe(4);
    await expect
      .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey])
      .toBeNull();
    expect(useSubagentReportsStore.getState().pendingHighlightByScope[scopeKey]).toBeNull();

    // Subsequent valid jump works cleanly after exhaustion.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(sameBtn1Selector)).not.toBeNull();
    await act(async () => {
      (document.body.querySelector(sameBtn1Selector) as HTMLElement).click();
    });
    await expect.element(replySame1).toBeInViewport();
    await expect
      .poll(() => replySame1.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
    useSubagentReportsStore.getState().resetAll();
  }
});

it("resolves real directory click across stream-to-thread alias onto validated actual row ID and rejects ambiguous aliases without highlighting", async () => {
  await page.viewport(1280, 760);
  setListViewport(380);
  const client = setup({
    workspaceTopicThreads: true,
    subagentReportKinds: true,
  });
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    useSubagentReportsStore.getState().resetAll();
    const entriesKey = workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId);
    const fillerParagraph = "Cross-representation filler paragraph to separate report rows.\n\n";
    const uniqueCrossMsgId = "cross-rep-unique-msg";
    const ambigCrossMsgId = "cross-rep-ambig-msg";

    // Real production cross-representation setup:
    // Directory projects reports from `streamItems` (so report has `streamItemId`, NO `threadEntryId`),
    // while Topic renders untyped/legacy `thread_entry` mirrors sharing `(serverId, agentId, sourceMessageId)`!
    const streamItemsWithCrossReports: StreamItem[] = [
      ...messages,
      {
        kind: "tool_call",
        id: "stream-cross-unique",
        timestamp: new Date("2026-11-28T00:05:00.000Z"),
        payload: {
          source: "agent",
          data: {
            provider: "claude",
            name: "paseo_report_to_parent",
            callId: `paseo-agent-message:${uniqueCrossMsgId}`,
            status: "completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-cross-unique", title: "Cross Unique Worker", serverId },
              text: "Cross-rep unique confirmation",
              reportStatus: "completed",
              reportKind: "confirmation",
              reportCreatedAt: "2026-11-28T00:05:00.000Z",
              reportLastActiveAt: "2026-11-28T00:05:00.000Z",
            },
          },
        },
      },
      {
        kind: "tool_call",
        id: "stream-cross-ambig",
        timestamp: new Date("2026-11-28T00:06:00.000Z"),
        payload: {
          source: "agent",
          data: {
            provider: "claude",
            name: "paseo_report_to_parent",
            callId: `paseo-agent-message:${ambigCrossMsgId}`,
            status: "completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-cross-ambig", title: "Cross Ambig Worker", serverId },
              text: "Cross-rep ambiguous confirmation",
              reportStatus: "completed",
              reportKind: "confirmation",
              reportCreatedAt: "2026-11-28T00:06:00.000Z",
              reportLastActiveAt: "2026-11-28T00:06:00.000Z",
            },
          },
        },
      },
    ];

    // Topic thread entries have NO `reportKind` so `projectSubagentReports` keeps the stream report's
    // `streamItemId` without pre-attaching `threadEntryId`, forcing the real directory click to resolve
    // via Priority 2 alias onto `thread:entry-cross-unique` (and fail closed on the ambiguous pair).
    const entryCrossUnique: TopicThreadEntry = {
      entryId: "entry-cross-unique",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 1,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      authorAgentId: "sub-cross-unique",
      sourceServerId: serverId,
      authorTitle: "Cross Unique Worker",
      sourceMessageId: uniqueCrossMsgId,
      text: `Unique thread mirror body\n\n${fillerParagraph.repeat(5)}Unique tail`,
      status: "completed",
      createdAt: "2026-11-28T00:05:00.000Z",
      updatedAt: "2026-11-28T00:05:00.000Z",
    };
    const entryCrossAmbig1: TopicThreadEntry = {
      entryId: "entry-cross-ambig-1",
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      seq: 2,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: mainAgentId,
      authorAgentId: "sub-cross-ambig",
      sourceServerId: serverId,
      authorTitle: "Cross Ambig Worker",
      sourceMessageId: ambigCrossMsgId,
      text: `Ambiguous mirror 1\n\n${fillerParagraph.repeat(5)}Ambig 1 tail`,
      status: "completed",
      createdAt: "2026-11-28T00:06:00.000Z",
      updatedAt: "2026-11-28T00:06:00.000Z",
    };
    const entryCrossAmbig2: TopicThreadEntry = {
      ...entryCrossAmbig1,
      entryId: "entry-cross-ambig-2",
      seq: 3,
      text: `Ambiguous mirror 2\n\n${fillerParagraph.repeat(5)}Ambig 2 tail`,
      createdAt: "2026-11-28T00:07:00.000Z",
      updatedAt: "2026-11-28T00:07:00.000Z",
    };

    queryClient.setQueryData(entriesKey, [entryCrossUnique, entryCrossAmbig1, entryCrossAmbig2]);
    queryClient.setQueryData(workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId), []);
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "list-cross-entries",
      workspaceId,
      entries: [entryCrossUnique, entryCrossAmbig1, entryCrossAmbig2],
      error: null,
    });

    await paint(streamItemsWithCrossReports);
    await page.getByTestId(`topic-overview-row-${topicKey}`).click();
    await expect.element(page.getByTestId("topic-detail")).toBeVisible();

    const uniqueReportId = buildCanonicalSubagentReportId({
      streamItemId: "stream-cross-unique",
    })!;
    const ambigReportId = buildCanonicalSubagentReportId({
      streamItemId: "stream-cross-ambig",
    })!;
    const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });
    expect(document.body.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    const uniqueJumpBtn = `[data-testid="${CSS.escape(`subagent-report-jump-${uniqueReportId}`)}"]`;
    const ambigJumpBtn = `[data-testid="${CSS.escape(`subagent-report-jump-${ambigReportId}`)}"]`;
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(uniqueJumpBtn)).not.toBeNull();
    await expect.poll(() => document.body.querySelector(ambigJumpBtn)).not.toBeNull();

    // 1. Real directory click on stream-only report uniquely resolves alias to `thread:entry-cross-unique`,
    //    registers validated actual row ID (NOT stale streamItemId), lands, and highlights ONLY that row!
    await act(async () => {
      (document.body.querySelector(uniqueJumpBtn) as HTMLElement).click();
    });
    const replyUnique = page.getByTestId(`topic-reply-thread-${entryCrossUnique.entryId}`);
    const replyAmbig1 = page.getByTestId(`topic-reply-thread-${entryCrossAmbig1.entryId}`);
    const replyAmbig2 = page.getByTestId(`topic-reply-thread-${entryCrossAmbig2.entryId}`);
    await expect.element(replyUnique).toBeInViewport();
    await expect
      .poll(() => replyUnique.element().closest('[data-subagent-report-highlighted="true"]'))
      .not.toBeNull();
    expect(replyAmbig1.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(replyAmbig2.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();

    // 2. Real directory click on report whose full-source alias collides across 2 thread entries
    //    rejects ambiguity and highlights NEITHER row!
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    await expect.poll(() => document.body.querySelector(ambigJumpBtn)).not.toBeNull();
    await act(async () => {
      (document.body.querySelector(ambigJumpBtn) as HTMLElement).click();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(replyAmbig1.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(replyAmbig2.element().closest('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey]).toBeNull();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
    useSubagentReportsStore.getState().resetAll();
  }
});

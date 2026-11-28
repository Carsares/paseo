import type { MainControlAutopilotState } from "@getpaseo/client";
import {
  DaemonClient,
  MainControlAutopilotRequestError,
} from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { TopicControlView } from "@getpaseo/protocol/topic-control";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { applyWorkspaceTasksUpdateToCache } from "@/composer/workspace-task-ledger/query";
import { durableItemsQueryKey } from "@/durable-items/queries";
import { i18n } from "@/i18n/i18next";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import type { StreamItem } from "@/types/stream";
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
  useSessionStore.setState({ sessions: previousSessions });
  vi.restoreAllMocks();
  container.remove();
});

function setup(
  features: {
    workspaceDurableItemsV1?: true;
    mainControlAutopilot?: true;
    workspaceTopicControlV1?: true;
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

async function paint(
  streamItems: readonly StreamItem[] = messages,
  options: { unmount?: boolean; tabId?: string; onErrorToast?: (message: string) => void } = {},
) {
  const paneValue = topicTestPane(options.tabId);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <PaneProvider value={paneValue}>
            {options.unmount ? null : (
              <TopicStreamList
                serverId={serverId}
                workspaceId={workspaceId}
                mainAgentId={mainAgentId}
                workspaceHasTopic
                streamItems={streamItems}
                streamHead={[]}
                pendingPermissions={[]}
                isTurnActive={false}
                isPaneFocused
                onErrorToast={options.onErrorToast}
              />
            )}
          </PaneProvider>
        </PortalProvider>
      </QueryClientProvider>,
    );
  });
}

it("sends an edited decision note to the legacy durable-item API", async () => {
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
  const list = vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list",
    nextCursor: null,
    items: [item],
    error: null,
  });
  const decide = vi
    .spyOn(client, "decideWorkspaceDurableItem")
    .mockImplementation(async ({ note }) => {
      const decided = {
        ...item,
        revision: 2,
        status: "decided" as const,
        decision: "approve" as const,
        decidedAt: createdAt,
        note,
      };
      list.mockResolvedValue({
        requestId: "list",
        nextCursor: null,
        items: [decided],
        error: null,
      });
      return {
        requestId: "decide",
        workspaceId,
        durableItemRequestId: item.requestId,
        item: decided,
        error: null,
      };
    });
  const topicDecide = vi.spyOn(client, "decideWorkspaceTopic");
  await paint();
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  const slot = page.getByTestId(`topic-decision-slot-${topicKey}`);
  await expect.element(slot.getByText(item.title)).toBeVisible();
  await slot
    .getByTestId(`topic-decision-note-input-${topicKey}`)
    .fill("  Canary metrics are stable  ");
  await slot.getByTestId(`topic-decision-action-approve-${topicKey}`).click();
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    durableItemRequestId: item.requestId,
    expectedRevision: 1,
    decision: "approve",
    note: "Canary metrics are stable",
  });
  expect(topicDecide).not.toHaveBeenCalled();
  await expect.element(slot).not.toBeInTheDocument();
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
    permissions: [permission("first-approval"), permission("target-approval")],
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
  await expect.element(card.getByText(decision.title)).toBeVisible();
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

it("keeps urgent topics above the archived filter and removes their saved archive flag", async () => {
  const client = setup({});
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
    updateTask({
      ...task,
      status: "awaiting_decision",
      blockingQuestion: "Approve the new scope?",
      blockingQuestionGeneration: "f0f04760-855f-4160-a1bb-f01373731be8",
    });
  });
  const pending = page.getByTestId("topic-overview-section-needs-you");
  await expect.element(pending.getByText("Approve the new scope?")).toBeVisible();
  await expect
    .poll(() => useTopicStreamViewStore.getState().archivedTopicsByScope[scope])
    .toBeUndefined();
  await expect.element(archived).not.toBeInTheDocument();
  await pending.getByTestId(`topic-overview-row-${topicKey}`).click();
  await expect
    .element(page.getByTestId(`topic-decision-question-${topicKey}`))
    .toHaveTextContent("Approve the new scope?");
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

it("carries a root archive through a delayed task and clears it when a new blocker arrives", async () => {
  const client = setup({}, []);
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
  act(() =>
    publishTasks([
      {
        ...task,
        status: "awaiting_decision",
        blockingQuestion: "Approve the updated plan?",
        blockingQuestionGeneration: "f0f04760-855f-4160-a1bb-f01373731be8",
      },
    ]),
  );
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

it.each(["arrives", "withdrawn"] as const)(
  "handles an exact durable request that %s before layout",
  async (outcome) => {
    const client = setup({ workspaceDurableItemsV1: true });
    const pending: WorkspaceDurableItem = {
      workspaceId,
      requestId: "late-exact-request",
      taskId: task.taskId,
      sourceAgentId: mainAgentId,
      sourceTurnId: "review-turn",
      kind: "decision",
      title: "Late exact request",
      evidence: [],
      createdAt,
      revision: 1,
      status: "pending",
    };
    const late =
      Promise.withResolvers<Awaited<ReturnType<DaemonClient["listWorkspaceDurableItems"]>>>();
    const other: WorkspaceDurableItem = {
      ...pending,
      requestId: "different-request",
      title: "Unrelated request",
    };
    vi.spyOn(client, "listWorkspaceDurableItems").mockReturnValue(late.promise);
    const onErrorToast = vi.fn();
    const second = {
      ...messages[0]!,
      id: "other-root",
      messageId: "other-root",
      text: "Other topic",
    } as StreamItem;
    const entries = [...messages, second];
    await paint(entries, { onErrorToast });
    await page.getByTestId("topic-overview-row-msg:other-root").click();
    const request = () => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey];
    await act(async () => {
      useTopicStreamViewStore.getState().requestScrollToTopic(mainKey, topicKey, true, {
        workspaceId,
        taskId: task.taskId,
        rootMessageId: task.rootMessageId,
        attention: { kind: "durable_item", requestId: pending.requestId },
      });
    });
    await expect.element(page.getByTestId("topic-thread-card-msg:other-root")).toBeVisible();
    expect(request()?.attention).toEqual({ kind: "durable_item", requestId: pending.requestId });
    await act(async () =>
      late.resolve({
        requestId: "list",
        nextCursor: null,
        items: outcome === "arrives" ? [pending] : [other],
        error: null,
      }),
    );
    await expect.poll(request).toBeNull();
    if (outcome === "arrives") {
      await expect
        .element(page.getByTestId(`topic-decision-slot-${topicKey}`).getByText(pending.title))
        .toBeVisible();
      expect(onErrorToast).not.toHaveBeenCalled();
    } else {
      await expect.element(page.getByTestId("topic-thread-card-msg:other-root")).toBeVisible();
      expect(onErrorToast).toHaveBeenCalledExactlyOnceWith("This request is no longer available.");
      await paint(entries, { unmount: true, onErrorToast });
      await paint(entries, { onErrorToast });
      await expect.element(page.getByTestId(`topic-overview-row-${topicKey}`)).toBeVisible();
      await expect.element(page.getByTestId("topic-detail")).not.toBeInTheDocument();
    }
  },
);

it("waits for authority while a cached request is being withdrawn", async () => {
  const client = setup({ workspaceDurableItemsV1: true });
  const item: WorkspaceDurableItem = {
    workspaceId,
    requestId: "cached-request",
    taskId: task.taskId,
    sourceAgentId: mainAgentId,
    sourceTurnId: "review-turn",
    kind: "decision",
    title: "Cached request",
    evidence: [],
    createdAt,
    revision: 1,
    status: "pending",
  };
  const response = { requestId: "list", nextCursor: null, items: [item], error: null };
  const list = vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue(response);
  const onErrorToast = vi.fn();
  await paint(messages, { onErrorToast });
  await page.getByTestId(`topic-overview-row-${topicKey}`).click();
  await expect
    .element(page.getByTestId(`topic-decision-slot-${topicKey}`).getByText(item.title))
    .toBeVisible();
  const refreshed = Promise.withResolvers<typeof response>();
  list.mockReturnValue(refreshed.promise);
  void queryClient.refetchQueries({ queryKey: durableItemsQueryKey(serverId, workspaceId) });
  await expect
    .poll(() => queryClient.isFetching({ queryKey: durableItemsQueryKey(serverId, workspaceId) }))
    .toBe(1);
  const request = () => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[mainKey];
  await act(async () => {
    useTopicStreamViewStore.getState().requestScrollToTopic(mainKey, topicKey, true, {
      workspaceId,
      taskId: task.taskId,
      rootMessageId: task.rootMessageId,
      attention: { kind: "durable_item", requestId: item.requestId },
    });
  });
  await new Promise(requestAnimationFrame);
  expect(request()?.attention).toEqual({ kind: "durable_item", requestId: item.requestId });
  await act(async () => {
    refreshed.resolve({ ...response, items: [] });
  });
  await expect.poll(request).toBeNull();
  expect(onErrorToast).toHaveBeenCalledExactlyOnceWith("This request is no longer available.");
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
  setup({}, [
    {
      ...task,
      status: "awaiting_decision",
      blockingQuestion: "Approve within the detail?",
      blockingQuestionGeneration: "f0f04760-855f-4160-a1bb-f01373731be8",
    },
  ]);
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

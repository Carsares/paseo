import type { MainControlAutopilotState } from "@getpaseo/client";
import {
  DaemonClient,
  MainControlAutopilotRequestError,
} from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { applyWorkspaceTasksUpdateToCache } from "@/composer/workspace-task-ledger/query";
import { i18n } from "@/i18n/i18next";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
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

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await page.viewport(1000, 760);
  previousSessions = useSessionStore.getState().sessions;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  useSessionStore.setState({ sessions: previousSessions });
  vi.restoreAllMocks();
  container.remove();
});

function setup(features: { workspaceDurableItemsV1?: true; mainControlAutopilot?: true }) {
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
  vi.spyOn(client, "listWorkspaceTasks").mockResolvedValue([task]);
  applyWorkspaceTasksUpdateToCache(queryClient, serverId, { workspaceId, tasks: [task] });
  return client;
}

function paint() {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <PaneProvider value={pane}>
            <TopicStreamList
              serverId={serverId}
              workspaceId={workspaceId}
              mainAgentId={mainAgentId}
              workspaceHasTopic
              streamItems={messages}
              streamHead={[]}
              pendingPermissions={[]}
              isTurnActive={false}
              isPaneFocused
            />
          </PaneProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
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
  paint();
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
  paint();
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

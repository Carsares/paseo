import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalProvider } from "@gorhom/portal";
import {
  PARENT_AGENT_ID_LABEL,
  PARENT_SERVER_ID_LABEL,
  SIDE_CHAT_LABEL,
  SIDE_OF_AGENT_ID_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type {
  PendingSubagentInbox,
  ServerInfoStatusPayload,
  TopicThreadEntry,
} from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, within } from "@testing-library/dom";
import { act, type ReactNode, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  CHAT_OUTLINE_GUTTER_INSET,
  CHAT_OUTLINE_MIN_PANEL_WIDTH,
} from "@/agent-stream/chat-outline/geometry";
import { TOPIC_VIEWPORT_AUTO_READ_MS } from "@/agent-stream/topic-card/use-topic-viewport-read";
import { CHAT_COLUMN_RAIL_DATASET, ChatColumnRailSurface } from "@/chat-rail";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane/host";
import {
  buildDecisionRecoveryScope,
  useDecisionRecoveryStore,
  useDraftStore,
} from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import {
  resolveReplyComposerDraftKey,
  scopeCompactReplyDraftKey,
} from "@/agent-stream/topic-card/submit-topic-reply";
import {
  buildTopicAgentKey,
  buildTopicControlSelectionKey,
  buildTopicReplyDraftKey,
  useTopicStreamViewStore,
} from "@/stores/topic-stream-view-store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import {
  createTopicMessageJumpStore,
  TopicMessageJumpProvider,
} from "@/agent-stream/topic-message-jump-store";
import { TodoEditorSheet } from "@/todos/todo-editor-sheet";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import type { StreamItem } from "@/types/stream";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { AgentConversationPanel } from "./agent-panel";
import { PendingSubagentInboxBar } from "./agent-panel-inbox";

vi.mock("@/stores/navigation-active-workspace-store", { spy: true });

// The shared Vitest alias omits the sheet entirely. Keep the real menu and portal,
// and model only Gorhom's imperative presentation lifecycle in Chromium.
vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle, useState }] =
    await Promise.all([
      importOriginal<typeof import("@gorhom/bottom-sheet")>(),
      import("@gorhom/portal"),
      import("react"),
    ]);
  return {
    ...actual,
    BottomSheetModal: forwardRef(
      ({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }, ref) => {
        const [presented, setPresented] = useState(false);
        useImperativeHandle(
          ref,
          () => ({
            present: () => setPresented(true),
            dismiss: () => {
              setPresented(false);
              onDismiss?.();
            },
          }),
          [onDismiss],
        );
        return presented ? createElement(Portal, null, children) : null;
      },
    ),
  };
});

vi.mock("@/styles/theme", async (importOriginal) => {
  const theme = await importOriginal<typeof import("@/styles/theme")>();
  return {
    ...theme,
    lightTheme: {
      ...theme.lightTheme,
      // The browser test double resolves theme styles once. A variable lets the test switch widths.
      contentMaxWidth: `var(--test-content-max-width, ${theme.DEFAULT_CONTENT_MAX_WIDTH}px)`,
    },
  };
});

let compactTestLayout: boolean | undefined;
vi.mock("@/constants/layout", async (importOriginal) => {
  const layout = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...layout,
    useIsCompactFormFactor: () => {
      const actual = layout.useIsCompactFormFactor();
      return compactTestLayout ?? actual;
    },
  };
});

const serverId = "inbox-host";
const agentId = "inbox-agent";
const inbox: PendingSubagentInbox = {
  count: 2,
  items: [
    { agentId: "reviewer", title: "Reviewer", event: "finished" },
    { agentId: "subagent-123456", event: "finished" },
  ],
};
const noop = () => {};
const pane: PaneContextValue = {
  serverId,
  workspaceId: "workspace",
  tabId: "agent-tab",
  host: "main",
  target: { kind: "agent", agentId },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};
const sheetPane: PaneContextValue = { ...pane, host: "sheet" };
const insets = { top: 0, right: 0, bottom: 0, left: 0 };
const paneFocus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
const sheetHost: SheetPaneHost = {
  serverId,
  workspaceId: pane.workspaceId,
  workspaceKey: `${serverId}:${pane.workspaceId}`,
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("The chat click does not open a sheet");
  },
};
const store = useSessionStore.getState();
let container: HTMLDivElement;
let root: Root;
let view: ReturnType<typeof within>;

beforeEach(async () => {
  compactTestLayout = undefined;
  await page.viewport(1000, 760);
  await i18n.changeLanguage("en");
  container = document.body.appendChild(document.createElement("div"));
  container.style.width = "1000px";
  root = createRoot(container);
  view = within(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  store.clearSession(serverId);
  useTopicStreamViewStore
    .getState()
    .setActiveReplyTopic(buildTopicAgentKey(serverId, agentId), null);
  useTopicStreamViewStore.getState().setExplicitControlRecipient(
    buildTopicControlSelectionKey({
      serverId,
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      topicKey: "msg:a",
    }),
  );
  useTopicStreamViewStore.getState().closeTodoEditor();
  container.remove();
});

function initializeSession(flushAgentInbox: DaemonClient["flushAgentInbox"] = vi.fn()) {
  store.initializeSession(serverId, { flushAgentInbox } as unknown as DaemonClient);
}

function enableInbox({ outline = false } = {}) {
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: { subagentInbox: true, agentTimelinePromptIndex: outline },
  });
}

function renderInbox(hidden = false) {
  act(() =>
    root.render(<PendingSubagentInboxBar serverId={serverId} agentId={agentId} hidden={hidden} />),
  );
}

function publishAgent(
  isMain: boolean,
  pendingSubagentInbox?: PendingSubagentInbox,
  requiresAttention = false,
  workspaceId?: string,
  status: "idle" | "running" = "idle",
) {
  const agent = normalizeAgentSnapshot(
    {
      id: agentId,
      provider: "codex",
      cwd: "/repo",
      workspaceId,
      model: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:01:00.000Z",
      lastUserMessageAt: null,
      status,
      requiresAttention,
      attentionReason: requiresAttention ? "finished" : null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: isMain ? { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE } : {},
      pendingSubagentInbox,
    },
    serverId,
  );
  store.setAgents(serverId, new Map([[agentId, agent]]));
}

function ConversationShell({ children }: { children: ReactNode }) {
  return (
    <SafeAreaInsetsContext.Provider value={insets}>
      <ToastProvider>
        <CommandCenterProvider>
          <KeyboardActionDispatcherProvider>
            <PortalProvider>
              <BottomSheetModalProvider>
                <MobilePanelsProvider>{children}</MobilePanelsProvider>
              </BottomSheetModalProvider>
            </PortalProvider>
          </KeyboardActionDispatcherProvider>
        </CommandCenterProvider>
      </ToastProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

function ConversationPane({
  children,
  paneHost = pane.host,
  paneValue = paneHost === "sheet" ? sheetPane : pane,
}: {
  children: ReactNode;
  paneHost?: PaneContextValue["host"];
  paneValue?: PaneContextValue;
}) {
  return (
    <PaneProvider value={paneValue}>
      <PaneFocusProvider value={paneFocus}>
        <DiffDocumentWorkspaceCacheProvider>
          <SheetPaneHostProvider value={sheetHost}>
            <KeyboardProvider>
              <KeyboardShiftProvider>{children}</KeyboardShiftProvider>
            </KeyboardProvider>
          </SheetPaneHostProvider>
        </DiffDocumentWorkspaceCacheProvider>
      </PaneFocusProvider>
    </PaneProvider>
  );
}

const topicWorkspaceKey = buildWorkspaceTabPersistenceKey({
  serverId,
  workspaceId: pane.workspaceId,
});

function specialistPaneValue(
  address: { serverId: string; workspaceId: string },
  host: PaneContextValue["host"],
  tabId: string,
  target: PaneContextValue["target"],
): PaneContextValue {
  return { ...pane, ...address, host, tabId, target };
}

function OpenedSpecialistPane({ children }: { children: ReactNode }) {
  const tab = useWorkspaceLayoutStore((state) => {
    const layout = state.layoutByWorkspace[topicWorkspaceKey!];
    return (
      layout &&
      collectAllTabs(layout.root).find(
        ({ target }) => target.kind === "agent" && target.agentId !== agentId,
      )
    );
  });
  const paneValue = useMemo(
    () => (tab ? { ...pane, tabId: tab.tabId, target: tab.target } : null),
    [tab],
  );
  if (!paneValue) return children;
  return (
    <ConversationPane paneValue={paneValue}>
      <AgentConversationPanel />
    </ConversationPane>
  );
}

function TopicConversationNavigation({
  showSpecialist,
  children,
}: {
  showSpecialist?: boolean;
  children: ReactNode;
}) {
  return showSpecialist ? <OpenedSpecialistPane>{children}</OpenedSpecialistPane> : children;
}

function seedRewindWorkspace(
  conversation?: "subagent" | "main",
  workspaceKind?: WorkspaceDescriptor["workspaceKind"],
) {
  if (conversation === "subagent") {
    store.setAgents(serverId, (agents) => {
      const agent = agents.get(agentId)!;
      const parentId = "rewind-parent";
      return new Map<string, Agent>([
        [
          parentId,
          { ...agent, id: parentId, labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE } },
        ],
        [agentId, { ...agent, labels: { [PARENT_AGENT_ID_LABEL]: parentId } }],
      ]);
    });
  }
  if (workspaceKind) {
    store.mergeWorkspaces(serverId, [
      {
        id: pane.workspaceId,
        projectId: "project",
        projectDisplayName: "Repo",
        projectRootPath: "/repo",
        workspaceDirectory: "/repo",
        projectKind: workspaceKind === "directory" ? "directory" : "git",
        workspaceKind: workspaceKind,
        name: "Workspace",
        createdAt: null,
        lastUserMessageAt: null,
        status: "done",
        statusEnteredAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      },
    ]);
  }
}

async function mountTopicConversation(
  client: DaemonClient,
  hasTopics: boolean,
  width: number,
  queueWhenRunning = false,
  additionalTopicItems: StreamItem[] = [],
  options?: {
    paneHost?: PaneContextValue["host"];
    sideChatSourceId?: string;
    rewindRecovery?: "subagent" | "main";
    workspaceKind?: WorkspaceDescriptor["workspaceKind"];
    chatOutline?: boolean;
    features?: ServerInfoStatusPayload["features"];
    sameTopicPrompt?: string;
    renderOpenedSpecialist?: boolean;
    jumpStore?: ReturnType<typeof createTopicMessageJumpStore>;
    renderTodoEditor?: boolean;
  },
) {
  compactTestLayout = width < 600;
  await page.viewport(width, 760);
  container.style.width = `${width}px`;
  container.style.height = "640px";
  const snapshot: HostRuntimeSnapshot = {
    serverId,
    client,
    connectionStatus: "online",
    activeConnectionId: null,
    activeConnection: null,
    lastError: null,
    lastOnlineAt: null,
    agentDirectoryStatus: "ready",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: true,
    probeByConnectionId: new Map(),
    clientGeneration: 0,
    connectionEpoch: 0,
  };
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? snapshot : getSnapshot(id),
  );
  store.initializeSession(serverId, client);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: {
      workspaceTopicReadState: true,
      workspaceTopicThreads: true,
      rewindPendingFiles: Boolean(options?.rewindRecovery),
      agentTimelinePromptIndex: Boolean(options?.chatOutline),
      ...options?.features,
    },
  });
  publishAgent(
    options?.rewindRecovery !== "subagent",
    undefined,
    false,
    pane.workspaceId,
    queueWhenRunning ? "running" : "idle",
  );
  seedRewindWorkspace(options?.rewindRecovery, options?.workspaceKind);
  if (options?.sideChatSourceId) {
    const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
    store.setAgents(
      serverId,
      new Map([
        [options.sideChatSourceId, { ...main, id: options.sideChatSourceId }],
        [
          agentId,
          {
            ...main,
            labels: {
              [SIDE_CHAT_LABEL]: "true",
              [SIDE_OF_AGENT_ID_LABEL]: options.sideChatSourceId,
            },
          },
        ],
      ]),
    );
  }
  useTopicStreamViewStore
    .getState()
    .setViewMode(
      buildTopicAgentKey(serverId, agentId),
      options?.sideChatSourceId ? "timeline" : "topics",
    );
  store.applyAgentTimelineResponseState(serverId, agentId, {
    items: [
      ...(hasTopics
        ? ["a", "b"].map((id, index) => ({
            kind: "user_message" as const,
            id,
            messageId: id,
            text: options?.sameTopicPrompt ?? `Topic ${id}`,
            timestamp: new Date("2026-04-20T00:00:00.000Z"),
            timelineCursor: { epoch: "browser-epoch", seq: index - 1 },
          }))
        : []),
      ...additionalTopicItems,
    ],
    head: [],
    range: null,
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
  const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (additionalTopicItems.length > 0) {
    settings.setQueryData(workspaceTopicReadQueryKey(serverId, pane.workspaceId, agentId), {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 1,
    });
  }
  settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_APP_SETTINGS,
    ...(queueWhenRunning ? { sendBehavior: "queue" } : {}),
    ...(options?.chatOutline ? { chatOutlineEnabled: true } : {}),
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={settings}>
        <ConversationShell>
          <TopicMessageJumpProvider store={options?.jumpStore ?? createTopicMessageJumpStore()}>
            <TopicConversationNavigation showSpecialist={options?.renderOpenedSpecialist}>
              <ConversationPane paneHost={options?.paneHost}>
                <AgentConversationPanel />
              </ConversationPane>
            </TopicConversationNavigation>
            {options?.renderTodoEditor ? <TodoEditorSheet /> : null}
          </TopicMessageJumpProvider>
        </ConversationShell>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => {
    expect(
      view.getByTestId(
        options?.sideChatSourceId || options?.rewindRecovery === "subagent"
          ? "assistant-message"
          : "topic-stream-list",
      ),
    ).toBeTruthy();
  });
  return settings;
}

it.each([
  { conversation: "main", workspaceKind: "worktree", canWrite: true, queries: false },
  { conversation: "subagent", workspaceKind: "directory", canWrite: true, queries: false },
  { conversation: "subagent", workspaceKind: "local_checkout", canWrite: true, queries: false },
  { conversation: "subagent", workspaceKind: "worktree", canWrite: false, queries: false },
  { conversation: "subagent", workspaceKind: "worktree", canWrite: true, queries: true },
  { conversation: "subagent", workspaceKind: undefined, canWrite: undefined, queries: true },
] as const)(
  "queries pending files for $conversation with workspace $workspaceKind and write access $canWrite: $queries",
  async ({ conversation, workspaceKind, canWrite, queries }) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    let permissions: ServerInfoStatusPayload["permissions"];
    if (canWrite !== undefined) permissions = [canWrite ? "workspace.write" : "workspace.read"];
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId,
      hostname: null,
      version: null,
      permissions,
    });
    const recovery = vi.spyOn(client, "getAgentRewindFileRecovery");
    if (queries) recovery.mockResolvedValue({ pendingFiles: [], unconfirmedFileRewinds: [] });
    else recovery.mockRejectedValue(new Error("Unexpected pending file recovery request"));
    await mountTopicConversation(
      client,
      true,
      1000,
      false,
      [
        {
          kind: "assistant_message",
          id: "rewind-answer",
          messageId: "rewind-answer",
          text: "Conversation ready",
          timestamp: new Date("2026-04-20T00:03:00.000Z"),
        },
      ],
      { rewindRecovery: conversation, workspaceKind },
    );
    if (queries) {
      await vi.waitFor(() => expect(recovery).toHaveBeenCalledExactlyOnceWith(agentId));
    } else {
      expect(recovery).not.toHaveBeenCalled();
      expect(view.queryByTestId("agent-pending-rewind-files")).toBeNull();
    }
  },
);

it.each([1000, 390, 420])(
  "switches views and opens scoped workspace todos from the content toolbar at %i px",
  async (width) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const listTodos = vi
      .spyOn(client, "listWorkspaceTodos")
      .mockResolvedValue({ requestId: "list", items: [], error: null });
    vi.spyOn(client, "markWorkspaceTopicRead").mockImplementation(() => new Promise(() => {}));
    const agentKey = buildTopicAgentKey(serverId, agentId);
    await mountTopicConversation(
      client,
      true,
      width,
      false,
      [
        {
          kind: "assistant_message",
          id: "unread-answer",
          messageId: "unread-answer",
          text: "Unread answer",
          timestamp: new Date("2026-04-20T00:01:00.000Z"),
          timelineCursor: { epoch: "browser-epoch", seq: 3 },
        },
      ],
      { features: { workspaceTodos: true }, renderTodoEditor: true },
    );

    const toolbar = page.getByTestId("topic-stream-top-bar");
    const switcher = toolbar.getByTestId("topic-stream-mode-switch");
    const topics = switcher.getByTestId("topic-stream-mode-topics");
    const timeline = switcher.getByTestId("topic-stream-mode-timeline");
    await expect.element(topics).toHaveAttribute("aria-pressed", "true");
    const bounds = switcher.element().getBoundingClientRect();
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(topics.element().getBoundingClientRect().width).toBe(
      timeline.element().getBoundingClientRect().width,
    );
    expect(view.queryByTestId("subagents-track-header")).toBeNull();

    await toolbar.getByTestId("topic-stream-unread-only").click();
    expect(useTopicStreamViewStore.getState().unreadOnlyByAgentKey[agentKey]).toBe(true);
    await toolbar.getByTestId("topic-stream-unread-only").click();
    await timeline.click();
    await expect.element(timeline).toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("Unread answer", { exact: true })).toBeVisible();
    expect(toolbar.getByTestId("topic-stream-unread-only").query()).toBeNull();
    expect(switcher.element().getBoundingClientRect().width).toBe(bounds.width);

    await toolbar.getByTestId("topic-stream-todos").click();
    await expect.element(page.getByTestId("workspace-todos-view")).toBeVisible();
    await expect.poll(() => listTodos.mock.calls.length).toBeGreaterThan(0);
    expect(listTodos).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: pane.workspaceId }),
    );
    const panel = page.getByTestId("topic-stream-todos-panel").element();
    const { ownerDocument } = panel;
    const { clientWidth, clientHeight } = ownerDocument.documentElement;
    expect(clientWidth).toBe(width);
    if (width < 600) {
      expect(panel.getAttribute("role")).toBe("dialog");
      await expect.poll(() => panel.getBoundingClientRect().bottom).toBeCloseTo(clientHeight, 0);
      expect(panel.getBoundingClientRect().width).toBe(width);
      expect(panel.contains(ownerDocument.elementFromPoint(width / 2, clientHeight - 1))).toBe(
        true,
      );
    } else {
      await expect.poll(() => panel.getBoundingClientRect().width).toBeCloseTo(352, 0);
      expect(panel.getBoundingClientRect().bottom).toBeLessThan(clientHeight);
    }
    await page.getByTestId("workspace-todo-open-editor").click();
    expect(useTopicStreamViewStore.getState().todoEditorRequest).toEqual({
      serverId,
      workspaceId: pane.workspaceId,
    });
    await expect.element(page.getByTestId("workspace-todos-view")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("todo-editor-sheet")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("todo-editor-sheet")).not.toBeInTheDocument();
    await topics.click();
    await expect.element(page.getByTestId("topic-stream-list")).toBeVisible();
  },
);

it("jumps from a topic card to its timeline prompt and back to the same card", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const jumpStore = createTopicMessageJumpStore();
  const acknowledgeJump = vi.spyOn(jumpStore, "acknowledgeJump");
  await mountTopicConversation(client, true, 390, false, [], {
    jumpStore,
    sameTopicPrompt: "Identical prompts",
  });
  const topic = "msg:b";
  await page.getByTestId(`topic-card-menu-${topic}`).click();
  await page.getByTestId(`topic-card-open-timeline-${topic}`).click();
  const returnToTopic = page.getByTestId("timeline-open-topic-b");
  await expect.element(returnToTopic).toBeVisible();
  await expect.poll(() => acknowledgeJump.mock.calls.length).toBe(1);
  await returnToTopic.click();
  await expect.element(page.getByTestId(`topic-thread-card-${topic}`)).toBeVisible();
  await expect.poll(() => acknowledgeJump.mock.calls.length).toBe(2);
  expect(jumpStore.getIntent()).toBeNull();
  await expect
    .element(page.getByTestId("topic-stream-mode-topics"))
    .toHaveAttribute("aria-pressed", "true");
});

it("shows only running child conversations in the compact composer track", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  await mountTopicConversation(client, true, 390);
  const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
  const child = {
    ...main,
    id: "working-child",
    title: "Working child",
    labels: { [PARENT_AGENT_ID_LABEL]: agentId },
    status: "running" as const,
    turn: {
      phase: "open" as const,
      turnId: "working-turn",
      startedAt: null,
      cancellationRequestId: null,
    },
  };
  const idle = {
    ...child,
    id: "idle-child",
    title: "Idle child",
    status: "idle" as const,
    turn: main.turn,
  };
  const publishChildren = (includeActiveChild: boolean) =>
    act(() =>
      store.setAgents(
        serverId,
        new Map([
          [agentId, main],
          [idle.id, idle],
          [child.id, includeActiveChild ? child : { ...child, status: "idle", turn: main.turn }],
        ]),
      ),
    );
  publishChildren(true);
  const track = page.getByTestId("subagents-track-header");
  await expect.element(track).toBeVisible();
  await track.click();
  await expect.element(page.getByTestId("subagents-track-row-working-child")).toBeVisible();
  await expect.element(page.getByTestId("subagents-track-row-idle-child")).not.toBeInTheDocument();
  publishChildren(false);
  await expect.element(track).not.toBeInTheDocument();
});

it("preserves a wide draft when the viewport marks its topic read and the filter hides it", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const response =
    Promise.withResolvers<Awaited<ReturnType<DaemonClient["markWorkspaceTopicRead"]>>>();
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockReturnValue(response.promise);
  const topicView = useTopicStreamViewStore.getState();
  const agentKey = buildTopicAgentKey(serverId, agentId);
  const timestamp = new Date("2026-04-20T00:01:00.000Z");
  topicView.setUnreadOnly(agentKey, true);
  try {
    await mountTopicConversation(client, true, 1000, false, [
      {
        kind: "assistant_message",
        id: "visible-answer",
        messageId: "visible-answer",
        text: "Answer visible in B",
        timestamp,
        timelineCursor: { epoch: "browser-epoch", seq: 2 },
      },
    ]);
    await userEvent.click(page.getByTestId("topic-inline-reply-trigger-msg:b"));
    const input = page.getByTestId("topic-inline-reply-input-msg:b");
    await input.fill("Draft while reading");
    const disclosure = page.getByRole("button", { name: "Final conclusions (1)" });
    const body = page.getByTestId("topic-reply-conclusion-visible-answer");
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect.element(body).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 100));
    expect(markRead).not.toHaveBeenCalled();

    await userEvent.click(disclosure);
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect.element(body).toBeVisible();
    body.element().scrollIntoView({ block: "center" });
    await vi.waitFor(
      () =>
        expect(markRead).toHaveBeenCalledWith(
          expect.objectContaining({ topicKey: "msg:b", epoch: "browser-epoch", seq: 2 }),
        ),
      5000,
    );
    await act(async () => {
      response.resolve({
        requestId: "auto-read",
        snapshot: {
          workspaceId: pane.workspaceId,
          mainAgentId: agentId,
          watermarkEpoch: "browser-epoch",
          watermarkSeq: 2,
          watermarkTimestampMs: timestamp.getTime(),
          topics: [],
          revision: 2,
        },
        error: null,
      });
    });
    await expect.element(input).not.toBeInTheDocument();
    expect(view.getByTestId("topic-stream-top-bar")).toBeTruthy();
    await userEvent.click(page.getByTestId("topic-stream-unread-only"));
    await expect.element(input).toHaveValue("Draft while reading");
  } finally {
    topicView.setUnreadOnly(agentKey, false);
  }
});

it.each([
  [390, false],
  [1000, true],
] as const)(
  "handles the main permission request in the topic stream at %i px (topics: %s)",
  async (width, hasTopics) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const respond = vi
      .spyOn(client, "respondToPermissionAndWait")
      .mockResolvedValue({ agentId, requestId: "ask-1", resolution: { behavior: "allow" } });
    await mountTopicConversation(client, hasTopics, width);
    const request = {
      id: "ask-1",
      name: "Main request",
      kind: "tool" as const,
      provider: "codex" as const,
    };
    await act(async () => {
      store.setPendingPermissions(
        serverId,
        new Map([
          ["main", { key: "main", agentId, request }],
          [
            "other",
            {
              key: "other",
              agentId: "other-agent",
              request: { ...request, name: "Other request" },
            },
          ],
        ]),
      );
    });
    expect(view.queryByText("Other request")).toBeNull();
    await userEvent.click(page.getByTestId("permission-request-accept"));
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      agentId,
      "ask-1",
      expect.objectContaining({ behavior: "allow" }),
      15000,
    );
  },
);

it.each(["settled", "revoked", "invalidated"] as const)(
  "opens the 33rd unlocated request after navigation and clears it when %s",
  async (outcome) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const scope = { workspaceId: pane.workspaceId, mainAgentId: agentId };
    const specialistId = "unlocated-specialist";
    const requestId = "unlocated-request";
    const recipient = { targetServerId: serverId, targetAgentId: specialistId };
    const boundTurn = { ...recipient, turnId: "b-turn", sessionGeneration: "one" };
    const address = { ...scope, subscriptionId: "scope-sub", snapshotEpoch: "epoch" };
    let observer!: Parameters<
      ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
    >[0];
    let revision = 1;
    let waiting = true;
    const nextPage = Promise.withResolvers<void>();
    const latePage = Promise.withResolvers<void>();
    let holdRefresh = false;
    const release = vi.fn(async () => {});
    const unsubscribe = vi.fn();
    const firstPage = Array.from({ length: 32 }, (_, index) => ({
      ...recipient,
      sourceRequestId: `page-one-${index + 1}`,
    }));
    const snapshot = () =>
      observer.snapshot({
        ...address,
        revision,
        active: true,
        status: "ok",
        access: "write",
      });
    vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
      subscriptionId: address.subscriptionId,
      ready: new Promise<never>(() => {}),
      subscribe(listener) {
        observer = listener;
        snapshot();
        return unsubscribe;
      },
      release,
    });
    const list = vi
      .spyOn(client, "listWorkspaceTopicControl")
      .mockImplementation(async ({ cursor }) => {
        const listedRevision = revision;
        const listedWaiting = waiting;
        if (cursor && listedRevision === 1) await nextPage.promise;
        if (holdRefresh) await latePage.promise;
        if (outcome === "invalidated" && listedRevision > 1) {
          return { requestId: "list", result: { status: "denied" } };
        }
        return {
          requestId: "list",
          result: {
            status: "ok",
            snapshot: {
              ...scope,
              snapshotEpoch: address.snapshotEpoch,
              revision: listedRevision,
              nextCursor: cursor ? null : "offset-32",
              unlocatedPermissions: cursor
                ? [
                    firstPage[0]!,
                    ...(listedWaiting ? [{ ...recipient, sourceRequestId: requestId }] : []),
                  ]
                : firstPage,
              topics: (cursor ? [] : ["a", "b"]).map((id) => ({
                scope: { ...scope, topicKey: `msg:${id}`, rootMessageId: id },
                revision,
                delegations:
                  id === "b"
                    ? [
                        {
                          delegationId: "bound-to-b",
                          recipient,
                          turn: boundTurn,
                          state: "waiting_permission",
                        },
                      ]
                    : [],
                inputs: [],
                permissions:
                  id === "b"
                    ? [
                        {
                          visibility: "status_only",
                          state: "pending",
                          delegationId: "bound-to-b",
                          turn: boundTurn,
                          sourceRequestId: "bound-request",
                          revision,
                          requestedAt: "2026-04-20T00:00:00.000Z",
                        },
                      ]
                    : [],
                milestones: [],
                reportCoverage: { revision, required: 0, received: 0, reports: [] },
                acceptance: { state: "not_requested" },
              })),
            },
          },
        };
      });
    const respond = vi.spyOn(client, "respondToPermissionAndWait").mockResolvedValue({
      agentId: specialistId,
      requestId,
      resolution: { behavior: "allow" },
    });
    const refresh = (next: boolean, topicKey = "scope:unlocated-permissions") => {
      waiting = next;
      observer.update({
        type: "workspace.topic.control.updated",
        payload: {
          ...address,
          revision: ++revision,
          topicKey,
          change: { kind: "refresh" },
        },
      });
    };
    await mountTopicConversation(client, true, 1000, false, [], {
      features: { workspaceTopicControlV1: true },
      sameTopicPrompt: "Same first question",
      renderOpenedSpecialist: true,
    });
    await act(async () => {
      const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
      store.setAgents(
        serverId,
        new Map([
          [agentId, main],
          [
            specialistId,
            { ...main, id: specialistId, labels: { [PARENT_AGENT_ID_LABEL]: agentId } },
          ],
        ]),
      );
      const requests = [
        [specialistId, requestId, "Exact original specialist request"],
        [specialistId, "bound-request", "Other specialist request"],
        ["other-agent", requestId, "Same request ID on another agent"],
      ];
      store.setPendingPermissions(
        serverId,
        new Map(
          requests.map(([owner, id, name]) => {
            const key = `${owner}:${id}`;
            return [
              key,
              { key, agentId: owner, request: { id, name, kind: "tool", provider: "codex" } },
            ];
          }),
        ),
      );
    });
    const hint = page.getByTestId("topic-unlocated-permissions");
    const open = hint.getByRole("button", {
      name: `Open request ${requestId} · ${specialistId} @ ${serverId}`,
    });
    const previousLayoutMode = useWorkspaceLayoutStore.getState().layoutMode;
    act(() => useWorkspaceLayoutStore.getState().setLayoutMode("split-panes"));
    try {
      await vi.waitFor(() => expect(list).toHaveBeenCalledWith({ ...scope, cursor: "offset-32" }));
      await expect.element(hint).not.toBeInTheDocument();
      await act(async () => nextPage.resolve());
      await expect.element(open).toBeVisible();
      expect(
        view.getByTestId("topic-unlocated-permissions").querySelectorAll("button"),
      ).toHaveLength(34);
      const a = view.getByTestId("topic-thread-card-msg:a");
      const b = view.getByTestId("topic-thread-card-msg:b");
      expect(within(a).queryByText(/Open request/)).toBeNull();
      expect(within(b).queryByText(/Open request/)).toBeNull();
      expect(a.querySelector('[data-testid*="bound-request"]')).toBeNull();
      expect(b.querySelector('[data-testid*="bound-request"]')).not.toBeNull();
      await open.click();
      const openedLayout = useWorkspaceLayoutStore.getState().layoutByWorkspace[topicWorkspaceKey!];
      expect(
        openedLayout && collectAllTabs(openedLayout.root).map(({ target }) => target),
      ).toContainEqual({
        kind: "agent",
        agentId: specialistId,
      });
      const original = page.getByTestId("topic-original-permission");
      await expect.element(original.getByText("Exact original specialist request")).toBeVisible();
      await expect.element(original.getByText("Other specialist request")).not.toBeInTheDocument();
      await expect
        .element(original.getByText("Same request ID on another agent"))
        .not.toBeInTheDocument();
      await expect.element(page.getByTestId("topic-stream-list")).not.toBeInTheDocument();
      expect(release).not.toHaveBeenCalled();
      if (outcome === "settled") {
        await original.getByTestId("permission-request-accept").click();
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          specialistId,
          requestId,
          expect.objectContaining({ behavior: "allow" }),
          15000,
        );
        await act(async () => refresh(false));
      } else if (outcome === "invalidated") {
        await act(async () => refresh(true));
      } else {
        holdRefresh = true;
        await act(async () => refresh(true, "msg:a"));
        await expect.element(original.getByText("Exact original specialist request")).toBeVisible();
        await act(async () =>
          observer.update({
            type: "workspace.topic.control.updated",
            payload: {
              ...address,
              revision: ++revision,
              topicKey: "*",
              change: { kind: "access_changed", access: "none" },
            },
          }),
        );
        await act(async () => latePage.resolve());
      }
      await expect.element(original).not.toBeInTheDocument();
      await expect
        .element(original.getByText("Exact original specialist request"))
        .not.toBeInTheDocument();
      expect(release).toHaveBeenCalledExactlyOnceWith();
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith();
    } finally {
      const layout = useWorkspaceLayoutStore.getState();
      const workspaceRoot = layout.layoutByWorkspace[topicWorkspaceKey!]?.root;
      if (workspaceRoot)
        for (const tab of collectAllTabs(workspaceRoot)) {
          if (tab.target.kind === "agent" && tab.target.agentId === specialistId) {
            act(() => layout.closeTab(topicWorkspaceKey!, tab.tabId));
          }
        }
      act(() => layout.setLayoutMode(previousLayoutMode));
    }
  },
);

it("reveals a deduplicated report by its original thread reply ID", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const scope = {
    workspaceId: pane.workspaceId,
    mainAgentId: agentId,
    topicKey: "msg:b",
    rootMessageId: "b",
  };
  const address = {
    workspaceId: scope.workspaceId,
    mainAgentId: agentId,
    subscriptionId: "report-attention",
    snapshotEpoch: "reports",
    revision: 1,
  };
  const recipient = { targetServerId: "specialist-host", targetAgentId: "specialist" };
  const makeEntry = (entryId: string, seq: number, text: string): TopicThreadEntry => ({
    ...scope,
    entryId,
    seq,
    role: "agent_reply",
    origin: "subagent_report",
    authorAgentId: recipient.targetAgentId,
    routedAgentId: recipient.targetAgentId,
    sourceMessageId: JSON.stringify([recipient.targetServerId, recipient.targetAgentId, entryId]),
    text,
    status: "completed",
    createdAt: `2026-04-20T00:01:0${seq}.000Z`,
    updatedAt: `2026-04-20T00:01:0${seq}.000Z`,
  });
  const report = makeEntry("anchored-report", 1, "**Identical report body**");
  const sameText = makeEntry("different-report", 2, report.text);
  const empty = makeEntry("empty-report", 3, " ");
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockResolvedValue({
    requestId: "mark",
    snapshot: null,
    error: null,
  });
  vi.spyOn(client, "getWorkspaceTopicReadState").mockResolvedValue({
    requestId: "read-state",
    snapshot: {
      workspaceId: scope.workspaceId,
      mainAgentId: scope.mainAgentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 1,
    },
    error: null,
  });
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    ...address,
    requestId: "entries",
    entries: [report, sameText, empty],
    error: null,
  });
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
    subscriptionId: address.subscriptionId,
    ready: new Promise<never>(() => {}),
    subscribe(listener) {
      listener.snapshot({ ...address, active: true, status: "ok", access: "read_only" });
      return () => {};
    },
    release: async () => {},
  });
  vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
    requestId: "list",
    result: {
      status: "ok",
      snapshot: {
        ...address,
        nextCursor: null,
        topics: [
          {
            scope,
            revision: 1,
            delegations: [],
            inputs: [],
            permissions: [],
            milestones: [],
            reportCoverage: {
              revision: 1,
              required: 2,
              received: 2,
              reports: [report, empty].map((entry) => ({
                delegationId: entry.entryId,
                state: "received",
                recipient,
                sourceMessageId: entry.sourceMessageId,
              })),
            },
            acceptance: { state: "not_requested" },
          },
        ],
      },
    },
  });
  const viewStore = useTopicStreamViewStore.getState();
  const agentKey = buildTopicAgentKey(serverId, agentId);
  const request = (itemId: string) => {
    act(() =>
      viewStore.requestScrollToTopic(agentKey, scope.topicKey, true, {
        workspaceId: pane.workspaceId,
        rootMessageId: scope.rootMessageId,
        attention: { kind: "reply", itemId },
      }),
    );
  };
  const pending = () => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey];
  await mountTopicConversation(client, true, 780, false, [], {
    features: { workspaceTopicControlV1: true },
  });
  const reports = page.getByRole("button", { name: "Required reports (2)" });
  await expect.element(reports).toHaveAttribute("aria-expanded", "false");
  const retained = page.getByTestId("topic-control-report-anchored-report");
  const otherBody = page.getByTestId("topic-reply-thread-different-report");
  const realReplyId = `thread:${report.entryId}`;
  await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 100));
  expect(markRead).not.toHaveBeenCalled();
  request(realReplyId);
  await expect.element(retained.getByText("Identical report body")).toBeVisible();
  await expect.element(otherBody).not.toBeInTheDocument();
  await vi.waitFor(() => expect(pending()).toBeNull());
  await expect.element(reports).toHaveAttribute("aria-expanded", "true");
  await vi.waitFor(
    () =>
      expect(markRead).toHaveBeenCalledWith(
        expect.objectContaining({
          topicKey: scope.topicKey,
          timestampMs: Date.parse(report.updatedAt),
        }),
      ),
    5000,
  );

  request(`thread:${sameText.entryId}`);
  await expect.element(otherBody.getByText("Identical report body")).toBeVisible();
  await vi.waitFor(() => expect(pending()).toBeNull());

  const emptyId = `thread:${empty.entryId}`;
  request(emptyId);
  await expect.element(page.getByTestId("topic-control-report-empty-report")).toBeVisible();
  await expect
    .element(retained.getByTestId("topic-reply-thread-empty-report"))
    .not.toBeInTheDocument();
  expect(pending()?.attention).toEqual({ kind: "reply", itemId: emptyId });
  expect(
    markRead.mock.calls.some(([input]) => input.timestampMs === Date.parse(empty.updatedAt)),
  ).toBe(false);
  viewStore.acknowledgeScrollToTopic(agentKey, pending()!.requestId);
});

it.each([
  { host: "main", hasParentLabels: true },
  { host: "sheet", hasParentLabels: true },
  { host: "main", hasParentLabels: false },
] as const)(
  "returns from the actual remote specialist $host pane to the source host (parent labels: $hasParentLabels)",
  async ({ host, hasParentLabels }) => {
    const runtime = getHostRuntimeStore();
    const existingSnapshot = runtime.getSnapshot.bind(runtime);
    const source = { serverId, workspaceId: pane.workspaceId };
    const sourceClient = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    await mountTopicConversation(sourceClient, true, 780);
    const remote = { serverId: "remote-specialist-host", workspaceId: "remote-workspace" };
    const childId = "remote-specialist";
    const client = new DaemonClient({ url: "ws://unused.test", clientId: remote.serverId });
    const runtimeSnapshot = runtime.getSnapshot(serverId)!;
    const remoteSnapshot = { ...runtimeSnapshot, serverId: remote.serverId, client };
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) => {
      if (id === serverId) return runtimeSnapshot;
      if (id === remote.serverId) return remoteSnapshot;
      return existingSnapshot(id);
    });
    store.initializeSession(remote.serverId, client);
    const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
    const child: Agent = {
      ...main,
      serverId: remote.serverId,
      id: childId,
      workspaceId: remote.workspaceId,
      parentAgentId: null,
      labels: hasParentLabels
        ? { [PARENT_AGENT_ID_LABEL]: agentId, [PARENT_SERVER_ID_LABEL]: serverId }
        : {},
    };
    store.setAgents(
      remote.serverId,
      new Map<string, Agent>([
        [childId, child],
        [agentId, { ...child, id: agentId, title: "Wrong same-name parent", labels: {} }],
      ]),
    );
    store.applyAgentTimelineResponseState(remote.serverId, childId, {
      items: [
        {
          kind: "assistant_message",
          id: "remote-report",
          text: "Remote specialist report",
          timestamp: new Date("2026-04-20T00:00:00.000Z"),
        },
      ],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    const layout = useWorkspaceLayoutStore.getState();
    const sourceKey = buildWorkspaceTabPersistenceKey(source)!;
    const remoteKey = buildWorkspaceTabPersistenceKey(remote)!;
    const target = { kind: "agent", agentId: childId } as const;
    const sourceTabId = layout.openTab({
      workspaceKey: sourceKey,
      target: pane.target,
      intent: "new",
    })!;
    const tabId = layout.openTab({ workspaceKey: remoteKey, target, intent: "new" })!;
    const navigate = vi.mocked(navigateToWorkspace).mockReturnValue("/workspace");
    const agentKey = buildTopicAgentKey(serverId, agentId);
    try {
      act(() =>
        openSubagentFromTopic({
          ...source,
          parentTabId: sourceTabId,
          targetServerId: remote.serverId,
          targetAgentId: childId,
          mainAgentId: agentId,
          topicKey: "msg:b",
          rootMessageId: "b",
          promptPreview: "Topic b",
        }),
      );
      expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining(remote));
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const remotePane = specialistPaneValue(remote, host, tabId, target);
      await act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <ConversationShell>
              <ConversationPane paneValue={remotePane}>
                <AgentConversationPanel />
              </ConversationPane>
            </ConversationShell>
          </QueryClientProvider>,
        ),
      );
      const back = page.getByTestId(
        host === "main" ? "composer-parent-agent-pill" : "parent-agent-callout-open",
      );
      await expect.element(back).toBeVisible();
      await expect.element(page.getByText("Back to topic · Topic b")).toBeVisible();
      await back.click();
      expect(navigate).toHaveBeenLastCalledWith(source);
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey],
      ).toMatchObject({
        workspaceId: source.workspaceId,
        tabId: sourceTabId,
        topicKey: "msg:b",
      });
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[
          buildTopicAgentKey(remote.serverId, agentId)
        ],
      ).toBeUndefined();
      if (!hasParentLabels) await expect.element(back).not.toBeInTheDocument();
    } finally {
      navigate.mockRestore();
      act(() => {
        const topicView = useTopicStreamViewStore.getState();
        const request = topicView.pendingScrollTopicByAgentKey[agentKey];
        if (request) topicView.acknowledgeScrollToTopic(agentKey, request.requestId);
        layout.closeTab(sourceKey, sourceTabId);
        layout.closeTab(remoteKey, tabId);
        store.clearSession(remote.serverId);
      });
    }
  },
);

function mockTopicWriteAccess(client: DaemonClient, initialAccess: "read_only" | "write") {
  type Listener = Parameters<
    ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
  >[0];
  const listeners = new Map<string, Listener>();
  let nextId = 0;
  let revision = 1;
  let currentAccess = initialAccess;
  const scope = { workspaceId: pane.workspaceId, mainAgentId: agentId };
  const topicKey = "msg:a";
  const accessChange = (access: "read_only" | "write", fresh = false) => {
    currentAccess = access;
    revision++;
    for (const [subscriptionId, listener] of listeners) {
      const address = { ...scope, subscriptionId, snapshotEpoch: "epoch", revision };
      if (fresh) listener.snapshot({ ...address, active: true, status: "ok", access });
      else
        listener.update({
          type: "workspace.topic.control.updated",
          payload: { ...address, topicKey: "*", change: { kind: "access_changed", access } },
        });
    }
  };
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockImplementation(() => {
    const subscriptionId = String(++nextId);
    return {
      subscriptionId,
      ready: new Promise<never>(() => {}),
      subscribe(listener) {
        listeners.set(subscriptionId, listener);
        listener.snapshot({
          ...scope,
          subscriptionId,
          snapshotEpoch: "epoch",
          revision,
          active: true,
          status: "ok",
          access: currentAccess,
        });
        return () => listeners.delete(subscriptionId);
      },
      release: async () => {},
    };
  });
  vi.spyOn(client, "listWorkspaceTopicControl").mockImplementation(async () => ({
    requestId: "list",
    result: {
      status: "ok",
      snapshot: {
        ...scope,
        snapshotEpoch: "epoch",
        revision,
        nextCursor: null,
        topics: [
          {
            scope: { ...scope, topicKey, rootMessageId: "a" },
            revision,
            delegations: [],
            inputs: [],
            permissions: [],
            milestones: [],
            reportCoverage: { revision, required: 0, received: 0, reports: [] },
            acceptance: { state: "not_requested" },
          },
        ],
      },
    },
  }));
  vi.spyOn(client, "resolveWorkspaceTopicControlTarget").mockResolvedValue({
    requestId: "target",
    result: { status: "denied" },
  });
  return { accessChange, scope, topicKey };
}

it("keeps a compact topic draft and attachment while write access is revoked", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const { accessChange, scope, topicKey } = mockTopicWriteAccess(client, "read_only");
  const reply = vi.spyOn(client, "replyWorkspaceTopic").mockResolvedValue({
    requestId: "reply",
    workspaceId: scope.workspaceId,
    topicKey,
    routedTo: "main",
    targetAgentId: agentId,
    entry: null,
    error: null,
  });
  const draftKey = buildTopicReplyDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId,
    topicKey,
  });
  useDraftStore.getState().saveDraftInput({
    draftKey,
    draft: {
      text: "@main Keep this compact draft",
      attachments: [
        {
          kind: "file",
          attachment: {
            type: "uploaded_file",
            id: "kept",
            path: "/tmp/kept.txt",
            fileName: "kept.txt",
            mimeType: "text/plain",
            size: 1,
          },
        },
      ],
    },
  });
  await mountTopicConversation(client, true, 390, false, [], {
    features: { workspaceTopicControlV1: true },
  });
  await expect.element(page.getByText("Topic a", { exact: true })).toBeVisible();
  const trigger = page.getByTestId("topic-inline-reply-compact-msg:a");
  await expect.element(trigger).not.toBeInTheDocument();

  await act(async () => accessChange("write", true));
  await trigger.click();
  await expect
    .element(page.getByTestId("composer-file-attachment-pill"))
    .toHaveTextContent("kept.txt");
  const sendButton = page.getByRole("button", { name: "Send message", exact: true });
  await expect.element(sendButton).toBeEnabled();

  await act(async () => accessChange("read_only"));
  await expect.element(trigger).not.toBeInTheDocument();
  await expect.element(sendButton).not.toBeInTheDocument();
  expect(reply).not.toHaveBeenCalled();
  expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
    "@main Keep this compact draft",
  );

  await act(async () => accessChange("write", true));
  await expect
    .element(page.getByTestId("composer-file-attachment-pill"))
    .toHaveTextContent("kept.txt");
  await sendButton.click();
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey,
        text: "@main Keep this compact draft",
        routeMode: "main",
        attachments: [expect.objectContaining({ id: "kept" })],
      }),
    ),
  );
});

it("keeps compact reply tails with their recipients across burst toggles", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const { scope, topicKey } = mockTopicWriteAccess(client, "write");
  vi.mocked(client.resolveWorkspaceTopicControlTarget).mockImplementation(
    async ({ explicitDelegationId }) => ({
      requestId: "target",
      result: {
        status: "resolved",
        scope: { ...scope, topicKey, rootMessageId: "a" },
        recipient: {
          targetServerId: serverId,
          targetAgentId: explicitDelegationId ?? "specialist-a",
        },
        delegationId: explicitDelegationId ?? "specialist-a",
        allowedIntents: ["queue"],
        routeRevision: "verified",
      },
    }),
  );
  const settings = await mountTopicConversation(client, true, 390, false, [], {
    features: { workspaceTopicControlV1: true },
  });
  const target = {
    topicKey,
    rootMessageId: "a",
    promptPreview: "Topic a",
    routeMode: "auto",
  } as const;
  const baseKey = resolveReplyComposerDraftKey({
    serverId,
    workspaceId: scope.workspaceId,
    agentId,
    target,
  });
  const selectionKey = buildTopicControlSelectionKey({ ...scope, serverId, topicKey });
  const select = (delegationId?: string) =>
    act(async () => {
      useTopicStreamViewStore.getState().setExplicitControlRecipient(selectionKey, delegationId);
    });
  const setBurst = (burstDraftEnabled: boolean) =>
    act(async () => {
      settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
        ...DEFAULT_APP_SETTINGS,
        burstDraftEnabled,
      });
    });
  try {
    await setBurst(true);
    await act(async () => {
      useDraftStore.getState().saveDraftInput({
        draftKey: baseKey,
        draft: { text: "Existing draft without a recipient", attachments: [] },
      });
    });
    await page.getByTestId(`topic-inline-reply-compact-${topicKey}`).click();
    const recipient = page.getByTestId("compact-topic-reply-route-toggle");
    const input = page.getByRole("textbox", { name: "Message agent..." });
    await expect.element(recipient).toHaveTextContent("specialist-a");
    await expect.element(input).toHaveValue("");
    await recipient.click();
    await expect.element(input).toHaveValue("Existing draft without a recipient");
    await recipient.click();
    await expect.element(recipient).toHaveTextContent("specialist-a");
    await expect.element(input).toHaveValue("");
    await input.fill("Staged for A");
    await page.getByTestId("composer-burst-store").click();
    await expect.element(page.getByText("Staged for A", { exact: true })).toBeVisible();
    await input.fill("Only for A");

    await setBurst(false);
    await select("specialist-b");
    await expect.element(recipient).toHaveTextContent("specialist-b");
    await expect.element(input).toHaveValue("");
    await input.fill("Only for B");

    await setBurst(true);
    await expect.element(input).toHaveValue("Only for B");
    await select("specialist-a");
    await expect.element(recipient).toHaveTextContent("specialist-a");
    await expect.element(input).toHaveValue("Only for A");
    await expect.element(page.getByText("Staged for A", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
  } finally {
    await select();
    await act(async () => {
      useDraftStore.getState().clearDraftInput({ draftKey: baseKey, lifecycle: "abandoned" });
      for (const delegationId of ["specialist-a", "specialist-b"]) {
        const draftKey = scopeCompactReplyDraftKey(baseKey, target, {
          route: null,
          explicitDelegationId: delegationId,
        });
        useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
      }
    });
  }
});

it.each(["compact reply", "composer quote"] as const)(
  "sends a legacy topic %s individually with burst drafts enabled",
  async (entryPoint) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const topicKey = "msg:a";
    const reply = vi.spyOn(client, "replyWorkspaceTopic").mockResolvedValue({
      requestId: "reply",
      workspaceId: pane.workspaceId,
      topicKey,
      routedTo: "main",
      targetAgentId: agentId,
      entry: null,
      error: null,
    });
    const resolveRecipient = vi.spyOn(client, "resolveWorkspaceTopicControlTarget");
    const settings = await mountTopicConversation(client, true, 390, false, [quoteAnswer]);
    const input = page.getByRole("textbox", { name: "Message agent..." });
    const send = page.getByRole("button", { name: "Send message", exact: true });
    const storePart = page.getByTestId("composer-burst-store");
    act(() => {
      settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
        ...DEFAULT_APP_SETTINGS,
        burstDraftEnabled: true,
      });
    });
    if (entryPoint === "compact reply") {
      await act(async () => {
        useTopicStreamViewStore.getState().setExplicitControlRecipient(
          buildTopicControlSelectionKey({
            serverId,
            workspaceId: pane.workspaceId,
            mainAgentId: agentId,
            topicKey,
          }),
          "saved-delegation-from-new-host",
        );
      });
      await page.getByTestId(`topic-inline-reply-compact-${topicKey}`).click();
    } else {
      act(() => {
        useDraftStore.getState().saveDraftInput({
          draftKey: buildDraftStoreKey({ serverId, agentId }),
          draft: {
            text: "",
            attachments: [
              {
                kind: "quote",
                id: "legacy-topic-quote",
                label: "Topic reference",
                text: "Reference from topic A",
                topicKey,
                rootMessageId: "a",
              },
            ],
          },
        });
      });
      await expect
        .element(page.getByTestId("composer-quote-destination"))
        .toHaveTextContent("Reply to topic");
    }

    const text = "Legacy topic follow-up";
    await input.fill(text);
    await expect.element(storePart).not.toBeInTheDocument();
    await send.click();
    await vi.waitFor(() =>
      expect(reply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          topicKey,
          rootMessageId: "a",
          routeMode: "auto",
          text: expect.stringContaining(text),
        }),
      ),
    );
    await expect.element(input).toHaveValue("");
    expect(resolveRecipient).not.toHaveBeenCalled();
  },
);

it("sends an ordinary box while the selected quoted box loses write access", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const { accessChange, scope, topicKey } = mockTopicWriteAccess(client, "write");
  const ordinary = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const reply = vi.spyOn(client, "replyWorkspaceTopic").mockImplementation(async (request) => ({
    requestId: "reply",
    workspaceId: scope.workspaceId,
    topicKey,
    routedTo: "main",
    targetAgentId: agentId,
    error: null,
    entry: {
      ...scope,
      entryId: "quoted-reply",
      topicKey,
      rootMessageId: "a",
      routedAgentId: agentId,
      sourceMessageId: request.clientMessageId,
      text: request.text,
      role: "user_followup",
      status: "queued",
      seq: 1,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
    },
  }));
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "anchors",
    workspaceId: scope.workspaceId,
    error: null,
    entries: [],
    anchors: [
      {
        ...scope,
        topicKey,
        rootMessageId: "a",
        rootPromptText: "Topic a",
        createdAt: "2026-04-20T00:00:00.000Z",
        updatedAt: "2026-04-20T00:00:00.000Z",
      },
    ],
  });
  const settings = await mountTopicConversation(client, true, 390, false, [], {
    features: { workspaceTopicControlV1: true },
  });
  act(() => {
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      burstDraftEnabled: true,
    });
  });
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const storePart = page.getByTestId("composer-burst-store");
  const tray = page.getByTestId("composer-burst-tray");
  const send = page.getByRole("button", { name: "Send 1 part", exact: true });
  const writeUnavailable = page.getByText(i18n.t("topicWorkbench.control.writeUnavailable"));
  const ordinaryText = "Ordinary root draft";
  const quotedText = "@main Quoted draft";
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const quote = {
    kind: "quote" as const,
    id: "quote-for-topic-a",
    label: "Topic reference",
    text: "Reference from topic A",
    topicKey,
    rootMessageId: "a",
  };

  await input.fill(ordinaryText);
  await storePart.click();
  await expect.element(tray.getByText(ordinaryText, { exact: true })).toBeVisible();
  await act(async () => {
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: quotedText, attachments: [quote] },
    });
  });
  await expect
    .element(page.getByTestId("composer-quote-destination"))
    .toHaveTextContent("Reply to topic");
  await input.fill(quotedText);
  await storePart.click();
  await expect.element(tray.getByRole("button", { name: quotedText, exact: true })).toBeVisible();
  await expect.element(tray.getByText(quote.label, { exact: true })).toBeVisible();

  await act(async () => accessChange("read_only"));
  await expect.element(writeUnavailable).toBeVisible();
  const ordinaryBox = tray.getByRole("button", { name: ordinaryText, exact: true });
  await expect.element(ordinaryBox).toBeVisible();
  await send.click();
  await expect
    .element(page.getByTestId("composer-error"))
    .toHaveTextContent(i18n.t("topicWorkbench.control.targetChanged"));
  expect(reply).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
  await expect.element(tray.getByText(quote.label, { exact: true })).toBeVisible();

  await ordinaryBox.click();
  await expect.element(tray.getByText(quote.label, { exact: true })).not.toBeInTheDocument();
  await send.click();
  await vi.waitFor(() =>
    expect(ordinary).toHaveBeenCalledExactlyOnceWith(
      agentId,
      ordinaryText,
      expect.objectContaining({ messageId: expect.any(String) }),
    ),
  );
  expect(reply).not.toHaveBeenCalled();
  await expect.element(ordinaryBox).not.toBeInTheDocument();
  await expect.element(tray.getByText(quotedText, { exact: true })).toBeVisible();
  await expect.element(tray.getByText(quote.label, { exact: true })).toBeVisible();
  await expect.element(writeUnavailable).toBeVisible();

  await act(async () => accessChange("write", true));
  await expect.element(writeUnavailable).not.toBeInTheDocument();
  await send.click();
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey,
        routeMode: "main",
        text: expect.stringMatching(/> Reference from topic A\n\n@main Quoted draft$/),
      }),
    ),
  );
  await expect.element(tray.getByText(quotedText, { exact: true })).not.toBeInTheDocument();

  await act(async () => {
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "Unstaged quoted draft", attachments: [quote] },
    });
  });
  await expect
    .element(page.getByTestId("composer-quote-destination"))
    .toHaveTextContent("Reply to topic");
  await act(async () => accessChange("read_only"));
  await expect.element(input).not.toBeInTheDocument();
  expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
    text: "Unstaged quoted draft",
    attachments: [quote],
  });
  act(() => useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" }));
});

it.each(["accepted", "rejected"] as const)(
  "keeps compact drafts and attachments isolated when A is %s after switching to B",
  async (result) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const response =
      Promise.withResolvers<Awaited<ReturnType<DaemonClient["replyWorkspaceTopic"]>>>();
    const reply = vi.spyOn(client, "replyWorkspaceTopic").mockReturnValue(response.promise);
    const drafts = useDraftStore.getState();
    const draftKey = (topicKey: string) =>
      buildTopicReplyDraftKey({
        serverId,
        workspaceId: pane.workspaceId,
        agentId,
        topicKey,
      });
    for (const id of ["a", "b"]) {
      drafts.saveDraftInput({
        draftKey: draftKey(`msg:${id}`),
        draft: {
          text: `Draft ${id}`,
          attachments: [
            {
              kind: "file",
              attachment: {
                type: "uploaded_file",
                id,
                path: `/tmp/${id}.txt`,
                fileName: `${id}.txt`,
                mimeType: "text/plain",
                size: 1,
              },
            },
          ],
        },
      });
    }
    await mountTopicConversation(client, true, 390, false, [quoteAnswer]);
    await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:a"));
    await vi.waitFor(() =>
      expect(view.getByTestId("composer-file-attachment-pill").textContent).toContain("a.txt"),
    );
    await userEvent.click(page.getByRole("button", { name: "Send message", exact: true }));
    await vi.waitFor(() =>
      expect(reply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          topicKey: "msg:a",
          text: "Draft a",
          attachments: [expect.objectContaining({ id: "a" })],
        }),
      ),
    );
    if (result === "accepted") {
      const agentKey = buildTopicAgentKey(serverId, agentId);
      act(() => {
        useTopicStreamViewStore.getState().setViewMode(agentKey, "timeline");
      });
      await quoteTimelinePassage();
      expect(drafts.getDraftInput(draftKey("msg:a"))?.attachments.map(({ kind }) => kind)).toEqual([
        "file",
      ]);
      await expect
        .element(page.getByText("Wait for the current reply to finish before quoting."))
        .toBeVisible();
      act(() => {
        useTopicStreamViewStore.getState().setViewMode(agentKey, "topics");
      });
    }
    await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:b"));
    await act(async () => {
      response.resolve({
        requestId: "request",
        workspaceId: pane.workspaceId,
        topicKey: "msg:a",
        routedTo: "main",
        targetAgentId: agentId,
        entry: null,
        error: result === "rejected" ? "declined" : null,
      });
    });
    const b = drafts.getDraftInput(draftKey("msg:b"));
    expect(b?.text).toBe("Draft b");
    expect(b?.attachments).toHaveLength(1);
    expect(view.getByTestId("composer-file-attachment-pill").textContent).toContain("b.txt");
    await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:a"));
    const a = drafts.getDraftInput(draftKey("msg:a"));
    expect(a?.text ?? "").toBe(result === "accepted" ? "" : "Draft a");
    if (result === "accepted") {
      expect(view.queryByTestId("composer-file-attachment-pill")).toBeNull();
    } else {
      expect(view.getByTestId("composer-file-attachment-pill").textContent).toContain("a.txt");
    }
    for (const id of ["a", "b"])
      drafts.clearDraftInput({ draftKey: draftKey(`msg:${id}`), lifecycle: "abandoned" });
    useTopicStreamViewStore
      .getState()
      .setActiveReplyTopic(buildTopicAgentKey(serverId, agentId), null);
  },
);

const quoteAnswer = {
  kind: "assistant_message" as const,
  id: "quote-answer",
  messageId: "quote-answer",
  text: "Quote this passage and leave the rest.",
  timestamp: new Date("2026-04-20T00:01:00.000Z"),
  timelineCursor: { epoch: "browser-epoch", seq: 2 },
};

async function openSelectionMenu() {
  const row = page.getByText(quoteAnswer.text, { exact: true });
  await expect.element(row).toBeVisible();
  const element = row.element();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const text = walker.nextNode()!;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, "Quote this passage".length);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => fireEvent.contextMenu(element, { clientX: 50, clientY: 70 }));
}

async function quoteTimelinePassage() {
  await openSelectionMenu();
  const quote = page.getByTestId("assistant-selection-context-menu-quote");
  await expect.element(quote).toBeVisible();
  act(() => fireEvent.click(quote.element()));
}

it.each([
  { bothAttributed: false, destination: "Send to Main as a new conversation" },
  { bothAttributed: true, destination: "Reply to topic: Browser persistence" },
])(
  "sends a Timeline range to the displayed destination ($destination)",
  async ({ bothAttributed, destination }) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const ordinary = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
    const reply = vi.spyOn(client, "replyWorkspaceTopic").mockResolvedValue({
      requestId: "quote-reply",
      workspaceId: pane.workspaceId,
      topicKey: "msg:b",
      routedTo: "lead",
      targetAgentId: "lead",
      entry: null,
      error: null,
    });
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "quote-anchors",
      workspaceId: pane.workspaceId,
      entries: [],
      anchors: [
        {
          workspaceId: pane.workspaceId,
          mainAgentId: agentId,
          topicKey: "msg:b",
          rootMessageId: "b",
          rootPromptText: "Topic b",
          title: "Browser persistence",
          leadAgentId: "lead",
          leadTitle: "Lin",
          createdAt: "2026-04-20T00:00:00.000Z",
          updatedAt: "2026-04-20T00:00:00.000Z",
        },
      ],
      error: null,
    });

    const topic = { topicKey: "msg:b", rootMessageId: "b" };
    const first = {
      ...quoteAnswer,
      ...topic,
      turnId: "quote-range",
      text: "First result from Topic B.",
    };
    const second = {
      ...quoteAnswer,
      ...(bothAttributed ? topic : {}),
      id: "quote-second",
      messageId: "quote-second",
      turnId: first.turnId,
      timelineCursor: { ...quoteAnswer.timelineCursor, seq: 3 },
      text: "Second result in the same turn.",
    };
    await mountTopicConversation(client, true, 1000, false, [first, second]);
    await userEvent.click(page.getByTestId("topic-stream-mode-timeline"));
    await userEvent.click(page.getByRole("button", { name: "View turn details" }));
    const firstRow = page.getByText(first.text, { exact: true });
    const secondRow = page.getByText(second.text, { exact: true });
    await expect.element(firstRow).toBeVisible();
    await expect.element(secondRow).toBeVisible();
    const start = document.createTreeWalker(firstRow.element(), NodeFilter.SHOW_TEXT).nextNode()!;
    const end = document.createTreeWalker(secondRow.element(), NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, second.text.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const quotedText = selection.toString().trim();
    try {
      const quote = page.getByTestId("turn-quote-reply");
      await expect.element(quote).toBeVisible();
      act(() => {
        fireEvent.pointerDown(quote.element());
        selection.removeAllRanges();
        fireEvent.click(quote.element());
      });
      await expect
        .element(page.getByTestId("composer-quote-destination"))
        .toHaveTextContent(destination);
      if (bothAttributed) {
        await expect
          .element(page.getByTestId("composer-quote-destination"))
          .toHaveTextContent("Lead: Lin");
      }
      await page.getByRole("textbox").fill("Please compare these results.");
      await userEvent.click(page.getByRole("button", { name: "Send message", exact: true }));
      if (bothAttributed) {
        await vi.waitFor(() =>
          expect(reply).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              topicKey: "msg:b",
              rootMessageId: "b",
              text: expect.stringContaining("Please compare these results."),
            }),
          ),
        );
        expect(ordinary).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() =>
          expect(ordinary).toHaveBeenCalledExactlyOnceWith(
            agentId,
            expect.stringContaining("Please compare these results."),
            expect.any(Object),
          ),
        );
        expect(reply).not.toHaveBeenCalled();
      }
      const sentPrompt = bothAttributed
        ? reply.mock.calls[0]?.[0].text
        : ordinary.mock.calls[0]?.[1];
      expect(quotedText).toContain(first.text);
      expect(quotedText).toContain(second.text);
      expect(sentPrompt).toContain(first.text);
      expect(sentPrompt).toContain(second.text);
    } finally {
      selection.removeAllRanges();
      useDraftStore.getState().clearDraftInput({
        draftKey: buildDraftStoreKey({ serverId, agentId }),
        lifecycle: "abandoned",
      });
    }
  },
);

it.each(["ordinary", "reply", "decision"] as const)(
  "quotes a Timeline selection into the visible %s composer",
  async (kind) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const agentKey = buildTopicAgentKey(serverId, agentId);
    const target =
      kind === "ordinary"
        ? null
        : {
            topicKey: "msg:a",
            rootMessageId: "a",
            promptPreview: "Topic A",
            routeMode: "main" as const,
            ...(kind === "decision"
              ? {
                  decisionContext: {
                    kind: "task_blocking_question" as const,
                    question: "Proceed?",
                  },
                }
              : {}),
          };
    const draftKey = resolveReplyComposerDraftKey({
      serverId,
      workspaceId: pane.workspaceId,
      agentId,
      target,
    });
    const ordinaryKey = buildDraftStoreKey({ serverId, agentId });
    const drafts = useDraftStore.getState();
    drafts.saveDraftInput({
      draftKey: ordinaryKey,
      draft: { text: "Ordinary draft", attachments: [] },
    });
    try {
      await mountTopicConversation(client, true, 390, false, [quoteAnswer]);
      if (kind === "reply") {
        await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:a"));
      } else if (target) {
        act(() => {
          useTopicStreamViewStore.getState().setActiveReplyTopic(agentKey, target);
        });
      }
      // Mode selection is exercised separately; this test starts from the resulting Timeline.
      act(() => {
        useTopicStreamViewStore.getState().setViewMode(agentKey, "timeline");
      });
      await quoteTimelinePassage();
      await expect.element(page.getByTestId("composer-quote-card")).toBeVisible();
      expect(drafts.getDraftInput(draftKey)?.attachments).toEqual([
        expect.objectContaining({ kind: "quote", text: "Quote this passage" }),
      ]);
      if (kind !== "ordinary") {
        expect(drafts.getDraftInput(ordinaryKey)).toEqual({
          text: "Ordinary draft",
          attachments: [],
        });
      }
    } finally {
      window.getSelection()?.removeAllRanges();
      for (const key of new Set([draftKey, ordinaryKey])) {
        drafts.clearDraftInput({ draftKey: key, lifecycle: "abandoned" });
      }
    }
  },
);

it("keeps the side chat quote on the Main composer reached through the asTab fallback", async () => {
  const sourceAgentId = "main-source";
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const navigate = vi.mocked(navigateToWorkspace).mockReturnValue("/workspace");
  const target = {
    topicKey: "msg:source",
    routeMode: "main" as const,
    promptPreview: "Source topic",
  };
  const sourceKey = buildTopicAgentKey(serverId, sourceAgentId);
  const draftKey = resolveReplyComposerDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId: sourceAgentId,
    target,
  });
  try {
    await mountTopicConversation(client, true, 390, false, [quoteAnswer], {
      sideChatSourceId: sourceAgentId,
    });
    useTopicStreamViewStore.getState().setActiveReplyTopic(sourceKey, target);
    await quoteTimelinePassage();
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        serverId,
        workspaceId: pane.workspaceId,
        target: { kind: "agent", agentId: sourceAgentId },
        asTab: true,
      }),
    );
    expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([
      expect.objectContaining({ kind: "quote", text: "Quote this passage" }),
    ]);
    expect(
      useDraftStore.getState().getDraftInput(buildDraftStoreKey({ serverId, agentId })),
    ).toBeUndefined();
  } finally {
    navigate.mockRestore();
    window.getSelection()?.removeAllRanges();
    useTopicStreamViewStore.getState().setActiveReplyTopic(sourceKey, null);
    useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
  }
});

it("does not offer Quote in a read-only sheet without a composer", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  try {
    await mountTopicConversation(client, true, 390, false, [quoteAnswer], {
      paneHost: "sheet",
    });
    act(() => {
      useTopicStreamViewStore
        .getState()
        .setViewMode(buildTopicAgentKey(serverId, agentId), "timeline");
    });
    await openSelectionMenu();
    expect(view.queryByRole("textbox")).toBeNull();
    await expect
      .element(page.getByTestId("assistant-selection-context-menu-quote"))
      .not.toBeInTheDocument();
    await expect.element(page.getByTestId("assistant-selection-quote")).not.toBeInTheDocument();
  } finally {
    window.getSelection()?.removeAllRanges();
  }
});

it("moves a manually rejected queued decision to an editable draft without replacing a newer one", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const newGeneration = "151eb610-81ef-4fb7-bacf-335f205fb173";
  const decide = vi.spyOn(client, "decideWorkspaceTopic").mockResolvedValue({
    requestId: "stale",
    workspaceId: pane.workspaceId,
    topicKey: "msg:a",
    accepted: false,
    durableItem: null,
    task: {
      taskId: "task-a",
      title: "Topic A",
      status: "awaiting_decision",
      tier: "T1",
      participants: [],
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:02:00.000Z",
      blockingQuestion: "Should we change the rollout?",
      blockingQuestionGeneration: newGeneration,
    },
    routedTo: "none",
    targetAgentId: null,
    entry: null,
    error: "The blocking question changed.",
    errorCode: "stale_blocking_question",
  });
  const target = {
    topicKey: "msg:a",
    taskId: "task-a",
    rootMessageId: "a",
    routeMode: "main" as const,
    promptPreview: "Topic A",
    decisionContext: {
      kind: "task_blocking_question" as const,
      question: "Proceed?",
      blockingQuestionGeneration: "old",
    },
  };
  const draftKey = resolveReplyComposerDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId,
    target,
  });
  const recoveryKey = resolveReplyComposerDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId,
    target: Object.assign({}, target, { recoveryId: "old-submission" }),
  });
  const drafts = useDraftStore.getState();
  drafts.saveDraftInput({ draftKey, draft: { text: "Newer decision draft", attachments: [] } });
  try {
    await mountTopicConversation(client, true, 390, true);
    act(() => {
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: null,
        features: { workspaceTopicThreads: true, workspaceButlerV1: true },
      });
      store.setQueuedMessages(
        serverId,
        new Map([
          [
            agentId,
            [
              {
                id: "old-decision",
                text: "Old reply",
                attachments: [{ kind: "quote", id: "preserved", text: "Original context" }],
                topicReply: {
                  workspaceId: pane.workspaceId,
                  target,
                  clientMessageId: "old-submission",
                },
              },
            ],
          ],
        ]),
      );
      useTopicStreamViewStore
        .getState()
        .setActiveReplyTopic(buildTopicAgentKey(serverId, agentId), target);
    });
    await userEvent.click(page.getByRole("button", { name: "Send queued message now" }));
    await expect
      .element(page.getByRole("button", { name: "Review unsent decision" }))
      .toBeVisible();
    await expect.element(page.getByRole("textbox")).toHaveValue("Newer decision draft");
    expect(useSessionStore.getState().sessions[serverId]?.queuedMessages.get(agentId)).toEqual([]);
    await userEvent.click(page.getByRole("button", { name: "Review unsent decision" }));
    await expect.element(page.getByRole("textbox")).toHaveValue("Old reply");
    await expect
      .element(page.getByTestId("composer-quote-card"))
      .toHaveTextContent("Original context");
    await expect
      .element(page.getByTestId("compact-topic-reply-context"))
      .toHaveTextContent("Should we change the rollout?");
    await page.getByRole("textbox").fill("Edited recovery");
    await vi.waitFor(() => expect(drafts.getDraftInput(recoveryKey)?.text).toBe("Edited recovery"));
    expect(drafts.getDraftInput(draftKey)?.text).toBe("Newer decision draft");
    expect(
      useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[
        buildTopicAgentKey(serverId, agentId)
      ]?.decisionContext?.blockingQuestionGeneration,
    ).toBe(newGeneration);
    expect(decide).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        clientMessageId: "old-submission",
        expectedBlockingQuestionGeneration: "old",
      }),
    );
  } finally {
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
    drafts.clearDraftInput({ draftKey: recoveryKey, lifecycle: "abandoned" });
    useDecisionRecoveryStore
      .getState()
      .remove(buildDecisionRecoveryScope(serverId, pane.workspaceId, agentId), "old-submission");
  }
});

it("sends queued topic A and an ordinary message to their own targets while B is selected", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const sendOrdinary = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const reply = vi.spyOn(client, "replyWorkspaceTopic").mockResolvedValue({
    requestId: "request",
    workspaceId: pane.workspaceId,
    topicKey: "msg:a",
    routedTo: "main",
    targetAgentId: agentId,
    entry: null,
    error: null,
  });
  const draftKey = buildTopicReplyDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId,
    topicKey: "msg:a",
  });
  useDraftStore
    .getState()
    .saveDraftInput({ draftKey, draft: { text: "Queued for topic A", attachments: [] } });
  await mountTopicConversation(client, true, 390, true);
  await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:a"));
  await userEvent.click(page.getByRole("button", { name: "Queue message", exact: true }));
  expect(reply).not.toHaveBeenCalled();
  await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:b"));
  await userEvent.click(page.getByRole("button", { name: "Send queued message now" }));
  expect(reply).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      topicKey: "msg:a",
      rootMessageId: "a",
      text: "Queued for topic A",
      clientMessageId: expect.any(String),
    }),
  );
  expect(view.getByTestId("compact-topic-reply-context").textContent).toContain("Topic b");

  await userEvent.click(page.getByTestId("compact-topic-reply-cancel"));
  await page.getByRole("textbox").fill("Queued for the main conversation");
  await userEvent.click(page.getByRole("button", { name: "Queue message", exact: true }));
  expect(sendOrdinary).not.toHaveBeenCalled();
  await userEvent.click(page.getByTestId("topic-inline-reply-compact-msg:b"));
  await userEvent.click(page.getByRole("button", { name: "Send queued message now" }));
  await vi.waitFor(() =>
    expect(sendOrdinary).toHaveBeenCalledExactlyOnceWith(
      agentId,
      "Queued for the main conversation",
      expect.objectContaining({ activeTurnBehavior: "interrupt" }),
    ),
  );
  expect(reply).toHaveBeenCalledTimes(1);
});

it.each(["the historical report", "the composer"])(
  "keeps a new conclusion after a historical jump until the user clicks %s",
  async (clickTarget) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const clearAgentAttention = vi
      .spyOn(client, "clearAgentAttention")
      .mockResolvedValue(undefined);
    const snapshot: HostRuntimeSnapshot = {
      serverId,
      client,
      connectionStatus: "online",
      activeConnectionId: null,
      activeConnection: null,
      lastError: null,
      lastOnlineAt: null,
      agentDirectoryStatus: "ready",
      agentDirectoryError: null,
      hasEverLoadedAgentDirectory: true,
      probeByConnectionId: new Map(),
      clientGeneration: 0,
      connectionEpoch: 0,
    };
    const runtime = getHostRuntimeStore();
    const getSnapshot = runtime.getSnapshot.bind(runtime);
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === serverId ? snapshot : getSnapshot(id),
    );
    store.initializeSession(serverId, client);
    const settings = new QueryClient();
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const jumpStore = createTopicMessageJumpStore();
    const acknowledgeJump = vi.spyOn(jumpStore, "acknowledgeJump");
    const requestId = jumpStore.requestJump({
      serverId,
      agentId,
      itemId: "old-report",
      messageId: "old-report",
      epoch: null,
      seq: null,
    });
    const reportText = "A historical report from the reviewer";
    container.style.height = "620px";
    publishAgent(true);
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "user_message",
          id: "old-report",
          messageId: "old-report",
          text: reportText,
          timestamp: new Date("2026-04-20T00:00:00.000Z"),
        },
      ],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={jumpStore}>
              <ConversationPane>
                <AgentConversationPanel />
              </ConversationPane>
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      ),
    );

    await vi.waitFor(() => expect(acknowledgeJump).toHaveBeenCalledExactlyOnceWith(requestId));
    await act(async () => publishAgent(true, undefined, true));
    const input = view.getByRole("textbox");
    await act(async () => {
      input.blur();
      input.focus();
    });
    expect(document.activeElement).toBe(input);
    expect(clearAgentAttention).not.toHaveBeenCalled();

    await userEvent.click(
      clickTarget === "the composer" ? page.getByRole("textbox") : page.getByText(reportText),
    );
    expect(clearAgentAttention).toHaveBeenCalledExactlyOnceWith(agentId);
  },
);

it("gates the inbox and summarizes distinct sources from the current snapshot", () => {
  initializeSession();
  publishAgent(true, inbox);
  renderInbox();
  expect(view.queryByTestId("pending-subagent-inbox-rail")).toBeNull();

  act(() => {
    publishAgent(false, inbox);
    enableInbox();
  });
  expect(view.queryByTestId("pending-subagent-inbox")).toBeNull();

  act(() => publishAgent(true, { count: 0, items: [] }));
  expect(view.queryByTestId("pending-subagent-inbox")).toBeNull();

  act(() => publishAgent(true, inbox));
  expect(view.getByText("2 pending reports")).toBeTruthy();
  expect(view.getByText("Reviewer, subagent…")).toBeTruthy();

  act(() =>
    publishAgent(true, {
      count: 6,
      items: [
        { agentId: "reviewer", title: "Outdated title", event: "finished" },
        { agentId: "reviewer", title: "  Reviewer  ", event: "finished" },
        { agentId: "subagent-1234567890", event: "finished" },
        { agentId: "other", serverId: "remote", title: "Remote", event: "finished" },
        { agentId: "other", title: "Local", event: "finished" },
        { agentId: "writer", event: "finished" },
      ],
    }),
  );
  expect(view.getByText("6 pending reports")).toBeTruthy();
  expect(
    view.getByText("Reviewer, subagent…, Remote +2", { normalizer: (text: string) => text }),
  ).toBeTruthy();
  act(() => publishAgent(true));
  expect(view.queryByTestId("pending-subagent-inbox-rail")).toBeNull();
});

it("retains the pending request and retry error while the inbox is hidden", async () => {
  const rejected = Promise.withResolvers<void>();
  const retried = Promise.withResolvers<void>();
  const flushAgentInbox = vi
    .fn<DaemonClient["flushAgentInbox"]>()
    .mockReturnValueOnce(rejected.promise)
    .mockReturnValueOnce(retried.promise);
  initializeSession(flushAgentInbox);
  enableInbox();
  publishAgent(true, inbox);
  renderInbox();

  const button = view.getByRole("button", { name: "Summarize now" });
  act(() => {
    button.click();
    button.click();
  });
  expect(flushAgentInbox).toHaveBeenCalledExactlyOnceWith(agentId);
  expect(view.getByRole("button", { name: "Summarizing…" })).toHaveProperty("disabled", true);

  renderInbox(true);
  expect(view.queryByTestId("pending-subagent-inbox-rail")).toBeNull();
  renderInbox();
  const summarizing = view.getByRole("button", { name: "Summarizing…" });
  expect(summarizing).toHaveProperty("disabled", true);
  act(() => summarizing.click());
  expect(flushAgentInbox).toHaveBeenCalledExactlyOnceWith(agentId);

  await act(async () => rejected.reject(new Error("Connection lost")));
  const alert = view.getByRole("alert");
  expect(alert.textContent).toContain("Retry");
  expect(getComputedStyle(alert).getPropertyValue("-webkit-line-clamp")).toBe("2");
  renderInbox(true);
  expect(view.queryByRole("alert")).toBeNull();
  renderInbox();
  expect(view.getByRole("alert").textContent).toContain("Retry");

  const retry = view.getByRole("button", { name: "Summarize now" });
  expect(retry).toHaveProperty("disabled", false);
  act(() => retry.click());
  expect(flushAgentInbox).toHaveBeenCalledTimes(2);
  expect(view.queryByRole("alert")).toBeNull();
  await act(async () => retried.resolve());
  expect(view.getByRole("button", { name: "Summarize now" })).toHaveProperty("disabled", false);
});

function expectColumnsToAlign(card: HTMLElement, reference: HTMLElement) {
  const bounds = card.getBoundingClientRect();
  const expected = reference.getBoundingClientRect();
  expect(bounds.left).toBeCloseTo(expected.left);
  expect(bounds.right).toBeCloseTo(expected.right);
  expect(bounds.width).toBeCloseTo(expected.width);
}

function createDecisionReminderClient(requestId: string) {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  vi.spyOn(client, "listWorkspaceTasks").mockResolvedValue([]);
  vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list",
    items: [
      {
        workspaceId: pane.workspaceId,
        requestId,
        sourceAgentId: agentId,
        sourceTurnId: "turn",
        kind: "decision",
        status: "pending",
        revision: 0,
        title: "Review the decision",
        createdAt: "2026-04-20T00:00:00.000Z",
        evidence: [{ type: "file", path: "decision.md", fingerprint: "saved" }],
      },
    ],
    nextCursor: null,
    error: null,
  });
  return client;
}

const reminderFeatures = { workspaceDurableItemsV1: true, workspaceTaskLedger: true };

it("aligns topic cards, decisions, tracks and composer while reserving the timeline outline gutter", async () => {
  const width = 1320;
  await mountTopicConversation(
    createDecisionReminderClient("wide-decision"),
    true,
    width,
    false,
    [],
    { chatOutline: true, features: reminderFeatures },
  );

  const railSelector = '[data-chat-rail-lane="true"]';
  const topicCard = () => view.getByTestId("topic-thread-card-msg:a");
  const tracks = () => view.getByTestId("composer-track-scroll");
  const decision = await view.findByTestId("durable-item-card");
  const decisionRail = view.getByTestId("agent-durable-items-rail");
  expect(view.getByTestId("workspace-task-ledger")).toBeTruthy();
  const composerRail = () => {
    const input: HTMLElement = view.getByRole("textbox", { name: "Message agent..." });
    return input.closest<HTMLElement>(railSelector)!;
  };
  const expectTopicColumns = (expectedWidth: number) => {
    const card = topicCard();
    const rail = composerRail();
    expect(rail.closest('[data-chat-rail-active="true"]')).toBeNull();
    expect(getComputedStyle(rail).paddingLeft).toBe("16px");
    expect(getComputedStyle(tracks().closest(railSelector)!).paddingLeft).toBe("16px");
    expectColumnsToAlign(card, rail.firstElementChild as HTMLElement);
    expectColumnsToAlign(card, tracks().closest(railSelector)!.firstElementChild as HTMLElement);
    expectColumnsToAlign(decision, card);
    expect(card.getBoundingClientRect().width).toBeCloseTo(expectedWidth);
  };
  const expectTracksBelowTopicViewport = () => {
    const topicViewport = view.getByTestId("topic-stream-list").getBoundingClientRect();
    const tracksRow = view.getByTestId("agent-tracks-row").getBoundingClientRect();
    expect(topicViewport.bottom).toBeLessThanOrEqual(tracksRow.top);
    expect(tracks().getBoundingClientRect().bottom).toBeLessThanOrEqual(tracksRow.bottom);
  };

  expect(decisionRail.matches(railSelector)).toBe(true);
  expectTracksBelowTopicViewport();
  expectTopicColumns(DEFAULT_CONTENT_MAX_WIDTH);
  await userEvent.click(page.getByTestId("topic-stream-mode-timeline"));
  await vi.waitFor(() => {
    expect(view.queryByTestId("topic-stream-list")).toBeNull();
    expect(getComputedStyle(composerRail()).paddingLeft).toBe(
      `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
    );
    expect(getComputedStyle(tracks().closest(railSelector)!).paddingLeft).toBe(
      `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
    );
    expect(getComputedStyle(decisionRail).paddingLeft).toBe(`${16 + CHAT_OUTLINE_GUTTER_INSET}px`);
    expectColumnsToAlign(decision, composerRail().firstElementChild as HTMLElement);
  });

  await userEvent.click(page.getByTestId("topic-stream-mode-topics"));
  container.style.width = "420px";
  await vi.waitFor(() => expectTopicColumns(420 - 32));

  container.style.width = `${width}px`;
  container.style.setProperty("--test-content-max-width", "1200px");
  await vi.waitFor(() => expectTopicColumns(1200));
  container.style.setProperty("--test-content-max-width", "100%");
  await vi.waitFor(() => expectTopicColumns(width - 32));
  await userEvent.click(page.getByRole("button", { name: "Dismiss reminder" }));
  expect(view.queryByTestId("agent-durable-items-rail")).toBeNull();
  expectTracksBelowTopicViewport();
});

it("keeps standalone decisions visible and opens the compact task ledger above the composer", async () => {
  await mountTopicConversation(
    createDecisionReminderClient("compact-decision"),
    true,
    390,
    false,
    [],
    { features: reminderFeatures },
  );
  const decision = await view.findByTestId("durable-item-card");
  expect(view.getByTestId("workspace-task-ledger")).toBeTruthy();
  const textbox = view.getByRole("textbox", { name: "Message agent..." });
  const composerColumn = textbox.closest('[data-chat-rail-lane="true"]')!.firstElementChild!;
  expectColumnsToAlign(decision, composerColumn as HTMLElement);
  await userEvent.click(page.getByTestId("workspace-task-ledger"));
  await expect.element(page.getByText(i18n.t("workspaceTaskLedger.empty"))).toBeVisible();
});

it("aligns to the shared chat column with and without the outline gutter", async () => {
  initializeSession();
  enableInbox({ outline: true });
  const title = "A report from an agent with a title that is too long for the available space";
  publishAgent(true, { count: 1, items: [{ agentId: "reviewer", title, event: "finished" }] });
  const settings = new QueryClient();
  settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_APP_SETTINGS,
    chatOutlineEnabled: true,
  });
  // Just above the outline threshold, the reserved gutter shifts the column off center.
  container.style.width = `${CHAT_OUTLINE_MIN_PANEL_WIDTH + 2}px`;
  await act(async () =>
    root.render(
      <QueryClientProvider client={settings}>
        <ToastProvider>
          <ChatColumnRailSurface serverId={serverId}>
            <View style={styles.referenceRail} dataSet={CHAT_COLUMN_RAIL_DATASET}>
              <View style={styles.referenceCard} testID="reference-card" />
            </View>
            <PendingSubagentInboxBar serverId={serverId} agentId={agentId} />
          </ChatColumnRailSurface>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );
  try {
    const rail = view.getByTestId("pending-subagent-inbox-rail");
    const card = view.getByTestId("pending-subagent-inbox");
    const reference = view.getByTestId("reference-card");
    const surface = rail.parentElement;
    const railStyle = getComputedStyle(rail);
    const cardStyle = getComputedStyle(card);
    expect(surface?.getAttribute("data-chat-rail-active")).toBe("true");
    expect(rail.getAttribute("data-chat-rail-lane")).toBe("true");
    expect(rail.contains(card)).toBe(true);
    expect(railStyle.alignItems).toBe("center");
    const expectedWideGutter = 16 + CHAT_OUTLINE_GUTTER_INSET;
    expect(railStyle.paddingLeft).toBe(`${expectedWideGutter}px`);
    expect(parseFloat(railStyle.paddingRight)).toBeLessThan(expectedWideGutter);
    expect(cardStyle.flexDirection).toBe("row");
    expect(cardStyle.borderTopLeftRadius).toBe("12px");
    expect(cardStyle.borderTopWidth).toBe("1px");
    expect(cardStyle.backgroundColor).toBe("rgb(250, 250, 250)");
    expect(card.getBoundingClientRect().width).toBeCloseTo(DEFAULT_CONTENT_MAX_WIDTH);
    expectColumnsToAlign(card, reference);

    container.style.width = "420px";
    await vi.waitFor(() => expect(surface?.hasAttribute("data-chat-rail-active")).toBe(false));
    const narrowRailRect = rail.getBoundingClientRect();
    const narrowCardRect = card.getBoundingClientRect();
    expect(narrowCardRect.left - narrowRailRect.left).toBeCloseTo(16);
    expect(narrowRailRect.right - narrowCardRect.right).toBeCloseTo(16);
    expectColumnsToAlign(card, reference);

    container.style.width = "280px";
    expectColumnsToAlign(card, reference);
    const sources = view.getByText(title);
    const pendingLabel = view.getByText("1 pending reports");
    const button = view.getByRole("button", { name: "Summarize now" });
    const label = within(button).getByText("Summarize now");
    expect(sources.clientWidth).toBeGreaterThan(0);
    expect(sources.scrollWidth).toBeGreaterThan(sources.clientWidth);
    expect(getComputedStyle(sources).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(pendingLabel).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(pendingLabel).whiteSpace).toBe("nowrap");
    const buttonStyle = getComputedStyle(button);
    expect(buttonStyle.flexShrink).toBe("0");
    expect(buttonStyle.backgroundColor).toBe("rgb(228, 228, 231)");
    expect(buttonStyle.paddingLeft).toBe("12px");
    expect(getComputedStyle(label).whiteSpace).toBe("nowrap");
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(button.getBoundingClientRect().right).toBeLessThan(card.getBoundingClientRect().right);
    expect(card.getBoundingClientRect().right).toBeLessThan(
      container.getBoundingClientRect().right,
    );
  } finally {
    settings.clear();
  }
});

const styles = StyleSheet.create((theme) => ({
  referenceRail: {
    width: "100%",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
  },
  referenceCard: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
}));

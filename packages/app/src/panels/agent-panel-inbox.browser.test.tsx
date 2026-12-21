import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { createPaseoApi } from "@getpaseo/client";
import {
  DaemonClient,
  DaemonConnectionError,
  MainControlAutopilotRequestError,
} from "@getpaseo/client/internal/daemon-client";
import type { PluginComposerPillContribution } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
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
  MainControlAutopilotState,
  PendingSubagentInbox,
  ServerInfoStatusPayload,
  WorkspaceDurableItem,
} from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, within } from "@testing-library/dom";
import React, { act, type ReactNode, useCallback, useLayoutEffect, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Ellipsis } from "lucide-react-native";
import { View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CHAT_OUTLINE_GUTTER_INSET } from "@/agent-stream/chat-outline/geometry";
import { CONCLUSION_PREVIEW_HEIGHT } from "@/agent-stream/conclusion-preview";
import {
  SubagentReportsMenuItem,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "@/agent-stream/subagent-reports";
import { createQuoteAttachment } from "@/attachments/quote";
import { TOPIC_VIEWPORT_AUTO_READ_MS } from "@/agent-stream/topic-card/use-topic-viewport-read";
import { RetainedPanel } from "@/components/retained-panel";
import {
  usePublishSidebarUnreadWorkspaces,
  useSidebarActionableWorkspacesStore,
  useSidebarUnreadConclusions,
} from "@/components/sidebar/sidebar-actionable-workspaces";
import { selectSidebarUnreadConclusions } from "@/components/sidebar/sidebar-unread-conclusions";
import { queryClient as appQueryClient } from "@/data/query-client";
import {
  selectMacDockBadgeCount,
  selectMacDockBadgeWorkspaceKeys,
} from "@/utils/desktop-badge-state";
import {
  ComposerEditingScope,
  ComposerEditingSessionsProvider,
  WorkspaceComposerEditingSessionsProvider,
  useComposerEditingSession,
  type ComposerEditingSession,
} from "@/composer/editing-session";
import { applyWorkspaceTasksUpdateToCache } from "@/composer/workspace-task-ledger/query";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import {
  WorkspaceAutopilotProvider,
  WorkspaceAutopilotStatus,
  WorkspaceAutopilotDefaultMenuItem,
} from "@/panels/main-control-autopilot";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { pluginButtonStore } from "@/plugins/buttons/store";
import type { InstalledPlugin } from "@/plugins/types";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane/host";
import {
  buildDecisionRecoveryScope,
  buildLegacyDecisionRecoveryDraftKey,
  flushDraftPersistStorage,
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
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  collectAllTabs,
  findPaneById,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import {
  navigateToWorkspace,
  useWorkspaceNavigationOwner,
} from "@/stores/navigation-active-workspace-store";
import {
  navigateToWorkspace as applyWorkspaceNavigation,
  type WorkspaceNavigationFocus,
  type WorkspaceNavigationOwner,
} from "@/stores/navigation-active-workspace-store/navigation";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import {
  createTopicMessageJumpStore,
  TopicMessageJumpProvider,
} from "@/agent-stream/topic-message-jump-store";
import {
  WorkspaceHeaderMenuDesktop,
  WorkspaceHeaderMenuMobile,
  type WorkspaceHeaderMenuMobileProps,
  type WorkspaceHeaderWorkspaceActions,
} from "@/screens/workspace/workspace-header-menu";
import { WorkspaceAutopilotAuthorization } from "@/screens/workspace/workspace-autopilot-authorization";
import { TodoEditorSheet } from "@/todos/todo-editor-sheet";
import { applyTopicReadSnapshotToCache, workspaceTopicReadQueryKey } from "@/topic-read/queries";
import {
  createSessionAgentStreamReducerQueue,
  type AgentStreamReducerEvent,
} from "@/timeline/session-stream-reducers";
import { hydrateStreamState, type StreamItem } from "@/types/stream";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { AgentConversationPanel, WorkspaceEntryReadProvider } from "./agent-panel";

vi.mock("@/stores/navigation-active-workspace-store", { spy: true });

// The default Vitest config stubs Gorhom. The isolated browser config can run with the real sheet.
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

const TestNavigationOwnerContext = React.createContext<WorkspaceNavigationOwner | null>(null);

function ConversationShell({
  children,
  navigationFocus,
}: {
  children: ReactNode;
  navigationFocus?: WorkspaceNavigationFocus;
}) {
  const [defaultNavigation] = React.useState(createTestWorkspaceNavigation);
  const owner = useWorkspaceNavigationOwner(navigationFocus ?? defaultNavigation.focus);
  const content = (
    <TestNavigationOwnerContext.Provider value={owner}>
      {children}
    </TestNavigationOwnerContext.Provider>
  );
  return (
    <SafeAreaInsetsContext.Provider value={insets}>
      <ToastProvider>
        <CommandCenterProvider>
          <KeyboardActionDispatcherProvider>
            <PortalProvider>
              <BottomSheetModalProvider>
                <MobilePanelsProvider>{content}</MobilePanelsProvider>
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
  paneFocusValue = paneFocus,
}: {
  children: ReactNode;
  paneHost?: PaneContextValue["host"];
  paneValue?: PaneContextValue;
  paneFocusValue?: ReturnType<typeof createPaneFocusContextValue>;
}) {
  return (
    <PaneProvider value={paneValue}>
      <PaneFocusProvider value={paneFocusValue}>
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
  const tab = useWorkspaceLayoutStore(selectFocusedConversation);
  const paneValue = useMemo(
    () =>
      tab?.target.kind === "agent" && tab.target.agentId !== agentId
        ? {
            ...pane,
            tabId: tab.tabId,
            target: tab.target,
            host:
              useWorkspaceLayoutStore.getState().getTabDestination(topicWorkspaceKey!, tab.tabId)
                ?.kind === "sheet"
                ? ("sheet" as const)
                : ("main" as const),
          }
        : null,
    [tab],
  );
  if (!paneValue) return children;
  return (
    <ConversationPane paneValue={paneValue}>
      <AgentConversationPanel key={paneValue.tabId} />
    </ConversationPane>
  );
}

function selectFocusedConversation(state: ReturnType<typeof useWorkspaceLayoutStore.getState>) {
  const workspaceKey = topicWorkspaceKey!;
  const sheet = state.sheetsByWorkspace[workspaceKey]?.at(-1);
  if (sheet) return sheet.tab;
  const layout = state.layoutByWorkspace[workspaceKey];
  if (!layout) return undefined;
  const focusedPane = findPaneById(layout.root, layout.focusedPaneId);
  return collectAllTabs(layout.root).find(({ tabId }) => tabId === focusedPane?.focusedTabId);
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

function seedConversationWorkspace(
  conversation?: "subagent" | "main",
  workspaceKind?: WorkspaceDescriptor["workspaceKind"],
  legacyWorkspace = false,
  purpose?: WorkspaceDescriptor["purpose"],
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
  if (conversation && !workspaceKind) return;
  store.mergeWorkspaces(serverId, [
    {
      id: pane.workspaceId,
      projectId: "project",
      projectDisplayName: "Repo",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: workspaceKind && workspaceKind !== "directory" ? "git" : "directory",
      workspaceKind: workspaceKind ?? "directory",
      purpose,
      name: "Workspace",
      createdAt: null,
      lastUserMessageAt: null,
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
      ...(legacyWorkspace || conversation
        ? {}
        : { topic: { revision: 1, summary: null, hideFromModel: false, mainAgentId: agentId } }),
    },
  ]);
}

function CaptureComposerSession({
  capture,
}: {
  capture: (session: ComposerEditingSession) => void;
}) {
  const session = useComposerEditingSession("chat");
  useLayoutEffect(() => capture(session), [capture, session]);
  return null;
}

function TestAgentConversationPanel({
  capture,
}: {
  capture?: (session: ComposerEditingSession) => void;
}) {
  if (!capture) return <AgentConversationPanel />;
  return (
    <ComposerEditingSessionsProvider>
      <WorkspaceComposerEditingSessionsProvider
        workspaceKey={pane.workspaceId}
        tabIds={[pane.tabId]}
      >
        <ComposerEditingScope tabId={pane.tabId} targetKey={agentId}>
          <CaptureComposerSession capture={capture} />
          <AgentConversationPanel />
        </ComposerEditingScope>
      </WorkspaceComposerEditingSessionsProvider>
    </ComposerEditingSessionsProvider>
  );
}

const conversationHeaderStyle = { flexDirection: "row", justifyContent: "flex-end" } as const;
const workspaceActionsLabel = "Workspace actions";

const testWorkspaceActions = {
  currentBranchName: null,
  showWorkspaceSetup: false,
  importAgentDisabled: true,
  copyPathDisabled: true,
  onOpenImportSheet: noop,
  onCopyWorkspacePath: noop,
  onCopyBranchName: noop,
  onOpenSetupTab: noop,
} satisfies WorkspaceHeaderWorkspaceActions;

const testWorkspaceScripts: WorkspaceHeaderMenuMobileProps["scripts"] = {
  scripts: [],
  liveTerminalIds: [],
  actions: {
    start: noop,
    stop: noop,
    restart: noop,
    copyUrl: noop,
    selectRoute: noop,
    resolveLinks: () => ({ selected: null, targets: [] }),
    isStartPending: false,
    isStopPending: false,
  },
  onViewTerminal: noop,
  onOpenUrlInBrowserTab: noop,
};

function TestWorkspaceTodosMenu({
  compact,
  onRevealMainAgent,
}: {
  compact: boolean;
  onRevealMainAgent: (id: string) => void;
}) {
  const todos = useMemo(
    () => ({ serverId, workspaceId: pane.workspaceId, mainAgentId: agentId, onRevealMainAgent }),
    [onRevealMainAgent],
  );
  return compact ? (
    <WorkspaceHeaderMenuMobile
      {...testWorkspaceActions}
      normalizedServerId={serverId}
      normalizedWorkspaceId={pane.workspaceId}
      showCreateBrowserTab={false}
      createTerminalDisabled
      onCreateTerminalWithProfile={noop}
      onCreateBrowser={noop}
      scripts={testWorkspaceScripts}
      todos={todos}
    />
  ) : (
    <WorkspaceHeaderMenuDesktop {...testWorkspaceActions} todos={todos} />
  );
}

function TestConversationHeader({
  compact,
  showAutopilot,
  onRevealTodoMainAgent,
}: {
  compact: boolean;
  showAutopilot: boolean;
  onRevealTodoMainAgent?: (id: string) => void;
}) {
  if (!showAutopilot && !onRevealTodoMainAgent) return null;
  return (
    <View style={conversationHeaderStyle}>
      {showAutopilot ? (
        <>
          <WorkspaceAutopilotStatus compact={compact} />
          <DropdownMenu>
            <ToolbarButton
              kind="menu"
              label={workspaceActionsLabel}
              testID="test-workspace-actions"
            >
              <Ellipsis size={16} />
            </ToolbarButton>
            <DropdownMenuContent>
              <WorkspaceAutopilotDefaultMenuItem />
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : null}
      {onRevealTodoMainAgent ? (
        <TestWorkspaceTodosMenu compact={compact} onRevealMainAgent={onRevealTodoMainAgent} />
      ) : null}
    </View>
  );
}

function revealTestMainAgent(id: string) {
  return id === agentId;
}

function createTestWorkspaceNavigation() {
  let current: ActiveWorkspaceSelection | null = { serverId, workspaceId: pane.workspaceId };
  const listeners = new Set<() => void>();
  const focus: WorkspaceNavigationFocus = {
    getSelection: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    focus,
    changeRoute(next: ActiveWorkspaceSelection | null) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

interface TestWorkspaceAuthorizationOptions {
  topicKey?: string;
  navigationFocus?: WorkspaceNavigationFocus;
}

function TestWorkspaceAuthorization({ topicKey }: TestWorkspaceAuthorizationOptions) {
  const owner = React.useContext(TestNavigationOwnerContext)!;
  const [open, setOpen] = React.useState(false);
  const openList = useCallback(() => setOpen(true), []);
  const closeList = useCallback(() => setOpen(false), []);
  return (
    <>
      <Button onPress={openList}>Open workspace authorizations</Button>
      {open ? (
        <WorkspaceAutopilotAuthorization
          serverId={serverId}
          workspaceId={pane.workspaceId}
          mainAgentId={agentId}
          topicKey={topicKey}
          navigationFocus={owner}
          close={closeList}
          revealMainAgent={revealTestMainAgent}
        />
      ) : null}
    </>
  );
}

type CaptureHostConnection = (
  setStatus: (status: HostRuntimeSnapshot["connectionStatus"]) => void,
) => void;

function mockConversationHost(client: DaemonClient, capture?: CaptureHostConnection) {
  let snapshot: HostRuntimeSnapshot = {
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
  if (capture) {
    const listeners = new Set<() => void>();
    const subscribe = runtime.subscribe.bind(runtime);
    vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
      if (id !== serverId) return subscribe(id, listener);
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    capture((connectionStatus) => {
      snapshot = { ...snapshot, connectionStatus };
      for (const listener of listeners) listener();
    });
  }
}

async function activateCompactTopicReply(
  topicKey: string,
  rootMessageId: string,
  promptPreview: string,
  routeMode: "auto" | "main" = "auto",
) {
  await act(async () => {
    useTopicStreamViewStore.getState().setActiveReplyTopic(buildTopicAgentKey(serverId, agentId), {
      topicKey,
      rootMessageId,
      promptPreview,
      routeMode,
    });
  });
}

function topicMountTestId(options: {
  sideChatSourceId?: string;
  rewindRecovery?: "subagent" | "main";
}) {
  if (options.sideChatSourceId || options.rewindRecovery === "subagent") return "assistant-message";
  return "agent-chat-scroll";
}

async function mountTopicConversation(
  client: DaemonClient,
  hasTopics: boolean,
  width: number,
  queueWhenRunning = false,
  additionalTopicItems: StreamItem[] = [],
  options: {
    paneHost?: PaneContextValue["host"];
    sideChatSourceId?: string;
    rewindRecovery?: "subagent" | "main";
    workspaceKind?: WorkspaceDescriptor["workspaceKind"];
    workspacePurpose?: WorkspaceDescriptor["purpose"];
    chatOutline?: boolean;
    features?: ServerInfoStatusPayload["features"];
    sameTopicPrompt?: string;
    captureEditingSession?: (session: ComposerEditingSession) => void;
    renderOpenedSpecialist?: boolean;
    jumpStore?: ReturnType<typeof createTopicMessageJumpStore>;
    onRevealTodoMainAgent?: (id: string) => void;
    legacyWorkspace?: boolean;
    omitWorkspaceDescriptor?: boolean;
    captureHostConnection?: CaptureHostConnection;
    authorization?: TestWorkspaceAuthorizationOptions;
    lastPromptTurnId?: string;
    initialTasks?: Awaited<ReturnType<DaemonClient["listWorkspaceTasks"]>>;
    height?: number;
    renderTabs?: (conversation: ReactNode) => ReactNode;
  } = {},
) {
  compactTestLayout = width < 600;
  await page.viewport(width, options.height ?? 760);
  container.style.width = `${width}px`;
  container.style.height = `${options.height ? options.height - 72 : 640}px`;
  if (options.height) {
    container.style.display = "flex";
    container.style.flexDirection = "column";
  }
  mockConversationHost(client, options.captureHostConnection);
  store.initializeSession(serverId, client);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: {
      workspaceTopicReadState: true,
      workspaceTopicThreads: true,
      subagentReportKinds: true,
      rewindPendingFiles: Boolean(options.rewindRecovery),
      agentTimelinePromptIndex: Boolean(options.chatOutline),
      ...options.features,
    },
  });
  publishAgent(
    options.rewindRecovery !== "subagent",
    undefined,
    false,
    pane.workspaceId,
    queueWhenRunning ? "running" : "idle",
  );
  if (!options.omitWorkspaceDescriptor) {
    seedConversationWorkspace(
      options.rewindRecovery,
      options.workspaceKind,
      options.legacyWorkspace,
      options.workspacePurpose,
    );
  }
  if (options.sideChatSourceId) {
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
  store.applyAgentTimelineResponseState(serverId, agentId, {
    items: [
      ...(hasTopics
        ? ["a", "b"].map((id, index) => ({
            kind: "user_message" as const,
            id,
            messageId: id,
            turnId: id === "b" ? options.lastPromptTurnId : undefined,
            text: options.sameTopicPrompt ?? `Topic ${id}`,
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
  if (options.initialTasks) {
    applyWorkspaceTasksUpdateToCache(settings, serverId, {
      workspaceId: pane.workspaceId,
      tasks: options.initialTasks,
    });
  }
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
    ...(options.chatOutline ? { chatOutlineEnabled: true } : {}),
  });
  const showAutopilot = !options.legacyWorkspace && Boolean(options.features?.mainControlAutopilot);
  await act(async () =>
    root.render(
      <QueryClientProvider client={settings}>
        <ConversationShell navigationFocus={options.authorization?.navigationFocus}>
          <TopicMessageJumpProvider store={options.jumpStore ?? createTopicMessageJumpStore()}>
            <WorkspaceAutopilotProvider
              serverId={serverId}
              workspaceId={pane.workspaceId}
              mainAgentId={agentId}
              enabled={showAutopilot}
            >
              <TopicConversationNavigation showSpecialist={options.renderOpenedSpecialist}>
                <ConversationPane paneHost={options.paneHost}>
                  <TestConversationHeader
                    compact={width < 600}
                    showAutopilot={showAutopilot}
                    onRevealTodoMainAgent={options.onRevealTodoMainAgent}
                  />
                  {options.authorization ? (
                    <TestWorkspaceAuthorization {...options.authorization} />
                  ) : null}
                  {options.renderTabs ? (
                    options.renderTabs(<TestAgentConversationPanel />)
                  ) : (
                    <TestAgentConversationPanel capture={options.captureEditingSession} />
                  )}
                </ConversationPane>
              </TopicConversationNavigation>
              {options.onRevealTodoMainAgent ? <TodoEditorSheet /> : null}
            </WorkspaceAutopilotProvider>
          </TopicMessageJumpProvider>
        </ConversationShell>
      </QueryClientProvider>,
    ),
  );
  const streamTestId = topicMountTestId(options);
  await vi.waitFor(() => expect(view.getAllByTestId(streamTestId)).not.toHaveLength(0));
  return settings;
}

it.each([
  ["workspace Main Control", {}],
  ["project Main Control", { workspacePurpose: "project-main" }],
  ["Paseo subagent", { rewindRecovery: "subagent" }],
] as const)(
  "renders completed conclusions without a height preview in %s",
  async (_label, options) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    await mountTopicConversation(
      client,
      false,
      1000,
      false,
      [
        {
          kind: "assistant_message",
          id: "main-conclusion",
          text: `${`${"Completed checklist item. ".repeat(45)}\n\n`.repeat(30)}End of conclusion.`,
          timestamp: new Date("2026-04-20T00:00:05.000Z"),
        },
      ],
      { legacyWorkspace: true, ...options },
    );

    const conclusionTail = page.getByText("End of conclusion.", { exact: true });
    const showMore = page.getByTestId("assistant-message-show-more");
    if ("rewindRecovery" in options) {
      await expect.element(showMore).toHaveTextContent("Show more");
      await expect.element(conclusionTail).not.toBeInTheDocument();
    } else {
      await expect.element(conclusionTail).toBeVisible();
      await expect.element(showMore).not.toBeInTheDocument();
    }
    expect(view.getByTestId("assistant-message").getBoundingClientRect().height).toBeGreaterThan(
      CONCLUSION_PREVIEW_HEIGHT,
    );
    expect(view.queryByTestId("conclusion-preview-toggle")).toBeNull();
    expect(view.queryByTestId("conclusion-preview")).toBeNull();
  },
);

function registerComposerPill(
  client: DaemonClient,
  title: string,
  options: Pick<
    PluginComposerPillContribution,
    "position" | "scope" | "requiresComposerSubmission"
  > & { button?: Pick<PluginComposerPillContribution["button"], "label" | "disabled"> } = {},
  onPress: () => void | Promise<void> = noop,
) {
  const lifetime = new AbortController();
  const translations = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => noop,
  });
  const queryClient = new QueryClient();
  const { button, ...placement } = options;
  pluginButtonStore.addComposerPill(
    {
      id: "test-composer-pills",
      serverId,
      lifetime,
      i18n: translations,
      queryClient,
      paseo: createPaseoApi(client),
    } as InstalledPlugin,
    {
      ...placement,
      id: title.toLowerCase().replaceAll(" ", "-"),
      workspaceId: pane.workspaceId,
      agentId,
      button: { ...button, title, icon: () => null, behavior: { kind: "action", onPress } },
    },
  );
  return () => {
    act(() => lifetime.abort());
    translations.dispose();
    queryClient.clear();
  };
}

it.each(["main", "sheet"] as const)(
  "orders composer pills around the optional diff and honors main-control scope in the %s pane",
  async (paneHost) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const disposeDefault = registerComposerPill(client, "Default pill");
    const disposeScoped = registerComposerPill(client, "Scoped pill", {
      scope: "editable-main-control",
    });
    const disposeAfter = registerComposerPill(client, "After diff", { position: "after-diff" });
    try {
      await mountTopicConversation(client, true, 1000, false, [], { paneHost });
      const track = page.getByTestId("composer-track-scroll");
      const defaultPill = track.getByRole("button", { name: "Default pill" });
      const afterDiff = track.getByRole("button", { name: "After diff" });
      const scopedPill = track.getByRole("button", { name: "Scoped pill" });
      const diffPill = track.getByTestId("composer-diff-stat-pill");
      await expect.element(defaultPill).toBeVisible();
      await expect.element(afterDiff).toBeVisible();
      await expect.element(diffPill).not.toBeInTheDocument();
      if (paneHost === "sheet") {
        await expect.element(scopedPill).not.toBeInTheDocument();
        return;
      }
      await expect.element(scopedPill).toBeVisible();

      const workspace = selectWorkspace(useSessionStore.getState(), serverId, pane.workspaceId)!;
      await act(async () =>
        store.mergeWorkspaces(serverId, [
          { ...workspace, diffStat: { additions: 1, deletions: 2 } },
        ]),
      );
      await expect.element(diffPill).toBeVisible();
      expect(defaultPill.element().nextElementSibling).toBe(scopedPill.element());
      expect(scopedPill.element().nextElementSibling).toBe(diffPill.element());
      expect(diffPill.element().nextElementSibling).toBe(afterDiff.element());

      await act(async () => publishAgent(false, undefined, false, pane.workspaceId));
      await expect.element(scopedPill).not.toBeInTheDocument();
      await expect.element(afterDiff).toBeVisible();
    } finally {
      disposeAfter();
      disposeScoped();
      disposeDefault();
    }
  },
);

it("keeps a scoped composer pill visible and disabled offline, then reenables it after reconnect", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const onPress = vi.fn();
  const disposeDefault = registerComposerPill(client, "Default pill");
  const disposeScoped = registerComposerPill(
    client,
    "Scoped pill",
    { scope: "editable-main-control" },
    onPress,
  );
  let setStatus = (_status: HostRuntimeSnapshot["connectionStatus"]) => {};
  try {
    await mountTopicConversation(client, true, 1000, false, [], {
      captureHostConnection: (set) => {
        setStatus = set;
      },
    });
    const scopedPill = page.getByRole("button", { name: "Scoped pill" });
    await expect.element(scopedPill).toBeEnabled();
    act(() => setStatus("offline"));
    await expect.element(scopedPill).toBeVisible();
    await expect.element(scopedPill).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Default pill" })).toBeEnabled();
    await scopedPill.hover();
    await expect.element(page.getByRole("tooltip")).toHaveTextContent("Host is not connected");
    expect(onPress).not.toHaveBeenCalled();

    act(() => setStatus("online"));
    await expect.element(scopedPill).toBeEnabled();
    await scopedPill.click();
    expect(onPress).toHaveBeenCalledOnce();
  } finally {
    disposeScoped();
    disposeDefault();
  }
});

it("shows why scoped composer pills are disabled on tap in a narrow chat", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const onPress = vi.fn();
  const title = "Upgrade the host to send this prompt";
  const dispose = registerComposerPill(
    client,
    title,
    {
      scope: "editable-main-control",
      button: { label: "A pinned prompt with a label long enough to truncate", disabled: true },
    },
    onPress,
  );
  let setStatus = (_status: HostRuntimeSnapshot["connectionStatus"]) => {};
  try {
    await mountTopicConversation(client, true, 390, false, [], {
      captureHostConnection: (set) => {
        setStatus = set;
      },
    });
    const pill = page.getByRole("button", { name: title });
    const tooltip = page.getByRole("tooltip");
    await expect.element(pill).toBeDisabled();
    expect(pill.element().getBoundingClientRect().width).toBeLessThanOrEqual(160);
    await expect.element(tooltip).not.toBeInTheDocument();
    await userEvent.click(pill.element().parentElement!);
    await expect.element(tooltip).toHaveTextContent(title);
    expect(onPress).not.toHaveBeenCalled();

    act(() => setStatus("offline"));
    await userEvent.click(pill.element().parentElement!);
    await expect.element(tooltip).toHaveTextContent("Host is not connected");
    await expect.element(pill).toBeDisabled();
    expect(onPress).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("keeps the draft and attachment while a composer pill send blocks ordinary submission", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  allowRouteAgentSend(client);
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const response = Promise.withResolvers<Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>>();
  send.mockReturnValueOnce(response.promise);
  const dispose = registerComposerPill(
    client,
    "Send progress request",
    { requiresComposerSubmission: true },
    async () => {
      await client.sendAgentMessage(agentId, "Summarize progress");
    },
  );
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const quote = {
    kind: "quote" as const,
    id: "draft-quote",
    text: "Draft context",
    label: "Quoted reply",
  };
  const drafts = useDraftStore.getState();
  drafts.saveDraftInput({ draftKey, draft: { text: "My draft", attachments: [quote] } });
  try {
    await mountTopicConversation(client, true, 1000, false, []);
    const input = page.getByRole("textbox", { name: "Message agent..." });
    const attachment = page.getByTestId("composer-quote-card");
    const sendButton = page.getByRole("button", { name: "Send message", exact: true });
    await expect.element(input).toHaveValue("My draft");
    await expect.element(attachment).toBeVisible();

    await page.getByRole("button", { name: "Send progress request" }).click();
    await expect
      .poll(() => send.mock.calls.map(([, message]) => message))
      .toEqual(["Summarize progress"]);
    await sendButton.click();
    expect(send).toHaveBeenCalledTimes(1);
    await expect.element(input).toHaveValue("My draft");
    await expect.element(attachment).toBeVisible();

    await act(async () => response.reject(new Error("Progress request failed")));
    await expect.element(page.getByText("Progress request failed", { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue("My draft");
    await expect.element(attachment).toBeVisible();
    await sendButton.click();
    await expect.poll(() => send.mock.calls[1]?.[1]).toContain("My draft");
  } finally {
    response.resolve({});
    dispose();
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
  }
});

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

it.each([
  { width: 1000, language: "en" },
  { width: 390, language: "en" },
  { width: 420, language: "zh-CN" },
])(
  "opens scoped workspace todos from the workspace menu and jumps to Main Control without mode switching at $width px ($language)",
  async ({ width, language }) => {
    await i18n.changeLanguage(language);
    const revealTodoMainAgent = vi.fn();
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const listTodos = vi.spyOn(client, "listWorkspaceTodos").mockResolvedValue({
      requestId: "list",
      items: [
        {
          todoId: "linked-todo",
          workspaceId: pane.workspaceId,
          title: "Linked follow-up",
          status: "pending",
          checklist: [],
          dueAt: null,
          remindBeforeMinutes: null,
          snoozedUntil: null,
          lastDueNotifiedAt: null,
          source: {
            mainAgentId: agentId,
            topicKey: "msg:b",
            rootMessageId: "b",
            topicTitlePreview: "Topic b",
          },
          assignedAgentId: null,
          revision: 1,
          createdAt: "2026-04-20T00:00:00.000Z",
          updatedAt: "2026-04-20T00:00:00.000Z",
          completedAt: null,
        },
      ],
      error: null,
    });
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
      { features: { workspaceTodos: true }, onRevealTodoMainAgent: revealTodoMainAgent },
    );

    expect(view.queryByTestId("topic-stream-mode-trigger")).toBeNull();
    expect(view.queryByTestId("topic-stream-list")).toBeNull();
    expect(view.queryByTestId("topic-stream-top-bar")).toBeNull();
    expect(view.queryByTestId("subagents-track-header")).toBeNull();
    await expect.element(page.getByText("Unread answer", { exact: true })).toBeVisible();

    const workspaceMenu = page.getByTestId("workspace-header-menu-trigger");
    const todosEntry = page.getByTestId("workspace-header-todos");
    await workspaceMenu.click();
    await todosEntry.click();
    await expect.element(page.getByTestId("workspace-header-menu")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("workspace-todos-view")).toBeVisible();
    await expect.poll(() => listTodos.mock.calls.length).toBeGreaterThan(0);
    expect(listTodos).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: pane.workspaceId }),
    );
    const panel = page.getByTestId("topic-stream-todos-panel").element();
    const { ownerDocument } = panel;
    const { clientWidth, clientHeight } = ownerDocument.documentElement;
    expect(clientWidth).toBe(width);
    expect(panel.getAttribute("role")).toBe("dialog");
    if (width < 600) {
      await expect.poll(() => panel.getBoundingClientRect().bottom).toBeCloseTo(clientHeight, 0);
      expect(panel.getBoundingClientRect().width).toBe(width);
      expect(panel.contains(ownerDocument.elementFromPoint(width / 2, clientHeight - 1))).toBe(
        true,
      );
    } else {
      await expect.poll(() => panel.getBoundingClientRect().width).toBeCloseTo(480, 0);
      expect(panel.getBoundingClientRect().right).toBeCloseTo(clientWidth, 0);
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

    await workspaceMenu.click();
    await todosEntry.click();
    const todo = page.getByTestId("workspace-todo-row-linked-todo");
    await todo.getByRole("button", { name: i18n.t("topicWorkbench.todos.jumpToTopic") }).click();
    expect(revealTodoMainAgent).toHaveBeenCalledExactlyOnceWith(agentId);
    await expect.element(page.getByTestId("topic-stream-todos-panel")).not.toBeInTheDocument();
    await expect.element(page.getByText("Topic b", { exact: true })).toBeVisible();
    expect(view.queryByTestId("topic-stream-list")).toBeNull();
  },
);

it("renders an existing Main Control without a topic descriptor in the sole linear timeline", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  await mountTopicConversation(client, true, 1000, false, [], {
    legacyWorkspace: true,
    features: { subagentInbox: true },
  });
  act(() => publishAgent(true, inbox, false, pane.workspaceId));
  await expect.element(page.getByText("Topic b", { exact: true })).toBeVisible();
  expect(view.queryByTestId("topic-stream-mode-trigger")).toBeNull();
  await expect.element(page.getByTestId("topic-overview")).not.toBeInTheDocument();
  expect(view.queryByTestId("pending-subagent-inbox-rail")).toBeNull();
  expect(view.queryByTestId("pending-subagent-inbox")).toBeNull();

  const input = page.getByRole("textbox", { name: "Message agent..." });
  await input.fill("Legacy composer still sends");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => send.mock.calls.map(([, message]) => message))
    .toEqual(["Legacy composer still sends"]);
});

const timelineReviewer = {
  id: "review-specialist",
  title: "Review specialist",
  message: "The reviewer checked the encryption settings.",
};
const timelineBuilder = {
  id: "build-specialist",
  title: "Build specialist",
  message: "The builder produced a signed app package.",
};
const timelineUnrelated = {
  id: "unrelated-specialist",
  title: "Unrelated specialist",
  message: "The unrelated child updated its workspace.",
};

async function mountTimelineChildNavigation({
  width,
  legacyWorkspace = false,
  reports,
  dispatched = [],
  lead,
  sameTitle = false,
  lastPromptTurnId = "prompt-b-turn",
}: {
  width: number;
  legacyWorkspace?: boolean;
  reports: StreamItem[];
  dispatched?: (typeof timelineReviewer)[];
  lead?: typeof timelineReviewer;
  sameTitle?: boolean;
  lastPromptTurnId?: string;
}) {
  const layout = useWorkspaceLayoutStore.getState();
  const previousMode = layout.layoutMode;
  layout.setLayoutMode(width < 600 ? "compact" : "split-panes");
  const cleanup = () => {
    act(() => {
      layout.purgeWorkspace(topicWorkspaceKey!);
      layout.setLayoutMode(previousMode);
    });
  };
  try {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "timeline-child-navigation",
      workspaceId: pane.workspaceId,
      entries: [],
      anchors: lead
        ? [
            {
              workspaceId: pane.workspaceId,
              mainAgentId: agentId,
              topicKey: "msg:b",
              rootMessageId: "b",
              rootPromptText: "Topic b",
              leadAgentId: lead.id,
              leadTitle: lead.title,
              createdAt: "2026-04-20T00:00:00.000Z",
              updatedAt: "2026-04-20T00:00:00.000Z",
            },
          ]
        : [],
      error: null,
    });
    const receipts = hydrateStreamState(
      dispatched.map((child, index) => {
        const { epoch, seq, timestamp, event } = timelineDispatchEvent({
          child,
          turnId: lastPromptTurnId,
          seq: index + 1,
          tool: "create_agent",
          status: "completed",
        });
        return { event, timestamp, timelineCursor: { epoch, seq } };
      }),
      { source: "canonical" },
    );
    await mountTopicConversation(client, true, width, false, [...receipts, ...reports], {
      legacyWorkspace,
      renderOpenedSpecialist: true,
      lastPromptTurnId,
    });
    await act(async () => {
      store.setAgentTimelineCursor(serverId, (current) =>
        new Map(current).set(agentId, {
          epoch: "browser-epoch",
          startSeq: 0,
          endSeq: dispatched.length,
        }),
      );
      const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
      const children = [timelineReviewer, timelineBuilder, timelineUnrelated].map(
        ({ id, title }) =>
          [
            id,
            {
              ...main,
              id,
              title: sameTitle ? "Specialist" : title,
              labels: { [PARENT_AGENT_ID_LABEL]: agentId },
              parentAgentId: agentId,
            },
          ] as const,
      );
      store.setAgents(serverId, new Map([[agentId, main], ...children]));
      for (const { id, message } of [timelineReviewer, timelineBuilder, timelineUnrelated]) {
        store.applyAgentTimelineResponseState(serverId, id, {
          items: [{ ...quoteAnswer, id: `${id}-answer`, messageId: `${id}-answer`, text: message }],
          head: [],
          range: null,
          older: "none",
          newer: false,
          synchronized: true,
          acknowledgedClientMessageIds: [],
        });
      }
    });
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function expectTimelineChild(child: typeof timelineReviewer, other: typeof timelineReviewer) {
  const activeChat = page.getByTestId("agent-chat-scroll");
  await expect.element(activeChat.getByText(child.message, { exact: true })).toBeVisible();
  await expect
    .element(activeChat.getByText(other.message, { exact: true }))
    .not.toBeInTheDocument();
  expect(selectFocusedConversation(useWorkspaceLayoutStore.getState())?.target).toEqual({
    kind: "agent",
    agentId: child.id,
  });
}

it.each([
  { scenario: "one child", legacyWorkspace: false, lead: undefined },
  { scenario: "one child in a legacy workspace", legacyWorkspace: true, lead: undefined },
  {
    scenario: "multiple children with one explicit lead",
    legacyWorkspace: false,
    lead: timelineReviewer,
  },
])(
  "opens a child directly from its timeline prompt with $scenario",
  async ({ legacyWorkspace, lead }) => {
    const child = timelineReviewer;
    const cleanup = await mountTimelineChildNavigation({
      width: 1000,
      legacyWorkspace,
      lead,
      dispatched: lead ? [child, timelineBuilder] : [child],
      reports: [
        ...(lead
          ? [quoteReport(timelineBuilder, "prompt-b-turn", 2, "Build is complete.", "b")]
          : []),
        quoteReport(child, "prompt-b-turn", 3, "Review is complete.", "b"),
        quoteReport(timelineUnrelated, "prompt-b-turn", 4, "Unattributed report."),
      ],
    });
    try {
      const trigger = page.getByTestId("timeline-open-subagents-b");
      await expect.element(trigger).toBeVisible();
      await expect.element(page.getByText("Topic a", { exact: true })).toBeVisible();
      await expect.element(page.getByTestId("timeline-open-subagents-a")).not.toBeInTheDocument();
      await expect.element(page.getByTestId(/^timeline-open-topic-/)).not.toBeInTheDocument();

      const button = trigger.element();
      const promptRow = button.closest('[data-message-id="b"]')!;
      // Raw subagent report rows stay hidden in Main Control's linear timeline.
      expect(view.queryByText("Review is complete.")).toBeNull();
      const triggerBounds = button.getBoundingClientRect();
      const rowBounds = promptRow.getBoundingClientRect();
      expect(triggerBounds.left).toBeGreaterThanOrEqual(rowBounds.left);
      expect(triggerBounds.right).toBeLessThan(rowBounds.left + rowBounds.width / 2);

      await trigger.click();
      await expectTimelineChild(child, timelineBuilder);
      await expect.element(page.getByRole("menuitem")).not.toBeInTheDocument();
      await expect.element(page.getByTestId("topic-thread-card-msg:b")).not.toBeInTheDocument();
    } finally {
      cleanup();
    }
  },
);

it.each([1000, 390])(
  "lists both same-name children and opens the one picked by its visible label at %i px",
  async (width) => {
    const reviewer = timelineReviewer;
    const builder = timelineBuilder;
    const cleanup = await mountTimelineChildNavigation({
      width,
      sameTitle: true,
      dispatched: [reviewer, builder],
      reports: [
        quoteReport(reviewer, "prompt-b-turn", 2, "Review is complete.", "b"),
        quoteReport(builder, "prompt-b-turn", 3, "Build is complete.", "b"),
        quoteReport(timelineUnrelated, "prompt-b-turn", 4, "Unattributed report."),
      ],
    });
    try {
      await page.getByTestId("timeline-open-subagents-b").click();
      const menuItems = page.getByRole("menuitem");
      await expect.poll(() => menuItems.elements()).toHaveLength(2);
      const labels: string[] = [];
      for (const child of [reviewer, builder]) {
        const item = page.getByTestId(`timeline-open-subagent-${child.id}`);
        await expect.element(item).toBeVisible();
        labels.push(item.element().textContent!.trim());
      }
      expect(labels).toEqual([
        expect.stringContaining("Specialist"),
        expect.stringContaining("Specialist"),
      ]);
      expect(labels[0]).not.toBe(labels[1]);
      expect(menuItems.elements().map((item) => item.textContent?.trim())).toEqual(labels);
      await expect.element(page.getByText("Topic b", { exact: true }).first()).toBeVisible();
      await page.getByText(labels[1]!, { exact: true }).click();
      await expect.poll(() => menuItems.elements()).toHaveLength(0);
      await expectTimelineChild(builder, reviewer);
    } finally {
      cleanup();
    }
  },
);

const dispatchFollowUpId = "follow-up-dispatch";
const originalDispatchTurn = "original-prompt-turn";
const dispatchTurn = "turn-after-original-prompt";
const dispatchTaskId = "inherited-task";

function timelineDispatchEvent({
  child,
  turnId,
  seq,
  tool,
  status,
}: {
  child: typeof timelineReviewer;
  turnId: string;
  seq: number;
  tool: "create_agent" | "send_agent_prompt";
  status: "running" | "completed";
}): AgentStreamReducerEvent & { epoch: string; seq: number } {
  return {
    epoch: "browser-epoch",
    seq,
    timestamp: new Date(`2026-04-20T00:01:0${seq}.000Z`),
    event: {
      type: "timeline",
      provider: "codex",
      turnId,
      rootMessageId: "b",
      taskId: dispatchTaskId,
      item: {
        type: "tool_call",
        callId: `dispatch-${child.id}`,
        name: `mcp__paseo__${tool}`,
        status,
        detail: {
          type: "unknown",
          input: null,
          output:
            status === "completed"
              ? {
                  content: [],
                  structuredContent: {
                    agentId: child.id,
                    topicDelegation: {
                      rootMessageId: "b",
                      taskId: dispatchTaskId,
                      agentId: child.id,
                      serverId,
                      messageId: `delivered-${child.id}`,
                    },
                  },
                }
              : null,
        },
        error: null,
      },
    },
  };
}

it("routes two dispatch turns sharing an old root before either child reports in a legacy workspace", async () => {
  const cleanup = await mountTimelineChildNavigation({
    width: 1000,
    legacyWorkspace: true,
    reports: [],
    lastPromptTurnId: originalDispatchTurn,
  });
  const stream = createSessionAgentStreamReducerQueue({
    serverId,
    setAgentStreamState: store.setAgentStreamState,
    setAgentTimelineCursor: store.setAgentTimelineCursor,
    recoverTimelineGap: (_id, cursor) => {
      throw new Error(`Unexpected timeline gap after ${cursor.endSeq}`);
    },
  });
  store.setAgentTimelineCursor(serverId, (current) =>
    new Map(current).set(agentId, { epoch: "browser-epoch", startSeq: 0, endSeq: 0 }),
  );
  async function receive(...events: AgentStreamReducerEvent[]) {
    await act(async () => {
      for (const event of events) stream.enqueue(agentId, event);
      stream.flush();
    });
  }
  try {
    const trigger = page.getByTestId("timeline-open-subagents-b");
    const followUp = page.getByTestId(`timeline-open-subagents-${dispatchFollowUpId}`);
    const openSubagentLabel = i18n.t("topicWorkbench.topicStream.openSubagent");
    function firstTwoPromptGeometry() {
      const first = page.getByTestId("agent-chat-scroll").getByText("Topic a", { exact: true });
      const second = page.getByTestId("agent-chat-scroll").getByText("Topic b", { exact: true });
      const a = first.element().closest('[data-message-id="a"]')!.getBoundingClientRect();
      const b = second.element().closest('[data-message-id="b"]')!.getBoundingClientRect();
      return [b.height, b.top - a.top];
    }
    await expect.element(trigger).not.toBeInTheDocument();
    const previousGeometry = firstTwoPromptGeometry();
    await receive(
      timelineDispatchEvent({
        child: timelineReviewer,
        turnId: originalDispatchTurn,
        seq: 1,
        tool: "create_agent",
        status: "completed",
      }),
    );
    await expect.element(trigger).toHaveAccessibleName(openSubagentLabel);
    expect(firstTwoPromptGeometry()).toEqual(previousGeometry);
    await receive(
      {
        epoch: "browser-epoch",
        seq: 2,
        timestamp: new Date("2026-04-20T00:01:02.000Z"),
        event: {
          type: "timeline",
          provider: "codex",
          turnId: dispatchTurn,
          rootMessageId: "b",
          taskId: dispatchTaskId,
          item: {
            type: "user_message",
            messageId: dispatchFollowUpId,
            text: "A later request in the same topic",
          },
        },
      },
      timelineDispatchEvent({
        child: timelineBuilder,
        turnId: dispatchTurn,
        seq: 3,
        tool: "send_agent_prompt",
        status: "running",
      }),
    );
    await expect
      .element(page.getByText("A later request in the same topic", { exact: true }))
      .toBeVisible();
    await expect.element(trigger).toHaveAccessibleName(openSubagentLabel);
    await expect.element(followUp).not.toBeInTheDocument();
    await receive(
      timelineDispatchEvent({
        child: timelineBuilder,
        turnId: dispatchTurn,
        seq: 4,
        tool: "send_agent_prompt",
        status: "completed",
      }),
    );
    await expect.element(trigger).toHaveAccessibleName(openSubagentLabel);
    await expect.element(followUp).toHaveAccessibleName(openSubagentLabel);

    await receive({
      epoch: "browser-epoch",
      seq: 5,
      timestamp: new Date("2026-04-20T00:01:05.000Z"),
      event: {
        type: "timeline",
        provider: "codex",
        turnId: dispatchTurn,
        rootMessageId: "b",
        taskId: dispatchTaskId,
        item: {
          type: "tool_call",
          callId: "paseo-agent-message:dispatch-builder-report",
          name: "agent_message",
          status: "completed",
          detail: { type: "unknown", input: null, output: null },
          error: null,
          agentMessage: {
            event: "message",
            sender: timelineBuilder,
            rootMessageId: "b",
            taskId: dispatchTaskId,
            reportStatus: "completed",
            text: "The builder replied after accepting the request.",
          },
        },
      },
    });
    await expect
      .poll(() =>
        useSessionStore
          .getState()
          .sessions[serverId]?.agentStreamTail.get(agentId)
          ?.some((item) => item.kind === "tool_call" && item.timelineCursor?.seq === 5),
      )
      .toBe(true);
    expect(view.queryByText("The builder replied after accepting the request.")).toBeNull();
    await expect.element(trigger).toHaveAccessibleName(openSubagentLabel);
    await followUp.click();
    await expectTimelineChild(timelineBuilder, timelineReviewer);
  } finally {
    stream.dispose();
    cleanup();
  }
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

it.each([undefined, "b"])(
  "shows and opens active descendants in the main control track (rootMessageId=%s)",
  async (rootMessageId) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "active-descendant-test",
      workspaceId: pane.workspaceId,
      entries: [],
      anchors: rootMessageId
        ? [
            {
              workspaceId: pane.workspaceId,
              mainAgentId: agentId,
              topicKey: `msg:${rootMessageId}`,
              rootMessageId,
              rootPromptText: "Topic b",
              leadAgentId: "review-lead",
              leadTitle: "Review lead",
              createdAt: "2026-04-20T00:00:00.000Z",
              updatedAt: "2026-04-20T00:00:00.000Z",
            },
          ]
        : [],
      error: null,
    });
    const layout = useWorkspaceLayoutStore.getState();
    const previousMode = layout.layoutMode;
    layout.setLayoutMode("split-panes");
    try {
      await mountTopicConversation(client, true, 1000);
      const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
      const lead: Agent = {
        ...main,
        id: "review-lead",
        title: "Review lead",
        parentAgentId: agentId,
        labels: { [PARENT_AGENT_ID_LABEL]: agentId },
      };
      const running = {
        status: "running",
        turn: {
          phase: "open",
          turnId: "working-turn",
          startedAt: null,
          cancellationRequestId: null,
        },
      } as const;
      const reviewer: Agent = {
        ...lead,
        ...running,
        id: "nested-reviewer",
        title: "Nested reviewer",
        parentAgentId: lead.id,
        labels: { [PARENT_AGENT_ID_LABEL]: lead.id },
      };
      const deeper: Agent = {
        ...reviewer,
        id: "deep-reviewer",
        title: "Deep reviewer",
        status: "initializing",
        turn: lead.turn,
        parentAgentId: reviewer.id,
        labels: { [PARENT_AGENT_ID_LABEL]: reviewer.id },
      };
      const publish = (branch: Agent, ...descendants: Agent[]) =>
        act(() =>
          store.setAgents(
            serverId,
            new Map([main, branch, ...descendants].map((agent) => [agent.id, agent])),
          ),
        );

      const track = page.getByTestId("subagents-track-header");
      const leadRow = page.getByTestId("subagents-track-row-review-lead");
      const reviewerRow = page.getByTestId("subagents-track-row-nested-reviewer");
      const deeperRow = page.getByTestId("subagents-track-row-deep-reviewer");
      publish(lead, reviewer, deeper);
      await expect.element(track).toHaveAccessibleName("2 working");
      await track.click();
      await expect.element(leadRow).not.toBeInTheDocument();
      await expect.element(reviewerRow.getByText("↳ Review lead")).toBeVisible();
      await expect.element(deeperRow.getByText("↳ Review lead")).toBeVisible();

      publish({ ...lead, ...running }, reviewer);
      await expect.element(track).toHaveAccessibleName("2 working");
      await expect.element(leadRow).toBeVisible();
      await expect.element(reviewerRow).toBeVisible();

      publish(lead, { ...reviewer, status: "idle", turn: lead.turn });
      await expect.element(track).not.toBeInTheDocument();
      publish(lead, reviewer);
      await expect.element(track).toHaveAccessibleName("1 working");
      publish(lead, { ...reviewer, archivedAt: new Date("2026-04-20T00:02:00.000Z") });
      await expect.element(track).not.toBeInTheDocument();

      publish(lead, reviewer);
      await track.click();
      await reviewerRow.click();
      expect(selectFocusedConversation(useWorkspaceLayoutStore.getState())?.target).toEqual({
        kind: "agent",
        agentId: reviewer.id,
      });
    } finally {
      act(() => {
        layout.purgeWorkspace(topicWorkspaceKey!);
        layout.setLayoutMode(previousMode);
      });
    }
  },
);

it("keeps a non-main conversation track limited to its direct children", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  await mountTopicConversation(client, true, 390, false, [quoteAnswer], {
    rewindRecovery: "subagent",
  });
  const agent = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
  const child: Agent = {
    ...agent,
    id: "direct-child",
    title: "Direct child",
    parentAgentId: agentId,
    labels: { [PARENT_AGENT_ID_LABEL]: agentId },
  };
  const grandchild: Agent = {
    ...child,
    id: "grandchild",
    parentAgentId: child.id,
    labels: { [PARENT_AGENT_ID_LABEL]: child.id },
    status: "initializing",
  };
  act(() =>
    store.setAgents(serverId, (agents) =>
      new Map(agents).set(child.id, child).set(grandchild.id, grandchild),
    ),
  );
  const track = page.getByTestId("subagents-track-header");
  await expect.element(track).toBeVisible();
  await track.click();
  await expect.element(page.getByTestId("subagents-track-row-direct-child")).toBeVisible();
  await expect.element(page.getByTestId("subagents-track-row-grandchild")).not.toBeInTheDocument();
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

it.each([
  { from: "authorization drawer", outcome: "settled" },
  { from: "authorization drawer", outcome: "revoked" },
  { from: "authorization drawer", outcome: "left" },
  { from: "authorization drawer", outcome: "disconnected" },
] as const)(
  "opens the 33rd unlocated request from the $from and clears it when $outcome",
  async ({ from, outcome }) => {
    const fromDrawer = from === "authorization drawer";
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const scope = { workspaceId: pane.workspaceId, mainAgentId: agentId };
    const specialistId = "unlocated-specialist";
    const requestId = "unlocated-request";
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId,
      hostname: null,
      version: null,
      permissions: ["workspace.read", "workspace.write"],
      features: { workspaceTopicControlV1: true },
    });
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
    let setHostStatus: Parameters<CaptureHostConnection>[0] | undefined;
    await mountTopicConversation(client, true, 1000, false, [], {
      features: { workspaceTopicControlV1: !fromDrawer },
      sameTopicPrompt: "Same first question",
      renderOpenedSpecialist: true,
      authorization: fromDrawer ? {} : undefined,
      captureHostConnection: (set) => {
        setHostStatus = set;
      },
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
    const hint = page.getByTestId(
      fromDrawer ? "workspace-autopilot-authorization" : "topic-unlocated-permissions",
    );
    const open = hint.getByRole("button", {
      name: `Open request ${requestId} · ${specialistId} @ ${serverId}`,
    });
    const previousLayoutMode = useWorkspaceLayoutStore.getState().layoutMode;
    act(() => useWorkspaceLayoutStore.getState().setLayoutMode("split-panes"));
    try {
      if (fromDrawer) {
        vi.mocked(navigateToWorkspace)
          .mockClear()
          .mockImplementation((input) => {
            if (input.target?.kind !== "agent") throw new Error("Expected an agent tab");
            useWorkspaceLayoutStore.getState().openTab({
              workspaceKey: topicWorkspaceKey!,
              target: input.target,
              intent: "new",
              openRequestId: input.openRequestId,
            });
            return `/${input.workspaceId}`;
          });
        await page.getByRole("button", { name: "Open workspace authorizations" }).click();
      }
      await vi.waitFor(() => expect(list).toHaveBeenCalledWith({ ...scope, cursor: "offset-32" }));
      await expect.element(open).not.toBeInTheDocument();
      await act(async () => nextPage.resolve());
      await expect.element(open).toBeVisible();
      await open.click();
      const openedLayout = useWorkspaceLayoutStore.getState().layoutByWorkspace[topicWorkspaceKey!];
      if (fromDrawer) {
        expect(navigateToWorkspace).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            serverId,
            workspaceId: scope.workspaceId,
            target: { kind: "agent", agentId: specialistId },
            asTab: true,
          }),
        );
        await expect.element(hint).not.toBeInTheDocument();
      }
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
      } else if (outcome === "left") {
        await act(async () => {
          const tab = collectAllTabs(openedLayout!.root).find(
            ({ target }) => target.kind === "agent" && target.agentId === specialistId,
          );
          useWorkspaceLayoutStore.getState().closeTab(topicWorkspaceKey!, tab!.tabId);
        });
      } else if (outcome === "disconnected") {
        await act(async () => setHostStatus?.("offline"));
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

const remoteAuthorizationOutcomes = [
  "opened",
  "returned",
  "dismissed",
  "failed",
  "not found",
  "stale generation",
  "deferred opened",
  "deferred exit",
  "deferred switch",
  "deferred tab switch",
  "deferred replacement",
  "deferred owner unmount",
] as const;

it.each(remoteAuthorizationOutcomes)(
  "handles uncached remote authorization workspace lookup when %s",
  async (outcome) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const remoteServerId = "other-permission-host";
    const remoteWorkspaceId = `other-permission-workspace-${outcome.replaceAll(" ", "-")}`;
    const remoteClient = new DaemonClient({ url: "ws://unused.test", clientId: remoteServerId });
    const remoteAddress = { serverId: remoteServerId, workspaceId: remoteWorkspaceId };
    const remoteWorkspaceKey = buildWorkspaceTabPersistenceKey(remoteAddress)!;
    const navigation = createTestWorkspaceNavigation();
    const deferred = outcome.startsWith("deferred");
    const permission = {
      targetServerId: remoteServerId,
      targetAgentId: agentId,
      sourceRequestId: "shared-request",
    };
    const scope = { workspaceId: pane.workspaceId, mainAgentId: agentId };
    const ack = {
      ...scope,
      subscriptionId: "remote-permission-sub",
      snapshotEpoch: "remote-permission-epoch",
      revision: 1,
      active: true,
      access: "write",
      status: "ok",
    } as const;
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId,
      hostname: null,
      version: null,
      permissions: ["workspace.read", "workspace.write"],
      features: { workspaceTopicControlV1: true },
    });
    const release = vi.fn(async () => {});
    vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
      subscriptionId: ack.subscriptionId,
      ready: Promise.resolve(ack),
      subscribe(observer) {
        observer.snapshot(ack);
        return noop;
      },
      release,
    });
    vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
      requestId: "remote-permission-list",
      result: {
        status: "ok",
        snapshot: { ...ack, topics: [], nextCursor: null, unlocatedPermissions: [permission] },
      },
    });
    const settings = await mountTopicConversation(client, true, 1000, false, [], {
      authorization: { navigationFocus: navigation.focus },
    });
    const runtime = getHostRuntimeStore();
    const getSnapshot = vi.mocked(runtime.getSnapshot).getMockImplementation()!;
    let remoteSnapshot = {
      ...getSnapshot(serverId)!,
      serverId: remoteServerId,
      client: remoteClient,
    };
    vi.mocked(runtime.getSnapshot).mockImplementation((id) =>
      id === remoteServerId ? remoteSnapshot : getSnapshot(id),
    );
    const listeners = new Set<() => void>();
    const subscribe = runtime.subscribe.bind(runtime);
    vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
      if (id !== remoteServerId) return subscribe(id, listener);
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    const request = (name: string) =>
      new Map([
        [
          "permission",
          {
            key: "permission",
            agentId,
            request: {
              id: permission.sourceRequestId,
              provider: "codex" as const,
              kind: "tool" as const,
              name,
            },
          },
        ],
      ]);
    const navigate = vi
      .mocked(navigateToWorkspace)
      .mockClear()
      .mockImplementation((input) =>
        applyWorkspaceNavigation(input, {
          getSessionWorkspaces: (id) => useSessionStore.getState().sessions[id]?.workspaces,
          isWorkspaceLayoutHydrated: () => !deferred,
          deferOpenTab: (tab) => useWorkspaceLayoutStore.getState().deferOpenTab(tab),
          openTab: (tab) => useWorkspaceLayoutStore.getState().openTab(tab),
          revealTab: noop,
          revealWorkspace: noop,
          rememberLastWorkspace: noop,
          navigateToRoute: () => navigation.changeRoute(remoteAddress),
        }),
      );
    const pending = Promise.withResolvers<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>();
    const fetchAgent = vi.spyOn(remoteClient, "fetchAgent").mockReturnValue(pending.promise);
    const agent = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
    const remoteAgent = { ...agent, workspaceId: remoteWorkspaceId };
    const found = { agent: projectAgentSnapshot(remoteAgent), project: null };
    const changeGeneration = () => {
      remoteSnapshot = { ...remoteSnapshot, clientGeneration: remoteSnapshot.clientGeneration + 1 };
      for (const listener of listeners) listener();
    };
    try {
      act(() => {
        store.initializeSession(remoteServerId, remoteClient);
        store.setPendingPermissions(serverId, request("Local request with the same ID"));
        store.setPendingPermissions(remoteServerId, request("Remote original request"));
        const source = useSessionStore
          .getState()
          .sessions[serverId]!.workspaces.get(pane.workspaceId)!;
        store.setWorkspaces(
          remoteServerId,
          new Map([[remoteWorkspaceId, { ...source, id: remoteWorkspaceId }]]),
        );
        if (outcome === "deferred tab switch") {
          useWorkspaceLayoutStore.getState().openTab({
            workspaceKey: remoteWorkspaceKey,
            target: { kind: "agent", agentId: "other-agent" },
            intent: "background",
            asTab: true,
          });
        }
      });
      await page.getByRole("button", { name: "Open workspace authorizations" }).click();
      const drawer = page.getByTestId("workspace-autopilot-authorization");
      const open = drawer.getByRole("button", { name: /Open request shared-request/ });
      await open.click();
      expect(fetchAgent).toHaveBeenCalledExactlyOnceWith({ agentId });
      await expect.element(open).toBeDisabled();
      expect(navigate).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();

      if (outcome === "returned" || outcome === "dismissed") {
        if (outcome === "returned") {
          act(() => root.render(<div>Returned to workspace navigation</div>));
        } else {
          await drawer.getByRole("button", { name: "Close", exact: true }).click();
        }
        await expect.element(drawer).not.toBeInTheDocument();
        expect(release).toHaveBeenCalledExactlyOnceWith();
        await act(async () => pending.resolve(found));
        expect(navigate).not.toHaveBeenCalled();
        await expect.element(page.getByTestId("topic-original-permission")).not.toBeInTheDocument();
        return;
      }

      if (outcome !== "opened" && !deferred) {
        await act(async () => {
          if (outcome === "failed") pending.reject(new Error("Lookup failed"));
          if (outcome === "not found") pending.resolve(null);
          if (outcome === "stale generation") {
            changeGeneration();
            pending.resolve(found);
          }
        });
        await expect
          .element(drawer.getByRole("alert"))
          .toHaveTextContent(i18n.t("topicWorkbench.control.originalPermissionUnavailable"));
        await expect.element(open).toBeEnabled();
        expect(navigate).not.toHaveBeenCalled();
        await drawer.getByRole("button", { name: "Close", exact: true }).click();
        await expect.element(drawer).not.toBeInTheDocument();
        expect(release).toHaveBeenCalledExactlyOnceWith();
        return;
      }

      await act(async () => pending.resolve(found));
      expect(navigate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ...remoteAddress,
          target: { kind: "agent", agentId },
        }),
      );
      await expect.element(drawer).not.toBeInTheDocument();
      await expect.element(page.getByTestId("topic-original-permission")).not.toBeInTheDocument();
      expect(release).not.toHaveBeenCalled();

      const cancelled = deferred && outcome !== "deferred opened";
      if (deferred) {
        const layout = useWorkspaceLayoutStore.getState();
        const pendingOpen = layout.pendingOpenByWorkspace[remoteWorkspaceKey]!;
        expect(pendingOpen.target).toEqual({
          kind: "agent",
          agentId,
        });
        const remoteLayout = layout.layoutByWorkspace[remoteWorkspaceKey];
        expect(
          remoteLayout ? collectAllTabs(remoteLayout.root).map(({ target }) => target) : [],
        ).not.toContainEqual({ kind: "agent", agentId });
        if (outcome === "deferred exit") {
          navigation.changeRoute(null);
        } else if (outcome === "deferred switch") {
          navigation.changeRoute({ serverId, workspaceId: pane.workspaceId });
        } else if (outcome === "deferred tab switch") {
          const otherTab = layout
            .getWorkspaceTabs(remoteWorkspaceKey)
            .find(({ target }) => target.kind === "agent" && target.agentId === "other-agent");
          act(() => layout.focusTab(remoteWorkspaceKey, otherTab!.tabId));
        } else if (outcome === "deferred replacement") {
          act(() =>
            layout.deferOpenTab({
              ...pendingOpen,
              target: { kind: "agent", agentId: "other-agent" },
              openRequestId: undefined,
            }),
          );
        } else if (outcome === "deferred owner unmount") {
          act(() => root.render(<div>Navigation owner unmounted</div>));
        }
        if (cancelled) {
          expect(release).toHaveBeenCalledExactlyOnceWith();
          navigation.changeRoute(remoteAddress);
          if (outcome === "deferred replacement") act(() => layout.deferOpenTab(pendingOpen));
        }
      }

      const layout = useWorkspaceLayoutStore.getState();
      const openedTabId = deferred
        ? layout.consumePendingOpen(remoteWorkspaceKey)
        : layout
            .getWorkspaceTabs(remoteWorkspaceKey)
            .find(({ target }) => target.kind === "agent" && target.agentId === agentId)?.tabId;
      expect(openedTabId).toEqual(expect.any(String));
      const tabId = openedTabId!;
      const remotePane = specialistPaneValue(remoteAddress, "main", tabId, pane.target);
      act(() => store.setAgents(remoteServerId, new Map([[agentId, remoteAgent]])));
      const renderRemotePane = (navigationFocus: WorkspaceNavigationFocus) =>
        act(async () =>
          root.render(
            <QueryClientProvider client={settings}>
              <ConversationShell navigationFocus={navigationFocus}>
                <ConversationPane paneValue={remotePane}>
                  <AgentConversationPanel />
                </ConversationPane>
              </ConversationShell>
            </QueryClientProvider>,
          ),
        );
      await renderRemotePane(navigation.focus);
      const original = page.getByTestId("topic-original-permission");
      if (cancelled) {
        await expect.element(page.getByTestId("agent-loading")).toBeVisible();
        await expect.element(original).not.toBeInTheDocument();
        expect(release).toHaveBeenCalledExactlyOnceWith();
        return;
      }
      await expect.element(original.getByText("Remote original request")).toBeVisible();
      await expect
        .element(original.getByText("Local request with the same ID"))
        .not.toBeInTheDocument();
      if (outcome === "deferred opened") {
        await renderRemotePane(createTestWorkspaceNavigation().focus);
        await expect.element(original.getByText("Remote original request")).toBeVisible();
        expect(release).not.toHaveBeenCalled();
        await original.getByRole("button", { name: "Close", exact: true }).click();
      } else {
        act(changeGeneration);
      }
      await expect.element(original).not.toBeInTheDocument();
      expect(release).toHaveBeenCalledExactlyOnceWith();
    } finally {
      act(() => {
        store.clearSession(remoteServerId);
        const layout = useWorkspaceLayoutStore.getState();
        const remoteLayout = layout.layoutByWorkspace[remoteWorkspaceKey];
        if (remoteLayout) {
          for (const tab of collectAllTabs(remoteLayout.root)) {
            if (
              tab.target.kind === "agent" &&
              [agentId, "other-agent"].includes(tab.target.agentId)
            )
              layout.closeTab(remoteWorkspaceKey, tab.tabId);
          }
        }
      });
    }
  },
);

it("scrolls from the authorization drawer to the second pending decision in a topic", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const features = { workspaceDurableItemsV1: true };
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId,
    hostname: null,
    version: null,
    permissions: ["workspace.read"],
    features,
  });
  const items: WorkspaceDurableItem[] = [
    {
      requestId: "auth-0",
      workspaceId: pane.workspaceId,
      sourceAgentId: agentId,
      sourceTurnId: "turn",
      topicKey: "msg:a",
      rootMessageId: "a",
      revision: 1,
      createdAt: "2026-04-20T00:00:00.000Z",
      kind: "authorization",
      status: "pending",
      title: "First authorization",
      evidence: [],
    },
    {
      requestId: "retired-decision",
      workspaceId: pane.workspaceId,
      sourceAgentId: agentId,
      sourceTurnId: "turn",
      topicKey: "msg:a",
      rootMessageId: "a",
      revision: 1,
      createdAt: "2026-04-20T00:01:00.000Z",
      kind: "decision",
      status: "pending",
      title: "Retired business decision",
      evidence: [],
    },
  ];
  vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
    requestId: "list",
    items,
    nextCursor: null,
    error: null,
  });
  await mountTopicConversation(client, true, 1000, false, [], {
    features,
    authorization: { topicKey: "msg:a" },
  });
  await page.getByRole("button", { name: "Open workspace authorizations" }).click();
  const drawer = page.getByTestId("workspace-autopilot-authorization");
  await expect.element(drawer.getByRole("button", { name: "First authorization" })).toBeVisible();
  expect(drawer.getByText("Retired business decision").query()).toBeNull();
  await drawer.getByRole("button", { name: "First authorization" }).click();
  await expect.element(drawer).toBeVisible();
  const card = drawer.getByTestId("durable-item-card");
  await expect.element(card).toBeVisible();
  expect(card.element().textContent).toContain("First authorization");
  expect(page.getByTestId("topic-decision-slot-msg:a").query()).toBeNull();
  await drawer.getByRole("button", { name: i18n.t("common.back") }).click();
  await expect.element(drawer.getByRole("button", { name: "First authorization" })).toBeVisible();
  expect(drawer.getByText("Retired business decision").query()).toBeNull();
});

it.each([31, 32])(
  "distinguishes a known empty authorization list from a full %i-record window",
  async (recordCount) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId,
      hostname: null,
      version: null,
      permissions: ["workspace.read", "workspace.write"],
      features: { workspaceTopicControlV1: true, workspaceDurableItemsV1: true },
    });
    const scope = { workspaceId: pane.workspaceId, mainAgentId: agentId };
    const ack = {
      ...scope,
      subscriptionId: "auth-sub",
      snapshotEpoch: "auth-epoch",
      revision: 1,
      active: true,
      status: "ok",
      access: "write",
    } as const;
    vi.spyOn(client, "subscribeWorkspaceTopicControl").mockReturnValue({
      subscriptionId: ack.subscriptionId,
      ready: Promise.resolve(ack),
      subscribe(observer) {
        observer.snapshot(ack);
        return noop;
      },
      release: async () => {},
    });
    vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
      requestId: "list",
      result: {
        status: "ok",
        snapshot: {
          ...scope,
          revision: ack.revision,
          snapshotEpoch: ack.snapshotEpoch,
          nextCursor: null,
          topics: [
            {
              scope: { ...scope, topicKey: "msg:a", rootMessageId: "a" },
              revision: ack.revision,
              delegations: [],
              inputs: [],
              permissions: Array.from({ length: recordCount }, (_, i) => ({
                sourceRequestId: `old-${i}`,
                delegationId: "old",
                turn: {
                  targetServerId: serverId,
                  targetAgentId: agentId,
                  turnId: "turn",
                  sessionGeneration: "one",
                },
                state: "pending",
                visibility: "status_only",
                revision: 1,
                requestedAt: "2026-04-20T00:00:00.000Z",
              })),
              milestones: [],
              reportCoverage: { revision: 1, required: 0, received: 0, reports: [] },
              acceptance: { state: "not_requested" },
            },
          ],
        },
      },
    });
    vi.spyOn(client, "listWorkspaceDurableItems").mockResolvedValue({
      requestId: "decisions",
      items: [],
      nextCursor: null,
      error: null,
    });
    await mountTopicConversation(client, true, 1000, false, [], {
      authorization: { topicKey: "msg:a" },
    });
    await page.getByRole("button", { name: "Open workspace authorizations" }).click();
    const drawer = page.getByTestId("workspace-autopilot-authorization");
    const zero = drawer.getByText(i18n.t("topicWorkbench.header.actionPending", { count: 0 }));
    const more = drawer.getByText("Authorization results may be incomplete.");
    if (recordCount === 32) {
      await expect.element(more).toBeVisible();
      await expect.element(zero).not.toBeInTheDocument();
    } else {
      await expect.element(zero).toBeVisible();
      await expect.element(more).not.toBeInTheDocument();
    }
  },
);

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

function mockTopicWriteAccess(
  client: DaemonClient,
  initialAccess: "read_only" | "write",
  delegations: import("@getpaseo/protocol/topic-control").TopicControlView["delegations"] = [],
) {
  type Listener = Parameters<
    ReturnType<DaemonClient["subscribeWorkspaceTopicControl"]>["subscribe"]
  >[0];
  const listeners = new Map<string, Listener>();
  const transportFailures = new Set<(error: DaemonConnectionError) => void>();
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
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockImplementation((_scope, options) => {
    const subscriptionId = String(++nextId);
    const onTransportFailure = options?.onTransportFailure;
    if (onTransportFailure) transportFailures.add(onTransportFailure);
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
      release: async () => {
        if (onTransportFailure) transportFailures.delete(onTransportFailure);
      },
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
            delegations,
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
  const disconnect = () => {
    for (const notify of transportFailures) notify(new DaemonConnectionError("connection lost"));
  };
  return { accessChange, disconnect, scope, topicKey };
}

it.each([true, false])(
  "leaves legacy topic cards local with topic control advertised: %s",
  async (control) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const subscribe = vi.spyOn(client, "subscribeWorkspaceTopicControl");
    const list = vi.spyOn(client, "listWorkspaceTopicControl");
    const readAutopilot = vi.spyOn(client, "getMainControlAutopilot");
    await mountTopicConversation(client, true, 1000, false, [], {
      legacyWorkspace: true,
      features: {
        topicWorkbenchV1: true,
        mainControlAuxiliaryModel: true,
        workspaceTopicControlV1: control,
        mainControlAutopilot: true,
      },
    });
    await expect.element(page.getByText("Topic a", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Topic b", { exact: true })).toBeVisible();
    expect(subscribe).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(readAutopilot).not.toHaveBeenCalled();
    expect(view.queryByTestId("workspace-autopilot")).toBeNull();
    expect(view.queryAllByTestId("topic-autopilot")).toHaveLength(0);
    for (const label of [
      "topicWorkbench.control.updateHost",
      "topicWorkbench.control.reportStatusUnavailable",
      "mainControlAutopilot.readError",
      "mainControlAutopilot.offline",
    ] as const) {
      expect(view.queryByText(i18n.t(label))).toBeNull();
    }
  },
);

it.each(["loading", "missing", "denied", "transport"] as const)(
  "shows a single report warning only for topic snapshot transport failure (%s)",
  async (outcome) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const { scope } = mockTopicWriteAccess(client, "write");
    const list = vi.mocked(client.listWorkspaceTopicControl);
    if (outcome === "loading") list.mockReturnValue(new Promise<never>(() => {}));
    if (outcome === "missing")
      list.mockResolvedValue({
        requestId: "list",
        result: {
          status: "ok",
          snapshot: { ...scope, snapshotEpoch: "epoch", revision: 1, nextCursor: null, topics: [] },
        },
      });
    if (outcome === "denied")
      list.mockResolvedValue({ requestId: "list", result: { status: "denied" } });
    if (outcome === "transport")
      list.mockRejectedValue(new DaemonConnectionError("connection lost"));
    await mountTopicConversation(client, true, 1000, false, [], {
      features: { workspaceTopicControlV1: true },
    });
    await expect.element(page.getByText("Topic b", { exact: true })).toBeVisible();
    expect(list).toHaveBeenCalled();
    if (outcome === "transport")
      await expect.element(page.getByTestId("topic-control-transport-error")).toBeVisible();
    expect(
      view.queryAllByText(i18n.t("topicWorkbench.control.reportStatusUnavailable")),
    ).toHaveLength(outcome === "transport" ? 1 : 0);
  },
);

function publishAutopilotWriteAccess(client: DaemonClient, access: "read_only" | "write") {
  client["handleSessionMessage"]({
    type: "status",
    payload: {
      status: "server_info",
      serverId,
      features: { mainControlAutopilot: true, workspaceTopicControlV1: true },
      permissions: access === "write" ? ["workspace.read", "workspace.write"] : ["workspace.read"],
    },
  });
}

async function openWorkspaceAutopilotSettings() {
  await page.getByTestId("test-workspace-actions").click();
  await page.getByRole("menuitem", { name: i18n.t("mainControlAutopilot.settings") }).click();
}

const autopilotDefaultCheckbox = () =>
  page.getByRole("checkbox", { name: i18n.t("mainControlAutopilot.workspaceSwitch") });

it.each([
  [
    new MainControlAutopilotRequestError("no provider", "main_control_unsupported"),
    "当前提供方或模式不支持自动推进。",
  ],
  [new MainControlAutopilotRequestError("legacy host rejection"), "暂时无法使用自动推进。"],
  [
    new MainControlAutopilotRequestError("write revoked", "access_denied"),
    "你没有管理自动推进的权限。",
  ],
  [new DaemonConnectionError("connection lost"), "未能确认更改，请检查连接后重试。"],
] as const)(
  "shows the correct Chinese feedback for an autopilot update rejection (%s)",
  async (failure, label) => {
    await i18n.changeLanguage("zh-CN");
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    mockTopicWriteAccess(client, "write");
    publishAutopilotWriteAccess(client, "write");
    vi.spyOn(client, "onMainControlAutopilotChanged").mockReturnValue(() => {});
    const read = vi.spyOn(client, "getMainControlAutopilot").mockResolvedValue({
      workspaceId: pane.workspaceId,
      status: "off",
      supported: true,
    });
    const update = vi.spyOn(client, "updateMainControlAutopilot").mockRejectedValue(failure);
    await mountTopicConversation(client, true, 1000, false, [], {
      features: { mainControlAutopilot: true, workspaceTopicControlV1: true },
    });
    await openWorkspaceAutopilotSettings();
    await autopilotDefaultCheckbox().click();
    await expect
      .element(page.getByTestId("workspace-autopilot").getByText(label, { exact: true }))
      .toBeVisible();
    expect(read).toHaveBeenCalledWith({ workspaceId: pane.workspaceId });
    expect(update).toHaveBeenCalledExactlyOnceWith({
      workspaceId: pane.workspaceId,
      action: "enable",
    });
    const connectionLabels = within(view.getByTestId("workspace-autopilot")).queryAllByText(
      i18n.t("mainControlAutopilot.updateError"),
    );
    expect(connectionLabels).toHaveLength(failure instanceof DaemonConnectionError ? 1 : 0);
    if (failure instanceof MainControlAutopilotRequestError && failure.reason === "access_denied") {
      await expect.element(autopilotDefaultCheckbox()).toBeDisabled();
    }
  },
);

it("keeps a disconnected report warning until a replacement snapshot finishes", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const { accessChange, disconnect, scope } = mockTopicWriteAccess(client, "write");
  const list = vi.mocked(client.listWorkspaceTopicControl);
  let setStatus = (_status: HostRuntimeSnapshot["connectionStatus"]) => {};
  await mountTopicConversation(client, true, 1000, false, [], {
    features: { workspaceTopicControlV1: true },
    captureHostConnection: (set) => {
      setStatus = set;
    },
  });
  await expect.element(page.getByText("Topic b", { exact: true })).toBeVisible();
  expect(view.queryByTestId("topic-control-transport-error")).toBeNull();
  act(() => {
    disconnect();
    setStatus("offline");
  });
  const warning = page.getByTestId("topic-control-transport-error");
  await expect.element(warning).toBeVisible();
  expect(view.queryAllByTestId("topic-control-transport-error")).toHaveLength(1);

  const replacement =
    Promise.withResolvers<Awaited<ReturnType<typeof client.listWorkspaceTopicControl>>>();
  list.mockReturnValueOnce(replacement.promise);
  act(() => {
    setStatus("online");
    accessChange("write", true);
  });
  await expect.element(warning).toBeVisible();
  expect(view.queryAllByTestId("topic-control-transport-error")).toHaveLength(1);
  await act(async () =>
    replacement.resolve({
      requestId: "recovered",
      result: {
        status: "ok",
        snapshot: { ...scope, snapshotEpoch: "epoch", revision: 2, nextCursor: null, topics: [] },
      },
    }),
  );
  await expect.element(warning).not.toBeInTheDocument();
});

it("prepares Main Control only with write access and starts only after support is confirmed", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  mockTopicWriteAccess(client, "read_only");
  publishAutopilotWriteAccess(client, "read_only");
  const scope = { workspaceId: pane.workspaceId };
  vi.spyOn(client, "onMainControlAutopilotChanged").mockReturnValue(() => {});
  let state: MainControlAutopilotState = {
    ...scope,
    status: "off",
    supported: false,
    canPrepare: true,
    unavailableReason: "main_control_unavailable",
  };
  const read = vi.spyOn(client, "getMainControlAutopilot").mockImplementation(async () => state);
  const update = vi
    .spyOn(client, "updateMainControlAutopilot")
    .mockImplementation(async ({ action }) => {
      state = { ...scope, status: action === "enable" ? "active" : "off", supported: true };
      return state;
    });
  await mountTopicConversation(client, true, 1000, false, [], {
    features: { mainControlAutopilot: true, workspaceTopicControlV1: true },
  });
  const toolbar = page.getByTestId("workspace-autopilot");
  await openWorkspaceAutopilotSettings();
  const prepare = page.getByRole("menuitem", { name: i18n.t("mainControlAutopilot.prepare") });
  await expect.poll(() => read.mock.calls).toEqual([[scope]]);
  await expect.element(toolbar.getByText(i18n.t("mainControlAutopilot.readOnly"))).toBeVisible();
  await expect.element(prepare).not.toBeInTheDocument();
  await expect.element(autopilotDefaultCheckbox()).not.toBeInTheDocument();
  act(() => publishAutopilotWriteAccess(client, "write"));
  await expect
    .element(
      toolbar.getByText(i18n.t("mainControlAutopilot.mainControlUnavailable"), { exact: true }),
    )
    .toBeVisible();
  await prepare.click();
  expect(update.mock.calls).toEqual([[{ ...scope, action: "prepare" }]]);
  await autopilotDefaultCheckbox().click();
  expect(update.mock.calls).toEqual([
    [{ ...scope, action: "prepare" }],
    [{ ...scope, action: "enable" }],
  ]);
  act(() => publishAutopilotWriteAccess(client, "read_only"));
  await expect.element(autopilotDefaultCheckbox()).toBeDisabled();
  await expect
    .element(toolbar.getByRole("button", { name: i18n.t("mainControlAutopilot.pause") }))
    .not.toBeInTheDocument();
});

it("pauses and retries an independent historical topic from the panel after snapshot details are lost", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const { accessChange } = mockTopicWriteAccess(client, "write");
  publishAutopilotWriteAccess(client, "write");
  const scope = { workspaceId: pane.workspaceId };
  const topicKey = "task:outside-visible-cards";
  const topicScope = { ...scope, topicKey };
  const rootKey = "msg:outside-visible-cards";
  const unknownKeys = ["task:missing-one", "task:missing-two"];
  let keys = [topicKey, rootKey, ...unknownKeys];
  const date = "2026-04-20T00:00:00.000Z";
  vi.spyOn(client, "listWorkspaceTasks").mockResolvedValue([
    {
      taskId: "outside-visible-cards",
      title: "Prepare the historical rollout",
      status: "in_progress",
      tier: "T1",
      participants: [],
      createdAt: date,
      updatedAt: date,
    },
  ]);
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    ...scope,
    requestId: "historical-topics",
    entries: [],
    error: null,
    anchors: [
      {
        ...scope,
        mainAgentId: agentId,
        topicKey: rootKey,
        rootMessageId: "outside-visible-cards",
        rootPromptText: "Review the older deployment",
        createdAt: date,
        updatedAt: date,
      },
    ],
  });
  let topicState: MainControlAutopilotState = { ...topicScope, status: "active", supported: false };
  let publish = (_state: MainControlAutopilotState) => {};
  vi.spyOn(client, "onMainControlAutopilotChanged").mockImplementation((listener) => {
    publish = listener;
    return () => {};
  });
  const firstRead = Promise.withResolvers<MainControlAutopilotState>();
  const get = vi
    .spyOn(client, "getMainControlAutopilot")
    .mockImplementationOnce(() => firstRead.promise)
    .mockImplementation(async ({ topicKey: requested }) => {
      if (requested === topicKey) return topicState;
      if (requested) return { ...scope, topicKey: requested, status: "active", supported: false };
      return { ...scope, status: "off", supported: false, topicStopKeys: keys };
    });
  const update = vi.spyOn(client, "updateMainControlAutopilot").mockImplementation(async () => {
    if (!topicState.pausePending) {
      topicState = { ...topicState, pausePending: true };
      publish({ ...topicState, topicStopKeys: keys });
      throw new DaemonConnectionError("pause not confirmed");
    }
    keys = keys.filter((key) => key !== topicKey);
    topicState = { ...topicState, status: "paused", pausePending: false };
    publish({ ...topicState, topicStopKeys: keys });
    return topicState;
  });
  await mountTopicConversation(client, true, 1000, false, [], {
    features: { mainControlAutopilot: true, workspaceTopicControlV1: true },
  });
  await expect.poll(() => get.mock.calls).toEqual([[scope]]);
  act(() => publish({ ...topicState, topicStopKeys: keys }));
  await act(async () =>
    firstRead.resolve({ ...scope, status: "off", supported: false, topicStopKeys: [] }),
  );
  const menu = page.getByTestId("autopilot-topic-stops");
  await expect.element(menu).toBeVisible();
  expect(get).not.toHaveBeenCalledWith(topicScope);
  // The header keeps its own write grant while topic controls are reloading.
  vi.mocked(client.listWorkspaceTopicControl).mockReturnValue(new Promise<never>(() => {}));
  act(() => accessChange("write", true));
  await menu.click();
  const stop = page.getByTestId(`autopilot-topic-stop-${topicKey}`);
  await expect.element(stop.getByText("Prepare the historical rollout")).toBeVisible();
  await expect
    .element(
      page.getByTestId(`autopilot-topic-stop-${rootKey}`).getByText("Review the older deployment"),
    )
    .toBeVisible();
  for (const [index, key] of unknownKeys.entries()) {
    await expect
      .element(
        page.getByTestId(`autopilot-topic-stop-${key}`).getByText(`Untitled topic ${index + 3}`),
      )
      .toBeVisible();
  }
  await expect
    .element(stop.getByText(i18n.t("mainControlAutopilot.pause"), { exact: true }))
    .toBeVisible();
  await stop.click();
  await expect
    .element(stop.getByText(i18n.t("mainControlAutopilot.pauseError"), { exact: true }))
    .toBeVisible();
  act(() => publishAutopilotWriteAccess(client, "read_only"));
  await expect.element(menu).toHaveAttribute("aria-expanded", "false");
  await menu.click();
  await expect.element(stop).toBeDisabled();
  expect(update).toHaveBeenCalledTimes(1);
  act(() => publishAutopilotWriteAccess(client, "write"));
  await expect.element(menu).toHaveAttribute("aria-expanded", "false");
  await menu.click();
  await stop.click();
  expect(update.mock.calls).toEqual([
    [{ ...topicScope, action: "pause" }],
    [{ ...topicScope, action: "pause" }],
  ]);
  await expect.element(stop).not.toBeInTheDocument();
  await expect
    .element(menu)
    .toHaveAccessibleName(i18n.t("mainControlAutopilot.topicStops", { count: 3 }));
});

function addRouteSpecialists(ids: readonly string[]) {
  const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
  store.setAgents(
    serverId,
    new Map([
      [agentId, main],
      ...ids.map(
        (id) =>
          [
            id,
            {
              ...main,
              id,
              title: id,
              labels: {},
              parentAgentId: agentId,
            },
          ] as const,
      ),
    ]),
  );
}

function enableRoutePreviews(client: DaemonClient) {
  allowRouteAgentSend(client);
  vi.spyOn(client, "getDaemonConfig").mockResolvedValue({
    requestId: "route-preview-config",
    config: MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: false },
      mainControlAuxiliaryModel: {
        provider: "openai",
        model: "test-model",
        fastRouteEnabled: true,
      },
    }),
  });
}

function allowRouteAgentSend(client: DaemonClient) {
  return vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId,
    hostname: null,
    version: null,
    permissions: ["workspace.write", "hub.execute"],
  });
}

it("routes explicit root sends with previews disabled and keeps file mentions and conflicting parts on Main", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  allowRouteAgentSend(client);
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const preview = vi.spyOn(client, "recommendMainControlRoute");
  const settings = await mountTopicConversation(client, true, 390);
  await act(async () => addRouteSpecialists(["reviewer"]));
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const sendButton = page.getByRole("button", { name: "Send message", exact: true });
  const burstToggle = page.getByRole("switch", { name: /Multi-part drafts/ });
  await input.fill("@reviewer check the implementation");
  await sendButton.click();
  await vi.waitFor(() =>
    expect(send.mock.calls[0]?.slice(0, 2)).toEqual([
      "reviewer",
      "@reviewer check the implementation",
    ]),
  );
  await expect.element(input).toHaveValue("");
  await input.fill("@主控 read the result");
  await sendButton.click();
  await vi.waitFor(() => expect(send.mock.calls[1]?.[0]).toBe(agentId));
  await expect.element(input).toHaveValue("");
  await input.fill("status");
  await sendButton.click();
  await vi.waitFor(() => expect(send.mock.calls[2]?.[0]).toBe(agentId));
  await expect.element(input).toHaveValue("");

  await act(async () => {
    useDraftStore.getState().saveDraftInput({
      draftKey: buildDraftStoreKey({ serverId, agentId }),
      draft: {
        text: "",
        attachments: [
          { kind: "workspace_file", path: "reviewer.txt", selection: { kind: "whole_file" } },
        ],
      },
    });
  });
  await input.fill("@reviewer.txt read this file");
  await sendButton.click();
  await vi.waitFor(() => expect(send.mock.calls[3]?.[0]).toBe(agentId));
  await expect.element(input).toHaveValue("");

  await expect.element(burstToggle).toHaveAttribute("aria-checked", "false");
  await burstToggle.click();
  await expect.element(burstToggle).toHaveAttribute("aria-checked", "true");
  expect(settings.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({ burstDraftEnabled: true });
  await input.fill("@reviewer first part");
  await page.getByTestId("composer-burst-store").click();
  await input.fill("@reviewer second part");
  const burstSend = page.getByRole("button", { name: "Send 2 parts", exact: true });
  await expect.element(burstSend).toBeEnabled();
  expect(burstSend.element().textContent).toBe("");
  await burstSend.click();
  await vi.waitFor(() => expect(send.mock.calls[4]?.[0]).toBe("reviewer"));
  await expect.element(input).toHaveValue("");
  await input.fill("@reviewer first part");
  await page.getByTestId("composer-burst-store").click();
  await input.fill("@main second part");
  await page.getByRole("button", { name: "Send 2 parts", exact: true }).click();
  await vi.waitFor(() => expect(send.mock.calls[5]?.[0]).toBe(agentId));
  expect(preview).not.toHaveBeenCalled();
});

it("sends a recommended specialist the staged snapshot once and keeps its attachment across a failed retry", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  enableRoutePreviews(client);
  const response = Promise.withResolvers<Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>>();
  const send = vi
    .spyOn(client, "sendAgentMessage")
    .mockReturnValueOnce(response.promise)
    .mockResolvedValue({});
  const target = { kind: "agent", id: "reviewer" } as const;
  const recommend = vi
    .spyOn(client, "recommendMainControlRoute")
    .mockImplementation(async (draft) => ({
      requestId: draft.draftVersion,
      draftVersion: draft.draftVersion,
      recommendations: [{ target, title: "Reviewer", reason: "Owns the tests" }],
    }));
  const settings = await mountTopicConversation(client, true, 390, false, [], {
    features: { mainControlAuxiliaryModel: true },
  });
  await act(async () => {
    addRouteSpecialists(["reviewer"]);
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      sendBehavior: "steer",
      burstDraftEnabled: true,
    });
  });
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const attachment = {
    kind: "workspace_file" as const,
    path: "private/source.ts",
    selection: { kind: "whole_file" as const },
  };
  await act(async () =>
    useDraftStore.getState().saveDraftInput({
      draftKey: buildDraftStoreKey({ serverId, agentId }),
      draft: { text: "", attachments: [attachment] },
    }),
  );
  await input.fill("Check the tests\n\nwith their attachments");
  await page.getByTestId("composer-burst-store").click();
  await input.fill("Then report the result");
  const choice = page.getByTestId("main-control-route-agent-reviewer");
  await expect.element(choice).toBeVisible();
  expect(recommend.mock.lastCall?.[0]).toEqual(
    expect.objectContaining({
      parts: ["Check the tests\n\nwith their attachments", "Then report the result"],
      hasAttachments: true,
    }),
  );
  expect(JSON.stringify(recommend.mock.calls)).not.toContain(attachment.path);
  const sends = page.getByRole("button", { name: "Send 2 parts", exact: true });
  const oldChoice = choice.element();
  const sendElement = sends.element();
  await act(async () => {
    oldChoice.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    oldChoice.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    sendElement.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const first = send.mock.calls[0]!;
  expect(first[0]).toBe("reviewer");
  expect(first[1]).toContain("Then report the result");
  expect(first[2]).toEqual(
    expect.objectContaining({
      messageId: expect.any(String),
      activeTurnBehavior: "steer",
      attachments: [expect.objectContaining({ text: `Workspace file: ${attachment.path}` })],
    }),
  );
  await act(async () => response.reject(new Error("delivery failed")));
  await expect.element(input).toHaveValue("Then report the result");
  await expect.element(choice).toBeVisible();
  await choice.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]).toEqual(first);
  await expect.element(input).toHaveValue("");
});

it("uses the verified topic specialist and keeps the draft if the target changes to Main", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  enableRoutePreviews(client);
  const recipient = { targetServerId: serverId, targetAgentId: "reviewer" };
  const delegationId = "review-delegation";
  const { scope, topicKey } = mockTopicWriteAccess(client, "write", [
    { delegationId, recipient, state: "running" },
  ]);
  const ordinary = vi.spyOn(client, "sendAgentMessage");
  const thread = vi.spyOn(client, "replyWorkspaceTopic");
  const route = vi.mocked(client.resolveWorkspaceTopicControlTarget);
  const target = { kind: "topic", id: topicKey } as const;
  vi.spyOn(client, "listWorkspaceTasks").mockResolvedValue([]);
  vi.spyOn(client, "recommendMainControlRoute").mockImplementation(async (draft) => ({
    requestId: draft.draftVersion,
    draftVersion: draft.draftVersion,
    recommendations: [{ target, title: "Topic a", reason: "Owns the tests" }],
  }));
  const resolved = {
    status: "resolved",
    scope: { ...scope, rootMessageId: "a", topicKey },
    recipient,
    delegationId,
    allowedIntents: ["queue"],
    routeRevision: "verified",
  } as const;
  route.mockImplementation(async () => ({
    requestId: "target",
    result: { ...resolved, allowedIntents: ["queue"] },
  }));
  const deliver = vi
    .spyOn(client, "sendWorkspaceTopicControlInput")
    .mockImplementation(async (request) => ({
      requestId: "send",
      result: {
        status: "accepted",
        receipt: {
          clientMessageId: request.clientMessageId,
          delegationId,
          recipient,
          operationId: "route-send",
          deliveryState: "queued",
          revision: 1,
          updatedAt: "2026-04-20T00:00:00.000Z",
        },
      },
    }));
  await mountTopicConversation(client, true, 390, false, [], {
    features: { mainControlAuxiliaryModel: true, workspaceTopicControlV1: true },
  });
  await act(async () => {
    addRouteSpecialists(["reviewer"]);
    useTopicStreamViewStore
      .getState()
      .setExplicitControlRecipient(
        buildTopicControlSelectionKey({ ...scope, serverId, topicKey }),
        delegationId,
      );
  });
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const choice = page.getByTestId("main-control-route-topic-msg:a");
  await input.fill("Check the tests in this topic");
  await expect.element(choice).toBeVisible();
  route.mockImplementationOnce(async () => ({
    requestId: "changed",
    result: {
      ...resolved,
      allowedIntents: ["queue"],
      recipient: { ...recipient, targetAgentId: agentId },
    },
  }));
  await choice.click();
  await expect.element(input).toHaveValue("Check the tests in this topic");
  await expect.element(choice).toBeVisible();
  expect(deliver).not.toHaveBeenCalled();
  expect(thread).not.toHaveBeenCalled();

  await choice.click();
  await vi.waitFor(() =>
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...scope,
        topicKey,
        delegationId,
        routeRevision: "verified",
        text: "Check the tests in this topic",
      }),
    ),
  );
  await expect.element(input).toHaveValue("");
  expect(ordinary).not.toHaveBeenCalled();
  expect(thread).not.toHaveBeenCalled();
});

it("invalidates old recommendations on preference and topic changes and sends while a preview is pending", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  enableRoutePreviews(client);
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const drafts: Array<
    ReturnType<
      typeof Promise.withResolvers<Awaited<ReturnType<DaemonClient["recommendMainControlRoute"]>>>
    >
  > = [];
  const recommend = vi.spyOn(client, "recommendMainControlRoute").mockImplementation(() => {
    const response =
      Promise.withResolvers<Awaited<ReturnType<DaemonClient["recommendMainControlRoute"]>>>();
    drafts.push(response);
    return response.promise;
  });
  const settings = await mountTopicConversation(client, true, 390, false, [], {
    features: { mainControlAuxiliaryModel: true },
  });
  await act(async () => addRouteSpecialists(["reviewer"]));
  const input = page.getByRole("textbox", { name: "Message agent..." });
  await input.fill("Review the change");
  await vi.waitFor(() => expect(recommend).toHaveBeenCalledTimes(1));
  const target = { kind: "agent", id: "reviewer" } as const;
  const resolve = (index: number) => {
    const [draft] = recommend.mock.calls[index]!;
    drafts[index]!.resolve({
      requestId: draft.draftVersion,
      draftVersion: draft.draftVersion,
      recommendations: [{ target, title: "Reviewer", reason: "Owns the tests" }],
    });
  };
  await act(async () => resolve(0));
  const bar = page.getByTestId("main-control-route-recommendations");
  await expect.element(bar).toBeVisible();
  const staleChoice = page.getByTestId("main-control-route-agent-reviewer").element();
  await act(async () => {
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      sendBehavior: "interrupt",
    });
    staleChoice.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect.element(bar).not.toBeInTheDocument();
  expect(send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(recommend).toHaveBeenCalledTimes(2));
  const topicAgentKey = buildTopicAgentKey(serverId, agentId);
  await act(async () =>
    useTopicStreamViewStore.getState().setActiveReplyTopic(topicAgentKey, {
      topicKey: "msg:a",
      rootMessageId: "a",
      promptPreview: "Topic a",
      routeMode: "main",
    }),
  );
  expect(recommend.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => resolve(1));
  await expect.element(bar).not.toBeInTheDocument();
  await act(async () =>
    useTopicStreamViewStore.getState().setActiveReplyTopic(topicAgentKey, null),
  );
  await vi.waitFor(() => expect(recommend).toHaveBeenCalledTimes(3));
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await vi.waitFor(() =>
    expect(send.mock.calls[0]?.slice(0, 2)).toEqual([agentId, "Review the change"]),
  );
  expect(recommend.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => resolve(2));
  await expect.element(bar).not.toBeInTheDocument();
});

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
  const draftKey =
    buildTopicReplyDraftKey({
      serverId,
      workspaceId: pane.workspaceId,
      agentId,
      topicKey,
    }) + ":unverified-recipient";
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
  await activateCompactTopicReply("msg:a", "a", "Topic a");
  const input = page.getByRole("textbox", { name: "Message agent..." });
  await expect.element(input).toHaveValue("@main Keep this compact draft");
  await expect
    .element(page.getByRole("button", { name: "Send message", exact: true }))
    .toBeDisabled();
  await act(async () => accessChange("write", true));
  await expect
    .element(page.getByTestId("composer-file-attachment-pill"))
    .toHaveTextContent("kept.txt");
  const sendButton = page.getByRole("button", { name: "Send message", exact: true });
  await expect.element(sendButton).toBeEnabled();

  await act(async () => accessChange("read_only"));
  await expect.element(input).toBeEnabled();
  await expect.element(sendButton).toBeDisabled();
  await expect
    .element(page.getByTestId("composer-error"))
    .toHaveTextContent(i18n.t("topicWorkbench.control.writeUnavailable"));
  await input.fill("@main Updated while read-only");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(reply).not.toHaveBeenCalled();
  await expect.element(input).toHaveValue("@main Updated while read-only");
  await vi.waitFor(() =>
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
      "@main Updated while read-only",
    ),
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
        text: "@main Updated while read-only",
        routeMode: "main",
        attachments: [expect.objectContaining({ id: "kept" })],
      }),
    ),
  );
});

it.each([
  { missingTopic: false, topicKey: "msg:a" },
  { missingTopic: true, topicKey: "msg:b" },
])(
  "ignores retired compact decision targets and never calls decideWorkspaceTopic (missing topic: $missingTopic)",
  async ({ topicKey }) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    mockTopicWriteAccess(client, "write");
    const decide = vi.spyOn(client, "decideWorkspaceTopic");
    await mountTopicConversation(client, true, 390, false, [], {
      features: { workspaceTopicControlV1: true, workspaceButlerV1: true },
    });
    const target = {
      topicKey,
      rootMessageId: topicKey.slice(4),
      promptPreview: "Approval topic",
      routeMode: "auto",
      decisionContext: {
        kind: "task_blocking_question",
        question: "第一行问题\n第二行问题",
      },
    } as const;
    const agentKey = buildTopicAgentKey(serverId, agentId);
    await act(async () => useTopicStreamViewStore.getState().setActiveReplyTopic(agentKey, target));
    await expect.element(page.getByTestId("compact-topic-reply-context")).not.toBeInTheDocument();
    expect(decide).not.toHaveBeenCalled();
  },
);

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
    await activateCompactTopicReply(topicKey, "a", "Topic a");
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

it("sends a bound confirmation in the compact topic composer and removes it from Pending only on host resolution", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const topicKey = "msg:a";
  const reportId = "main-output:message:confirm-topic-a";
  const preview = "Confirmation: Approve topic A?";
  const draftKey = buildTopicReplyDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId,
    topicKey,
  });
  const drafts = useDraftStore.getState();
  drafts.saveDraftInput({
    draftKey,
    draft: {
      text: "Proceed with topic A",
      attachments: [
        createQuoteAttachment({ text: preview, reportId, topicKey, rootMessageId: "a" }),
      ],
    },
  });
  const receipt = {
    requestId: "reply",
    workspaceId: pane.workspaceId,
    topicKey,
    routedTo: "main" as const,
    targetAgentId: agentId,
    entry: null,
    error: null,
  };
  const reply = vi
    .spyOn(client, "replyWorkspaceTopic")
    .mockResolvedValueOnce({ ...receipt, error: "Topic reply rejected" })
    .mockResolvedValue(receipt);
  try {
    const settings = await mountTopicConversation(client, true, 390, false, [], {
      features: { workspaceTopicReadEntries: true },
    });
    const entry = {
      entryId: reportId,
      kind: "confirmation" as const,
      preview,
      timestampMs: 1,
      topicKey,
    };
    const snapshot = {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      revision: 1,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      summary: { epoch: "browser-epoch", entries: [entry], unreadEntryIds: [reportId] },
    };
    const scopeKey = buildSubagentReportScopeKey({
      serverId,
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
    });
    act(() => applyTopicReadSnapshotToCache(settings, serverId, snapshot));
    await activateCompactTopicReply(topicKey, "a", "Topic a", "main");
    const input = page.getByRole("textbox", { name: "Message agent..." });
    await expect.element(input).toHaveValue("Proceed with topic A");
    await expect
      .poll(() => useSubagentReportsStore.getState().summaryByScope[scopeKey]?.warningCount)
      .toBe(1);
    const send = page.getByRole("button", { name: "Send message", exact: true });
    await send.click();
    await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
    await expect
      .element(page.getByTestId("composer-error"))
      .toHaveTextContent("Topic reply rejected");
    await expect.element(input).toHaveValue("Proceed with topic A");
    expect(useSubagentReportsStore.getState().summaryByScope[scopeKey]?.warningCount).toBe(1);

    await send.click();
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
    for (const [request] of reply.mock.calls) {
      expect(request).toEqual(
        expect.objectContaining({ topicKey, routeMode: "main", reportReplyId: reportId }),
      );
    }
    await expect.element(input).toHaveValue("");
    expect(useSubagentReportsStore.getState().summaryByScope[scopeKey]?.warningCount).toBe(1);
    act(() =>
      applyTopicReadSnapshotToCache(settings, serverId, {
        ...snapshot,
        revision: 2,
        summary: {
          ...snapshot.summary,
          entries: [{ ...entry, resolved: true }],
          unreadEntryIds: [],
        },
      }),
    );
    await expect
      .poll(() => useSubagentReportsStore.getState().summaryByScope[scopeKey]?.warningCount)
      .toBe(0);

    await activateCompactTopicReply(topicKey, "a", "Topic a", "main");
    await input.fill("Ordinary follow-up");
    await send.click();
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(3));
    expect(reply.mock.calls[2]?.[0]).not.toHaveProperty("reportReplyId");
  } finally {
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
  }
});

it("sends a legacy explicit reply individually while ordinary burst drafts are enabled", async () => {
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
  const settings = await mountTopicConversation(client, true, 390);
  act(() => {
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      burstDraftEnabled: true,
    });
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
  await activateCompactTopicReply(topicKey, "a", "Topic a");
  const input = page.getByRole("textbox", { name: "Message agent..." });
  await input.fill("Legacy topic follow-up");
  await expect.element(page.getByTestId("composer-burst-store")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey,
        rootMessageId: "a",
        routeMode: "auto",
        text: "Legacy topic follow-up",
      }),
    ),
  );
  await expect.element(input).toHaveValue("");
  expect(resolveRecipient).not.toHaveBeenCalled();
});

it("keeps ordinary quotes and text in one send, across a topic authority loss and burst toggle", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const { accessChange, topicKey } = mockTopicWriteAccess(client, "write");
  const ordinary = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const reply = vi.spyOn(client, "replyWorkspaceTopic");
  const settings = await mountTopicConversation(client, true, 390, false, [], {
    features: { workspaceTopicControlV1: true },
  });
  const setBurst = (burstDraftEnabled: boolean) =>
    act(async () => {
      settings.setQueryData(APP_SETTINGS_QUERY_KEY, { ...DEFAULT_APP_SETTINGS, burstDraftEnabled });
    });
  await setBurst(true);
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const storePart = page.getByTestId("composer-burst-store");
  const tray = page.getByTestId("composer-burst-tray");
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const quote = {
    kind: "quote" as const,
    id: "quote-for-topic-a",
    label: "参考\n来源",
    text: "第一行\n第二行\n第三行",
    topicKey,
    rootMessageId: "a",
  };
  await input.fill("Ordinary first part");
  await storePart.click();
  await expect.element(tray.getByText("Ordinary first part", { exact: true })).toBeVisible();
  await act(async () => accessChange("read_only"));
  await setBurst(false);
  await act(async () => {
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "", attachments: [quote] } });
  });
  await expect
    .element(page.getByTestId("composer-quote-card"))
    .toHaveTextContent("第一行 第二行 第三行");
  await input.fill("Ordinary last part");
  await setBurst(true);
  await page.getByRole("button", { name: "Send 2 parts", exact: true }).click();
  await vi.waitFor(() => {
    expect(ordinary).toHaveBeenCalledOnce();
    const sent = ordinary.mock.calls[0];
    expect(sent[0]).toBe(agentId);
    expect(sent[1]).toContain("Ordinary first part");
    expect(sent[1]).toContain("> 第一行\n> 第二行\n> 第三行\n\nOrdinary last part");
  });
  expect(reply).not.toHaveBeenCalled();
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
    await activateCompactTopicReply("msg:a", "a", "Topic a");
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
      await quoteTimelinePassage();
      expect(drafts.getDraftInput(draftKey("msg:a"))?.attachments.map(({ kind }) => kind)).toEqual([
        "file",
      ]);
      await expect
        .element(page.getByText("Wait for the current reply to finish before quoting."))
        .toBeVisible();
    }
    await activateCompactTopicReply("msg:b", "b", "Topic b");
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
    await activateCompactTopicReply("msg:a", "a", "Topic a");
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

it("quotes the source report intact and can remove it in the narrow fullscreen composer", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const ordinary = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const reply = vi.spyOn(client, "replyWorkspaceTopic");
  const body = `第一行：${"很长的中文原文".repeat(100)}\n\n第二行\n最后一行`;
  const report: StreamItem = {
    kind: "tool_call",
    id: "chinese-report",
    turnId: "report-turn",
    timestamp: new Date("2026-04-20T00:01:00.000Z"),
    timelineCursor: { epoch: "browser-epoch", seq: 2 },
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: "chinese-report",
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: {
          event: "message",
          sender: { id: "child", title: "评审\n报告" },
          rootMessageId: "a",
          text: body,
        },
      },
    },
  };
  let editor: ComposerEditingSession | undefined;
  await mountTopicConversation(client, true, 390, false, [report], {
    captureEditingSession: (session) => {
      editor = session;
    },
  });
  const quote = page.getByTestId("agent-source-quote");
  await quote.click();
  const card = page.getByTestId("composer-quote-card");
  const remove = card.getByTestId("composer-quote-card-remove");
  await expect.element(card).toHaveTextContent("最后一行");
  await expect.element(remove).toBeVisible();
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  await vi.waitFor(() =>
    expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([
      expect.objectContaining({ text: body, topicKey: "msg:a", rootMessageId: "a" }),
    ]),
  );
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const draftText = "主控草稿第一行\n主控草稿第二行\n主控草稿第三行\n主控草稿第四行";
  await input.fill(draftText);
  act(() => editor!.setFullscreen(true));
  await expect.element(page.getByTestId("composer-fullscreen")).toBeVisible();
  const cardBounds = card.element().getBoundingClientRect();
  const removeBounds = remove.element().getBoundingClientRect();
  expect(cardBounds.height).toBeLessThanOrEqual(removeBounds.height + 2);
  expect(removeBounds.right).toBeLessThanOrEqual(cardBounds.right);
  await remove.click();
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(input).toHaveValue(draftText);
  await page.getByRole("button", { name: "Exit fullscreen" }).click();
  await quote.click();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await vi.waitFor(() => {
    expect(ordinary).toHaveBeenCalledOnce();
    expect(ordinary.mock.calls[0][1]).toBe(
      '> Quoted source (context only): {"topicKey":"msg:a","rootMessageId":"a","label":"评审\\n报告"}\n>\n' +
        body
          .split("\n")
          .map((line) => (line ? `> ${line}` : ">"))
          .join("\n") +
        `\n\n${draftText}`,
    );
  });
  expect(reply).not.toHaveBeenCalled();
});

it("cancels a narrow fullscreen topic reply and preserves both drafts", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const reply = vi.spyOn(client, "replyWorkspaceTopic");
  const title = `多行话题标题\n${"很长的话题预览".repeat(100)}\n结束`;
  let editor: ComposerEditingSession | undefined;
  await mountTopicConversation(client, true, 390, false, [], {
    sameTopicPrompt: title,
    captureEditingSession: (session) => {
      editor = session;
    },
  });
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const rootText = "主控原有草稿";
  const replyText = "话题专用第一行\n话题专用第二行\n话题专用第三行\n话题专用第四行";
  await input.fill(rootText);
  await activateCompactTopicReply("msg:a", "a", title);
  await input.fill(replyText);
  act(() => editor!.setFullscreen(true));
  const context = page.getByTestId("compact-topic-reply-context");
  const cancel = context.getByTestId("compact-topic-reply-cancel");
  await expect.element(cancel).toBeVisible();
  const bounds = context.element().getBoundingClientRect();
  expect(bounds.height).toBeLessThanOrEqual(cancel.element().getBoundingClientRect().height + 2);
  expect(cancel.element().getBoundingClientRect().right).toBeLessThanOrEqual(bounds.right);
  await cancel.click();
  await expect.element(context).not.toBeInTheDocument();
  await expect.element(input).toHaveValue(rootText);
  const exit = page.getByRole("button", { name: "Exit fullscreen" });
  await exit.click();
  await activateCompactTopicReply("msg:a", "a", title);
  await expect.element(input).toHaveValue(replyText);
  expect(reply).not.toHaveBeenCalled();
  for (const draftKey of [
    buildDraftStoreKey({ serverId, agentId }),
    buildTopicReplyDraftKey({
      serverId,
      workspaceId: pane.workspaceId,
      agentId,
      topicKey: "msg:a",
    }),
  ]) {
    useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
  }
});

it.each([false, true])(
  "sends the Timeline range to Main even when both messages identify one topic (%s)",
  async (bothAttributed) => {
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
      text: "话题 B 的完整首行。",
    };
    const second = {
      ...quoteAnswer,
      ...(bothAttributed ? topic : {}),
      id: "quote-second",
      messageId: "quote-second",
      turnId: first.turnId,
      timelineCursor: { ...quoteAnswer.timelineCursor, seq: 3 },
      text: "同一轮的第二行。",
    };
    await mountTopicConversation(client, true, 1000, false, [first, second]);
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
      await expect.element(page.getByTestId("composer-quote-card")).toHaveTextContent(first.text);
      const attachment = useDraftStore
        .getState()
        .getDraftInput(buildDraftStoreKey({ serverId, agentId }))?.attachments[0];
      expect(attachment).toEqual(
        expect.objectContaining({
          kind: "quote",
          text: quotedText,
          ...(bothAttributed ? topic : {}),
        }),
      );
      await page.getByRole("textbox").fill("Please compare these results.");
      await userEvent.click(page.getByRole("button", { name: "Send message", exact: true }));
      await vi.waitFor(() =>
        expect(ordinary).toHaveBeenCalledExactlyOnceWith(
          agentId,
          expect.stringContaining("Please compare these results."),
          expect.any(Object),
        ),
      );
      expect(reply).not.toHaveBeenCalled();
      const sentPrompt = ordinary.mock.calls[0]?.[1];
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

it.each(["ordinary", "reply"] as const)(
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
      if (target) {
        act(() => {
          useTopicStreamViewStore.getState().setActiveReplyTopic(agentKey, target);
        });
      }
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

it.each(["turn-quote-reply", "agent-source-quote"] as const)(
  "sends the side chat's %s through the ordinary Main composer",
  async (quoteButton) => {
    const sourceAgentId = "main-source";
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
    const reply = vi.spyOn(client, "replyWorkspaceTopic");
    const navigate = vi.mocked(navigateToWorkspace).mockClear().mockReturnValue("/workspace");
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
    const ordinaryKey = buildDraftStoreKey({ serverId, agentId: sourceAgentId });
    const drafts = useDraftStore.getState();
    const body = "侧聊原文第一行\n\n第二行\n完整结尾";
    const answer = {
      ...quoteAnswer,
      text: body,
      turnId: "side-turn",
      topicKey: "msg:b",
      rootMessageId: "b",
    };
    const report: StreamItem = {
      kind: "tool_call",
      id: "side-report",
      turnId: "side-report-turn",
      timestamp: quoteAnswer.timestamp,
      timelineCursor: { epoch: "browser-epoch", seq: 3 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "side-report",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            event: "message",
            sender: { id: "side-specialist", title: "侧聊报告" },
            reportStatus: "completed",
            rootMessageId: "b",
            text: body,
          },
        },
      },
    };
    const explicitDraft = { text: "Already selected topic draft", attachments: [] };
    drafts.saveDraftInput({ draftKey, draft: explicitDraft });
    drafts.saveDraftInput({
      draftKey: ordinaryKey,
      draft: { text: "Compare this", attachments: [] },
    });
    try {
      const settings = await mountTopicConversation(client, true, 390, false, [answer, report], {
        sideChatSourceId: sourceAgentId,
      });
      act(() => {
        useTopicStreamViewStore.getState().setActiveReplyTopic(sourceKey, target);
      });
      await page.getByTestId(quoteButton).click();
      await vi.waitFor(() =>
        expect(navigate).toHaveBeenCalledExactlyOnceWith({
          serverId,
          workspaceId: pane.workspaceId,
          target: { kind: "agent", agentId: sourceAgentId },
          asTab: true,
        }),
      );
      expect(useTopicStreamViewStore.getState().activeReplyTopicByAgentKey[sourceKey]).toBeNull();
      expect(drafts.getDraftInput(draftKey)).toEqual(explicitDraft);
      expect(drafts.getDraftInput(ordinaryKey)?.attachments).toEqual([
        expect.objectContaining({ text: body, topicKey: "msg:b", rootMessageId: "b" }),
      ]);

      const mainPane = specialistPaneValue(pane, pane.host, "side-source-tab", {
        kind: "agent",
        agentId: sourceAgentId,
      });
      await act(async () => {
        store.applyAgentTimelineResponseState(serverId, sourceAgentId, {
          items: [],
          head: [],
          range: null,
          older: "none",
          newer: false,
          synchronized: true,
          acknowledgedClientMessageIds: [],
        });
        root.render(
          <QueryClientProvider client={settings}>
            <ConversationShell>
              <ConversationPane paneValue={mainPane}>
                <AgentConversationPanel />
              </ConversationPane>
            </ConversationShell>
          </QueryClientProvider>,
        );
      });
      await expect.element(page.getByRole("textbox")).toHaveValue("Compare this");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledExactlyOnceWith(
          sourceAgentId,
          `> Quoted source (context only): ${JSON.stringify({
            topicKey: "msg:b",
            rootMessageId: "b",
            ...(quoteButton === "turn-quote-reply" ? { sourceMessageId: "quote-answer" } : {}),
            label: quoteButton === "turn-quote-reply" ? "Quote reply" : "侧聊报告",
          })}\n>\n> 侧聊原文第一行\n>\n> 第二行\n> 完整结尾\n\nCompare this`,
          expect.objectContaining({ attachments: [] }),
        ),
      );
      expect(reply).not.toHaveBeenCalled();
      expect(drafts.getDraftInput(draftKey)).toEqual(explicitDraft);
    } finally {
      navigate.mockRestore();
      useTopicStreamViewStore.getState().setActiveReplyTopic(sourceKey, null);
      for (const key of [draftKey, ordinaryKey])
        drafts.clearDraftInput({ draftKey: key, lifecycle: "abandoned" });
    }
  },
);

function quoteReport(
  sender: { id: string; title?: string },
  turnId: string,
  seq: number,
  text: string,
  rootMessageId?: string,
  options?: { asPeerMessage?: boolean },
): StreamItem {
  return {
    kind: "tool_call",
    id: `rendered-report-${sender.id}`,
    turnId,
    timestamp: quoteAnswer.timestamp,
    timelineCursor: { ...quoteAnswer.timelineCursor, seq },
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: `paseo-agent-message:report-${sender.id}`,
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: {
          event: "message",
          sender,
          ...(options?.asPeerMessage ? {} : { reportStatus: "completed" as const }),
          text,
          ...(rootMessageId ? { rootMessageId } : {}),
        },
      },
    },
  };
}

function readQuotedPrompt(prompt: string) {
  const sources: Array<Record<string, unknown>> = [];
  const text = prompt.replace(/^> Quoted source \(context only\): (.+)$/gm, (_, json: string) => {
    sources.push(JSON.parse(json));
    return "> Quoted source (context only): [metadata]";
  });
  return { text, sources };
}

function expectedQuotedBlock(body: string) {
  return [
    "> Quoted source (context only): [metadata]",
    ">",
    ...body.split("\n").map((line) => (line ? `> ${line}` : ">")),
  ].join("\n");
}

it.each([
  ["report header", "single"],
  ["report header", "burst"],
  ["turn footer", "single"],
  ["turn footer", "burst"],
] as const)("sends no-topic %s quotes intact in %s mode", async (entry, sendMode) => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const reply = vi.spyOn(client, "replyWorkspaceTopic");
  const senders = [
    { id: "nora-reviewer", title: "Nora Reviewer" },
    { id: "mei-verifier-without-a-title" },
  ] as const;
  const parentTitle = "Workspace Main";
  const reportEntry = entry === "report header";
  const paragraph = "Preserve the complete report. ".repeat(8).trimEnd();
  const fence = "```";
  const reportBody = `${fence}txt\n${paragraph}\n\nFinal line.\n${fence}`;
  const parentBody = `**Main conclusion**\n\n${paragraph}\nFinal line.`;
  const items = senders.flatMap<StreamItem>((sender, index) => {
    const turnId = `turn-${index}`;
    const report = quoteReport(
      sender,
      turnId,
      index * 2 + 1,
      `Report to parent (completed):\n\n${reportBody}`,
      undefined,
      { asPeerMessage: reportEntry },
    );
    if (reportEntry) return [report];
    return [
      report,
      {
        ...quoteAnswer,
        id: `parent-row-${index}`,
        messageId: `parent-reply-${index}`,
        turnId,
        text: index === 0 ? parentBody : quoteAnswer.text,
        timelineCursor: { ...quoteAnswer.timelineCursor, seq: index * 2 + 2 },
      },
    ];
  });
  const settings = await mountTopicConversation(client, false, 390, false, items);
  await act(async () => {
    store.setAgents(serverId, (agents) =>
      new Map(agents).set(agentId, {
        ...agents.get(agentId)!,
        title: parentTitle,
      }),
    );
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      burstDraftEnabled: sendMode === "burst",
    });
  });

  const clickQuote = async (index: number) => {
    if (reportEntry) {
      await page.getByTestId("agent-source-quote").nth(index).click();
      return;
    }
    const quote = page.getByTestId("turn-quote-reply").nth(index);
    if (index === 0) {
      await quote.click();
      return;
    }
    const row = page.getByText(quoteAnswer.text, { exact: true });
    await expect.element(row).toBeVisible();
    const text = document.createTreeWalker(row.element(), NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Quote this passage".length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => {
      fireEvent.pointerDown(quote.element());
      selection.removeAllRanges();
      fireEvent.click(quote.element());
    });
  };
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const card = page.getByTestId("composer-quote-card");
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  try {
    await clickQuote(0);
    await expect.element(card).toBeVisible();
    if (sendMode === "burst") {
      await input.fill("Compare the first quote");
      await page.getByTestId("composer-burst-store").click();
      await expect.element(page.getByTestId("composer-burst-count")).toHaveTextContent("1");
      await expect.element(card).not.toBeInTheDocument();
    }
    await clickQuote(1);
    await input.fill("Compare both quotes");
    await page
      .getByRole("button", {
        name: sendMode === "burst" ? "Send 2 parts" : "Send message",
        exact: true,
      })
      .click();

    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const [recipient, prompt, options] = send.mock.calls[0]!;
    expect(recipient).toBe(agentId);
    expect(options).toEqual(expect.objectContaining({ attachments: [] }));
    expect(reply).not.toHaveBeenCalled();

    const { sources, text } = readQuotedPrompt(prompt);
    expect
      .soft(sources.map((source) => source.sourceMessageId))
      .toEqual(
        reportEntry
          ? senders.map(({ id }) => `report-${id}`)
          : ["parent-reply-0", "parent-reply-1"],
      );
    for (const source of sources) expect(source).not.toHaveProperty("topicKey");
    if (reportEntry) {
      expect.soft(sources[0]?.sourceTitle).toBe(senders[0].title);
      expect.soft([sources[1]?.sourceAgentId, sources[1]?.sourceTitle]).toContain(senders[1].id);
    } else {
      expect.soft(sources.map((source) => source.sourceTitle)).toEqual([parentTitle, parentTitle]);
    }
    const first = expectedQuotedBlock(reportEntry ? reportBody : parentBody);
    const second = expectedQuotedBlock(reportEntry ? reportBody : "Quote this passage");
    expect(text).toBe(
      sendMode === "burst"
        ? `Part 1:\n${first}\n\nCompare the first quote\n\nPart 2:\n${second}\n\nCompare both quotes`
        : `${first}\n\n${second}\n\nCompare both quotes`,
    );
  } finally {
    window.getSelection()?.removeAllRanges();
    useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
  }
});

it("sends a footer quote with the author of each child conversation", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  const reply = vi.spyOn(client, "replyWorkspaceTopic");
  const settings = await mountTopicConversation(client, false, 390);
  const children = [
    { id: "child-quote-reviewer", title: "Reviewer" },
    { id: "child-quote-verifier", title: "Verifier" },
  ];
  const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
  const body = "The same child reply.\n\nKeep the last paragraph.";
  act(() => {
    store.setAgents(
      serverId,
      new Map([
        [agentId, main],
        ...children.map(
          ({ id, title }) =>
            [
              id,
              {
                ...main,
                id,
                title,
                labels: { [PARENT_AGENT_ID_LABEL]: agentId, [PARENT_SERVER_ID_LABEL]: serverId },
              },
            ] as const,
        ),
      ]),
    );
    for (const child of children) {
      store.applyAgentTimelineResponseState(serverId, child.id, {
        items: [
          {
            ...quoteAnswer,
            id: `row-${child.id}`,
            messageId: `reply-${child.id}`,
            text: body,
          },
        ],
        head: [],
        range: null,
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    }
  });
  await act(async () => root.render(null));
  for (const child of children) {
    const childPane = specialistPaneValue(pane, pane.host, child.id, {
      kind: "agent",
      agentId: child.id,
    });
    const draftKey = buildDraftStoreKey({ serverId, agentId: child.id });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={settings}>
            <ConversationShell>
              <ConversationPane key={child.id} paneValue={childPane}>
                <AgentConversationPanel />
              </ConversationPane>
            </ConversationShell>
          </QueryClientProvider>,
        ),
      );
      await page.getByTestId("turn-quote-reply").click();
      await page.getByRole("textbox").fill("Check this reply");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const [recipient, prompt] = send.mock.calls[0]!;
      expect(recipient).toBe(child.id);
      const { sources, text } = readQuotedPrompt(prompt);
      expect(sources).toEqual([
        expect.objectContaining({
          sourceTitle: child.title,
          sourceMessageId: `reply-${child.id}`,
        }),
      ]);
      expect(text).toBe(`${expectedQuotedBlock(body)}\n\nCheck this reply`);
      send.mockClear();
    } finally {
      useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
    }
  }
  expect(reply).not.toHaveBeenCalled();
});

it.each([true, false])(
  "sends an untitled footer quote with its author (message ID present: %s)",
  async (hasMessageId) => {
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
    const messageId = hasMessageId ? "untitled-footer-reply" : undefined;
    const draftKey = buildDraftStoreKey({ serverId, agentId });
    try {
      await mountTopicConversation(client, false, 390, false, [{ ...quoteAnswer, messageId }]);
      await page.getByTestId("turn-quote-reply").click();
      await expect.element(page.getByTestId("composer-quote-card")).toBeVisible();
      await page.getByRole("textbox", { name: "Message agent..." }).fill("Check this reply");
      await page.getByRole("button", { name: "Send message", exact: true }).click();

      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const [recipient, prompt] = send.mock.calls[0]!;
      expect(recipient).toBe(agentId);
      const { sources, text } = readQuotedPrompt(prompt);
      expect(sources).toEqual([
        { sourceAgentId: agentId, ...(messageId ? { sourceMessageId: messageId } : {}) },
      ]);
      expect(text).toBe(`${expectedQuotedBlock(quoteAnswer.text)}\n\nCheck this reply`);
    } finally {
      useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
    }
  },
);

it("does not offer Quote in a read-only sheet without a composer", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  try {
    await mountTopicConversation(client, true, 390, false, [quoteAnswer], {
      paneHost: "sheet",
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

it("recovers persisted decision recovery drafts and queued decision content into the ordinary composer without calling decideWorkspaceTopic", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const decide = vi.spyOn(client, "decideWorkspaceTopic");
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
  const scope = buildDecisionRecoveryScope(serverId, pane.workspaceId, agentId);
  const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
  const persistedRecord = {
    recoveryId: "old-submission",
    topicKey: "msg:a",
    taskId: "task-a",
    rootMessageId: "a",
    promptPreview: "Topic A",
    routeMode: "main" as const,
    decisionContext: target.decisionContext,
  };
  const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId,
    target: persistedRecord,
  });
  const preservedPersistedQuote = {
    kind: "quote" as const,
    id: "persisted-quote",
    text: "Persisted decision quote",
  };
  const queuedQuote = {
    kind: "quote" as const,
    id: "preserved",
    text: "Original context",
  };
  useDraftStore.getState().saveDraftInput({
    draftKey: ordinaryDraftKey,
    draft: { text: "Existing composer note", attachments: [] },
  });
  useDraftStore.getState().saveDraftInput({
    draftKey: legacyDraftKey,
    draft: { text: "Persisted unsent decision", attachments: [preservedPersistedQuote] },
  });
  useDecisionRecoveryStore.setState({ byScope: { [scope]: [persistedRecord] } });
  await flushDraftPersistStorage();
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
                attachments: [queuedQuote],
                topicReply: {
                  workspaceId: pane.workspaceId,
                  target,
                  clientMessageId: "old-queued-submission",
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
    await expect
      .element(page.getByRole("button", { name: "Review unsent decision" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByTestId("compact-topic-reply-context")).not.toBeInTheDocument();

    // Persisted recovery record migrates into the ordinary composer draft while preserving existing text.
    await vi.waitFor(() => {
      expect(useDecisionRecoveryStore.getState().byScope[scope]).toBeUndefined();
      expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
        text: "Existing composer note\n\nPersisted unsent decision",
        attachments: [preservedPersistedQuote],
      });
    });

    await userEvent.click(page.getByRole("button", { name: "Send queued message now" }));
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[serverId]?.queuedMessages.get(agentId)).toEqual(
        [],
      ),
    );
    expect(decide).not.toHaveBeenCalled();
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Existing composer note\n\nPersisted unsent decision\n\nOld reply",
      attachments: [preservedPersistedQuote, queuedQuote],
    });
  } finally {
    useDecisionRecoveryStore.getState().remove(scope, "old-submission");
    useDraftStore.getState().clearDraftInput({ draftKey: legacyDraftKey, lifecycle: "abandoned" });
    useDraftStore.getState().clearDraftInput({
      draftKey: ordinaryDraftKey,
      lifecycle: "abandoned",
    });
    await flushDraftPersistStorage();
  }
});

it("keeps the message and quote when the running main composer rejects queueing", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const quote = {
    id: "rejected-queue-quote",
    kind: "quote" as const,
    text: "保留这一行。\n也保留这一行。",
    label: "Quoted reply",
  };
  const drafts = useDraftStore.getState();
  drafts.saveDraftInput({ draftKey, draft: { text: "", attachments: [quote] } });
  try {
    await mountTopicConversation(client, true, 390, true);
    const editor = page.getByRole("textbox");
    const queue = page.getByRole("button", { name: "Queue message", exact: true });
    const quoteCard = page.getByTestId("composer-quote-card");

    await editor.fill("/review");
    await queue.click();
    await expect.element(editor).toHaveValue("/review");
    await expect.element(quoteCard).toBeVisible();
    expect(
      useSessionStore.getState().sessions[serverId]?.queuedMessages.get(agentId) ?? [],
    ).toEqual([]);

    await editor.fill("Review these lines");
    await queue.click();
    await expect.element(editor).toHaveValue("");
    await expect.element(quoteCard).not.toBeInTheDocument();
    expect(useSessionStore.getState().sessions[serverId]?.queuedMessages.get(agentId)).toEqual([
      expect.objectContaining({ text: "Review these lines", attachments: [quote] }),
    ]);
  } finally {
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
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
  await activateCompactTopicReply("msg:a", "a", "Topic a");
  await userEvent.click(page.getByRole("button", { name: "Queue message", exact: true }));
  expect(reply).not.toHaveBeenCalled();
  await activateCompactTopicReply("msg:b", "b", "Topic b");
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
  await activateCompactTopicReply("msg:b", "b", "Topic b");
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

it("sends a queued topic reply before its workspace descriptor loads", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  vi.spyOn(client, "supportsWorkspaceTopicControl").mockReturnValue(true);
  const subscribe = vi.spyOn(client, "subscribeWorkspaceTopicControl");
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
  await mountTopicConversation(client, true, 390, true, [], {
    omitWorkspaceDescriptor: true,
    features: { workspaceTopicControlV1: true },
  });
  await activateCompactTopicReply("msg:a", "a", "Topic a");
  await page.getByRole("textbox").fill("Send before workspace metadata arrives");
  await userEvent.click(page.getByRole("button", { name: "Queue message", exact: true }));

  const snapshot = useSessionStore.getState();
  expect(selectWorkspace(snapshot, serverId, pane.workspaceId)).toBeNull();
  const queued = snapshot.sessions[serverId]?.queuedMessages.get(agentId);
  expect(queued).toEqual([
    expect.objectContaining({
      topicReply: expect.objectContaining({
        workspaceId: pane.workspaceId,
        clientMessageId: expect.any(String),
        target: expect.objectContaining({ topicKey: "msg:a", rootMessageId: "a" }),
      }),
    }),
  ]);
  expect(reply).not.toHaveBeenCalled();

  await userEvent.click(page.getByRole("button", { name: "Send queued message now" }));
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        workspaceId: pane.workspaceId,
        topicKey: "msg:a",
        rootMessageId: "a",
        text: "Send before workspace metadata arrives",
        clientMessageId: queued?.[0]?.topicReply?.clientMessageId,
      }),
    ),
  );
  await expect
    .element(page.getByRole("button", { name: "Send queued message now" }))
    .not.toBeInTheDocument();
  expect(selectWorkspace(useSessionStore.getState(), serverId, pane.workspaceId)).toBeNull();
  expect(subscribe).not.toHaveBeenCalled();
  expect(sendOrdinary).not.toHaveBeenCalled();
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
        kind: "authorization",
        status: "pending",
        revision: 0,
        title: "Review the authorization",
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

it("aligns decisions, tracks and composer while reserving the timeline outline gutter", async () => {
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
  const tracks = () => view.getByTestId("composer-track-scroll");
  const decision = await view.findByTestId("durable-item-card");
  const decisionRail = view.getByTestId("agent-durable-items-rail");
  expect(view.getByTestId("workspace-task-ledger")).toBeTruthy();
  const composerRail = () => {
    const input: HTMLElement = view.getByRole("textbox", { name: "Message agent..." });
    return input.closest<HTMLElement>(railSelector)!;
  };
  const expectTimelineColumns = (expectedWidth: number) => {
    const rail = composerRail();
    const composerColumn = rail.firstElementChild as HTMLElement;
    expectColumnsToAlign(decision, composerColumn);
    expectColumnsToAlign(
      tracks().closest(railSelector)!.firstElementChild as HTMLElement,
      composerColumn,
    );
    expect(composerColumn.getBoundingClientRect().width).toBeCloseTo(expectedWidth);
  };

  expect(decisionRail.matches(railSelector)).toBe(true);
  await vi.waitFor(() => {
    expect(view.queryByTestId("topic-stream-list")).toBeNull();
    expect(getComputedStyle(composerRail()).paddingLeft).toBe(
      `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
    );
    expect(getComputedStyle(composerRail()).paddingRight).toBe(
      `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
    );
    expect(getComputedStyle(tracks().closest(railSelector)!).paddingLeft).toBe(
      `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
    );
    expect(getComputedStyle(tracks().closest(railSelector)!).paddingRight).toBe(
      `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
    );
    expect(getComputedStyle(decisionRail).paddingLeft).toBe(`${16 + CHAT_OUTLINE_GUTTER_INSET}px`);
    expect(getComputedStyle(decisionRail).paddingRight).toBe(`${16 + CHAT_OUTLINE_GUTTER_INSET}px`);
    expectTimelineColumns(DEFAULT_CONTENT_MAX_WIDTH);
  });

  container.style.width = "420px";
  await vi.waitFor(() => expectTimelineColumns(420 - 32));

  container.style.width = `${width}px`;
  container.style.setProperty("--test-content-max-width", "1200px");
  await vi.waitFor(() => expectTimelineColumns(1200));
  container.style.setProperty("--test-content-max-width", "100%");
  await vi.waitFor(() => expectTimelineColumns(width - 32 - CHAT_OUTLINE_GUTTER_INSET * 2));
  await userEvent.click(page.getByRole("button", { name: "Dismiss reminder" }));
  expect(view.queryByTestId("agent-durable-items-rail")).toBeNull();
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

it("refuses orphaned auto-recipient side chat quotes without a visible Main panel and binds explicit recipients deterministically", async () => {
  const sourceAgentId = "main-source-strict-draft";
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const navigate = vi.mocked(navigateToWorkspace).mockClear().mockReturnValue("/workspace");
  const target = {
    topicKey: "msg:auto-orphan",
    rootMessageId: "auto-orphan",
    routeMode: "auto" as const,
    promptPreview: "Auto topic",
  };
  const sourceKey = buildTopicAgentKey(serverId, sourceAgentId);
  const baseKey = resolveReplyComposerDraftKey({
    serverId,
    workspaceId: pane.workspaceId,
    agentId: sourceAgentId,
    target,
  });
  const orphanKey = `${baseKey}:unverified-recipient`;
  const controlSelectionKey = buildTopicControlSelectionKey({
    serverId,
    workspaceId: pane.workspaceId,
    mainAgentId: sourceAgentId,
    topicKey: target.topicKey,
  });
  const explicitKey = scopeCompactReplyDraftKey(baseKey, target, {
    route: null,
    explicitDelegationId: "del-explicit",
  });
  try {
    await mountTopicConversation(client, true, 390, false, [quoteAnswer], {
      sideChatSourceId: sourceAgentId,
      features: { workspaceTopicControlV1: true },
    });
    useTopicStreamViewStore.getState().setActiveReplyTopic(sourceKey, target);

    // 1. Orphaned auto-recipient (no visible Main panel, no explicit delegation): conservative toast, no draft write, no navigation.
    await quoteTimelinePassage();
    await expect
      .element(page.getByText(i18n.t("topicWorkbench.control.targetChanged")))
      .toBeVisible();
    expect(navigate).not.toHaveBeenCalled();
    expect(useDraftStore.getState().getDraftInput(orphanKey)).toBeUndefined();
    expect(useDraftStore.getState().getDraftInput(baseKey)).toBeUndefined();

    // 2. Explicit recipient selected in store binds deterministically even without a visible Main panel.
    useTopicStreamViewStore
      .getState()
      .setExplicitControlRecipient(controlSelectionKey, "del-explicit");
    await quoteTimelinePassage();
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        serverId,
        workspaceId: pane.workspaceId,
        target: { kind: "agent", agentId: sourceAgentId },
        asTab: true,
      }),
    );
    expect(useDraftStore.getState().getDraftInput(explicitKey)?.attachments).toEqual([
      expect.objectContaining({ kind: "quote", text: "Quote this passage" }),
    ]);
    expect(useDraftStore.getState().getDraftInput(orphanKey)).toBeUndefined();
  } finally {
    navigate.mockRestore();
    window.getSelection()?.removeAllRanges();
    useTopicStreamViewStore.getState().setActiveReplyTopic(sourceKey, null);
    useTopicStreamViewStore.getState().setExplicitControlRecipient(controlSelectionKey, undefined);
    useDraftStore.getState().clearDraftInput({ draftKey: orphanKey, lifecycle: "abandoned" });
    useDraftStore.getState().clearDraftInput({ draftKey: explicitKey, lifecycle: "abandoned" });
  }
});

it("auto-reads pre-entry topic and sibling ordinary conclusions on workspace entry even in default timeline mode", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryTs = new Date("2026-04-20T00:01:00.000Z");
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  let currentReadSnapshot = {
    workspaceId: pane.workspaceId,
    mainAgentId: agentId,
    watermarkEpoch: "browser-epoch",
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    revision: 1,
  };
  vi.spyOn(client, "getWorkspaceTopicReadState").mockImplementation(async () => {
    await Promise.resolve();
    return {
      requestId: "read-state",
      snapshot: currentReadSnapshot,
      error: null,
    };
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockImplementation(async () => {
    currentReadSnapshot = {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 2,
      watermarkTimestampMs: preEntryTs.getTime(),
      topics: [],
      revision: currentReadSnapshot.revision + 1,
    };
    return {
      requestId: "mark-read",
      snapshot: currentReadSnapshot,
      error: null,
    };
  });
  const clearAgentAttentionInStore = (idOrIds: string | string[]) => {
    const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
    store.setAgents(serverId, (agents) => {
      const next = new Map(agents);
      for (const id of ids) {
        const current = next.get(id);
        if (current) {
          next.set(id, { ...current, requiresAttention: false, attentionReason: null });
        }
      }
      return next;
    });
  };
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockImplementation(async (id) => {
    act(() => clearAgentAttentionInStore(id));
  });

  try {
    const siblingId = "sibling-ordinary";
    const settings = await mountTopicConversation(
      client,
      true,
      1000,
      false,
      [
        {
          kind: "assistant_message",
          id: "entry-conclusion",
          messageId: "entry-conclusion",
          text: "Pre-entry conclusion",
          timestamp: preEntryTs,
          timelineCursor: { epoch: "browser-epoch", seq: 2 },
        },
      ],
      { features: { teamConclusionAttention: true } },
    );

    const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
    const sibling: Agent = {
      ...main,
      id: siblingId,
      parentAgentId: agentId,
      labels: { [PARENT_AGENT_ID_LABEL]: agentId },
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: preEntryTs,
    };
    await vi.waitFor(() =>
      expect(markRead).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: pane.workspaceId,
          mainAgentId: agentId,
          topicKey: "msg:b",
          epoch: "browser-epoch",
          seq: 2,
        }),
      ),
    );
    await vi.waitFor(() => {
      const unread = selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
        queryClient: settings,
      });
      expect(unread).toHaveLength(0);
    });

    // Re-enter with BOTH unread topic and unread sibling present before entry snapshot capture.
    await act(async () => root.unmount());
    root = createRoot(container);
    markRead.mockClear();
    clearAttention.mockClear();
    store.setAgents(serverId, (agents) => new Map(agents).set(siblingId, sibling));
    currentReadSnapshot = {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      revision: currentReadSnapshot.revision + 1,
    };
    settings.setQueryData(
      workspaceTopicReadQueryKey(serverId, pane.workspaceId, agentId),
      currentReadSnapshot,
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <WorkspaceAutopilotProvider
                serverId={serverId}
                workspaceId={pane.workspaceId}
                mainAgentId={agentId}
                enabled={false}
              >
                <TopicConversationNavigation>
                  <ConversationPane>
                    <TestAgentConversationPanel />
                  </ConversationPane>
                </TopicConversationNavigation>
              </WorkspaceAutopilotProvider>
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(markRead).toHaveBeenCalledWith(
        expect.objectContaining({ topicKey: "msg:b", epoch: "browser-epoch", seq: 2 }),
      );
      expect(clearAttention).toHaveBeenCalledWith(siblingId, {
        workspaceId: pane.workspaceId,
        attentionTimestamp: preEntryTs.toISOString(),
      });
    });
    await vi.waitFor(() => {
      const unread = selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
        queryClient: settings,
      });
      expect(unread).toHaveLength(0);
    });
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("keeps a new collapsed conclusion unread when switching conversation tabs in the same workspace", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const siblingId = "same-workspace-sibling";
  const initial = {
    kind: "assistant_message",
    id: "tab-entry-answer",
    messageId: "tab-entry-answer",
    text: "Conclusion at entry",
    timestamp: new Date("2026-04-20T00:01:00Z"),
    timelineCursor: { epoch: "browser-epoch", seq: 2 },
  } satisfies StreamItem;
  const arrival = {
    ...initial,
    id: "tab-new-answer",
    messageId: "tab-new-answer",
    text: "Conclusion after entry",
    timestamp: new Date("2026-04-20T00:02:00Z"),
    timelineCursor: { epoch: "browser-epoch", seq: 3 },
  };
  let snapshot: NonNullable<
    Awaited<ReturnType<DaemonClient["getWorkspaceTopicReadState"]>>["snapshot"]
  > = {
    workspaceId: pane.workspaceId,
    mainAgentId: agentId,
    watermarkEpoch: "browser-epoch",
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    revision: 1,
  };
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  vi.spyOn(client, "getWorkspaceTopicReadState").mockImplementation(async () => {
    await Promise.resolve();
    return { requestId: "read-state", snapshot, error: null };
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockImplementation(async (input) => {
    snapshot = {
      ...snapshot,
      topics: [
        {
          topicKey: input.topicKey,
          readUpToSeq: input.seq ?? 0,
          readUpToTimestampMs: input.timestampMs ?? 0,
          markedUnreadAtMs: null,
          updatedAt: initial.timestamp.toISOString(),
        },
      ],
      revision: snapshot.revision + 1,
    };
    return { requestId: "mark-read", snapshot, error: null };
  });
  function ConversationTabs({ children }: { children: ReactNode }) {
    const [siblingActive, setSiblingActive] = React.useState(false);
    const switchTab = useCallback(() => setSiblingActive((value) => !value), []);
    return (
      <WorkspaceEntryReadProvider serverId={serverId} workspaceId={pane.workspaceId} active>
        <button type="button" onClick={switchTab}>
          {siblingActive ? "Main conversation tab" : "Sibling conversation tab"}
        </button>
        <RetainedPanel active={!siblingActive}>
          <PaneFocusProvider
            value={createPaneFocusContextValue({
              isWorkspaceFocused: true,
              isPaneFocused: !siblingActive,
            })}
          >
            {children}
          </PaneFocusProvider>
        </RetainedPanel>
        {siblingActive ? (
          <PaneProvider
            value={specialistPaneValue(pane, "main", siblingId, {
              kind: "agent",
              agentId: siblingId,
            })}
          >
            <AgentConversationPanel />
          </PaneProvider>
        ) : null}
      </WorkspaceEntryReadProvider>
    );
  }

  try {
    const settings = await mountTopicConversation(client, true, 1000, false, [initial], {
      renderTabs: (conversation) => <ConversationTabs>{conversation}</ConversationTabs>,
    });
    const unread = () =>
      selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
        queryClient: settings,
      }).filter((item) => item.topic?.topicKey === "msg:b");
    await vi.waitFor(() => {
      expect(markRead).toHaveBeenCalledWith(expect.objectContaining({ seq: 2 }));
      expect(unread()).toHaveLength(0);
    });
    const session = useSessionStore.getState().sessions[serverId]!;
    const main = session.agents.get(agentId)!;
    await act(async () => {
      store.setAgents(serverId, (agents) =>
        new Map(agents).set(siblingId, {
          ...main,
          id: siblingId,
          title: "Sibling conversation",
          parentAgentId: agentId,
          labels: { [PARENT_AGENT_ID_LABEL]: agentId },
        }),
      );
      store.applyAgentTimelineResponseState(serverId, siblingId, {
        items: [],
        head: [],
        range: null,
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: [...(session.agentStreamTail.get(agentId) ?? []), arrival],
        head: [],
        range: null,
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    });
    await vi.waitFor(() => expect(unread()).toHaveLength(1));
    await userEvent.click(page.getByRole("button", { name: "Sibling conversation tab" }));
    await userEvent.click(page.getByRole("button", { name: "Main conversation tab" }));
    expect(view.queryByTestId("topic-reply-conclusion-tab-new-answer")).toBeNull();
    expect(markRead).toHaveBeenCalledTimes(1);
    expect(unread()).toHaveLength(1);
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("keeps post-entry topic conclusions and post-entry sibling unread on arrival without auto-swallowing them in the linear timeline", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryTs = new Date("2026-04-20T00:01:00.000Z");
  const postEntryTs = new Date("2026-04-20T00:02:00.000Z");
  const unopenedTs = new Date("2026-04-20T00:03:00.000Z");
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  let currentPostReadSnapshot: {
    workspaceId: string;
    mainAgentId: string;
    watermarkEpoch: string;
    watermarkSeq: number;
    watermarkTimestampMs: number;
    topics: Array<{
      topicKey: string;
      readUpToSeq: number;
      readUpToTimestampMs: number;
      markedUnreadAtMs: number | null;
      updatedAt: string;
    }>;
    revision: number;
  } = {
    workspaceId: pane.workspaceId,
    mainAgentId: agentId,
    watermarkEpoch: "browser-epoch",
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    revision: 1,
  };
  vi.spyOn(client, "getWorkspaceTopicReadState").mockImplementation(async () => {
    await Promise.resolve();
    return {
      requestId: "read-state",
      snapshot: currentPostReadSnapshot,
      error: null,
    };
  });
  let revision = 2;
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockImplementation(async (req) => {
    const nextRevision = revision;
    revision += 1;
    if (req.seq === 2) {
      currentPostReadSnapshot = {
        workspaceId: pane.workspaceId,
        mainAgentId: agentId,
        watermarkEpoch: "browser-epoch",
        watermarkSeq: 2,
        watermarkTimestampMs: preEntryTs.getTime(),
        topics: [],
        revision: nextRevision,
      };
      return {
        requestId: "mark-read-entry",
        snapshot: currentPostReadSnapshot,
        error: null,
      };
    }
    currentPostReadSnapshot = {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 2,
      watermarkTimestampMs: preEntryTs.getTime(),
      topics: [
        {
          topicKey: req.topicKey,
          readUpToSeq: req.seq ?? 3,
          readUpToTimestampMs: req.timestampMs ?? postEntryTs.getTime(),
          markedUnreadAtMs: null,
          updatedAt: postEntryTs.toISOString(),
        },
      ],
      revision: nextRevision,
    };
    return {
      requestId: "mark-read-viewport",
      snapshot: currentPostReadSnapshot,
      error: null,
    };
  });
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockResolvedValue(undefined);

  try {
    const settings = await mountTopicConversation(client, true, 1000, false, [
      {
        kind: "assistant_message",
        id: "pre-entry-answer",
        messageId: "pre-entry-answer",
        text: "Pre-entry answer",
        timestamp: preEntryTs,
        timelineCursor: { epoch: "browser-epoch", seq: 2 },
      },
    ]);

    await vi.waitFor(() =>
      expect(markRead).toHaveBeenCalledWith(
        expect.objectContaining({ topicKey: "msg:b", epoch: "browser-epoch", seq: 2 }),
      ),
    );

    const main = useSessionStore.getState().sessions[serverId]!.agents.get(agentId)!;
    await act(async () => {
      store.setAgents(serverId, (agents) =>
        new Map(agents).set("post-entry-sibling", {
          ...main,
          id: "post-entry-sibling",
          parentAgentId: agentId,
          labels: { [PARENT_AGENT_ID_LABEL]: agentId },
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: postEntryTs,
        }),
      );
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: [
          {
            kind: "user_message",
            id: "a",
            messageId: "a",
            text: "Topic a",
            timestamp: new Date("2026-04-20T00:00:00.000Z"),
            timelineCursor: { epoch: "browser-epoch", seq: -1 },
          },
          {
            kind: "user_message",
            id: "b",
            messageId: "b",
            text: "Topic b",
            timestamp: new Date("2026-04-20T00:00:00.000Z"),
            timelineCursor: { epoch: "browser-epoch", seq: 0 },
          },
          {
            kind: "assistant_message",
            id: "pre-entry-answer",
            messageId: "pre-entry-answer",
            text: "Pre-entry answer",
            timestamp: preEntryTs,
            timelineCursor: { epoch: "browser-epoch", seq: 2 },
          },
          {
            kind: "assistant_message",
            id: "post-entry-answer",
            messageId: "post-entry-answer",
            text: "Post-entry answer in B",
            timestamp: postEntryTs,
            timelineCursor: { epoch: "browser-epoch", seq: 3 },
          },
          {
            kind: "user_message",
            id: "c",
            messageId: "c",
            text: "Topic c",
            timestamp: unopenedTs,
            timelineCursor: { epoch: "browser-epoch", seq: 4 },
          },
          {
            kind: "assistant_message",
            id: "unopened-post-entry-answer",
            messageId: "unopened-post-entry-answer",
            text: "Unopened post-entry answer in C",
            timestamp: unopenedTs,
            timelineCursor: { epoch: "browser-epoch", seq: 5 },
          },
        ],
        head: [],
        range: null,
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    });

    // 1. Neither automatic entry batch clear nor passive timeline render may swallow seq 3, seq 5, or post-entry sibling.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(markRead.mock.calls.some(([input]) => input.seq === 3 || input.seq === 5)).toBe(false);
    expect(clearAttention).not.toHaveBeenCalledWith("post-entry-sibling");
    const beforeOpen = selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
      queryClient: settings,
    });
    expect(beforeOpen.some((item) => item.topic?.topicKey === "msg:b")).toBe(true);
    expect(beforeOpen.some((item) => item.topic?.topicKey === "msg:c")).toBe(true);
    expect(beforeOpen.some((item) => item.agentId === "post-entry-sibling")).toBe(true);
    await expect.element(page.getByText("Post-entry answer in B", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Unopened post-entry answer in C", { exact: true }))
      .toBeVisible();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("does not clear while window is unfocused or topic read state fails, and only clears entry snapshot once focused", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryTs = new Date("2026-04-20T00:01:00.000Z");
  const postEntryTs = new Date("2026-04-20T00:02:00.000Z");
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  let currentReadSnapshot = {
    workspaceId: pane.workspaceId,
    mainAgentId: agentId,
    watermarkEpoch: "browser-epoch",
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    revision: 1,
  };
  vi.spyOn(client, "getWorkspaceTopicReadState").mockImplementation(async () => {
    await Promise.resolve();
    return {
      requestId: "read-state",
      snapshot: currentReadSnapshot,
      error: null,
    };
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockImplementation(async () => {
    currentReadSnapshot = {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 2,
      watermarkTimestampMs: preEntryTs.getTime(),
      topics: [],
      revision: currentReadSnapshot.revision + 1,
    };
    return {
      requestId: "mark-read",
      snapshot: currentReadSnapshot,
      error: null,
    };
  });

  // 1. Blur the window before entering workspace: no auto-read may fire while unfocused.
  window.dispatchEvent(new Event("blur"));
  try {
    await mountTopicConversation(client, true, 1000, false, [
      {
        kind: "assistant_message",
        id: "blur-entry-answer",
        messageId: "blur-entry-answer",
        text: "Old conclusion before blur",
        timestamp: preEntryTs,
        timelineCursor: { epoch: "browser-epoch", seq: 2 },
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(markRead).not.toHaveBeenCalled();

    // A newer post-entry conclusion arrives while still unfocused.
    await act(async () => {
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: [
          {
            kind: "user_message",
            id: "a",
            messageId: "a",
            text: "Topic a",
            timestamp: new Date("2026-04-20T00:00:00.000Z"),
            timelineCursor: { epoch: "browser-epoch", seq: -1 },
          },
          {
            kind: "user_message",
            id: "b",
            messageId: "b",
            text: "Topic b",
            timestamp: new Date("2026-04-20T00:00:00.000Z"),
            timelineCursor: { epoch: "browser-epoch", seq: 0 },
          },
          {
            kind: "assistant_message",
            id: "blur-entry-answer",
            messageId: "blur-entry-answer",
            text: "Old conclusion before blur",
            timestamp: preEntryTs,
            timelineCursor: { epoch: "browser-epoch", seq: 2 },
          },
          {
            kind: "assistant_message",
            id: "post-blur-answer",
            messageId: "post-blur-answer",
            text: "New conclusion while blurred",
            timestamp: postEntryTs,
            timelineCursor: { epoch: "browser-epoch", seq: 3 },
          },
        ],
        head: [],
        range: null,
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    });

    // Regain focus: only the entry snapshot (seq 2) is cleared, never seq 3.
    hasFocusSpy.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() =>
      expect(markRead).toHaveBeenCalledWith(
        expect.objectContaining({ topicKey: "msg:b", epoch: "browser-epoch", seq: 2 }),
      ),
    );
    expect(markRead.mock.calls.some(([input]) => input.seq === 3)).toBe(false);
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("does not falsely clear when topic read state fails to load", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  vi.spyOn(client, "getWorkspaceTopicReadState").mockResolvedValue({
    requestId: "read-fail",
    snapshot: null,
    error: "read state failed",
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockResolvedValue({
    requestId: "mark-read",
    snapshot: null,
    error: null,
  });
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockResolvedValue(undefined);

  try {
    await mountTopicConversation(client, true, 1000, false, []);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(markRead).not.toHaveBeenCalled();
    expect(clearAttention).not.toHaveBeenCalled();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("preserves unread state on partial failure without optimistically swallowing the failed target", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryTs = new Date("2026-04-20T00:01:00.000Z");
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  vi.spyOn(client, "getWorkspaceTopicReadState").mockResolvedValue({
    requestId: "read-state",
    snapshot: {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 1,
    },
    error: null,
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockResolvedValue({
    requestId: "mark-fail",
    snapshot: null,
    error: "server write failed",
  });
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockResolvedValue(undefined);

  try {
    const settings = await mountTopicConversation(client, true, 1000, false, [
      {
        kind: "assistant_message",
        id: "partial-fail-answer",
        messageId: "partial-fail-answer",
        text: "Must remain unread when markWorkspaceTopicRead fails",
        timestamp: preEntryTs,
        timelineCursor: { epoch: "browser-epoch", seq: 2 },
      },
    ]);

    await vi.waitFor(() => expect(markRead).toHaveBeenCalled());
    expect(clearAttention).not.toHaveBeenCalled();
    const unread = selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
      queryClient: settings,
    });
    expect(unread).toEqual([
      expect.objectContaining({
        workspaceId: pane.workspaceId,
        topic: expect.objectContaining({ topicKey: "msg:b" }),
      }),
    ]);
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("clears legacy Main Control workspaces without workspace.topic via clearAgentAttention and preserves post-entry newer attention", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryIso = "2026-04-20T00:01:00.000Z";
  const postEntryIso = "2026-04-20T00:02:00.000Z";
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead");
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockResolvedValue(undefined);

  // 1. Focused entry on legacy Main Control workspace (no workspace.topic): clears via clearAgentAttention with teamConclusion timestamp.
  window.dispatchEvent(new Event("blur"));
  try {
    await mountTopicConversation(client, true, 1000, false, [], {
      legacyWorkspace: true,
      features: { workspaceTopicReadState: true, teamConclusionAttention: true },
    });
    await act(async () => {
      store.setAgents(serverId, (agents) => {
        const current = agents.get(agentId)!;
        return new Map(agents).set(agentId, {
          ...current,
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: new Date(preEntryIso),
        });
      });
    });
    await act(async () => root.unmount());
    root = createRoot(container);
    hasFocusSpy.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <WorkspaceAutopilotProvider
                serverId={serverId}
                workspaceId={pane.workspaceId}
                mainAgentId={agentId}
                enabled={false}
              >
                <TopicConversationNavigation>
                  <ConversationPane>
                    <TestAgentConversationPanel />
                  </ConversationPane>
                </TopicConversationNavigation>
              </WorkspaceAutopilotProvider>
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() =>
      expect(clearAttention).toHaveBeenCalledWith(agentId, {
        workspaceId: pane.workspaceId,
        attentionTimestamp: preEntryIso,
      }),
    );
    expect(markRead).not.toHaveBeenCalled();

    // 2. Unfocused entry where a newer conclusion arrives before focus: post-entry conclusion is NOT cleared.
    await act(async () => root.unmount());
    root = createRoot(container);
    clearAttention.mockClear();
    hasFocusSpy.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <WorkspaceAutopilotProvider
                serverId={serverId}
                workspaceId={pane.workspaceId}
                mainAgentId={agentId}
                enabled={false}
              >
                <TopicConversationNavigation>
                  <ConversationPane>
                    <TestAgentConversationPanel />
                  </ConversationPane>
                </TopicConversationNavigation>
              </WorkspaceAutopilotProvider>
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(clearAttention).not.toHaveBeenCalled();
    await act(async () => {
      store.setAgents(serverId, (agents) => {
        const current = agents.get(agentId)!;
        return new Map(agents).set(agentId, {
          ...current,
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: new Date(postEntryIso),
        });
      });
    });
    hasFocusSpy.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(clearAttention).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("freezes the entry upper bound while topic read state is still loading so a new conclusion arriving mid-load stays unread", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryTs = new Date("2026-04-20T00:01:00.000Z");
  const midLoadTs = new Date("2026-04-20T00:02:00.000Z");
  const readStateDeferred =
    Promise.withResolvers<Awaited<ReturnType<DaemonClient["getWorkspaceTopicReadState"]>>>();
  vi.spyOn(client, "getWorkspaceTopicReadState").mockReturnValue(readStateDeferred.promise);
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockResolvedValue({
    requestId: "mark-read-midload",
    snapshot: {
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      watermarkEpoch: "browser-epoch",
      watermarkSeq: 2,
      watermarkTimestampMs: preEntryTs.getTime(),
      topics: [],
      revision: 2,
    },
    error: null,
  });

  try {
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        workspaceTopicReadState: true,
        workspaceTopicThreads: true,
        teamConclusionAttention: true,
      },
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    seedConversationWorkspace();
    const preEntryItems: StreamItem[] = [
      {
        kind: "user_message",
        id: "a",
        messageId: "a",
        text: "Topic a",
        timestamp: new Date("2026-04-20T00:00:00.000Z"),
        timelineCursor: { epoch: "browser-epoch", seq: -1 },
      },
      {
        kind: "user_message",
        id: "b",
        messageId: "b",
        text: "Topic b",
        timestamp: new Date("2026-04-20T00:00:00.000Z"),
        timelineCursor: { epoch: "browser-epoch", seq: 0 },
      },
      {
        kind: "assistant_message",
        id: "pre-entry-midload",
        messageId: "pre-entry-midload",
        text: "Old conclusion present at entry",
        timestamp: preEntryTs,
        timelineCursor: { epoch: "browser-epoch", seq: 2 },
      },
    ];
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: preEntryItems,
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <WorkspaceAutopilotProvider
                serverId={serverId}
                workspaceId={pane.workspaceId}
                mainAgentId={agentId}
                enabled={false}
              >
                <TopicConversationNavigation>
                  <ConversationPane>
                    <TestAgentConversationPanel />
                  </ConversationPane>
                </TopicConversationNavigation>
              </WorkspaceAutopilotProvider>
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(view.getAllByTestId("user-message-content")).not.toHaveLength(0));
    // Read state is still loading -> nothing cleared yet.
    expect(markRead).not.toHaveBeenCalled();

    // A NEW conclusion arrives in the SAME topic msg:b while getWorkspaceTopicReadState is still pending!
    await act(async () => {
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: [
          ...preEntryItems,
          {
            kind: "assistant_message",
            id: "midload-new-answer",
            messageId: "midload-new-answer",
            text: "New conclusion arrived while loading",
            timestamp: midLoadTs,
            timelineCursor: { epoch: "browser-epoch", seq: 3 },
          },
        ],
        head: [],
        range: null,
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    });

    // Now getWorkspaceTopicReadState resolves: entry auto-read MUST cap at entry seq 2, never seq 3!
    await act(async () => {
      readStateDeferred.resolve({
        requestId: "read-state",
        snapshot: {
          workspaceId: pane.workspaceId,
          mainAgentId: agentId,
          watermarkEpoch: "browser-epoch",
          watermarkSeq: 0,
          watermarkTimestampMs: 0,
          topics: [],
          revision: 1,
        },
        error: null,
      });
    });

    await vi.waitFor(() =>
      expect(markRead).toHaveBeenCalledWith(
        expect.objectContaining({ topicKey: "msg:b", epoch: "browser-epoch", seq: 2 }),
      ),
    );
    expect(markRead.mock.calls.some(([input]) => input.seq === 3)).toBe(false);
    // msg:b remains unread because seq 3 arrived after the frozen entry upper bound.
    const remaining = selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
      queryClient: settings,
    });
    expect(remaining).toEqual([
      expect.objectContaining({
        workspaceId: pane.workspaceId,
        topic: expect.objectContaining({ topicKey: "msg:b" }),
      }),
    ]);
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("skips automatic entry clear on old hosts without teamConclusionAttention while allowing explicit user interaction to clear ordinary post-entry conclusions", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryIso = "2026-04-20T00:01:00.000Z";
  const postEntryIso = "2026-04-20T00:02:00.000Z";
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockResolvedValue(undefined);

  try {
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    // Old host without teamConclusionAttention.
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: { workspaceTopicReadState: false, teamConclusionAttention: false },
    });
    publishAgent(false, undefined, true, pane.workspaceId, "idle");
    store.setAgents(serverId, (agents) => {
      const current = agents.get(agentId)!;
      return new Map(agents).set(agentId, {
        ...current,
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: new Date(preEntryIso),
      });
    });
    seedConversationWorkspace(undefined, undefined, true);
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "user_message",
          id: "u1",
          messageId: "u1",
          text: "Question",
          timestamp: new Date("2026-04-20T00:00:00.000Z"),
        },
        {
          kind: "assistant_message",
          id: "a1",
          messageId: "a1",
          text: "Old ordinary answer",
          timestamp: new Date(preEntryIso),
        },
      ],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <WorkspaceAutopilotProvider
                serverId={serverId}
                workspaceId={pane.workspaceId}
                mainAgentId={agentId}
                enabled={false}
              >
                <TopicConversationNavigation>
                  <ConversationPane>
                    <TestAgentConversationPanel />
                  </ConversationPane>
                </TopicConversationNavigation>
              </WorkspaceAutopilotProvider>
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(view.getAllByTestId("user-message-content")).not.toHaveLength(0));

    // 1. Old host without teamConclusionAttention: automatic entry path skips, never falls back to unconditional clear.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(clearAttention).not.toHaveBeenCalled();
    expect(
      useSessionStore.getState().sessions[serverId]!.agents.get(agentId)?.requiresAttention,
    ).toBe(true);

    // 2. Post-entry conclusion arrives and window blurs/refocuses: passive blur/focus does NOT swallow it.
    await act(async () => {
      store.setAgents(serverId, (agents) => {
        const current = agents.get(agentId)!;
        return new Map(agents).set(agentId, {
          ...current,
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: new Date(postEntryIso),
        });
      });
    });
    hasFocusSpy.mockReturnValue(false);
    act(() => window.dispatchEvent(new Event("blur")));
    hasFocusSpy.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event("focus")));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(clearAttention).not.toHaveBeenCalled();

    // 3. Explicit user interaction (clicking/focusing the composer textbox) clears normally via explicit clear path.
    const composerInput = page.getByRole("textbox");
    await userEvent.click(composerInput);
    await vi.waitFor(() => expect(clearAttention).toHaveBeenCalledWith(agentId));
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

const TEST_REPORT_MENU_SCOPE = {
  serverId,
  workspaceId: pane.workspaceId,
  mainAgentId: agentId,
} as const;

function TestReportsHeaderOverflow({ triggerTestID }: { triggerTestID: string }) {
  return (
    <View style={conversationHeaderStyle}>
      <DropdownMenu>
        <DropdownMenuTrigger testID={triggerTestID}>
          <span>More</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <SubagentReportsMenuItem scope={TEST_REPORT_MENU_SCOPE} />
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

function TestMainControlWorkspaceHost({ triggerTestID }: { triggerTestID?: string }) {
  return (
    <WorkspaceAutopilotProvider
      serverId={serverId}
      workspaceId={pane.workspaceId}
      mainAgentId={agentId}
      enabled={false}
    >
      <TopicConversationNavigation>
        <ConversationPane>
          {triggerTestID ? <TestReportsHeaderOverflow triggerTestID={triggerTestID} /> : null}
          <TestAgentConversationPanel />
        </ConversationPane>
      </TopicConversationNavigation>
    </WorkspaceAutopilotProvider>
  );
}

it("binds a clicked confirmation directory item into the Main Control composer alongside an existing plain quote and clears only that item after targeted reply submit", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  vi.spyOn(client, "supportsAgentReportReplyReceipt").mockReturnValue(true);
  const send = vi
    .spyOn(client, "sendAgentMessage")
    .mockImplementation(async (_id, _text, opts) => ({
      ...(opts?.reportReplyId ? { reportReplyId: opts.reportReplyId } : {}),
      ...(opts?.reportReplyAttemptId ? { reportReplyAttemptId: opts.reportReplyAttemptId } : {}),
    }));
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries-confirm",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });

  try {
    useSubagentReportsStore.setState({
      scopes: {},
      summaryByScope: {},
      pendingHighlightByScope: {},
      pendingReportRepliesByScope: {},
      inFlightReportReplies: {},
    });
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        subagentReportKinds: true,
        workspaceTopicThreads: true,
      },
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    seedConversationWorkspace();
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "user_message",
          id: "confirm-root-1",
          messageId: "confirm-root-1",
          text: "Run rollout checks",
          timestamp: new Date("2026-04-20T00:00:00.000Z"),
          turnId: "turn-confirm-1",
          timelineCursor: { epoch: "confirm-epoch", seq: 1 },
        },
        {
          kind: "tool_call",
          id: "confirm-row-1",
          timestamp: new Date("2026-04-20T00:00:10.000Z"),
          turnId: "turn-confirm-1",
          timelineCursor: { epoch: "confirm-epoch", seq: 2 },
          payload: {
            source: "agent",
            data: {
              provider: "codex",
              name: "agent_message",
              status: "completed",
              callId: "paseo-agent-message:confirm-msg-1",
              error: null,
              detail: { type: "unknown", input: null, output: null },
              agentMessage: {
                event: "message",
                sender: { id: "worker-db", serverId },
                text: "Approve schema migration before prod deploy?",
                reportKind: "confirmation",
                reportStatus: "blocked",
                reportCorrelationId: "confirm-1",
                rootMessageId: "confirm-root-1",
              },
            },
          },
        },
        {
          kind: "tool_call",
          id: "confirm-row-2",
          timestamp: new Date("2026-04-20T00:00:20.000Z"),
          turnId: "turn-confirm-1",
          timelineCursor: { epoch: "confirm-epoch", seq: 3 },
          payload: {
            source: "agent",
            data: {
              provider: "codex",
              name: "agent_message",
              status: "completed",
              callId: "paseo-agent-message:confirm-msg-2",
              error: null,
              detail: { type: "unknown", input: null, output: null },
              agentMessage: {
                event: "message",
                sender: { id: "worker-api", serverId },
                text: "Approve API breaking header change?",
                reportKind: "confirmation",
                reportStatus: "blocked",
                reportCorrelationId: "confirm-2",
                rootMessageId: "confirm-root-1",
              },
            },
          },
        },
      ],
      head: [],
      range: { epoch: "confirm-epoch", startSeq: 1, endSeq: 3 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    // Pre-populate an existing plain quote in the Main Control draft before clicking a confirmation item.
    const draftKey = buildDraftStoreKey({ serverId, agentId });
    const plainQuote = createQuoteAttachment({
      text: "Existing user note for rollout",
      label: "User",
    });
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "", attachments: [plainQuote] },
    });

    const reportScopeKey = buildSubagentReportScopeKey({
      serverId,
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
    });
    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <TestMainControlWorkspaceHost triggerTestID="confirm-header-overflow" />
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });

    // Wide desktop default (1000px): rail stays collapsed by default (no persistent middle sidebar).
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.totalCount).toBe(2);
      expect(
        useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked,
      ).toBe(false);
    });
    expect(document.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    expect(document.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

    // Expanding on demand via toggleDirectoryVisibility docks the wide rail.
    act(() => {
      useSubagentReportsStore.getState().toggleDirectoryVisibility(reportScopeKey);
    });
    await vi.waitFor(() => {
      expect(
        useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked,
      ).toBe(true);
    });
    await expect.element(page.getByTestId("subagent-reports-rail")).toBeVisible();
    expect(document.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

    // Verify both pending confirmations are directly accessible in the persistent docked rail.
    const confirmationsTab = page.getByTestId("subagent-reports-tab-confirmations");
    await expect.element(confirmationsTab).toBeVisible();
    await userEvent.click(confirmationsTab);
    const confirmRow1 = page.getByTestId("subagent-report-jump-report:confirm-1");
    const confirmRow2 = page.getByTestId("subagent-report-jump-report:confirm-2");
    await expect.element(confirmRow1).toBeVisible();
    await expect.element(confirmRow2).toBeVisible();

    // Clicking confirmation #1 in the docked rail binds its quote alongside the existing plain quote,
    // keeps the docked rail visible, and focuses the composer.
    await userEvent.click(confirmRow1);
    const composerInput = page.getByRole("textbox");
    await vi.waitFor(() => {
      const attachments = useDraftStore.getState().getDraftInput(draftKey)?.attachments ?? [];
      expect(
        attachments.filter((item) => item.kind === "quote" && item.reportId === "report:confirm-1"),
      ).toHaveLength(1);
      expect(
        attachments.filter(
          (item) =>
            item.kind === "quote" &&
            item.reportId === undefined &&
            item.text === "Existing user note for rollout",
        ),
      ).toHaveLength(1);
      expect(document.activeElement).toBe(composerInput.element());
      expect(document.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    });

    // Clicking confirmation #2 directly in the docked rail replaces confirmation #1 while keeping the plain quote intact.
    await userEvent.click(page.getByTestId("subagent-report-jump-report:confirm-2"));
    await vi.waitFor(() => {
      const attachments = useDraftStore.getState().getDraftInput(draftKey)?.attachments ?? [];
      const reportQuotes = attachments.filter((item) => item.kind === "quote" && item.reportId);
      const plainQuotes = attachments.filter(
        (item) => item.kind === "quote" && item.reportId === undefined,
      );
      expect(reportQuotes).toHaveLength(1);
      expect(reportQuotes[0]?.kind === "quote" ? reportQuotes[0].reportId : null).toBe(
        "report:confirm-2",
      );
      expect(plainQuotes).toHaveLength(1);
      expect(plainQuotes[0]?.kind === "quote" ? plainQuotes[0].text : null).toBe(
        "Existing user note for rollout",
      );
    });

    // Switch back to confirmation #1, type a reply in the Main Control composer, and submit.
    await userEvent.click(page.getByTestId("subagent-report-jump-report:confirm-1"));
    await vi.waitFor(() => {
      const boundQuote = (useDraftStore.getState().getDraftInput(draftKey)?.attachments ?? []).find(
        (item) => item.kind === "quote" && item.reportId,
      );
      expect(boundQuote?.kind === "quote" ? boundQuote.reportId : null).toBe("report:confirm-1");
    });

    await userEvent.fill(composerInput, "Approved, run the migration now");
    const sendButton = document.querySelector<HTMLElement>('[data-testid="composer-send-button"]');
    if (sendButton) {
      await userEvent.click(sendButton);
    } else {
      await userEvent.keyboard("{Enter}");
    }

    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const sentPrompt = send.mock.calls[0]?.[1] ?? "";
    expect(sentPrompt).toContain("Existing user note for rollout");
    expect(sentPrompt).toContain("Approve schema migration before prod deploy?");
    expect(sentPrompt).toContain("Approved, run the migration now");
    expect(send).toHaveBeenCalledWith(
      agentId,
      expect.any(String),
      expect.objectContaining({
        reportReplyId: "report:confirm-1",
        reportReplyAttemptId: expect.any(String),
      }),
    );

    // In the docked rail: ONLY confirmation #1 is cleared; confirmation #2 remains pending.
    await expect
      .element(page.getByTestId("subagent-report-jump-report:confirm-1"))
      .not.toBeInTheDocument();
    await expect.element(page.getByTestId("subagent-report-jump-report:confirm-2")).toBeVisible();
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("supports mixed plain quote + confirmation targeted reply on a legacy non-topic Main Control workspace", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  vi.spyOn(client, "supportsAgentReportReplyReceipt").mockReturnValue(true);
  const send = vi
    .spyOn(client, "sendAgentMessage")
    .mockImplementation(async (_id, _text, opts) => ({
      ...(opts?.reportReplyId ? { reportReplyId: opts.reportReplyId } : {}),
      ...(opts?.reportReplyAttemptId ? { reportReplyAttemptId: opts.reportReplyAttemptId } : {}),
    }));

  try {
    useSubagentReportsStore.setState({
      scopes: {},
      summaryByScope: {},
      pendingHighlightByScope: {},
      pendingReportRepliesByScope: {},
      inFlightReportReplies: {},
    });
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        subagentReportKinds: true,
      },
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    // Legacy workspace WITHOUT workspace.topic
    seedConversationWorkspace(undefined, undefined, true);
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "user_message",
          id: "legacy-confirm-root",
          messageId: "legacy-confirm-root",
          text: "Legacy rollout check",
          timestamp: new Date("2026-04-20T00:00:00.000Z"),
          turnId: "legacy-confirm-turn",
          timelineCursor: { epoch: "legacy-confirm-epoch", seq: 1 },
        },
        {
          kind: "tool_call",
          id: "legacy-confirm-row-1",
          timestamp: new Date("2026-04-20T00:00:10.000Z"),
          turnId: "legacy-confirm-turn",
          timelineCursor: { epoch: "legacy-confirm-epoch", seq: 2 },
          payload: {
            source: "agent",
            data: {
              provider: "codex",
              name: "agent_message",
              status: "completed",
              callId: "paseo-agent-message:legacy-confirm-msg-1",
              error: null,
              detail: { type: "unknown", input: null, output: null },
              agentMessage: {
                event: "message",
                sender: { id: "worker-legacy", serverId },
                text: "Confirm legacy workspace restart?",
                reportKind: "confirmation",
                reportStatus: "blocked",
                reportCorrelationId: "legacy-confirm-1",
                rootMessageId: "legacy-confirm-root",
              },
            },
          },
        },
      ],
      head: [],
      range: { epoch: "legacy-confirm-epoch", startSeq: 1, endSeq: 2 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const draftKey = buildDraftStoreKey({ serverId, agentId });
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: {
        text: "",
        attachments: [
          createQuoteAttachment({
            text: "Legacy context note",
            label: "User",
          }),
        ],
      },
    });

    const reportScopeKey = buildSubagentReportScopeKey({
      serverId,
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
    });
    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <TestMainControlWorkspaceHost triggerTestID="legacy-confirm-header-overflow" />
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });

    // Narrow width (<960px) falls back to the overflow menu on-demand drawer and closes it after binding.
    await page.viewport(760, 760);
    container.style.width = "760px";

    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.totalCount).toBe(1);
      expect(
        useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked,
      ).toBe(false);
    });
    expect(document.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();

    await userEvent.click(page.getByTestId("legacy-confirm-header-overflow"));
    await userEvent.click(page.getByTestId("workspace-header-subagent-reports"));
    await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();
    await userEvent.click(page.getByTestId("subagent-reports-tab-confirmations"));
    await userEvent.click(page.getByTestId("subagent-report-jump-report:legacy-confirm-1"));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    });

    const composerInput = page.getByRole("textbox");
    await userEvent.fill(composerInput, "Proceed with legacy restart");
    const sendButton = document.querySelector<HTMLElement>('[data-testid="composer-send-button"]');
    if (sendButton) {
      await userEvent.click(sendButton);
    } else {
      await userEvent.keyboard("{Enter}");
    }

    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const sentPrompt = send.mock.calls[0]?.[1] ?? "";
    expect(sentPrompt).toContain("Legacy context note");
    expect(sentPrompt).toContain("Confirm legacy workspace restart?");
    expect(sentPrompt).toContain("Proceed with legacy restart");
    expect(send).toHaveBeenCalledWith(
      agentId,
      expect.any(String),
      expect.objectContaining({
        reportReplyId: "report:legacy-confirm-1",
        reportReplyAttemptId: expect.any(String),
      }),
    );

    // Confirm item is cleared from the legacy workspace's confirmations list.
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.warningCount).toBe(
        0,
      );
    });
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

const STAY_READ_VIEWPORT_STYLE = {
  width: 1200,
  height: 600,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
} as const;

it("advances read watermark while staying in a workspace only after a new Main Control conclusion is visible and focused, keeping Dock badge 1:1 aligned", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  useSidebarActionableWorkspacesStore.getState().reset();
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const preEntryTs = new Date("2026-04-20T00:01:00.000Z");
  const postEntryTs = new Date("2026-04-20T00:05:00.000Z");
  const readEpoch = "stay-read-epoch";
  let currentReadSnapshot = {
    workspaceId: pane.workspaceId,
    mainAgentId: agentId,
    watermarkEpoch: readEpoch,
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [] as Array<{
      topicKey: string;
      readUpToSeq: number;
      readUpToTimestampMs: number;
      markedUnreadAtMs: number | null;
      updatedAt: string;
    }>,
    revision: 1,
  };
  vi.spyOn(client, "getWorkspaceTopicReadState").mockImplementation(async () => ({
    requestId: "read-state-stay",
    snapshot: currentReadSnapshot,
    error: null,
  }));
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries-stay",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  const markRead = vi.spyOn(client, "markWorkspaceTopicRead").mockImplementation(async (input) => {
    currentReadSnapshot = {
      ...currentReadSnapshot,
      revision: currentReadSnapshot.revision + 1,
      topics: [
        ...currentReadSnapshot.topics.filter((t) => t.topicKey !== input.topicKey),
        {
          topicKey: input.topicKey,
          readUpToSeq: typeof input.seq === "number" ? input.seq : 0,
          readUpToTimestampMs: typeof input.timestampMs === "number" ? input.timestampMs : 0,
          markedUnreadAtMs: null,
          updatedAt: postEntryTs.toISOString(),
        },
      ],
    };
    return {
      requestId: `mark-read-${currentReadSnapshot.revision}`,
      snapshot: currentReadSnapshot,
      error: null,
    };
  });

  function SidebarDockBadgeBridge() {
    const unread = useSidebarUnreadConclusions();
    usePublishSidebarUnreadWorkspaces(unread);
    return null;
  }

  try {
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        workspaceTopicReadState: true,
        workspaceTopicThreads: true,
        teamConclusionAttention: true,
      },
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    seedConversationWorkspace();

    // Tall history so scrolling to the top pushes the bottom conclusion completely out of viewport.
    const fillerItems: StreamItem[] = [];
    for (let i = 0; i < 14; i += 1) {
      const seqBase = i * 2 + 1;
      fillerItems.push(
        {
          kind: "user_message",
          id: `stay-u-${seqBase}`,
          messageId: `stay-u-${seqBase}`,
          text: `Topic prompt ${i + 1}\nLine 2\nLine 3\nLine 4`,
          timestamp: new Date("2026-04-20T00:00:10.000Z"),
          timelineCursor: { epoch: readEpoch, seq: seqBase },
        },
        {
          kind: "assistant_message",
          id: `stay-a-${seqBase + 1}`,
          messageId: `stay-a-${seqBase + 1}`,
          text: `Topic answer ${i + 1}\nParagraph 2 for tall scroll height\nParagraph 3`,
          timestamp: preEntryTs,
          timelineCursor: { epoch: readEpoch, seq: seqBase + 1 },
        },
      );
    }
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: fillerItems,
      head: [],
      range: { epoch: readEpoch, startSeq: 1, endSeq: 28 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const jumpStore = createTopicMessageJumpStore();
    function StayWorkspaceContent() {
      return (
        <WorkspaceAutopilotProvider
          serverId={serverId}
          workspaceId={pane.workspaceId}
          mainAgentId={agentId}
          enabled={false}
        >
          <TopicConversationNavigation>
            <ConversationPane>
              <TestAgentConversationPanel />
            </ConversationPane>
          </TopicConversationNavigation>
        </WorkspaceAutopilotProvider>
      );
    }
    appQueryClient.clear();
    appQueryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <div style={STAY_READ_VIEWPORT_STYLE}>
          <QueryClientProvider client={appQueryClient}>
            <ConversationShell>
              <SidebarDockBadgeBridge />
              <TopicMessageJumpProvider store={jumpStore}>
                <StayWorkspaceContent />
              </TopicMessageJumpProvider>
            </ConversationShell>
          </QueryClientProvider>
        </div>,
      );
    });

    // 1. Entry auto-read settles pre-entry conclusions -> workspace unread = 0 and Dock badge = 0.
    await vi.waitFor(() => {
      expect(
        selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
          queryClient: appQueryClient,
        }),
      ).toHaveLength(0);
      expect(
        selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState()),
      ).toBeUndefined();
    });
    const callsAfterEntry = markRead.mock.calls.length;

    // 2. Wait for initial stick-to-bottom to settle, then scroll to top with real upward wheel
    //    intent so followOutput disengages and the bottom is genuinely off-screen before seq 30 arrives.
    const scroller = document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    expect(scroller).not.toBeNull();
    await vi.waitFor(() => {
      expect(scroller!.scrollHeight).toBeGreaterThan(scroller!.clientHeight + 200);
      expect(scroller!.scrollTop).toBeGreaterThan(200);
    });
    // Ensure the bottom scroll position is observed before scrolling upward.
    await act(async () => {
      scroller!.dispatchEvent(new Event("scroll"));
    });
    const scrollTopBefore = scroller!.scrollTop;
    await act(async () => {
      scroller!.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
      scroller!.scrollTop = 0;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    await expect.element(page.getByTestId("scroll-to-bottom-button")).toBeInTheDocument();
    await act(async () => {
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: [
          ...fillerItems,
          {
            kind: "user_message",
            id: "stay-new-u-29",
            messageId: "stay-new-u-29",
            text: "Fresh stay-in-workspace prompt",
            timestamp: new Date("2026-04-20T00:04:00.000Z"),
            timelineCursor: { epoch: readEpoch, seq: 29 },
          },
          {
            kind: "assistant_message",
            id: "stay-new-a-30",
            messageId: "stay-new-a-30",
            text: "Fresh Main Control conclusion arriving off-screen",
            timestamp: postEntryTs,
            timelineCursor: { epoch: readEpoch, seq: 30 },
          },
        ],
        head: [],
        range: { epoch: readEpoch, startSeq: 1, endSeq: 30 },
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    });

    // Confirm the viewport stayed scrolled well above the bottom so seq 30 is genuinely off-screen.
    expect(scroller!.scrollTop).toBeLessThan(scrollTopBefore - 500);
    const offscreenRow = document.querySelector<HTMLElement>(
      '[data-history-row-id="stay-new-a-30"]',
    );
    if (offscreenRow) {
      expect(offscreenRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        scroller!.getBoundingClientRect().bottom,
      );
    }

    // Wait longer than TOPIC_VIEWPORT_AUTO_READ_MS while off-screen: MUST NOT mark read!
    await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 250));
    expect(markRead.mock.calls.slice(callsAfterEntry)).toEqual([]);
    expect(
      selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
        queryClient: appQueryClient,
      }),
    ).toHaveLength(1);
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState())).toBe(1);
    expect(selectMacDockBadgeWorkspaceKeys(useSidebarActionableWorkspacesStore.getState())).toEqual(
      [JSON.stringify([serverId, pane.workspaceId])],
    );

    // 3. Scroll conclusion into view, then blur before the dwell completes: still MUST NOT mark read.
    await act(async () => {
      scroller!.scrollTop = scroller!.scrollHeight;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    hasFocusSpy.mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 200));
    expect(markRead.mock.calls.slice(callsAfterEntry)).toHaveLength(0);
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState())).toBe(1);

    // 4. Refocus window with the new conclusion visible in viewport -> advances watermark after dwell
    //    and clears BOTH workspace unread and Dock badge 1:1.
    hasFocusSpy.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(
      () => {
        expect(markRead).toHaveBeenCalledWith(
          expect.objectContaining({
            topicKey: "msg:stay-new-u-29",
            epoch: readEpoch,
            seq: 30,
          }),
        );
        expect(
          selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
            queryClient: appQueryClient,
          }),
        ).toHaveLength(0);
        expect(
          selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState()),
        ).toBeUndefined();
      },
      { timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 2000 },
    );
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
    useSidebarActionableWorkspacesStore.getState().reset();
    appQueryClient.clear();
  }
});

it("never lets a visible old conclusion clear a newer attentionTimestamp in a legacy non-topic workspace over >1500ms, and clears Dock badge 1:1 once the matching new conclusion is visible", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  useSidebarActionableWorkspacesStore.getState().reset();
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const t1 = new Date("2026-04-20T00:01:00.000Z");
  const t2 = new Date("2026-04-20T00:05:00.000Z");
  const legacyEpoch = "legacy-stay-read-epoch";
  const clearAttention = vi.spyOn(client, "clearAgentAttention").mockImplementation(async () => {
    store.setAgents(serverId, (agents) => {
      const current = agents.get(agentId);
      if (!current) return agents;
      return new Map(agents).set(agentId, {
        ...current,
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
      });
    });
  });

  function LegacySidebarDockBadgeBridge() {
    const unread = useSidebarUnreadConclusions();
    usePublishSidebarUnreadWorkspaces(unread);
    return null;
  }

  try {
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        workspaceTopicReadState: false,
        teamConclusionAttention: true,
      },
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    // Legacy workspace WITHOUT workspace.topic
    seedConversationWorkspace(undefined, undefined, true);

    const oldItems: StreamItem[] = [
      {
        kind: "user_message",
        id: "legacy-u-1",
        messageId: "legacy-u-1",
        text: "First legacy prompt",
        timestamp: new Date("2026-04-20T00:00:30.000Z"),
        timelineCursor: { epoch: legacyEpoch, seq: 1 },
      },
      {
        kind: "assistant_message",
        id: "legacy-a-1",
        messageId: "legacy-a-1",
        text: "Old already-read legacy conclusion A1",
        timestamp: t1,
        timelineCursor: { epoch: legacyEpoch, seq: 2 },
      },
    ];
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: oldItems,
      head: [],
      range: { epoch: legacyEpoch, startSeq: 1, endSeq: 2 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    appQueryClient.clear();
    appQueryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <div style={STAY_READ_VIEWPORT_STYLE}>
          <QueryClientProvider client={appQueryClient}>
            <ConversationShell>
              <LegacySidebarDockBadgeBridge />
              <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
                <TestMainControlWorkspaceHost />
              </TopicMessageJumpProvider>
            </ConversationShell>
          </QueryClientProvider>
        </div>,
      );
    });

    await expect.element(page.getByText("Old already-read legacy conclusion A1")).toBeVisible();
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState())).toBeUndefined();

    // 1. Negative (>1500ms): new reminder T2 arrives BEFORE the new conclusion A2 is in the stream.
    //    Old conclusion A1 remains visible in the focused viewport -> MUST NOT clear T2.
    await act(async () => {
      store.setAgents(serverId, (agents) => {
        const current = agents.get(agentId)!;
        return new Map(agents).set(agentId, {
          ...current,
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: t2,
        });
      });
    });

    await vi.waitFor(() => {
      expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState())).toBe(1);
      expect(
        selectMacDockBadgeWorkspaceKeys(useSidebarActionableWorkspacesStore.getState()),
      ).toEqual([JSON.stringify([serverId, pane.workspaceId])]);
    });

    // Wait genuinely longer than TOPIC_VIEWPORT_AUTO_READ_MS (1500ms) while A1 stays visible.
    await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 350));
    expect(clearAttention).not.toHaveBeenCalled();
    expect(
      useSessionStore.getState().sessions[serverId]?.agents.get(agentId)?.requiresAttention,
    ).toBe(true);
    expect(selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState())).toBe(1);

    // 2. Positive: the matching new conclusion A2 (timestamp T2) arrives and becomes visible in viewport.
    //    After dwell >= 1500ms, clearAgentAttention fires with T2 and clears BOTH workspace unread and Dock badge.
    await act(async () => {
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: [
          ...oldItems,
          {
            kind: "user_message",
            id: "legacy-u-2",
            messageId: "legacy-u-2",
            text: "Follow-up legacy prompt",
            timestamp: new Date("2026-04-20T00:04:00.000Z"),
            timelineCursor: { epoch: legacyEpoch, seq: 3 },
          },
          {
            kind: "assistant_message",
            id: "legacy-a-2",
            messageId: "legacy-a-2",
            text: "New matching legacy conclusion A2",
            timestamp: t2,
            timelineCursor: { epoch: legacyEpoch, seq: 4 },
          },
        ],
        head: [],
        range: { epoch: legacyEpoch, startSeq: 1, endSeq: 4 },
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
    });

    await expect.element(page.getByText("New matching legacy conclusion A2")).toBeVisible();
    await vi.waitFor(
      () => {
        expect(clearAttention).toHaveBeenCalledWith(agentId, {
          workspaceId: pane.workspaceId,
          attentionTimestamp: t2.toISOString(),
        });
        expect(
          useSessionStore.getState().sessions[serverId]?.agents.get(agentId)?.requiresAttention,
        ).toBe(false);
        expect(
          selectSidebarUnreadConclusions(useSessionStore.getState().sessions, {
            queryClient: appQueryClient,
          }),
        ).toHaveLength(0);
        expect(
          selectMacDockBadgeCount(useSidebarActionableWorkspacesStore.getState()),
        ).toBeUndefined();
      },
      { timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 2000 },
    );
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
    useSidebarActionableWorkspacesStore.getState().reset();
    appQueryClient.clear();
  }
});

it("activates an unfocused split pane on confirmation click, keeps timeline anchored after draft bind + composer focus, and prevents superseded confirmations from mutating the draft", async () => {
  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const splitEpoch = "split-confirm-epoch";
  let resolveSlowConfirm2Locate: (() => void) | null = null;
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries-split-confirm",
    workspaceId: pane.workspaceId,
    entries: [],
    error: null,
  });
  vi.spyOn(client, "locateAgentTimeline").mockImplementation(
    (req) =>
      new Promise((resolve) => {
        if (req.reportCorrelationId === "split-confirm-1") {
          resolve({
            requestId: "loc-1",
            agentId,
            epoch: splitEpoch,
            anchor: { kind: "user_question", seq: 1 },
            error: null,
          });
          return;
        }
        if (req.reportCorrelationId === "split-confirm-2") {
          resolveSlowConfirm2Locate = () =>
            resolve({
              requestId: "loc-2",
              agentId,
              epoch: splitEpoch,
              anchor: { kind: "user_question", seq: 3 },
              error: null,
            });
          return;
        }
        resolve({
          requestId: "loc-3",
          agentId,
          epoch: splitEpoch,
          anchor: { kind: "assistant_reply", seq: 6 },
          error: null,
        });
      }),
  );

  try {
    useSubagentReportsStore.setState({
      scopes: {},
      summaryByScope: {},
      pendingHighlightByScope: {},
      pendingReportRepliesByScope: {},
      inFlightReportReplies: {},
    });
    mockConversationHost(client);
    const runtime = getHostRuntimeStore();
    const originalGetClient = runtime.getClient.bind(runtime);
    vi.spyOn(runtime, "getClient").mockImplementation((id) =>
      id === serverId ? client : originalGetClient(id),
    );
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {
        subagentReportKinds: true,
        workspaceTopicThreads: true,
        agentTimelineLocate: true,
      },
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    seedConversationWorkspace();

    const items: StreamItem[] = [
      {
        kind: "user_message",
        id: "split-root-1",
        messageId: "split-root-1",
        text: "Historical rollout prompt #1\nLine 2\nLine 3",
        timestamp: new Date("2026-04-20T00:00:00.000Z"),
        turnId: "turn-split-1",
        timelineCursor: { epoch: splitEpoch, seq: 1 },
      },
      {
        kind: "tool_call",
        id: "split-confirm-row-1",
        timestamp: new Date("2026-04-20T00:00:10.000Z"),
        turnId: "turn-split-1",
        timelineCursor: { epoch: splitEpoch, seq: 2 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:split-confirm-msg-1",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "worker-db", serverId },
              text: "Approve early historical schema step?",
              reportKind: "confirmation",
              reportStatus: "blocked",
              reportCorrelationId: "split-confirm-1",
              rootMessageId: "split-root-1",
            },
          },
        },
      },
      {
        kind: "user_message",
        id: "split-root-2",
        messageId: "split-root-2",
        text: "Historical rollout prompt #2\nLine 2\nLine 3",
        timestamp: new Date("2026-04-20T00:01:00.000Z"),
        turnId: "turn-split-2",
        timelineCursor: { epoch: splitEpoch, seq: 3 },
      },
      {
        kind: "tool_call",
        id: "split-confirm-row-2",
        timestamp: new Date("2026-04-20T00:01:10.000Z"),
        turnId: "turn-split-2",
        timelineCursor: { epoch: splitEpoch, seq: 4 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:split-confirm-msg-2",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "worker-api", serverId },
              text: "Approve superseded API change?",
              reportKind: "confirmation",
              reportStatus: "blocked",
              reportCorrelationId: "split-confirm-2",
              rootMessageId: "split-root-2",
            },
          },
        },
      },
      {
        kind: "tool_call",
        id: "split-finding-row-3",
        timestamp: new Date("2026-04-20T00:02:00.000Z"),
        turnId: "turn-split-3",
        timelineCursor: { epoch: splitEpoch, seq: 5 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:split-finding-msg-3",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "worker-audit", serverId },
              text: "Audit finding winner",
              reportKind: "finding",
              reportStatus: "completed",
              reportCorrelationId: "split-finding-3",
              rootMessageId: "split-root-2",
            },
          },
        },
      },
      {
        kind: "assistant_message",
        id: "split-answer-6",
        messageId: "split-answer-6",
        text: "Completed audit conclusion #3\nParagraph 2\nParagraph 3",
        timestamp: new Date("2026-04-20T00:02:10.000Z"),
        turnId: "turn-split-3",
        timelineCursor: { epoch: splitEpoch, seq: 6 },
      },
    ];
    for (let index = 0; index < 14; index += 1) {
      const baseSeq = 7 + index * 2;
      items.push(
        {
          kind: "user_message",
          id: `split-filler-u-${baseSeq}`,
          messageId: `split-filler-u-${baseSeq}`,
          text: `Later conversation turn ${index + 1}\nLine 2\nLine 3\nLine 4`,
          timestamp: new Date("2026-04-20T00:03:00.000Z"),
          turnId: `turn-filler-${index + 1}`,
          timelineCursor: { epoch: splitEpoch, seq: baseSeq },
        },
        {
          kind: "assistant_message",
          id: `split-filler-a-${baseSeq + 1}`,
          messageId: `split-filler-a-${baseSeq + 1}`,
          text: `Later reply ${index + 1}\nTall content paragraph 2\nTall content paragraph 3`,
          timestamp: new Date("2026-04-20T00:03:10.000Z"),
          turnId: `turn-filler-${index + 1}`,
          timelineCursor: { epoch: splitEpoch, seq: baseSeq + 1 },
        },
      );
    }
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items,
      head: [],
      range: { epoch: splitEpoch, startSeq: 1, endSeq: 34 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const draftKey = buildDraftStoreKey({ serverId, agentId });
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: {
        text: "",
        attachments: [
          createQuoteAttachment({
            text: "Keep existing note",
            label: "User",
          }),
        ],
      },
    });

    const onFocusPaneSpy = vi.fn();
    function SplitPaneStatefulHost() {
      const [focused, setFocused] = React.useState(false);
      const handleFocusPane = useCallback(() => {
        onFocusPaneSpy();
        setFocused(true);
      }, []);
      const statefulPaneFocus = useMemo(
        () =>
          createPaneFocusContextValue({
            isWorkspaceFocused: true,
            isPaneFocused: focused,
            onFocusPane: handleFocusPane,
          }),
        [focused, handleFocusPane],
      );
      return (
        <WorkspaceAutopilotProvider
          serverId={serverId}
          workspaceId={pane.workspaceId}
          mainAgentId={agentId}
          enabled={false}
        >
          <TopicConversationNavigation>
            <ConversationPane paneFocusValue={statefulPaneFocus}>
              <TestAgentConversationPanel />
            </ConversationPane>
          </TopicConversationNavigation>
        </WorkspaceAutopilotProvider>
      );
    }

    const reportScopeKey = buildSubagentReportScopeKey({
      serverId,
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
    });
    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await page.viewport(1280, 640);
    container.style.width = "1280px";
    await act(async () => {
      root.render(
        <div style={STAY_READ_VIEWPORT_STYLE}>
          <QueryClientProvider client={settings}>
            <ConversationShell>
              <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
                <SplitPaneStatefulHost />
              </TopicMessageJumpProvider>
            </ConversationShell>
          </QueryClientProvider>
        </div>,
      );
    });

    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.totalCount).toBe(3);
      expect(
        useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked,
      ).toBe(false);
    });
    act(() => {
      useSubagentReportsStore.getState().toggleDirectoryVisibility(reportScopeKey);
    });
    await vi.waitFor(() => {
      expect(
        useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked,
      ).toBe(true);
    });

    const scroller = document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
    await vi.waitFor(() => {
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight + 300);
      expect(scroller.scrollTop).toBeGreaterThan(300);
    });
    const bottomScrollTop = scroller.scrollTop;

    // 1. Click historical confirmation #1 while left pane is unfocused (right split pane active).
    await userEvent.click(page.getByTestId("subagent-report-jump-report:split-confirm-1"));

    expect(onFocusPaneSpy).toHaveBeenCalledTimes(1);
    const composerInput = page.getByRole("textbox");
    await vi.waitFor(() => {
      const attachments = useDraftStore.getState().getDraftInput(draftKey)?.attachments ?? [];
      expect(
        attachments.filter(
          (item) => item.kind === "quote" && item.reportId === "report:split-confirm-1",
        ),
      ).toHaveLength(1);
      expect(document.activeElement).toBe(composerInput.element());
      expect(
        document.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
      ).toContain("Historical rollout prompt #1");
    });

    // Wait several frames after composer quote expansion + focus: timeline MUST NOT snap back to bottom!
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(scroller.scrollTop).toBeLessThan(bottomScrollTop - 250);

    // 2. Rapid click: Confirmation #2 (pending locate) superseded by Finding #3 ->
    //    late Confirmation #2 response MUST NOT replace draft quote with report:split-confirm-2!
    await userEvent.click(page.getByTestId("subagent-report-jump-report:split-confirm-2"));
    await vi.waitFor(() => expect(resolveSlowConfirm2Locate).not.toBeNull());
    await userEvent.click(page.getByTestId("subagent-reports-tab-conclusions"));
    await userEvent.click(page.getByTestId("subagent-report-jump-report:split-finding-3"));
    resolveSlowConfirm2Locate!();

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
      ).toContain("Completed audit conclusion #3");
    });
    const finalAttachments = useDraftStore.getState().getDraftInput(draftKey)?.attachments ?? [];
    expect(
      finalAttachments.filter(
        (item) => item.kind === "quote" && item.reportId === "report:split-confirm-2",
      ),
    ).toHaveLength(0);
    expect(
      finalAttachments.filter(
        (item) => item.kind === "quote" && item.reportId === "report:split-confirm-1",
      ),
    ).toHaveLength(1);
  } finally {
    hasFocusSpy.mockRestore();
    window.dispatchEvent(new Event("focus"));
  }
});

it("keeps legacy reportStatus subagent reports visible in a no-topic Main Control stream when the host lacks subagentReportKinds", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  try {
    useSubagentReportsStore.setState({
      scopes: {},
      summaryByScope: {},
      pendingHighlightByScope: {},
      pendingReportRepliesByScope: {},
      inFlightReportReplies: {},
    });
    mockConversationHost(client);
    store.initializeSession(serverId, client);
    // Legacy daemon: does NOT advertise `subagentReportKinds`.
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "0.17.4",
      features: {},
    });
    publishAgent(true, undefined, false, pane.workspaceId, "idle");
    // Legacy Main Control workspace WITHOUT `workspace.topic`.
    seedConversationWorkspace(undefined, undefined, true);
    store.applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "user_message",
          id: "legacy-root-1",
          messageId: "legacy-root-1",
          text: "Run legacy check",
          timestamp: new Date("2026-04-20T00:00:00.000Z"),
          turnId: "legacy-turn-1",
          timelineCursor: { epoch: "legacy-ep", seq: 1 },
        },
        {
          kind: "tool_call",
          id: "legacy-report-row",
          timestamp: new Date("2026-04-20T00:00:10.000Z"),
          turnId: "legacy-turn-1",
          timelineCursor: { epoch: "legacy-ep", seq: 2 },
          payload: {
            source: "agent",
            data: {
              provider: "codex",
              name: "agent_message",
              status: "completed",
              callId: "paseo-agent-message:legacy-report-msg",
              error: null,
              detail: { type: "unknown", input: null, output: null },
              agentMessage: {
                event: "message",
                sender: { id: "worker-legacy", serverId },
                text: "LEGACY_REPORT_BODY_STAYS_VISIBLE",
                reportStatus: "completed",
                reportSummary: [{ text: "Legacy summary line", evidence: "legacy-check" }],
                rootMessageId: "legacy-root-1",
              },
            },
          },
        },
      ],
      head: [],
      range: { epoch: "legacy-ep", startSeq: 1, endSeq: 2 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    const settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    await act(async () => {
      root.render(
        <QueryClientProvider client={settings}>
          <ConversationShell>
            <TopicMessageJumpProvider store={createTopicMessageJumpStore()}>
              <TestMainControlWorkspaceHost />
            </TopicMessageJumpProvider>
          </ConversationShell>
        </QueryClientProvider>,
      );
    });

    // Directory is disabled AND legacy reportStatus report remains visible in the linear stream.
    await expect.element(page.getByText("LEGACY_REPORT_BODY_STAYS_VISIBLE")).toBeVisible();
    expect(document.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    const scopeKey = buildSubagentReportScopeKey(TEST_REPORT_MENU_SCOPE);
    expect(useSubagentReportsStore.getState().summaryByScope[scopeKey]).toBeUndefined();
  } finally {
    useSubagentReportsStore.getState().resetAll();
  }
});

it.each([
  "composer interactions",
  "scroll to bottom",
  "message jump",
  "window blur",
  "pane switch",
  "burst then queue",
] as const)(
  "binds unread conclusions to the active editor and submission during %s",
  { timeout: 15000 },
  async (scenario) => {
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    vi.spyOn(client, "isConnected", "get").mockReturnValue(true);
    const readEpoch = "entry-engagement-epoch";
    const baseMs = Date.parse("2026-04-20T00:01:00.000Z");

    const fillerItems: StreamItem[] = [];
    for (let i = 0; i < 14; i += 1) {
      const seqBase = i * 2 + 1;
      fillerItems.push(
        {
          kind: "user_message",
          id: `eng-u-${seqBase}`,
          messageId: `eng-u-${seqBase}`,
          text: `Engagement prompt ${i + 1}\nLine 2\nLine 3\nLine 4`,
          timestamp: new Date(baseMs + seqBase * 1000),
          timelineCursor: { epoch: readEpoch, seq: seqBase },
        },
        {
          kind: "assistant_message",
          id: `eng-a-${seqBase + 1}`,
          messageId: `eng-a-${seqBase + 1}`,
          text: `Engagement answer ${i + 1}\nParagraph 2 for tall scroll height\nParagraph 3`,
          timestamp: new Date(baseMs + (seqBase + 1) * 1000),
          timelineCursor: { epoch: readEpoch, seq: seqBase + 1 },
        },
      );
    }

    const topOffscreenEntry = {
      entryId: "main-output:message:eng-a-2",
      messageId: "eng-a-2",
      kind: "finding" as const,
      preview: "Top off-screen finding",
      timestampMs: baseMs + 2000,
      seq: 2,
      topicKey: "msg:eng-u-1",
    };
    const bottomInitialEntry = {
      entryId: "main-output:message:eng-a-28",
      messageId: "eng-a-28",
      kind: "finding" as const,
      preview: "Bottom visible finding 1",
      timestampMs: baseMs + 28000,
      seq: 28,
      topicKey: "msg:eng-u-27",
    };
    const preSendEntry = {
      entryId: "main-output:message:eng-a-30",
      messageId: "eng-a-30",
      kind: "finding" as const,
      preview: "Bottom visible finding before send",
      timestampMs: baseMs + 30000,
      seq: 30,
      topicKey: "msg:eng-u-29",
    };
    const postSendEntry = {
      entryId: "main-output:message:eng-a-32",
      messageId: "eng-a-32",
      kind: "finding" as const,
      preview: "Follow-up reply finding after send",
      timestampMs: baseMs + 32000,
      seq: 32,
      topicKey: "msg:eng-u-31",
    };

    let currentEntries = [topOffscreenEntry, bottomInitialEntry];
    let currentUnreadIds = [topOffscreenEntry.entryId, bottomInitialEntry.entryId];
    let currentRevision = 1;
    const buildSnapshot = () => ({
      workspaceId: pane.workspaceId,
      mainAgentId: agentId,
      revision: currentRevision,
      watermarkEpoch: readEpoch,
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      summary: {
        epoch: readEpoch,
        entries: currentEntries,
        unreadEntryIds: currentUnreadIds,
      },
    });

    vi.spyOn(client, "getWorkspaceTopicReadState").mockImplementation(async () => ({
      requestId: `read-state-${currentRevision}`,
      snapshot: buildSnapshot(),
      error: null,
    }));
    vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
      requestId: "entries-eng",
      workspaceId: pane.workspaceId,
      entries: [],
      error: null,
    });
    const markEntry = vi
      .spyOn(client, "markWorkspaceTopicReadEntry")
      .mockImplementation(async (req) => {
        currentUnreadIds = currentUnreadIds.filter((id) => id !== req.entryId);
        currentRevision += 1;
        return {
          requestId: `mark-entry-${currentRevision}`,
          snapshot: buildSnapshot(),
          applied: true,
          error: null,
        };
      });
    const markAll = vi.spyOn(client, "markAllWorkspaceTopicsRead");
    const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});

    try {
      mockConversationHost(client);
      store.initializeSession(serverId, client);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: null,
        features: {
          workspaceTopicReadEntries: true,
          workspaceTopicReadState: true,
          workspaceTopicThreads: true,
        },
      });
      publishAgent(true, undefined, false, pane.workspaceId, "idle");
      seedConversationWorkspace();
      store.applyAgentTimelineResponseState(serverId, agentId, {
        items: fillerItems,
        head: [],
        range: { epoch: readEpoch, startSeq: 1, endSeq: 28 },
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });

      appQueryClient.clear();
      appQueryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
        ...DEFAULT_APP_SETTINGS,
        burstDraftEnabled: scenario === "burst then queue",
      });
      appQueryClient.setQueryData(
        workspaceTopicReadQueryKey(serverId, pane.workspaceId, agentId),
        buildSnapshot(),
      );

      const jumpStore = createTopicMessageJumpStore();
      function EngagementWorkspaceContent() {
        const [focused, setFocused] = React.useState(scenario !== "composer interactions");
        const switchPane = useCallback(() => setFocused((current) => !current), []);
        const focus = useMemo(
          () =>
            createPaneFocusContextValue({
              isWorkspaceFocused: true,
              isPaneFocused: focused,
            }),
          [focused],
        );
        return (
          <WorkspaceAutopilotProvider
            serverId={serverId}
            workspaceId={pane.workspaceId}
            mainAgentId={agentId}
            enabled={false}
          >
            <TopicConversationNavigation>
              <button type="button" onClick={switchPane}>
                {focused ? "Focus sibling pane" : "Focus split pane"}
              </button>
              <ConversationPane paneFocusValue={focus}>
                <TestAgentConversationPanel />
              </ConversationPane>
            </TopicConversationNavigation>
          </WorkspaceAutopilotProvider>
        );
      }
      await act(async () => {
        root.render(
          <div style={STAY_READ_VIEWPORT_STYLE}>
            <QueryClientProvider client={appQueryClient}>
              <ConversationShell>
                <TopicMessageJumpProvider store={jumpStore}>
                  <EngagementWorkspaceContent />
                </TopicMessageJumpProvider>
              </ConversationShell>
            </QueryClientProvider>
          </div>,
        );
      });

      await expect.element(page.getByText("Engagement answer 14")).toBeVisible();
      const input = page.getByRole("textbox", { name: "Message agent..." });
      await expect.element(input).toBeVisible();

      const scroller = page.getByTestId("agent-chat-scroll").element();
      async function jumpToHistory() {
        jumpStore.requestJump({
          serverId,
          agentId,
          destination: "timeline",
          itemId: null,
          messageId: topOffscreenEntry.messageId,
          epoch: readEpoch,
          seq: topOffscreenEntry.seq,
        });
        await expect.poll(() => jumpStore.getIntent()).toBeNull();
        await expect
          .poll(() => {
            const row = scroller
              .querySelector('[data-history-row-id="eng-a-2"]')
              ?.getBoundingClientRect();
            const viewport = scroller.getBoundingClientRect();
            return row && row.bottom > viewport.top && row.top < viewport.bottom;
          })
          .toBe(true);
      }
      if (scenario === "burst then queue") {
        await input.fill("First part");
        await userEvent.keyboard("{Enter}");
        await input.fill("Second part");
        await jumpToHistory();
        await page.getByRole("button", { name: "Send 2 parts", exact: true }).click();
        await expect.poll(() => send.mock.calls.length).toBe(1);
        await expect
          .poll(() => markEntry.mock.calls.map(([req]) => req.entryId), { timeout: 500 })
          .toEqual([bottomInitialEntry.entryId, topOffscreenEntry.entryId]);
        await expect
          .poll(() => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
          .toBeLessThan(2);
        await act(async () => {
          publishAgent(true, undefined, false, pane.workspaceId, "running");
          appQueryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
            ...DEFAULT_APP_SETTINGS,
            burstDraftEnabled: false,
            sendBehavior: "queue",
          });
        });
        await input.fill("Queue at bottom");
        await page.getByRole("button", { name: "Queue message", exact: true }).click();
        await expect
          .poll(() => markEntry.mock.calls.map(([req]) => req.entryId), { timeout: 500 })
          .toEqual([bottomInitialEntry.entryId, topOffscreenEntry.entryId]);
        expect(send).toHaveBeenCalledTimes(1);
        expect(markAll).not.toHaveBeenCalled();
        return;
      }

      if (scenario !== "composer interactions") {
        const response =
          Promise.withResolvers<Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>>();
        send.mockReturnValueOnce(response.promise);
        await userEvent.type(input, "Delayed submission");
        if (scenario === "scroll to bottom") await jumpToHistory();
        await userEvent.click(page.getByRole("button", { name: "Send message", exact: true }));
        await expect.poll(() => send.mock.calls.length).toBe(1);
        if (scenario === "message jump") {
          await jumpToHistory();
        } else {
          await expect
            .poll(() => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
            .toBeLessThan(2);
        }
        if (scenario === "pane switch") {
          await page.getByRole("button", { name: "Focus sibling pane" }).click();
          await page.getByRole("button", { name: "Focus split pane" }).click();
          await expect.poll(() => document.activeElement === input.element()).toBe(true);
        }
        if (scenario === "window blur") {
          hasFocusSpy.mockReturnValue(false);
          window.dispatchEvent(new Event("blur"));
          hasFocusSpy.mockReturnValue(true);
          window.dispatchEvent(new Event("focus"));
        }
        await act(async () => {
          response.resolve({});
          await response.promise;
        });
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            scenario === "scroll to bottom" ? 150 : TOPIC_VIEWPORT_AUTO_READ_MS + 200,
          ),
        );
        expect(markEntry.mock.calls.map(([req]) => req.entryId)).toEqual([
          bottomInitialEntry.entryId,
        ]);
        expect(currentUnreadIds).toEqual([topOffscreenEntry.entryId]);
        expect(markAll).not.toHaveBeenCalled();
        return;
      }

      expect(document.activeElement).not.toBe(input.element());
      await userEvent.click(page.getByRole("button", { name: "Focus split pane" }));
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(input.element());
      });
      await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 300));
      expect(markEntry.mock.calls.map(([req]) => req.entryId)).toEqual([
        bottomInitialEntry.entryId,
      ]);

      await userEvent.click(page.getByTestId("message-input-attach-button"));
      await userEvent.keyboard("{Escape}");
      await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 200));
      expect(markEntry.mock.calls.map(([req]) => req.entryId)).toEqual([
        bottomInitialEntry.entryId,
      ]);

      // Refocusing the window alone must leave viewing disarmed.
      hasFocusSpy.mockReturnValue(false);
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      hasFocusSpy.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 300));
      expect(markEntry.mock.calls.map(([req]) => req.entryId)).toEqual([
        bottomInitialEntry.entryId,
      ]);

      // A direct click in the editor is sufficient even before typing.
      await userEvent.click(input);

      await vi.waitFor(
        () => {
          expect(markEntry.mock.calls.map(([req]) => req.entryId)).toEqual([
            bottomInitialEntry.entryId,
          ]);
        },
        { timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 1500 },
      );
      expect(currentUnreadIds).toEqual([topOffscreenEntry.entryId]);

      await userEvent.type(input, "Checking status");
      // 4. Add a new bottom unread entry, blur/refocus to disarm, then submit a follow-up immediately:
      //    must immediately mark ONLY the visible bottom entry read (not off-screen top, never mark_all).
      const itemsWithPreSend: StreamItem[] = [
        ...fillerItems,
        {
          kind: "user_message",
          id: "eng-u-29",
          messageId: "eng-u-29",
          text: "Prompt before send",
          timestamp: new Date(baseMs + 29000),
          timelineCursor: { epoch: readEpoch, seq: 29 },
        },
        {
          kind: "assistant_message",
          id: "eng-a-30",
          messageId: "eng-a-30",
          text: "Bottom visible finding before send",
          timestamp: new Date(baseMs + 30000),
          timelineCursor: { epoch: readEpoch, seq: 30 },
        },
      ];
      currentEntries = [...currentEntries, preSendEntry];
      currentUnreadIds = [topOffscreenEntry.entryId, preSendEntry.entryId];
      currentRevision += 1;
      await act(async () => {
        store.applyAgentTimelineResponseState(serverId, agentId, {
          items: itemsWithPreSend,
          head: [],
          range: { epoch: readEpoch, startSeq: 1, endSeq: 30 },
          older: "none",
          newer: false,
          synchronized: true,
          acknowledgedClientMessageIds: [],
        });
        appQueryClient.setQueryData(
          workspaceTopicReadQueryKey(serverId, pane.workspaceId, agentId),
          buildSnapshot(),
        );
      });
      await expect.element(page.getByText("Bottom visible finding before send")).toBeVisible();

      // Disarm via blur -> focus, then click send when RPC fails first: failed submit MUST NOT
      // immediately mark read; subsequent successful submit immediately marks ONLY the visible entry.
      hasFocusSpy.mockReturnValue(false);
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      hasFocusSpy.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      const callsBeforeSend = markEntry.mock.calls.length;
      send.mockRejectedValueOnce(new Error("transient send failure"));
      const sendButton = page.getByRole("button", { name: "Send message", exact: true });
      await userEvent.click(sendButton);
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledTimes(1);
      });
      expect(markEntry.mock.calls.slice(callsBeforeSend)).toEqual([]);

      // Re-disarm via blur -> focus, then retry send successfully -> marks visible entry immediately (< 500ms).
      hasFocusSpy.mockReturnValue(false);
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      hasFocusSpy.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await userEvent.click(sendButton);

      await vi.waitFor(
        () => {
          expect(send).toHaveBeenCalledTimes(2);
          expect(markEntry.mock.calls.slice(callsBeforeSend).map(([req]) => req.entryId)).toEqual([
            preSendEntry.entryId,
          ]);
        },
        { timeout: 500 },
      );
      expect(markAll).not.toHaveBeenCalled();
      expect(currentUnreadIds).toEqual([topOffscreenEntry.entryId]);

      // 5. While remaining focused at bottom in follow-output mode after sending (no extra scroll/click),
      //    the next incoming reply lands at bottom and auto-marks read after 700ms while off-screen stays unread.
      currentEntries = [...currentEntries, postSendEntry];
      currentUnreadIds = [topOffscreenEntry.entryId, postSendEntry.entryId];
      currentRevision += 1;
      await act(async () => {
        store.applyAgentTimelineResponseState(serverId, agentId, {
          items: [
            ...itemsWithPreSend,
            {
              kind: "user_message",
              id: "eng-u-31",
              messageId: "eng-u-31",
              text: "Checking status",
              timestamp: new Date(baseMs + 31000),
              timelineCursor: { epoch: readEpoch, seq: 31 },
            },
            {
              kind: "assistant_message",
              id: "eng-a-32",
              messageId: "eng-a-32",
              text: "Follow-up reply finding after send",
              timestamp: new Date(baseMs + 32000),
              timelineCursor: { epoch: readEpoch, seq: 32 },
            },
          ],
          head: [],
          range: { epoch: readEpoch, startSeq: 1, endSeq: 32 },
          older: "none",
          newer: false,
          synchronized: true,
          acknowledgedClientMessageIds: [],
        });
        appQueryClient.setQueryData(
          workspaceTopicReadQueryKey(serverId, pane.workspaceId, agentId),
          buildSnapshot(),
        );
      });
      await expect.element(page.getByText("Follow-up reply finding after send")).toBeVisible();
      await vi.waitFor(
        () => {
          expect(markEntry.mock.calls.map(([req]) => req.entryId)).toContain(postSendEntry.entryId);
        },
        { timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 1500 },
      );
      expect(markEntry.mock.calls.map(([req]) => req.entryId)).not.toContain(
        topOffscreenEntry.entryId,
      );
      expect(currentUnreadIds).toEqual([topOffscreenEntry.entryId]);
      expect(markAll).not.toHaveBeenCalled();
    } finally {
      hasFocusSpy.mockRestore();
      window.dispatchEvent(new Event("focus"));
      appQueryClient.clear();
    }
  },
);

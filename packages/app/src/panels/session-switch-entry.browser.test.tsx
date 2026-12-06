import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  PARENT_AGENT_ID_LABEL,
  PARENT_SERVER_ID_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type {
  AgentSnapshotPayload,
  ProviderSubagentDescriptorPayload,
  ServerInfoStatusPayload,
} from "@getpaseo/protocol/messages";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CommandCenterProvider } from "@/command-center/provider";
import { RetainedPanel } from "@/components/retained-panel";
import { ToastProvider } from "@/contexts/toast-context";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { AgentConversationPanel } from "@/panels/agent-panel";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { providerSubagentPanelRegistration } from "@/panels/provider-subagent-panel";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane/host";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import { useProviderSubagentStore } from "@/subagents/provider-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle, useState }] =
    await Promise.all([
      importOriginal<typeof import("@gorhom/bottom-sheet")>(),
      import("@gorhom/portal"),
      import("react"),
    ]);
  const sharedValue = <T,>(value: T) => ({
    value,
    get: () => value,
    set: () => undefined,
  });
  return {
    ...actual,
    useBottomSheetInternal: () => ({
      animatedDetentsState: sharedValue({ detents: [300] }),
      animatedKeyboardState: sharedValue({ heightWithinContainer: 0, status: "HIDDEN" }),
      animatedLayoutState: sharedValue({ containerHeight: 844, handleHeight: 24 }),
      animatedPosition: sharedValue(300),
    }),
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
        return presented
          ? createElement(
              Portal,
              null,
              createElement(
                "div",
                {
                  style: {
                    position: "fixed",
                    inset: 0,
                    zIndex: 1000,
                    backgroundColor: "rgba(0, 0, 0, 0.45)",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "flex-end",
                  },
                },
                createElement(
                  "div",
                  {
                    style: {
                      backgroundColor: "#ffffff",
                      borderTopLeftRadius: 16,
                      borderTopRightRadius: 16,
                      height: "65%",
                      maxHeight: "85%",
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                    },
                  },
                  children,
                ),
              ),
            )
          : null;
      },
    ),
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

const SERVER_ID = "switch-entry-host";
const WORKSPACE_ID = "ws-switch-entry";
const PARENT_AGENT_ID = "parent-main-agent";
const INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const ProviderSubagentPanel = providerSubagentPanelRegistration.component;
const EVIDENCE_DIR = "/tmp/paseo-switch-evidence";

const paneFocus = createPaneFocusContextValue({
  isWorkspaceFocused: true,
  isPaneFocused: true,
});

const sheetHost: SheetPaneHost = {
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  workspaceKey: `${SERVER_ID}:${WORKSPACE_ID}`,
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("Unused sheet host");
  },
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

function createServerInfo(patch: Partial<ServerInfoStatusPayload> = {}): ServerInfoStatusPayload {
  return {
    status: "server_info",
    serverId: SERVER_ID,
    hostname: "synthetic-host",
    version: "1.0.0",
    permissions: ["workspace.read", "workspace.write", "hub.execute"],
    features: {
      providersSnapshot: true,
      importSessionWorkspaceTarget: true,
      projectedSubagentTimeline: true,
      agentSeamlessContextSwitch: true,
      agentProviderSwitchBlankContext: true,
      agentForkContext: true,
      ...patch.features,
    },
    ...patch,
  };
}

function buildAgent(id: string, patch: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
  return {
    id,
    provider: "codex",
    cwd: "/synthetic/repo",
    workspaceId: WORKSPACE_ID,
    model: "gpt-5.4",
    createdAt: "2026-04-20T00:00:00.000Z",
    updatedAt: "2026-04-20T00:01:00.000Z",
    lastUserMessageAt: "2026-04-20T00:00:30.000Z",
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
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
    title: `Synthetic ${id}`,
    labels: {},
    archivedAt: null,
    ...patch,
  };
}

function buildProviderSubagent(
  patch: Partial<ProviderSubagentDescriptorPayload> = {},
): ProviderSubagentDescriptorPayload {
  return {
    id: "thread-child-001",
    parentAgentId: PARENT_AGENT_ID,
    parentSubagentId: null,
    provider: "codex",
    title: "Code Reviewer",
    description: "Inspect read-only projection boundary",
    status: "completed",
    createdAt: "2026-04-20T00:00:00.000Z",
    updatedAt: "2026-04-20T00:02:00.000Z",
    toolCallId: "call_codex_sub_1",
    cwd: "/synthetic/repo",
    subtitle: "Codex · gpt-5.4",
    ...patch,
  };
}

function createSyntheticClient(serverInfo: ServerInfoStatusPayload) {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: SERVER_ID });
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue(serverInfo);
  vi.spyOn(client, "getProvidersSnapshot").mockResolvedValue({
    requestId: "snap-1",
    generatedAt: "2026-04-01T00:00:00.000Z",
    entries: [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        models: [
          { provider: "codex", id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] },
          { provider: "codex", id: "gpt-5.4-mini", label: "GPT-5.4 Mini", thinkingOptions: [] },
        ],
        modes: [],
        defaultModeId: null,
      },
      {
        provider: "claude",
        label: "Claude Code",
        enabled: true,
        status: "ready",
        models: [
          {
            provider: "claude",
            id: "claude-sonnet-4-5",
            label: "Claude Sonnet 4.5",
            thinkingOptions: [],
          },
        ],
        modes: [],
        defaultModeId: null,
      },
    ],
  });
  vi.spyOn(client, "listProviderSubagents").mockResolvedValue({
    requestId: "list-sub-1",
    parentAgentId: PARENT_AGENT_ID,
    subagents: [],
    error: null,
  });
  vi.spyOn(client, "fetchProviderSubagentTimeline").mockResolvedValue({
    requestId: "tl-sub-1",
    parentAgentId: PARENT_AGENT_ID,
    subagentId: "thread-child-001",
    provider: "codex",
    direction: "tail",
    epoch: "epoch-1",
    reset: true,
    gap: false,
    staleCursor: false,
    window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
    hasOlder: false,
    hasNewer: false,
    rows: [
      {
        seq: 1,
        timestamp: "2026-04-20T00:01:00.000Z",
        item: {
          type: "assistant_message",
          text: "Synthetic read-only projection output from native CLI subagent.",
        },
      },
    ],
    error: null,
  });
  return client;
}

function mockHostRuntime(
  client: DaemonClient,
  connectionStatus: HostRuntimeSnapshot["connectionStatus"] = "online",
) {
  const snapshot: HostRuntimeSnapshot = {
    serverId: SERVER_ID,
    client,
    connectionStatus,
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
  const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === SERVER_ID ? snapshot : originalGetSnapshot(id),
  );
}

function seedAgentTimeline(agentId: string, assistantText: string) {
  useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, agentId, {
    items: [
      {
        kind: "user_message",
        id: `${agentId}-u1`,
        messageId: `${agentId}-u1`,
        text: "请检查当前会话的模型和 CLI 切换入口。",
        timestamp: new Date("2026-04-20T00:00:10.000Z"),
        timelineCursor: { epoch: "synthetic-epoch", seq: 1 },
      },
      {
        kind: "assistant_message",
        id: `${agentId}-a1`,
        text: assistantText,
        timestamp: new Date("2026-04-20T00:00:20.000Z"),
        timelineCursor: { epoch: "synthetic-epoch", seq: 2 },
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

function seedProviderSubagents(
  client: DaemonClient,
  subagents: ProviderSubagentDescriptorPayload[],
) {
  useProviderSubagentStore.getState().replaceList(SERVER_ID, PARENT_AGENT_ID, subagents);
  vi.spyOn(client, "listProviderSubagents").mockResolvedValue({
    requestId: "list-sub-seeded",
    parentAgentId: PARENT_AGENT_ID,
    subagents,
    error: null,
  });
}

function seedSession(client: DaemonClient, serverInfo: ServerInfoStatusPayload) {
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client);
  store.updateSessionServerInfo(SERVER_ID, serverInfo);
  store.setHasHydratedAgents(SERVER_ID, true);
  store.mergeWorkspaces(SERVER_ID, [
    {
      id: WORKSPACE_ID,
      projectId: "proj-synthetic",
      projectDisplayName: "Synthetic Repo",
      projectRootPath: "/synthetic/repo",
      workspaceDirectory: "/synthetic/repo",
      projectKind: "git",
      workspaceKind: "directory",
      name: "Synthetic Workspace",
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

function makePane(
  target: PaneContextValue["target"],
  overrides: Partial<PaneContextValue> = {},
): PaneContextValue {
  const noop = () => undefined;
  return {
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    tabId: "tab-synthetic",
    host: "main",
    target,
    openTab: vi.fn(),
    openPreferredTarget: noop,
    closeCurrentTab: noop,
    retargetCurrentTab: noop,
    setCurrentTabState: noop,
    openFileInWorkspace: noop,
    openImportSheet: vi.fn(),
    ...overrides,
  };
}

function TestAppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <SafeAreaInsetsContext.Provider value={INSETS}>
        <ToastProvider>
          <CommandCenterProvider>
            <KeyboardActionDispatcherProvider>{children}</KeyboardActionDispatcherProvider>
          </CommandCenterProvider>
        </ToastProvider>
      </SafeAreaInsetsContext.Provider>
    </QueryClientProvider>
  );
}

function TestOverlayProviders({ children }: { children: ReactNode }) {
  return (
    <PortalProvider>
      <BottomSheetModalProvider>
        <MobilePanelsProvider>
          <DiffDocumentWorkspaceCacheProvider>{children}</DiffDocumentWorkspaceCacheProvider>
        </MobilePanelsProvider>
      </BottomSheetModalProvider>
    </PortalProvider>
  );
}

function TestPaneProviders({
  paneValue,
  children,
}: {
  paneValue: PaneContextValue;
  children: ReactNode;
}) {
  return (
    <PaneProvider value={paneValue}>
      <PaneFocusProvider value={paneFocus}>
        <SheetPaneHostProvider value={sheetHost}>
          <KeyboardProvider>
            <KeyboardShiftProvider>
              <RetainedPanel active>{children}</RetainedPanel>
            </KeyboardShiftProvider>
          </KeyboardProvider>
        </SheetPaneHostProvider>
      </PaneFocusProvider>
    </PaneProvider>
  );
}

function renderInShell(paneValue: PaneContextValue, content: ReactNode) {
  act(() => {
    root.render(
      <TestAppProviders>
        <TestOverlayProviders>
          <TestPaneProviders paneValue={paneValue}>{content}</TestPaneProviders>
        </TestOverlayProviders>
      </TestAppProviders>,
    );
  });
}

async function setViewport(width: number, height: number) {
  compactTestLayout = width < 600;
  await page.viewport(width, height);
  container.style.position = "relative";
  container.style.width = `${width}px`;
  container.style.height = `${height}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
}

async function captureEvidence(filename: string) {
  await new Promise((resolve) => window.setTimeout(resolve, 220));
  await page.screenshot({ path: `${EVIDENCE_DIR}/${filename}` });
}

beforeEach(async () => {
  compactTestLayout = undefined;
  await i18n.changeLanguage("zh-CN");
  container = document.body.appendChild(document.createElement("div"));
  await setViewport(1280, 800);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  useSessionStore.getState().clearSession(SERVER_ID);
  useProviderSubagentStore.setState({
    descriptors: new Map(),
    timelines: new Map(),
    hiddenFromTrack: new Set(),
    trackedParents: new Set(),
  });
  vi.restoreAllMocks();
  container.remove();
});

it("exposes shared model controls for normal, closed, and managed subagent sessions (including sheet promotion and archived topic open)", async () => {
  const serverInfo = createServerInfo();
  const client = createSyntheticClient(serverInfo);
  mockHostRuntime(client, "online");
  seedSession(client, serverInfo);

  const closedAgentId = "closed-session-agent";
  const subagentId = "managed-subagent-1";
  const store = useSessionStore.getState();
  store.setAgents(
    SERVER_ID,
    new Map([
      [
        PARENT_AGENT_ID,
        normalizeAgentSnapshot(
          buildAgent(PARENT_AGENT_ID, {
            labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
          }),
          SERVER_ID,
        ),
      ],
      [
        closedAgentId,
        normalizeAgentSnapshot(buildAgent(closedAgentId, { status: "closed" }), SERVER_ID),
      ],
      [
        subagentId,
        normalizeAgentSnapshot(
          buildAgent(subagentId, {
            status: "idle",
            labels: {
              [PARENT_AGENT_ID_LABEL]: PARENT_AGENT_ID,
              [PARENT_SERVER_ID_LABEL]: SERVER_ID,
            },
          }),
          SERVER_ID,
        ),
      ],
    ]),
  );

  seedAgentTimeline(
    closedAgentId,
    "Synthetic closed session history ready for model/CLI switching.",
  );
  seedAgentTimeline(subagentId, "Synthetic managed subagent summary ready in compact sheet.");

  // 1) Closed session enters shared model/CLI controls directly in main tab.
  renderInShell(makePane({ kind: "agent", agentId: closedAgentId }), <AgentConversationPanel />);
  await expect.element(page.getByTestId("combined-model-selector")).toBeVisible();
  await captureEvidence("01-closed-session-desktop-1280.png");

  // 2) Managed subagent in compact sheet provides direct "Open as tab" action to reach shared controls.
  await setViewport(390, 844);
  const openTabSpy = vi.fn();
  renderInShell(
    makePane(
      { kind: "agent", agentId: subagentId },
      { host: "sheet", tabId: "sheet-subagent-tab", openTab: openTabSpy },
    ),
    <AgentConversationPanel />,
  );
  await expect.element(page.getByTestId("sheet-agent-open-as-tab-switch")).toBeVisible();
  await page.getByTestId("sheet-agent-open-as-tab-switch").click();
  expect(openTabSpy).toHaveBeenCalledWith({ kind: "agent", agentId: subagentId });

  // 3) Opening an archived same-workspace specialist from topic opens as a full tab (not a compact sheet).
  const archivedSpecialistId = "archived-topic-specialist";
  store.setAgentDetails(
    SERVER_ID,
    new Map([
      [
        archivedSpecialistId,
        normalizeAgentSnapshot(
          buildAgent(archivedSpecialistId, {
            status: "closed",
            archivedAt: "2026-04-20T00:05:00.000Z",
          }),
          SERVER_ID,
        ),
      ],
    ]),
  );
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
  })!;
  const layout = useWorkspaceLayoutStore.getState();
  layout.setLayoutMode("compact");
  const openedTabId = openSubagentFromTopic({
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    targetAgentId: archivedSpecialistId,
    mainAgentId: PARENT_AGENT_ID,
    topicKey: "task:T-1",
    taskId: "T-1",
  });
  expect(openedTabId).toBeTruthy();
  expect(
    useWorkspaceLayoutStore
      .getState()
      .getWorkspaceTabs(workspaceKey)
      .some((tab) => tab.target.kind === "agent" && tab.target.agentId === archivedSpecialistId),
  ).toBe(true);
});

it("recovers an archived session in the same panel keeping the same agentId and transitions directly into shared controls", async () => {
  const archivedId = "archived-same-panel-agent";
  const serverInfo = createServerInfo();
  const client = createSyntheticClient(serverInfo);
  const refreshSpy = vi.spyOn(client, "refreshAgent").mockResolvedValue({
    status: "agent_refreshed",
    agentId: archivedId,
    requestId: "req-unarchive-1",
    timelineSize: 1,
  });
  vi.spyOn(client, "fetchAgent").mockResolvedValue({
    agent: buildAgent(archivedId, { archivedAt: null, status: "idle" }),
    project: null,
  });

  mockHostRuntime(client, "online");
  seedSession(client, serverInfo);
  useSessionStore.getState().setAgentDetails(
    SERVER_ID,
    new Map([
      [
        archivedId,
        normalizeAgentSnapshot(
          buildAgent(archivedId, {
            status: "closed",
            archivedAt: "2026-04-20T00:04:00.000Z",
          }),
          SERVER_ID,
        ),
      ],
    ]),
  );

  seedAgentTimeline(
    archivedId,
    "Synthetic archived session transcript before same-panel unarchive recovery.",
  );

  renderInShell(makePane({ kind: "agent", agentId: archivedId }), <AgentConversationPanel />);

  await expect.element(page.getByTestId("archived-agent-callout")).toBeVisible();
  await expect.element(page.getByTestId("combined-model-selector")).not.toBeInTheDocument();
  await captureEvidence("02-archived-before-unarchive-desktop-1280.png");

  await page.getByTestId("archived-agent-unarchive-switch").click();

  await expect.poll(() => refreshSpy.mock.calls.length).toBe(1);
  expect(refreshSpy).toHaveBeenCalledWith(archivedId);
  await expect.element(page.getByTestId("archived-agent-callout")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("combined-model-selector")).toBeVisible();
  expect(useSessionStore.getState().sessions[SERVER_ID]?.agents.get(archivedId)?.id).toBe(
    archivedId,
  );
  await captureEvidence("03-archived-after-unarchive-shared-controls-desktop-1280.png");
});

it("keeps CLI native subagent read-only, rejects writing to tool-call projection IDs, and provides real fallback paths", async () => {
  const serverInfo = createServerInfo();
  const client = createSyntheticClient(serverInfo);
  const importSpy = vi.spyOn(client, "importAgent");
  const setModelSpy = vi.spyOn(client, "setAgentModel");
  const switchProviderSpy = vi.spyOn(client, "switchAgentProvider");
  const listRecentSpy = vi.spyOn(client, "fetchRecentProviderSessions");

  mockHostRuntime(client, "online");
  seedSession(client, serverInfo);
  useSessionStore
    .getState()
    .setAgents(
      SERVER_ID,
      new Map([
        [
          PARENT_AGENT_ID,
          normalizeAgentSnapshot(buildAgent(PARENT_AGENT_ID, { provider: "claude" }), SERVER_ID),
        ],
      ]),
    );

  const claudeProjectionId = "toolu_01ClaudeSidechainTask";
  const descriptor = buildProviderSubagent({
    id: claudeProjectionId,
    provider: "claude",
    toolCallId: claudeProjectionId,
    title: "Explore",
    description: "Inspect Claude sidechain projection",
    subtitle: "Explore · Claude Sonnet 4.5",
  });
  seedProviderSubagents(client, [descriptor]);

  const openTabSpy = vi.fn();
  const openImportSpy = vi.fn();
  renderInShell(
    makePane(
      {
        kind: "provider_subagent",
        parentAgentId: PARENT_AGENT_ID,
        subagentId: claudeProjectionId,
      },
      { openTab: openTabSpy, openImportSheet: openImportSpy },
    ),
    <ProviderSubagentPanel />,
  );

  await expect.element(page.getByTestId("provider-subagent-readonly-callout")).toBeVisible();
  await expect.element(page.getByTestId("combined-model-selector")).not.toBeInTheDocument();

  await page.getByTestId("provider-subagent-continue-entry").click();
  await expect.element(page.getByTestId("provider-subagent-continuation-sheet")).toBeVisible();
  await expect.element(page.getByTestId("provider-subagent-unavailable-reason")).toBeVisible();
  await expect
    .element(page.getByTestId("provider-subagent-unavailable-reason"))
    .toHaveTextContent(claudeProjectionId);
  await captureEvidence("04-native-subagent-unavailable-desktop-1280.png");

  expect(importSpy).not.toHaveBeenCalled();
  expect(setModelSpy).not.toHaveBeenCalled();
  expect(switchProviderSpy).not.toHaveBeenCalled();
  expect(listRecentSpy).not.toHaveBeenCalled();

  await page.getByTestId("provider-subagent-fallback-open-import").click();
  expect(openImportSpy).toHaveBeenCalledTimes(1);

  await page.getByTestId("provider-subagent-continue-entry").click();
  await page.getByTestId("provider-subagent-fallback-open-parent").click();
  expect(openTabSpy).toHaveBeenCalledWith({ kind: "agent", agentId: PARENT_AGENT_ID });
});

it("requires consent to import a verified CLI subagent and continues in the original pane", async () => {
  const serverInfo = createServerInfo();
  const client = createSyntheticClient(serverInfo);
  const childThreadId = "thread-codex-importable-42";
  const importedManagedId = "agent-managed-imported-99";

  const listRecentSpy = vi.spyOn(client, "fetchRecentProviderSessions").mockResolvedValue({
    requestId: "recent-1",
    entries: [
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: childThreadId,
        cwd: "/synthetic/repo",
        title: "Codex child thread",
        firstPromptPreview: "Review changes",
        lastPromptPreview: "Done",
        lastActivityAt: "2026-04-20T00:02:00.000Z",
      },
    ],
  });
  const importSpy = vi.spyOn(client, "importAgent").mockResolvedValue(
    buildAgent(importedManagedId, {
      provider: "codex",
      status: "idle",
      persistence: {
        provider: "codex",
        sessionId: childThreadId,
        nativeHandle: childThreadId,
      },
    }),
  );

  mockHostRuntime(client, "online");
  seedSession(client, serverInfo);
  useSessionStore
    .getState()
    .setAgents(
      SERVER_ID,
      new Map([[PARENT_AGENT_ID, normalizeAgentSnapshot(buildAgent(PARENT_AGENT_ID), SERVER_ID)]]),
    );

  const descriptor = buildProviderSubagent({ id: childThreadId, toolCallId: "call_codex_42" });
  seedProviderSubagents(client, [descriptor]);

  const retargetCurrentTab = vi.fn();
  renderInShell(
    makePane(
      { kind: "provider_subagent", parentAgentId: PARENT_AGENT_ID, subagentId: childThreadId },
      { retargetCurrentTab },
    ),
    <ProviderSubagentPanel />,
  );

  await expect.element(page.getByTestId("provider-subagent-readonly-callout")).toBeVisible();
  expect(importSpy).not.toHaveBeenCalled();

  // Trigger read-only verification; must stop at explicit user consent before any write.
  await page.getByTestId("provider-subagent-continue-entry").click();
  await expect.poll(() => listRecentSpy.mock.calls.length).toBe(1);
  await expect.element(page.getByTestId("provider-subagent-continuation-confirm")).toBeVisible();
  await expect
    .element(page.getByTestId("provider-subagent-continuation-identity"))
    .toHaveTextContent(childThreadId);
  expect(importSpy).not.toHaveBeenCalled();
  await captureEvidence("05-native-subagent-consent-desktop-1280.png");

  // Cancelling performs zero writes.
  await page.getByTestId("provider-subagent-continuation-cancel").click();
  await expect
    .element(page.getByTestId("provider-subagent-continuation-sheet"))
    .not.toBeInTheDocument();
  expect(importSpy).not.toHaveBeenCalled();

  // Re-open in compact mobile viewport to verify responsive layout and confirm import.
  await setViewport(390, 844);
  await page.getByTestId("provider-subagent-continue-entry").click();
  await expect.element(page.getByTestId("provider-subagent-continuation-confirm")).toBeVisible();
  await captureEvidence("06-native-subagent-consent-compact-390.png");

  await page.getByTestId("provider-subagent-continuation-confirm").click();
  await expect.poll(() => importSpy.mock.calls.length).toBe(1);
  expect(importSpy).toHaveBeenCalledWith({
    providerId: "codex",
    providerHandleId: childThreadId,
    cwd: "/synthetic/repo",
    workspaceId: WORKSPACE_ID,
  });
  expect(retargetCurrentTab).toHaveBeenCalledWith({ kind: "agent", agentId: importedManagedId });
  expect(importedManagedId).not.toBe(childThreadId);
});

it("blocks CLI subagent continuation when workspace.write permission is missing or subagent is still running", async () => {
  const serverInfo = createServerInfo({
    permissions: ["workspace.read"],
  });
  const client = createSyntheticClient(serverInfo);
  const importSpy = vi.spyOn(client, "importAgent");
  const listRecentSpy = vi.spyOn(client, "fetchRecentProviderSessions");

  mockHostRuntime(client, "online");
  seedSession(client, serverInfo);
  useSessionStore
    .getState()
    .setAgents(
      SERVER_ID,
      new Map([[PARENT_AGENT_ID, normalizeAgentSnapshot(buildAgent(PARENT_AGENT_ID), SERVER_ID)]]),
    );

  const subagentId = "thread-codex-perm-check";
  seedProviderSubagents(client, [
    buildProviderSubagent({ id: subagentId, status: "completed", toolCallId: "call_perm_1" }),
  ]);

  renderInShell(
    makePane({
      kind: "provider_subagent",
      parentAgentId: PARENT_AGENT_ID,
      subagentId,
    }),
    <ProviderSubagentPanel />,
  );

  await page.getByTestId("provider-subagent-continue-entry").click();
  await expect
    .element(page.getByTestId("provider-subagent-unavailable-reason"))
    .toHaveTextContent("workspace.write");
  expect(listRecentSpy).not.toHaveBeenCalled();
  expect(importSpy).not.toHaveBeenCalled();
  expect(
    document.querySelector('[data-testid="provider-subagent-fallback-open-import"]'),
  ).toBeNull();
  await expect.element(page.getByTestId("provider-subagent-fallback-open-parent")).toBeVisible();
});

it("opens an already-imported managed Paseo agent directly when persistence handle matches the native subagent", async () => {
  const serverInfo = createServerInfo();
  const client = createSyntheticClient(serverInfo);
  const importSpy = vi.spyOn(client, "importAgent");

  mockHostRuntime(client, "online");
  seedSession(client, serverInfo);

  const subagentId = "thread-codex-already-managed";
  const managedId = "paseo-managed-agent-77";
  useSessionStore.getState().setAgents(
    SERVER_ID,
    new Map([
      [PARENT_AGENT_ID, normalizeAgentSnapshot(buildAgent(PARENT_AGENT_ID), SERVER_ID)],
      [
        managedId,
        normalizeAgentSnapshot(
          buildAgent(managedId, {
            provider: "codex",
            persistence: {
              provider: "codex",
              sessionId: subagentId,
              nativeHandle: subagentId,
            },
          }),
          SERVER_ID,
        ),
      ],
    ]),
  );
  seedProviderSubagents(client, [
    buildProviderSubagent({ id: subagentId, toolCallId: "call_already_1" }),
  ]);

  const openTabSpy = vi.fn();
  renderInShell(
    makePane(
      { kind: "provider_subagent", parentAgentId: PARENT_AGENT_ID, subagentId },
      { openTab: openTabSpy },
    ),
    <ProviderSubagentPanel />,
  );

  await expect.element(page.getByTestId("provider-subagent-open-managed")).toBeVisible();
  await page.getByTestId("provider-subagent-open-managed").click();
  expect(openTabSpy).toHaveBeenCalledWith({ kind: "agent", agentId: managedId });
  expect(importSpy).not.toHaveBeenCalled();
});

import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type {
  AgentSnapshotPayload,
  MutableDaemonConfig,
  ServerInfoStatusPayload,
} from "@getpaseo/protocol/messages";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { router } from "expo-router";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CommandCenterProvider } from "@/command-center/provider";
import {
  clearPendingProviderSwitchesForServer,
  isProviderSwitchQueuePaused,
} from "@/composer/handoff-input-lock";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { useProviderSettingsStore } from "@/stores/provider-settings-store";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { AgentControls } from "./index";

vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle, useState }] =
    await Promise.all([
      importOriginal<typeof import("@gorhom/bottom-sheet")>(),
      import("@gorhom/portal"),
      import("react"),
    ]);
  return {
    ...actual,
    useBottomSheetInternal: () => ({
      animatedDetentsState: { get: () => ({ detents: [140] }) },
      animatedKeyboardState: { get: () => ({ heightWithinContainer: 0, status: 0 }) },
      animatedLayoutState: { get: () => ({ containerHeight: 800, handleHeight: 24 }) },
      animatedPosition: { get: () => 140 },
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
                    zIndex: 40,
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
                      maxHeight: "88%",
                      minHeight: 360,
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

const SERVER_ID = "srv-synthetic-switch";
const WORKSPACE_ID = "ws-synthetic-main";
const MAIN_AGENT_ID = "agent-synthetic-main";
const INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const EVIDENCE_DIR = "/tmp/paseo-switch-evidence";

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

function createServerInfo(patch: Partial<ServerInfoStatusPayload> = {}): ServerInfoStatusPayload {
  return {
    status: "server_info",
    serverId: SERVER_ID,
    hostname: "synthetic-switch-host",
    version: "1.0.0",
    permissions: ["workspace.read", "workspace.write", "hub.execute"],
    features: {
      providersSnapshot: true,
      agentProfiles: true,
      agentConfigApply: true,
      agentSeamlessContextSwitch: true,
      agentProviderSwitchBlankContext: true,
      agentProviderSwitchDeferred: true,
      agentForkContext: true,
      agentHierarchyControl: true,
      workspaceTaskLedger: true,
      ...patch.features,
    },
    ...patch,
  };
}

function buildMainSessionAgent(patch: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
  return {
    id: MAIN_AGENT_ID,
    provider: "codex",
    cwd: "/synthetic/workspace",
    workspaceId: WORKSPACE_ID,
    model: "gpt-5.4",
    createdAt: "2026-04-20T00:00:00.000Z",
    updatedAt: "2026-04-20T00:01:00.000Z",
    lastUserMessageAt: "2026-04-20T00:00:30.000Z",
    status: "running",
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
    title: "Synthetic Main Session",
    labels: {
      [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE,
    },
    archivedAt: null,
    ...patch,
  };
}

function createSyntheticDaemonConfig(): MutableDaemonConfig {
  return {
    agentProfiles: [
      {
        id: "profile-deep-review",
        name: "Deep Review",
        provider: "claude",
        model: "claude-sonnet-4-5",
        mode: "default",
        pinned: true,
      },
    ],
  } as unknown as MutableDaemonConfig;
}

function createSyntheticClient(serverInfo: ServerInfoStatusPayload) {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: SERVER_ID });
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue(serverInfo);
  vi.spyOn(client, "getDaemonConfig").mockResolvedValue({
    config: createSyntheticDaemonConfig(),
  } as Awaited<ReturnType<DaemonClient["getDaemonConfig"]>>);
  vi.spyOn(client, "getProvidersSnapshot").mockResolvedValue({
    requestId: "snap-synthetic-1",
    generatedAt: "2026-04-20T00:00:00.000Z",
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
          {
            provider: "claude",
            id: "claude-opus-4-6",
            label: "Claude Opus 4.6",
            thinkingOptions: [],
          },
        ],
        modes: [],
        defaultModeId: null,
      },
      {
        provider: "opencode",
        label: "OpenCode",
        enabled: true,
        status: "unavailable",
        error: "CLI binary not installed on host",
        models: [],
        modes: [],
        defaultModeId: null,
      },
    ],
  });
  return client;
}

function mockHostRuntime(
  client: DaemonClient | null,
  connectionStatus: HostRuntimeSnapshot["connectionStatus"] = "online",
) {
  const snapshot: HostRuntimeSnapshot = {
    serverId: SERVER_ID,
    client,
    connectionStatus,
    activeConnectionId: null,
    activeConnection: null,
    lastError: connectionStatus === "offline" ? "Host disconnected" : null,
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
  vi.spyOn(runtime, "refreshAgentDirectory").mockResolvedValue({
    agents: new Map(),
    subscriptionId: null,
  });
  vi.spyOn(runtime, "acceptAgentSnapshot").mockImplementation((_serverId, nextAgent) => nextAgent);
}

function seedSyntheticMainSession(
  client: DaemonClient | null,
  serverInfo: ServerInfoStatusPayload,
  agentPatch: Partial<AgentSnapshotPayload> = {},
) {
  const store = useSessionStore.getState();
  store.clearSession(SERVER_ID);
  store.initializeSession(SERVER_ID, client);
  store.updateSessionServerInfo(SERVER_ID, serverInfo);
  store.setHasHydratedAgents(SERVER_ID, true);
  store.mergeWorkspaces(SERVER_ID, [
    {
      id: WORKSPACE_ID,
      projectId: "proj-synthetic-switch",
      projectDisplayName: "Synthetic Repo",
      projectRootPath: "/synthetic/workspace",
      workspaceDirectory: "/synthetic/workspace",
      projectKind: "git",
      workspaceKind: "directory",
      name: "Synthetic Switch Workspace",
      createdAt: null,
      lastUserMessageAt: null,
      status: "running",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    },
  ]);
  store.setAgents(
    SERVER_ID,
    new Map([
      [MAIN_AGENT_ID, normalizeAgentSnapshot(buildMainSessionAgent(agentPatch), SERVER_ID)],
    ]),
  );
}

const COMPOSER_CARD_STYLE: React.CSSProperties = {
  border: "1px solid #e4e4e7",
  borderRadius: 12,
  padding: 12,
  backgroundColor: "#ffffff",
};

const SHELL_STYLES: Record<number, React.CSSProperties> = {
  1280: {
    width: 1280,
    height: "100%",
    padding: 24,
    boxSizing: "border-box",
    backgroundColor: "#f4f4f5",
    display: "flex",
    flexDirection: "column",
    justifyContent: "flex-end",
  },
  390: {
    width: 390,
    height: "100%",
    padding: 24,
    boxSizing: "border-box",
    backgroundColor: "#f4f4f5",
    display: "flex",
    flexDirection: "column",
    justifyContent: "flex-end",
  },
};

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
      <BottomSheetModalProvider>{children}</BottomSheetModalProvider>
    </PortalProvider>
  );
}

function TestShell({ children, width }: { children: ReactNode; width: 1280 | 390 }) {
  return (
    <TestAppProviders>
      <TestOverlayProviders>
        <div style={SHELL_STYLES[width]}>
          <div style={COMPOSER_CARD_STYLE}>{children}</div>
        </div>
      </TestOverlayProviders>
    </TestAppProviders>
  );
}

async function setViewport(width: number, height: number) {
  compactTestLayout = width < 600;
  await page.viewport(width, height);
  container.style.width = `${width}px`;
  container.style.height = `${height}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
}

function renderControls(width: 1280 | 390, isCompactLayout = false) {
  act(() => {
    root.render(
      <TestShell width={width}>
        <AgentControls
          showToolbar
          serverId={SERVER_ID}
          agentId={MAIN_AGENT_ID}
          isCompactLayout={isCompactLayout}
        />
      </TestShell>,
    );
  });
}

async function captureEvidence(filename: string) {
  // Let short overlay/modal enter transitions (160ms) settle to full opacity before capture.
  await new Promise((resolve) => setTimeout(resolve, 220));
  await page.screenshot({ path: `${EVIDENCE_DIR}/${filename}` });
}

let overlayStyleTag: HTMLStyleElement | null = null;

beforeEach(async () => {
  compactTestLayout = undefined;
  await i18n.changeLanguage("zh-CN");
  document.body.style.margin = "0";
  // test-stubs/react-native-unistyles omits StyleSheet.absoluteFill, so #overlay-root needs flex
  // layout in browser tests for Combobox's flex: 1 desktop overlay to span the viewport.
  overlayStyleTag = document.createElement("style");
  overlayStyleTag.textContent =
    "#overlay-root { display: flex; flex-direction: column; } #overlay-root > div { position: fixed; inset: 0; }";
  document.head.appendChild(overlayStyleTag);
  container = document.body.appendChild(document.createElement("div"));
  await setViewport(1280, 800);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  clearPendingProviderSwitchesForServer(SERVER_ID);
  useProviderSettingsStore.getState().close();
  useDraftStore.getState().clearDraftInput({
    draftKey: buildDraftStoreKey({ serverId: SERVER_ID, agentId: MAIN_AGENT_ID }),
  });
  useSessionStore.getState().clearSession(SERVER_ID);
  vi.restoreAllMocks();
  overlayStyleTag?.remove();
  overlayStyleTag = null;
  container.remove();
});

describe("shared model/CLI/preset selector and deferred switch in Main Session", () => {
  it("confirms a new native conversation before scheduling a model-only replacement", async () => {
    const serverInfo = createServerInfo();
    const client = createSyntheticClient(serverInfo);
    const agent = buildMainSessionAgent({
      status: "running",
      modelChangeRequiresNewSession: true,
      pendingProviderSwitch: { provider: "codex", model: "gpt-5.4-mini" },
    });
    const switchSession = vi.spyOn(client, "switchAgentProvider").mockResolvedValue({
      agent,
      notice: null,
      pendingProviderSwitch: agent.pendingProviderSwitch,
    });
    const setModel = vi.spyOn(client, "setAgentModel");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    mockHostRuntime(client, "online");
    seedSyntheticMainSession(client, serverInfo, {
      status: "running",
      modelChangeRequiresNewSession: true,
    });
    await setViewport(1280, 800);
    renderControls(1280);
    const chooseTargetModel = async () => {
      await page.getByTestId("combined-model-selector").click();
      await page.getByTestId("model-provider-codex").click();
      await page.getByTestId("model-row-codex-gpt-5.4-mini").click();
    };
    await chooseTargetModel();
    expect(confirm).toHaveBeenCalledOnce();
    expect(switchSession).not.toHaveBeenCalled();
    await chooseTargetModel();
    await expect.poll(() => switchSession.mock.calls.length).toBe(1);
    expect(switchSession).toHaveBeenCalledWith(MAIN_AGENT_ID, {
      provider: "codex",
      model: "gpt-5.4-mini",
      deferUntilIdle: true,
      modelReplacement: true,
    });
    expect(setModel).not.toHaveBeenCalled();
  });

  it("decouples catalog from idle, confirms deferred switch with actual data/timing, preserves draft+attachments & pauses queue across wide and narrow viewports", async () => {
    const serverInfo = createServerInfo();
    const client = createSyntheticClient(serverInfo);
    const switchSpy = vi.spyOn(client, "switchAgentProvider").mockResolvedValue({
      agent: buildMainSessionAgent({
        status: "running",
        pendingProviderSwitch: { provider: "claude", model: "claude-sonnet-4-5" },
      }),
      notice: null,
      pendingProviderSwitch: { provider: "claude", model: "claude-sonnet-4-5" },
    });

    mockHostRuntime(client, "online");
    seedSyntheticMainSession(client, serverInfo, { status: "running" });

    // Seed same-ID draft + attachment and a queued message before switching.
    const draftKey = buildDraftStoreKey({ serverId: SERVER_ID, agentId: MAIN_AGENT_ID });
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: {
        text: "Synthetic draft text kept on same Main Session ID",
        attachments: [
          {
            kind: "image",
            metadata: {
              id: "att-synthetic-1",
              mimeType: "image/png",
              storageType: "web-indexeddb",
              storageKey: "synthetic/diagram.png",
              fileName: "diagram.png",
              byteSize: 2048,
              createdAt: 1745107200000,
            },
          },
        ],
      },
    });
    useSessionStore.getState().setQueuedMessages(
      SERVER_ID,
      new Map([
        [
          MAIN_AGENT_ID,
          [
            {
              id: "queued-synthetic-1",
              text: "Follow-up queued message waiting for Claude Code",
              attachments: [],
            },
          ],
        ],
      ]),
    );

    renderControls(1280, false);

    // 1) Wide desktop: open selector while running — catalog is decoupled from idle.
    await expect.element(page.getByTestId("combined-model-selector")).toBeVisible();
    await page.getByTestId("combined-model-selector").click();

    // Presets, Providers, and Manage CLIs are all reachable in root view while running.
    await expect.element(page.getByText("Deep Review")).toBeVisible();
    await expect.element(page.getByTestId("model-provider-codex")).toBeVisible();
    await expect.element(page.getByTestId("model-provider-claude")).toBeVisible();
    await expect.element(page.getByTestId("model-provider-opencode")).toBeVisible();
    await expect.element(page.getByTestId("model-selector-manage-providers")).toBeVisible();
    await captureEvidence("selector-01-running-wide-1280.png");

    // Drill into Codex, verify CLI switcher bar lets user jump directly to Claude Code.
    await page.getByTestId("model-provider-codex").click();
    await expect.element(page.getByTestId("model-browser-cli-switcher")).toBeVisible();
    await expect.element(page.getByTestId("model-cli-tab-claude")).toBeVisible();
    await page.getByTestId("model-cli-tab-claude").click();
    await expect.element(page.getByTestId("model-row-claude-claude-sonnet-4-5")).toBeVisible();

    // 2) Select target model while running -> deferred confirmation modal with actual data & timing.
    await page.getByTestId("model-row-claude-claude-sonnet-4-5").click();
    await expect.element(page.getByTestId("provider-switch-summary-card")).toBeVisible();
    await expect.element(page.getByTestId("provider-switch-running-defer-alert")).toBeVisible();
    await expect
      .element(page.getByTestId("provider-switch-target-summary"))
      .toHaveTextContent("Codex · GPT-5.4");
    await expect
      .element(page.getByTestId("provider-switch-target-summary"))
      .toHaveTextContent("Claude Code · Claude Sonnet 4.5");
    await expect
      .element(page.getByTestId("provider-switch-timing"))
      .toHaveTextContent("当前轮次结束后自动切换");
    await expect.element(page.getByTestId("provider-switch-local-state")).toHaveTextContent("1");
    await expect.element(page.getByTestId("provider-switch-queue-state")).toHaveTextContent("1");
    await expect.element(page.getByTestId("provider-switch-confirm")).toBeEnabled();
    await captureEvidence("selector-02-running-deferred-confirm-wide-1280.png");

    // Confirm deferred switch.
    await page.getByTestId("provider-switch-confirm").click();
    await expect.poll(() => switchSpy.mock.calls.length).toBe(1);
    expect(switchSpy).toHaveBeenCalledWith(MAIN_AGENT_ID, {
      provider: "claude",
      model: "claude-sonnet-4-5",
      modeId: null,
      thinkingOptionId: null,
      deferUntilIdle: true,
    });

    // Pending badge + banner appear; draft, attachment, and paused queue stay intact.
    await expect.element(page.getByTestId("combined-model-selector-pending-switch")).toBeVisible();
    await page.getByTestId("combined-model-selector").click();
    await expect.element(page.getByTestId("model-selector-pending-banner")).toBeVisible();
    await captureEvidence("selector-03-running-pending-wide-1280.png");

    const preservedDraft = useDraftStore.getState().getDraftInput(draftKey);
    expect(preservedDraft?.text).toBe("Synthetic draft text kept on same Main Session ID");
    expect(preservedDraft?.attachments).toHaveLength(1);
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.queuedMessages.get(MAIN_AGENT_ID),
    ).toHaveLength(1);
    expect(isProviderSwitchQueuePaused(SERVER_ID, MAIN_AGENT_ID)).toBe(true);

    // Close wide popover before switching to narrow / mobile viewport.
    await page.getByTestId("combined-model-selector").click({ force: true });

    // 3) Narrow / mobile viewport: consistent CLI/Model/Preset clarity + pending state while running.
    act(() => root.unmount());
    await setViewport(390, 844);
    root = createRoot(container);
    renderControls(390, true);
    await expect.element(page.getByTestId("combined-model-selector")).toBeVisible();
    await expect.element(page.getByTestId("combined-model-selector-pending-switch")).toBeVisible();
    await page.getByTestId("combined-model-selector").click();

    await expect.element(page.getByTestId("agent-controls-model-sheet")).toBeVisible();
    await expect.element(page.getByTestId("agent-controls-model")).toBeVisible();
    await expect.element(page.getByTestId("model-selector-pending-banner")).toBeVisible();
    await expect.element(page.getByText("Deep Review")).toBeVisible();
    await captureEvidence("selector-04-running-narrow-390.png");

    // Drill into pushed ModelBrowser on narrow viewport -> same CLI catalog & switcher while running.
    await page.getByTestId("agent-controls-model").click();
    await expect.element(page.getByTestId("model-provider-claude")).toBeVisible();
    await expect.element(page.getByTestId("model-provider-claude")).toHaveTextContent("本轮后切换");
    await expect.element(page.getByTestId("model-selector-manage-providers")).toBeVisible();
    await page.getByTestId("model-provider-claude").click();
    await expect.element(page.getByTestId("model-browser-cli-switcher")).toBeVisible();
    await expect.element(page.getByTestId("model-row-claude-claude-sonnet-4-5")).toBeVisible();
    await captureEvidence("selector-05-running-narrow-catalog-390.png");
  });

  it("preserves concrete handling entry points for old host, uninstalled CLI, offline host, and read-only permissions", async () => {
    const pushSpy = vi.spyOn(router, "push").mockImplementation(() => undefined);

    // 1) Old host (agentProviderSwitchDeferred: false) while running: never allows deferred switch, exposes Update host action.
    const legacyServerInfo = createServerInfo({
      features: {
        providersSnapshot: true,
        agentProfiles: true,
        agentConfigApply: true,
        agentSeamlessContextSwitch: true,
        agentProviderSwitchBlankContext: true,
        agentProviderSwitchDeferred: false,
        agentForkContext: true,
        agentHierarchyControl: true,
        workspaceTaskLedger: true,
      },
    });
    const legacyClient = createSyntheticClient(legacyServerInfo);
    const legacySwitchSpy = vi.spyOn(legacyClient, "switchAgentProvider");
    mockHostRuntime(legacyClient, "online");
    seedSyntheticMainSession(legacyClient, legacyServerInfo, { status: "running" });

    renderControls(1280, false);
    await page.getByTestId("combined-model-selector").click();
    await expect
      .element(page.getByTestId("model-selector-restriction-legacy-deferred"))
      .toBeVisible();
    await expect.element(page.getByTestId("model-selector-action-legacy-host")).toBeVisible();
    await page.getByTestId("model-selector-action-legacy-host").click();
    expect(pushSpy).toHaveBeenCalledWith(`/settings/hosts/${SERVER_ID}/host`);

    // 2) Uninstalled / unavailable CLI: drill into OpenCode and verify Configure or install CLI action.
    await page.getByTestId("model-provider-opencode").click();
    await expect.element(page.getByTestId("model-selector-action-uninstalled")).toBeVisible();
    await page.getByTestId("model-selector-action-uninstalled").click();
    expect(useProviderSettingsStore.getState()).toMatchObject({
      serverId: SERVER_ID,
      provider: "opencode",
      visible: true,
    });
    useProviderSettingsStore.getState().close();

    // Jump to Claude Code and verify old host blocks running switch in confirmation modal.
    await page.getByTestId("model-cli-tab-claude").click();
    await page.getByTestId("model-row-claude-claude-sonnet-4-5").click();
    await expect.element(page.getByTestId("provider-switch-update-host")).toBeVisible();
    await expect.element(page.getByTestId("provider-switch-confirm")).toBeDisabled();
    await captureEvidence("selector-06-legacy-host-running-wide-1280.png");
    expect(legacySwitchSpy).not.toHaveBeenCalled();

    // Dismiss modal before testing read-only & offline states.
    await page.getByRole("button", { name: "取消" }).click();

    // 3) Read-only permissions: selector opens, shows read-only banner + Check host access, blocks mutations.
    act(() => root.unmount());
    queryClient.clear();
    root = createRoot(container);
    const readonlyServerInfo = createServerInfo({
      permissions: ["workspace.read"],
    });
    const readonlyClient = createSyntheticClient(readonlyServerInfo);
    const setModelSpy = vi.spyOn(readonlyClient, "setAgentModel");
    mockHostRuntime(readonlyClient, "online");
    seedSyntheticMainSession(readonlyClient, readonlyServerInfo, { status: "idle" });
    renderControls(1280, false);

    await page.getByTestId("combined-model-selector").click();
    await expect.element(page.getByTestId("model-selector-restriction-readonly")).toBeVisible();
    await expect.element(page.getByTestId("model-selector-action-readonly")).toBeVisible();
    pushSpy.mockClear();
    await page.getByTestId("model-selector-action-readonly").click();
    expect(pushSpy).toHaveBeenCalledWith(`/settings/hosts/${SERVER_ID}/connections`);
    expect(setModelSpy).not.toHaveBeenCalled();

    // 4) Offline host: selector still opens, shows offline banner + Host connections entry point.
    act(() => root.unmount());
    queryClient.clear();
    root = createRoot(container);
    mockHostRuntime(null, "offline");
    seedSyntheticMainSession(null, serverInfoForOffline(), { status: "idle" });
    renderControls(1280, false);

    await page.getByTestId("combined-model-selector").click();
    await expect.element(page.getByTestId("model-selector-restriction-offline")).toBeVisible();
    await expect.element(page.getByTestId("model-selector-action-offline")).toBeVisible();
    pushSpy.mockClear();
    await page.getByTestId("model-selector-action-offline").click();
    expect(pushSpy).toHaveBeenCalledWith(`/settings/hosts/${SERVER_ID}/connections`);
  });
});

function serverInfoForOffline(): ServerInfoStatusPayload {
  return createServerInfo();
}

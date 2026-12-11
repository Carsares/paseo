import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import type { ProviderFailoverStatus } from "@getpaseo/protocol/provider-failover";
import { SidebarCalloutProvider, SidebarCalloutViewport } from "@/contexts/sidebar-callout-context";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { HostProviderFailoverPage } from "./provider-failover-page";

const {
  mockGetDaemonConfig,
  mockPatchDaemonConfig,
  mockGetFailoverStatus,
  mockResetFailoverCircuit,
  mockSetManualOverride,
  mockClearManualOverride,
  mockOnFailoverStatusChanged,
  mockRouterNavigate,
  runtimeState,
} = vi.hoisted(() => ({
  mockGetDaemonConfig: vi.fn(),
  mockPatchDaemonConfig: vi.fn(),
  mockGetFailoverStatus: vi.fn(),
  mockResetFailoverCircuit: vi.fn(),
  mockSetManualOverride: vi.fn(),
  mockClearManualOverride: vi.fn(),
  mockOnFailoverStatusChanged: vi.fn(),
  mockRouterNavigate: vi.fn(),
  runtimeState: {
    clients: new Map<string, Record<string, unknown>>(),
    connected: new Map<string, boolean>(),
    serverInfos: new Map<
      string,
      {
        serverId: string;
        hostname: string;
        version: string;
        features?: { providerFailover?: boolean; agentProfiles?: boolean };
        permissions?: string[];
      }
    >(),
    statusListeners: new Map<string, Set<(status: ProviderFailoverStatus) => void>>(),
  },
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ navigate: mockRouterNavigate, push: mockRouterNavigate }),
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getClient: (serverId: string) => runtimeState.clients.get(serverId) ?? null,
    getSnapshot: (serverId: string) =>
      runtimeState.connected.get(serverId)
        ? { connectionStatus: "online", client: runtimeState.clients.get(serverId) ?? null }
        : { connectionStatus: "offline", client: null },
  }),
  useHostRuntimeClient: (serverId: string) => runtimeState.clients.get(serverId) ?? null,
  useHostRuntimeIsConnected: (serverId: string) => runtimeState.connected.get(serverId) ?? false,
  useEarliestOnlineHostServerId: () => "srv-new",
}));

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useActiveWorkspaceSelection: () => ({ serverId: "srv-new", workspaceId: "ws-1" }),
}));

vi.mock("@/stores/session-store", () => {
  const getState = () => {
    const sessions: Record<string, { serverInfo: unknown; client?: unknown }> = {};
    for (const [id, info] of runtimeState.serverInfos.entries()) {
      sessions[id] = { serverInfo: info, client: runtimeState.clients.get(id) };
    }
    return { sessions };
  };
  const useSessionStore = (
    selector: (state: {
      sessions: Record<string, { serverInfo: unknown; client?: unknown }>;
    }) => unknown,
  ) => selector(getState());
  return {
    useSessionStore: Object.assign(useSessionStore, { getState }),
  };
});

vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({
    entries: [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
      },
      {
        provider: "claude",
        label: "Claude Code",
        enabled: true,
        status: "ready",
        models: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
      },
    ],
    isLoading: false,
    isFetching: false,
    isRefreshing: false,
    refetchIfStale: vi.fn(),
    refresh: vi.fn(),
  }),
}));

function createBaseConfig(overrides: Partial<MutableDaemonConfig> = {}): MutableDaemonConfig {
  return {
    agentProfiles: [
      {
        id: "preset-claude",
        name: "Claude Rescue",
        provider: "claude",
        model: "claude-sonnet-4-5",
      },
      {
        id: "preset-codex",
        name: "Codex Primary",
        provider: "codex",
        model: "gpt-5.4",
      },
    ],
    metadataGeneration: { providers: [] },
    failover: {
      enabled: true,
      applyToIdleSessions: true,
      inFlightPolicy: "defer_until_idle",
      windowMs: 3_600_000,
      tripThreshold: 5,
      providerTripThreshold: 6,
      cooldownMs: 1_800_000,
      maxCooldownMs: 14_400_000,
      heavyRetryCount: 3,
      heavyRetryDurationMs: 180_000,
      rules: [],
      manualOverride: {
        enabled: false,
        scope: "main_control_dispatches",
      },
    },
    ...overrides,
  } as MutableDaemonConfig;
}

function createBaseStatus(overrides: Partial<ProviderFailoverStatus> = {}): ProviderFailoverStatus {
  return {
    enabled: true,
    windowMs: 3_600_000,
    manualOverride: {
      enabled: false,
      active: false,
      scope: "main_control_dispatches",
      target: null,
    },
    circuits: [
      {
        key: "route:codex:gpt-5.4",
        scope: "route",
        provider: "codex",
        model: "gpt-5.4",
        state: "OPEN",
        score: 5,
        threshold: 5,
        eventCount: 5,
        reconnectCount: 4,
        activeTarget: { kind: "profile", profileId: "preset-claude" },
      },
    ],
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function setupHost(
  serverId: string,
  options: {
    supportsFailover: boolean;
    connected?: boolean;
    omitServerInfo?: boolean;
    permissions?: string[];
    configError?: Error;
    statusError?: Error;
    config?: MutableDaemonConfig;
    status?: ProviderFailoverStatus;
  },
) {
  runtimeState.connected.set(serverId, options.connected ?? true);
  const info = {
    serverId,
    hostname: serverId,
    version: options.supportsFailover ? "0.18.0" : "0.17.0",
    features: options.supportsFailover ? { providerFailover: true, agentProfiles: true } : {},
    ...(options.permissions ? { permissions: options.permissions } : {}),
  };
  if (!options.omitServerInfo) {
    runtimeState.serverInfos.set(serverId, info);
  }

  const listeners = new Set<(status: ProviderFailoverStatus) => void>();
  runtimeState.statusListeners.set(serverId, listeners);

  let currentStatus = options.status ?? createBaseStatus();
  let currentConfig = options.config ?? createBaseConfig();

  const client = {
    supportsProviderFailover: () => options.supportsFailover,
    getLastServerInfoMessage: () => (options.omitServerInfo ? undefined : info),
    getDaemonConfig: async () => {
      mockGetDaemonConfig(serverId);
      if (options.configError) {
        throw options.configError;
      }
      return { config: currentConfig };
    },
    patchDaemonConfig: async (patch: MutableDaemonConfigPatch) => {
      mockPatchDaemonConfig(serverId, patch);
      currentConfig = {
        ...currentConfig,
        failover: {
          ...currentConfig.failover,
          ...patch.failover,
        },
      };
      return { config: currentConfig };
    },
    getProviderFailoverStatus: async () => {
      mockGetFailoverStatus(serverId);
      if (options.statusError) {
        throw options.statusError;
      }
      return currentStatus;
    },
    resetProviderFailoverCircuit: async (opts: unknown) => {
      mockResetFailoverCircuit(serverId, opts);
      currentStatus = {
        ...currentStatus,
        circuits: currentStatus.circuits.map((c) => ({
          ...c,
          state: "CLOSED" as const,
          score: 0,
          eventCount: 0,
        })),
      };
      return { resetKeys: ["route:codex:gpt-5.4"], status: currentStatus };
    },
    setProviderFailoverManualOverride: async (opts: {
      enabled: boolean;
      scope?: "main_control_dispatches" | "all";
      target?: ProviderFailoverStatus["manualOverride"]["target"];
    }) => {
      mockSetManualOverride(serverId, opts);
      currentStatus = {
        ...currentStatus,
        manualOverride: {
          enabled: opts.enabled,
          active: opts.enabled && Boolean(opts.target),
          scope: opts.scope ?? currentStatus.manualOverride.scope,
          target: opts.target ?? null,
          updatedAt: "2026-12-10T10:10:00.000Z",
        },
      };
      return { manualOverride: currentStatus.manualOverride, status: currentStatus };
    },
    clearProviderFailoverManualOverride: async () => {
      mockClearManualOverride(serverId);
      currentStatus = {
        ...currentStatus,
        manualOverride: {
          enabled: false,
          active: false,
          scope: currentStatus.manualOverride.scope,
          target: null,
          updatedAt: "2026-12-10T10:15:00.000Z",
        },
      };
      return { manualOverride: currentStatus.manualOverride, status: currentStatus };
    },
    onProviderFailoverStatusChanged: (listener: (status: ProviderFailoverStatus) => void) => {
      mockOnFailoverStatusChanged(serverId);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  runtimeState.clients.set(serverId, client);
}

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <KeyboardActionDispatcherProvider>
        <SidebarCalloutProvider>{ui}</SidebarCalloutProvider>
      </KeyboardActionDispatcherProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  runtimeState.clients.clear();
  runtimeState.connected.clear();
  runtimeState.serverInfos.clear();
  runtimeState.statusListeners.clear();
});

afterEach(cleanup);

describe("HostProviderFailoverPage (browser)", () => {
  it("hides failover UI on legacy hosts and issues zero failover RPCs", async () => {
    setupHost("srv-old", { supportsFailover: false });

    renderWithProviders(
      <>
        <SidebarCalloutViewport />
        <HostProviderFailoverPage serverId="srv-old" />
      </>,
    );

    expect(screen.getByTestId("provider-failover-unsupported")).toBeDefined();
    expect(screen.queryByTestId("provider-failover-settings")).toBeNull();
    expect(screen.queryByTestId("sidebar-callout-provider-failover-manual")).toBeNull();
    expect(screen.queryByTestId("sidebar-callout-provider-failover-circuit")).toBeNull();
    expect(mockGetFailoverStatus).not.toHaveBeenCalled();
    expect(mockOnFailoverStatusChanged).not.toHaveBeenCalled();
  });

  it("validates thresholds, restores defaults, manages rules, and saves without clobbering manualOverride", async () => {
    setupHost("srv-new", { supportsFailover: true });

    renderWithProviders(<HostProviderFailoverPage serverId="srv-new" />);

    // Cross-field validation: maxCooldownMinutes < cooldownMinutes disables save and shows error.
    const cooldownInput = await screen.findByTestId("provider-failover-input-cooldownMinutes");
    const maxCooldownInput = screen.getByTestId("provider-failover-input-maxCooldownMinutes");
    fireEvent.change(cooldownInput, { target: { value: "60" } });
    fireEvent.change(maxCooldownInput, { target: { value: "30" } });

    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-field-maxCooldownMinutes-error")).toBeDefined();
    });

    // Restore defaults clears error and restores default values.
    fireEvent.click(screen.getByTestId("provider-failover-restore-defaults"));
    await waitFor(() => {
      expect(screen.queryByTestId("provider-failover-field-maxCooldownMinutes-error")).toBeNull();
    });

    // providerTripThreshold < tripThreshold is valid and saveable.
    fireEvent.change(screen.getByTestId("provider-failover-input-tripThreshold"), {
      target: { value: "10" },
    });
    fireEvent.change(screen.getByTestId("provider-failover-input-providerTripThreshold"), {
      target: { value: "2" },
    });

    // Add a fallback rule with a preset target and save.
    fireEvent.click(screen.getByTestId("provider-failover-add-rule"));
    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-rule-0")).toBeDefined();
    });
    fireEvent.click(screen.getByTestId("provider-failover-rule-0-add-profile-target"));

    fireEvent.click(screen.getByTestId("provider-failover-save"));
    await waitFor(() => {
      expect(mockPatchDaemonConfig).toHaveBeenCalledTimes(1);
    });

    const [, patchArg] = mockPatchDaemonConfig.mock.calls[0] as [string, MutableDaemonConfigPatch];
    expect(patchArg.failover).toBeDefined();
    expect("manualOverride" in (patchArg.failover ?? {})).toBe(false);
    expect(patchArg.failover?.tripThreshold).toBe(10);
    expect(patchArg.failover?.providerTripThreshold).toBe(2);
    expect(patchArg.failover?.rules).toHaveLength(1);
    expect(patchArg.failover?.rules?.[0]?.targets[0]).toEqual({
      kind: "profile",
      profileId: "preset-claude",
    });
  });

  it("applies, updates, and cancels manual override, and resets circuits independently", async () => {
    setupHost("srv-new", {
      supportsFailover: true,
      status: createBaseStatus({
        manualOverride: {
          enabled: true,
          active: true,
          scope: "main_control_dispatches",
          target: { kind: "profile", profileId: "preset-claude" },
        },
      }),
    });

    renderWithProviders(
      <>
        <SidebarCalloutViewport />
        <HostProviderFailoverPage serverId="srv-new" />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-manual-summary").textContent).toContain(
        "Claude Rescue",
      );
    });
    expect(screen.queryByTestId("sidebar-callout-provider-failover-manual")).toBeNull();
    expect(screen.queryByTestId("sidebar-callout-provider-failover-circuit")).toBeNull();

    // Resetting all circuits passes clearManualOverride: false and keeps manual override independent.
    fireEvent.click(screen.getByTestId("provider-failover-reset-all"));
    await waitFor(() => {
      expect(mockResetFailoverCircuit).toHaveBeenCalledWith("srv-new", {
        scope: "all",
        clearManualOverride: false,
      });
    });

    // Update target / re-apply manual override.
    fireEvent.click(screen.getByTestId("provider-failover-manual-apply"));
    await waitFor(() => {
      expect(mockSetManualOverride).toHaveBeenCalledWith("srv-new", {
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "preset-claude" },
      });
    });

    // Cancel manual override from the one-click cancel button clears the page summary without rendering a sidebar callout.
    fireEvent.click(screen.getByTestId("provider-failover-manual-cancel"));
    await waitFor(() => {
      expect(mockClearManualOverride).toHaveBeenCalledWith("srv-new");
      expect(screen.queryByTestId("provider-failover-manual-summary")).toBeNull();
      expect(screen.queryByTestId("sidebar-callout-provider-failover-manual")).toBeNull();
    });
  });

  it("clears previous host failover status immediately when switching hosts", async () => {
    setupHost("srv-a", {
      supportsFailover: true,
      status: createBaseStatus({
        manualOverride: {
          enabled: true,
          active: true,
          scope: "all",
          target: { kind: "profile", profileId: "preset-claude" },
        },
      }),
    });
    setupHost("srv-b", {
      supportsFailover: true,
      status: createBaseStatus({
        manualOverride: {
          enabled: false,
          active: false,
          scope: "main_control_dispatches",
          target: null,
        },
        circuits: [],
      }),
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <SidebarCalloutProvider>
          <HostProviderFailoverPage serverId="srv-a" />
        </SidebarCalloutProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-manual-summary").textContent).toContain(
        "Claude Rescue",
      );
    });

    rerender(
      <QueryClientProvider client={queryClient}>
        <SidebarCalloutProvider>
          <HostProviderFailoverPage serverId="srv-b" />
        </SidebarCalloutProvider>
      </QueryClientProvider>,
    );

    // Wait for srv-b settings to finish loading, then verify clicking apply does NOT submit srv-a's stale target.
    const applyButton = await screen.findByTestId("provider-failover-manual-apply");
    expect(screen.queryByTestId("provider-failover-manual-summary")).toBeNull();
    expect(screen.queryByTestId("provider-failover-circuit-route:codex:gpt-5.4")).toBeNull();

    fireEvent.click(applyButton);
    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-action-error")).toBeDefined();
    });
    expect(mockSetManualOverride).not.toHaveBeenCalled();
  });

  it("shows offline card while disconnected/uninitialized, allows cancelling invalid override, and enforces daemon permissions & status errors", async () => {
    setupHost("srv-connecting", { supportsFailover: true, connected: false, omitServerInfo: true });
    renderWithProviders(<HostProviderFailoverPage serverId="srv-connecting" />);
    expect(screen.getByTestId("provider-failover-offline")).toBeDefined();
    expect(screen.queryByTestId("provider-failover-unsupported")).toBeNull();
    cleanup();

    // Missing daemon.read blocks page and issues zero status RPCs.
    setupHost("srv-no-read", { supportsFailover: true, permissions: ["workspace.read"] });
    renderWithProviders(<HostProviderFailoverPage serverId="srv-no-read" />);
    expect(screen.getByTestId("provider-failover-permission-denied")).toBeDefined();
    expect(mockGetFailoverStatus).not.toHaveBeenCalled();
    cleanup();

    // Read-only daemon.read shows banner and status error alert when status query fails.
    setupHost("srv-readonly", {
      supportsFailover: true,
      permissions: ["daemon.read"],
      statusError: new Error("Status query failed"),
    });
    renderWithProviders(<HostProviderFailoverPage serverId="srv-readonly" />);
    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-readonly-banner")).toBeDefined();
      expect(screen.getByTestId("provider-failover-status-error").textContent).toContain(
        "Status query failed",
      );
    });
    cleanup();

    // enabled: true && active: false still exposes one-click cancel.
    setupHost("srv-invalid-override", {
      supportsFailover: true,
      status: createBaseStatus({
        manualOverride: {
          enabled: true,
          active: false,
          scope: "all",
          target: { kind: "profile", profileId: "deleted-preset" },
        },
      }),
    });
    renderWithProviders(<HostProviderFailoverPage serverId="srv-invalid-override" />);
    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-manual-invalid")).toBeDefined();
      expect(screen.getByTestId("provider-failover-manual-cancel")).toBeDefined();
    });
    fireEvent.click(screen.getByTestId("provider-failover-manual-cancel"));
    await waitFor(() => {
      expect(mockClearManualOverride).toHaveBeenCalledWith("srv-invalid-override");
    });
  });

  it("blocks Host A draft from leaking to Host B when Host B config fails and isolates Host C draft on load", async () => {
    setupHost("srv-a", {
      supportsFailover: true,
      config: createBaseConfig({
        failover: {
          enabled: true,
          applyToIdleSessions: true,
          inFlightPolicy: "defer_until_idle",
          windowMs: 3_600_000,
          tripThreshold: 9,
          providerTripThreshold: 6,
          cooldownMs: 1_800_000,
          maxCooldownMs: 14_400_000,
          heavyRetryCount: 3,
          heavyRetryDurationMs: 180_000,
          rules: [
            {
              id: "rule-host-a",
              enabled: true,
              source: { provider: "codex" },
              targets: [{ kind: "profile", profileId: "preset-claude" }],
            },
          ],
          manualOverride: { enabled: false, scope: "main_control_dispatches" },
        },
      }),
    });

    setupHost("srv-b", {
      supportsFailover: true,
      configError: new Error("Host B config unavailable"),
      status: createBaseStatus({
        manualOverride: {
          enabled: true,
          active: true,
          scope: "all",
          target: { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
        },
      }),
    });

    setupHost("srv-c", {
      supportsFailover: true,
      config: createBaseConfig({
        failover: {
          enabled: false,
          applyToIdleSessions: true,
          inFlightPolicy: "defer_until_idle",
          windowMs: 3_600_000,
          tripThreshold: 4,
          providerTripThreshold: 6,
          cooldownMs: 1_800_000,
          maxCooldownMs: 14_400_000,
          heavyRetryCount: 3,
          heavyRetryDurationMs: 180_000,
          rules: [],
          manualOverride: { enabled: false, scope: "main_control_dispatches" },
        },
      }),
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapHost = (serverId: string) => (
      <QueryClientProvider client={queryClient}>
        <KeyboardActionDispatcherProvider>
          <SidebarCalloutProvider>
            <HostProviderFailoverPage serverId={serverId} />
          </SidebarCalloutProvider>
        </KeyboardActionDispatcherProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(wrapHost("srv-a"));

    await screen.findByTestId("provider-failover-rule-0");

    // Switch same component tree to Host B whose config query fails.
    rerender(wrapHost("srv-b"));

    await waitFor(() => {
      expect(screen.getByTestId("provider-failover-config-error").textContent).toContain(
        "Host B config unavailable",
      );
    });
    // Automatic form and save button are hidden so Host A's rules/thresholds cannot be submitted to Host B.
    expect(screen.queryByTestId("provider-failover-save")).toBeNull();
    expect(screen.queryByTestId("provider-failover-rule-0")).toBeNull();
    expect(mockPatchDaemonConfig).not.toHaveBeenCalled();

    // Live manual override cancel on Host B still works independently of config failure.
    const cancelOnB = await screen.findByTestId("provider-failover-manual-cancel");
    fireEvent.click(cancelOnB);
    await waitFor(() => {
      expect(mockClearManualOverride).toHaveBeenCalledWith("srv-b");
    });

    // Switch to Host C whose config loads cleanly: only Host C's draft is rendered and saved.
    rerender(wrapHost("srv-c"));

    const saveOnC = await screen.findByTestId("provider-failover-save");
    expect(screen.queryByTestId("provider-failover-rule-0")).toBeNull();
    const tripInputOnC = screen.getByTestId(
      "provider-failover-input-tripThreshold",
    ) as HTMLInputElement;
    expect(tripInputOnC.value).toBe("4");

    fireEvent.click(saveOnC);
    await waitFor(() => {
      expect(mockPatchDaemonConfig).toHaveBeenCalledTimes(1);
    });
    const [savedHostId, savedPatch] = mockPatchDaemonConfig.mock.calls[0] as [
      string,
      MutableDaemonConfigPatch,
    ];
    expect(savedHostId).toBe("srv-c");
    expect(savedPatch.failover?.tripThreshold).toBe(4);
    expect(savedPatch.failover?.rules).toEqual([]);
  });
});

import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type { ProviderFailoverStatus } from "@getpaseo/protocol/provider-failover";
import { i18n } from "@/i18n/i18next";
import type { ToastApi } from "@/components/toast-host";
import { SidebarCalloutProvider, SidebarCalloutViewport } from "@/contexts/sidebar-callout-context";
import { ToastApiProvider } from "@/contexts/toast-context";
import { invalidateServerDataQueriesAfterReconnect } from "@/data/push-router";
import { ProviderFailoverCalloutSource } from "./provider-failover-callout-source";

const {
  mockGetFailoverStatus,
  mockResetFailoverCircuit,
  mockClearManualOverride,
  mockOnFailoverStatusChanged,
  mockRouterNavigate,
  runtimeState,
} = vi.hoisted(() => ({
  mockGetFailoverStatus: vi.fn(),
  mockResetFailoverCircuit: vi.fn(),
  mockClearManualOverride: vi.fn(),
  mockOnFailoverStatusChanged: vi.fn(),
  mockRouterNavigate: vi.fn(),
  runtimeState: {
    clients: new Map<string, Record<string, unknown>>(),
    connected: new Map<string, boolean>(),
    earliestOnlineHost: "srv-new" as string | null,
    earliestListeners: new Set<() => void>(),
    activeSelection: { serverId: "srv-new", workspaceId: "ws-1" } as {
      serverId: string;
      workspaceId: string;
    } | null,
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
  useEarliestOnlineHostServerId: () =>
    React.useSyncExternalStore(
      (listener) => {
        runtimeState.earliestListeners.add(listener);
        return () => runtimeState.earliestListeners.delete(listener);
      },
      () => runtimeState.earliestOnlineHost,
      () => runtimeState.earliestOnlineHost,
    ),
}));

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useActiveWorkspaceSelection: () => runtimeState.activeSelection,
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

function setupHost(
  serverId: string,
  options: {
    supportsFailover: boolean;
    status: ProviderFailoverStatus;
    permissions?: string[];
    failClear?: Error;
  },
) {
  runtimeState.connected.set(serverId, true);
  const info = {
    serverId,
    hostname: serverId,
    version: options.supportsFailover ? "0.18.0" : "0.17.0",
    features: options.supportsFailover ? { providerFailover: true, agentProfiles: true } : {},
    ...(options.permissions ? { permissions: options.permissions } : {}),
  };
  runtimeState.serverInfos.set(serverId, info);

  let currentStatus = options.status;
  const config = {
    agentProfiles: [
      {
        id: "preset-claude",
        name: "Claude Rescue",
        provider: "claude",
        model: "claude-sonnet-4-5",
      },
    ],
    metadataGeneration: { providers: [] },
  } as unknown as MutableDaemonConfig;

  runtimeState.clients.set(serverId, {
    supportsProviderFailover: () => options.supportsFailover,
    getLastServerInfoMessage: () => info,
    getDaemonConfig: async () => ({ config }),
    getProviderFailoverStatus: async () => {
      mockGetFailoverStatus(serverId);
      return currentStatus;
    },
    resetProviderFailoverCircuit: async (opts: unknown) => {
      mockResetFailoverCircuit(serverId, opts);
      currentStatus = {
        ...currentStatus,
        circuits: currentStatus.circuits.map((entry) => ({
          ...entry,
          state: "CLOSED" as const,
          score: 0,
          eventCount: 0,
        })),
      };
      return { resetKeys: currentStatus.circuits.map((c) => c.key), status: currentStatus };
    },
    clearProviderFailoverManualOverride: async () => {
      mockClearManualOverride(serverId);
      if (options.failClear) {
        throw options.failClear;
      }
      currentStatus = {
        ...currentStatus,
        manualOverride: {
          enabled: false,
          active: false,
          scope: currentStatus.manualOverride.scope,
          target: null,
        },
      };
      return { manualOverride: currentStatus.manualOverride, status: currentStatus };
    },
    onProviderFailoverStatusChanged: () => {
      mockOnFailoverStatusChanged(serverId);
      return () => {};
    },
  });
}

function createToast() {
  const toastError = vi.fn();
  return { toastError, toast: { error: toastError } as unknown as ToastApi };
}

function renderCallout(serverId?: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { toastError, toast } = createToast();
  render(
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <SidebarCalloutProvider>
          <ProviderFailoverCalloutSource serverId={serverId} />
          <SidebarCalloutViewport />
        </SidebarCalloutProvider>
      </ToastApiProvider>
    </QueryClientProvider>,
  );
  return { toastError };
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  void i18n.language;
  vi.clearAllMocks();
  runtimeState.clients.clear();
  runtimeState.connected.clear();
  runtimeState.serverInfos.clear();
  runtimeState.earliestListeners.clear();
  runtimeState.earliestOnlineHost = "srv-new";
  runtimeState.activeSelection = { serverId: "srv-new", workspaceId: "ws-1" };
});

afterEach(cleanup);

describe("ProviderFailoverCalloutSource + SidebarCalloutViewport (browser)", () => {
  it("keeps manual override callout non-dismissible and clears it via one-click cancel", async () => {
    setupHost("srv-new", {
      supportsFailover: true,
      status: {
        enabled: true,
        windowMs: 3_600_000,
        manualOverride: {
          enabled: true,
          active: true,
          scope: "main_control_dispatches",
          target: { kind: "profile", profileId: "preset-claude" },
        },
        circuits: [],
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    renderCallout("srv-new");

    const callout = await screen.findByTestId("sidebar-callout-provider-failover-manual");
    expect(callout.textContent).toContain("Manual model override active");
    expect(callout.textContent).toContain("Claude Rescue");
    expect(screen.queryByTestId("sidebar-callout-provider-failover-manual-dismiss")).toBeNull();

    fireEvent.click(screen.getByTestId("sidebar-callout-provider-failover-manual-settings"));
    expect(mockRouterNavigate).toHaveBeenCalledWith("/settings/hosts/srv-new/failover");

    fireEvent.click(screen.getByTestId("sidebar-callout-provider-failover-manual-primary"));
    await waitFor(() => {
      expect(mockClearManualOverride).toHaveBeenCalledWith("srv-new");
      expect(screen.queryByTestId("sidebar-callout-provider-failover-manual")).toBeNull();
    });
  });

  it("shows tripped circuit callout and clears it after resetting circuits without touching manual override", async () => {
    setupHost("srv-new", {
      supportsFailover: true,
      status: {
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
            activeTarget: { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
          },
        ],
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    renderCallout("srv-new");

    const callout = await screen.findByTestId("sidebar-callout-provider-failover-circuit");
    expect(callout.textContent).toContain("Provider failover active");
    expect(callout.textContent).toContain("codex · gpt-5.4");
    expect(callout.textContent).toContain("Claude Code · Claude Sonnet 4.5");

    fireEvent.click(screen.getByTestId("sidebar-callout-provider-failover-circuit-primary"));
    await waitFor(() => {
      expect(mockResetFailoverCircuit).toHaveBeenCalledWith("srv-new", {
        scope: "all",
        clearManualOverride: false,
      });
      expect(screen.queryByTestId("sidebar-callout-provider-failover-circuit")).toBeNull();
    });
  });

  it("renders no callout and sends zero RPCs on legacy hosts", () => {
    setupHost("srv-old", {
      supportsFailover: false,
      status: {
        enabled: true,
        windowMs: 3_600_000,
        manualOverride: {
          enabled: true,
          active: true,
          scope: "all",
          target: { kind: "profile", profileId: "preset-claude" },
        },
        circuits: [],
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    renderCallout("srv-old");
    expect(screen.queryByTestId("sidebar-callout-provider-failover-manual")).toBeNull();
    expect(screen.queryByTestId("sidebar-callout-provider-failover-circuit")).toBeNull();
    expect(mockGetFailoverStatus).not.toHaveBeenCalled();
    expect(mockOnFailoverStatusChanged).not.toHaveBeenCalled();
  });

  it("reacts to earliest online host on cold start, hides write buttons without daemon.manage, and surfaces action errors", async () => {
    runtimeState.activeSelection = null;
    runtimeState.earliestOnlineHost = null;

    setupHost("srv-cold", {
      supportsFailover: true,
      permissions: ["daemon.read"],
      status: {
        enabled: true,
        windowMs: 3_600_000,
        manualOverride: {
          enabled: true,
          active: false,
          scope: "main_control_dispatches",
          target: { kind: "profile", profileId: "deleted-preset" },
        },
        circuits: [],
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    renderCallout();
    expect(screen.queryByTestId("sidebar-callout-provider-failover-manual")).toBeNull();

    // Host comes online after mount without an active workspace selection.
    act(() => {
      runtimeState.earliestOnlineHost = "srv-cold";
      for (const listener of runtimeState.earliestListeners) {
        listener();
      }
    });

    const callout = await screen.findByTestId("sidebar-callout-provider-failover-manual");
    expect(callout.textContent).toContain("Manual model override target unavailable");
    // Read-only daemon permission omits the primary write button.
    expect(screen.queryByTestId("sidebar-callout-provider-failover-manual-primary")).toBeNull();
    expect(screen.getByTestId("sidebar-callout-provider-failover-manual-settings")).toBeDefined();

    cleanup();

    // Now test visible toast error when clearManualOverride rejects.
    setupHost("srv-err", {
      supportsFailover: true,
      permissions: ["daemon.read", "daemon.manage"],
      failClear: new Error("Permission denied by daemon"),
      status: {
        enabled: true,
        windowMs: 3_600_000,
        manualOverride: {
          enabled: true,
          active: true,
          scope: "all",
          target: { kind: "profile", profileId: "preset-claude" },
        },
        circuits: [],
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    const { toastError } = renderCallout("srv-err");
    await screen.findByTestId("sidebar-callout-provider-failover-manual-primary");
    fireEvent.click(screen.getByTestId("sidebar-callout-provider-failover-manual-primary"));

    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith("Permission denied by daemon");
    });
  });

  it("uses the replacement active client on synchronous reconnect invalidation and ignores stale old-client events", async () => {
    const info = {
      serverId: "srv-recon",
      hostname: "srv-recon",
      version: "0.18.0",
      features: { providerFailover: true, agentProfiles: true },
    };
    runtimeState.connected.set("srv-recon", true);
    runtimeState.serverInfos.set("srv-recon", info);

    const oldListeners = new Set<(status: ProviderFailoverStatus) => void>();
    const oldGetStatus = vi.fn(async () => ({
      enabled: true,
      windowMs: 3_600_000,
      manualOverride: {
        enabled: false,
        active: false,
        scope: "main_control_dispatches" as const,
        target: null,
      },
      circuits: [
        {
          key: "route:codex:gpt-5.4",
          scope: "route" as const,
          provider: "codex",
          model: "gpt-5.4",
          state: "OPEN" as const,
          score: 5,
          threshold: 5,
          eventCount: 5,
        },
      ],
      updatedAt: "2026-12-10T10:00:00.000Z",
    }));

    const oldClient = {
      supportsProviderFailover: () => true,
      getLastServerInfoMessage: () => info,
      getDaemonConfig: async () => ({
        config: { agentProfiles: [], metadataGeneration: { providers: [] } },
      }),
      getProviderFailoverStatus: oldGetStatus,
      onProviderFailoverStatusChanged: (listener: (status: ProviderFailoverStatus) => void) => {
        oldListeners.add(listener);
        return () => oldListeners.delete(listener);
      },
    };
    runtimeState.clients.set("srv-recon", oldClient);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { toast } = createToast();
    render(
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <SidebarCalloutProvider>
            <ProviderFailoverCalloutSource serverId="srv-recon" />
            <SidebarCalloutViewport />
          </SidebarCalloutProvider>
        </ToastApiProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("sidebar-callout-provider-failover-circuit");
    expect(oldGetStatus).toHaveBeenCalledTimes(1);

    // Simulate host-runtime replacing the closed client and synchronously invalidating BEFORE React re-renders.
    const newGetStatus = vi.fn(async () => ({
      enabled: true,
      windowMs: 3_600_000,
      manualOverride: {
        enabled: false,
        active: false,
        scope: "main_control_dispatches" as const,
        target: null,
      },
      circuits: [],
      updatedAt: "2026-12-10T10:05:00.000Z",
    }));
    const newClient = {
      supportsProviderFailover: () => true,
      getLastServerInfoMessage: () => info,
      getDaemonConfig: async () => ({
        config: { agentProfiles: [], metadataGeneration: { providers: [] } },
      }),
      getProviderFailoverStatus: newGetStatus,
      onProviderFailoverStatusChanged: () => () => {},
    };

    runtimeState.clients.set("srv-recon", newClient);
    act(() => {
      invalidateServerDataQueriesAfterReconnect({ queryClient, serverId: "srv-recon" });
    });

    await waitFor(() => {
      expect(newGetStatus).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("sidebar-callout-provider-failover-circuit")).toBeNull();
    });
    expect(oldGetStatus).toHaveBeenCalledTimes(1);

    // A late event delivered by the old client must NOT resurrect the stale OPEN circuit.
    act(() => {
      for (const listener of oldListeners) {
        listener({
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
            },
          ],
          updatedAt: "2026-12-10T10:06:00.000Z",
        });
      }
    });

    expect(screen.queryByTestId("sidebar-callout-provider-failover-circuit")).toBeNull();
  });
});

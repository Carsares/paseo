import { PortalProvider } from "@gorhom/portal";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { en } from "@/i18n/resources/en";
import { useSessionStore } from "@/stores/session-store";
import { MainControlAuxiliaryModelCard } from "./main-control-auxiliary-model-card";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  cleanup();
  useSessionStore.setState({ sessions: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function connectHost(serverId: string, supportsAuxiliary: boolean) {
  let config: MutableDaemonConfig = {
    ...MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } }),
  };
  const patchDaemonConfig = vi.fn(async (patch: MutableDaemonConfigPatch) => {
    const auxiliary = patch.mainControlAuxiliaryModel;
    if (auxiliary) {
      config = {
        ...config,
        mainControlAuxiliaryModel: { ...config.mainControlAuxiliaryModel, ...auxiliary },
      };
    }
    return { config };
  });
  const daemon = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  Object.assign(daemon, { getDaemonConfig: async () => ({ config }), patchDaemonConfig });
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const snapshot: NonNullable<ReturnType<typeof getSnapshot>> = {
    serverId,
    client: daemon,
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
  if (supportsAuxiliary) {
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === serverId ? snapshot : getSnapshot(id),
    );
  }
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    ...(supportsAuxiliary ? { features: { mainControlAuxiliaryModel: true } } : {}),
  });
  return patchDaemonConfig;
}

it("saves an exact OpenAI model ID and clears it without changing either switch", async () => {
  connectHost("old", false);
  const patchDaemonConfig = connectHost("auxiliary", true);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (serverId: string) => (
    <QueryClientProvider client={client}>
      <SafeAreaProvider>
        <KeyboardActionDispatcherProvider>
          <KeyboardShiftProvider>
            <PortalProvider>
              <MainControlAuxiliaryModelCard serverId={serverId} />
            </PortalProvider>
          </KeyboardShiftProvider>
        </KeyboardActionDispatcherProvider>
      </SafeAreaProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(page("old"));
  expect(screen.queryByTestId("main-control-auxiliary-model-settings")).toBeNull();
  rerender(page("auxiliary"));
  const route = screen.getByTestId("main-control-fast-route-switch");
  const reports = screen.getByTestId("main-control-report-summary-switch");
  await waitFor(() => expect(route.getAttribute("aria-disabled")).not.toBe("true"));
  expect(route.getAttribute("aria-checked")).toBe("false");
  expect(reports.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(route);
  await waitFor(() => expect(route.getAttribute("aria-checked")).toBe("true"));
  expect(reports.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(reports);
  await waitFor(() => expect(reports.getAttribute("aria-checked")).toBe("true"));
  const model = () => screen.getByTestId<HTMLInputElement>("main-control-auxiliary-model-id");
  expect(model().value).toBe("");
  expect(screen.getByText(en.mainControlAuxiliary.modelHint)).toBeTruthy();
  fireEvent.change(model(), { target: { value: " gpt-4.1-mini-2025-04-14 " } });
  fireEvent.click(screen.getByRole("button", { name: en.common.actions.save }));
  await waitFor(() => expect(model().value).toBe("gpt-4.1-mini-2025-04-14"));
  fireEvent.click(screen.getByRole("button", { name: en.mainControlAuxiliary.clearModel }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: en.mainControlAuxiliary.clearModel })).toBeNull(),
  );
  await waitFor(() => expect(model().value).toBe(""));
  expect(route.getAttribute("aria-checked")).toBe("true");
  expect(reports.getAttribute("aria-checked")).toBe("true");
  expect(patchDaemonConfig.mock.calls).toEqual([
    [{ mainControlAuxiliaryModel: { fastRouteEnabled: true } }],
    [{ mainControlAuxiliaryModel: { reportSummaryEnabled: true } }],
    [{ mainControlAuxiliaryModel: { provider: "openai", model: "gpt-4.1-mini-2025-04-14" } }],
    [{ mainControlAuxiliaryModel: { provider: "", model: "" } }],
  ]);
});

import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { within } from "@testing-library/dom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { ArchivedAgentCallout } from "./archived-agent-callout";

const SERVER_ID = "archived-callout-host";
const AGENT_ID = "archived-callout-agent";

function buildAgentSnapshot(patch: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
  return {
    id: AGENT_ID,
    provider: "codex",
    cwd: "/repo",
    workspaceId: "ws-archived",
    model: "gpt-5.4",
    createdAt: "2026-04-20T00:00:00.000Z",
    updatedAt: "2026-04-20T00:01:00.000Z",
    lastUserMessageAt: "2026-04-20T00:00:30.000Z",
    status: "closed",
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
    title: "Archived session",
    labels: {},
    archivedAt: "2026-04-20T00:02:00.000Z",
    ...patch,
  };
}

let container: HTMLDivElement;
let root: Root;
let view: ReturnType<typeof within>;
let queryClient: QueryClient;

function mockHostRuntime(
  client: DaemonClient,
  connectionStatus: HostRuntimeSnapshot["connectionStatus"] = "online",
) {
  let snapshot: HostRuntimeSnapshot = {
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
  const listeners = new Set<() => void>();
  const runtime = getHostRuntimeStore();
  const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
  const originalSubscribe = runtime.subscribe.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === SERVER_ID ? snapshot : originalGetSnapshot(id),
  );
  vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
    if (id !== SERVER_ID) return originalSubscribe(id, listener);
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  return {
    setStatus(nextStatus: HostRuntimeSnapshot["connectionStatus"]) {
      snapshot = { ...snapshot, connectionStatus: nextStatus };
      for (const listener of listeners) listener();
    },
  };
}

beforeEach(async () => {
  await page.viewport(1000, 720);
  await i18n.changeLanguage("en");
  container = document.body.appendChild(document.createElement("div"));
  container.style.width = "1000px";
  root = createRoot(container);
  view = within(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  useSessionStore.getState().clearSession(SERVER_ID);
  vi.restoreAllMocks();
  container.remove();
});

function renderCallout(onUnarchived?: (result: { openModelPicker: boolean }) => void) {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <KeyboardProvider>
          <KeyboardShiftProvider>
            <ArchivedAgentCallout
              serverId={SERVER_ID}
              agentId={AGENT_ID}
              onUnarchived={onUnarchived}
            />
          </KeyboardShiftProvider>
        </KeyboardProvider>
      </QueryClientProvider>,
    );
  });
}

it("blocks unarchive when workspace.write permission is missing and never calls refreshAgent", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: SERVER_ID });
  const refreshSpy = vi.spyOn(client, "refreshAgent").mockResolvedValue({
    status: "agent_refreshed",
    agentId: AGENT_ID,
    requestId: "req-1",
    timelineSize: 1,
  });
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId: SERVER_ID,
    hostname: "test-host",
    version: "1.0.0",
    permissions: ["workspace.read"],
  });

  mockHostRuntime(client, "online");
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client);
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "test-host",
    version: "1.0.0",
  });
  store.setAgentDetails(
    SERVER_ID,
    new Map([[AGENT_ID, normalizeAgentSnapshot(buildAgentSnapshot(), SERVER_ID)]]),
  );

  const onUnarchived = vi.fn();
  renderCallout(onUnarchived);

  await expect.element(page.getByTestId("archived-agent-callout")).toBeVisible();
  await expect.element(page.getByTestId("agent-unarchive-permission-notice")).toBeVisible();
  await expect.element(page.getByTestId("archived-agent-unarchive")).toBeDisabled();
  await expect.element(page.getByTestId("archived-agent-unarchive-switch")).toBeDisabled();
  expect(refreshSpy).not.toHaveBeenCalled();
  expect(onUnarchived).not.toHaveBeenCalled();
});

it("unarchives with the same agentId via refreshAgent, hydrates active store state, and signals model picker handoff", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: SERVER_ID });
  const refreshSpy = vi.spyOn(client, "refreshAgent").mockResolvedValue({
    status: "agent_refreshed",
    agentId: AGENT_ID,
    requestId: "req-2",
    timelineSize: 2,
  });
  const fetchSpy = vi.spyOn(client, "fetchAgent").mockResolvedValue({
    agent: buildAgentSnapshot({ archivedAt: null, status: "idle" }),
    project: null,
  });
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId: SERVER_ID,
    hostname: "test-host",
    version: "1.0.0",
    permissions: ["workspace.read", "workspace.write"],
  });

  mockHostRuntime(client, "online");
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client);
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "test-host",
    version: "1.0.0",
  });
  store.setAgentDetails(
    SERVER_ID,
    new Map([[AGENT_ID, normalizeAgentSnapshot(buildAgentSnapshot(), SERVER_ID)]]),
  );

  const onUnarchived = vi.fn();
  renderCallout(onUnarchived);

  await page.getByTestId("archived-agent-unarchive-switch").click();

  await expect.poll(() => refreshSpy.mock.calls.length).toBe(1);
  expect(refreshSpy).toHaveBeenCalledWith(AGENT_ID);
  expect(fetchSpy).toHaveBeenCalledWith({ agentId: AGENT_ID });
  await expect.poll(() => onUnarchived.mock.calls.length).toBe(1);
  expect(onUnarchived).toHaveBeenCalledWith({ openModelPicker: true });

  const session = useSessionStore.getState().sessions[SERVER_ID]!;
  expect(session.agents.get(AGENT_ID)?.archivedAt).toBeNull();
  expect(session.agents.get(AGENT_ID)?.id).toBe(AGENT_ID);
  expect(session.agentDetails.has(AGENT_ID)).toBe(false);
});

it("surfaces real refreshAgent errors and allows retrying without getting stuck", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: SERVER_ID });
  const refreshSpy = vi
    .spyOn(client, "refreshAgent")
    .mockRejectedValueOnce(new Error("Host denied refresh_agent_request"))
    .mockResolvedValueOnce({
      status: "agent_refreshed",
      agentId: AGENT_ID,
      requestId: "req-3",
      timelineSize: 1,
    });
  vi.spyOn(client, "fetchAgent").mockResolvedValue({
    agent: buildAgentSnapshot({ archivedAt: null, status: "idle" }),
    project: null,
  });
  vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId: SERVER_ID,
    hostname: "test-host",
    version: "1.0.0",
    permissions: ["workspace.write"],
  });

  mockHostRuntime(client, "online");
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client);
  store.setAgentDetails(
    SERVER_ID,
    new Map([[AGENT_ID, normalizeAgentSnapshot(buildAgentSnapshot(), SERVER_ID)]]),
  );

  const onUnarchived = vi.fn();
  renderCallout(onUnarchived);

  await page.getByTestId("archived-agent-unarchive").click();
  await expect
    .element(page.getByTestId("agent-unarchive-error"))
    .toHaveTextContent("Host denied refresh_agent_request");
  expect(onUnarchived).not.toHaveBeenCalled();

  await expect.element(page.getByTestId("archived-agent-unarchive")).toBeEnabled();
  await page.getByTestId("archived-agent-unarchive").click();
  await expect.poll(() => onUnarchived.mock.calls.length).toBe(1);
  expect(onUnarchived).toHaveBeenCalledWith({ openModelPicker: false });
  expect(refreshSpy).toHaveBeenCalledTimes(2);
  expect(view.queryByTestId("agent-unarchive-error")).toBeNull();
});

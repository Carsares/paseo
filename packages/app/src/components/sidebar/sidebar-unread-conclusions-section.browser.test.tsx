import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { within } from "@testing-library/dom";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type { WorkspaceTopicReadSnapshot } from "@getpaseo/protocol/messages";
import { queryClient as sharedQueryClient } from "@/data/query-client";
import { i18n as testI18n } from "@/i18n/i18next";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import { SidebarUnreadConclusionsSection } from "./sidebar-unread-conclusions-section";

const navigateToAgent = vi.hoisted(() => vi.fn());
vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent,
  openForkSourceAgent: vi.fn(),
}));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  await testI18n.changeLanguage("en");
  navigateToAgent.mockReset();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  container.style.width = "280px";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  useSessionStore.setState({ sessions: {} });
});

function finishedAgent(id: string, minute: number): Agent {
  return {
    id,
    status: "idle",
    title: `Conversation ${id}`,
    workspaceId: "ws-1",
    parentAgentId: null,
    archivedAt: null,
    background: false,
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0)),
  } as unknown as Agent;
}

function seed(agentsByServer: Record<string, Agent[]>) {
  const workspace = {
    id: "ws-1",
    name: "main",
    title: null,
    projectDisplayName: "Paseo",
    projectCustomName: null,
    archivingAt: null,
  } as unknown as WorkspaceDescriptor;
  const sessions = Object.fromEntries(
    Object.entries(agentsByServer).map(([serverId, agents]) => [
      serverId,
      {
        agents: new Map(agents.map((agent) => [agent.id, agent])),
        workspaces: new Map([["ws-1", workspace]]),
      },
    ]),
  );
  act(() => useSessionStore.setState({ sessions: sessions as never }));
}

function renderSection(onWorkspacePress?: () => void) {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <SidebarUnreadConclusionsSection onWorkspacePress={onWorkspacePress} />
      </QueryClientProvider>,
    ),
  );
}

describe("SidebarUnreadConclusionsSection", () => {
  it("renders nothing when no conversation is waiting to be read", () => {
    seed({ "host-a": [{ ...finishedAgent("quiet", 1), requiresAttention: false } as Agent] });
    renderSection();

    expect(container.firstChild).toBeNull();
  });

  it("shows one entry across hosts and opens the newest conversation without clearing it", async () => {
    seed({
      "host-a": [finishedAgent("older", 1), finishedAgent("other", 2)],
      "host-b": [finishedAgent("newest", 3)],
    });
    const onWorkspacePress = vi.fn();
    renderSection(onWorkspacePress);

    const view = within(container);
    expect(view.getAllByRole("button")).toHaveLength(1);
    expect(view.queryByText("Conversation older")).toBeNull();
    await act(async () => page.getByRole("button", { name: "Unread conclusions" }).click());
    expect(onWorkspacePress).toHaveBeenCalledOnce();
    expect(navigateToAgent).toHaveBeenCalledWith({
      serverId: "host-b",
      workspaceId: "ws-1",
      agentId: "newest",
      asTab: true,
    });
    expect(
      useSessionStore.getState().sessions["host-b"]?.agents.get("newest")?.requiresAttention,
    ).toBe(true);
  });

  it("opens the unread reply at its authoritative topic and item ID", async () => {
    const serverId = "topic-host";
    const agentId = "main";
    const workspaceId = "ws-1";
    const agentKey = buildTopicAgentKey(serverId, agentId);
    const scope = { workspaceId, mainAgentId: agentId };
    const key = workspaceTopicReadQueryKey(serverId, workspaceId, agentId);
    const main = {
      ...finishedAgent(agentId, 1),
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    };
    seed({ [serverId]: [main] });
    const state = useSessionStore.getState();
    const session = state.sessions[serverId]!;
    act(() =>
      useSessionStore.setState({
        sessions: {
          ...state.sessions,
          [serverId]: {
            ...session,
            serverInfo: {
              features: { workspaceTopicReadState: true },
            } as typeof session.serverInfo,
            agentStreamTail: new Map([
              [
                agentId,
                [
                  {
                    kind: "user_message",
                    id: "prompt",
                    messageId: "original",
                    text: "Topic",
                    timestamp: new Date(1000),
                    timelineCursor: { epoch: "one", seq: 1 },
                  },
                  {
                    kind: "assistant_message",
                    id: "reply",
                    text: "Done",
                    timestamp: new Date(2000),
                    timelineCursor: { epoch: "one", seq: 2 },
                  },
                ],
              ],
            ]),
          },
        },
      }),
    );
    const snapshot: WorkspaceTopicReadSnapshot = {
      ...scope,
      watermarkEpoch: "one",
      watermarkSeq: 1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 2,
    };
    sharedQueryClient.setQueryData(key, snapshot);
    try {
      renderSection();
      await act(async () => page.getByRole("button", { name: "Unread conclusions" }).click());
      expect(
        useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey],
      ).toMatchObject({
        workspaceId,
        topicKey: "msg:original",
        attention: { kind: "reply", itemId: "reply" },
      });
      expect(navigateToAgent).toHaveBeenCalledWith({ serverId, workspaceId, agentId, asTab: true });
      expect(sharedQueryClient.getQueryData(key)).toEqual(snapshot);
    } finally {
      const store = useTopicStreamViewStore.getState();
      const target = store.pendingScrollTopicByAgentKey[agentKey];
      if (target) store.acknowledgeScrollToTopic(agentKey, target.requestId);
      sharedQueryClient.removeQueries({ queryKey: key, exact: true });
    }
  });
});

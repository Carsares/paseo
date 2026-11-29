import React, { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { waitFor, within } from "@testing-library/dom";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicBlockingResolutionKind,
  WorkspaceTaskSummary,
} from "@getpaseo/protocol/messages";
import { ComposerQuoteProvider } from "@/assistant-selection-copy/composer-quote";
import { AssistantTurnFooter } from "@/components/message";
import {
  TASK_LEDGER_REFRESH_MS,
  workspaceTasksQueryKey,
} from "@/composer/workspace-task-ledger/query";
import { queryClient } from "@/data/query-client";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { decideWorkspaceTopicOnHost } from "@/topic-threads/queries";
import type { StreamItem } from "@/types/stream";
import { formatMessageTimestamp } from "@/utils/time";
import {
  createAgentSourceGrouping,
  type AgentSourceGroup,
  type AgentSourceInfo,
} from "./agent-interactions";
import { AgentSourceHeader, UnreadAgentSourceContext } from "./source-header";
import { DisclosureRow } from "./disclosure";
import type { StreamViewportHandle } from "./strategy";
import { i18n as testI18n } from "@/i18n/i18next";

const navigateToAgent = vi.hoisted(() => vi.fn());

vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent,
  openForkSourceAgent: vi.fn(),
}));
void testI18n;

const addQuoteAttachment = vi.fn();
const quoteTarget = { addQuoteAttachment };

const AGENT_UUID = "3f2b8a1e-9c4d-4e6f-8a7b-1c2d3e4f5a6b";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  navigateToAgent.mockReset();
  addQuoteAttachment.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function source(overrides: Partial<AgentSourceInfo> & Pick<AgentSourceInfo, "sender">) {
  return {
    event: "message",
    text: "Reviewed the change.",
    status: "message",
    ...overrides,
  } satisfies AgentSourceInfo;
}

function sourceGroup(sources?: AgentSourceInfo[]): AgentSourceGroup {
  return {
    firstItemId: "message-1",
    itemCount: 2,
    requiresExpansion: false,
    sources: sources ?? [
      source({ sender: { id: "child-1", title: "Reviewer" } }),
      source({
        event: "finished",
        sender: { id: "child-2", serverId: "server-2", title: "Tester" },
        text: "Tests passed.",
        status: "completed",
      }),
    ],
  };
}

function view() {
  return within(container);
}

it("opens and closes source details through a single disclosure hold per click", () => {
  const holdRow = vi.fn<StreamViewportHandle["holdRow"]>((_rowId, apply) => apply());
  const group = sourceGroup();

  function Harness() {
    const [expanded, setExpanded] = useState(false);
    const viewportRef = useRef({ holdRow, scrollToBottom() {}, prepareForViewportChange() {} });
    return (
      <DisclosureRow rowId="source-block" viewportRef={viewportRef}>
        <AgentSourceHeader
          group={group}
          fallbackServerId="server-1"
          expanded={expanded}
          onExpandedChange={setExpanded}
        />
        {expanded ? <span>Deep text in the report</span> : null}
      </DisclosureRow>
    );
  }
  act(() => root.render(<Harness />));
  expect(view().queryByText("Deep text in the report")).toBeNull();
  const toggle = view().getByTestId("agent-source-details");
  expect(toggle.textContent).toBe("View details");
  act(() => toggle.click());
  expect(view().getByText("Deep text in the report")).toBeTruthy();
  expect(view().getByTestId("agent-source-details").textContent).toBe("Collapse");
  act(() => view().getByTestId("agent-source-details").click());
  expect(view().queryByText("Deep text in the report")).toBeNull();
  expect(holdRow.mock.calls.map(([rowId, , edge]) => [rowId, edge])).toEqual([
    ["source-block", "top"],
    ["source-block", "top"],
  ]);
});

it("renders each source as a card row with its real status and title", () => {
  act(() => root.render(<AgentSourceHeader group={sourceGroup()} fallbackServerId="server-1" />));

  expect(
    view()
      .getAllByTestId("agent-source-title")
      .map((title) => title.textContent),
  ).toEqual(["Reviewer", "Tester"]);
  const entries = view().getAllByTestId("agent-source-entry");
  expect(within(entries[0]!).getByText("Message")).toBeTruthy();
  expect(within(entries[1]!).getByText("Completed")).toBeTruthy();
  expect(view().queryByTestId("agent-source-topic")).toBeNull();
});

it("names a source from its explicit task, with its root ID as a fallback", () => {
  const key = workspaceTasksQueryKey("server-1", "workspace-1", undefined, undefined);
  queryClient.setQueryData(key, [{ taskId: "T-42", title: "Browser data" }]);
  try {
    const group = sourceGroup([
      source({ sender: { id: "child-a" }, taskId: "T-42" }),
      source({ sender: { id: "child-b" }, rootMessageId: "root-b" }),
    ]);
    act(() =>
      root.render(
        <AgentSourceHeader group={group} fallbackServerId="server-1" workspaceId="workspace-1" />,
      ),
    );
    expect(
      view()
        .getAllByTestId("agent-source-topic")
        .map((label) => label.textContent),
    ).toEqual(["· Browser data", "· msg:root-b"]);
  } finally {
    queryClient.removeQueries({ queryKey: key });
  }
});

function mockTopicHost() {
  const serverId = "source-topic-host";
  const runtime = getHostRuntimeStore();
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  let snapshot: HostRuntimeSnapshot = {
    serverId,
    client,
    clientGeneration: 1,
    connectionEpoch: 1,
    connectionStatus: "online",
    activeConnectionId: null,
    activeConnection: null,
    lastError: null,
    lastOnlineAt: null,
    agentDirectoryStatus: "idle",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: false,
    probeByConnectionId: new Map(),
  };
  const listeners = new Set<() => void>();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const subscribe = runtime.subscribe.bind(runtime);
  const read = vi
    .spyOn(runtime, "getSnapshot")
    .mockImplementation((id) => (id === serverId ? snapshot : getSnapshot(id)));
  const watch = vi.spyOn(runtime, "subscribe").mockImplementation((id, listener) => {
    if (id !== serverId) return subscribe(id, listener);
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  onTestFinished(() => {
    read.mockRestore();
    watch.mockRestore();
    queryClient.removeQueries({ queryKey: ["workspace-task-ledger", serverId] });
    useSessionStore.getState().clearSession(serverId);
  });
  return {
    serverId,
    client,
    reconnect(patch: Pick<Partial<HostRuntimeSnapshot>, "clientGeneration" | "client"> = {}) {
      act(() => {
        snapshot = { ...snapshot, ...patch, connectionEpoch: snapshot.connectionEpoch + 1 };
        for (const notify of listeners) notify();
      });
    },
  };
}

function topicTask(title: string): WorkspaceTaskSummary {
  return {
    taskId: "T-42",
    title,
    tier: "T1",
    status: "in_progress",
    participants: [],
    createdAt: "2026-11-25T08:00:00.000Z",
    updatedAt: "2026-11-25T08:00:00.000Z",
  };
}

it("retains the task title across a reconnect until a new list updates it or confirms removal", async () => {
  const { serverId, client, reconnect } = mockTopicHost();
  const workspaceId = "workspace-1";
  const mainAgentId = "main";
  const rootMessageId = "root-message";
  const session = useSessionStore.getState();
  session.initializeSession(serverId, client, 1);
  session.setAgentStreamTail(
    serverId,
    new Map([
      [
        mainAgentId,
        [{ kind: "user_message", id: rootMessageId, text: "Root prompt", timestamp: new Date(0) }],
      ],
    ]),
  );
  const original = topicTask("Original title");
  const current = topicTask("New title");
  const firstKey = workspaceTasksQueryKey(serverId, workspaceId, 1, 1);
  const secondKey = workspaceTasksQueryKey(serverId, workspaceId, 1, 2);
  const thirdKey = workspaceTasksQueryKey(serverId, workspaceId, 1, 3);
  const nextList = Promise.withResolvers<WorkspaceTaskSummary[]>();
  const decide = vi.spyOn(client, "decideWorkspaceTopic");
  const applyDecision = (
    resolutionKind: TopicBlockingResolutionKind,
    task: WorkspaceTaskSummary,
  ) => {
    const topicKey = `task:${task.taskId}`;
    decide.mockResolvedValueOnce({
      requestId: "decision-reply",
      workspaceId,
      topicKey,
      task,
      durableItem: null,
      routedTo: "none",
      targetAgentId: null,
      entry: null,
      error: null,
    });
    return decideWorkspaceTopicOnHost({
      queryClient,
      serverId,
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: task.taskId,
      resolutionKind,
    });
  };
  queryClient.setQueryData(firstKey, [original]);
  const group = sourceGroup([
    source({ sender: { id: "child" }, taskId: original.taskId, rootMessageId }),
  ]);
  const label = () => view().getByTestId("agent-source-topic").textContent;
  act(() =>
    root.render(
      <AgentSourceHeader
        group={group}
        fallbackServerId={serverId}
        workspaceId={workspaceId}
        mainAgentId={mainAgentId}
      />,
    ),
  );
  expect(label()).toBe("· Original title");

  reconnect();
  await expect(
    queryClient.fetchQuery({
      queryKey: secondKey,
      queryFn: async () => {
        throw new Error("Task list unavailable");
      },
      retry: false,
    }),
  ).rejects.toThrow("Task list unavailable");
  expect(label()).toBe("· Original title");

  const otherTask = { ...topicTask("Other task"), taskId: "T-43" };
  await applyDecision("task_blocking_question", otherTask);
  expect(queryClient.getQueryData(secondKey)).toBeUndefined();
  expect(label()).toBe("· Original title");

  const listTasks = vi.fn(() => nextList.promise);
  const read = queryClient.fetchQuery({
    queryKey: secondKey,
    queryFn: listTasks,
    staleTime: TASK_LEDGER_REFRESH_MS,
  });
  expect(listTasks).toHaveBeenCalledTimes(1);
  await applyDecision("durable_item", otherTask);
  expect(queryClient.getQueryData(secondKey)).toBeUndefined();
  expect(label()).toBe("· Original title");
  nextList.resolve([current]);
  await read;
  await waitFor(() => expect(label()).toBe("· New title"));

  const confirmed = { ...current, title: "Decision updated title" };
  await applyDecision("task_blocking_question", otherTask);
  await applyDecision("durable_item", confirmed);
  expect(queryClient.getQueryData(secondKey)).toEqual([confirmed, otherTask]);
  await waitFor(() => expect(label()).toBe("· Decision updated title"));

  reconnect();
  expect(label()).toBe("· Decision updated title");
  await queryClient.fetchQuery({ queryKey: thirdKey, queryFn: async () => [] });
  await waitFor(() => expect(label()).toBe("· Root prompt"));
  reconnect();
  expect(label()).toBe("· Root prompt");
});

it.each(["task", "workspace", "host", "client generation"] as const)(
  "does not carry a pending title across a change of %s",
  (change) => {
    const { serverId, reconnect } = mockTopicHost();
    const original = topicTask("Original title");
    const workspaceId = "workspace-1";
    queryClient.setQueryData(workspaceTasksQueryKey(serverId, workspaceId, 1, 1), [original]);
    function render(host: string, workspace: string, taskId: string) {
      const group = sourceGroup([source({ sender: { id: "child" }, taskId })]);
      act(() =>
        root.render(
          <AgentSourceHeader group={group} fallbackServerId={host} workspaceId={workspace} />,
        ),
      );
    }

    const label = () => view().getByTestId("agent-source-topic").textContent;
    render(serverId, workspaceId, original.taskId);
    reconnect();
    expect(label()).toBe("· Original title");
    if (change === "client generation") {
      reconnect({
        clientGeneration: 2,
        client: new DaemonClient({ url: "ws://unused.test", clientId: serverId }),
      });
    } else {
      render(
        change === "host" ? "other-host" : serverId,
        change === "workspace" ? "other-workspace" : workspaceId,
        change === "task" ? "T-43" : original.taskId,
      );
    }
    expect(label()).toBe(change === "task" ? "· task:T-43" : "· task:T-42");
  },
);

const footerContent = () => "Done";

it("keeps the completion time and copy action for a subsecond turn", () => {
  const completedAt = new Date(2026, 0, 1, 12, 10);
  act(() =>
    root.render(
      <AssistantTurnFooter durationMs={750} completedAt={completedAt} getContent={footerContent} />,
    ),
  );
  expect(view().getByTestId("turn-footer-timing-label").textContent).toBe(
    formatMessageTimestamp(completedAt),
  );
  expect(view().getByRole("button", { name: "Copy turn" })).toBeTruthy();
});

it("routes an old message through the current host and keeps explicit hosts", () => {
  act(() => root.render(<AgentSourceHeader group={sourceGroup()} fallbackServerId="server-1" />));

  const open = view().getAllByTestId("agent-source-tag");
  expect(open.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Open subagent",
    "Open subagent",
  ]);
  act(() => open[0]!.click());
  expect(navigateToAgent).toHaveBeenCalledExactlyOnceWith({
    serverId: "server-1",
    agentId: "child-1",
  });
  act(() => open[1]!.click());
  expect(navigateToAgent).toHaveBeenLastCalledWith({
    serverId: "server-2",
    agentId: "child-2",
  });
});

it("shows a short id instead of a title that is only the agent id", () => {
  const group = sourceGroup([
    source({ sender: { id: AGENT_UUID, title: AGENT_UUID } }),
    source({ sender: { id: "child-9", title: "child-9" }, status: "completed" }),
  ]);
  act(() => root.render(<AgentSourceHeader group={group} fallbackServerId="server-1" />));

  expect(
    view()
      .getAllByTestId("agent-source-title")
      .map((title) => title.textContent),
  ).toEqual(["3f2b8a1e", "child-9"]);
});

it("previews the conclusion only while a collapsible card is collapsed", () => {
  const group = sourceGroup([
    source({
      sender: { id: "child-1", title: "Reviewer" },
      text: "Report to parent (completed):\n\n## Result\n- **All** `tests` pass",
      status: "completed",
    }),
  ]);
  function render(expanded: boolean | undefined, onExpandedChange?: () => void) {
    act(() =>
      root.render(
        <AgentSourceHeader
          group={group}
          fallbackServerId="server-1"
          expanded={expanded}
          onExpandedChange={onExpandedChange}
        />,
      ),
    );
  }

  render(false, vi.fn());
  expect(view().getByTestId("agent-source-preview").textContent).toBe("Result All tests pass");
  render(true, vi.fn());
  expect(view().queryByTestId("agent-source-preview")).toBeNull();
  render(undefined);
  expect(view().queryByTestId("agent-source-preview")).toBeNull();
  expect(view().queryByTestId("agent-source-details")).toBeNull();
});

it("paints the unread stripe only on the newest group while the context names it", () => {
  const group = sourceGroup();
  function render(unreadGroupId: string | null) {
    act(() =>
      root.render(
        <UnreadAgentSourceContext.Provider value={unreadGroupId}>
          <AgentSourceHeader group={group} fallbackServerId="server-1" />
        </UnreadAgentSourceContext.Provider>,
      ),
    );
  }

  render(null);
  expect(view().queryByTestId("agent-source-unread")).toBeNull();
  render("another-group");
  expect(view().queryByTestId("agent-source-unread")).toBeNull();
  render("message-1");
  expect(view().getByTestId("agent-source-unread")).toBeTruthy();
});

it("offers quote reply only inside a composer that accepts quotes", () => {
  const report = {
    ...source({
      sender: { id: "child-1", title: "Reviewer" },
      text: "Report to parent (completed):\n\nReviewed the change.",
      status: "completed",
    }),
    sourceMessageId: "review-report",
  };
  const group = sourceGroup([report]);
  act(() => root.render(<AgentSourceHeader group={group} fallbackServerId="server-1" />));
  expect(view().queryByTestId("agent-source-quote")).toBeNull();

  act(() =>
    root.render(
      <KeyboardActionDispatcherProvider>
        <ComposerQuoteProvider target={quoteTarget}>
          <AgentSourceHeader group={group} fallbackServerId="server-1" />
        </ComposerQuoteProvider>
      </KeyboardActionDispatcherProvider>,
    ),
  );
  const quote = view().getByTestId("agent-source-quote");
  expect(quote.getAttribute("aria-label")).toBe("Quote reply");
  act(() => quote.click());
  expect(addQuoteAttachment).toHaveBeenCalledExactlyOnceWith(
    "Reviewed the change.",
    "Reviewer",
    expect.objectContaining({ sourceTitle: "Reviewer", sourceMessageId: "review-report" }),
  );
  expect(addQuoteAttachment.mock.calls[0]?.[2]).not.toHaveProperty("topicKey");
});

it.each([
  { callId: "paseo-agent-message:known-report", messageId: "known-report" },
  { callId: "unknown-bare-call-id", messageId: undefined },
])("keeps an untitled code-only report quotable ($callId)", ({ callId, messageId }) => {
  const body = "```txt\nreport contents\n```";
  const report: StreamItem = {
    kind: "tool_call",
    id: "rendered-report-row",
    timestamp: new Date(0),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId,
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: {
          event: "message",
          sender: { id: AGENT_UUID },
          reportStatus: "completed",
          text: `Report to parent (completed):\n\n${body}`,
        },
      },
    },
  };
  const group = createAgentSourceGrouping()([report], []).history.get(report.id)!;
  act(() =>
    root.render(
      <KeyboardActionDispatcherProvider>
        <ComposerQuoteProvider target={quoteTarget}>
          <AgentSourceHeader group={group} fallbackServerId="server-1" />
        </ComposerQuoteProvider>
      </KeyboardActionDispatcherProvider>,
    ),
  );

  act(() => view().getByTestId("agent-source-quote").click());
  expect(addQuoteAttachment).toHaveBeenCalledOnce();
  const [text, , metadata] = addQuoteAttachment.mock.calls[0]!;
  expect(text).toBe(body);
  expect([metadata?.sourceAgentId, metadata?.sourceTitle]).toContain(AGENT_UUID);
  expect(metadata?.sourceMessageId).toBe(messageId);
});

const inertQuoteTarget = { addQuoteAttachment: vi.fn() };

it("hides quote reply for a report with nothing but the template", () => {
  const group = sourceGroup([
    source({
      sender: { id: "child-1", title: "Reviewer" },
      text: "Agent child-1 (Reviewer) was closed.",
      status: "closed",
    }),
    source({
      sender: { id: AGENT_UUID },
      text: `Agent ${AGENT_UUID} finished.\n\nServer: srv-1`,
      status: "finished",
    }),
  ]);
  act(() =>
    root.render(
      <KeyboardActionDispatcherProvider>
        <ComposerQuoteProvider target={inertQuoteTarget}>
          <AgentSourceHeader
            group={group}
            fallbackServerId="server-1"
            expanded={false}
            onExpandedChange={vi.fn()}
          />
        </ComposerQuoteProvider>
      </KeyboardActionDispatcherProvider>,
    ),
  );

  expect(view().queryByTestId("agent-source-quote")).toBeNull();
  expect(view().queryByTestId("agent-source-preview")).toBeNull();
});

it("forwards source topic metadata when quoting a topic-linked subagent report", () => {
  const group = sourceGroup([
    source({
      sender: { id: "child-1", title: "Reviewer" },
      text: "第一行。\n\n第二行。\n第三行。",
      status: "completed",
      taskId: "T-42",
      rootMessageId: "m-42",
    }),
  ]);
  act(() =>
    root.render(
      <KeyboardActionDispatcherProvider>
        <ComposerQuoteProvider target={quoteTarget}>
          <AgentSourceHeader group={group} fallbackServerId="server-1" />
        </ComposerQuoteProvider>
      </KeyboardActionDispatcherProvider>,
    ),
  );
  act(() => view().getByTestId("agent-source-quote").click());
  expect(addQuoteAttachment).toHaveBeenCalledExactlyOnceWith(
    "第一行。\n\n第二行。\n第三行。",
    "Reviewer",
    {
      topicKey: "task:T-42",
      taskId: "T-42",
      rootMessageId: "m-42",
    },
  );
});

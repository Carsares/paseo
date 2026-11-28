import { act, useCallback, useRef, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssistantMessageExpansionContext } from "@/components/assistant-message-expansion/expansion-context";
import { createAssistantMessageExpansion } from "@/components/assistant-message-expansion/expansion";
import { AssistantMessage } from "@/components/message";
import { UserMessageExpansionContext } from "@/components/user-message/expansion-context";
import { createUserMessageExpansion } from "@/components/user-message/expansion";
import { ToastProvider } from "@/contexts/toast-context";
import { queryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import type { ToolCallItem } from "@/types/stream";
import { createFindViewport } from "./chat-find/viewport.web";
import { DisclosureRow } from "./disclosure";
import { createStreamPresentation } from "./presentation";
import { AgentSourceMessageRow, FindSourceOriginalContext } from "./source-message-row";
import type { StreamViewportHandle } from "./strategy";
import { isTimelineConclusionPreview } from "./turn-collapse/model";
import { TurnSummaryLine } from "./turn-collapse/summary-line";

const reportText =
  "Report to parent (completed):\n\n## Checked\n\nTests **passed**.\n\n```text\n  alpha\n\n    beta\n```";
const report: ToolCallItem = {
  id: "report",
  kind: "tool_call",
  turnId: "turn",
  timestamp: new Date(0),
  payload: {
    source: "agent",
    data: {
      provider: "codex",
      callId: "report",
      name: "agent_message",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
      agentMessage: {
        event: "message",
        sender: { id: "child" },
        reportStatus: "completed",
        text: reportText,
      },
    },
  },
};

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  CSS.highlights.delete("paseo-source-find-test");
  vi.unstubAllGlobals();
});

it("shows an independent report in the timeline, highlights its Markdown first, and opens the original on an original-only hit", async () => {
  const present = createStreamPresentation();
  const input = {
    tail: [
      report,
      {
        id: "main",
        kind: "assistant_message" as const,
        turnId: "independent-main",
        timestamp: new Date(0),
        text: "Main reply after the report",
      },
    ],
    head: [],
    display: "full" as const,
    isTurnActive: false,
    transform: undefined,
    expandedTurnHostIds: new Set<string>(),
  };
  const holdRow = vi.fn<StreamViewportHandle["holdRow"]>((_id, apply) => apply());
  const viewportRef = { current: { holdRow, scrollToBottom() {}, prepareForViewportChange() {} } };
  const expansion = createUserMessageExpansion();
  let projected = present(input);
  let setOriginalRow: (id: string | null) => void = () => {};
  function Harness() {
    const [originalRow, setOriginalRowState] = useState<string | null>(null);
    const disclosureViewportRef = useRef(viewportRef.current);
    setOriginalRow = setOriginalRowState;
    return (
      <UserMessageExpansionContext.Provider value={expansion}>
        <FindSourceOriginalContext.Provider value={originalRow}>
          {projected.tail.map((item) => (
            <div key={item.id} data-history-row-id={item.id} data-message-id={item.id}>
              {item.kind === "user_message" && (
                <DisclosureRow rowId={item.id} viewportRef={disclosureViewportRef}>
                  <AgentSourceMessageRow
                    item={item}
                    serverId="host"
                    agentId="main"
                    showHeader={false}
                  />
                </DisclosureRow>
              )}
              {item.kind === "assistant_message" && item.text}
              {item.kind === "turn_summary" && "Source summary"}
            </div>
          ))}
        </FindSourceOriginalContext.Provider>
      </UserMessageExpansionContext.Provider>
    );
  }
  const render = () =>
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <Harness />
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
  render();
  const view = within(container);
  expect(view.getByTestId("timeline-subagent-report-report")).toBeTruthy();
  expect(view.getByText("Main reply after the report")).toBeTruthy();
  expect(view.queryByTestId("report-highlights")).toBeNull();
  projected = present({
    ...input,
    tail: input.tail.map((item) =>
      item.kind === "tool_call" && item.payload.source === "agent" && item.payload.data.agentMessage
        ? {
            ...item,
            payload: {
              ...item.payload,
              data: {
                ...item.payload.data,
                agentMessage: {
                  ...item.payload.data.agentMessage,
                  reportSummary: [{ text: "Tests", evidence: "Tests **passed**." }],
                },
              },
            },
          }
        : item,
    ),
  });
  render();
  expect(view.getAllByTestId("timeline-subagent-report-report")).toHaveLength(1);
  const highlights = within(view.getByTestId("report-highlights"));
  expect(highlights.getByText("Tests")).toBeTruthy();
  expect(highlights.queryByText("Tests **passed**.")).toBeNull();
  act(() => fireEvent.click(highlights.getByRole("button", { name: "Show evidence" })));
  expect(highlights.getByText("Tests **passed**.")).toBeTruthy();
  act(() => fireEvent.click(highlights.getByRole("button", { name: "Hide evidence" })));
  expect(highlights.queryByText("Tests **passed**.")).toBeNull();
  expect(holdRow.mock.calls.map(([id, , edge]) => [id, edge])).toEqual([
    ["report", "top"],
    ["report", "top"],
  ]);
  holdRow.mockClear();
  const find = createFindViewport({
    getRoot: () => container,
    getBindings: () => ({
      viewportRef,
      visibleMessageIds: new Set(projected.tail.map((item) => item.id)),
      revealLoadedMessage(messageId) {
        const host = projected.turns.hostIdByFoldedMessageId.get(messageId);
        if (!host) return false;
        projected = present({ ...input, expandedTurnHostIds: new Set([host]) });
        render();
        return true;
      },
    }),
    highlightName: "paseo-source-find-test",
    setSourceOriginalRowId(id) {
      act(() => setOriginalRow(id));
    },
  });
  const reveal = (query: string) => find.reveal("report", query, 0, new AbortController().signal);
  const highlighted = () =>
    Array.from(CSS.highlights.get("paseo-source-find-test") ?? [])
      .filter((range) => range instanceof Range)
      .map((range) => range.toString());

  expect(await reveal("Tests passed")).toEqual({ occurrence: 0, count: 1 });
  expect(highlighted()).toEqual(["Tests passed"]);
  expect(view.getByRole("heading", { name: "Checked" })).toBeTruthy();
  expect(container.textContent).toContain("alpha");
  expect(container.textContent).toContain("beta");
  expect(view.queryByTestId("agent-source-original")).toBeNull();
  expect(
    Array.from(container.querySelectorAll("[data-history-row-id]"), (row) =>
      row.getAttribute("data-history-row-id"),
    ),
  ).toEqual(["report", "main"]);

  expect(await reveal("Report to parent")).toEqual({ occurrence: 0, count: 1 });
  expect(highlighted()).toEqual(["Report to parent"]);
  expect(view.getByTestId("agent-source-original").textContent).toBe(reportText);
  find.clear();
  expect(view.queryByTestId("agent-source-original")).toBeNull();
  act(() => view.getByTestId("agent-source-original-toggle").click());
  expect(view.getByTestId("agent-source-original").textContent).toBe(reportText);
  expect(holdRow.mock.calls.map(([id, , edge]) => [id, edge])).toEqual([["report", "top"]]);
  expect(await reveal("Tests passed")).toEqual({ occurrence: 0, count: 1 });
});

it("places the final Markdown after two progress lines and opens a report found by search", async () => {
  if (report.payload.source !== "agent" || !report.payload.data.agentMessage) {
    throw new Error("Expected a structured report");
  }
  const secondReport: ToolCallItem = {
    ...report,
    id: "report-2",
    payload: {
      source: "agent",
      data: {
        ...report.payload.data,
        callId: "report-2",
        agentMessage: {
          ...report.payload.data.agentMessage,
          sender: { id: "reviewer" },
          text: "Report to parent (completed):\n\nSecond delivery.",
        },
      },
    },
  };
  const reply = (id: string, text: string) => ({
    id,
    text,
    kind: "assistant_message" as const,
    turnId: "turn",
    timestamp: new Date(0),
  });
  const input = {
    tail: [
      report,
      reply("waiting", "Waiting for the remaining reports."),
      secondReport,
      reply("final", "## Final answer\n\nI verified both results."),
    ],
    head: [],
    display: "full" as const,
    isTurnActive: false,
    transform: undefined,
  };
  const present = createStreamPresentation();
  const userExpansion = createUserMessageExpansion();
  const assistantExpansion = createAssistantMessageExpansion();
  const viewportRef = { current: null };
  let projected = present({ ...input, expandedTurnHostIds: new Set() });
  function setExpanded(hostId: string, expanded: boolean) {
    projected = present({ ...input, expandedTurnHostIds: new Set(expanded ? [hostId] : []) });
    render();
  }
  function ProgressHarness() {
    const onExpandedChange = useCallback(setExpanded, [setExpanded]);
    return (
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <UserMessageExpansionContext.Provider value={userExpansion}>
            <AssistantMessageExpansionContext.Provider value={assistantExpansion}>
              {projected.tail.map((item) => (
                <div key={item.id} data-history-row-id={item.id} data-message-id={item.id}>
                  {item.kind === "turn_summary" && (
                    <TurnSummaryLine
                      item={item}
                      serverId="host"
                      onExpandedChange={onExpandedChange}
                    />
                  )}
                  {item.kind === "user_message" && (
                    <AgentSourceMessageRow
                      item={item}
                      serverId="host"
                      agentId="main"
                      showHeader={false}
                    />
                  )}
                  {item.kind === "assistant_message" && (
                    <AssistantMessage
                      itemId={item.id}
                      occurrenceKey={item.id}
                      message={item.text}
                      timestamp={0}
                      phase="complete"
                      conclusionPreview={isTimelineConclusionPreview(item)}
                    />
                  )}
                </div>
              ))}
            </AssistantMessageExpansionContext.Provider>
          </UserMessageExpansionContext.Provider>
        </ToastProvider>
      </QueryClientProvider>
    );
  }
  const render = () => act(() => root.render(<ProgressHarness />));
  render();
  const view = within(container);
  const order = () =>
    Array.from(container.querySelectorAll("[data-history-row-id]"), (row) =>
      row.getAttribute("data-history-row-id"),
    );
  await expect.poll(() => view.queryByRole("heading", { name: "Final answer" })).not.toBeNull();
  expect(view.getAllByRole("button", { name: "View original report" })).toHaveLength(2);
  expect(view.queryAllByTestId("agent-source-preview")).toHaveLength(0);
  expect(order()).toEqual(["turn-summary:report", "turn-summary:report-2", "final"]);
  const find = createFindViewport({
    getRoot: () => container,
    getBindings: () => ({
      viewportRef,
      visibleMessageIds: new Set(projected.tail.map((item) => item.id)),
      revealLoadedMessage(messageId) {
        const host = projected.turns.hostIdByFoldedMessageId.get(messageId);
        if (!host) return false;
        setExpanded(host, true);
        return true;
      },
    }),
    highlightName: "paseo-source-find-test",
  });
  expect(await find.reveal("report", "Tests", 0, new AbortController().signal)).toEqual({
    occurrence: 0,
    count: 1,
  });
  expect(view.getByTestId("agent-source-original").textContent).toBe(reportText);
  expect(
    Array.from(CSS.highlights.get("paseo-source-find-test") ?? [], (range) => range.toString()),
  ).toEqual(["Tests"]);
  expect(order()).toEqual([
    "turn-summary:report",
    "report",
    "waiting",
    "turn-summary:report-2",
    "final",
  ]);
  expect(view.getByRole("heading", { name: "Final answer" })).toBeTruthy();
});

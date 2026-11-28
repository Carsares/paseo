import { DaemonClient, type DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import type { AgentStreamMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useMainTimelineFoldStore } from "@/stores/main-timeline-fold-store";
import { useSessionStore } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import { createTopicMessageJumpStore, TopicMessageJumpProvider } from "../topic-message-jump-store";
import { AgentStreamView, type AgentStreamViewProps } from "../view";

const serverId = "srv_history_fold_browser";
const agentId = "main-history-fold-agent";
const foldSession = JSON.stringify([serverId, agentId]);
const epoch = "history-fold-integration";
const timestamp = "2026-11-28T00:00:00.000Z";
const endpoint = "127.0.0.1:1";
const connectionId = `direct:${endpoint}`;
const searchText = "unique words in the original prompt";
const quotedId = "quoted-provider-message";
const failureText = "Export failed, review the original error";
const approvalTitle = "Approve export writes";
const clientTimestamp = new Date(timestamp);
const context: AgentStreamViewProps["context"] = {
  serverId,
  id: agentId,
  cwd: "/tmp",
  status: "idle",
};
const turnPresentation = { isActive: false, isCancelling: false, startedAt: null, turnId: null };
const paneFocus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
const noPermissions = new Map<string, PendingPermission>();
const prompts: StreamItem[] = Array.from({ length: 12 }, (_, index) => ({
  id: `main-prompt-${index + 1}`,
  kind: "user_message",
  messageId: index === 1 ? quotedId : undefined,
  text: index === 0 ? searchText : `Main prompt ${index + 1}`,
  timestamp: clientTimestamp,
  timelineCursor: { epoch, seq: index + 1 },
}));
const failedRow: StreamItem = {
  id: "main-failure",
  kind: "notification",
  level: "error",
  sourceType: "error",
  message: failureText,
  timestamp: clientTimestamp,
  timelineCursor: { epoch, seq: 13 },
};

function createTimelineTransport() {
  let receive: Parameters<DaemonTransport["onMessage"]>[0] = () => {};
  const requests: string[] = [];
  function deliver(message: SessionOutboundMessage) {
    void receive(JSON.stringify({ type: "session", message }), false);
  }
  const transport: DaemonTransport = {
    onMessage(handler) {
      receive = handler;
      return () => {
        receive = () => {};
      };
    },
    onOpen(handler) {
      queueMicrotask(handler);
      return () => {};
    },
    onClose: () => () => {},
    onError: () => () => {},
    close() {},
    send(data) {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data);
      if (frame.type === "hello") {
        queueMicrotask(() =>
          deliver({
            type: "status",
            payload: { status: "server_info", serverId, hostname: null, version: null },
          }),
        );
      }
      if (frame.type === "ping") void receive(JSON.stringify({ type: "pong" }), false);
      if (frame.message?.type !== "agent.timeline.search.request") return;
      const { query, requestId } = frame.message;
      requests.push(query);
      queueMicrotask(() =>
        deliver({
          type: "agent.timeline.search.response",
          payload: {
            requestId,
            agentId,
            epoch,
            locations: query === searchText ? [{ seq: 1, role: "user", count: 1 }] : [],
            nextCursor: null,
            error: null,
          },
        }),
      );
    },
  };
  return { transport, deliver, requests };
}

const runtime = getHostRuntimeStore();
const sessions = useSessionStore.getState();
let root: Root;
let host: HTMLDivElement;
let client: DaemonClient;
let timeline: ReturnType<typeof createTimelineTransport>;
let jumpStore: ReturnType<typeof createTopicMessageJumpStore>;
let settings: QueryClient;

beforeEach(async () => {
  await page.viewport(850, 1000);
  await i18n.changeLanguage("en");
  timeline = createTimelineTransport();
  client = new DaemonClient({
    url: `ws://${endpoint}/ws`,
    clientId: serverId,
    transportFactory: () => timeline.transport,
  });
  await client.connect();
  runtime.syncHosts(
    [
      {
        serverId,
        label: "Fold integration host",
        appearance: defaultHostAppearance(),
        lifecycle: {},
        connections: [{ id: connectionId, type: "directTcp", endpoint, useTls: false }],
        preferredConnectionId: connectionId,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    {
      initialConnectionByServerId: new Map([[serverId, { connectionId, existingClient: client }]]),
    },
  );
  await expect.poll(() => runtime.getClient(serverId)).toBe(client);
  sessions.setAgentTimelineCursor(
    serverId,
    new Map([[agentId, { epoch, startSeq: 1, endSeq: 12 }]]),
  );
  jumpStore = createTopicMessageJumpStore();
  settings = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  settings.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
  // The expanded history overflows, while the folded history fits in the viewport.
  host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "display:flex;flex-direction:column;width:800px;height:920px";
  root = createRoot(host);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  host.remove();
  useMainTimelineFoldStore.getState().setRange(foldSession, null);
  settings.clear();
  runtime.syncHosts([]);
  await client.close();
  sessions.clearSession(serverId);
});

function renderTimeline(rows = prompts, pendingPermissions = noPermissions) {
  const tree = (
    <QueryClientProvider client={settings}>
      <ToastProvider>
        <KeyboardActionDispatcherProvider>
          <PortalProvider>
            <PaneFocusProvider value={paneFocus}>
              <TopicMessageJumpProvider store={jumpStore}>
                <AgentStreamView
                  canOpenTimelineTopic
                  context={context}
                  agentId={agentId}
                  serverId={serverId}
                  streamItems={rows}
                  pendingPermissions={pendingPermissions}
                  turnPresentation={turnPresentation}
                />
              </TopicMessageJumpProvider>
            </PaneFocusProvider>
          </PortalProvider>
        </KeyboardActionDispatcherProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
  flushSync(() => root.render(tree));
}

const fold = page.getByTestId("main-history-fold");
const scrollToBottom = page.getByTestId("scroll-to-bottom-button");

function scrollElement(): HTMLElement {
  const element = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
  if (!element) throw new Error("Timeline scroll surface is missing");
  return element;
}

function rowInsideScroll(id: string): boolean {
  const row = host.querySelector<HTMLElement>(`[data-history-row-id="${id}"]`);
  if (!row) return false;
  const rowRect = row.getBoundingClientRect();
  const scrollRect = scrollElement().getBoundingClientRect();
  return rowRect.bottom > scrollRect.top && rowRect.top < scrollRect.bottom;
}

function isAtScrollBottom(): boolean {
  const { scrollHeight, clientHeight, scrollTop } = scrollElement();
  return scrollHeight - clientHeight - scrollTop <= 1;
}

function isSearchTextHighlighted(): boolean {
  for (const highlight of CSS.highlights.values()) {
    for (const range of highlight) {
      if (range instanceof Range && range.toString() === searchText) return true;
    }
  }
  return false;
}

async function scrollToEarlierRows() {
  const surface = scrollElement();
  surface.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -500 }));
  surface.scrollTop = 0;
  await expect.element(scrollToBottom).toBeInTheDocument();
}

function receiveReply() {
  const turnId = "incoming-live-turn";
  function deliver(event: AgentStreamMessage["payload"]["event"], seq?: number) {
    timeline.deliver({ type: "agent_stream", payload: { agentId, event, timestamp, epoch, seq } });
  }
  deliver({ type: "turn_started", provider: "codex", turnId });
  deliver(
    {
      type: "timeline",
      provider: "codex",
      turnId,
      item: { type: "assistant_message", text: "A new reply from the host" },
    },
    14,
  );
}

it("finds and scrolls to an original prompt hidden by the Main Control fold", async () => {
  renderTimeline();
  await fold.click();
  await expect.element(fold).toHaveTextContent("earlier items collapsed");
  await expect.element(page.getByText(searchText)).not.toBeInTheDocument();

  await userEvent.keyboard(
    navigator.platform.includes("Mac") ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
  );
  await page.getByRole("textbox", { name: "Find in pane" }).fill(searchText);
  await expect.poll(() => timeline.requests).toEqual([searchText]);
  await expect.poll(() => rowInsideScroll("main-prompt-1")).toBe(true);
  await expect.poll(isSearchTextHighlighted).toBe(true);
});

it("lands on a folded reference and preserves unread replies across expand, fold, approval and failure", async () => {
  renderTimeline();
  await scrollToEarlierRows();
  await expect.poll(isAtScrollBottom).toBe(false);
  receiveReply();
  await expect.element(scrollToBottom).toHaveAccessibleName("1 new reply");

  await fold.click();
  await expect.element(fold).toHaveTextContent("earlier items collapsed");
  await expect.element(page.getByText("Main prompt 2", { exact: true })).not.toBeInTheDocument();
  await expect.poll(isAtScrollBottom).toBe(true);
  await expect.element(scrollToBottom).toHaveAccessibleName("1 new reply");

  jumpStore.requestJump({
    serverId,
    agentId,
    destination: "timeline",
    itemId: null,
    messageId: quotedId,
    epoch: null,
    seq: null,
  });
  await expect.poll(() => rowInsideScroll("main-prompt-2")).toBe(true);
  await expect.poll(() => jumpStore.getIntent()).toBeNull();
  await expect.element(scrollToBottom).toHaveAccessibleName("1 new reply");

  await fold.click();
  renderTimeline([...prompts, failedRow]);
  await expect.element(page.getByText(failureText, { exact: true })).toBeInTheDocument();
  await expect.element(fold).toHaveTextContent("earlier items collapsed");
  await expect.element(scrollToBottom).toHaveAccessibleName("1 new reply");

  renderTimeline(
    [...prompts, failedRow],
    new Map([
      [
        "approval",
        {
          key: "approval",
          agentId,
          request: {
            id: "approval",
            provider: "codex",
            kind: "tool",
            name: "Write",
            title: approvalTitle,
          },
        },
      ],
    ]),
  );
  await expect.element(page.getByText(approvalTitle, { exact: true })).toBeInTheDocument();
  await expect.element(page.getByText(failureText, { exact: true })).toBeInTheDocument();
  await expect.element(page.getByText("Main prompt 2", { exact: true })).toBeInTheDocument();
  await expect.element(fold).not.toBeInTheDocument();
  await expect.element(scrollToBottom).toHaveAccessibleName("1 new reply");

  await scrollToBottom.click();
  await expect.element(scrollToBottom).not.toBeInTheDocument();
});

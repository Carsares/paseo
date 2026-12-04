import { DaemonClient, type DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentStreamMessage,
  SessionOutboundMessage,
  TopicAnchorSummary,
  TopicThreadEntry,
} from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { RetainedPanel } from "@/components/retained-panel";
import type { ToastApi } from "@/components/toast-host";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ToastProvider } from "@/contexts/toast-context";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import {
  createNotificationOpenRouter,
  parseNotificationTopicCoordinates,
  resolveNotificationOpenAgentTarget,
  type NotificationOpenSource,
  type NotificationTap,
} from "@/notification-open";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import type { ViewedTimelineOwner } from "@/timeline/viewed-timeline-sync";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import {
  SubagentReportsMenuItem,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "./subagent-reports";
import { createTopicMessageJumpStore, TopicMessageJumpProvider } from "./topic-message-jump-store";
import { useAgentStreamTail } from "./use-agent-stream-tail";
import { AgentStreamView, type AgentStreamViewProps } from "./view";

const serverId = "srv_main_timeline_locate";
const workspaceId = "ws_main_timeline_locate";
const agentId = "main_locate_agent";
const epoch = "locate-epoch-1";
const timestamp = "2026-12-01T00:00:00.000Z";
const clientTimestamp = new Date(timestamp);
const endpoint = "127.0.0.1:2";
const connectionId = `direct:${endpoint}`;

const context: AgentStreamViewProps["context"] = {
  serverId,
  id: agentId,
  workspaceId,
  cwd: "/tmp/locate",
  status: "idle",
};
const turnPresentation = { isActive: false, isCancelling: false, startedAt: null, turnId: null };
const paneFocus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
const noPermissions = new Map<string, PendingPermission>();

interface LocateRequestRecord {
  requestId: string;
  agentId: string;
  reportId?: string;
  messageId?: string;
  reportCorrelationId?: string;
  rootMessageId?: string;
}

interface FetchTimelineRequestRecord {
  requestId: string;
  agentId: string;
  direction?: "tail" | "before" | "after";
  cursor?: { epoch: string; seq: number };
  limit?: number;
  wholeTurns?: boolean;
  mergeWindow?: boolean;
}

interface SearchRequestRecord {
  requestId: string;
  query: string;
}

interface TransportHandlers {
  supportsLocate?: boolean;
  onLocate?: (req: LocateRequestRecord, deliver: (msg: SessionOutboundMessage) => void) => void;
  onFetchTimeline?: (
    req: FetchTimelineRequestRecord,
    deliver: (msg: SessionOutboundMessage) => void,
  ) => void;
  onSearch?: (req: SearchRequestRecord, deliver: (msg: SessionOutboundMessage) => void) => void;
}

function createLocateTransport(handlers: TransportHandlers = {}) {
  let receive: Parameters<DaemonTransport["onMessage"]>[0] = () => {};
  const locateRequests: LocateRequestRecord[] = [];
  const fetchRequests: FetchTimelineRequestRecord[] = [];
  const searchRequests: string[] = [];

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
            payload: {
              status: "server_info",
              serverId,
              hostname: null,
              version: null,
              features: {
                wholeTurnTimeline: true,
                workspaceTopicThreads: true,
                ...(handlers.supportsLocate !== false ? { agentTimelineLocate: true } : {}),
              },
            },
          }),
        );
        return;
      }
      if (frame.type === "ping") {
        void receive(JSON.stringify({ type: "pong" }), false);
        return;
      }
      const message = frame.message;
      if (!message) return;
      if (message.type === "agent.timeline.locate.request") {
        const record: LocateRequestRecord = {
          requestId: message.requestId,
          agentId: message.agentId,
          reportId: message.reportId,
          messageId: message.messageId,
          reportCorrelationId: message.reportCorrelationId,
          rootMessageId: message.rootMessageId,
        };
        locateRequests.push(record);
        handlers.onLocate?.(record, deliver);
        return;
      }
      if (message.type === "fetch_agent_timeline_request") {
        fetchRequests.push(message as FetchTimelineRequestRecord);
        handlers.onFetchTimeline?.(message as FetchTimelineRequestRecord, deliver);
        return;
      }
      if (message.type === "agent.timeline.search.request") {
        const record: SearchRequestRecord = {
          requestId: message.requestId,
          query: message.query,
        };
        searchRequests.push(record.query);
        handlers.onSearch?.(record, deliver);
      }
    },
  };
  return { transport, deliver, locateRequests, fetchRequests, searchRequests };
}

function buildTimelineResponse(input: {
  requestId: string;
  epoch: string;
  entries: Array<{
    seq: number;
    turnId?: string;
    item:
      | { type: "user_message"; text: string }
      | { type: "assistant_message"; text: string }
      | {
          type: "tool_call";
          name: string;
          status: "completed";
          callId: string;
          error: null;
          detail: { type: "unknown"; input: null; output: null };
          agentMessage: {
            event: "message";
            sender: { id: string; serverId: string };
            text: string;
            reportKind: "finding";
            reportStatus: "completed";
            reportCorrelationId?: string;
            rootMessageId?: string;
          };
        };
  }>;
  staleCursor?: boolean;
  reset?: boolean;
  direction?: "tail" | "before" | "after";
  mergeWindow?: boolean;
  hasOlder?: boolean;
  hasNewer?: boolean;
}): SessionOutboundMessage {
  const first = input.entries[0]?.seq ?? 1;
  const last = input.entries[input.entries.length - 1]?.seq ?? first;
  const direction = input.direction ?? "before";
  return {
    type: "fetch_agent_timeline_response",
    payload: {
      requestId: input.requestId,
      agentId,
      agent: null,
      direction,
      projection: "projected",
      epoch: input.epoch,
      reset: input.reset ?? false,
      staleCursor: input.staleCursor ?? false,
      gap: false,
      window: { minSeq: 1, maxSeq: Math.max(63, last), nextSeq: Math.max(64, last + 1) },
      startCursor: { epoch: input.epoch, seq: first },
      endCursor: { epoch: input.epoch, seq: last },
      hasOlder: input.hasOlder ?? direction === "tail",
      hasNewer: input.hasNewer ?? direction !== "tail",
      mergeWindow: input.mergeWindow ?? direction === "before",
      entries: input.entries.map((entry) => ({
        seqStart: entry.seq,
        seqEnd: entry.seq,
        sourceSeqRanges: [{ startSeq: entry.seq, endSeq: entry.seq }],
        collapsed: [],
        timestamp,
        provider: "codex" as const,
        ...(entry.turnId ? { turnId: entry.turnId } : {}),
        item: entry.item as never,
      })),
      error: null,
    },
  };
}

function makeRecentTail(): StreamItem[] {
  const items: StreamItem[] = [];
  for (let i = 0; i < 12; i += 1) {
    const userSeq = 40 + i * 2;
    const replySeq = userSeq + 1;
    items.push(
      {
        kind: "user_message",
        id: `recent-prompt-${userSeq}`,
        messageId: `recent-prompt-${userSeq}`,
        text: `Recent Main Control prompt ${i + 1}\nLine 2\nLine 3`,
        timestamp: clientTimestamp,
        turnId: `turn-recent-${i + 1}`,
        timelineCursor: { epoch, seq: userSeq },
      },
      {
        kind: "assistant_message",
        id: `recent-reply-${replySeq}`,
        messageId: `recent-reply-${replySeq}`,
        text: `Recent Main Control reply ${i + 1}\nSummary paragraph for viewport height\nAdditional details`,
        timestamp: clientTimestamp,
        turnId: `turn-recent-${i + 1}`,
        timelineCursor: { epoch, seq: replySeq },
      },
    );
  }
  return items;
}

function makeReportThreadEntry(input: {
  entryId: string;
  correlationId: string;
  rootMessageId: string;
  text: string;
}): TopicThreadEntry {
  return {
    workspaceId,
    mainAgentId: agentId,
    topicKey: `msg:${input.rootMessageId}`,
    rootMessageId: input.rootMessageId,
    entryId: input.entryId,
    seq: 1,
    role: "agent_reply",
    origin: "subagent_report",
    authorAgentId: "sub-worker-1",
    routedAgentId: "sub-worker-1",
    sourceServerId: serverId,
    sourceMessageId: `src-${input.entryId}`,
    reportKind: "finding",
    reportStatus: "completed",
    reportCorrelationId: input.correlationId,
    text: input.text,
    status: "completed",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const viewportBoxStyle = { width: 1280, height: 900, flex: 1 } as const;

function TestProviders({
  client: activeQueryClient,
  children,
}: {
  client: QueryClient;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={activeQueryClient}>
      <ToastProvider>
        <KeyboardActionDispatcherProvider>
          <PortalProvider>
            <PaneFocusProvider value={paneFocus}>{children}</PaneFocusProvider>
          </PortalProvider>
        </KeyboardActionDispatcherProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}

function LiveStreamHarness({
  toast,
  workspaceHasTopic = true,
  jumpStore,
  pendingPermissions = noPermissions,
  timelineSubagentAnchors,
}: {
  toast: ToastApi;
  workspaceHasTopic?: boolean;
  jumpStore: ReturnType<typeof createTopicMessageJumpStore>;
  pendingPermissions?: Map<string, PendingPermission>;
  timelineSubagentAnchors?: TopicAnchorSummary[];
}) {
  const streamItems = useAgentStreamTail(serverId, agentId) ?? [];
  const subagentReportsConfig = useMemo(
    () => ({
      workspaceId,
      workspaceHasTopic,
      isPaneFocused: true,
    }),
    [workspaceHasTopic],
  );
  return (
    <TopicMessageJumpProvider store={jumpStore}>
      <AgentStreamView
        isMainControl
        hideSubagentReportsInStream
        expandConclusionsByDefault
        context={context}
        agentId={agentId}
        serverId={serverId}
        streamItems={streamItems}
        pendingPermissions={pendingPermissions}
        turnPresentation={turnPresentation}
        toast={toast}
        subagentReportsConfig={subagentReportsConfig}
        timelineSubagentAnchors={timelineSubagentAnchors}
      />
    </TopicMessageJumpProvider>
  );
}

const runtime = getHostRuntimeStore();
let root: Root;
let host: HTMLDivElement;
let client: DaemonClient | null = null;
let viewedTimelineSync: ViewedTimelineOwner | null = null;
let queryClient: QueryClient;

function createMockToast(): ToastApi {
  return {
    show: vi.fn(() => () => {}),
    copied: vi.fn(),
    error: vi.fn(),
  };
}

async function setupHarness(input: {
  handlers?: TransportHandlers;
  initialTail?: StreamItem[];
  cursor?: { epoch: string; startSeq: number; endSeq: number };
  threadEntries?: TopicThreadEntry[];
  anchors?: TopicAnchorSummary[];
  workspaceHasTopic?: boolean;
  pendingPermissions?: Map<string, PendingPermission>;
}) {
  const toast = createMockToast();
  const transportBundle = createLocateTransport(input.handlers);
  client = new DaemonClient({
    url: `ws://${endpoint}/ws`,
    clientId: serverId,
    transportFactory: () => transportBundle.transport,
  });
  await client.connect();
  runtime.syncHosts(
    [
      {
        serverId,
        label: "Locate host",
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

  const sessions = useSessionStore.getState();
  sessions.initializeSession(serverId, client);
  viewedTimelineSync = runtime.createViewedTimelineOwner(serverId, {
    canCheckFreshness: () => false,
    observe: () => ({
      ready: Promise.resolve(),
      subscribe: () => () => {},
      release: async () => {},
    }),
    readCursor: () => undefined,
    fetchPage: async (targetAgentId, req, canApply) =>
      runtime.fetchAgentTimeline(serverId, targetAgentId, req, { canApply }),
    fetchLatestTail: async () => ({ hasNewer: false, endCursor: null }),
    reportError: () => undefined,
  });
  sessions.setViewedTimelineSync(serverId, viewedTimelineSync);
  sessions.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: {
      wholeTurnTimeline: true,
      workspaceTopicThreads: true,
      subagentReportKinds: true,
      ...(input.handlers?.supportsLocate !== false ? { agentTimelineLocate: true } : {}),
    },
  });
  const tail = input.initialTail ?? makeRecentTail();
  const cursor = input.cursor ?? { epoch, startSeq: 40, endSeq: 63 };
  sessions.applyAgentTimelineResponseState(serverId, agentId, {
    items: tail,
    head: [],
    range: {
      epoch: cursor.epoch,
      startSeq: cursor.startSeq,
      endSeq: cursor.endSeq,
    },
    older: cursor.startSeq > 1 ? "available" : "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });

  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
  vi.spyOn(client, "listWorkspaceTopicEntries").mockResolvedValue({
    requestId: "entries-req",
    workspaceId,
    entries: input.threadEntries ?? [],
    anchors: input.anchors ?? [],
    error: null,
  });
  if (input.threadEntries) {
    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId),
      input.threadEntries,
    );
  }

  const jumpStore = createTopicMessageJumpStore();
  const renderTree = (
    pendingPermissions: Map<string, PendingPermission> = input.pendingPermissions ?? noPermissions,
  ) => {
    flushSync(() => {
      root.render(
        <TestProviders client={queryClient}>
          <RetainedPanel active>
            <View style={viewportBoxStyle}>
              <LiveStreamHarness
                toast={toast}
                workspaceHasTopic={input.workspaceHasTopic ?? true}
                jumpStore={jumpStore}
                pendingPermissions={pendingPermissions}
                timelineSubagentAnchors={input.anchors}
              />
            </View>
          </RetainedPanel>
        </TestProviders>,
      );
    });
  };
  renderTree();

  return { toast, jumpStore, renderTree, ...transportBundle };
}

const TWO_AGENT_ROW_STYLE = { width: 1200, height: 900, flexDirection: "row" as const };
const HALF_PANE_STYLE = { width: 600, height: 900 };
const TEST_HEADER_BAR_STYLE = { height: 40, flexDirection: "row" as const };
const REPORT_MENU_SCOPE = { serverId, workspaceId, mainAgentId: agentId };

const reportScopeKey = buildSubagentReportScopeKey(REPORT_MENU_SCOPE);

const narrowViewportBoxStyle = { width: 760, height: 900, flex: 1 } as const;

async function openReportsDrawer() {
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.totalCount ?? 0)
    .toBeGreaterThan(0);
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked)
    .toBe(true);
  await expect.element(page.getByTestId("subagent-reports-rail")).toBeVisible();
  expect(host.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
}

let hasFocusSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(async () => {
  await page.viewport(1280, 900);
  await i18n.changeLanguage("en");
  hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  useSubagentReportsStore.setState({
    scopes: {},
    summaryByScope: {},
    pendingHighlightByScope: {},
    pendingReportRepliesByScope: {},
    inFlightReportReplies: {},
  });
  useTopicStreamViewStore.setState({
    pendingScrollTopicByAgentKey: {},
    returnTopicAnchorByAgentKey: {},
    activeReplyTopicByAgentKey: {},
  });
  host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "display:flex;flex-direction:column;width:1280px;height:900px";
  root = createRoot(host);
});

afterEach(async () => {
  hasFocusSpy?.mockRestore();
  hasFocusSpy = null;
  flushSync(() => root.unmount());
  host.remove();
  queryClient?.clear();
  viewedTimelineSync?.dispose();
  viewedTimelineSync = null;
  runtime.syncHosts([]);
  if (client) {
    await client.close();
    client = null;
  }
  useSessionStore.getState().clearSession(serverId);
});

it("locates an unloaded historical report via agent.timeline.locate + mergeWindow without messageId, highlights Main Control reply, and never revives the hidden raw report", async () => {
  const { locateRequests, fetchRequests, toast } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-hist-1",
        correlationId: "corr-hist-1",
        rootMessageId: "root-hist-1",
        text: "Historical subagent finding summary",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              // Intentionally omit messageId to prove seqEnd-only matching works!
              anchor: { kind: "assistant_reply", seq: 12 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              entries: [
                {
                  seq: 10,
                  turnId: "turn-hist-1",
                  item: { type: "user_message", text: "Historical user question" },
                },
                {
                  seq: 11,
                  turnId: "turn-hist-1",
                  item: {
                    type: "tool_call",
                    name: "agent_message",
                    status: "completed",
                    callId: "paseo-agent-message:src-entry-hist-1",
                    error: null,
                    detail: { type: "unknown", input: null, output: null },
                    agentMessage: {
                      event: "message",
                      sender: { id: "sub-worker-1", serverId },
                      text: "RAW HIDDEN SUBAGENT BODY MUST STAY HIDDEN",
                      reportKind: "finding",
                      reportStatus: "completed",
                      reportCorrelationId: "corr-hist-1",
                      rootMessageId: "root-hist-1",
                    },
                  },
                },
                {
                  seq: 12,
                  turnId: "turn-hist-1",
                  // No messageId!
                  item: {
                    type: "assistant_message",
                    text: "Historical Main Control conclusion landed cleanly",
                  },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  // No mode switcher, TopicStreamList, history-fold pill, or permanent docked left rail exists.
  await expect.element(page.getByTestId("topic-stream-mode-trigger")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("topic-stream-list")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("main-history-fold")).not.toBeInTheDocument();
  await openReportsDrawer();

  const reportRow = page.getByTestId("subagent-report-jump-report:corr-hist-1");
  await expect.element(reportRow).toBeVisible();
  await userEvent.click(reportRow);

  await expect.poll(() => locateRequests.length).toBe(1);
  expect(locateRequests[0]).toMatchObject({
    agentId,
    reportCorrelationId: "corr-hist-1",
    rootMessageId: "root-hist-1",
  });

  await expect.poll(() => fetchRequests.length).toBe(1);
  expect(fetchRequests[0]).toMatchObject({
    direction: "before",
    cursor: { epoch, seq: 13 },
    limit: 40,
    wholeTurns: true,
    mergeWindow: true,
  });

  // Historical Main Control conclusion is mounted and highlighted.
  await expect
    .element(page.getByText("Historical Main Control conclusion landed cleanly"))
    .toBeVisible();
  await expect
    .poll(() => {
      const highlighted = host.querySelector('[data-subagent-report-highlighted="true"]');
      return highlighted?.textContent ?? "";
    })
    .toContain("Historical Main Control conclusion landed cleanly");

  // Hidden raw subagent report row is NEVER revived in the stream.
  const scroller = host.querySelector('[data-testid="agent-chat-scroll"]');
  expect(scroller?.textContent).not.toContain("RAW HIDDEN SUBAGENT BODY MUST STAY HIDDEN");
  expect(scroller?.querySelector('[data-testid^="timeline-subagent-report-"]')).toBeNull();
  expect(toast.error).not.toHaveBeenCalled();
});

it("discards a staleCursor window and re-locates once before landing and highlighting", async () => {
  let locateCount = 0;
  let fetchCount = 0;

  await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-retry",
        correlationId: "corr-retry",
        rootMessageId: "root-retry",
        text: "Retry after staleCursor finding",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        locateCount += 1;
        const seq = locateCount === 1 ? 14 : 16;
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        fetchCount += 1;
        const isFirst = fetchCount === 1;
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              staleCursor: isFirst,
              entries: isFirst
                ? [
                    {
                      seq: 14,
                      item: { type: "assistant_message", text: "STALE WINDOW MUST BE DISCARDED" },
                    },
                  ]
                : [
                    {
                      seq: 16,
                      item: { type: "assistant_message", text: "Relocated fresh Main conclusion" },
                    },
                  ],
            }),
          ),
        );
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-retry"));

  await expect.poll(() => locateCount).toBe(2);
  await expect.poll(() => fetchCount).toBe(2);
  await expect.element(page.getByText("Relocated fresh Main conclusion")).toBeVisible();
  expect(host.textContent).not.toContain("STALE WINDOW MUST BE DISCARDED");
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Relocated fresh Main conclusion");
});

it("notifies to update an older host lacking agentTimelineLocate and keeps the directory interactive", async () => {
  const { locateRequests, fetchRequests, toast } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-old-host",
        correlationId: "corr-old-host",
        rootMessageId: "root-old-host",
        text: "Unloaded report on old host",
      }),
    ],
    handlers: {
      supportsLocate: false,
    },
  });

  await openReportsDrawer();
  const row = page.getByTestId("subagent-report-jump-report:corr-old-host");
  await expect.element(row).toBeVisible();
  await userEvent.click(row);

  expect(toast.error).toHaveBeenCalledWith(
    i18n.t("topicWorkbench.topicStream.updateHostToLocateHistory"),
  );
  expect(locateRequests).toHaveLength(0);
  expect(fetchRequests).toHaveLength(0);
  // Directory remains visible and interactive.
  await expect.element(row).toBeVisible();
});

it("lets the latest click win when two directory reports are clicked rapidly", async () => {
  let resolveSlowLocate: (() => void) | null = null;
  const { fetchRequests } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-a",
        correlationId: "corr-a",
        rootMessageId: "root-a",
        text: "First clicked report A",
      }),
      makeReportThreadEntry({
        entryId: "entry-b",
        correlationId: "corr-b",
        rootMessageId: "root-b",
        text: "Second clicked report B",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        if (req.reportCorrelationId === "corr-a") {
          resolveSlowLocate = () =>
            deliver({
              type: "agent.timeline.locate.response",
              payload: {
                requestId: req.requestId,
                agentId,
                epoch,
                anchor: { kind: "assistant_reply", seq: 8 },
                error: null,
              },
            });
          return;
        }
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq: 18 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        const seq = (req.cursor?.seq ?? 1) - 1;
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              entries: [
                {
                  seq,
                  item: {
                    type: "assistant_message",
                    text: seq === 18 ? "Winner conclusion B" : "Superseded conclusion A",
                  },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-a"));
  await expect.poll(() => resolveSlowLocate).not.toBeNull();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-b"));

  // Late response for A arrives after B was clicked.
  resolveSlowLocate!();

  await expect.element(page.getByText("Winner conclusion B")).toBeVisible();
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Winner conclusion B");
  // Report A's late response never triggered a fetch or overwrote B.
  expect(fetchRequests).toHaveLength(1);
  expect(fetchRequests[0]?.cursor?.seq).toBe(19);
});

it("resolves pendingScrollTopicByAgentKey (todo/return jump) to an unloaded historical prompt and acknowledges it", async () => {
  const { locateRequests, fetchRequests } = await setupHarness({
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "user_question", seq: 5 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              entries: [
                {
                  seq: 5,
                  item: {
                    type: "user_message",
                    text: "Historical todo origin prompt",
                  },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  const agentKey = buildTopicAgentKey(serverId, agentId);
  useTopicStreamViewStore.getState().requestScrollToTopic(agentKey, "msg:todo-root-5", true, {
    workspaceId,
    rootMessageId: "todo-root-5",
  });

  await expect.poll(() => locateRequests.length).toBe(1);
  expect(locateRequests[0]).toMatchObject({ agentId, rootMessageId: "todo-root-5" });
  await expect.poll(() => fetchRequests.length).toBe(1);
  await expect.element(page.getByText("Historical todo origin prompt")).toBeVisible();
  await expect
    .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[agentKey])
    .toBeNull();
});

it("supports legacy Main Control without workspace.topic and lands loaded report jumps cleanly", async () => {
  const { locateRequests, fetchRequests } = await setupHarness({
    workspaceHasTopic: false,
    handlers: {
      supportsLocate: true,
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq: 3 },
              error: null,
            },
          }),
        );
      },
    },
    initialTail: [
      {
        kind: "user_message",
        id: "legacy-prompt-1",
        messageId: "legacy-prompt-1",
        text: "Legacy non-topic prompt",
        timestamp: clientTimestamp,
        turnId: "turn-legacy-1",
        timelineCursor: { epoch, seq: 1 },
      },
      {
        kind: "tool_call",
        id: "legacy-report-row",
        timestamp: clientTimestamp,
        turnId: "turn-legacy-1",
        timelineCursor: { epoch, seq: 2 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:legacy-report-msg",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-legacy-1", serverId },
              text: "Legacy hidden raw report body",
              reportKind: "finding",
              reportStatus: "completed",
              reportCorrelationId: "corr-legacy-1",
            },
          },
        },
      },
      {
        kind: "assistant_message",
        id: "legacy-main-reply-3",
        text: "Legacy Main Control conclusion",
        timestamp: clientTimestamp,
        turnId: "turn-legacy-1",
        timelineCursor: { epoch, seq: 3 },
      },
    ],
    cursor: { epoch, startSeq: 1, endSeq: 3 },
  });

  await openReportsDrawer();
  const row = page.getByTestId("subagent-report-jump-report:corr-legacy-1");
  await expect.element(row).toBeVisible();
  await userEvent.click(row);

  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Legacy Main Control conclusion");
  const scroller = host.querySelector('[data-testid="agent-chat-scroll"]');
  expect(scroller?.textContent).not.toContain("Legacy hidden raw report body");
  expect(scroller?.querySelector('[data-testid^="timeline-subagent-report-"]')).toBeNull();
  expect(host.querySelector('[data-testid="main-history-fold"]')).toBeNull();
  expect(locateRequests).toHaveLength(1);
  expect(locateRequests[0]).toMatchObject({ reportCorrelationId: "corr-legacy-1" });
  expect(fetchRequests).toHaveLength(0);
});

it("renders no history-fold pill in Main Control and supports Find highlight and scroll to an earlier prompt", async () => {
  const searchText = "unique words in the original prompt";
  const prompts: StreamItem[] = Array.from({ length: 12 }, (_, index) => ({
    id: `main-prompt-${index + 1}`,
    kind: "user_message",
    text: index === 0 ? searchText : `Main prompt ${index + 1}\nLine 2\nLine 3\nLine 4`,
    timestamp: clientTimestamp,
    timelineCursor: { epoch, seq: index + 1 },
  }));

  const { searchRequests } = await setupHarness({
    initialTail: prompts,
    cursor: { epoch, startSeq: 1, endSeq: 12 },
    handlers: {
      onSearch(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.search.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              locations: req.query === searchText ? [{ seq: 1, role: "user", count: 1 }] : [],
              nextCursor: null,
              error: null,
            },
          }),
        );
      },
    },
  });

  await expect.element(page.getByTestId("main-history-fold")).not.toBeInTheDocument();
  expect(host.textContent).not.toContain("Collapse earlier items");

  await userEvent.keyboard(
    navigator.platform.includes("Mac") ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
  );
  await page.getByRole("textbox", { name: "Find in pane" }).fill(searchText);
  await expect.poll(() => searchRequests).toEqual([searchText]);
  await expect
    .poll(() => {
      const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
      const row = host.querySelector<HTMLElement>('[data-history-row-id="main-prompt-1"]');
      if (!scroller || !row) return false;
      const rowRect = row.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      return rowRect.bottom > scrollRect.top && rowRect.top < scrollRect.bottom;
    })
    .toBe(true);
  await expect
    .poll(() => {
      for (const highlight of CSS.highlights.values()) {
        for (const range of highlight) {
          if (range instanceof Range && range.toString() === searchText) return true;
        }
      }
      return false;
    })
    .toBe(true);
});

it("keeps legacy non-topic Main Control free of fold pills while preserving jump, unread reply badge, and error/approval rows", async () => {
  const quotedId = "quoted-provider-message";
  const failureText = "Export failed, review the original error";
  const approvalTitle = "Approve export writes";
  const prompts: StreamItem[] = Array.from({ length: 12 }, (_, index) => ({
    id: `legacy-prompt-${index + 1}`,
    kind: "user_message",
    messageId: index === 1 ? quotedId : undefined,
    text: `Legacy prompt ${index + 1}\nLine 2\nLine 3\nLine 4`,
    timestamp: clientTimestamp,
    timelineCursor: { epoch, seq: index + 1 },
  }));
  const failedRow: StreamItem = {
    id: "legacy-failure",
    kind: "notification",
    level: "error",
    sourceType: "error",
    message: failureText,
    timestamp: clientTimestamp,
    timelineCursor: { epoch, seq: 13 },
  };

  const { deliver, jumpStore, renderTree } = await setupHarness({
    workspaceHasTopic: false,
    initialTail: prompts,
    cursor: { epoch, startSeq: 1, endSeq: 12 },
  });

  await expect.element(page.getByTestId("main-history-fold")).not.toBeInTheDocument();
  const scrollToBottom = page.getByTestId("scroll-to-bottom-button");
  const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -500 }));
  scroller.scrollTop = 0;
  await expect.element(scrollToBottom).toBeInTheDocument();

  const sendEvent = (event: AgentStreamMessage["payload"]["event"], seq?: number) => {
    deliver({ type: "agent_stream", payload: { agentId, event, timestamp, epoch, seq } });
  };
  sendEvent({ type: "turn_started", provider: "codex", turnId: "incoming-live-turn" });
  sendEvent(
    {
      type: "timeline",
      provider: "codex",
      turnId: "incoming-live-turn",
      item: { type: "assistant_message", text: "A new reply from the host" },
    },
    14,
  );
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
  await expect
    .poll(() => {
      const row = host.querySelector<HTMLElement>('[data-history-row-id="legacy-prompt-2"]');
      if (!row) return false;
      const rowRect = row.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      return rowRect.bottom > scrollRect.top && rowRect.top < scrollRect.bottom;
    })
    .toBe(true);
  await expect.poll(() => jumpStore.getIntent()).toBeNull();
  await expect.element(scrollToBottom).toHaveAccessibleName("1 new reply");

  useSessionStore.getState().applyAgentTimelineResponseState(serverId, agentId, {
    items: [...prompts, failedRow],
    head: [],
    range: { epoch, startSeq: 1, endSeq: 13 },
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
  renderTree(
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
  await expect.element(page.getByTestId("main-history-fold")).not.toBeInTheDocument();

  await scrollToBottom.click();
  await expect.element(scrollToBottom).not.toBeInTheDocument();
});

it("preserves a report notification ID through notification-open and locates that report in the linear timeline", async () => {
  const { locateRequests, fetchRequests } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "notif-entry-1",
        correlationId: "corr-notif-1",
        rootMessageId: "root-notif-shared",
        text: "Earlier subagent finding under shared topic",
      }),
      makeReportThreadEntry({
        entryId: "notif-entry-2",
        correlationId: "corr-notif-2",
        rootMessageId: "root-notif-shared",
        text: "Target subagent finding clicked from notification",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq: 14 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              entries: [
                {
                  seq: 13,
                  turnId: "turn-notif-2",
                  item: {
                    type: "tool_call",
                    name: "agent_message",
                    status: "completed",
                    callId: "paseo-agent-message:src-notif-entry-2",
                    error: null,
                    detail: { type: "unknown", input: null, output: null },
                    agentMessage: {
                      event: "message",
                      sender: { id: "sub-worker-1", serverId },
                      text: "HIDDEN RAW REPORT FROM NOTIFICATION",
                      reportKind: "finding",
                      reportStatus: "completed",
                      reportCorrelationId: "corr-notif-2",
                      rootMessageId: "root-notif-shared",
                    },
                  },
                },
                {
                  seq: 14,
                  turnId: "turn-notif-2",
                  item: {
                    type: "assistant_message",
                    text: "Main Control conclusion for notification report 2",
                  },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  const listeners = new Set<(tap: NotificationTap) => void>();
  const source: NotificationOpenSource = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    takeLaunchTap: async () => null,
    acknowledge: () => {},
  };
  const router = createNotificationOpenRouter({
    source,
    openAgent: (target) => {
      useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(
          buildTopicAgentKey(target.serverId, target.agentId),
          target.topicKey ?? `agent:${target.agentId}`,
          true,
          {
            ...parseNotificationTopicCoordinates(target.topicKey),
            ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
            ...(target.attention ? { attention: target.attention } : {}),
          },
        );
    },
    openTerminal: () => {},
    openRoute: () => {},
    whenReadyToNavigate: () => Promise.resolve(),
  });
  const stop = router.start();
  try {
    for (const listener of listeners) {
      listener({
        id: "tap-report-2",
        data: {
          serverId,
          workspaceId,
          agentId,
          topicKey: "msg:root-notif-shared",
          reason: "finished",
          topicAttention: { kind: "report", entryId: "notif-entry-2" },
        },
      });
    }

    await expect.poll(() => locateRequests.length).toBe(1);
    expect(locateRequests[0]).toMatchObject({
      agentId,
      reportCorrelationId: "corr-notif-2",
      rootMessageId: "root-notif-shared",
    });
    await expect.poll(() => fetchRequests.length).toBe(1);
    await expect
      .element(page.getByText("Main Control conclusion for notification report 2"))
      .toBeVisible();
    await expect
      .poll(
        () => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
      )
      .toContain("Main Control conclusion for notification report 2");
    expect(host.querySelector('[data-testid="agent-chat-scroll"]')?.textContent).not.toContain(
      "HIDDEN RAW REPORT FROM NOTIFICATION",
    );
    await expect
      .poll(
        () =>
          useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[
            buildTopicAgentKey(serverId, agentId)
          ],
      )
      .toBeNull();
  } finally {
    stop();
  }
});

it("preserves a permission notification ID through notification-open and highlights the exact permission card", async () => {
  await setupHarness({
    pendingPermissions: new Map<string, PendingPermission>([
      [
        "perm-other",
        {
          key: "perm-other",
          agentId,
          request: {
            id: "req-other",
            provider: "codex",
            kind: "tool",
            name: "Bash",
            title: "Other pending permission",
          },
        },
      ],
      [
        "perm-target",
        {
          key: "perm-target",
          agentId,
          request: {
            id: "req-target",
            provider: "codex",
            kind: "tool",
            name: "Write",
            title: "Target permission from notification",
          },
        },
      ],
    ]),
  });

  const listeners = new Set<(tap: NotificationTap) => void>();
  const source: NotificationOpenSource = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    takeLaunchTap: async () => null,
    acknowledge: () => {},
  };
  const router = createNotificationOpenRouter({
    source,
    openAgent: (target) => {
      useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(
          buildTopicAgentKey(target.serverId, target.agentId),
          target.topicKey ?? `agent:${target.agentId}`,
          true,
          {
            ...parseNotificationTopicCoordinates(target.topicKey),
            ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
            ...(target.attention ? { attention: target.attention } : {}),
          },
        );
    },
    openTerminal: () => {},
    openRoute: () => {},
    whenReadyToNavigate: () => Promise.resolve(),
  });
  const stop = router.start();
  try {
    for (const listener of listeners) {
      listener({
        id: "tap-perm-target",
        data: {
          serverId,
          workspaceId,
          agentId,
          reason: "permission",
          topicAttention: {
            kind: "permission",
            targetAgentId: agentId,
            sourceRequestId: "req-target",
          },
        },
      });
    }

    await expect
      .poll(() =>
        host
          .querySelector('[data-testid="permission-request-card-req-target"]')
          ?.getAttribute("data-permission-highlighted"),
      )
      .toBe("true");
    expect(
      host
        .querySelector('[data-testid="permission-request-card-req-other"]')
        ?.getAttribute("data-permission-highlighted"),
    ).toBeNull();
    await expect
      .poll(
        () =>
          useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[
            buildTopicAgentKey(serverId, agentId)
          ],
      )
      .toBeNull();
  } finally {
    stop();
  }
});

it("routes a subagent permission notification to the owning subagent's exact permission card and never mis-highlights same-id cards on another agent or falls back to prompts", async () => {
  const subAgentId = "sub-worker-perm";
  const sharedRequestId = "req-shared-id";
  const mainPermissions = new Map<string, PendingPermission>([
    [
      "perm-main-same-id",
      {
        key: "perm-main-same-id",
        agentId,
        request: {
          id: sharedRequestId,
          provider: "codex",
          kind: "tool",
          name: "Bash",
          title: "Main Control permission with colliding request id",
        },
      },
    ],
  ]);
  const subPermissions = new Map<string, PendingPermission>([
    [
      "perm-sub-other",
      {
        key: "perm-sub-other",
        agentId: subAgentId,
        request: {
          id: "req-other-sub",
          provider: "codex",
          kind: "tool",
          name: "Read",
          title: "Unrelated subagent permission",
        },
      },
    ],
    [
      "perm-sub-target",
      {
        key: "perm-sub-target",
        agentId: subAgentId,
        request: {
          id: sharedRequestId,
          provider: "codex",
          kind: "tool",
          name: "Write",
          title: "Target subagent permission card",
        },
      },
    ],
  ]);

  const { toast, jumpStore, locateRequests } = await setupHarness({
    pendingPermissions: mainPermissions,
    anchors: [
      {
        workspaceId,
        mainAgentId: agentId,
        topicKey: "task:perm-task-9",
        taskId: "perm-task-9",
        rootMessageId: "root-perm-task-9",
        rootPromptText: "Subagent permission origin task prompt",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
  });

  useSessionStore.getState().applyAgentTimelineResponseState(serverId, subAgentId, {
    items: [
      {
        kind: "user_message",
        id: "sub-prompt-1",
        messageId: "sub-prompt-1",
        text: "Run database migration check",
        timestamp: clientTimestamp,
        timelineCursor: { epoch, seq: 1 },
      },
    ],
    head: [],
    range: { epoch, startSeq: 1, endSeq: 1 },
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });

  const navigatedTargets: Array<{ serverId: string; agentId: string; workspaceId?: string }> = [];
  const renderTwoAgents = () => {
    const subItems =
      useSessionStore.getState().sessions[serverId]?.agentStreamTail.get(subAgentId) ?? [];
    flushSync(() => {
      root.render(
        <TestProviders client={queryClient}>
          <RetainedPanel active>
            <View style={TWO_AGENT_ROW_STYLE}>
              <View style={HALF_PANE_STYLE} testID="main-agent-pane">
                <LiveStreamHarness
                  toast={toast}
                  workspaceHasTopic
                  jumpStore={jumpStore}
                  pendingPermissions={mainPermissions}
                />
              </View>
              <View style={HALF_PANE_STYLE} testID="sub-agent-pane">
                <TopicMessageJumpProvider store={jumpStore}>
                  <AgentStreamView
                    context={context}
                    agentId={subAgentId}
                    serverId={serverId}
                    streamItems={subItems}
                    pendingPermissions={subPermissions}
                    turnPresentation={turnPresentation}
                    toast={toast}
                  />
                </TopicMessageJumpProvider>
              </View>
            </View>
          </RetainedPanel>
        </TestProviders>,
      );
    });
  };
  renderTwoAgents();

  const listeners = new Set<(tap: NotificationTap) => void>();
  const source: NotificationOpenSource = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    takeLaunchTap: async () => null,
    acknowledge: () => {},
  };
  const router = createNotificationOpenRouter({
    source,
    openAgent: (target) => {
      const resolved = resolveNotificationOpenAgentTarget(target);
      navigatedTargets.push({
        serverId: resolved.serverId,
        agentId: resolved.agentId,
        ...(resolved.workspaceId ? { workspaceId: resolved.workspaceId } : {}),
      });
      useTopicStreamViewStore
        .getState()
        .requestScrollToTopic(
          buildTopicAgentKey(resolved.serverId, resolved.agentId),
          resolved.topicKey ?? `agent:${resolved.agentId}`,
          true,
          {
            ...parseNotificationTopicCoordinates(resolved.topicKey),
            ...(resolved.workspaceId ? { workspaceId: resolved.workspaceId } : {}),
            ...(resolved.attention ? { attention: resolved.attention } : {}),
          },
        );
    },
    openTerminal: () => {},
    openRoute: () => {},
    whenReadyToNavigate: () => Promise.resolve(),
  });
  const stop = router.start();
  try {
    for (const listener of listeners) {
      listener({
        id: "tap-sub-perm-target",
        data: {
          serverId,
          workspaceId,
          agentId,
          topicKey: "task:perm-task-9",
          reason: "permission",
          topicAttention: {
            kind: "permission",
            targetAgentId: subAgentId,
            sourceRequestId: sharedRequestId,
          },
        },
      });
    }

    await expect
      .poll(() => navigatedTargets)
      .toEqual([{ serverId, agentId: subAgentId, workspaceId }]);

    const subTargetSelector = `[data-testid="permission-request-card-${sharedRequestId}"][data-permission-agent-id="${subAgentId}"]`;
    const mainSameIdSelector = `[data-testid="permission-request-card-${sharedRequestId}"][data-permission-agent-id="${agentId}"]`;
    const subOtherSelector = `[data-testid="permission-request-card-req-other-sub"][data-permission-agent-id="${subAgentId}"]`;

    await expect
      .poll(() =>
        host.querySelector(subTargetSelector)?.getAttribute("data-permission-highlighted"),
      )
      .toBe("true");
    expect(
      host.querySelector(mainSameIdSelector)?.getAttribute("data-permission-highlighted"),
    ).toBeNull();
    expect(
      host.querySelector(subOtherSelector)?.getAttribute("data-permission-highlighted"),
    ).toBeNull();
    expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(locateRequests).toHaveLength(0);

    // Guard check: even if a subagent permission attention lands directly on Main Control's agent key
    // with a colliding request.id, Main Control MUST NOT highlight its own card or fall back to a prompt.
    useTopicStreamViewStore
      .getState()
      .requestScrollToTopic(buildTopicAgentKey(serverId, agentId), "task:perm-task-9", true, {
        ...parseNotificationTopicCoordinates("task:perm-task-9"),
        workspaceId,
        attention: {
          kind: "permission",
          requestKey: JSON.stringify([serverId, subAgentId, sharedRequestId]),
        },
      });
    await expect
      .poll(
        () =>
          useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[
            buildTopicAgentKey(serverId, agentId)
          ],
      )
      .toBeNull();
    expect(
      host.querySelector(mainSameIdSelector)?.getAttribute("data-permission-highlighted"),
    ).toBeNull();
    expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
    expect(locateRequests).toHaveLength(0);
  } finally {
    stop();
  }
});

it("follows server completedReply on loaded history and never treats interrupted partial assistant text after refresh as completed", async () => {
  const { locateRequests, fetchRequests } = await setupHarness({
    initialTail: [
      {
        kind: "user_message",
        id: "prompt-interrupted",
        messageId: "root-interrupted",
        text: "Original prompt before interruption",
        timestamp: clientTimestamp,
        turnId: "turn-interrupted",
        timelineCursor: { epoch, seq: 1 },
      },
      {
        kind: "tool_call",
        id: "report-interrupted-row",
        timestamp: clientTimestamp,
        turnId: "turn-interrupted",
        timelineCursor: { epoch, seq: 2 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:msg-interrupted",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-1", serverId },
              text: "Subagent report before interrupted Main reply",
              reportKind: "finding",
              reportStatus: "completed",
              reportCorrelationId: "corr-interrupted",
              rootMessageId: "root-interrupted",
            },
          },
        },
      },
      {
        // Simulates partial assistant output left in history after an interrupted turn + refresh
        // (no client-side turnCanceled flag is sent on wire history).
        kind: "assistant_message",
        id: "partial-assistant-3",
        text: "Partial unfinished draft cut off mid-sentence...",
        timestamp: clientTimestamp,
        turnId: "turn-interrupted",
        timelineCursor: { epoch, seq: 3 },
      },
      {
        kind: "user_message",
        id: "prompt-completed",
        messageId: "root-completed",
        text: "Original prompt for completed turn",
        timestamp: clientTimestamp,
        turnId: "turn-completed",
        timelineCursor: { epoch, seq: 4 },
      },
      {
        kind: "tool_call",
        id: "report-completed-row",
        timestamp: clientTimestamp,
        turnId: "turn-completed",
        timelineCursor: { epoch, seq: 5 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:msg-completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-1", serverId },
              text: "Subagent report with completed Main reply",
              reportKind: "finding",
              reportStatus: "completed",
              reportCorrelationId: "corr-completed",
              rootMessageId: "root-completed",
            },
          },
        },
      },
      {
        kind: "assistant_message",
        id: "completed-assistant-6",
        text: "Confirmed completed Main Control conclusion",
        timestamp: clientTimestamp,
        turnId: "turn-completed",
        timelineCursor: { epoch, seq: 6 },
      },
    ],
    cursor: { epoch, startSeq: 1, endSeq: 6 },
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() => {
          if (req.reportCorrelationId === "corr-interrupted") {
            // Mirrors server timeline-locate.ts: partial reply lacks completedReply, so no anchor.
            deliver({
              type: "agent.timeline.locate.response",
              payload: {
                requestId: req.requestId,
                agentId,
                epoch,
                error: null,
              },
            });
            return;
          }
          if (req.reportCorrelationId === "corr-completed") {
            deliver({
              type: "agent.timeline.locate.response",
              payload: {
                requestId: req.requestId,
                agentId,
                epoch,
                anchor: { kind: "assistant_reply", seq: 6 },
                error: null,
              },
            });
          }
        });
      },
    },
  });

  // 1. Interrupted report: server reports no completedReply -> must land on human prompt, never partial assistant text.
  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-interrupted"));
  await expect.poll(() => locateRequests.length).toBe(1);
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Original prompt before interruption");
  expect(
    host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
  ).not.toContain("Partial unfinished draft");

  // 2. Normal completed report: server confirms completedReply -> lands on completed conclusion with 0 timeline fetches.
  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-completed"));
  await expect.poll(() => locateRequests.length).toBe(2);
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Confirmed completed Main Control conclusion");
  expect(fetchRequests).toHaveLength(0);
});

it("lands explicitly on the human root prompt on old hosts without agentTimelineLocate even when partial assistant text remains with no cancel marker", async () => {
  const { locateRequests, fetchRequests } = await setupHarness({
    workspaceHasTopic: false,
    initialTail: [
      {
        kind: "user_message",
        id: "legacy-root-prompt",
        messageId: "legacy-root-prompt",
        text: "Legacy host human root question",
        timestamp: clientTimestamp,
        turnId: "legacy-turn-1",
        timelineCursor: { epoch, seq: 1 },
      },
      {
        kind: "tool_call",
        id: "legacy-report-row",
        timestamp: clientTimestamp,
        turnId: "legacy-turn-1",
        timelineCursor: { epoch, seq: 2 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:legacy-msg-1",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-legacy", serverId },
              text: "Legacy host subagent finding",
              reportKind: "finding",
              reportStatus: "completed",
              reportCorrelationId: "corr-legacy-old-host",
              rootMessageId: "legacy-root-prompt",
            },
          },
        },
      },
      {
        kind: "assistant_message",
        id: "legacy-partial-reply",
        text: "Interrupted partial reply without any turnCanceled flag",
        timestamp: clientTimestamp,
        turnId: "legacy-turn-1",
        timelineCursor: { epoch, seq: 3 },
      },
    ],
    cursor: { epoch, startSeq: 1, endSeq: 3 },
    handlers: {
      supportsLocate: false,
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-legacy-old-host"));

  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Legacy host human root question");
  expect(
    host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
  ).not.toContain("Interrupted partial reply");
  expect(locateRequests).toHaveLength(0);
  expect(fetchRequests).toHaveLength(0);
});

it("docks the 2-tab subagent reports rail by default on wide desktop and falls back to the header menu drawer when narrow", async () => {
  const { toast, jumpStore } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-on-demand",
        correlationId: "corr-on-demand",
        rootMessageId: "root-on-demand",
        text: "On-demand report item",
      }),
    ],
  });

  const renderWithBoxStyle = (
    boxStyle: typeof viewportBoxStyle | typeof narrowViewportBoxStyle,
  ) => {
    flushSync(() => {
      root.render(
        <TestProviders client={queryClient}>
          <RetainedPanel active>
            <View style={boxStyle}>
              <View testID="test-header-bar" style={TEST_HEADER_BAR_STYLE}>
                <DropdownMenu>
                  <DropdownMenuTrigger testID="test-header-overflow-trigger">
                    <span>More</span>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <SubagentReportsMenuItem scope={REPORT_MENU_SCOPE} />
                  </DropdownMenuContent>
                </DropdownMenu>
              </View>
              <LiveStreamHarness
                toast={toast}
                workspaceHasTopic
                jumpStore={jumpStore}
                pendingPermissions={noPermissions}
              />
            </View>
          </RetainedPanel>
        </TestProviders>,
      );
    });
  };

  // 1. Wide desktop (1280px): persistent left rail is docked by default with 2 tabs and report visible.
  renderWithBoxStyle(viewportBoxStyle);
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.totalCount ?? 0)
    .toBe(1);
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked)
    .toBe(true);
  await expect.element(page.getByTestId("subagent-reports-rail")).toBeVisible();
  expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
  await expect.element(page.getByTestId("subagent-reports-tab-conclusions")).toBeVisible();
  await expect.element(page.getByTestId("subagent-reports-tab-confirmations")).toBeVisible();
  await expect
    .element(page.getByTestId("subagent-report-jump-report:corr-on-demand"))
    .toBeVisible();

  // 2. Narrow width (760px < 960px): rail undocks automatically and the header menu opens the 2-tab drawer on demand.
  host.style.width = "760px";
  await page.viewport(760, 900);
  renderWithBoxStyle(narrowViewportBoxStyle);
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked)
    .toBe(false);
  expect(host.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
  expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

  await userEvent.click(page.getByTestId("test-header-overflow-trigger"));
  const menuItem = page.getByTestId("workspace-header-subagent-reports");
  await expect.element(menuItem).toBeVisible();
  await userEvent.click(menuItem);

  await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();
  await expect.element(page.getByTestId("subagent-reports-tab-conclusions")).toBeVisible();
  await expect.element(page.getByTestId("subagent-reports-tab-confirmations")).toBeVisible();
  await expect
    .element(page.getByTestId("subagent-report-jump-report:corr-on-demand"))
    .toBeVisible();
});

it("switches epoch via tail fetch before merging historical anchor across epochs and scrolls it into view", async () => {
  const nextEpoch = "locate-epoch-2";
  const { fetchRequests } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-cross-epoch",
        correlationId: "corr-cross-epoch",
        rootMessageId: "root-cross-epoch",
        text: "Historical report in rolled epoch-2",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch: nextEpoch,
              anchor: { kind: "assistant_reply", seq: 12 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        queueMicrotask(() => {
          if (req.direction === "tail") {
            const tailEntries: Array<{
              seq: number;
              item: { type: "user_message" | "assistant_message"; text: string };
            }> = [];
            for (let i = 0; i < 12; i += 1) {
              const userSeq = 40 + i * 2;
              tailEntries.push(
                {
                  seq: userSeq,
                  item: {
                    type: "user_message",
                    text: `Epoch 2 recent prompt ${i + 1}\nLine 2\nLine 3`,
                  },
                },
                {
                  seq: userSeq + 1,
                  item: {
                    type: "assistant_message",
                    text: `Epoch 2 recent reply ${i + 1}\nSummary paragraph\nExtra line`,
                  },
                },
              );
            }
            deliver(
              buildTimelineResponse({
                requestId: req.requestId,
                epoch: nextEpoch,
                direction: "tail",
                mergeWindow: false,
                hasOlder: true,
                hasNewer: false,
                entries: tailEntries,
              }),
            );
            return;
          }
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch: nextEpoch,
              direction: "before",
              mergeWindow: true,
              entries: [
                {
                  seq: 11,
                  item: { type: "user_message", text: "Epoch 2 historical prompt" },
                },
                {
                  seq: 12,
                  item: { type: "assistant_message", text: "Epoch 2 historical Main conclusion" },
                },
              ],
            }),
          );
        });
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-cross-epoch"));

  await expect.poll(() => fetchRequests.length).toBe(2);
  expect(fetchRequests[0]?.direction).toBe("tail");
  expect(fetchRequests[1]).toMatchObject({
    direction: "before",
    cursor: { epoch: nextEpoch, seq: 13 },
    mergeWindow: true,
  });
  await expect.element(page.getByText("Epoch 2 historical Main conclusion")).toBeVisible();
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Epoch 2 historical Main conclusion");
  expect(
    useSessionStore.getState().sessions[serverId]?.agentTimelineCursor.get(agentId)?.epoch,
  ).toBe(nextEpoch);
});

it("fails closed when the timeline reducer rejects or an owner switch discards a mergeWindow", async () => {
  const { toast } = await setupHarness({
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-rejected",
        correlationId: "corr-rejected",
        rootMessageId: "root-rejected",
        text: "Report whose mergeWindow gets rejected by owner switch",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq: 15 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        // Simulate an active owner switch/teardown before the response arrives so host-runtime
        // rejects committing the mergeWindow into the store.
        useSessionStore.getState().setViewedTimelineSync(serverId, null);
        viewedTimelineSync?.dispose();
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              entries: [
                {
                  seq: 15,
                  item: { type: "assistant_message", text: "DISCARDED MERGE ENTRY" },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-rejected"));

  await expect
    .poll(() => (toast.error as ReturnType<typeof vi.fn>).mock.calls.length)
    .toBeGreaterThan(0);
  expect(host.textContent).not.toContain("DISCARDED MERGE ENTRY");
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
});

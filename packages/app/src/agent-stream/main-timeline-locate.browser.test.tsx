import { DaemonClient, type DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentStreamMessage,
  SessionOutboundMessage,
  TopicAnchorSummary,
  TopicThreadEntry,
  WorkspaceTopicReadSnapshot,
} from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMemo, type ContextType, type ReactNode } from "react";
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
import { getSubagentReportsCopy } from "@/i18n/domains/subagent-reports";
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
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import {
  SubagentReportsMenuItem,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "./subagent-reports";
import { TimelineQuoteTargetContext } from "./source-header";
import { createTopicMessageJumpStore, TopicMessageJumpProvider } from "./topic-message-jump-store";
import { useAgentStreamTail } from "./use-agent-stream-tail";
import {
  ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES,
  ENTRY_VIEWPORT_AUTO_READ_RETRY_BACKOFF_MS,
  TOPIC_VIEWPORT_AUTO_READ_MS,
} from "./topic-card/use-topic-viewport-read";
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
      | { type: "assistant_message"; text: string; messageId?: string }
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

function makeRecentTail(tailEpoch = epoch): StreamItem[] {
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
        timelineCursor: { epoch: tailEpoch, seq: userSeq },
      },
      {
        kind: "assistant_message",
        id: `recent-reply-${replySeq}`,
        messageId: `recent-reply-${replySeq}`,
        text: `Recent Main Control reply ${i + 1}\nSummary paragraph for viewport height\nAdditional details`,
        timestamp: clientTimestamp,
        turnId: `turn-recent-${i + 1}`,
        timelineCursor: { epoch: tailEpoch, seq: replySeq },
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

type QuoteAttachmentHandler = NonNullable<
  ContextType<typeof TimelineQuoteTargetContext>
>["addQuoteAttachment"];

function LiveStreamHarness({
  toast,
  isMainControl = true,
  workspaceHasTopic = true,
  isPaneFocused = true,
  onFocusPane,
  addQuoteAttachment,
  jumpStore,
  pendingPermissions = noPermissions,
  timelineSubagentAnchors,
}: {
  toast: ToastApi;
  isMainControl?: boolean;
  workspaceHasTopic?: boolean;
  isPaneFocused?: boolean;
  onFocusPane?: () => void;
  addQuoteAttachment?: QuoteAttachmentHandler;
  jumpStore: ReturnType<typeof createTopicMessageJumpStore>;
  pendingPermissions?: Map<string, PendingPermission>;
  timelineSubagentAnchors?: TopicAnchorSummary[];
}) {
  const streamItems = useAgentStreamTail(serverId, agentId) ?? [];
  const subagentReportsConfig = useMemo(
    () => ({
      workspaceId,
      workspaceHasTopic,
      isPaneFocused,
      onFocusPane,
    }),
    [isPaneFocused, onFocusPane, workspaceHasTopic],
  );
  const quoteTarget = useMemo(
    () => (addQuoteAttachment ? { addQuoteAttachment } : undefined),
    [addQuoteAttachment],
  );
  return (
    <TopicMessageJumpProvider store={jumpStore}>
      <TimelineQuoteTargetContext.Provider value={quoteTarget}>
        <AgentStreamView
          isMainControl={isMainControl}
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
      </TimelineQuoteTargetContext.Provider>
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
  isMainControl?: boolean;
  supportsResolveConfirmation?: boolean;
  handlers?: TransportHandlers;
  initialTail?: StreamItem[];
  cursor?: { epoch: string; startSeq: number; endSeq: number };
  threadEntries?: TopicThreadEntry[];
  deferredThreadEntries?: Promise<TopicThreadEntry[]>;
  topicReadSnapshot?: WorkspaceTopicReadSnapshot;
  anchors?: TopicAnchorSummary[];
  workspaceHasTopic?: boolean;
  isPaneFocused?: boolean;
  onFocusPane?: () => void;
  addQuoteAttachment?: QuoteAttachmentHandler;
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
      ...(input.topicReadSnapshot ? { workspaceTopicReadEntries: true } : {}),
      ...(input.supportsResolveConfirmation ? { workspaceTopicResolveConfirmation: true } : {}),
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
  if (input.topicReadSnapshot) {
    queryClient.setQueryData(
      workspaceTopicReadQueryKey(serverId, workspaceId, agentId),
      input.topicReadSnapshot,
    );
  }
  vi.spyOn(client, "listWorkspaceTopicEntries").mockImplementation(async () => ({
    requestId: "entries-req",
    workspaceId,
    entries: (await input.deferredThreadEntries) ?? input.threadEntries ?? [],
    anchors: input.anchors ?? [],
    error: null,
  }));
  if (input.threadEntries) {
    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(serverId, workspaceId, agentId),
      input.threadEntries,
    );
  }

  const jumpStore = createTopicMessageJumpStore();
  let currentPaneFocused = input.isPaneFocused ?? true;
  let currentOnFocusPane = input.onFocusPane;
  const renderTree = (
    pendingPermissions: Map<string, PendingPermission> = input.pendingPermissions ?? noPermissions,
    options?: {
      isPaneFocused?: boolean;
      onFocusPane?: () => void;
      boxStyle?: typeof viewportBoxStyle | typeof narrowViewportBoxStyle;
    },
  ) => {
    if (options?.isPaneFocused !== undefined) currentPaneFocused = options.isPaneFocused;
    if (options && "onFocusPane" in options) currentOnFocusPane = options.onFocusPane;
    flushSync(() => {
      root.render(
        <TestProviders client={queryClient}>
          <RetainedPanel active>
            <View style={options?.boxStyle ?? viewportBoxStyle}>
              <LiveStreamHarness
                toast={toast}
                isMainControl={input.isMainControl}
                workspaceHasTopic={input.workspaceHasTopic ?? true}
                isPaneFocused={currentPaneFocused}
                onFocusPane={currentOnFocusPane}
                addQuoteAttachment={input.addQuoteAttachment}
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

it.each(["wide", "narrow"] as const)(
  "opens a retained finding summary and marks entries independently in the %s directory",
  async (layout) => {
    const entries = [
      "Finding: Only the saved preview remains.",
      "Finding: Another unread result.",
    ].map((preview, index) => ({
      entryId: `main-output:message:retained-${index}`,
      messageId: `retained-${index}`,
      kind: "finding" as const,
      preview,
      timestampMs: Date.parse(timestamp) + index,
    }));
    const [target, other] = entries;
    const unreadEntryIds = entries.map((entry) => entry.entryId);
    const snapshot: WorkspaceTopicReadSnapshot = {
      workspaceId,
      mainAgentId: agentId,
      revision: 1,
      watermarkEpoch: epoch,
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      summary: { epoch, entries, unreadEntryIds },
    };
    const { locateRequests, renderTree, toast } = await setupHarness({
      topicReadSnapshot: snapshot,
      handlers: {
        onLocate(req, deliver) {
          deliver({
            type: "agent.timeline.locate.response",
            payload: { requestId: req.requestId, agentId, epoch, error: null },
          });
        },
      },
    });
    let revision = snapshot.revision;
    let unread = unreadEntryIds;
    const mark = vi
      .spyOn(client!, "markWorkspaceTopicReadEntry")
      .mockImplementation(async (req) => {
        unread = unread.filter((entryId) => entryId !== req.entryId);
        return {
          requestId: "mark-retained-output",
          snapshot: {
            ...snapshot,
            revision: ++revision,
            summary: { epoch, entries, unreadEntryIds: unread },
          },
          applied: true,
          error: null,
        };
      });

    if (layout === "narrow") {
      host.style.width = "760px";
      await page.viewport(760, 900);
      renderTree(noPermissions, { boxStyle: narrowViewportBoxStyle });
      await expect
        .poll(
          () => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.canDockWideRail,
        )
        .toBe(false);
      useSubagentReportsStore.getState().setDrawerOpen(reportScopeKey, true);
      await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();
    } else {
      await openReportsDrawer();
    }
    await userEvent.click(page.getByTestId(`subagent-report-jump-${target.entryId}`));
    const summary = page.getByTestId("subagent-report-saved-summary");
    await expect.element(summary.getByText("Saved summary only")).toBeVisible();
    await expect.element(summary.getByText(target.preview)).toBeVisible();
    expect(locateRequests).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await expect.element(summary).not.toBeInTheDocument();
    if (layout === "narrow") {
      useSubagentReportsStore.getState().setDrawerOpen(reportScopeKey, true);
      await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();
    }
    await expect
      .element(page.getByTestId(`subagent-report-unread-dot-${target.entryId}`))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByTestId(`subagent-report-unread-dot-${other.entryId}`))
      .toBeVisible();
    await userEvent.click(page.getByTestId(`subagent-report-mark-read-${other.entryId}`));
    await expect
      .element(page.getByTestId(`subagent-report-unread-dot-${other.entryId}`))
      .not.toBeInTheDocument();
    expect(mark.mock.calls.map(([req]) => req.entryId)).toEqual([target.entryId, other.entryId]);
    expect(locateRequests).toHaveLength(1);
  },
);

it("uses formal outputs for Main Session counts, paging, all-read and exact confirmation resolution", async () => {
  const pending = {
    entryId: "main-output:message:pending",
    kind: "confirmation" as const,
    preview: "Confirm the deployment window",
    timestampMs: Date.parse(timestamp),
  };
  const secondPending = {
    ...pending,
    entryId: "main-output:message:second-pending",
    preview: "Confirm the release owner",
  };
  const conclusions = Array.from({ length: 23 }, (_, index) => ({
    entryId: `main-output:message:conclusion-${index}`,
    kind: index === 22 ? ("proposal" as const) : ("finding" as const),
    preview: `Formal output ${index}`,
    timestampMs: Date.parse(timestamp) + index,
  }));
  const entries = [pending, secondPending, ...conclusions];
  const snapshot: WorkspaceTopicReadSnapshot = {
    workspaceId,
    mainAgentId: agentId,
    revision: 1,
    watermarkEpoch: epoch,
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    summary: { epoch, entries, unreadEntryIds: entries.map((entry) => entry.entryId) },
  };
  await setupHarness({
    supportsResolveConfirmation: true,
    topicReadSnapshot: snapshot,
    threadEntries: [
      {
        ...makeReportThreadEntry({
          entryId: "internal-confirmation",
          correlationId: "internal-confirmation",
          rootMessageId: "recent-prompt-40",
          text: "Internal confirmation",
        }),
        reportKind: "confirmation",
      },
      makeReportThreadEntry({
        entryId: "internal-finding",
        correlationId: "internal-finding",
        rootMessageId: "recent-prompt-40",
        text: "Internal finding",
      }),
    ],
  });
  const resolvedSnapshot = {
    ...snapshot,
    revision: 2,
    summary: {
      epoch,
      entries: entries.map((entry) =>
        entry.entryId === pending.entryId ? { ...entry, resolved: true } : entry,
      ),
      unreadEntryIds: entries.slice(1).map((entry) => entry.entryId),
    },
  };
  const resolve = vi
    .spyOn(client!, "resolveWorkspaceTopicConfirmation")
    .mockResolvedValueOnce({
      requestId: "resolved",
      error: null,
      snapshot: resolvedSnapshot,
      applied: false,
    })
    .mockResolvedValue({
      requestId: "rejected",
      error: "Unavailable",
      snapshot: null,
      applied: false,
    });
  const markAll = vi.spyOn(client!, "markAllWorkspaceTopicsRead").mockResolvedValue({
    requestId: "all-read",
    snapshots: [
      {
        ...resolvedSnapshot,
        revision: 3,
        summary: { ...resolvedSnapshot.summary, unreadEntryIds: [] },
      },
    ],
    applied: true,
    error: null,
  });

  await openReportsDrawer();
  const pendingTab = page.getByTestId("subagent-reports-tab-confirmations");
  const conclusionsTab = page.getByTestId("subagent-reports-tab-conclusions");
  await expect.element(pendingTab).toHaveAccessibleName("Pending (2)");
  await expect.element(conclusionsTab).toHaveAccessibleName("Findings (23)");
  expect(useSubagentReportsStore.getState().summaryByScope[reportScopeKey]).toMatchObject({
    totalCount: 25,
    unreadCount: 25,
    warningCount: 2,
  });
  await expect.element(page.getByText("Internal confirmation")).not.toBeInTheDocument();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${pending.entryId}`))
    .toBeVisible();

  const targetAction = page.getByTestId(`subagent-report-resolve-${pending.entryId}`);
  const resolveError = page.getByText("Could not mark the confirmation as resolved. Try again.");
  await expect.element(targetAction).toHaveAccessibleName("Mark as resolved");
  await userEvent.click(targetAction);
  await expect.element(pendingTab).toHaveAccessibleName("Pending (1)");
  expect(document.querySelector('[data-testid="app-toast-message"]')).toBeNull();
  expect(resolve).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    mainAgentId: agentId,
    entryId: pending.entryId,
  });
  await expect
    .element(page.getByTestId(`subagent-report-row-${pending.entryId}`))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${secondPending.entryId}`))
    .toBeVisible();
  const retryAction = page.getByTestId(`subagent-report-resolve-${secondPending.entryId}`);
  const markReadAction = page.getByTestId(`subagent-report-mark-read-${secondPending.entryId}`);
  expect(retryAction.element().getBoundingClientRect().width).toBeLessThanOrEqual(
    markReadAction.element().getBoundingClientRect().width,
  );
  await userEvent.click(retryAction);
  await expect.element(resolveError).toBeVisible();
  await expect.element(retryAction).toBeEnabled();
  await expect.element(pendingTab).toHaveAccessibleName("Pending (1)");

  await userEvent.click(conclusionsTab);
  const newest = page.getByTestId(`subagent-report-row-${conclusions[22]!.entryId}`);
  await expect.element(newest).toBeVisible();
  await userEvent.click(page.getByTestId("subagent-reports-pager-next-conclusions"));
  await expect.element(newest).not.toBeInTheDocument();
  await expect.element(page.getByText("Internal finding")).not.toBeInTheDocument();
  await userEvent.click(page.getByTestId("subagent-reports-mark-all-read"));
  expect(markAll).toHaveBeenCalledWith({
    workspaceId,
    mainAgentId: agentId,
    epoch,
    observedRevision: 2,
  });
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.unreadCount)
    .toBe(0);
  await expect.element(pendingTab).toHaveAccessibleName("Pending (1)");
});

it("keeps older hosts' formal confirmations readable with no resolve action", async () => {
  const entry = {
    entryId: "main-output:message:legacy-pending",
    kind: "confirmation" as const,
    preview: "Confirm this on the older host",
    timestampMs: Date.parse(timestamp),
  };
  await setupHarness({
    topicReadSnapshot: {
      workspaceId,
      mainAgentId: agentId,
      revision: 1,
      watermarkEpoch: epoch,
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      summary: { epoch, entries: [entry], unreadEntryIds: [entry.entryId] },
    },
  });
  await openReportsDrawer();
  await expect.element(page.getByTestId(`subagent-report-row-${entry.entryId}`)).toBeVisible();
  await expect
    .element(page.getByTestId(`subagent-report-mark-read-${entry.entryId}`))
    .toBeVisible();
  await expect
    .element(page.getByTestId(`subagent-report-resolve-${entry.entryId}`))
    .not.toBeInTheDocument();
});

it("waits for a thread-only reply clicked before the thread loads and marks it read on landing", async () => {
  const tail = makeRecentTail();
  const firstTime = new Date(tail[0].timestamp.getTime() - 1_000);
  const text = "Finding: The thread-only reply verified the rollout.";
  const makeThreadReply = (entryId: string, preview: string, time: Date): TopicThreadEntry => ({
    workspaceId,
    mainAgentId: agentId,
    entryId,
    topicKey: "msg:thread-root",
    rootMessageId: "thread-root",
    role: "agent_reply",
    origin: "topic_reply",
    routedAgentId: agentId,
    authorAgentId: agentId,
    seq: 1,
    text: preview + "\n<!-- paseo-main-output:finding -->",
    status: "completed",
    createdAt: time.toISOString(),
    updatedAt: time.toISOString(),
  });
  const threadEntries = [
    makeThreadReply("thread-only-target", text, firstTime),
    makeThreadReply("thread-only-other", "Finding: Another unread reply", tail.at(-1)!.timestamp),
  ];
  const entries = threadEntries.map((entry) => ({
    entryId: `main-output:thread:${entry.entryId}`,
    kind: "finding" as const,
    preview: entry.text.split("\n")[0],
    timestampMs: Date.parse(entry.createdAt),
    topicKey: entry.topicKey,
    threadEntryId: entry.entryId,
  }));
  const [target, other] = entries;
  const snapshot: WorkspaceTopicReadSnapshot = {
    workspaceId,
    mainAgentId: agentId,
    revision: 1,
    watermarkEpoch: epoch,
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    summary: { epoch, entries, unreadEntryIds: [target.entryId, other.entryId] },
  };
  const pendingThread = Promise.withResolvers<TopicThreadEntry[]>();
  const harness = await setupHarness({
    initialTail: tail,
    deferredThreadEntries: pendingThread.promise,
    topicReadSnapshot: snapshot,
  });
  const viewportBounds = () =>
    host.querySelector('[data-testid="agent-chat-scroll"]')?.getBoundingClientRect();
  const targetBounds = () =>
    host
      .querySelector('[data-history-row-id="thread:thread-only-target"]')
      ?.getBoundingClientRect();
  const accepted =
    Promise.withResolvers<Awaited<ReturnType<DaemonClient["markWorkspaceTopicReadEntry"]>>>();
  const mark = vi
    .spyOn(client!, "markWorkspaceTopicReadEntry")
    .mockImplementation(() => accepted.promise);
  await openReportsDrawer();
  const dot = page.getByTestId(`subagent-report-unread-dot-${target.entryId}`);
  await expect.element(dot).toBeVisible();
  expect(mark).not.toHaveBeenCalled();
  await userEvent.click(page.getByTestId(`subagent-report-jump-${target.entryId}`));
  expect(targetBounds()).toBeUndefined();
  expect(mark).not.toHaveBeenCalled();
  pendingThread.resolve(threadEntries);
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent)
    .toContain(text);
  await expect
    .poll(() => {
      const targetRect = targetBounds();
      const viewport = viewportBounds();
      return Boolean(
        targetRect &&
        viewport &&
        targetRect.bottom > viewport.top &&
        targetRect.top < viewport.bottom,
      );
    })
    .toBe(true);
  expect(mark).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    mainAgentId: agentId,
    entryId: target.entryId,
    epoch,
    topicKey: target.topicKey,
  });
  await expect.element(dot).toBeVisible();
  accepted.resolve({
    requestId: "mark-thread-only",
    snapshot: {
      ...snapshot,
      revision: 2,
      summary: { ...snapshot.summary!, unreadEntryIds: [other.entryId] },
    },
    applied: true,
    error: null,
  });
  await expect.element(dot).not.toBeInTheDocument();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${other.entryId}`))
    .toBeVisible();
  expect(harness.locateRequests).toEqual([]);
});

it("locates a retained Antigravity output by its report entry after replay changes the message ID", async () => {
  const preview = "Finding: The original reply survived the replay.";
  const entryId = "main-output:message:agent_message_chunk:906";
  const entry = {
    entryId,
    kind: "finding" as const,
    messageId: "agent_message_chunk:906",
    preview,
    timestampMs: Date.parse(timestamp),
  };
  const replayMessageId = "acp:history:session:agent_message_chunk:1104";
  const snapshot: WorkspaceTopicReadSnapshot = {
    workspaceId,
    mainAgentId: agentId,
    revision: 1,
    watermarkEpoch: epoch,
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    summary: { epoch, entries: [entry], unreadEntryIds: [entryId] },
  };
  const { locateRequests } = await setupHarness({
    topicReadSnapshot: snapshot,
    handlers: {
      onLocate(req, deliver) {
        deliver({
          type: "agent.timeline.locate.response",
          payload: {
            requestId: req.requestId,
            agentId,
            epoch,
            anchor: { kind: "assistant_reply", seq: 12, messageId: replayMessageId },
            error: null,
          },
        });
      },
      onFetchTimeline(req, deliver) {
        deliver(
          buildTimelineResponse({
            requestId: req.requestId,
            epoch,
            entries: [
              {
                seq: 12,
                item: {
                  type: "assistant_message",
                  messageId: replayMessageId,
                  text: preview + "\n<!-- paseo-main-output:finding -->",
                },
              },
            ],
          }),
        );
      },
    },
  });
  const mark = vi.spyOn(client!, "markWorkspaceTopicReadEntry").mockResolvedValue({
    requestId: "mark-replayed-output",
    snapshot: { ...snapshot, revision: 2, summary: { ...snapshot.summary!, unreadEntryIds: [] } },
    applied: true,
    error: null,
  });
  await openReportsDrawer();
  await userEvent.click(page.getByTestId(`subagent-report-jump-${entryId}`));
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent)
    .toContain(preview);
  expect(locateRequests).toHaveLength(1);
  expect(locateRequests[0]).toMatchObject({ reportId: entryId });
  expect(mark).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
    mainAgentId: agentId,
    entryId,
    epoch,
  });
  await expect.element(page.getByTestId("subagent-report-saved-summary")).not.toBeInTheDocument();
});

async function openReportsDrawer() {
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.totalCount ?? 0)
    .toBeGreaterThan(0);
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.canDockWideRail)
    .toBe(true);
  if (!useSubagentReportsStore.getState().summaryByScope[reportScopeKey]?.isWideRailDocked) {
    expect(host.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    flushSync(() => {
      useSubagentReportsStore.getState().toggleDirectoryVisibility(reportScopeKey);
    });
  }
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
    isMainControl: false,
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
    isMainControl: false,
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
    isMainControl: false,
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
    isMainControl: false,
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

it("lands loaded report jumps in a session without a topic", async () => {
  const { locateRequests, fetchRequests } = await setupHarness({
    isMainControl: false,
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
    isMainControl: false,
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
    isMainControl: false,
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
    isMainControl: false,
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
                isMainControl={false}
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

  // 1. Wide desktop (1280px): collapsed by default (no persistent middle rail), then opens the
  // 2-tab rail on demand from the existing workspace overflow menu.
  renderWithBoxStyle(viewportBoxStyle);
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey])
    .toMatchObject({
      totalCount: 1,
      canDockWideRail: true,
      isWideRailDocked: false,
    });
  expect(host.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
  expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

  await userEvent.click(page.getByTestId("test-header-overflow-trigger"));
  const wideMenuItem = page.getByTestId("workspace-header-subagent-reports");
  await expect.element(wideMenuItem).toBeVisible();
  await userEvent.click(wideMenuItem);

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
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey])
    .toMatchObject({
      canDockWideRail: false,
      isWideRailDocked: false,
    });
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
    isMainControl: false,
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
    isMainControl: false,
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

it("activates an unfocused split pane on docked report click and immediately locates and highlights the far historical reply", async () => {
  let renderTreeRef:
    | ((
        pendingPermissions?: Map<string, PendingPermission>,
        options?: { isPaneFocused?: boolean; onFocusPane?: () => void },
      ) => void)
    | null = null;
  const focusPane = vi.fn(() => {
    renderTreeRef?.(noPermissions, { isPaneFocused: true, onFocusPane: focusPane });
  });

  const { locateRequests, fetchRequests, toast, renderTree } = await setupHarness({
    isMainControl: false,
    isPaneFocused: false,
    onFocusPane: focusPane,
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-split-unfocused",
        correlationId: "corr-split-unfocused",
        rootMessageId: "root-split-unfocused",
        text: "Finding Topic Report 01 in unfocused split pane",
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
              anchor: { kind: "assistant_reply", seq: 4 },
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
                  seq: 3,
                  turnId: "turn-split-1",
                  item: { type: "user_message", text: "Topic-question-01" },
                },
                {
                  seq: 4,
                  turnId: "turn-split-1",
                  item: {
                    type: "assistant_message",
                    text: "Topic-answer-01 landed from split click",
                  },
                },
              ],
            }),
          ),
        );
      },
    },
  });
  renderTreeRef = renderTree;

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-split-unfocused"));

  expect(focusPane).toHaveBeenCalledTimes(1);
  await expect.poll(() => locateRequests.length).toBe(1);
  await expect.poll(() => fetchRequests.length).toBe(1);
  await expect.element(page.getByText("Topic-answer-01 landed from split click")).toBeVisible();
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Topic-answer-01 landed from split click");
  expect(toast.error).not.toHaveBeenCalled();
});

it("cancels without error or dormant ghost jump when clicking a docked report on a pane whose focus stays suppressed", async () => {
  const blockedFocusPane = vi.fn();
  const { locateRequests, fetchRequests, toast, renderTree } = await setupHarness({
    isMainControl: false,
    isPaneFocused: false,
    onFocusPane: blockedFocusPane,
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-suppressed",
        correlationId: "corr-suppressed",
        rootMessageId: "root-suppressed",
        text: "Suppressed focus report",
      }),
    ],
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-suppressed"));

  expect(blockedFocusPane).toHaveBeenCalledTimes(1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(locateRequests).toHaveLength(0);
  expect(fetchRequests).toHaveLength(0);
  expect(toast.error).not.toHaveBeenCalled();

  // Returning pane focus later MUST NOT revive the cancelled click as a ghost jump.
  renderTree(noPermissions, { isPaneFocused: true, onFocusPane: blockedFocusPane });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(locateRequests).toHaveLength(0);
  expect(fetchRequests).toHaveLength(0);
  expect(toast.error).not.toHaveBeenCalled();
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
});

it("cancels an in-flight locate cleanly on pane blur or manual user scroll without false error toasts", async () => {
  const pendingResolvers: Array<() => void> = [];
  const { locateRequests, fetchRequests, toast, renderTree } = await setupHarness({
    isMainControl: false,
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-cancel-blur",
        correlationId: "corr-cancel-blur",
        rootMessageId: "root-cancel-blur",
        text: "Report cancelled on pane blur",
      }),
      makeReportThreadEntry({
        entryId: "entry-cancel-wheel",
        correlationId: "corr-cancel-wheel",
        rootMessageId: "root-cancel-wheel",
        text: "Report cancelled on manual scroll",
      }),
    ],
    handlers: {
      onLocate(req, deliver) {
        pendingResolvers.push(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq: 6 },
              error: null,
            },
          }),
        );
      },
    },
  });

  await openReportsDrawer();

  // 1. Pane blur mid-locate cancels silently and discards the late locate response.
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-cancel-blur"));
  await expect.poll(() => locateRequests.length).toBe(1);
  renderTree(noPermissions, { isPaneFocused: false });
  pendingResolvers[0]?.();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(fetchRequests).toHaveLength(0);
  expect(toast.error).not.toHaveBeenCalled();
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();

  // 2. Refocus, start another jump, then manually wheel-scroll the timeline -> cancels silently.
  renderTree(noPermissions, { isPaneFocused: true });
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-cancel-wheel"));
  await expect.poll(() => locateRequests.length).toBe(2);
  const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
  pendingResolvers[1]?.();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(fetchRequests).toHaveLength(0);
  expect(toast.error).not.toHaveBeenCalled();
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
});

it("shows a single clear error toast and keeps the narrow drawer open on no-anchor and scroll failure", async () => {
  const copy = getSubagentReportsCopy("en");
  const { toast, renderTree } = await setupHarness({
    isMainControl: false,
    threadEntries: [
      makeReportThreadEntry({
        entryId: "entry-no-anchor",
        correlationId: "corr-no-anchor",
        rootMessageId: "root-no-anchor",
        text: "Unreachable report with no anchor",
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
              error: null,
            },
          }),
        );
      },
    },
  });

  // Switch to narrow 760px drawer mode so drawer persistence on failure is verified too.
  host.style.width = "760px";
  await page.viewport(760, 900);
  renderTree(noPermissions, { boxStyle: narrowViewportBoxStyle });
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey])
    .toMatchObject({
      canDockWideRail: false,
      isWideRailDocked: false,
    });
  useSubagentReportsStore.getState().setDrawerOpen(reportScopeKey, true);
  await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();

  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-no-anchor"));
  await expect.poll(() => (toast.error as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  expect(toast.error).toHaveBeenCalledWith(copy.jumpNoTargetError);
  await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
});

it("shows a single clear scroll-failure toast and keeps the narrow drawer open when target scroll cannot settle", async () => {
  const copy = getSubagentReportsCopy("en");
  const { toast, renderTree } = await setupHarness({
    isMainControl: false,
    workspaceHasTopic: false,
    initialTail: [
      {
        kind: "user_message",
        id: "scroll-fail-root",
        messageId: "scroll-fail-root",
        text: "Prompt whose row fails to scroll",
        timestamp: clientTimestamp,
        turnId: "turn-scroll-fail",
        timelineCursor: { epoch, seq: 1 },
      },
      {
        kind: "tool_call",
        id: "scroll-fail-report",
        timestamp: clientTimestamp,
        turnId: "turn-scroll-fail",
        timelineCursor: { epoch, seq: 2 },
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            name: "agent_message",
            status: "completed",
            callId: "paseo-agent-message:scroll-fail-msg",
            error: null,
            detail: { type: "unknown", input: null, output: null },
            agentMessage: {
              event: "message",
              sender: { id: "sub-scroll-fail", serverId },
              text: "Scroll failure test report",
              reportKind: "finding",
              reportStatus: "completed",
              reportCorrelationId: "corr-scroll-fail",
              rootMessageId: "scroll-fail-root",
            },
          },
        },
      },
    ],
    cursor: { epoch, startSeq: 1, endSeq: 2 },
    handlers: {
      supportsLocate: false,
    },
  });

  host.style.width = "760px";
  await page.viewport(760, 900);
  renderTree(noPermissions, { boxStyle: narrowViewportBoxStyle });
  await expect
    .poll(() => useSubagentReportsStore.getState().summaryByScope[reportScopeKey])
    .toMatchObject({
      canDockWideRail: false,
      isWideRailDocked: false,
    });
  useSubagentReportsStore.getState().setDrawerOpen(reportScopeKey, true);
  await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();

  // Force the viewport's message lookup to miss so scrollToMessage exhausts its retry budget.
  const originalQuerySelector = HTMLElement.prototype.querySelector;
  const querySpy = vi.spyOn(HTMLElement.prototype, "querySelector").mockImplementation(function (
    this: HTMLElement,
    selector: string,
  ) {
    if (selector.includes('data-message-id="scroll-fail-root"')) {
      return null;
    }
    return originalQuerySelector.call(this, selector);
  });
  try {
    await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-scroll-fail"));
    await expect
      .poll(() => (toast.error as ReturnType<typeof vi.fn>).mock.calls.length, { timeout: 3000 })
      .toBe(1);
    expect(toast.error).toHaveBeenCalledWith(copy.jumpScrollFailedError);
    await expect.element(page.getByTestId("subagent-reports-drawer")).toBeVisible();
    expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
  } finally {
    querySpy.mockRestore();
  }
});

it("silently cancels a held E1 locate response when an external writer switches the same agent to E2 without regressing epoch, highlighting, or binding a confirmation draft", async () => {
  const addQuoteAttachment = vi.fn();
  const heldLocates: Array<() => void> = [];
  const externalEpoch = "locate-epoch-2";

  const { locateRequests, fetchRequests, toast } = await setupHarness({
    isMainControl: false,
    addQuoteAttachment,
    threadEntries: [
      {
        ...makeReportThreadEntry({
          entryId: "entry-e1-held",
          correlationId: "corr-e1-held",
          rootMessageId: "root-e1-held",
          text: "Confirmation report clicked during E1",
        }),
        reportKind: "confirmation",
        reportStatus: "blocked",
      },
    ],
    handlers: {
      onLocate(req, deliver) {
        heldLocates.push(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch,
              anchor: { kind: "assistant_reply", seq: 4 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        // If a regression wrongly dispatches tail/before for E1, respond with stale E1 content
        // so the test decisively catches epoch rollback.
        queueMicrotask(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              direction: req.direction ?? "before",
              mergeWindow: req.direction !== "tail",
              entries: [
                {
                  seq: 4,
                  item: { type: "assistant_message", text: "STALE E1 REPLY MUST NOT REGRESS E2" },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-e1-held"));
  await expect.poll(() => locateRequests.length).toBe(1);
  expect(heldLocates).toHaveLength(1);

  // External writer switches the same agent to E2 while E1 locate is still held.
  useSessionStore.getState().applyAgentTimelineResponseState(serverId, agentId, {
    items: [
      {
        kind: "user_message",
        id: "e2-prompt-1",
        messageId: "e2-prompt-1",
        text: "Epoch 2 external prompt",
        timestamp: clientTimestamp,
        turnId: "turn-e2-1",
        timelineCursor: { epoch: externalEpoch, seq: 1 },
      },
      {
        kind: "assistant_message",
        id: "e2-reply-2",
        messageId: "e2-reply-2",
        text: "Authoritative Epoch 2 reply must stay intact",
        timestamp: clientTimestamp,
        turnId: "turn-e2-1",
        timelineCursor: { epoch: externalEpoch, seq: 2 },
      },
    ],
    head: [],
    range: { epoch: externalEpoch, startSeq: 1, endSeq: 2 },
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
  await expect
    .element(page.getByText("Authoritative Epoch 2 reply must stay intact"))
    .toBeVisible();

  // Release the held E1 locate response: must silently cancel with zero tail/before fetches.
  heldLocates[0]?.();
  await new Promise((resolve) => setTimeout(resolve, 80));

  expect(fetchRequests).toHaveLength(0);
  expect(
    useSessionStore.getState().sessions[serverId]?.agentTimelineCursor.get(agentId)?.epoch,
  ).toBe(externalEpoch);
  await expect
    .element(page.getByText("Authoritative Epoch 2 reply must stay intact"))
    .toBeVisible();
  expect(host.textContent).not.toContain("STALE E1 REPLY MUST NOT REGRESS E2");
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
  expect(addQuoteAttachment).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("silently cancels an in-flight E1 history fetch when an external writer switches the same agent to E2", async () => {
  const addQuoteAttachment = vi.fn();
  const heldFetches: Array<() => void> = [];
  const externalEpoch = "locate-epoch-2";

  const { locateRequests, fetchRequests, toast } = await setupHarness({
    isMainControl: false,
    addQuoteAttachment,
    threadEntries: [
      {
        ...makeReportThreadEntry({
          entryId: "entry-e1-before-held",
          correlationId: "corr-e1-before-held",
          rootMessageId: "root-e1-before-held",
          text: "Report whose E1 before-fetch races an external E2 update",
        }),
        reportKind: "confirmation",
        reportStatus: "blocked",
      },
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
              anchor: { kind: "assistant_reply", seq: 12 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        heldFetches.push(() =>
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch,
              direction: "before",
              mergeWindow: true,
              entries: [
                {
                  seq: 11,
                  item: { type: "user_message", text: "Stale E1 historical question" },
                },
                {
                  seq: 12,
                  item: { type: "assistant_message", text: "STALE E1 BEFORE REPLY MUST NOT LAND" },
                },
              ],
            }),
          ),
        );
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-e1-before-held"));
  await expect.poll(() => locateRequests.length).toBe(1);
  await expect.poll(() => fetchRequests.length).toBe(1);
  expect(fetchRequests[0]?.direction).toBe("before");
  expect(heldFetches).toHaveLength(1);

  // External writer switches the same agent to E2 AFTER the E1 before-fetch is already dispatched.
  useSessionStore.getState().applyAgentTimelineResponseState(serverId, agentId, {
    items: [
      {
        kind: "user_message",
        id: "e2-mid-fetch-prompt",
        messageId: "e2-mid-fetch-prompt",
        text: "Mid-fetch E2 prompt",
        timestamp: clientTimestamp,
        turnId: "turn-e2-mid",
        timelineCursor: { epoch: externalEpoch, seq: 1 },
      },
      {
        kind: "assistant_message",
        id: "e2-mid-fetch-reply",
        messageId: "e2-mid-fetch-reply",
        text: "Mid-fetch authoritative E2 reply",
        timestamp: clientTimestamp,
        turnId: "turn-e2-mid",
        timelineCursor: { epoch: externalEpoch, seq: 2 },
      },
    ],
    head: [],
    range: { epoch: externalEpoch, startSeq: 1, endSeq: 2 },
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
  await expect.element(page.getByText("Mid-fetch authoritative E2 reply")).toBeVisible();

  // Release the stale E1 before-window response: canApply must reject it and no retry/tail may run.
  heldFetches[0]?.();
  await new Promise((resolve) => setTimeout(resolve, 80));

  expect(fetchRequests).toHaveLength(1);
  expect(
    useSessionStore.getState().sessions[serverId]?.agentTimelineCursor.get(agentId)?.epoch,
  ).toBe(externalEpoch);
  await expect.element(page.getByText("Mid-fetch authoritative E2 reply")).toBeVisible();
  expect(host.textContent).not.toContain("STALE E1 BEFORE REPLY MUST NOT LAND");
  expect(host.querySelector('[data-subagent-report-highlighted="true"]')).toBeNull();
  expect(addQuoteAttachment).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("allows a legitimate jump-owned refresh to an opaque lexicographically smaller epoch and binds confirmation draft on landing", async () => {
  const addQuoteAttachment = vi.fn();
  const initialOpaqueEpoch = "epoch-z-stale-local";
  const freshOpaqueEpoch = "epoch-a-authoritative";

  const { fetchRequests, toast } = await setupHarness({
    isMainControl: false,
    addQuoteAttachment,
    initialTail: makeRecentTail(initialOpaqueEpoch),
    cursor: { epoch: initialOpaqueEpoch, startSeq: 40, endSeq: 63 },
    threadEntries: [
      {
        ...makeReportThreadEntry({
          entryId: "entry-opaque-refresh",
          correlationId: "corr-opaque-refresh",
          rootMessageId: "root-opaque-refresh",
          text: "Confirmation report refreshed across opaque epoch",
        }),
        reportKind: "confirmation",
        reportStatus: "blocked",
      },
    ],
    handlers: {
      onLocate(req, deliver) {
        queueMicrotask(() =>
          deliver({
            type: "agent.timeline.locate.response",
            payload: {
              requestId: req.requestId,
              agentId,
              epoch: freshOpaqueEpoch,
              anchor: { kind: "assistant_reply", seq: 2 },
              error: null,
            },
          }),
        );
      },
      onFetchTimeline(req, deliver) {
        queueMicrotask(() => {
          expect(req.direction).toBe("tail");
          deliver(
            buildTimelineResponse({
              requestId: req.requestId,
              epoch: freshOpaqueEpoch,
              direction: "tail",
              mergeWindow: false,
              hasOlder: false,
              hasNewer: false,
              entries: [
                {
                  seq: 1,
                  item: { type: "user_message", text: "Opaque epoch prompt" },
                },
                {
                  seq: 2,
                  item: {
                    type: "assistant_message",
                    text: "Opaque epoch confirmation reply landed cleanly",
                  },
                },
              ],
            }),
          );
        });
      },
    },
  });

  await openReportsDrawer();
  await userEvent.click(page.getByTestId("subagent-report-jump-report:corr-opaque-refresh"));

  await expect.poll(() => fetchRequests.length).toBe(1);
  expect(fetchRequests[0]?.direction).toBe("tail");
  await expect
    .element(page.getByText("Opaque epoch confirmation reply landed cleanly"))
    .toBeVisible();
  await expect
    .poll(() => host.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "")
    .toContain("Opaque epoch confirmation reply landed cleanly");
  expect(
    useSessionStore.getState().sessions[serverId]?.agentTimelineCursor.get(agentId)?.epoch,
  ).toBe(freshOpaqueEpoch);
  expect(addQuoteAttachment).toHaveBeenCalledTimes(1);
  expect(toast.error).not.toHaveBeenCalled();
});

function makeViewportReadEntries() {
  const tail = makeRecentTail();
  const offscreenTopItem = tail[1]!;
  const bottomVisibleItem = tail.at(-1)!;
  const offscreenEntry = {
    entryId: `main-output:message:${offscreenTopItem.id}`,
    messageId: offscreenTopItem.id,
    kind: "finding" as const,
    preview: "Top off-screen unread finding",
    timestampMs: Date.parse(timestamp) + 1,
    seq: offscreenTopItem.timelineCursor!.seq,
    topicKey: `msg:${tail[0]!.id}`,
  };
  const visibleEntry = {
    entryId: `main-output:message:${bottomVisibleItem.id}`,
    messageId: bottomVisibleItem.id,
    kind: "finding" as const,
    preview: "Bottom visible unread finding",
    timestampMs: Date.parse(timestamp) + 2,
    seq: bottomVisibleItem.timelineCursor!.seq,
    topicKey: `msg:${tail.at(-2)!.id}`,
  };
  const entries = [offscreenEntry, visibleEntry];
  return { tail, bottomVisibleItem, offscreenEntry, visibleEntry, entries };
}

it("marks the latest entry on page entry, then keeps viewport auto-read scoped to engaged rows", async () => {
  expect(TOPIC_VIEWPORT_AUTO_READ_MS).toBe(700);
  const { tail, bottomVisibleItem, offscreenEntry, visibleEntry, entries } =
    makeViewportReadEntries();
  let revision = 1;
  let unreadEntryIds = entries.map((entry) => entry.entryId);
  const baseSnapshot: WorkspaceTopicReadSnapshot = {
    workspaceId,
    mainAgentId: agentId,
    revision,
    watermarkEpoch: epoch,
    watermarkSeq: 0,
    watermarkTimestampMs: 0,
    topics: [],
    summary: { epoch, entries, unreadEntryIds },
  };
  await setupHarness({
    initialTail: tail,
    topicReadSnapshot: baseSnapshot,
  });
  const mark = vi.spyOn(client!, "markWorkspaceTopicReadEntry").mockImplementation(async (req) => {
    unreadEntryIds = unreadEntryIds.filter((id) => id !== req.entryId);
    return {
      requestId: `mark-${++revision}`,
      snapshot: {
        ...baseSnapshot,
        revision,
        summary: { epoch, entries, unreadEntryIds },
      },
      applied: true,
      error: null,
    };
  });

  // Confirm bottom reply is visible and top reply is genuinely off-screen.
  await expect.element(page.getByText("Recent Main Control reply 12")).toBeVisible();
  const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight + 200);

  // 1. Entering the focused message page marks only the latest entry, even without interaction.
  await openReportsDrawer();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${visibleEntry.entryId}`))
    .toBeVisible();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${offscreenEntry.entryId}`))
    .toBeVisible();
  await expect
    .poll(() => mark.mock.calls.map(([req]) => req.entryId), {
      timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 1000,
    })
    .toEqual([visibleEntry.entryId]);
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${visibleEntry.entryId}`))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${offscreenEntry.entryId}`))
    .toBeVisible();

  // 2. Click transcript body to engage, then blur before 700ms dwell finishes -> timer cancels cleanly.
  const bottomRow = host.querySelector<HTMLElement>(
    `[data-history-row-id="${bottomVisibleItem.id}"]`,
  )!;
  expect(bottomRow).not.toBeNull();
  await userEvent.click(bottomRow);
  await new Promise((resolve) => setTimeout(resolve, 250));
  hasFocusSpy!.mockReturnValue(false);
  window.dispatchEvent(new Event("blur"));
  await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 250));
  expect(mark).toHaveBeenCalledTimes(1);

  // 3. Refocus window without interaction -> does not issue another mark.
  hasFocusSpy!.mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 250));
  expect(mark).toHaveBeenCalledTimes(1);

  // 4. Click transcript body while focused -> marks ONLY the visible bottom entry read after 700ms;
  //    off-screen top entry remains unread.
  await userEvent.click(bottomRow);
  await expect
    .poll(() => mark.mock.calls.map(([req]) => req.entryId), {
      timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 1000,
    })
    .toEqual([visibleEntry.entryId]);
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${visibleEntry.entryId}`))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByTestId(`subagent-report-unread-dot-${offscreenEntry.entryId}`))
    .toBeVisible();
});

it("disarms transcript dwell on loaded message and pending topic jumps", async () => {
  const { tail, offscreenEntry, visibleEntry, entries } = makeViewportReadEntries();
  const { jumpStore } = await setupHarness({
    initialTail: tail,
    topicReadSnapshot: {
      workspaceId,
      mainAgentId: agentId,
      revision: 1,
      watermarkEpoch: epoch,
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      summary: { epoch, entries, unreadEntryIds: entries.map((entry) => entry.entryId) },
    },
  });
  const mark = vi.spyOn(client!, "markWorkspaceTopicReadEntry").mockResolvedValue({
    requestId: "unexpected-read",
    snapshot: null,
    applied: false,
    error: null,
  });
  const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  await expect.element(page.getByText("Recent Main Control reply 12")).toBeVisible();
  await userEvent.click(page.getByText("Recent Main Control reply 12"));
  jumpStore.requestJump({
    serverId,
    agentId,
    destination: "timeline",
    itemId: null,
    messageId: offscreenEntry.messageId,
    epoch,
    seq: offscreenEntry.seq,
  });
  await expect.poll(() => jumpStore.getIntent()).toBeNull();
  await expect.poll(() => scroller.scrollTop).toBeLessThan(scroller.clientHeight);
  await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 200));
  expect(mark).not.toHaveBeenCalled();

  await userEvent.click(
    host.querySelector<HTMLElement>(`[data-history-row-id="${offscreenEntry.messageId}"]`)!,
  );
  const key = buildTopicAgentKey(serverId, agentId);
  useTopicStreamViewStore.getState().requestScrollToTopic(key, visibleEntry.topicKey, true, {
    workspaceId,
    rootMessageId: tail.at(-2)!.id,
  });
  await expect
    .poll(() => useTopicStreamViewStore.getState().pendingScrollTopicByAgentKey[key])
    .toBeNull();
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(scroller.clientHeight);
  await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 200));
  expect(mark).toHaveBeenCalledTimes(1);
});

it(
  "keeps in-flight and exhausted reads across scrolling and unlocks on revision change",
  { timeout: 12000 },
  async () => {
    const tail = makeRecentTail();
    const bottomVisibleItem = tail.at(-1)!;
    const visibleEntry = {
      entryId: `main-output:message:${bottomVisibleItem.id}`,
      messageId: bottomVisibleItem.id,
      kind: "finding" as const,
      preview: "Retryable visible finding",
      timestampMs: Date.parse(timestamp) + 2,
      seq: bottomVisibleItem.timelineCursor!.seq,
      topicKey: `msg:${tail.at(-2)!.id}`,
    };
    const latestEntry = {
      entryId: "main-output:message:latest-unread-finding",
      kind: "finding" as const,
      preview: "Latest unread finding",
      timestampMs: Date.parse(timestamp) + 3,
    };
    const entries = [visibleEntry, latestEntry];
    const initialSnapshot: WorkspaceTopicReadSnapshot = {
      workspaceId,
      mainAgentId: agentId,
      revision: 1,
      watermarkEpoch: epoch,
      watermarkSeq: 0,
      watermarkTimestampMs: 0,
      topics: [],
      summary: { epoch, entries, unreadEntryIds: entries.map((entry) => entry.entryId) },
    };
    await setupHarness({
      initialTail: tail,
      topicReadSnapshot: initialSnapshot,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    queryClient.setQueryData(workspaceTopicReadQueryKey(serverId, workspaceId, agentId), {
      ...initialSnapshot,
      summary: { epoch, entries, unreadEntryIds: [visibleEntry.entryId] },
    });

    const first =
      Promise.withResolvers<Awaited<ReturnType<DaemonClient["markWorkspaceTopicReadEntry"]>>>();
    const mark = vi
      .spyOn(client!, "markWorkspaceTopicReadEntry")
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce({
        requestId: "fail-3",
        snapshot: null,
        applied: false,
        error: null,
      })
      .mockResolvedValue({
        requestId: "ok-4",
        snapshot: {
          ...initialSnapshot,
          revision: 3,
          summary: { epoch, entries, unreadEntryIds: [] },
        },
        applied: true,
        error: null,
      });

    await expect.element(page.getByText("Recent Main Control reply 12")).toBeVisible();
    const bottomRow = host.querySelector<HTMLElement>(
      `[data-history-row-id="${bottomVisibleItem.id}"]`,
    )!;
    await userEvent.click(bottomRow);

    const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
    async function scrollAwayAndBack() {
      scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -500 }));
      scroller.scrollTop = 0;
      await expect.element(page.getByTestId("scroll-to-bottom-button")).toBeVisible();
      await userEvent.click(page.getByTestId("scroll-to-bottom-button"));
      await expect
        .poll(() => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
        .toBeLessThan(2);
      await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 200));
    }
    await expect.poll(() => mark.mock.calls.length).toBe(1);
    await scrollAwayAndBack();
    expect(mark).toHaveBeenCalledTimes(1);
    first.resolve({ requestId: "fail-1", snapshot: null, applied: false, error: null });

    // Initial attempt + ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES (2) = 3 total attempts on revision 1.
    const expectedSameRevisionAttempts = 1 + ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES;
    await expect
      .poll(() => mark.mock.calls.length, {
        timeout:
          TOPIC_VIEWPORT_AUTO_READ_MS +
          ENTRY_VIEWPORT_AUTO_READ_RETRY_BACKOFF_MS * ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES +
          2000,
      })
      .toBe(expectedSameRevisionAttempts);

    await scrollAwayAndBack();
    expect(mark).toHaveBeenCalledTimes(expectedSameRevisionAttempts);

    // Snapshot revision advances (1 -> 2) while entry is still unread: unlocks immediately and succeeds.
    queryClient.setQueryData(workspaceTopicReadQueryKey(serverId, workspaceId, agentId), {
      ...initialSnapshot,
      revision: 2,
    });
    await expect
      .poll(() => mark.mock.calls.length, { timeout: TOPIC_VIEWPORT_AUTO_READ_MS + 1500 })
      .toBe(expectedSameRevisionAttempts + 1);
    await expect
      .poll(
        () =>
          queryClient.getQueryData<WorkspaceTopicReadSnapshot>(
            workspaceTopicReadQueryKey(serverId, workspaceId, agentId),
          )?.summary?.unreadEntryIds,
      )
      .toEqual([]);
  },
);

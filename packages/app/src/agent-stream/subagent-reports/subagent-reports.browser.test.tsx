import AsyncStorage from "@react-native-async-storage/async-storage";
import type { AgentMessage, AgentReportKind } from "@getpaseo/protocol/agent-message";
import type { TopicThreadEntry } from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createQuoteAttachment } from "@/attachments/quote";
import { CHAT_COLUMN_RAIL_DATASET, ChatColumnRailSurface } from "@/chat-rail";
import { dispatchComposerAgentMessage } from "@/composer/actions";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { RetainedPanel } from "@/components/retained-panel";
import { ToastProvider } from "@/contexts/toast-context";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { findShortcutPlatform } from "@/pane-find";
import {
  PaneFocusProvider,
  PaneProvider,
  createPaneFocusContextValue,
  type PaneContextValue,
} from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useTopicInboxReadStore } from "@/stores/topic-inbox-read-store";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import { useProviderSubagentStore } from "@/subagents/provider-store";
import { providerSubagentPanelRegistration } from "@/panels/provider-subagent-panel";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem, ToolCallItem, UserMessageItem } from "@/types/stream";
import { WorkspaceHeaderMenuDesktop } from "@/screens/workspace/workspace-header-menu";
import {
  CHAT_OUTLINE_GUTTER_INSET,
  CHAT_OUTLINE_RAIL_RIGHT,
  CHAT_OUTLINE_RAIL_WIDTH,
} from "../chat-outline/geometry";
import { CONCLUSION_PREVIEW_HEIGHT } from "../conclusion-preview";
import { submitActiveTopicReply } from "../topic-card/submit-topic-reply";
import { TOPIC_VIEWPORT_AUTO_READ_MS } from "../topic-card/use-topic-viewport-read";
import { AgentStreamView, type AgentStreamViewProps } from "../view";
import {
  HighlightedSubagentReportContext,
  SubagentReportDockedRail,
  SubagentReportDrawer,
  buildCanonicalSubagentReportId,
  buildSubagentReportScopeKey,
  resolveSubagentReportRailWidth,
  useIsSubagentReportHighlighted,
  useSubagentReportsController,
  useSubagentReportsStore,
  type SubagentReportEntry,
} from "./index";

vi.mock("@/subagents/open-from-topic", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/subagents/open-from-topic")>()),
  openSubagentFromTopic: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER_ID = "srv-reports";
const WORKSPACE_ID = "ws-reports";
const MAIN_AGENT_ID = "main-reports";
const SCOPE_KEY = buildSubagentReportScopeKey({
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  mainAgentId: MAIN_AGENT_ID,
});
const ALIGNED_STREAM_AREA_STYLE = { flex: 1, minWidth: 0, minHeight: 0 } as const;
const ALIGNED_COMPOSER_LANE_STYLE = {
  width: "100%",
  alignItems: "center",
  paddingHorizontal: 16,
  paddingVertical: 12,
} as const;
const ALIGNED_COMPOSER_BOX_STYLE = {
  width: "100%",
  maxWidth: DEFAULT_CONTENT_MAX_WIDTH,
  height: 44,
} as const;
const ALIGNED_PANE_HOST_STYLES = {
  760: { width: 760, height: 520, position: "relative", overflow: "hidden" },
  1120: { width: 1120, height: 520, position: "relative", overflow: "hidden" },
  1280: { width: 1280, height: 520, position: "relative", overflow: "hidden" },
  1440: { width: 1440, height: 520, position: "relative", overflow: "hidden" },
} as const;
const FOCUSED_SUBAGENT_REPORTS_CONFIG = {
  workspaceId: WORKSPACE_ID,
  workspaceHasTopic: false,
  isPaneFocused: true,
} as const;

const pane: PaneContextValue = {
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  tabId: "tab-main",
  host: "main",
  target: { kind: "agent", agentId: MAIN_AGENT_ID },
  openTab: () => {},
  openPreferredTarget: () => {},
  closeCurrentTab: () => {},
  retargetCurrentTab: () => {},
  setCurrentTabState: () => {},
  openFileInWorkspace: () => {},
  openImportSheet: () => {},
};

const CONCLUSION_SUBAGENT_ID = "sub-tab-long";
const conclusionSubagentPane: PaneContextValue = {
  ...pane,
  tabId: CONCLUSION_SUBAGENT_ID,
  target: {
    kind: "provider_subagent",
    parentAgentId: MAIN_AGENT_ID,
    subagentId: CONCLUSION_SUBAGENT_ID,
  },
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let previousSessions: ReturnType<typeof useSessionStore.getState>["sessions"];
let hasFocusSpy: ReturnType<typeof vi.spyOn>;

function seedSession(options: {
  subagentReportKinds: boolean;
  projectedSubagentTimeline?: boolean;
  workspaceTopicThreads?: boolean;
  workspaceTopicReadState?: boolean;
  agentTimelinePromptIndex?: boolean;
  agentTimelineLocate?: boolean;
}) {
  useSessionStore.getState().initializeSession(SERVER_ID, null);
  const current = useSessionStore.getState().sessions[SERVER_ID]!;
  useSessionStore.setState({
    sessions: {
      ...useSessionStore.getState().sessions,
      [SERVER_ID]: {
        ...current,
        serverInfo: {
          serverId: SERVER_ID,
          hostname: null,
          version: null,
          ...current.serverInfo,
          features: {
            ...current.serverInfo?.features,
            subagentReportKinds: options.subagentReportKinds,
            ...(options.projectedSubagentTimeline ? { projectedSubagentTimeline: true } : {}),
            ...(options.workspaceTopicThreads ? { workspaceTopicThreads: true } : {}),
            ...(options.workspaceTopicReadState ? { workspaceTopicReadState: true } : {}),
            ...(options.agentTimelinePromptIndex ? { agentTimelinePromptIndex: true } : {}),
            ...(options.agentTimelineLocate ? { agentTimelineLocate: true } : {}),
          },
        },
        agents: new Map([
          [
            "sub-1",
            {
              id: "sub-1",
              serverId: SERVER_ID,
              title: "Schema Worker",
              createdAt: new Date("2026-12-03T09:00:00.000Z"),
            } as never,
          ],
        ]),
      },
    },
  });
}

function makeReportCall(input: {
  id: string;
  sourceMessageId: string;
  reportKind: AgentReportKind;
  reportCorrelationId?: string;
  senderId: string;
  senderServerId?: string;
  senderTitle?: string;
  text: string;
  createdAt: string;
  lastActiveAt: string;
  topicKey?: string;
  rootMessageId?: string;
  epoch?: string;
  seq?: number;
}): ToolCallItem {
  const agentMessage: AgentMessage = {
    event: "message",
    sender: {
      id: input.senderId,
      ...(input.senderServerId ? { serverId: input.senderServerId } : {}),
      ...(input.senderTitle ? { title: input.senderTitle } : {}),
    },
    text: input.text,
    reportKind: input.reportKind,
    ...(input.reportCorrelationId ? { reportCorrelationId: input.reportCorrelationId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    reportCreatedAt: input.createdAt,
    reportLastActiveAt: input.lastActiveAt,
  };
  return {
    kind: "tool_call",
    id: input.id,
    timestamp: new Date(input.lastActiveAt),
    ...(input.topicKey ? { topicKey: input.topicKey } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    ...(input.epoch && input.seq !== undefined
      ? { timelineCursor: { epoch: input.epoch, seq: input.seq } }
      : {}),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        name: "paseo_report_to_parent",
        callId: `paseo-agent-message:${input.sourceMessageId}`,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage,
      },
    },
  };
}

function makeHumanReply(input: {
  id: string;
  text: string;
  timestampIso: string;
  topicKey?: string;
  epoch?: string;
  seq?: number;
}): UserMessageItem {
  return {
    kind: "user_message",
    id: input.id,
    text: input.text,
    timestamp: new Date(input.timestampIso),
    ...(input.topicKey ? { topicKey: input.topicKey } : {}),
    ...(input.epoch && input.seq !== undefined
      ? { timelineCursor: { epoch: input.epoch, seq: input.seq } }
      : {}),
  };
}

function streamReportId(streamItemId: string): string {
  return buildCanonicalSubagentReportId({ streamItemId })!;
}

function threadReportId(threadEntryId: string): string {
  return buildCanonicalSubagentReportId({ threadEntryId })!;
}

function queryByTestId(rootEl: ParentNode, testId: string): HTMLElement | null {
  return rootEl.querySelector(`[data-testid="${CSS.escape(testId)}"]`) as HTMLElement | null;
}

function makeBoundQuoteText(sourceMessageId: string, body: string): string {
  return `> Quoted source (context only): ${JSON.stringify({ sourceMessageId })}\n>\n> Quoted snippet\n\n${body}`;
}

const HIGHLIGHTED_TRUE = { highlighted: "true" };
const HIGHLIGHTED_FALSE = { highlighted: "false" };
const HARNESS_WIDE_STYLE = { width: 1280, height: 640, position: "relative" as const };
const HARNESS_LAPTOP_STYLE = { width: 1120, height: 640, position: "relative" as const };
const HARNESS_NARROW_STYLE = { width: 760, height: 640, position: "relative" as const };
const STREAM_BOX_1120 = { width: 1120, height: 640 };
const STREAM_BOX_1280 = { width: 1280, height: 640 };
const STREAM_BOX_1440 = { width: 1440, height: 640 };
const STREAM_BOX_BY_WIDTH = {
  1120: STREAM_BOX_1120,
  1280: STREAM_BOX_1280,
  1440: STREAM_BOX_1440,
} as const;
const DESKTOP_P14_SURFACE_760 = { width: 760, height: 684 };
const DESKTOP_P14_SURFACE_1120 = { width: 1120, height: 684 };
const DESKTOP_P14_SURFACE_STYLE = { width: 1280, height: 684 };
const DESKTOP_P14_SURFACE_1440 = { width: 1440, height: 684 };
const DESKTOP_P14_SURFACE_BY_WIDTH = {
  760: DESKTOP_P14_SURFACE_760,
  1120: DESKTOP_P14_SURFACE_1120,
  1280: DESKTOP_P14_SURFACE_STYLE,
  1440: DESKTOP_P14_SURFACE_1440,
} as const;

function resolveHarnessStyle(panelWidth: number) {
  if (panelWidth >= 1200) return HARNESS_WIDE_STYLE;
  if (panelWidth >= 960) return HARNESS_LAPTOP_STYLE;
  return HARNESS_NARROW_STYLE;
}
const DESKTOP_P14_HEADER_STYLE = {
  height: 44,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  justifyContent: "flex-end" as const,
};
const DESKTOP_P14_BODY_STYLE = { flex: 1, minHeight: 0 };
const DESKTOP_P14_REPORT_SCOPE = {
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  mainAgentId: MAIN_AGENT_ID,
};
const NOOP_MENU_ACTION = () => {};
const LEGACY_MAIN_REPORTS_CONFIG = {
  workspaceId: WORKSPACE_ID,
  workspaceHasTopic: false,
  isPaneFocused: true,
};
const TOPIC_MAIN_REPORTS_CONFIG = {
  workspaceId: WORKSPACE_ID,
  workspaceHasTopic: true,
  isPaneFocused: true,
};
const AGENT_CONTEXT: AgentStreamViewProps["context"] = {
  serverId: SERVER_ID,
  id: MAIN_AGENT_ID,
  workspaceId: WORKSPACE_ID,
  cwd: "/tmp",
  status: "idle",
};
const TURN_PRESENTATION = {
  isActive: false,
  isCancelling: false,
  startedAt: null,
  turnId: null,
};
const NO_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_STREAM_HEAD: StreamItem[] = [];

interface RecordedJump {
  report: SubagentReportEntry;
  onLanded: () => void;
}
const recordedJumps: RecordedJump[] = [];
let recordedController: ReturnType<typeof useSubagentReportsController> | undefined;

function recordJump(report: SubagentReportEntry, onLanded: () => void) {
  recordedJumps.push({ report, onLanded });
}

function recordPendingJump(report: SubagentReportEntry, onLanded: () => void): "pending" {
  recordedJumps.push({ report, onLanded });
  return "pending";
}

function recordController(ctrl: ReturnType<typeof useSubagentReportsController>) {
  recordedController = ctrl;
}

function getRecordedController() {
  return recordedController;
}

let rejectNextControlledJump = false;

function recordControlledJump(report: SubagentReportEntry, onLanded: () => void): boolean {
  if (rejectNextControlledJump) return false;
  recordJump(report, onLanded);
  return true;
}

function StreamHost({
  client,
  paneFocus,
  paneValue = pane,
  children,
}: {
  client: QueryClient;
  paneFocus: ReturnType<typeof createPaneFocusContextValue>;
  paneValue?: typeof pane;
  children: React.ReactNode;
}) {
  return (
    <QueryClientProvider client={client}>
      <PortalProvider>
        <ToastProvider>
          <KeyboardActionDispatcherProvider>
            <PaneFocusProvider value={paneFocus}>
              <PaneProvider value={paneValue}>{children}</PaneProvider>
            </PaneFocusProvider>
          </KeyboardActionDispatcherProvider>
        </ToastProvider>
      </PortalProvider>
    </QueryClientProvider>
  );
}

function HighlightProbeRow({ itemId }: { itemId: string }) {
  const highlighted = useIsSubagentReportHighlighted(itemId);
  return (
    <View
      testID={`stream-probe-${itemId}`}
      dataSet={highlighted ? HIGHLIGHTED_TRUE : HIGHLIGHTED_FALSE}
    />
  );
}

interface HarnessProps {
  enabled?: boolean;
  workspaceHasTopic?: boolean;
  isPaneFocused?: boolean;
  onFocusPane?: () => void;
  isRetainedActive?: boolean;
  panelWidth: number;
  items: StreamItem[];
  threadEntries?: TopicThreadEntry[];
  onJump?: (report: SubagentReportEntry, onLanded: () => void) => boolean | "pending" | void;
  onReportLanded?: (report: SubagentReportEntry) => void;
  onControllerRef?: (ctrl: ReturnType<typeof useSubagentReportsController>) => void;
}

function SubagentReportsHarnessInner({
  enabled = true,
  workspaceHasTopic = false,
  isPaneFocused = true,
  onFocusPane,
  panelWidth,
  items,
  threadEntries,
  onJump = () => {},
  onReportLanded,
  onControllerRef,
}: Omit<HarnessProps, "isRetainedActive">) {
  const controller = useSubagentReportsController({
    enabled,
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    mainAgentId: MAIN_AGENT_ID,
    workspaceHasTopic,
    isPaneFocused,
    onFocusPane,
    items,
    threadEntries,
    panelWidth,
    contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
    outlineInset: 0,
    onJumpToReport: onJump,
    onReportLanded,
  });
  onControllerRef?.(controller);
  const harnessStyle = resolveHarnessStyle(panelWidth);
  return (
    <View style={harnessStyle}>
      <HighlightedSubagentReportContext.Provider value={controller.highlightedTarget}>
        {items.map((item) => (
          <HighlightProbeRow key={item.id} itemId={item.id} />
        ))}
      </HighlightedSubagentReportContext.Provider>
      <SubagentReportDockedRail
        docked={controller.isWideRailDocked}
        railLeft={controller.railLeft}
        railWidth={controller.railWidth}
        groups={controller.groups}
        totalCount={controller.totalCount}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
      />
      <SubagentReportDrawer
        open={controller.drawerOpen}
        onClose={controller.closeDrawer}
        groups={controller.groups}
        totalCount={controller.totalCount}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
      />
    </View>
  );
}

function SubagentReportsHarness({ isRetainedActive = true, ...innerProps }: HarnessProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <PortalProvider>
        <PaneProvider value={pane}>
          <RetainedPanel active={isRetainedActive}>
            <SubagentReportsHarnessInner {...innerProps} />
          </RetainedPanel>
        </PaneProvider>
      </PortalProvider>
    </QueryClientProvider>
  );
}

async function renderHarness(element: React.ReactElement) {
  await act(async () => {
    root.render(element);
  });
}

async function openReportsDrawer() {
  await act(async () => {
    useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
  });
}

async function expandWideReportsRail() {
  await act(async () => {
    useSubagentReportsStore.getState().setRailCollapsed(SCOPE_KEY, false);
  });
}

function assertDockedRailAndNonOverlappingColumn(input: {
  containerEl: HTMLElement;
  contentEl: HTMLElement;
  expectedWidth: number;
  expectedContentWidth: number;
  expectSymmetricalCenter?: boolean;
}) {
  const railEl = input.containerEl.querySelector(
    '[data-testid="subagent-reports-rail"]',
  ) as HTMLElement | null;
  expect(railEl).not.toBeNull();
  expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
  const hostRect = input.containerEl.getBoundingClientRect();
  const railRect = railEl!.getBoundingClientRect();
  const contentRect = input.contentEl.getBoundingClientRect();
  expect(Math.round(hostRect.width)).toBe(input.expectedWidth);
  expect(railRect.width).toBeGreaterThanOrEqual(204);
  expect(railRect.width).toBeLessThanOrEqual(228);
  // Zero overlap between docked left rail and conversation column.
  expect(Math.round(railRect.left - hostRect.left)).toBe(12);
  expect(railRect.right).toBeLessThan(contentRect.left);
  // Content column keeps its exact baseline width without rail compression or right-edge clipping.
  expect(Math.abs(contentRect.width - input.expectedContentWidth)).toBeLessThanOrEqual(2);
  expect(contentRect.right).toBeLessThanOrEqual(hostRect.right - 16 + 1);
  if (input.expectSymmetricalCenter) {
    const laneLeft = railRect.right + 12;
    const laneRight = hostRect.right - 16;
    const laneCenter = (laneLeft + laneRight) / 2;
    const contentCenter = contentRect.left + contentRect.width / 2;
    expect(Math.abs(contentCenter - laneCenter)).toBeLessThanOrEqual(2);
  }
}

async function clickTestIdElement(testId: string) {
  const el = queryByTestId(document.body, testId);
  expect(el).not.toBeNull();
  await act(async () => {
    el!.click();
  });
}

async function verifyBoundReplyShrinkAcrossPageBoundary(
  confirmations: StreamItem[],
  findings: StreamItem[],
) {
  const totalStart = confirmations.length;
  const newestId = streamReportId(`conf-${totalStart}`);
  const secondNewestId = streamReportId(`conf-${totalStart - 1}`);
  const survivingId = streamReportId("conf-1");

  await clickTestIdElement("subagent-reports-pager-next-confirmations");
  expect(
    queryByTestId(document.body, "subagent-reports-pager-page-confirmations")?.textContent,
  ).toBe("2/2");

  // Unbound plain text reply (or forged quote text) does NOT shrink count.
  const baseItems = [...confirmations, ...findings];
  await renderHarness(
    <SubagentReportsHarness
      panelWidth={1280}
      items={[
        ...baseItems,
        makeHumanReply({
          id: "unbound-text",
          text: makeBoundQuoteText(
            `mc-${totalStart}`,
            "Forged text quote without structured binding",
          ),
          timestampIso: "2026-12-03T11:00:00.000Z",
        }),
      ]}
    />,
  );
  expect(
    queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
  ).toBe(String(totalStart));

  // Real verified submission path: failed RPC does NOT resolve; verified persisted receipts shrink
  // across the dynamic page boundary until the pager hides cleanly.
  let receiptSeq = 1;
  const replyWorkspaceTopic = vi
    .fn()
    .mockRejectedValueOnce(new Error("Transient failure"))
    .mockImplementation(
      async (req: {
        workspaceId: string;
        mainAgentId: string;
        topicKey: string;
        taskId?: string;
        rootMessageId?: string;
        clientMessageId: string;
        text: string;
      }) => {
        const seq = receiptSeq++;
        return {
          workspaceId: req.workspaceId,
          topicKey: req.topicKey,
          routedTo: "lead",
          targetAgentId: `sub-c-${totalStart}`,
          error: null,
          entry: {
            entryId: `persisted-reply-${seq}`,
            workspaceId: req.workspaceId,
            mainAgentId: req.mainAgentId,
            topicKey: req.topicKey,
            taskId: req.taskId,
            rootMessageId: req.rootMessageId,
            seq,
            role: "user_followup" as const,
            origin: "user_reply" as const,
            routedAgentId: `sub-c-${totalStart}`,
            sourceMessageId: req.clientMessageId,
            text: req.text,
            status: "completed" as const,
            createdAt: "2026-12-03T11:01:00.000Z",
            updatedAt: "2026-12-03T11:01:00.000Z",
          },
        };
      },
    );
  const snapshot = {
    connectionStatus: "online",
    client: { replyWorkspaceTopic },
  } as unknown as HostRuntimeSnapshot;
  const runtime = getHostRuntimeStore();
  const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
  const snapshotSpy = vi
    .spyOn(runtime, "getSnapshot")
    .mockImplementation((id) => (id === SERVER_ID ? snapshot : originalGetSnapshot(id)));
  const submitBoundReportReply = async (
    reportId: string,
    sourceMessageId: string,
    body: string,
  ) => {
    const quote = createQuoteAttachment({
      id: `q-${sourceMessageId}`,
      text: `Confirm ${sourceMessageId}`,
      topicKey: "task:T-shrink",
      taskId: "T-shrink",
      rootMessageId: "root-shrink",
      sourceMessageId,
      reportId,
    });
    return submitActiveTopicReply({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      activeReplyTopic: {
        topicKey: "task:T-shrink",
        taskId: "T-shrink",
        rootMessageId: "root-shrink",
        promptPreview: "Confirm shrink",
        routeMode: "auto",
      },
      payload: { text: body, attachments: [quote], cwd: "/repo" },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Disconnected",
    });
  };
  try {
    // Failed submission leaves count unchanged.
    await act(async () => {
      await expect(
        submitBoundReportReply(newestId, `mc-${totalStart}`, `Approved mc-${totalStart}`),
      ).rejects.toThrow("Transient failure");
    });
    expect(
      queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
    ).toBe(String(totalStart));

    // Verified success resolves newest confirmation while keeping stream row intact.
    await act(async () => {
      await expect(
        submitBoundReportReply(newestId, `mc-${totalStart}`, `Approved mc-${totalStart}`),
      ).resolves.toBe(true);
    });
    expect(
      queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
    ).toBe(String(totalStart - 1));
    expect(queryByTestId(container, `stream-probe-conf-${totalStart}`)).not.toBeNull();
    expect(queryByTestId(document.body, `subagent-report-row-${newestId}`)).toBeNull();

    // Resolve remaining overflow confirmations until the list fits cleanly on 1 dynamic page.
    let nextOrdinal = totalStart - 1;
    let remaining = totalStart - 1;
    while (
      queryByTestId(document.body, "subagent-reports-pager-confirmations") !== null &&
      nextOrdinal > 1
    ) {
      const targetId = streamReportId(`conf-${nextOrdinal}`);
      await act(async () => {
        await expect(
          submitBoundReportReply(targetId, `mc-${nextOrdinal}`, `Approved mc-${nextOrdinal}`),
        ).resolves.toBe(true);
      });
      remaining -= 1;
      expect(
        queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
      ).toBe(String(remaining));
      nextOrdinal -= 1;
    }
    expect(queryByTestId(document.body, "subagent-reports-pager-confirmations")).toBeNull();
    expect(queryByTestId(document.body, `subagent-report-row-${newestId}`)).toBeNull();
    expect(queryByTestId(document.body, `subagent-report-row-${secondNewestId}`)).toBeNull();
  } finally {
    snapshotSpy.mockRestore();
  }
  expect(queryByTestId(document.body, `subagent-report-row-${survivingId}`)).not.toBeNull();
}

function makeConfirmations(count: number): StreamItem[] {
  return Array.from({ length: count }, (_, index) =>
    makeReportCall({
      id: `conf-${index + 1}`,
      sourceMessageId: `mc-${index + 1}`,
      reportKind: "confirmation",
      senderId: `sub-c-${index + 1}`,
      senderServerId: index === count - 1 ? "srv-remote" : SERVER_ID,
      senderTitle: `Worker C${index + 1}`,
      text: `Confirm task ${index + 1}`,
      createdAt: `2026-12-03T09:${String(50 - index).padStart(2, "0")}:00.000Z`,
      lastActiveAt: `2026-12-03T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
    }),
  );
}

describe("subagent-reports browser integration", () => {
  beforeEach(async () => {
    await page.viewport(1480, 900);
    await i18n.changeLanguage("zh-CN");
    hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    previousSessions = useSessionStore.getState().sessions;
    useSubagentReportsStore.getState().resetAll();
    useTopicInboxReadStore.setState({ scopes: {} });
    vi.mocked(openSubagentFromTopic).mockReset();

    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    hasFocusSpy?.mockRestore();
    window.dispatchEvent(new Event("focus"));
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    useSessionStore.setState({ sessions: previousSessions });
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
    useTopicInboxReadStore.setState({ scopes: {} });
  });

  it("hides rail when feature flag is off, when non-main, or when 0 reports exist", async () => {
    seedSession({ subagentReportKinds: false });
    const items = [
      makeReportCall({
        id: "r-1",
        sourceMessageId: "m-1",
        reportKind: "confirmation",
        senderId: "sub-1",
        text: "Confirm deploy",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastActiveAt: "2026-12-03T10:05:00.000Z",
      }),
    ];

    await renderHarness(<SubagentReportsHarness panelWidth={1280} items={items} />);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();

    seedSession({ subagentReportKinds: true });
    await renderHarness(<SubagentReportsHarness enabled={false} panelWidth={1280} items={items} />);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();

    await renderHarness(<SubagentReportsHarness enabled panelWidth={1280} items={[]} />);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
  });

  it("separates click, post-landing highlight, dwell read, scroll-spy, and bound reply page-boundary removal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    seedSession({ subagentReportKinds: true });
    const confirmations = makeConfirmations(15);
    const proposals: StreamItem[] = Array.from({ length: 8 }, (_, index) =>
      makeReportCall({
        id: `prop-${index + 1}`,
        sourceMessageId: `mp-${index + 1}`,
        reportKind: "proposal",
        senderId: `sub-p-${index + 1}`,
        text: `Proposal ${index + 1}`,
        createdAt: `2026-12-03T08:${String(10 + index).padStart(2, "0")}:00.000Z`,
        lastActiveAt: `2026-12-03T08:${String(20 + index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const findings: StreamItem[] = [
      makeReportCall({
        id: "find-1",
        sourceMessageId: "mf-1",
        reportKind: "finding",
        senderId: "sub-f-1",
        text: "Finding summary",
        createdAt: "2026-12-03T07:00:00.000Z",
        lastActiveAt: "2026-12-03T07:10:00.000Z",
      }),
    ];

    recordedJumps.length = 0;
    recordedController = undefined;

    await renderHarness(
      <SubagentReportsHarness
        panelWidth={1280}
        items={[...confirmations, ...proposals, ...findings]}
        onJump={recordJump}
        onControllerRef={recordController}
      />,
    );

    // Wide desktop starts collapsed with no persistent middle rail or overlay drawer, then docks on demand.
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    await expandWideReportsRail();
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    // Warning ONLY on Pending Confirmation tab count, NEVER on Conclusions tab count.
    expect(
      document.body
        .querySelector('[data-testid="subagent-reports-group-count-confirmation"]')
        ?.getAttribute("data-warning"),
    ).toBe("true");
    expect(
      document.body
        .querySelector('[data-testid="subagent-reports-tab-count-conclusions"]')
        ?.getAttribute("data-warning"),
    ).toBeNull();
    expect(
      document.body.querySelector('[data-testid="subagent-reports-tab-count-conclusions"]')
        ?.textContent,
    ).toBe("9");

    const mc15Id = streamReportId("conf-15");
    const mc14Id = streamReportId("conf-14");

    // Clicking report body in the docked rail keeps the rail open, while BOTH
    // highlight AND confirmation warning acknowledgement wait strictly for real landing via onLanded!
    const jumpMc15 = queryByTestId(document.body, `subagent-report-jump-${mc15Id}`)!;
    expect(jumpMc15).not.toBeNull();
    await act(async () => {
      jumpMc15.click();
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(recordedJumps).toHaveLength(1);
    expect(recordedJumps[0]?.report.id).toBe(mc15Id);
    expect(queryByTestId(container, "stream-probe-conf-15")?.getAttribute("data-highlighted")).toBe(
      "false",
    );
    expect(
      queryByTestId(document.body, `subagent-report-accent-${mc15Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");
    expect(queryByTestId(document.body, `subagent-report-row-${mc15Id}`)).not.toBeNull();
    expect(
      queryByTestId(document.body, `subagent-report-accent-${mc14Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");

    // Jump failure (onLanded never called) leaves highlight false AND warning active even after 2s.
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(queryByTestId(container, "stream-probe-conf-15")?.getAttribute("data-highlighted")).toBe(
      "false",
    );
    expect(
      queryByTestId(document.body, `subagent-report-accent-${mc15Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");

    // Once real scroll landing calls onLanded(), highlight turns true AND ONLY mc-15's warning clears.
    await act(async () => {
      recordedJumps[0]?.onLanded();
    });
    expect(queryByTestId(container, "stream-probe-conf-15")?.getAttribute("data-highlighted")).toBe(
      "true",
    );
    expect(
      queryByTestId(document.body, `subagent-report-accent-${mc15Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBeNull();
    expect(
      queryByTestId(document.body, `subagent-report-accent-${mc14Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");

    // Viewport visibility + dwelling >1500ms on mc-14 NEVER auto-clears mc-14's warning (停留不销账)!
    await act(async () => {
      recordedController?.reportVisibleReportIds([mc14Id]);
    });
    await act(async () => {
      vi.advanceTimersByTime(TOPIC_VIEWPORT_AUTO_READ_MS + 500);
    });
    expect(
      queryByTestId(document.body, `subagent-report-accent-${mc14Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");
    expect(queryByTestId(document.body, `subagent-report-row-${mc15Id}`)).not.toBeNull();

    // Manual page flip to page 2 is NOT stolen when visible report changes on the right.
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    expect(
      queryByTestId(document.body, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe("2/2");
    await act(async () => {
      recordedController?.reportVisibleReportIds([mc14Id]);
    });
    expect(
      queryByTestId(document.body, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe("2/2");

    // Quick-open button invokes openSubagentFromTopic with exact sourceServerId & sourceAgentId.
    await clickTestIdElement("subagent-reports-pager-prev-confirmations");
    const openMc15 = queryByTestId(document.body, `subagent-report-open-${mc15Id}`)!;
    expect(openMc15).not.toBeNull();
    await act(async () => {
      openMc15.focus();
      openMc15.click();
    });
    expect(openSubagentFromTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        targetServerId: "srv-remote",
        targetAgentId: "sub-c-15",
        mainAgentId: MAIN_AGENT_ID,
        location: "main",
      }),
    );

    // Move back to page 2, then resolve overflow confirmations across the dynamic page boundary.
    await verifyBoundReplyShrinkAcrossPageBoundary(confirmations, findings);
  });

  it("viewport dwell updates scroll-spy only and never clears warnings, while directory click isolates single-report acknowledgement within the same topic", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    seedSession({ subagentReportKinds: true });
    const items: StreamItem[] = [
      makeReportCall({
        id: "same-topic-a",
        sourceMessageId: "st-a",
        reportKind: "confirmation",
        senderId: "sub-1",
        text: "Same topic report A",
        topicKey: "task:T-shared",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastActiveAt: "2026-12-03T10:05:00.000Z",
      }),
      makeReportCall({
        id: "same-topic-b",
        sourceMessageId: "st-b",
        reportKind: "confirmation",
        senderId: "sub-1",
        text: "Same topic report B",
        topicKey: "task:T-shared",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastActiveAt: "2026-12-03T10:08:00.000Z",
      }),
    ];

    recordedJumps.length = 0;
    recordedController = undefined;
    await renderHarness(
      <SubagentReportsHarness
        panelWidth={1280}
        workspaceHasTopic
        items={items}
        threadEntries={[]}
        onJump={recordJump}
        onControllerRef={recordController}
      />,
    );

    const stAId = streamReportId("same-topic-a");
    const stBId = streamReportId("same-topic-b");
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    await expandWideReportsRail();
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();

    // Report A enters viewport and dwells well past 1500ms while fully focused -> scroll-spy updates
    // activeReportId, but warning stays active (no dwell auto-clear)!
    await act(async () => {
      recordedController?.reportVisibleReportIds([stAId]);
    });
    await act(async () => {
      vi.advanceTimersByTime(TOPIC_VIEWPORT_AUTO_READ_MS + 2000);
    });
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.activeReportId).toBe(stAId);
    expect(
      queryByTestId(document.body, `subagent-report-accent-${stAId}`)?.getAttribute("data-warning"),
    ).toBe("true");
    expect(
      queryByTestId(document.body, `subagent-report-accent-${stBId}`)?.getAttribute("data-warning"),
    ).toBe("true");

    // Clicking report A keeps warning active until landing, keeps docked rail open, then clears ONLY report A; report B stays warned and legacy topic inbox read store is untouched!
    await act(async () => {
      queryByTestId(document.body, `subagent-report-jump-${stAId}`)!.click();
    });
    expect(recordedJumps).toHaveLength(1);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    expect(
      queryByTestId(document.body, `subagent-report-accent-${stAId}`)?.getAttribute("data-warning"),
    ).toBe("true");
    await act(async () => {
      recordedJumps[0]?.onLanded();
    });
    expect(
      queryByTestId(document.body, `subagent-report-accent-${stAId}`)?.getAttribute("data-warning"),
    ).toBeNull();
    expect(
      queryByTestId(document.body, `subagent-report-accent-${stBId}`)?.getAttribute("data-warning"),
    ).toBe("true");
    expect(Object.keys(useTopicInboxReadStore.getState().scopes)).toHaveLength(0);
  });

  it("closes narrow Portal drawer permanently on initial unfocused mount, window/app blur, switching workspace/tab, losing focus, or widening rail", async () => {
    seedSession({ subagentReportKinds: true });
    const items: StreamItem[] = [
      makeReportCall({
        id: "narrow-1",
        sourceMessageId: "mn-1",
        reportKind: "confirmation",
        senderId: "sub-1",
        text: "Need narrow confirmation",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastActiveAt: "2026-12-03T10:05:00.000Z",
      }),
    ];

    // Initial mount while window is unfocused MUST NOT assume focus or show a pre-opened drawer,
    // and gaining focus later MUST NOT pop it open.
    hasFocusSpy.mockReturnValue(false);
    useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    await renderHarness(<SubagentReportsHarness panelWidth={700} items={items} />);
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.drawerOpen).toBe(false);
    await act(async () => {
      hasFocusSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();

    // P1-4: Window blur immediately & permanently closes drawer; returning focus MUST NOT reopen it!
    await act(async () => {
      hasFocusSpy.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.drawerOpen).toBe(false);
    await act(async () => {
      hasFocusSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.drawerOpen).toBe(false);

    // P1-4: Even synchronous blur -> focus in one tick permanently closes the drawer!
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();
    await act(async () => {
      hasFocusSpy.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      hasFocusSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.drawerOpen).toBe(false);

    // Reopen, then switch workspace / switch to subagent tab (isRetainedActive=false) -> closes immediately and clears store.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();
    await renderHarness(
      <SubagentReportsHarness panelWidth={700} isRetainedActive={false} items={items} />,
    );
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.drawerOpen).toBe(false);

    // Returning to active Main Session MUST NOT reopen the drawer automatically.
    await renderHarness(<SubagentReportsHarness panelWidth={700} isRetainedActive items={items} />);
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

    // Reopen, then lose pane focus -> closes immediately and stays closed on refocus.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();
    await renderHarness(
      <SubagentReportsHarness panelWidth={700} isPaneFocused={false} items={items} />,
    );
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    await renderHarness(<SubagentReportsHarness panelWidth={700} isPaneFocused items={items} />);
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

    // Reopen, then resize to wide desktop 1280px -> permanently closes narrow drawer without forcing
    // a persistent middle rail; wide rail docks only when explicitly expanded.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();
    await renderHarness(<SubagentReportsHarness panelWidth={1280} items={items} />);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.drawerOpen).toBe(false);
    await expandWideReportsRail();
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    // Shrinking back to narrow keeps drawer closed (no unexpected reopen).
    await renderHarness(<SubagentReportsHarness panelWidth={700} items={items} />);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
  });

  it("wires real AgentStreamView for legacy Main Control: post-landing highlight, real viewport dwell, unrelated row immunity, and symmetrical 1280/1440 centering", async () => {
    seedSession({ subagentReportKinds: true });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });
    const fillerMessages: StreamItem[] = Array.from({ length: 12 }, (_, index) =>
      makeHumanReply({
        id: `filler-${index + 1}`,
        text: `Unrelated conversation line ${index + 1}\n\n${"Padding content ".repeat(14)}`,
        timestampIso: `2026-12-03T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
        epoch: "ep-legacy",
        seq: index + 3,
      }),
    );
    const streamItems: StreamItem[] = [
      makeReportCall({
        id: "legacy-row-1",
        sourceMessageId: "legacy-msg-1",
        reportKind: "confirmation",
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Legacy confirmation awaiting check",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastActiveAt: "2026-12-03T10:05:00.000Z",
        epoch: "ep-legacy",
        seq: 1,
      }),
      makeReportCall({
        id: "legacy-row-2",
        sourceMessageId: "legacy-msg-2",
        reportKind: "confirmation",
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Second legacy confirmation",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastActiveAt: "2026-12-03T10:06:00.000Z",
        epoch: "ep-legacy",
        seq: 2,
      }),
      ...fillerMessages,
    ];

    const renderAtWidth = async (width: 1120 | 1280 | 1440, asMainControl: boolean) => {
      container.style.width = `${width}px`;
      container.style.height = "640px";
      container.style.display = "flex";
      container.style.flexDirection = "column";
      const boxStyle = STREAM_BOX_BY_WIDTH[width];
      await renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View style={boxStyle}>
              <AgentStreamView
                agentId={MAIN_AGENT_ID}
                serverId={SERVER_ID}
                context={AGENT_CONTEXT}
                streamItems={streamItems}
                streamHead={EMPTY_STREAM_HEAD}
                pendingPermissions={NO_PERMISSIONS}
                turnPresentation={TURN_PRESENTATION}
                isMainControl={asMainControl}
                subagentReportsConfig={asMainControl ? LEGACY_MAIN_REPORTS_CONFIG : undefined}
              />
            </View>
          </RetainedPanel>
        </StreamHost>,
      );
    };

    // Non-main session must NOT render the directory rail; measure baseline column width for compression check.
    await renderAtWidth(1280, false);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="agent-chat-scroll"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    const scroller = container.querySelector('[data-testid="agent-chat-scroll"]') as HTMLElement;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="timeline-subagent-report-legacy-row-1"]'),
      ).not.toBeNull();
    });
    const baselineRow = container.querySelector(
      '[data-testid="timeline-subagent-report-legacy-row-1"]',
    ) as HTMLElement;
    const baselineColumnWidth = baselineRow.getBoundingClientRect().width;
    expect(baselineColumnWidth).toBeGreaterThanOrEqual(800);

    // At 1280px, initially scrolled at bottom (over unrelated filler rows):
    // Left rail stays collapsed by default (zero persistent middle sidebar), then docks on demand,
    // and BOTH confirmations MUST remain warned!
    await renderAtWidth(1280, true);
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 2,
        warningCount: 2,
        canDockWideRail: true,
        isWideRailDocked: false,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    });
    await expandWideReportsRail();
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 2,
        warningCount: 2,
        isWideRailDocked: true,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    const dockedScroller = container.querySelector(
      '[data-testid="agent-chat-scroll"]',
    ) as HTMLElement;
    dockedScroller.scrollTop = dockedScroller.scrollHeight;
    dockedScroller.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 150));
    const legacyMsg1Id = streamReportId("legacy-row-1");
    const legacyMsg2Id = streamReportId("legacy-row-2");
    expect(
      queryByTestId(container, `subagent-report-accent-${legacyMsg1Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");
    expect(
      queryByTestId(container, `subagent-report-accent-${legacyMsg2Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");

    // Click report 1 -> keeps docked rail open, clears ONLY report 1's warning, lands scroll, and highlights report 1!
    const jumpBtn = queryByTestId(container, `subagent-report-jump-${legacyMsg1Id}`)!;
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn.click();
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-legacy-row-1"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBe("true");
    });

    // Verify docked rail + zero overlap + exact symmetrical centering at 1280px!
    const row1280 = container.querySelector(
      '[data-testid="timeline-subagent-report-legacy-row-1"]',
    ) as HTMLElement;
    assertDockedRailAndNonOverlappingColumn({
      containerEl: container,
      contentEl: row1280,
      expectedWidth: 1280,
      expectedContentWidth: baselineColumnWidth,
      expectSymmetricalCenter: true,
    });

    // Verify docked rail + zero overlap + zero compression on typical laptop wide 1120px!
    await renderAtWidth(1120, true);
    await vi.waitFor(() => {
      expect(Math.round(container.getBoundingClientRect().width)).toBe(1120);
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    });
    const row1120 = container.querySelector(
      '[data-testid="timeline-subagent-report-legacy-row-1"]',
    ) as HTMLElement;
    assertDockedRailAndNonOverlappingColumn({
      containerEl: container,
      contentEl: row1120,
      expectedWidth: 1120,
      expectedContentWidth: baselineColumnWidth,
    });

    // Verify docked rail + zero overlap + exact symmetrical centering at ultra-wide 1440px too!
    await renderAtWidth(1440, true);
    await vi.waitFor(() => {
      expect(Math.round(container.getBoundingClientRect().width)).toBe(1440);
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    });
    const row1440 = container.querySelector(
      '[data-testid="timeline-subagent-report-legacy-row-1"]',
    ) as HTMLElement;
    assertDockedRailAndNonOverlappingColumn({
      containerEl: container,
      contentEl: row1440,
      expectedWidth: 1440,
      expectedContentWidth: baselineColumnWidth,
      expectSymmetricalCenter: true,
    });

    expect(
      queryByTestId(container, `subagent-report-accent-${legacyMsg1Id}`)?.getAttribute(
        "data-warning",
      ),
    ).toBeNull();
    expect(queryByTestId(container, `subagent-report-row-${legacyMsg1Id}`)).not.toBeNull();
  });

  it("Timeline (legacy no-topic Main Control): dwelling on visible confirmation report body for >1500ms updates scroll-spy only and never auto-clears warning", async () => {
    seedSession({ subagentReportKinds: true });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });

    const topFiller: StreamItem[] = Array.from({ length: 8 }, (_, index) =>
      makeHumanReply({
        id: `top-fill-${index + 1}`,
        text: `Top filler paragraph ${index + 1}\n\n${"Spacer block text for height. ".repeat(14)}`,
        timestampIso: `2026-12-03T09:${String(10 + index).padStart(2, "0")}:00.000Z`,
        epoch: "ep-p12",
        seq: index + 1,
      }),
    );
    const bottomFiller: StreamItem[] = Array.from({ length: 6 }, (_, index) =>
      makeHumanReply({
        id: `bot-fill-${index + 1}`,
        text: `Bottom filler paragraph ${index + 1}\n\n${"Tail spacer block text. ".repeat(14)}`,
        timestampIso: `2026-12-03T10:${String(20 + index).padStart(2, "0")}:00.000Z`,
        epoch: "ep-p12",
        seq: index + 11,
      }),
    );
    const targetReport = makeReportCall({
      id: "p12-report-row",
      sourceMessageId: "p12-msg-1",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: `Report body line one.\n\n${"Actual confirmation body content visible in viewport. ".repeat(6)}`,
      createdAt: "2026-12-03T10:00:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
      epoch: "ep-p12",
      seq: 10,
    });
    const streamItems = [...topFiller, targetReport, ...bottomFiller];
    const reportId = streamReportId("p12-report-row");

    container.style.width = "1280px";
    container.style.height = "640px";
    container.style.display = "flex";
    container.style.flexDirection = "column";

    await renderHarness(
      <StreamHost client={queryClient} paneFocus={paneFocus}>
        <RetainedPanel active>
          <View style={STREAM_BOX_1280}>
            <AgentStreamView
              agentId={MAIN_AGENT_ID}
              serverId={SERVER_ID}
              context={AGENT_CONTEXT}
              streamItems={streamItems}
              streamHead={EMPTY_STREAM_HEAD}
              pendingPermissions={NO_PERMISSIONS}
              turnPresentation={TURN_PRESENTATION}
              isMainControl={false}
              subagentReportsConfig={FOCUSED_SUBAGENT_REPORTS_CONFIG}
            />
          </View>
        </RetainedPanel>
      </StreamHost>,
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="agent-chat-scroll"]')).not.toBeNull();
      expect(
        container.querySelector('[data-testid="timeline-subagent-report-p12-report-row"]'),
      ).not.toBeNull();
    });

    const scroller = container.querySelector('[data-testid="agent-chat-scroll"]') as HTMLElement;
    const reportRow = container.querySelector(
      '[data-testid="timeline-subagent-report-p12-report-row"]',
    ) as HTMLElement;
    const scrollerRect = scroller.getBoundingClientRect();
    const rowTopInContent =
      reportRow.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop;

    // Scroll full confirmation report row into focused viewport and dwell > 1500ms:
    // scroll-spy updates activeReportId, but warning MUST NOT auto-clear!
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    scroller.scrollTop = Math.max(0, rowTopInContent - 20);
    scroller.dispatchEvent(new Event("scroll"));

    await new Promise((resolve) => setTimeout(resolve, TOPIC_VIEWPORT_AUTO_READ_MS + 300));
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.activeReportId).toBe(reportId);
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    await expandWideReportsRail();
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    expect(
      queryByTestId(container, `subagent-report-accent-${reportId}`)?.getAttribute("data-warning"),
    ).toBe("true");

    // Clicking the directory item clears the warning and highlights after landing!
    await act(async () => {
      queryByTestId(container, `subagent-report-jump-${reportId}`)!.click();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-p12-report-row"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBe("true");
      expect(useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[reportId]).toBe(
        true,
      );
    });
  });

  it("P1 #1: merges correlated dual-written Timeline + Topic report into one shared report:<corr> entry, preserves jump targets in both views, and isolates independent reports", async () => {
    seedSession({
      subagentReportKinds: true,
      workspaceTopicThreads: true,
      workspaceTopicReadState: true,
    });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });

    const corrA = JSON.stringify([SERVER_ID, "sub-1", "corr-dual-a"]);
    const corrB = JSON.stringify([SERVER_ID, "sub-1", "corr-dual-b"]);
    const sharedIdA = buildCanonicalSubagentReportId({ reportCorrelationId: corrA })!;
    const sharedIdB = buildCanonicalSubagentReportId({ reportCorrelationId: corrB })!;
    const legacyIdC = streamReportId("legacy-row-c");
    const topicKey = "msg:corr-root";

    const rootItem: StreamItem = {
      kind: "user_message",
      id: "corr-root-item",
      messageId: "corr-root",
      text: "Run dual-written report verification",
      timestamp: new Date("2026-12-03T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-corr", seq: 1 },
    };
    // Both Timeline and Topic copies of A & B belong to the exact same topic ("msg:corr-root")
    // and the exact same sender ("sub-1"), with distinct reportCorrelationId values.
    const streamCopyA = makeReportCall({
      id: "stream-dual-a",
      sourceMessageId: corrA,
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Report to parent (completed):\n\nApprove dual-written schema migration A?",
      createdAt: "2026-12-03T10:01:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
      topicKey,
      rootMessageId: "corr-root",
      epoch: "ep-corr",
      seq: 2,
    });
    const streamCopyB = makeReportCall({
      id: "stream-dual-b",
      sourceMessageId: corrB,
      reportKind: "confirmation",
      reportCorrelationId: corrB,
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Report to parent (completed):\n\nApprove independent same-source change B?",
      createdAt: "2026-12-03T10:02:00.000Z",
      lastActiveAt: "2026-12-03T10:04:00.000Z",
      topicKey,
      rootMessageId: "corr-root",
      epoch: "ep-corr",
      seq: 3,
    });
    // Legacy uncorrelated confirmation C.
    const streamLegacyC = makeReportCall({
      id: "legacy-row-c",
      sourceMessageId: "legacy-c-msg",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Approve legacy change C?",
      createdAt: "2026-12-03T10:02:30.000Z",
      lastActiveAt: "2026-12-03T10:03:00.000Z",
      topicKey,
      rootMessageId: "corr-root",
      epoch: "ep-corr",
      seq: 4,
    });
    const threadCopyA: TopicThreadEntry = {
      entryId: "thread-dual-a",
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey,
      rootMessageId: "corr-root",
      seq: 2,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: MAIN_AGENT_ID,
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      authorAgentId: "sub-1",
      sourceServerId: SERVER_ID,
      authorTitle: "Schema Worker",
      sourceMessageId: corrA,
      reportCreatedAt: "2026-12-03T10:01:00.000Z",
      reportLastActiveAt: "2026-12-03T10:05:00.000Z",
      text: "Approve dual-written schema migration A?",
      status: "completed",
      createdAt: "2026-12-03T10:05:00.000Z",
      updatedAt: "2026-12-03T10:05:00.000Z",
    };
    const threadCopyB: TopicThreadEntry = {
      entryId: "thread-dual-b",
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey,
      rootMessageId: "corr-root",
      seq: 3,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: MAIN_AGENT_ID,
      reportKind: "confirmation",
      reportCorrelationId: corrB,
      authorAgentId: "sub-1",
      sourceServerId: SERVER_ID,
      authorTitle: "Schema Worker",
      sourceMessageId: corrB,
      reportCreatedAt: "2026-12-03T10:02:00.000Z",
      reportLastActiveAt: "2026-12-03T10:04:00.000Z",
      text: "Approve independent same-source change B?",
      status: "completed",
      createdAt: "2026-12-03T10:04:00.000Z",
      updatedAt: "2026-12-03T10:04:00.000Z",
    };

    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID),
      [threadCopyA, threadCopyB],
    );

    const streamItems: StreamItem[] = [rootItem, streamCopyA, streamCopyB, streamLegacyC];

    // Step 1: Render Timeline view with BOTH Timeline & Topic copies loaded ->
    // directory merges A and B into ONE shared report:<corr> entry each (total 3, not 5).
    container.style.width = "1280px";
    container.style.height = "640px";
    container.style.display = "flex";
    container.style.flexDirection = "column";
    await renderHarness(
      <StreamHost client={queryClient} paneFocus={paneFocus}>
        <RetainedPanel active>
          <View style={STREAM_BOX_1280}>
            <AgentStreamView
              agentId={MAIN_AGENT_ID}
              serverId={SERVER_ID}
              context={AGENT_CONTEXT}
              streamItems={streamItems}
              streamHead={EMPTY_STREAM_HEAD}
              pendingPermissions={NO_PERMISSIONS}
              turnPresentation={TURN_PRESENTATION}
              subagentReportsConfig={TOPIC_MAIN_REPORTS_CONFIG}
            />
          </View>
        </RetainedPanel>
      </StreamHost>,
    );

    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 3,
        warningCount: 3,
        canDockWideRail: true,
        isWideRailDocked: false,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    });
    await expandWideReportsRail();
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 3,
        warningCount: 3,
        isWideRailDocked: true,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      expect(queryByTestId(container, `subagent-report-jump-${sharedIdA}`)).not.toBeNull();
      expect(queryByTestId(container, `subagent-report-jump-${sharedIdB}`)).not.toBeNull();
      expect(queryByTestId(container, `subagent-report-jump-${legacyIdC}`)).not.toBeNull();
    });
    expect(
      queryByTestId(container, `subagent-report-jump-${streamReportId("stream-dual-a")}`),
    ).toBeNull();
    expect(
      queryByTestId(container, `subagent-report-jump-${threadReportId("thread-dual-a")}`),
    ).toBeNull();

    // Clicking A in Timeline directory clears ONLY A's warning after landing and highlights ONLY Timeline row stream-dual-a.
    await act(async () => {
      queryByTestId(container, `subagent-report-jump-${sharedIdA}`)!.click();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-stream-dual-a"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBe("true");
      expect(useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[sharedIdA]).toBe(
        true,
      );
    });
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[sharedIdB],
    ).toBeUndefined();
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[legacyIdC],
    ).toBeUndefined();
    expect(
      container
        .querySelector('[data-testid="timeline-subagent-report-stream-dual-b"]')
        ?.getAttribute("data-subagent-report-highlighted"),
    ).toBeNull();

    // Step 2: Clicking independent same-source report B in Timeline highlights ONLY stream-dual-b
    // and clears B's warning strictly after real landing (leaving C's warning intact)!
    await act(async () => {
      queryByTestId(container, `subagent-report-jump-${sharedIdB}`)!.click();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-stream-dual-b"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBe("true");
      expect(useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[sharedIdB]).toBe(
        true,
      );
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    expect(
      queryByTestId(container, `subagent-report-accent-${sharedIdA}`)?.getAttribute("data-warning"),
    ).toBeNull();
    expect(
      queryByTestId(container, `subagent-report-accent-${sharedIdB}`)?.getAttribute("data-warning"),
    ).toBeNull();
    expect(
      queryByTestId(container, `subagent-report-accent-${legacyIdC}`)?.getAttribute("data-warning"),
    ).toBe("true");
    expect(
      container
        .querySelector('[data-testid="timeline-subagent-report-stream-dual-a"]')
        ?.getAttribute("data-subagent-report-highlighted"),
    ).toBeNull();
    expect(container.querySelectorAll('[data-subagent-report-highlighted="true"]')).toHaveLength(1);
  });

  it("P1 #2/#5 (reload recovery -> early absent/unknown then accepted): persists attemptId before send, retries read-only with backoff without dropping pending early, and clears warning on accepted without resending", async () => {
    seedSession({ subagentReportKinds: true });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });

    const reportItem = makeReportCall({
      id: "reload-accept-row",
      sourceMessageId: "reload-accept-msg",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Approve production deploy?",
      createdAt: "2026-12-03T10:00:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
      epoch: "ep-p12-acc",
      seq: 1,
    });
    const reportId = streamReportId("reload-accept-row");
    const streamItems: StreamItem[] = [reportItem];

    // Before reload: user sends a trusted quoted reply, connection drops before response arrives.
    const initialSend = vi.fn().mockRejectedValueOnce(new Error("WebSocket closed before receipt"));
    const quote = createQuoteAttachment({
      id: "q-reload-accept",
      text: "Approve production deploy?",
      reportId,
    });
    await expect(
      dispatchComposerAgentMessage({
        client: {
          sendAgentMessage: initialSend,
          supportsAgentReportReplyReceipt: () => true,
          uploadFile: vi.fn(),
        },
        agentId: MAIN_AGENT_ID,
        text: "Approved, ship it",
        attachments: [quote],
        clientMessageId: "cmsg-reload-accepted",
        reportResolutionScope: {
          serverId: SERVER_ID,
          workspaceId: WORKSPACE_ID,
          mainAgentId: MAIN_AGENT_ID,
        },
        encodeImages: async () => [],
        submission: createMessageSubmissionWriter(SERVER_ID),
      }),
    ).rejects.toThrow("WebSocket closed before receipt");

    expect(initialSend).toHaveBeenCalledTimes(1);
    const sentAttemptId = initialSend.mock.calls[0]?.[2]?.reportReplyAttemptId as string;
    expect(sentAttemptId).toBeTruthy();
    expect(initialSend.mock.calls[0]?.[2]).toMatchObject({
      messageId: "cmsg-reload-accepted",
      reportReplyId: reportId,
      reportReplyAttemptId: sentAttemptId,
    });
    await useSubagentReportsStore.getState().waitForPersistence();
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    // Simulate reload: verify AsyncStorage persisted the pending intent with attemptId, wipe in-memory store, then rehydrate from storage.
    const persistedBeforeReload = await AsyncStorage.getItem("subagent-reports-resolution");
    expect(persistedBeforeReload).not.toBeNull();
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
    await AsyncStorage.setItem("subagent-reports-resolution", persistedBeforeReload!);
    await useSubagentReportsStore.persist.rehydrate();
    await useSubagentReportsStore.getState().waitForPersistence();
    expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[SCOPE_KEY]).toEqual([
      {
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        targetAgentId: MAIN_AGENT_ID,
        clientMessageId: "cmsg-reload-accepted",
        reportId,
        attemptId: sentAttemptId,
      },
    ]);

    // After reload: first read-only check returns early "absent", second returns "unknown", third returns "accepted".
    // Pending intent MUST NOT be dropped on early absent/unknown, and sendAgentMessage must NEVER be retried.
    const postReloadSend = vi.fn();
    const getAgentReportReplyOutcome = vi
      .fn()
      .mockResolvedValueOnce("absent" as const)
      .mockResolvedValueOnce("unknown" as const)
      .mockResolvedValueOnce("accepted" as const);
    const runtime = getHostRuntimeStore();
    const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
    const onlineSnapshot = {
      connectionStatus: "online",
      clientGeneration: 2,
      connectionEpoch: 1,
      client: {
        sendAgentMessage: postReloadSend,
        supportsAgentReportReplyReceipt: () => true,
        getAgentReportReplyOutcome,
      },
    } as unknown as HostRuntimeSnapshot;
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === SERVER_ID ? onlineSnapshot : originalGetSnapshot(id),
    );

    container.style.width = "1280px";
    container.style.height = "640px";
    container.style.display = "flex";
    container.style.flexDirection = "column";
    await renderHarness(
      <StreamHost client={queryClient} paneFocus={paneFocus}>
        <RetainedPanel active>
          <View style={STREAM_BOX_1280}>
            <AgentStreamView
              agentId={MAIN_AGENT_ID}
              serverId={SERVER_ID}
              context={AGENT_CONTEXT}
              streamItems={streamItems}
              streamHead={EMPTY_STREAM_HEAD}
              pendingPermissions={NO_PERMISSIONS}
              turnPresentation={TURN_PRESENTATION}
              isMainControl={false}
              subagentReportsConfig={LEGACY_MAIN_REPORTS_CONFIG}
            />
          </View>
        </RetainedPanel>
      </StreamHost>,
    );

    await vi.waitFor(
      () => {
        expect(getAgentReportReplyOutcome).toHaveBeenCalledTimes(3);
        expect(queryByTestId(document.body, `subagent-report-jump-${reportId}`)).toBeNull();
      },
      { timeout: 4_000 },
    );
    expect(getAgentReportReplyOutcome.mock.calls).toEqual([
      [MAIN_AGENT_ID, "cmsg-reload-accepted", reportId, sentAttemptId],
      [MAIN_AGENT_ID, "cmsg-reload-accepted", reportId, sentAttemptId],
      [MAIN_AGENT_ID, "cmsg-reload-accepted", reportId, sentAttemptId],
    ]);
    expect(postReloadSend).not.toHaveBeenCalled();
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [reportId]: true,
    });
    expect(
      useSubagentReportsStore.getState().pendingReportRepliesByScope[SCOPE_KEY],
    ).toBeUndefined();
  });

  it("P1 #2/#5 (reload recovery -> permanent absent): keeps warning active and pending persisted across reloads, cancels backoff on unmount, and never resends", async () => {
    seedSession({ subagentReportKinds: true });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });

    const reportItem = makeReportCall({
      id: "reload-absent-row",
      sourceMessageId: "reload-absent-msg",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Approve risky drop table?",
      createdAt: "2026-12-03T10:00:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
      epoch: "ep-p12-abs",
      seq: 1,
    });
    const reportId = streamReportId("reload-absent-row");
    const streamItems: StreamItem[] = [reportItem];

    const initialSend = vi.fn().mockRejectedValueOnce(new Error("Rejected by daemon"));
    const quote = createQuoteAttachment({
      id: "q-reload-absent",
      text: "Approve risky drop table?",
      reportId,
    });
    await expect(
      dispatchComposerAgentMessage({
        client: {
          sendAgentMessage: initialSend,
          supportsAgentReportReplyReceipt: () => true,
          uploadFile: vi.fn(),
        },
        agentId: MAIN_AGENT_ID,
        text: "Proceed",
        attachments: [quote],
        clientMessageId: "cmsg-reload-absent",
        reportResolutionScope: {
          serverId: SERVER_ID,
          workspaceId: WORKSPACE_ID,
          mainAgentId: MAIN_AGENT_ID,
        },
        encodeImages: async () => [],
        submission: createMessageSubmissionWriter(SERVER_ID),
      }),
    ).rejects.toThrow("Rejected by daemon");
    const sentAttemptId = initialSend.mock.calls[0]?.[2]?.reportReplyAttemptId as string;
    expect(sentAttemptId).toBeTruthy();
    await useSubagentReportsStore.getState().waitForPersistence();

    // Simulate reload from persisted storage.
    const persistedBeforeReload = await AsyncStorage.getItem("subagent-reports-resolution");
    expect(persistedBeforeReload).not.toBeNull();
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
    await AsyncStorage.setItem("subagent-reports-resolution", persistedBeforeReload!);
    await useSubagentReportsStore.persist.rehydrate();
    await useSubagentReportsStore.getState().waitForPersistence();

    const postReloadSend = vi.fn();
    const getAgentReportReplyOutcome = vi.fn().mockResolvedValue("absent" as const);
    const runtime = getHostRuntimeStore();
    const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
    const onlineSnapshot = {
      connectionStatus: "online",
      clientGeneration: 3,
      connectionEpoch: 1,
      client: {
        sendAgentMessage: postReloadSend,
        supportsAgentReportReplyReceipt: () => true,
        getAgentReportReplyOutcome,
      },
    } as unknown as HostRuntimeSnapshot;
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === SERVER_ID ? onlineSnapshot : originalGetSnapshot(id),
    );

    container.style.width = "1280px";
    container.style.height = "640px";
    container.style.display = "flex";
    container.style.flexDirection = "column";
    await renderHarness(
      <StreamHost client={queryClient} paneFocus={paneFocus}>
        <RetainedPanel active>
          <View style={STREAM_BOX_1280}>
            <AgentStreamView
              agentId={MAIN_AGENT_ID}
              serverId={SERVER_ID}
              context={AGENT_CONTEXT}
              streamItems={streamItems}
              streamHead={EMPTY_STREAM_HEAD}
              pendingPermissions={NO_PERMISSIONS}
              turnPresentation={TURN_PRESENTATION}
              isMainControl={false}
              subagentReportsConfig={LEGACY_MAIN_REPORTS_CONFIG}
            />
          </View>
        </RetainedPanel>
      </StreamHost>,
    );

    await expandWideReportsRail();
    await vi.waitFor(
      () => {
        expect(getAgentReportReplyOutcome.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
        expect(
          queryByTestId(container, `subagent-report-accent-${reportId}`)?.getAttribute(
            "data-warning",
          ),
        ).toBe("true");
      },
      { timeout: 3_000 },
    );
    expect(getAgentReportReplyOutcome.mock.calls[0]).toEqual([
      MAIN_AGENT_ID,
      "cmsg-reload-absent",
      reportId,
      sentAttemptId,
    ]);
    expect(postReloadSend).not.toHaveBeenCalled();
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();
    // Pending intent MUST NOT be deleted on absent; it must survive across reloads.
    expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[SCOPE_KEY]).toEqual([
      {
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        targetAgentId: MAIN_AGENT_ID,
        clientMessageId: "cmsg-reload-absent",
        reportId,
        attemptId: sentAttemptId,
      },
    ]);

    // Leaving/unmounting cancels scheduled backoff timers immediately.
    await renderHarness(<View />);
    const callsAfterUnmount = getAgentReportReplyOutcome.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(getAgentReportReplyOutcome.mock.calls.length).toBe(callsAfterUnmount);
  });

  it("P1 #5/#6 (capped backoff past 9s + pause/unmount stop + attemptId-scoped queue cleanup): recovers after >9s at 30s cap without concurrency, stops when inactive/unmounted, and only drops matching attemptId queued replies", async () => {
    seedSession({ subagentReportKinds: true });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });

    const slowReportItem = makeReportCall({
      id: "slow-accept-row",
      sourceMessageId: "slow-accept-msg",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Approve long-running backend save?",
      createdAt: "2026-12-03T10:00:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
      epoch: "ep-p12-slow",
      seq: 1,
    });
    const slowReportId = streamReportId("slow-accept-row");

    const leaveReportItem = makeReportCall({
      id: "leave-stop-row",
      sourceMessageId: "leave-stop-msg",
      reportKind: "confirmation",
      senderId: "sub-2",
      senderTitle: "Infra Worker",
      text: "Approve pending leave check?",
      createdAt: "2026-12-03T10:01:00.000Z",
      lastActiveAt: "2026-12-03T10:06:00.000Z",
      epoch: "ep-p12-slow",
      seq: 2,
    });
    const leaveReportId = streamReportId("leave-stop-row");

    const matchQueueReportItem = makeReportCall({
      id: "match-queue-row",
      sourceMessageId: "match-queue-msg",
      reportKind: "confirmation",
      senderId: "sub-3",
      senderTitle: "Release Worker",
      text: "Approve matching attempt cleanup?",
      createdAt: "2026-12-03T10:02:00.000Z",
      lastActiveAt: "2026-12-03T10:07:00.000Z",
      epoch: "ep-p12-slow",
      seq: 3,
    });
    const matchQueueReportId = streamReportId("match-queue-row");

    const scope = { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, mainAgentId: MAIN_AGENT_ID };
    const slowIntent = {
      ...scope,
      targetAgentId: MAIN_AGENT_ID,
      clientMessageId: "cmsg-slow-attempt",
      reportId: slowReportId,
      attemptId: "attempt-old-slow",
    };
    const matchQueueIntent = {
      ...scope,
      targetAgentId: MAIN_AGENT_ID,
      clientMessageId: "cmsg-match-queue",
      reportId: matchQueueReportId,
      attemptId: "attempt-match-queue",
    };

    // Seed two uncertain queued items:
    // 1. Same clientMessageId + reportId as slowIntent, but holding a NEWER attemptId -> MUST NOT be cleared when attempt-old-slow confirms.
    // 2. Exact matching attemptId as matchQueueIntent -> MUST be cleared when attempt-match-queue confirms.
    useSessionStore.getState().setQueuedMessages(
      SERVER_ID,
      () =>
        new Map([
          [
            MAIN_AGENT_ID,
            [
              {
                id: slowIntent.clientMessageId,
                text: "Manual retry draft with newer attempt",
                attachments: [],
                reportResolutionScope: scope,
                reportReplyUncertainty: {
                  ...slowIntent,
                  attemptId: "attempt-newer-different",
                },
              },
              {
                id: matchQueueIntent.clientMessageId,
                text: "Matching attempt queued reply",
                attachments: [],
                reportResolutionScope: scope,
                reportReplyUncertainty: matchQueueIntent,
              },
            ],
          ],
        ]),
    );

    // Persist intents with real timers before switching to fake timers.
    await useSubagentReportsStore.getState().persistPendingReportReply(slowIntent);
    await useSubagentReportsStore.getState().persistPendingReportReply(matchQueueIntent);
    await useSubagentReportsStore.getState().waitForPersistence();

    const postReloadSend = vi.fn();
    let slowCallCount = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    const getAgentReportReplyOutcome = vi.fn(
      async (
        _agentId: string,
        messageId: string,
        _reportReplyId: string,
        _attemptId: string,
      ): Promise<"accepted" | "unknown" | "absent"> => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          if (messageId === matchQueueIntent.clientMessageId) {
            return "accepted";
          }
          if (messageId === slowIntent.clientMessageId) {
            slowCallCount += 1;
            // Calls 1..7 cover t=0, 150, 550, 1550, 4050, 9050, 24050ms (> old 9s cutoff);
            // Call 8 at t=54050ms (30s capped interval) finally returns "accepted".
            if (slowCallCount <= 6) return "absent";
            if (slowCallCount === 7) return "unknown";
            return "accepted";
          }
          return "absent";
        } finally {
          inFlight -= 1;
        }
      },
    );

    const runtime = getHostRuntimeStore();
    const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
    const onlineSnapshot = {
      connectionStatus: "online",
      clientGeneration: 4,
      connectionEpoch: 1,
      client: {
        sendAgentMessage: postReloadSend,
        supportsAgentReportReplyReceipt: () => true,
        getAgentReportReplyOutcome,
      },
    } as unknown as HostRuntimeSnapshot;
    vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
      id === SERVER_ID ? onlineSnapshot : originalGetSnapshot(id),
    );

    const streamItems: StreamItem[] = [slowReportItem, leaveReportItem, matchQueueReportItem];
    container.style.width = "1280px";
    container.style.height = "640px";
    container.style.display = "flex";
    container.style.flexDirection = "column";

    const renderView = (active: boolean) =>
      renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active={active}>
            <View style={STREAM_BOX_1280}>
              <AgentStreamView
                agentId={MAIN_AGENT_ID}
                serverId={SERVER_ID}
                context={AGENT_CONTEXT}
                streamItems={streamItems}
                streamHead={EMPTY_STREAM_HEAD}
                pendingPermissions={NO_PERMISSIONS}
                turnPresentation={TURN_PRESENTATION}
                isMainControl={false}
                subagentReportsConfig={LEGACY_MAIN_REPORTS_CONFIG}
              />
            </View>
          </RetainedPanel>
        </StreamHost>,
      );

    vi.useFakeTimers();
    try {
      await renderView(true);
      await expandWideReportsRail();
      await vi.advanceTimersByTimeAsync(0);

      // matchQueueIntent confirms immediately and removes ONLY its matching attemptId queue item.
      expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
        [matchQueueReportId]: true,
      });
      expect(
        useSessionStore
          .getState()
          .sessions[SERVER_ID]?.queuedMessages.get(MAIN_AGENT_ID)
          ?.map((item) => item.id),
      ).toEqual([slowIntent.clientMessageId]);

      // Advance past the old ~9s window (10s total): 6 calls completed (0, 150, 550, 1550, 4050, 9050ms),
      // still unconfirmed -> warning stays active and pending remains persisted.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(slowCallCount).toBe(6);
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      expect(
        queryByTestId(container, `subagent-report-accent-${slowReportId}`)?.getAttribute(
          "data-warning",
        ),
      ).toBe("true");
      expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[SCOPE_KEY]).toEqual([
        slowIntent,
      ]);

      // Advance +15s (25s total): 7th call fires at 24_050ms ("unknown"), still unconfirmed.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(slowCallCount).toBe(7);
      expect(
        useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]?.[slowReportId],
      ).toBeUndefined();

      // Advance +30s (55s total): 8th call fires at 54_050ms (capped 30s interval) -> "accepted"!
      await vi.advanceTimersByTimeAsync(30_000);
      expect(slowCallCount).toBe(8);
      expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
        [matchQueueReportId]: true,
        [slowReportId]: true,
      });
      expect(queryByTestId(document.body, `subagent-report-jump-${slowReportId}`)).toBeNull();
      expect(
        useSubagentReportsStore.getState().pendingReportRepliesByScope[SCOPE_KEY],
      ).toBeUndefined();

      // Confirming attempt-old-slow MUST NOT clear the queued entry carrying attempt-newer-different!
      expect(
        useSessionStore
          .getState()
          .sessions[SERVER_ID]?.queuedMessages.get(MAIN_AGENT_ID)
          ?.map((item) => ({
            id: item.id,
            attemptId: item.reportReplyUncertainty?.attemptId,
          })),
      ).toEqual([
        {
          id: slowIntent.clientMessageId,
          attemptId: "attempt-newer-different",
        },
      ]);
      expect(maxConcurrent).toBe(1);
      expect(postReloadSend).not.toHaveBeenCalled();

      // Now add a permanently absent intent and verify leaving the retained panel / unmounting stops polling cleanly.
      const leaveIntent = {
        ...scope,
        targetAgentId: MAIN_AGENT_ID,
        clientMessageId: "cmsg-leave-stop",
        reportId: leaveReportId,
        attemptId: "attempt-leave-stop",
      };
      useSubagentReportsStore.getState().recordPendingReportReply(leaveIntent);
      await vi.advanceTimersByTimeAsync(1_000);
      const callsWhileActive = getAgentReportReplyOutcome.mock.calls.length;
      expect(callsWhileActive).toBeGreaterThan(9);

      // Hide/leave retained panel -> 0 further queries even across 90s!
      await renderView(false);
      const callsAfterInactive = getAgentReportReplyOutcome.mock.calls.length;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(getAgentReportReplyOutcome.mock.calls.length).toBe(callsAfterInactive);

      // Unmount completely -> still 0 further queries across another 90s!
      await renderHarness(<View />);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(getAgentReportReplyOutcome.mock.calls.length).toBe(callsAfterInactive);
      expect(postReloadSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1 #2: Timeline active view locates unloaded correlated reports in Timeline history and preserves legacy no-topic Main Control", async () => {
    seedSession({
      subagentReportKinds: true,
      workspaceTopicThreads: true,
      workspaceTopicReadState: true,
      agentTimelineLocate: true,
    });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });
    const topicKey = "msg:root-nav-1";
    const sharedOldSourceMessageId = "shared-old-nav-msg";

    const corrLoaded = JSON.stringify([SERVER_ID, "sub-1", "corr-nav-loaded"]);
    const corrSibling = JSON.stringify([SERVER_ID, "sub-1", "corr-nav-sibling"]);
    const corrOlder = JSON.stringify([SERVER_ID, "sub-1", "corr-nav-older"]);
    const corrMissing = JSON.stringify([SERVER_ID, "sub-1", "corr-nav-missing"]);

    const loadedId = buildCanonicalSubagentReportId({ reportCorrelationId: corrLoaded })!;
    const olderId = buildCanonicalSubagentReportId({ reportCorrelationId: corrOlder })!;
    const missingId = buildCanonicalSubagentReportId({ reportCorrelationId: corrMissing })!;
    const topicOnlyId = threadReportId("entry-topic-only-nav");

    const olderPageItems: StreamItem[] = [
      {
        kind: "user_message",
        id: "root-nav-item-1",
        messageId: "root-nav-1",
        text: "Investigate Timeline navigation for unloaded dual-written reports",
        timestamp: new Date("2026-12-03T10:00:00.000Z"),
        timelineCursor: { epoch: "ep-nav", seq: 1 },
      },
      makeReportCall({
        id: "stream-dual-older",
        sourceMessageId: sharedOldSourceMessageId,
        reportKind: "confirmation",
        reportCorrelationId: corrOlder,
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Report to parent (completed):\n\nOlder page dual-written confirmation",
        createdAt: "2026-12-03T10:01:00.000Z",
        lastActiveAt: "2026-12-03T10:02:00.000Z",
        topicKey,
        rootMessageId: "root-nav-1",
        epoch: "ep-nav",
        seq: 3,
      }),
    ];

    // Keep enough height in the currently loaded page so the live tail sits below the viewport
    // top threshold and does not auto-prefetch older history on initial mount.
    const fillerItems: StreamItem[] = Array.from({ length: 14 }, (_, index) =>
      makeHumanReply({
        id: `filler-nav-${index + 1}`,
        text: `Recent Timeline turn ${index + 1}\nLine 2 of recent turn ${index + 1}\nLine 3 of recent turn ${index + 1}`,
        timestampIso: `2026-12-03T10:08:${String(10 + index).padStart(2, "0")}.000Z`,
        epoch: "ep-nav",
        seq: 12 + index,
      }),
    );

    const initialLoadedItems: StreamItem[] = [
      // Unrelated sibling sharing the exact same old sourceMessageId and sender, with a DIFFERENT
      // reportCorrelationId — must NEVER be guessed/highlighted for corrOlder, corrMissing, or topicOnly!
      makeReportCall({
        id: "stream-sibling-shared-old",
        sourceMessageId: sharedOldSourceMessageId,
        reportKind: "finding",
        reportCorrelationId: corrSibling,
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Report to parent (completed):\n\nSibling finding sharing old sourceMessageId",
        createdAt: "2026-12-03T10:05:00.000Z",
        lastActiveAt: "2026-12-03T10:06:00.000Z",
        topicKey,
        rootMessageId: "root-nav-1",
        epoch: "ep-nav",
        seq: 10,
      }),
      makeReportCall({
        id: "stream-dual-loaded",
        sourceMessageId: corrLoaded,
        reportKind: "proposal",
        reportCorrelationId: corrLoaded,
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Report to parent (completed):\n\nAlready-loaded Timeline proposal",
        createdAt: "2026-12-03T10:07:00.000Z",
        lastActiveAt: "2026-12-03T10:08:00.000Z",
        topicKey,
        rootMessageId: "root-nav-1",
        epoch: "ep-nav",
        seq: 11,
      }),
      ...fillerItems,
    ];

    const threadEntries: TopicThreadEntry[] = [
      {
        entryId: "entry-dual-older",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey,
        rootMessageId: "root-nav-1",
        seq: 2,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        reportKind: "confirmation",
        reportCorrelationId: corrOlder,
        authorAgentId: "sub-1",
        sourceServerId: SERVER_ID,
        authorTitle: "Schema Worker",
        sourceMessageId: sharedOldSourceMessageId,
        reportCreatedAt: "2026-12-03T10:01:00.000Z",
        reportLastActiveAt: "2026-12-03T10:02:00.000Z",
        text: "Older page dual-written confirmation",
        status: "completed",
        createdAt: "2026-12-03T10:02:00.000Z",
        updatedAt: "2026-12-03T10:02:00.000Z",
      },
      {
        entryId: "entry-dual-missing",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "msg:root-nav-missing",
        rootMessageId: "root-nav-missing",
        seq: 3,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        reportKind: "confirmation",
        reportCorrelationId: corrMissing,
        authorAgentId: "sub-1",
        sourceServerId: SERVER_ID,
        authorTitle: "Schema Worker",
        sourceMessageId: sharedOldSourceMessageId,
        reportCreatedAt: "2026-12-03T10:03:00.000Z",
        reportLastActiveAt: "2026-12-03T10:04:00.000Z",
        text: "Unlocated dual-written confirmation",
        status: "completed",
        createdAt: "2026-12-03T10:04:00.000Z",
        updatedAt: "2026-12-03T10:04:00.000Z",
      },
      {
        entryId: "entry-dual-loaded",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey,
        rootMessageId: "root-nav-1",
        seq: 4,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        reportKind: "proposal",
        reportCorrelationId: corrLoaded,
        authorAgentId: "sub-1",
        sourceServerId: SERVER_ID,
        authorTitle: "Schema Worker",
        sourceMessageId: corrLoaded,
        reportCreatedAt: "2026-12-03T10:07:00.000Z",
        reportLastActiveAt: "2026-12-03T10:08:00.000Z",
        text: "Already-loaded Timeline proposal",
        status: "completed",
        createdAt: "2026-12-03T10:08:00.000Z",
        updatedAt: "2026-12-03T10:08:00.000Z",
      },
      // True Topic-only report (no reportCorrelationId, never written to Timeline), intentionally
      // sharing sharedOldSourceMessageId to verify it never guesses old IDs in Timeline.
      {
        entryId: "entry-topic-only-nav",
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey,
        rootMessageId: "root-nav-1",
        seq: 5,
        role: "agent_reply",
        origin: "subagent_report",
        routedAgentId: MAIN_AGENT_ID,
        reportKind: "confirmation",
        authorAgentId: "sub-1",
        sourceServerId: SERVER_ID,
        authorTitle: "Schema Worker",
        sourceMessageId: sharedOldSourceMessageId,
        reportCreatedAt: "2026-12-03T10:09:00.000Z",
        reportLastActiveAt: "2026-12-03T10:10:00.000Z",
        text: "True Topic-only confirmation",
        status: "completed",
        createdAt: "2026-12-03T10:10:00.000Z",
        updatedAt: "2026-12-03T10:10:00.000Z",
      },
    ];

    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID),
      threadEntries,
    );

    const locateAgentTimeline = vi.fn(async (req: { reportCorrelationId?: string }) => {
      if (req.reportCorrelationId === corrOlder) {
        return {
          epoch: "ep-nav",
          anchor: {
            seq: 1,
            kind: "user_question" as const,
            messageId: "root-nav-1",
          },
        };
      }
      return { epoch: "ep-nav", anchor: null };
    });

    const stubClient = {
      subscribeConnectionStatus: () => () => {},
      on: () => () => {},
      locateAgentTimeline,
    } as never;
    const runtime = getHostRuntimeStore();
    const originalGetClient = runtime.getClient.bind(runtime);
    const clientSpy = vi
      .spyOn(runtime, "getClient")
      .mockImplementation((id) => (id === SERVER_ID ? stubClient : originalGetClient(id)));

    const setTimelineSessionState = (input: {
      items: StreamItem[];
      startSeq: number;
      endSeq: number;
      hasOlder: boolean;
    }) => {
      const current = useSessionStore.getState().sessions[SERVER_ID]!;
      useSessionStore.setState({
        sessions: {
          ...useSessionStore.getState().sessions,
          [SERVER_ID]: {
            ...current,
            client: (current.client ?? stubClient) as never,
            agentStreamTail: new Map([[MAIN_AGENT_ID, input.items]]),
            agentAuthoritativeHistoryApplied: new Map([[MAIN_AGENT_ID, true]]),
            agentTimelineCursor: new Map([
              [MAIN_AGENT_ID, { epoch: "ep-nav", startSeq: input.startSeq, endSeq: input.endSeq }],
            ]),
            agentTimelineHasOlder: new Map([[MAIN_AGENT_ID, input.hasOlder]]),
          },
        },
      });
    };

    setTimelineSessionState({
      items: initialLoadedItems,
      startSeq: 10,
      endSeq: 25,
      hasOlder: true,
    });

    const fetchTimelineSpy = vi
      .spyOn(getHostRuntimeStore(), "fetchAgentTimeline")
      .mockImplementation(async (_serverId, _agentId, request, options) => {
        const candidate = {
          agentId: MAIN_AGENT_ID,
          epoch: "ep-nav",
          direction: request?.direction ?? "before",
          entries: [
            {
              seqStart: 1,
              seqEnd: 1,
              item: { type: "user_message" },
            },
          ],
          startSeq: 1,
          endSeq: 25,
          hasOlder: false,
          hasNewer: false,
          reset: false,
        };
        const shouldApply = options?.canApply ? options.canApply(candidate as never) : true;
        if (request?.direction === "before" && shouldApply) {
          setTimelineSessionState({
            items: [...olderPageItems, ...initialLoadedItems],
            startSeq: 1,
            endSeq: 25,
            hasOlder: false,
          });
        }
        return candidate as never;
      });

    // Mirrors AgentPanel / AgentStreamSection production Timeline stream from `useSessionStore.agentStreamTail`.
    function ProductionTimelineStream({ workspaceHasTopic }: { workspaceHasTopic: boolean }) {
      const streamItems = useSessionStore(
        (state) =>
          state.sessions[SERVER_ID]?.agentStreamTail.get(MAIN_AGENT_ID) ?? EMPTY_STREAM_HEAD,
      );
      return (
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View style={STREAM_BOX_1280} testID="active-view-timeline">
              <AgentStreamView
                agentId={MAIN_AGENT_ID}
                serverId={SERVER_ID}
                context={AGENT_CONTEXT}
                streamItems={streamItems}
                streamHead={EMPTY_STREAM_HEAD}
                pendingPermissions={NO_PERMISSIONS}
                turnPresentation={TURN_PRESENTATION}
                subagentReportsConfig={
                  workspaceHasTopic ? TOPIC_MAIN_REPORTS_CONFIG : LEGACY_MAIN_REPORTS_CONFIG
                }
              />
            </View>
          </RetainedPanel>
        </StreamHost>
      );
    }

    try {
      container.style.width = "1280px";
      container.style.height = "640px";
      container.style.display = "flex";
      container.style.flexDirection = "column";
      await renderHarness(<ProductionTimelineStream workspaceHasTopic />);

      await vi.waitFor(() => {
        expect(queryByTestId(container, "active-view-timeline")).not.toBeNull();
        expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
          totalCount: 5,
          canDockWideRail: true,
          isWideRailDocked: false,
        });
        expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
      });
      await expandWideReportsRail();
      await vi.waitFor(() => {
        expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
          totalCount: 5,
          isWideRailDocked: true,
        });
        expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      });
      expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();

      // 1. Same-view already-loaded jump from docked left rail: stays in Timeline, no remote fetch, highlights exact row.
      await vi.waitFor(() => {
        expect(queryByTestId(container, `subagent-report-jump-${olderId}`)).not.toBeNull();
        expect(queryByTestId(container, `subagent-report-jump-${missingId}`)).not.toBeNull();
        expect(queryByTestId(container, `subagent-report-jump-${topicOnlyId}`)).not.toBeNull();
      });
      await clickTestIdElement("subagent-reports-tab-conclusions");
      await vi.waitFor(() => {
        expect(queryByTestId(container, `subagent-report-jump-${loadedId}`)).not.toBeNull();
      });
      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${loadedId}`)!.click();
      });
      await vi.waitFor(() => {
        expect(
          container
            .querySelector('[data-testid="timeline-subagent-report-stream-dual-loaded"]')
            ?.getAttribute("data-subagent-report-highlighted"),
        ).toBe("true");
      });
      expect(fetchTimelineSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      await clickTestIdElement("subagent-reports-tab-confirmations");

      // 2. Dual-written report whose Timeline copy is on an unloaded older history page (directory
      // only sees Topic copy): a failed history fetch keeps warning active for retry; retry lands
      // on the exact located Timeline anchor.
      const failedHistory = Promise.withResolvers<never>();
      fetchTimelineSpy.mockImplementationOnce(() => failedHistory.promise);
      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${olderId}`)!.click();
      });
      await vi.waitFor(() => {
        expect(fetchTimelineSpy).toHaveBeenCalledTimes(1);
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      await act(async () => {
        failedHistory.reject(new Error("History fetch failed"));
      });
      expect(
        queryByTestId(container, `subagent-report-accent-${olderId}`)?.getAttribute("data-warning"),
      ).toBe("true");
      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${olderId}`)!.click();
      });
      await vi.waitFor(() => {
        expect(fetchTimelineSpy).toHaveBeenCalledTimes(2);
        expect(
          container.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
        ).toContain("Investigate Timeline navigation for unloaded dual-written reports");
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      expect(fetchTimelineSpy.mock.calls[1]?.[2]).toMatchObject({
        direction: "before",
        cursor: { epoch: "ep-nav", seq: 2 },
      });
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-stream-sibling-shared-old"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBeNull();

      // 3. Correlated dual-written report with no Timeline anchor returned by locate:
      // safely stays in Timeline, never hijacks sibling sharing old ID,
      // AND keeps confirmation warning intact because the target is unreachable!
      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${missingId}`)!.click();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      expect(
        queryByTestId(container, `subagent-report-accent-${missingId}`)?.getAttribute(
          "data-warning",
        ),
      ).toBe("true");
      expect(
        useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[missingId],
      ).toBeUndefined();
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-stream-sibling-shared-old"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBeNull();
      expect(fetchTimelineSpy).toHaveBeenCalledTimes(2);

      // 4. Legacy Main Control workspace without Topic (`workspaceHasTopic: false`):
      // stays strictly in Timeline, supports loaded Timeline jumps, and ignores Topic entries.
      const legacyReportItem = makeReportCall({
        id: "stream-legacy-no-topic",
        sourceMessageId: "legacy-no-topic-msg",
        reportKind: "confirmation",
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Legacy no-topic Main Control confirmation",
        createdAt: "2026-12-03T10:15:00.000Z",
        lastActiveAt: "2026-12-03T10:16:00.000Z",
        epoch: "ep-nav",
        seq: 20,
      });
      const legacyNoTopicId = streamReportId("stream-legacy-no-topic");
      setTimelineSessionState({
        items: [legacyReportItem],
        startSeq: 20,
        endSeq: 20,
        hasOlder: false,
      });
      await renderHarness(<ProductionTimelineStream workspaceHasTopic={false} />);

      await vi.waitFor(() => {
        expect(queryByTestId(container, "active-view-timeline")).not.toBeNull();
        expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
        expect(queryByTestId(container, `subagent-report-jump-${legacyNoTopicId}`)).not.toBeNull();
      });
      // Topic entries are never projected in a legacy no-topic Main Control workspace.
      expect(queryByTestId(container, `subagent-report-jump-${topicOnlyId}`)).toBeNull();

      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${legacyNoTopicId}`)!.click();
      });
      await vi.waitFor(() => {
        expect(
          container
            .querySelector('[data-testid="timeline-subagent-report-stream-legacy-no-topic"]')
            ?.getAttribute("data-subagent-report-highlighted"),
        ).toBe("true");
      });
    } finally {
      fetchTimelineSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it("docks left rail by default across laptop 1120px and ultra-wide 1440px in Timeline and Topics with zero overlap, falls back to overflow drawer at 760px, hides on empty reports, and opens subagent via ↗", async () => {
    seedSession({
      subagentReportKinds: true,
      workspaceTopicThreads: true,
      workspaceTopicReadState: true,
    });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });
    const topicKey = "msg:root-p14-1";
    const corrA = JSON.stringify([SERVER_ID, "sub-1", "corr-p14-a"]);
    const reportIdA = buildCanonicalSubagentReportId({ reportCorrelationId: corrA })!;
    const rootItem: StreamItem = {
      kind: "user_message",
      id: "root-p14-item",
      messageId: "root-p14-1",
      text: "Verify desktop docked report directory and narrow drawer fallback",
      timestamp: new Date("2026-12-03T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-p14", seq: 1 },
    };
    const streamReport = makeReportCall({
      id: "stream-p14-a",
      sourceMessageId: corrA,
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Approve docked rail confirmation",
      createdAt: "2026-12-03T10:01:00.000Z",
      lastActiveAt: "2026-12-03T10:02:00.000Z",
      topicKey,
      rootMessageId: "root-p14-1",
      epoch: "ep-p14",
      seq: 2,
    });
    // Legacy history report with server-backfilled reportKind and no reportCorrelationId/reportCreatedAt.
    const legacyBackfilledReport: ToolCallItem = {
      kind: "tool_call",
      id: "stream-p14-legacy",
      timestamp: new Date("2026-12-03T09:55:00.000Z"),
      timelineCursor: { epoch: "ep-p14", seq: 0 },
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          name: "agent_message",
          callId: "paseo-agent-message:legacy-backfilled-1",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Legacy finding summary", icon: "bot" },
          agentMessage: {
            event: "message",
            sender: { id: "sub-1", title: "Schema Worker" },
            text: "Legacy finding summary",
            reportStatus: "completed",
            reportKind: "finding",
          },
        },
      },
    };
    const legacyReportId = streamReportId("stream-p14-legacy");
    const threadReport: TopicThreadEntry = {
      entryId: "thread-p14-a",
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey,
      rootMessageId: "root-p14-1",
      seq: 2,
      role: "agent_reply",
      origin: "subagent_report",
      routedAgentId: MAIN_AGENT_ID,
      reportKind: "confirmation",
      reportCorrelationId: corrA,
      authorAgentId: "sub-1",
      sourceServerId: SERVER_ID,
      authorTitle: "Schema Worker",
      sourceMessageId: corrA,
      reportCreatedAt: "2026-12-03T10:01:00.000Z",
      reportLastActiveAt: "2026-12-03T10:02:00.000Z",
      text: "Approve docked rail confirmation",
      status: "completed",
      createdAt: "2026-12-03T10:02:00.000Z",
      updatedAt: "2026-12-03T10:02:00.000Z",
    };

    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID),
      [threadReport],
    );

    const streamItems: StreamItem[] = [legacyBackfilledReport, rootItem, streamReport];

    const renderDesktopSurface = async (
      mode: "timeline" | "legacy-no-topic",
      width: 760 | 1120 | 1280 | 1440,
      items: StreamItem[] = streamItems,
    ) => {
      container.style.width = `${width}px`;
      container.style.height = "684px";
      container.style.display = "flex";
      container.style.flexDirection = "column";
      const surfaceStyle = DESKTOP_P14_SURFACE_BY_WIDTH[width];
      await renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View style={surfaceStyle}>
              <View style={DESKTOP_P14_HEADER_STYLE} testID="p14-desktop-header">
                <WorkspaceHeaderMenuDesktop
                  currentBranchName={null}
                  showWorkspaceSetup={false}
                  importAgentDisabled
                  copyPathDisabled
                  onOpenImportSheet={NOOP_MENU_ACTION}
                  onCopyWorkspacePath={NOOP_MENU_ACTION}
                  onCopyBranchName={NOOP_MENU_ACTION}
                  onOpenSetupTab={NOOP_MENU_ACTION}
                  reportDirectoryScope={DESKTOP_P14_REPORT_SCOPE}
                />
              </View>
              <View style={DESKTOP_P14_BODY_STYLE}>
                <AgentStreamView
                  agentId={MAIN_AGENT_ID}
                  serverId={SERVER_ID}
                  context={AGENT_CONTEXT}
                  streamItems={items}
                  streamHead={EMPTY_STREAM_HEAD}
                  pendingPermissions={NO_PERMISSIONS}
                  turnPresentation={TURN_PRESENTATION}
                  subagentReportsConfig={
                    mode === "legacy-no-topic"
                      ? LEGACY_MAIN_REPORTS_CONFIG
                      : TOPIC_MAIN_REPORTS_CONFIG
                  }
                />
              </View>
            </View>
          </RetainedPanel>
        </StreamHost>,
      );
    };

    // 1. Laptop wide 1120px Timeline: collapsed by default (zero persistent middle sidebar),
    // overflow menu (`⋯ → 汇报目录 (N)`) expands the wide 2-tab rail on demand with zero overlap,
    // includes server-backfilled legacy report, supports jump, and opens subagent tab via ↗!
    await renderDesktopSurface("timeline", 1120);
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="timeline-subagent-report-stream-p14-a"]'),
      ).not.toBeNull();
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 2,
        canDockWideRail: true,
        isWideRailDocked: false,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    await act(async () => {
      queryByTestId(container, "workspace-header-menu-trigger")!.click();
    });
    await vi.waitFor(() => {
      expect(queryByTestId(document.body, "workspace-header-subagent-reports")).not.toBeNull();
    });
    await act(async () => {
      queryByTestId(document.body, "workspace-header-subagent-reports")!.click();
    });
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 2,
        isWideRailDocked: true,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
      expect(queryByTestId(container, `subagent-report-jump-${reportIdA}`)).not.toBeNull();
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    const timelineRailRect1120 = container
      .querySelector('[data-testid="subagent-reports-rail"]')!
      .getBoundingClientRect();
    const timelineRowRect1120 = container
      .querySelector('[data-testid="timeline-subagent-report-stream-p14-a"]')!
      .getBoundingClientRect();
    expect(timelineRailRect1120.right).toBeLessThan(timelineRowRect1120.left);
    // Overflow menu hides the redundant directory entry while the left rail is explicitly docked!
    await act(async () => {
      queryByTestId(container, "workspace-header-menu-trigger")!.click();
    });
    expect(queryByTestId(document.body, "workspace-header-subagent-reports")).toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    // Server-backfilled legacy finding appears under the Conclusions tab; return to Confirmations.
    await clickTestIdElement("subagent-reports-tab-conclusions");
    expect(queryByTestId(container, `subagent-report-jump-${legacyReportId}`)).not.toBeNull();
    await clickTestIdElement("subagent-reports-tab-confirmations");
    // Clicking report body jumps & highlights while keeping the docked rail visible!
    await act(async () => {
      queryByTestId(container, `subagent-report-jump-${reportIdA}`)!.click();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-testid="timeline-subagent-report-stream-p14-a"]')
          ?.getAttribute("data-subagent-report-highlighted"),
      ).toBe("true");
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    // Click ↗ in the docked rail to open the subagent tab directly.
    const openSubagentBtn = queryByTestId(container, `subagent-report-open-${reportIdA}`)!;
    expect(openSubagentBtn).not.toBeNull();
    await act(async () => {
      openSubagentBtn.focus();
      openSubagentBtn.click();
    });
    expect(openSubagentFromTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        targetServerId: SERVER_ID,
        targetAgentId: "sub-1",
        mainAgentId: MAIN_AGENT_ID,
        location: "main",
      }),
    );

    // 2. Ultra-wide 1440px Timeline view: keeps the persistent left rail docked with zero overlap
    // and includes legacy backfilled reports.
    await renderDesktopSurface("timeline", 1440);
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 2,
        isWideRailDocked: true,
      });
      expect(container.querySelector('[data-testid="subagent-reports-rail"]')).not.toBeNull();
    });
    const timelineRailRect1440 = container
      .querySelector('[data-testid="subagent-reports-rail"]')!
      .getBoundingClientRect();
    const timelineRowRect1440 = container
      .querySelector('[data-testid="timeline-subagent-report-stream-p14-a"]')!
      .getBoundingClientRect();
    expect(timelineRailRect1440.right).toBeLessThan(timelineRowRect1440.left);
    expect(queryByTestId(container, `subagent-report-jump-${reportIdA}`)).not.toBeNull();
    await clickTestIdElement("subagent-reports-tab-conclusions");
    expect(queryByTestId(container, `subagent-report-jump-${legacyReportId}`)).not.toBeNull();
    await clickTestIdElement("subagent-reports-tab-confirmations");

    // 3. Narrow 760px fallback: NO docked rail; `⋯ → 汇报目录 (N)` opens SubagentReportDrawer,
    // and close button closes it cleanly!
    await renderDesktopSurface("timeline", 760);
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 2,
        isWideRailDocked: false,
      });
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    await act(async () => {
      queryByTestId(container, "workspace-header-menu-trigger")!.click();
    });
    await vi.waitFor(() => {
      expect(queryByTestId(document.body, "workspace-header-subagent-reports")).not.toBeNull();
    });
    await act(async () => {
      queryByTestId(document.body, "workspace-header-subagent-reports")!.click();
    });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();
      expect(queryByTestId(document.body, `subagent-report-jump-${reportIdA}`)).not.toBeNull();
    });
    const drawerEl = document.body.querySelector(
      '[data-testid="subagent-reports-drawer"]',
    ) as HTMLElement;
    const closeLabel = i18n.t("common.actions.close");
    const closeBtn = drawerEl.querySelector(
      `[aria-label="${CSS.escape(closeLabel)}"]`,
    ) as HTMLElement | null;
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.click();
    });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).toBeNull();
    });

    // 4. Empty reports (total === 0) at wide 1280px renders ZERO rail placeholder.
    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID),
      [],
    );
    await renderDesktopSurface("legacy-no-topic", 1280, [rootItem]);
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 0,
        isWideRailDocked: false,
      });
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
    await renderDesktopSurface("timeline", 1280, [rootItem]);
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
        totalCount: 0,
        isWideRailDocked: false,
      });
    });
    expect(container.querySelector('[data-testid="subagent-reports-rail"]')).toBeNull();
  });

  it("B1: keeps narrow drawer and warning intact on unreachable jump and enforces multi-click race/cancellation guards", async () => {
    seedSession({ subagentReportKinds: true, workspaceTopicThreads: false });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);

    const identicalText = "Identical confirmation summary for B1 exact-ID landing";
    const untopicedReportA = makeReportCall({
      id: "stream-b1-untopiced-a",
      sourceMessageId: "b1-untopiced-msg-a",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: identicalText,
      createdAt: "2026-12-03T10:02:00.000Z",
      lastActiveAt: "2026-12-03T10:02:00.000Z",
      epoch: "ep-b1",
      seq: 2,
    });
    const untopicedReportB = makeReportCall({
      id: "stream-b1-untopiced-b",
      sourceMessageId: "b1-untopiced-msg-b",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: identicalText,
      createdAt: "2026-12-03T10:03:00.000Z",
      lastActiveAt: "2026-12-03T10:03:00.000Z",
      epoch: "ep-b1",
      seq: 3,
    });
    const untopicedAId = streamReportId("stream-b1-untopiced-a");
    const untopicedBId = streamReportId("stream-b1-untopiced-b");

    // 4. On narrow 760px drawer, unreachable jump (onJump returns false) keeps drawer open and confirmation warning intact;
    // multi-click race prevents superseded first jump from confirming or highlighting.
    recordedJumps.length = 0;
    rejectNextControlledJump = true;
    const controlledItems = [untopicedReportA, untopicedReportB];
    await renderHarness(
      <SubagentReportsHarness
        panelWidth={760}
        items={controlledItems}
        onJump={recordControlledJump}
      />,
    );
    await openReportsDrawer();
    await act(async () => {
      queryByTestId(document.body, `subagent-report-jump-${untopicedAId}`)!.click();
    });
    expect(document.body.querySelector('[data-testid="subagent-reports-drawer"]')).not.toBeNull();
    expect(
      queryByTestId(document.body, `subagent-report-accent-${untopicedAId}`)?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[untopicedAId],
    ).toBeUndefined();

    // Multi-click race: click A then click B before A lands -> stale A onLanded must not confirm or highlight A.
    rejectNextControlledJump = false;
    await act(async () => {
      queryByTestId(document.body, `subagent-report-jump-${untopicedAId}`)!.click();
    });
    await openReportsDrawer();
    await act(async () => {
      queryByTestId(document.body, `subagent-report-jump-${untopicedBId}`)!.click();
    });
    expect(recordedJumps).toHaveLength(2);
    await act(async () => {
      recordedJumps[0]?.onLanded();
    });
    expect(
      useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[untopicedAId],
    ).toBeUndefined();
    expect(
      queryByTestId(container, "stream-probe-stream-b1-untopiced-a")?.getAttribute(
        "data-highlighted",
      ),
    ).toBe("false");
  });

  it("hides raw subagent reports in Main Control linear timeline while keeping Main replies, directory jump-to-conclusion/prompt fallback, ↗ open, and search isolation", async () => {
    seedSession({ subagentReportKinds: true, workspaceTopicThreads: false });
    const searchTimelineMock = vi.fn(async ({ query }: { query: string }) => ({
      epoch: "ep-hide-tl",
      agentInteractionsHidden: true,
      locations: query.includes("HIDDEN_SUBAGENT_TOKEN_ALPHA")
        ? [{ seq: 3, role: "user" as const, count: 1 }]
        : [],
      nextCursor: null,
    }));
    const hostRuntime = getHostRuntimeStore();
    const originalGetClient = hostRuntime.getClient.bind(hostRuntime);
    const getClientSpy = vi
      .spyOn(hostRuntime, "getClient")
      .mockImplementation((id) =>
        id === SERVER_ID
          ? ({ searchAgentTimeline: searchTimelineMock } as never)
          : originalGetClient(id),
      );
    try {
      const session = useSessionStore.getState().sessions[SERVER_ID]!;
      session.agentTimelineCursor.set(MAIN_AGENT_ID, {
        epoch: "ep-hide-tl",
        startSeq: 1,
        endSeq: 7,
      });

      const prompt1: UserMessageItem = {
        kind: "user_message",
        id: "u-hide-1",
        messageId: "m-hide-1",
        turnId: "turn-hide-1",
        text: "请并行分析接口超时原因",
        timestamp: new Date("2026-12-04T09:00:00.000Z"),
        timelineCursor: { epoch: "ep-hide-tl", seq: 1 },
      };
      const dispatch1: StreamItem = {
        kind: "assistant_message",
        id: "a-dispatch-1",
        messageId: "m-dispatch-1",
        turnId: "turn-hide-1",
        text: "已分派两位专家并行排查，完成后立即汇总给你。",
        timestamp: new Date("2026-12-04T09:00:05.000Z"),
        timelineCursor: { epoch: "ep-hide-tl", seq: 2 },
      };
      const report1Finding = makeReportCall({
        id: "rep-hide-1-finding",
        sourceMessageId: "src-hide-1-finding",
        reportKind: "finding",
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Report to parent (completed): HIDDEN_SUBAGENT_TOKEN_ALPHA 详细排查日志",
        createdAt: "2026-12-04T09:00:10.000Z",
        lastActiveAt: "2026-12-04T09:00:10.000Z",
        rootMessageId: "m-hide-1",
        epoch: "ep-hide-tl",
        seq: 3,
      });
      report1Finding.turnId = "turn-hide-1";
      if (report1Finding.payload.source === "agent" && report1Finding.payload.data.agentMessage) {
        report1Finding.payload.data.agentMessage.reportStatus = "completed";
      }
      const report1Confirm = makeReportCall({
        id: "rep-hide-1-confirm",
        sourceMessageId: "src-hide-1-confirm",
        reportKind: "confirmation",
        senderId: "sub-2",
        senderTitle: "Infra Worker",
        text: "Report to parent (blocked): HIDDEN_SUBAGENT_TOKEN_BETA 是否调整网关超时？",
        createdAt: "2026-12-04T09:00:15.000Z",
        lastActiveAt: "2026-12-04T09:00:15.000Z",
        rootMessageId: "m-hide-1",
        epoch: "ep-hide-tl",
        seq: 4,
      });
      report1Confirm.turnId = "turn-hide-1";
      if (report1Confirm.payload.source === "agent" && report1Confirm.payload.data.agentMessage) {
        report1Confirm.payload.data.agentMessage.reportStatus = "blocked";
      }
      const mainFinal1: StreamItem = {
        kind: "assistant_message",
        id: "a-final-1",
        messageId: "m-final-1",
        turnId: "turn-hide-1",
        text: "主控最终翻译结论：根因是网关读超时仅 5 秒，建议调至 30 秒。",
        timestamp: new Date("2026-12-04T09:00:20.000Z"),
        timelineCursor: { epoch: "ep-hide-tl", seq: 5 },
      };
      const prompt2: UserMessageItem = {
        kind: "user_message",
        id: "u-hide-2",
        messageId: "m-hide-2",
        turnId: "turn-hide-2",
        text: "第二轮问题：请确认数据库迁移窗口",
        timestamp: new Date("2026-12-04T09:01:00.000Z"),
        timelineCursor: { epoch: "ep-hide-tl", seq: 6 },
      };
      const report2Pending = makeReportCall({
        id: "rep-hide-2-pending",
        sourceMessageId: "src-hide-2-pending",
        reportKind: "confirmation",
        senderId: "sub-1",
        senderTitle: "Schema Worker",
        text: "Report to parent (blocked): HIDDEN_SUBAGENT_TOKEN_GAMMA 需要批准停机窗口",
        createdAt: "2026-12-04T09:01:10.000Z",
        lastActiveAt: "2026-12-04T09:01:10.000Z",
        rootMessageId: "m-hide-2",
        epoch: "ep-hide-tl",
        seq: 7,
      });
      report2Pending.turnId = "turn-hide-2";
      if (report2Pending.payload.source === "agent" && report2Pending.payload.data.agentMessage) {
        report2Pending.payload.data.agentMessage.reportStatus = "blocked";
      }

      const items: StreamItem[] = [
        prompt1,
        dispatch1,
        report1Finding,
        report1Confirm,
        mainFinal1,
        prompt2,
        report2Pending,
      ];
      const findingId = streamReportId("rep-hide-1-finding");
      const confirm1Id = streamReportId("rep-hide-1-confirm");
      const confirm2Id = streamReportId("rep-hide-2-pending");
      const paneFocus = createPaneFocusContextValue({
        isWorkspaceFocused: true,
        isPaneFocused: true,
      });

      await renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View style={STREAM_BOX_1280}>
              <AgentStreamView
                agentId={MAIN_AGENT_ID}
                serverId={SERVER_ID}
                context={AGENT_CONTEXT}
                streamItems={items}
                streamHead={EMPTY_STREAM_HEAD}
                pendingPermissions={NO_PERMISSIONS}
                turnPresentation={TURN_PRESENTATION}
                isMainControl
                hideSubagentReportsInStream
                subagentReportsConfig={FOCUSED_SUBAGENT_REPORTS_CONFIG}
              />
            </View>
          </RetainedPanel>
        </StreamHost>,
      );

      // Directory starts collapsed with no persistent rail while raw reports are hidden in stream.
      await expect
        .poll(() => useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]?.totalCount)
        .toBe(3);
      expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
      await expandWideReportsRail();
      await expect.poll(() => queryByTestId(container, "subagent-reports-rail")).not.toBeNull();

      // Stream completely hides raw subagent report rows & collapse headers while keeping Main replies.
      expect(container.querySelector('[data-testid^="timeline-subagent-report-"]')).toBeNull();
      expect(queryByTestId(container, "agent-source-original-toggle")).toBeNull();
      expect(queryByTestId(container, "agent-source-original")).toBeNull();
      expect(queryByTestId(container, "turn-summary")).toBeNull();
      const streamColumnText =
        container.querySelector('[data-testid="subagent-reports-rail"]')?.parentElement
          ?.textContent ?? "";
      expect(streamColumnText).toContain("已分派两位专家并行排查，完成后立即汇总给你。");
      expect(streamColumnText).toContain("主控最终翻译结论：根因是网关读超时仅 5 秒");
      expect(streamColumnText).toContain("第二轮问题：请确认数据库迁移窗口");
      // Only the left rail carries short titles; raw report rows must never appear in the timeline.
      const railEl = queryByTestId(container, "subagent-reports-rail")!;
      const timelineOnlyText = streamColumnText.replace(railEl.textContent ?? "", "");
      expect(timelineOnlyText).not.toContain("HIDDEN_SUBAGENT_TOKEN_ALPHA");
      expect(timelineOnlyText).not.toContain("HIDDEN_SUBAGENT_TOKEN_BETA");
      expect(timelineOnlyText).not.toContain("HIDDEN_SUBAGENT_TOKEN_GAMMA");
      expect(timelineOnlyText).not.toContain("已完成汇报");

      // Docked 2-tab rail projects confirmations on Pending tab and finding on Conclusions tab.
      expect(queryByTestId(container, `subagent-report-row-${confirm1Id}`)).not.toBeNull();
      expect(queryByTestId(container, `subagent-report-row-${confirm2Id}`)).not.toBeNull();
      await clickTestIdElement("subagent-reports-tab-conclusions");
      expect(queryByTestId(container, `subagent-report-row-${findingId}`)).not.toBeNull();
      await clickTestIdElement("subagent-reports-tab-confirmations");

      // Without authoritative server agentTimelineLocate, clicking a hidden report explicitly lands
      // on the confirmed human root prompt (never guessing local completion) WITHOUT revealing
      // the hidden report or falsely marking confirmation as read.
      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${confirm1Id}`)!.click();
      });
      await expect
        .poll(
          () =>
            container.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
        )
        .toContain("请并行分析接口超时原因");
      expect(container.querySelector('[data-testid^="timeline-subagent-report-"]')).toBeNull();
      expect(
        useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[confirm1Id],
      ).toBeUndefined();
      expect(
        queryByTestId(container, `subagent-report-accent-${confirm1Id}`)?.getAttribute(
          "data-warning",
        ),
      ).toBe("true");

      // Clicking the second-turn report also lands on its confirmed human root prompt.
      await act(async () => {
        queryByTestId(container, `subagent-report-jump-${confirm2Id}`)!.click();
      });
      await expect
        .poll(
          () =>
            container.querySelector('[data-subagent-report-highlighted="true"]')?.textContent ?? "",
        )
        .toContain("第二轮问题：请确认数据库迁移窗口");
      expect(container.querySelector('[data-testid^="timeline-subagent-report-"]')).toBeNull();
      expect(
        useSubagentReportsStore.getState().readReportIdsByScope[SCOPE_KEY]?.[confirm2Id],
      ).toBeUndefined();

      // Clicking ↗ still opens the independent subagent tab via openSubagentFromTopic.
      await clickTestIdElement("subagent-reports-tab-conclusions");
      vi.mocked(openSubagentFromTopic).mockClear();
      await act(async () => {
        queryByTestId(container, `subagent-report-open-${findingId}`)!.click();
      });
      expect(openSubagentFromTopic).toHaveBeenCalledWith(
        expect.objectContaining({
          targetAgentId: "sub-1",
          mainAgentId: MAIN_AGENT_ID,
        }),
      );

      // In-session Find must never resurrect hidden subagent reports even if the host returns its seq.
      const { isMac } = findShortcutPlatform();
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "f",
            metaKey: isMac,
            ctrlKey: !isMac,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await expect
        .poll(() => container.querySelector('[data-chat-find-widget="true"] input'))
        .not.toBeNull();
      const findInput = container.querySelector(
        '[data-chat-find-widget="true"] input',
      ) as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(findInput, "HIDDEN_SUBAGENT_TOKEN_ALPHA");
        findInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await expect.poll(() => searchTimelineMock.mock.calls.length).toBeGreaterThan(0);
      expect(searchTimelineMock).toHaveBeenCalledWith(
        expect.objectContaining({
          includeAgentSourceBodies: undefined,
        }),
      );
      await expect
        .poll(() => container.querySelector('[data-chat-find-widget="true"]')?.textContent ?? "")
        .toMatch(/No matches|无匹配|0/);
      expect(container.querySelector('[data-testid^="timeline-subagent-report-"]')).toBeNull();
    } finally {
      getClientSpy.mockRestore();
    }
  });

  it("keeps default subagent report display intact for non-Main-Control / independent subagent tabs", async () => {
    seedSession({ subagentReportKinds: true, workspaceTopicThreads: false });
    const subagentReport = makeReportCall({
      id: "rep-non-main-visible",
      sourceMessageId: "src-non-main-visible",
      reportKind: "finding",
      senderId: "sub-child",
      senderTitle: "Nested Worker",
      text: "Report to parent (completed): VISIBLE_IN_NON_MAIN_TAB",
      createdAt: "2026-12-04T09:20:00.000Z",
      lastActiveAt: "2026-12-04T09:20:00.000Z",
      epoch: "ep-non-main",
      seq: 1,
    });
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });

    const subTabItems: StreamItem[] = [subagentReport];
    await renderHarness(
      <StreamHost client={queryClient} paneFocus={paneFocus}>
        <RetainedPanel active>
          <View style={STREAM_BOX_1280}>
            <AgentStreamView
              agentId="sub-tab-agent"
              serverId={SERVER_ID}
              context={AGENT_CONTEXT}
              streamItems={subTabItems}
              streamHead={EMPTY_STREAM_HEAD}
              pendingPermissions={NO_PERMISSIONS}
              turnPresentation={TURN_PRESENTATION}
            />
          </View>
        </RetainedPanel>
      </StreamHost>,
    );

    await expect
      .poll(() => queryByTestId(container, "timeline-subagent-report-rep-non-main-visible"))
      .not.toBeNull();
    expect(container.textContent).toContain("VISIBLE_IN_NON_MAIN_TAB");
  });

  it("separates conclusion previews from the character limit when display settings change and in provider subagent tabs", async () => {
    await i18n.changeLanguage("zh-CN");
    seedSession({
      subagentReportKinds: true,
      projectedSubagentTimeline: true,
      workspaceTopicThreads: true,
      workspaceTopicReadState: true,
    });
    const longConclusionText = [
      "## 结论：全部改动已按最小边界拆分完成",
      "",
      "分批清单：",
      ...Array.from(
        { length: 24 },
        (_, idx) => `${idx + 1}. 批次 ${idx + 1}：已完成校验并确认没有阻塞项。`,
      ),
      "",
      ...Array.from({ length: 28 }, () => `${"Completed checklist details. ".repeat(45)}\n`),
      "最终尾部验证标记：LONG_CONCLUSION_TAIL_MARKER",
    ].join("\n");

    const promptItem: UserMessageItem = {
      kind: "user_message",
      id: "m-long-root",
      messageId: "m-long-root",
      turnId: "turn-long",
      text: "请汇总完整分批清单",
      timestamp: new Date("2026-12-04T09:30:00.000Z"),
      timelineCursor: { epoch: "ep-long", seq: 1 },
    };
    const hiddenReport: ToolCallItem = {
      ...makeReportCall({
        id: "rep-long-hidden",
        sourceMessageId: "src-long-hidden",
        reportKind: "finding",
        senderId: "sub-long",
        senderTitle: "Batch Worker",
        rootMessageId: "m-long-root",
        text: "Report to parent (completed): HIDDEN_RAW_SUBAGENT_REPORT_TEXT",
        createdAt: "2026-12-04T09:30:05.000Z",
        lastActiveAt: "2026-12-04T09:30:05.000Z",
        epoch: "ep-long",
        seq: 2,
      }),
      turnId: "turn-long",
    };
    const longMainConclusion: StreamItem = {
      kind: "assistant_message",
      id: "m-long-main",
      messageId: "m-long-main",
      turnId: "turn-long",
      text: longConclusionText,
      timestamp: new Date("2026-12-04T09:30:10.000Z"),
      timelineCursor: { epoch: "ep-long", seq: 3 },
    };

    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });
    const mainLinearItems: StreamItem[] = [promptItem, hiddenReport, longMainConclusion];

    const renderTimeline = (expandConclusionsByDefault: boolean, isMainControl: boolean) =>
      renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View style={STREAM_BOX_1280}>
              <AgentStreamView
                agentId={MAIN_AGENT_ID}
                serverId={SERVER_ID}
                context={AGENT_CONTEXT}
                streamItems={mainLinearItems}
                streamHead={EMPTY_STREAM_HEAD}
                pendingPermissions={NO_PERMISSIONS}
                turnPresentation={TURN_PRESENTATION}
                hideSubagentReportsInStream
                expandConclusionsByDefault={expandConclusionsByDefault}
                isMainControl={isMainControl}
                subagentReportsConfig={FOCUSED_SUBAGENT_REPORTS_CONFIG}
              />
            </View>
          </RetainedPanel>
        </StreamHost>,
      );

    await renderTimeline(false, false);
    await expect
      .poll(() => queryByTestId(container, "conclusion-preview-toggle")?.textContent)
      .toBe("展开全文");
    expect(queryByTestId(container, "conclusion-preview")!.getBoundingClientRect().height).toBe(
      CONCLUSION_PREVIEW_HEIGHT,
    );
    await renderTimeline(true, false);
    expect(queryByTestId(container, "conclusion-preview")).toBeNull();
    expect(queryByTestId(container, "assistant-message-show-more")?.textContent).toBe("展开");
    expect(container.textContent).not.toContain("LONG_CONCLUSION_TAIL_MARKER");

    await renderTimeline(true, true);
    await expect.poll(() => container.textContent ?? "").toContain("LONG_CONCLUSION_TAIL_MARKER");
    expect(queryByTestId(container, "conclusion-preview")).toBeNull();
    expect(queryByTestId(container, "conclusion-preview-toggle")).toBeNull();
    expect(queryByTestId(container, "assistant-message-show-more")).toBeNull();
    expect(queryByTestId(container, "timeline-subagent-report-rep-long-hidden")).toBeNull();
    expect(container.textContent).not.toContain("展开全文");
    expect(container.textContent).not.toContain("Expand full text");
    const assistantNode = queryByTestId(container, "assistant-message");
    expect(assistantNode).not.toBeNull();
    expect(assistantNode!.textContent).not.toContain("HIDDEN_RAW_SUBAGENT_REPORT_TEXT");
    expect(assistantNode!.getBoundingClientRect().height).toBeGreaterThan(
      CONCLUSION_PREVIEW_HEIGHT,
    );

    const providerStore = useProviderSubagentStore.getState();
    const timestamp = longMainConclusion.timestamp.toISOString();
    providerStore.replaceList(SERVER_ID, MAIN_AGENT_ID, [
      {
        id: CONCLUSION_SUBAGENT_ID,
        parentAgentId: MAIN_AGENT_ID,
        provider: "codex",
        title: "Completed child",
        description: null,
        status: "completed",
        createdAt: timestamp,
        updatedAt: timestamp,
        toolCallId: null,
      },
    ]);
    providerStore.replaceTimeline(SERVER_ID, {
      projection: "projected",
      requestId: "child-history",
      parentAgentId: MAIN_AGENT_ID,
      subagentId: CONCLUSION_SUBAGENT_ID,
      provider: "codex",
      direction: "tail",
      epoch: "ep-child",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      hasOlder: false,
      hasNewer: false,
      rows: [
        {
          seq: 1,
          timestamp,
          item: { type: "assistant_message", text: longConclusionText },
        },
      ],
      error: null,
    });
    const ProviderSubagentPanel = providerSubagentPanelRegistration.component;
    try {
      await renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus} paneValue={conclusionSubagentPane}>
          <RetainedPanel active>
            <View style={STREAM_BOX_1280}>
              <ProviderSubagentPanel />
            </View>
          </RetainedPanel>
        </StreamHost>,
      );

      const panel = queryByTestId(container, "provider-subagent-panel")!;
      await expect
        .poll(() => queryByTestId(panel, "assistant-message-show-more")?.textContent)
        .toBe("展开");
      expect(queryByTestId(panel, "conclusion-preview")).toBeNull();
      expect(queryByTestId(panel, "conclusion-preview-toggle")).toBeNull();
      expect(panel.textContent).not.toContain("LONG_CONCLUSION_TAIL_MARKER");
      expect(
        queryByTestId(panel, "assistant-message")!.getBoundingClientRect().height,
      ).toBeGreaterThan(CONCLUSION_PREVIEW_HEIGHT);
      await act(async () => queryByTestId(panel, "assistant-message-show-more")!.click());
      await expect.poll(() => panel.textContent).toContain("LONG_CONCLUSION_TAIL_MARKER");
    } finally {
      await renderHarness(<View />);
      providerStore.replaceList(SERVER_ID, MAIN_AGENT_ID, []);
    }
  });

  it("places ChatOutlineRail on the right edge with leftward preview and aligns docked left rail, stream, ActivePromptBar, composer, and Topic view across 1120px/1280px/1440px with zero right-edge overflow", async () => {
    seedSession({
      subagentReportKinds: true,
      workspaceTopicThreads: true,
      workspaceTopicReadState: true,
      agentTimelinePromptIndex: true,
    });
    const session = useSessionStore.getState().sessions[SERVER_ID]!;
    session.agentTimelineCursor.set(MAIN_AGENT_ID, {
      epoch: "ep-align",
      startSeq: 1,
      endSeq: 6,
    });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      chatOutlineEnabled: true,
    });
    queryClient.setQueryData(
      workspaceTopicEntriesQueryKey(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID),
      [],
    );

    const longProse =
      "主控会话正文应当在扣除左侧常驻汇报目录轨和右侧问次进度条之后于可视区内自动换行，绝不在右边缘出现隐藏子会话正文被裁切或溢出的现象。".repeat(
        6,
      );
    const longCode = [
      "```ts",
      `const veryLongIdentifierWithoutSpaces = "${"alignment_check_segment_".repeat(12)}";`,
      "export function verifyColumnAlignment() { return veryLongIdentifierWithoutSpaces; }",
      "```",
    ].join("\n");

    const promptOne: UserMessageItem = {
      kind: "user_message",
      id: "align-u1",
      messageId: "m-align-u1",
      text: "第一问：检查进度条位置与左侧目录轨对齐",
      timestamp: new Date("2026-12-04T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-align", seq: 1 },
    };
    const reportOne = makeReportCall({
      id: "align-rep-1",
      sourceMessageId: "m-align-rep-1",
      reportKind: "finding",
      senderId: "sub-1",
      senderTitle: "Layout Auditor",
      text: "Verified right-edge outline rail and left docked rail.",
      createdAt: "2026-12-04T10:01:00.000Z",
      lastActiveAt: "2026-12-04T10:01:00.000Z",
      rootMessageId: "m-align-u1",
      epoch: "ep-align",
      seq: 2,
    });
    const answerOne: StreamItem = {
      kind: "assistant_message",
      id: "align-a1",
      messageId: "m-align-a1",
      turnId: "turn-align-1",
      text: `${longProse}\n\n${longCode}\n\n${"补充段落用于撑开滚动高度以触发顶部 ActivePromptBar 显示。".repeat(20)}`,
      timestamp: new Date("2026-12-04T10:02:00.000Z"),
      timelineCursor: { epoch: "ep-align", seq: 3 },
    };
    const promptTwo: UserMessageItem = {
      kind: "user_message",
      id: "align-u2",
      messageId: "m-align-u2",
      text: "第二问：确认底部输入框与正文列左右边界严格一致",
      timestamp: new Date("2026-12-04T10:03:00.000Z"),
      timelineCursor: { epoch: "ep-align", seq: 4 },
    };
    const answerTwo: StreamItem = {
      kind: "assistant_message",
      id: "align-a2",
      messageId: "m-align-a2",
      turnId: "turn-align-2",
      text: `${longProse}\n\n${"尾部内容用于保持可滚动视口。".repeat(20)}`,
      timestamp: new Date("2026-12-04T10:04:00.000Z"),
      timelineCursor: { epoch: "ep-align", seq: 5 },
    };
    const streamItems: StreamItem[] = [promptOne, reportOne, answerOne, promptTwo, answerTwo];

    const paneFocus = createPaneFocusContextValue({
      isPaneFocused: true,
      isWorkspaceFocused: true,
    });
    const runtime = getHostRuntimeStore();
    const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
    const originalGetClient = runtime.getClient.bind(runtime);
    const promptIndexClient = {
      listAgentTimelinePrompts: vi.fn().mockResolvedValue({
        agentId: MAIN_AGENT_ID,
        epoch: "ep-align",
        prompts: [
          {
            seq: 1,
            timestamp: promptOne.timestamp.toISOString(),
            preview: promptOne.text,
          },
          {
            seq: 4,
            timestamp: promptTwo.timestamp.toISOString(),
            preview: promptTwo.text,
          },
        ],
      }),
    };
    const onlineSnapshot = {
      connectionStatus: "online",
      connectionEpoch: 1,
      client: promptIndexClient,
    } as unknown as HostRuntimeSnapshot;
    const snapshotSpy = vi
      .spyOn(runtime, "getSnapshot")
      .mockImplementation((id) => (id === SERVER_ID ? onlineSnapshot : originalGetSnapshot(id)));
    const clientSpy = vi
      .spyOn(runtime, "getClient")
      .mockImplementation((id) =>
        id === SERVER_ID ? (promptIndexClient as never) : originalGetClient(id),
      );

    const renderAlignedSurface = async (width: keyof typeof ALIGNED_PANE_HOST_STYLES) => {
      await renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View testID="aligned-pane-host" style={ALIGNED_PANE_HOST_STYLES[width]}>
              <ChatColumnRailSurface serverId={SERVER_ID} allowOutline>
                <View style={ALIGNED_STREAM_AREA_STYLE}>
                  <AgentStreamView
                    agentId={MAIN_AGENT_ID}
                    serverId={SERVER_ID}
                    context={AGENT_CONTEXT}
                    streamItems={streamItems}
                    streamHead={EMPTY_STREAM_HEAD}
                    pendingPermissions={NO_PERMISSIONS}
                    turnPresentation={TURN_PRESENTATION}
                    hideSubagentReportsInStream
                    expandConclusionsByDefault
                    subagentReportsConfig={FOCUSED_SUBAGENT_REPORTS_CONFIG}
                  />
                </View>
                <View
                  testID="simulated-composer-lane"
                  dataSet={CHAT_COLUMN_RAIL_DATASET}
                  style={ALIGNED_COMPOSER_LANE_STYLE}
                >
                  <View testID="simulated-composer-box" style={ALIGNED_COMPOSER_BOX_STYLE} />
                </View>
              </ChatColumnRailSurface>
            </View>
          </RetainedPanel>
        </StreamHost>,
      );
    };

    try {
      // 0. Default wide desktop 1280px renders ZERO persistent middle rail and reserves zero left inset.
      await renderAlignedSurface(1280);
      await vi.waitFor(() => {
        expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
          canDockWideRail: true,
          isWideRailDocked: false,
        });
        expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
        expect(queryByTestId(container, "simulated-composer-box")).not.toBeNull();
      });
      const defaultComposerLeft1280 = queryByTestId(
        container,
        "simulated-composer-box",
      )!.getBoundingClientRect().left;
      await expandWideReportsRail();
      await vi.waitFor(() => {
        expect(queryByTestId(container, "subagent-reports-rail")).not.toBeNull();
      });
      expect(
        queryByTestId(container, "simulated-composer-box")!.getBoundingClientRect().left,
      ).toBeGreaterThan(defaultComposerLeft1280);

      for (const width of [1120, 1280, 1440] as const) {
        await renderAlignedSurface(width);

        const expectedRailWidth = resolveSubagentReportRailWidth(width, CHAT_OUTLINE_GUTTER_INSET);
        await vi.waitFor(() => {
          const rail = queryByTestId(container, "subagent-reports-rail");
          expect(rail).not.toBeNull();
          expect(Math.round(rail!.getBoundingClientRect().width)).toBe(expectedRailWidth);
          expect(queryByTestId(container, "chat-outline-rail")).not.toBeNull();
          expect(queryByTestId(container, "simulated-composer-box")).not.toBeNull();
          expect(queryByTestId(container, "assistant-message")).not.toBeNull();
        });

        const hostEl = queryByTestId(container, "aligned-pane-host")!;
        const hostRect = hostEl.getBoundingClientRect();
        const leftRailRect = queryByTestId(
          container,
          "subagent-reports-rail",
        )!.getBoundingClientRect();
        const rightOutlineRect = queryByTestId(
          container,
          "chat-outline-rail",
        )!.getBoundingClientRect();
        const composerLane = queryByTestId(container, "simulated-composer-lane")!;
        const composerBoxRect = queryByTestId(
          container,
          "simulated-composer-box",
        )!.getBoundingClientRect();
        const scroller = queryByTestId(container, "agent-chat-scroll")!;

        // 1. Left docked report rail sits flush at 12px on the left; right outline rail sits on
        // the right edge with no collision against the centered conversation/composer column.
        expect(Math.round(leftRailRect.left - hostRect.left)).toBe(12);
        expect(Math.round(hostRect.right - rightOutlineRect.right)).toBe(CHAT_OUTLINE_RAIL_RIGHT);
        expect(Math.round(rightOutlineRect.width)).toBe(CHAT_OUTLINE_RAIL_WIDTH);
        expect(leftRailRect.right).toBeLessThan(composerBoxRect.left);
        expect(composerBoxRect.right).toBeLessThanOrEqual(rightOutlineRect.left);

        // 2. Scroll down slightly so ActivePromptBar renders, then verify horizontal alignment of
        // ActivePromptBar, stream message rows, and bottom composer, plus zero right-edge overflow.
        await act(async () => {
          scroller.scrollTop = 180;
          scroller.dispatchEvent(new Event("scroll"));
        });
        await vi.waitFor(() => {
          expect(queryByTestId(container, "active-prompt-bar")).not.toBeNull();
        });

        const promptBarRect = queryByTestId(
          container,
          "active-prompt-bar",
        )!.getBoundingClientRect();
        const assistantMessages = Array.from(
          container.querySelectorAll<HTMLElement>('[data-testid="assistant-message"]'),
        );
        expect(assistantMessages.length).toBeGreaterThan(0);

        expect(Math.abs(promptBarRect.left - composerBoxRect.left)).toBeLessThanOrEqual(2);
        expect(Math.abs(promptBarRect.right - composerBoxRect.right)).toBeLessThanOrEqual(2);
        expect(promptBarRect.right).toBeLessThanOrEqual(rightOutlineRect.left);
        expect(getComputedStyle(composerLane).paddingRight).toBe(
          `${16 + CHAT_OUTLINE_GUTTER_INSET}px`,
        );

        for (const msg of assistantMessages) {
          const wrapper = msg.parentElement!;
          const wrapperRect = wrapper.getBoundingClientRect();
          expect(Math.abs(wrapperRect.left - composerBoxRect.left)).toBeLessThanOrEqual(2);
          expect(Math.abs(wrapperRect.right - composerBoxRect.right)).toBeLessThanOrEqual(2);
          expect(wrapperRect.right).toBeLessThanOrEqual(rightOutlineRect.left);
          expect(msg.scrollWidth).toBeLessThanOrEqual(msg.clientWidth + 1);
        }
        expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth + 1);

        // 3. Focusing a tick on the right-edge outline rail opens its preview popover to the LEFT
        // without clipping against the right edge of the pane.
        const firstTick = queryByTestId(container, "chat-outline-tick-1")!;
        await act(async () => {
          firstTick.focus();
        });
        await vi.waitFor(() => {
          expect(queryByTestId(container, "chat-outline-preview")).not.toBeNull();
        });
        const previewRect = queryByTestId(
          container,
          "chat-outline-preview",
        )!.getBoundingClientRect();
        expect(previewRect.right).toBeLessThanOrEqual(rightOutlineRect.left);
        expect(previewRect.left).toBeGreaterThanOrEqual(hostRect.left);
        expect(previewRect.right).toBeLessThanOrEqual(hostRect.right);
        await act(async () => {
          firstTick.blur();
        });
      }

      // 4. Wide 1280px: verify docked rail bottom clipping against floating tracks lane, and manual
      // collapse/expand via toggleDirectoryVisibility releasing and restoring the left rail inset!
      await renderAlignedSurface(1280);
      await vi.waitFor(() => {
        const rail = queryByTestId(container, "subagent-reports-rail");
        expect(rail).not.toBeNull();
        expect(Math.round(rail!.getBoundingClientRect().width)).toBe(
          resolveSubagentReportRailWidth(1280, CHAT_OUTLINE_GUTTER_INSET),
        );
      });
      const dockedRailEl1280 = queryByTestId(container, "subagent-reports-rail")!;
      const dockedRailRect1280 = dockedRailEl1280.getBoundingClientRect();
      const dockedComposerRect1280 = queryByTestId(
        container,
        "simulated-composer-box",
      )!.getBoundingClientRect();
      expect(getComputedStyle(dockedRailEl1280).overflow).toBe("hidden");
      expect(dockedRailRect1280.right).toBeLessThan(dockedComposerRect1280.left);
      expect(dockedRailRect1280.bottom).toBeLessThanOrEqual(dockedComposerRect1280.top + 1);

      // Collapse docked rail on wide desktop -> unmounts rail and releases left inset cleanly.
      await act(async () => {
        useSubagentReportsStore.getState().toggleDirectoryVisibility(SCOPE_KEY);
      });
      await vi.waitFor(() => {
        expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
          isWideRailDocked: false,
          canDockWideRail: true,
        });
        expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
      });
      const collapsedComposerRect1280 = queryByTestId(
        container,
        "simulated-composer-box",
      )!.getBoundingClientRect();
      expect(collapsedComposerRect1280.left).toBeLessThan(dockedComposerRect1280.left);

      // Re-expand docked rail on wide desktop -> restores rail and left inset.
      await act(async () => {
        useSubagentReportsStore.getState().toggleDirectoryVisibility(SCOPE_KEY);
      });
      await vi.waitFor(() => {
        expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
          isWideRailDocked: true,
          canDockWideRail: true,
        });
        expect(queryByTestId(container, "subagent-reports-rail")).not.toBeNull();
      });

      // 5. Narrow 760px falls back cleanly: rail auto-collapses (`canDockWideRail: false`), and
      // the same toggleDirectoryVisibility opens and closes the 2-Tab overlay drawer on demand.
      await renderAlignedSurface(760);
      await vi.waitFor(() => {
        expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toMatchObject({
          isWideRailDocked: false,
          canDockWideRail: false,
        });
        expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
        expect(queryByTestId(container, "chat-outline-rail")).toBeNull();
      });
      expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();
      await act(async () => {
        useSubagentReportsStore.getState().toggleDirectoryVisibility(SCOPE_KEY);
      });
      await vi.waitFor(() => {
        expect(queryByTestId(document.body, "subagent-reports-drawer")).not.toBeNull();
      });
      await act(async () => {
        useSubagentReportsStore.getState().toggleDirectoryVisibility(SCOPE_KEY);
      });
      await vi.waitFor(() => {
        expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();
      });
    } finally {
      snapshotSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it("exposes raw groupPages without fixed-7 clamping and gates onFocusPane + onReportLanded strictly on latest focused landing", async () => {
    seedSession({ subagentReportKinds: true });
    const reportA = makeReportCall({
      id: "ctrl-conf-a",
      sourceMessageId: "ctrl-msg-a",
      reportKind: "confirmation",
      senderId: "sub-1",
      text: "Confirmation A",
      createdAt: "2026-12-03T10:00:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
    });
    const reportB = makeReportCall({
      id: "ctrl-conf-b",
      sourceMessageId: "ctrl-msg-b",
      reportKind: "confirmation",
      senderId: "sub-1",
      text: "Confirmation B",
      createdAt: "2026-12-03T10:01:00.000Z",
      lastActiveAt: "2026-12-03T10:06:00.000Z",
    });
    const idA = streamReportId("ctrl-conf-a");
    const idB = streamReportId("ctrl-conf-b");
    const onFocusPane = vi.fn();
    const onReportLanded = vi.fn();
    recordedJumps.length = 0;
    recordedController = undefined;

    const items = [reportA, reportB];
    await renderHarness(
      <SubagentReportsHarness
        panelWidth={1280}
        isPaneFocused={false}
        onFocusPane={onFocusPane}
        onReportLanded={onReportLanded}
        items={items}
        onJump={recordPendingJump}
        onControllerRef={recordController}
      />,
    );

    // 1. Controller no longer clamps/overwrites raw groupPages to fixed 7-item pages.
    await act(async () => {
      getRecordedController()?.setGroupPage("confirmation", 5);
    });
    expect(getRecordedController()?.groupPages.confirmation).toBe(5);
    expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.groupPages.confirmation).toBe(5);

    // 2. Expand the wide rail on demand, then click report A while unfocused (activates pane via
    //    onFocusPane and registers jump); clicking report B supersedes A so stale A onLanded cannot
    //    fire onReportLanded.
    await expandWideReportsRail();
    await act(async () => {
      queryByTestId(document.body, `subagent-report-jump-${idA}`)!.click();
    });
    expect(onFocusPane).toHaveBeenCalledTimes(1);
    expect(recordedJumps).toHaveLength(1);
    expect(onReportLanded).not.toHaveBeenCalled();

    // Pane gains focus after activation; rapid click B supersedes A.
    await renderHarness(
      <SubagentReportsHarness
        panelWidth={1280}
        isPaneFocused
        onFocusPane={onFocusPane}
        onReportLanded={onReportLanded}
        items={items}
        onJump={recordPendingJump}
        onControllerRef={recordController}
      />,
    );
    await act(async () => {
      queryByTestId(document.body, `subagent-report-jump-${idB}`)!.click();
    });
    expect(recordedJumps).toHaveLength(2);
    await act(async () => {
      recordedJumps[0]?.onLanded();
    });
    expect(onReportLanded).not.toHaveBeenCalled();

    // Only latest selection B landing fires onReportLanded.
    await act(async () => {
      recordedJumps[1]?.onLanded();
    });
    expect(onReportLanded).toHaveBeenCalledTimes(1);
    expect(onReportLanded.mock.calls[0]?.[0]?.id).toBe(idB);
  });

  it("B1: keeps legacy reportStatus subagent reports visible in a no-topic Main Control stream when the host lacks subagentReportKinds, and hides them once modern subagentReportKinds enables the directory", async () => {
    seedSession({ subagentReportKinds: false, workspaceTopicThreads: false });
    const paneFocus = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });
    const promptItem: UserMessageItem = {
      kind: "user_message",
      id: "u-legacy-b1",
      messageId: "m-legacy-b1",
      turnId: "turn-legacy-b1",
      text: "Inspect legacy daemon report visibility",
      timestamp: new Date("2026-12-04T10:00:00.000Z"),
      timelineCursor: { epoch: "ep-legacy-b1", seq: 1 },
    };
    const legacyReportItem: ToolCallItem = {
      kind: "tool_call",
      id: "legacy-b1-row",
      timestamp: new Date("2026-12-04T10:01:00.000Z"),
      turnId: "turn-legacy-b1",
      timelineCursor: { epoch: "ep-legacy-b1", seq: 2 },
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          name: "paseo_report_to_parent",
          callId: "paseo-agent-message:legacy-b1-1",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            event: "message",
            sender: {
              id: "sub-legacy-1",
              serverId: SERVER_ID,
              title: "Legacy Worker",
            },
            reportStatus: "completed",
            reportCreatedAt: "2026-12-04T10:01:00.000Z",
            reportLastActiveAt: "2026-12-04T10:01:00.000Z",
            text: "LEGACY_B1_VISIBLE_REPORT_BODY",
          },
        },
      },
    };
    const modernReportItem = makeReportCall({
      id: "modern-b1-row",
      sourceMessageId: "modern-b1-msg",
      reportKind: "finding",
      senderId: "sub-legacy-1",
      senderTitle: "Legacy Worker",
      text: "MODERN_B1_DIRECTORY_ONLY_REPORT_BODY",
      createdAt: "2026-12-04T10:01:00.000Z",
      lastActiveAt: "2026-12-04T10:01:00.000Z",
      rootMessageId: "m-legacy-b1",
      epoch: "ep-legacy-b1",
      seq: 2,
    });
    modernReportItem.turnId = "turn-legacy-b1";
    if (modernReportItem.payload.source === "agent" && modernReportItem.payload.data.agentMessage) {
      modernReportItem.payload.data.agentMessage.reportStatus = "completed";
    }
    const renderMainControlStream = (streamItems: StreamItem[]) =>
      renderHarness(
        <StreamHost client={queryClient} paneFocus={paneFocus}>
          <RetainedPanel active>
            <View style={STREAM_BOX_1280}>
              <AgentStreamView
                agentId={MAIN_AGENT_ID}
                serverId={SERVER_ID}
                context={AGENT_CONTEXT}
                streamItems={streamItems}
                streamHead={EMPTY_STREAM_HEAD}
                pendingPermissions={NO_PERMISSIONS}
                turnPresentation={TURN_PRESENTATION}
                isMainControl
                hideSubagentReportsInStream
                subagentReportsConfig={LEGACY_MAIN_REPORTS_CONFIG}
              />
            </View>
          </RetainedPanel>
        </StreamHost>,
      );

    container.style.width = "1280px";
    container.style.height = "640px";
    container.style.display = "flex";
    container.style.flexDirection = "column";

    // 1. Legacy daemon without `subagentReportKinds`: directory stays disabled AND the raw
    // `reportStatus` report remains visible in the no-topic Main Control linear stream (first via
    // its legacy source header preview, and expanding to the full report row on click).
    await renderMainControlStream([promptItem, legacyReportItem]);
    await expect.poll(() => queryByTestId(container, "turn-summary")).not.toBeNull();
    expect(container.textContent).toContain("LEGACY_B1_VISIBLE_REPORT_BODY");
    expect(useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY]).toBeUndefined();
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    const expandDetailsButton = queryByTestId(container, "agent-source-details");
    expect(expandDetailsButton).not.toBeNull();
    await act(async () => {
      expandDetailsButton!.click();
    });
    await expect
      .poll(() => queryByTestId(container, "timeline-subagent-report-legacy-b1-row"))
      .not.toBeNull();

    // 2. Modern host advertising `subagentReportKinds`: the same shared gate enables the
    // on-demand directory and hides the raw report (both summary header and expanded row) from
    // the Main Control linear stream.
    seedSession({ subagentReportKinds: true, workspaceTopicThreads: false });
    await renderMainControlStream([promptItem, modernReportItem]);
    await expect
      .poll(() => useSubagentReportsStore.getState().summaryByScope[SCOPE_KEY])
      .toMatchObject({
        totalCount: 1,
        canDockWideRail: true,
        isWideRailDocked: false,
      });
    expect(queryByTestId(container, "turn-summary")).toBeNull();
    expect(queryByTestId(container, "timeline-subagent-report-modern-b1-row")).toBeNull();
    expect(container.textContent).not.toContain("MODERN_B1_DIRECTORY_ONLY_REPORT_BODY");
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();

    await act(async () => {
      useSubagentReportsStore.getState().toggleDirectoryVisibility(SCOPE_KEY);
    });
    await expect.poll(() => queryByTestId(container, "subagent-reports-rail")).not.toBeNull();
    expect(
      queryByTestId(container, `subagent-report-row-${streamReportId("modern-b1-row")}`),
    ).not.toBeNull();
  });
});

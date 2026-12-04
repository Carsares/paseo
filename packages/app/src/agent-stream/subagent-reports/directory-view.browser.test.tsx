import type { AgentMessage, AgentReportKind } from "@getpaseo/protocol/agent-message";
import type { TopicThreadEntry } from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createQuoteAttachment } from "@/attachments/quote";
import { dispatchComposerAgentMessage } from "@/composer/actions";
import { resolveComposerTrackControlClearance } from "@/composer/pill-styles";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import {
  ComposerTrackBar,
  ComposerTrackPill,
  type ComposerTrackPillSegment,
} from "@/composer/tracks";
import { RetainedPanel } from "@/components/retained-panel";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import {
  PaneFocusProvider,
  PaneProvider,
  createPaneFocusContextValue,
  type PaneContextValue,
} from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import type { StreamItem, ToolCallItem } from "@/types/stream";
import { submitActiveTopicReply } from "../topic-card/submit-topic-reply";
import {
  HighlightedSubagentReportContext,
  SubagentReportDirectoryContent,
  SubagentReportDockedRail,
  SubagentReportDrawer,
  buildCanonicalSubagentReportId,
  buildSortedReportGroups,
  buildSubagentReportScopeKey,
  projectSubagentReports,
  resolveDynamicReportPageCapacity,
  useSubagentReportsController,
  useSubagentReportsStore,
  type SubagentReportEntry,
} from "./index";

vi.mock("@/subagents/open-from-topic", () => ({
  openSubagentFromTopic: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER_ID = "srv-dir-reports";
const WORKSPACE_ID = "ws-dir-reports";
const MAIN_AGENT_ID = "main-dir-reports";
const SCOPE_KEY = buildSubagentReportScopeKey({
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  mainAgentId: MAIN_AGENT_ID,
});

const HARNESS_TIGHT_SCROLL_STYLE = { width: 1280, height: 260, position: "relative" as const };
const HARNESS_OVERFLOW_SCROLL_STYLE = { width: 1280, height: 92, position: "relative" as const };
const HARNESS_WIDE_STYLE = { width: 1280, height: 640, position: "relative" as const };
const HARNESS_NARROW_STYLE = { width: 760, height: 640, position: "relative" as const };
const HARNESS_COMPACT_STYLE = { width: 390, height: 640, position: "relative" as const };
const RAIL_CONTAINER_STYLE = { flex: 1, minHeight: 0, position: "relative" as const };
const DUAL_ROW_STYLE = { flexDirection: "row" as const, gap: 16 };
const DUAL_DRAWER_HOST_STYLE = { width: 360, height: 340 };
const STREAM_CONTENT_STYLE = { flex: 1, minHeight: 0, position: "relative" as const };
const STREAM_VIEWPORT_HOST_STYLE = { flex: 1, minHeight: 0, position: "relative" as const };
const TASK_LEDGER_SEGMENTS: readonly ComposerTrackPillSegment[] = [
  { bucket: null, text: "Workspace tasks · 3" },
];
const ALL_EXPANDED_GROUPS: Record<AgentReportKind, boolean> = {
  confirmation: false,
  proposal: false,
  finding: false,
};
const NOOP = () => {};

const pane: PaneContextValue = {
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  tabId: "tab-main-dir",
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

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let previousSessions: ReturnType<typeof useSessionStore.getState>["sessions"];
let hasFocusSpy: ReturnType<typeof vi.spyOn>;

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

function seedSession(subagentReportKinds = true) {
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
            subagentReportKinds,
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
  senderId: string;
  senderServerId?: string;
  senderTitle?: string;
  text: string;
  createdAt: string;
  lastActiveAt: string;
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
    reportCreatedAt: input.createdAt,
    reportLastActiveAt: input.lastActiveAt,
  };
  return {
    kind: "tool_call",
    id: input.id,
    timestamp: new Date(input.lastActiveAt),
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

function makeTwoTabDataset(): StreamItem[] {
  const confirmations: StreamItem[] = Array.from({ length: 9 }, (_, index) =>
    makeReportCall({
      id: `two-tab-c-${index + 1}`,
      sourceMessageId: `ttc-${index + 1}`,
      reportKind: "confirmation",
      senderId: `sub-c-${index + 1}`,
      senderServerId: index === 8 ? "srv-remote" : SERVER_ID,
      senderTitle: `Confirm Worker ${index + 1}`,
      text: `Confirm item ${index + 1}`,
      createdAt: `2026-12-03T09:${String(40 - index).padStart(2, "0")}:00.000Z`,
      lastActiveAt: `2026-12-03T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
    }),
  );

  const conclusions: StreamItem[] = [
    makeReportCall({
      id: "two-tab-f-1",
      sourceMessageId: "ttf-1",
      reportKind: "finding",
      senderId: "sub-f-1",
      text: "Finding newest active",
      createdAt: "2026-12-03T08:01:00.000Z",
      lastActiveAt: "2026-12-03T11:09:00.000Z",
    }),
    makeReportCall({
      id: "two-tab-p-1",
      sourceMessageId: "ttp-1",
      reportKind: "proposal",
      senderId: "sub-p-1",
      text: "Proposal second active",
      createdAt: "2026-12-03T08:50:00.000Z",
      lastActiveAt: "2026-12-03T11:08:00.000Z",
    }),
    makeReportCall({
      id: "two-tab-f-2",
      sourceMessageId: "ttf-2",
      reportKind: "finding",
      senderId: "sub-f-2",
      text: "Finding third active",
      createdAt: "2026-12-03T08:10:00.000Z",
      lastActiveAt: "2026-12-03T11:07:00.000Z",
    }),
    makeReportCall({
      id: "two-tab-p-2",
      sourceMessageId: "ttp-2",
      reportKind: "proposal",
      senderId: "sub-p-2",
      text: "Proposal fourth active",
      createdAt: "2026-12-03T08:45:00.000Z",
      lastActiveAt: "2026-12-03T11:06:00.000Z",
    }),
    ...Array.from({ length: 5 }, (_, index) =>
      makeReportCall({
        id: `two-tab-extra-${index + 1}`,
        sourceMessageId: `tte-${index + 1}`,
        reportKind: index % 2 === 0 ? "proposal" : "finding",
        senderId: `sub-e-${index + 1}`,
        text: `Extra conclusion ${index + 1}`,
        createdAt: `2026-12-03T08:${String(20 + index).padStart(2, "0")}:00.000Z`,
        lastActiveAt: `2026-12-03T11:0${5 - index}:00.000Z`,
      }),
    ),
  ];

  return [...confirmations, ...conclusions];
}

function makeSizedTwoTabDataset(countPerTab: number): StreamItem[] {
  const confirmations: StreamItem[] = Array.from({ length: countPerTab }, (_, index) =>
    makeReportCall({
      id: `sized-c-${index + 1}`,
      sourceMessageId: `sc-${index + 1}`,
      reportKind: "confirmation",
      senderId: `sub-sc-${index + 1}`,
      senderServerId: index === countPerTab - 1 ? "srv-remote" : SERVER_ID,
      senderTitle: `Confirm Worker ${index + 1}`,
      text: `Confirm item ${index + 1}`,
      createdAt: `2026-12-03T09:${String(59 - index).padStart(2, "0")}:00.000Z`,
      lastActiveAt: `2026-12-03T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
    }),
  );

  const conclusions: StreamItem[] = Array.from({ length: countPerTab }, (_, index) =>
    makeReportCall({
      id: `sized-conc-${index + 1}`,
      sourceMessageId: `sconc-${index + 1}`,
      reportKind: index % 2 === 0 ? "finding" : "proposal",
      senderId: `sub-sconc-${index + 1}`,
      senderTitle: `Conclusion Worker ${index + 1}`,
      text: `Conclusion item ${index + 1}`,
      createdAt: `2026-12-03T08:${String(59 - index).padStart(2, "0")}:00.000Z`,
      lastActiveAt: `2026-12-03T11:${String(10 + index).padStart(2, "0")}:00.000Z`,
    }),
  );

  return [...confirmations, ...conclusions];
}

function streamReportId(streamItemId: string): string {
  return buildCanonicalSubagentReportId({ streamItemId })!;
}

function queryByTestId(rootEl: ParentNode, testId: string): HTMLElement | null {
  return rootEl.querySelector(`[data-testid="${CSS.escape(testId)}"]`) as HTMLElement | null;
}

function listRenderedReportRowIds(rootEl: ParentNode): string[] {
  return Array.from(rootEl.querySelectorAll('[data-testid^="subagent-report-row-"]')).map((el) =>
    el.getAttribute("data-testid")!.replace(/^subagent-report-row-/, ""),
  );
}

async function clickTestIdElement(testId: string, rootEl: ParentNode = document.body) {
  const el = queryByTestId(rootEl, testId);
  expect(el).not.toBeNull();
  await act(async () => {
    el!.click();
  });
}

async function flushResizeObserverFrames() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
}

function resolveHostStyle(panelWidth: number, tightHeight: boolean, panelHeight?: number) {
  if (panelHeight !== undefined) {
    return { width: panelWidth, height: panelHeight, position: "relative" as const };
  }
  if (tightHeight) return HARNESS_TIGHT_SCROLL_STYLE;
  if (panelWidth >= 1200) return HARNESS_WIDE_STYLE;
  if (panelWidth >= 600) return HARNESS_NARROW_STYLE;
  return HARNESS_COMPACT_STYLE;
}

function HarnessShell({ children }: { children: ReactNode }) {
  const paneFocus = createPaneFocusContextValue({
    isWorkspaceFocused: true,
    isPaneFocused: true,
  });
  return (
    <QueryClientProvider client={queryClient}>
      <PortalProvider>
        <ToastProvider>
          <KeyboardActionDispatcherProvider>
            <PaneFocusProvider value={paneFocus}>
              <PaneProvider value={pane}>{children}</PaneProvider>
            </PaneFocusProvider>
          </KeyboardActionDispatcherProvider>
        </ToastProvider>
      </PortalProvider>
    </QueryClientProvider>
  );
}

function DirectorySurface({
  panelWidth,
  panelHeight,
  tightHeight = false,
  bottomOffset = 0,
  taskBarHeight = 0,
  workspaceHasTopic = false,
  items,
  threadEntries,
  onJump = recordJump,
  onControllerRef,
}: {
  panelWidth: number;
  panelHeight?: number;
  tightHeight?: boolean;
  bottomOffset?: number;
  taskBarHeight?: number;
  workspaceHasTopic?: boolean;
  items: StreamItem[];
  threadEntries?: TopicThreadEntry[];
  onJump?: (report: SubagentReportEntry, onLanded: () => void) => boolean | "pending" | void;
  onControllerRef?: (ctrl: ReturnType<typeof useSubagentReportsController>) => void;
}) {
  const controller = useSubagentReportsController({
    enabled: true,
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    mainAgentId: MAIN_AGENT_ID,
    workspaceHasTopic,
    isPaneFocused: true,
    items,
    threadEntries,
    panelWidth,
    contentMaxWidth: 820,
    outlineInset: 0,
    onJumpToReport: onJump,
  });
  onControllerRef?.(controller);

  const hostStyle = useMemo(
    () => resolveHostStyle(panelWidth, tightHeight, panelHeight),
    [panelHeight, panelWidth, tightHeight],
  );
  const taskBarStyle = useMemo(() => ({ height: taskBarHeight, flexShrink: 0 }), [taskBarHeight]);

  return (
    <RetainedPanel active>
      <HighlightedSubagentReportContext.Provider value={controller.highlightedTarget}>
        <View style={hostStyle}>
          <View style={RAIL_CONTAINER_STYLE}>
            <SubagentReportDockedRail
              docked={controller.isWideRailDocked}
              railLeft={controller.railLeft}
              railWidth={controller.railWidth}
              bottomOffset={bottomOffset}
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
          {taskBarHeight > 0 ? <View testID="mock-bottom-task-bar" style={taskBarStyle} /> : null}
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
      </HighlightedSubagentReportContext.Provider>
    </RetainedPanel>
  );
}

function DirectoryHarness(props: Parameters<typeof DirectorySurface>[0]) {
  return (
    <HarnessShell>
      <DirectorySurface {...props} />
    </HarnessShell>
  );
}

function DualViewportHarness({
  groups,
  totalCount,
}: {
  groups: ReturnType<typeof buildSortedReportGroups>;
  totalCount: number;
}) {
  const [groupPages, setGroupPages] = useState<Record<AgentReportKind, number>>({
    confirmation: 1,
    proposal: 1,
    finding: 1,
  });
  const [railHeight, setRailHeight] = useState(696);
  const handleChangePage = useCallback((kind: AgentReportKind, nextPage: number) => {
    setGroupPages((prev) => ({ ...prev, [kind]: nextPage }));
  }, []);
  const handleShrinkRail = useCallback(() => setRailHeight(420), []);
  const dualRailHostStyle = useMemo(() => ({ width: 224, height: railHeight }), [railHeight]);

  return (
    <HarnessShell>
      <View style={DUAL_ROW_STYLE}>
        <View testID="dual-rail-host" style={dualRailHostStyle}>
          <SubagentReportDirectoryContent
            groups={groups}
            totalCount={totalCount}
            sortBy="lastActive"
            groupPages={groupPages}
            collapsedGroups={ALL_EXPANDED_GROUPS}
            activeReportId={null}
            onSortChange={NOOP}
            onToggleGroup={NOOP}
            onChangeGroupPage={handleChangePage}
            onSelectReport={NOOP}
            onOpenSubagent={NOOP}
            scopeKey={SCOPE_KEY}
            surface="rail"
          />
        </View>
        <View testID="dual-drawer-host" style={DUAL_DRAWER_HOST_STYLE}>
          <SubagentReportDirectoryContent
            groups={groups}
            totalCount={totalCount}
            sortBy="lastActive"
            groupPages={groupPages}
            collapsedGroups={ALL_EXPANDED_GROUPS}
            activeReportId={null}
            onSortChange={NOOP}
            onToggleGroup={NOOP}
            onChangeGroupPage={handleChangePage}
            onSelectReport={NOOP}
            onOpenSubagent={NOOP}
            scopeKey={SCOPE_KEY}
            surface="drawer"
          />
        </View>
        <button type="button" data-testid="shrink-dual-rail" onClick={handleShrinkRail}>
          shrink
        </button>
      </View>
    </HarnessShell>
  );
}

function computeRectIntersection(a: DOMRect, b: DOMRect) {
  const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return { width, height, area: width * height };
}

function DrawerWithTaskBarSurface({
  panelWidth,
  panelHeight,
  composerHeight,
  showTaskBar,
  bottomClearance,
  hostKey = 0,
  useReactiveBoundaryNode = true,
  simulateUnistylesRefChurn = false,
  mountDrawerAsSibling = false,
  items,
  onJump = recordJump,
  onControllerRef,
}: {
  panelWidth: number;
  panelHeight: number;
  composerHeight: number;
  showTaskBar: boolean;
  bottomClearance: number;
  hostKey?: number;
  useReactiveBoundaryNode?: boolean;
  simulateUnistylesRefChurn?: boolean;
  mountDrawerAsSibling?: boolean;
  items: StreamItem[];
  onJump?: (report: SubagentReportEntry, onLanded: () => void) => boolean | "pending" | void;
  onControllerRef?: (ctrl: ReturnType<typeof useSubagentReportsController>) => void;
}) {
  const streamHostRef = useRef<View | null>(null);
  const [streamHostNode, setStreamHostNode] = useState<View | null>(null);
  const handleStreamHostRef = useCallback((node: View | null) => {
    streamHostRef.current = node;
    setStreamHostNode((current) => (current === node ? current : node));
  }, []);
  const controller = useSubagentReportsController({
    enabled: true,
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    mainAgentId: MAIN_AGENT_ID,
    workspaceHasTopic: false,
    isPaneFocused: true,
    items,
    panelWidth,
    contentMaxWidth: 820,
    outlineInset: 0,
    onJumpToReport: onJump,
  });
  onControllerRef?.(controller);

  // Mirror react-native-unistyles wrapping `<View ref>` with a fresh callback each render, which
  // detaches `null` during mutation phase and re-attaches `div` AFTER child `useLayoutEffect`.
  const churningHostRef = useMemo(
    () => (node: View | null) => {
      handleStreamHostRef(node);
    },
    // Re-create identity whenever drawer open state or host key changes to reproduce Unistyles churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [controller.drawerOpen, handleStreamHostRef, hostKey],
  );
  let resolvedHostRef: RefObject<View | null> | ((node: View | null) => void) = streamHostRef;
  if (simulateUnistylesRefChurn) {
    resolvedHostRef = churningHostRef;
  } else if (useReactiveBoundaryNode) {
    resolvedHostRef = handleStreamHostRef;
  }

  const paneStyle = useMemo(
    () => ({
      width: panelWidth,
      height: panelHeight,
      flexDirection: "column" as const,
      position: "relative" as const,
    }),
    [panelHeight, panelWidth],
  );
  const composerStyle = useMemo(
    () => ({ height: composerHeight, flexShrink: 0 }),
    [composerHeight],
  );

  const drawerNode = (
    <SubagentReportDrawer
      open={controller.drawerOpen}
      onClose={controller.closeDrawer}
      boundaryNode={useReactiveBoundaryNode ? streamHostNode : undefined}
      boundaryRef={streamHostRef}
      bottomClearance={bottomClearance}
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
  );

  return (
    <RetainedPanel active>
      <HighlightedSubagentReportContext.Provider value={controller.highlightedTarget}>
        <View testID="drawer-taskbar-pane" style={paneStyle}>
          <View style={STREAM_CONTENT_STYLE}>
            {/* Default mounts SubagentReportDrawer INSIDE the boundary host View, matching view.tsx */}
            <View
              key={hostKey}
              ref={resolvedHostRef}
              testID="drawer-taskbar-stream-host"
              style={STREAM_VIEWPORT_HOST_STYLE}
            >
              {mountDrawerAsSibling ? null : drawerNode}
            </View>
            {mountDrawerAsSibling ? drawerNode : null}
            {showTaskBar ? (
              <ComposerTrackBar>
                <ComposerTrackPill
                  testID="workspace-task-ledger"
                  segments={TASK_LEDGER_SEGMENTS}
                  panelTitle="Workspace tasks"
                >
                  <Text>Task 1</Text>
                </ComposerTrackPill>
              </ComposerTrackBar>
            ) : null}
          </View>
          {composerHeight > 0 ? (
            <View testID="drawer-taskbar-composer" style={composerStyle} />
          ) : null}
        </View>
      </HighlightedSubagentReportContext.Provider>
    </RetainedPanel>
  );
}

function DrawerWithTaskBarHarness(props: Parameters<typeof DrawerWithTaskBarSurface>[0]) {
  return (
    <HarnessShell>
      <MobilePanelsProvider>
        <DrawerWithTaskBarSurface {...props} />
      </MobilePanelsProvider>
    </HarnessShell>
  );
}

async function renderNode(element: React.ReactElement) {
  await act(async () => {
    root.render(element);
  });
}

describe("subagent-reports 2-Tab directory & sort menu (isolated Chromium)", () => {
  beforeEach(async () => {
    await page.viewport(1480, 900);
    await i18n.changeLanguage("zh-CN");
    hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    previousSessions = useSessionStore.getState().sessions;
    useSubagentReportsStore.getState().resetAll();
    vi.mocked(openSubagentFromTopic).mockReset();
    recordedJumps.length = 0;
    recordedController = undefined;

    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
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
  });

  it("keeps the wide desktop rail collapsed by default with zero inset and expands on demand with two fixed tabs, combined proposal+finding order, independent scroll & page memory, non-hijacking scroll-spy, and preserved ↗ open", async () => {
    await page.viewport(1280, 360);
    seedSession(true);
    const allItems = makeTwoTabDataset();

    await renderNode(
      <DirectoryHarness
        panelWidth={1280}
        tightHeight
        items={allItems}
        onControllerRef={recordController}
      />,
    );

    // Wide desktop default (D1): no persistent left rail and zero reserved left inset.
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    expect(recordedController?.canDockWideRail).toBe(true);
    expect(recordedController?.isWideRailDocked).toBe(false);
    expect(recordedController?.effectiveLeftInset).toBe(0);
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    // Expanding on demand via toggleDirectoryVisibility docks the wide 2-tab rail.
    await act(async () => {
      useSubagentReportsStore.getState().toggleDirectoryVisibility(SCOPE_KEY);
    });
    const railEl = queryByTestId(container, "subagent-reports-rail")!;
    expect(railEl).not.toBeNull();
    expect(recordedController?.isWideRailDocked).toBe(true);
    expect(recordedController?.effectiveLeftInset).toBeGreaterThan(0);
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();
    expect(queryByTestId(railEl, "subagent-reports-sort-control")).toBeNull();
    // Redundant title + total count row is removed; Settings2 sits on the same row as the 2 tabs.
    expect(queryByTestId(railEl, "subagent-reports-header")).toBeNull();
    expect(queryByTestId(railEl, "subagent-reports-total-count")).toBeNull();
    expect(railEl.textContent ?? "").not.toContain("本会话汇报目录");
    const railTabRow = queryByTestId(railEl, "subagent-reports-tab-bar-row")!;
    const railTabs = queryByTestId(railEl, "subagent-reports-tabs")!;
    const railSortTrigger = queryByTestId(railEl, "subagent-reports-sort-menu-trigger")!;
    expect(railTabRow.contains(railTabs)).toBe(true);
    expect(railTabRow.contains(railSortTrigger)).toBe(true);
    expect(railSortTrigger.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      railTabs.getBoundingClientRect().right - 1,
    );
    expect(
      queryByTestId(railEl, "subagent-reports-group-count-confirmation")?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");
    expect(
      queryByTestId(railEl, "subagent-reports-tab-count-conclusions")?.getAttribute("data-warning"),
    ).toBeNull();
    expect(queryByTestId(railEl, "subagent-reports-tab-count-conclusions")?.textContent).toBe("9");

    // Fixed 2-tab bar sits outside the constrained list viewport + scroll container; dynamic page
    // sizing fits rows within 260px host without overflow.
    const listScroll = queryByTestId(railEl, "subagent-reports-list-scroll")!;
    expect(listScroll.contains(queryByTestId(railEl, "subagent-reports-tabs")!)).toBe(false);
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);
    expect(listRenderedReportRowIds(railEl)).toHaveLength(3);
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/3",
    );

    // Conclusions tab renders combined finding + proposal order with Proposal badge only on proposals.
    await clickTestIdElement("subagent-reports-tab-conclusions");
    expect(listRenderedReportRowIds(railEl)).toEqual([
      streamReportId("two-tab-f-1"),
      streamReportId("two-tab-p-1"),
      streamReportId("two-tab-f-2"),
    ]);
    expect(
      queryByTestId(railEl, `subagent-report-proposal-tag-${streamReportId("two-tab-p-1")}`)
        ?.textContent,
    ).toBe("方案");
    expect(
      queryByTestId(railEl, `subagent-report-proposal-tag-${streamReportId("two-tab-f-1")}`),
    ).toBeNull();

    // Independent per-tab pagination memory.
    await clickTestIdElement("subagent-reports-pager-next-conclusions");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-conclusions")?.textContent).toBe(
      "2/3",
    );
    expect(listRenderedReportRowIds(railEl)[0]).toBe(streamReportId("two-tab-p-2"));
    await clickTestIdElement("subagent-reports-tab-confirmations");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/3",
    );
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/3",
    );
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "3/3",
    );

    // Right-side scroll updates row highlight WITHOUT stealing manual Tab or page!
    await act(async () => {
      recordedController?.reportVisibleReportIds([streamReportId("two-tab-f-1")]);
    });
    expect(queryByTestId(railEl, "subagent-reports-tab-panel-confirmations")).not.toBeNull();
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "3/3",
    );

    const page3ConfId = streamReportId("two-tab-c-2");
    await act(async () => {
      recordedController?.reportVisibleReportIds([page3ConfId]);
    });
    expect(
      queryByTestId(railEl, `subagent-report-accent-${page3ConfId}`)?.getAttribute("data-active"),
    ).toBe("true");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "3/3",
    );

    // Preserved ↗ direct subagent open with exact remote sourceServerId & sourceAgentId.
    await clickTestIdElement("subagent-reports-pager-prev-confirmations");
    await clickTestIdElement("subagent-reports-pager-prev-confirmations");
    const topConfId = streamReportId("two-tab-c-9");
    const openBtn = queryByTestId(railEl, `subagent-report-open-${topConfId}`)!;
    await act(async () => {
      openBtn.focus();
      openBtn.click();
    });
    expect(openSubagentFromTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        targetServerId: "srv-remote",
        targetAgentId: "sub-c-9",
        mainAgentId: MAIN_AGENT_ID,
        location: "main",
      }),
    );

    // Ultra-tight overflow viewport still preserves independent per-tab scroll offsets across switches.
    await renderNode(
      <DirectoryHarness
        panelWidth={1280}
        panelHeight={HARNESS_OVERFLOW_SCROLL_STYLE.height}
        items={allItems}
        onControllerRef={recordController}
      />,
    );
    await flushResizeObserverFrames();
    const overflowScroll = queryByTestId(container, "subagent-reports-list-scroll")!;
    expect(overflowScroll.scrollHeight).toBeGreaterThan(overflowScroll.clientHeight);
    await act(async () => {
      overflowScroll.scrollTop = 24;
      overflowScroll.dispatchEvent(new Event("scroll"));
    });
    await clickTestIdElement("subagent-reports-tab-conclusions");
    await act(async () => {
      overflowScroll.scrollTop = 12;
      overflowScroll.dispatchEvent(new Event("scroll"));
    });
    await clickTestIdElement("subagent-reports-tab-confirmations");
    expect(Math.round(overflowScroll.scrollTop)).toBe(24);
    await clickTestIdElement("subagent-reports-tab-conclusions");
    expect(Math.round(overflowScroll.scrollTop)).toBe(12);
  });

  it("opens Settings2 sort submenu (id=sort, 2 single-select options) in docked desktop rail and narrow/compact SheetHeader actions, and resets pages on sort change", async () => {
    seedSession(true);
    const allItems = makeSizedTwoTabDataset(16);

    await renderNode(<DirectoryHarness panelWidth={1280} items={allItems} />);
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    await act(async () => {
      useSubagentReportsStore.getState().setRailCollapsed(SCOPE_KEY, false);
    });
    const rail1280 = queryByTestId(container, "subagent-reports-rail")!;
    expect(rail1280).not.toBeNull();
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();
    // 640px wide host dynamically fills >7 rows per page (12 rows/page -> 2 pages for 16 items).
    expect(listRenderedReportRowIds(rail1280).length).toBeGreaterThan(7);
    expect(queryByTestId(rail1280, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/2",
    );

    // Advance BOTH tabs to page 2 before switching sort mode.
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    await clickTestIdElement("subagent-reports-tab-conclusions");
    await clickTestIdElement("subagent-reports-pager-next-conclusions");
    await clickTestIdElement("subagent-reports-tab-confirmations");
    expect(queryByTestId(rail1280, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/2",
    );

    // Docked desktop rail Settings2 menu -> SubTrigger(id=sort, value="最近活跃") -> 2 radio options -> select "创建时间".
    await clickTestIdElement("subagent-reports-sort-menu-trigger");
    await vi.waitFor(() => {
      expect(queryByTestId(document.body, "subagent-reports-sort-subtrigger")).not.toBeNull();
    });
    expect(queryByTestId(document.body, "subagent-reports-sort-subtrigger")?.textContent).toContain(
      "最近活跃",
    );
    await clickTestIdElement("subagent-reports-sort-subtrigger");
    await vi.waitFor(() => {
      expect(queryByTestId(document.body, "subagent-reports-sort-menu-sort")).not.toBeNull();
    });
    const sortSubmenu = queryByTestId(document.body, "subagent-reports-sort-menu-sort")!;
    expect(sortSubmenu.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    expect(
      queryByTestId(document.body, "subagent-reports-sort-last-active")?.getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    expect(
      queryByTestId(document.body, "subagent-reports-sort-created")?.getAttribute("aria-checked"),
    ).not.toBe("true");

    await clickTestIdElement("subagent-reports-sort-created");
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.sortBy).toBe("created");
    });
    // Both tabs reset to page 1 while keeping the user's current tab; conclusions re-sorted by createdAt.
    expect(queryByTestId(rail1280, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/2",
    );
    await clickTestIdElement("subagent-reports-tab-conclusions");
    expect(queryByTestId(rail1280, "subagent-reports-pager-page-conclusions")?.textContent).toBe(
      "1/2",
    );
    expect(listRenderedReportRowIds(rail1280)[0]).toBe(streamReportId("sized-conc-1"));

    // Advance Conclusions to page 2, shrink to narrow 760px and compact 390px Drawer:
    // Rail undocks automatically and Drawer mounts the SAME Settings2 sort menu while remembering tab + page 2!
    await clickTestIdElement("subagent-reports-pager-next-conclusions");
    await page.viewport(760, 640);
    await renderNode(<DirectoryHarness panelWidth={760} items={allItems} />);
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    const drawer760 = queryByTestId(document.body, "subagent-reports-drawer")!;
    expect(drawer760).not.toBeNull();
    expect(queryByTestId(drawer760, "subagent-reports-header")).toBeNull();
    expect(queryByTestId(drawer760, "subagent-reports-total-count")).toBeNull();
    expect(drawer760.textContent ?? "").not.toContain("本会话汇报目录");
    expect(queryByTestId(drawer760, "subagent-reports-sort-menu-trigger")).not.toBeNull();
    expect(queryByTestId(drawer760, "subagent-reports-drawer-close")).not.toBeNull();
    expect(queryByTestId(drawer760, "subagent-reports-pager-page-conclusions")?.textContent).toBe(
      "2/2",
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, false);
    });
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    await page.viewport(390, 844);
    await renderNode(<DirectoryHarness panelWidth={390} items={allItems} />);
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    const drawerEl = queryByTestId(document.body, "subagent-reports-drawer")!;
    expect(drawerEl).not.toBeNull();
    expect(queryByTestId(drawerEl, "subagent-reports-header")).toBeNull();
    expect(queryByTestId(drawerEl, "subagent-reports-total-count")).toBeNull();
    expect(drawerEl.textContent ?? "").not.toContain("本会话汇报目录");
    expect(queryByTestId(drawerEl, "subagent-reports-tab-panel-conclusions")).not.toBeNull();
    expect(queryByTestId(drawerEl, "subagent-reports-pager-page-conclusions")?.textContent).toMatch(
      /^2\//,
    );

    const narrowSortTrigger = queryByTestId(drawerEl, "subagent-reports-sort-menu-trigger")!;
    const narrowCloseBtn = queryByTestId(drawerEl, "subagent-reports-drawer-close")!;
    const narrowTabRow = queryByTestId(drawerEl, "subagent-reports-tab-bar-row")!;
    expect(narrowTabRow.contains(narrowSortTrigger)).toBe(true);
    expect(narrowTabRow.contains(narrowCloseBtn)).toBe(true);
    expect(narrowSortTrigger).not.toBeNull();
    await act(async () => {
      narrowSortTrigger.click();
    });
    await vi.waitFor(() => {
      expect(queryByTestId(document.body, "subagent-reports-sort-subtrigger")).not.toBeNull();
    });
    expect(queryByTestId(document.body, "subagent-reports-sort-subtrigger")?.textContent).toContain(
      "创建时间",
    );
    await clickTestIdElement("subagent-reports-sort-subtrigger");
    await vi.waitFor(() => {
      expect(queryByTestId(document.body, "subagent-reports-sort-last-active")).not.toBeNull();
    });
    await clickTestIdElement("subagent-reports-sort-last-active");
    await vi.waitFor(() => {
      expect(useSubagentReportsStore.getState().scopes[SCOPE_KEY]?.sortBy).toBe("lastActive");
    });
    expect(queryByTestId(drawerEl, "subagent-reports-pager-page-conclusions")?.textContent).toMatch(
      /^1\//,
    );
  });

  it("verifies confirmation stay-on-read vs removal-on-structured-reply for both legacy no-topic Main Control and topic-mode structured reply", async () => {
    seedSession(true);

    const conf1 = makeReportCall({
      id: "legacy-notopic-c1",
      sourceMessageId: "lnt-c1",
      reportKind: "confirmation",
      senderId: "sub-1",
      senderTitle: "Schema Worker",
      text: "Approve legacy no-topic migration",
      createdAt: "2026-12-03T10:00:00.000Z",
      lastActiveAt: "2026-12-03T10:10:00.000Z",
    });
    const conf2 = makeReportCall({
      id: "legacy-notopic-c2",
      sourceMessageId: "lnt-c2",
      reportKind: "confirmation",
      senderId: "sub-2",
      senderTitle: "Infra Worker",
      text: "Approve topic rollback window",
      createdAt: "2026-12-03T10:01:00.000Z",
      lastActiveAt: "2026-12-03T10:05:00.000Z",
    });
    const finding1 = makeReportCall({
      id: "legacy-notopic-f1",
      sourceMessageId: "lnt-f1",
      reportKind: "finding",
      senderId: "sub-1",
      text: "Legacy finding note",
      createdAt: "2026-12-03T09:50:00.000Z",
      lastActiveAt: "2026-12-03T09:55:00.000Z",
    });
    const c1Id = streamReportId("legacy-notopic-c1");
    const c2Id = streamReportId("legacy-notopic-c2");

    await renderNode(
      <DirectoryHarness
        panelWidth={1280}
        workspaceHasTopic={false}
        items={[conf1, conf2, finding1]}
      />,
    );
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    await act(async () => {
      useSubagentReportsStore.getState().setRailCollapsed(SCOPE_KEY, false);
    });
    expect(queryByTestId(container, "subagent-reports-rail")).not.toBeNull();

    expect(
      queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
    ).toBe("2");
    expect(
      queryByTestId(document.body, "subagent-reports-tab-count-conclusions")?.textContent,
    ).toBe("1");

    // 1. Single view / mark-read clears row unread accent ONLY; confirmation stays in Pending tab.
    await clickTestIdElement(`subagent-report-jump-${c1Id}`);
    expect(recordedJumps).toHaveLength(1);
    await act(async () => {
      recordedJumps[0]?.onLanded();
    });
    expect(queryByTestId(container, "subagent-reports-rail")).not.toBeNull();
    expect(
      queryByTestId(document.body, `subagent-report-accent-${c1Id}`)?.getAttribute("data-warning"),
    ).toBeNull();
    expect(queryByTestId(document.body, `subagent-report-row-${c1Id}`)).not.toBeNull();
    expect(
      queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
    ).toBe("2");
    expect(
      queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.getAttribute(
        "data-warning",
      ),
    ).toBe("true");

    // 2. Real structured quoted reply in legacy no-topic Main Control resolves c1 (2 -> 1).
    const sendAgentMessage = vi
      .fn()
      .mockImplementation(
        async (
          _agentId: string,
          _text: string,
          options?: { reportReplyId?: string; reportReplyAttemptId?: string },
        ) => ({
          reportReplyId: options?.reportReplyId,
          reportReplyAttemptId: options?.reportReplyAttemptId,
        }),
      );
    const replyWorkspaceTopic = vi
      .fn()
      .mockImplementation(
        async (req: {
          workspaceId: string;
          mainAgentId: string;
          topicKey: string;
          taskId?: string;
          rootMessageId?: string;
          clientMessageId: string;
          text: string;
        }) => ({
          workspaceId: req.workspaceId,
          topicKey: req.topicKey,
          routedTo: "lead",
          targetAgentId: "sub-2",
          error: null,
          entry: {
            entryId: "persisted-topic-reply-1",
            workspaceId: req.workspaceId,
            mainAgentId: req.mainAgentId,
            topicKey: req.topicKey,
            taskId: req.taskId,
            rootMessageId: req.rootMessageId,
            seq: 1,
            role: "user_followup" as const,
            origin: "user_reply" as const,
            routedAgentId: "sub-2",
            sourceMessageId: req.clientMessageId,
            text: req.text,
            status: "completed" as const,
            createdAt: "2026-12-03T11:01:00.000Z",
            updatedAt: "2026-12-03T11:01:00.000Z",
          },
        }),
      );
    const runtime = getHostRuntimeStore();
    const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
    const snapshot = {
      connectionStatus: "online",
      client: {
        sendAgentMessage,
        replyWorkspaceTopic,
        supportsAgentReportReplyReceipt: () => true,
      },
    } as unknown as HostRuntimeSnapshot;
    const snapshotSpy = vi
      .spyOn(runtime, "getSnapshot")
      .mockImplementation((id) => (id === SERVER_ID ? snapshot : originalGetSnapshot(id)));
    try {
      const quote1 = createQuoteAttachment({
        id: "q-legacy-c1",
        text: "Approve legacy no-topic migration",
        sourceMessageId: "lnt-c1",
        reportId: c1Id,
      });
      await act(async () => {
        await dispatchComposerAgentMessage({
          client: {
            sendAgentMessage,
            supportsAgentReportReplyReceipt: () => true,
            uploadFile: vi.fn(),
          },
          agentId: MAIN_AGENT_ID,
          text: "Approved migration window",
          attachments: [quote1],
          clientMessageId: "cmsg-legacy-c1",
          reportResolutionScope: {
            serverId: SERVER_ID,
            workspaceId: WORKSPACE_ID,
            mainAgentId: MAIN_AGENT_ID,
          },
          encodeImages: async () => [],
          submission: createMessageSubmissionWriter(SERVER_ID),
        });
      });
      await vi.waitFor(() => {
        expect(
          queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
        ).toBe("1");
      });
      expect(queryByTestId(document.body, `subagent-report-row-${c1Id}`)).toBeNull();
      expect(queryByTestId(document.body, `subagent-report-row-${c2Id}`)).not.toBeNull();

      // 3. Real structured topic reply confirmation resolves c2 (1 -> 0), clears Pending warning,
      //    auto-switches to Conclusions when user never manually locked Pending, and renders empty state on click.
      const quote2 = createQuoteAttachment({
        id: "q-topic-c2",
        text: "Approve topic rollback window",
        topicKey: "task:T-rollback",
        taskId: "T-rollback",
        rootMessageId: "root-rollback",
        sourceMessageId: "lnt-c2",
        reportId: c2Id,
      });
      await act(async () => {
        await expect(
          submitActiveTopicReply({
            queryClient: new QueryClient(),
            serverId: SERVER_ID,
            workspaceId: WORKSPACE_ID,
            agentId: MAIN_AGENT_ID,
            activeReplyTopic: {
              topicKey: "task:T-rollback",
              taskId: "T-rollback",
              rootMessageId: "root-rollback",
              promptPreview: "Rollback window",
              routeMode: "auto",
            },
            payload: { text: "Approved rollback window", attachments: [quote2], cwd: "/repo" },
            supportsTopicThreads: true,
            supportsForgeAttachments: true,
            disconnectedMessage: "Disconnected",
          }),
        ).resolves.toBe(true);
      });
      await vi.waitFor(() => {
        expect(
          queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.textContent,
        ).toBe("0");
      });
      expect(
        queryByTestId(document.body, "subagent-reports-group-count-confirmation")?.getAttribute(
          "data-warning",
        ),
      ).toBeNull();
      expect(queryByTestId(document.body, "subagent-reports-tab-panel-conclusions")).not.toBeNull();
      expect(
        queryByTestId(document.body, `subagent-report-row-${streamReportId("legacy-notopic-f1")}`),
      ).not.toBeNull();
      await clickTestIdElement("subagent-reports-tab-confirmations");
      expect(
        queryByTestId(document.body, "subagent-reports-empty-confirmations")?.textContent,
      ).toBe("暂无待确认");
    } finally {
      snapshotSpy.mockRestore();
    }
  });

  it("fills wide desktop height dynamically without fixed 7-item cap, uses pointer button sizing, hides pager when items fit, and never overlaps a bottom task bar", async () => {
    await page.viewport(1480, 1020);
    seedSession(true);
    const items16 = makeSizedTwoTabDataset(16);

    // 1. Wide 696px host (list viewport ~659px): fills >7 rows per page matching the exact DOM
    //    formula, zero vertical overflow, minimal bottom whitespace (< 1 row stride), and 20x20 pointer buttons.
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={696} items={items16} />);
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    await act(async () => {
      useSubagentReportsStore.getState().setRailCollapsed(SCOPE_KEY, false);
    });
    const rail = queryByTestId(container, "subagent-reports-rail")!;
    const listViewport = queryByTestId(rail, "subagent-reports-list-viewport")!;
    const listScroll = queryByTestId(rail, "subagent-reports-list-scroll")!;
    const pager = queryByTestId(rail, "subagent-reports-pager-confirmations")!;

    const firstRowId = listRenderedReportRowIds(rail)[0]!;
    const firstRowEl = queryByTestId(rail, `subagent-report-row-${firstRowId}`)!;
    const firstOpenBtn = queryByTestId(rail, `subagent-report-open-${firstRowId}`)!;
    const nextBtn = queryByTestId(rail, "subagent-reports-pager-next-confirmations")!;
    const viewportRect = listViewport.getBoundingClientRect();
    const pagerRect = pager.getBoundingClientRect();
    const measuredRowHeight = Math.round(firstRowEl.getBoundingClientRect().height);
    const measuredPagerHeight = Math.round(pagerRect.height);

    // Wide desktop pointer buttons use 20x20 small chrome (docs/design.md), not hardcoded 44x44 touch size.
    expect(Math.round(nextBtn.getBoundingClientRect().height)).toBe(20);
    expect(Math.round(firstOpenBtn.getBoundingClientRect().height)).toBe(20);
    expect(measuredPagerHeight).toBe(24);
    expect(measuredRowHeight).toBeGreaterThanOrEqual(44);

    const expected696 = resolveDynamicReportPageCapacity({
      availableHeight: Math.floor(viewportRect.height + 0.01),
      verticalPadding: 16,
      rowGap: 2,
      rowHeight: measuredRowHeight,
      pagerHeight: measuredPagerHeight,
    });
    expect(expected696.pageSizeWithPager).toBeGreaterThan(7);
    expect(listRenderedReportRowIds(rail)).toHaveLength(expected696.pageSizeWithPager);
    expect(queryByTestId(rail, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/2",
    );
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);
    expect(pagerRect.bottom).toBeLessThanOrEqual(viewportRect.bottom + 1);
    expect(viewportRect.bottom - pagerRect.bottom).toBeLessThan(measuredRowHeight + 2 + 16);

    // 2. Few items that fit without pager (`total <= maxItemsWithoutPager`): renders all items with NO pager.
    const exactNoPagerItems = makeSizedTwoTabDataset(expected696.maxItemsWithoutPager);
    await renderNode(
      <DirectoryHarness panelWidth={1280} panelHeight={696} items={exactNoPagerItems} />,
    );
    expect(listRenderedReportRowIds(rail)).toHaveLength(expected696.maxItemsWithoutPager);
    expect(queryByTestId(rail, "subagent-reports-pager-confirmations")).toBeNull();
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);

    // 3. Tall host (946px -> list viewport ~909px): all 16 items fit on 1 page with NO pager.
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={946} items={items16} />);
    await flushResizeObserverFrames();
    expect(listRenderedReportRowIds(rail)).toHaveLength(16);
    expect(queryByTestId(rail, "subagent-reports-pager-confirmations")).toBeNull();
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);

    // 4. Bottom task bar growth shrinks available rail height dynamically without overlapping the task bar.
    await renderNode(
      <DirectoryHarness panelWidth={1280} panelHeight={696} taskBarHeight={140} items={items16} />,
    );
    await flushResizeObserverFrames();
    const taskBar = queryByTestId(container, "mock-bottom-task-bar")!;
    const railRectWithBar = rail.getBoundingClientRect();
    const taskBarRect = taskBar.getBoundingClientRect();
    const pagerWithBar = queryByTestId(rail, "subagent-reports-pager-confirmations")!;
    expect(railRectWithBar.bottom).toBeLessThanOrEqual(taskBarRect.top + 1);
    expect(pagerWithBar.getBoundingClientRect().bottom).toBeLessThanOrEqual(taskBarRect.top + 1);
    expect(listRenderedReportRowIds(rail).length).toBeLessThan(expected696.pageSizeWithPager);
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);
  });

  it("preserves both tabs' page anchors across resizes via top reportId (with missing-item original-order fallback) and only zeroes scroll on manual page flip", async () => {
    await page.viewport(1480, 900);
    seedSession(true);
    const items20 = makeSizedTwoTabDataset(20);

    // Start at height 340 (listViewport ~303px -> 5 rows/page with 48px rows -> 4 pages for 20 items).
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={340} items={items20} />);
    expect(queryByTestId(container, "subagent-reports-rail")).toBeNull();
    await act(async () => {
      useSubagentReportsStore.getState().setRailCollapsed(SCOPE_KEY, false);
    });
    const rail = queryByTestId(container, "subagent-reports-rail")!;
    expect(listRenderedReportRowIds(rail)).toHaveLength(5);
    expect(queryByTestId(rail, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/4",
    );

    // Advance Confirmations to page 3 (index 10..14) and remember its top reportId.
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    expect(queryByTestId(rail, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "3/4",
    );
    const confPage3TopId = listRenderedReportRowIds(rail)[0]!;

    // Switch to Conclusions, advance to page 2 (index 5..9), remember its top reportId.
    await clickTestIdElement("subagent-reports-tab-conclusions");
    await clickTestIdElement("subagent-reports-pager-next-conclusions");
    expect(queryByTestId(rail, "subagent-reports-pager-page-conclusions")?.textContent).toBe("2/4");
    const concPage2TopId = listRenderedReportRowIds(rail)[0]!;

    // Stretch container taller to 490px (listViewport ~453px -> 8 rows/page -> 3 pages):
    // BOTH active Conclusions AND inactive Confirmations re-anchor from their old page-top reportIds!
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={490} items={items20} />);
    await flushResizeObserverFrames();
    expect(listRenderedReportRowIds(rail)).toHaveLength(8);
    expect(queryByTestId(rail, "subagent-reports-pager-page-conclusions")?.textContent).toBe("1/3");
    expect(listRenderedReportRowIds(rail)).toContain(concPage2TopId);

    // Switch back to Confirmations: must land on page 2/3 containing confPage3TopId (index 10 -> floor(10/8)+1 = 2)!
    await clickTestIdElement("subagent-reports-tab-confirmations");
    expect(queryByTestId(rail, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/3",
    );
    expect(listRenderedReportRowIds(rail)).toContain(confPage3TopId);

    // Advance to page 3/3 (indices 16..19), capture top item (index 16), then remove that item
    // while resizing to 340px (5 rows/page): missing anchor falls back to original index and clamps atomically.
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    expect(queryByTestId(rail, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "3/3",
    );
    const missingTopId = listRenderedReportRowIds(rail)[0]!;
    const trimmedItems = items20.filter((item) => streamReportId(item.id) !== missingTopId);
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={340} items={trimmedItems} />);
    await flushResizeObserverFrames();
    expect(queryByTestId(rail, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "4/4",
    );
    expect(listRenderedReportRowIds(rail).length).toBeGreaterThan(0);

    // Scroll reset contract: resize never zeroes scrollTop; manual Prev/Next flip zeroes scrollTop.
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={92} items={items20} />);
    await flushResizeObserverFrames();
    const listScroll = queryByTestId(rail, "subagent-reports-list-scroll")!;
    expect(listScroll.scrollHeight).toBeGreaterThan(listScroll.clientHeight);
    await act(async () => {
      listScroll.scrollTop = 20;
      listScroll.dispatchEvent(new Event("scroll"));
    });
    expect(Math.round(listScroll.scrollTop)).toBe(20);

    // Resize slightly while still overflowing: scrollTop stays non-zero (not reset by resize).
    await renderNode(<DirectoryHarness panelWidth={1280} panelHeight={98} items={items20} />);
    await flushResizeObserverFrames();
    expect(Math.round(listScroll.scrollTop)).toBeGreaterThan(0);

    // Manual page flip zeroes scrollTop immediately.
    await clickTestIdElement("subagent-reports-pager-prev-confirmations");
    expect(Math.round(listScroll.scrollTop)).toBe(0);
  });

  it("sizes simultaneously mounted rail and drawer independently from their own viewports without cross-overwriting pages", async () => {
    await page.viewport(1480, 900);
    seedSession(true);
    const items16 = makeSizedTwoTabDataset(16);
    const reports = projectSubagentReports({ serverId: SERVER_ID, items: items16 });
    const groups = buildSortedReportGroups(reports, "lastActive");

    await renderNode(<DualViewportHarness groups={groups} totalCount={reports.length} />);
    const railHost = queryByTestId(container, "dual-rail-host")!;
    const drawerHost = queryByTestId(container, "dual-drawer-host")!;

    // Tall rail (~659px viewport) fits 12 rows/page (1/2); short drawer (~303px viewport) fits 5 rows/page (1/4).
    const initialRailCount = listRenderedReportRowIds(railHost).length;
    const initialDrawerCount = listRenderedReportRowIds(drawerHost).length;
    expect(initialRailCount).toBeGreaterThan(7);
    expect(initialDrawerCount).toBeLessThan(initialRailCount);
    expect(queryByTestId(railHost, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/2",
    );
    expect(
      queryByTestId(drawerHost, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe("1/4");

    // Flipping Drawer to page 2 and page 3 MUST NOT overwrite Rail's local page (stays 1/2).
    await clickTestIdElement("subagent-reports-pager-next-confirmations", drawerHost);
    await clickTestIdElement("subagent-reports-pager-next-confirmations", drawerHost);
    expect(
      queryByTestId(drawerHost, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe("3/4");
    expect(queryByTestId(railHost, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/2",
    );

    // Flipping Rail to page 2 MUST NOT overwrite Drawer's local page (stays 3/4).
    await clickTestIdElement("subagent-reports-pager-next-confirmations", railHost);
    expect(queryByTestId(railHost, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/2",
    );
    expect(
      queryByTestId(drawerHost, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe("3/4");

    // Resizing ONLY Rail recalculates Rail's capacity/anchor while leaving Drawer completely untouched.
    await clickTestIdElement("shrink-dual-rail", container);
    await flushResizeObserverFrames();
    expect(listRenderedReportRowIds(railHost).length).toBeLessThan(initialRailCount);
    expect(
      queryByTestId(drawerHost, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe("3/4");
    expect(listRenderedReportRowIds(drawerHost)).toHaveLength(initialDrawerCount);
  });

  it("keeps the 820x800 right drawer strictly clear of the mounted workspace task bar, adapts to composer growth, and preserves modal dismiss and click-to-land semantics", async () => {
    await page.viewport(820, 800);
    seedSession(true);
    const items16 = makeSizedTwoTabDataset(16);
    const wideClearance = resolveComposerTrackControlClearance(false);

    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={132}
        showTaskBar
        bottomClearance={wideClearance}
        items={items16}
        onControllerRef={recordController}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const drawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const directory = queryByTestId(drawer, "subagent-reports-directory")!;
    const listViewport = queryByTestId(drawer, "subagent-reports-list-viewport")!;
    const listScroll = queryByTestId(drawer, "subagent-reports-list-scroll")!;
    const taskScroll = queryByTestId(container, "composer-track-scroll")!;
    const taskSegment = queryByTestId(container, "workspace-task-ledger-segment-0")!;

    expect(drawer).not.toBeNull();
    expect(taskScroll).not.toBeNull();
    expect(taskSegment).not.toBeNull();

    const drawerRect = drawer.getBoundingClientRect();
    const directoryRect = directory.getBoundingClientRect();
    const viewportRect = listViewport.getBoundingClientRect();
    const taskScrollRect = taskScroll.getBoundingClientRect();
    const taskSegRect = taskSegment.getBoundingClientRect();

    expect(taskSegRect.width).toBeGreaterThan(0);
    expect(taskSegRect.height).toBeGreaterThan(0);
    expect(drawerRect.bottom).toBeLessThanOrEqual(taskSegRect.top);
    expect(directoryRect.bottom).toBeLessThanOrEqual(taskSegRect.top);
    expect(viewportRect.bottom).toBeLessThanOrEqual(taskSegRect.top);
    expect(computeRectIntersection(drawerRect, taskSegRect).area).toBe(0);
    expect(computeRectIntersection(directoryRect, taskSegRect).area).toBe(0);
    expect(computeRectIntersection(viewportRect, taskSegRect).area).toBe(0);
    expect(computeRectIntersection(drawerRect, taskScrollRect).area).toBe(0);
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);
    const initialRowCount = listRenderedReportRowIds(drawer).length;
    expect(initialRowCount).toBeGreaterThan(7);

    // Growing the composer shifts the mounted task bar upward; the drawer shrinks via ResizeObserver
    // and keeps zero overlap with zero vertical overflow.
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={240}
        showTaskBar
        bottomClearance={wideClearance}
        items={items16}
        onJump={recordPendingJump}
        onControllerRef={recordController}
      />,
    );
    await flushResizeObserverFrames();

    const grownDrawerRect = drawer.getBoundingClientRect();
    const grownTaskSegRect = taskSegment.getBoundingClientRect();
    expect(grownTaskSegRect.top).toBeLessThan(taskSegRect.top);
    expect(grownDrawerRect.bottom).toBeLessThan(drawerRect.bottom);
    expect(grownDrawerRect.bottom).toBeLessThanOrEqual(grownTaskSegRect.top);
    expect(computeRectIntersection(grownDrawerRect, grownTaskSegRect).area).toBe(0);
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);
    expect(listRenderedReportRowIds(drawer).length).toBeLessThan(initialRowCount);

    // Click-to-land keeps drawer open until onLanded runs, then closes it.
    const firstRowId = listRenderedReportRowIds(drawer)[0]!;
    await clickTestIdElement(`subagent-report-jump-${firstRowId}`, drawer);
    expect(recordedJumps).toHaveLength(1);
    expect(queryByTestId(document.body, "subagent-reports-drawer")).not.toBeNull();
    await act(async () => {
      recordedJumps[0]!.onLanded();
    });
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    // Reopen and verify Escape closes the modal drawer.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();
    const reopenedDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    expect(reopenedDrawer).not.toBeNull();
    await act(async () => {
      reopenedDrawer.focus();
      reopenedDrawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    // Reopen and verify clicking the backdrop outside the drawer dismisses it.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();
    const backdropHit = document.elementFromPoint(100, 200) as HTMLElement | null;
    expect(backdropHit).not.toBeNull();
    expect(queryByTestId(document.body, "subagent-reports-drawer")!.contains(backdropHit)).toBe(
      false,
    );
    await act(async () => {
      backdropHit!.click();
    });
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();
  });

  it("keeps the 390x800 phone bottom drawer clear of the workspace task bar and handles ultra-short and no-task-bar viewports cleanly", async () => {
    await page.viewport(390, 800);
    seedSession(true);
    const items16 = makeSizedTwoTabDataset(16);
    const compactClearance = resolveComposerTrackControlClearance(true);

    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={800}
        composerHeight={136}
        showTaskBar
        bottomClearance={compactClearance}
        items={items16}
        onControllerRef={recordController}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const drawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const directory = queryByTestId(drawer, "subagent-reports-directory")!;
    const listViewport = queryByTestId(drawer, "subagent-reports-list-viewport")!;
    const listScroll = queryByTestId(drawer, "subagent-reports-list-scroll")!;
    const taskScroll = queryByTestId(container, "composer-track-scroll")!;
    const taskSegment = queryByTestId(container, "workspace-task-ledger-segment-0")!;

    const drawerRect = drawer.getBoundingClientRect();
    const directoryRect = directory.getBoundingClientRect();
    const viewportRect = listViewport.getBoundingClientRect();
    const taskScrollRect = taskScroll.getBoundingClientRect();
    const taskSegRect = taskSegment.getBoundingClientRect();

    expect(taskSegRect.width).toBeGreaterThan(0);
    expect(taskSegRect.height).toBeGreaterThan(0);
    expect(drawerRect.height).toBeGreaterThanOrEqual(240);
    expect(drawerRect.bottom).toBeLessThanOrEqual(taskSegRect.top);
    expect(directoryRect.bottom).toBeLessThanOrEqual(taskSegRect.top);
    expect(viewportRect.bottom).toBeLessThanOrEqual(taskSegRect.top);
    expect(computeRectIntersection(drawerRect, taskSegRect).area).toBe(0);
    expect(computeRectIntersection(directoryRect, taskSegRect).area).toBe(0);
    expect(computeRectIntersection(viewportRect, taskSegRect).area).toBe(0);
    expect(computeRectIntersection(drawerRect, taskScrollRect).area).toBe(0);
    expect(listScroll.scrollHeight).toBeLessThanOrEqual(listScroll.clientHeight);
    expect(listRenderedReportRowIds(drawer).length).toBeGreaterThan(0);

    // Clicking the dimmed backdrop above the floated compact drawer dismisses it.
    const topBackdropHit = document.elementFromPoint(195, 24) as HTMLElement | null;
    expect(topBackdropHit).not.toBeNull();
    expect(drawer.contains(topBackdropHit)).toBe(false);
    await act(async () => {
      topBackdropHit!.click();
    });
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    // Ultra-short viewport (390x360): still zero overlap with task bar while keeping usable height.
    await page.viewport(390, 360);
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={360}
        composerHeight={96}
        showTaskBar
        bottomClearance={compactClearance}
        items={items16}
        onControllerRef={recordController}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const shortDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const shortTaskSeg = queryByTestId(container, "workspace-task-ledger-segment-0")!;
    const shortDrawerRect = shortDrawer.getBoundingClientRect();
    const shortTaskRect = shortTaskSeg.getBoundingClientRect();
    expect(shortDrawerRect.height).toBeGreaterThanOrEqual(180);
    expect(shortDrawerRect.bottom).toBeLessThanOrEqual(shortTaskRect.top);
    expect(computeRectIntersection(shortDrawerRect, shortTaskRect).area).toBe(0);
    expect(listRenderedReportRowIds(shortDrawer).length).toBeGreaterThan(0);

    // Ultra-short viewport (390x240) with mounted task bar: never trades away zero overlap for a
    // fixed 120px floor, and keeps the drawer close button clickable.
    await act(async () => {
      await page.viewport(390, 240);
    });
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={240}
        composerHeight={120}
        showTaskBar
        bottomClearance={compactClearance}
        items={items16}
        onControllerRef={recordController}
      />,
    );
    await flushResizeObserverFrames();
    const tinyDrawerRect = shortDrawer.getBoundingClientRect();
    const tinyTaskRect = shortTaskSeg.getBoundingClientRect();
    expect(tinyDrawerRect.bottom).toBeLessThanOrEqual(tinyTaskRect.top);
    expect(computeRectIntersection(tinyDrawerRect, tinyTaskRect).area).toBe(0);
    const tinyCloseBtn = queryByTestId(shortDrawer, "subagent-reports-drawer-close")!;
    expect(tinyCloseBtn).not.toBeNull();
    expect(tinyCloseBtn.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(tinyCloseBtn.getBoundingClientRect().bottom).toBeLessThanOrEqual(tinyDrawerRect.bottom);
    await clickTestIdElement("subagent-reports-drawer-close", shortDrawer);
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    // No composer / no task bar (bottomClearance=0, full-height stream host): full bottom-sheet height.
    await act(async () => {
      await page.viewport(390, 800);
    });
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={800}
        composerHeight={0}
        showTaskBar={false}
        bottomClearance={0}
        items={items16}
        onControllerRef={recordController}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();
    const fullSheetDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const fullSheetRect = fullSheetDrawer.getBoundingClientRect();
    expect(Math.round(fullSheetRect.bottom)).toBe(800);
    expect(fullSheetRect.height).toBeGreaterThanOrEqual(500);
  });

  it("recovers drawer clearance when ancestor boundary ref detaches/reattaches on open, mounts simultaneously with open drawer, or swaps host DOM nodes", async () => {
    await page.viewport(820, 800);
    seedSession(true);
    const items16 = makeSizedTwoTabDataset(16);
    const wideClearance = resolveComposerTrackControlClearance(false);

    // 1. Reproduce Unistyles callback-ref churn on an ancestor View when opening/reopening the drawer.
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={132}
        showTaskBar
        bottomClearance={wideClearance}
        simulateUnistylesRefChurn
        items={items16}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const drawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const taskSeg = queryByTestId(container, "workspace-task-ledger-segment-0")!;
    const initialDrawerRect = drawer.getBoundingClientRect();
    expect(drawer.isConnected).toBe(true);
    expect(initialDrawerRect.width).toBeGreaterThan(0);
    expect(initialDrawerRect.height).toBeGreaterThan(0);
    expect(initialDrawerRect.bottom).toBeLessThanOrEqual(taskSeg.getBoundingClientRect().top);
    expect(computeRectIntersection(initialDrawerRect, taskSeg.getBoundingClientRect()).area).toBe(
      0,
    );

    // 2. Replace the ancestor host DOM node (key 0 -> key 1) with a taller composer: re-query the
    //    newly mounted portal drawer (never assert on the detached old element!).
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={240}
        showTaskBar
        bottomClearance={wideClearance}
        hostKey={1}
        simulateUnistylesRefChurn
        items={items16}
      />,
    );
    await flushResizeObserverFrames();
    const replacedDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const replacedTaskSeg = queryByTestId(container, "workspace-task-ledger-segment-0")!;
    expect(replacedDrawer).not.toBeNull();
    expect(replacedDrawer).not.toBe(drawer);
    expect(drawer.isConnected).toBe(false);
    expect(replacedDrawer.isConnected).toBe(true);
    const replacedDrawerRect = replacedDrawer.getBoundingClientRect();
    const replacedTaskRect = replacedTaskSeg.getBoundingClientRect();
    expect(replacedDrawerRect.width).toBeGreaterThan(0);
    expect(replacedDrawerRect.height).toBeGreaterThan(0);
    expect(replacedDrawerRect.bottom).toBeLessThan(initialDrawerRect.bottom);
    expect(replacedDrawerRect.bottom).toBeLessThanOrEqual(replacedTaskRect.top);
    expect(computeRectIntersection(replacedDrawerRect, replacedTaskRect).area).toBe(0);

    // 3. Keep the SAME drawer mounted as a sibling while swapping its host DOM node (key 1 -> key 2)
    //    and then resizing the new host up & down to prove old ResizeObserver cleanup & new observer binding.
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={132}
        showTaskBar
        bottomClearance={wideClearance}
        hostKey={1}
        mountDrawerAsSibling
        items={items16}
      />,
    );
    await flushResizeObserverFrames();
    const stableDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    expect(stableDrawer.isConnected).toBe(true);
    const beforeSwapRect = stableDrawer.getBoundingClientRect();
    expect(beforeSwapRect.height).toBeGreaterThan(0);

    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={240}
        showTaskBar
        bottomClearance={wideClearance}
        hostKey={2}
        mountDrawerAsSibling
        items={items16}
      />,
    );
    await flushResizeObserverFrames();
    const afterSwapDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const afterSwapTaskSeg = queryByTestId(container, "workspace-task-ledger-segment-0")!;
    expect(afterSwapDrawer).toBe(stableDrawer);
    expect(stableDrawer.isConnected).toBe(true);
    const afterSwapRect = stableDrawer.getBoundingClientRect();
    expect(afterSwapRect.height).toBeGreaterThan(0);
    expect(afterSwapRect.bottom).toBeLessThan(beforeSwapRect.bottom);
    expect(afterSwapRect.bottom).toBeLessThanOrEqual(afterSwapTaskSeg.getBoundingClientRect().top);
    expect(
      computeRectIntersection(afterSwapRect, afterSwapTaskSeg.getBoundingClientRect()).area,
    ).toBe(0);

    // Shrink composer on the NEW host node (240 -> 160): drawer bottom expands downward via new observer.
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={160}
        showTaskBar
        bottomClearance={wideClearance}
        hostKey={2}
        mountDrawerAsSibling
        items={items16}
      />,
    );
    await flushResizeObserverFrames();
    const afterRegrowRect = stableDrawer.getBoundingClientRect();
    const afterRegrowTaskRect = afterSwapTaskSeg.getBoundingClientRect();
    expect(afterRegrowRect.bottom).toBeGreaterThan(afterSwapRect.bottom);
    expect(afterRegrowRect.bottom).toBeLessThanOrEqual(afterRegrowTaskRect.top);
    expect(computeRectIntersection(afterRegrowRect, afterRegrowTaskRect).area).toBe(0);

    // 4. Simultaneous fresh mount with drawer ALREADY open using only a mutable ancestor `boundaryRef`
    //    (child useLayoutEffect runs BEFORE ancestor host ref attaches in the same commit).
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={820}
        panelHeight={800}
        composerHeight={132}
        showTaskBar
        bottomClearance={wideClearance}
        useReactiveBoundaryNode={false}
        items={items16}
      />,
    );
    await flushResizeObserverFrames();

    const refOnlyDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const refOnlyTaskSeg = queryByTestId(container, "workspace-task-ledger-segment-0")!;
    const refOnlyRect = refOnlyDrawer.getBoundingClientRect();
    expect(refOnlyDrawer.isConnected).toBe(true);
    expect(refOnlyRect.width).toBeGreaterThan(0);
    expect(refOnlyRect.height).toBeGreaterThan(0);
    expect(refOnlyRect.bottom).toBeLessThanOrEqual(refOnlyTaskSeg.getBoundingClientRect().top);
    expect(computeRectIntersection(refOnlyRect, refOnlyTaskSeg.getBoundingClientRect()).area).toBe(
      0,
    );
  });

  it("restores both tabs' top reportId anchor after closing the drawer, resizing 390x800 -> 390x520, and reopening (including missing-anchor fallback)", async () => {
    await page.viewport(390, 800);
    seedSession(true);
    const items24 = makeSizedTwoTabDataset(24);
    const compactClearance = resolveComposerTrackControlClearance(true);

    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={800}
        composerHeight={136}
        showTaskBar
        bottomClearance={compactClearance}
        items={items24}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const drawer800 = queryByTestId(document.body, "subagent-reports-drawer")!;
    const initialPageSize = listRenderedReportRowIds(drawer800).length;
    expect(initialPageSize).toBeGreaterThanOrEqual(6);

    // Advance Confirmations to page 3 and capture its top reportId + 0-based order index.
    await clickTestIdElement("subagent-reports-pager-next-confirmations", drawer800);
    await clickTestIdElement("subagent-reports-pager-next-confirmations", drawer800);
    const confPage3Ids = listRenderedReportRowIds(drawer800);
    const confAnchorId = confPage3Ids[0]!;
    const confAnchorIndex = initialPageSize * 2;
    expect(
      queryByTestId(drawer800, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toMatch(/^3\//);

    // Also advance Conclusions to page 2 and capture its top reportId, then return to Confirmations.
    await clickTestIdElement("subagent-reports-tab-conclusions", drawer800);
    await clickTestIdElement("subagent-reports-pager-next-conclusions", drawer800);
    const concAnchorId = listRenderedReportRowIds(drawer800)[0]!;
    await clickTestIdElement("subagent-reports-tab-confirmations", drawer800);

    // Close the drawer (unmounts SubagentReportDirectoryContent), resize 390x800 -> 390x520, then reopen.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, false);
    });
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

    await act(async () => {
      await page.viewport(390, 520);
    });
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={520}
        composerHeight={136}
        showTaskBar
        bottomClearance={compactClearance}
        items={items24}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const drawer520 = queryByTestId(document.body, "subagent-reports-drawer")!;
    const resizedPageSize = listRenderedReportRowIds(drawer520).length;
    expect(resizedPageSize).toBeLessThan(initialPageSize);
    const expectedConfPage = Math.floor(confAnchorIndex / resizedPageSize) + 1;
    const expectedTotalPages = Math.ceil(24 / resizedPageSize);
    expect(expectedConfPage).toBeGreaterThan(3);
    expect(queryByTestId(drawer520, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      `${expectedConfPage}/${expectedTotalPages}`,
    );
    expect(listRenderedReportRowIds(drawer520)).toContain(confAnchorId);

    // Switching to Conclusions also restores its saved anchor to the exact resized page.
    await clickTestIdElement("subagent-reports-tab-conclusions", drawer520);
    expect(listRenderedReportRowIds(drawer520)).toContain(concAnchorId);
    await clickTestIdElement("subagent-reports-tab-confirmations", drawer520);

    // Close again, remove the anchored report while closed, and reopen: falls back to original order index.
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, false);
    });
    const withoutAnchor = items24.filter((item) => streamReportId(item.id) !== confAnchorId);
    await renderNode(
      <DrawerWithTaskBarHarness
        panelWidth={390}
        panelHeight={520}
        composerHeight={136}
        showTaskBar
        bottomClearance={compactClearance}
        items={withoutAnchor}
      />,
    );
    await act(async () => {
      useSubagentReportsStore.getState().setDrawerOpen(SCOPE_KEY, true);
    });
    await flushResizeObserverFrames();

    const fallbackDrawer = queryByTestId(document.body, "subagent-reports-drawer")!;
    const expectedFallbackPage = Math.min(
      Math.ceil(23 / resizedPageSize),
      Math.floor(Math.min(confAnchorIndex, 22) / resizedPageSize) + 1,
    );
    expect(
      queryByTestId(fallbackDrawer, "subagent-reports-pager-page-confirmations")?.textContent,
    ).toBe(`${expectedFallbackPage}/${Math.ceil(23 / resizedPageSize)}`);
    expect(listRenderedReportRowIds(fallbackDrawer).length).toBeGreaterThan(0);
  });
});

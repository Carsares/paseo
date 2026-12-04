import type { AgentMessage, AgentReportKind } from "@getpaseo/protocol/agent-message";
import type { TopicThreadEntry } from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createQuoteAttachment } from "@/attachments/quote";
import { dispatchComposerAgentMessage } from "@/composer/actions";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { RetainedPanel } from "@/components/retained-panel";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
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
  SubagentReportDockedRail,
  SubagentReportDrawer,
  buildCanonicalSubagentReportId,
  buildSubagentReportScopeKey,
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
const HARNESS_WIDE_STYLE = { width: 1280, height: 640, position: "relative" as const };
const HARNESS_NARROW_STYLE = { width: 760, height: 640, position: "relative" as const };
const HARNESS_COMPACT_STYLE = { width: 390, height: 640, position: "relative" as const };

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

function streamReportId(streamItemId: string): string {
  return buildCanonicalSubagentReportId({ streamItemId })!;
}

function queryByTestId(rootEl: ParentNode, testId: string): HTMLElement | null {
  return rootEl.querySelector(`[data-testid="${CSS.escape(testId)}"]`) as HTMLElement | null;
}

async function clickTestIdElement(testId: string) {
  const el = queryByTestId(document.body, testId);
  expect(el).not.toBeNull();
  await act(async () => {
    el!.click();
  });
}

function resolveHostStyle(panelWidth: number, tightHeight: boolean) {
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
  tightHeight = false,
  workspaceHasTopic = false,
  items,
  threadEntries,
  onJump = recordJump,
  onControllerRef,
}: {
  panelWidth: number;
  tightHeight?: boolean;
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

  return (
    <RetainedPanel active>
      <HighlightedSubagentReportContext.Provider value={controller.highlightedTarget}>
        <View style={resolveHostStyle(panelWidth, tightHeight)}>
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

  it("docks the wide desktop left rail by default and renders two fixed tabs, combined proposal+finding order, independent scroll & page memory, non-hijacking scroll-spy, and preserved ↗ open", async () => {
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

    // Wide desktop default: persistent left rail is docked immediately without opening the drawer.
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

    // Fixed 2-tab bar sits outside the independent full-height list scroll container.
    const listScroll = queryByTestId(railEl, "subagent-reports-list-scroll")!;
    expect(listScroll.contains(queryByTestId(railEl, "subagent-reports-tabs")!)).toBe(false);
    expect(listScroll.scrollHeight).toBeGreaterThan(listScroll.clientHeight);

    // Save distinct scroll positions on Confirmations (90) and Conclusions (45) and verify restoration.
    await act(async () => {
      listScroll.scrollTop = 90;
      listScroll.dispatchEvent(new Event("scroll"));
    });
    await clickTestIdElement("subagent-reports-tab-conclusions");
    const conclusionRowIds = Array.from(
      railEl.querySelectorAll('[data-testid^="subagent-report-row-"]'),
    ).map((el) => el.getAttribute("data-testid"));
    expect(conclusionRowIds.slice(0, 4)).toEqual([
      `subagent-report-row-${streamReportId("two-tab-f-1")}`,
      `subagent-report-row-${streamReportId("two-tab-p-1")}`,
      `subagent-report-row-${streamReportId("two-tab-f-2")}`,
      `subagent-report-row-${streamReportId("two-tab-p-2")}`,
    ]);
    expect(
      queryByTestId(railEl, `subagent-report-proposal-tag-${streamReportId("two-tab-p-1")}`)
        ?.textContent,
    ).toBe("方案");
    expect(
      queryByTestId(railEl, `subagent-report-proposal-tag-${streamReportId("two-tab-f-1")}`),
    ).toBeNull();

    await act(async () => {
      listScroll.scrollTop = 45;
      listScroll.dispatchEvent(new Event("scroll"));
    });
    await clickTestIdElement("subagent-reports-tab-confirmations");
    expect(Math.round(listScroll.scrollTop)).toBe(90);
    await clickTestIdElement("subagent-reports-tab-conclusions");
    expect(Math.round(listScroll.scrollTop)).toBe(45);

    // Independent per-tab pagination memory.
    await clickTestIdElement("subagent-reports-pager-next-conclusions");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-conclusions")?.textContent).toBe(
      "2/2",
    );
    await clickTestIdElement("subagent-reports-tab-confirmations");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "1/2",
    );
    await clickTestIdElement("subagent-reports-pager-next-confirmations");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/2",
    );

    // Right-side scroll updates row highlight WITHOUT stealing manual Tab or page!
    await act(async () => {
      recordedController?.reportVisibleReportIds([streamReportId("two-tab-f-1")]);
    });
    expect(queryByTestId(railEl, "subagent-reports-tab-panel-confirmations")).not.toBeNull();
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/2",
    );

    const page2ConfId = streamReportId("two-tab-c-2");
    await act(async () => {
      recordedController?.reportVisibleReportIds([page2ConfId]);
    });
    expect(
      queryByTestId(railEl, `subagent-report-accent-${page2ConfId}`)?.getAttribute("data-active"),
    ).toBe("true");
    expect(queryByTestId(railEl, "subagent-reports-pager-page-confirmations")?.textContent).toBe(
      "2/2",
    );

    // Preserved ↗ direct subagent open with exact remote sourceServerId & sourceAgentId.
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
  });

  it("opens Settings2 sort submenu (id=sort, 2 single-select options) in docked desktop rail and narrow/compact SheetHeader actions, and resets pages on sort change", async () => {
    seedSession(true);
    const allItems = makeTwoTabDataset();

    await renderNode(<DirectoryHarness panelWidth={1280} items={allItems} />);
    const rail1280 = queryByTestId(container, "subagent-reports-rail")!;
    expect(rail1280).not.toBeNull();
    expect(queryByTestId(document.body, "subagent-reports-drawer")).toBeNull();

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
    const createdConclusionRowIds = Array.from(
      rail1280.querySelectorAll('[data-testid^="subagent-report-row-"]'),
    ).map((el) => el.getAttribute("data-testid"));
    expect(createdConclusionRowIds[0]).toBe(`subagent-report-row-${streamReportId("two-tab-p-1")}`);

    // Advance Conclusions to page 2, shrink to narrow 760px and compact 390px Drawer:
    // Rail undocks automatically and Drawer mounts the SAME Settings2 sort menu in SheetHeader actions while remembering tab + page 2!
    await clickTestIdElement("subagent-reports-pager-next-conclusions");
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
    expect(queryByTestId(drawerEl, "subagent-reports-pager-page-conclusions")?.textContent).toBe(
      "2/2",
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
    expect(queryByTestId(drawerEl, "subagent-reports-pager-page-conclusions")?.textContent).toBe(
      "1/2",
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
});

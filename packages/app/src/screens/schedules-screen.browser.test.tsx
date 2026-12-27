import type {
  ScheduleSummary,
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { router } from "expo-router";
import { NavigationContext } from "expo-router/react-navigation";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { ScheduleRunReader } from "@/components/schedules/schedule-run-reader";
import { useScheduleWorkbenchPlans } from "@/hooks/use-schedule-workbench";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import {
  scheduleCompositeKey,
  scheduleRunCompositeKey,
} from "@/schedules/schedule-workbench-queries";
import { emitWorkbenchRunExplicitOpen } from "@/schedules/schedule-workbench-read-state";
import type { ScheduleWorkbenchRouteParams } from "@/schedules/schedule-workbench-route";
import { SchedulesScreen } from "@/screens/schedules-screen";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const [actual, { Portal }, { createElement, forwardRef, useImperativeHandle, useState }] =
    await Promise.all([
      importOriginal<typeof import("@gorhom/bottom-sheet")>(),
      import("@gorhom/portal"),
      import("react"),
    ]);
  return {
    ...actual,
    BottomSheetModal: forwardRef(
      ({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }, ref) => {
        const [presented, setPresented] = useState(false);
        useImperativeHandle(
          ref,
          () => ({
            present: () => setPresented(true),
            dismiss: () => {
              setPresented(false);
              onDismiss?.();
            },
          }),
          [onDismiss],
        );
        return presented ? createElement(Portal, null, children) : null;
      },
    ),
  };
});

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  navigateToWorkspace: vi.fn(),
}));

vi.mock("@/utils/confirm-dialog", () => ({
  confirmDialog: vi.fn(async () => true),
}));

vi.mock("@/utils/copy-to-clipboard", () => ({
  copyToClipboard: vi.fn(async () => {}),
}));

const {
  MOCK_PROJECTS_RESULT,
  MOCK_AGENTS_RESULT,
  MOCK_FORM_PREFERENCES_RESULT,
  MOCK_PROVIDERS_SNAPSHOT_RESULT,
  mockCompactState,
} = vi.hoisted(() => ({
  mockCompactState: { isCompact: false },
  MOCK_PROJECTS_RESULT: {
    projects: [
      {
        viewKey: "proj-a",
        projectName: "Repo Alpha",
        totalWorkspaceCount: 0,
        hostCount: 1,
        onlineHostCount: 1,
        hosts: [
          {
            serverId: "host-a",
            serverName: "Host A",
            isOnline: true,
            projectId: "proj-a",
            projectName: "Repo Alpha",
            projectCustomName: null,
            repoRoot: "/repo/alpha",
            workspaceCount: 0,
            workspaces: [],
            gitRuntime: { isGitRepo: true },
          },
        ],
      },
      {
        viewKey: "proj-b",
        projectName: "Repo Beta",
        totalWorkspaceCount: 0,
        hostCount: 1,
        onlineHostCount: 1,
        hosts: [
          {
            serverId: "host-b",
            serverName: "Host B",
            isOnline: true,
            projectId: "proj-b",
            projectName: "Repo Beta",
            projectCustomName: null,
            repoRoot: "/repo/beta",
            workspaceCount: 0,
            workspaces: [],
            gitRuntime: { isGitRepo: true },
          },
        ],
      },
    ],
    hostErrors: [],
    isLoading: false,
  },
  MOCK_AGENTS_RESULT: { agents: [], isLoading: false },
  MOCK_FORM_PREFERENCES_RESULT: {
    preferences: {},
    updatePreferences: vi.fn(async () => ({})),
  },
  MOCK_PROVIDERS_SNAPSHOT_RESULT: {
    entries: [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
            thinkingOptions: [{ id: "high", label: "High" }],
            defaultThinkingOptionId: "high",
          },
          {
            provider: "codex",
            id: "gpt-5.4-mini",
            label: "GPT-5.4 Mini",
            thinkingOptions: [{ id: "medium", label: "Medium" }],
            defaultThinkingOptionId: "medium",
          },
        ],
        modes: [{ id: "auto", label: "Auto" }],
      },
    ],
    isLoading: false,
    isFetching: false,
    isRefreshing: false,
    refetchIfStale: vi.fn(),
    refresh: vi.fn(async () => {}),
  },
}));

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => MOCK_PROJECTS_RESULT,
}));

vi.mock("@/hooks/use-aggregated-agents", () => ({
  useAggregatedAgents: () => MOCK_AGENTS_RESULT,
}));

vi.mock("@/hooks/use-form-preferences", () => ({
  useFormPreferences: () => MOCK_FORM_PREFERENCES_RESULT,
  mergeProviderPreferences: ({ preferences }: { preferences: Record<string, unknown> }) =>
    preferences,
}));

vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => MOCK_PROVIDERS_SNAPSHOT_RESULT,
}));

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => mockCompactState.isCompact,
  };
});

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

type NavContextValue = NonNullable<React.ContextType<typeof NavigationContext>>;

const MOCK_NAVIGATION = {
  isFocused: () => true,
  addListener: () => () => {},
  dispatch: () => {},
  goBack: () => {},
  canGoBack: () => false,
} as unknown as NavContextValue;

const HOST_B_DEEP_LINK_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: "host-b",
  scheduleId: "sched-shared",
  runId: "run-1",
  view: null,
};

const SECOND_PLAN_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: "host-a",
  scheduleId: "sched-2",
  runId: null,
  view: null,
};

const SECOND_RUN_PARAMS: ScheduleWorkbenchRouteParams = { ...SECOND_PLAN_PARAMS, runId: "run-2" };

const HOST_B_RECONNECT_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: "host-b",
  scheduleId: "sched-b",
  runId: "run-b-1",
  view: null,
};

const READ_STATE_ROUTE_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: "host-a",
  scheduleId: "sched-read",
  runId: "run-read-1",
  view: null,
};

const LEGACY_CAP_ROUTE_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: "host-a",
  scheduleId: "sched-legacy-cap",
  runId: "run-legacy-1",
  view: null,
};

const APP_BG_ROUTE_PARAMS: ScheduleWorkbenchRouteParams = {
  serverId: "host-a",
  scheduleId: "sched-app-bg",
  runId: "run-app-bg-1",
  view: null,
};

const NOOP_TEST_HANDLER = () => {};

function makePlanEntry(serverId: string, serverName: string, plan: ScheduleWorkbenchPlan) {
  return { serverId, serverName, plan };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  throw new Error("Timed out waiting for condition");
}

async function waitForOptionByText(label: string, timeoutMs = 4000): Promise<HTMLElement> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = Array.from(document.querySelectorAll<HTMLElement>("div,button")).find(
      (el) => el.textContent === label,
    );
    if (match) {
      return match;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  throw new Error(`Timed out waiting for option "${label}"`);
}

interface MockHostClient {
  supportsScheduleWorkbench: ReturnType<typeof vi.fn>;
  scheduleWorkbenchListPlans: ReturnType<typeof vi.fn>;
  scheduleWorkbenchListRuns: ReturnType<typeof vi.fn>;
  scheduleWorkbenchGetRunResult: ReturnType<typeof vi.fn>;
  scheduleWorkbenchStartRun: ReturnType<typeof vi.fn>;
  scheduleWorkbenchCancelRun: ReturnType<typeof vi.fn>;
  markScheduleWorkbenchRunRead: ReturnType<typeof vi.fn>;
  scheduleWorkbenchUpdatePlan: ReturnType<typeof vi.fn>;
  scheduleList: ReturnType<typeof vi.fn>;
  scheduleCreate: ReturnType<typeof vi.fn>;
  scheduleUpdate: ReturnType<typeof vi.fn>;
  schedulePause: ReturnType<typeof vi.fn>;
  scheduleResume: ReturnType<typeof vi.fn>;
  scheduleDelete: ReturnType<typeof vi.fn>;
  fetchAgentTimeline: ReturnType<typeof vi.fn>;
  inspectWorkspaceRecovery: ReturnType<typeof vi.fn>;
  restoreWorkspace: ReturnType<typeof vi.fn>;
}

function scheduleRunRoute(runId: string): ScheduleWorkbenchRouteParams {
  return { serverId: "host-a", scheduleId: "sched-1", runId, view: null };
}

function makeRun(overrides: Partial<ScheduleWorkbenchRun> = {}): ScheduleWorkbenchRun {
  return {
    runId: "run-1",
    scheduledFor: "2026-12-04T10:00:00.000Z",
    startedAt: "2026-12-04T10:00:01.000Z",
    endedAt: "2026-12-04T10:00:15.000Z",
    status: "succeeded",
    durationMs: 14_000,
    summary: "Run summary",
    error: null,
    workspace: {
      workspaceId: "ws-1",
      agentId: "00000000-0000-4000-8000-000000000001",
      state: "active",
    },
    archive: null,
    ...overrides,
  };
}

function makePlan(overrides: Partial<ScheduleWorkbenchPlan> = {}): ScheduleWorkbenchPlan {
  return {
    id: "sched-shared",
    name: "Alpha Inspection",
    prompt: "Check alpha cluster",
    cadence: { type: "cron", expression: "*/30 * * * *", timezone: "UTC" },
    target: {
      type: "new-agent",
      config: {
        provider: "codex",
        cwd: "/repo/alpha",
        model: "gpt-5.4",
        modeId: "auto",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
    status: "active",
    createdAt: "2026-12-04T09:00:00.000Z",
    updatedAt: "2026-12-04T09:00:00.000Z",
    nextRunAt: "2026-12-04T10:30:00.000Z",
    lastRunAt: "2026-12-04T10:00:01.000Z",
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runCount: 2,
    succeededRunCount: 2,
    recentRuns: [makeRun()],
    ...overrides,
  };
}

function createMockClient(input: {
  supported?: boolean;
  plans?: ScheduleWorkbenchPlan[];
  legacySchedules?: ScheduleSummary[];
  runsBySchedule?: Record<string, ScheduleWorkbenchRun[]>;
  resultByRun?: Record<
    string,
    (
      offset: number,
      view?: "timeline",
    ) => {
      state: "running" | "empty" | "available";
      source: "final_assistant" | "legacy_output" | null;
      text: string | null;
      totalBytes: number;
      nextOffset: number | null;
    }
  >;
}): MockHostClient {
  const supported = input.supported ?? true;
  const plans = input.plans ?? [];
  const legacySchedules = input.legacySchedules ?? [];
  const runsBySchedule = input.runsBySchedule ?? {};
  const resultByRun = input.resultByRun ?? {};

  return {
    supportsScheduleWorkbench: vi.fn(() => supported),
    scheduleWorkbenchListPlans: vi.fn(async () => ({ requestId: "req-plans", plans })),
    scheduleWorkbenchListRuns: vi.fn(async ({ scheduleId }: { scheduleId: string }) => ({
      requestId: "req-runs",
      runs: runsBySchedule[scheduleId] ?? plans.find((p) => p.id === scheduleId)?.recentRuns ?? [],
      nextCursor: null,
    })),
    scheduleWorkbenchGetRunResult: vi.fn(
      async ({
        runId,
        offset = 0,
        view,
      }: {
        scheduleId: string;
        runId: string;
        offset?: number;
        view?: "timeline";
      }) => ({
        requestId: "req-result",
        result: resultByRun[runId]
          ? resultByRun[runId](offset, view)
          : {
              state: "available" as const,
              source: view === "timeline" ? null : ("final_assistant" as const),
              text: view === "timeline" ? `Process for ${runId}` : `Output for ${runId}`,
              totalBytes: 20,
              nextOffset: null,
            },
      }),
    ),
    scheduleWorkbenchStartRun: vi.fn(async () => ({ requestId: "req-start", runId: "run-new" })),
    scheduleWorkbenchCancelRun: vi.fn(async ({ runId }: { scheduleId: string; runId: string }) => ({
      requestId: "req-cancel",
      runId,
      stopped: true,
    })),
    markScheduleWorkbenchRunRead: vi.fn(
      async ({ scheduleId, runId }: { scheduleId: string; runId: string }) => {
        for (const plan of plans) {
          if (plan.id !== scheduleId) continue;
          for (const run of plan.recentRuns) {
            if (run.runId === runId) {
              run.unread = false;
            }
          }
        }
        const scheduleRuns = runsBySchedule[scheduleId];
        if (scheduleRuns) {
          for (const run of scheduleRuns) {
            if (run.runId === runId) {
              run.unread = false;
            }
          }
        }
        return { requestId: "req-mark-read" };
      },
    ),
    scheduleWorkbenchUpdatePlan: vi.fn(async ({ scheduleId }: { scheduleId: string }) => ({
      requestId: "req-update",
      plan: plans.find((p) => p.id === scheduleId) ?? makePlan({ id: scheduleId }),
    })),
    scheduleList: vi.fn(async () => ({
      requestId: "req-legacy-list",
      schedules: legacySchedules,
      error: null,
    })),
    scheduleCreate: vi.fn(async () => ({
      requestId: "req-create",
      schedule: makePlan({ id: "sched-created", name: "Created Plan" }),
      error: null,
    })),
    scheduleUpdate: vi.fn(async () => ({
      requestId: "req-legacy-update",
      schedule: null,
      error: null,
    })),
    schedulePause: vi.fn(async () => ({ requestId: "req-pause", schedule: null, error: null })),
    scheduleResume: vi.fn(async () => ({ requestId: "req-resume", schedule: null, error: null })),
    scheduleDelete: vi.fn(async () => ({
      requestId: "req-delete",
      scheduleId: "sched-shared",
      error: null,
    })),
    fetchAgentTimeline: vi.fn(async (_agentId: string, req?: { direction?: string }) => {
      if (req?.direction === "before") {
        return {
          requestId: "req-tl-older",
          agentId: "00000000-0000-4000-8000-000000000009",
          agent: null,
          direction: "before",
          projection: "projected",
          epoch: "e1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
          startCursor: { epoch: "e1", seq: 1 },
          endCursor: { epoch: "e1", seq: 1 },
          hasOlder: false,
          hasNewer: true,
          entries: [
            {
              provider: "codex",
              item: { type: "user_message", text: "Older archived prompt" },
              timestamp: "2026-12-04T09:59:00.000Z",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ start: 1, end: 1 }],
              collapsed: [],
            },
          ],
          error: null,
        };
      }
      return {
        requestId: "req-tl-tail",
        agentId: "00000000-0000-4000-8000-000000000009",
        agent: null,
        direction: "tail",
        projection: "projected",
        epoch: "e1",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: { epoch: "e1", seq: 2 },
        endCursor: { epoch: "e1", seq: 2 },
        hasOlder: true,
        hasNewer: false,
        entries: [
          {
            provider: "codex",
            item: { type: "assistant_message", text: "Latest archived assistant reply" },
            timestamp: "2026-12-04T10:00:10.000Z",
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [{ start: 2, end: 2 }],
            collapsed: [],
          },
        ],
        error: null,
      };
    }),
    inspectWorkspaceRecovery: vi.fn(async () => ({
      kind: "recoverable",
      action: "unarchive",
      message: "Ready to restore",
    })),
    restoreWorkspace: vi.fn(async () => {}),
  };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let previousSessions: ReturnType<typeof useSessionStore.getState>["sessions"];
const defaultViewport = { width: window.innerWidth, height: window.innerHeight };

function installHosts(
  hosts: Array<{
    serverId: string;
    label: string;
    client: MockHostClient;
    supported?: boolean;
    supportsRunReadState?: boolean;
    connectionStatus?: HostRuntimeSnapshot["connectionStatus"];
  }>,
) {
  const runtime = getHostRuntimeStore();
  const hostProfiles = hosts.map(
    (h) => ({ serverId: h.serverId, label: h.label, connections: [] }) as never,
  );
  const byId = new Map(hosts.map((h) => [h.serverId, h]));

  const snapshots = new Map<string, HostRuntimeSnapshot>(
    hosts.map((entry) => [
      entry.serverId,
      {
        connectionStatus: entry.connectionStatus ?? "online",
        hasEverLoadedAgentDirectory: true,
        client: entry.client as never,
      } as unknown as HostRuntimeSnapshot,
    ]),
  );

  vi.spyOn(runtime, "getHosts").mockReturnValue(hostProfiles);
  vi.spyOn(runtime, "getClient").mockImplementation(
    (serverId: string) => (byId.get(serverId)?.client as never) ?? null,
  );
  vi.spyOn(runtime, "getSnapshot").mockImplementation(
    (serverId: string) => snapshots.get(serverId) ?? null,
  );

  const sessions: ReturnType<typeof useSessionStore.getState>["sessions"] = {};
  for (const h of hosts) {
    sessions[h.serverId] = {
      client: h.client as never,
      serverInfo: {
        serverId: h.serverId,
        hostname: h.label,
        version: "0.17.4",
        features: {
          scheduleWorkbench: h.supported ?? true,
          ...(h.supportsRunReadState !== undefined
            ? { scheduleWorkbenchRunReadState: h.supportsRunReadState }
            : {}),
          workspaceMultiplicity: true,
          workspaceRecovery: true,
        },
      },
    } as never;
  }
  useSessionStore.setState({ sessions });
}

async function renderHarness(node: ReactNode) {
  await act(async () => {
    root.render(
      <NavigationContext.Provider value={MOCK_NAVIGATION}>
        <I18nextProvider i18n={i18n}>
          <QueryClientProvider client={queryClient}>
            <KeyboardActionDispatcherProvider>
              <ToastProvider>
                <PortalProvider>{node}</PortalProvider>
              </ToastProvider>
            </KeyboardActionDispatcherProvider>
          </QueryClientProvider>
        </I18nextProvider>
      </NavigationContext.Provider>,
    );
  });
}

async function waitForSelector(selector: string, timeoutMs = 4000): Promise<HTMLElement> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const el =
      container.querySelector<HTMLElement>(selector) ??
      document.querySelector<HTMLElement>(selector);
    if (el) {
      return el;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function waitForText(expected: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((container.textContent ?? "").includes(expected)) {
      return;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  throw new Error(
    `Timed out waiting for text "${expected}". Current text: ${(container.textContent ?? "").slice(0, 400)}`,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mockCompactState.isCompact = false;
  await page.viewport(1280, 800);
  container = document.body.appendChild(document.createElement("div"));
  container.style.width = "100vw";
  container.style.height = "100vh";
  container.style.display = "flex";
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  previousSessions = useSessionStore.getState().sessions;
  vi.mocked(navigateToWorkspace).mockReset();
  vi.mocked(confirmDialog).mockReset().mockResolvedValue(true);
  vi.mocked(copyToClipboard).mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  queryClient.clear();
  useSessionStore.setState({ sessions: previousSessions });
  vi.restoreAllMocks();
  await page.viewport(defaultViewport.width, defaultViewport.height);
});

describe("SchedulesScreen workbench browser regression", () => {
  it("isolates plans with identical IDs across hosts and respects same-host route deep links", async () => {
    const runA = makeRun({
      summary: "Host A summary",
      workspace: { workspaceId: "ws-a", agentId: "agent-a", state: "active" },
    });
    const clientA = createMockClient({
      plans: [
        makePlan({
          id: "sched-shared",
          name: "Host A Shared Plan",
          recentRuns: [runA],
        }),
      ],
      resultByRun: {
        "run-1": () => ({
          state: "available",
          source: "final_assistant",
          text: "Host A markdown output",
          totalBytes: 22,
          nextOffset: null,
        }),
      },
    });
    const clientB = createMockClient({
      plans: [
        makePlan({
          id: "sched-shared",
          name: "Host B Shared Plan",
          target: {
            type: "new-agent",
            config: { provider: "codex", cwd: "/repo/beta", archiveOnFinish: false },
          },
          recentRuns: [makeRun({ runId: "run-1", summary: "Host B summary" })],
        }),
      ],
      resultByRun: {
        "run-1": () => ({
          state: "available",
          source: "final_assistant",
          text: "Host B markdown output",
          totalBytes: 22,
          nextOffset: null,
        }),
      },
    });

    installHosts([
      { serverId: "host-a", label: "Host A", client: clientA },
      { serverId: "host-b", label: "Host B", client: clientB },
    ]);

    await renderHarness(<SchedulesScreen routeParams={HOST_B_DEEP_LINK_PARAMS} />);
    await waitForText("Host B markdown output");
    expect(container.textContent).not.toContain("Host A markdown output");
    const pageA = Promise.withResolvers<{
      requestId: string;
      runs: ScheduleWorkbenchRun[];
      nextCursor: null;
    }>();
    clientA.scheduleWorkbenchListRuns.mockReturnValueOnce(pageA.promise);

    const hostAPlanButton = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-shared")}"]`,
    );
    await act(async () => {
      hostAPlanButton.click();
    });
    await waitForText("Host A markdown output");
    const openWorkspace = await waitForSelector('[data-testid="schedule-open-workspace"]');
    await act(async () => {
      openWorkspace.click();
      pageA.resolve({ requestId: "req-a", runs: [runA], nextCursor: null });
    });
    expect(navigateToWorkspace).toHaveBeenCalledWith({
      serverId: "host-a",
      workspaceId: "ws-a",
      target: { kind: "agent", agentId: "agent-a" },
    });
    expect(clientA.scheduleWorkbenchGetRunResult).toHaveBeenCalledWith({
      scheduleId: "sched-shared",
      runId: "run-1",
      offset: 0,
    });
  });

  it("does not replace an unavailable host deep link with another host's matching plan", async () => {
    const clientA = createMockClient({
      plans: [makePlan({ id: "sched-shared", name: "Host A Shared Plan" })],
    });
    const clientB = createMockClient({ plans: [] });
    installHosts([
      { serverId: "host-a", label: "Host A", client: clientA },
      { serverId: "host-b", label: "Host B", client: clientB, connectionStatus: "offline" },
    ]);

    await renderHarness(<SchedulesScreen routeParams={HOST_B_DEEP_LINK_PARAMS} />);
    await waitForSelector('[data-testid="schedule-workbench-no-selection"]');
    expect(clientA.scheduleWorkbenchListRuns).not.toHaveBeenCalled();
    expect(clientA.scheduleWorkbenchGetRunResult).not.toHaveBeenCalled();
  });

  it("renders classic schedule view with upgrade alert when all connected hosts lack capability", async () => {
    const legacyClient = createMockClient({
      supported: false,
      legacySchedules: [
        {
          id: "legacy-1",
          name: "Legacy Nightly",
          prompt: "Run legacy job",
          cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
          target: { type: "new-agent", config: { provider: "codex", cwd: "/repo/alpha" } },
          status: "active",
          createdAt: "2026-12-04T08:00:00.000Z",
          updatedAt: "2026-12-04T08:00:00.000Z",
          nextRunAt: "2026-12-05T09:00:00.000Z",
          lastRunAt: null,
          pausedAt: null,
          expiresAt: null,
          maxRuns: null,
        },
      ],
    });

    installHosts([
      { serverId: "host-a", label: "Old Host", client: legacyClient, supported: false },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedules-legacy-view"]');
    await waitForSelector('[data-testid="schedules-legacy-upgrade-alert"]');
    await waitForText("Legacy Nightly");
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
  });

  it("paginates run result by UTF-8 byte offset without switching runs and supports copy", async () => {
    const run1 = makeRun({ runId: "run-1" });
    const run2 = makeRun({ runId: "run-2", startedAt: "2026-12-04T09:00:00.000Z" });
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", recentRuns: [run1, run2] })],
      runsBySchedule: { "sched-1": [run1, run2] },
      resultByRun: {
        "run-1": (offset) =>
          offset === 0
            ? {
                state: "available",
                source: "final_assistant",
                text: "First chunk of report. ",
                totalBytes: 44,
                nextOffset: 23,
              }
            : {
                state: "available",
                source: "final_assistant",
                text: "Second chunk appended.",
                totalBytes: 44,
                nextOffset: null,
              },
      },
    });

    installHosts([{ serverId: "host-a", label: "Host A", client }]);
    await renderHarness(<SchedulesScreen />);

    await waitForText("First chunk of report.");
    const loadMoreBtn = await waitForSelector('[data-testid="schedule-result-load-more"]');
    await act(async () => {
      loadMoreBtn.click();
    });

    await waitForText("Second chunk appended.");
    expect(container.textContent).toContain("First chunk of report.");
    expect(client.scheduleWorkbenchGetRunResult).toHaveBeenNthCalledWith(1, {
      scheduleId: "sched-1",
      runId: "run-1",
      offset: 0,
    });
    expect(client.scheduleWorkbenchGetRunResult).toHaveBeenNthCalledWith(2, {
      scheduleId: "sched-1",
      runId: "run-1",
      offset: 23,
    });

    const copyBtn = await waitForSelector('[data-testid="schedule-result-copy"]');
    await act(async () => {
      copyBtn.click();
    });
    expect(copyToClipboard).toHaveBeenCalledWith("First chunk of report. Second chunk appended.");
  });

  it("keeps reading focus pinned on refresh and switches focus only on explicit Run now", async () => {
    const runOld = makeRun({ runId: "run-old", startedAt: "2026-12-04T09:00:00.000Z" });
    const runLatest = makeRun({ runId: "run-latest", startedAt: "2026-12-04T10:00:00.000Z" });
    const runFresh = makeRun({ runId: "run-fresh", startedAt: "2026-12-04T11:00:00.000Z" });
    const runStarted = makeRun({
      runId: "run-started",
      status: "running",
      startedAt: "2026-12-04T12:00:00.000Z",
    });

    let currentRuns = [runLatest, runOld];
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", recentRuns: currentRuns })],
      resultByRun: {
        "run-old": () => ({
          state: "available",
          source: "final_assistant",
          text: "Reading older run",
          totalBytes: 17,
          nextOffset: null,
        }),
        "run-latest": () => ({
          state: "available",
          source: "final_assistant",
          text: "Reading latest run",
          totalBytes: 18,
          nextOffset: null,
        }),
        "run-started": () => ({
          state: "running",
          source: null,
          text: null,
          totalBytes: 0,
          nextOffset: null,
        }),
      },
    });
    client.scheduleWorkbenchListRuns.mockImplementation(async () => ({
      requestId: "req-runs",
      runs: currentRuns,
      nextCursor: null,
    }));
    client.scheduleWorkbenchStartRun.mockImplementation(async () => {
      currentRuns = [runStarted, ...currentRuns];
      return { requestId: "req-start", runId: "run-started" };
    });

    installHosts([{ serverId: "host-a", label: "Host A", client }]);
    await renderHarness(<SchedulesScreen />);
    await waitForText("Reading latest run");

    const oldRunRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-1", "run-old")}"]`,
    );
    await act(async () => {
      oldRunRow.click();
    });
    await waitForText("Reading older run");

    currentRuns = [runFresh, runLatest];
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(container.textContent).toContain("Reading older run");

    const runNowBtn = await waitForSelector('[data-testid="schedule-action-run-now"]');
    await act(async () => {
      runNowBtn.click();
    });
    await waitForSelector('[data-testid="schedule-result-running"]');
  });

  it("preserves unsaved draft across right-config collapse/expand and guards plan switches", async () => {
    const plan1 = makePlan({ id: "sched-1", name: "First Plan" });
    const plan2 = makePlan({ id: "sched-2", name: "Second Plan" });
    const client = createMockClient({ plans: [plan1, plan2] });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-wide"]');

    const toggleBtn = await waitForSelector('[data-testid="schedule-action-toggle-config"]');
    await act(async () => {
      toggleBtn.click();
    });
    await waitForSelector('[data-testid="schedule-workbench-right-config"]');

    const centerEl = await waitForSelector('[data-testid="schedule-workbench-center"]');
    const widthWithConfig = centerEl.getBoundingClientRect().width;

    const nameInput = await waitForSelector('[data-testid="schedule-name-input"]');
    await page.elementLocator(nameInput).fill("Unsaved Draft Title");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    const collapseBtn = await waitForSelector('[data-testid="schedule-config-collapse"]');
    await act(async () => {
      collapseBtn.click();
    });
    expect(container.querySelector('[data-testid="schedule-workbench-right-config"]')).toBeNull();
    const widthCollapsed = centerEl.getBoundingClientRect().width;
    expect(widthCollapsed).toBeGreaterThan(widthWithConfig + 100);

    const reopenBtn = await waitForSelector('[data-testid="schedule-action-toggle-config"]');
    await act(async () => {
      reopenBtn.click();
    });
    const reopenedInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    expect(reopenedInput.value).toBe("Unsaved Draft Title");

    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    const plan2Row = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-2")}"]`,
    );
    await act(async () => {
      plan2Row.click();
    });
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(
      ((await waitForSelector('[data-testid="schedule-name-input"]')) as HTMLInputElement).value,
    ).toBe("Unsaved Draft Title");

    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await renderHarness(<SchedulesScreen routeParams={SECOND_PLAN_PARAMS} />);
    await expect.poll(() => vi.mocked(confirmDialog).mock.calls.length).toBe(2);
    expect(
      ((await waitForSelector('[data-testid="schedule-name-input"]')) as HTMLInputElement).value,
    ).toBe("Unsaved Draft Title");

    await act(async () => {
      installHosts([{ serverId: "host-a", label: "Host A", client, connectionStatus: "offline" }]);
    });
    await renderHarness(<SchedulesScreen routeParams={SECOND_PLAN_PARAMS} />);
    await waitForSelector('[data-testid="schedule-workbench-no-selection"]');

    await act(async () => {
      installHosts([{ serverId: "host-a", label: "Host A", client }]);
    });
    await renderHarness(<SchedulesScreen routeParams={SECOND_PLAN_PARAMS} />);
    expect(
      ((await waitForSelector('[data-testid="schedule-name-input"]')) as HTMLInputElement).value,
    ).toBe("Unsaved Draft Title");
  });

  it("reads archived session with pagination, restores to Agent Tab, and handles active/missing states", async () => {
    const archivedRun = makeRun({
      runId: "run-archived",
      workspace: {
        workspaceId: "ws-arch",
        agentId: "00000000-0000-4000-8000-000000000009",
        state: "archived",
      },
    });
    const activeRun = makeRun({
      runId: "run-active",
      startedAt: "2026-12-04T09:30:00.000Z",
      workspace: {
        workspaceId: "ws-live",
        agentId: "00000000-0000-4000-8000-000000000002",
        state: "active",
      },
    });
    const missingRun = makeRun({
      runId: "run-missing",
      startedAt: "2026-12-04T09:00:00.000Z",
      workspace: { workspaceId: null, agentId: null, state: "missing" },
    });
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", recentRuns: [archivedRun, activeRun, missingRun] })],
      runsBySchedule: { "sched-1": [archivedRun, activeRun, missingRun] },
    });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    await renderHarness(<SchedulesScreen />);

    const openArchiveBtn = await waitForSelector('[data-testid="schedule-open-archive"]');
    await act(async () => {
      openArchiveBtn.click();
    });
    await waitForText("Latest archived assistant reply");

    const loadOlderBtn = await waitForSelector('[data-testid="schedule-archive-load-older"]');
    await act(async () => {
      loadOlderBtn.click();
    });
    await waitForText("Older archived prompt");

    const restoreBtn = await waitForSelector('[data-testid="schedule-archive-restore"]');
    await act(async () => {
      restoreBtn.click();
    });
    expect(client.restoreWorkspace).toHaveBeenCalledWith("ws-arch");
    expect(navigateToWorkspace).toHaveBeenCalledWith({
      serverId: "host-a",
      workspaceId: "ws-arch",
      target: { kind: "agent", agentId: "00000000-0000-4000-8000-000000000009" },
    });

    const backBtn = await waitForSelector('[data-testid="schedule-archive-back"]');
    await act(async () => {
      backBtn.click();
    });
    const activeRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-1", "run-active")}"]`,
    );
    await act(async () => {
      activeRow.click();
    });
    const openWsBtn = await waitForSelector('[data-testid="schedule-open-workspace"]');
    await act(async () => {
      openWsBtn.click();
    });
    expect(navigateToWorkspace).toHaveBeenLastCalledWith({
      serverId: "host-a",
      workspaceId: "ws-live",
      target: { kind: "agent", agentId: "00000000-0000-4000-8000-000000000002" },
    });

    const missingRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-1", "run-missing")}"]`,
    );
    await act(async () => {
      missingRow.click();
    });
    await waitForSelector('[data-testid="schedule-workspace-state-missing"]');
  });

  it("handles archived run without agentId gracefully", async () => {
    const noAgentRun = makeRun({
      runId: "run-no-agent",
      workspace: { workspaceId: "ws-orphan", agentId: null, state: "archived" },
    });
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", recentRuns: [noAgentRun] })],
      runsBySchedule: { "sched-1": [noAgentRun] },
    });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    await renderHarness(<SchedulesScreen />);
    const openArchiveBtn = await waitForSelector('[data-testid="schedule-open-archive"]');
    await act(async () => {
      openArchiveBtn.click();
    });
    await waitForSelector('[data-testid="schedule-archive-no-agent"]');
    expect(client.fetchAgentTimeline).not.toHaveBeenCalled();
  });

  it("navigates compact mobile list -> detail -> full-width in-page config and Back to original run", async () => {
    mockCompactState.isCompact = true;
    await page.viewport(390, 760);
    const run1 = makeRun({ runId: "run-1" });
    const run2 = makeRun({ runId: "run-2" });
    const client = createMockClient({
      plans: [
        makePlan({ id: "sched-1", name: "Mobile Plan", recentRuns: [run1] }),
        makePlan({ id: "sched-2", name: "Other Mobile Plan", recentRuns: [run2] }),
      ],
      runsBySchedule: { "sched-1": [run1], "sched-2": [run2] },
      resultByRun: {
        "run-1": () => ({
          state: "available",
          source: "final_assistant",
          text: "Mobile run output text",
          totalBytes: 22,
          nextOffset: null,
        }),
      },
    });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-compact-list"]');

    const planRow = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-1")}"]`,
    );
    await act(async () => {
      planRow.click();
    });
    await waitForSelector('[data-testid="schedule-workbench-compact-detail"]');

    const configBtn = await waitForSelector('[data-testid="schedule-compact-open-config"]');
    await act(async () => {
      configBtn.click();
    });
    await waitForSelector('[data-testid="schedule-workbench-compact-config"]');
    expect(container.querySelector('[data-testid="schedule-form-sheet"]')).toBeNull();

    // Edit draft in compact config, resize to wide desktop, verify draft survives layout transition!
    const nameInput = await waitForSelector('[data-testid="schedule-name-input"]');
    await page.elementLocator(nameInput).fill("Draft Across Resize");
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await act(async () => {
      emitWorkbenchRunExplicitOpen({ serverId: "host-a", scheduleId: "sched-2", runId: "run-2" });
    });
    await renderHarness(<SchedulesScreen routeParams={SECOND_RUN_PARAMS} />);
    await expect.poll(() => vi.mocked(confirmDialog).mock.calls.length).toBe(1);
    expect(
      container.querySelector('[data-testid="schedule-workbench-compact-config"]'),
    ).not.toBeNull();
    expect((nameInput as HTMLInputElement).value).toBe("Draft Across Resize");

    mockCompactState.isCompact = false;
    await page.viewport(1280, 800);
    await renderHarness(<SchedulesScreen />);
    const toggleBtn = await waitForSelector('[data-testid="schedule-action-toggle-config"]');
    await act(async () => {
      toggleBtn.click();
    });
    const wideInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    expect(wideInput.value).toBe("Draft Across Resize");

    // Resize back to compact and click Back -> prompts unsaved confirmation, confirms, returns to detail!
    mockCompactState.isCompact = true;
    await page.viewport(390, 760);
    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-compact-config"]');
    const backButton = container.querySelector<HTMLElement>('[aria-label="Back"]');
    expect(backButton).not.toBeNull();
    await act(async () => {
      backButton?.click();
    });
    expect(confirmDialog).toHaveBeenCalled();
    await waitForSelector('[data-testid="schedule-workbench-compact-detail"]');
  });

  it("shares query cache across consumers and stops fetching when enabled is false", async () => {
    const client = createMockClient({ plans: [makePlan({ id: "sched-1" })] });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    function DualConsumers({ enabled }: { enabled: boolean }) {
      const sidebarView = useScheduleWorkbenchPlans({ enabled, poll: false });
      const workbenchView = useScheduleWorkbenchPlans({ enabled, poll: false });
      return (
        <div data-testid="dual-count">
          {sidebarView.plans.length}:{workbenchView.plans.length}
        </div>
      );
    }

    await renderHarness(<DualConsumers enabled={false} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(client.scheduleWorkbenchListPlans).not.toHaveBeenCalled();

    await renderHarness(<DualConsumers enabled />);
    await waitForText("1:1");
    expect(client.scheduleWorkbenchListPlans).toHaveBeenCalledTimes(1);
  });

  it("shows unsupported-host notice in mixed fleet and confirms destructive delete with history/workspace copy", async () => {
    const modernClient = createMockClient({
      plans: [makePlan({ id: "sched-1", name: "Modern Plan" })],
    });
    const legacyClient = createMockClient({
      supported: false,
      legacySchedules: [makePlan({ id: "legacy-mixed", name: "Old Host's Plan" })],
    });
    installHosts([
      { serverId: "host-a", label: "Modern Host", client: modernClient, supported: true },
      { serverId: "host-b", label: "Old Host", client: legacyClient, supported: false },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedules-unsupported-hosts-alert"]');
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();

    // Pause button invokes schedulePause
    const pauseBtn = await waitForSelector('[data-testid="schedule-action-toggle-pause"]');
    await act(async () => {
      pauseBtn.click();
    });
    expect(modernClient.schedulePause).toHaveBeenCalledWith({ id: "sched-1" });

    // Open config and click Delete -> confirms via confirmDialog with explicit warning copy
    const toggleBtn = await waitForSelector('[data-testid="schedule-action-toggle-config"]');
    await act(async () => {
      toggleBtn.click();
    });
    const deleteBtn = await waitForSelector('[data-testid="schedule-config-delete"]');
    await act(async () => {
      deleteBtn.click();
    });

    expect(confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        destructive: true,
        message: expect.stringContaining("clears its run history"),
      }),
    );
    expect(modernClient.scheduleDelete).toHaveBeenCalledWith({ id: "sched-1" });

    const hostFilter = await waitForSelector('[data-testid="schedules-host-filter-trigger"]');
    await act(async () => {
      hostFilter.click();
    });
    await page.getByText("Old Host", { exact: true }).click();
    await waitForSelector('[data-testid="schedules-legacy-view"]');
    await waitForText("Old Host's Plan");
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
  });

  it("preserves concurrent edits during delayed update, hands off post-create edits, and ignores stale receipts", async () => {
    const plan1 = makePlan({ id: "sched-1", name: "Plan V1", prompt: "Prompt V1" });
    const plan2 = makePlan({ id: "sched-2", name: "Second Plan", prompt: "Prompt 2" });
    const client = createMockClient({ plans: [plan1, plan2] });

    const firstUpdate = Promise.withResolvers<{ requestId: string; plan: ScheduleWorkbenchPlan }>();
    const secondUpdate = Promise.withResolvers<{
      requestId: string;
      plan: ScheduleWorkbenchPlan;
    }>();
    client.scheduleWorkbenchUpdatePlan
      .mockImplementationOnce(() => firstUpdate.promise)
      .mockImplementationOnce(() => secondUpdate.promise);

    installHosts([{ serverId: "host-a", label: "Host A", client }]);
    await renderHarness(<SchedulesScreen />);

    const toggleBtn = await waitForSelector('[data-testid="schedule-action-toggle-config"]');
    await act(async () => {
      toggleBtn.click();
    });

    const nameInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    await page.elementLocator(nameInput).fill("Plan V2");
    const submitBtn = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    expect(client.scheduleWorkbenchUpdatePlan).toHaveBeenCalledTimes(1);
    expect(client.scheduleWorkbenchUpdatePlan).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ scheduleId: "sched-1", name: "Plan V2" }),
    );

    // Edit again while the first update is still in flight.
    await page.elementLocator(nameInput).fill("Plan V3");
    await act(async () => {
      firstUpdate.resolve({
        requestId: "req-u1",
        plan: makePlan({ id: "sched-1", name: "Plan V2", prompt: "Prompt V1" }),
      });
      await Promise.resolve();
    });

    // Receipt acknowledged V2 only, so V3 stays in the input and Save stays enabled.
    expect(nameInput.value).toBe("Plan V3");
    await expect.poll(() => submitBtn.disabled).toBe(false);

    // Save the follow-up edit V3.
    await act(async () => {
      submitBtn.click();
    });
    expect(client.scheduleWorkbenchUpdatePlan).toHaveBeenCalledTimes(2);
    expect(client.scheduleWorkbenchUpdatePlan).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ scheduleId: "sched-1", name: "Plan V3" }),
    );
    await act(async () => {
      secondUpdate.resolve({
        requestId: "req-u2",
        plan: makePlan({ id: "sched-1", name: "Plan V3", prompt: "Prompt V1" }),
      });
      await Promise.resolve();
    });
    await expect.poll(() => submitBtn.disabled).toBe(true);

    // Delayed create receipt with post-submit edits hands off remaining diff to the new plan.
    const delayedCreate = Promise.withResolvers<{
      requestId: string;
      schedule: ScheduleSummary;
      error: null;
    }>();
    client.scheduleCreate.mockImplementationOnce(() => delayedCreate.promise);
    const createdPlanV1 = makePlan({
      id: "sched-created-1",
      name: "Created V1",
      prompt: "Create prompt V1",
    });

    const newBtn = await waitForSelector('[data-testid="schedules-new"]');
    await act(async () => {
      newBtn.click();
    });
    const projectTrigger = await waitForSelector('[data-testid="schedule-project-trigger"]');
    await act(async () => {
      projectTrigger.click();
    });
    const projectOpt = await waitForSelector('[data-testid="schedule-project-option-proj-a"]');
    await act(async () => {
      projectOpt.click();
    });
    const modelTrigger = await waitForSelector('[data-testid="schedule-model-trigger"]');
    await act(async () => {
      modelTrigger.click();
    });
    await page.getByText("GPT-5.4", { exact: true }).click();
    const createNameInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    const createPromptInput = (await waitForSelector(
      '[data-testid="schedule-prompt-input"]',
    )) as HTMLTextAreaElement;
    await page.elementLocator(createNameInput).fill("Created V1");
    await page.elementLocator(createPromptInput).fill("Create prompt V1");

    const createSubmit = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => createSubmit.disabled).toBe(false);
    await act(async () => {
      createSubmit.click();
    });
    expect(client.scheduleCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Created V1", prompt: "Create prompt V1" }),
    );

    // Edit name during in-flight create.
    await page.elementLocator(createNameInput).fill("Created V2");
    await act(async () => {
      delayedCreate.resolve({
        requestId: "req-create-delayed",
        schedule: createdPlanV1,
        error: null,
      });
      await Promise.resolve();
    });

    // The newly mounted edit form keeps "Created V2" and can save it onto sched-created-1.
    await expect
      .poll(
        () =>
          (
            container.querySelector(
              '[data-testid="schedule-name-input"]',
            ) as HTMLInputElement | null
          )?.value,
      )
      .toBe("Created V2");
    const handedOffSave = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => handedOffSave.disabled).toBe(false);
    await act(async () => {
      handedOffSave.click();
    });
    expect(client.scheduleWorkbenchUpdatePlan).toHaveBeenLastCalledWith(
      expect.objectContaining({ scheduleId: "sched-created-1", name: "Created V2" }),
    );

    // Stale create receipt after switching away to Plan 2 does not hijack selection.
    const staleCreate = Promise.withResolvers<{
      requestId: string;
      schedule: ScheduleSummary;
      error: null;
    }>();
    client.scheduleCreate.mockImplementationOnce(() => staleCreate.promise);
    await act(async () => {
      (await waitForSelector('[data-testid="schedules-new"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-option-proj-a"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-model-trigger"]')).click();
    });
    await page.getByText("GPT-5.4", { exact: true }).click();
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-prompt-input"]'))
      .fill("Stale prompt");
    const staleSubmit = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => staleSubmit.disabled).toBe(false);
    await act(async () => {
      staleSubmit.click();
    });

    vi.mocked(confirmDialog).mockResolvedValueOnce(true);
    const plan2Row = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-2")}"]`,
    );
    await act(async () => {
      plan2Row.click();
    });
    await expect
      .poll(
        () =>
          (
            container.querySelector(
              '[data-testid="schedule-name-input"]',
            ) as HTMLInputElement | null
          )?.value,
      )
      .toBe("Second Plan");

    await act(async () => {
      staleCreate.resolve({
        requestId: "req-stale-create",
        schedule: makePlan({ id: "sched-stale", name: "Stale Plan" }),
        error: null,
      });
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="schedule-name-input"]') as HTMLInputElement).value,
    ).toBe("Second Plan");
  });

  it("keeps an open legacy ScheduleFormSheet draft and save target across modern host reconnect", async () => {
    const legacySchedule: ScheduleSummary = {
      id: "legacy-1",
      name: "Legacy Nightly",
      prompt: "Original legacy prompt",
      cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
      target: {
        type: "new-agent",
        config: {
          provider: "codex",
          cwd: "/repo/beta",
          model: "gpt-5.4",
          modeId: "auto",
          archiveOnFinish: false,
        },
      },
      status: "active",
      createdAt: "2026-12-04T08:00:00.000Z",
      updatedAt: "2026-12-04T08:00:00.000Z",
      nextRunAt: "2026-12-05T09:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
    };
    const modernClient = createMockClient({
      supported: true,
      plans: [makePlan({ id: "modern-1", name: "Modern Plan" })],
    });
    const legacyClient = createMockClient({
      supported: false,
      legacySchedules: [legacySchedule],
    });

    installHosts([
      {
        serverId: "host-a",
        label: "Modern Host",
        client: modernClient,
        supported: true,
        connectionStatus: "offline",
      },
      {
        serverId: "host-b",
        label: "Old Host",
        client: legacyClient,
        supported: false,
        connectionStatus: "online",
      },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedules-legacy-view"]');
    const legacyRow = await waitForSelector('[data-testid="schedule-row-legacy-1"]');
    await act(async () => {
      legacyRow.click();
    });
    await waitForSelector('[data-testid="schedule-form-sheet"]');

    const nameInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    await page.elementLocator(nameInput).fill("Legacy Draft Before Reconnect");

    // Modern host reconnects, flipping the background view from legacy to workbench.
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: modernClient,
          supported: true,
          connectionStatus: "online",
        },
        {
          serverId: "host-b",
          label: "Old Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-wide"]');

    // The same legacy form sheet remains open with draft intact.
    const survivingInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    expect(survivingInput.value).toBe("Legacy Draft Before Reconnect");

    await page.elementLocator(survivingInput).fill("Legacy Draft Final");
    const submitBtn = await waitForSelector('[data-testid="schedule-form-submit"]');
    await act(async () => {
      submitBtn.click();
    });

    expect(legacyClient.scheduleUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "legacy-1",
        name: "Legacy Draft Final",
      }),
    );
    expect(modernClient.scheduleUpdate).not.toHaveBeenCalled();
  });

  it("deletes paused heartbeats on desktop and compact while isolating identical IDs across hosts", async () => {
    const makePausedHeartbeat = (name: string): ScheduleSummary => ({
      id: "hb-shared",
      name,
      prompt: "Ping agent",
      cadence: { type: "cron", expression: "*/15 * * * *", timezone: "UTC" },
      target: { type: "agent", agentId: "agent-1" },
      status: "paused",
      createdAt: "2026-12-04T08:00:00.000Z",
      updatedAt: "2026-12-04T08:30:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      pausedAt: "2026-12-04T08:30:00.000Z",
      expiresAt: null,
      maxRuns: null,
    });

    const createHeartbeatHostClient = (planId: string, heartbeatName: string) => {
      let heartbeats = [makePausedHeartbeat(heartbeatName)];
      const client = createMockClient({ plans: [makePlan({ id: planId })] });
      const removeById = (targetId: string) => {
        heartbeats = heartbeats.filter((entry) => entry.id !== targetId);
      };
      client.scheduleList.mockImplementation(async () => ({
        requestId: `req-list-${planId}`,
        schedules: heartbeats,
        error: null,
      }));
      client.scheduleDelete.mockImplementation(async ({ id }: { id: string }) => {
        removeById(id);
        return { requestId: `req-del-${planId}`, scheduleId: id, error: null };
      });
      return client;
    };

    const clientA = createHeartbeatHostClient("plan-a", "Host A Paused Heartbeat");
    const clientB = createHeartbeatHostClient("plan-b", "Host B Paused Heartbeat");

    installHosts([
      { serverId: "host-a", label: "Host A", client: clientA },
      { serverId: "host-b", label: "Host B", client: clientB },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-heartbeat-host-a-hb-shared"]');
    await waitForSelector('[data-testid="schedule-workbench-heartbeat-host-b-hb-shared"]');

    const hostAKey = scheduleCompositeKey("host-a", "hb-shared");
    const kebabA = await waitForSelector(`[data-testid="schedule-kebab-${hostAKey}"]`);
    await act(async () => {
      kebabA.click();
    });
    const deleteA = await waitForSelector(`[data-testid="schedule-menu-delete-${hostAKey}"]`);
    await act(async () => {
      deleteA.click();
    });

    expect(clientA.scheduleDelete).toHaveBeenCalledWith({ id: "hb-shared" });
    expect(clientB.scheduleDelete).not.toHaveBeenCalled();
    await expect
      .poll(() =>
        container.querySelector('[data-testid="schedule-workbench-heartbeat-host-a-hb-shared"]'),
      )
      .toBeNull();
    expect(
      container.querySelector('[data-testid="schedule-workbench-heartbeat-host-b-hb-shared"]'),
    ).not.toBeNull();

    // Switch to compact viewport and delete Host B's paused heartbeat as well.
    mockCompactState.isCompact = true;
    await page.viewport(390, 760);
    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-heartbeat-host-b-hb-shared"]');

    const hostBKey = scheduleCompositeKey("host-b", "hb-shared");
    const kebabB = await waitForSelector(`[data-testid="schedule-kebab-${hostBKey}"]`);
    await act(async () => {
      kebabB.click();
    });
    const deleteB = await waitForSelector(`[data-testid="schedule-menu-delete-${hostBKey}"]`);
    await act(async () => {
      deleteB.click();
    });

    expect(clientB.scheduleDelete).toHaveBeenCalledWith({ id: "hb-shared" });
    await expect
      .poll(() =>
        container.querySelector('[data-testid="schedule-workbench-heartbeat-host-b-hb-shared"]'),
      )
      .toBeNull();
  });

  it("blocks opening the workbench create form when no supported host is online and never downgrades a failing modern host", async () => {
    const failingModernClient = createMockClient({ supported: true });
    failingModernClient.scheduleWorkbenchListPlans.mockRejectedValue(
      Object.assign(new Error("Local modern host error"), { code: "unsupported_feature" }),
    );
    const legacyClient = createMockClient({
      supported: false,
      legacySchedules: [makePlan({ id: "legacy-1", name: "Legacy Plan" })],
    });

    installHosts([
      {
        serverId: "host-a",
        label: "Modern Host",
        client: failingModernClient,
        supported: true,
        connectionStatus: "online",
      },
      {
        serverId: "host-b",
        label: "Old Host",
        client: legacyClient,
        supported: false,
        connectionStatus: "online",
      },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-wide"]');
    await waitForSelector('[data-testid="schedules-host-errors"]');
    expect(container.querySelector('[data-testid="schedules-legacy-view"]')).toBeNull();
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();

    // Mixed fleet: opening New schedule excludes the unsupported host, leaving only Modern Host.
    const newBtn = (await waitForSelector('[data-testid="schedules-new"]')) as HTMLButtonElement;
    expect(newBtn.disabled).toBe(false);
    await act(async () => {
      newBtn.click();
    });
    await waitForSelector('[data-testid="schedule-config-panel"]');
    expect(container.querySelector('[data-testid="schedule-host-trigger"]')).toBeNull();

    // Dirty the create form so going offline on Modern Host keeps the workbench mounted;
    // with zero online supported hosts, New schedule is disabled so it cannot target Old Host.
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-name-input"]'))
      .fill("Unsaved mixed draft");
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: failingModernClient,
          supported: true,
          connectionStatus: "offline",
        },
        {
          serverId: "host-b",
          label: "Old Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await renderHarness(<SchedulesScreen />);
    const disabledNewBtn = (await waitForSelector(
      '[data-testid="schedules-new"]',
    )) as HTMLButtonElement;
    expect(disabledNewBtn.disabled).toBe(true);
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();

    // Discard dirty draft and verify settling modern host keeps the screen in loading state
    // rather than prematurely flipping to legacy view.
    vi.mocked(confirmDialog).mockResolvedValueOnce(true);
    const discardBtn = await waitForSelector('[data-testid="schedule-config-discard"]');
    await act(async () => {
      discardBtn.click();
    });
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: failingModernClient,
          supported: true,
          connectionStatus: "connecting",
        },
        {
          serverId: "host-b",
          label: "Old Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-loading"]');
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
  });

  it("keeps Host B create draft intact and refreshes Host A list when a delayed Host A create receipt arrives", async () => {
    const hostAPlans: ScheduleWorkbenchPlan[] = [
      makePlan({ id: "plan-a-existing", name: "Existing A Plan" }),
    ];
    const hostBPlans: ScheduleWorkbenchPlan[] = [
      makePlan({
        id: "plan-b-existing",
        name: "Existing B Plan",
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: "/repo/beta",
            model: "gpt-5.4",
            archiveOnFinish: false,
          },
        },
      }),
    ];

    const clientA = createMockClient({ plans: hostAPlans });
    clientA.scheduleWorkbenchListPlans.mockImplementation(async () => ({
      requestId: "req-plans-a",
      plans: [...hostAPlans],
    }));
    const clientB = createMockClient({ plans: hostBPlans });
    clientB.scheduleWorkbenchListPlans.mockImplementation(async () => ({
      requestId: "req-plans-b",
      plans: [...hostBPlans],
    }));

    const delayedCreateA = Promise.withResolvers<{
      requestId: string;
      schedule: ScheduleSummary;
      error: null;
    }>();
    clientA.scheduleCreate.mockImplementationOnce(() => delayedCreateA.promise);

    const createdPlanB = makePlan({
      id: "sched-b-new",
      name: "Host B Draft",
      prompt: "Run on Host B",
      target: {
        type: "new-agent",
        config: {
          provider: "codex",
          cwd: "/repo/beta",
          model: "gpt-5.4-mini",
          archiveOnFinish: false,
        },
      },
    });
    clientB.scheduleCreate.mockImplementationOnce(async () => {
      hostBPlans.push(createdPlanB);
      return {
        requestId: "req-create-b",
        schedule: createdPlanB,
        error: null,
      };
    });

    installHosts([
      { serverId: "host-a", label: "Host A", client: clientA },
      { serverId: "host-b", label: "Host B", client: clientB },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForText("Existing A Plan");
    await waitForText("Existing B Plan");

    // Open create form and configure a Host A schedule.
    await act(async () => {
      (await waitForSelector('[data-testid="schedules-new"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-host-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-host-option-host-a"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-option-proj-a"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-model-trigger"]')).click();
    });
    await page.getByText("GPT-5.4", { exact: true }).click();
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-name-input"]'))
      .fill("Host A Plan");
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-prompt-input"]'))
      .fill("Run on Host A");

    const submitBtn = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    expect(clientA.scheduleCreate).toHaveBeenCalledTimes(1);
    expect(clientA.scheduleCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Host A Plan",
        prompt: "Run on Host A",
        target: expect.objectContaining({
          type: "new-agent",
          config: expect.objectContaining({
            cwd: "/repo/alpha",
            provider: "codex",
            model: "gpt-5.4",
          }),
        }),
      }),
    );

    // While Host A create is still in flight, switch the create draft to Host B
    // and select Host B's project and model.
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-host-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-host-option-host-b"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-option-proj-b"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-model-trigger"]')).click();
    });
    await page.getByText("GPT-5.4 Mini", { exact: true }).click();
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-name-input"]'))
      .fill("Host B Draft");
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-prompt-input"]'))
      .fill("Run on Host B");

    // Resolve Host A's delayed receipt: Host A's list refreshes with the new plan,
    // while Host B's create draft remains open with all Host B configuration intact.
    const createdPlanA = makePlan({
      id: "sched-a-new",
      name: "Host A Plan",
      prompt: "Run on Host A",
    });
    hostAPlans.push(createdPlanA);
    await act(async () => {
      delayedCreateA.resolve({
        requestId: "req-create-a",
        schedule: createdPlanA,
        error: null,
      });
      await Promise.resolve();
    });

    await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-a-new")}"]`,
    );
    expect(container.querySelector('[data-testid="schedule-config-delete"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-host-trigger"]')?.textContent).toContain(
      "Host B",
    );
    expect(
      container.querySelector('[data-testid="schedule-project-trigger"]')?.textContent,
    ).toContain("Repo Beta");
    expect(
      container.querySelector('[data-testid="schedule-model-trigger"]')?.textContent,
    ).toContain("GPT-5.4 Mini");
    expect(
      (container.querySelector('[data-testid="schedule-name-input"]') as HTMLInputElement | null)
        ?.value,
    ).toBe("Host B Draft");
    expect(
      (
        container.querySelector(
          '[data-testid="schedule-prompt-input"]',
        ) as HTMLTextAreaElement | null
      )?.value,
    ).toBe("Run on Host B");
    expect(clientA.scheduleWorkbenchUpdatePlan).not.toHaveBeenCalled();

    // Submitting now creates Host B's draft on Host B with Host B's project and model.
    const hostBSubmit = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => hostBSubmit.disabled).toBe(false);
    await act(async () => {
      hostBSubmit.click();
    });
    await expect.poll(() => clientB.scheduleCreate.mock.calls.length).toBe(1);
    expect(clientB.scheduleCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Host B Draft",
        prompt: "Run on Host B",
        target: expect.objectContaining({
          type: "new-agent",
          config: expect.objectContaining({
            cwd: "/repo/beta",
            provider: "codex",
            model: "gpt-5.4-mini",
          }),
        }),
      }),
    );
    expect(clientA.scheduleCreate).toHaveBeenCalledTimes(1);
    expect(clientA.scheduleWorkbenchUpdatePlan).not.toHaveBeenCalled();
  });

  it("gates per-host capabilities once in useScheduleWorkbenchPlans and reuses them across queryFn refetches", async () => {
    const modernClient = createMockClient({
      plans: [makePlan({ id: "sched-single-gate", name: "Single Gate Plan" })],
      supported: true,
    });
    const legacyClient = createMockClient({
      supported: false,
      legacySchedules: [makePlan({ id: "legacy-only", name: "Legacy Only" })],
    });
    installHosts([
      { serverId: "host-a", label: "Modern Host", client: modernClient, supported: true },
      { serverId: "host-b", label: "Legacy Host", client: legacyClient, supported: false },
    ]);

    function SingleGateProbe() {
      const state = useScheduleWorkbenchPlans({ enabled: true, poll: false });
      return (
        <div>
          <div data-testid="single-gate-summary">
            {`${state.plans.length}|${state.supportedServerIds.join(",")}|${state.unsupportedHosts.map((h) => h.serverId).join(",")}`}
          </div>
          <button data-testid="single-gate-refetch" onClick={state.refetch} type="button">
            Refetch
          </button>
        </div>
      );
    }

    await renderHarness(<SingleGateProbe />);
    await waitForText("1|host-a|host-b");
    expect(modernClient.scheduleWorkbenchListPlans).toHaveBeenCalledTimes(1);
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();

    // Clearing capability spies and refetching proves queryFn consumes the subscribed
    // capability state rather than re-reading supportsScheduleWorkbench before dispatching RPCs.
    let capabilityReadsInsideQueryFn = -1;
    modernClient.scheduleWorkbenchListPlans.mockImplementationOnce(async () => {
      capabilityReadsInsideQueryFn =
        modernClient.supportsScheduleWorkbench.mock.calls.length +
        legacyClient.supportsScheduleWorkbench.mock.calls.length;
      return {
        requestId: "req-plans-refetch",
        plans: [makePlan({ id: "sched-single-gate", name: "Single Gate Plan" })],
      };
    });
    modernClient.supportsScheduleWorkbench.mockClear();
    legacyClient.supportsScheduleWorkbench.mockClear();

    const refetchBtn = await waitForSelector('[data-testid="single-gate-refetch"]');
    await act(async () => {
      refetchBtn.click();
    });
    await expect.poll(() => modernClient.scheduleWorkbenchListPlans.mock.calls.length).toBe(2);
    expect(capabilityReadsInsideQueryFn).toBe(0);
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
  });

  it("threads page hostCapability to desktop and compact ScheduleRunReader across reconnects without secondary capability reads", async () => {
    const plan = makePlan({
      id: "sched-result-gate",
      name: "Result Gate Plan",
      recentRuns: [makeRun({ runId: "run-1" })],
    });
    const legacyClient = createMockClient({
      supported: false,
      legacySchedules: [makePlan({ id: "legacy-only", name: "Legacy Plan" })],
    });

    // 1. Desktop wide layout: WideCenterBody -> ScheduleRunReader -> useScheduleWorkbenchRunResult
    let desktopReconnected = false;
    const desktopClient = createMockClient({
      plans: [plan],
      supported: true,
      resultByRun: {
        "run-1": (offset) => {
          if (desktopReconnected) {
            return {
              state: "available",
              source: "final_assistant",
              text: "Desktop after reconnect",
              totalBytes: 23,
              nextOffset: null,
            };
          }
          if (offset === 0) {
            return {
              state: "available",
              source: "final_assistant",
              text: "Desktop chunk 1",
              totalBytes: 30,
              nextOffset: 15,
            };
          }
          return {
            state: "available",
            source: "final_assistant",
            text: " Desktop chunk 2",
            totalBytes: 30,
            nextOffset: null,
          };
        },
      },
    });

    installHosts([
      {
        serverId: "host-a",
        label: "Modern Host",
        client: desktopClient,
        supported: true,
        connectionStatus: "online",
      },
      {
        serverId: "host-b",
        label: "Legacy Host",
        client: legacyClient,
        supported: false,
        connectionStatus: "online",
      },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-wide"]');
    await waitForText("Desktop chunk 1");
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
    expect(legacyClient.scheduleWorkbenchListRuns).not.toHaveBeenCalled();
    expect(legacyClient.scheduleWorkbenchGetRunResult).not.toHaveBeenCalled();

    // Loading more result bytes re-renders only ScheduleRunReader; zero capability reads proves
    // the result hook consumes the page's activePlanHostCapability without a second subscription.
    desktopClient.supportsScheduleWorkbench.mockClear();
    legacyClient.supportsScheduleWorkbench.mockClear();
    const desktopLoadMore = await waitForSelector('[data-testid="schedule-result-load-more"]');
    await act(async () => {
      desktopLoadMore.click();
    });
    await waitForText("Desktop chunk 2");
    expect(desktopClient.supportsScheduleWorkbench).not.toHaveBeenCalled();
    expect(legacyClient.supportsScheduleWorkbench).not.toHaveBeenCalled();

    // Reconnect on mounted desktop page: connecting -> online reloads result cleanly.
    const desktopResultCallsBeforeReconnect =
      desktopClient.scheduleWorkbenchGetRunResult.mock.calls.length;
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: desktopClient,
          supported: true,
          connectionStatus: "connecting",
        },
        {
          serverId: "host-b",
          label: "Legacy Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await waitForSelector('[data-testid="schedule-workbench-loading"]');
    expect(desktopClient.scheduleWorkbenchGetRunResult).toHaveBeenCalledTimes(
      desktopResultCallsBeforeReconnect,
    );
    expect(legacyClient.scheduleWorkbenchGetRunResult).not.toHaveBeenCalled();

    desktopReconnected = true;
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: desktopClient,
          supported: true,
          connectionStatus: "online",
        },
        {
          serverId: "host-b",
          label: "Legacy Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await waitForText("Desktop after reconnect");
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
    expect(legacyClient.scheduleWorkbenchGetRunResult).not.toHaveBeenCalled();

    // 2. Compact narrow layout: CompactWorkbenchLayout -> ScheduleRunReader -> useScheduleWorkbenchRunResult
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    root = createRoot(container);

    let compactReconnected = false;
    const compactClient = createMockClient({
      plans: [plan],
      supported: true,
      resultByRun: {
        "run-1": (offset) => {
          if (compactReconnected) {
            return {
              state: "available",
              source: "final_assistant",
              text: "Compact after reconnect",
              totalBytes: 23,
              nextOffset: null,
            };
          }
          if (offset === 0) {
            return {
              state: "available",
              source: "final_assistant",
              text: "Compact chunk 1",
              totalBytes: 30,
              nextOffset: 15,
            };
          }
          return {
            state: "available",
            source: "final_assistant",
            text: " Compact chunk 2",
            totalBytes: 30,
            nextOffset: null,
          };
        },
      },
    });

    mockCompactState.isCompact = true;
    await page.viewport(390, 760);
    installHosts([
      {
        serverId: "host-a",
        label: "Modern Host",
        client: compactClient,
        supported: true,
        connectionStatus: "online",
      },
      {
        serverId: "host-b",
        label: "Legacy Host",
        client: legacyClient,
        supported: false,
        connectionStatus: "online",
      },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-compact-list"]');
    const planRow = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-result-gate")}"]`,
    );
    await act(async () => {
      planRow.click();
    });
    await waitForSelector('[data-testid="schedule-workbench-compact-detail"]');
    const runRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-result-gate", "run-1")}"]`,
    );
    await act(async () => {
      runRow.click();
    });
    await waitForText("Compact chunk 1");

    compactClient.supportsScheduleWorkbench.mockClear();
    legacyClient.supportsScheduleWorkbench.mockClear();
    const compactLoadMore = await waitForSelector('[data-testid="schedule-result-load-more"]');
    await act(async () => {
      compactLoadMore.click();
    });
    await waitForText("Compact chunk 2");
    expect(compactClient.supportsScheduleWorkbench).not.toHaveBeenCalled();
    expect(legacyClient.supportsScheduleWorkbench).not.toHaveBeenCalled();

    const compactResultCallsBeforeReconnect =
      compactClient.scheduleWorkbenchGetRunResult.mock.calls.length;
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: compactClient,
          supported: true,
          connectionStatus: "connecting",
        },
        {
          serverId: "host-b",
          label: "Legacy Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await waitForSelector('[data-testid="schedule-workbench-loading"]');
    expect(compactClient.scheduleWorkbenchGetRunResult).toHaveBeenCalledTimes(
      compactResultCallsBeforeReconnect,
    );

    compactReconnected = true;
    await act(async () => {
      installHosts([
        {
          serverId: "host-a",
          label: "Modern Host",
          client: compactClient,
          supported: true,
          connectionStatus: "online",
        },
        {
          serverId: "host-b",
          label: "Legacy Host",
          client: legacyClient,
          supported: false,
          connectionStatus: "online",
        },
      ]);
    });
    await waitForSelector('[data-testid="schedule-workbench-compact-detail"]');
    await waitForText("Compact after reconnect");
    expect(legacyClient.scheduleWorkbenchListPlans).not.toHaveBeenCalled();
    expect(legacyClient.scheduleWorkbenchListRuns).not.toHaveBeenCalled();
    expect(legacyClient.scheduleWorkbenchGetRunResult).not.toHaveBeenCalled();
  });

  it("clears stale run text, cursor, and copy state when switching runs during host reconnect", async () => {
    const hostAPlan = makePlan({
      id: "sched-a",
      name: "Host A Online Plan",
      recentRuns: [makeRun({ runId: "run-a" })],
    });
    const runB1 = makeRun({
      runId: "run-b-1",
      startedAt: "2026-12-04T11:00:00.000Z",
      summary: "Run B1 summary",
    });
    const runB2 = makeRun({
      runId: "run-b-2",
      startedAt: "2026-12-04T10:00:00.000Z",
      summary: "Run B2 summary",
    });
    const hostBPlan = makePlan({
      id: "sched-b",
      name: "Host B Reconnect Plan",
      target: {
        type: "new-agent",
        config: { provider: "codex", cwd: "/repo/beta", archiveOnFinish: false },
      },
      recentRuns: [runB1, runB2],
    });

    const clientA = createMockClient({ plans: [hostAPlan] });
    const clientB = createMockClient({
      plans: [hostBPlan],
      runsBySchedule: { "sched-b": [runB1, runB2] },
      resultByRun: {
        "run-b-1": (offset) =>
          offset === 0
            ? {
                state: "available",
                source: "final_assistant",
                text: "Run B1 page 1. ",
                totalBytes: 30,
                nextOffset: 15,
              }
            : {
                state: "available",
                source: "final_assistant",
                text: "Run B1 page 2.",
                totalBytes: 30,
                nextOffset: null,
              },
        "run-b-2": (offset) =>
          offset === 0
            ? {
                state: "available",
                source: "final_assistant",
                text: "Run B2 page 1. ",
                totalBytes: 45,
                nextOffset: 27,
              }
            : {
                state: "available",
                source: "final_assistant",
                text: "Run B2 page 2.",
                totalBytes: 45,
                nextOffset: null,
              },
      },
    });

    installHosts([
      { serverId: "host-a", label: "Host A", client: clientA, connectionStatus: "online" },
      { serverId: "host-b", label: "Host B", client: clientB, connectionStatus: "online" },
    ]);

    await renderHarness(<SchedulesScreen routeParams={HOST_B_RECONNECT_PARAMS} />);
    await waitForText("Run B1 page 1.");
    await waitForSelector('[data-testid="schedule-result-load-more"]');
    await waitForSelector('[data-testid="schedule-result-copy"]');

    // Host B enters reconnecting while Host A stays online (and plans refresh is in flight),
    // keeping ScheduleRunReader mounted with hostCapability === "connecting".
    const pendingPlansRefresh = Promise.withResolvers<{
      requestId: string;
      plans: ScheduleWorkbenchPlan[];
    }>();
    clientA.scheduleWorkbenchListPlans.mockImplementationOnce(() => pendingPlansRefresh.promise);

    await act(async () => {
      installHosts([
        { serverId: "host-a", label: "Host A", client: clientA, connectionStatus: "online" },
        { serverId: "host-b", label: "Host B", client: clientB, connectionStatus: "connecting" },
      ]);
    });

    const runB2Row = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-b", "sched-b", "run-b-2")}"]`,
    );
    await act(async () => {
      runB2Row.click();
    });

    // While Host B is still connecting, Run B1's text, copy button, and cursor must not leak onto Run B2.
    expect(container.textContent).not.toContain("Run B1 page 1.");
    expect(container.querySelector('[data-testid="schedule-result-copy"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-result-load-more"]')).toBeNull();
    await waitForSelector('[data-testid="schedule-result-loading"]');

    // Host B reconnects: Run B2 loads fresh from offset 0, paginates with its own cursor (27), and copies only Run B2.
    clientB.scheduleWorkbenchGetRunResult.mockClear();
    await act(async () => {
      pendingPlansRefresh.resolve({ requestId: "req-a-mid", plans: [hostAPlan] });
      installHosts([
        { serverId: "host-a", label: "Host A", client: clientA, connectionStatus: "online" },
        { serverId: "host-b", label: "Host B", client: clientB, connectionStatus: "online" },
      ]);
    });
    await waitForText("Run B2 page 1.");
    expect(clientB.scheduleWorkbenchGetRunResult).toHaveBeenCalledWith({
      scheduleId: "sched-b",
      runId: "run-b-2",
      offset: 0,
    });

    const loadMoreB2 = await waitForSelector('[data-testid="schedule-result-load-more"]');
    await act(async () => {
      loadMoreB2.click();
    });
    await waitForText("Run B2 page 2.");
    expect(clientB.scheduleWorkbenchGetRunResult).toHaveBeenLastCalledWith({
      scheduleId: "sched-b",
      runId: "run-b-2",
      offset: 27,
    });

    const copyB2 = await waitForSelector('[data-testid="schedule-result-copy"]');
    await act(async () => {
      copyB2.click();
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith("Run B2 page 1. Run B2 page 2.");
  });

  it("discards late run-result chunks, stale cursors, and cross-triple copy write-backs", async () => {
    const run1 = makeRun({
      runId: "run-shared",
      startedAt: "2026-12-04T11:00:00.000Z",
      summary: "Shared run on Host A",
    });
    const run2 = makeRun({
      runId: "run-2",
      startedAt: "2026-12-04T10:00:00.000Z",
      summary: "Second run on Host A",
    });
    const planA = makePlan({
      id: "sched-shared",
      name: "Host A Plan",
      recentRuns: [run1, run2],
    });
    const planB = makePlan({
      id: "sched-shared",
      name: "Host B Plan",
      target: {
        type: "new-agent",
        config: { provider: "codex", cwd: "/repo/beta", archiveOnFinish: false },
      },
      recentRuns: [makeRun({ runId: "run-shared", summary: "Shared run on Host B" })],
    });

    const lateRun1Page2 = Promise.withResolvers<{
      requestId: string;
      result: {
        state: "available";
        source: "final_assistant";
        text: string;
        totalBytes: number;
        nextOffset: number | null;
      };
    }>();

    const clientA = createMockClient({
      plans: [planA],
      runsBySchedule: { "sched-shared": [run1, run2] },
    });
    clientA.scheduleWorkbenchGetRunResult.mockImplementation(
      async ({ runId, offset = 0 }: { scheduleId: string; runId: string; offset?: number }) => {
        if (runId === "run-shared" && offset === 0) {
          return {
            requestId: "req-a-1-0",
            result: {
              state: "available" as const,
              source: "final_assistant" as const,
              text: "Host A Run 1 page 1. ",
              totalBytes: 40,
              nextOffset: 21,
            },
          };
        }
        if (runId === "run-shared" && offset === 21) {
          return lateRun1Page2.promise;
        }
        if (runId === "run-2" && offset === 0) {
          return {
            requestId: "req-a-2-0",
            result: {
              state: "available" as const,
              source: "final_assistant" as const,
              text: "Host A Run 2 page 1. ",
              totalBytes: 50,
              nextOffset: 33,
            },
          };
        }
        return {
          requestId: "req-a-2-33",
          result: {
            state: "available" as const,
            source: "final_assistant" as const,
            text: "Host A Run 2 page 2.",
            totalBytes: 50,
            nextOffset: null,
          },
        };
      },
    );

    const clientB = createMockClient({
      plans: [planB],
      runsBySchedule: { "sched-shared": planB.recentRuns },
      resultByRun: {
        "run-shared": () => ({
          state: "available",
          source: "final_assistant",
          text: "Host B Shared Run output",
          totalBytes: 24,
          nextOffset: null,
        }),
      },
    });

    installHosts([
      { serverId: "host-a", label: "Host A", client: clientA },
      { serverId: "host-b", label: "Host B", client: clientB },
    ]);

    await renderHarness(<SchedulesScreen />);
    await waitForText("Host A Run 1 page 1.");

    // Trigger copy on (host-a, sched-shared, run-shared), then switch to (host-b, sched-shared, run-shared):
    // copied indicator must be bound to the full (serverId, scheduleId, runId) triple.
    const delayedCopy = Promise.withResolvers<void>();
    vi.mocked(copyToClipboard).mockImplementationOnce(() => delayedCopy.promise);
    const copyRun1Btn = await waitForSelector('[data-testid="schedule-result-copy"]');
    await act(async () => {
      copyRun1Btn.click();
    });

    // Also start loadMore on run-shared before switching to run-2.
    const loadMoreRun1Btn = await waitForSelector('[data-testid="schedule-result-load-more"]');
    await act(async () => {
      loadMoreRun1Btn.click();
    });

    const run2Row = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-shared", "run-2")}"]`,
    );
    await act(async () => {
      run2Row.click();
    });
    await waitForText("Host A Run 2 page 1.");

    // Copy on Run 2 first so Run 2 displays "Copied", then release Run 1's stale copy & chunk.
    const run2CopyBtn = await waitForSelector('[data-testid="schedule-result-copy"]');
    await act(async () => {
      run2CopyBtn.click();
    });
    await expect.poll(() => run2CopyBtn.textContent).toBe("Copied");
    expect(copyToClipboard).toHaveBeenLastCalledWith("Host A Run 2 page 1. ");

    // Resolve both the late Run 1 chunk and the late Run 1 copy after Run 2 is already "Copied".
    await act(async () => {
      lateRun1Page2.resolve({
        requestId: "req-a-1-late",
        result: {
          state: "available",
          source: "final_assistant",
          text: "STALE RUN 1 PAGE 2",
          totalBytes: 99,
          nextOffset: 88,
        },
      });
      delayedCopy.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Host A Run 2 page 1.");
    expect(container.textContent).not.toContain("STALE RUN 1 PAGE 2");
    // Late Run 1 copy resolution must NOT overwrite Run 2's active "Copied" state.
    expect(run2CopyBtn.textContent).toBe("Copied");

    // Subsequent pagination on Run 2 uses Run 2's cursor (33), never Run 1's stale cursor (88 or 21).
    const loadMoreRun2Btn = await waitForSelector('[data-testid="schedule-result-load-more"]');
    await act(async () => {
      loadMoreRun2Btn.click();
    });
    await waitForText("Host A Run 2 page 2.");
    expect(clientA.scheduleWorkbenchGetRunResult).toHaveBeenLastCalledWith({
      scheduleId: "sched-shared",
      runId: "run-2",
      offset: 33,
    });

    await act(async () => {
      run2CopyBtn.click();
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith("Host A Run 2 page 1. Host A Run 2 page 2.");

    // Re-rendering ScheduleRunReader directly from (host-a, sched-shared, run-shared) to
    // (host-b, sched-shared, run-shared) without unmounting must NOT leak Host A's "Copied" state.
    const hostAEntry = makePlanEntry("host-a", "Host A", planA);
    const hostBEntry = makePlanEntry("host-b", "Host B", planB);
    const hostARuns = [run1, run2];
    const noop = vi.fn();

    await renderHarness(
      <ScheduleRunReader
        entry={hostAEntry}
        hostCapability="supported"
        targetLabel="Repo Alpha"
        runs={hostARuns}
        runsLoading={false}
        runsErrorMessage={null}
        hasMoreRuns={false}
        isLoadingMoreRuns={false}
        onLoadMoreRuns={noop}
        onRetryRuns={noop}
        selectedRunId="run-shared"
        onSelectRun={noop}
        onOpenArchive={noop}
      />,
    );
    await waitForText("Host A Run 1 page 1.");
    const copyHostABtn = await waitForSelector('[data-testid="schedule-result-copy"]');
    await act(async () => {
      copyHostABtn.click();
    });
    await expect.poll(() => copyHostABtn.textContent).toBe("Copied");

    await renderHarness(
      <ScheduleRunReader
        entry={hostBEntry}
        hostCapability="supported"
        targetLabel="Repo Beta"
        runs={planB.recentRuns}
        runsLoading={false}
        runsErrorMessage={null}
        hasMoreRuns={false}
        isLoadingMoreRuns={false}
        onLoadMoreRuns={noop}
        onRetryRuns={noop}
        selectedRunId="run-shared"
        onSelectRun={noop}
        onOpenArchive={noop}
      />,
    );
    await waitForText("Host B Shared Run output");
    const copyHostBBtn = await waitForSelector('[data-testid="schedule-result-copy"]');
    expect(copyHostBBtn.textContent).toBe("Copy");
  });

  it("clears temporary creation receipt once confirmed in the authoritative list and shows empty state without stale actions after remote deletion", async () => {
    const existingPlan = makePlan({
      id: "sched-existing",
      name: "Existing Plan",
      prompt: "Existing prompt",
    });
    let hostAPlans: ScheduleWorkbenchPlan[] = [existingPlan];
    const client = createMockClient({ plans: hostAPlans });
    client.scheduleWorkbenchListPlans.mockImplementation(async () => ({
      requestId: "req-plans-live",
      plans: [...hostAPlans],
    }));

    const delayedCreate = Promise.withResolvers<{
      requestId: string;
      schedule: ScheduleSummary;
      error: null;
    }>();
    client.scheduleCreate.mockImplementationOnce(() => delayedCreate.promise);

    const createdPlanV1 = makePlan({
      id: "sched-ephemeral",
      name: "Ephemeral Plan",
      prompt: "Check ephemeral",
      runCount: 0,
      succeededRunCount: 0,
      recentRuns: [],
    });
    const createdPlanV2 = makePlan({
      id: "sched-ephemeral",
      name: "Ephemeral Plan Edited",
      prompt: "Check ephemeral",
      runCount: 0,
      succeededRunCount: 0,
      recentRuns: [],
    });
    client.scheduleWorkbenchUpdatePlan.mockImplementationOnce(async () => {
      hostAPlans = [existingPlan, createdPlanV2];
      return {
        requestId: "req-update-ephemeral",
        plan: createdPlanV2,
      };
    });

    installHosts([{ serverId: "host-a", label: "Host A", client }]);
    await renderHarness(<SchedulesScreen />);
    await waitForText("Existing Plan");

    // 1. Create a new plan and edit its name while create is in flight so draft handoff is active.
    await act(async () => {
      (await waitForSelector('[data-testid="schedules-new"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-option-proj-a"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-model-trigger"]')).click();
    });
    await page.getByText("GPT-5.4", { exact: true }).click();
    const nameInput = (await waitForSelector(
      '[data-testid="schedule-name-input"]',
    )) as HTMLInputElement;
    const promptInput = (await waitForSelector(
      '[data-testid="schedule-prompt-input"]',
    )) as HTMLTextAreaElement;
    await page.elementLocator(nameInput).fill("Ephemeral Plan");
    await page.elementLocator(promptInput).fill("Check ephemeral");

    const createSubmit = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => createSubmit.disabled).toBe(false);
    await act(async () => {
      createSubmit.click();
    });
    expect(client.scheduleCreate).toHaveBeenCalledTimes(1);

    await page.elementLocator(nameInput).fill("Ephemeral Plan Edited");

    // 2. Create resolves and the authoritative list confirms the newly created plan.
    hostAPlans = [existingPlan, createdPlanV1];
    await act(async () => {
      delayedCreate.resolve({
        requestId: "req-create-ephemeral",
        schedule: createdPlanV1,
        error: null,
      });
      await Promise.resolve();
    });

    const createdRowSelector = `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-ephemeral")}"]`;
    await waitForSelector(createdRowSelector);

    // Draft handoff must remain intact independently after the temporary creation receipt is cleared.
    await expect
      .poll(
        () =>
          (
            container.querySelector(
              '[data-testid="schedule-name-input"]',
            ) as HTMLInputElement | null
          )?.value,
      )
      .toBe("Ephemeral Plan Edited");
    const handedOffSave = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => handedOffSave.disabled).toBe(false);
    await act(async () => {
      handedOffSave.click();
    });
    await expect.poll(() => handedOffSave.disabled).toBe(true);

    // 3. Another client deletes the plan remotely and the authoritative list refreshes without it.
    hostAPlans = [existingPlan];
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await expect.poll(() => container.querySelector(createdRowSelector)).toBeNull();

    // Detail must not fall back to the stale creation receipt or expose invalid action buttons.
    await waitForSelector('[data-testid="schedule-workbench-no-selection"]');
    expect(container.querySelector('[data-testid="schedule-run-reader"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-action-run-now"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-action-toggle-pause"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-action-toggle-config"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-workbench-right-config"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-config-delete"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-form-submit"]')).toBeNull();
  });

  it("returns compact mobile view to empty list without stale actions when a confirmed created plan is remotely deleted", async () => {
    mockCompactState.isCompact = true;
    await page.viewport(390, 760);

    let hostAPlans: ScheduleWorkbenchPlan[] = [];
    const createdMobilePlan = makePlan({
      id: "sched-mobile-ephemeral",
      name: "Mobile Ephemeral Plan",
      prompt: "Check mobile ephemeral",
      runCount: 0,
      succeededRunCount: 0,
      recentRuns: [],
    });

    const client = createMockClient({ plans: hostAPlans });
    client.scheduleWorkbenchListPlans.mockImplementation(async () => ({
      requestId: "req-plans-mobile",
      plans: [...hostAPlans],
    }));
    client.scheduleCreate.mockImplementationOnce(async () => {
      hostAPlans = [createdMobilePlan];
      return {
        requestId: "req-create-mobile",
        schedule: createdMobilePlan,
        error: null,
      };
    });

    installHosts([{ serverId: "host-a", label: "Host A", client }]);
    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-compact-list"]');

    await act(async () => {
      (await waitForSelector('[data-testid="schedules-new"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-trigger"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-project-option-proj-a"]')).click();
    });
    await act(async () => {
      (await waitForSelector('[data-testid="schedule-model-trigger"]')).click();
    });
    const modelOption = await waitForOptionByText("GPT-5.4");
    await act(async () => {
      modelOption.click();
    });
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-name-input"]'))
      .fill("Mobile Ephemeral Plan");
    await page
      .elementLocator(await waitForSelector('[data-testid="schedule-prompt-input"]'))
      .fill("Check mobile ephemeral");

    const createSubmit = (await waitForSelector(
      '[data-testid="schedule-form-submit"]',
    )) as HTMLButtonElement;
    await expect.poll(() => createSubmit.disabled).toBe(false);
    await act(async () => {
      createSubmit.click();
    });

    await waitForSelector('[data-testid="schedule-workbench-compact-detail"]');
    await waitForSelector('[data-testid="schedule-action-run-now"]');
    await expect.poll(() => client.scheduleWorkbenchListPlans.mock.calls.length).toBeGreaterThan(1);

    // Another client deletes the confirmed plan remotely.
    hostAPlans = [];
    await act(async () => {
      await queryClient.invalidateQueries();
    });

    await waitForSelector('[data-testid="schedule-workbench-compact-list"]');
    await waitForText("No active schedules");
    expect(container.querySelector('[data-testid="schedule-workbench-compact-detail"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-action-run-now"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-action-toggle-pause"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-compact-open-config"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-run-reader"]')).toBeNull();
  });

  it.each(["desktop", "compact"] as const)(
    "keeps %s config mounted while Host A reconnects onto an uncached query key",
    async (layout) => {
      const compact = layout === "compact";
      mockCompactState.isCompact = compact;
      if (compact) await page.viewport(390, 760);
      const configId = compact
        ? "schedule-workbench-compact-config"
        : "schedule-workbench-right-config";
      const planA = makePlan({
        id: "sched-a",
        name: "Host A Plan",
        prompt: "Check Host A",
      });
      const planB = makePlan({
        id: "sched-b",
        name: "Host B Plan",
        prompt: "Check Host B",
        target: {
          type: "new-agent",
          config: { provider: "codex", cwd: "/repo/beta", archiveOnFinish: false },
        },
      });

      let hostAPlans: ScheduleWorkbenchPlan[] = [planA];
      const clientA = createMockClient({ plans: hostAPlans });
      clientA.scheduleWorkbenchListPlans.mockImplementation(async () => ({
        requestId: "req-plans-a",
        plans: [...hostAPlans],
      }));
      const clientB = createMockClient({ plans: [planB] });

      // Start with Host A alone so the combined (host-a:supported|host-b:supported) key has no cache yet.
      installHosts([
        { serverId: "host-a", label: "Host A", client: clientA, connectionStatus: "online" },
      ]);

      await renderHarness(<SchedulesScreen />);
      await waitForText("Host A Plan");

      if (compact) {
        await page
          .getByTestId(`schedule-workbench-plan-${scheduleCompositeKey("host-a", planA.id)}`)
          .click();
      }
      const openConfig = compact ? "schedule-compact-open-config" : "schedule-action-toggle-config";
      await act(async () => {
        (await waitForSelector(`[data-testid="${openConfig}"]`)).click();
      });
      const nameInput = (await waitForSelector(
        '[data-testid="schedule-name-input"]',
      )) as HTMLInputElement;
      await page.elementLocator(nameInput).fill("Unsaved Host A Draft");

      // Host A goes offline while Host B is online and returns [planB] (without planA and without host-a errors).
      await act(async () => {
        installHosts([
          { serverId: "host-a", label: "Host A", client: clientA, connectionStatus: "offline" },
          { serverId: "host-b", label: "Host B", client: clientB, connectionStatus: "online" },
        ]);
      });
      await expect.poll(() => clientB.scheduleWorkbenchListPlans.mock.calls.length).toBe(1);
      await expect.poll(() => queryClient.isFetching()).toBe(0);

      // Host A reconnects onto the uncached (host-a:supported|host-b:supported) query key with a delayed response.
      // During this window, keepPreviousData serves Host B's list while Host A's live capability is already "supported".
      const delayedReconnectPlansA = Promise.withResolvers<{
        requestId: string;
        plans: ScheduleWorkbenchPlan[];
      }>();
      const reconnectStarted = vi.fn(() => delayedReconnectPlansA.promise);
      clientA.scheduleWorkbenchListPlans.mockImplementationOnce(reconnectStarted);

      await act(async () => {
        installHosts([
          { serverId: "host-a", label: "Host A", client: clientA, connectionStatus: "online" },
          { serverId: "host-b", label: "Host B", client: clientB, connectionStatus: "online" },
        ]);
      });
      await expect.poll(() => reconnectStarted.mock.calls.length).toBe(1);
      await expect.element(page.getByTestId(configId)).toBeVisible();
      await expect.element(page.getByTestId("schedule-name-input")).toBeVisible();
      expect(container.querySelector('[data-testid="schedule-name-input"]')).toBe(nameInput);
      expect(nameInput.value).toBe("Unsaved Host A Draft");
      await expect.element(page.getByTestId("schedule-form-submit")).toBeDisabled();
      expect(container.querySelector('[data-testid="schedule-config-delete"]')).toBeNull();
      if (!compact) {
        await expect.element(page.getByTestId("schedule-action-run-now")).toBeDisabled();
        await expect.element(page.getByTestId("schedule-action-toggle-pause")).toBeDisabled();
      }

      // Resolve Host A's real authoritative response: config stays open and unsaved draft is preserved.
      await act(async () => {
        delayedReconnectPlansA.resolve({
          requestId: "req-plans-a-reconnect",
          plans: [planA],
        });
        await Promise.resolve();
      });

      await expect.element(page.getByTestId("schedule-form-submit")).toBeEnabled();
      await expect.element(page.getByTestId("schedule-config-delete")).toBeEnabled();
      expect(container.querySelector('[data-testid="schedule-name-input"]')).toBe(nameInput);
      expect(nameInput.value).toBe("Unsaved Host A Draft");

      // Once Host A later returns an authoritative list without planA (real remote deletion),
      // the screen clears the deleted plan, closes config, and removes stale actions.
      hostAPlans = [];
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      await expect.element(page.getByTestId(configId)).not.toBeInTheDocument();
      await waitForSelector(
        compact
          ? '[data-testid="schedule-workbench-compact-list"]'
          : '[data-testid="schedule-workbench-no-selection"]',
      );
      expect(container.querySelector('[data-testid="schedule-action-run-now"]')).toBeNull();
      expect(container.querySelector('[data-testid="schedule-action-toggle-pause"]')).toBeNull();
    },
  );

  it("syncs Entry 2 run selection to /schedules?serverId&scheduleId&runId, prevents cross-run flicker on rapid switching, and preserves deep-linked older runs while runs load", async () => {
    const replaceSpy = vi.spyOn(router, "replace");
    const runNewest = makeRun({
      runId: "run-newest",
      startedAt: "2026-12-04T12:00:00.000Z",
      summary: "Newest run",
    });
    const runMid = makeRun({
      runId: "run-mid",
      startedAt: "2026-12-04T11:00:00.000Z",
      summary: "Mid run",
    });
    const runOlder = makeRun({
      runId: "run-older",
      startedAt: "2026-12-04T09:00:00.000Z",
      summary: "Older run",
      workspace: {
        workspaceId: "ws-older",
        agentId: "00000000-0000-4000-8000-000000000009",
        state: "archived",
      },
    });

    const pendingRuns = Promise.withResolvers<{
      requestId: string;
      runs: ScheduleWorkbenchRun[];
      nextCursor: null;
    }>();
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", recentRuns: [runNewest, runMid] })],
      resultByRun: {
        "run-newest": () => ({
          state: "available",
          source: "final_assistant",
          text: "Output newest",
          totalBytes: 13,
          nextOffset: null,
        }),
        "run-mid": () => ({
          state: "available",
          source: "final_assistant",
          text: "Output mid",
          totalBytes: 10,
          nextOffset: null,
        }),
        "run-older": () => ({
          state: "available",
          source: "final_assistant",
          text: "Output older",
          totalBytes: 12,
          nextOffset: null,
        }),
      },
    });
    client.scheduleWorkbenchListRuns
      .mockImplementationOnce(() => pendingRuns.promise)
      .mockImplementation(async () => ({
        requestId: "req-runs",
        runs: [runNewest, runMid, runOlder],
        nextCursor: null,
      }));

    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    // Deep-link directly to run-older which is NOT in plan.recentRuns while list_runs is still loading.
    const deepLinkOlder = scheduleRunRoute("run-older");
    await renderHarness(<SchedulesScreen routeParams={deepLinkOlder} />);
    await expect.poll(() => client.scheduleWorkbenchListRuns.mock.calls.length).toBe(1);

    // Resolve list_runs: run-older must stay pinned and never be clobbered by run-newest.
    await act(async () => {
      pendingRuns.resolve({
        requestId: "req-runs-1",
        runs: [runNewest, runMid, runOlder],
        nextCursor: null,
      });
      await Promise.resolve();
    });
    await waitForText("Output older");

    // Rapidly switch run-mid -> run-newest, then deliver a stale delayed Expo Router echo for run-mid.
    const midRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-1", "run-mid")}"]`,
    );
    const newestRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-1", "run-newest")}"]`,
    );
    await act(async () => {
      midRow.click();
      newestRow.click();
    });
    expect(replaceSpy).toHaveBeenCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1", runId: "run-mid" },
    });
    expect(replaceSpy).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1", runId: "run-newest" },
    });

    // Delayed stale echo of run-mid must be ignored so run-newest remains selected.
    const staleRoute = scheduleRunRoute("run-mid");
    await renderHarness(<SchedulesScreen routeParams={staleRoute} />);
    await waitForText("Output newest");
    expect(container.textContent).not.toContain("Output mid");

    // Explicit archived session entry still opens archive view and syncs view=archive, then Back restores run route.
    const olderRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-1", "run-older")}"]`,
    );
    await act(async () => {
      olderRow.click();
    });
    await waitForText("Output older");
    const openArchive = await waitForSelector('[data-testid="schedule-open-archive"]');
    await act(async () => {
      openArchive.click();
    });
    await waitForSelector('[data-testid="schedule-archived-session-view"]');
    expect(replaceSpy).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1", runId: "run-older", view: "archive" },
    });
    const backFromArchive = await waitForSelector('[data-testid="schedule-archive-back"]');
    await act(async () => {
      backFromArchive.click();
    });
    expect(replaceSpy).toHaveBeenLastCalledWith({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1", runId: "run-older" },
    });
  });

  it("independently collapses adjacent plans and runs rails via header buttons, preserving scroll, selection, and a11y", async () => {
    await page.viewport(1440, 560);
    const manyRuns = Array.from({ length: 18 }, (_, index) =>
      makeRun({
        runId: `run-${index + 1}`,
        startedAt: `2026-12-04T${String(23 - index).padStart(2, "0")}:00:00.000Z`,
        summary: `Run summary ${index + 1}`,
      }),
    );
    const manyPlans = Array.from({ length: 18 }, (_, index) =>
      makePlan({
        id: `sched-${index + 1}`,
        name: `Plan Number ${index + 1}`,
        createdAt: `2026-12-${String(20 - index).padStart(2, "0")}T09:00:00.000Z`,
        runCount: manyRuns.length,
        succeededRunCount: manyRuns.length,
        recentRuns: manyRuns,
      }),
    );

    const client = createMockClient({
      plans: manyPlans,
      runsBySchedule: Object.fromEntries(manyPlans.map((plan) => [plan.id, manyRuns])),
    });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    await renderHarness(<SchedulesScreen />);
    await waitForSelector('[data-testid="schedule-workbench-wide"]');

    let plansToggle = await waitForSelector('[data-testid="schedule-action-toggle-plans"]');
    let runsToggle = await waitForSelector('[data-testid="schedule-action-toggle-runs"]');

    // Both toggles expose accessible expanded state and controls linkage.
    expect(plansToggle.getAttribute("aria-expanded")).toBe("true");
    expect(plansToggle.getAttribute("aria-controls")).toBe("schedule-plans-rail");
    expect(runsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(runsToggle.getAttribute("aria-controls")).toBe("schedule-runs-list");

    // Select a non-first plan and non-first run, then scroll both rails.
    const plan5Row = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-5")}"]`,
    );
    await act(async () => {
      plan5Row.click();
    });
    const run6Row = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-5", "run-6")}"]`,
    );
    await act(async () => {
      run6Row.click();
    });
    await waitForText("Output for run-6");
    plansToggle = await waitForSelector('[data-testid="schedule-action-toggle-plans"]');
    runsToggle = await waitForSelector('[data-testid="schedule-action-toggle-runs"]');

    const plansScroller = await waitForSelector('[data-testid="schedule-plan-list-scroll"]');
    const runsScroller = await waitForSelector('[data-testid="schedule-runs-list-scroll"]');
    expect(plansScroller.scrollHeight).toBeGreaterThan(plansScroller.clientHeight);
    expect(runsScroller.scrollHeight).toBeGreaterThan(runsScroller.clientHeight);
    plansScroller.scrollTop = 140;
    plansScroller.dispatchEvent(new Event("scroll"));
    runsScroller.scrollTop = 160;
    runsScroller.dispatchEvent(new Event("scroll"));

    // 1. Collapse plans rail via keyboard Enter: plans rail hides, runs rail stays open.
    expect(plansToggle.tabIndex).toBe(0);
    plansToggle.focus();
    expect(document.activeElement).toBe(plansToggle);
    await act(async () => {
      await userEvent.keyboard("{Enter}");
    });
    expect(plansToggle.getAttribute("aria-expanded")).toBe("false");
    expect(runsToggle.getAttribute("aria-expanded")).toBe("true");

    // 2. Collapse runs rail independently via keyboard Space: reader expands while plans rail remains collapsed.
    runsToggle = await waitForSelector('[data-testid="schedule-action-toggle-runs"]');
    expect(runsToggle.tabIndex).toBe(0);
    runsToggle.focus();
    expect(document.activeElement).toBe(runsToggle);
    await act(async () => {
      await userEvent.keyboard(" ");
    });
    expect(runsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(plansToggle.getAttribute("aria-expanded")).toBe("false");

    // 3. Re-expand plans rail: plans rail restores scroll & selection while runs rail stays collapsed.
    await act(async () => {
      plansToggle.click();
    });
    expect(plansToggle.getAttribute("aria-expanded")).toBe("true");
    expect(plansScroller?.scrollTop).toBeGreaterThan(100);
    const selectedPlanRow = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-5")}"][aria-pressed="true"]`,
    );
    expect(selectedPlanRow).toBeTruthy();
    expect(runsToggle.getAttribute("aria-expanded")).toBe("false");

    // 4. Re-expand runs rail: runs rail restores scroll & selected run.
    await act(async () => {
      runsToggle.click();
    });
    expect(runsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(runsScroller?.scrollTop).toBeGreaterThan(100);
    const selectedRunRow = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-5", "run-6")}"][aria-pressed="true"]`,
    );
    expect(selectedRunRow).toBeTruthy();
    expect(container.textContent).toContain("Output for run-6");
  });

  it("lets narrow mobile Back step from run output back to run records, then back to schedules list", async () => {
    mockCompactState.isCompact = true;
    await page.viewport(390, 760);
    const run1 = makeRun({ runId: "run-1" });
    const run2 = makeRun({ runId: "run-2", startedAt: "2026-12-04T09:00:00.000Z" });
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", name: "Mobile Plan", recentRuns: [run1, run2] })],
      runsBySchedule: { "sched-1": [run1, run2] },
    });
    installHosts([{ serverId: "host-a", label: "Host A", client }]);

    // Deep-link directly to run-2 on compact mobile: starts on output view.
    const compactRoute = scheduleRunRoute("run-2");
    await renderHarness(<SchedulesScreen routeParams={compactRoute} />);
    await waitForSelector('[data-testid="schedule-workbench-compact-detail"]');
    await waitForText("Output for run-2");

    // First Back returns to run records list (within detail).
    const firstBack = container.querySelector<HTMLElement>('[aria-label="Back"]');
    expect(firstBack).not.toBeNull();
    await act(async () => {
      firstBack?.click();
    });
    await waitForSelector('[data-testid="schedule-runs-list"]');

    // Second Back returns to schedules list.
    const secondBack = container.querySelector<HTMLElement>('[aria-label="Back"]');
    expect(secondBack).not.toBeNull();
    await act(async () => {
      secondBack?.click();
    });
    await waitForSelector('[data-testid="schedule-workbench-compact-list"]');
  });

  it("polls live reuse-session output and keeps offline run selections isolated", async () => {
    let timelineText = "Prompt: Check cluster\n\nStep 1: scanning nodes";
    const reuseRunRunning = (): ScheduleWorkbenchRun =>
      makeRun({
        runId: "run-reuse-1",
        startedAt: "2026-12-04T12:00:00.000Z",
        endedAt: null,
        status: "running",
        sessionGeneration: 1,
        workspace: { workspaceId: "ws-reuse", agentId: "agent-reuse", state: "active" },
      });
    const reuseRunOther = makeRun({
      runId: "run-reuse-2",
      startedAt: "2026-12-04T11:00:00.000Z",
      status: "succeeded",
      sessionGeneration: 1,
      workspace: { workspaceId: "ws-reuse", agentId: "agent-reuse", state: "active" },
    });
    const classicRun = makeRun({
      runId: "run-classic",
      startedAt: "2026-12-04T10:00:00.000Z",
      status: "succeeded",
      workspace: { workspaceId: "ws-classic", agentId: "agent-classic", state: "active" },
    });

    const buildPlan = () =>
      makePlan({
        id: "sched-reuse",
        name: "Long-lived Inspector",
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: "/repo/alpha",
            isolation: "local",
            executionMode: "reuse-session",
          },
        },
        recentRuns: [reuseRunRunning(), reuseRunOther, classicRun],
      });

    const client = createMockClient({
      plans: [buildPlan()],
      resultByRun: {
        "run-reuse-1": (_offset, view) => {
          if (view === "timeline") {
            return {
              state: "available",
              source: null,
              text: timelineText,
              totalBytes: timelineText.length,
              nextOffset: null,
            };
          }
          return {
            state: "available",
            source: "final_assistant",
            text: "Final concise report for run-reuse-1",
            totalBytes: 36,
            nextOffset: null,
          };
        },
        "run-reuse-2": (_offset, view) => ({
          state: "available",
          source: view === "timeline" ? null : "final_assistant",
          text: view === "timeline" ? "Process for run-reuse-2" : "Final report for run-reuse-2",
          totalBytes: 28,
          nextOffset: null,
        }),
        "run-classic": () => ({
          state: "available",
          source: "final_assistant",
          text: "Classic single output",
          totalBytes: 21,
          nextOffset: null,
        }),
      },
    });
    client.scheduleWorkbenchListPlans.mockImplementation(async () => ({
      requestId: "req-plans",
      plans: [buildPlan()],
    }));
    client.scheduleWorkbenchListRuns.mockImplementation(async () => ({
      requestId: "req-runs",
      runs: [reuseRunRunning(), reuseRunOther, classicRun],
      nextCursor: null,
    }));

    installHosts([{ serverId: "host-a", label: "Host A", client }]);
    await renderHarness(<SchedulesScreen />);

    // 1. Running reuse-session run fetches view="timeline" live (and does not fetch default view yet).
    await waitForSelector('[data-testid="schedule-run-process-section"]');
    await waitForText("Step 1: scanning nodes");
    expect(container.querySelector('[data-testid="schedule-run-final-section"]')).toBeNull();
    expect(client.scheduleWorkbenchGetRunResult).toHaveBeenCalledWith({
      scheduleId: "sched-reuse",
      runId: "run-reuse-1",
      offset: 0,
      view: "timeline",
    });

    // 2. Live polling updates process text without flashing loading state, and Stop run calls scheduleWorkbenchCancelRun.
    timelineText = "Prompt: Check cluster\n\nStep 1: scanning nodes\n\nStep 2: all healthy";
    await waitForText("Step 2: all healthy", 4500);
    const stopButton = await waitForSelector('[data-testid="schedule-action-stop-run"]');
    expect(stopButton.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => {
      stopButton.click();
    });
    expect(client.scheduleWorkbenchCancelRun).toHaveBeenCalledWith({
      scheduleId: "sched-reuse",
      runId: "run-reuse-1",
    });

    // 3. Switching host offline surfaces offline banner while keeping already-loaded process text
    // and disables Stop run; switching to another reuse run while offline hides Stop run and avoids leaking text.
    // Keep the workbench mounted during the transition with an online peer.
    const peerClient = createMockClient({ plans: [makePlan({ id: "sched-peer", name: "Peer" })] });
    await act(async () => {
      installHosts([
        { serverId: "host-a", label: "Host A", client, connectionStatus: "offline" },
        { serverId: "host-b", label: "Host B", client: peerClient, connectionStatus: "online" },
      ]);
    });
    await waitForSelector('[data-testid="schedule-result-offline"]');
    expect(container.textContent).toContain("Step 2: all healthy");
    const offlineStopButton = await waitForSelector('[data-testid="schedule-action-stop-run"]');
    expect(offlineStopButton.getAttribute("aria-disabled")).toBe("true");

    const reuse2Row = await waitForSelector(
      `[data-testid="schedule-run-row-${scheduleRunCompositeKey("host-a", "sched-reuse", "run-reuse-2")}"]`,
    );
    await act(async () => {
      reuse2Row.click();
    });
    await waitForSelector('[data-testid="schedule-timeline-error"]');
    expect(container.querySelector('[data-testid="schedule-action-stop-run"]')).toBeNull();
    expect(container.textContent).not.toContain("Step 2: all healthy");
  });

  it("marks a run read only after detail loads, handles fast switch and detail errors, and syncs older paginated runs", async () => {
    const run1 = makeRun({
      runId: "run-read-1",
      startedAt: "2026-12-04T11:00:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const run2 = makeRun({
      runId: "run-read-2",
      startedAt: "2026-12-04T10:00:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const runPage2 = makeRun({
      runId: "run-read-older",
      startedAt: "2026-12-04T09:00:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const plan = makePlan({
      id: "sched-read",
      name: "Read State Plan",
      runCount: 3,
      succeededRunCount: 3,
      recentRuns: [run1, run2],
    });

    interface ResultPayload {
      requestId: string;
      result: {
        state: "running" | "empty" | "available";
        source: "final_assistant" | "legacy_output" | null;
        text: string | null;
        totalBytes: number;
        nextOffset: number | null;
      };
    }
    const deferredByRun = new Map<
      string,
      { resolve: (value: ResultPayload) => void; reject: (error: Error) => void }
    >();
    let failNextRun1 = false;

    const client = createMockClient({ plans: [plan] });
    client.scheduleWorkbenchListRuns.mockImplementation(
      async ({ cursor }: { scheduleId: string; cursor?: { runId: string } }) => {
        if (!cursor) {
          return {
            requestId: "req-runs-p1",
            runs: [run1, run2],
            nextCursor: { startedAt: run2.startedAt, runId: run2.runId },
          };
        }
        return {
          requestId: "req-runs-p2",
          runs: [runPage2],
          nextCursor: null,
        };
      },
    );
    client.scheduleWorkbenchGetRunResult.mockImplementation(
      ({ runId }: { scheduleId: string; runId: string }) => {
        if (runId === "run-read-1" && failNextRun1) {
          failNextRun1 = false;
          return Promise.reject(new Error("Transient result read error"));
        }
        if (runId === "run-read-1" || runId === "run-read-2") {
          return new Promise<ResultPayload>((resolve, reject) => {
            deferredByRun.set(runId, { resolve, reject });
          });
        }
        return Promise.resolve({
          requestId: `req-${runId}`,
          result: {
            state: "available",
            source: "final_assistant",
            text: `Loaded output for ${runId}`,
            totalBytes: 30,
            nextOffset: null,
          },
        });
      },
    );
    client.markScheduleWorkbenchRunRead.mockImplementation(
      async ({ runId }: { scheduleId: string; runId: string }) => {
        for (const candidate of [run1, run2, runPage2]) {
          if (candidate.runId === runId) {
            candidate.unread = false;
          }
        }
        return { requestId: `req-read-${runId}` };
      },
    );

    installHosts([
      {
        serverId: "host-a",
        label: "Host A",
        client,
        supported: true,
        supportsRunReadState: true,
      },
    ]);

    await renderHarness(<SchedulesScreen routeParams={READ_STATE_ROUTE_PARAMS} />);

    const run1Key = scheduleRunCompositeKey("host-a", "sched-read", "run-read-1");
    const run2Key = scheduleRunCompositeKey("host-a", "sched-read", "run-read-2");
    const olderKey = scheduleRunCompositeKey("host-a", "sched-read", "run-read-older");

    // 1. While run-read-1 detail is still loading, it stays unread and markRead is NOT called.
    await waitForSelector(`[data-testid="schedule-run-unread-${run1Key}"]`);
    expect(client.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();

    // 2. Fast switch to run-read-2 before run-read-1 resolves.
    const run2Row = await waitForSelector(`[data-testid="schedule-run-row-${run2Key}"]`);
    await act(async () => {
      run2Row.click();
    });
    // Resolve stale run-read-1 response: must NOT mark run-read-1 read.
    await act(async () => {
      deferredByRun.get("run-read-1")?.resolve({
        requestId: "req-r1-stale",
        result: {
          state: "available",
          source: "final_assistant",
          text: "Stale output for run-read-1",
          totalBytes: 27,
          nextOffset: null,
        },
      });
      await Promise.resolve();
    });
    expect(client.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();
    expect(container.querySelector(`[data-testid="schedule-run-unread-${run1Key}"]`)).toBeTruthy();

    // Resolve run-read-2: marks ONLY run-read-2 read and clears its dot while run-read-1 stays unread.
    await act(async () => {
      deferredByRun.get("run-read-2")?.resolve({
        requestId: "req-r2",
        result: {
          state: "available",
          source: "final_assistant",
          text: "Loaded output for run-read-2",
          totalBytes: 28,
          nextOffset: null,
        },
      });
      await Promise.resolve();
    });
    await waitForText("Loaded output for run-read-2");
    await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 1);
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenCalledWith({
      scheduleId: "sched-read",
      runId: "run-read-2",
    });
    await waitForCondition(
      () => container.querySelector(`[data-testid="schedule-run-unread-${run2Key}"]`) === null,
    );
    expect(container.querySelector(`[data-testid="schedule-run-unread-${run1Key}"]`)).toBeTruthy();

    // 3. Switching back to run-read-1 when detail load fails does NOT mark it read; retry success does.
    failNextRun1 = true;
    const run1Row = await waitForSelector(`[data-testid="schedule-run-row-${run1Key}"]`);
    await act(async () => {
      run1Row.click();
    });
    await waitForSelector('[data-testid="schedule-result-error"]');
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenCalledTimes(1);
    expect(container.querySelector(`[data-testid="schedule-run-unread-${run1Key}"]`)).toBeTruthy();

    const retryButton = container.querySelector(
      '[data-testid="schedule-result-error"] [role="button"]',
    ) as HTMLElement;
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton.click();
    });
    await waitForCondition(() => deferredByRun.has("run-read-1"));
    await act(async () => {
      deferredByRun.get("run-read-1")?.resolve({
        requestId: "req-r1-retry",
        result: {
          state: "available",
          source: "final_assistant",
          text: "Recovered output for run-read-1",
          totalBytes: 31,
          nextOffset: null,
        },
      });
      await Promise.resolve();
    });
    await waitForText("Recovered output for run-read-1");
    await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 2);
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenLastCalledWith({
      scheduleId: "sched-read",
      runId: "run-read-1",
    });
    await waitForCondition(
      () => container.querySelector(`[data-testid="schedule-run-unread-${run1Key}"]`) === null,
    );

    // 4. Older paginated run clears unread dot after its detail loads.
    const loadMoreBtn = await waitForSelector('[data-testid="schedule-runs-load-more"]');
    await act(async () => {
      loadMoreBtn.click();
    });
    await waitForSelector(`[data-testid="schedule-run-unread-${olderKey}"]`);
    const olderRow = await waitForSelector(`[data-testid="schedule-run-row-${olderKey}"]`);
    await act(async () => {
      olderRow.click();
    });
    await waitForText("Loaded output for run-read-older");
    await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 3);
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenLastCalledWith({
      scheduleId: "sched-read",
      runId: "run-read-older",
    });
    await waitForCondition(
      () => container.querySelector(`[data-testid="schedule-run-unread-${olderKey}"]`) === null,
    );
  });

  it("does not mark prefetched default selection read on compact runs tab until output is opened", async () => {
    const runUnread = makeRun({
      runId: "run-compact-1",
      startedAt: "2026-12-04T11:00:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const plan = makePlan({
      id: "sched-compact",
      name: "Compact Read Plan",
      runCount: 1,
      succeededRunCount: 1,
      recentRuns: [runUnread],
    });
    const client = createMockClient({ plans: [plan] });
    installHosts([
      {
        serverId: "host-a",
        label: "Host A",
        client,
        supported: true,
        supportsRunReadState: true,
      },
    ]);

    // Compact layout: opening a plan lands on the Runs tab; prefetched detail must NOT mark read.
    mockCompactState.isCompact = true;
    await renderHarness(<SchedulesScreen />);
    const planRow = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-compact")}"]`,
    );
    await act(async () => {
      planRow.click();
    });
    const compactRunKey = scheduleRunCompositeKey("host-a", "sched-compact", "run-compact-1");
    await waitForSelector(`[data-testid="schedule-run-unread-${compactRunKey}"]`);
    await waitForCondition(() => client.scheduleWorkbenchGetRunResult.mock.calls.length > 0);
    expect(client.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();

    // Tapping the run opens the Output tab and marks it read.
    const compactRunRow = await waitForSelector(
      `[data-testid="schedule-run-row-${compactRunKey}"]`,
    );
    await act(async () => {
      compactRunRow.click();
    });
    await waitForText("Output for run-compact-1");
    await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 1);
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenCalledWith({
      scheduleId: "sched-compact",
      runId: "run-compact-1",
    });
  });

  it("preserves reading output without unread dots or markRead RPC on legacy hosts without read-state capability", async () => {
    mockCompactState.isCompact = false;
    const legacyRun = makeRun({
      runId: "run-legacy-1",
      status: "succeeded",
      unread: true,
    });
    const legacyPlan = makePlan({
      id: "sched-legacy-cap",
      name: "Legacy Capability Plan",
      runCount: 1,
      succeededRunCount: 1,
      recentRuns: [legacyRun],
    });
    const legacyClient = createMockClient({ plans: [legacyPlan] });
    installHosts([
      {
        serverId: "host-a",
        label: "Host A",
        client: legacyClient,
        supported: true,
        supportsRunReadState: false,
      },
    ]);
    await renderHarness(<SchedulesScreen routeParams={LEGACY_CAP_ROUTE_PARAMS} />);
    await waitForText("Output for run-legacy-1");
    expect(
      container.querySelector(
        `[data-testid="schedule-run-unread-${scheduleRunCompositeKey("host-a", "sched-legacy-cap", "run-legacy-1")}"]`,
      ),
    ).toBeNull();
    expect(legacyClient.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();
  });

  it("does not stealth-read auto-selected latest run on wide schedules home or unfocused background reader until explicitly clicked", async () => {
    const unreadRun = makeRun({
      runId: "run-auto-1",
      startedAt: "2026-12-04T11:00:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const plan = makePlan({
      id: "sched-auto",
      name: "Auto Select Plan",
      createdAt: "2026-12-04T10:00:00.000Z",
      runCount: 1,
      succeededRunCount: 1,
      recentRuns: [unreadRun],
    });
    const plan2Run = makeRun({
      runId: "run-auto-2",
      startedAt: "2026-12-04T11:15:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const plan2 = makePlan({
      id: "sched-auto-2",
      name: "Auto Select Plan 2",
      createdAt: "2026-12-04T09:00:00.000Z",
      runCount: 1,
      succeededRunCount: 1,
      recentRuns: [plan2Run],
    });
    const client = createMockClient({ plans: [plan, plan2] });
    installHosts([
      {
        serverId: "host-a",
        label: "Host A",
        client,
        supported: true,
        supportsRunReadState: true,
      },
    ]);

    // 1. Wide layout home without runId auto-selects and renders the latest run, but must NOT mark it read.
    mockCompactState.isCompact = false;
    await renderHarness(<SchedulesScreen />);
    await waitForText("Output for run-auto-1");
    const autoRunKey = scheduleRunCompositeKey("host-a", "sched-auto", "run-auto-1");
    expect(
      container.querySelector(`[data-testid="schedule-run-unread-${autoRunKey}"]`),
    ).toBeTruthy();
    expect(client.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();

    // 2. Clicking the same already-auto-selected run from the left sidebar (identical route signature)
    // still records explicit open intent and marks it read immediately.
    await act(async () => {
      emitWorkbenchRunExplicitOpen({
        serverId: "host-a",
        scheduleId: "sched-auto",
        runId: "run-auto-1",
      });
    });
    await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 1);
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenCalledWith({
      scheduleId: "sched-auto",
      runId: "run-auto-1",
    });
    await waitForCondition(
      () => container.querySelector(`[data-testid="schedule-run-unread-${autoRunKey}"]`) === null,
    );

    // 3. Switching to a second unread plan on wide layout also auto-selects without stealth-reading,
    // and clicking the run row directly marks it read.
    const plan2Row = await waitForSelector(
      `[data-testid="schedule-workbench-plan-${scheduleCompositeKey("host-a", "sched-auto-2")}"]`,
    );
    await act(async () => {
      plan2Row.click();
    });
    await waitForText("Output for run-auto-2");
    const autoRun2Key = scheduleRunCompositeKey("host-a", "sched-auto-2", "run-auto-2");
    expect(
      container.querySelector(`[data-testid="schedule-run-unread-${autoRun2Key}"]`),
    ).toBeTruthy();
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenCalledTimes(1);

    const autoRun2Row = await waitForSelector(`[data-testid="schedule-run-row-${autoRun2Key}"]`);
    await act(async () => {
      autoRun2Row.click();
    });
    await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 2);
    expect(client.markScheduleWorkbenchRunRead).toHaveBeenLastCalledWith({
      scheduleId: "sched-auto-2",
      runId: "run-auto-2",
    });
    await waitForCondition(
      () => container.querySelector(`[data-testid="schedule-run-unread-${autoRun2Key}"]`) === null,
    );

    // 4. A background/unfocused reader (isVisible=false) must NOT mark read even with isExplicitlyOpened=true.
    const bgRun = makeRun({
      runId: "run-bg-1",
      startedAt: "2026-12-04T11:30:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const bgPlan = makePlan({
      id: "sched-bg",
      name: "Background Plan",
      runCount: 1,
      succeededRunCount: 1,
      recentRuns: [bgRun],
    });
    const bgClient = createMockClient({ plans: [bgPlan] });
    installHosts([
      {
        serverId: "host-a",
        label: "Host A",
        client: bgClient,
        supported: true,
        supportsRunReadState: true,
      },
    ]);
    await renderHarness(
      <ScheduleRunReader
        entry={makePlanEntry("host-a", "Host A", bgPlan)}
        hostCapability="supported"
        targetLabel="/repo/alpha"
        runs={[bgRun]}
        runsLoading={false}
        runsErrorMessage={null}
        hasMoreRuns={false}
        isLoadingMoreRuns={false}
        onLoadMoreRuns={NOOP_TEST_HANDLER}
        onRetryRuns={NOOP_TEST_HANDLER}
        selectedRunId={bgRun.runId}
        onSelectRun={NOOP_TEST_HANDLER}
        onOpenArchive={NOOP_TEST_HANDLER}
        isVisible={false}
        isExplicitlyOpened={true}
      />,
    );
    await waitForText("Output for run-bg-1");
    expect(bgClient.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();
  });

  it("defers marking read when app goes to background before detail resolves, and marks read after returning to foreground", async () => {
    const unreadRun = makeRun({
      runId: "run-app-bg-1",
      startedAt: "2026-12-04T12:00:00.000Z",
      status: "succeeded",
      unread: true,
    });
    const plan = makePlan({
      id: "sched-app-bg",
      name: "App Background Plan",
      runCount: 1,
      succeededRunCount: 1,
      recentRuns: [unreadRun],
    });
    interface DeferredResultPayload {
      requestId: string;
      result: {
        state: "available";
        source: "final_assistant";
        text: string;
        totalBytes: number;
        nextOffset: null;
      };
    }
    let resolveDetail: ((payload: DeferredResultPayload) => void) | null = null;

    const client = createMockClient({ plans: [plan] });
    client.scheduleWorkbenchGetRunResult.mockImplementation(
      () =>
        new Promise<DeferredResultPayload>((resolve) => {
          resolveDetail = resolve;
        }),
    );

    installHosts([
      {
        serverId: "host-a",
        label: "Host A",
        client,
        supported: true,
        supportsRunReadState: true,
      },
    ]);

    const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    const setDocumentVisibility = (state: "visible" | "hidden") => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    };

    try {
      await renderHarness(<SchedulesScreen routeParams={APP_BG_ROUTE_PARAMS} />);
      const runKey = scheduleRunCompositeKey("host-a", "sched-app-bg", "run-app-bg-1");
      await waitForSelector(`[data-testid="schedule-run-unread-${runKey}"]`);
      await waitForCondition(() => resolveDetail !== null);

      // App transitions to background before the explicitly opened run's detail resolves.
      await act(async () => {
        setDocumentVisibility("hidden");
      });
      await act(async () => {
        resolveDetail?.({
          requestId: "req-bg-detail",
          result: {
            state: "available",
            source: "final_assistant",
            text: "Delayed detail loaded in background",
            totalBytes: 35,
            nextOffset: null,
          },
        });
        await Promise.resolve();
      });
      await waitForText("Delayed detail loaded in background");
      expect(client.markScheduleWorkbenchRunRead).not.toHaveBeenCalled();
      expect(container.querySelector(`[data-testid="schedule-run-unread-${runKey}"]`)).toBeTruthy();

      // Returning to foreground while the detail is visible marks the run read immediately.
      await act(async () => {
        setDocumentVisibility("visible");
      });
      await waitForCondition(() => client.markScheduleWorkbenchRunRead.mock.calls.length === 1);
      expect(client.markScheduleWorkbenchRunRead).toHaveBeenCalledWith({
        scheduleId: "sched-app-bg",
        runId: "run-app-bg-1",
      });
      await waitForCondition(
        () => container.querySelector(`[data-testid="schedule-run-unread-${runKey}"]`) === null,
      );
    } finally {
      if (originalVisibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
      } else {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
      }
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
});

import type {
  ScheduleSummary,
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NavigationContext } from "expo-router/react-navigation";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { useScheduleWorkbenchPlans } from "@/hooks/use-schedule-workbench";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import {
  scheduleCompositeKey,
  scheduleRunCompositeKey,
} from "@/schedules/schedule-workbench-queries";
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
        name: "Repo Alpha",
        hosts: [
          {
            serverId: "host-a",
            projectId: "proj-a",
            projectKey: "proj-a",
            projectName: "Repo Alpha",
            repoRoot: "/repo/alpha",
            isGit: true,
          },
        ],
      },
      {
        viewKey: "proj-b",
        name: "Repo Beta",
        hosts: [
          {
            serverId: "host-b",
            projectId: "proj-b",
            projectKey: "proj-b",
            projectName: "Repo Beta",
            repoRoot: "/repo/beta",
            isGit: true,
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
        status: "ready",
        models: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            thinkingOptions: [{ id: "high", label: "High" }],
            defaultThinkingOptionId: "high",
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

interface MockHostClient {
  supportsScheduleWorkbench: ReturnType<typeof vi.fn>;
  scheduleWorkbenchListPlans: ReturnType<typeof vi.fn>;
  scheduleWorkbenchListRuns: ReturnType<typeof vi.fn>;
  scheduleWorkbenchGetRunResult: ReturnType<typeof vi.fn>;
  scheduleWorkbenchStartRun: ReturnType<typeof vi.fn>;
  scheduleWorkbenchUpdatePlan: ReturnType<typeof vi.fn>;
  scheduleList: ReturnType<typeof vi.fn>;
  scheduleCreate: ReturnType<typeof vi.fn>;
  schedulePause: ReturnType<typeof vi.fn>;
  scheduleResume: ReturnType<typeof vi.fn>;
  scheduleDelete: ReturnType<typeof vi.fn>;
  fetchAgentTimeline: ReturnType<typeof vi.fn>;
  inspectWorkspaceRecovery: ReturnType<typeof vi.fn>;
  restoreWorkspace: ReturnType<typeof vi.fn>;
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
    (offset: number) => {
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
      async ({ runId, offset = 0 }: { scheduleId: string; runId: string; offset?: number }) => ({
        requestId: "req-result",
        result: resultByRun[runId]
          ? resultByRun[runId](offset)
          : {
              state: "available" as const,
              source: "final_assistant" as const,
              text: `Output for ${runId}`,
              totalBytes: 20,
              nextOffset: null,
            },
      }),
    ),
    scheduleWorkbenchStartRun: vi.fn(async () => ({ requestId: "req-start", runId: "run-new" })),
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
    const el = container.querySelector<HTMLElement>(selector);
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
    const client = createMockClient({
      plans: [makePlan({ id: "sched-1", name: "Mobile Plan", recentRuns: [run1] })],
      runsBySchedule: { "sched-1": [run1] },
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
});

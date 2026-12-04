import type {
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  ALL_WORKBENCH_HOSTS_FAILED_MESSAGE,
  deduplicateWorkbenchRuns,
  extractScheduleRpcErrorMessage,
  fetchAggregatedScheduleWorkbenchPlans,
  scheduleCompositeKey,
  scheduleRunCompositeKey,
  type ScheduleWorkbenchRuntime,
} from "@/schedules/schedule-workbench-queries";
import {
  findPlanInHostScope,
  formatByteCount,
  formatRunDuration,
  parseScheduleWorkbenchRouteParams,
  reconcileSelectedRunId,
} from "@/schedules/schedule-workbench-route";

function makeRun(overrides: Partial<ScheduleWorkbenchRun> = {}): ScheduleWorkbenchRun {
  return {
    runId: "run-1",
    scheduledFor: "2026-12-04T10:00:00.000Z",
    startedAt: "2026-12-04T10:00:01.000Z",
    endedAt: "2026-12-04T10:00:15.000Z",
    status: "succeeded",
    durationMs: 14_000,
    summary: "All checks passed",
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
    name: "Prod check",
    prompt: "Check production health",
    cadence: { type: "cron", expression: "*/30 * * * *", timezone: "UTC" },
    target: {
      type: "new-agent",
      config: {
        provider: "codex",
        cwd: "/repo/app",
        archiveOnFinish: false,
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
    runCount: 1,
    succeededRunCount: 1,
    recentRuns: [makeRun()],
    ...overrides,
  };
}

describe("schedule-workbench-queries", () => {
  it("isolates plans with identical scheduleId across distinct hosts", async () => {
    const planA = makePlan({ id: "same-id", name: "Host A plan" });
    const planB = makePlan({ id: "same-id", name: "Host B plan" });

    const runtime: ScheduleWorkbenchRuntime = {
      getSnapshot: () => ({ connectionStatus: "online" }),
      getClient: (serverId) => ({
        supportsScheduleWorkbench: () => true,
        scheduleWorkbenchListPlans: async () => ({
          requestId: `req-${serverId}`,
          plans: serverId === "host-a" ? [planA] : [planB],
        }),
      }),
    };

    const result = await fetchAggregatedScheduleWorkbenchPlans({
      hosts: [
        { serverId: "host-a", serverName: "Host A" },
        { serverId: "host-b", serverName: "Host B" },
      ],
      runtime,
    });

    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;

    expect(result.plans).toHaveLength(2);
    expect(scheduleCompositeKey("host-a", "same-id")).not.toBe(
      scheduleCompositeKey("host-b", "same-id"),
    );
    expect(scheduleRunCompositeKey("host-a", "same-id", "run-1")).not.toBe(
      scheduleRunCompositeKey("host-b", "same-id", "run-1"),
    );

    expect(
      findPlanInHostScope(result.plans, { serverId: "host-a", scheduleId: "same-id" })?.plan.name,
    ).toBe("Host A plan");
    expect(
      findPlanInHostScope(result.plans, { serverId: "host-b", scheduleId: "same-id" })?.plan.name,
    ).toBe("Host B plan");
    expect(
      findPlanInHostScope(result.plans, { serverId: "host-c", scheduleId: "same-id" }),
    ).toBeNull();
  });

  it("gates capability once via supportsScheduleWorkbench and never calls RPC on unsupported hosts", async () => {
    const legacyListPlans = vi.fn();
    const modernPlan = makePlan({ id: "modern-1", name: "Modern plan" });

    const runtime: ScheduleWorkbenchRuntime = {
      getSnapshot: () => ({ connectionStatus: "online" }),
      getClient: (serverId) => {
        if (serverId === "legacy") {
          return {
            supportsScheduleWorkbench: () => false,
            scheduleWorkbenchListPlans: legacyListPlans,
          };
        }
        return {
          supportsScheduleWorkbench: () => true,
          scheduleWorkbenchListPlans: async () => ({
            requestId: "req-modern",
            plans: [modernPlan],
          }),
        };
      },
    };

    const result = await fetchAggregatedScheduleWorkbenchPlans({
      hosts: [
        { serverId: "legacy", serverName: "Legacy Host" },
        { serverId: "modern", serverName: "Modern Host" },
      ],
      runtime,
    });

    expect(legacyListPlans).not.toHaveBeenCalled();
    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;
    expect(result.supportedServerIds).toEqual(["modern"]);
    expect(result.unsupportedHosts).toEqual([{ serverId: "legacy", serverName: "Legacy Host" }]);
    expect(result.plans).toHaveLength(1);
  });

  it("throws when all supported hosts fail and no unsupported hosts exist", async () => {
    const rpcErr = Object.assign(new Error("RPC failed code=internal"), {
      name: "DaemonRpcError",
      code: "internal",
      userMessage: "Schedule store unavailable",
    });
    expect(extractScheduleRpcErrorMessage(rpcErr)).toBe("Schedule store unavailable");

    const runtime: ScheduleWorkbenchRuntime = {
      getSnapshot: () => ({ connectionStatus: "online" }),
      getClient: () => ({
        supportsScheduleWorkbench: () => true,
        scheduleWorkbenchListPlans: async () => {
          throw rpcErr;
        },
      }),
    };

    await expect(
      fetchAggregatedScheduleWorkbenchPlans({
        hosts: [{ serverId: "host-a", serverName: "Host A" }],
        runtime,
      }),
    ).rejects.toThrow(ALL_WORKBENCH_HOSTS_FAILED_MESSAGE);
  });

  it("deduplicates overlapping runs across cursor pages", () => {
    const r1 = makeRun({ runId: "r1" });
    const r2 = makeRun({ runId: "r2" });
    const r3 = makeRun({ runId: "r3" });
    expect(
      deduplicateWorkbenchRuns([
        [r1, r2],
        [r2, r3],
      ]).map((r) => r.runId),
    ).toEqual(["r1", "r2", "r3"]);
  });
});

describe("schedule-workbench-route & focus reconciliation", () => {
  it("parses local route params and requires runId for view=archive", () => {
    expect(parseScheduleWorkbenchRouteParams({})).toEqual({
      serverId: null,
      scheduleId: null,
      runId: null,
      view: null,
    });

    expect(
      parseScheduleWorkbenchRouteParams({
        serverId: "host-a",
        scheduleId: "sched-1",
        view: "archive",
      }),
    ).toEqual({
      serverId: "host-a",
      scheduleId: "sched-1",
      runId: null,
      view: null,
    });

    expect(
      parseScheduleWorkbenchRouteParams({
        serverId: "host-a",
        scheduleId: "sched-1",
        runId: "run-9",
        view: "archive",
      }),
    ).toEqual({
      serverId: "host-a",
      scheduleId: "sched-1",
      runId: "run-9",
      view: "archive",
    });
  });

  it("pins current reading run across refreshes when newer runs arrive", () => {
    const runs = [
      makeRun({ runId: "run-3" }),
      makeRun({ runId: "run-2" }),
      makeRun({ runId: "run-1" }),
    ];
    expect(reconcileSelectedRunId({ currentRunId: "run-1", runs })).toBe("run-1");
    expect(reconcileSelectedRunId({ currentRunId: "missing", runs })).toBe("run-3");
    expect(reconcileSelectedRunId({ currentRunId: null, runs })).toBe("run-3");
    expect(reconcileSelectedRunId({ currentRunId: "run-1", runs: [] })).toBeNull();
  });

  it("formats durations and byte counts", () => {
    expect(formatRunDuration(12_400)).toBe("12s");
    expect(formatRunDuration(125_000)).toBe("2m 5s");
    expect(formatByteCount(512)).toBe("512 B");
    expect(formatByteCount(2048)).toBe("2.0 KB");
  });

  it("registers all required sidebar i18n keys in en and zh-CN", async () => {
    await i18n.changeLanguage("en");
    expect(i18n.t("scheduleWorkbench.sidebar.expandSection")).toBe("Expand schedules");
    expect(i18n.t("scheduleWorkbench.sidebar.collapseSection")).toBe("Collapse schedules");
    expect(i18n.t("scheduleWorkbench.sidebar.expandPlan", { name: "Nightly" })).toBe(
      "Expand Nightly",
    );
    expect(i18n.t("scheduleWorkbench.sidebar.collapsePlan", { name: "Nightly" })).toBe(
      "Collapse Nightly",
    );
    expect(i18n.t("scheduleWorkbench.sidebar.allRuns")).toBe("All runs");
    expect(i18n.t("scheduleWorkbench.sidebar.running")).toBe("Running");
    expect(i18n.t("scheduleWorkbench.sidebar.archived")).toBe("Archived");

    await i18n.changeLanguage("zh-CN");
    expect(i18n.t("scheduleWorkbench.sidebar.expandPlan", { name: "每日巡检" })).toBe(
      "展开 每日巡检",
    );
    expect(i18n.t("scheduleWorkbench.sidebar.allRuns")).toBe("全部运行");
    await i18n.changeLanguage("en");
  });
});

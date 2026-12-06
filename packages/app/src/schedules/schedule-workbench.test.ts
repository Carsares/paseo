import type {
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
} from "@getpaseo/protocol/schedule/types";
import { describe, expect, it, vi } from "vitest";
import {
  applyRunResultError,
  applyRunResultInitialSuccess,
  applyRunResultPageSuccess,
  applyRunResultPollSuccess,
  beginRunResultInitialLoad,
  resolveAuthoritativeWorkbenchPlans,
  selectBoundRunResult,
} from "@/hooks/use-schedule-workbench";
import { i18n } from "@/i18n/i18next";
import {
  ALL_WORKBENCH_HOSTS_FAILED_MESSAGE,
  deduplicateWorkbenchRuns,
  extractScheduleRpcErrorMessage,
  fetchAggregatedScheduleWorkbenchPlans,
  materializeScheduleWorkbenchHostCapabilities,
  resolveScheduleWorkbenchHostCapabilities,
  resolveScheduleWorkbenchHostCapability,
  scheduleCompositeKey,
  scheduleRunCompositeKey,
  scheduleRunResultCompositeKey,
  type ScheduleWorkbenchRuntime,
} from "@/schedules/schedule-workbench-queries";
import {
  buildScheduleWorkbenchRouteHref,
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

  it("classifies every host into a single mutually exclusive capability state during reconnects", () => {
    expect(resolveScheduleWorkbenchHostCapability({ snapshot: undefined, client: null })).toBe(
      "connecting",
    );
    expect(
      resolveScheduleWorkbenchHostCapability({
        snapshot: { connectionStatus: "connecting" },
        client: { supportsScheduleWorkbench: () => true },
      }),
    ).toBe("connecting");
    expect(
      resolveScheduleWorkbenchHostCapability({
        snapshot: { connectionStatus: "offline" },
        client: { supportsScheduleWorkbench: () => true },
      }),
    ).toBe("offline");
    expect(
      resolveScheduleWorkbenchHostCapability({
        snapshot: { connectionStatus: "online" },
        client: { supportsScheduleWorkbench: () => true },
      }),
    ).toBe("supported");
    expect(
      resolveScheduleWorkbenchHostCapability({
        snapshot: { connectionStatus: "online" },
        client: { supportsScheduleWorkbench: () => false },
      }),
    ).toBe("unsupported");

    const capabilities = resolveScheduleWorkbenchHostCapabilities({
      hosts: [
        { serverId: "host-modern", serverName: "Modern" },
        { serverId: "host-reconnecting", serverName: "Reconnecting" },
        { serverId: "host-offline", serverName: "Offline" },
        { serverId: "host-legacy", serverName: "Legacy" },
      ],
      runtime: {
        getSnapshot: (serverId) => {
          if (serverId === "host-reconnecting") return { connectionStatus: "connecting" };
          if (serverId === "host-offline") return { connectionStatus: "offline" };
          return { connectionStatus: "online" };
        },
        getClient: (serverId) => {
          if (serverId === "host-offline") return null;
          return { supportsScheduleWorkbench: () => serverId === "host-modern" };
        },
      },
    });

    expect(capabilities.supportedServerIds).toEqual(["host-modern"]);
    expect(capabilities.unsupportedHosts).toEqual([
      { serverId: "host-legacy", serverName: "Legacy" },
    ]);
    expect(capabilities.byServerId.get("host-reconnecting")).toBe("connecting");
    expect(capabilities.byServerId.get("host-offline")).toBe("offline");
    expect(capabilities.hasSettlingHost).toBe(true);
    // Mutual exclusion invariant: no host appears in both sets.
    const unsupportedSet = new Set(capabilities.unsupportedHosts.map((h) => h.serverId));
    for (const id of capabilities.supportedServerIds) {
      expect(unsupportedSet.has(id)).toBe(false);
    }
  });

  it("never downgrades a modern host to unsupportedHosts on local or unsupported_feature errors", async () => {
    const legacyListPlans = vi.fn();
    const localUnsupportedErr = Object.assign(new Error("Local feature error"), {
      code: "unsupported_feature",
    });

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
          scheduleWorkbenchListPlans: async () => {
            throw localUnsupportedErr;
          },
        };
      },
    };

    const result = await fetchAggregatedScheduleWorkbenchPlans({
      hosts: [
        { serverId: "modern", serverName: "Modern Host" },
        { serverId: "legacy", serverName: "Legacy Host" },
      ],
      runtime,
    });

    expect(legacyListPlans).not.toHaveBeenCalled();
    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;
    expect(result.supportedServerIds).toEqual(["modern"]);
    expect(result.unsupportedHosts).toEqual([{ serverId: "legacy", serverName: "Legacy Host" }]);
    expect(result.hostErrors).toEqual([
      { serverId: "modern", serverName: "Modern Host", message: "Local feature error" },
    ]);
  });

  it("stays connecting when a modern host is settling alongside an online legacy host", async () => {
    const legacyListPlans = vi.fn();
    const settlingListPlans = vi.fn();
    const result = await fetchAggregatedScheduleWorkbenchPlans({
      hosts: [
        { serverId: "modern", serverName: "Modern Host" },
        { serverId: "legacy", serverName: "Legacy Host" },
      ],
      runtime: {
        getSnapshot: (serverId) => ({
          connectionStatus: serverId === "modern" ? "connecting" : "online",
        }),
        getClient: (serverId) =>
          serverId === "modern"
            ? {
                supportsScheduleWorkbench: () => true,
                scheduleWorkbenchListPlans: settlingListPlans,
              }
            : {
                supportsScheduleWorkbench: () => false,
                scheduleWorkbenchListPlans: legacyListPlans,
              },
      },
    });

    expect(result.status).toBe("connecting");
    expect(legacyListPlans).not.toHaveBeenCalled();
    expect(settlingListPlans).not.toHaveBeenCalled();
    expect(result.supportedServerIds).toEqual([]);
    expect(result.unsupportedHosts).toEqual([{ serverId: "legacy", serverName: "Legacy Host" }]);
  });

  it("materializes per-host capabilities purely from stateKey across connecting -> supported transitions", () => {
    const hosts = [
      { serverId: "host:modern|1", serverName: "Modern" },
      { serverId: "host-legacy", serverName: "Legacy" },
    ];
    let modernStatus: "connecting" | "online" = "connecting";
    const runtime = {
      getSnapshot: (serverId: string) => ({
        connectionStatus: serverId === "host:modern|1" ? modernStatus : "online",
      }),
      getClient: (serverId: string) => ({
        supportsScheduleWorkbench: () => serverId === "host:modern|1",
      }),
    };

    const initialKey = resolveScheduleWorkbenchHostCapabilities({ hosts, runtime }).stateKey;
    const initial = materializeScheduleWorkbenchHostCapabilities(hosts, initialKey);
    expect(initial.byServerId.get("host:modern|1")).toBe("connecting");
    expect(initial.byServerId.get("host-legacy")).toBe("unsupported");
    expect(initial.supportedServerIds).toEqual([]);
    expect(initial.hasSettlingHost).toBe(true);

    modernStatus = "online";
    const onlineKey = resolveScheduleWorkbenchHostCapabilities({ hosts, runtime }).stateKey;
    expect(onlineKey).not.toBe(initialKey);

    const online = materializeScheduleWorkbenchHostCapabilities(hosts, onlineKey);
    expect(online.byServerId.get("host:modern|1")).toBe("supported");
    expect(online.byServerId.get("host-legacy")).toBe("unsupported");
    expect(online.supportedServerIds).toEqual(["host:modern|1"]);
    expect(online.unsupportedHosts).toEqual([{ serverId: "host-legacy", serverName: "Legacy" }]);
    expect(online.hasSettlingHost).toBe(false);
  });

  it("reuses pre-resolved capabilities in fetchAggregatedScheduleWorkbenchPlans without re-reading runtime capability state", async () => {
    const hosts = [
      { serverId: "modern", serverName: "Modern Host" },
      { serverId: "legacy", serverName: "Legacy Host" },
    ];
    const modernPlan = makePlan({ id: "modern-single-gate", name: "Single Gate Plan" });
    const modernSupports = vi.fn(() => true);
    const legacySupports = vi.fn(() => false);
    const modernListPlans = vi.fn(async () => ({
      requestId: "req-modern",
      plans: [modernPlan],
    }));
    const legacyListPlans = vi.fn();
    const getSnapshot = vi.fn(() => ({ connectionStatus: "online" as const }));

    const runtime: ScheduleWorkbenchRuntime = {
      getSnapshot,
      getClient: (serverId) =>
        serverId === "modern"
          ? {
              supportsScheduleWorkbench: modernSupports,
              scheduleWorkbenchListPlans: modernListPlans,
            }
          : {
              supportsScheduleWorkbench: legacySupports,
              scheduleWorkbenchListPlans: legacyListPlans,
            },
    };

    const capabilities = resolveScheduleWorkbenchHostCapabilities({ hosts, runtime });
    getSnapshot.mockClear();
    modernSupports.mockClear();
    legacySupports.mockClear();

    const result = await fetchAggregatedScheduleWorkbenchPlans({
      hosts,
      runtime,
      capabilities,
    });

    expect(getSnapshot).not.toHaveBeenCalled();
    expect(modernSupports).not.toHaveBeenCalled();
    expect(legacySupports).not.toHaveBeenCalled();
    expect(legacyListPlans).not.toHaveBeenCalled();
    expect(modernListPlans).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;
    expect(result.supportedServerIds).toEqual(["modern"]);
    expect(result.unsupportedHosts).toEqual([{ serverId: "legacy", serverName: "Legacy Host" }]);
    expect(result.plans).toHaveLength(1);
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

  it("builds canonical /schedules route hrefs and preserves settling run selections", () => {
    expect(buildScheduleWorkbenchRouteHref({ serverId: "host-a", scheduleId: "sched-1" })).toEqual({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1" },
    });
    expect(
      buildScheduleWorkbenchRouteHref({
        serverId: "host-a",
        scheduleId: "sched-1",
        runId: "run-9",
      }),
    ).toEqual({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1", runId: "run-9" },
    });
    expect(
      buildScheduleWorkbenchRouteHref({
        serverId: "host-a",
        scheduleId: "sched-1",
        runId: "run-9",
        view: "archive",
      }),
    ).toEqual({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1", runId: "run-9", view: "archive" },
    });
    expect(
      buildScheduleWorkbenchRouteHref({
        serverId: "host-a",
        scheduleId: "sched-1",
        runId: null,
        view: "archive",
      }),
    ).toEqual({
      pathname: "/schedules",
      params: { serverId: "host-a", scheduleId: "sched-1" },
    });

    const runs = [makeRun({ runId: "run-3" }), makeRun({ runId: "run-2" })];
    expect(
      reconcileSelectedRunId({
        currentRunId: "run-older",
        runs,
        preserveMissingSelection: true,
      }),
    ).toBe("run-older");
    expect(
      reconcileSelectedRunId({
        currentRunId: "run-older",
        runs,
        preserveMissingSelection: false,
      }),
    ).toBe("run-3");
  });

  it("isolates default and timeline result keys and binds live poll updates to (ownerKey, generation)", () => {
    const defaultKey = scheduleRunResultCompositeKey("host-a", "sched-1", "run-1", "default");
    const timelineKey = scheduleRunResultCompositeKey("host-a", "sched-1", "run-1", "timeline");
    expect(defaultKey).toBe(scheduleRunCompositeKey("host-a", "sched-1", "run-1"));
    expect(timelineKey).not.toBe(defaultKey);

    const loading = beginRunResultInitialLoad(timelineKey, 3);
    const live = applyRunResultInitialSuccess(loading, {
      ownerKey: timelineKey,
      generation: 3,
      result: {
        state: "available",
        source: null,
        text: "Prompt: Inspect",
        totalBytes: 15,
        nextOffset: null,
      },
    });

    const wrongGen = applyRunResultPollSuccess(live, {
      ownerKey: timelineKey,
      generation: 2,
      result: {
        state: "available",
        source: null,
        text: "STALE",
        totalBytes: 5,
        nextOffset: null,
      },
    });
    expect(wrongGen).toBe(live);

    const wrongView = applyRunResultPollSuccess(live, {
      ownerKey: defaultKey,
      generation: 3,
      result: {
        state: "available",
        source: "final_assistant",
        text: "WRONG VIEW",
        totalBytes: 10,
        nextOffset: null,
      },
    });
    expect(wrongView).toBe(live);

    const refreshed = applyRunResultPollSuccess(live, {
      ownerKey: timelineKey,
      generation: 3,
      result: {
        state: "available",
        source: null,
        text: "Prompt: Inspect\n\nTool: check done",
        totalBytes: 33,
        nextOffset: null,
      },
      loadedBytes: 33,
    });
    expect(selectBoundRunResult(refreshed, timelineKey)).toMatchObject({
      resultKey: timelineKey,
      state: "available",
      text: "Prompt: Inspect\n\nTool: check done",
      loadedBytes: 33,
      totalBytes: 33,
      hasMore: false,
      isLoading: false,
      errorMessage: null,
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

  it("strictly binds run-result snapshots and pagination updates to (serverId, scheduleId, runId) and generation", () => {
    const keyA1 = scheduleRunCompositeKey("host-a", "sched-1", "run-1");
    const keyA2 = scheduleRunCompositeKey("host-a", "sched-1", "run-2");
    const keyB1 = scheduleRunCompositeKey("host-b", "sched-1", "run-1");

    const loadingA1 = beginRunResultInitialLoad(keyA1, 1);
    const loadedA1 = applyRunResultInitialSuccess(loadingA1, {
      ownerKey: keyA1,
      generation: 1,
      result: {
        state: "available",
        source: "final_assistant",
        text: "Chunk 1 ",
        totalBytes: 16,
        nextOffset: 8,
      },
    });

    expect(selectBoundRunResult(loadedA1, keyA1)).toMatchObject({
      resultKey: keyA1,
      text: "Chunk 1 ",
      nextOffset: 8,
      hasMore: true,
      isLoading: false,
    });
    // Viewing a different run or different host with the same runId must never expose A1's text or cursor.
    expect(selectBoundRunResult(loadedA1, keyA2)).toMatchObject({
      resultKey: null,
      text: "",
      nextOffset: null,
      hasMore: false,
      isLoading: true,
    });
    expect(selectBoundRunResult(loadedA1, keyB1)).toMatchObject({
      resultKey: null,
      text: "",
      nextOffset: null,
      hasMore: false,
      isLoading: true,
    });

    // Late page or error from a different triple or stale generation must be discarded.
    const afterWrongTriple = applyRunResultPageSuccess(loadedA1, {
      ownerKey: keyA2,
      generation: 1,
      result: {
        state: "available",
        source: "final_assistant",
        text: "WRONG TRIPLE",
        totalBytes: 32,
        nextOffset: 24,
      },
    });
    expect(afterWrongTriple).toBe(loadedA1);

    const afterStaleGen = applyRunResultPageSuccess(loadedA1, {
      ownerKey: keyA1,
      generation: 0,
      result: {
        state: "available",
        source: "final_assistant",
        text: "STALE GEN",
        totalBytes: 32,
        nextOffset: 24,
      },
    });
    expect(afterStaleGen).toBe(loadedA1);

    const afterWrongError = applyRunResultError(loadedA1, {
      ownerKey: keyB1,
      generation: 1,
      errorMessage: "Stale error",
    });
    expect(afterWrongError).toBe(loadedA1);

    // Matching triple and generation appends cleanly.
    const appendedA1 = applyRunResultPageSuccess(loadedA1, {
      ownerKey: keyA1,
      generation: 1,
      result: {
        state: "available",
        source: "final_assistant",
        text: "Chunk 2.",
        totalBytes: 16,
        nextOffset: null,
      },
    });
    expect(selectBoundRunResult(appendedA1, keyA1)).toMatchObject({
      resultKey: keyA1,
      text: "Chunk 1 Chunk 2.",
      nextOffset: null,
      hasMore: false,
      isLoading: false,
    });
  });

  it("never treats placeholder keepPreviousData or failed hosts as authoritative workbench plans", () => {
    const planB = { serverId: "host-b", serverName: "Host B", plan: makePlan({ id: "sched-b" }) };
    const bothSupported = new Map<"host-a" | "host-b", "supported">([
      ["host-a", "supported"],
      ["host-b", "supported"],
    ]);

    const loadedHostBOnly = {
      status: "loaded" as const,
      plans: [planB],
      hostErrors: [],
      unsupportedHosts: [],
      supportedServerIds: ["host-b"],
      capabilityByServerId: new Map<string, "offline" | "supported">([
        ["host-a", "offline"],
        ["host-b", "supported"],
      ]),
    };

    // Placeholder data from (host-a:offline|host-b:supported) while (host-a:supported|host-b:supported)
    // is fetching must yield zero authoritative hosts/plans.
    const placeholder = resolveAuthoritativeWorkbenchPlans({
      data: loadedHostBOnly,
      isPlaceholderData: true,
      capabilityByServerId: bothSupported,
    });
    expect(placeholder.authoritativePlans).toEqual([]);
    expect(Array.from(placeholder.authoritativeServerIds)).toEqual([]);

    // Non-placeholder partial failure: only Host B is authoritative; failing Host A is excluded.
    const partialFailure = resolveAuthoritativeWorkbenchPlans({
      data: {
        status: "loaded",
        plans: [planB],
        hostErrors: [{ serverId: "host-a", serverName: "Host A", message: "Timeout" }],
        unsupportedHosts: [],
        supportedServerIds: ["host-a", "host-b"],
        capabilityByServerId: bothSupported,
      },
      isPlaceholderData: false,
      capabilityByServerId: bothSupported,
    });
    expect(partialFailure.authoritativePlans).toEqual([planB]);
    expect(Array.from(partialFailure.authoritativeServerIds)).toEqual(["host-b"]);

    // Non-placeholder success across both hosts marks both as authoritative.
    const fullSuccess = resolveAuthoritativeWorkbenchPlans({
      data: {
        status: "loaded",
        plans: [planB],
        hostErrors: [],
        unsupportedHosts: [],
        supportedServerIds: ["host-a", "host-b"],
        capabilityByServerId: bothSupported,
      },
      isPlaceholderData: false,
      capabilityByServerId: bothSupported,
    });
    expect(Array.from(fullSuccess.authoritativeServerIds)).toEqual(["host-a", "host-b"]);
  });
});

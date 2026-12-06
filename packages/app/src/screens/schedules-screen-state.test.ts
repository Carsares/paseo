import type { ScheduleWorkbenchPlan } from "@getpaseo/protocol/schedule/types";
import { describe, expect, it } from "vitest";
import type { ScheduleFormDraftHandoff } from "@/schedules/schedule-form-model";
import type { ScheduleWorkbenchPlanEntry } from "@/schedules/schedule-workbench-queries";
import {
  consumeIncomingRouteSignature,
  EMPTY_SELF_ROUTE_SYNC_STATE,
  isPendingCreatedPlanConfirmed,
  isSelectedPlanAuthoritativelyDeleted,
  recordEmittedRouteSignature,
  resolveActiveWorkbenchPlanEntry,
  resolveCompactDetailBackTarget,
  resolveCreatedDraftHandoff,
  resolveSchedulesScreenBodyState,
} from "./schedules-screen-state";

function makePlanEntry(serverId: string, scheduleId: string): ScheduleWorkbenchPlanEntry {
  const plan: ScheduleWorkbenchPlan = {
    id: scheduleId,
    name: "Nightly check",
    prompt: "Run checks",
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
    target: {
      type: "new-agent",
      config: { provider: "codex", cwd: "/repo/app", archiveOnFinish: false },
    },
    status: "active",
    createdAt: "2026-12-04T09:00:00.000Z",
    updatedAt: "2026-12-04T09:00:00.000Z",
    nextRunAt: "2026-12-05T09:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runCount: 0,
    succeededRunCount: 0,
    recentRuns: [],
  };
  return { serverId, serverName: serverId, plan };
}

describe("resolveSchedulesScreenBodyState", () => {
  it("routes failed loading state to the retry UI instead of the spinner", () => {
    expect(
      resolveSchedulesScreenBodyState({
        loadState: { status: "loading" },
        showLoadError: true,
      }),
    ).toEqual({ kind: "load-error" });
  });
});

describe("created plan receipt and remote deletion state", () => {
  it("confirms temporary created receipt only when matching host succeeded in the current authoritative query", () => {
    const created = makePlanEntry("host-a", "sched-new");
    const sameIdOtherHost = makePlanEntry("host-b", "sched-new");

    expect(
      isPendingCreatedPlanConfirmed({
        pendingCreatedPlan: created,
        authoritativePlans: [sameIdOtherHost],
        authoritativeServerIds: new Set(["host-a", "host-b"]),
      }),
    ).toBe(false);
    expect(
      isPendingCreatedPlanConfirmed({
        pendingCreatedPlan: created,
        authoritativePlans: [created],
        authoritativeServerIds: new Set(["host-b"]),
      }),
    ).toBe(false);
    expect(
      isPendingCreatedPlanConfirmed({
        pendingCreatedPlan: created,
        authoritativePlans: [sameIdOtherHost, created],
        authoritativeServerIds: new Set(["host-a", "host-b"]),
      }),
    ).toBe(true);
  });

  it("maintains draft handoff independently of pendingCreatedPlan and stops falling back once cleared", () => {
    const created = makePlanEntry("host-a", "sched-new");
    const handoff = { baseline: {}, draft: {} } as unknown as ScheduleFormDraftHandoff;
    const handoffState = {
      serverId: "host-a",
      scheduleId: "sched-new",
      draftHandoff: handoff,
      formRevision: 2,
    };

    expect(
      resolveCreatedDraftHandoff({
        isCreateMode: false,
        createdDraftHandoff: handoffState,
        retainedFormPlan: created,
        formRevision: 2,
      }),
    ).toBe(handoff);

    expect(
      resolveActiveWorkbenchPlanEntry({
        selectedPlan: { serverId: "host-a", scheduleId: "sched-new" },
        fetchedActivePlanEntry: null,
        pendingCreatedPlan: null,
      }),
    ).toBeNull();
  });

  it("only marks a plan authoritatively deleted when its target host succeeded in the current query", () => {
    const selected = { serverId: "host-a", scheduleId: "sched-new" };
    const planA = makePlanEntry("host-a", "sched-new");
    const planB = makePlanEntry("host-b", "sched-other");

    expect(
      isSelectedPlanAuthoritativelyDeleted({
        isCreateMode: false,
        selectedPlan: selected,
        pendingCreatedPlan: null,
        authoritativePlans: [planB],
        authoritativeServerIds: new Set(["host-a", "host-b"]),
      }),
    ).toBe(true);

    expect(
      isSelectedPlanAuthoritativelyDeleted({
        isCreateMode: true,
        selectedPlan: selected,
        pendingCreatedPlan: null,
        authoritativePlans: [planB],
        authoritativeServerIds: new Set(["host-a", "host-b"]),
      }),
    ).toBe(false);

    // Target host not in authoritativeServerIds (e.g. placeholder Host B data while Host A reconnects,
    // offline host, or partial failure on Host A) must never be treated as remotely deleted.
    expect(
      isSelectedPlanAuthoritativelyDeleted({
        isCreateMode: false,
        selectedPlan: selected,
        pendingCreatedPlan: null,
        authoritativePlans: [planB],
        authoritativeServerIds: new Set(["host-b"]),
      }),
    ).toBe(false);

    expect(
      isSelectedPlanAuthoritativelyDeleted({
        isCreateMode: false,
        selectedPlan: selected,
        pendingCreatedPlan: null,
        authoritativePlans: [],
        authoritativeServerIds: new Set(),
      }),
    ).toBe(false);

    // Unconfirmed created receipt protects the plan until authoritative confirmation.
    expect(
      isSelectedPlanAuthoritativelyDeleted({
        isCreateMode: false,
        selectedPlan: selected,
        pendingCreatedPlan: planA,
        authoritativePlans: [planB],
        authoritativeServerIds: new Set(["host-a", "host-b"]),
      }),
    ).toBe(false);
  });
});

describe("workbench route echo suppression and compact back target", () => {
  it("ignores stale delayed self-emitted echoes during rapid run switching while applying external navigations", () => {
    let syncState = EMPTY_SELF_ROUTE_SYNC_STATE;
    syncState = recordEmittedRouteSignature(syncState, "host-a|sched-1|run-1|");
    syncState = recordEmittedRouteSignature(syncState, "host-a|sched-1|run-2|");
    syncState = recordEmittedRouteSignature(syncState, "host-a|sched-1|run-3|");

    // Delayed echo for run-1 arrives while screen is already on run-3 -> ignored, does not snap back.
    const echo1 = consumeIncomingRouteSignature({
      state: syncState,
      incomingSig: "host-a|sched-1|run-1|",
      currentSelectionSig: "host-a|sched-1|run-3|",
    });
    expect(echo1.action).toBe("ignore");
    syncState = echo1.nextState;

    // Delayed echo for run-2 arrives -> ignored.
    const echo2 = consumeIncomingRouteSignature({
      state: syncState,
      incomingSig: "host-a|sched-1|run-2|",
      currentSelectionSig: "host-a|sched-1|run-3|",
    });
    expect(echo2.action).toBe("ignore");
    syncState = echo2.nextState;

    // Final settled echo for run-3 arrives -> ignored and clears in-flight state.
    const echo3 = consumeIncomingRouteSignature({
      state: syncState,
      incomingSig: "host-a|sched-1|run-3|",
      currentSelectionSig: "host-a|sched-1|run-3|",
    });
    expect(echo3.action).toBe("ignore");
    expect(echo3.nextState).toEqual(EMPTY_SELF_ROUTE_SYNC_STATE);
    syncState = echo3.nextState;

    // Subsequent external sidebar click back to run-1 -> applied immediately.
    const externalNav = consumeIncomingRouteSignature({
      state: syncState,
      incomingSig: "host-a|sched-1|run-1|",
      currentSelectionSig: "host-a|sched-1|run-3|",
    });
    expect(externalNav.action).toBe("apply");
  });

  it("routes compact Back from run output to run records first, then back to schedules list", () => {
    expect(resolveCompactDetailBackTarget({ compactDetailTab: "output", hasRuns: true })).toBe(
      "runs",
    );
    expect(resolveCompactDetailBackTarget({ compactDetailTab: "runs", hasRuns: true })).toBe(
      "list",
    );
    expect(resolveCompactDetailBackTarget({ compactDetailTab: "output", hasRuns: false })).toBe(
      "list",
    );
  });
});

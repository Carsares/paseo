import type { AggregateLoadState, AggregatedSchedule } from "@/schedules/aggregated-schedules";
import type { ScheduleFormDraftHandoff } from "@/schedules/schedule-form-model";
import type { ScheduleWorkbenchPlanEntry } from "@/schedules/schedule-workbench-queries";
import {
  findPlanInHostScope,
  type SchedulePlanSelection,
} from "@/schedules/schedule-workbench-route";

export type SchedulesScreenBodyState =
  | { kind: "loading" }
  | { kind: "load-error" }
  | { kind: "empty" }
  | { kind: "content" };

export interface CreatedDraftHandoffState {
  serverId: string;
  scheduleId: string;
  draftHandoff: ScheduleFormDraftHandoff;
  formRevision: number;
}

export interface SelfRouteSyncState {
  latestEmittedSig: string | null;
  inFlightSigs: readonly string[];
}

export const EMPTY_SELF_ROUTE_SYNC_STATE: SelfRouteSyncState = {
  latestEmittedSig: null,
  inFlightSigs: [],
};

const MAX_IN_FLIGHT_ROUTE_SIGS = 16;

export function recordEmittedRouteSignature(
  state: SelfRouteSyncState,
  sig: string,
): SelfRouteSyncState {
  const nextSigs = [...state.inFlightSigs.filter((entry) => entry !== sig), sig].slice(
    -MAX_IN_FLIGHT_ROUTE_SIGS,
  );
  return {
    latestEmittedSig: sig,
    inFlightSigs: nextSigs,
  };
}

export function consumeIncomingRouteSignature(input: {
  state: SelfRouteSyncState;
  incomingSig: string;
  currentSelectionSig: string;
}): { action: "apply" | "ignore"; nextState: SelfRouteSyncState } {
  const { state, incomingSig, currentSelectionSig } = input;
  if (incomingSig === currentSelectionSig) {
    return {
      action: "ignore",
      nextState:
        incomingSig === state.latestEmittedSig
          ? EMPTY_SELF_ROUTE_SYNC_STATE
          : {
              ...state,
              inFlightSigs: state.inFlightSigs.filter((entry) => entry !== incomingSig),
            },
    };
  }
  const matchIndex = state.inFlightSigs.indexOf(incomingSig);
  if (matchIndex >= 0) {
    return {
      action: "ignore",
      nextState: {
        ...state,
        inFlightSigs: state.inFlightSigs.slice(matchIndex + 1),
      },
    };
  }
  return {
    action: "apply",
    nextState: EMPTY_SELF_ROUTE_SYNC_STATE,
  };
}

export function resolveCompactDetailBackTarget(input: {
  compactDetailTab: "runs" | "output";
  hasRuns: boolean;
}): "runs" | "list" {
  if (input.compactDetailTab === "output" && input.hasRuns) {
    return "runs";
  }
  return "list";
}

export function resolveSchedulesScreenBodyState(input: {
  loadState: AggregateLoadState<AggregatedSchedule>;
  showLoadError: boolean;
}): SchedulesScreenBodyState {
  if (input.showLoadError) {
    return { kind: "load-error" };
  }
  if (input.loadState.status === "connecting" || input.loadState.status === "loading") {
    return { kind: "loading" };
  }
  if (input.loadState.data.length === 0) {
    return { kind: "empty" };
  }
  return { kind: "content" };
}

export function isPendingCreatedPlanConfirmed(input: {
  pendingCreatedPlan: ScheduleWorkbenchPlanEntry | null;
  authoritativePlans: readonly ScheduleWorkbenchPlanEntry[];
  authoritativeServerIds: ReadonlySet<string>;
}): boolean {
  if (
    !input.pendingCreatedPlan ||
    !input.authoritativeServerIds.has(input.pendingCreatedPlan.serverId)
  ) {
    return false;
  }
  return (
    findPlanInHostScope(input.authoritativePlans, {
      serverId: input.pendingCreatedPlan.serverId,
      scheduleId: input.pendingCreatedPlan.plan.id,
    }) !== null
  );
}

export function resolveActiveWorkbenchPlanEntry(input: {
  selectedPlan: SchedulePlanSelection | null;
  fetchedActivePlanEntry: ScheduleWorkbenchPlanEntry | null;
  pendingCreatedPlan: ScheduleWorkbenchPlanEntry | null;
}): ScheduleWorkbenchPlanEntry | null {
  if (input.fetchedActivePlanEntry) {
    return input.fetchedActivePlanEntry;
  }
  if (
    !input.pendingCreatedPlan ||
    !input.selectedPlan ||
    input.pendingCreatedPlan.serverId !== input.selectedPlan.serverId ||
    input.pendingCreatedPlan.plan.id !== input.selectedPlan.scheduleId
  ) {
    return null;
  }
  return input.pendingCreatedPlan;
}

export function resolveCreatedDraftHandoff(input: {
  isCreateMode: boolean;
  createdDraftHandoff: CreatedDraftHandoffState | null;
  retainedFormPlan: ScheduleWorkbenchPlanEntry | null;
  formRevision: number;
}): ScheduleFormDraftHandoff | undefined {
  const { isCreateMode, createdDraftHandoff, retainedFormPlan, formRevision } = input;
  if (
    isCreateMode ||
    !createdDraftHandoff ||
    !retainedFormPlan ||
    createdDraftHandoff.formRevision !== formRevision ||
    createdDraftHandoff.serverId !== retainedFormPlan.serverId ||
    createdDraftHandoff.scheduleId !== retainedFormPlan.plan.id
  ) {
    return undefined;
  }
  return createdDraftHandoff.draftHandoff;
}

export function isSelectedPlanAuthoritativelyDeleted(input: {
  isCreateMode: boolean;
  selectedPlan: SchedulePlanSelection | null;
  pendingCreatedPlan: ScheduleWorkbenchPlanEntry | null;
  authoritativePlans: readonly ScheduleWorkbenchPlanEntry[];
  authoritativeServerIds: ReadonlySet<string>;
}): boolean {
  if (
    input.isCreateMode ||
    !input.selectedPlan ||
    !input.authoritativeServerIds.has(input.selectedPlan.serverId)
  ) {
    return false;
  }
  if (
    input.pendingCreatedPlan &&
    input.pendingCreatedPlan.serverId === input.selectedPlan.serverId &&
    input.pendingCreatedPlan.plan.id === input.selectedPlan.scheduleId
  ) {
    return false;
  }
  return findPlanInHostScope(input.authoritativePlans, input.selectedPlan) === null;
}

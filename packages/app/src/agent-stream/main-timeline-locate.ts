import type {
  AgentTimelineLocateOptions,
  AgentTimelineLocatePayload,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { getAgentSourcePresentation, isSubagentReportStreamItem } from "./agent-interactions";
import {
  extractSubagentReportCorrelationId,
  type SubagentReportEntry,
} from "./subagent-reports/model";

export const TIMELINE_LOCATE_WINDOW_LIMIT = 40;

export type TimelineLocateAnchor = NonNullable<AgentTimelineLocatePayload["anchor"]>;

export interface ResolvedTimelineLocateAnchor {
  epoch: string;
  anchor: TimelineLocateAnchor;
}

export interface TimelinePresentationLists {
  readonly sourceTail: readonly StreamItem[];
  readonly sourceHead: readonly StreamItem[];
  readonly tail: readonly StreamItem[];
  readonly head: readonly StreamItem[];
}

export interface SubagentReportLocatePlan {
  reportIdentity: Omit<AgentTimelineLocateOptions, "agentId" | "requestId" | "timeout"> | null;
  questionRootMessageId: string | null;
}

export type TimelineLocateClient = Pick<DaemonClient, "locateAgentTimeline"> & {
  getLastServerInfoMessage?: DaemonClient["getLastServerInfoMessage"];
};

export type TimelineLocateFetch = Pick<HostRuntimeStore, "fetchAgentTimeline">;

export interface AppliedTimelineSnapshot {
  cursor: { epoch: string; startSeq: number; endSeq: number } | null;
  tail: readonly StreamItem[];
  head: readonly StreamItem[];
}

export interface TimelineLocateEpochGuard {
  /**
   * Authoritative epoch captured when the jump started (`null` if no cursor existed yet,
   * `undefined` if no local applied timeline snapshot is tracked).
   */
  expectedEpoch?: string | null;
  /**
   * Invoked synchronously inside `canApply` right before a jump-owned tail fetch writes
   * `nextEpoch`, allowing external-epoch watchers to distinguish this jump's single owned refresh
   * from an external writer.
   */
  onBeginOwnedEpochSwitch?: (nextEpoch: string) => void;
  /** Invoked once the jump-owned tail fetch has committed `nextEpoch` to the applied timeline. */
  onCommitOwnedEpochSwitch?: (nextEpoch: string) => void;
  /** Invoked if a jump-owned tail fetch was rejected without changing the applied epoch. */
  onAbortOwnedEpochSwitch?: () => void;
}

interface EpochOwnershipTracker {
  getExpectedEpoch: () => string | null | undefined;
  hasExternalEpochChanged: () => boolean;
  canStartOwnedEpochSwitch: () => boolean;
  beginOwnedSwitch: (nextEpoch: string) => void;
  commitOwnedSwitch: (nextEpoch: string) => void;
  abortOwnedSwitch: () => void;
}

function resolveInitialExpectedEpoch(
  initialSnapshot: AppliedTimelineSnapshot | null,
  epochGuard?: TimelineLocateEpochGuard,
): string | null | undefined {
  if (initialSnapshot === null) return undefined;
  if (epochGuard && "expectedEpoch" in epochGuard) return epochGuard.expectedEpoch;
  return initialSnapshot.cursor?.epoch ?? null;
}

function isItemAlignedWithExpectedEpoch(
  item: StreamItem,
  expectedEpoch: string | null | undefined,
): boolean {
  if (expectedEpoch === undefined || expectedEpoch === null) return true;
  const itemEpoch = item.timelineCursor?.epoch;
  return !itemEpoch || itemEpoch === expectedEpoch;
}

function createEpochOwnershipTracker(
  readAppliedTimeline: () => AppliedTimelineSnapshot | null,
  epochGuard?: TimelineLocateEpochGuard,
): EpochOwnershipTracker {
  const initialSnapshot = readAppliedTimeline();
  let expectedEpoch = resolveInitialExpectedEpoch(initialSnapshot, epochGuard);
  let ownedSwitchUsed = false;

  return {
    getExpectedEpoch: () => expectedEpoch,
    hasExternalEpochChanged: () => {
      if (expectedEpoch === undefined) return false;
      const snapshot = readAppliedTimeline();
      if (snapshot === null) return true;
      return (snapshot.cursor?.epoch ?? null) !== expectedEpoch;
    },
    canStartOwnedEpochSwitch: () => !ownedSwitchUsed,
    beginOwnedSwitch: (nextEpoch) => {
      epochGuard?.onBeginOwnedEpochSwitch?.(nextEpoch);
    },
    commitOwnedSwitch: (nextEpoch) => {
      expectedEpoch = nextEpoch;
      ownedSwitchUsed = true;
      epochGuard?.onCommitOwnedEpochSwitch?.(nextEpoch);
    },
    abortOwnedSwitch: () => {
      epochGuard?.onAbortOwnedEpochSwitch?.();
    },
  };
}

export function readSessionAppliedTimeline(
  serverId: string,
  agentId: string,
): AppliedTimelineSnapshot | null {
  const session = useSessionStore.getState().sessions[serverId];
  if (!session) return null;
  const cursor = session.agentTimelineCursor.get(agentId) ?? null;
  return {
    cursor: cursor
      ? { epoch: cursor.epoch, startSeq: cursor.startSeq, endSeq: cursor.endSeq }
      : null,
    tail: session.agentStreamTail.get(agentId) ?? [],
    head: session.agentStreamHead.get(agentId) ?? [],
  };
}

function hasAppliedAnchor(
  snapshot: AppliedTimelineSnapshot,
  located: ResolvedTimelineLocateAnchor,
): boolean {
  if (snapshot.cursor?.epoch !== located.epoch) return false;
  return Boolean(
    findLoadedAnchorItem(
      {
        sourceTail: snapshot.tail,
        sourceHead: snapshot.head,
        tail: snapshot.tail,
        head: snapshot.head,
      },
      located,
    ),
  );
}

export type LocateAndMergeAnchorResult =
  | { status: "ready"; located: ResolvedTimelineLocateAnchor }
  | { status: "loaded_local"; item: StreamItem }
  | { status: "update_host" }
  | { status: "not_found" }
  | { status: "error" }
  | { status: "cancelled" };

export function isPlainHumanPromptItem(item: StreamItem): boolean {
  return (
    item.kind === "user_message" &&
    !item.sender &&
    !getAgentSourcePresentation(item) &&
    !isSubagentReportStreamItem(item)
  );
}

export function matchesMainMessageReference(item: StreamItem, messageId: string | null): boolean {
  if (messageId === null) return false;
  if (item.kind === "assistant_message") return item.messageId === messageId;
  if (item.kind !== "user_message") return false;
  return item.messageId === messageId || item.clientMessageId === messageId;
}

export function findUniqueTimelineStreamItem(
  presentation: TimelinePresentationLists,
  predicate: (item: StreamItem) => boolean,
): StreamItem | undefined {
  const seen = new Set<string>();
  const matches: StreamItem[] = [];
  for (const list of [
    presentation.sourceTail,
    presentation.sourceHead,
    presentation.tail,
    presentation.head,
  ]) {
    for (const item of list) {
      if (seen.has(item.id) || !predicate(item)) continue;
      seen.add(item.id);
      matches.push(item);
      if (matches.length > 1) return undefined;
    }
  }
  return matches[0];
}

export function matchesLocateAnchorItem(
  item: StreamItem,
  kind: TimelineLocateAnchor["kind"],
): boolean {
  if (isSubagentReportStreamItem(item)) return false;
  if (kind === "assistant_reply") {
    return item.kind === "assistant_message" && !item.turnCanceled;
  }
  return isPlainHumanPromptItem(item);
}

export function matchesLocateAnchorEntryType(
  entryItemType: string,
  kind: TimelineLocateAnchor["kind"],
): boolean {
  return kind === "assistant_reply"
    ? entryItemType === "assistant_message"
    : entryItemType === "user_message";
}

/**
 * Matches a located timeline anchor strictly by `(epoch, seqEnd)` and anchor kind.
 * Works identically for targets with or without a provider `messageId`, and never
 * resolves to a hidden raw subagent report row.
 */
export function findLoadedAnchorItem(
  presentation: TimelinePresentationLists,
  located: ResolvedTimelineLocateAnchor,
): StreamItem | undefined {
  return findUniqueTimelineStreamItem(
    presentation,
    (item) =>
      item.timelineCursor?.epoch === located.epoch &&
      item.timelineCursor?.seq === located.anchor.seq &&
      matchesLocateAnchorItem(item, located.anchor.kind),
  );
}

export function findLoadedQuestionByRootMessageId(
  presentation: TimelinePresentationLists,
  rootMessageId: string,
): StreamItem | undefined {
  const normalized = rootMessageId.trim();
  if (!normalized) return undefined;
  return findUniqueTimelineStreamItem(
    presentation,
    (item) =>
      isPlainHumanPromptItem(item) &&
      (matchesMainMessageReference(item, normalized) ||
        item.id === normalized ||
        getStreamItemMessageId(item) === normalized),
  );
}

/**
 * Builds the structured `agent.timeline.locate` identity for a directory report:
 * - Prefers `reportCorrelationId` (from `report.reportCorrelationId` or `report:<id>`).
 * - Otherwise uses `sourceMessageId`.
 * - Rejects bare `stream:` / `thread:` UI IDs that have no stable source identity.
 * - Preserves `rootMessageId` as an explicit `user_question` fallback.
 */
export function buildSubagentReportLocatePlan(
  report: Pick<
    SubagentReportEntry,
    "id" | "reportCorrelationId" | "sourceMessageId" | "rootMessageId"
  >,
): SubagentReportLocatePlan {
  const correlationId = extractSubagentReportCorrelationId(report);
  const sourceMessageId = report.sourceMessageId?.trim() || undefined;
  const rootMessageId = report.rootMessageId?.trim() || undefined;
  const reportId = report.id.trim() || undefined;

  let reportIdentity: SubagentReportLocatePlan["reportIdentity"] = null;
  if (correlationId) {
    reportIdentity = {
      ...(reportId ? { reportId } : {}),
      reportCorrelationId: correlationId,
      ...(rootMessageId ? { rootMessageId } : {}),
    };
  } else if (sourceMessageId) {
    reportIdentity = {
      ...(reportId ? { reportId } : {}),
      messageId: sourceMessageId,
      ...(rootMessageId ? { rootMessageId } : {}),
    };
  } else if (reportId && !reportId.startsWith("stream:") && !reportId.startsWith("thread:")) {
    reportIdentity = {
      reportId,
      ...(rootMessageId ? { rootMessageId } : {}),
    };
  }

  return {
    reportIdentity,
    questionRootMessageId: rootMessageId ?? null,
  };
}

export function planTimelineLocateWindowFetch(located: ResolvedTimelineLocateAnchor) {
  return {
    direction: "before" as const,
    cursor: { epoch: located.epoch, seq: located.anchor.seq + 1 },
    limit: TIMELINE_LOCATE_WINDOW_LIMIT,
    projection: "projected" as const,
    wholeTurns: true as const,
    mergeWindow: true as const,
  };
}

type LocateAttemptResolution =
  | { status: "located"; located: ResolvedTimelineLocateAnchor }
  | { status: "loaded_local"; item: StreamItem }
  | { status: "not_found" }
  | { status: "cancelled" }
  | { status: "error" };

async function resolveLocateAnchorAttempt(input: {
  agentId: string;
  plan: SubagentReportLocatePlan;
  client: TimelineLocateClient;
  getPresentation: () => TimelinePresentationLists;
  isCurrentRequest: () => boolean;
  epochTracker: EpochOwnershipTracker;
}): Promise<LocateAttemptResolution> {
  const { agentId, plan, client, getPresentation, isCurrentRequest, epochTracker } = input;
  const isActiveAndAligned = () => isCurrentRequest() && !epochTracker.hasExternalEpochChanged();
  try {
    if (plan.reportIdentity) {
      const result = await client.locateAgentTimeline({
        agentId,
        ...plan.reportIdentity,
      });
      if (!isActiveAndAligned()) return { status: "cancelled" };
      if (result.epoch && result.anchor) {
        return { status: "located", located: { epoch: result.epoch, anchor: result.anchor } };
      }
    }

    if (plan.questionRootMessageId) {
      if (!isActiveAndAligned()) return { status: "cancelled" };
      const localQuestion = findLoadedQuestionByRootMessageId(
        getPresentation(),
        plan.questionRootMessageId,
      );
      if (
        localQuestion &&
        isItemAlignedWithExpectedEpoch(localQuestion, epochTracker.getExpectedEpoch())
      ) {
        return { status: "loaded_local", item: localQuestion };
      }
      const questionResult = await client.locateAgentTimeline({
        agentId,
        rootMessageId: plan.questionRootMessageId,
      });
      if (!isActiveAndAligned()) return { status: "cancelled" };
      if (questionResult.epoch && questionResult.anchor) {
        return {
          status: "located",
          located: { epoch: questionResult.epoch, anchor: questionResult.anchor },
        };
      }
    }
  } catch {
    return isActiveAndAligned() ? { status: "error" } : { status: "cancelled" };
  }
  return { status: "not_found" };
}

type FetchWindowAttemptResult =
  | { status: "ready"; located: ResolvedTimelineLocateAnchor }
  | { status: "retry" }
  | { status: "not_found" }
  | { status: "cancelled" }
  | { status: "error" };

type EpochSwitchResult =
  | { status: "ready"; located: ResolvedTimelineLocateAnchor }
  | { status: "switched" }
  | { status: "retry" }
  | { status: "cancelled" }
  | { status: "error" };

function finalizeUnappliedEpochSwitch(input: {
  page: Awaited<ReturnType<TimelineLocateFetch["fetchAgentTimeline"]>>;
  located: ResolvedTimelineLocateAnchor;
  isCurrentRequest: () => boolean;
  epochTracker: EpochOwnershipTracker;
  allowRetry: boolean;
}): EpochSwitchResult {
  const { page, located, isCurrentRequest, epochTracker, allowRetry } = input;
  if (!isCurrentRequest() || epochTracker.hasExternalEpochChanged()) {
    return { status: "cancelled" };
  }
  if (page.error) return { status: "error" };
  if (page.epoch !== located.epoch || page.staleCursor) {
    return allowRetry ? { status: "retry" } : { status: "error" };
  }
  return { status: "error" };
}

function finalizeAppliedEpochSwitch(input: {
  afterSwitch: AppliedTimelineSnapshot | null;
  located: ResolvedTimelineLocateAnchor;
  previousExpectedEpoch: string | null | undefined;
  isCurrentRequest: () => boolean;
  epochTracker: EpochOwnershipTracker;
}): EpochSwitchResult {
  const { afterSwitch, located, previousExpectedEpoch, isCurrentRequest, epochTracker } = input;
  if (!isCurrentRequest()) {
    epochTracker.abortOwnedSwitch();
    return { status: "cancelled" };
  }
  if (afterSwitch && afterSwitch.cursor?.epoch === located.epoch) {
    epochTracker.commitOwnedSwitch(located.epoch);
    if (!isCurrentRequest()) return { status: "cancelled" };
    return hasAppliedAnchor(afterSwitch, located)
      ? { status: "ready", located }
      : { status: "switched" };
  }
  epochTracker.abortOwnedSwitch();
  if (
    previousExpectedEpoch !== undefined &&
    (afterSwitch === null || (afterSwitch.cursor?.epoch ?? null) !== previousExpectedEpoch)
  ) {
    return { status: "cancelled" };
  }
  return { status: "error" };
}

async function switchTimelineEpochForLocate(input: {
  serverId: string;
  agentId: string;
  located: ResolvedTimelineLocateAnchor;
  runtime: TimelineLocateFetch;
  readAppliedTimeline: () => AppliedTimelineSnapshot | null;
  isCurrentRequest: () => boolean;
  epochTracker: EpochOwnershipTracker;
  allowRetry: boolean;
}): Promise<EpochSwitchResult> {
  const {
    serverId,
    agentId,
    located,
    runtime,
    readAppliedTimeline,
    isCurrentRequest,
    epochTracker,
    allowRetry,
  } = input;
  if (!isCurrentRequest() || epochTracker.hasExternalEpochChanged()) {
    return { status: "cancelled" };
  }
  if (!epochTracker.canStartOwnedEpochSwitch()) {
    return { status: "error" };
  }
  const previousExpectedEpoch = epochTracker.getExpectedEpoch();
  let applied = false;
  let page: Awaited<ReturnType<TimelineLocateFetch["fetchAgentTimeline"]>>;
  try {
    page = await runtime.fetchAgentTimeline(serverId, agentId, planTimelineTailFetch(), {
      canApply: (candidate) => {
        const ok =
          isCurrentRequest() &&
          !epochTracker.hasExternalEpochChanged() &&
          !candidate.error &&
          !candidate.staleCursor &&
          candidate.epoch === located.epoch;
        if (ok) {
          applied = true;
          epochTracker.beginOwnedSwitch(located.epoch);
        }
        return ok;
      },
    });
  } catch {
    if (applied) epochTracker.abortOwnedSwitch();
    return !isCurrentRequest() || epochTracker.hasExternalEpochChanged()
      ? { status: "cancelled" }
      : { status: "error" };
  }
  if (!applied) {
    return finalizeUnappliedEpochSwitch({
      page,
      located,
      isCurrentRequest,
      epochTracker,
      allowRetry,
    });
  }
  return finalizeAppliedEpochSwitch({
    afterSwitch: readAppliedTimeline(),
    located,
    previousExpectedEpoch,
    isCurrentRequest,
    epochTracker,
  });
}

function pageContainsLocatedAnchor(
  entries: ReadonlyArray<{ seqEnd: number; item: { type: string } }>,
  located: ResolvedTimelineLocateAnchor,
): boolean {
  return entries.some(
    (entry) =>
      entry.seqEnd === located.anchor.seq &&
      matchesLocateAnchorEntryType(entry.item.type, located.anchor.kind),
  );
}

function resolvePostMergeLocateResult(input: {
  located: ResolvedTimelineLocateAnchor;
  beforeMerge: AppliedTimelineSnapshot | null;
  afterMerge: AppliedTimelineSnapshot | null;
  applied: boolean;
  pageHasAnchorEntry: boolean;
  allowRetry: boolean;
}): FetchWindowAttemptResult {
  const { located, beforeMerge, afterMerge, applied, pageHasAnchorEntry, allowRetry } = input;
  if (afterMerge !== null) {
    if (applied && hasAppliedAnchor(afterMerge, located)) {
      return { status: "ready", located };
    }
    if (afterMerge.cursor?.epoch !== located.epoch && allowRetry) {
      return { status: "retry" };
    }
    return pageHasAnchorEntry ? { status: "error" } : { status: "not_found" };
  }
  if (beforeMerge !== null) {
    return { status: "error" };
  }
  return applied ? { status: "ready", located } : { status: "not_found" };
}

async function fetchAndMergeLocateWindow(input: {
  serverId: string;
  agentId: string;
  located: ResolvedTimelineLocateAnchor;
  runtime: TimelineLocateFetch;
  readAppliedTimeline: () => AppliedTimelineSnapshot | null;
  isCurrentRequest: () => boolean;
  epochTracker: EpochOwnershipTracker;
  allowRetry: boolean;
}): Promise<FetchWindowAttemptResult> {
  const {
    serverId,
    agentId,
    located,
    runtime,
    readAppliedTimeline,
    isCurrentRequest,
    epochTracker,
    allowRetry,
  } = input;

  if (!isCurrentRequest() || epochTracker.hasExternalEpochChanged()) {
    return { status: "cancelled" };
  }

  const beforeMerge = readAppliedTimeline();
  if (beforeMerge && beforeMerge.cursor?.epoch !== located.epoch) {
    const switched = await switchTimelineEpochForLocate({
      serverId,
      agentId,
      located,
      runtime,
      readAppliedTimeline,
      isCurrentRequest,
      epochTracker,
      allowRetry,
    });
    if (switched.status !== "switched") return switched;
  }

  if (!isCurrentRequest() || epochTracker.hasExternalEpochChanged()) {
    return { status: "cancelled" };
  }

  let applied = false;
  let page: Awaited<ReturnType<TimelineLocateFetch["fetchAgentTimeline"]>>;
  try {
    page = await runtime.fetchAgentTimeline(
      serverId,
      agentId,
      planTimelineLocateWindowFetch(located),
      {
        canApply: (candidate) => {
          const currentSnapshot = readAppliedTimeline();
          const epochAligned =
            currentSnapshot === null || currentSnapshot.cursor?.epoch === located.epoch;
          const ok =
            isCurrentRequest() &&
            !epochTracker.hasExternalEpochChanged() &&
            epochAligned &&
            !candidate.error &&
            !candidate.staleCursor &&
            !candidate.reset &&
            candidate.epoch === located.epoch &&
            pageContainsLocatedAnchor(candidate.entries, located);
          if (ok) applied = true;
          return ok;
        },
      },
    );
  } catch {
    return !isCurrentRequest() || epochTracker.hasExternalEpochChanged()
      ? { status: "cancelled" }
      : { status: "error" };
  }
  if (!isCurrentRequest() || epochTracker.hasExternalEpochChanged()) {
    return { status: "cancelled" };
  }
  if (page.epoch !== located.epoch || page.staleCursor || page.reset) {
    return allowRetry ? { status: "retry" } : { status: "error" };
  }
  if (page.error) return { status: "error" };

  return resolvePostMergeLocateResult({
    located,
    beforeMerge,
    afterMerge: readAppliedTimeline(),
    applied,
    pageHasAnchorEntry: pageContainsLocatedAnchor(page.entries, located),
    allowRetry,
  });
}

function isLocatedAnchorAlreadyLoaded(input: {
  located: ResolvedTimelineLocateAnchor;
  expectedEpoch: string | null | undefined;
  presentation: TimelinePresentationLists;
  appliedSnapshot: AppliedTimelineSnapshot | null;
}): boolean {
  const { located, expectedEpoch, presentation, appliedSnapshot } = input;
  if (expectedEpoch !== undefined && located.epoch !== expectedEpoch) return false;
  return Boolean(
    findLoadedAnchorItem(presentation, located) ||
    (appliedSnapshot !== null && hasAppliedAnchor(appliedSnapshot, located)),
  );
}

function tryResolveLocalQuestionWithoutLocate(
  plan: SubagentReportLocatePlan,
  presentation: TimelinePresentationLists,
  expectedEpoch: string | null | undefined,
): StreamItem | null {
  if (plan.reportIdentity || !plan.questionRootMessageId) return null;
  const localQuestion = findLoadedQuestionByRootMessageId(presentation, plan.questionRootMessageId);
  if (!localQuestion || !isItemAlignedWithExpectedEpoch(localQuestion, expectedEpoch)) return null;
  return localQuestion;
}

export async function locateAndMergeTimelineAnchor(input: {
  serverId: string;
  agentId: string;
  plan: SubagentReportLocatePlan;
  supportsLocate: boolean;
  client: TimelineLocateClient | null;
  runtime: TimelineLocateFetch;
  getPresentation: () => TimelinePresentationLists;
  readAppliedTimeline?: () => AppliedTimelineSnapshot | null;
  isCurrentRequest: () => boolean;
  epochGuard?: TimelineLocateEpochGuard;
}): Promise<LocateAndMergeAnchorResult> {
  const {
    serverId,
    agentId,
    plan,
    supportsLocate,
    client,
    runtime,
    getPresentation,
    readAppliedTimeline = () => readSessionAppliedTimeline(serverId, agentId),
    isCurrentRequest,
    epochGuard,
  } = input;
  const epochTracker = createEpochOwnershipTracker(readAppliedTimeline, epochGuard);
  const isActiveAndAligned = () => isCurrentRequest() && !epochTracker.hasExternalEpochChanged();
  if (!isActiveAndAligned()) return { status: "cancelled" };
  if (!plan.reportIdentity && !plan.questionRootMessageId) return { status: "not_found" };

  const localQuestion = tryResolveLocalQuestionWithoutLocate(
    plan,
    getPresentation(),
    epochTracker.getExpectedEpoch(),
  );
  if (localQuestion) return { status: "loaded_local", item: localQuestion };
  if (!supportsLocate) return { status: "update_host" };
  if (!client) return { status: "error" };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!isActiveAndAligned()) return { status: "cancelled" };
    const resolution = await resolveLocateAnchorAttempt({
      agentId,
      plan,
      client,
      getPresentation,
      isCurrentRequest,
      epochTracker,
    });
    if (resolution.status !== "located") return resolution;
    if (!isActiveAndAligned()) return { status: "cancelled" };
    if (
      isLocatedAnchorAlreadyLoaded({
        located: resolution.located,
        expectedEpoch: epochTracker.getExpectedEpoch(),
        presentation: getPresentation(),
        appliedSnapshot: readAppliedTimeline(),
      })
    ) {
      return { status: "ready", located: resolution.located };
    }
    const fetched = await fetchAndMergeLocateWindow({
      serverId,
      agentId,
      located: resolution.located,
      runtime,
      readAppliedTimeline,
      isCurrentRequest,
      epochTracker,
      allowRetry: attempt === 0,
    });
    if (fetched.status === "retry") continue;
    return fetched;
  }

  return { status: "error" };
}

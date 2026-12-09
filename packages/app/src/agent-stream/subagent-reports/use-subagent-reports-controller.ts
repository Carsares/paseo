import { useQueryClient } from "@tanstack/react-query";
import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import type { TopicThreadEntry, WorkspaceTopicReadSummary } from "@getpaseo/protocol/messages";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import type { View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { useAppActivelyFocused } from "@/hooks/use-app-visible";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getSubagentReportsCopy } from "@/i18n/domains/subagent-reports";
import { useOptionalPaneContext } from "@/panels/pane-context";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import {
  markAllWorkspaceTopicReadEntriesOnHost,
  markWorkspaceTopicReadEntryOnHost,
  resolveWorkspaceTopicConfirmationOnHost,
  useWorkspaceTopicReadState,
} from "@/topic-read/queries";
import { useWorkspaceTopicEntries } from "@/topic-threads/queries";
import type { StreamItem } from "@/types/stream";
import { getIsAppActivelyFocused, subscribeAppActiveFocus } from "@/utils/app-visibility";
import { getAgentMessage } from "../agent-interactions";
import type { HighlightedSubagentReportTarget } from "./context";
import {
  buildSortedReportGroups,
  canDockSubagentReportRail,
  projectSubagentReports,
  resolveSubagentReportRailEnd,
  resolveSubagentReportRailInset,
  resolveSubagentReportRailLeft,
  resolveSubagentReportRailWidth,
  type SubagentReportAgentMeta,
  type SubagentReportEntry,
  type SubagentReportGroup,
  type SubagentReportSortMode,
} from "./model";
import {
  DEFAULT_SUBAGENT_REPORT_SCOPE_STATE,
  buildPendingReportReplyKey,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
  type PendingReportReplyIntent,
} from "./store";

const JUMP_HIGHLIGHT_DURATION_MS = 1600;
const SCROLL_SPY_LOCK_AFTER_JUMP_MS = 900;
const REPORT_REPLY_RECOVERY_BACKOFF_MS = [150, 400, 1_000, 2_500, 5_000, 15_000, 30_000] as const;

export type AgentReportReplyOutcome = "accepted" | "unknown" | "absent";

interface ReportReplyOutcomeQueryClient {
  supportsAgentReportReplyReceipt?: () => boolean;
  getAgentReportReplyOutcome?: (
    agentId: string,
    messageId: string,
    reportReplyId: string,
    reportReplyAttemptId: string,
  ) => Promise<AgentReportReplyOutcome>;
}

let nextClientInstanceId = 1;
const clientInstanceIds = new WeakMap<object, number>();

function getClientInstanceId(client: object): number {
  const existing = clientInstanceIds.get(client);
  if (existing !== undefined) return existing;
  const assigned = nextClientInstanceId++;
  clientInstanceIds.set(client, assigned);
  return assigned;
}

export interface SubagentReportJumpLanding {
  /** Override the highlighted target row when the original report row is hidden in the stream, or `null` to skip highlight. */
  highlightTarget?: HighlightedSubagentReportTarget | null;
  /**
   * Whether landing should acknowledge/mark the report as read. Set `false` when landing on a
   * shared Main Control conclusion or fallback prompt/topic header so it never impersonates reading
   * the hidden original report.
   */
  markRead?: boolean;
}

export interface UseSubagentReportsControllerInput {
  enabled: boolean;
  isMainControl?: boolean;
  readOnly?: boolean;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  workspaceHasTopic: boolean;
  isPaneFocused: boolean;
  /** Activates the owning split pane when a report row is clicked while another split pane is focused. */
  onFocusPane?: () => void;
  items: readonly StreamItem[];
  /** Current authoritative timeline epoch used to bind formal Main Control outputs to loaded rows. */
  timelineEpoch?: string | null;
  /** Optional externally-fetched topic thread entries (avoids duplicate queries in TopicStreamList). */
  threadEntries?: readonly TopicThreadEntry[];
  panelWidth?: number;
  contentMaxWidth?: number | undefined;
  outlineInset?: number;
  /**
   * Executes the stream scroll / reveal for `report`. Return `false` when the target is known to
   * be unreachable, or `"pending"` to keep the drawer open until landing. Call `onLanded()` only
   * after the target row has mounted and settled into view.
   */
  onJumpToReport: (
    report: SubagentReportEntry,
    onLanded: (landing?: SubagentReportJumpLanding) => void,
    onUnavailable: () => boolean,
  ) => boolean | "pending" | void;
  /** Invoked ONLY after the latest report jump genuinely lands while actively focused. */
  onReportLanded?: (report: SubagentReportEntry, landing?: SubagentReportJumpLanding) => void;
}

export interface SubagentReportsController {
  enabled: boolean;
  isLoadingThreadEntries: boolean;
  entriesSupported: boolean;
  topicReadSummary: WorkspaceTopicReadSummary | null;
  scopeKey: string;
  reports: readonly SubagentReportEntry[];
  groups: readonly SubagentReportGroup[];
  totalCount: number;
  warningCount: number;
  unreadCount: number;
  canMarkAllRead: boolean;
  isMarkingAllRead: boolean;
  sortBy: SubagentReportSortMode;
  groupPages: Record<AgentReportKind, number>;
  collapsedGroups: Record<AgentReportKind, boolean>;
  activeReportId: string | null;
  highlightedTarget: HighlightedSubagentReportTarget | null;
  drawerOpen: boolean;
  canDockWideRail: boolean;
  isWideRailDocked: boolean;
  railLeft: number;
  railWidth: number;
  railEnd: number;
  effectiveLeftInset: number;
  setSortBy: (sortBy: SubagentReportSortMode) => void;
  toggleGroupCollapsed: (kind: AgentReportKind) => void;
  setGroupPage: (kind: AgentReportKind, page: number) => void;
  closeDrawer: () => void;
  handleSelectReport: (report: SubagentReportEntry) => void;
  handleOpenSubagent: (report: SubagentReportEntry) => void;
  handleMarkAllRead: () => Promise<boolean>;
  resolveConfirmation?: (entryId: string) => Promise<boolean>;
  markReadEntry: (entryId: string, epochOverride?: string | null) => Promise<boolean>;
  savedSummary: string | null;
  closeSavedSummary: () => void;
  /** Explicitly acknowledges a confirmation report warning (keeps item in directory). */
  acknowledgeReport: (reportId: string) => void;
  /** Triggers transient highlight after a target row has actually mounted/settled in view. */
  triggerLandedHighlight: (target: HighlightedSubagentReportTarget) => void;
  /**
   * Called by the stream viewport with the exact structured report IDs currently intersecting
   * the visible viewport to drive scroll-spy directory positioning (never auto-clears warnings).
   */
  reportVisibleReportIds: (reportIds: readonly string[]) => void;
}

interface SenderAddress {
  serverId: string;
  agentId: string;
}

export function buildHighlightTargetForReport(
  report: SubagentReportEntry,
): HighlightedSubagentReportTarget {
  return {
    reportId: report.id,
    streamItemId: report.streamItemId,
    threadEntryId: report.threadEntryId,
    sourceServerId: report.sourceServerId,
    sourceAgentId: report.sourceAgentId,
    sourceMessageId: report.sourceMessageId,
  };
}

/**
 * Single request owner for pending topic-report jump highlights. Every pending highlight is bound
 * to the monotonic `requestId` returned by `requestScrollToTopic` so cancelled, superseded, or
 * failed jumps can NEVER consume or clobber a newer request's highlight.
 */
export function registerPendingTopicReportHighlight(
  scopeKey: string,
  requestId: number,
  target: HighlightedSubagentReportTarget,
): void {
  useSubagentReportsStore.getState().setPendingHighlight(scopeKey, { ...target, requestId });
}

export function consumePendingTopicReportHighlight(
  scopeKey: string,
  requestId: number,
  matches?: (pending: HighlightedSubagentReportTarget) => boolean,
): HighlightedSubagentReportTarget | null {
  const store = useSubagentReportsStore.getState();
  const pending = store.pendingHighlightByScope[scopeKey];
  if (!pending || pending.requestId !== requestId) return null;
  if (matches && !matches(pending)) return null;
  return store.consumePendingHighlight(scopeKey);
}

export function cancelPendingTopicReportHighlight(scopeKey: string, requestId?: number): void {
  const store = useSubagentReportsStore.getState();
  const pending = store.pendingHighlightByScope[scopeKey];
  if (!pending) return;
  if (requestId !== undefined && pending.requestId !== requestId) return;
  store.setPendingHighlight(scopeKey, null);
}

function collectSenderAddresses(
  serverId: string,
  items: readonly StreamItem[],
  threadEntries: readonly TopicThreadEntry[],
): SenderAddress[] {
  const seen = new Set<string>();
  const result: SenderAddress[] = [];
  const push = (senderServerId: string, senderAgentId: string) => {
    if (!senderAgentId) return;
    const key = JSON.stringify([senderServerId, senderAgentId]);
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ serverId: senderServerId, agentId: senderAgentId });
  };
  for (const item of items) {
    const message = getAgentMessage(item);
    if (!message?.reportKind) continue;
    push(message.sender.serverId ?? serverId, message.sender.id);
  }
  for (const entry of threadEntries) {
    if (entry.origin !== "subagent_report" || !entry.reportKind || !entry.authorAgentId) continue;
    push(entry.sourceServerId ?? serverId, entry.authorAgentId);
  }
  return result;
}

function resolveAgentCreatedAtMs(createdAt: Date | string | undefined): number | null {
  if (createdAt instanceof Date) {
    const ms = createdAt.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof createdAt === "string") {
    const ms = Date.parse(createdAt);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function resolveEffectiveThreadEntries(
  isActiveFeature: boolean,
  workspaceHasTopic: boolean,
  externalThreadEntries: readonly TopicThreadEntry[] | undefined,
  fetchedEntries: readonly TopicThreadEntry[],
): readonly TopicThreadEntry[] {
  if (!isActiveFeature || !workspaceHasTopic) return [];
  return externalThreadEntries ?? fetchedEntries;
}

function hasReportInGroups(groups: readonly SubagentReportGroup[], reportId: string): boolean {
  return groups.some((group) => group.items.some((item) => item.id === reportId));
}

function filterScopedReportIds(
  candidateIds: readonly string[],
  validReportIds: ReadonlySet<string>,
): string[] {
  const result: string[] = [];
  for (const reportId of candidateIds) {
    if (validReportIds.has(reportId) && !result.includes(reportId)) {
      result.push(reportId);
    }
  }
  return result;
}

function isIntentStillEligibleForRecovery(scopeKey: string, intentKey: string): boolean {
  const store = useSubagentReportsStore.getState();
  if ((store.inFlightReportReplies[intentKey] ?? 0) > 0) return false;
  return (
    store.pendingReportRepliesByScope[scopeKey]?.some(
      (entry) => buildPendingReportReplyKey(scopeKey, entry) === intentKey,
    ) ?? false
  );
}

function startPendingReportReplyRunner(input: {
  scopeKey: string;
  intent: PendingReportReplyIntent;
  intentKey: string;
  outcomeClient: ReportReplyOutcomeQueryClient;
  runners: Map<string, { cancel: () => void }>;
}): { cancel: () => void } {
  const { scopeKey, intent, intentKey, outcomeClient, runners } = input;
  let cancelled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const cancel = () => {
    cancelled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const finish = () => {
    cancel();
    if (runners.get(intentKey)?.cancel === cancel) {
      runners.delete(intentKey);
    }
  };

  const runAttempt = async (retryIndex: number) => {
    if (cancelled) return;
    if (!isIntentStillEligibleForRecovery(scopeKey, intentKey)) {
      finish();
      return;
    }
    let outcome: AgentReportReplyOutcome;
    try {
      outcome = await outcomeClient.getAgentReportReplyOutcome!(
        intent.targetAgentId,
        intent.clientMessageId,
        intent.reportId,
        intent.attemptId,
      );
    } catch {
      outcome = "unknown";
    }
    if (cancelled) return;
    if (!isIntentStillEligibleForRecovery(scopeKey, intentKey)) {
      finish();
      return;
    }
    if (outcome === "accepted") {
      useSubagentReportsStore.getState().resolvePendingReportReply(scopeKey, intent);
      getHostRuntimeStore().removeConfirmedUncertainQueuedReply(intent);
      finish();
      return;
    }
    const delayMs =
      REPORT_REPLY_RECOVERY_BACKOFF_MS[
        Math.min(retryIndex, REPORT_REPLY_RECOVERY_BACKOFF_MS.length - 1)
      ]!;
    timerId = setTimeout(() => {
      timerId = null;
      void runAttempt(retryIndex + 1);
    }, delayMs);
  };

  void runAttempt(0);
  return { cancel };
}

function usePendingReportReplyRecovery(input: {
  isActiveFeature: boolean;
  serverId: string;
  scopeKey: string;
}): void {
  const { isActiveFeature, serverId, scopeKey } = input;
  const hostSnapshot = useHostRuntimeSnapshot(serverId);
  const pendingReplies = useSubagentReportsStore((state) =>
    isActiveFeature ? state.pendingReportRepliesByScope[scopeKey] : undefined,
  );
  const inFlightReportReplies = useSubagentReportsStore((state) =>
    isActiveFeature ? state.inFlightReportReplies : undefined,
  );

  const runnersRef = useRef<Map<string, { cancel: () => void }>>(new Map());

  const onlineClient =
    isActiveFeature && hostSnapshot?.connectionStatus === "online" ? hostSnapshot.client : null;
  const connectionKey = onlineClient
    ? `${getClientInstanceId(onlineClient)}:${hostSnapshot?.clientGeneration ?? 0}:${hostSnapshot?.connectionEpoch ?? 0}`
    : null;

  useEffect(() => {
    const runners = runnersRef.current;
    return () => {
      for (const runner of runners.values()) runner.cancel();
      runners.clear();
    };
  }, [connectionKey, isActiveFeature, onlineClient, scopeKey]);

  useEffect(() => {
    const runners = runnersRef.current;
    const cancelAll = () => {
      for (const runner of runners.values()) runner.cancel();
      runners.clear();
    };
    if (!isActiveFeature || !onlineClient || !connectionKey || !pendingReplies?.length) {
      cancelAll();
      return;
    }
    const outcomeClient = onlineClient as ReportReplyOutcomeQueryClient;
    if (
      outcomeClient.supportsAgentReportReplyReceipt?.() === false ||
      typeof outcomeClient.getAgentReportReplyOutcome !== "function"
    ) {
      cancelAll();
      return;
    }

    const activeIntentKeys = new Set<string>();
    for (const intent of pendingReplies) {
      const intentKey = buildPendingReportReplyKey(scopeKey, intent);
      if ((inFlightReportReplies?.[intentKey] ?? 0) > 0) {
        runners.get(intentKey)?.cancel();
        runners.delete(intentKey);
        continue;
      }
      activeIntentKeys.add(intentKey);
    }

    for (const [runningKey, runner] of runners.entries()) {
      if (!activeIntentKeys.has(runningKey)) {
        runner.cancel();
        runners.delete(runningKey);
      }
    }

    for (const intent of pendingReplies) {
      const intentKey = buildPendingReportReplyKey(scopeKey, intent);
      if (!activeIntentKeys.has(intentKey) || runners.has(intentKey)) continue;
      const runner = startPendingReportReplyRunner({
        scopeKey,
        intent,
        intentKey,
        outcomeClient,
        runners,
      });
      runners.set(intentKey, runner);
    }
  }, [
    connectionKey,
    inFlightReportReplies,
    isActiveFeature,
    onlineClient,
    pendingReplies,
    scopeKey,
  ]);
}

function useSubagentReportHighlight(scopeKey: string) {
  const [highlightedTarget, setHighlightedTarget] =
    useState<HighlightedSubagentReportTarget | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHighlight = useCallback(() => {
    setHighlightedTarget(null);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearHighlight();
  }, [clearHighlight, scopeKey]);

  useEffect(() => clearHighlight, [clearHighlight]);

  const triggerLandedHighlight = useCallback((target: HighlightedSubagentReportTarget) => {
    setHighlightedTarget(target);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setHighlightedTarget(null);
      timerRef.current = null;
    }, JUMP_HIGHLIGHT_DURATION_MS);
  }, []);

  return { highlightedTarget, triggerLandedHighlight, clearHighlight };
}

function resolveDockedRailLayout(input: {
  isActiveFeature: boolean;
  totalCount: number;
  panelWidth: number;
  contentMaxWidth: number | undefined;
  outlineInset: number;
  isCompact: boolean;
  isNative: boolean;
  railCollapsed: boolean;
}) {
  const hasReports = input.totalCount > 0;
  const canDockRail = canDockSubagentReportRail({
    panelWidth: input.panelWidth,
    contentMaxWidth: input.contentMaxWidth,
    outlineInset: input.outlineInset,
    isCompact: input.isCompact,
    isNative: input.isNative,
  });
  const canDockWideRail = input.isActiveFeature && canDockRail && hasReports;
  const isWideRailDocked = canDockWideRail && !input.railCollapsed;
  const railWidth = resolveSubagentReportRailWidth(input.panelWidth, input.outlineInset);
  return {
    canDockWideRail,
    isWideRailDocked,
    railWidth,
    railLeft: isWideRailDocked ? resolveSubagentReportRailLeft(input.outlineInset) : 0,
    railEnd: isWideRailDocked ? resolveSubagentReportRailEnd(input.outlineInset, railWidth) : 0,
    effectiveLeftInset: resolveSubagentReportRailInset({
      docked: isWideRailDocked,
      hasReports,
      outlineInset: input.outlineInset,
      panelWidth: input.panelWidth,
    }),
  };
}

/**
 * Measures the host pane width synchronously on web mount and across resizes without triggering
 * layout churn when retained tabs hide (`display: none` -> 0px). Returns `0` on native or when
 * disabled.
 */
export function useMeasuredPanelWidth(
  containerRef: RefObject<View | null>,
  enabled = true,
): number {
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    if (!isWeb || !enabled) return;
    const node = containerRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.getBoundingClientRect !== "function") return;

    const update = (nextWidth: number) => {
      // Retained inactive tabs sit under `display: none` and report 0; ignore them.
      if (!(nextWidth > 0)) return;
      const rounded = Math.round(nextWidth);
      setWidth((current) => (current === rounded ? current : rounded));
    };

    update(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const measured =
        entries[entries.length - 1]?.contentRect.width ?? node.getBoundingClientRect().width;
      update(measured);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [containerRef, enabled]);

  return isWeb && enabled ? width : 0;
}

export interface SubagentReportsCapabilityInput {
  enabled: boolean;
  serverId: string | null | undefined;
  workspaceId: string | null | undefined;
  mainAgentId: string | null | undefined;
}

export function resolveSubagentReportDirectoryEnabled(
  input: SubagentReportsCapabilityInput & {
    supportsSubagentReportKinds: boolean;
    supportsWorkspaceTopicReadEntries?: boolean;
  },
): boolean {
  return (
    input.enabled &&
    Boolean(input.serverId && input.workspaceId && input.mainAgentId) &&
    (input.supportsSubagentReportKinds || Boolean(input.supportsWorkspaceTopicReadEntries))
  );
}

/**
 * Single capability gate shared by the subagent report directory and Main Control's raw-report
 * stream hiding policy. Legacy hosts that do not advertise `subagentReportKinds` or
 * `workspaceTopicReadEntries` keep the directory disabled AND keep raw reports visible.
 */
export function useSubagentReportsDirectoryEnabled(input: SubagentReportsCapabilityInput): boolean {
  // COMPAT(subagentReportKinds): added after v0.17.4, remove gate after 2027-06-03.
  const supportsSubagentReportKinds = useHostFeature(input.serverId, "subagentReportKinds");
  // COMPAT(workspaceTopicReadEntries): added in v0.18.0, remove gate after 2027-06-01.
  const supportsWorkspaceTopicReadEntries = useHostFeature(
    input.serverId,
    "workspaceTopicReadEntries",
  );
  return resolveSubagentReportDirectoryEnabled({
    ...input,
    supportsSubagentReportKinds,
    supportsWorkspaceTopicReadEntries,
  });
}

function collectScopedSenderAddresses(input: {
  isActiveFeature: boolean;
  serverId: string;
  mainAgentId: string;
  items: readonly StreamItem[];
  threadEntries: readonly TopicThreadEntry[];
  hasMainOutputs: boolean;
}): SenderAddress[] {
  if (!input.isActiveFeature) return [];
  const addresses = collectSenderAddresses(input.serverId, input.items, input.threadEntries);
  if (
    input.hasMainOutputs &&
    input.mainAgentId &&
    !addresses.some(
      (address) => address.serverId === input.serverId && address.agentId === input.mainAgentId,
    )
  ) {
    addresses.push({ serverId: input.serverId, agentId: input.mainAgentId });
  }
  return addresses;
}

function useAuthoritativeTopicReadActions(input: {
  isActiveFeature: boolean;
  canResolveConfirmation: boolean;
  unreadCount: number;
  scopeKey: string;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  entriesSupported: boolean;
  snapshot: ReturnType<typeof useWorkspaceTopicReadState>["snapshot"];
}) {
  const {
    isActiveFeature,
    canResolveConfirmation,
    unreadCount,
    scopeKey,
    serverId,
    workspaceId,
    mainAgentId,
    entriesSupported,
    snapshot,
  } = input;
  const queryClient = useQueryClient();
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const entriesSupportedRef = useRef(entriesSupported);
  entriesSupportedRef.current = entriesSupported;

  const [isMarkingAllRead, setIsMarkingAllRead] = useState(false);
  const markAllInFlightRef = useRef(false);
  useEffect(() => {
    markAllInFlightRef.current = false;
    setIsMarkingAllRead(false);
  }, [scopeKey]);

  const markReadEntry = useCallback(
    async (entryId: string, epochOverride?: string | null): Promise<boolean> => {
      if (!isActiveFeature || !entriesSupportedRef.current) return false;
      const summary = snapshotRef.current?.summary;
      if (!summary || !summary.unreadEntryIds.includes(entryId)) return false;
      const epoch = epochOverride !== undefined ? epochOverride : summary.epoch;
      try {
        return await markWorkspaceTopicReadEntryOnHost({
          queryClient,
          serverId,
          workspaceId,
          mainAgentId,
          entryId,
          epoch,
        });
      } catch {
        return false;
      }
    },
    [isActiveFeature, mainAgentId, queryClient, serverId, workspaceId],
  );

  const handleMarkAllRead = useCallback(async (): Promise<boolean> => {
    if (
      !isActiveFeature ||
      !entriesSupportedRef.current ||
      unreadCount === 0 ||
      markAllInFlightRef.current
    ) {
      return false;
    }
    const currentSnapshot = snapshotRef.current;
    const summary = currentSnapshot?.summary;
    if (!currentSnapshot || !summary || summary.unreadEntryIds.length === 0) {
      return false;
    }
    markAllInFlightRef.current = true;
    setIsMarkingAllRead(true);
    try {
      return await markAllWorkspaceTopicReadEntriesOnHost({
        queryClient,
        serverId,
        workspaceId,
        mainAgentId,
        epoch: summary.epoch,
        observedRevision: currentSnapshot.revision,
      });
    } catch {
      return false;
    } finally {
      markAllInFlightRef.current = false;
      setIsMarkingAllRead(false);
    }
  }, [isActiveFeature, mainAgentId, queryClient, serverId, unreadCount, workspaceId]);

  const resolveConfirmation = useCallback(
    async (entryId: string): Promise<boolean> => {
      try {
        return await resolveWorkspaceTopicConfirmationOnHost({
          queryClient,
          serverId,
          workspaceId,
          mainAgentId,
          entryId,
        });
      } catch {
        return false;
      }
    },
    [mainAgentId, queryClient, serverId, workspaceId],
  );

  return {
    isMarkingAllRead,
    markReadEntry,
    handleMarkAllRead,
    resolveConfirmation: canResolveConfirmation ? resolveConfirmation : undefined,
  };
}

function useProjectedSubagentReports(input: {
  isActiveFeature: boolean;
  serverId: string;
  mainAgentId: string;
  scopeKey: string;
  items: readonly StreamItem[];
  threadEntries: readonly TopicThreadEntry[];
  topicReadSummary: WorkspaceTopicReadSummary | null;
  timelineEpoch: string | null | undefined;
  fallbackSenderTitle: string;
  fallbackMainControlTitle: string;
}): SubagentReportEntry[] {
  const {
    isActiveFeature,
    serverId,
    mainAgentId,
    scopeKey,
    items,
    threadEntries,
    topicReadSummary,
    timelineEpoch,
    fallbackSenderTitle,
    fallbackMainControlTitle,
  } = input;

  const readReportIds = useSubagentReportsStore((state) =>
    isActiveFeature ? state.readReportIdsByScope[scopeKey] : undefined,
  );
  const resolvedReportIds = useSubagentReportsStore((state) =>
    isActiveFeature ? state.resolvedReportIdsByScope[scopeKey] : undefined,
  );

  const hasMainOutputs = Boolean(topicReadSummary && topicReadSummary.entries.length > 0);
  const senderAddresses = useMemo(
    () =>
      collectScopedSenderAddresses({
        isActiveFeature,
        serverId,
        mainAgentId,
        items,
        threadEntries,
        hasMainOutputs,
      }),
    [hasMainOutputs, isActiveFeature, items, mainAgentId, serverId, threadEntries],
  );

  const senderAgents = useSessionStore(
    useShallow((state) =>
      senderAddresses.map(({ serverId: targetServerId, agentId }) => {
        const session = state.sessions[targetServerId];
        return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      }),
    ),
  );

  const senderMetaMap = useMemo(() => {
    const map = new Map<string, SubagentReportAgentMeta>();
    for (let index = 0; index < senderAddresses.length; index += 1) {
      const address = senderAddresses[index]!;
      const agent = senderAgents[index];
      if (!agent) continue;
      map.set(JSON.stringify([address.serverId, address.agentId]), {
        title: agent.title ?? null,
        createdAtMs: resolveAgentCreatedAtMs(agent.createdAt),
      });
    }
    return map;
  }, [senderAddresses, senderAgents]);

  return useMemo(() => {
    if (!isActiveFeature) return [];
    return projectSubagentReports({
      serverId,
      mainAgentId,
      items,
      threadEntries,
      topicReadSummary,
      timelineEpoch,
      readReportIds,
      resolvedReportIds,
      readAgentMeta: (targetServerId, targetAgentId) =>
        senderMetaMap.get(JSON.stringify([targetServerId, targetAgentId])),
      fallbackSenderTitle,
      fallbackMainControlTitle,
    });
  }, [
    fallbackMainControlTitle,
    fallbackSenderTitle,
    isActiveFeature,
    items,
    mainAgentId,
    readReportIds,
    resolvedReportIds,
    senderMetaMap,
    serverId,
    threadEntries,
    timelineEpoch,
    topicReadSummary,
  ]);
}

function useSubagentReportSummarySync(input: {
  isActiveFeature: boolean;
  scopeKey: string;
  totalCount: number;
  warningCount: number;
  unreadCount: number;
  isWideRailDocked: boolean;
  canDockWideRail: boolean;
}) {
  const {
    isActiveFeature,
    scopeKey,
    totalCount,
    warningCount,
    unreadCount,
    isWideRailDocked,
    canDockWideRail,
  } = input;
  const storePublishSummary = useSubagentReportsStore((state) => state.publishSummary);
  const storeClearSummary = useSubagentReportsStore((state) => state.clearSummary);

  useEffect(() => {
    if (!isActiveFeature) {
      storeClearSummary(scopeKey);
      return;
    }
    storePublishSummary(scopeKey, {
      totalCount,
      warningCount,
      unreadCount,
      isWideRailDocked,
      canDockWideRail,
    });
  }, [
    canDockWideRail,
    isActiveFeature,
    isWideRailDocked,
    scopeKey,
    storeClearSummary,
    storePublishSummary,
    totalCount,
    unreadCount,
    warningCount,
  ]);

  useEffect(() => {
    return () => {
      storeClearSummary(scopeKey);
    };
  }, [scopeKey, storeClearSummary]);
}

function useSubagentReportDrawerAutoClose(input: {
  scopeKey: string;
  canShowDrawer: boolean;
  drawerOpen: boolean;
}) {
  const { scopeKey, canShowDrawer, drawerOpen } = input;
  const storeSetDrawerOpen = useSubagentReportsStore((state) => state.setDrawerOpen);

  useLayoutEffect(() => {
    if (!canShowDrawer && drawerOpen) {
      storeSetDrawerOpen(scopeKey, false);
    }
  }, [canShowDrawer, drawerOpen, scopeKey, storeSetDrawerOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    return subscribeAppActiveFocus((focused) => {
      if (!focused) {
        useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
      }
    });
  }, [drawerOpen, scopeKey]);

  useEffect(() => {
    return () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
    };
  }, [scopeKey]);
}

function useJumpSelectionLifecycle(input: {
  scopeKey: string;
  isActiveFeature: boolean;
  isRetainedPanelActive: boolean;
  isActivelyFocused: boolean;
}) {
  const { scopeKey, isActiveFeature, isRetainedPanelActive, isActivelyFocused } = input;
  const jumpSelectionSeqRef = useRef(0);
  const jumpLockUntilRef = useRef(0);
  const lastObservedReportIdRef = useRef<string | null>(null);

  useEffect(() => {
    jumpSelectionSeqRef.current += 1;
    lastObservedReportIdRef.current = null;
  }, [scopeKey]);

  useEffect(() => {
    if (!isActivelyFocused) {
      jumpSelectionSeqRef.current += 1;
    }
  }, [isActivelyFocused]);

  useEffect(() => {
    return subscribeAppActiveFocus((focused) => {
      if (!focused) {
        jumpSelectionSeqRef.current += 1;
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      jumpSelectionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!isActiveFeature || !isRetainedPanelActive) {
      lastObservedReportIdRef.current = null;
    }
  }, [isActiveFeature, isRetainedPanelActive]);

  return {
    jumpSelectionSeqRef,
    jumpLockUntilRef,
    lastObservedReportIdRef,
  };
}

function useSubagentReportSelectionAndSpy(input: {
  scopeKey: string;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  isActiveFeature: boolean;
  isRetainedPanelActive: boolean;
  isPaneFocused: boolean;
  isActivelyFocused: boolean;
  drawerOpen: boolean;
  parentTabId?: string;
  reports: readonly SubagentReportEntry[];
  groups: readonly SubagentReportGroup[];
  onFocusPane?: () => void;
  onJumpToReport: UseSubagentReportsControllerInput["onJumpToReport"];
  onReportLanded?: UseSubagentReportsControllerInput["onReportLanded"];
  markReadEntry: (entryId: string) => Promise<boolean>;
  showSavedSummary: (preview: string) => void;
  clearHighlight: () => void;
  triggerLandedHighlight: (target: HighlightedSubagentReportTarget) => void;
}) {
  const {
    scopeKey,
    serverId,
    workspaceId,
    mainAgentId,
    isActiveFeature,
    isRetainedPanelActive,
    isPaneFocused,
    isActivelyFocused,
    drawerOpen,
    parentTabId,
    reports,
    groups,
    onFocusPane,
    onJumpToReport,
    onReportLanded,
    markReadEntry,
    showSavedSummary,
    clearHighlight,
    triggerLandedHighlight,
  } = input;

  const storeSetActiveReportId = useSubagentReportsStore((state) => state.setActiveReportId);
  const storeSetDrawerOpen = useSubagentReportsStore((state) => state.setDrawerOpen);
  const storeMarkReportRead = useSubagentReportsStore((state) => state.markReportRead);

  const isActivelyFocusedRef = useRef(isActivelyFocused);
  isActivelyFocusedRef.current = isActivelyFocused;
  const { jumpSelectionSeqRef, jumpLockUntilRef, lastObservedReportIdRef } =
    useJumpSelectionLifecycle({
      scopeKey,
      isActiveFeature,
      isRetainedPanelActive,
      isActivelyFocused,
    });

  const triggerJump = useStableEvent(onJumpToReport);
  const triggerFocusPane = useStableEvent(() => {
    onFocusPane?.();
  });
  const notifyReportLanded = useStableEvent(
    (report: SubagentReportEntry, landing?: SubagentReportJumpLanding) => {
      onReportLanded?.(report, landing);
    },
  );
  const hasFocusPaneHandler = Boolean(onFocusPane);

  const handleSelectReport = useCallback(
    (report: SubagentReportEntry) => {
      if (!isActiveFeature || !isRetainedPanelActive || !getIsAppActivelyFocused()) {
        return;
      }
      if (!isPaneFocused) {
        if (!hasFocusPaneHandler) {
          return;
        }
        triggerFocusPane();
      }
      const selectionSeq = jumpSelectionSeqRef.current + 1;
      jumpSelectionSeqRef.current = selectionSeq;
      const isMember = hasReportInGroups(groups, report.id);
      clearHighlight();
      let closeDrawerOnLanding = false;

      const isCurrentSelection = () =>
        jumpSelectionSeqRef.current === selectionSeq &&
        isActivelyFocusedRef.current &&
        getIsAppActivelyFocused();

      const initiated = triggerJump(
        report,
        (landing) => {
          if (!isCurrentSelection()) return;
          if (landing?.markRead !== false) {
            if (report.readEntryId) {
              void markReadEntry(report.readEntryId);
            } else if (report.hasWarning) {
              storeMarkReportRead(scopeKey, report.id);
            }
          }
          if (closeDrawerOnLanding) storeSetDrawerOpen(scopeKey, false);
          if (landing?.highlightTarget !== null) {
            triggerLandedHighlight(
              landing?.highlightTarget ?? buildHighlightTargetForReport(report),
            );
          }
          notifyReportLanded(report, landing);
        },
        () => {
          if (!report.savedPreview || !report.readEntryId || !isCurrentSelection()) {
            return false;
          }
          storeSetDrawerOpen(scopeKey, false);
          showSavedSummary(report.savedPreview);
          void markReadEntry(report.readEntryId);
          return true;
        },
      );
      closeDrawerOnLanding = initiated === "pending";

      if (initiated === false) {
        return;
      }

      jumpLockUntilRef.current = Date.now() + SCROLL_SPY_LOCK_AFTER_JUMP_MS;
      lastObservedReportIdRef.current = report.id;

      if (isMember) {
        storeSetActiveReportId(scopeKey, report.id);
      }

      if (drawerOpen && !closeDrawerOnLanding) {
        storeSetDrawerOpen(scopeKey, false);
      }
    },
    [
      clearHighlight,
      drawerOpen,
      groups,
      hasFocusPaneHandler,
      isActiveFeature,
      isPaneFocused,
      isRetainedPanelActive,
      jumpLockUntilRef,
      jumpSelectionSeqRef,
      lastObservedReportIdRef,
      markReadEntry,
      notifyReportLanded,
      scopeKey,
      showSavedSummary,
      storeMarkReportRead,
      storeSetActiveReportId,
      storeSetDrawerOpen,
      triggerFocusPane,
      triggerJump,
      triggerLandedHighlight,
    ],
  );

  const handleOpenSubagent = useCallback(
    (report: SubagentReportEntry) => {
      if (report.entrySource === "main_output" || !report.sourceAgentId) return;
      if (drawerOpen) {
        storeSetDrawerOpen(scopeKey, false);
      }
      openSubagentFromTopic({
        serverId,
        workspaceId,
        targetServerId: report.sourceServerId,
        targetAgentId: report.sourceAgentId,
        mainAgentId,
        topicKey: report.topicKey,
        taskId: report.taskId,
        rootMessageId: report.rootMessageId,
        promptPreview: report.title,
        parentTabId,
        location: "main",
      });
    },
    [drawerOpen, mainAgentId, parentTabId, scopeKey, serverId, storeSetDrawerOpen, workspaceId],
  );

  const reportVisibleReportIds = useStableEvent((candidateReportIds: readonly string[]) => {
    if (!isActiveFeature || !isRetainedPanelActive) {
      return;
    }

    const validReportIds = new Set(reports.map((report) => report.id));
    const scopedVisible = filterScopedReportIds(candidateReportIds, validReportIds);

    if (Date.now() < jumpLockUntilRef.current) return;

    const firstVisibleInDirectory =
      scopedVisible.find((reportId) => hasReportInGroups(groups, reportId)) ?? null;

    // Right-side scroll updates row highlight only and NEVER hijacks manual Tab or page selection.
    if (firstVisibleInDirectory === lastObservedReportIdRef.current) return;
    lastObservedReportIdRef.current = firstVisibleInDirectory;

    if (!firstVisibleInDirectory) return;
    storeSetActiveReportId(scopeKey, firstVisibleInDirectory);
  });

  return {
    handleSelectReport,
    handleOpenSubagent,
    reportVisibleReportIds,
  };
}

function useSubagentReportDataModel(input: {
  isActiveFeature: boolean;
  isMainControl: boolean;
  readOnly: boolean;
  isRetainedPanelActive: boolean;
  workspaceHasTopic: boolean;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  scopeKey: string;
  items: readonly StreamItem[];
  timelineEpoch?: string | null;
  externalThreadEntries: readonly TopicThreadEntry[] | undefined;
  sortBy: SubagentReportSortMode;
  fallbackSenderTitle: string;
  fallbackMainControlTitle: string;
}) {
  const {
    isActiveFeature,
    isMainControl,
    readOnly,
    isRetainedPanelActive,
    workspaceHasTopic,
    serverId,
    workspaceId,
    mainAgentId,
    scopeKey,
    items,
    timelineEpoch,
    externalThreadEntries,
    sortBy,
    fallbackSenderTitle,
    fallbackMainControlTitle,
  } = input;

  const shouldObserveTopicRead = isActiveFeature && workspaceHasTopic;
  const topicReadState = useWorkspaceTopicReadState(
    serverId,
    workspaceId,
    shouldObserveTopicRead ? mainAgentId : null,
    shouldObserveTopicRead && isRetainedPanelActive,
  );
  const topicReadSummary = topicReadState.entriesSupported
    ? (topicReadState.snapshot?.summary ?? null)
    : null;
  const shouldFetchTopicData =
    isActiveFeature && workspaceHasTopic && externalThreadEntries === undefined;
  const fetchedEntries = useWorkspaceTopicEntries(
    serverId,
    workspaceId,
    shouldFetchTopicData ? mainAgentId : null,
    shouldFetchTopicData && isRetainedPanelActive,
  );

  const threadEntries = useMemo(
    () =>
      resolveEffectiveThreadEntries(
        isActiveFeature,
        workspaceHasTopic,
        externalThreadEntries,
        fetchedEntries.entries,
      ),
    [externalThreadEntries, fetchedEntries.entries, isActiveFeature, workspaceHasTopic],
  );

  const reports = useProjectedSubagentReports({
    isActiveFeature,
    serverId,
    mainAgentId,
    scopeKey,
    items,
    threadEntries,
    topicReadSummary,
    timelineEpoch,
    fallbackSenderTitle,
    fallbackMainControlTitle,
  });

  const mainOutputOnly = isMainControl && topicReadState.entriesSupported;
  const groups = useMemo(
    () => (isActiveFeature ? buildSortedReportGroups(reports, sortBy, mainOutputOnly) : []),
    [isActiveFeature, mainOutputOnly, reports, sortBy],
  );
  const totalCount = useMemo(
    () => groups.reduce((acc, group) => acc + group.items.length, 0),
    [groups],
  );
  const warningCount = useMemo(
    () => groups.reduce((acc, group) => acc + group.warningCount, 0),
    [groups],
  );
  const unreadCount = useMemo(
    () => groups.reduce((acc, group) => acc + group.unreadCount, 0),
    [groups],
  );
  // COMPAT(workspaceTopicResolveConfirmation): added after v0.18.0, remove gate after 2027-06-08.
  const supportsResolveConfirmation = useHostFeature(serverId, "workspaceTopicResolveConfirmation");
  const actions = useAuthoritativeTopicReadActions({
    isActiveFeature,
    canResolveConfirmation:
      isActiveFeature && isMainControl && !readOnly && supportsResolveConfirmation,
    unreadCount,
    scopeKey,
    serverId,
    workspaceId,
    mainAgentId,
    entriesSupported: topicReadState.entriesSupported,
    snapshot: topicReadState.snapshot,
  });

  return {
    isLoadingThreadEntries: shouldFetchTopicData && fetchedEntries.isLoading,
    entriesSupported: topicReadState.entriesSupported,
    topicReadSummary,
    reports,
    groups,
    totalCount,
    warningCount,
    unreadCount,
    canMarkAllRead: Boolean(
      isActiveFeature && topicReadState.entriesSupported && topicReadSummary !== null,
    ),
    ...actions,
  };
}

/**
 * Controller core that consumes an already-resolved capability gate (`input.enabled`) so
 * `AgentStreamView` reads `useHostFeature(..., "subagentReportKinds")` once and passes the result
 * down without re-reading the feature flag in lower layers.
 */
export function useResolvedSubagentReportsController(
  input: UseSubagentReportsControllerInput,
): SubagentReportsController {
  const {
    enabled,
    isMainControl = false,
    readOnly = false,
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic,
    isPaneFocused,
    onFocusPane,
    items,
    timelineEpoch,
    threadEntries: externalThreadEntries,
    panelWidth = 0,
    contentMaxWidth,
    outlineInset = 0,
    onJumpToReport,
    onReportLanded,
  } = input;

  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);
  const isCompact = useIsCompactFormFactor();
  const isRetainedPanelActive = useRetainedPanelActive();
  const isAppActivelyFocused = useAppActivelyFocused();
  const paneContext = useOptionalPaneContext();

  const isActiveFeature = Boolean(enabled && serverId && workspaceId && mainAgentId);

  const scopeKey = useMemo(
    () => buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId }),
    [mainAgentId, serverId, workspaceId],
  );

  usePendingReportReplyRecovery({
    isActiveFeature: isActiveFeature && isRetainedPanelActive,
    serverId,
    scopeKey,
  });

  const scopeState = useSubagentReportsStore(
    (state) => state.scopes[scopeKey] ?? DEFAULT_SUBAGENT_REPORT_SCOPE_STATE,
  );
  const storeSetSortBy = useSubagentReportsStore((state) => state.setSortBy);
  const storeSetGroupPage = useSubagentReportsStore((state) => state.setGroupPage);
  const storeToggleGroupCollapsed = useSubagentReportsStore((state) => state.toggleGroupCollapsed);
  const storeSetDrawerOpen = useSubagentReportsStore((state) => state.setDrawerOpen);
  const storeMarkReportRead = useSubagentReportsStore((state) => state.markReportRead);

  const {
    isLoadingThreadEntries,
    entriesSupported,
    topicReadSummary,
    reports,
    groups,
    totalCount,
    warningCount,
    unreadCount,
    canMarkAllRead,
    isMarkingAllRead,
    markReadEntry,
    handleMarkAllRead,
    resolveConfirmation,
  } = useSubagentReportDataModel({
    isActiveFeature,
    isMainControl,
    readOnly,
    isRetainedPanelActive,
    workspaceHasTopic,
    serverId,
    workspaceId,
    mainAgentId,
    scopeKey,
    items,
    timelineEpoch,
    externalThreadEntries,
    sortBy: scopeState.sortBy,
    fallbackSenderTitle: copy.fallbackSenderTitle,
    fallbackMainControlTitle: copy.mainControlTitle,
  });

  const { canDockWideRail, isWideRailDocked, railWidth, railLeft, railEnd, effectiveLeftInset } =
    resolveDockedRailLayout({
      isActiveFeature,
      totalCount,
      panelWidth,
      contentMaxWidth,
      outlineInset,
      isCompact,
      isNative,
      railCollapsed: scopeState.railCollapsed,
    });

  // Publish summary for the workspace tab toggle and overflow menu (`⋯`) without duplicating projection there.
  useSubagentReportSummarySync({
    isActiveFeature,
    scopeKey,
    totalCount,
    warningCount,
    unreadCount,
    isWideRailDocked,
    canDockWideRail,
  });

  // Global Portal/Modal drawer MUST close immediately and stay closed whenever the panel leaves
  // active/focused foreground state (workspace/tab switch, pane blur, app/window/Android blur)
  // or widens enough to support the on-demand wide rail (`canDockWideRail`).
  const isActivelyFocused =
    isActiveFeature && isRetainedPanelActive && isPaneFocused && isAppActivelyFocused;
  const canShowDrawer = isActivelyFocused && totalCount > 0 && !canDockWideRail;

  useSubagentReportDrawerAutoClose({
    scopeKey,
    canShowDrawer,
    drawerOpen: scopeState.drawerOpen,
  });

  const { highlightedTarget, triggerLandedHighlight, clearHighlight } =
    useSubagentReportHighlight(scopeKey);

  const [savedSummary, setSavedSummary] = useState<string | null>(null);
  const closeSavedSummary = useCallback(() => setSavedSummary(null), []);
  useEffect(() => {
    closeSavedSummary();
  }, [closeSavedSummary, isActivelyFocused, scopeKey]);

  const setSortBy = useCallback(
    (nextSort: SubagentReportSortMode) => {
      storeSetSortBy(scopeKey, nextSort);
    },
    [scopeKey, storeSetSortBy],
  );

  const toggleGroupCollapsed = useCallback(
    (kind: AgentReportKind) => {
      storeToggleGroupCollapsed(scopeKey, kind);
    },
    [scopeKey, storeToggleGroupCollapsed],
  );

  const setGroupPage = useCallback(
    (kind: AgentReportKind, nextPage: number) => {
      storeSetGroupPage(scopeKey, kind, nextPage);
    },
    [scopeKey, storeSetGroupPage],
  );

  const closeDrawer = useCallback(() => {
    storeSetDrawerOpen(scopeKey, false);
  }, [scopeKey, storeSetDrawerOpen]);

  const acknowledgeReport = useCallback(
    (reportId: string) => {
      storeMarkReportRead(scopeKey, reportId);
    },
    [scopeKey, storeMarkReportRead],
  );

  const { handleSelectReport, handleOpenSubagent, reportVisibleReportIds } =
    useSubagentReportSelectionAndSpy({
      scopeKey,
      serverId,
      workspaceId,
      mainAgentId,
      isActiveFeature,
      isRetainedPanelActive,
      isPaneFocused,
      isActivelyFocused,
      drawerOpen: scopeState.drawerOpen,
      parentTabId: paneContext?.tabId,
      reports,
      groups,
      onFocusPane,
      onJumpToReport,
      onReportLanded,
      markReadEntry,
      showSavedSummary: setSavedSummary,
      clearHighlight,
      triggerLandedHighlight,
    });

  const activeReportId = useMemo(() => {
    if (!isActiveFeature || !scopeState.activeReportId) return null;
    return hasReportInGroups(groups, scopeState.activeReportId) ? scopeState.activeReportId : null;
  }, [groups, isActiveFeature, scopeState.activeReportId]);

  return {
    enabled: isActiveFeature,
    isLoadingThreadEntries,
    entriesSupported,
    topicReadSummary,
    scopeKey,
    reports,
    groups,
    totalCount,
    warningCount,
    unreadCount,
    canMarkAllRead,
    isMarkingAllRead,
    sortBy: scopeState.sortBy,
    groupPages: scopeState.groupPages,
    collapsedGroups: scopeState.collapsedGroups,
    activeReportId,
    highlightedTarget,
    drawerOpen: canShowDrawer && scopeState.drawerOpen,
    canDockWideRail,
    isWideRailDocked,
    railLeft,
    railWidth,
    railEnd,
    effectiveLeftInset,
    setSortBy,
    toggleGroupCollapsed,
    setGroupPage,
    closeDrawer,
    handleSelectReport,
    handleOpenSubagent,
    handleMarkAllRead,
    resolveConfirmation,
    markReadEntry,
    savedSummary: isActivelyFocused ? savedSummary : null,
    closeSavedSummary,
    acknowledgeReport,
    triggerLandedHighlight,
    reportVisibleReportIds,
  };
}

/**
 * Standalone entry point for harnesses/callers that mount the controller outside `AgentStreamView`.
 * Reads `subagentReportKinds` once and delegates to `useResolvedSubagentReportsController`.
 */
export function useSubagentReportsController(
  input: UseSubagentReportsControllerInput,
): SubagentReportsController {
  const isActiveFeature = useSubagentReportsDirectoryEnabled({
    enabled: input.enabled,
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    mainAgentId: input.mainAgentId,
  });
  return useResolvedSubagentReportsController({
    ...input,
    enabled: isActiveFeature,
  });
}

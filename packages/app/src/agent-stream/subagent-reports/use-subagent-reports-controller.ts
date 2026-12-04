import type { AgentReportKind } from "@getpaseo/protocol/agent-message";
import type { TopicThreadEntry } from "@getpaseo/protocol/messages";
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
  /** Override the highlighted target row when the original report row is hidden in the stream. */
  highlightTarget?: HighlightedSubagentReportTarget;
  /**
   * Whether landing should acknowledge/mark the report as read. Set `false` when landing on a
   * shared Main Control conclusion or fallback prompt/topic header so it never impersonates reading
   * the hidden original report.
   */
  markRead?: boolean;
}

export interface UseSubagentReportsControllerInput {
  enabled: boolean;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  workspaceHasTopic: boolean;
  isPaneFocused: boolean;
  /** Activates the owning split pane when a report row is clicked while another split pane is focused. */
  onFocusPane?: () => void;
  items: readonly StreamItem[];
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
  ) => boolean | "pending" | void;
  /** Invoked ONLY after the latest report jump genuinely lands while actively focused. */
  onReportLanded?: (report: SubagentReportEntry, landing?: SubagentReportJumpLanding) => void;
}

export interface SubagentReportsController {
  enabled: boolean;
  isLoadingThreadEntries: boolean;
  scopeKey: string;
  reports: readonly SubagentReportEntry[];
  groups: readonly SubagentReportGroup[];
  totalCount: number;
  warningCount: number;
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
  input: SubagentReportsCapabilityInput & { supportsSubagentReportKinds: boolean },
): boolean {
  return (
    input.enabled &&
    Boolean(input.serverId && input.workspaceId && input.mainAgentId) &&
    input.supportsSubagentReportKinds
  );
}

/**
 * Single capability gate shared by the subagent report directory and Main Control's raw-report
 * stream hiding policy. Legacy hosts that do not advertise `subagentReportKinds` keep the
 * directory disabled AND keep raw reports visible in the linear stream.
 */
export function useSubagentReportsDirectoryEnabled(input: SubagentReportsCapabilityInput): boolean {
  // COMPAT(subagentReportKinds): added after v0.17.4, remove gate after 2027-06-03.
  const supportsSubagentReportKinds = useHostFeature(input.serverId, "subagentReportKinds");
  return resolveSubagentReportDirectoryEnabled({
    ...input,
    supportsSubagentReportKinds,
  });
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
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic,
    isPaneFocused,
    onFocusPane,
    items,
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

  const readReportIds = useSubagentReportsStore((state) =>
    isActiveFeature ? state.readReportIdsByScope[scopeKey] : undefined,
  );
  const resolvedReportIds = useSubagentReportsStore((state) =>
    isActiveFeature ? state.resolvedReportIdsByScope[scopeKey] : undefined,
  );

  const senderAddresses = useMemo(
    () => (isActiveFeature ? collectSenderAddresses(serverId, items, threadEntries) : []),
    [isActiveFeature, items, serverId, threadEntries],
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
      const createdAtMs = resolveAgentCreatedAtMs(agent.createdAt);
      map.set(JSON.stringify([address.serverId, address.agentId]), {
        title: agent.title ?? null,
        createdAtMs,
      });
    }
    return map;
  }, [senderAddresses, senderAgents]);

  const reports = useMemo(() => {
    if (!isActiveFeature) return [];
    return projectSubagentReports({
      serverId,
      items,
      threadEntries,
      readReportIds,
      resolvedReportIds,
      readAgentMeta: (targetServerId, targetAgentId) =>
        senderMetaMap.get(JSON.stringify([targetServerId, targetAgentId])),
      fallbackSenderTitle: copy.fallbackSenderTitle,
    });
  }, [
    copy.fallbackSenderTitle,
    isActiveFeature,
    items,
    readReportIds,
    resolvedReportIds,
    senderMetaMap,
    serverId,
    threadEntries,
  ]);

  const scopeState = useSubagentReportsStore(
    (state) => state.scopes[scopeKey] ?? DEFAULT_SUBAGENT_REPORT_SCOPE_STATE,
  );
  const storeSetSortBy = useSubagentReportsStore((state) => state.setSortBy);
  const storeSetGroupPage = useSubagentReportsStore((state) => state.setGroupPage);
  const storeToggleGroupCollapsed = useSubagentReportsStore((state) => state.toggleGroupCollapsed);
  const storeSetActiveReportId = useSubagentReportsStore((state) => state.setActiveReportId);
  const storeSetDrawerOpen = useSubagentReportsStore((state) => state.setDrawerOpen);
  const storeMarkReportRead = useSubagentReportsStore((state) => state.markReportRead);
  const storePublishSummary = useSubagentReportsStore((state) => state.publishSummary);
  const storeClearSummary = useSubagentReportsStore((state) => state.clearSummary);

  const groups = useMemo(
    () => (isActiveFeature ? buildSortedReportGroups(reports, scopeState.sortBy) : []),
    [isActiveFeature, reports, scopeState.sortBy],
  );

  const totalCount = useMemo(
    () => groups.reduce((acc, group) => acc + group.items.length, 0),
    [groups],
  );
  const warningCount = useMemo(
    () => groups.reduce((acc, group) => acc + group.warningCount, 0),
    [groups],
  );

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
  useEffect(() => {
    if (!isActiveFeature) {
      storeClearSummary(scopeKey);
      return;
    }
    storePublishSummary(scopeKey, {
      totalCount,
      warningCount,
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
    warningCount,
  ]);

  useEffect(() => {
    return () => {
      storeClearSummary(scopeKey);
    };
  }, [scopeKey, storeClearSummary]);

  // Global Portal/Modal drawer MUST close immediately and stay closed whenever the panel leaves
  // active/focused foreground state (workspace/tab switch, pane blur, app/window/Android blur)
  // or widens enough to support the on-demand wide rail (`canDockWideRail`).
  const isActivelyFocused =
    isActiveFeature && isRetainedPanelActive && isPaneFocused && isAppActivelyFocused;
  const isActivelyFocusedRef = useRef(isActivelyFocused);
  isActivelyFocusedRef.current = isActivelyFocused;
  const canShowDrawer = isActivelyFocused && totalCount > 0 && !canDockWideRail;

  useLayoutEffect(() => {
    if (!canShowDrawer && scopeState.drawerOpen) {
      storeSetDrawerOpen(scopeKey, false);
    }
  }, [canShowDrawer, scopeKey, scopeState.drawerOpen, storeSetDrawerOpen]);

  // Permanently close drawer immediately on window/app/Android blur so returning focus never reopens it.
  useEffect(() => {
    if (!scopeState.drawerOpen) return;
    return subscribeAppActiveFocus((focused) => {
      if (!focused) {
        useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
      }
    });
  }, [scopeKey, scopeState.drawerOpen]);

  useEffect(() => {
    return () => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
    };
  }, [scopeKey]);

  const { highlightedTarget, triggerLandedHighlight, clearHighlight } =
    useSubagentReportHighlight(scopeKey);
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

  const acknowledgeReport = useCallback(
    (reportId: string) => {
      storeMarkReportRead(scopeKey, reportId);
    },
    [scopeKey, storeMarkReportRead],
  );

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

      // Highlight, drawer close (for pending jumps), confirmation binding, and warning
      // acknowledgement fire ONLY after real landing/mount via `onLanded` for this exact selection;
      // unreachable, failed, cancelled, or superseded targets leave drawer, warning, and draft intact.
      const initiated = triggerJump(report, (landing) => {
        if (
          jumpSelectionSeqRef.current !== selectionSeq ||
          !isActivelyFocusedRef.current ||
          !getIsAppActivelyFocused()
        ) {
          return;
        }
        if (landing?.markRead !== false && report.hasWarning) {
          storeMarkReportRead(scopeKey, report.id);
        }
        if (closeDrawerOnLanding) {
          storeSetDrawerOpen(scopeKey, false);
        }
        triggerLandedHighlight(landing?.highlightTarget ?? buildHighlightTargetForReport(report));
        notifyReportLanded(report, landing);
      });
      closeDrawerOnLanding = initiated === "pending";

      if (initiated === false) {
        return;
      }

      jumpLockUntilRef.current = Date.now() + SCROLL_SPY_LOCK_AFTER_JUMP_MS;
      lastObservedReportIdRef.current = report.id;

      if (isMember) {
        storeSetActiveReportId(scopeKey, report.id);
      }

      if (scopeState.drawerOpen && !closeDrawerOnLanding) {
        storeSetDrawerOpen(scopeKey, false);
      }
    },
    [
      clearHighlight,
      groups,
      hasFocusPaneHandler,
      isActiveFeature,
      isPaneFocused,
      isRetainedPanelActive,
      notifyReportLanded,
      scopeKey,
      scopeState.drawerOpen,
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
      if (scopeState.drawerOpen) {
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
        parentTabId: paneContext?.tabId,
        location: "main",
      });
    },
    [
      mainAgentId,
      paneContext?.tabId,
      scopeKey,
      scopeState.drawerOpen,
      serverId,
      storeSetDrawerOpen,
      workspaceId,
    ],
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

  const activeReportId = useMemo(() => {
    if (!isActiveFeature || !scopeState.activeReportId) return null;
    return hasReportInGroups(groups, scopeState.activeReportId) ? scopeState.activeReportId : null;
  }, [groups, isActiveFeature, scopeState.activeReportId]);

  return {
    enabled: isActiveFeature,
    isLoadingThreadEntries: shouldFetchTopicData && fetchedEntries.isLoading,
    scopeKey,
    reports,
    groups,
    totalCount,
    warningCount,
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

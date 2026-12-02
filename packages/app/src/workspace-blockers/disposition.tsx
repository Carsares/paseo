import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { useTranslation } from "react-i18next";
import {
  applySingleWorkspaceTaskToCache,
  isCurrentWorkspaceTaskSource,
  workspaceTasksQueryKey,
} from "@/composer/workspace-task-ledger/query";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useOptionalToast } from "@/contexts/toast-context";
import { applyDurableItemUpdateToCache, durableItemsQueryKey } from "@/durable-items/queries";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getRootWorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store";
import type { WorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store/navigation";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  buildWorkspaceBlockers,
  canDismissDurableItem,
  createBulkDismissSnapshot,
  findLatestWorkspaceDurableItem,
  groupWorkspacePermissions,
  isBlockingWorkspaceTask,
  isBulkDismissSnapshotItemCurrent,
  workspaceBlockerScopeKey,
  type BulkDismissSelectionEntry,
  type BulkDismissSnapshot,
  type WorkspaceBlocker,
  type WorkspaceBlockerScope,
} from "./model";
import {
  getBlockerObservation,
  useBlockerObservation,
  type BlockerObservation,
} from "./observation";
import { captureWorkspaceBlockerCheck } from "./selection";

const pendingByCache = new WeakMap<QueryClient, Set<string>>();
const pendingBulkByCache = new WeakMap<QueryClient, Set<string>>();

export type BulkDismissItemOutcome =
  | "dismissed"
  | "skipped"
  | "denied"
  | "failed"
  | "not_attempted";

export type BulkDismissStopReason = "disconnected" | "route_changed" | "denied" | "unmounted";

export interface BulkDismissItemResult {
  entry: BulkDismissSelectionEntry;
  outcome: BulkDismissItemOutcome;
  problem?: DispositionProblem;
}

export interface BulkDismissRunResult {
  total: number;
  dismissedCount: number;
  skippedCount: number;
  deniedCount: number;
  failedCount: number;
  notAttemptedCount: number;
  stopReason: BulkDismissStopReason | null;
  items: readonly BulkDismissItemResult[];
}

export interface BulkDismissProgress {
  completed: number;
  total: number;
  currentTitle: string | null;
}

export interface BulkDismissPreparedBatch {
  snapshot: BulkDismissSnapshot;
  source: BlockerObservation["source"];
  checks: ReadonlyMap<string, () => boolean>;
}

export function useBlockerActionOrigin(
  serverId: string,
  navigationFocus?: WorkspaceNavigationOwner,
) {
  const observation = useBlockerObservation(serverId);
  const [owner] = useState(() => navigationFocus ?? getRootWorkspaceNavigationOwner());
  const [focus] = useState(() => owner?.getSelection() ?? null);
  const [departed, setDeparted] = useState(false);
  const focusLost = useRef(false);
  useLayoutEffect(() => {
    const depart = () => {
      focusLost.current = true;
      setDeparted(true);
    };
    const verify = () => {
      if (owner && !sameFocus(owner, focus)) depart();
    };
    const stop = owner?.subscribe(verify);
    const dispose = owner?.onDispose(depart);
    verify();
    return () => {
      stop?.();
      dispose?.();
    };
  }, [focus, owner]);
  return { observation, owner, focus, focusLost, departed };
}

function pendingDispositions(cache: QueryClient) {
  let pending = pendingByCache.get(cache);
  if (!pending) pendingByCache.set(cache, (pending = new Set()));
  return pending;
}

function sameFocus(
  owner: WorkspaceNavigationOwner,
  focus: ReturnType<WorkspaceNavigationOwner["getSelection"]>,
) {
  const current = owner.getSelection();
  return current?.serverId === focus?.serverId && current?.workspaceId === focus?.workspaceId;
}

type Props = WorkspaceBlockerScope & {
  blocker: WorkspaceBlocker;
  presentation: "menu" | "detail";
  origin: ReturnType<typeof useBlockerActionOrigin>;
};

export function WorkspaceBlockerDisposition(props: Props) {
  const {
    blocker,
    origin: { observation },
  } = props;
  if (!blocker.disposition || !observation?.subscribed || blocker.target.kind === "permission")
    return null;
  if (blocker.target.kind === "decision" && blocker.decisionKind === "authorization") return null;
  const { clientGeneration, connectionEpoch } = observation.source;
  // Local confirmations and loading belong to the version and connection that displayed them.
  return (
    <DispositionAction
      key={JSON.stringify([clientGeneration, connectionEpoch, blocker.id, blocker.disposition])}
      {...props}
      disposition={blocker.disposition}
      observation={observation}
    />
  );
}

type DispositionActionKind = "dismiss" | "defer" | "cancel";

function DispositionAction({
  serverId,
  workspaceId,
  blocker,
  disposition,
  presentation,
  origin: { owner, focus, focusLost, departed },
  observation,
}: Props & {
  disposition: NonNullable<WorkspaceBlocker["disposition"]>;
  observation: BlockerObservation;
}) {
  const cache = useQueryClient();
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const [pending, setPending] = useState<DispositionActionKind | null>(null);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [finished, setFinished] = useState(false);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ready = disposition.kind === "task" || observation.durableReady;
  const disabled = !ready || pending !== null || departed || finished;
  let label = t("workspaceBlockers.actions.defer");
  if (disposition.kind === "dismiss") {
    label = t(
      confirmDismiss
        ? "workspaceBlockers.actions.confirmObsolete"
        : "workspaceBlockers.actions.markObsolete",
    );
  }

  const onPress = useStableEvent(
    () => void submit(disposition.kind === "task" ? "defer" : "dismiss"),
  );
  const onCancelTask = useStableEvent(() => void submit("cancel"));
  const scoped = () => !focusLost.current && (!owner || sameFocus(owner, focus));
  const mountedDetail = () => mounted.current && presentation === "detail";

  async function submit(action: DispositionActionKind) {
    const observed = getBlockerObservation(cache, serverId);
    if (
      disabled ||
      !mounted.current ||
      !observed?.subscribed ||
      observed.source !== observation.source ||
      !scoped()
    )
      return;

    const scope = { serverId, workspaceId };
    const write = createDispositionWrite(cache, scope, blocker, observed, action);
    if (!write) return;
    const refresh = () => {
      for (const queryKey of write.keys) void cache.invalidateQueries({ queryKey, exact: true });
    };
    const selectionIsCurrent = captureWorkspaceBlockerCheck(cache, scope, blocker);
    if (!write.isCurrentVersion() || !selectionIsCurrent()) {
      refresh();
      if (presentation === "detail") setFinished(true);
      toast?.error(t("workspaceBlockers.errors.changed"));
      return;
    }
    if (action === "dismiss" && !confirmDismiss) {
      setConfirmDismiss(true);
      return;
    }

    const confirm =
      action === "cancel"
        ? () =>
            confirmDialog({
              title: t("workspaceBlockers.actions.confirmCancelTask"),
              message: t("workspaceBlockers.actions.cancelTaskMessage", { title: blocker.title }),
              confirmLabel: t("workspaceBlockers.actions.cancelTask"),
              cancelLabel: t("common.actions.cancel"),
              destructive: true,
            })
        : undefined;
    await performWrite(write, observed.source, refresh, action, selectionIsCurrent, confirm);
  }

  async function performWrite(
    write: DispositionWrite,
    source: BlockerObservation["source"],
    refresh: () => void,
    action: DispositionActionKind,
    selectionIsCurrent: () => boolean,
    confirm?: () => Promise<boolean>,
  ) {
    const inFlight = pendingDispositions(cache);
    const operationKey = JSON.stringify([
      source.clientGeneration,
      source.connectionEpoch,
      blocker.id,
    ]);
    if (inFlight.has(operationKey)) return;
    inFlight.add(operationKey);
    setPending(action);
    // Keep watching the route if the menu closes while the write is in flight.
    let stayedOnRoute = true;
    const stop = owner?.subscribe(() => {
      if (!sameFocus(owner, focus)) stayedOnRoute = false;
    });
    const dispose = owner?.onDispose(() => {
      stayedOnRoute = false;
    });
    const canReconcile = () =>
      stayedOnRoute && scoped() && isCurrentWorkspaceTaskSource(serverId, source);
    try {
      if (confirm && !(await confirmCurrent())) return;
      const problem = await write.run(canReconcile);
      if (!canReconcile()) return;
      if (mountedDetail() && (!problem || problem === "changed")) setFinished(true);
      if (!problem) return;
      if (problem === "changed") refresh();
      toast?.error(t(`workspaceBlockers.errors.${problem}`));
    } catch (error) {
      if (canReconcile()) {
        const problem = dispositionException(error);
        toast?.error(t(`workspaceBlockers.errors.${problem}`));
      }
    } finally {
      inFlight.delete(operationKey);
      stop?.();
      dispose?.();
      if (mounted.current && canReconcile()) {
        setPending(null);
        setConfirmDismiss(false);
      }
    }

    async function confirmCurrent() {
      if (!(await confirm?.()) || !mounted.current || !canReconcile()) return false;
      if (getBlockerObservation(cache, serverId)?.source !== source) return false;
      if (write.isCurrentVersion() && selectionIsCurrent()) return true;
      refresh();
      toast?.error(t("workspaceBlockers.errors.changed"));
      return false;
    }
  }

  const kind = disposition.kind === "task" ? "defer" : "dismiss";
  return (
    <>
      <DispositionButton
        presentation={presentation}
        onPress={onPress}
        disabled={disabled}
        pending={pending === kind}
        title={blocker.title}
        label={label}
        testID={`workspace-blocker-${kind}-${blocker.id}`}
      />
      {disposition.kind === "task" ? (
        <DispositionButton
          presentation={presentation}
          onPress={onCancelTask}
          disabled={disabled}
          pending={pending === "cancel"}
          title={blocker.title}
          label={t("workspaceBlockers.actions.cancelTask")}
          testID={`workspace-blocker-cancel-${blocker.id}`}
        />
      ) : null}
    </>
  );
}

function DispositionButton({
  presentation,
  onPress,
  disabled,
  pending,
  title,
  label,
  testID,
}: {
  presentation: Props["presentation"];
  onPress: () => void;
  disabled: boolean;
  pending: boolean;
  title: string;
  label: string;
  testID: string;
}) {
  return presentation === "menu" ? (
    <DropdownMenuItem
      onSelect={onPress}
      closeOnSelect={false}
      disabled={disabled}
      status={pending ? "pending" : "idle"}
      description={title}
      testID={testID}
    >
      {label}
    </DropdownMenuItem>
  ) : (
    <Button
      variant="outline"
      onPress={onPress}
      disabled={disabled}
      loading={pending}
      testID={testID}
    >
      {label}
    </Button>
  );
}

type DispositionProblem = "changed" | "denied" | "failed";

function dispositionException(error: unknown): DispositionProblem {
  return error instanceof Error && /not authorized/i.test(error.message) ? "denied" : "failed";
}

interface DispositionWrite {
  keys: readonly QueryKey[];
  isCurrentVersion(): boolean;
  run(canReconcile: () => boolean): Promise<DispositionProblem | undefined>;
}

function dispositionProblem(code: string | undefined): DispositionProblem {
  switch (code) {
    case "stale_item":
    case "stale_task":
    case "not_found":
    case "ineligible":
      return "changed";
    case "access_denied":
      return "denied";
    default:
      return "failed";
  }
}

function createDispositionWrite(
  cache: QueryClient,
  scope: WorkspaceBlockerScope,
  { target, disposition, decisionKind }: WorkspaceBlocker,
  { source, durableReady }: BlockerObservation,
  action: DispositionActionKind,
): DispositionWrite | undefined {
  if (target.kind === "task" && disposition?.kind === "task" && action !== "dismiss") {
    const status = action === "defer" ? "deferred" : "canceled";
    return taskWrite(cache, scope, source, target.taskId, disposition.expectedUpdatedAt, status);
  }
  if (
    target.kind === "decision" &&
    disposition?.kind === "dismiss" &&
    action === "dismiss" &&
    decisionKind !== "authorization" &&
    durableReady
  ) {
    return decisionWrite(cache, scope, source, target.requestId, disposition.expectedRevision);
  }
  return undefined;
}

function taskWrite(
  cache: QueryClient,
  { serverId, workspaceId }: WorkspaceBlockerScope,
  { client, clientGeneration, connectionEpoch }: BlockerObservation["source"],
  taskId: string,
  expectedUpdatedAt: string,
  status: "deferred" | "canceled",
): DispositionWrite {
  const queryKey = workspaceTasksQueryKey(serverId, workspaceId, clientGeneration, connectionEpoch);
  const isCurrentVersion = () => {
    const state = cache.getQueryState<WorkspaceTaskSummary[]>(queryKey);
    const current = state?.data?.find((task) => task.taskId === taskId);
    const durableItems = cache.getQueryData<WorkspaceDurableItem[]>(durableItemsQueryKey(serverId));
    return (
      !state?.isInvalidated &&
      !!current &&
      current.updatedAt === expectedUpdatedAt &&
      isBlockingWorkspaceTask(current, durableItems, workspaceId)
    );
  };
  return {
    keys: [queryKey],
    isCurrentVersion,
    async run(canReconcile) {
      const response = await client.setWorkspaceTaskStatus({
        workspaceId,
        taskId,
        expectedUpdatedAt,
        status,
      });
      if (!canReconcile()) return;
      const { task } = response;
      if (
        response.error ||
        response.workspaceId !== workspaceId ||
        response.taskId !== taskId ||
        task?.taskId !== taskId ||
        task.status !== status ||
        !(Date.parse(task.updatedAt) > Date.parse(expectedUpdatedAt))
      ) {
        return dispositionProblem(response.errorCode);
      }
      if (!isCurrentVersion()) return;
      await cache.cancelQueries({ queryKey, exact: true });
      if (canReconcile() && isCurrentVersion())
        applySingleWorkspaceTaskToCache(cache, queryKey, task);
    },
  };
}

function decisionWrite(
  cache: QueryClient,
  { serverId, workspaceId }: WorkspaceBlockerScope,
  { client }: BlockerObservation["source"],
  requestId: string,
  expectedRevision: number,
): DispositionWrite {
  const queryKey = durableItemsQueryKey(serverId);
  const isCurrentVersion = () => {
    const state = cache.getQueryState<WorkspaceDurableItem[]>(queryKey);
    const current = findLatestWorkspaceDurableItem(state?.data, workspaceId, requestId);
    return (
      !state?.isInvalidated &&
      current?.status === "pending" &&
      canDismissDurableItem(current) &&
      current.revision === expectedRevision
    );
  };
  return {
    keys: [queryKey, durableItemsQueryKey(serverId, workspaceId)],
    isCurrentVersion,
    async run(canReconcile) {
      const response = await client.dismissWorkspaceDurableItem({
        workspaceId,
        durableItemRequestId: requestId,
        expectedRevision,
      });
      if (!canReconcile()) return;
      const { item } = response;
      if (
        response.error ||
        response.workspaceId !== workspaceId ||
        response.durableItemRequestId !== requestId ||
        item?.workspaceId !== workspaceId ||
        item.requestId !== requestId ||
        item.kind === "authorization" ||
        item.status !== "expired" ||
        item.resolutionReason !== "dismissed" ||
        item.revision <= expectedRevision
      ) {
        return dispositionProblem(response.errorCode);
      }
      if (isCurrentVersion()) applyDurableItemUpdateToCache(cache, serverId, { workspaceId, item });
    },
  };
}

function pendingBulkDispositions(cache: QueryClient) {
  let pending = pendingBulkByCache.get(cache);
  if (!pending) pendingBulkByCache.set(cache, (pending = new Set()));
  return pending;
}

function isConnectionLostError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  if (code === "DAEMON_CONNECTION_LOST" || code === "host_offline") return true;
  return /transport not connected|daemon client closed|connection closed|connection lost/i.test(
    error.message,
  );
}

function summarizeBulkDismissResult(
  items: readonly BulkDismissItemResult[],
  stopReason: BulkDismissStopReason | null,
): BulkDismissRunResult {
  let dismissedCount = 0;
  let skippedCount = 0;
  let deniedCount = 0;
  let failedCount = 0;
  let notAttemptedCount = 0;
  for (const item of items) {
    switch (item.outcome) {
      case "dismissed":
        dismissedCount += 1;
        break;
      case "skipped":
        skippedCount += 1;
        break;
      case "denied":
        deniedCount += 1;
        break;
      case "failed":
        failedCount += 1;
        break;
      case "not_attempted":
        notAttemptedCount += 1;
        break;
    }
  }
  return {
    total: items.length,
    dismissedCount,
    skippedCount,
    deniedCount,
    failedCount,
    notAttemptedCount,
    stopReason,
    items,
  };
}

interface BulkDismissItemExecution {
  itemResult: BulkDismissItemResult;
  stopReason?: BulkDismissStopReason;
  needsRefresh?: boolean;
  dismissedRequestId?: string;
}

type DismissResponse = Awaited<
  ReturnType<BlockerObservation["source"]["client"]["dismissWorkspaceDurableItem"]>
>;

function isConfirmedBulkDismissResponse(
  response: DismissResponse,
  scope: WorkspaceBlockerScope,
  entry: BulkDismissSelectionEntry,
): response is DismissResponse & { item: WorkspaceDurableItem } {
  const { item } = response;
  return Boolean(
    !response.error &&
    response.workspaceId === scope.workspaceId &&
    response.durableItemRequestId === entry.requestId &&
    item?.workspaceId === scope.workspaceId &&
    item.requestId === entry.requestId &&
    item.kind === "decision" &&
    item.status === "expired" &&
    item.resolutionReason === "dismissed" &&
    item.revision > entry.expectedRevision,
  );
}

function applyBulkDismissResponse(
  cache: QueryClient,
  scope: WorkspaceBlockerScope,
  entry: BulkDismissSelectionEntry,
  response: DismissResponse,
  canMutateCache: boolean,
): BulkDismissItemExecution {
  if (isConfirmedBulkDismissResponse(response, scope, entry)) {
    if (canMutateCache) {
      applyDurableItemUpdateToCache(cache, scope.serverId, {
        workspaceId: scope.workspaceId,
        item: response.item,
      });
    }
    return {
      itemResult: { entry, outcome: "dismissed" },
      dismissedRequestId: entry.requestId,
    };
  }

  const problem = dispositionProblem(response.errorCode);
  if (problem === "changed") {
    const { item } = response;
    if (
      canMutateCache &&
      item &&
      item.workspaceId === scope.workspaceId &&
      item.requestId === entry.requestId &&
      item.revision > entry.expectedRevision
    ) {
      applyDurableItemUpdateToCache(cache, scope.serverId, {
        workspaceId: scope.workspaceId,
        item,
      });
    }
    return {
      itemResult: { entry, outcome: "skipped", problem },
      needsRefresh: canMutateCache,
    };
  }

  if (problem === "denied") {
    return {
      itemResult: { entry, outcome: "denied", problem },
      stopReason: "denied",
    };
  }

  return { itemResult: { entry, outcome: "failed", problem } };
}

function classifyBulkDismissError(
  entry: BulkDismissSelectionEntry,
  error: unknown,
  isRouteIntact: () => boolean,
  isConnectionIntact: () => boolean,
): BulkDismissItemExecution {
  if (!isRouteIntact()) {
    return {
      itemResult: { entry, outcome: "failed", problem: "failed" },
      stopReason: "route_changed",
    };
  }
  if (!isConnectionIntact() || isConnectionLostError(error)) {
    return {
      itemResult: { entry, outcome: "failed", problem: "failed" },
      stopReason: "disconnected",
    };
  }
  const problem = dispositionException(error);
  if (problem === "denied") {
    return {
      itemResult: { entry, outcome: "denied", problem },
      stopReason: "denied",
    };
  }
  return { itemResult: { entry, outcome: "failed", problem } };
}

function isBulkItemCurrentInCache(
  cache: QueryClient,
  scope: WorkspaceBlockerScope,
  entry: BulkDismissSelectionEntry,
  selectionCheck: (() => boolean) | undefined,
): boolean {
  const queryKey = durableItemsQueryKey(scope.serverId);
  const state = cache.getQueryState<WorkspaceDurableItem[]>(queryKey);
  return (
    !state?.isInvalidated &&
    isBulkDismissSnapshotItemCurrent(state?.data, scope, entry) &&
    (selectionCheck ? selectionCheck() : true)
  );
}

async function executeBulkDismissItem(params: {
  cache: QueryClient;
  scope: WorkspaceBlockerScope;
  source: BlockerObservation["source"];
  entry: BulkDismissSelectionEntry;
  selectionCheck: (() => boolean) | undefined;
  inFlight: Set<string>;
  isRouteIntact: () => boolean;
  isConnectionIntact: () => boolean;
}): Promise<BulkDismissItemExecution> {
  const {
    cache,
    scope,
    source,
    entry,
    selectionCheck,
    inFlight,
    isRouteIntact,
    isConnectionIntact,
  } = params;

  if (entry.serverId !== scope.serverId || entry.workspaceId !== scope.workspaceId) {
    return { itemResult: { entry, outcome: "skipped", problem: "changed" } };
  }
  if (!isBulkItemCurrentInCache(cache, scope, entry, selectionCheck)) {
    return {
      itemResult: { entry, outcome: "skipped", problem: "changed" },
      needsRefresh: true,
    };
  }

  const operationKey = JSON.stringify([
    source.clientGeneration,
    source.connectionEpoch,
    entry.blockerId,
  ]);
  if (inFlight.has(operationKey)) {
    return { itemResult: { entry, outcome: "skipped", problem: "changed" } };
  }

  inFlight.add(operationKey);
  try {
    const response = await source.client.dismissWorkspaceDurableItem({
      workspaceId: scope.workspaceId,
      durableItemRequestId: entry.requestId,
      expectedRevision: entry.expectedRevision,
      bulk: true,
    });
    const routeIntact = isRouteIntact();
    const connectionIntact = isConnectionIntact();
    const execution = applyBulkDismissResponse(
      cache,
      scope,
      entry,
      response,
      routeIntact && connectionIntact,
    );
    if (!routeIntact) {
      return { ...execution, stopReason: "route_changed" };
    }
    if (!connectionIntact) {
      return { ...execution, stopReason: "disconnected" };
    }
    return execution;
  } catch (error) {
    return classifyBulkDismissError(entry, error, isRouteIntact, isConnectionIntact);
  } finally {
    inFlight.delete(operationKey);
  }
}

function getPreItemStopReason(
  isRouteIntact: () => boolean,
  isConnectionIntact: () => boolean,
  isMounted: boolean,
): BulkDismissStopReason | null {
  if (!isRouteIntact()) return "route_changed";
  if (!isConnectionIntact()) return "disconnected";
  if (!isMounted) return "unmounted";
  return null;
}

function isFullyDismissedSummary(summary: BulkDismissRunResult): boolean {
  return (
    summary.dismissedCount > 0 &&
    summary.skippedCount === 0 &&
    summary.deniedCount === 0 &&
    summary.failedCount === 0 &&
    summary.notAttemptedCount === 0 &&
    summary.stopReason === null
  );
}

function formatBulkDismissStopReason(
  stopReason: BulkDismissStopReason | null,
  t: ReturnType<typeof useTranslation>["t"],
): string | undefined {
  switch (stopReason) {
    case "disconnected":
      return t("workspaceBlockers.bulk.stopDisconnected", {
        defaultValue:
          "Stopped because the connection changed or dropped. Reconnecting will not resume automatically.",
      });
    case "route_changed":
      return t("workspaceBlockers.bulk.stopRouteChanged", {
        defaultValue: "Stopped because the active workspace changed.",
      });
    case "denied":
      return t("workspaceBlockers.bulk.stopDenied", {
        defaultValue: "Stopped because permission was denied.",
      });
    case "unmounted":
      return t("workspaceBlockers.bulk.stopUnmounted", {
        defaultValue: "Stopped before remaining items were sent.",
      });
    default:
      return undefined;
  }
}

function formatBulkDismissToast(
  summary: BulkDismissRunResult,
  t: ReturnType<typeof useTranslation>["t"],
): { message: string; variant: "success" | "warning" | "error" } {
  if (isFullyDismissedSummary(summary)) {
    return {
      message: t("workspaceBlockers.bulk.toastComplete", {
        count: summary.dismissedCount,
        defaultValue: "Marked {{count}} pending decisions obsolete",
      }),
      variant: "success",
    };
  }

  const parts: string[] = [];
  if (summary.dismissedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryDismissed", {
        count: summary.dismissedCount,
        defaultValue: "{{count}} marked obsolete",
      }),
    );
  }
  if (summary.skippedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summarySkipped", {
        count: summary.skippedCount,
        defaultValue: "{{count}} skipped",
      }),
    );
  }
  if (summary.deniedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryDenied", {
        count: summary.deniedCount,
        defaultValue: "{{count}} denied",
      }),
    );
  }
  if (summary.failedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryFailed", {
        count: summary.failedCount,
        defaultValue: "{{count}} failed",
      }),
    );
  }
  if (summary.notAttemptedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryNotAttempted", {
        count: summary.notAttemptedCount,
        defaultValue: "{{count}} not attempted",
      }),
    );
  }

  const summaryTitle =
    parts.length > 0
      ? parts.join(" · ")
      : t("workspaceBlockers.bulk.summaryNone", { defaultValue: "No items updated" });
  const stopDescription = formatBulkDismissStopReason(summary.stopReason, t);
  const message = stopDescription ? `${summaryTitle} · ${stopDescription}` : summaryTitle;
  const variant =
    summary.dismissedCount === 0 && (summary.deniedCount > 0 || summary.failedCount > 0)
      ? "error"
      : "warning";
  return { message, variant };
}

function invalidateDurableScope(cache: QueryClient, scope: WorkspaceBlockerScope) {
  return Promise.all(
    [
      durableItemsQueryKey(scope.serverId),
      durableItemsQueryKey(scope.serverId, scope.workspaceId),
    ].map((queryKey) => cache.invalidateQueries({ queryKey, exact: true })),
  );
}

function hasRemainingWorkspaceBlockers(
  cache: QueryClient,
  scope: WorkspaceBlockerScope,
  source: BlockerObservation["source"],
): boolean {
  const durableItems = cache.getQueryData<WorkspaceDurableItem[]>(
    durableItemsQueryKey(scope.serverId),
  );
  const tasks = cache.getQueryData<WorkspaceTaskSummary[]>(
    workspaceTasksQueryKey(
      scope.serverId,
      scope.workspaceId,
      source.clientGeneration,
      source.connectionEpoch,
    ),
  );
  const session = useSessionStore.getState().sessions[scope.serverId];
  const permissions = groupWorkspacePermissions([
    {
      serverId: scope.serverId,
      permissions: session?.pendingPermissions,
      agents: session?.agents,
      agentDetails: session?.agentDetails,
    },
  ]).get(workspaceBlockerScopeKey(scope));
  return (
    buildWorkspaceBlockers({
      ...scope,
      workspaceLabel: scope.workspaceId,
      permissions,
      durableItems,
      tasks,
      agentLabel: () => undefined,
    }).length > 0
  );
}

function appendRemainingNotAttempted(
  results: BulkDismissItemResult[],
  items: readonly BulkDismissSelectionEntry[],
  fromIndex: number,
) {
  for (let rest = fromIndex; rest < items.length; rest += 1) {
    results.push({ entry: items[rest], outcome: "not_attempted" });
  }
}

function isObservedConnectionIntact(
  cache: QueryClient,
  serverId: string,
  source: BlockerObservation["source"],
): boolean {
  const observed = getBlockerObservation(cache, serverId);
  return (
    isCurrentWorkspaceTaskSource(serverId, source) &&
    source.client.isConnected &&
    observed?.subscribed === true &&
    observed.durableReady === true &&
    observed.source === source
  );
}

async function runBulkDismissLoop(params: {
  cache: QueryClient;
  scope: WorkspaceBlockerScope;
  batch: BulkDismissPreparedBatch;
  inFlight: Set<string>;
  isRouteIntact: () => boolean;
  isConnectionIntact: () => boolean;
  isMounted: () => boolean;
  onProgress?: (progress: BulkDismissProgress) => void;
}): Promise<{ summary: BulkDismissRunResult; needsRefresh: boolean }> {
  const {
    cache,
    scope,
    batch,
    inFlight,
    isRouteIntact,
    isConnectionIntact,
    isMounted,
    onProgress,
  } = params;
  const { items } = batch.snapshot;
  const results: BulkDismissItemResult[] = [];
  const dismissedRequestIds = new Set<string>();
  let stopReason: BulkDismissStopReason | null = null;
  let needsRefresh = false;

  for (let index = 0; index < items.length; index += 1) {
    const entry = items[index];
    if (dismissedRequestIds.has(entry.requestId)) continue;

    const preStop = getPreItemStopReason(isRouteIntact, isConnectionIntact, isMounted());
    if (preStop) {
      stopReason = preStop;
      appendRemainingNotAttempted(results, items, index);
      break;
    }

    onProgress?.({ completed: index, total: items.length, currentTitle: entry.title });
    const execution = await executeBulkDismissItem({
      cache,
      scope,
      source: batch.source,
      entry,
      selectionCheck: batch.checks.get(entry.blockerId),
      inFlight,
      isRouteIntact,
      isConnectionIntact,
    });
    results.push(execution.itemResult);
    if (execution.needsRefresh) needsRefresh = true;
    if (execution.dismissedRequestId) dismissedRequestIds.add(execution.dismissedRequestId);

    if (execution.stopReason) {
      stopReason = execution.stopReason;
      appendRemainingNotAttempted(results, items, index + 1);
      break;
    }

    onProgress?.({ completed: index + 1, total: items.length, currentTitle: entry.title });
  }

  return { summary: summarizeBulkDismissResult(results, stopReason), needsRefresh };
}

export function useBulkBlockerDismiss({
  serverId,
  workspaceId,
  origin: { owner, focus, focusLost },
}: WorkspaceBlockerScope & {
  origin: ReturnType<typeof useBlockerActionOrigin>;
}) {
  const cache = useQueryClient();
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const mounted = useRef(false);
  const toastRef = useRef(toast);
  const tRef = useRef(t);
  toastRef.current = toast;
  tRef.current = t;
  const runCounterRef = useRef(0);
  const pendingHandoffRef = useRef<{
    runId: number;
    deliver: () => void;
    canDeliver: () => boolean;
  } | null>(null);

  const deliverHandoffToast = useStableEvent((summary: BulkDismissRunResult) => {
    const { message, variant } = formatBulkDismissToast(summary, tRef.current);
    toastRef.current?.show(message, {
      variant,
      durationMs: 4000,
      testID: "workspace-blocker-bulk-result-toast",
    });
  });

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const pending = pendingHandoffRef.current;
      if (pending) {
        pendingHandoffRef.current = null;
        if (pending.canDeliver()) {
          pending.deliver();
        }
      }
    };
  }, []);

  const isScoped = useStableEvent(() => !focusLost.current && (!owner || sameFocus(owner, focus)));

  const isBatchSourceCurrent = useStableEvent((batch: BulkDismissPreparedBatch) => {
    if (!isScoped()) return false;
    if (batch.snapshot.serverId !== serverId || batch.snapshot.workspaceId !== workspaceId) {
      return false;
    }
    return isObservedConnectionIntact(cache, serverId, batch.source);
  });

  const prepareBatch = useStableEvent(
    (
      blockers: readonly WorkspaceBlocker[],
      selectedIds: ReadonlySet<string>,
    ): BulkDismissPreparedBatch | null => {
      if (!mounted.current || !isScoped()) return null;
      const observed = getBlockerObservation(cache, serverId);
      if (!observed?.subscribed || !observed.durableReady || !observed.source.client.isConnected) {
        return null;
      }
      const scope = { serverId, workspaceId };
      const snapshot = createBulkDismissSnapshot(scope, blockers, selectedIds);
      if (snapshot.items.length === 0) return null;
      const blockerById = new Map(blockers.map((blocker) => [blocker.id, blocker]));
      const checks = new Map<string, () => boolean>();
      for (const entry of snapshot.items) {
        const blocker = blockerById.get(entry.blockerId);
        if (blocker)
          checks.set(entry.blockerId, captureWorkspaceBlockerCheck(cache, scope, blocker));
      }
      return {
        snapshot,
        source: observed.source,
        checks,
      };
    },
  );

  const runBatch = useStableEvent(
    async (
      batch: BulkDismissPreparedBatch,
      callbacks?: { onProgress?: (progress: BulkDismissProgress) => void },
    ): Promise<BulkDismissRunResult | null> => {
      const initialScope: WorkspaceBlockerScope = { serverId, workspaceId };
      if (
        batch.snapshot.items.length === 0 ||
        batch.snapshot.serverId !== initialScope.serverId ||
        batch.snapshot.workspaceId !== initialScope.workspaceId
      ) {
        return null;
      }

      const bulkLocks = pendingBulkDispositions(cache);
      const bulkKey = workspaceBlockerScopeKey(initialScope);
      if (bulkLocks.has(bulkKey)) return null;
      bulkLocks.add(bulkKey);

      let stayedOnRoute = true;
      const stopRouteWatch = owner?.subscribe(() => {
        if (!sameFocus(owner, focus)) stayedOnRoute = false;
      });
      const stopDisposeWatch = owner?.onDispose(() => {
        stayedOnRoute = false;
      });
      const isRouteIntact = () => stayedOnRoute && isScoped();
      const isConnectionIntact = () =>
        isObservedConnectionIntact(cache, initialScope.serverId, batch.source);

      let outcome: { summary: BulkDismissRunResult; needsRefresh: boolean };
      try {
        outcome = await runBulkDismissLoop({
          cache,
          scope: initialScope,
          batch,
          inFlight: pendingDispositions(cache),
          isRouteIntact,
          isConnectionIntact,
          isMounted: () => mounted.current,
          onProgress: callbacks?.onProgress,
        });
      } finally {
        stopRouteWatch?.();
        stopDisposeWatch?.();
        bulkLocks.delete(bulkKey);
      }

      let refreshPromise: Promise<unknown> | null = null;
      if (outcome.needsRefresh && isRouteIntact() && isConnectionIntact()) {
        refreshPromise = invalidateDurableScope(cache, initialScope);
      }

      const { summary } = outcome;
      // Continuing writes requires an intact connection (enforced inside the loop and refresh
      // gate), while presenting this batch's outcome on the surviving toast host only requires
      // staying on the same workspace route with a live toast host.
      const canPresentResult = () => isRouteIntact() && toastRef.current !== null;
      let delivered = false;
      const deliverResultOnce = () => {
        if (delivered || !canPresentResult()) return;
        delivered = true;
        pendingHandoffRef.current = null;
        deliverHandoffToast(summary);
      };

      const clearedAllBlockers = !hasRemainingWorkspaceBlockers(cache, initialScope, batch.source);
      if (!mounted.current || clearedAllBlockers) {
        deliverResultOnce();
        return summary;
      }

      if (refreshPromise) {
        const runId = ++runCounterRef.current;
        pendingHandoffRef.current = {
          runId,
          deliver: deliverResultOnce,
          canDeliver: () =>
            canPresentResult() && !hasRemainingWorkspaceBlockers(cache, initialScope, batch.source),
        };
        void refreshPromise.finally(() => {
          if (pendingHandoffRef.current?.runId !== runId) return;
          if (!hasRemainingWorkspaceBlockers(cache, initialScope, batch.source)) {
            deliverResultOnce();
          } else {
            pendingHandoffRef.current = null;
          }
        });
      }
      return summary;
    },
  );

  return {
    prepareBatch,
    isBatchSourceCurrent,
    runBatch,
  };
}

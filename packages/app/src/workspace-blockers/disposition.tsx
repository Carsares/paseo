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
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  isBlockingWorkspaceTask,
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
    return (
      !state?.isInvalidated &&
      !!current &&
      current.updatedAt === expectedUpdatedAt &&
      isBlockingWorkspaceTask(current)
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
    const current = state?.data?.find(
      (item) => item.workspaceId === workspaceId && item.requestId === requestId,
    );
    return (
      !state?.isInvalidated &&
      current?.status === "pending" &&
      current.kind !== "authorization" &&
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

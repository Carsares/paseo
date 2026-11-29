import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { TopicControlSurface } from "@/agent-stream/topic-card/topic-control-surface";
import { WorkspaceTaskLedgerEntry } from "@/composer/workspace-task-ledger";
import { workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { DurableItemCard } from "@/durable-items/card";
import { durableItemsQueryKey, useWorkspaceDurableItems } from "@/durable-items/queries";
import { selectOriginalPermission } from "@/panels/agent-panel";
import { useHostFeature } from "@/runtime/host-features";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  watchWorkspaceNavigation,
  type WorkspaceNavigationOwner,
} from "@/stores/navigation-active-workspace-store/navigation";
import { useSessionStore } from "@/stores/session-store";
import { watchWorkspaceTabOpen } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { workspaceBlockerNavigation, type WorkspaceBlockerIntent } from "./navigation";
import { WorkspaceBlockerControl } from "./control";
import { WorkspaceBlockerDisposition, useBlockerActionOrigin } from "./disposition";
import { buildWorkspaceBlockers } from "./model";
import { useBlockerObservations } from "./observation";
import { useWorkspaceBlockers } from "./queries";

interface WorkspaceBlockerTargetProps {
  serverId: string;
  workspaceId: string;
  active: boolean;
  navigationFocus: WorkspaceNavigationOwner;
  topicMainAgentId: string | null;
}

export function WorkspaceHeaderBlockers({
  serverId,
  workspaceId,
  active,
}: Pick<WorkspaceBlockerTargetProps, "serverId" | "workspaceId" | "active">) {
  const blockers = useWorkspaceBlockers(serverId, workspaceId, active);
  if (!active || blockers.length === 0) return null;
  return (
    <WorkspaceBlockerControl
      serverId={serverId}
      workspaceId={workspaceId}
      blockers={blockers}
      variant="header"
      active={active}
    />
  );
}

function getPendingPermission(serverId: string, agentId: string, requestId: string) {
  const pending = useSessionStore.getState().sessions[serverId]?.pendingPermissions;
  if (!pending) return undefined;
  for (const permission of pending.values()) {
    if (permission.agentId === agentId && permission.request.id === requestId) return permission;
  }
  return undefined;
}

function revealPermission(
  intent: WorkspaceBlockerIntent,
  navigationFocus: WorkspaceNavigationOwner,
) {
  const { blocker, serverId, workspaceId } = intent;
  const { target } = blocker;
  if (target.kind !== "permission") return false;
  const { agentId, requestId } = target;
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  if (agent?.workspaceId && agent.workspaceId !== workspaceId) return false;
  if (!getPendingPermission(serverId, agentId, requestId)) return false;

  const selection = { serverId, workspaceId };
  const workspaceKey = buildWorkspaceTabPersistenceKey(selection);
  if (!workspaceKey) return false;
  const openRequestId = Symbol();
  const selected = selectOriginalPermission(
    serverId,
    { targetServerId: serverId, targetAgentId: agentId, sourceRequestId: requestId },
    (_, onStatus) => {
      const isPending = () => Boolean(getPendingPermission(serverId, agentId, requestId));
      if (!isPending()) return undefined;
      return useSessionStore.subscribe((state, previous) => {
        const current = state.sessions[serverId]?.pendingPermissions;
        if (current !== previous.sessions[serverId]?.pendingPermissions && !isPending()) {
          onStatus("invalid");
        }
      });
    },
    {
      workspaceId,
      watchNavigation(onOpen, onLeave) {
        const stopRoute = watchWorkspaceNavigation(navigationFocus, selection, selection, onLeave);
        const stopTab = watchWorkspaceTabOpen(workspaceKey, openRequestId, onOpen, onLeave);
        const stopOwner = navigationFocus.onDispose(onLeave);
        return () => {
          stopRoute();
          stopTab();
          stopOwner();
        };
      },
    },
  );
  if (!selected) return false;
  navigateToWorkspace({
    ...selection,
    target: { kind: "agent", agentId },
    asTab: true,
    openRequestId,
  });
  return true;
}

export function WorkspaceBlockerTarget({
  serverId,
  workspaceId,
  active,
  navigationFocus,
  topicMainAgentId,
}: WorkspaceBlockerTargetProps) {
  const { t } = useTranslation();
  const pending = useSyncExternalStore(
    workspaceBlockerNavigation.subscribe,
    workspaceBlockerNavigation.getIntent,
  );
  const [visible, setVisible] = useState<WorkspaceBlockerIntent | null>(null);
  const supportsDispositions = useHostFeature(serverId, "workspaceBlockerDispositions");
  const observedHosts = useMemo(
    () => (supportsDispositions ? [serverId] : []),
    [serverId, supportsDispositions],
  );
  const visibleHere = visible?.serverId === serverId && visible.workspaceId === workspaceId;
  const needsObservation = visibleHere && visible.blocker.target.kind !== "permission";
  const subscribed = useBlockerObservations(observedHosts, active && needsObservation);
  const close = useCallback(() => setVisible(null), []);
  useLayoutEffect(() => {
    if (!active) {
      close();
      return;
    }
    if (pending?.serverId !== serverId || pending.workspaceId !== workspaceId) return;
    const intent = workspaceBlockerNavigation.take(pending, navigationFocus.getSelection());
    if (!intent) return;
    if (intent.blocker.target.kind === "permission" && revealPermission(intent, navigationFocus)) {
      close();
      return;
    }
    setVisible(intent);
  }, [active, close, navigationFocus, pending, serverId, workspaceId]);

  useLayoutEffect(() => {
    if (!visible) return;
    const stop = watchWorkspaceNavigation(navigationFocus, visible, visible, close);
    const dispose = navigationFocus.onDispose(close);
    return () => {
      stop();
      dispose();
    };
  }, [close, navigationFocus, visible]);

  if (!active || !visible) return null;
  if (!visibleHere) return null;
  const { blocker, token } = visible;
  const { target } = blocker;
  if (supportsDispositions && needsObservation && !subscribed.has(serverId)) {
    return (
      <TopicControlSurface title={blocker.title} close={close} testID="workspace-blocker-target">
        <Text>{t("workspaceBlockers.checkingHost")}</Text>
      </TopicControlSurface>
    );
  }
  if (target.kind === "decision") {
    return (
      <DecisionTarget
        key={token}
        serverId={serverId}
        workspaceId={workspaceId}
        title={blocker.title}
        requestId={target.requestId}
        close={close}
        intent={visible}
        navigationFocus={navigationFocus}
      />
    );
  }

  const content =
    target.kind === "task" ? (
      <WorkspaceTaskLedgerEntry
        serverId={serverId}
        workspaceId={workspaceId}
        mainAgentId={topicMainAgentId}
        taskId={target.taskId}
        onOpenLead={close}
      />
    ) : (
      <Text role="alert">{t("topicWorkbench.control.originalPermissionUnavailable")}</Text>
    );
  const title = target.kind === "task" ? t("workspaceTaskLedger.title") : blocker.title;
  return (
    <TopicControlSurface title={title} close={close} testID="workspace-blocker-target">
      {content}
      {blocker.disposition ? (
        <TargetDisposition key={token} intent={visible} navigationFocus={navigationFocus} />
      ) : null}
    </TopicControlSurface>
  );
}

function TargetDisposition({
  intent,
  navigationFocus,
  displayedRevision,
}: {
  intent: WorkspaceBlockerIntent;
  navigationFocus: WorkspaceNavigationOwner;
  displayedRevision?: number;
}) {
  const { serverId, workspaceId, blocker: opened } = intent;
  const origin = useBlockerActionOrigin(serverId, navigationFocus);
  const { observation } = origin;
  const cache = useQueryClient();
  const queries = cache.getQueryCache();
  const listen = useCallback((notify: () => void) => queries.subscribe(notify), [queries]);
  const task = opened.target.kind === "task";
  const source = observation?.source;
  const queryKey = task
    ? workspaceTasksQueryKey(
        serverId,
        workspaceId,
        source?.clientGeneration,
        source?.connectionEpoch,
      )
    : durableItemsQueryKey(serverId);
  const read = () => {
    if (!observation?.subscribed || (!task && !observation.durableReady)) return undefined;
    const state = cache.getQueryState<WorkspaceTaskSummary[] | WorkspaceDurableItem[]>(queryKey);
    return state?.status === "success" && !state.isInvalidated ? state.data : undefined;
  };
  const snapshot = useSyncExternalStore(listen, read, read);
  if (!snapshot) return null;
  const blocker = buildWorkspaceBlockers({
    serverId,
    workspaceId,
    workspaceLabel: workspaceId,
    permissions: undefined,
    tasks: task ? (snapshot as WorkspaceTaskSummary[]) : undefined,
    durableItems: task ? undefined : (snapshot as WorkspaceDurableItem[]),
    agentLabel: () => undefined,
  }).find(
    (candidate) =>
      candidate.id === opened.id &&
      candidate.decisionKind === opened.decisionKind &&
      JSON.stringify(candidate.target) === JSON.stringify(opened.target),
  );
  if (!blocker?.disposition) return null;
  if (
    blocker.disposition.kind === "dismiss" &&
    blocker.disposition.expectedRevision !== displayedRevision
  )
    return null;
  return (
    <WorkspaceBlockerDisposition
      serverId={serverId}
      workspaceId={workspaceId}
      blocker={blocker}
      presentation="detail"
      origin={origin}
    />
  );
}

function DecisionTarget({
  serverId,
  workspaceId,
  requestId,
  close,
  title,
  intent,
  navigationFocus,
}: Pick<WorkspaceBlockerTargetProps, "serverId" | "workspaceId"> & {
  requestId: string;
  title: string;
  close(): void;
  intent: WorkspaceBlockerIntent;
  navigationFocus: WorkspaceNavigationOwner;
}) {
  const { t } = useTranslation();
  const { result, online } = useWorkspaceDurableItems(serverId, workspaceId);
  const item = result.data?.find(
    (entry) => entry.workspaceId === workspaceId && entry.requestId === requestId,
  );

  let content;
  if (online && item) {
    content = <DurableItemCard serverId={serverId} item={item} />;
  } else if (online && (result.isPending || result.isFetching)) {
    content = <Text>{t("common.loading")}</Text>;
  } else {
    let message: "checkFailed" | "unavailable" | "offline" = "offline";
    if (result.isError) message = "checkFailed";
    else if (online) message = "unavailable";
    content = <Text role="alert">{t(`topicWorkbench.durableItems.${message}`)}</Text>;
  }
  return (
    <TopicControlSurface title={title} close={close} testID="workspace-blocker-target">
      {content}
      {online && item?.status === "pending" && intent.blocker.disposition ? (
        <TargetDisposition
          intent={intent}
          navigationFocus={navigationFocus}
          displayedRevision={item.revision}
        />
      ) : null}
    </TopicControlSurface>
  );
}

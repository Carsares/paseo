import type { WorkspaceDurableItem, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { QueryClient } from "@tanstack/react-query";
import { workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { durableItemsQueryKey } from "@/durable-items/queries";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { WorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import {
  buildWorkspaceBlockers,
  groupWorkspacePermissions,
  workspaceBlockerScopeKey,
  type WorkspaceBlocker,
  type WorkspaceBlockerScope,
} from "./model";

export function captureWorkspaceBlockerCheck(
  cache: QueryClient,
  scope: WorkspaceBlockerScope,
  blocker: WorkspaceBlocker,
): () => boolean {
  const { serverId, workspaceId } = scope;
  const runtime = getHostRuntimeStore();
  const source = runtime.getSnapshot(serverId);
  if (source?.connectionStatus !== "online" || !source.client) return () => false;
  const { client, clientGeneration, connectionEpoch } = source;
  const { kind } = blocker.target;
  const target = JSON.stringify(blocker.target);
  let wasListed = false;
  return () => {
    const currentHost = runtime.getSnapshot(serverId);
    if (
      currentHost?.connectionStatus !== "online" ||
      currentHost.client !== client ||
      currentHost.clientGeneration !== clientGeneration ||
      currentHost.connectionEpoch !== connectionEpoch
    ) {
      return false;
    }

    const session = useSessionStore.getState().sessions[serverId];
    const listed = resolveWorkspaceMapKeyByIdentity({
      workspaces: session?.workspaces,
      workspaceId,
    });
    // During hydration, absence is inconclusive unless this selection already saw the workspace.
    if (listed === null && (wasListed || session?.hasHydratedWorkspaces)) return false;
    if (listed !== null) wasListed = true;
    if (kind === "permission") {
      if (session?.client !== client || session.clientGeneration !== clientGeneration) return false;
    }
    const permissions =
      kind === "permission" && session
        ? groupWorkspacePermissions([
            {
              serverId,
              agents: session.agents,
              agentDetails: session.agentDetails,
              permissions: session.pendingPermissions,
            },
          ]).get(workspaceBlockerScopeKey(scope))
        : undefined;
    const current = buildWorkspaceBlockers({
      ...scope,
      workspaceLabel: workspaceId,
      agentLabel: () => undefined,
      permissions,
      durableItems:
        kind === "decision"
          ? cache.getQueryData<WorkspaceDurableItem[]>(durableItemsQueryKey(serverId))
          : undefined,
      tasks:
        kind === "task"
          ? cache.getQueryData<WorkspaceTaskSummary[]>(
              workspaceTasksQueryKey(serverId, workspaceId, clientGeneration, connectionEpoch),
            )
          : undefined,
    });
    return current.some((item) => item.id === blocker.id && JSON.stringify(item.target) === target);
  };
}

const pendingSelections = new WeakMap<WorkspaceNavigationOwner, () => void>();

export function selectWorkspaceBlocker({
  owner,
  close,
  isCurrent,
  select,
  delayMs,
}: {
  owner: WorkspaceNavigationOwner | null;
  close?: () => void;
  isCurrent: () => boolean;
  select: () => void;
  delayMs?: number;
}): void {
  if (owner) pendingSelections.get(owner)?.();
  if (delayMs === undefined) {
    close?.();
    select();
    return;
  }
  if (!owner || !isCurrent()) {
    close?.();
    return;
  }

  const source = owner.getSelection();
  const isSourceFocused = () => {
    const focus = owner.getSelection();
    return focus?.serverId === source?.serverId && focus?.workspaceId === source?.workspaceId;
  };
  const unsubscribe = owner.subscribe(() => {
    // With no focused workspace, any route transition can be a departure from the source.
    if (!source || !isSourceFocused()) cancel();
  });
  const unsubscribeDispose = owner.onDispose(cancel);
  const timeout = setTimeout(() => {
    cancel();
    if (isSourceFocused() && isCurrent()) select();
  }, delayMs);
  pendingSelections.set(owner, cancel);
  close?.();

  function cancel() {
    clearTimeout(timeout);
    unsubscribe();
    unsubscribeDispose();
    if (owner && pendingSelections.get(owner) === cancel) pendingSelections.delete(owner);
  }
}

import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import {
  getRootWorkspaceNavigationOwner,
  navigateToWorkspace,
} from "@/stores/navigation-active-workspace-store";
import type { WorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store/navigation";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceBlocker } from "./model";

export interface WorkspaceBlockerDestination extends ActiveWorkspaceSelection {
  blocker: WorkspaceBlocker;
}

export interface WorkspaceBlockerIntent extends WorkspaceBlockerDestination {
  token: number;
  source: ActiveWorkspaceSelection | null;
  isCurrent?: () => boolean;
}

function sameWorkspace(a: ActiveWorkspaceSelection | null, b: ActiveWorkspaceSelection | null) {
  return a?.serverId === b?.serverId && a?.workspaceId === b?.workspaceId;
}

export function createWorkspaceBlockerNavigation() {
  let intent: WorkspaceBlockerIntent | null = null;
  let nextToken = 0;
  let reachedDestination = false;
  const listeners = new Set<() => void>();

  function update(next: WorkspaceBlockerIntent | null) {
    intent = next;
    for (const listener of listeners) listener();
  }

  function cancel(expected: WorkspaceBlockerIntent) {
    if (intent === expected) update(null);
  }

  return {
    getIntent: () => intent,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    request(
      destination: WorkspaceBlockerDestination,
      source: ActiveWorkspaceSelection | null,
      isCurrent?: () => boolean,
    ): WorkspaceBlockerIntent {
      const next = { ...destination, source, isCurrent, token: ++nextToken };
      reachedDestination = sameWorkspace(source, destination);
      update(next);
      return next;
    },
    take(expected: WorkspaceBlockerIntent, focused: ActiveWorkspaceSelection | null) {
      if (intent !== expected || !sameWorkspace(focused, expected)) return null;
      const current = expected.isCurrent?.() ?? true;
      cancel(expected);
      return current ? expected : null;
    },
    checkFocus(focused: ActiveWorkspaceSelection | null) {
      if (!intent) return;
      if (sameWorkspace(focused, intent)) {
        reachedDestination = true;
      } else if (reachedDestination || !sameWorkspace(focused, intent.source)) {
        cancel(intent);
      }
    },
    cancel,
  };
}

export const workspaceBlockerNavigation = createWorkspaceBlockerNavigation();

function observeWorkspaceBlockerNavigation(
  owner: WorkspaceNavigationOwner,
  expected: WorkspaceBlockerIntent,
) {
  const check = () => workspaceBlockerNavigation.checkFocus(owner.getSelection());
  const stop = owner.subscribe(check);
  const dispose = owner.onDispose(() => workspaceBlockerNavigation.cancel(expected));
  const unsubscribe = workspaceBlockerNavigation.subscribe(() => {
    if (workspaceBlockerNavigation.getIntent() === expected) return;
    stop();
    dispose();
    unsubscribe();
  });
}

export function openWorkspaceBlocker(
  destination: WorkspaceBlockerDestination,
  isCurrent: () => boolean,
): boolean {
  if (!isCurrent()) return false;
  const owner = getRootWorkspaceNavigationOwner();
  const source = owner ? owner.getSelection() : getFocusedWorkspaceSelection();
  const { serverId, workspaceId } = destination;
  const intent = workspaceBlockerNavigation.request(destination, source, isCurrent);
  // The root observes the transition even while the destination is still loading.
  if (owner) observeWorkspaceBlockerNavigation(owner, intent);
  // A click inside the workspace should preserve the current pane until the target is ready.
  if (!sameWorkspace(source, destination)) {
    navigateToWorkspace({ serverId, workspaceId }, () => {
      if (workspaceBlockerNavigation.getIntent() !== intent) return false;
      if (isCurrent()) return true;
      workspaceBlockerNavigation.cancel(intent);
      return false;
    });
  }
  return true;
}

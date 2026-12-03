import { useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  selectSidebarActionableWorkspaceKeys,
  useHostPermissionAvailability,
  useSidebarActionableWorkspacesStore,
  type HostBlockerAvailability,
  type SidebarActionableWorkspacesState,
} from "@/components/sidebar/sidebar-actionable-workspaces";
import { getDesktopHost, type DesktopWindowBridge } from "@/desktop/host";

const EMPTY_BADGE_WORKSPACE_KEYS: readonly string[] = [];

export function normalizeBadgeWorkspaceKeys(keys: readonly string[]): readonly string[] {
  if (keys.length === 0) return EMPTY_BADGE_WORKSPACE_KEYS;
  const unique = [...new Set(keys)];
  unique.sort();
  return unique;
}

function areNormalizedKeysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Returns the deduplicated, sorted `(serverId, workspaceId)` keys with a currently visible,
 * actionable reminder published by the rendered sidebar.
 */
export function selectMacDockBadgeWorkspaceKeys(
  state: SidebarActionableWorkspacesState,
  availability?: HostBlockerAvailability,
): readonly string[] {
  const keys = selectSidebarActionableWorkspaceKeys(state, availability);
  if (keys.size === 0) return EMPTY_BADGE_WORKSPACE_KEYS;
  return normalizeBadgeWorkspaceKeys([...keys]);
}

/**
 * Counts deduplicated `(serverId, workspaceId)` pairs with a currently visible, clickable
 * reminder published by the rendered sidebar.
 */
export function selectMacDockBadgeCount(
  state: SidebarActionableWorkspacesState,
  availability?: HostBlockerAvailability,
): number | undefined {
  const count = selectSidebarActionableWorkspaceKeys(state, availability).size;
  return count > 0 ? count : undefined;
}

export interface MacDockBadgeKeysSyncTracker {
  /**
   * Returns true on the very first sync (even when `nextKeys` is empty, so a fresh page load
   * sends `[]` to clear any stale OS dock badge) and whenever the set of workspace keys changes
   * thereafter (including same-count swaps to different workspaces).
   */
  shouldSync: (nextKeys: readonly string[]) => boolean;
}

export function createMacDockBadgeKeysSyncTracker(): MacDockBadgeKeysSyncTracker {
  let hasSynced = false;
  let lastKeys: readonly string[] = EMPTY_BADGE_WORKSPACE_KEYS;
  return {
    shouldSync: (nextKeys) => {
      const normalized = normalizeBadgeWorkspaceKeys(nextKeys);
      if (hasSynced && areNormalizedKeysEqual(normalized, lastKeys)) return false;
      hasSynced = true;
      lastKeys = normalized;
      return true;
    },
  };
}

export async function syncMacDockBadgeWorkspaceKeys(
  desktopWindow: Pick<DesktopWindowBridge, "setBadgeWorkspaceKeys" | "setBadgeCount"> | null,
  keys: readonly string[],
): Promise<void> {
  if (!desktopWindow) return;
  const normalized = normalizeBadgeWorkspaceKeys(keys);
  if (typeof desktopWindow.setBadgeWorkspaceKeys === "function") {
    await desktopWindow.setBadgeWorkspaceKeys(normalized);
    return;
  }
  if (typeof desktopWindow.setBadgeCount === "function") {
    await desktopWindow.setBadgeCount(normalized.length > 0 ? normalized.length : undefined);
  }
}

function selectEmptyBadgeWorkspaceKeys(): readonly string[] {
  return EMPTY_BADGE_WORKSPACE_KEYS;
}

export function useMacDockBadgeSync(serverIds: readonly string[], isMacDesktop: boolean): void {
  const hostPermissionAvailability = useHostPermissionAvailability(serverIds, isMacDesktop);
  const selectDockBadgeKeys = useMemo(() => {
    if (!isMacDesktop) return selectEmptyBadgeWorkspaceKeys;
    return (state: SidebarActionableWorkspacesState) =>
      selectMacDockBadgeWorkspaceKeys(state, hostPermissionAvailability);
  }, [hostPermissionAvailability, isMacDesktop]);
  const dockBadgeKeys = useSidebarActionableWorkspacesStore(useShallow(selectDockBadgeKeys));
  const dockBadgeSyncRef = useRef<MacDockBadgeKeysSyncTracker | null>(null);

  useEffect(() => {
    if (!isMacDesktop) return;
    dockBadgeSyncRef.current ??= createMacDockBadgeKeysSyncTracker();
    if (!dockBadgeSyncRef.current.shouldSync(dockBadgeKeys)) return;
    const desktopWindow = getDesktopHost()?.window?.getCurrentWindow?.() ?? null;
    if (!desktopWindow) return;
    void syncMacDockBadgeWorkspaceKeys(desktopWindow, dockBadgeKeys).catch((error) => {
      console.warn("[useFaviconStatus] Failed to update macOS dock badge", error);
    });
  }, [dockBadgeKeys, isMacDesktop]);
}

export interface MacDockBadgeSyncTracker {
  /**
   * Returns true on the very first sync (even when `nextCount` is `undefined`, so a fresh page
   * load clears any stale OS dock badge) and whenever `nextCount` changes thereafter.
   */
  shouldSync: (nextCount: number | undefined) => boolean;
}

export function createMacDockBadgeSyncTracker(): MacDockBadgeSyncTracker {
  let hasSynced = false;
  let lastCount: number | undefined;
  return {
    shouldSync: (nextCount) => {
      if (hasSynced && nextCount === lastCount) return false;
      hasSynced = true;
      lastCount = nextCount;
      return true;
    },
  };
}

import { describe, expect, it, vi } from "vitest";
import {
  collectLocatableProjectModeWorkspaceKeys,
  createUnreadAwareWorkspaceVisibilityPolicy,
  hasSidebarOrdinaryUnreadWorkspace,
  selectSidebarOrdinaryUnreadWorkspaceKeys,
  type HostBlockerAvailability,
  type SidebarActionableWorkspacesState,
  type SidebarVisibleWorkspaceCandidate,
} from "@/components/sidebar/sidebar-actionable-workspaces";
import { selectSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  createMacDockBadgeKeysSyncTracker,
  createMacDockBadgeSyncTracker,
  selectMacDockBadgeCount,
  selectMacDockBadgeWorkspaceKeys,
  syncMacDockBadgeWorkspaceKeys,
} from "./desktop-badge-state";

const ALL_ONLINE: HostBlockerAvailability = {
  canHandlePermissions: () => true,
};

function candidate(
  overrides: Partial<SidebarVisibleWorkspaceCandidate> & { workspaceId: string },
): SidebarVisibleWorkspaceCandidate {
  return {
    serverId: "srv-a",
    archivingAt: null,
    statusBucket: "done",
    hasPermissionBlocker: false,
    ...overrides,
  };
}

describe("desktop-badge-state", () => {
  it("returns undefined when there are no ordinary unread conclusions (excluding standalone permissions and failures)", () => {
    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({ workspaceId: "ws-done", statusBucket: "done" }),
          candidate({ workspaceId: "ws-running", statusBucket: "running" }),
          candidate({ workspaceId: "ws-bare-attention", statusBucket: "attention" }),
          candidate({ workspaceId: "ws-failed", statusBucket: "failed" }),
          candidate({
            workspaceId: "ws-permission",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
          candidate({
            workspaceId: "ws-archiving-failed",
            statusBucket: "failed",
            archivingAt: "2026-07-12T12:00:00.000Z",
          }),
        ],
      },
      unreadSources: {},
    };
    expect(selectMacDockBadgeCount(state, ALL_ONLINE)).toBeUndefined();
    expect(selectMacDockBadgeWorkspaceKeys(state, ALL_ONLINE)).toEqual([]);
  });

  it("counts deduplicated (serverId, workspaceId) ordinary unread conclusions across hosts while excluding standalone permissions and persistent failures", () => {
    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({ workspaceId: "ws-failed-only", statusBucket: "failed" }),
          candidate({
            workspaceId: "ws-multi",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
          candidate({
            serverId: "srv-b",
            workspaceId: "ws-perm-only",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
        ],
      },
      unreadSources: {
        unread: [
          { serverId: "srv-a", workspaceId: "ws-multi" },
          { serverId: "srv-a", workspaceId: "ws-multi" },
          { serverId: "srv-b", workspaceId: "ws-multi" },
          { serverId: "srv-a", workspaceId: "ws-unread-only" },
        ],
      },
    };
    // srv-a:ws-multi (coexists with permission, deduped to 1), srv-b:ws-multi (distinct host),
    // srv-a:ws-unread-only -> 3. ws-failed-only and srv-b:ws-perm-only are excluded.
    expect(selectMacDockBadgeCount(state, ALL_ONLINE)).toBe(3);
    expect(selectSidebarOrdinaryUnreadWorkspaceKeys(state)).toEqual(
      new Set([
        JSON.stringify(["srv-a", "ws-multi"]),
        JSON.stringify(["srv-b", "ws-multi"]),
        JSON.stringify(["srv-a", "ws-unread-only"]),
      ]),
    );
    expect(hasSidebarOrdinaryUnreadWorkspace(state, "srv-a", "ws-multi")).toBe(true);
    expect(hasSidebarOrdinaryUnreadWorkspace(state, "srv-a", "ws-failed-only")).toBe(false);
    expect(hasSidebarOrdinaryUnreadWorkspace(state, "srv-b", "ws-perm-only")).toBe(false);
  });

  it("keeps ordinary unread count independent of standalone permission host availability", () => {
    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({
            serverId: "srv-a",
            workspaceId: "ws-permission",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
        ],
      },
      unreadSources: {
        unread: [{ serverId: "srv-a", workspaceId: "ws-unread" }],
      },
    };
    const offline: HostBlockerAvailability = {
      canHandlePermissions: () => false,
    };
    expect(selectMacDockBadgeCount(state, offline)).toBe(1);
    expect(selectMacDockBadgeCount(state, ALL_ONLINE)).toBe(1);
  });

  it("always syncs the initial empty dock badge count so stale OS badges are cleared on fresh load", () => {
    const tracker = createMacDockBadgeSyncTracker();
    expect(tracker.shouldSync(undefined)).toBe(true);
    expect(tracker.shouldSync(undefined)).toBe(false);
    expect(tracker.shouldSync(2)).toBe(true);
    expect(tracker.shouldSync(2)).toBe(false);
    expect(tracker.shouldSync(1)).toBe(true);
    expect(tracker.shouldSync(undefined)).toBe(true);
    expect(tracker.shouldSync(undefined)).toBe(false);
  });

  it("deduplicates initial non-empty counts cleanly as well", () => {
    const tracker = createMacDockBadgeSyncTracker();
    expect(tracker.shouldSync(3)).toBe(true);
    expect(tracker.shouldSync(3)).toBe(false);
    expect(tracker.shouldSync(undefined)).toBe(true);
  });

  it("returns sorted, deduplicated ordinary unread workspace keys for multi-window badge sync", () => {
    const emptyState: SidebarActionableWorkspacesState = {
      visibleRowSources: {},
      unreadSources: {},
    };
    expect(selectMacDockBadgeWorkspaceKeys(emptyState, ALL_ONLINE)).toEqual([]);

    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({ serverId: "srv-b", workspaceId: "ws-failed-only", statusBucket: "failed" }),
          candidate({
            serverId: "srv-a",
            workspaceId: "ws-1",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
        ],
      },
      unreadSources: {
        unread: [
          { serverId: "srv-b", workspaceId: "ws-2" },
          { serverId: "srv-a", workspaceId: "ws-1" },
          { serverId: "srv-a", workspaceId: "ws-1" },
        ],
      },
    };
    expect(selectMacDockBadgeWorkspaceKeys(state, ALL_ONLINE)).toEqual([
      JSON.stringify(["srv-a", "ws-1"]),
      JSON.stringify(["srv-b", "ws-2"]),
    ]);
  });

  it("keeps unread workspaces past the 7-row default limit visible and limits locatable pinned workspaces to rendered rows", () => {
    const makePlacement = (
      id: string,
    ): { p: SidebarWorkspacePlacement; e: SidebarWorkspaceEntry } => {
      const workspaceKey = `srv:${id}`;
      const p: SidebarWorkspacePlacement = {
        workspaceKey,
        serverId: "srv",
        workspaceId: id,
        projectViewKey: "proj-1",
        projectName: "Repo",
        projectKind: "git",
        workspaceKind: "local_checkout",
        workspaceDirectory: `/repo/${id}`,
        name: id,
      };
      const e: SidebarWorkspaceEntry = {
        ...p,
        workspaceDirectory: `/repo/${id}`,
        workspaceDirectoryLabel: `/repo/${id}`,
        title: null,
        currentBranch: null,
        statusBucket: "done",
        archivingAt: null,
        statusEnteredAt: null,
        diffStat: null,
        prHint: null,
        archiveHasUncommittedChanges: null,
        archiveUnpushedCommitCount: null,
        scripts: [],
        hasRunningScripts: false,
      };
      return { p, e };
    };

    const projectItems = Array.from({ length: 10 }, (_, i) => makePlacement(`ws-${i + 1}`));
    const pinnedItems = Array.from({ length: 21 }, (_, i) => makePlacement(`pin-${i + 1}`));
    const entriesByKey = new Map<string, SidebarWorkspaceEntry>([
      ...projectItems.map((item) => [item.e.workspaceKey, item.e] as const),
      ...pinnedItems.map((item) => [item.e.workspaceKey, item.e] as const),
    ]);
    const unreadKeys = new Set(["srv:ws-9"]);
    const policy = createUnreadAwareWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(
      entriesByKey,
      unreadKeys,
    );
    const visibility = selectSidebarGroupVisibility({
      items: projectItems.map((item) => item.p),
      expanded: false,
      selection: null,
      policy,
    });
    expect(visibility.visibleItems.map((item) => item.workspaceId)).toEqual([
      "ws-1",
      "ws-2",
      "ws-3",
      "ws-4",
      "ws-5",
      "ws-6",
      "ws-7",
      "ws-9",
    ]);

    const project: SidebarProjectEntry = {
      viewKey: "proj-1",
      projectName: "Repo",
      projectKind: "git",
      iconWorkingDir: "/repo",
      hosts: [
        {
          serverId: "srv",
          projectId: "proj-1",
          iconWorkingDir: "/repo",
          worktreeSupport: "supported",
        },
      ],
      workspaces: projectItems.map((item) => item.p),
    };
    const pinnedVisibility = selectSidebarGroupVisibility({
      items: pinnedItems.map((item) => item.p),
      expanded: false,
      selection: null,
      policy: { kind: "pinned" },
    });
    const locatable = collectLocatableProjectModeWorkspaceKeys({
      pinnedChats: pinnedItems.map((item) => item.p),
      pinnedCollapsed: false,
      leadingPinnedChat: pinnedVisibility.leadingItem,
      visiblePinnedChats: pinnedVisibility.visibleItems,
      unpinnedProjects: [project],
      projectsCount: 1,
      sidebarFilterEmpty: false,
      workspaceEntriesByKey: entriesByKey,
    });
    expect(locatable.has("srv:ws-9")).toBe(true);
    expect(locatable.has("srv:pin-20")).toBe(true);
    expect(locatable.has("srv:pin-21")).toBe(false);

    const locatableWhenPinnedCollapsed = collectLocatableProjectModeWorkspaceKeys({
      pinnedChats: pinnedItems.map((item) => item.p),
      pinnedCollapsed: true,
      leadingPinnedChat: pinnedVisibility.leadingItem,
      visiblePinnedChats: pinnedVisibility.visibleItems,
      unpinnedProjects: [project],
      projectsCount: 1,
      sidebarFilterEmpty: false,
      workspaceEntriesByKey: entriesByKey,
    });
    expect(locatableWhenPinnedCollapsed.has("srv:pin-1")).toBe(false);
    expect(locatableWhenPinnedCollapsed.has("srv:ws-9")).toBe(true);
  });

  it("syncs initial empty key sets, detects same-count workspace swaps, and suppresses equivalent sets", () => {
    const tracker = createMacDockBadgeKeysSyncTracker();
    // Initial empty sync clears stale OS badge state.
    expect(tracker.shouldSync([])).toBe(true);
    expect(tracker.shouldSync([])).toBe(false);

    // Adding one workspace syncs; repeating it does not.
    expect(tracker.shouldSync(["srv-a:ws-1"])).toBe(true);
    expect(tracker.shouldSync(["srv-a:ws-1"])).toBe(false);

    // Swapping to a different workspace with the same count (1 -> 1) MUST sync.
    expect(tracker.shouldSync(["srv-a:ws-2"])).toBe(true);
    expect(tracker.shouldSync(["srv-a:ws-2"])).toBe(false);

    // Order-insensitive / duplicate-insensitive set comparison suppresses equivalent sets.
    expect(tracker.shouldSync(["srv-a:ws-2", "srv-a:ws-1"])).toBe(true);
    expect(tracker.shouldSync(["srv-a:ws-1", "srv-a:ws-2", "srv-a:ws-1"])).toBe(false);

    // Same-count 2 -> 2 swap MUST sync.
    expect(tracker.shouldSync(["srv-a:ws-1", "srv-a:ws-3"])).toBe(true);

    // Clearing back to empty syncs once.
    expect(tracker.shouldSync([])).toBe(true);
    expect(tracker.shouldSync([])).toBe(false);
  });

  it("prefers setBadgeWorkspaceKeys when available and falls back to setBadgeCount when absent", async () => {
    const setBadgeWorkspaceKeys = vi.fn(async () => {});
    const setBadgeCount = vi.fn(async () => {});

    await syncMacDockBadgeWorkspaceKeys({ setBadgeWorkspaceKeys, setBadgeCount }, []);
    await syncMacDockBadgeWorkspaceKeys({ setBadgeWorkspaceKeys, setBadgeCount }, [
      "srv-b:ws-2",
      "srv-a:ws-1",
    ]);
    expect(setBadgeWorkspaceKeys.mock.calls).toEqual([[[]], [["srv-a:ws-1", "srv-b:ws-2"]]]);
    expect(setBadgeCount).not.toHaveBeenCalled();

    const legacySetBadgeCount = vi.fn(async () => {});
    await syncMacDockBadgeWorkspaceKeys({ setBadgeCount: legacySetBadgeCount }, []);
    await syncMacDockBadgeWorkspaceKeys({ setBadgeCount: legacySetBadgeCount }, ["srv-a:ws-1"]);
    await syncMacDockBadgeWorkspaceKeys({ setBadgeCount: legacySetBadgeCount }, []);
    expect(legacySetBadgeCount.mock.calls).toEqual([[undefined], [1], [undefined]]);
  });
});

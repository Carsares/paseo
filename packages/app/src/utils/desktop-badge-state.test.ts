import { describe, expect, it, vi } from "vitest";
import type {
  HostBlockerAvailability,
  SidebarActionableWorkspacesState,
  SidebarVisibleWorkspaceCandidate,
} from "@/components/sidebar/sidebar-actionable-workspaces";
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
  it("returns undefined when no visible sidebar reminders are actionable", () => {
    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({ workspaceId: "ws-done", statusBucket: "done" }),
          candidate({ workspaceId: "ws-running", statusBucket: "running" }),
          candidate({ workspaceId: "ws-bare-attention", statusBucket: "attention" }),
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
  });

  it("counts deduplicated visible failures, online provider permissions, and confirmed unread conclusions across hosts", () => {
    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({ workspaceId: "ws-failed", statusBucket: "failed" }),
          candidate({
            workspaceId: "ws-multi",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
          candidate({
            serverId: "srv-b",
            workspaceId: "ws-multi",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
        ],
      },
      unreadSources: {
        unread: [
          { serverId: "srv-a", workspaceId: "ws-multi" },
          { serverId: "srv-a", workspaceId: "ws-unread-only" },
        ],
      },
    };
    // srv-a:ws-failed, srv-a:ws-multi (deduped across permission/unread),
    // srv-b:ws-multi (distinct host), srv-a:ws-unread-only -> 4
    expect(selectMacDockBadgeCount(state, ALL_ONLINE)).toBe(4);
  });

  it("drops cached permissions when their host disconnects and restores them on reconnect", () => {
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
      unreadSources: {},
    };
    const offline: HostBlockerAvailability = {
      canHandlePermissions: () => false,
    };
    expect(selectMacDockBadgeCount(state, offline)).toBeUndefined();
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

  it("returns sorted, deduplicated actionable workspace keys for multi-window badge sync", () => {
    const emptyState: SidebarActionableWorkspacesState = {
      visibleRowSources: {},
      unreadSources: {},
    };
    expect(selectMacDockBadgeWorkspaceKeys(emptyState, ALL_ONLINE)).toEqual([]);

    const state: SidebarActionableWorkspacesState = {
      visibleRowSources: {
        list: [
          candidate({ serverId: "srv-b", workspaceId: "ws-2", statusBucket: "failed" }),
          candidate({
            serverId: "srv-a",
            workspaceId: "ws-1",
            statusBucket: "needs_input",
            hasPermissionBlocker: true,
          }),
        ],
      },
      unreadSources: {
        unread: [{ serverId: "srv-a", workspaceId: "ws-1" }],
      },
    };
    expect(selectMacDockBadgeWorkspaceKeys(state, ALL_ONLINE)).toEqual([
      JSON.stringify(["srv-a", "ws-1"]),
      JSON.stringify(["srv-b", "ws-2"]),
    ]);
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

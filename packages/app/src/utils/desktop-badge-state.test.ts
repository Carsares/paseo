import { QueryClient } from "@tanstack/react-query";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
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
import {
  hasUnreadConclusionCoordinates,
  selectSidebarUnreadConclusions,
  type SidebarAttentionSession,
} from "@/components/sidebar/sidebar-unread-conclusions";
import { selectSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { applyTopicReadSnapshotToCache } from "@/topic-read/queries";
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

  it("keeps outer workspace unread indicator and macOS Dock 1-to-1 with authoritative workspaceTopicReadEntries across cold start, partial read, stale revision rejection, and final clear", () => {
    const localQueryClient = new QueryClient();
    const serverId = "srv-modern";
    const main = {
      id: "main-1",
      status: "idle",
      title: "Main Control",
      workspaceId: "ws-main",
      parentAgentId: null,
      archivedAt: null,
      background: false,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    } as unknown as Agent;
    const rawSubagent = {
      id: "sub-1",
      status: "idle",
      title: "Worker",
      workspaceId: "ws-main",
      parentAgentId: "main-1",
      archivedAt: null,
      background: false,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date("2026-01-01T00:00:05Z"),
      updatedAt: new Date("2026-01-01T00:00:05Z"),
      labels: {},
    } as unknown as Agent;
    const wsMain = {
      id: "ws-main",
      name: "Main Workspace",
      title: null,
      projectDisplayName: "Paseo",
      projectCustomName: null,
      archivingAt: null,
      topic: { mainAgentId: "main-1" },
    } as unknown as WorkspaceDescriptor;
    const sessions: Record<string, SidebarAttentionSession> = {
      [serverId]: {
        agents: new Map([
          [main.id, main],
          [rawSubagent.id, rawSubagent],
        ]),
        workspaces: new Map([[wsMain.id, wsMain]]),
        serverInfo: {
          features: {
            workspaceTopicReadState: true,
            workspaceTopicReadEntries: true,
            teamConclusionAttention: true,
          },
        } as SidebarAttentionSession["serverInfo"],
      },
    };

    const publishState = (): SidebarActionableWorkspacesState => {
      const items = selectSidebarUnreadConclusions(sessions, { queryClient: localQueryClient });
      return {
        visibleRowSources: {},
        unreadSources: {
          sidebar: items
            .filter(hasUnreadConclusionCoordinates)
            .map((item) => ({ serverId: item.serverId, workspaceId: item.workspaceId })),
        },
      };
    };

    // Cold before snapshot: raw finished subagent does NOT create a green dot or Dock badge.
    expect(selectMacDockBadgeCount(publishState(), ALL_ONLINE)).toBeUndefined();
    expect(hasSidebarOrdinaryUnreadWorkspace(publishState(), serverId, "ws-main")).toBe(false);

    // Cold snapshot arrives with 2 unread formal entries -> outer unread = true, Dock = 1 workspace.
    const entries = [
      {
        entryId: "e1",
        kind: "finding" as const,
        preview: "Finding: One",
        timestampMs: 1_000,
        topicKey: "msg:q1",
      },
      {
        entryId: "e2",
        kind: "proposal" as const,
        preview: "Proposal: Two",
        timestampMs: 2_000,
        topicKey: "msg:q2",
      },
    ];
    applyTopicReadSnapshotToCache(localQueryClient, serverId, {
      workspaceId: "ws-main",
      mainAgentId: "main-1",
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 2,
      summary: { epoch: "ep-1", entries, unreadEntryIds: ["e1", "e2"] },
    });
    expect(hasSidebarOrdinaryUnreadWorkspace(publishState(), serverId, "ws-main")).toBe(true);
    expect(selectMacDockBadgeCount(publishState(), ALL_ONLINE)).toBe(1);
    expect(selectMacDockBadgeWorkspaceKeys(publishState(), ALL_ONLINE)).toEqual([
      JSON.stringify([serverId, "ws-main"]),
    ]);

    // Marking e1 read leaves e2 unread -> outer green dot and Dock STILL 1.
    applyTopicReadSnapshotToCache(localQueryClient, serverId, {
      workspaceId: "ws-main",
      mainAgentId: "main-1",
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 3,
      summary: { epoch: "ep-1", entries, unreadEntryIds: ["e2"] },
    });
    expect(hasSidebarOrdinaryUnreadWorkspace(publishState(), serverId, "ws-main")).toBe(true);
    expect(selectMacDockBadgeCount(publishState(), ALL_ONLINE)).toBe(1);

    // Stale older snapshot (revision 1 with empty unread) is rejected -> outer + Dock stay 1.
    applyTopicReadSnapshotToCache(localQueryClient, serverId, {
      workspaceId: "ws-main",
      mainAgentId: "main-1",
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 1,
      summary: { epoch: "ep-1", entries, unreadEntryIds: [] },
    });
    expect(hasSidebarOrdinaryUnreadWorkspace(publishState(), serverId, "ws-main")).toBe(true);
    expect(selectMacDockBadgeCount(publishState(), ALL_ONLINE)).toBe(1);

    // Marking e2 read clears unreadEntryIds -> outer green dot clears and Dock drops to undefined/[].
    applyTopicReadSnapshotToCache(localQueryClient, serverId, {
      workspaceId: "ws-main",
      mainAgentId: "main-1",
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 4,
      summary: { epoch: "ep-1", entries, unreadEntryIds: [] },
    });
    expect(hasSidebarOrdinaryUnreadWorkspace(publishState(), serverId, "ws-main")).toBe(false);
    expect(selectMacDockBadgeCount(publishState(), ALL_ONLINE)).toBeUndefined();
    expect(selectMacDockBadgeWorkspaceKeys(publishState(), ALL_ONLINE)).toEqual([]);
  });
});

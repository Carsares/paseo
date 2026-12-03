import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { SidebarStateBucket } from "@/hooks/sidebar-workspaces-view-model";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { WorkspaceBlocker } from "@/workspace-blockers/model";
import { selectSidebarGroupVisibility } from "./sidebar-group-visibility";
import type { SidebarWorkspaceGroup } from "./sidebar-labels";
import {
  collectVisibleProjectModeWorkspaceEntries,
  collectVisibleStatusModeWorkspaceEntries,
  createRuntimeHostBlockerAvailability,
  selectSidebarActionableWorkspaceKeys,
  toSidebarVisibleWorkspaceCandidate,
  useSidebarActionableWorkspacesStore,
  type HostBlockerAvailability,
} from "./sidebar-actionable-workspaces";

const ALL_ONLINE: HostBlockerAvailability = {
  canHandlePermissions: () => true,
};

function makeBlocker(kind: WorkspaceBlocker["kind"], id: string): WorkspaceBlocker {
  if (kind === "permission") {
    return {
      id,
      kind: "permission",
      title: "Approve bash",
      source: "Agent",
      timestamp: null,
      summary: null,
      target: { kind: "permission", agentId: "agent-1", requestId: id },
    };
  }
  return {
    id,
    kind: "authorization",
    title: "Authorize operation",
    source: "Main",
    timestamp: null,
    summary: null,
    target: { kind: "authorization", agentId: "agent-1", requestId: id, topicId: null },
  };
}

function makeWorkspace(input: {
  serverId?: string;
  workspaceId: string;
  projectViewKey?: string;
  statusBucket?: SidebarStateBucket;
  archivingAt?: string | null;
  blockers?: readonly WorkspaceBlocker[];
}): { placement: SidebarWorkspacePlacement; entry: SidebarWorkspaceEntry } {
  const serverId = input.serverId ?? "srv-a";
  const projectViewKey = input.projectViewKey ?? "proj-1";
  const workspaceKey = `${serverId}:${input.workspaceId}`;
  const workspaceDirectory = `/repo/${input.workspaceId}`;
  const placement: SidebarWorkspacePlacement = {
    workspaceKey,
    serverId,
    workspaceId: input.workspaceId,
    projectViewKey,
    projectName: "Repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    workspaceDirectory,
    name: input.workspaceId,
  };
  const entry: SidebarWorkspaceEntry = {
    ...placement,
    workspaceDirectory,
    workspaceDirectoryLabel: workspaceDirectory,
    title: null,
    currentBranch: null,
    statusBucket: input.statusBucket ?? "done",
    archivingAt: input.archivingAt ?? null,
    statusEnteredAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    blockers: input.blockers,
  };
  return { placement, entry };
}

function makeProject(
  viewKey: string,
  workspaces: readonly SidebarWorkspacePlacement[],
): SidebarProjectEntry {
  return {
    viewKey,
    projectName: viewKey,
    projectKind: "git",
    iconWorkingDir: "/repo",
    hosts: [
      {
        serverId: "srv-a",
        projectId: viewKey,
        iconWorkingDir: "/repo",
        worktreeSupport: "supported",
      },
    ],
    workspaces: [...workspaces],
  };
}

afterEach(() => {
  useSidebarActionableWorkspacesStore.getState().reset();
});

describe("sidebar-actionable-workspaces", () => {
  it("hides collapsed pinned and project rows and enforces the 20-row pinned limit unless selected or expanded", () => {
    const pinnedItems = Array.from({ length: 21 }, (_, index) =>
      makeWorkspace({
        workspaceId: `pin-${index + 1}`,
        statusBucket: index === 20 ? "failed" : "done",
      }),
    );
    const projectFailed = makeWorkspace({
      workspaceId: "proj-failed",
      projectViewKey: "proj-1",
      statusBucket: "failed",
    });
    const workspaceEntriesByKey = new Map<string, SidebarWorkspaceEntry>([
      ...pinnedItems.map((item) => [item.entry.workspaceKey, item.entry] as const),
      [projectFailed.entry.workspaceKey, projectFailed.entry],
    ]);
    const pinnedPlacements = pinnedItems.map((item) => item.placement);
    const project = makeProject("proj-1", [projectFailed.placement]);

    const resolveProjectMode = (options: {
      pinnedCollapsed?: boolean;
      pinnedExpanded?: boolean;
      projectCollapsed?: boolean;
      selection?: { serverId: string; workspaceId: string } | null;
      sidebarFilterEmpty?: boolean;
    }) => {
      const pinnedVisibility = selectSidebarGroupVisibility({
        items: pinnedPlacements,
        expanded: options.pinnedExpanded ?? false,
        policy: { kind: "pinned" },
        selection: options.selection ?? null,
      });
      return collectVisibleProjectModeWorkspaceEntries({
        pinnedChats: pinnedPlacements,
        pinnedCollapsed: options.pinnedCollapsed ?? false,
        leadingPinnedChat: pinnedVisibility.leadingItem,
        visiblePinnedChats: pinnedVisibility.visibleItems,
        unpinnedProjects: [project],
        projectsCount: 1,
        collapsedProjectKeys: options.projectCollapsed ? new Set(["proj-1"]) : new Set(),
        expandedProjectKeys: new Set(),
        sidebarFilterEmpty: options.sidebarFilterEmpty ?? false,
        selection: options.selection ?? null,
        workspaceEntriesByKey,
      });
    };

    // Unselected 21st pinned row is hidden behind Show more; uncollapsed project failure is visible.
    const defaultRows = resolveProjectMode({});
    expect(defaultRows.map((entry) => entry.workspaceId)).not.toContain("pin-21");
    expect(defaultRows.map((entry) => entry.workspaceId)).toContain("proj-failed");

    // Collapsing the project hides proj-failed; 21st pinned row is still hidden.
    const collapsedProjectRows = resolveProjectMode({ projectCollapsed: true });
    expect(
      selectSidebarActionableWorkspaceKeys(
        {
          visibleRowSources: {
            list: collapsedProjectRows.map(toSidebarVisibleWorkspaceCandidate),
          },
          unreadSources: {},
        },
        ALL_ONLINE,
      ),
    ).toEqual(new Set());

    // Selecting the 21st pinned row hoists it to leadingItem so it becomes clickable and counted.
    const selected21stRows = resolveProjectMode({
      projectCollapsed: true,
      selection: { serverId: "srv-a", workspaceId: "pin-21" },
    });
    expect(
      selectSidebarActionableWorkspaceKeys(
        {
          visibleRowSources: {
            list: selected21stRows.map(toSidebarVisibleWorkspaceCandidate),
          },
          unreadSources: {},
        },
        ALL_ONLINE,
      ),
    ).toEqual(new Set([JSON.stringify(["srv-a", "pin-21"])]));

    // Expanding pinned section exposes the 21st row even when unselected.
    const expandedPinnedRows = resolveProjectMode({
      projectCollapsed: true,
      pinnedExpanded: true,
    });
    expect(expandedPinnedRows.map((entry) => entry.workspaceId)).toContain("pin-21");

    // Collapsing pinned section hides all pinned rows (even if expanded).
    const collapsedPinnedRows = resolveProjectMode({
      projectCollapsed: true,
      pinnedCollapsed: true,
      pinnedExpanded: true,
    });
    expect(collapsedPinnedRows).toEqual([]);

    // Independent unread conclusion still counts even when both pinned and project sections are collapsed.
    expect(
      selectSidebarActionableWorkspaceKeys(
        {
          visibleRowSources: {
            list: collapsedPinnedRows.map(toSidebarVisibleWorkspaceCandidate),
          },
          unreadSources: {
            unread: [{ serverId: "srv-a", workspaceId: "pin-21" }],
          },
        },
        ALL_ONLINE,
      ),
    ).toEqual(new Set([JSON.stringify(["srv-a", "pin-21"])]));
  });

  it("hides collapsed status/topic groups and enforces pinned limits in status/topic mode", () => {
    const pinned = Array.from(
      { length: 21 },
      (_, index) =>
        makeWorkspace({
          workspaceId: `pin-${index + 1}`,
          statusBucket: index === 20 ? "needs_input" : "done",
          blockers: index === 20 ? [makeBlocker("permission", "perm-21")] : undefined,
        }).entry,
    );
    const groupFailed = makeWorkspace({
      workspaceId: "group-failed",
      statusBucket: "failed",
    }).entry;
    const groups: SidebarWorkspaceGroup[] = [
      {
        key: "failed",
        label: "Failed",
        rows: [groupFailed],
        leading: { kind: "status", bucket: "failed" },
      },
    ];

    const resolveStatusMode = (options: {
      pinnedCollapsed?: boolean;
      pinnedExpanded?: boolean;
      groupCollapsed?: boolean;
      selection?: { serverId: string; workspaceId: string } | null;
      sidebarFilterEmpty?: boolean;
    }) => {
      const pinnedVisibility = selectSidebarGroupVisibility({
        items: pinned,
        expanded: options.pinnedExpanded ?? false,
        policy: { kind: "pinned" },
        selection: options.selection ?? null,
      });
      return collectVisibleStatusModeWorkspaceEntries({
        pinnedWorkspaces: pinned,
        pinnedCollapsed: options.pinnedCollapsed ?? false,
        leadingPinnedWorkspace: pinnedVisibility.leadingItem,
        visiblePinnedWorkspaces: pinnedVisibility.visibleItems,
        groups,
        collapsedWorkspaceGroupKeys: options.groupCollapsed ? new Set(["failed"]) : new Set(),
        expandedGroupKeys: new Set(),
        sidebarFilterEmpty: options.sidebarFilterEmpty ?? false,
        selection: options.selection ?? null,
      });
    };

    expect(
      resolveStatusMode({ groupCollapsed: true }).map((entry) => entry.workspaceId),
    ).not.toContain("group-failed");
    expect(
      resolveStatusMode({ groupCollapsed: true }).map((entry) => entry.workspaceId),
    ).not.toContain("pin-21");

    const selected21st = resolveStatusMode({
      groupCollapsed: true,
      selection: { serverId: "srv-a", workspaceId: "pin-21" },
    });
    expect(
      selectSidebarActionableWorkspaceKeys(
        {
          visibleRowSources: { status: selected21st.map(toSidebarVisibleWorkspaceCandidate) },
          unreadSources: {},
        },
        ALL_ONLINE,
      ),
    ).toEqual(new Set([JSON.stringify(["srv-a", "pin-21"])]));

    const uncollapsedGroup = resolveStatusMode({ pinnedCollapsed: true, groupCollapsed: false });
    expect(uncollapsedGroup.map((entry) => entry.workspaceId)).toEqual(["group-failed"]);

    const filterEmpty = resolveStatusMode({ pinnedCollapsed: true, sidebarFilterEmpty: true });
    expect(filterEmpty).toEqual([]);
  });

  it("counts only visible sidebar permission/failed/unread reminders, ignores authorization-only rows, gates permissions on availability, and separates cross-host IDs", () => {
    const authorizationOnlyEntry = makeWorkspace({
      serverId: "srv-online",
      workspaceId: "ws-auth-only",
      statusBucket: "done",
      blockers: [makeBlocker("authorization", "auth-1")],
    }).entry;
    const permissionEntry = makeWorkspace({
      serverId: "srv-stale-perm",
      workspaceId: "ws-shared",
      statusBucket: "needs_input",
      blockers: [makeBlocker("permission", "perm-1")],
    }).entry;
    const onlineMulti = makeWorkspace({
      serverId: "srv-online",
      workspaceId: "ws-shared",
      statusBucket: "needs_input",
      blockers: [makeBlocker("authorization", "auth-2"), makeBlocker("permission", "perm-2")],
    }).entry;
    const bareAttention = makeWorkspace({
      serverId: "srv-online",
      workspaceId: "ws-bare",
      statusBucket: "attention",
    }).entry;
    const archivingFailed = makeWorkspace({
      serverId: "srv-online",
      workspaceId: "ws-archiving",
      statusBucket: "failed",
      archivingAt: "2026-07-12T12:00:00.000Z",
    }).entry;

    const state = {
      visibleRowSources: {
        list: [
          authorizationOnlyEntry,
          permissionEntry,
          onlineMulti,
          bareAttention,
          archivingFailed,
        ].map(toSidebarVisibleWorkspaceCandidate),
      },
      unreadSources: {
        unread: [{ serverId: "srv-online", workspaceId: "ws-shared" }],
      },
    };

    const offlineAvailability: HostBlockerAvailability = {
      canHandlePermissions: (serverId) => serverId === "srv-online",
    };

    // Authorization-only rows (no sidebar yellow dot) and stale-client permissions are excluded;
    // bare attention & archiving excluded; onlineMulti deduplicates permission + unread to 1.
    expect(selectSidebarActionableWorkspaceKeys(state, offlineAvailability)).toEqual(
      new Set([JSON.stringify(["srv-online", "ws-shared"])]),
    );

    // Once srv-stale-perm confirms permissions, srv-stale-perm:ws-shared and srv-online:ws-shared count separately.
    const reconnectedAvailability: HostBlockerAvailability = {
      canHandlePermissions: () => true,
    };
    expect(selectSidebarActionableWorkspaceKeys(state, reconnectedAvailability)).toEqual(
      new Set([
        JSON.stringify(["srv-online", "ws-shared"]),
        JSON.stringify(["srv-stale-perm", "ws-shared"]),
      ]),
    );
  });

  it("clears sources cleanly on mode switch or unmount without disturbing other active sources", () => {
    const store = useSidebarActionableWorkspacesStore.getState();
    const projectCandidate = toSidebarVisibleWorkspaceCandidate(
      makeWorkspace({ workspaceId: "ws-project", statusBucket: "failed" }).entry,
    );
    const statusCandidate = toSidebarVisibleWorkspaceCandidate(
      makeWorkspace({ workspaceId: "ws-status", statusBucket: "failed" }).entry,
    );

    store.setVisibleRowSource("project-list", [projectCandidate]);
    store.setUnreadSource("unread-section", [{ serverId: "srv-a", workspaceId: "ws-unread" }]);
    expect(
      selectSidebarActionableWorkspaceKeys(
        useSidebarActionableWorkspacesStore.getState(),
        ALL_ONLINE,
      ),
    ).toEqual(
      new Set([JSON.stringify(["srv-a", "ws-project"]), JSON.stringify(["srv-a", "ws-unread"])]),
    );

    // Switching group mode clears the old list and publishes the new list while unread persists.
    store.clearVisibleRowSource("project-list");
    store.setVisibleRowSource("status-list", [statusCandidate]);
    expect(
      selectSidebarActionableWorkspaceKeys(
        useSidebarActionableWorkspacesStore.getState(),
        ALL_ONLINE,
      ),
    ).toEqual(
      new Set([JSON.stringify(["srv-a", "ws-status"]), JSON.stringify(["srv-a", "ws-unread"])]),
    );

    // Unmounting both clears count to empty.
    store.clearVisibleRowSource("status-list");
    store.clearUnreadSource("unread-section");
    expect(
      selectSidebarActionableWorkspaceKeys(
        useSidebarActionableWorkspacesStore.getState(),
        ALL_ONLINE,
      ),
    ).toEqual(new Set());
  });

  it("holds permission badge sources after same-client online reconnect until the permission directory reconfirms on the new epoch", () => {
    const runtime = getHostRuntimeStore();
    const client = new DaemonClient({ url: "ws://unused.test", clientId: "perm-epoch-test" });
    let snapshot: Pick<
      HostRuntimeSnapshot,
      "client" | "clientGeneration" | "connectionEpoch" | "connectionStatus"
    > = {
      client,
      clientGeneration: 2,
      connectionEpoch: 1,
      connectionStatus: "online",
    };
    const spy = vi
      .spyOn(runtime, "getSnapshot")
      .mockImplementation((id) => (id === "srv-perm" ? (snapshot as HostRuntimeSnapshot) : null));
    try {
      const candidate = toSidebarVisibleWorkspaceCandidate(
        makeWorkspace({
          serverId: "srv-perm",
          workspaceId: "ws-perm",
          statusBucket: "needs_input",
          blockers: [makeBlocker("permission", "perm-1")],
        }).entry,
      );
      const state = { visibleRowSources: { list: [candidate] }, unreadSources: {} };

      // Before initial directory confirmation, permissions are withheld.
      expect(
        selectSidebarActionableWorkspaceKeys(
          state,
          createRuntimeHostBlockerAvailability({
            "srv-perm": { client, clientGeneration: 2, agentDirectoryConfirmedSource: null },
          }),
        ),
      ).toEqual(new Set());

      // Once confirmed on epoch 1, permissions count.
      const confirmedEpoch1 = {
        "srv-perm": {
          client,
          clientGeneration: 2,
          agentDirectoryConfirmedSource: { clientGeneration: 2, connectionEpoch: 1 },
        },
      };
      expect(
        selectSidebarActionableWorkspaceKeys(
          state,
          createRuntimeHostBlockerAvailability(confirmedEpoch1),
        ),
      ).toEqual(new Set([JSON.stringify(["srv-perm", "ws-perm"])]));

      // Same-client reconnect bumps connectionEpoch to 2: stale epoch-1 confirmation is rejected.
      snapshot = { ...snapshot, connectionEpoch: 2 };
      expect(
        selectSidebarActionableWorkspaceKeys(
          state,
          createRuntimeHostBlockerAvailability(confirmedEpoch1),
        ),
      ).toEqual(new Set());

      // Once directory sync reconfirms epoch 2, permission source is restored.
      const confirmedEpoch2 = {
        "srv-perm": {
          client,
          clientGeneration: 2,
          agentDirectoryConfirmedSource: { clientGeneration: 2, connectionEpoch: 2 },
        },
      };
      expect(
        selectSidebarActionableWorkspaceKeys(
          state,
          createRuntimeHostBlockerAvailability(confirmedEpoch2),
        ),
      ).toEqual(new Set([JSON.stringify(["srv-perm", "ws-perm"])]));
    } finally {
      spy.mockRestore();
    }
  });
});

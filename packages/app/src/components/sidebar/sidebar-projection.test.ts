import { i18n } from "@/i18n/i18next";
import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { aggregateSidebarStateBuckets } from "@/utils/sidebar-agent-state";
import type { WorkspaceBlocker } from "@/workspace-blockers/model";
import {
  buildSidebarProjection,
  createSidebarActionEntrySelector,
  filterActiveWorkspacePermissions,
  filterVisibleSidebarWorkspaces,
} from "./sidebar-projection";

function makeWorkspace(
  id: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"] = "done",
  labels: string[] = [],
  projectViewKey = "project",
) {
  const placement: SidebarWorkspacePlacement = {
    workspaceKey: `srv:${id}`,
    serverId: "srv",
    workspaceId: id,
    projectViewKey,
    projectName: "Project",
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
  };
  const entry: SidebarWorkspaceEntry = {
    ...placement,
    workspaceDirectory: "",
    workspaceDirectoryLabel: "",
    title: null,
    currentBranch: null,
    statusBucket,
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    labels,
  };
  return { placement, entry };
}

function makeProject(
  workspaces: SidebarWorkspacePlacement[],
  viewKey = "project",
): SidebarProjectEntry {
  return {
    viewKey,
    projectName: "Project",
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: [
      {
        serverId: "srv",
        projectId: viewKey,
        iconWorkingDir: `/repo/${viewKey}`,
        worktreeSupport: "supported" as const,
      },
    ],
    workspaces,
  };
}

function projectionInput(options?: {
  groupMode?: "topic" | "project" | "status";
  pinnedCollapsed?: boolean;
}) {
  const pinned = makeWorkspace("pinned", "running");
  const unpinned = makeWorkspace("unpinned", "needs_input");
  return {
    projects: [makeProject([pinned.placement, unpinned.placement])],
    pinnedKeys: {
      pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
      pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
    },
    pinnedWorkspaceOrder: [],
    workspaceEntriesByKey: new Map([
      [pinned.entry.workspaceKey, pinned.entry],
      [unpinned.entry.workspaceKey, unpinned.entry],
    ]),
    projectNamesByViewKey: new Map([["project", "Project"]]),
    groupMode: options?.groupMode ?? ("project" as const),
    pinnedCollapsed: options?.pinnedCollapsed ?? false,
    collapsedProjectKeys: new Set<string>(),
    collapsedWorkspaceGroupKeys: new Set<string>(),
    t: i18n.t,
  };
}

/**
 * Two projects, one workspace each, both labelled — so every grouping mode puts rows from more
 * than one project on screen, and a mode that asked for fewer icons than it renders would show it.
 */
function twoProjectInput(groupMode: "topic" | "project" | "status") {
  const first = makeWorkspace("first", "running", ["Urgent"], "project");
  const second = makeWorkspace("second", "needs_input", ["Backend"], "other-project");
  return {
    ...projectionInput({ groupMode }),
    projects: [makeProject([first.placement]), makeProject([second.placement], "other-project")],
    pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
    workspaceEntriesByKey: new Map([
      [first.entry.workspaceKey, first.entry],
      [second.entry.workspaceKey, second.entry],
    ]),
    projectNamesByViewKey: new Map([
      ["project", "Project"],
      ["other-project", "Other project"],
    ]),
  };
}

describe("buildSidebarProjection", () => {
  it("moves status groups and project summaries together after an approval clears", () => {
    const input = twoProjectInput("status");
    const select = createSidebarActionEntrySelector();
    const blocker: WorkspaceBlocker = {
      id: "approval",
      kind: "permission",
      title: "Export",
      source: "Agent",
      timestamp: null,
      summary: null,
      target: { kind: "permission", agentId: "agent", requestId: "approval" },
    };
    const before = select(input.workspaceEntriesByKey, new Map(), (entry) =>
      entry.workspaceId === "second" ? [blocker] : [],
    );
    const after = select(input.workspaceEntriesByKey, new Map(), () => []);
    expect(
      buildSidebarProjection({ ...input, workspaceEntriesByKey: before }).workspaceGroups.map(
        ({ key }) => key,
      ),
    ).toEqual(["needs_input", "running"]);
    expect(
      buildSidebarProjection({ ...input, workspaceEntriesByKey: after }).workspaceGroups.map(
        ({ key }) => key,
      ),
    ).toEqual(["running", "done"]);
    expect(
      aggregateSidebarStateBuckets([...before.values()].map(({ statusBucket }) => statusBucket)),
    ).toBe("needs_input");
    expect(
      aggregateSidebarStateBuckets([...after.values()].map(({ statusBucket }) => statusBucket)),
    ).toBe("running");
    expect(after.get("srv:first")).toBe(before.get("srv:first"));
    expect(after.get("srv:second")?.blockers).toEqual([]);
  });

  // The rule that outlived the bug it was written for: a project icon is fetched per project, so
  // whatever a mode groups by, the rows it produces can only reference projects already covered.
  for (const groupMode of ["topic", "project", "status"] as const) {
    it(`covers every row ${groupMode} grouping renders with a project icon target`, () => {
      const projection = buildSidebarProjection(twoProjectInput(groupMode));
      const covered = new Set(projection.projectIconTargets.map((target) => target.projectViewKey));

      // Every leading visual the sidebar can paint from this projection: pinned rows, grouped
      // rows, project headers and the rows under them.
      const renderedProjectViewKeys = new Set<string>();
      for (const entry of projection.pinnedGroups.pinnedChats) {
        renderedProjectViewKeys.add(entry.projectViewKey);
      }
      for (const group of projection.workspaceGroups) {
        for (const entry of group.rows) renderedProjectViewKeys.add(entry.projectViewKey);
      }
      for (const project of projection.pinnedGroups.unpinnedProjects) {
        renderedProjectViewKeys.add(project.viewKey);
        for (const entry of project.workspaces) renderedProjectViewKeys.add(entry.projectViewKey);
      }

      expect([...renderedProjectViewKeys].sort()).toEqual(["other-project", "project"]);
      expect([...renderedProjectViewKeys].filter((viewKey) => !covered.has(viewKey))).toEqual([]);
    });
  }

  it("uses one pin-aware projection for project rows and shortcut order", () => {
    const projection = buildSidebarProjection(projectionInput());

    expect(projection.pinnedGroups.pinnedChats.map((entry) => entry.workspaceId)).toEqual([
      "pinned",
    ]);
    const remainingProject = projection.pinnedGroups.unpinnedProjects[0];
    expect(remainingProject?.workspaces.map((entry) => entry.workspaceId)).toEqual(["unpinned"]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("keeps pinned chats above status groups and removes them from those groups", () => {
    const projection = buildSidebarProjection(projectionInput({ groupMode: "status" }));

    expect(projection.workspaceGroups.map((group) => group.key)).toEqual(["needs_input"]);
    expect(projection.workspaceGroups[0]?.rows.map((entry) => entry.workspaceId)).toEqual([
      "unpinned",
    ]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("does not number pinned chats while the pinned section is collapsed", () => {
    const projection = buildSidebarProjection(
      projectionInput({ groupMode: "status", pinnedCollapsed: true }),
    );

    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("projects 3-state topic groups and shortcut order in topic mode", () => {
    const projection = buildSidebarProjection(projectionInput({ groupMode: "topic" }));

    expect(projection.workspaceGroups.map((group) => group.key)).toEqual(["topic:pending_action"]);
    expect(projection.workspaceGroups[0]?.rows.map((entry) => entry.workspaceId)).toEqual([
      "unpinned",
    ]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("filters out permissions on closed agents and hides non-topic unblocked failures in topic mode", () => {
    const closedPerm = {
      key: "closed:1",
      agentId: "closed",
      request: { id: "1", provider: "codex" as const, name: "Bash", kind: "tool" as const },
      agent: {
        id: "closed",
        title: "Closed",
        workspaceId: "ws-1",
        archivedAt: null,
        background: false,
      },
    };
    const livePerm = {
      key: "live:2",
      agentId: "live",
      request: { id: "2", provider: "codex" as const, name: "Bash", kind: "tool" as const },
      agent: {
        id: "live",
        title: "Live",
        workspaceId: "ws-1",
        archivedAt: null,
        background: false,
      },
    };
    const agents = new Map([
      ["closed", { status: "closed" as const }],
      ["live", { status: "idle" as const }],
    ]);
    expect(filterActiveWorkspacePermissions([closedPerm, livePerm], agents, undefined)).toEqual([
      livePerm,
    ]);

    const hiddenFailed = makeWorkspace("legacy-failed", "failed").entry;
    const topicFailed = makeWorkspace("topic-failed", "failed").entry;
    const result = filterVisibleSidebarWorkspaces({
      workspaceEntriesByKey: new Map([
        [hiddenFailed.workspaceKey, hiddenFailed],
        [topicFailed.workspaceKey, topicFailed],
      ]),
      topicFactsByWorkspaceKey: new Map([
        [
          hiddenFailed.workspaceKey,
          {
            isTopic: false,
            setupStatus: null,
            createdAt: null,
            lastUserMessageAt: null,
            completedAt: null,
            pendingDurableCount: 0,
            hasActiveWorkspaceAgent: false,
          },
        ],
        [
          topicFailed.workspaceKey,
          {
            isTopic: true,
            setupStatus: null,
            createdAt: null,
            lastUserMessageAt: null,
            completedAt: null,
            pendingDurableCount: 0,
            hasActiveWorkspaceAgent: false,
          },
        ],
      ]),
      groupMode: "topic",
      showBackground: false,
      resolvedProjectFilters: [],
      labelFilter: { labels: [] },
    });
    expect([...result.filteredWorkspaceEntriesByKey.keys()]).toEqual([topicFailed.workspaceKey]);
    expect(result.hiddenNonTopicCount).toBe(1);
  });
});

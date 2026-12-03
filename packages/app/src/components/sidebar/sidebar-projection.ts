import type { TFunction } from "i18next";
import equal from "fast-deep-equal";
import { buildStatusGroups } from "@/hooks/sidebar-status-view-model";
import {
  splitPinnedSidebarGroups,
  type PinnedSidebarGroups,
  type PinnedSidebarKeys,
} from "@/hooks/use-sidebar-pins";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import type { WorkspaceSort } from "@/projects/workspace-structure";
import type { Agent } from "@/stores/session-store";
import type { SidebarGroupMode, SidebarLabelFilter } from "@/stores/sidebar-view-store";
import {
  resolveSidebarProjectIconTargets,
  type SidebarProjectIconTarget,
} from "@/utils/sidebar-project-row-model";
import {
  buildSidebarShortcutSections,
  type SidebarShortcutModel,
  type SidebarShortcutSection,
} from "@/utils/sidebar-shortcuts";
import type { WorkspaceBlocker, WorkspacePermission } from "@/workspace-blockers/model";
import { isWorkspaceDeferred } from "@/workspace-deferral/model";
import {
  filterWorkspacesByLabels,
  statusWorkspaceGroups,
  topicWorkspaceGroups,
  type SidebarWorkspaceGroup,
} from "./sidebar-labels";
import { filterWorkspacesByProjects } from "./sidebar-project-filter";
import {
  buildTopicGroups,
  resolveWorkspaceActionBucket,
  shouldShowInSidebarTopicMode,
  type TopicWorkspaceFacts,
} from "./sidebar-topic-view-model";

const EMPTY_TOPIC_FACTS: ReadonlyMap<string, TopicWorkspaceFacts> = new Map();

export function resolveActiveSidebarServerIds(
  allServerIds: readonly string[],
  hostFilters: readonly string[],
): readonly string[] {
  if (hostFilters.length === 0) return allServerIds;
  const selected = new Set(hostFilters);
  const matched = allServerIds.filter((id) => selected.has(id));
  return matched.length > 0 ? matched : allServerIds;
}

export function hasTopicOnServers(
  serverIds: readonly string[],
  workspacesByServer: Readonly<
    Record<string, ReadonlyMap<string, { topic?: unknown }> | undefined>
  >,
): boolean {
  for (const serverId of serverIds) {
    const workspaces = workspacesByServer[serverId];
    if (!workspaces) continue;
    for (const descriptor of workspaces.values()) {
      if (descriptor.topic) return true;
    }
  }
  return false;
}

export function groupLiveAgentsByWorkspaceIdentity<
  TAgent extends Pick<Agent, "workspaceId" | "archivedAt" | "background" | "status">,
>(
  agentsByServer: Readonly<Record<string, ReadonlyMap<string, TAgent> | undefined>>,
): Map<string, TAgent[]> {
  const result = new Map<string, TAgent[]>();
  for (const [serverId, agents] of Object.entries(agentsByServer)) {
    if (!agents) continue;
    for (const agent of agents.values()) {
      if (!agent.workspaceId || agent.archivedAt || agent.background || agent.status === "closed") {
        continue;
      }
      const identity = `${serverId}\0${agent.workspaceId}`;
      const bucket = result.get(identity);
      if (bucket) bucket.push(agent);
      else result.set(identity, [agent]);
    }
  }
  return result;
}

export function filterActiveWorkspacePermissions(
  permissions: readonly WorkspacePermission[] | undefined,
  agents: ReadonlyMap<string, Pick<Agent, "status">> | undefined,
  agentDetails: ReadonlyMap<string, Pick<Agent, "status">> | undefined,
): readonly WorkspacePermission[] | undefined {
  if (!permissions?.length) return permissions;
  return permissions.filter((permission) => {
    const agent = agents?.get(permission.agentId) ?? agentDetails?.get(permission.agentId);
    return agent?.status !== "closed";
  });
}

export interface VisibleSidebarWorkspacesResult {
  filteredWorkspaceEntriesByKey: Map<string, SidebarWorkspaceEntry>;
  hiddenNonTopicCount: number;
  hasAnyTopicsBeforeFilter: boolean;
}

export function filterVisibleSidebarWorkspaces(input: {
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  topicFactsByWorkspaceKey: ReadonlyMap<string, TopicWorkspaceFacts>;
  groupMode: SidebarGroupMode;
  showBackground: boolean;
  resolvedProjectFilters: readonly string[];
  labelFilter: SidebarLabelFilter;
}): VisibleSidebarWorkspacesResult {
  const nonDeferred = [...input.workspaceEntriesByKey.values()].filter(
    (workspace) =>
      !isWorkspaceDeferred(workspace) && (input.showBackground || !workspace.background),
  );
  const anyTopicsBeforeFilter = nonDeferred.some(
    (workspace) => input.topicFactsByWorkspaceKey.get(workspace.workspaceKey)?.isTopic === true,
  );
  const byProject = filterWorkspacesByProjects({
    workspaces: nonDeferred,
    projectFilters: input.resolvedProjectFilters,
  });
  const filtered = filterWorkspacesByLabels({
    workspaces: byProject,
    ...input.labelFilter,
  });
  if (input.groupMode !== "topic") {
    return {
      filteredWorkspaceEntriesByKey: new Map(
        filtered.map((workspace) => [workspace.workspaceKey, workspace]),
      ),
      hiddenNonTopicCount: 0,
      hasAnyTopicsBeforeFilter: anyTopicsBeforeFilter,
    };
  }
  const topicOnly = filtered.filter((workspace) =>
    shouldShowInSidebarTopicMode(
      workspace,
      input.topicFactsByWorkspaceKey.get(workspace.workspaceKey),
    ),
  );
  return {
    filteredWorkspaceEntriesByKey: new Map(
      topicOnly.map((workspace) => [workspace.workspaceKey, workspace]),
    ),
    hiddenNonTopicCount: filtered.length - topicOnly.length,
    hasAnyTopicsBeforeFilter: anyTopicsBeforeFilter,
  };
}

export function createSidebarActionEntrySelector() {
  let previousRaw: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();
  let previous: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();
  return (
    raw: ReadonlyMap<string, SidebarWorkspaceEntry>,
    facts: ReadonlyMap<string, TopicWorkspaceFacts>,
    getBlockers: (entry: SidebarWorkspaceEntry) => readonly WorkspaceBlocker[],
  ): ReadonlyMap<string, SidebarWorkspaceEntry> => {
    const entries = new Map<string, SidebarWorkspaceEntry>();
    const previousKeys = previous.keys();
    let unchanged = raw.size === previous.size;
    for (const [key, entry] of raw) {
      const blockers = getBlockers(entry);
      const statusBucket = resolveWorkspaceActionBucket(
        { statusBucket: entry.statusBucket, blockers },
        facts.get(key),
      );
      const prior = previous.get(key);
      const canReuse =
        prior &&
        previousRaw.get(key) === entry &&
        prior.statusBucket === statusBucket &&
        equal(prior.blockers, blockers);
      const next = canReuse ? prior : { ...entry, blockers, statusBucket };
      entries.set(key, next);
      unchanged = previousKeys.next().value === key && next === prior && unchanged;
    }
    previousRaw = raw;
    if (!unchanged) previous = entries;
    return previous;
  };
}

export interface SidebarProjection {
  pinnedGroups: PinnedSidebarGroups;
  workspaceGroups: SidebarWorkspaceGroup[];
  /**
   * The project icons this projection needs fetched, keyed by `projectViewKey` — one per project,
   * whatever the mode groups by. It sits here rather than beside `useProjectIcons` in the list
   * because it is the same `projects` the rows above are projected from: a mode that renders a
   * row can only ever ask for an icon this list already covers. It used to be derived in the
   * list, under a `groupMode === "status"` gate written when status was the only mode that put
   * icons on rows.
   */
  projectIconTargets: SidebarProjectIconTarget[];
  shortcutModel: SidebarShortcutModel;
}

export interface SidebarProjectionInput {
  projects: SidebarProjectEntry[];
  pinnedKeys: PinnedSidebarKeys;
  pinnedWorkspaceOrder: string[];
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projectNamesByViewKey: Map<string, string>;
  groupMode: SidebarGroupMode;
  workspaceSort?: WorkspaceSort;
  topicFactsByWorkspaceKey?: ReadonlyMap<string, TopicWorkspaceFacts>;
  pinnedCollapsed: boolean;
  collapsedProjectKeys: ReadonlySet<string>;
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  t: TFunction;
}

export function buildSidebarProjection(input: SidebarProjectionInput): SidebarProjection {
  const pinnedGroups = splitPinnedSidebarGroups({
    projects: input.projects,
    keys: input.pinnedKeys,
    pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
  });
  const pinnedWorkspaceKeys = new Set(input.pinnedKeys.pinnedWorkspaceKeys);
  const unpinnedWorkspaces = Array.from(input.workspaceEntriesByKey.values()).filter(
    (workspace) => !pinnedWorkspaceKeys.has(workspace.workspaceKey),
  );
  // One switch decides both what the list groups by and what the keyboard shortcuts walk, so the
  // two cannot disagree and a new grouping mode is a compile error here rather than a silent
  // fall-through to the project rows.
  const workspaceGroups = buildWorkspaceGroups(input, unpinnedWorkspaces);

  const sections: SidebarShortcutSection[] = [];
  if (!input.pinnedCollapsed) {
    sections.push({ workspaces: pinnedGroups.pinnedChats });
  }
  if (input.groupMode === "project") {
    sections.push(
      ...pinnedGroups.unpinnedProjects.map((project) => ({
        workspaces: project.workspaces,
        collapsed: input.collapsedProjectKeys.has(project.viewKey),
      })),
    );
  } else {
    sections.push(
      ...workspaceGroups.map((group) => ({
        workspaces: group.rows,
        collapsed: input.collapsedWorkspaceGroupKeys.has(group.key),
      })),
    );
  }

  return {
    pinnedGroups,
    workspaceGroups,
    projectIconTargets: resolveSidebarProjectIconTargets(input.projects),
    shortcutModel: buildSidebarShortcutSections({ sections }),
  };
}

/** Project mode keeps its project headers and groups nothing; status mode groups the rows. */
function buildWorkspaceGroups(
  input: SidebarProjectionInput,
  unpinnedWorkspaces: SidebarWorkspaceEntry[],
): SidebarWorkspaceGroup[] {
  switch (input.groupMode) {
    case "project":
      return [];
    case "status":
      return statusWorkspaceGroups(
        buildStatusGroups(unpinnedWorkspaces, input.projectNamesByViewKey, input.t),
      );
    case "topic":
      return topicWorkspaceGroups(
        buildTopicGroups({
          workspaces: unpinnedWorkspaces,
          factsByWorkspaceKey: input.topicFactsByWorkspaceKey ?? EMPTY_TOPIC_FACTS,
          projectNamesByViewKey: input.projectNamesByViewKey,
          workspaceSort: input.workspaceSort ?? "lastPrompt",
          t: input.t,
        }),
      );
  }
}

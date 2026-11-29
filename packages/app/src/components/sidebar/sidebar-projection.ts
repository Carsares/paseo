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
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import {
  resolveSidebarProjectIconTargets,
  type SidebarProjectIconTarget,
} from "@/utils/sidebar-project-row-model";
import {
  buildSidebarShortcutSections,
  type SidebarShortcutModel,
  type SidebarShortcutSection,
} from "@/utils/sidebar-shortcuts";
import type { WorkspaceBlocker } from "@/workspace-blockers/model";
import {
  statusWorkspaceGroups,
  topicWorkspaceGroups,
  type SidebarWorkspaceGroup,
} from "./sidebar-labels";
import {
  buildTopicGroups,
  resolveWorkspaceActionBucket,
  type TopicWorkspaceFacts,
} from "./sidebar-topic-view-model";

const EMPTY_TOPIC_FACTS: ReadonlyMap<string, TopicWorkspaceFacts> = new Map();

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

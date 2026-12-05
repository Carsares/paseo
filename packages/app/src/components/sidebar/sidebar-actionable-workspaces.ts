import { useEffect, useId, useMemo, useReducer, useRef, useSyncExternalStore } from "react";
import { create } from "zustand";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { queryClient } from "@/data/query-client";
import type { SidebarStateBucket } from "@/hooks/sidebar-workspaces-view-model";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore, type SessionState } from "@/stores/session-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import type { WorkspaceTopicReadObservationScope } from "@/topic-read/observation";
import { retainWorkspaceTopicReadScope } from "@/topic-read/queries";
import { workspaceBlockerScopeKey } from "@/workspace-blockers/model";
import {
  createWorkspaceVisibilityPolicy,
  selectSidebarGroupVisibility,
} from "./sidebar-group-visibility";
import type { SidebarWorkspaceGroup } from "./sidebar-labels";
import {
  areSidebarAttentionItemsEqual,
  areTopicReadObservationScopesEqual,
  hasUnreadConclusionCoordinates,
  selectSidebarTopicReadObservationScopes,
  selectSidebarUnreadConclusions,
  type SidebarAttentionItem,
  type SidebarUnreadConclusionsOptions,
} from "./sidebar-unread-conclusions";

export interface SidebarActionableWorkspaceScope {
  serverId: string;
  workspaceId: string;
}

export interface SidebarVisibleWorkspaceCandidate {
  serverId: string;
  workspaceId: string;
  archivingAt: string | null;
  statusBucket: SidebarStateBucket;
  hasPermissionBlocker: boolean;
}

export interface HostBlockerAvailability {
  canHandlePermissions: (serverId: string) => boolean;
}

export interface SidebarActionableWorkspacesState {
  visibleRowSources: Readonly<Record<string, readonly SidebarVisibleWorkspaceCandidate[]>>;
  unreadSources: Readonly<Record<string, readonly SidebarActionableWorkspaceScope[]>>;
}

interface SidebarActionableWorkspacesStore extends SidebarActionableWorkspacesState {
  setVisibleRowSource: (
    sourceId: string,
    rows: readonly SidebarVisibleWorkspaceCandidate[],
  ) => void;
  clearVisibleRowSource: (sourceId: string) => void;
  setUnreadSource: (sourceId: string, scopes: readonly SidebarActionableWorkspaceScope[]) => void;
  clearUnreadSource: (sourceId: string) => void;
  reset: () => void;
}

export const STATUS_GROUP_VISIBILITY_POLICY = {
  kind: "workspaces" as const,
  getStatusBucket: (workspace: SidebarWorkspaceEntry) => workspace.statusBucket,
};

type BlockerSessionSnapshot = Pick<
  SessionState,
  "client" | "clientGeneration" | "agentDirectoryConfirmedSource"
>;

type BlockerRuntimeSnapshot = Pick<
  HostRuntimeSnapshot,
  "connectionStatus" | "client" | "clientGeneration" | "connectionEpoch"
>;

function noopUnsubscribe() {}

export function isHostPermissionDirectoryConfirmed(
  source: BlockerRuntimeSnapshot | null,
  session: BlockerSessionSnapshot | undefined,
): boolean {
  if (source?.connectionStatus !== "online" || !source.client) return false;
  const confirmed = session?.agentDirectoryConfirmedSource;
  return (
    session?.client === source.client &&
    session?.clientGeneration === source.clientGeneration &&
    confirmed?.clientGeneration === source.clientGeneration &&
    confirmed?.connectionEpoch === source.connectionEpoch
  );
}

export function createRuntimeHostBlockerAvailability(
  sessions: Readonly<
    Record<string, BlockerSessionSnapshot | undefined>
  > = useSessionStore.getState().sessions,
): HostBlockerAvailability {
  const runtime = getHostRuntimeStore();
  return {
    canHandlePermissions: (serverId) =>
      isHostPermissionDirectoryConfirmed(runtime.getSnapshot(serverId), sessions[serverId]),
  };
}

function subscribeHostAndSession(
  subscribeHost: (listener: () => void) => () => void,
  listener: () => void,
): () => void {
  const unsubscribeHost = subscribeHost(listener);
  const unsubscribeSession = useSessionStore.subscribe(listener);
  return () => {
    unsubscribeHost();
    unsubscribeSession();
  };
}

export function useHostPermissionAvailability(
  serverIds: readonly string[],
  enabled = true,
): HostBlockerAvailability {
  const store = getHostRuntimeStore();
  const readSnapshot = () => {
    if (!enabled || serverIds.length === 0) return "";
    const sessions = useSessionStore.getState().sessions;
    const confirmedIds = serverIds.filter((serverId) =>
      isHostPermissionDirectoryConfirmed(store.getSnapshot(serverId), sessions[serverId]),
    );
    return confirmedIds.length > 0 ? JSON.stringify(confirmedIds) : "";
  };
  const confirmedSnapshot = useSyncExternalStore(
    (onStoreChange) =>
      enabled
        ? subscribeHostAndSession((listener) => store.subscribeAll(listener), onStoreChange)
        : noopUnsubscribe,
    readSnapshot,
    readSnapshot,
  );

  return useMemo(() => {
    const permissionHosts = new Set<string>(
      confirmedSnapshot ? (JSON.parse(confirmedSnapshot) as string[]) : [],
    );
    return {
      canHandlePermissions: (serverId) => permissionHosts.has(serverId),
    };
  }, [confirmedSnapshot]);
}

export function useCanHandleHostPermissions(serverId: string, enabled = true): boolean {
  const store = getHostRuntimeStore();
  const readSnapshot = () => {
    if (!enabled) return false;
    return isHostPermissionDirectoryConfirmed(
      store.getSnapshot(serverId),
      useSessionStore.getState().sessions[serverId],
    );
  };
  return useSyncExternalStore(
    (onStoreChange) =>
      enabled
        ? subscribeHostAndSession((listener) => store.subscribe(serverId, listener), onStoreChange)
        : noopUnsubscribe,
    readSnapshot,
    readSnapshot,
  );
}

export function toSidebarVisibleWorkspaceCandidate(
  entry: Pick<
    SidebarWorkspaceEntry,
    "serverId" | "workspaceId" | "archivingAt" | "statusBucket" | "blockers"
  >,
): SidebarVisibleWorkspaceCandidate {
  const hasPermissionBlocker = Boolean(
    entry.blockers?.some((blocker) => blocker.kind === "permission"),
  );
  return {
    serverId: entry.serverId,
    workspaceId: entry.workspaceId,
    archivingAt: entry.archivingAt,
    statusBucket: entry.statusBucket,
    hasPermissionBlocker,
  };
}

export function isSidebarVisibleWorkspaceCandidateActionable(
  candidate: SidebarVisibleWorkspaceCandidate,
  availability: HostBlockerAvailability = createRuntimeHostBlockerAvailability(),
): boolean {
  if (candidate.archivingAt !== null) return false;
  if (candidate.statusBucket === "failed") return true;
  return candidate.hasPermissionBlocker && availability.canHandlePermissions(candidate.serverId);
}

/**
 * Deduplicated `(serverId, workspaceId)` keys for ordinary unread conclusions currently exposed
 * by the rendered sidebar. Shared 1-to-1 by the macOS Dock badge, expanded workspace rows, and
 * collapsed project unread counts — never includes standalone permissions or persistent failures.
 */
export function selectSidebarOrdinaryUnreadWorkspaceKeys(
  state: SidebarActionableWorkspacesState,
): Set<string> {
  const unread = new Set<string>();
  for (const scopes of Object.values(state.unreadSources)) {
    for (const scope of scopes) {
      unread.add(workspaceBlockerScopeKey(scope));
    }
  }
  return unread;
}

export function hasSidebarOrdinaryUnreadWorkspace(
  state: SidebarActionableWorkspacesState,
  serverId: string,
  workspaceId: string,
): boolean {
  for (const scopes of Object.values(state.unreadSources)) {
    for (const scope of scopes) {
      if (scope.serverId === serverId && scope.workspaceId === workspaceId) return true;
    }
  }
  return false;
}

/**
 * Composite `"serverId:workspaceId"` keys currently rendered as visible workspace rows.
 * Used by grouped (status/topic) modes so Dock and sidebar never count hidden/collapsed rows.
 */
export function selectVisibleRowWorkspaceKeys(
  state: SidebarActionableWorkspacesState,
): Set<string> {
  const keys = new Set<string>();
  for (const rows of Object.values(state.visibleRowSources)) {
    for (const row of rows) {
      keys.add(`${row.serverId}:${row.workspaceId}`);
    }
  }
  return keys;
}

export function createUnreadAwareWorkspaceVisibilityPolicy<T extends { workspaceKey: string }>(
  entriesByKey: ReadonlyMap<string, { statusBucket: SidebarStateBucket }>,
  unreadWorkspaceKeys?: ReadonlySet<string>,
) {
  if (!unreadWorkspaceKeys || unreadWorkspaceKeys.size === 0) {
    return createWorkspaceVisibilityPolicy<T>(entriesByKey);
  }
  return {
    kind: "workspaces" as const,
    getStatusBucket: (item: T): SidebarStateBucket => {
      if (unreadWorkspaceKeys.has(item.workspaceKey)) return "attention";
      return entriesByKey.get(item.workspaceKey)?.statusBucket ?? "done";
    },
  };
}

/**
 * Workspaces in project mode that have a visible, locatable unread surface in the sidebar:
 * - currently rendered pinned rows (never collapsed pinned or >20 rows hidden behind Show more),
 * - all workspaces inside unpinned projects (expanded projects keep unread rows past the 7-row
 *   limit; collapsed project headers show the matching unread count/indicator).
 */
export function collectLocatableProjectModeWorkspaceKeys(input: {
  pinnedChats: readonly SidebarWorkspacePlacement[];
  pinnedCollapsed: boolean;
  leadingPinnedChat: SidebarWorkspacePlacement | null;
  visiblePinnedChats: readonly SidebarWorkspacePlacement[];
  unpinnedProjects: readonly SidebarProjectEntry[];
  projectsCount: number;
  sidebarFilterEmpty: boolean;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
}): Set<string> {
  const locatable = new Set<string>();
  const addPlacement = (placement: SidebarWorkspacePlacement) => {
    if (input.workspaceEntriesByKey.has(placement.workspaceKey)) {
      locatable.add(placement.workspaceKey);
    }
  };

  if (input.pinnedChats.length > 0 && !input.pinnedCollapsed) {
    if (input.leadingPinnedChat) addPlacement(input.leadingPinnedChat);
    for (const placement of input.visiblePinnedChats) addPlacement(placement);
  }

  if (!input.sidebarFilterEmpty && input.projectsCount > 0) {
    for (const project of input.unpinnedProjects) {
      for (const placement of project.workspaces) addPlacement(placement);
    }
  }

  return locatable;
}

/**
 * Deduplicated `(serverId, workspaceId)` keys with a real, visible reminder currently exposed
 * by the rendered sidebar:
 * - confirmed unread conclusions published for visible sidebar workspaces (never `navigationOnly`),
 * - logically visible workspace rows with an actionable online provider permission, or
 * - logically visible failed workspace rows.
 */
export function selectSidebarActionableWorkspaceKeys(
  state: SidebarActionableWorkspacesState,
  availability: HostBlockerAvailability = createRuntimeHostBlockerAvailability(),
): Set<string> {
  const actionable = selectSidebarOrdinaryUnreadWorkspaceKeys(state);
  for (const rows of Object.values(state.visibleRowSources)) {
    for (const row of rows) {
      if (isSidebarVisibleWorkspaceCandidateActionable(row, availability)) {
        actionable.add(workspaceBlockerScopeKey(row));
      }
    }
  }
  return actionable;
}

export function collectVisibleProjectModeWorkspaceEntries(input: {
  pinnedChats: readonly SidebarWorkspacePlacement[];
  pinnedCollapsed: boolean;
  leadingPinnedChat: SidebarWorkspacePlacement | null;
  visiblePinnedChats: readonly SidebarWorkspacePlacement[];
  unpinnedProjects: readonly SidebarProjectEntry[];
  projectsCount: number;
  collapsedProjectKeys: ReadonlySet<string>;
  expandedProjectKeys: ReadonlySet<string>;
  sidebarFilterEmpty: boolean;
  selection: ActiveWorkspaceSelection | null;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  unreadWorkspaceKeys?: ReadonlySet<string>;
}): SidebarWorkspaceEntry[] {
  const visible: SidebarWorkspaceEntry[] = [];
  const pushPlacement = (placement: SidebarWorkspacePlacement) => {
    const entry = input.workspaceEntriesByKey.get(placement.workspaceKey);
    if (entry) visible.push(entry);
  };

  if (input.pinnedChats.length > 0 && !input.pinnedCollapsed) {
    if (input.leadingPinnedChat) pushPlacement(input.leadingPinnedChat);
    for (const placement of input.visiblePinnedChats) pushPlacement(placement);
  }

  if (!input.sidebarFilterEmpty && input.projectsCount > 0) {
    const visibilityPolicy = createUnreadAwareWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(
      input.workspaceEntriesByKey,
      input.unreadWorkspaceKeys,
    );
    for (const project of input.unpinnedProjects) {
      if (input.collapsedProjectKeys.has(project.viewKey) || project.workspaces.length === 0) {
        continue;
      }
      const { leadingItem, visibleItems } = selectSidebarGroupVisibility({
        items: project.workspaces,
        selection: input.selection,
        expanded: input.expandedProjectKeys.has(project.viewKey),
        policy: visibilityPolicy,
      });
      if (leadingItem) pushPlacement(leadingItem);
      for (const placement of visibleItems) pushPlacement(placement);
    }
  }

  return visible;
}

export function collectVisibleStatusModeWorkspaceEntries(input: {
  pinnedWorkspaces: readonly SidebarWorkspaceEntry[];
  pinnedCollapsed: boolean;
  leadingPinnedWorkspace: SidebarWorkspaceEntry | null;
  visiblePinnedWorkspaces: readonly SidebarWorkspaceEntry[];
  groups: readonly SidebarWorkspaceGroup[];
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  expandedGroupKeys: ReadonlySet<string>;
  sidebarFilterEmpty: boolean;
  selection: ActiveWorkspaceSelection | null;
}): SidebarWorkspaceEntry[] {
  const visible: SidebarWorkspaceEntry[] = [];

  if (input.pinnedWorkspaces.length > 0 && !input.pinnedCollapsed) {
    if (input.leadingPinnedWorkspace) visible.push(input.leadingPinnedWorkspace);
    for (const workspace of input.visiblePinnedWorkspaces) visible.push(workspace);
  }

  if (!input.sidebarFilterEmpty) {
    for (const group of input.groups) {
      if (input.collapsedWorkspaceGroupKeys.has(group.key)) continue;
      const { leadingItem, visibleItems } = selectSidebarGroupVisibility({
        items: group.rows,
        selection: input.selection,
        expanded: input.expandedGroupKeys.has(group.key),
        policy: STATUS_GROUP_VISIBILITY_POLICY,
      });
      if (leadingItem) visible.push(leadingItem);
      for (const workspace of visibleItems) visible.push(workspace);
    }
  }

  return visible;
}

function areCandidatesEqual(
  left: readonly SidebarVisibleWorkspaceCandidate[] | undefined,
  right: readonly SidebarVisibleWorkspaceCandidate[],
): boolean {
  if (!left || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.serverId !== b.serverId ||
      a.workspaceId !== b.workspaceId ||
      a.archivingAt !== b.archivingAt ||
      a.statusBucket !== b.statusBucket ||
      a.hasPermissionBlocker !== b.hasPermissionBlocker
    ) {
      return false;
    }
  }
  return true;
}

function areScopesEqual(
  left: readonly SidebarActionableWorkspaceScope[] | undefined,
  right: readonly SidebarActionableWorkspaceScope[],
): boolean {
  if (!left || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.serverId !== b.serverId || a.workspaceId !== b.workspaceId) {
      return false;
    }
  }
  return true;
}

export const useSidebarActionableWorkspacesStore = create<SidebarActionableWorkspacesStore>(
  (set) => ({
    visibleRowSources: {},
    unreadSources: {},
    setVisibleRowSource: (sourceId, rows) =>
      set((state) => {
        if (areCandidatesEqual(state.visibleRowSources[sourceId], rows)) return state;
        return {
          visibleRowSources: { ...state.visibleRowSources, [sourceId]: rows },
        };
      }),
    clearVisibleRowSource: (sourceId) =>
      set((state) => {
        if (!(sourceId in state.visibleRowSources)) return state;
        const { [sourceId]: _removed, ...rest } = state.visibleRowSources;
        return { visibleRowSources: rest };
      }),
    setUnreadSource: (sourceId, scopes) =>
      set((state) => {
        if (areScopesEqual(state.unreadSources[sourceId], scopes)) return state;
        return {
          unreadSources: { ...state.unreadSources, [sourceId]: scopes },
        };
      }),
    clearUnreadSource: (sourceId) =>
      set((state) => {
        if (!(sourceId in state.unreadSources)) return state;
        const { [sourceId]: _removed, ...rest } = state.unreadSources;
        return { unreadSources: rest };
      }),
    reset: () => set({ visibleRowSources: {}, unreadSources: {} }),
  }),
);

export function usePublishSidebarVisibleWorkspaces(
  entries: readonly SidebarWorkspaceEntry[],
): void {
  const active = useRetainedPanelActive();
  const sourceId = useId();
  const candidates = useMemo(
    () => (active ? entries.map((entry) => toSidebarVisibleWorkspaceCandidate(entry)) : []),
    [active, entries],
  );
  useEffect(() => {
    const store = useSidebarActionableWorkspacesStore.getState();
    if (!active) {
      store.clearVisibleRowSource(sourceId);
      return;
    }
    store.setVisibleRowSource(sourceId, candidates);
  }, [active, candidates, sourceId]);
  useEffect(
    () => () => {
      useSidebarActionableWorkspacesStore.getState().clearVisibleRowSource(sourceId);
    },
    [sourceId],
  );
}

const EMPTY_TOPIC_READ_SCOPES: readonly WorkspaceTopicReadObservationScope[] = [];

function topicReadObservationScopeKey(scope: WorkspaceTopicReadObservationScope): string {
  return JSON.stringify([scope.serverId, scope.workspaceId, scope.mainAgentId]);
}

export function useSidebarUnreadConclusions(
  options?: SidebarUnreadConclusionsOptions,
): SidebarAttentionItem[] {
  const active = useRetainedPanelActive();
  const storeShowBackground = useSidebarViewStore((state) => state.showBackground);
  const showBackground = options?.showBackground ?? storeShowBackground;
  const visibleWorkspaceKeys = options?.visibleWorkspaceKeys;
  const targetQueryClient = options?.queryClient ?? queryClient;
  const [revision, invalidate] = useReducer((value: number) => value + 1, 0);
  useEffect(
    () =>
      targetQueryClient.getQueryCache().subscribe(({ type, query }) => {
        if (
          (type === "updated" || type === "removed") &&
          (query.queryKey[0] === "workspace-topic-read" ||
            query.queryKey[0] === "workspace-topic-entries" ||
            query.queryKey[0] === "workspace-topic-anchors" ||
            query.queryKey[0] === "workspace-task-ledger")
        )
          invalidate();
      }),
    [targetQueryClient],
  );

  const selectObservationScopes = useMemo(() => {
    if (!active) {
      return () => EMPTY_TOPIC_READ_SCOPES;
    }
    const scopeOptions = { showBackground, visibleWorkspaceKeys };
    return (state: ReturnType<typeof useSessionStore.getState>) =>
      selectSidebarTopicReadObservationScopes(state.sessions, scopeOptions);
  }, [active, showBackground, visibleWorkspaceKeys]);
  const observationScopes = useStoreWithEqualityFn(
    useSessionStore,
    selectObservationScopes,
    areTopicReadObservationScopesEqual,
  );
  const heldObservationsRef = useRef<{
    client: typeof targetQueryClient;
    releases: Map<string, () => void>;
  }>({
    client: targetQueryClient,
    releases: new Map(),
  });
  useEffect(() => {
    const held = heldObservationsRef.current;
    if (held.client !== targetQueryClient) {
      for (const release of held.releases.values()) release();
      held.releases.clear();
      held.client = targetQueryClient;
    }
    const desired = new Map<string, WorkspaceTopicReadObservationScope>();
    for (const scope of observationScopes) {
      desired.set(topicReadObservationScopeKey(scope), scope);
    }
    for (const [key, release] of held.releases) {
      if (!desired.has(key)) {
        held.releases.delete(key);
        release();
      }
    }
    for (const [key, scope] of desired) {
      if (!held.releases.has(key)) {
        held.releases.set(key, retainWorkspaceTopicReadScope(targetQueryClient, scope));
      }
    }
  }, [observationScopes, targetQueryClient]);
  useEffect(() => {
    const held = heldObservationsRef.current;
    return () => {
      for (const release of held.releases.values()) release();
      held.releases.clear();
    };
  }, []);

  const select = useMemo(() => {
    void revision;
    const selectOptions: SidebarUnreadConclusionsOptions = {
      showBackground,
      visibleWorkspaceKeys,
      queryClient: targetQueryClient,
    };
    return (state: ReturnType<typeof useSessionStore.getState>) =>
      selectSidebarUnreadConclusions(state.sessions, selectOptions);
  }, [revision, showBackground, targetQueryClient, visibleWorkspaceKeys]);
  return useStoreWithEqualityFn(useSessionStore, select, areSidebarAttentionItemsEqual);
}

export function usePublishSidebarUnreadWorkspaces(items: readonly SidebarAttentionItem[]): void {
  const active = useRetainedPanelActive();
  const sourceId = useId();
  const scopes = useMemo(() => {
    if (!active) return [];
    const seen = new Set<string>();
    const next: SidebarActionableWorkspaceScope[] = [];
    for (const item of items) {
      if (!hasUnreadConclusionCoordinates(item)) continue;
      const scopeKey = workspaceBlockerScopeKey(item);
      if (seen.has(scopeKey)) continue;
      seen.add(scopeKey);
      next.push({ serverId: item.serverId, workspaceId: item.workspaceId });
    }
    return next;
  }, [active, items]);
  useEffect(() => {
    const store = useSidebarActionableWorkspacesStore.getState();
    if (!active) {
      store.clearUnreadSource(sourceId);
      return;
    }
    store.setUnreadSource(sourceId, scopes);
  }, [active, scopes, sourceId]);
  useEffect(
    () => () => {
      useSidebarActionableWorkspacesStore.getState().clearUnreadSource(sourceId);
    },
    [sourceId],
  );
}

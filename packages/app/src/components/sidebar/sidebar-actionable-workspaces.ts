import { useEffect, useId, useMemo, useReducer, useSyncExternalStore } from "react";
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
import { workspaceBlockerScopeKey } from "@/workspace-blockers/model";
import {
  createWorkspaceVisibilityPolicy,
  selectSidebarGroupVisibility,
} from "./sidebar-group-visibility";
import type { SidebarWorkspaceGroup } from "./sidebar-labels";
import {
  areSidebarAttentionItemsEqual,
  isConfirmedUnreadConclusion,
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
  const actionable = new Set<string>();
  for (const scopes of Object.values(state.unreadSources)) {
    for (const scope of scopes) {
      actionable.add(workspaceBlockerScopeKey(scope));
    }
  }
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
    const visibilityPolicy = createWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(
      input.workspaceEntriesByKey,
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

export function useSidebarUnreadConclusions(
  options?: SidebarUnreadConclusionsOptions,
): SidebarAttentionItem[] {
  const storeShowBackground = useSidebarViewStore((state) => state.showBackground);
  const showBackground = options?.showBackground ?? storeShowBackground;
  const visibleWorkspaceKeys = options?.visibleWorkspaceKeys;
  const [revision, invalidate] = useReducer((value: number) => value + 1, 0);
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe(({ type, query }) => {
        if (
          (type === "updated" || type === "removed") &&
          (query.queryKey[0] === "workspace-topic-read" ||
            query.queryKey[0] === "workspace-topic-entries" ||
            query.queryKey[0] === "workspace-topic-anchors" ||
            query.queryKey[0] === "workspace-task-ledger")
        )
          invalidate();
      }),
    [],
  );
  const select = useMemo(() => {
    void revision;
    const selectOptions: SidebarUnreadConclusionsOptions = {
      showBackground,
      visibleWorkspaceKeys,
    };
    return (state: ReturnType<typeof useSessionStore.getState>) =>
      selectSidebarUnreadConclusions(state.sessions, selectOptions);
  }, [revision, showBackground, visibleWorkspaceKeys]);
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
      if (!isConfirmedUnreadConclusion(item)) continue;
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

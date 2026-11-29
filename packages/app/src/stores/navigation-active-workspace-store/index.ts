import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { usePanelStore } from "@/stores/panel-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useLocalSearchParams, usePathname } from "expo-router";
import type { NavigationContainerRefWithCurrent } from "expo-router/react-navigation";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  createLastWorkspaceSelectionStore,
  LAST_WORKSPACE_SELECTION_STORAGE_KEY,
  type ActiveWorkspaceSelection,
  type LastWorkspaceSelectionStorage,
} from "@/stores/last-workspace-selection";
import {
  navigateToLastWorkspace as navigateToLastWorkspacePure,
  navigateToWorkspace as navigateToWorkspacePure,
  parseActiveWorkspaceSelection,
  type NavigateToWorkspaceDeps,
  type NavigateToWorkspaceInput,
  type WorkspaceNavigationFocus,
  type WorkspaceNavigationOwner,
} from "./navigation";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit } from "@/utils/host-route-browser";
import {
  getFocusedWorkspaceSelection,
  navigateToHostWorkspaceRoute,
  registerWorkspaceRouteNavigationRef,
} from "@/navigation/workspace-route-navigation";

export type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
export type { NavigateToWorkspaceInput, WorkspaceNavigationOwner } from "./navigation";

const lastWorkspaceSelectionStorage: LastWorkspaceSelectionStorage = {
  read: () => AsyncStorage.getItem(LAST_WORKSPACE_SELECTION_STORAGE_KEY),
  write: (value) => AsyncStorage.setItem(LAST_WORKSPACE_SELECTION_STORAGE_KEY, value),
  clear: () => AsyncStorage.removeItem(LAST_WORKSPACE_SELECTION_STORAGE_KEY),
};

const lastWorkspaceSelectionStore = createLastWorkspaceSelectionStore(
  lastWorkspaceSelectionStorage,
);

function navigateDeps(): NavigateToWorkspaceDeps {
  return {
    revealTab: revealWorkspaceTab,
    revealWorkspace: (workspaceKey, surface) => {
      useWorkspaceLayoutStore.getState().focusWorkspace(workspaceKey);
      const panels = usePanelStore.getState();
      if (surface === "sidebar") panels.showMobileAgentList();
      else panels.showMobileAgent();
    },
    getSessionWorkspaces: (serverId) => useSessionStore.getState().sessions[serverId]?.workspaces,
    isWorkspaceLayoutHydrated: () => useWorkspaceLayoutStore.persist.hasHydrated(),
    deferOpenTab: (input) => useWorkspaceLayoutStore.getState().deferOpenTab(input),
    openTab: (input) => useWorkspaceLayoutStore.getState().openTab(input),
    rememberLastWorkspace: (selection) => lastWorkspaceSelectionStore.remember(selection),
    navigateToRoute: (route, prepareDispatch) => {
      navigateToHostWorkspaceRoute(route, undefined, prepareDispatch);
      stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();
    },
  };
}

export function hydrateLastWorkspaceSelection(): Promise<void> {
  return lastWorkspaceSelectionStore.hydrate();
}

export function getLastWorkspaceSelection(): ActiveWorkspaceSelection | null {
  return lastWorkspaceSelectionStore.getSelection();
}

export function getIsLastWorkspaceSelectionHydrated(): boolean {
  return lastWorkspaceSelectionStore.isHydrated();
}

export function navigateToWorkspace(
  input: NavigateToWorkspaceInput,
  canDispatchRoute?: () => boolean,
): string {
  return navigateToWorkspacePure(input, navigateDeps(), canDispatchRoute);
}

export function navigateToLastWorkspace(): boolean {
  return navigateToLastWorkspacePure({
    ...navigateDeps(),
    getLastWorkspaceSelection: () => lastWorkspaceSelectionStore.getSelection(),
  });
}

export function useActiveWorkspaceSelection(): ActiveWorkspaceSelection | null {
  const params = useLocalSearchParams<{
    serverId?: string | string[];
    workspaceId?: string | string[];
  }>();
  const selection = parseActiveWorkspaceSelection({ pathname: usePathname(), params });
  const serverId = selection?.serverId ?? null;
  const workspaceId = selection?.workspaceId ?? null;
  useEffect(() => {
    if (!serverId || !workspaceId) {
      return;
    }
    lastWorkspaceSelectionStore.remember({ serverId, workspaceId });
  }, [serverId, workspaceId]);
  return selection;
}

export const WorkspaceNavigationOwnerContext = createContext<WorkspaceNavigationOwner | null>(null);
let rootWorkspaceNavigationOwner: WorkspaceNavigationOwner | null = null;

export function getRootWorkspaceNavigationOwner(): WorkspaceNavigationOwner | null {
  return rootWorkspaceNavigationOwner;
}

export function useWorkspaceNavigationFocus(): WorkspaceNavigationOwner {
  const owner = useContext(WorkspaceNavigationOwnerContext);
  if (!owner) throw new Error("Workspace navigation requires a root navigation owner");
  return owner;
}

export function useRootWorkspaceNavigationOwner(
  navigation: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
): WorkspaceNavigationOwner {
  const focus = useMemo<WorkspaceNavigationFocus>(
    () => ({
      getSelection: getFocusedWorkspaceSelection,
      subscribe: (listener) => navigation.addListener("state", listener),
    }),
    [navigation],
  );
  const owner = useWorkspaceNavigationOwner(focus);
  useEffect(() => {
    rootWorkspaceNavigationOwner = owner;
    const unregister = registerWorkspaceRouteNavigationRef(navigation);
    return () => {
      unregister();
      if (rootWorkspaceNavigationOwner === owner) rootWorkspaceNavigationOwner = null;
    };
  }, [navigation, owner]);
  return owner;
}

export function useWorkspaceNavigationOwner(
  focus: WorkspaceNavigationFocus,
): WorkspaceNavigationOwner {
  const owner = useMemo(() => createWorkspaceNavigationOwner(focus), [focus]);
  useLayoutEffect(() => () => owner.dispose(), [owner]);
  return owner;
}

export function createWorkspaceNavigationOwner(
  focus: WorkspaceNavigationFocus,
): WorkspaceNavigationOwner & { dispose(): void } {
  const listeners = new Set<() => void>();
  return {
    ...focus,
    onDispose(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      for (const listener of listeners) listener();
      listeners.clear();
    },
  };
}

export function useLastWorkspaceSelection(): ActiveWorkspaceSelection | null {
  return useSyncExternalStore(
    lastWorkspaceSelectionStore.subscribe,
    getLastWorkspaceSelection,
    getLastWorkspaceSelection,
  );
}

export function useIsLastWorkspaceSelectionHydrated(): boolean {
  return useSyncExternalStore(
    lastWorkspaceSelectionStore.subscribe,
    getIsLastWorkspaceSelectionHydrated,
    getIsLastWorkspaceSelectionHydrated,
  );
}

void hydrateLastWorkspaceSelection();

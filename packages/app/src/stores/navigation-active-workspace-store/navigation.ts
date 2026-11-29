import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  buildHostWorkspaceRoute,
  decodeWorkspaceIdFromPathSegment,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { prepareWorkspaceTab, type PrepareWorkspaceTabDeps } from "@/utils/prepare-workspace-tab";
import type { OpenWorkspaceTabInput } from "@/stores/workspace-layout-store";
import type { WorkspaceTabPlacement } from "@/stores/workspace-layout-actions";

export interface RouteSelectionInput {
  pathname: string;
  params: {
    serverId?: string | string[];
    workspaceId?: string | string[];
  };
}

export interface WorkspaceNavigationFocus {
  getSelection(): ActiveWorkspaceSelection | null;
  subscribe(listener: () => void): () => void;
}

export interface WorkspaceNavigationOwner extends WorkspaceNavigationFocus {
  onDispose(listener: () => void): () => void;
}

function matchesWorkspace(
  current: ActiveWorkspaceSelection | null,
  expected: ActiveWorkspaceSelection,
): boolean {
  return current?.serverId === expected.serverId && current.workspaceId === expected.workspaceId;
}

// The source remains valid until the requested destination takes focus. The first unrelated
// route ends the handoff, even if the pending tab is opened later by layout hydration.
export function watchWorkspaceNavigation(
  focus: WorkspaceNavigationFocus,
  source: ActiveWorkspaceSelection,
  destination: ActiveWorkspaceSelection,
  onLeave: () => void,
): () => void {
  if (!matchesWorkspace(focus.getSelection(), source)) {
    onLeave();
    return () => {};
  }

  let reachedDestination = matchesWorkspace(source, destination);
  let stopped = false;
  const unsubscribe = focus.subscribe(() => {
    const current = focus.getSelection();
    if (matchesWorkspace(current, destination)) {
      reachedDestination = true;
    } else if (reachedDestination || !matchesWorkspace(current, source)) {
      stop();
      onLeave();
    }
  });
  return stop;

  function stop() {
    if (stopped) return;
    stopped = true;
    unsubscribe();
  }
}

export interface NavigateToWorkspaceInput {
  serverId: string;
  workspaceId: string;
  target?: WorkspaceTabTarget;
  surface?: "sidebar";
  pin?: boolean;
  placement?: WorkspaceTabPlacement;
  asTab?: boolean;
  subagentPreview?: boolean;
  openRequestId?: symbol;
}

export interface NavigateToWorkspaceDeps extends PrepareWorkspaceTabDeps {
  getSessionWorkspaces: (serverId: string) => Map<string, WorkspaceDescriptor> | null | undefined;
  isWorkspaceLayoutHydrated: () => boolean;
  deferOpenTab: (input: OpenWorkspaceTabInput) => null;
  rememberLastWorkspace: (selection: ActiveWorkspaceSelection) => void;
  navigateToRoute: (route: string, prepareDispatch?: () => boolean) => void;
  revealTab: (workspaceKey: string, tabId: string | null) => void;
  revealWorkspace: (workspaceKey: string, surface?: "sidebar") => void;
}

export interface NavigateToLastWorkspaceDeps extends NavigateToWorkspaceDeps {
  getLastWorkspaceSelection: () => ActiveWorkspaceSelection | null;
}

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return typeof firstValue === "string" ? firstValue.trim() : "";
  }
  return "";
}

function parseWorkspaceSelectionFromRouteParams(params: {
  serverId?: string | string[];
  workspaceId?: string | string[];
}): ActiveWorkspaceSelection | null {
  const serverId = getParamValue(params.serverId);
  const workspaceValue = getParamValue(params.workspaceId);
  const workspaceId = workspaceValue ? decodeWorkspaceIdFromPathSegment(workspaceValue) : null;
  if (!serverId || !workspaceId) {
    return null;
  }
  return { serverId, workspaceId };
}

export function parseActiveWorkspaceSelection(
  input: RouteSelectionInput,
): ActiveWorkspaceSelection | null {
  const routeSelection = parseHostWorkspaceRouteFromPathname(input.pathname);
  if (routeSelection) {
    return routeSelection;
  }

  if (input.pathname !== "/" && input.pathname !== "") {
    return null;
  }

  return parseWorkspaceSelectionFromRouteParams(input.params);
}

export function navigateToWorkspace(
  input: NavigateToWorkspaceInput,
  deps: NavigateToWorkspaceDeps,
  canDispatchRoute?: () => boolean,
): string {
  const workspaces = deps.getSessionWorkspaces(input.serverId);
  const resolvedWorkspaceId = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: input.workspaceId,
  });
  const shouldDeferOpen = !resolvedWorkspaceId || !deps.isWorkspaceLayoutHydrated();
  const openTab: NavigateToWorkspaceDeps["openTab"] = (request) => {
    const openRequest = input.openRequestId
      ? { ...request, openRequestId: input.openRequestId }
      : request;
    if (shouldDeferOpen) return deps.deferOpenTab(openRequest);
    const tabId = deps.openTab(openRequest);
    deps.revealTab(request.workspaceKey, tabId);
    return tabId;
  };

  const route = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  if (canDispatchRoute) {
    deps.navigateToRoute(route, () => {
      if (!canDispatchRoute()) return false;
      revealDestination();
      return true;
    });
  } else {
    revealDestination();
    deps.navigateToRoute(route);
  }
  return route;

  function revealDestination() {
    if (input.target) {
      prepareWorkspaceTab({ ...input, target: input.target }, { openTab });
    } else {
      deps.revealWorkspace(
        `${input.serverId}:${resolvedWorkspaceId ?? input.workspaceId}`,
        input.surface,
      );
    }
    deps.rememberLastWorkspace({ serverId: input.serverId, workspaceId: input.workspaceId });
  }
}

export function navigateToLastWorkspace(deps: NavigateToLastWorkspaceDeps): boolean {
  const selection = deps.getLastWorkspaceSelection();
  if (!selection) {
    return false;
  }
  navigateToWorkspace(selection, deps);
  return true;
}

import { describe, expect, it } from "vitest";
import {
  reconcileRetainedWorkspaceSelections,
  resolveWorkspaceDeckRetentionLimit,
  type RetainedWorkspaceSelection,
} from "@/screens/workspace/workspace-deck-retention";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useWorkspaceLayoutStore, watchWorkspaceTabOpen } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";
import { createWorkspaceNavigationOwner } from "./index";
import {
  navigateToLastWorkspace,
  navigateToWorkspace,
  parseActiveWorkspaceSelection,
  watchWorkspaceNavigation,
  type NavigateToLastWorkspaceDeps,
  type NavigateToWorkspaceDeps,
} from "./navigation";
import type { WorkspaceDescriptor } from "@/stores/session-store";

describe("workspace navigation handoff", () => {
  const source = { serverId: "host", workspaceId: "source" };
  const destination = { serverId: "other-host", workspaceId: "destination" };
  const other = { serverId: "host", workspaceId: "other" };

  it.each([
    { destination, beforeExit: [source], exit: null },
    { destination, beforeExit: [source], exit: other },
    { destination, beforeExit: [source, destination, destination], exit: source },
    { destination: source, beforeExit: [source, source], exit: other },
  ])(
    "cancels on $exit after staying on the intended route",
    ({ destination: target, beforeExit, exit }) => {
      let current: ActiveWorkspaceSelection | null = source;
      const listeners = new Set<() => void>();
      let cancelled = 0;
      const stop = watchWorkspaceNavigation(
        {
          getSelection: () => current,
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        source,
        target,
        () => cancelled++,
      );
      const navigate = (selection: ActiveWorkspaceSelection | null) => {
        current = selection;
        for (const listener of listeners) listener();
      };
      for (const selection of beforeExit) navigate({ ...selection });
      expect(cancelled).toBe(0);
      navigate(exit);
      expect(cancelled).toBe(1);
      expect(listeners.size).toBe(0);
      navigate(target);
      stop();
      expect(cancelled).toBe(1);
    },
  );

  it("rejects a handoff if the source route has already been left", () => {
    let cancelled = 0;
    watchWorkspaceNavigation(
      {
        getSelection: () => destination,
        subscribe: () => {
          throw new Error("A stale handoff must not subscribe");
        },
      },
      source,
      destination,
      () => cancelled++,
    );
    expect(cancelled).toBe(1);
  });

  it.each([
    { end: "the target claims it", leave: null },
    { end: "the route changes before the tab opens", leave: "route-before-open" },
    { end: "the route changes before the tab claims it", leave: "route-before-claim" },
    { end: "the navigation owner unmounts", leave: "owner" },
    { end: "another pending tab supersedes the request", leave: "tab" },
  ] as const)(
    "keeps the deferred authorization past native source eviction until $end",
    ({ leave }) => {
      let current: ActiveWorkspaceSelection | null = source;
      const routeListeners = new Set<() => void>();
      const owner = createWorkspaceNavigationOwner({
        getSelection: () => current,
        subscribe(listener) {
          routeListeners.add(listener);
          return () => routeListeners.delete(listener);
        },
      });
      let mountedWorkspaces: RetainedWorkspaceSelection[] = [
        { selection: source, inactiveSince: null },
      ];
      const navigate = (selection: ActiveWorkspaceSelection | null) => {
        current = selection;
        mountedWorkspaces = reconcileRetainedWorkspaceSelections({
          currentEntries: mountedWorkspaces,
          activeSelection: selection,
          maxMountedWorkspaces: resolveWorkspaceDeckRetentionLimit({ isNative: true }),
          now: 0,
        });
        for (const listener of routeListeners) listener();
      };

      const workspaceKey = buildWorkspaceTabPersistenceKey(destination)!;
      const openRequestId = Symbol();
      const target = { kind: "agent", agentId: "handoff-agent" } as const;
      const layout = useWorkspaceLayoutStore.getState();
      const openedTabs: string[] = [];
      let releases = 0;
      const stopRoute = watchWorkspaceNavigation(owner, source, destination, close);
      const stopTab = watchWorkspaceTabOpen(
        workspaceKey,
        openRequestId,
        (tabId) => openedTabs.push(tabId),
        close,
      );
      const stopOwner = owner.onDispose(close);
      function claim() {
        stopRoute();
        stopTab();
        stopOwner();
      }
      function close() {
        claim();
        releases++;
      }

      try {
        const pendingOpen = {
          workspaceKey,
          target,
          intent: "reveal" as const,
          asTab: true,
          openRequestId,
        };
        layout.deferOpenTab(pendingOpen);
        navigate(destination);
        expect(mountedWorkspaces).toEqual([{ selection: destination, inactiveSince: null }]);
        expect(layout.getWorkspaceTabs(workspaceKey).map((tab) => tab.target)).not.toContainEqual(
          target,
        );
        expect(openedTabs).toEqual([]);
        expect(releases).toBe(0);

        if (leave === "route-before-open") navigate(other);
        if (leave === "owner") owner.dispose();
        if (leave === "tab") {
          layout.deferOpenTab({ ...pendingOpen, openRequestId: Symbol() });
          // Deliver the original open late, after the watcher has stopped.
          layout.deferOpenTab(pendingOpen);
        }
        const opensWhileObserved = leave === null || leave === "route-before-claim";
        const releasesBeforeOpen = opensWhileObserved ? 0 : 1;
        expect(releases).toBe(releasesBeforeOpen);
        const tabId = layout.consumePendingOpen(workspaceKey);
        expect(tabId).toEqual(expect.any(String));
        expect(openedTabs).toEqual(opensWhileObserved ? [tabId] : []);
        expect(releases).toBe(releasesBeforeOpen);

        if (leave === "route-before-claim") {
          navigate(null);
          expect(releases).toBe(1);
        }
        if (leave === null) claim();
        owner.dispose();
        expect(releases).toBe(leave === null ? 0 : 1);
        if (leave === null) close();
        navigate(destination);
        owner.dispose();
        expect(releases).toBe(1);
        expect(routeListeners.size).toBe(0);
      } finally {
        claim();
        useWorkspaceLayoutStore.setState(layout, true);
      }
    },
  );
});

interface RecordedTab {
  workspaceKey: string;
  target: WorkspaceTabTarget;
  pin: boolean;
}

function createFakeDeps(overrides: Partial<NavigateToWorkspaceDeps> = {}) {
  const navigations: string[] = [];
  const remembered: ActiveWorkspaceSelection[] = [];
  const openedTabs: RecordedTab[] = [];
  const deferredTabs: unknown[] = [];
  const revealed: Array<string | null> = [];
  const deps: NavigateToWorkspaceDeps = {
    revealTab: (_key, tabId) => {
      revealed.push(tabId);
    },
    revealWorkspace: () => {
      revealed.push(null);
    },
    deferOpenTab: (input) => {
      deferredTabs.push(input);
      return null;
    },
    getSessionWorkspaces: () => null,
    isWorkspaceLayoutHydrated: () => true,
    openTab: ({ workspaceKey, target, pin = false }) => {
      openedTabs.push({ workspaceKey, target, pin });
      return target.kind === "agent" ? target.agentId : null;
    },
    rememberLastWorkspace: (selection) => remembered.push(selection),
    navigateToRoute: (route) => navigations.push(route),
    ...overrides,
  };
  return { deps, navigations, remembered, openedTabs, deferredTabs, revealed };
}

function createLastSelectionDeps(
  initial: ActiveWorkspaceSelection | null,
  overrides: Partial<NavigateToWorkspaceDeps> = {},
): {
  deps: NavigateToLastWorkspaceDeps;
  navigations: string[];
  remembered: ActiveWorkspaceSelection[];
} {
  let lastSelection = initial;
  const base = createFakeDeps({
    rememberLastWorkspace: (selection) => {
      lastSelection = selection;
      base.remembered.push(selection);
    },
    ...overrides,
  });
  return {
    deps: { ...base.deps, getLastWorkspaceSelection: () => lastSelection },
    navigations: base.navigations,
    remembered: base.remembered,
  };
}

describe("workspace navigation", () => {
  it("reveals even a current workspace without agents", () => {
    const { deps, revealed } = createFakeDeps();
    navigateToWorkspace({ serverId: "server", workspaceId: "workspace" }, deps);
    expect(revealed).toEqual([null]);
  });

  it("returns to the sidebar without revealing workspace content first", () => {
    const surfaces: (string | undefined)[] = [];
    const { deps, navigations } = createFakeDeps({
      revealWorkspace: (_workspaceKey, surface) => surfaces.push(surface),
    });
    navigateToWorkspace({ serverId: "server", workspaceId: "workspace", surface: "sidebar" }, deps);
    expect(surfaces).toEqual(["sidebar"]);
    expect(navigations).toEqual(["/h/server/workspace/workspace"]);
  });

  it("reveals an explicit target after opening instead of forcing center", () => {
    const workspace = { id: "workspace" } as WorkspaceDescriptor;
    const { deps, revealed } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });
    navigateToWorkspace(
      { serverId: "server", workspaceId: "workspace", target: { kind: "agent", agentId: "root" } },
      deps,
    );
    expect(revealed).toEqual(["root"]);
  });

  it("reports when no last workspace is known", () => {
    const { deps } = createLastSelectionDeps(null);

    expect(navigateToLastWorkspace(deps)).toBe(false);
  });

  it("navigates to a workspace route and remembers the selection", () => {
    const { deps, navigations, remembered } = createFakeDeps();

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, deps);

    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(remembered).toEqual([{ serverId: "server-1", workspaceId: "workspace-a" }]);
  });

  it("reveals the workspace without choosing a different tab", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, openedTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, deps);

    expect(openedTabs).toEqual([]);
  });

  it("opens an explicitly requested tab", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, openedTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "draft", draftId: "draft-1" },
      },
      deps,
    );

    expect(openedTabs).toEqual([
      {
        workspaceKey: "server-1:workspace-a",
        target: { kind: "draft", draftId: "draft-1" },
        pin: false,
      },
    ]);
  });

  it("carries a request for a temporary tab through a deferred open", () => {
    const { deps, deferredTabs } = createFakeDeps({ getSessionWorkspaces: () => new Map() });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
        asTab: true,
        subagentPreview: true,
      },
      deps,
    );

    expect(deferredTabs[0]).toMatchObject({ asTab: true, subagentPreview: true });
  });

  it("defers an agent tab until a missing workspace is recovered", () => {
    const { deps, navigations, openedTabs, deferredTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map(),
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
      },
      deps,
    );

    expect(openedTabs).toEqual([]);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(deferredTabs).toHaveLength(1);
  });

  it("defers an agent tab until persisted workspace layout has hydrated", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, navigations, openedTabs, deferredTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
      isWorkspaceLayoutHydrated: () => false,
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
        pin: true,
      },
      deps,
    );

    expect(openedTabs).toEqual([]);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(deferredTabs).toHaveLength(1);
  });

  it("reads the active workspace from the current route", () => {
    const selection = parseActiveWorkspaceSelection({
      pathname: "/h/server-1/workspace/workspace-a",
      params: {},
    });

    expect(selection).toEqual({ serverId: "server-1", workspaceId: "workspace-a" });
  });

  it("falls back to workspace route params during cold route mount", () => {
    const selection = parseActiveWorkspaceSelection({
      pathname: "/",
      params: {
        serverId: "server-1",
        workspaceId: "b64_L3RtcC9wYXNlby1taXNzaW5nLXdvcmtzcGFjZQ",
      },
    });

    expect(selection).toEqual({
      serverId: "server-1",
      workspaceId: "/tmp/paseo-missing-workspace",
    });
  });

  // Desktop cold-starts at "/" (packages/desktop/src/main.ts) and restores the
  // remembered workspace, so a workspace is mounted while the pathname carries
  // no workspace at all. Anything that identifies the active workspace from the
  // pathname alone silently gets nothing there — and reports that workspace's
  // panes as closed.
  it("resolves a workspace the pathname alone cannot identify", () => {
    const params = { serverId: "server-1", workspaceId: "workspace-a" };

    expect(parseHostWorkspaceRouteFromPathname("/")).toBeNull();
    expect(parseActiveWorkspaceSelection({ pathname: "/", params })).toEqual({
      serverId: "server-1",
      workspaceId: "workspace-a",
    });
  });

  it("ignores stale workspace route params while an app-wide route is active", () => {
    const selection = parseActiveWorkspaceSelection({
      pathname: "/settings/general",
      params: {
        serverId: "server-1",
        workspaceId: "workspace-a",
      },
    });

    expect(selection).toBeNull();
  });

  it("navigates to the last workspace once a route observation has been remembered", () => {
    const { deps, navigations } = createLastSelectionDeps(null);

    const observed = parseActiveWorkspaceSelection({
      pathname: "/h/server-1/workspace/workspace-a",
      params: {},
    });
    expect(observed).not.toBeNull();
    if (observed) {
      deps.rememberLastWorkspace(observed);
    }

    expect(navigateToLastWorkspace(deps)).toBe(true);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
  });
});

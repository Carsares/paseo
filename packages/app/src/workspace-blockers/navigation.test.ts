import { describe, expect, it, vi } from "vitest";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  createWorkspaceBlockerNavigation,
  openWorkspaceBlocker,
  workspaceBlockerNavigation,
  type WorkspaceBlockerDestination,
  type WorkspaceBlockerIntent,
} from "./navigation";

vi.mock("@/navigation/workspace-route-navigation", () => ({
  getFocusedWorkspaceSelection: vi.fn(),
}));
vi.mock("@/stores/navigation-active-workspace-store", () => ({
  getRootWorkspaceNavigationOwner: () => null,
  navigateToWorkspace: vi.fn(),
}));

const source = { serverId: "host", workspaceId: "source" };
const destination: WorkspaceBlockerDestination = {
  serverId: "host",
  workspaceId: "destination",
  blocker: {
    id: "authorization:release",
    kind: "authorization",
    title: "Authorize release",
    source: "Main Session",
    timestamp: null,
    summary: null,
    target: { kind: "authorization", requestId: "release", agentId: null },
  },
};

describe("workspace blocker navigation", () => {
  it("lets only the focused destination consume the intent, once", () => {
    const navigation = createWorkspaceBlockerNavigation();
    const intent = navigation.request(destination, source);
    navigation.checkFocus(source);
    expect(navigation.take(intent, source)).toBeNull();
    expect(navigation.take(intent, { ...destination, serverId: "other-host" })).toBeNull();
    navigation.checkFocus(destination);
    expect(navigation.take(intent, destination)).toBe(intent);
    expect(navigation.take(intent, destination)).toBeNull();
  });

  it("abandons a handoff when leaving its path or returning from its destination", () => {
    const navigation = createWorkspaceBlockerNavigation();
    const intent = navigation.request(destination, source);
    navigation.checkFocus({ serverId: "host", workspaceId: "unrelated" });
    expect(navigation.take(intent, destination)).toBeNull();

    const second = navigation.request(destination, source);
    navigation.checkFocus(destination);
    navigation.checkFocus(source);
    expect(navigation.take(second, destination)).toBeNull();
  });

  it("protects a newer selection from taking or cancelling by a stale consumer", () => {
    const navigation = createWorkspaceBlockerNavigation();
    const stale = navigation.request(destination, source);
    const latest = navigation.request(destination, source);
    navigation.cancel(stale);
    expect(navigation.take(stale, destination)).toBeNull();
    expect(navigation.take(latest, destination)).toBe(latest);
  });

  it("discards an invalid intent before the focused workspace can consume it", () => {
    const navigation = createWorkspaceBlockerNavigation();
    const isCurrent = vi.fn(() => true);
    const intent = navigation.request(destination, source, isCurrent);
    isCurrent.mockReturnValue(false);
    expect(navigation.take(intent, source)).toBeNull();
    expect(navigation.getIntent()).toBe(intent);
    expect(navigation.take(intent, destination)).toBeNull();
    expect(navigation.getIntent()).toBeNull();
    isCurrent.mockReturnValue(true);
    expect(navigation.take(intent, destination)).toBeNull();
  });

  it("does not navigate when the selected target is already invalid", () => {
    expect(openWorkspaceBlocker(destination, () => false)).toBe(false);
    expect(workspaceBlockerNavigation.getIntent()).toBeNull();
    expect(navigateToWorkspace).not.toHaveBeenCalled();
  });

  it("queues before revealing the other workspace and preserves its current tab", () => {
    vi.mocked(getFocusedWorkspaceSelection).mockReturnValue(source);
    vi.mocked(navigateToWorkspace).mockImplementation(() => {
      expect(workspaceBlockerNavigation.getIntent()?.blocker).toBe(destination.blocker);
      return "/destination";
    });

    openWorkspaceBlocker(destination, () => true);
    expect(navigateToWorkspace).toHaveBeenCalledExactlyOnceWith(
      { serverId: "host", workspaceId: "destination" },
      expect.any(Function),
    );
    const intent = workspaceBlockerNavigation.getIntent();
    if (intent) workspaceBlockerNavigation.cancel(intent);
    vi.clearAllMocks();
  });

  it.each(["canceled", "replaced", "expired"] as const)(
    "blocks dispatch of a %s intent without clearing a newer selection",
    (scenario) => {
      vi.mocked(getFocusedWorkspaceSelection).mockReturnValue(source);
      const isCurrent = vi.fn(() => true);
      openWorkspaceBlocker(destination, isCurrent);
      const intent = workspaceBlockerNavigation.getIntent()!;
      const canDispatch = vi.mocked(navigateToWorkspace).mock.lastCall?.[1];
      let next: WorkspaceBlockerIntent | null = null;
      if (scenario === "canceled") workspaceBlockerNavigation.cancel(intent);
      if (scenario === "replaced") {
        next = workspaceBlockerNavigation.request(
          { ...source, blocker: destination.blocker },
          source,
        );
      }
      if (scenario === "expired") isCurrent.mockReturnValue(false);

      expect(canDispatch?.()).toBe(false);
      expect(workspaceBlockerNavigation.getIntent()).toBe(next);
      if (next) workspaceBlockerNavigation.cancel(next);
      vi.clearAllMocks();
    },
  );

  it("uses the current workspace without changing its route", () => {
    vi.mocked(getFocusedWorkspaceSelection).mockReturnValue(destination);
    openWorkspaceBlocker(destination, () => true);
    expect(navigateToWorkspace).not.toHaveBeenCalled();
    const intent = workspaceBlockerNavigation.getIntent();
    expect(intent?.blocker).toBe(destination.blocker);
    if (intent) workspaceBlockerNavigation.cancel(intent);
  });
});

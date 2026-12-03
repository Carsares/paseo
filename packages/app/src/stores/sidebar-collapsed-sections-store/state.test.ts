import { describe, expect, it } from "vitest";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  type CollapsedProjectsState,
  mergePersistedCollapsedProjects,
  PersistedCollapsedProjectsSchema,
  serializeCollapsedProjects,
  setProjectCollapsed,
  togglePinnedCollapsed,
  toggleProjectCollapsed,
  toggleWorkspaceGroupCollapsed,
} from "@/stores/sidebar-collapsed-sections-store/state";

function emptyState(): CollapsedProjectsState {
  return {
    collapsedProjectKeys: new Set(),
    collapsedWorkspaceGroupKeys: new Set(),
    collapsedPinned: false,
  };
}

describe("sidebar collapsed projects transitions", () => {
  it("tracks collapsed project keys as a Set", () => {
    let state = emptyState();

    state = setProjectCollapsed(state, "project-a", true);
    state = toggleProjectCollapsed(state, "project-b");
    state = toggleProjectCollapsed(state, "project-a");
    state = toggleWorkspaceGroupCollapsed(state, "running");

    expect(Array.from(state.collapsedProjectKeys)).toEqual(["project-b"]);
    expect(Array.from(state.collapsedWorkspaceGroupKeys)).toEqual(["running"]);
  });

  it("serializes collapsed project keys for preference storage", () => {
    const state: CollapsedProjectsState = {
      collapsedProjectKeys: new Set(["project-a", "project-b"]),
      collapsedWorkspaceGroupKeys: new Set(["running"]),
      collapsedPinned: true,
    };

    expect(serializeCollapsedProjects(state)).toEqual({
      collapsedProjectKeys: ["project-a", "project-b"],
      collapsedWorkspaceGroupKeys: ["running"],
      collapsedPinned: true,
    });
  });

  it("toggles and restores the pinned section collapse flag", () => {
    const toggled = togglePinnedCollapsed(emptyState());
    expect(toggled.collapsedPinned).toBe(true);

    const restored = mergePersistedCollapsedProjects({ collapsedPinned: true }, emptyState());
    expect(restored.collapsedPinned).toBe(true);
  });

  it("tolerates retired unknown keys in persisted preferences while keeping valid collapse state readable", async () => {
    const rawState = {
      collapsedProjectKeys: ["project-a"],
      collapsedWorkspaceGroupKeys: ["failed"],
      collapsedPinned: true,
      collapsedUnreadConclusions: true,
      futureUnknownFlag: "ignored",
    };

    const restored = mergePersistedCollapsedProjects(rawState, emptyState());
    expect(Array.from(restored.collapsedProjectKeys)).toEqual(["project-a"]);
    expect(Array.from(restored.collapsedWorkspaceGroupKeys)).toEqual(["failed"]);
    expect(restored.collapsedPinned).toBe(true);

    const backingMap = new Map<string, string>([
      ["sidebar-collapsed-sections", JSON.stringify({ state: rawState, version: 0 })],
    ]);
    const persistStorage = createValidatedPersistStorage(
      {
        getItem: (key) => backingMap.get(key) ?? null,
        setItem: (key, value) => void backingMap.set(key, value),
        removeItem: (key) => void backingMap.delete(key),
      },
      PersistedCollapsedProjectsSchema,
    );
    const loaded = await persistStorage.getItem("sidebar-collapsed-sections");
    expect(loaded).toEqual({
      state: {
        collapsedProjectKeys: ["project-a"],
        collapsedWorkspaceGroupKeys: ["failed"],
        collapsedPinned: true,
      },
      version: 0,
    });
    expect(backingMap.has("sidebar-collapsed-sections")).toBe(true);

    const onlyUnknown = emptyState();
    expect(mergePersistedCollapsedProjects({ collapsedUnreadConclusions: true }, onlyUnknown)).toBe(
      onlyUnknown,
    );
  });

  it("rejects the complete value when a persisted project key is invalid", () => {
    const restored = mergePersistedCollapsedProjects(
      { collapsedProjectKeys: ["project-a", "project-b", 42] },
      emptyState(),
    );

    expect(Array.from(restored.collapsedProjectKeys)).toEqual([]);
    expect(Array.from(restored.collapsedWorkspaceGroupKeys)).toEqual([]);
  });

  it("keeps the existing state object when persisted preferences do not change collapsed keys", () => {
    const currentState = emptyState();

    expect(mergePersistedCollapsedProjects(undefined, currentState)).toBe(currentState);
    expect(mergePersistedCollapsedProjects({}, currentState)).toBe(currentState);
    expect(mergePersistedCollapsedProjects({ collapsedProjectKeys: [] }, currentState)).toBe(
      currentState,
    );
  });
});

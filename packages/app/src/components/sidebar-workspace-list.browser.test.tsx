import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { SidebarWorkspaceList } from "./sidebar-workspace-list";
import { createSidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { SidebarProjectEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { i18n } from "@/i18n/i18next";
import { ToastProvider } from "@/contexts/toast-context";

vi.mock("expo-router", () => ({
  router: { navigate: vi.fn() },
  usePathname: () => "/",
  useRouter: () => ({ navigate: vi.fn() }),
  useLocalSearchParams: () => ({}),
}));

function withoutPinnedWorkspaces(projects: SidebarProjectEntry[]) {
  return { pinnedChats: [], unpinnedProjects: projects };
}

it("renders one read-only Project Main Control row above the ordinary workspaces", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const serverId = "test-host";
  const descriptor: WorkspaceDescriptor = {
    id: "ordinary",
    projectId: "project",
    projectDisplayName: "Project",
    projectRootPath: "/project",
    workspaceDirectory: "/project",
    projectKind: "non_git",
    workspaceKind: "directory",
    name: "Ordinary workspace",
    status: "done",
    createdAt: null,
    lastUserMessageAt: null,
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
  const workspaces = [
    descriptor,
    { ...descriptor, id: "main", purpose: "project-main" as const },
  ].map((workspace) => createSidebarWorkspaceEntry({ serverId, workspace }));
  const projects = [
    {
      viewKey: descriptor.projectId,
      projectName: descriptor.projectDisplayName,
      projectKind: descriptor.projectKind,
      iconWorkingDir: descriptor.projectRootPath,
      hosts: [],
      workspaces,
    },
  ];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient();
  const pinnedGroups = withoutPinnedWorkspaces(projects);
  const onToggleProjectCollapsed = vi.fn();
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <SidebarWorkspaceList
              projects={projects}
              workspaceEntriesByKey={
                new Map(workspaces.map((workspace) => [workspace.workspaceKey, workspace]))
              }
              workspaceGroups={[]}
              projectIconTargets={[]}
              pinnedGroups={pinnedGroups}
              hasProjectsBeforeFilter
              hasActiveProjectFilter={false}
              collapsedProjectKeys={new Set()}
              onToggleProjectCollapsed={onToggleProjectCollapsed}
              shortcutIndexByWorkspaceKey={new Map()}
              groupMode="project"
            />
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    const rows = [...container.querySelectorAll('[data-testid^="sidebar-workspace-row-"]')];
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "sidebar-workspace-row-test-host:main",
      "sidebar-workspace-row-test-host:ordinary",
    ]);
    expect(rows[0].textContent).toContain("Project Main Control · Read-only");
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

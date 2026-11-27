import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { createContext } from "react";
import { i18n } from "@/i18n/i18next";
import { residentActionLabel, type ResidentAction } from "@/subagents/resident-actions";
import { encodeFilePathForPathSegment, encodeWorkspaceIdForPathSegment } from "@/utils/host-routes";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";

export type WorkspaceTabMenuSurface = "desktop" | "mobile";

interface WorkspaceHierarchyActions {
  isMain: boolean;
  pending: boolean;
  setMain: (enabled: boolean) => void;
  attachToMain?: () => void;
}

export const WorkspaceMainTabContext = createContext<{
  mainAgentId: string | null;
  actionsForTab: (tab: WorkspaceTabDescriptor) => WorkspaceHierarchyActions | undefined;
} | null>(null);

export function isWorkspaceMainTab(
  tab: Pick<WorkspaceTabDescriptor, "target">,
  mainAgentId: string | null | undefined,
): boolean {
  return tab.target.kind === "agent" && tab.target.agentId === mainAgentId;
}

export function getWorkspaceTabHierarchyLabels(language = i18n.language) {
  return language?.startsWith("zh")
    ? {
        badge: "主控",
        setMain: "设为主标签页",
        unsetMain: "取消主标签页",
        attach: "挂载到主标签页",
        archiveTitle: "归档主标签页？",
        archiveMessage: "此主控会话下还有未归档的子会话。确定要归档主控会话吗？",
        attachUnavailable: "此会话现在无法挂载到主标签页。",
        updateFailed: "未能更新主标签页。",
      }
    : {
        badge: "Main",
        setMain: "Set as main tab",
        unsetMain: "Unset main tab",
        attach: "Attach to main tab",
        archiveTitle: "Archive main tab?",
        archiveMessage:
          "This main agent still has unarchived descendants. Archive the main agent anyway?",
        attachUnavailable: "This agent can no longer be attached to the main tab.",
        updateFailed: "Could not update the main tab.",
      };
}

export function pinWorkspaceMainTabIds(
  tabIds: readonly string[],
  mainTabId: string | null | undefined,
): string[] {
  if (!mainTabId) return [...tabIds];
  const index = tabIds.indexOf(mainTabId);
  if (index <= 0) return [...tabIds];
  return [mainTabId, ...tabIds.filter((id) => id !== mainTabId)];
}

export function getWorkspaceBulkCloseTargets(
  tabs: WorkspaceTabDescriptor[],
  tabId: string,
  direction: "before" | "after" | "others",
  mainAgentId: string | null,
): WorkspaceTabDescriptor[] {
  const index = tabs.findIndex((tab) => tab.tabId === tabId);
  if (index < 0) return [];
  return tabs.filter((tab, candidateIndex) => {
    if (isWorkspaceMainTab(tab, mainAgentId)) return false;
    if (direction === "before") return candidateIndex < index;
    if (direction === "after") return candidateIndex > index;
    return candidateIndex !== index;
  });
}

export interface WorkspaceTabMenuLabels {
  copyResumeCommand: string;
  copyAgentId: string;
  copyTerminalId: string;
  copyFilePath: string;
  rename: string;
  closeAbove: string;
  closeBelow: string;
  closeLeft: string;
  closeRight: string;
  closeOthers: string;
  moveToNewWorkspace?: string;
  reloadAgent: string;
  reloadAgentTooltip: string;
  close: string;
}

export const DEFAULT_WORKSPACE_TAB_MENU_LABELS: WorkspaceTabMenuLabels = {
  copyResumeCommand: i18n.t("workspace.tabs.menu.copyResumeCommand"),
  copyAgentId: i18n.t("workspace.tabs.menu.copyAgentId"),
  copyTerminalId: i18n.t("workspace.tabs.menu.copyTerminalId"),
  copyFilePath: i18n.t("workspace.tabs.menu.copyFilePath"),
  rename: i18n.t("workspace.tabs.menu.rename"),
  closeAbove: i18n.t("workspace.tabs.menu.closeAbove"),
  closeBelow: i18n.t("workspace.tabs.menu.closeBelow"),
  closeLeft: i18n.t("workspace.tabs.menu.closeLeft"),
  closeRight: i18n.t("workspace.tabs.menu.closeRight"),
  closeOthers: i18n.t("workspace.tabs.menu.closeOthers"),
  reloadAgent: i18n.t("workspace.tabs.menu.reloadAgent"),
  reloadAgentTooltip: i18n.t("workspace.tabs.menu.reloadAgentTooltip"),
  close: i18n.t("workspace.tabs.menu.close"),
};

export type WorkspaceTabMenuIcon =
  | "copy"
  | "crown"
  | "crown-off"
  | "git-merge"
  | "rotate-cw"
  | "arrow-left-to-line"
  | "arrow-right-to-line"
  | "copy-x"
  | "external-link"
  | "pencil"
  | "plus"
  | "unlink"
  | "x";

export type WorkspaceTabMenuEntry =
  | {
      kind: "item";
      key: string;
      label: string;
      icon: WorkspaceTabMenuIcon;
      hint?: string;
      tooltip?: string;
      disabled?: boolean;
      destructive?: boolean;
      testID: string;
      onSelect: () => void;
    }
  | {
      kind: "separator";
      key: string;
    }
  | {
      /** Where the file tab's "Open with…" row goes; it renders only for files with several panels. */
      kind: "file-panel-open-with";
      key: string;
    };

interface BuildWorkspaceTabMenuEntriesInput {
  surface: WorkspaceTabMenuSurface;
  tab: WorkspaceTabDescriptor;
  index: number;
  tabCount: number;
  mainTabIndex?: number;
  hierarchyActions?: WorkspaceHierarchyActions;
  residentActions?: readonly { action: ResidentAction; onSelect: () => void }[];
  hierarchyLabels?: ReturnType<typeof getWorkspaceTabHierarchyLabels>;
  menuTestIDBase: string;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onCopyFilePath: (path: string) => Promise<void> | void;
  onMoveAgentToWorkspace?: (agentId: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCloseTabsBefore: (tabId: string) => Promise<void> | void;
  onCloseTabsAfter: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
  onKeepPreview?: () => void;
  onCloseCompletedSubagents?: () => void;
  labels?: WorkspaceTabMenuLabels;
}

interface BuildWorkspaceDesktopTabActionsInput {
  tab: WorkspaceTabDescriptor;
  index: number;
  tabCount: number;
  mainTabIndex?: number;
  hierarchyActions?: WorkspaceHierarchyActions;
  residentActions?: BuildWorkspaceTabMenuEntriesInput["residentActions"];
  hierarchyLabels?: ReturnType<typeof getWorkspaceTabHierarchyLabels>;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onCopyFilePath: (path: string) => Promise<void> | void;
  onMoveAgentToWorkspace?: (agentId: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCloseTabsToLeft: (tabId: string) => Promise<void> | void;
  onCloseTabsToRight: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
  onKeepPreview?: () => void;
  onCloseCompletedSubagents?: () => void;
  labels?: WorkspaceTabMenuLabels;
}

export interface WorkspaceDesktopTabActions {
  contextMenuTestId: string;
  menuEntries: WorkspaceTabMenuEntry[];
  closeButtonTestId: string;
}

function buildCloseBeforeLabel(
  surface: WorkspaceTabMenuSurface,
  labels: WorkspaceTabMenuLabels,
): string {
  return surface === "mobile" ? labels.closeAbove : labels.closeLeft;
}

function buildCloseAfterLabel(
  surface: WorkspaceTabMenuSurface,
  labels: WorkspaceTabMenuLabels,
): string {
  return surface === "mobile" ? labels.closeBelow : labels.closeRight;
}

function buildCloseBeforeTestIDSuffix(surface: WorkspaceTabMenuSurface): string {
  return surface === "mobile" ? "close-above" : "close-left";
}

function buildCloseAfterTestIDSuffix(surface: WorkspaceTabMenuSurface): string {
  return surface === "mobile" ? "close-below" : "close-right";
}

function getCloseButtonTestId(tab: WorkspaceTabDescriptor): string {
  if (tab.target.kind === "agent") {
    return `workspace-agent-close-${tab.target.agentId}`;
  }
  if (tab.target.kind === "terminal") {
    return `workspace-terminal-close-${tab.target.terminalId}`;
  }
  if (tab.target.kind === "draft") {
    return `workspace-draft-close-${tab.target.draftId}`;
  }
  if (tab.target.kind === "browser") {
    return `workspace-browser-close-${tab.target.browserId}`;
  }
  if (tab.target.kind === "setup") {
    return `workspace-setup-close-${encodeWorkspaceIdForPathSegment(tab.target.workspaceId)}`;
  }
  if (tab.target.kind === "provider_subagent") {
    return `workspace-provider-subagent-close-${tab.target.subagentId}`;
  }
  if (tab.target.kind === "commit_diff") {
    return `workspace-commit-diff-close-${encodeFilePathForPathSegment(tab.target.sha)}`;
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return `workspace-working-diff-close-${encodeFilePathForPathSegment(buildDeterministicWorkspaceTabId(tab.target))}`;
  }
  if (
    tab.target.kind === "files" ||
    tab.target.kind === "pull_request" ||
    tab.target.kind === "git_graph"
  ) {
    return `workspace-${tab.target.kind}-close`;
  }
  if (tab.target.kind === "plugin") {
    return `workspace-plugin-close-${encodeFilePathForPathSegment(buildDeterministicWorkspaceTabId(tab.target))}`;
  }
  if (tab.target.kind === "new_tab") {
    return `workspace-new-tab-close-${tab.tabId}`;
  }
  return `workspace-file-close-${encodeFilePathForPathSegment(tab.target.path)}`;
}

function residentMenuEntries(
  actions: BuildWorkspaceTabMenuEntriesInput["residentActions"] = [],
  menuTestIDBase: string,
): WorkspaceTabMenuEntry[] {
  const icons = {
    create: "plus",
    bind: "git-merge",
    unbind: "unlink",
    reset: "rotate-cw",
  } as const;
  return actions.map(({ action, onSelect }) => ({
    kind: "item",
    key: `resident-${action}`,
    label: i18n.t(residentActionLabel(action)),
    icon: icons[action],
    testID: `${menuTestIDBase}-resident-${action}`,
    onSelect,
  }));
}

function appendSubagentTabActions(
  entries: WorkspaceTabMenuEntry[],
  input: BuildWorkspaceTabMenuEntriesInput,
): void {
  const { menuTestIDBase } = input;
  if (input.onKeepPreview) {
    entries.push({
      kind: "item",
      key: "keep-preview",
      label: i18n.t("workspace.tabs.menu.keepPreview"),
      icon: "plus",
      testID: `${menuTestIDBase}-keep-preview`,
      onSelect: input.onKeepPreview,
    });
  }
  if (input.onCloseCompletedSubagents) {
    entries.push({
      kind: "item",
      key: "close-completed-subagents",
      label: i18n.t("workspace.tabs.menu.closeCompletedSubagents"),
      icon: "copy-x",
      testID: `${menuTestIDBase}-close-completed-subagents`,
      onSelect: input.onCloseCompletedSubagents,
    });
  }
}

export function buildWorkspaceTabMenuEntries(
  input: BuildWorkspaceTabMenuEntriesInput,
): WorkspaceTabMenuEntry[] {
  const {
    surface,
    tab,
    index,
    tabCount,
    mainTabIndex = -1,
    hierarchyActions,
    residentActions,
    menuTestIDBase,
    onCopyResumeCommand,
    onCopyAgentId,
    onCopyTerminalId,
    onCopyFilePath,
    onMoveAgentToWorkspace,
    onReloadAgent,
    onRenameTab,
    onCloseTab,
    onCloseTabsBefore,
    onCloseTabsAfter,
    onCloseOtherTabs,
  } = input;
  const labels = input.labels ?? DEFAULT_WORKSPACE_TAB_MENU_LABELS;
  const hasCloseableTabBefore = index > Number(mainTabIndex >= 0 && mainTabIndex < index);
  const hasCloseableTabAfter = tabCount - index - 1 > Number(mainTabIndex > index);
  const entries: WorkspaceTabMenuEntry[] = [];

  if (tab.target.kind === "agent") {
    const { agentId } = tab.target;
    entries.push({
      kind: "item",
      key: "copy-resume-command",
      label: labels.copyResumeCommand,
      icon: "copy",
      testID: `${menuTestIDBase}-copy-resume-command`,
      onSelect: () => {
        void onCopyResumeCommand(agentId);
      },
    });
    entries.push({
      kind: "item",
      key: "copy-agent-id",
      label: labels.copyAgentId,
      icon: "copy",
      hint: agentId.slice(0, 7),
      testID: `${menuTestIDBase}-copy-agent-id`,
      onSelect: () => {
        void onCopyAgentId(agentId);
      },
    });
    entries.push(...residentMenuEntries(residentActions, menuTestIDBase));
  }

  if (tab.target.kind === "agent" && hierarchyActions) {
    const hierarchyLabels = input.hierarchyLabels ?? getWorkspaceTabHierarchyLabels();
    const { isMain, pending, setMain, attachToMain } = hierarchyActions;
    entries.push({
      kind: "item",
      key: "toggle-main-tab",
      label: isMain ? hierarchyLabels.unsetMain : hierarchyLabels.setMain,
      icon: isMain ? "crown-off" : "crown",
      disabled: pending,
      testID: `${menuTestIDBase}-toggle-main-tab`,
      onSelect: () => setMain(!isMain),
    });
    if (!isMain && attachToMain) {
      entries.push({
        kind: "item",
        key: "attach-to-main-tab",
        label: hierarchyLabels.attach,
        icon: "git-merge",
        disabled: pending,
        testID: `${menuTestIDBase}-attach-to-main-tab`,
        onSelect: attachToMain,
      });
    }
  }

  if (tab.target.kind === "terminal") {
    const { terminalId } = tab.target;
    entries.push({
      kind: "item",
      key: "copy-terminal-id",
      label: labels.copyTerminalId,
      icon: "copy",
      hint: terminalId.slice(0, 7),
      testID: `${menuTestIDBase}-copy-terminal-id`,
      onSelect: () => {
        void onCopyTerminalId(terminalId);
      },
    });
  }

  if (tab.target.kind === "file") {
    const filePath = tab.target.path;
    entries.push({
      kind: "item",
      key: "copy-file-path",
      label: labels.copyFilePath,
      icon: "copy",
      testID: `${menuTestIDBase}-copy-file-path`,
      onSelect: () => {
        void onCopyFilePath(filePath);
      },
    });
    entries.push({ kind: "file-panel-open-with", key: "file-panel-open-with" });
  }

  if (tab.target.kind === "agent" || tab.target.kind === "terminal") {
    entries.push({
      kind: "item",
      key: "rename",
      label: labels.rename,
      icon: "pencil",
      testID: `${menuTestIDBase}-rename`,
      onSelect: () => {
        onRenameTab(tab);
      },
    });
    entries.push({
      kind: "separator",
      key: "rename-separator",
    });
  }

  entries.push({
    kind: "item",
    key: "close-before",
    label: buildCloseBeforeLabel(surface, labels),
    icon: "arrow-left-to-line",
    disabled: !hasCloseableTabBefore,
    testID: `${menuTestIDBase}-${buildCloseBeforeTestIDSuffix(surface)}`,
    onSelect: () => {
      void onCloseTabsBefore(tab.tabId);
    },
  });
  entries.push({
    kind: "item",
    key: "close-after",
    label: buildCloseAfterLabel(surface, labels),
    icon: "arrow-right-to-line",
    disabled: !hasCloseableTabAfter,
    testID: `${menuTestIDBase}-${buildCloseAfterTestIDSuffix(surface)}`,
    onSelect: () => {
      void onCloseTabsAfter(tab.tabId);
    },
  });
  entries.push({
    kind: "item",
    key: "close-others",
    label: labels.closeOthers,
    icon: "copy-x",
    disabled: !hasCloseableTabBefore && !hasCloseableTabAfter,
    testID: `${menuTestIDBase}-close-others`,
    onSelect: () => {
      void onCloseOtherTabs(tab.tabId);
    },
  });
  if (tab.target.kind === "agent") {
    const { agentId } = tab.target;
    if (onMoveAgentToWorkspace) {
      entries.push({
        kind: "item",
        key: "move-to-new-workspace",
        label: labels.moveToNewWorkspace ?? i18n.t("workspace.tabs.menu.moveToNewWorkspace"),
        icon: "external-link",
        testID: `${menuTestIDBase}-move-to-new-workspace`,
        onSelect: () => {
          void onMoveAgentToWorkspace(agentId);
        },
      });
    }
    entries.push({
      kind: "item",
      key: "reload-agent",
      label: labels.reloadAgent,
      icon: "rotate-cw",
      tooltip: labels.reloadAgentTooltip,
      testID: `${menuTestIDBase}-reload-agent`,
      onSelect: () => {
        void onReloadAgent(agentId);
      },
    });
  }
  appendSubagentTabActions(entries, input);
  entries.push({
    kind: "item",
    key: "close",
    label: labels.close,
    icon: "x",
    testID: `${menuTestIDBase}-close`,
    onSelect: () => {
      void onCloseTab(tab.tabId);
    },
  });

  return entries;
}

export function buildWorkspaceDesktopTabActions(
  input: BuildWorkspaceDesktopTabActionsInput,
): WorkspaceDesktopTabActions {
  const contextMenuTestId = `workspace-tab-context-${input.tab.tabId}`;
  return {
    contextMenuTestId,
    menuEntries: buildWorkspaceTabMenuEntries({
      surface: "desktop",
      tab: input.tab,
      index: input.index,
      tabCount: input.tabCount,
      mainTabIndex: input.mainTabIndex,
      hierarchyActions: input.hierarchyActions,
      residentActions: input.residentActions,
      hierarchyLabels: input.hierarchyLabels,
      menuTestIDBase: contextMenuTestId,
      onCopyResumeCommand: input.onCopyResumeCommand,
      onCopyAgentId: input.onCopyAgentId,
      onCopyTerminalId: input.onCopyTerminalId,
      onCopyFilePath: input.onCopyFilePath,
      onMoveAgentToWorkspace: input.onMoveAgentToWorkspace,
      onReloadAgent: input.onReloadAgent,
      onRenameTab: input.onRenameTab,
      onCloseTab: input.onCloseTab,
      onCloseTabsBefore: input.onCloseTabsToLeft,
      onCloseTabsAfter: input.onCloseTabsToRight,
      onCloseOtherTabs: input.onCloseOtherTabs,
      onKeepPreview: input.onKeepPreview,
      onCloseCompletedSubagents: input.onCloseCompletedSubagents,
      labels: input.labels,
    }),
    closeButtonTestId: getCloseButtonTestId(input.tab),
  };
}

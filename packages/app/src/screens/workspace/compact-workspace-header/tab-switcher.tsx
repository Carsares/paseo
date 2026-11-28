import { workspaceTabSwitcherPopoverLayout } from "../workspace-tab-layout";
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ContextType,
  type ReactNode,
} from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { ChevronDown, Crown, SquarePen, SquareTerminal, X } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import {
  mutedIconColorMapping,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import {
  WorkspaceTabPresentationResolver,
  WorkspaceTabOptionRow,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { useFilePanelOpenWithMenu } from "@/file-panels";
import { MobileTabTrailingAccessory } from "@/screens/workspace/workspace-tab-trailing-accessory";
import {
  buildWorkspaceTabMenuEntries,
  getWorkspaceTabHierarchyLabels,
  isWorkspaceMainTab,
  WorkspaceMainTabContext,
  type WorkspaceTabMenuLabels,
} from "@/screens/workspace/workspace-tab-menu";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  useCanMoveSubagentToWorkspace,
  useMoveSubagentToWorkspace,
} from "@/subagents/use-move-subagent-to-workspace";
import { useResidentActions } from "@/subagents/resident-dialog";

const ThemedChevronDown = withUnistyles(ChevronDown, mutedIconColorMapping);

function withMainTabBadge(
  presentation: WorkspaceTabPresentation,
  badge: string,
): WorkspaceTabPresentation {
  return { ...presentation, icon: Crown, label: `${presentation.label} [${badge}]` };
}

export function useWorkspaceTabFallbackLabels() {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      newTab: t("workspace.tabs.actions.newTab"),
      newAgent: t("workspace.tabs.fallback.newAgent"),
      setup: t("workspace.tabs.fallback.setup"),
      workspaceSetup: t("workspace.tabs.fallback.workspaceSetup"),
      terminal: t("workspace.tabs.fallback.terminal"),
      browser: t("workspace.tabs.fallback.browser"),
      agent: t("workspace.tabs.fallback.agent"),
      changes: t("panels.diff.changesLabel"),
      files: t("panels.files.label"),
      pullRequest: t("panels.pullRequest.label"),
      gitGraph: t("gitWorkbench.graphTitle"),
    }),
    [t],
  );
}

export function getFallbackTabOptionLabel(
  tab: WorkspaceTabDescriptor,
  labels: {
    newTab: string;
    newAgent: string;
    setup: string;
    terminal: string;
    browser: string;
    agent: string;
    changes: string;
    files: string;
    pullRequest: string;
    gitGraph: string;
  },
): string {
  if (tab.target.kind === "new_tab") {
    return labels.newTab;
  }
  if (tab.target.kind === "draft") {
    return labels.newAgent;
  }
  if (tab.target.kind === "setup") {
    return labels.setup;
  }
  if (tab.target.kind === "terminal") {
    return labels.terminal;
  }
  if (tab.target.kind === "browser") {
    return labels.browser;
  }
  if (tab.target.kind === "file") {
    return tab.target.path.split("/").findLast(Boolean) ?? tab.target.path;
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return labels.changes;
  }
  if (tab.target.kind === "files") {
    return labels.files;
  }
  if (tab.target.kind === "pull_request") {
    return labels.pullRequest;
  }
  if (tab.target.kind === "git_graph") {
    return labels.gitGraph;
  }
  if (tab.target.kind === "commit_diff") {
    return tab.target.sha.slice(0, 7);
  }
  return labels.agent;
}

function getFallbackTabOptionDescription(
  tab: WorkspaceTabDescriptor,
  labels: {
    newTab: string;
    newAgent: string;
    workspaceSetup: string;
    agent: string;
    terminal: string;
    browser: string;
    changes: string;
    files: string;
    pullRequest: string;
    gitGraph: string;
  },
): string {
  if (tab.target.kind === "new_tab") {
    return labels.newTab;
  }
  if (tab.target.kind === "draft") {
    return labels.newAgent;
  }
  if (tab.target.kind === "setup") {
    return labels.workspaceSetup;
  }
  if (tab.target.kind === "agent") {
    return labels.agent;
  }
  if (tab.target.kind === "terminal") {
    return labels.terminal;
  }
  if (tab.target.kind === "browser") {
    return labels.browser;
  }
  if (tab.target.kind === "provider_subagent") {
    return labels.agent;
  }
  if (tab.target.kind === "commit_diff") {
    return tab.target.sha.slice(0, 7);
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return labels.changes;
  }
  if (tab.target.kind === "files") {
    return labels.files;
  }
  if (tab.target.kind === "pull_request") {
    return labels.pullRequest;
  }
  if (tab.target.kind === "git_graph") {
    return labels.gitGraph;
  }
  if (tab.target.kind === "plugin") {
    return tab.target.panelId;
  }
  return tab.target.path;
}

export interface MobileWorkspaceTabMenuActions {
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onCopyFilePath: (path: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCloseTabsAbove: (tabId: string) => Promise<void> | void;
  onCloseTabsBelow: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
}

interface MobileWorkspaceTabSwitcherProps extends MobileWorkspaceTabMenuActions {
  paneId?: string;
  tabs: WorkspaceTabDescriptor[];
  activeTabKey: string;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  onSelectSwitcherTab: (key: string) => void;
  desktop?: boolean;
  renderDesktopTrigger?: (open: () => void) => ReactNode;
  labelsByKey?: ReadonlyMap<string, string>;
  compactTitle?: ReactNode;
  titleLabel?: string;
  onCloseCompletedSubagents?: () => void;
  createTerminalDisabled?: boolean;
  onCreateDraftTab?: (input?: { paneId?: string }) => void;
  onCreateTerminal?: (input?: { paneId?: string }) => void;
}

type MobileWorkspaceTabMenuInput = MobileWorkspaceTabMenuActions & {
  tab: WorkspaceTabDescriptor;
  tabIndex: number;
  tabCount: number;
  mainTabIndex: number;
  mainTabContext?: ContextType<typeof WorkspaceMainTabContext>;
  openWithPageId?: string;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
};

export function useMobileWorkspaceTabMenu({
  tab,
  tabIndex,
  tabCount,
  mainTabIndex,
  mainTabContext,
  openWithPageId,
  normalizedServerId,
  normalizedWorkspaceId,
  onCopyResumeCommand,
  onCopyAgentId,
  onCopyTerminalId,
  onCopyFilePath,
  onReloadAgent,
  onRenameTab,
  onCloseTab,
  onCloseTabsAbove,
  onCloseTabsBelow,
  onCloseOtherTabs,
}: MobileWorkspaceTabMenuInput) {
  const { t, i18n } = useTranslation();
  const inheritedMainTab = useContext(WorkspaceMainTabContext);
  const mainTab = mainTabContext === undefined ? inheritedMainTab : mainTabContext;
  const hierarchyLabels = useMemo(
    () => getWorkspaceTabHierarchyLabels(i18n.language),
    [i18n.language],
  );
  const tabMenuLabels = useMemo<WorkspaceTabMenuLabels>(
    () => ({
      copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
      copyAgentId: t("workspace.tabs.menu.copyAgentId"),
      copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
      copyFilePath: t("workspace.tabs.menu.copyFilePath"),
      rename: t("workspace.tabs.menu.rename"),
      closeAbove: t("workspace.tabs.menu.closeAbove"),
      closeBelow: t("workspace.tabs.menu.closeBelow"),
      closeLeft: t("workspace.tabs.menu.closeLeft"),
      closeRight: t("workspace.tabs.menu.closeRight"),
      closeOthers: t("workspace.tabs.menu.closeOthers"),
      moveToNewWorkspace: t("workspace.tabs.menu.moveToNewWorkspace"),
      reloadAgent: t("workspace.tabs.menu.reloadAgent"),
      reloadAgentTooltip: t("workspace.tabs.menu.reloadAgentTooltip"),
      close: t("workspace.tabs.menu.close"),
    }),
    [t],
  );
  const targetAgentId = tab.target.kind === "agent" ? tab.target.agentId : null;
  const residentActions = useResidentActions(normalizedServerId, targetAgentId);
  const canMoveAgentToWorkspace = useCanMoveSubagentToWorkspace(
    normalizedServerId,
    normalizedWorkspaceId,
    targetAgentId,
  );
  const moveSubagentToWorkspace = useMoveSubagentToWorkspace();
  const handleMoveAgentToWorkspace = useCallback(
    (agentId: string) => {
      moveSubagentToWorkspace({ serverId: normalizedServerId, agentId }, normalizedWorkspaceId);
    },
    [moveSubagentToWorkspace, normalizedServerId, normalizedWorkspaceId],
  );
  const menuTestIDBase = `workspace-tab-menu-${tab.tabId}`;
  const menuEntries = useMemo(
    () =>
      buildWorkspaceTabMenuEntries({
        surface: "mobile",
        tab,
        index: tabIndex,
        tabCount,
        mainTabIndex,
        hierarchyActions: mainTab?.actionsForTab(tab),
        residentActions,
        hierarchyLabels,
        menuTestIDBase,
        onCopyResumeCommand,
        onCopyAgentId,
        onCopyTerminalId,
        onCopyFilePath,
        onMoveAgentToWorkspace: canMoveAgentToWorkspace ? handleMoveAgentToWorkspace : undefined,
        onReloadAgent,
        onRenameTab,
        onCloseTab,
        onCloseTabsBefore: onCloseTabsAbove,
        onCloseTabsAfter: onCloseTabsBelow,
        onCloseOtherTabs,
        labels: tabMenuLabels,
      }),
    [
      canMoveAgentToWorkspace,
      handleMoveAgentToWorkspace,
      hierarchyLabels,
      mainTab,
      mainTabIndex,
      menuTestIDBase,
      onCloseOtherTabs,
      onCloseTab,
      onCloseTabsAbove,
      onCloseTabsBelow,
      onCopyAgentId,
      onCopyFilePath,
      onCopyResumeCommand,
      onCopyTerminalId,
      onReloadAgent,
      onRenameTab,
      residentActions,
      tab,
      tabCount,
      tabIndex,
      tabMenuLabels,
    ],
  );

  const openWith = useFilePanelOpenWithMenu(
    { serverId: normalizedServerId, workspaceId: normalizedWorkspaceId, tabId: tab.tabId },
    menuTestIDBase,
    openWithPageId,
  );
  return { menuTestIDBase, menuEntries, openWith };
}

function renderQuickClose(label: string, tabId: string, closeTab: () => void) {
  return (
    <ToolbarButton
      label={label}
      testID={`workspace-tab-switcher-close-${tabId}`}
      onPress={closeTab}
    >
      <X size={14} />
    </ToolbarButton>
  );
}

function MobileWorkspaceTabOption({
  selected,
  active,
  onPress,
  quickClose = false,
  ...menuInput
}: MobileWorkspaceTabMenuInput & {
  quickClose?: boolean;
  selected: boolean;
  active: boolean;
  onPress: () => void;
}) {
  const { tab, normalizedServerId, normalizedWorkspaceId, onCloseTab } = menuInput;
  const { i18n, t } = useTranslation();
  const mainTab = useContext(WorkspaceMainTabContext);
  const isMain = isWorkspaceMainTab(tab, mainTab?.mainAgentId);
  const badge = getWorkspaceTabHierarchyLabels(i18n.language).badge;
  const { menuTestIDBase, menuEntries, openWith } = useMobileWorkspaceTabMenu(menuInput);
  const fallbackLabels = useWorkspaceTabFallbackLabels();
  const fallbackLabel = getFallbackTabOptionLabel(tab, fallbackLabels);
  const trailingAccessory = useMemo(
    () => (
      <MobileTabTrailingAccessory
        menuTestIDBase={menuTestIDBase}
        presentationLabel={fallbackLabel}
        menuEntries={menuEntries}
        openWith={openWith}
      />
    ),
    [menuTestIDBase, fallbackLabel, menuEntries, openWith],
  );

  const closeTab = useCallback(() => void onCloseTab(tab.tabId), [onCloseTab, tab.tabId]);
  const renderPresentation = useCallback(
    (presentation: WorkspaceTabPresentation) => {
      const accessory =
        quickClose && presentation.showCloseButton && !isMain
          ? renderQuickClose(
              `${t("workspace.tabs.menu.close")} ${presentation.label}`,
              tab.tabId,
              closeTab,
            )
          : trailingAccessory;
      return (
        <WorkspaceTabOptionRow
          presentation={isMain ? withMainTabBadge(presentation, badge) : presentation}
          selected={selected}
          active={active}
          onPress={onPress}
          trailingAccessory={accessory}
        />
      );
    },
    [
      selected,
      active,
      onPress,
      trailingAccessory,
      isMain,
      badge,
      quickClose,
      closeTab,
      tab.tabId,
      t,
    ],
  );

  return (
    <WorkspaceTabPresentationResolver
      tab={tab}
      serverId={normalizedServerId}
      workspaceId={normalizedWorkspaceId}
    >
      {renderPresentation}
    </WorkspaceTabPresentationResolver>
  );
}

export const MobileWorkspaceTabSwitcher = memo(function MobileWorkspaceTabSwitcher({
  tabs,
  activeTabKey,
  normalizedServerId,
  normalizedWorkspaceId,
  onSelectSwitcherTab,
  desktop = false,
  renderDesktopTrigger,
  labelsByKey,
  compactTitle,
  titleLabel,
  onCloseCompletedSubagents,
  createTerminalDisabled,
  onCreateDraftTab,
  onCreateTerminal,
  paneId,
  onCopyResumeCommand,
  onCopyAgentId,
  onCopyTerminalId,
  onCopyFilePath,
  onReloadAgent,
  onRenameTab,
  onCloseTab,
  onCloseTabsAbove,
  onCloseTabsBelow,
  onCloseOtherTabs,
}: MobileWorkspaceTabSwitcherProps) {
  const { t } = useTranslation();
  const mainAgentId = useContext(WorkspaceMainTabContext)?.mainAgentId;
  const mainTabIndex = tabs.findIndex((tab) => isWorkspaceMainTab(tab, mainAgentId));
  const tabFallbackLabels = useWorkspaceTabFallbackLabels();

  const tabSwitcherOptions = useMemo(
    () =>
      tabs.map((tab) => ({
        id: tab.key,
        label: labelsByKey?.get(tab.key) ?? getFallbackTabOptionLabel(tab, tabFallbackLabels),
        description: getFallbackTabOptionDescription(tab, tabFallbackLabels),
      })),
    [labelsByKey, tabFallbackLabels, tabs],
  );

  const tabByKey = useMemo(() => new Map(tabs.map((tab) => [tab.key, tab])), [tabs]);
  const triggerStyle = useIconButtonChromeStyle({
    size: desktop ? "small" : "large",
    style: compactTitle ? styles.titleTrigger : undefined,
  });
  const [isOpen, setIsOpen] = useState(false);
  const anchorRef = useRef<View>(null);
  const tabIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    tabs.forEach((tab, index) => {
      map.set(tab.key, index);
    });
    return map;
  }, [tabs]);

  const handleOpenSwitcher = useCallback(() => {
    if (!desktop) Keyboard.dismiss();
    setIsOpen(true);
  }, [desktop]);

  const handleNewAgent = useCallback(() => {
    setIsOpen(false);
    onCreateDraftTab?.({ paneId });
  }, [onCreateDraftTab, paneId]);

  const handleNewTerminal = useCallback(() => {
    setIsOpen(false);
    onCreateTerminal?.({ paneId });
  }, [onCreateTerminal, paneId]);

  const footer = useMemo(() => {
    if (desktop) {
      if (!onCloseCompletedSubagents) return null;
      return (
        <View style={styles.tabSwitcherFooter}>
          <Button
            testID="workspace-tab-switcher-close-completed-subagents"
            style={styles.tabSwitcherFooterButton}
            variant="secondary"
            onPress={onCloseCompletedSubagents}
          >
            {t("workspace.tabs.menu.closeCompletedSubagents")}
          </Button>
        </View>
      );
    }
    return (
      <View style={styles.tabSwitcherFooter}>
        <Button
          testID="workspace-tab-switcher-new-agent"
          style={styles.tabSwitcherFooterButton}
          variant="secondary"
          leftIcon={SquarePen}
          onPress={handleNewAgent}
        >
          {t("workspace.header.actions.newAgent")}
        </Button>
        <Button
          testID="workspace-tab-switcher-new-terminal"
          style={styles.tabSwitcherFooterButton}
          variant="secondary"
          leftIcon={SquareTerminal}
          disabled={createTerminalDisabled}
          onPress={handleNewTerminal}
        >
          {t("workspace.header.actions.newTerminal")}
        </Button>
      </View>
    );
  }, [
    createTerminalDisabled,
    desktop,
    handleNewAgent,
    handleNewTerminal,
    onCloseCompletedSubagents,
    t,
  ]);

  const renderTabOption = useCallback(
    ({
      option,
      selected,
      active,
      onPress,
    }: {
      option: ComboboxOption;
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }) => {
      const tab = tabByKey.get(option.id);
      if (!tab) {
        return <View />;
      }
      const tabIndex = tabIndexByKey.get(tab.key) ?? -1;
      if (tabIndex < 0) {
        return <View />;
      }
      return (
        <MobileWorkspaceTabOption
          tab={tab}
          tabIndex={tabIndex}
          tabCount={tabs.length}
          mainTabIndex={mainTabIndex}
          normalizedServerId={normalizedServerId}
          normalizedWorkspaceId={normalizedWorkspaceId}
          selected={selected}
          active={active}
          quickClose={desktop}
          onPress={onPress}
          onCopyResumeCommand={onCopyResumeCommand}
          onCopyAgentId={onCopyAgentId}
          onCopyTerminalId={onCopyTerminalId}
          onCopyFilePath={onCopyFilePath}
          onReloadAgent={onReloadAgent}
          onRenameTab={onRenameTab}
          onCloseTab={onCloseTab}
          onCloseTabsAbove={onCloseTabsAbove}
          onCloseTabsBelow={onCloseTabsBelow}
          onCloseOtherTabs={onCloseOtherTabs}
        />
      );
    },
    [
      desktop,
      tabByKey,
      tabIndexByKey,
      tabs.length,
      mainTabIndex,
      normalizedServerId,
      normalizedWorkspaceId,
      onCopyResumeCommand,
      onCopyAgentId,
      onCopyTerminalId,
      onCopyFilePath,
      onReloadAgent,
      onRenameTab,
      onCloseTab,
      onCloseTabsAbove,
      onCloseTabsBelow,
      onCloseOtherTabs,
    ],
  );

  return (
    <>
      {desktop && renderDesktopTrigger ? (
        <View ref={anchorRef} collapsable={false}>
          {renderDesktopTrigger(handleOpenSwitcher)}
        </View>
      ) : (
        <Pressable
          ref={anchorRef}
          testID={desktop ? "workspace-all-tabs-trigger" : "workspace-tab-switcher-trigger"}
          accessibilityRole="button"
          accessibilityLabel={[
            titleLabel,
            t("workspace.tabs.switcher.trigger", { count: tabs.length }),
          ]
            .filter(Boolean)
            .join(", ")}
          style={triggerStyle}
          onPress={handleOpenSwitcher}
        >
          {compactTitle ? (
            <>
              <View style={styles.titleContent}>{compactTitle}</View>
              <ThemedChevronDown size={14} />
            </>
          ) : (
            <View style={styles.tabCountBadge}>
              <Text style={styles.tabCountText}>{tabs.length}</Text>
            </View>
          )}
        </Pressable>
      )}

      <Combobox
        {...workspaceTabSwitcherPopoverLayout}
        options={tabSwitcherOptions}
        value={activeTabKey}
        onSelect={onSelectSwitcherTab}
        searchable={desktop}
        title={t("workspace.tabs.switcher.title")}
        searchPlaceholder={t("workspace.tabs.switcher.searchPlaceholder")}
        open={isOpen}
        onOpenChange={setIsOpen}
        anchorRef={anchorRef}
        renderOption={renderTabOption}
        footer={footer}
      />
    </>
  );
});

const styles = StyleSheet.create((theme) => ({
  titleTrigger: {
    width: "100%",
    minWidth: 44,
    height: 44,
    borderRadius: theme.borderRadius.md,
    flexDirection: "row",
    justifyContent: "flex-start",
    gap: theme.spacing[1],
  },
  titleContent: { minWidth: 0, flexShrink: 1 },
  tabSwitcherFooter: {
    flexDirection: "row",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
    paddingVertical: theme.spacing[3],
  },
  tabSwitcherFooterButton: {
    flex: 1,
  },
  // Sized and stroked like the 16px header glyphs beside it (1.5 stroke on a 24 viewbox = 1px).
  tabCountBadge: {
    minWidth: 16,
    height: 16,
    paddingHorizontal: 2,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.sm,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.foregroundMuted,
  },
  // Android pads text above the ascender by default, which pushes the digit below center.
  tabCountText: {
    fontSize: 10,
    lineHeight: 12,
    includeFontPadding: false,
    textAlign: "center",
    textAlignVertical: "center",
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
}));

import type { WorkspaceCompactHeaderActions } from "./adaptive-workspace-chrome";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useRouter, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ArrowUp,
  Copy,
  Ellipsis,
  Globe,
  Import as ImportIcon,
  ListTodo,
  Settings,
} from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChatResultVisibilityMenuItems } from "@/agent-stream/result-visibility/control";
import { TopicControlSurface } from "@/agent-stream/topic-card/topic-control-surface";
import { WorkspaceAutopilotDefaultMenuItem } from "@/panels/main-control-autopilot";
import { WorkspaceTodosView } from "@/todos/workspace-todos-view";
import {
  extraMutedIconColorMapping,
  iconButtonChromeGlyphSize,
  iconButtonChromeStyle,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { useActiveWorkspaceArchive } from "@/hooks/use-active-workspace-archive";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useAppSettings } from "@/hooks/use-settings";
import { getUserMessageAlignmentCopy } from "@/i18n/domains/settings";
import {
  getTerminalProfileIcon,
  resolveTerminalProfiles,
} from "@getpaseo/protocol/terminal-profiles";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import type { Theme } from "@/styles/theme";
import {
  useWorkspaceScriptsMenuPages,
  type UseWorkspaceScriptsMenuPagesInput,
} from "@/screens/workspace/scripts";
import { usePluginWorkspaceMenu } from "@/plugins";
import { StatusBadge } from "@/components/ui/status-badge";
import { WorkspaceBlockerMenuItems } from "@/workspace-blockers/control";
import { useWorkspaceBlockers } from "@/workspace-blockers/queries";
const ThemedEllipsis = withUnistyles(Ellipsis);
const ThemedArchive = withUnistyles(Archive);
const ThemedCopy = withUnistyles(Copy);
const ThemedGlobe = withUnistyles(Globe);
const ThemedImport = withUnistyles(ImportIcon);
const ThemedSettings = withUnistyles(Settings);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedListTodo = withUnistyles(ListTodo);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const MENU_NEW_BROWSER_ICON = <ThemedGlobe size={16} uniProps={mutedColorMapping} />;
const MENU_IMPORT_ICON = <ThemedImport size={16} uniProps={mutedColorMapping} />;
const MENU_COPY_ICON = <ThemedCopy size={16} uniProps={mutedColorMapping} />;
const MENU_ARCHIVE_ICON = <ThemedArchive size={16} uniProps={mutedColorMapping} />;
const MENU_SETTINGS_ICON = <ThemedSettings size={16} uniProps={mutedColorMapping} />;
const MENU_TODO_ICON = <ThemedListTodo size={16} uniProps={mutedColorMapping} />;
const MENU_UPGRADE_ICON = <ThemedArrowUp size={16} uniProps={mutedColorMapping} />;
function WorkspaceHeaderMenuTriggerIcon() {
  return (
    <ThemedEllipsis
      size={iconButtonChromeGlyphSize("large")}
      uniProps={extraMutedIconColorMapping}
    />
  );
}

/** The ⋯ with a dot on it, for when something inside the menu needs looking at. */
function WorkspaceHeaderMenuAttentionTriggerIcon() {
  return (
    <View>
      <WorkspaceHeaderMenuTriggerIcon />
      <View style={styles.attentionDot} testID="workspace-header-menu-attention" />
    </View>
  );
}

/**
 * Actions that belong to the workspace itself rather than to a tab. Both header menus render them,
 * from the same callbacks, so the two surfaces can't drift.
 */
export interface WorkspaceHeaderWorkspaceActions {
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  importAgentDisabled: boolean;
  copyPathDisabled: boolean;
  onOpenImportSheet: () => void;
  onCopyWorkspacePath: () => void;
  onCopyBranchName: () => void;
  onOpenSetupTab: () => void;
  onUpgradeToTopic?: () => void;
  todos?: {
    serverId: string;
    workspaceId: string;
    mainAgentId?: string | null;
    onRevealMainAgent: (agentId: string) => void;
  };
}

function useWorkspaceHeaderTodos(todos: WorkspaceHeaderWorkspaceActions["todos"]) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const open = useCallback(() => setIsOpen(true), []);
  const close = useCallback(() => setIsOpen(false), []);
  const title = t("topicWorkbench.todos.title");
  return {
    item: todos ? (
      <DropdownMenuItem testID="workspace-header-todos" leading={MENU_TODO_ICON} onSelect={open}>
        {title}
      </DropdownMenuItem>
    ) : null,
    panel:
      todos && isOpen ? (
        <TopicControlSurface drawer title={title} close={close} testID="topic-stream-todos-panel">
          <WorkspaceTodosView {...todos} close={close} />
        </TopicControlSurface>
      ) : null,
  };
}

function WorkspaceHeaderWorkspaceActionItems({
  currentBranchName,
  showWorkspaceSetup,
  importAgentDisabled,
  copyPathDisabled,
  onOpenImportSheet,
  onCopyWorkspacePath,
  onCopyBranchName,
  onOpenSetupTab,
  onUpgradeToTopic,
}: WorkspaceHeaderWorkspaceActions) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuItem
        testID="workspace-header-copy-path"
        leading={MENU_COPY_ICON}
        disabled={copyPathDisabled}
        onSelect={onCopyWorkspacePath}
      >
        {t("workspace.header.actions.copyPath")}
      </DropdownMenuItem>
      {currentBranchName ? (
        <DropdownMenuItem
          testID="workspace-header-copy-branch-name"
          leading={MENU_COPY_ICON}
          onSelect={onCopyBranchName}
        >
          {t("workspace.header.actions.copyBranchName")}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        testID="workspace-header-import-agent"
        leading={MENU_IMPORT_ICON}
        disabled={importAgentDisabled}
        onSelect={onOpenImportSheet}
      >
        {t("workspace.header.actions.importSession")}
      </DropdownMenuItem>
      {onUpgradeToTopic ? (
        <DropdownMenuItem
          testID="workspace-header-upgrade-to-topic"
          leading={MENU_UPGRADE_ICON}
          onSelect={onUpgradeToTopic}
        >
          {t("topicWorkbench.upgrade.title")}
        </DropdownMenuItem>
      ) : null}
      {showWorkspaceSetup ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            testID="workspace-header-show-setup"
            leading={MENU_SETTINGS_ICON}
            onSelect={onOpenSetupTab}
          >
            {t("workspace.header.actions.showSetup")}
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

function UserMessageAlignmentMenuItem() {
  const { i18n } = useTranslation();
  const { settings, updateSettings, isLoading } = useAppSettings();
  const copy = getUserMessageAlignmentCopy(i18n.language);
  const toggleAlignment = useCallback(() => {
    void updateSettings((current) => ({
      userMessageAlignment: current.userMessageAlignment === "left" ? "right" : "left",
    }));
  }, [updateSettings]);
  return (
    <DropdownMenuItem
      disabled={isLoading}
      onSelect={toggleAlignment}
      testID="workspace-header-user-message-alignment"
    >
      {settings.userMessageAlignment === "left" ? copy.moveRight : copy.moveLeft}
    </DropdownMenuItem>
  );
}

function WorkspacePaneActionItems({ pane }: { pane?: WorkspaceCompactHeaderActions["pane"] }) {
  const { t } = useTranslation();
  return (
    <>
      {pane?.splitRight ? (
        <DropdownMenuItem onSelect={pane.splitRight}>
          {t("workspace.tabs.actions.splitRight")}
        </DropdownMenuItem>
      ) : null}
      {pane?.splitDown ? (
        <DropdownMenuItem onSelect={pane.splitDown}>
          {t("workspace.tabs.actions.splitDown")}
        </DropdownMenuItem>
      ) : null}
      {pane?.toggleMaximized ? (
        <DropdownMenuItem onSelect={pane.toggleMaximized}>
          {t(
            pane.maximized
              ? "workspace.tabs.actions.restorePane"
              : "workspace.tabs.actions.maximizePane",
          )}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

function workspaceHeaderMenuButtonStyle({
  hovered,
  pressed,
  open,
}: {
  hovered: boolean;
  pressed: boolean;
  open: boolean;
}) {
  return iconButtonChromeStyle({ size: "large", state: { hovered, pressed, open } });
}

interface WorkspaceHeaderMenuDesktopProps extends WorkspaceHeaderWorkspaceActions {
  scripts?: UseWorkspaceScriptsMenuPagesInput;
  pluginScope?: { serverId: string; workspaceId: string };
}

export function WorkspaceHeaderMenuDesktop({
  scripts,
  pluginScope,
  ...props
}: WorkspaceHeaderMenuDesktopProps) {
  if (scripts && pluginScope) {
    return (
      <WorkspaceHeaderMenuDesktopWithExtras
        {...props}
        scripts={scripts}
        pluginScope={pluginScope}
      />
    );
  }
  return <WorkspaceHeaderMenuDesktopContent {...props} />;
}

function WorkspaceHeaderMenuDesktopWithExtras({
  scripts,
  pluginScope,
  ...props
}: WorkspaceHeaderWorkspaceActions &
  Required<Pick<WorkspaceHeaderMenuDesktopProps, "scripts" | "pluginScope">>) {
  const scriptsMenu = useWorkspaceScriptsMenuPages(scripts);
  const pluginMenu = usePluginWorkspaceMenu(pluginScope.serverId, pluginScope.workspaceId);
  const pages = useMemo(
    () => [...scriptsMenu.pages, ...pluginMenu.pages],
    [scriptsMenu.pages, pluginMenu.pages],
  );
  return (
    <WorkspaceHeaderMenuDesktopContent
      {...props}
      pages={pages}
      needsAttention={scriptsMenu.needsAttention}
      extras={
        <>
          {scriptsMenu.trigger}
          {pluginMenu.rows}
        </>
      }
    />
  );
}

function WorkspaceHeaderMenuDesktopContent({
  pages,
  extras,
  needsAttention,
  ...props
}: WorkspaceHeaderWorkspaceActions & {
  pages?: React.ComponentProps<typeof DropdownMenuContent>["pages"];
  extras?: React.ReactNode;
  needsAttention?: boolean;
}) {
  const { t } = useTranslation();
  const todos = useWorkspaceHeaderTodos(props.todos);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          testID="workspace-header-menu-trigger"
          style={workspaceHeaderMenuButtonStyle}
          accessibilityRole="button"
          accessibilityLabel={t(
            needsAttention
              ? "workspace.header.actions.workspaceActionsUnhealthy"
              : "workspace.header.actions.workspaceActions",
          )}
        >
          {needsAttention ? (
            <WorkspaceHeaderMenuAttentionTriggerIcon />
          ) : (
            <WorkspaceHeaderMenuTriggerIcon />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" width={220} pages={pages} testID="workspace-header-menu">
          {todos.item}
          <WorkspaceAutopilotDefaultMenuItem />
          <UserMessageAlignmentMenuItem />
          <ChatResultVisibilityMenuItems />
          {extras}
          <WorkspaceHeaderWorkspaceActionItems {...props} />
        </DropdownMenuContent>
      </DropdownMenu>
      {todos.panel}
    </>
  );
}

interface HeaderMenuProfileItemProps {
  profile: TerminalProfile;
  disabled: boolean;
  onCreateTerminalWithProfile: (profile: TerminalProfile) => void;
}

function HeaderMenuProfileItem({
  profile,
  disabled,
  onCreateTerminalWithProfile,
}: HeaderMenuProfileItemProps) {
  const handleSelect = useCallback(() => {
    onCreateTerminalWithProfile(profile);
  }, [onCreateTerminalWithProfile, profile]);

  const leading = useMemo(
    () => (
      <View style={styles.headerMenuProfileIconWrapper}>
        <TerminalProfileIcon iconKey={getTerminalProfileIcon(profile)} size={16} />
      </View>
    ),
    [profile],
  );

  return (
    <DropdownMenuItem leading={leading} disabled={disabled} onSelect={handleSelect}>
      {profile.name}
    </DropdownMenuItem>
  );
}

export interface WorkspaceHeaderMenuMobileProps extends WorkspaceHeaderWorkspaceActions {
  active?: boolean;
  pane?: WorkspaceCompactHeaderActions["pane"];
  onExitFocusMode?: () => void;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  scripts: UseWorkspaceScriptsMenuPagesInput;
  showCreateBrowserTab: boolean;
  createTerminalDisabled: boolean;
  onCreateTerminalWithProfile: (profile: TerminalProfile, paneId?: string) => void;
  onCreateBrowser: (input?: { paneId?: string }) => void;
}

export function WorkspaceHeaderMenuMobile({
  active = true,
  normalizedServerId,
  normalizedWorkspaceId,
  scripts,
  showCreateBrowserTab,
  createTerminalDisabled,
  onCreateTerminalWithProfile,
  onCreateBrowser,
  pane,
  onExitFocusMode,
  ...workspaceActions
}: WorkspaceHeaderMenuMobileProps) {
  const paneId = pane?.id;
  const handleCreateBrowser = useCallback(
    () => onCreateBrowser({ paneId }),
    [onCreateBrowser, paneId],
  );
  const handleCreateTerminalWithProfile = useCallback(
    (profile: TerminalProfile) => onCreateTerminalWithProfile(profile, paneId),
    [onCreateTerminalWithProfile, paneId],
  );
  const { t } = useTranslation();
  const todos = useWorkspaceHeaderTodos(workspaceActions.todos);
  const router = useRouter();
  const triggerStyle = useIconButtonChromeStyle({ size: "large" });
  const { config } = useDaemonConfig(normalizedServerId);
  const profiles = useMemo(
    () => resolveTerminalProfiles(config?.terminalProfiles),
    [config?.terminalProfiles],
  );

  const handleEditProfiles = useCallback(() => {
    router.push(buildSettingsHostSectionRoute(normalizedServerId, "terminals") as Href);
  }, [normalizedServerId, router]);
  const { canArchive, archive } = useActiveWorkspaceArchive();
  const handleArchiveWorkspace = useCallback(() => {
    archive();
  }, [archive]);
  const scriptsMenu = useWorkspaceScriptsMenuPages(scripts);
  const pluginMenu = usePluginWorkspaceMenu(normalizedServerId, normalizedWorkspaceId);
  const pages = useMemo(
    () => [...scriptsMenu.pages, ...pluginMenu.pages],
    [scriptsMenu.pages, pluginMenu.pages],
  );
  const blockers = useWorkspaceBlockers(normalizedServerId, normalizedWorkspaceId, active);
  const total = blockers.length;
  const blockerTitle = total > 0 ? t("workspaceBlockers.title", { total }) : null;
  const actionsLabel = scriptsMenu.needsAttention
    ? t("workspace.header.actions.workspaceActionsUnhealthy")
    : t("workspace.header.actions.workspaceActions");
  return (
    <>
      <DropdownMenu compactMode="sheet">
        <DropdownMenuTrigger
          testID="workspace-header-menu-trigger"
          style={triggerStyle}
          accessibilityRole="button"
          accessibilityLabel={blockerTitle ? `${actionsLabel} · ${blockerTitle}` : actionsLabel}
        >
          <WorkspaceHeaderMobileMenuIcon
            total={total}
            scriptsNeedAttention={scriptsMenu.needsAttention}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          width={220}
          testID="workspace-header-menu"
          pages={pages}
          sheetTitle={t("workspace.header.actions.workspaceActions")}
          scrollable={total > 0}
        >
          {blockerTitle ? (
            <>
              <DropdownMenuLabel>{blockerTitle}</DropdownMenuLabel>
              <WorkspaceBlockerMenuItems
                serverId={normalizedServerId}
                workspaceId={normalizedWorkspaceId}
                blockers={blockers}
                variant="header"
              />
              <DropdownMenuSeparator />
            </>
          ) : null}
          {todos.item}
          <WorkspaceAutopilotDefaultMenuItem />
          {onExitFocusMode ? (
            <DropdownMenuItem onSelect={onExitFocusMode}>
              {t("workspace.tabs.actions.exitFocusMode")}
            </DropdownMenuItem>
          ) : null}
          <UserMessageAlignmentMenuItem />
          <ChatResultVisibilityMenuItems />
          <WorkspacePaneActionItems pane={pane} />
          {scriptsMenu.trigger}
          {pluginMenu.rows}
          {pluginMenu.rows.length > 0 ? <DropdownMenuSeparator /> : null}
          {showCreateBrowserTab ? (
            <DropdownMenuItem
              testID="workspace-header-new-browser"
              leading={MENU_NEW_BROWSER_ICON}
              onSelect={handleCreateBrowser}
            >
              {t("workspace.header.actions.newBrowser")}
            </DropdownMenuItem>
          ) : null}
          <WorkspaceHeaderWorkspaceActionItems {...workspaceActions} />
          <DropdownMenuSeparator />
          <DropdownMenuItem
            testID="workspace-header-archive-workspace"
            leading={MENU_ARCHIVE_ICON}
            disabled={!canArchive}
            onSelect={handleArchiveWorkspace}
          >
            {t("sidebar.workspace.actions.archiveWorkspace")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t("workspace.tabs.actions.terminalProfilesMenu")}</DropdownMenuLabel>
          {profiles.map((profile) => (
            <HeaderMenuProfileItem
              key={profile.id}
              profile={profile}
              disabled={createTerminalDisabled}
              onCreateTerminalWithProfile={handleCreateTerminalWithProfile}
            />
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            testID="workspace-header-edit-terminal-profiles"
            onSelect={handleEditProfiles}
          >
            {t("workspace.tabs.actions.editTerminalProfiles")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {todos.panel}
    </>
  );
}

function WorkspaceHeaderMobileMenuIcon({
  total,
  scriptsNeedAttention,
}: {
  total: number;
  scriptsNeedAttention: boolean;
}) {
  if (total === 0) {
    return scriptsNeedAttention ? (
      <WorkspaceHeaderMenuAttentionTriggerIcon />
    ) : (
      <WorkspaceHeaderMenuTriggerIcon />
    );
  }
  return (
    <View testID="workspace-header-menu-blockers">
      <StatusBadge label={total > 99 ? "99+" : String(total)} variant="warning" size="xs" />
      {scriptsNeedAttention ? (
        <View style={styles.attentionDot} testID="workspace-header-menu-attention" />
      ) : null}
    </View>
  );
}

const ATTENTION_DOT_SIZE = 6;

const styles = StyleSheet.create((theme) => ({
  directionText: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  headerMenuProfileIconWrapper: {
    width: 16,
    height: 16,
  },
  tabOptionRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: theme.spacing[1],
  },
  tabOptionMain: {
    flex: 1,
    minWidth: 0,
  },
  // Same red as the Scripts row's unhealthy ▶, so the dot and the row it leads to agree.
  attentionDot: {
    position: "absolute",
    top: -1,
    right: -2,
    width: ATTENTION_DOT_SIZE,
    height: ATTENTION_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.palette.red[500],
  },
}));

import type {
  ResolvedPluginButtonBehavior as PluginButtonBehavior,
  ResolvedPluginButtonMenuEntry as PluginButtonMenuEntry,
} from "./validation";
import type {
  PluginButtonIcon,
  PluginHostProps,
  PluginTimelineSelection,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { Pressable, Text, View, useWindowDimensions } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AlertCircle, ChevronDown, ChevronUp, MoreHorizontal } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import {
  MenuRoot,
  MenuTrigger,
  MenuItem,
  MenuSeparator,
  MenuSubTrigger,
  useMenuContext,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { HEADER_CONTROL_HEIGHT } from "@/components/ui/control-geometry";
import {
  iconButtonChromeStyle,
  type IconButtonChromeState,
} from "@/components/ui/icon-button-chrome";
import { composerPillStyles } from "@/composer/pill-styles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient, useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import { createPluginClientStateSource } from "../client-state/source";
import { pluginIconComponent } from "../icons";
import {
  PluginEnvironmentProvider,
  PluginPopoverContent,
  PluginPopoverSurface,
  type PluginEnvironment,
} from "../popover";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import {
  buttonMatches,
  selectionButtonMatches,
  type CanSubmitComposer,
  type RegisteredPluginButton,
} from "./model";
import { pluginButtonStore } from "./store";
import { resolvePluginPlatform } from "../platform";

interface ButtonView {
  entry: RegisteredPluginButton;
  props: PluginHostProps & RegisteredPluginButton["context"];
  environment: PluginEnvironment;
  toast: ReturnType<typeof useToast>;
  selectionAction?: SelectionAction;
  canSubmitComposer?: CanSubmitComposer;
  offlineMessage?: string;
}

interface SelectionAction {
  selection: PluginTimelineSelection;
  canSubmit?: CanSubmitComposer;
  onAction(run: () => void): void;
}

interface SelectionButtonControls {
  openKey: number | null;
  onOpenChange(key: number, open: boolean): void;
}

const ROOT_PATH: readonly string[] = [];

const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const errorIconMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const ThemedMoreIcon = withUnistyles(MoreHorizontal);
const ThemedErrorIcon = withUnistyles(AlertCircle);

function headerButtonStyle(compact: boolean, state: IconButtonChromeState, disabled = false) {
  if (compact) return iconButtonChromeStyle({ size: "large", state, disabled });
  return [
    styles.headerButton,
    styles.button,
    (state.hovered || state.pressed || state.open) && styles.active,
    disabled && styles.disabled,
  ];
}

function ButtonEnvironment({ view, children }: { view: ButtonView; children: ReactNode }) {
  return (
    <PluginEnvironmentProvider environment={view.environment}>{children}</PluginEnvironmentProvider>
  );
}

function ButtonIcon({ view, icon }: { view: ButtonView; icon: PluginButtonIcon }) {
  const color = view.props.theme.colors.foregroundMuted;
  const size = view.entry.placement === "composer" ? 14 : 16;
  const Icon = pluginIconComponent(icon);
  return (
    <View
      style={styles.icon}
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Icon {...view.props} size={size} color={color} />
    </View>
  );
}

function pressButton(view: ButtonView, path: readonly string[]) {
  const run = () => {
    void pluginButtonStore
      .run(
        view.entry.key,
        path,
        view.selectionAction?.selection,
        view.selectionAction?.canSubmit ?? view.canSubmitComposer,
      )
      .catch((error: unknown) => {
        view.toast.error(error instanceof Error ? error.message : String(error));
      });
  };
  if (view.selectionAction) view.selectionAction.onAction(run);
  else run();
}

function visibleMenuItems(
  items: readonly PluginButtonMenuEntry[],
): readonly PluginButtonMenuEntry[] {
  const visible: PluginButtonMenuEntry[] = [];
  for (const item of items) {
    if (item.kind === "item" && item.visible === false) continue;
    if (item.kind === "separator" && (visible.length === 0 || visible.at(-1)?.kind === "separator"))
      continue;
    visible.push(item);
  }
  if (visible.at(-1)?.kind === "separator") visible.pop();
  return visible;
}

function ButtonMenuItem({
  view,
  title,
  icon,
  behavior,
  disabled,
  path,
  pageId,
}: {
  view: ButtonView;
  title: string;
  icon?: PluginButtonIcon;
  behavior: PluginButtonBehavior;
  disabled: boolean;
  path: readonly string[];
  pageId: string;
}) {
  const select = useCallback(() => pressButton(view, path), [view, path]);
  const leading = useMemo(
    () => (icon ? <ButtonIcon view={view} icon={icon} /> : null),
    [icon, view],
  );
  if (behavior.kind !== "action") {
    return (
      <MenuSubTrigger id={pageId} leading={leading} disabled={disabled}>
        {title}
      </MenuSubTrigger>
    );
  }
  return (
    <MenuItem onSelect={select} leading={leading} disabled={disabled}>
      {title}
    </MenuItem>
  );
}

function ButtonBody({
  view,
  behavior,
  path,
}: {
  view: ButtonView;
  behavior: PluginButtonBehavior;
  path: readonly string[];
}) {
  const menu = useMenuContext("PluginButton");
  const close = useCallback(() => menu.setOpen(false), [menu]);
  if (behavior.kind === "popover") {
    if (behavior.withSelection) {
      const selection = view.selectionAction?.selection;
      if (!selection) return null;
      const Content = behavior.Content;
      return (
        <PluginPopoverContent>
          <Content {...view.props} selection={selection} close={close} />
        </PluginPopoverContent>
      );
    }
    const Content = behavior.Content;
    return (
      <PluginPopoverContent>
        <Content {...view.props} close={close} />
      </PluginPopoverContent>
    );
  }
  if (behavior.kind !== "menu") return null;
  return visibleMenuItems(behavior.items).map((item) => {
    if (item.kind === "separator") return <MenuSeparator key={item.id} />;
    const itemPath = [...path, item.id];
    return (
      <ButtonMenuItem
        key={item.id}
        view={view}
        title={item.title}
        icon={item.icon}
        behavior={item.behavior}
        disabled={view.entry.pending || view.entry.button.disabled || item.disabled === true}
        path={itemPath}
        pageId={buttonPageId(view.entry.key, itemPath)}
      />
    );
  });
}

function ButtonSurfaceBody({
  view,
  behavior,
  path,
}: {
  view: ButtonView;
  behavior: PluginButtonBehavior;
  path: readonly string[];
}) {
  return (
    <SurfaceErrorBoundary installation={view.entry.installation} Surface={behavior}>
      <ButtonEnvironment view={view}>
        <ButtonBody view={view} behavior={behavior} path={path} />
      </ButtonEnvironment>
    </SurfaceErrorBoundary>
  );
}

// Prefixed so plugin pages can share a surface with the host's own pages.
function buttonPageId(key: number, path: readonly string[]): string {
  return ["plugin-button", key, ...path].join("/");
}

type RenderButtonPage = (behavior: PluginButtonBehavior, path: readonly string[]) => ReactNode;

/** A page for every menu and popover item below `behavior`, depth first. */
function buttonPages(
  key: number,
  behavior: PluginButtonBehavior,
  path: readonly string[],
  render: RenderButtonPage,
): MenuPageDefinition[] {
  if (behavior.kind !== "menu") return [];
  return behavior.items.flatMap((item) => {
    if (item.kind === "separator" || item.visible === false || item.behavior.kind === "action")
      return [];
    const itemPath = [...path, item.id];
    return [
      {
        id: buttonPageId(key, itemPath),
        title: item.title,
        hoverIntent: item.behavior.kind === "menu",
        content: render(item.behavior, itemPath),
      },
      ...buttonPages(key, item.behavior, itemPath, render),
    ];
  });
}

function ButtonControl({
  view,
  selectionControls,
}: {
  view: ButtonView;
  selectionControls?: SelectionButtonControls;
}) {
  const { entry, props, offlineMessage } = view;
  const { button } = entry;
  const composer = entry.placement === "composer";
  const selection = entry.placement === "selection";
  const storedOpen = selectionControls ? selectionControls.openKey === entry.key : entry.open;
  const open = storedOpen && !offlineMessage;
  const disabled = button.disabled || entry.pending || Boolean(offlineMessage);
  const unavailableMessage = getScopedPillUnavailableMessage(view);
  const expanded = button.behavior.kind !== "action";
  const press = useCallback(() => pressButton(view, []), [view]);
  const setOpen = useCallback(
    (next: boolean) => {
      if (next && !canOpenComposerPill(view)) return;
      if (selectionControls) selectionControls.onOpenChange(entry.key, next);
      else pluginButtonStore.setOpen(entry.key, next);
    },
    [entry.key, selectionControls, view],
  );
  useEffect(() => {
    if (offlineMessage && storedOpen) setOpen(false);
  }, [offlineMessage, setOpen, storedOpen]);
  const buttonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => {
      if (composer || selection) {
        return [
          composer ? composerPillStyles.body : styles.selectionButton,
          styles.button,
          (hovered || pressed || open) && styles.active,
          disabled && styles.disabled,
        ];
      }
      return headerButtonStyle(props.layout.compact, { hovered, pressed, open }, disabled);
    },
    [composer, disabled, open, props.layout.compact, selection],
  );
  const contents = <ButtonControlContents view={view} expanded={expanded} />;
  const accessibilityState = useMemo(
    () => ({ busy: entry.pending, disabled }),
    [entry.pending, disabled],
  );
  const trigger = expanded ? (
    <MenuTrigger
      accessibilityRole="button"
      accessibilityLabel={button.title}
      accessibilityHint={offlineMessage}
      accessibilityState={accessibilityState}
      disabled={disabled}
      style={buttonStyle}
    >
      {contents}
    </MenuTrigger>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={button.title}
      accessibilityHint={offlineMessage}
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={press}
      style={buttonStyle}
    >
      {contents}
    </Pressable>
  );
  const pages = useMemo(
    () =>
      buttonPages(entry.key, button.behavior, ROOT_PATH, (behavior, path) => (
        <ButtonSurfaceBody view={view} behavior={behavior} path={path} />
      )),
    [view, entry.key, button.behavior],
  );
  return (
    <MenuRoot compactMode={selection ? "popover" : "sheet"} open={open} onOpenChange={setOpen}>
      <ButtonTooltip title={button.title} unavailableMessage={unavailableMessage}>
        {trigger}
      </ButtonTooltip>
      {expanded ? (
        <PluginPopoverSurface
          sheetTitle={button.title}
          side={composer ? "top" : "bottom"}
          align={composer ? "start" : "end"}
          offset={composer ? 12 : 4}
          pages={pages}
        >
          <ButtonSurfaceBody view={view} behavior={button.behavior} path={ROOT_PATH} />
        </PluginPopoverSurface>
      ) : null}
    </MenuRoot>
  );
}

function getScopedPillUnavailableMessage({
  entry,
  offlineMessage,
}: ButtonView): string | undefined {
  if (entry.composerPill?.scope !== "editable-main-control") return;
  return offlineMessage ?? (entry.button.disabled ? entry.button.title : undefined);
}

function ButtonTooltip({
  title,
  unavailableMessage,
  children,
}: {
  title: string;
  unavailableMessage?: string;
  children: ReactElement;
}) {
  return (
    <Tooltip enabledOnMobile={Boolean(unavailableMessage)}>
      <TooltipTrigger asChild>
        {unavailableMessage ? (
          // Keep the inner action disabled. The surrounding hit area only opens the explanation.
          <Pressable accessible={false} focusable={false} style={styles.button}>
            {children}
          </Pressable>
        ) : (
          children
        )}
      </TooltipTrigger>
      <TooltipContent>
        <Text style={styles.tooltipLabel}>{unavailableMessage ?? title}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function canOpenComposerPill(view: ButtonView): boolean {
  const scope = view.entry.composerPill?.scope;
  if (scope !== "editable-main-control") return true;
  const { context } = view.entry;
  return (
    context.context === "agent" &&
    view.canSubmitComposer?.(context.agentId, context.workspaceId, scope) === true
  );
}

function ButtonControlContents({ view, expanded }: { view: ButtonView; expanded: boolean }) {
  const { entry, props } = view;
  const { button } = entry;
  const composer = entry.placement === "composer";
  const selection = entry.placement === "selection";
  // Compact headers drop the label and chevron. Composer menus open above their trigger.
  const chevron = expanded && (composer || selection || !props.layout.compact);
  const Chevron = composer ? ChevronUp : ChevronDown;
  let label = button.label;
  if (composer || selection) label = button.label ?? button.title;
  else if (props.layout.compact) label = undefined;
  return (
    <>
      {entry.pending ? (
        <View style={styles.icon}>
          <LoadingSpinner size={14} color={props.theme.colors.foregroundMuted} />
        </View>
      ) : (
        <ButtonIcon view={view} icon={button.icon} />
      )}
      {label ? (
        <Text numberOfLines={1} style={composer ? styles.composerLabel : styles.label}>
          {label}
        </Text>
      ) : null}
      {chevron ? (
        <View testID="plugin-button-chevron">
          <Chevron size={12} color={props.theme.colors.foregroundMuted} />
        </View>
      ) : null}
    </>
  );
}

function BrokenButton({
  title,
  error,
  compact,
}: {
  title: string;
  error: string;
  compact: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        accessibilityRole="button"
        accessibilityLabel={title}
        disabled
        style={headerButtonStyle(compact, {}, true)}
      >
        <ThemedErrorIcon size={16} uniProps={errorIconMapping} />
      </TooltipTrigger>
      <TooltipContent>
        <Text style={styles.tooltipLabel}>{error}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function createButtonView({
  entry,
  client,
  toast,
  compact,
  hostLabel,
  theme,
  selectionAction,
  canSubmitComposer,
  offlineMessage,
}: {
  entry: RegisteredPluginButton;
  client: ReturnType<typeof useHostRuntimeClient>;
  toast: ReturnType<typeof useToast>;
  compact: boolean;
  hostLabel: string;
  theme: PluginTheme;
  selectionAction?: SelectionAction;
  canSubmitComposer?: CanSubmitComposer;
  offlineMessage?: string;
}): ButtonView | null {
  if (!client && !offlineMessage) return null;
  return {
    entry,
    toast,
    selectionAction,
    canSubmitComposer,
    offlineMessage,
    environment: {
      installation: entry.installation,
      toast,
      state: createPluginClientStateSource(entry.installation.serverId),
    },
    props: {
      ...(selectionAction
        ? {
            context: "agent",
            workspaceId: selectionAction.selection.workspaceId,
            agentId: selectionAction.selection.agentId,
          }
        : entry.context),
      theme,
      host: { id: entry.installation.serverId, label: hostLabel },
      layout: { compact, platform: resolvePluginPlatform() },
    },
  };
}

function PluginButtonHost({
  entry,
  compact,
  hostLabel,
  theme,
  selectionAction,
  selectionControls,
  canSubmitComposer,
  offlineMessage,
}: {
  entry: RegisteredPluginButton;
  compact: boolean;
  hostLabel: string;
  theme: PluginTheme;
  selectionAction?: SelectionAction;
  selectionControls?: SelectionButtonControls;
  canSubmitComposer?: CanSubmitComposer;
  offlineMessage?: string;
}) {
  const client = useHostRuntimeClient(entry.installation.serverId);
  const toast = useToast();
  const view = useMemo(
    () =>
      createButtonView({
        entry,
        client,
        toast,
        compact,
        hostLabel,
        theme,
        selectionAction,
        canSubmitComposer,
        offlineMessage,
      }),
    [
      entry,
      client,
      toast,
      compact,
      hostLabel,
      theme,
      selectionAction,
      canSubmitComposer,
      offlineMessage,
    ],
  );
  const renderError = useCallback(
    (error: string) => <BrokenButton title={entry.button.title} error={error} compact={compact} />,
    [entry.button.title, compact],
  );
  if (!view) return null;
  return (
    <SurfaceErrorBoundary
      installation={entry.installation}
      Surface={entry.button.icon}
      renderError={renderError}
    >
      <ButtonEnvironment view={view}>
        <ButtonControl view={view} selectionControls={selectionControls} />
      </ButtonEnvironment>
    </SurfaceErrorBoundary>
  );
}

const ThemedPluginButton = withUnistyles(PluginButtonHost);

/**
 * Each row and page of a shared menu resolves its own installation's runtime: one menu can hold
 * buttons from several plugins, and none of them may run through another's host client.
 */
function useMenuButtonView(
  entry: RegisteredPluginButton,
  theme: PluginTheme,
  selectionAction?: SelectionAction,
): ButtonView | null {
  const client = useHostRuntimeClient(entry.installation.serverId);
  const toast = useToast();
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const serverId = entry.installation.serverId;
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  return useMemo(
    () => createButtonView({ entry, client, toast, compact, hostLabel, theme, selectionAction }),
    [entry, client, toast, compact, hostLabel, theme, selectionAction],
  );
}

function MenuButtonRow({
  entry,
  theme,
  selectionAction,
}: {
  entry: RegisteredPluginButton;
  theme: PluginTheme;
  selectionAction?: SelectionAction;
}) {
  const view = useMenuButtonView(entry, theme, selectionAction);
  if (!view) return null;
  const { button } = entry;
  return (
    <SurfaceErrorBoundary installation={entry.installation} Surface={button.icon}>
      <ButtonEnvironment view={view}>
        <ButtonMenuItem
          view={view}
          title={button.title}
          icon={button.icon}
          behavior={button.behavior}
          disabled={button.disabled || entry.pending}
          path={ROOT_PATH}
          pageId={buttonPageId(entry.key, ROOT_PATH)}
        />
      </ButtonEnvironment>
    </SurfaceErrorBoundary>
  );
}

function MenuButtonPage({
  entry,
  behavior,
  path,
  theme,
  selectionAction,
}: {
  entry: RegisteredPluginButton;
  behavior: PluginButtonBehavior;
  path: readonly string[];
  theme: PluginTheme;
  selectionAction?: SelectionAction;
}) {
  const view = useMenuButtonView(entry, theme, selectionAction);
  if (!view) return null;
  return <ButtonSurfaceBody view={view} behavior={behavior} path={path} />;
}

const ThemedMenuButtonRow = withUnistyles(MenuButtonRow);
const ThemedMenuButtonPage = withUnistyles(MenuButtonPage);

export interface PluginButtonsMenu {
  /** One row per button, in registration order. Render them on the menu's root page. */
  rows: ReactElement[];
  /** The pages those rows lead to. Pass them to the menu's surface. */
  pages: MenuPageDefinition[];
}

function buttonsMenu(
  entries: readonly RegisteredPluginButton[],
  selectionAction?: SelectionAction,
): PluginButtonsMenu {
  const rows = entries.map((entry) => (
    <ThemedMenuButtonRow
      key={entry.key}
      entry={entry}
      selectionAction={selectionAction}
      uniProps={pluginThemeMapping}
    />
  ));
  const pages = entries.flatMap((entry): MenuPageDefinition[] => {
    const { behavior } = entry.button;
    if (behavior.kind === "action") return [];
    const render: RenderButtonPage = (pageBehavior, path) => (
      <ThemedMenuButtonPage
        entry={entry}
        behavior={pageBehavior}
        path={path}
        selectionAction={selectionAction}
        uniProps={pluginThemeMapping}
      />
    );
    return [
      {
        id: buttonPageId(entry.key, ROOT_PATH),
        title: entry.button.title,
        hoverIntent: selectionAction ? behavior.kind === "menu" : false,
        content: render(behavior, ROOT_PATH),
      },
      ...buttonPages(entry.key, behavior, ROOT_PATH, render),
    ];
  });
  return { rows, pages };
}

function OverflowSurface({ entries }: { entries: readonly RegisteredPluginButton[] }) {
  const { t } = useTranslation();
  const menu = useMemo(() => buttonsMenu(entries), [entries]);
  return (
    <PluginPopoverSurface
      sheetTitle={t("workspace.git.actions.moreActions")}
      align="end"
      pages={menu.pages}
    >
      {menu.rows}
    </PluginPopoverSurface>
  );
}

function useRegisteredButtons() {
  return useSyncExternalStore(
    pluginButtonStore.subscribe,
    pluginButtonStore.getSnapshot,
    pluginButtonStore.getSnapshot,
  );
}

function useButtons(serverId: string, workspaceId: string) {
  const entries = useRegisteredButtons();
  return useMemo(
    () => entries.filter((entry) => buttonMatches(entry, serverId, workspaceId, null)),
    [entries, serverId, workspaceId],
  );
}

export function usePluginSelectionButtons(
  serverId?: string,
  workspaceId?: string,
  agentId?: string,
  canSubmit = false,
): readonly RegisteredPluginButton[] {
  const entries = useRegisteredButtons();
  return useMemo(
    () =>
      serverId && workspaceId && agentId
        ? entries.filter((entry) =>
            selectionButtonMatches(entry, serverId, workspaceId, agentId, canSubmit),
          )
        : [],
    [entries, serverId, workspaceId, agentId, canSubmit],
  );
}

export function usePluginSelectionMenu(
  entries: readonly RegisteredPluginButton[],
  selection: PluginTimelineSelection | null,
  onAction: SelectionAction["onAction"],
  canSubmit?: (agentId: string, workspaceId: string) => boolean,
): PluginButtonsMenu {
  return useMemo(
    () =>
      buttonsMenu(
        selection ? entries : [],
        selection ? { selection, onAction, canSubmit } : undefined,
      ),
    [entries, selection, onAction, canSubmit],
  );
}

export function PluginSelectionButtons({
  entries,
  selection,
  openKey,
  onOpenChange,
  onAction,
  canSubmit,
}: {
  entries: readonly RegisteredPluginButton[];
  selection: PluginTimelineSelection;
  openKey: number | null;
  onOpenChange(key: number, open: boolean): void;
  onAction: SelectionAction["onAction"];
  canSubmit?: (agentId: string, workspaceId: string) => boolean;
}) {
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const selectionAction = useMemo(
    () => ({ selection, onAction, canSubmit }),
    [selection, onAction, canSubmit],
  );
  const selectionControls = useMemo(() => ({ openKey, onOpenChange }), [openKey, onOpenChange]);
  return entries.map((entry) => (
    <ThemedPluginButton
      key={entry.key}
      entry={entry}
      compact={compact}
      hostLabel={
        hosts.find((host) => host.serverId === entry.installation.serverId)?.label ??
        entry.installation.serverId
      }
      selectionAction={selectionAction}
      selectionControls={selectionControls}
      uniProps={pluginThemeMapping}
    />
  ));
}

export function PluginComposerPills({
  serverId,
  workspaceId,
  agentId,
  compact,
  position,
  editableMainControl,
  hasAgentComposer,
  canSubmitComposer,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  compact: boolean;
  position: "before-diff" | "after-diff";
  editableMainControl: boolean;
  hasAgentComposer: boolean;
  canSubmitComposer: CanSubmitComposer;
}) {
  const registered = useRegisteredButtons();
  const entries = useMemo(
    () =>
      registered.filter((entry) =>
        buttonMatches(entry, serverId, workspaceId, agentId, {
          position,
          editableMainControl,
          hasAgentComposer,
        }),
      ),
    [registered, serverId, workspaceId, agentId, position, editableMainControl, hasAgentComposer],
  );
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { t } = useTranslation();
  const offlineMessage = isConnected ? undefined : t("workspace.terminal.hostDisconnected");
  return entries.map((entry) => (
    <ThemedPluginButton
      key={entry.key}
      entry={entry}
      compact={compact}
      hostLabel={hostLabel}
      canSubmitComposer={canSubmitComposer}
      offlineMessage={
        entry.composerPill?.scope === "editable-main-control" ? offlineMessage : undefined
      }
      uniProps={pluginThemeMapping}
    />
  ));
}

/**
 * A workspace's header buttons as rows and pages of a host menu. Compact headers have no room for
 * the buttons themselves, so the workspace menu carries them instead.
 */
export function usePluginWorkspaceMenu(serverId: string, workspaceId: string): PluginButtonsMenu {
  const entries = useButtons(serverId, workspaceId);
  return useMemo(() => buttonsMenu(entries), [entries]);
}

export function PluginHeaderButtons({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const entries = useButtons(serverId, workspaceId);
  const compact = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  const hosts = useHosts();
  const { t } = useTranslation();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const limit = compact || width < 1100 ? 1 : 3;
  const visible = entries.slice(0, limit);
  const overflow = entries.slice(limit);
  const overflowStyle = useCallback(
    (state: IconButtonChromeState) => headerButtonStyle(compact, state),
    [compact],
  );
  if (entries.length === 0) return null;
  return (
    <View
      accessibilityRole="toolbar"
      accessibilityLabel={t("workspace.header.actions.workspaceActions")}
      style={styles.headerButtons}
    >
      {visible.map((entry) => (
        <ThemedPluginButton
          key={entry.key}
          entry={entry}
          compact={compact}
          hostLabel={hostLabel}
          uniProps={pluginThemeMapping}
        />
      ))}
      {overflow.length > 0 ? (
        <MenuRoot compactMode="sheet">
          <MenuTrigger
            accessibilityRole="button"
            accessibilityLabel={t("workspace.git.actions.moreActions")}
            style={overflowStyle}
          >
            <ThemedMoreIcon size={16} uniProps={mutedIconMapping} />
          </MenuTrigger>
          <OverflowSurface entries={overflow} />
        </MenuRoot>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  headerButtons: {
    flexDirection: "row",
    alignItems: "center",
    gap: { xs: theme.spacing[1], md: theme.spacing[2] },
  },
  headerButton: {
    height: HEADER_CONTROL_HEIGHT,
    minWidth: HEADER_CONTROL_HEIGHT,
    paddingHorizontal: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
  },
  selectionButton: {
    height: 28,
    paddingHorizontal: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  button: { flexShrink: 1, minWidth: 0, maxWidth: 160 },
  active: { backgroundColor: theme.colors.surface2 },
  disabled: { opacity: theme.opacity[50] },
  tooltipLabel: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  composerLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  label: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted, flexShrink: 1 },
  icon: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
  },
}));

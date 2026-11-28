import { Fragment, useCallback, useMemo, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { usePanelStore } from "@/stores/panel-store";
import { CompactHeader } from "@/components/headers/compact-header";
import { ScreenTitle } from "@/components/headers/screen-title";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { HEADER_TOP_PADDING_MOBILE } from "@/constants/layout";
import { WorkspaceHeaderProjectRow } from "@/screens/workspace/workspace-header-project-row";
import {
  useWindowLayout,
  useTopBand,
  resolveWorkspaceActionPlacement,
  resolveWorkspaceBarActions,
  WindowLayoutActions,
} from "@/window-layout";
import { IconButtonChromeProvider } from "@/components/ui/icon-button-chrome";

export { MobileWorkspaceTabSwitcher } from "./tab-switcher";

interface CompactWorkspaceHeaderProps {
  serverId: string;
  isLoading: boolean;
  title: string;
  subtitle: string;
  isSubtitleDistinct: boolean;
  explorerAction: ReactNode;
  tabSwitcher: ReactNode;
  inDesktopTitlebar: boolean;
  /** Workspace overflow menu. */
  children: ReactNode;
  headerVariant: "compact" | "full";
  isRouteFocused: boolean;
  isCompact: boolean;
  compactConflictAction?: ReactNode;
  modeControl?: ReactNode;
  workspaceStatus?: ReactNode;
  renderTitleSwitcher?: (titleContent: ReactNode) => ReactNode;
}

/** The compact header with the workspace's project row and controls. */
export function CompactWorkspaceHeader({
  isLoading,
  title,
  subtitle,
  isSubtitleDistinct,
  explorerAction,
  children,
  tabSwitcher,
  inDesktopTitlebar,
  serverId,
  headerVariant,
  isRouteFocused,
  isCompact,
  compactConflictAction,
  modeControl,
  workspaceStatus,
  renderTitleSwitcher,
}: CompactWorkspaceHeaderProps) {
  const actionsInBar = resolveWorkspaceActionPlacement(useWindowLayout()) === "vertical-bar";
  const projectRow = useMemo(
    () => (
      <WorkspaceHeaderProjectRow
        subtitle={subtitle}
        isSubtitleDistinct={isSubtitleDistinct}
        serverId={serverId}
      />
    ),
    [subtitle, isSubtitleDistinct, serverId],
  );
  const symbols = {
    "tab-count": tabSwitcher,
    overflow: children,
    explorer: explorerAction,
  };
  const actions = (
    <>
      {isCompact ? compactConflictAction : null}
      {resolveWorkspaceBarActions(headerVariant).map((symbol) => (
        <Fragment key={symbol}>{symbols[symbol]}</Fragment>
      ))}
    </>
  );

  if (isCompact && headerVariant === "compact") {
    const titleContent = (
      <>
        {isLoading ? (
          <View style={styles.skeleton} />
        ) : (
          <ScreenTitle testID="workspace-header-title">{title}</ScreenTitle>
        )}
        {!isLoading ? projectRow : null}
      </>
    );
    return (
      <IconButtonChromeProvider value="header-island">
        <MeasuredCompactHeader
          inDesktopTitlebar={inDesktopTitlebar}
          title={renderTitleSwitcher?.(titleContent) ?? titleContent}
          titleLabel={isLoading ? "" : title}
          hasTitleSwitcher={Boolean(renderTitleSwitcher)}
          actions={
            actionsInBar ? null : (
              <>
                {!renderTitleSwitcher ? tabSwitcher : null}
                {children}
                {explorerAction}
              </>
            )
          }
          modeControl={modeControl}
          workspaceStatus={workspaceStatus}
          conflictAction={compactConflictAction}
        />
        {actionsInBar ? (
          <WorkspaceWindowActions isRouteFocused={isRouteFocused} isCompact>
            {children}
            {explorerAction}
          </WorkspaceWindowActions>
        ) : null}
      </IconButtonChromeProvider>
    );
  }

  return (
    <IconButtonChromeProvider value="header-island">
      {headerVariant === "compact" ? (
        <CompactHeader
          navigation="menu"
          inDesktopTitlebar={inDesktopTitlebar}
          title={title}
          titleTestID="workspace-header-title"
          subtitle={projectRow}
          loading={isLoading}
          actions={actionsInBar ? undefined : actions}
        />
      ) : null}
      <WorkspaceWindowActions isRouteFocused={isRouteFocused} isCompact={isCompact}>
        {actions}
      </WorkspaceWindowActions>
    </IconButtonChromeProvider>
  );
}

const COMPACT_TOUCH_SIZE = 44;
// Leave room for a short, useful title and the switcher's chevron when showing inline controls.
const MAX_INLINE_TITLE_RESERVATION = COMPACT_TOUCH_SIZE * 2;

function MeasuredCompactHeader({
  inDesktopTitlebar,
  title,
  titleLabel,
  hasTitleSwitcher,
  actions,
  modeControl,
  workspaceStatus,
  conflictAction,
}: {
  inDesktopTitlebar: boolean;
  title: ReactNode;
  titleLabel: string;
  hasTitleSwitcher: boolean;
  actions: ReactNode;
  modeControl: ReactNode;
  workspaceStatus: ReactNode;
  conflictAction: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const inTopBand = useTopBand() !== null;
  const [rowWidth, setRowWidth] = useState(0);
  const [navWidth, setNavWidth] = useState(0);
  const [actionsWidth, setActionsWidth] = useState(0);
  const [controlsWidth, setControlsWidth] = useState(0);
  const [titleWidth, setTitleWidth] = useState(0);
  const measureRow = useCallback((event: LayoutChangeEvent) => {
    setRowWidth(Math.floor(event.nativeEvent.layout.width));
  }, []);
  const measureNav = useCallback((event: LayoutChangeEvent) => {
    setNavWidth(Math.ceil(event.nativeEvent.layout.width));
  }, []);
  const measureActions = useCallback((event: LayoutChangeEvent) => {
    setActionsWidth(Math.ceil(event.nativeEvent.layout.width));
  }, []);
  const measureControls = useCallback((event: LayoutChangeEvent) => {
    setControlsWidth(Math.ceil(event.nativeEvent.layout.width));
  }, []);
  const measureTitle = useCallback((event: LayoutChangeEvent) => {
    setTitleWidth(Math.ceil(event.nativeEvent.layout.width));
  }, []);
  const titleReservation = Math.max(
    COMPACT_TOUCH_SIZE,
    Math.min(MAX_INLINE_TITLE_RESERVATION, titleWidth + (hasTitleSwitcher ? 18 : 0)),
  );
  const secondRow =
    rowWidth > 0 &&
    controlsWidth > 0 &&
    controlsWidth + titleReservation > rowWidth - navWidth - actionsWidth;
  const top = insets.top + (inTopBand || inDesktopTitlebar ? 0 : HEADER_TOP_PADDING_MOBILE);

  return (
    <View
      testID="compact-workspace-header"
      style={[
        styles.root,
        {
          paddingTop: top,
          marginLeft: insets.left,
          marginRight: insets.right,
        },
      ]}
    >
      <View style={styles.row} onLayout={measureRow} pointerEvents="box-none">
        <View style={styles.fixed} onLayout={measureNav}>
          <SidebarMenuToggle />
        </View>
        <View style={styles.title}>
          {title}
          <View
            style={styles.measurement}
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onLayout={measureTitle}
          >
            <ScreenTitle>{titleLabel}</ScreenTitle>
          </View>
        </View>
        <View
          testID={secondRow ? "workspace-header-second-row" : undefined}
          style={[styles.controlsRow, secondRow && styles.controlsBelow]}
          pointerEvents="box-none"
        >
          <View
            style={[styles.controls, secondRow && styles.controlsConstrained]}
            onLayout={measureControls}
          >
            {modeControl}
            <View style={styles.statusSlot}>{workspaceStatus}</View>
            {conflictAction}
          </View>
        </View>
        <View style={styles.fixed} onLayout={measureActions}>
          {actions}
        </View>
      </View>
      {secondRow ? <View style={styles.rowSpace} pointerEvents="none" /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { paddingHorizontal: theme.spacing[3], position: "relative" },
  row: { height: COMPACT_TOUCH_SIZE, flexDirection: "row", alignItems: "center" },
  fixed: { flexDirection: "row", flexShrink: 0, alignItems: "center" },
  title: { flex: 1, minWidth: 0, height: COMPACT_TOUCH_SIZE, justifyContent: "center" },
  rowSpace: { height: COMPACT_TOUCH_SIZE },
  controlsRow: {
    height: COMPACT_TOUCH_SIZE,
    alignItems: "flex-start",
    justifyContent: "center",
    flexShrink: 0,
  },
  controlsBelow: { position: "absolute", top: COMPACT_TOUCH_SIZE, left: 0, right: 0 },
  controls: { flexDirection: "row", alignItems: "center", flexShrink: 0, minWidth: 0 },
  controlsConstrained: { maxWidth: "100%" },
  statusSlot: { flexShrink: 1, minWidth: 0 },
  measurement: { position: "absolute", opacity: 0, maxWidth: MAX_INLINE_TITLE_RESERVATION },
  skeleton: {
    width: 100,
    maxWidth: "100%",
    height: 16,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface3,
  },
}));

// Panel changes only affect the portaled controls. Keep their subscription below the
// workspace and header so opening a sidebar does not render the chat or rebuild its actions.
function WorkspaceWindowActions({
  isRouteFocused,
  isCompact,
  children,
}: {
  isRouteFocused: boolean;
  isCompact: boolean;
  children: ReactNode;
}) {
  const active = usePanelStore(
    (state) => isRouteFocused && (!isCompact || state.mobilePanel.target === "agent"),
  );
  return <WindowLayoutActions active={active}>{children}</WindowLayoutActions>;
}

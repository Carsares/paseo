import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Platform,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CircleAlert, X } from "lucide-react-native";
import { SheetHeaderIconButton } from "@/components/adaptive-modal-sheet";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  useDropdownMenuClose,
} from "@/components/ui/dropdown-menu";
import { useMenuContext } from "@/components/ui/menu";
import { IOS_TEARDOWN_GRACE_MS } from "@/components/ui/menu/menu-context";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { getRootWorkspaceNavigationOwner } from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import type { Theme } from "@/styles/theme";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_ALERT_SIZE } from "@/utils/status-indicator-geometry";
import { WorkspaceBlockerDisposition, useBlockerActionOrigin } from "./disposition";
import type { WorkspaceBlocker } from "./model";
import { openWorkspaceBlocker } from "./navigation";
import { formatWorkspaceBlockerTime, workspaceBlockerKind } from "./preview";
import { captureWorkspaceBlockerCheck, selectWorkspaceBlocker } from "./selection";

interface WorkspaceBlockerControlProps {
  serverId: string;
  workspaceId: string;
  blockers: readonly WorkspaceBlocker[];
  variant: "sidebar" | "header";
  children?: ReactNode;
  onOpenChange?: (open: boolean) => void;
  active?: boolean;
}

type WorkspaceBlockerMenuItemsProps = Pick<
  WorkspaceBlockerControlProps,
  "serverId" | "workspaceId" | "blockers" | "variant"
>;

const AlertIcon = withUnistyles(CircleAlert);
const OpenIcon = withUnistyles(ArrowUpRight);
const alertColors = (theme: Theme) => ({
  color: theme.colors.surface0,
  fill: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
});
const openColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const alertIcon = <AlertIcon size={STATUS_INDICATOR_ALERT_SIZE} uniProps={alertColors} />;
const openIcon = <OpenIcon size={14} uniProps={openColor} />;

function stopRowEvent(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

function navigateToBlocker(
  destination: Parameters<typeof openWorkspaceBlocker>[0],
  variant: WorkspaceBlockerControlProps["variant"],
  isCurrent: () => boolean,
) {
  if (openWorkspaceBlocker(destination, isCurrent) && variant === "sidebar") {
    usePanelStore.getState().showMobileAgent();
  }
}

export function WorkspaceBlockerControl({
  serverId,
  workspaceId,
  blockers,
  variant,
  children,
  onOpenChange,
  active = true,
}: WorkspaceBlockerControlProps) {
  const panelActive = useRetainedPanelActive();
  const cache = useQueryClient();
  const isCompact = useIsCompactFormFactor();
  const { t } = useTranslation();
  const [requestedOpen, setRequestedOpen] = useState(false);
  const total = blockers.length;
  const enabled = active && panelActive && total > 0;
  const open = enabled && requestedOpen;
  const title = t("workspaceBlockers.title", { total });
  const closeLabel = t("common.actions.close");
  const directBlocker = variant === "sidebar" && total === 1 ? blockers[0] : undefined;

  const changeOpen = useCallback(
    (next: boolean) => {
      setRequestedOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const closeList = useCallback(() => changeOpen(false), [changeOpen]);
  const sheetClose = useMemo(
    () => <SheetHeaderIconButton icon={X} label={closeLabel} onPress={closeList} />,
    [closeLabel, closeList],
  );

  useEffect(() => {
    if (!enabled && requestedOpen) closeList();
  }, [enabled, requestedOpen, closeList]);

  const openOriginal = useCallback(
    (blocker: WorkspaceBlocker) => {
      const destination = { serverId, workspaceId, blocker };
      const isCurrent = captureWorkspaceBlockerCheck(cache, destination, blocker);
      selectWorkspaceBlocker({
        owner: getRootWorkspaceNavigationOwner(),
        isCurrent,
        select: () => navigateToBlocker(destination, variant, isCurrent),
      });
    },
    [cache, serverId, workspaceId, variant],
  );

  if (total === 0) return null;

  const badge =
    variant === "sidebar" ? (
      (children ?? alertIcon)
    ) : (
      <StatusBadge
        leading={alertIcon}
        label={t("workspaceBlockers.count", { total })}
        variant="warning"
        size="xs"
      />
    );

  return (
    <DropdownMenu open={open} onOpenChange={changeOpen} compactMode="sheet">
      <WorkspaceBlockerTrigger
        variant={variant}
        title={title}
        disabled={!enabled}
        directBlocker={directBlocker}
        openOriginal={openOriginal}
      >
        {badge}
      </WorkspaceBlockerTrigger>
      {open ? (
        <DropdownMenuContent
          side={variant === "sidebar" ? "right" : "bottom"}
          align={variant === "sidebar" ? "start" : "end"}
          width={320}
          scrollable
          sheetTitle={title}
          sheetTrailing={sheetClose}
          testID="workspace-blocker-list"
        >
          {isCompact ? null : <DropdownMenuLabel>{title}</DropdownMenuLabel>}
          <WorkspaceBlockerMenuItems
            serverId={serverId}
            workspaceId={workspaceId}
            blockers={blockers}
            variant={variant}
          />
        </DropdownMenuContent>
      ) : null}
    </DropdownMenu>
  );
}

export function WorkspaceBlockerMenuItems({
  serverId,
  workspaceId,
  blockers,
  variant,
}: WorkspaceBlockerMenuItemsProps) {
  const close = useDropdownMenuClose();
  const cache = useQueryClient();
  const actionOrigin = useBlockerActionOrigin(serverId);
  const openOriginal = useCallback(
    (blocker: WorkspaceBlocker) => {
      const destination = { serverId, workspaceId, blocker };
      const isCurrent = captureWorkspaceBlockerCheck(cache, destination, blocker);
      selectWorkspaceBlocker({
        owner: getRootWorkspaceNavigationOwner(),
        close,
        isCurrent,
        select: () => navigateToBlocker(destination, variant, isCurrent),
        delayMs: Platform.OS === "ios" ? IOS_TEARDOWN_GRACE_MS : undefined,
      });
    },
    [cache, close, serverId, workspaceId, variant],
  );

  return blockers.map((blocker) => (
    <WorkspaceBlockerMenuItem
      key={blocker.id}
      serverId={serverId}
      workspaceId={workspaceId}
      blocker={blocker}
      openOriginal={openOriginal}
      actionOrigin={actionOrigin}
    />
  ));
}

function WorkspaceBlockerMenuItem({
  blocker,
  openOriginal,
  serverId,
  workspaceId,
  actionOrigin,
}: {
  blocker: WorkspaceBlocker;
  openOriginal: (blocker: WorkspaceBlocker) => void;
  serverId: string;
  workspaceId: string;
  actionOrigin: ReturnType<typeof useBlockerActionOrigin>;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => openOriginal(blocker), [blocker, openOriginal]);
  const kind = t(`workspaceBlockers.kind.${workspaceBlockerKind(blocker)}`);
  const time = formatWorkspaceBlockerTime(blocker.timestamp) ?? t("workspaceBlockers.timeUnknown");
  return (
    <>
      <DropdownMenuItem
        onSelect={select}
        closeOnSelect={false}
        description={`${kind} · ${blocker.source} · ${time}`}
        trailing={openIcon}
        tooltip={t("workspaceBlockers.openOriginal")}
        testID={`workspace-blocker-item-${blocker.id}`}
      >
        {blocker.title}
      </DropdownMenuItem>
      <WorkspaceBlockerDisposition
        serverId={serverId}
        workspaceId={workspaceId}
        blocker={blocker}
        presentation="menu"
        origin={actionOrigin}
      />
    </>
  );
}

function WorkspaceBlockerTrigger({
  variant,
  title,
  disabled,
  directBlocker,
  openOriginal,
  children,
}: {
  variant: WorkspaceBlockerControlProps["variant"];
  title: string;
  disabled: boolean;
  directBlocker: WorkspaceBlocker | undefined;
  openOriginal: (blocker: WorkspaceBlocker) => void;
  children: ReactNode;
}) {
  const { open, setOpen, triggerRef } = useMenuContext("WorkspaceBlockerTrigger");
  const sidebar = variant === "sidebar";

  const press = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      if (open) setOpen(false);
      else if (directBlocker) openOriginal(directBlocker);
      else setOpen(true);
    },
    [open, setOpen, directBlocker, openOriginal],
  );

  const webDragEvents = sidebar && isWeb ? { onMouseDown: stopRowEvent } : null;
  const expanded = directBlocker && !open ? undefined : open;
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <PressHighlight
      {...webDragEvents}
      ref={triggerRef}
      collapsable={false}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={accessibilityState}
      aria-expanded={expanded}
      onPress={press}
      onTouchStart={sidebar && isWeb ? stopRowEvent : undefined}
      highlightStyle={styles.highlight}
      style={sidebar ? sidebarTriggerStyle : headerTriggerStyle}
      testID={`workspace-blocker-trigger-${variant}`}
    >
      {children}
    </PressHighlight>
  );
}

type TriggerState = PressableStateCallbackType & { hovered?: boolean };
function sidebarTriggerStyle({ hovered }: TriggerState) {
  return [styles.sidebarTrigger, hovered && styles.highlight];
}
function headerTriggerStyle({ hovered }: TriggerState) {
  return [styles.headerTrigger(), hovered && styles.highlight];
}

const headerMinimumSize = bySizing({ touch: TOUCH_TARGET, pointer: 0 });

const styles = StyleSheet.create((theme) => ({
  sidebarTrigger: {
    // Keep the configured hit region square. The leading visual paints its own round badge.
    flex: 1,
    alignSelf: "stretch",
    alignItems: "center",
    justifyContent: "center",
  },
  headerTrigger: () => ({
    alignSelf: "center",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
    minWidth: headerMinimumSize,
    minHeight: headerMinimumSize,
  }),
  highlight: { backgroundColor: theme.colors.interactionHighlight },
}));

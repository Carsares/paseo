import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Platform,
  Text,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CircleAlert, ListChecks, X } from "lucide-react-native";
import { SheetHeaderIconButton } from "@/components/adaptive-modal-sheet";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Alert, type AlertVariant } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  useDropdownMenuClose,
} from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { menuRowContentInset, useMenuContext } from "@/components/ui/menu";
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
import {
  WorkspaceBlockerDisposition,
  useBlockerActionOrigin,
  useBulkBlockerDismiss,
  type BulkDismissItemOutcome,
  type BulkDismissPreparedBatch,
  type BulkDismissProgress,
  type BulkDismissRunResult,
  type BulkDismissStopReason,
} from "./disposition";
import {
  isBulkDismissEligibleBlocker,
  workspaceBlockerScopeKey,
  type WorkspaceBlocker,
} from "./model";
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
const BulkIcon = withUnistyles(ListChecks);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const alertColors = (theme: Theme) => ({
  color: theme.colors.surface0,
  fill: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
});
const openColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const alertIcon = <AlertIcon size={STATUS_INDICATOR_ALERT_SIZE} uniProps={alertColors} />;
const openIcon = <OpenIcon size={14} uniProps={openColor} />;
const bulkIcon = <BulkIcon size={16} uniProps={openColor} />;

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
            key={workspaceBlockerScopeKey({ serverId, workspaceId })}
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

type BulkViewState =
  | { phase: "browse" }
  | { phase: "select"; selectedIds: ReadonlySet<string> }
  | { phase: "preview"; batch: BulkDismissPreparedBatch; selectedIds: ReadonlySet<string> }
  | { phase: "running"; batch: BulkDismissPreparedBatch; progress: BulkDismissProgress }
  | { phase: "result"; result: BulkDismissRunResult };

export function WorkspaceBlockerMenuItems({
  serverId,
  workspaceId,
  blockers,
  variant,
}: WorkspaceBlockerMenuItemsProps) {
  const close = useDropdownMenuClose();
  const cache = useQueryClient();
  const { t } = useTranslation();
  const actionOrigin = useBlockerActionOrigin(serverId);
  const bulk = useBulkBlockerDismiss({ serverId, workspaceId, origin: actionOrigin });
  const [view, setView] = useState<BulkViewState>({ phase: "browse" });
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const scope = useMemo(() => ({ serverId, workspaceId }), [serverId, workspaceId]);
  const eligibleBlockers = useMemo(
    () => blockers.filter((blocker) => isBulkDismissEligibleBlocker(blocker, scope)),
    [blockers, scope],
  );
  const ineligibleBlockers = useMemo(
    () => blockers.filter((blocker) => !isBulkDismissEligibleBlocker(blocker, scope)),
    [blockers, scope],
  );
  const bulkReady = Boolean(
    actionOrigin.observation?.subscribed &&
    actionOrigin.observation.durableReady &&
    !actionOrigin.departed,
  );
  const showBulkEntry = Boolean(
    actionOrigin.observation?.subscribed && eligibleBlockers.length > 0,
  );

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

  const enterSelect = useCallback(() => {
    setView({ phase: "select", selectedIds: new Set() });
  }, []);

  const exitBulk = useCallback(() => {
    setView({ phase: "browse" });
  }, []);

  const toggleSelection = useCallback((blockerId: string) => {
    setView((current) => {
      if (current.phase !== "select") return current;
      const next = new Set(current.selectedIds);
      if (next.has(blockerId)) next.delete(blockerId);
      else next.add(blockerId);
      return { phase: "select", selectedIds: next };
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setView((current) => {
      if (current.phase !== "select") return current;
      const eligibleIds = eligibleBlockers.map((blocker) => blocker.id);
      const allSelected =
        eligibleIds.length > 0 && eligibleIds.every((id) => current.selectedIds.has(id));
      return {
        phase: "select",
        selectedIds: allSelected ? new Set() : new Set(eligibleIds),
      };
    });
  }, [eligibleBlockers]);

  const openPreview = useCallback(() => {
    if (view.phase !== "select") return;
    const batch = bulk.prepareBatch(blockers, view.selectedIds);
    if (!batch) return;
    setView({ phase: "preview", batch, selectedIds: view.selectedIds });
  }, [blockers, bulk, view]);

  const backToSelect = useCallback(() => {
    setView((current) =>
      current.phase === "preview"
        ? { phase: "select", selectedIds: current.selectedIds }
        : { phase: "browse" },
    );
  }, []);

  const confirmBulk = useCallback(() => {
    if (view.phase !== "preview") return;
    if (!bulk.isBatchSourceCurrent(view.batch)) return;
    const { batch } = view;
    const initialProgress: BulkDismissProgress = {
      completed: 0,
      total: batch.snapshot.items.length,
      currentTitle: batch.snapshot.items[0]?.title ?? null,
    };
    setView({ phase: "running", batch, progress: initialProgress });
    void (async () => {
      const result = await bulk.runBatch(batch, {
        onProgress(progress) {
          if (!mounted.current) return;
          setView((current) => (current.phase === "running" ? { ...current, progress } : current));
        },
      });
      if (!mounted.current) return;
      if (result) setView({ phase: "result", result });
      else setView({ phase: "browse" });
    })();
  }, [bulk, view]);

  if (view.phase === "select") {
    return (
      <BulkSelectionView
        eligibleBlockers={eligibleBlockers}
        ineligibleBlockers={ineligibleBlockers}
        selectedIds={view.selectedIds}
        bulkReady={bulkReady}
        onToggle={toggleSelection}
        onToggleAll={toggleSelectAll}
        onPreview={openPreview}
        onCancel={exitBulk}
      />
    );
  }

  if (view.phase === "preview") {
    const previewValid =
      Boolean(actionOrigin.observation?.subscribed && actionOrigin.observation.durableReady) &&
      !actionOrigin.departed &&
      bulk.isBatchSourceCurrent(view.batch);
    return (
      <BulkPreviewView
        batch={view.batch}
        previewValid={previewValid}
        onConfirm={confirmBulk}
        onBack={backToSelect}
      />
    );
  }

  if (view.phase === "running") {
    return <BulkRunningView progress={view.progress} />;
  }

  if (view.phase === "result") {
    return <BulkResultView result={view.result} onDone={exitBulk} />;
  }

  return (
    <>
      {showBulkEntry ? (
        <>
          <DropdownMenuItem
            onSelect={enterSelect}
            closeOnSelect={false}
            disabled={!bulkReady}
            leading={bulkIcon}
            description={t("workspaceBlockers.bulk.eligibleCount", {
              count: eligibleBlockers.length,
              defaultValue: "{{count}} eligible pending decisions",
            })}
            testID="workspace-blocker-bulk-enter"
          >
            {t("workspaceBlockers.bulk.enter", { defaultValue: "Bulk mark obsolete" })}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      {blockers.map((blocker) => (
        <WorkspaceBlockerMenuItem
          key={blocker.id}
          serverId={serverId}
          workspaceId={workspaceId}
          blocker={blocker}
          openOriginal={openOriginal}
          actionOrigin={actionOrigin}
        />
      ))}
    </>
  );
}

function BulkSelectionView({
  eligibleBlockers,
  ineligibleBlockers,
  selectedIds,
  bulkReady,
  onToggle,
  onToggleAll,
  onPreview,
  onCancel,
}: {
  eligibleBlockers: readonly WorkspaceBlocker[];
  ineligibleBlockers: readonly WorkspaceBlocker[];
  selectedIds: ReadonlySet<string>;
  bulkReady: boolean;
  onToggle: (blockerId: string) => void;
  onToggleAll: () => void;
  onPreview: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const eligibleIdSet = useMemo(
    () => new Set(eligibleBlockers.map((blocker) => blocker.id)),
    [eligibleBlockers],
  );
  const selectedCount = useMemo(() => {
    let count = 0;
    for (const id of selectedIds) {
      if (eligibleIdSet.has(id)) count += 1;
    }
    return count;
  }, [eligibleIdSet, selectedIds]);
  const allSelected = eligibleBlockers.length > 0 && selectedCount === eligibleBlockers.length;

  return (
    <View testID="workspace-blocker-bulk-select">
      <View style={styles.bulkHeader}>
        <Text style={styles.bulkItemMeta}>
          {t("workspaceBlockers.bulk.selectedCount", {
            selected: selectedCount,
            eligible: eligibleBlockers.length,
            defaultValue: "{{selected}} of {{eligible}} eligible selected",
          })}
        </Text>
        <View style={styles.bulkHeaderActions}>
          {eligibleBlockers.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              onPress={onToggleAll}
              testID="workspace-blocker-bulk-select-all"
            >
              {allSelected
                ? t("workspaceBlockers.bulk.clearSelection", { defaultValue: "Clear" })
                : t("workspaceBlockers.bulk.selectAll", { defaultValue: "Select all" })}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onPress={onCancel}
            testID="workspace-blocker-bulk-cancel"
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
        </View>
      </View>
      <DropdownMenuSeparator />
      {eligibleBlockers.length === 0 ? (
        <View style={styles.bulkPanel}>
          <Text style={styles.bulkHint}>
            {t("workspaceBlockers.bulk.noneEligible", {
              defaultValue: "No eligible pending decisions remain",
            })}
          </Text>
        </View>
      ) : (
        eligibleBlockers.map((blocker) => (
          <BulkEligibleOption
            key={blocker.id}
            blocker={blocker}
            checked={selectedIds.has(blocker.id)}
            onToggle={onToggle}
          />
        ))
      )}
      {ineligibleBlockers.length > 0 ? (
        <>
          <DropdownMenuSeparator />
          <View style={styles.bulkPanel} testID="workspace-blocker-bulk-ineligible">
            <Text style={styles.bulkSectionLabel}>
              {t("workspaceBlockers.bulk.ineligibleLabel", {
                count: ineligibleBlockers.length,
                defaultValue: "Not eligible for bulk action ({{count}})",
              })}
            </Text>
            {ineligibleBlockers.map((blocker) => {
              const kind = t(`workspaceBlockers.kind.${workspaceBlockerKind(blocker)}`);
              return (
                <Text key={blocker.id} numberOfLines={1} style={styles.bulkItemMeta}>
                  {`${blocker.title} · ${kind}`}
                </Text>
              );
            })}
          </View>
        </>
      ) : null}
      <DropdownMenuSeparator />
      <View style={styles.bulkFooter}>
        <Button
          variant="default"
          size="sm"
          disabled={selectedCount === 0 || !bulkReady}
          onPress={onPreview}
          testID="workspace-blocker-bulk-preview"
        >
          {t("workspaceBlockers.bulk.review", {
            count: selectedCount,
            defaultValue: "Review ({{count}})",
          })}
        </Button>
      </View>
    </View>
  );
}

function BulkEligibleOption({
  blocker,
  checked,
  onToggle,
}: {
  blocker: WorkspaceBlocker;
  checked: boolean;
  onToggle: (blockerId: string) => void;
}) {
  const { t } = useTranslation();
  const toggle = useCallback(() => onToggle(blocker.id), [blocker.id, onToggle]);
  const kind = t(`workspaceBlockers.kind.${workspaceBlockerKind(blocker)}`);
  const time = formatWorkspaceBlockerTime(blocker.timestamp) ?? t("workspaceBlockers.timeUnknown");
  return (
    <DropdownMenuCheckboxItem
      checked={checked}
      onToggle={toggle}
      closeOnSelect={false}
      showSelectedCheck
      description={`${kind} · ${blocker.source} · ${time}`}
      testID={`workspace-blocker-bulk-option-${blocker.id}`}
    >
      {blocker.title}
    </DropdownMenuCheckboxItem>
  );
}

function BulkPreviewView({
  batch,
  previewValid,
  onConfirm,
  onBack,
}: {
  batch: BulkDismissPreparedBatch;
  previewValid: boolean;
  onConfirm: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const { items } = batch.snapshot;

  return (
    <View style={styles.bulkPanel} testID="workspace-blocker-bulk-preview-panel">
      <Text style={styles.bulkTitle}>
        {t("workspaceBlockers.bulk.confirmTitle", {
          count: items.length,
          defaultValue: "Mark {{count}} pending decisions obsolete?",
        })}
      </Text>
      <Text style={styles.bulkHint}>
        {t("workspaceBlockers.bulk.confirmHint", {
          defaultValue:
            "Items are dismissed one by one using their captured revision. Changed items are skipped.",
        })}
      </Text>
      {!previewValid ? (
        <Alert
          variant="warning"
          size="sm"
          testID="workspace-blocker-bulk-preview-stale"
          title={t("workspaceBlockers.bulk.previewStaleTitle", {
            defaultValue: "Connection or workspace changed",
          })}
          description={t("workspaceBlockers.bulk.previewStaleDescription", {
            defaultValue: "Go back and review the refreshed list before confirming.",
          })}
        />
      ) : null}
      <View style={styles.bulkList}>
        {items.map((entry) => (
          <View
            key={entry.blockerId}
            style={styles.bulkRow}
            testID={`workspace-blocker-bulk-preview-item-${entry.blockerId}`}
          >
            <Text numberOfLines={1} style={styles.bulkItemTitle}>
              {entry.title}
            </Text>
            <Text numberOfLines={1} style={styles.bulkItemMeta}>
              {`${entry.source} · r${entry.expectedRevision}`}
            </Text>
          </View>
        ))}
      </View>
      <View style={styles.bulkActions}>
        <Button
          variant="destructive"
          size="sm"
          disabled={!previewValid}
          onPress={onConfirm}
          testID="workspace-blocker-bulk-confirm"
        >
          {t("workspaceBlockers.bulk.confirmAction", {
            count: items.length,
            defaultValue: "Mark obsolete ({{count}})",
          })}
        </Button>
        <Button variant="outline" size="sm" onPress={onBack} testID="workspace-blocker-bulk-back">
          {t("workspaceBlockers.bulk.back", { defaultValue: "Back" })}
        </Button>
      </View>
    </View>
  );
}

function BulkRunningView({ progress }: { progress: BulkDismissProgress }) {
  const { t } = useTranslation();
  return (
    <View style={styles.bulkPanel} testID="workspace-blocker-bulk-running">
      <View style={styles.bulkRunningRow}>
        <ThemedLoadingSpinner size={14} uniProps={openColor} />
        <Text style={styles.bulkTitle}>
          {t("workspaceBlockers.bulk.running", {
            completed: progress.completed,
            total: progress.total,
            defaultValue: "Marking obsolete ({{completed}}/{{total}})...",
          })}
        </Text>
      </View>
      {progress.currentTitle ? (
        <Text numberOfLines={1} style={styles.bulkItemMeta}>
          {progress.currentTitle}
        </Text>
      ) : null}
    </View>
  );
}

function formatStopReason(
  stopReason: BulkDismissStopReason | null,
  t: ReturnType<typeof useTranslation>["t"],
): string | undefined {
  switch (stopReason) {
    case "disconnected":
      return t("workspaceBlockers.bulk.stopDisconnected", {
        defaultValue:
          "Stopped because the connection changed or dropped. Reconnecting will not resume automatically.",
      });
    case "route_changed":
      return t("workspaceBlockers.bulk.stopRouteChanged", {
        defaultValue: "Stopped because the active workspace changed.",
      });
    case "denied":
      return t("workspaceBlockers.bulk.stopDenied", {
        defaultValue: "Stopped because permission was denied.",
      });
    case "unmounted":
      return t("workspaceBlockers.bulk.stopUnmounted", {
        defaultValue: "Stopped before remaining items were sent.",
      });
    default:
      return undefined;
  }
}

function formatItemOutcome(
  outcome: BulkDismissItemOutcome,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (outcome) {
    case "dismissed":
      return t("workspaceBlockers.bulk.outcomeDismissed", { defaultValue: "Marked obsolete" });
    case "skipped":
      return t("workspaceBlockers.bulk.outcomeSkipped", { defaultValue: "Skipped (changed)" });
    case "denied":
      return t("workspaceBlockers.bulk.outcomeDenied", { defaultValue: "Permission denied" });
    case "failed":
      return t("workspaceBlockers.bulk.outcomeFailed", { defaultValue: "Failed" });
    case "not_attempted":
      return t("workspaceBlockers.bulk.outcomeNotAttempted", { defaultValue: "Not attempted" });
  }
}

function BulkResultView({ result, onDone }: { result: BulkDismissRunResult; onDone: () => void }) {
  const { t } = useTranslation();
  const parts: string[] = [];
  if (result.dismissedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryDismissed", {
        count: result.dismissedCount,
        defaultValue: "{{count}} marked obsolete",
      }),
    );
  }
  if (result.skippedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summarySkipped", {
        count: result.skippedCount,
        defaultValue: "{{count}} skipped",
      }),
    );
  }
  if (result.deniedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryDenied", {
        count: result.deniedCount,
        defaultValue: "{{count}} denied",
      }),
    );
  }
  if (result.failedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryFailed", {
        count: result.failedCount,
        defaultValue: "{{count}} failed",
      }),
    );
  }
  if (result.notAttemptedCount > 0) {
    parts.push(
      t("workspaceBlockers.bulk.summaryNotAttempted", {
        count: result.notAttemptedCount,
        defaultValue: "{{count}} not attempted",
      }),
    );
  }

  const summaryTitle =
    parts.length > 0
      ? parts.join(" · ")
      : t("workspaceBlockers.bulk.summaryNone", { defaultValue: "No items updated" });
  const stopDescription = formatStopReason(result.stopReason, t);

  let alertVariant: AlertVariant = "success";
  if (result.dismissedCount === 0 && (result.deniedCount > 0 || result.failedCount > 0)) {
    alertVariant = "error";
  } else if (
    result.stopReason !== null ||
    result.skippedCount > 0 ||
    result.deniedCount > 0 ||
    result.failedCount > 0 ||
    result.notAttemptedCount > 0
  ) {
    alertVariant = "warning";
  }

  return (
    <View style={styles.bulkPanel} testID="workspace-blocker-bulk-result">
      <Alert
        variant={alertVariant}
        size="sm"
        title={summaryTitle}
        description={stopDescription}
        testID="workspace-blocker-bulk-result-alert"
      />
      <View style={styles.bulkList}>
        {result.items.map((item) => (
          <View
            key={item.entry.blockerId}
            style={styles.bulkRow}
            testID={`workspace-blocker-bulk-result-item-${item.entry.blockerId}`}
          >
            <Text numberOfLines={1} style={styles.bulkItemTitle}>
              {item.entry.title}
            </Text>
            <Text numberOfLines={1} style={styles.bulkItemMeta}>
              {formatItemOutcome(item.outcome, t)}
            </Text>
          </View>
        ))}
      </View>
      <View style={styles.bulkActions}>
        <Button variant="outline" size="sm" onPress={onDone} testID="workspace-blocker-bulk-done">
          {t("common.actions.done", { defaultValue: "Done" })}
        </Button>
      </View>
    </View>
  );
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

const styles = StyleSheet.create((theme) => {
  const inset = menuRowContentInset(theme);
  return {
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
    bulkHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: theme.spacing[2],
      paddingHorizontal: inset,
      paddingVertical: theme.spacing[1],
    },
    bulkHeaderActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[1],
    },
    bulkPanel: {
      paddingHorizontal: inset,
      paddingVertical: theme.spacing[2],
      gap: theme.spacing[2],
    },
    bulkFooter: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: theme.spacing[2],
      paddingHorizontal: inset,
      paddingVertical: theme.spacing[1],
    },
    bulkActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
    bulkTitle: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    bulkSectionLabel: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    bulkHint: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
    },
    bulkList: {
      gap: theme.spacing[1],
    },
    bulkRow: {
      gap: theme.spacing[0.5],
    },
    bulkItemTitle: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
    },
    bulkItemMeta: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
    },
    bulkRunningRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
  };
});

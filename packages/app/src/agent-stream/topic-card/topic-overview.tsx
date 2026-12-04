import { ChevronRight } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { overviewStatus, type TopicOverviewItem } from "./topic-overview-model";

const Chevron = withUnistyles(ChevronRight, mutedIconColorMapping);
const lastScrollByPane = new Map<string, number>();
const MAX_OVERVIEW_SCROLL_POSITIONS = 200;
export const TOPIC_NAVIGATION_HEIGHT = 44;

interface TopicOverviewProps {
  items: readonly TopicOverviewItem[];
  topicAliases: ReadonlyMap<string, string>;
  archivedOnly: boolean;
  paneKey: string;
  active: boolean;
  hidden: boolean;
  bottomClearance: number;
  contentGutters?: { paddingLeft: number; paddingRight: number };
  historyComplete: boolean;
  onArchivedOnlyChange: () => void;
  onOpen: (item: TopicOverviewItem) => void;
  notice: ReactNode;
  footer: ReactNode;
  empty: ReactNode;
}

function activitySignature(item: TopicOverviewItem) {
  return JSON.stringify([item.timestamp, item.completed, item.summary, overviewStatus(item)]);
}

function captureOverviewOrder(items: readonly TopicOverviewItem[], hasNewItems = false) {
  return items.map((item) => ({
    topicKey: item.topic.topicKey,
    completed: item.completed,
    signature: hasNewItems ? "" : activitySignature(item),
  }));
}

function useOverviewOrder(
  items: readonly TopicOverviewItem[],
  topicAliases: ReadonlyMap<string, string>,
) {
  const normalItems = useMemo(() => items.filter((item) => !item.urgent), [items]);
  const [order, setOrder] = useState<ReturnType<typeof captureOverviewOrder>>([]);
  const savedOrder = useMemo(() => {
    if (!topicAliases.size || !order.length) return order;
    const exactKeys = new Set(order.map(({ topicKey }) => topicKey));
    const promotedKeys = new Map<string, string>();
    for (const [taskKey, rootKey] of topicAliases) {
      if (exactKeys.has(rootKey) && !exactKeys.has(taskKey)) promotedKeys.set(rootKey, taskKey);
    }
    if (!promotedKeys.size) return order;
    // Update existing slots even while a topic is in Needs You or hidden by a filter.
    return order.map((saved) => {
      const topicKey = promotedKeys.get(saved.topicKey);
      return topicKey ? { ...saved, topicKey } : saved;
    });
  }, [order, topicAliases]);
  const current = useMemo(
    () => new Map(normalItems.map((item) => [item.topic.topicKey, item])),
    [normalItems],
  );
  const previous = useMemo(() => new Set(savedOrder.map(({ topicKey }) => topicKey)), [savedOrder]);
  const added = useMemo(
    () => normalItems.filter((item) => !previous.has(item.topic.topicKey)),
    [normalItems, previous],
  );
  useEffect(() => {
    if (!added.length && savedOrder === order) return;
    setOrder((currentOrder) =>
      currentOrder === order
        ? [...savedOrder, ...captureOverviewOrder(added, order.length > 0)]
        : currentOrder,
    );
  }, [added, order, savedOrder]);
  const stable = savedOrder.flatMap((saved) => {
    const latest = current.get(saved.topicKey);
    return latest ? [{ item: latest, completed: saved.completed }] : [];
  });
  const hasChanges =
    order.length > 0 &&
    (added.length > 0 ||
      savedOrder.some((item) => {
        const latest = current.get(item.topicKey);
        return latest && item.signature !== activitySignature(latest);
      }));
  const refreshOrder = useCallback(
    () => setOrder(captureOverviewOrder(normalItems)),
    [normalItems],
  );
  return {
    needsYou: items.filter((item) => item.urgent),
    normal: [...stable, ...added.map((item) => ({ item, completed: item.completed }))],
    hasChanges,
    refreshOrder,
  };
}

function overviewStatusLabel(status: ReturnType<typeof overviewStatus>) {
  if (status === "permission") return "topicWorkbench.directory.permissionTag";
  if (!status) return "topicWorkbench.topicStream.overview.active";
  return `topicWorkbench.topicStream.status.${status}` as const;
}

function rememberScroll(paneKey: string, offset: number) {
  lastScrollByPane.delete(paneKey);
  lastScrollByPane.set(paneKey, offset);
  if (lastScrollByPane.size > MAX_OVERVIEW_SCROLL_POSITIONS) {
    const oldest = lastScrollByPane.keys().next();
    if (!oldest.done) lastScrollByPane.delete(oldest.value);
  }
}

function useOverviewScroll(paneKey: string, active: boolean, historyComplete: boolean) {
  const scrollRef = useRef<ScrollView>(null);
  const pendingOffset = useRef(lastScrollByPane.get(paneKey));
  const contentHeight = useRef<number | undefined>(undefined);
  const viewportHeight = useRef(0);
  const currentOffset = useRef(0);
  const restoreScroll = useCallback(
    (allowClamp = false) => {
      const offset = pendingOffset.current;
      const scroll = scrollRef.current;
      if (
        !active ||
        !scroll ||
        viewportHeight.current <= 0 ||
        contentHeight.current === undefined ||
        offset === undefined
      )
        return;
      const maxOffset = Math.max(0, contentHeight.current - viewportHeight.current);
      if (!allowClamp && maxOffset + 0.5 < offset) return;
      const restored = Math.min(offset, maxOffset);
      pendingOffset.current = undefined;
      currentOffset.current = restored;
      rememberScroll(paneKey, restored);
      scroll.scrollTo({ y: restored, animated: false });
    },
    [active, paneKey],
  );
  useEffect(() => {
    restoreScroll();
    if (!historyComplete || pendingOffset.current === undefined) return;
    // Give the final batch's content-size change time to reach the view before clamping.
    let finalFrame: number | undefined;
    const frame = requestAnimationFrame(() => {
      finalFrame = requestAnimationFrame(() => restoreScroll(true));
    });
    return () => {
      cancelAnimationFrame(frame);
      if (finalFrame !== undefined) cancelAnimationFrame(finalFrame);
    };
  }, [historyComplete, restoreScroll]);

  const handleLayout = useCallback(
    ({ nativeEvent }: LayoutChangeEvent) => {
      if (nativeEvent.layout.height > 0) viewportHeight.current = nativeEvent.layout.height;
      restoreScroll();
    },
    [restoreScroll],
  );
  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeight.current = height;
      restoreScroll();
    },
    [restoreScroll],
  );
  const handleUserScroll = useCallback(() => {
    if (!active || pendingOffset.current === undefined) return;
    pendingOffset.current = undefined;
    rememberScroll(paneKey, currentOffset.current);
  }, [active, paneKey]);
  useEffect(() => {
    if (!isWeb || !active) return;
    const node = scrollRef.current?.getScrollableNode() as HTMLElement | undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
        handleUserScroll();
      }
    };
    node?.addEventListener("wheel", handleUserScroll, { passive: true });
    node?.addEventListener("touchmove", handleUserScroll, { passive: true });
    node?.addEventListener("keydown", onKeyDown);
    return () => {
      node?.removeEventListener("wheel", handleUserScroll);
      node?.removeEventListener("touchmove", handleUserScroll);
      node?.removeEventListener("keydown", onKeyDown);
    };
  }, [active, handleUserScroll]);
  const handleScroll = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!active || nativeEvent.layoutMeasurement.height <= 0) return;
      const nextOffset = Math.max(0, nativeEvent.contentOffset.y);
      if (pendingOffset.current !== undefined && nextOffset === currentOffset.current) return;
      currentOffset.current = nextOffset;
      handleUserScroll();
      rememberScroll(paneKey, nextOffset);
    },
    [active, handleUserScroll, paneKey],
  );
  return { scrollRef, handleLayout, handleContentSizeChange, handleScroll, handleUserScroll };
}

export function TopicOverview({
  items,
  topicAliases,
  archivedOnly,
  paneKey,
  active,
  hidden,
  bottomClearance,
  contentGutters,
  historyComplete,
  onArchivedOnlyChange,
  onOpen,
  notice,
  footer,
  empty,
}: TopicOverviewProps) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { needsYou, normal, hasChanges, refreshOrder } = useOverviewOrder(items, topicAliases);
  const { scrollRef, handleLayout, handleContentSizeChange, handleScroll, handleUserScroll } =
    useOverviewScroll(paneKey, active && !hidden, historyComplete);
  const refresh = useCallback(() => {
    handleUserScroll();
    refreshOrder();
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [handleUserScroll, refreshOrder, scrollRef]);

  const timeFormat = useMemo(
    () => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }),
    [],
  );
  const activeItems = normal.filter(({ completed }) => !completed).map(({ item }) => item);
  const completedItems = normal.filter(({ completed }) => completed).map(({ item }) => item);
  const sections = archivedOnly
    ? [
        {
          key: "needs-you",
          title: t("topicWorkbench.topicStream.overview.needsYou"),
          items: needsYou,
        },
        {
          key: "archived",
          title: t("topicWorkbench.topicStream.overview.archived"),
          items: normal.map(({ item }) => item),
        },
      ]
    : [
        {
          key: "needs-you",
          title: t("topicWorkbench.topicStream.overview.needsYou"),
          items: needsYou,
        },
        {
          key: "active",
          title: t("topicWorkbench.topicStream.overview.active"),
          items: activeItems,
        },
        {
          key: "completed",
          title: t("topicWorkbench.topicStream.status.completed"),
          items: completedItems,
        },
      ];
  const gutterStyle = contentGutters ? inlineUnistylesStyle(contentGutters) : undefined;
  return (
    <View style={hidden ? styles.hidden : styles.scroll}>
      <View style={[styles.headerBoundary, gutterStyle]}>
        <View style={[styles.rail, styles.header]} testID="topic-overview-header">
          <Text accessibilityRole="header" style={styles.title}>
            {t("topicWorkbench.topicStream.modeTopics")}
          </Text>
          <Button
            variant="secondary"
            size="sm"
            style={compact && styles.compactButton}
            onPress={onArchivedOnlyChange}
            testID="topic-overview-archived-filter"
          >
            {t(
              archivedOnly
                ? "topicWorkbench.topicStream.showAllTopics"
                : "topicWorkbench.topicStream.overview.archived",
            )}
          </Button>
          {hasChanges ? (
            <Button
              variant="secondary"
              size="sm"
              style={compact && styles.compactButton}
              onPress={refresh}
              testID="topic-overview-new-changes"
            >
              {t("topicWorkbench.topicStream.overview.newChanges")}
            </Button>
          ) : null}
        </View>
      </View>
      <ScrollView
        ref={scrollRef}
        testID="topic-overview"
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          gutterStyle,
          bottomClearance > 0 && inlineUnistylesStyle({ paddingBottom: bottomClearance + 24 }),
        ]}
        onLayout={handleLayout}
        onContentSizeChange={handleContentSizeChange}
        onScroll={handleScroll}
        onScrollBeginDrag={handleUserScroll}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.rail}>
          {notice}
          {items.length === 0 ? empty : null}
          {sections.map((section) =>
            section.items.length ? (
              <View key={section.key} testID={`topic-overview-section-${section.key}`}>
                <View style={styles.sectionHeader}>
                  <Text accessibilityRole="header" style={styles.sectionTitle}>
                    {section.title} {section.items.length}
                  </Text>
                  <View style={styles.sectionRule} />
                </View>
                <View style={styles.rows}>
                  {section.items.map((item, index) => (
                    <TopicOverviewRow
                      key={item.topic.topicKey}
                      item={item}
                      first={index === 0}
                      timeFormat={timeFormat}
                      compact={compact}
                      onOpen={onOpen}
                    />
                  ))}
                </View>
              </View>
            ) : null,
          )}
          {footer}
        </View>
      </ScrollView>
    </View>
  );
}

function TopicOverviewRow({
  item,
  first,
  timeFormat,
  compact,
  onOpen,
}: {
  item: TopicOverviewItem;
  first: boolean;
  timeFormat: Intl.DateTimeFormat;
  compact: boolean;
  onOpen: TopicOverviewProps["onOpen"];
}) {
  const { t } = useTranslation();
  const status = overviewStatus(item);
  const statusLabel = t(overviewStatusLabel(status));
  let variant: "error" | "warning" | "muted" = "muted";
  if (status === "error") variant = "error";
  else if (item.urgent) variant = "warning";
  const open = useCallback(() => onOpen(item), [item, onOpen]);
  const actionLabel = t(
    item.attention
      ? "topicWorkbench.topicStream.overview.reviewRequest"
      : "topicWorkbench.topicStream.overview.enter",
  );
  const time = item.timestamp > 0 ? timeFormat.format(item.timestamp) : "";
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={`${item.title} · ${statusLabel} · ${actionLabel}`}
      onPress={open}
      style={[
        styles.row,
        compact && styles.compactRow,
        !first && styles.rowBorder,
        status === "error" ? styles.errorRow : item.urgent && styles.warningRow,
      ]}
      highlightStyle={styles.pressed}
      testID={`topic-overview-row-${item.topic.topicKey}`}
    >
      <View style={styles.rowBody}>
        <View style={styles.line}>
          <Text numberOfLines={1} style={styles.rowTitle}>
            {item.title}
          </Text>
          <StatusBadge size="xs" variant={variant} label={statusLabel} />
          <Text numberOfLines={1} style={styles.time}>
            {time}
          </Text>
        </View>
        <View style={styles.line}>
          <Text numberOfLines={1} style={styles.summary}>
            {item.summary || statusLabel}
          </Text>
          {compact ? null : <Text style={styles.action}>{actionLabel}</Text>}
          <Chevron size={14} />
        </View>
      </View>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  hidden: { display: "none" },
  scroll: { flex: 1, minWidth: 0 },
  headerBoundary: {
    minWidth: 0,
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  content: {
    minWidth: 0,
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[3],
  },
  rail: {
    alignSelf: "center",
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    minWidth: 0,
    gap: theme.spacing[2],
  },
  header: {
    minHeight: TOPIC_NAVIGATION_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    flex: 1,
  },
  compactButton: { minHeight: TOPIC_NAVIGATION_HEIGHT },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[1],
  },
  sectionTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  sectionRule: { flex: 1, height: theme.borderWidth[1], backgroundColor: theme.colors.border },
  rows: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  row: {
    minHeight: 48,
    justifyContent: "center",
    backgroundColor: theme.colors.surface0,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
  },
  compactRow: { minHeight: 48 },
  rowBorder: { borderTopWidth: theme.borderWidth[1], borderTopColor: theme.colors.border },
  errorRow: { backgroundColor: theme.colors.statusDangerTint },
  warningRow: { backgroundColor: theme.colors.statusWarningTint },
  pressed: { backgroundColor: theme.colors.interactionHighlight },
  rowBody: { gap: theme.spacing[0.5] },
  line: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  rowTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
  },
  time: {
    marginLeft: "auto",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  summary: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  action: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));

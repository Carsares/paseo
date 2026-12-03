import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { PressHighlight } from "@/components/ui/press-highlight";
import { queryClient } from "@/data/query-client";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { usePublishSidebarUnreadWorkspaces } from "./sidebar-actionable-workspaces";
import {
  areSidebarAttentionItemsEqual,
  selectSidebarUnreadConclusions,
  sidebarAttentionKey,
  type SidebarAttentionItem,
  type SidebarUnreadConclusionsOptions,
} from "./sidebar-unread-conclusions";

export function useSidebarUnreadConclusions(
  options?: SidebarUnreadConclusionsOptions,
): SidebarAttentionItem[] {
  const storeShowBackground = useSidebarViewStore((state) => state.showBackground);
  const showBackground = options?.showBackground ?? storeShowBackground;
  const visibleWorkspaceKeys = options?.visibleWorkspaceKeys;
  const [revision, invalidate] = useReducer((value: number) => value + 1, 0);
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe(({ type, query }) => {
        if (
          (type === "updated" || type === "removed") &&
          (query.queryKey[0] === "workspace-topic-read" ||
            query.queryKey[0] === "workspace-topic-entries" ||
            query.queryKey[0] === "workspace-topic-anchors" ||
            query.queryKey[0] === "workspace-task-ledger")
        )
          invalidate();
      }),
    [],
  );
  const select = useMemo(() => {
    void revision;
    const selectOptions: SidebarUnreadConclusionsOptions = {
      showBackground,
      visibleWorkspaceKeys,
    };
    return (state: ReturnType<typeof useSessionStore.getState>) =>
      selectSidebarUnreadConclusions(state.sessions, selectOptions);
  }, [revision, showBackground, visibleWorkspaceKeys]);
  return useStoreWithEqualityFn(useSessionStore, select, areSidebarAttentionItemsEqual);
}

export function SidebarUnreadConclusionsSection({
  onWorkspacePress,
  visibleWorkspaceKeys,
}: {
  onWorkspacePress?: () => void;
  visibleWorkspaceKeys?: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const unread = useSidebarUnreadConclusions({ visibleWorkspaceKeys });
  usePublishSidebarUnreadWorkspaces(unread);
  const openedTargets = useRef(new Set<string>());
  const total = unread.length;
  const open = useCallback(() => {
    const targets = unread.map((item) => ({
      item,
      key: JSON.stringify([sidebarAttentionKey(item), item.topic?.itemId, item.timestampMs]),
    }));
    const unvisited = targets.filter(({ key }) => !openedTargets.current.has(key));
    const candidates = unvisited.length > 0 ? unvisited : targets;
    const next = candidates.find(({ item }) => !item.navigationOnly) ?? candidates[0];
    if (!next) return;

    // Opening a target only advances the next click. The unread projection owns the count.
    const visited =
      unvisited.length > 0 ? targets.filter(({ key }) => openedTargets.current.has(key)) : [];
    openedTargets.current = new Set([...visited.map(({ key }) => key), next.key]);

    const { serverId, workspaceId, agentId, topic, navigationOnly } = next.item;
    onWorkspacePress?.();
    if (topic || navigationOnly) {
      const store = useTopicStreamViewStore.getState();
      const agentKey = buildTopicAgentKey(serverId, agentId);
      // Topic mode prevents focusing a main-control tab from clearing its coarse attention flag.
      store.setViewMode(agentKey, "topics");
      if (topic) {
        store.requestScrollToTopic(agentKey, topic.topicKey, true, {
          workspaceId,
          taskId: topic.taskId,
          rootMessageId: topic.rootMessageId,
          attention: { kind: "reply", itemId: topic.itemId },
        });
      }
    }
    navigateToAgent({ serverId, workspaceId, agentId, asTab: true, subagentPreview: true });
  }, [unread, onWorkspacePress]);

  if (total === 0) return null;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={t("topicWorkbench.topicStream.overview.inboxCount", { total })}
      onPress={open}
      style={styles.row}
      highlightStyle={styles.pressed}
      testID="sidebar-unread-conclusions-section"
    >
      <Text style={styles.label} numberOfLines={1}>
        {t("sidebar.unreadConclusions.title")}
      </Text>
      <View style={styles.countBadge} accessible={false}>
        <Text style={styles.count}>{total}</Text>
      </View>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 36,
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    userSelect: "none",
  },
  pressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  countBadge: {
    minWidth: 20,
    alignItems: "center",
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
  },
  count: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  label: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));

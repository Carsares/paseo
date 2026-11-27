import { useCallback, useEffect, useMemo, useReducer } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { PressHighlight } from "@/components/ui/press-highlight";
import { queryClient } from "@/data/query-client";
import { useSessionStore } from "@/stores/session-store";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";
import {
  areSidebarAttentionItemsEqual,
  selectSidebarUnreadConclusions,
  type SidebarAttentionItem,
} from "./sidebar-unread-conclusions";

export function useSidebarUnreadConclusions(): SidebarAttentionItem[] {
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
    return (state: ReturnType<typeof useSessionStore.getState>) =>
      selectSidebarUnreadConclusions(state.sessions);
  }, [revision]);
  return useStoreWithEqualityFn(useSessionStore, select, areSidebarAttentionItemsEqual);
}

export function SidebarUnreadConclusionsSection({
  onWorkspacePress,
}: {
  onWorkspacePress?: () => void;
}) {
  const { t } = useTranslation();
  const [firstUnread] = useSidebarUnreadConclusions();
  const open = useCallback(() => {
    if (!firstUnread) return;
    const { serverId, workspaceId, agentId, topic } = firstUnread;
    onWorkspacePress?.();
    if (topic) {
      const store = useTopicStreamViewStore.getState();
      const agentKey = buildTopicAgentKey(serverId, agentId);
      store.setViewMode(agentKey, "topics");
      store.requestScrollToTopic(agentKey, topic.topicKey, true, {
        workspaceId,
        taskId: topic.taskId,
        rootMessageId: topic.rootMessageId,
        attention: { kind: "reply", itemId: topic.itemId },
      });
    }
    navigateToAgent({ serverId, workspaceId, agentId, asTab: true, subagentPreview: true });
  }, [firstUnread, onWorkspacePress]);

  if (!firstUnread) return null;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={t("sidebar.unreadConclusions.title")}
      onPress={open}
      style={styles.row}
      highlightStyle={styles.pressed}
      testID="sidebar-unread-conclusions-section"
    >
      <View style={styles.dot} />
      <Text style={styles.label} numberOfLines={1}>
        {t("sidebar.unreadConclusions.title")}
      </Text>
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
  dot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusDotDanger,
  },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));

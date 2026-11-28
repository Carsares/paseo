import { ChevronDown } from "lucide-react-native";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useAgentStreamTail } from "@/agent-stream/use-agent-stream-tail";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type TopicStreamViewMode,
} from "@/stores/topic-stream-view-store";
import type { StreamItem } from "@/types/stream";
import { useTopicStreamMarkAllRead } from "./topic-stream-list";

const EMPTY_STREAM_ITEMS: readonly StreamItem[] = [];
const ThemedChevron = withUnistyles(ChevronDown, mutedIconColorMapping);

export function useTopicStreamMode(
  serverId: string,
  agentId: string | undefined,
): TopicStreamViewMode {
  const agentKey = agentId ? buildTopicAgentKey(serverId, agentId) : null;
  return useTopicStreamViewStore((state) =>
    agentKey ? (state.viewModeByAgentKey[agentKey] ?? "timeline") : "timeline",
  );
}

interface ModeControlScope {
  serverId: string;
  workspaceId: string;
  agentId: string;
}

export function TopicStreamModeControl(
  props: ModeControlScope & { compact: boolean; narrow?: boolean },
) {
  const { serverId, workspaceId, agentId } = props;
  const active = useRetainedPanelActive();
  return active ? (
    <TopicStreamModeMenu key={JSON.stringify([serverId, workspaceId, agentId])} {...props} />
  ) : null;
}

function TopicStreamModeMenu({
  serverId,
  workspaceId,
  agentId,
  compact,
  narrow = false,
}: ModeControlScope & { compact: boolean; narrow?: boolean }) {
  const { t } = useTranslation();
  const agentKey = buildTopicAgentKey(serverId, agentId);
  const viewMode = useTopicStreamMode(serverId, agentId);
  const unreadOnly = useTopicStreamViewStore(
    (state) => state.unreadOnlyByAgentKey[agentKey] ?? false,
  );
  const setViewMode = useTopicStreamViewStore((state) => state.setViewMode);
  const toggleUnreadOnly = useTopicStreamViewStore((state) => state.toggleUnreadOnly);
  const streamItems = useAgentStreamTail(serverId, agentId);
  const streamHead = useSessionStore((state) =>
    state.sessions[serverId]?.agentStreamHead.get(agentId),
  );
  const { totalUnreadTopics, markAllRead } = useTopicStreamMarkAllRead({
    serverId,
    workspaceId,
    mainAgentId: agentId,
    streamItems: streamItems ?? EMPTY_STREAM_ITEMS,
    streamHead: streamHead ?? EMPTY_STREAM_ITEMS,
  });
  const isTopics = viewMode === "topics";
  const isFiltered = isTopics && unreadOnly;
  const topicsLabel = t("topicWorkbench.topicStream.modeTopics");
  const timelineLabel = t("topicWorkbench.topicStream.modeTimeline");
  const unreadOnlyLabel = t("topicWorkbench.topicStream.unreadOnly");
  const modeLabel = isTopics ? topicsLabel : timelineLabel;
  let triggerText = modeLabel;
  if (isFiltered) {
    triggerText = t("topicWorkbench.topicStream.modeUnreadTopics");
  } else if (narrow) {
    triggerText = isTopics
      ? t("topicWorkbench.topicStream.modeTopicsShort")
      : t("topicWorkbench.topicStream.modeTimelineShort");
  }
  const openTopics = useCallback(() => setViewMode(agentKey, "topics"), [agentKey, setViewMode]);
  const openTimeline = useCallback(
    () => setViewMode(agentKey, "timeline"),
    [agentKey, setViewMode],
  );
  const toggleUnread = useCallback(() => toggleUnreadOnly(agentKey), [agentKey, toggleUnreadOnly]);
  return (
    <DropdownMenu compactMode="popover">
      <ToolbarButton
        compact={compact}
        kind="menu"
        label={isFiltered ? `${topicsLabel} · ${unreadOnlyLabel}` : modeLabel}
        selected={isFiltered}
        style={styles.trigger}
        testID="topic-stream-mode-trigger"
      >
        <Text numberOfLines={1} style={styles.label}>
          {triggerText}
        </Text>
        <ThemedChevron size={12} />
      </ToolbarButton>
      <DropdownMenuContent align="end" sheetTitle={modeLabel} testID="topic-stream-mode-menu">
        <DropdownMenuItem
          selected={isTopics}
          onSelect={openTopics}
          testID="topic-stream-mode-topics"
        >
          {topicsLabel}
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={!isTopics}
          onSelect={openTimeline}
          testID="topic-stream-mode-timeline"
        >
          {timelineLabel}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {isTopics ? (
          <DropdownMenuCheckboxItem
            checked={unreadOnly}
            disabled={!unreadOnly && totalUnreadTopics === 0}
            onToggle={toggleUnread}
            testID="topic-stream-unread-only"
          >
            {unreadOnlyLabel}
          </DropdownMenuCheckboxItem>
        ) : (
          <DropdownMenuLabel>{t("topicWorkbench.topicStream.topicActions")}</DropdownMenuLabel>
        )}
        <DropdownMenuItem
          disabled={totalUnreadTopics === 0}
          onSelect={markAllRead}
          testID="topic-stream-mark-all-read"
        >
          {t("topicWorkbench.topicStream.markAllRead")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    width: "auto",
    paddingHorizontal: theme.spacing[2],
    flexDirection: "row",
    gap: theme.spacing[1],
  },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));

import { CheckCheck, ListTodo, Mail } from "lucide-react-native";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useAgentStreamTail } from "@/agent-stream/use-agent-stream-tail";
import {
  DropdownMenu,
  DropdownMenuContent,
  useDropdownMenuClose,
} from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { ToolbarButton, ToolbarControls } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useSessionStore } from "@/stores/session-store";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type TopicStreamViewMode,
} from "@/stores/topic-stream-view-store";
import { WorkspaceTodosView } from "@/todos/workspace-todos-view";
import type { StreamItem } from "@/types/stream";
import { TopicControlSurface } from "./topic-control-surface";
import { useTopicStreamMarkAllRead } from "./topic-stream-list";

const EMPTY_STREAM_ITEMS: readonly StreamItem[] = [];
const ThemedTodos = withUnistyles(ListTodo, mutedIconColorMapping);
const ThemedUnread = withUnistyles(Mail, mutedIconColorMapping);
const ThemedMarkRead = withUnistyles(CheckCheck, mutedIconColorMapping);

export function useTopicStreamMode(
  serverId: string,
  agentId: string | undefined,
): TopicStreamViewMode {
  const agentKey = agentId ? buildTopicAgentKey(serverId, agentId) : null;
  return useTopicStreamViewStore((state) =>
    agentKey ? (state.viewModeByAgentKey[agentKey] ?? "topics") : "topics",
  );
}

interface ModeControlScope {
  serverId: string;
  workspaceId: string;
  agentId: string;
}

function WorkspaceTodosPanel({ serverId, workspaceId, agentId }: ModeControlScope) {
  const close = useDropdownMenuClose();
  return (
    <WorkspaceTodosView
      serverId={serverId}
      workspaceId={workspaceId}
      mainAgentId={agentId}
      close={close}
    />
  );
}

function CompactWorkspaceTodosControl({ serverId, workspaceId, agentId }: ModeControlScope) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const title = t("topicWorkbench.todos.title");
  return (
    <>
      <ToolbarButton compact label={title} testID="topic-stream-todos" onPress={show}>
        <ThemedTodos size={16} />
      </ToolbarButton>
      {open ? (
        <TopicControlSurface drawer title={title} close={close} testID="topic-stream-todos-panel">
          <WorkspaceTodosView
            serverId={serverId}
            workspaceId={workspaceId}
            mainAgentId={agentId}
            close={close}
          />
        </TopicControlSurface>
      ) : null}
    </>
  );
}

export function TopicStreamModeControl({
  serverId,
  agentId,
  compact,
  workspaceId,
}: ModeControlScope & { compact: boolean }) {
  const { t } = useTranslation();
  const agentKey = buildTopicAgentKey(serverId, agentId);
  const viewMode = useTopicStreamMode(serverId, agentId);
  const unreadOnly = useTopicStreamViewStore(
    (state) => state.unreadOnlyByAgentKey[agentKey] ?? false,
  );
  const setViewMode = useTopicStreamViewStore((state) => state.setViewMode);
  const toggleUnreadOnly = useTopicStreamViewStore((state) => state.toggleUnreadOnly);
  const openTopics = useCallback(() => setViewMode(agentKey, "topics"), [agentKey, setViewMode]);
  const openTimeline = useCallback(
    () => setViewMode(agentKey, "timeline"),
    [agentKey, setViewMode],
  );
  const toggleUnreadFilter = useCallback(
    () => toggleUnreadOnly(agentKey),
    [agentKey, toggleUnreadOnly],
  );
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
  return (
    <ToolbarControls>
      <View style={styles.modeSwitch} testID="topic-stream-mode-switch">
        <ModeSegment
          label={t("topicWorkbench.topicStream.modeTopics")}
          selected={isTopics}
          mode="topics"
          onPress={openTopics}
        />
        <ModeSegment
          label={t("topicWorkbench.topicStream.modeTimeline")}
          selected={!isTopics}
          mode="timeline"
          onPress={openTimeline}
        />
      </View>
      {isTopics ? (
        <ToolbarButton
          compact={compact}
          selected={unreadOnly}
          label={t("topicWorkbench.topicStream.unreadOnly")}
          testID="topic-stream-unread-only"
          onPress={toggleUnreadFilter}
        >
          <ThemedUnread size={16} />
        </ToolbarButton>
      ) : null}
      <ToolbarButton
        compact={compact}
        disabled={totalUnreadTopics === 0}
        label={t("topicWorkbench.topicStream.markAllRead")}
        testID="topic-stream-mark-all-read"
        onPress={markAllRead}
      >
        <ThemedMarkRead size={16} />
      </ToolbarButton>
      {compact ? (
        <CompactWorkspaceTodosControl
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
        />
      ) : (
        <DropdownMenu compactMode="popover">
          <ToolbarButton
            compact={compact}
            kind="menu"
            label={t("topicWorkbench.todos.title")}
            testID="topic-stream-todos"
          >
            <ThemedTodos size={16} />
          </ToolbarButton>
          <DropdownMenuContent
            align="end"
            width={352}
            maxHeight={480}
            scrollable
            sheetTitle={t("topicWorkbench.todos.title")}
            testID="topic-stream-todos-panel"
          >
            <WorkspaceTodosPanel serverId={serverId} workspaceId={workspaceId} agentId={agentId} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </ToolbarControls>
  );
}

function ModeSegment({
  label,
  mode,
  selected,
  onPress,
}: {
  label: string;
  mode: TopicStreamViewMode;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={label}
      aria-pressed={selected}
      onPress={onPress}
      style={selected ? [styles.segment, styles.selected] : styles.segment}
      testID={`topic-stream-mode-${mode}`}
    >
      <Text numberOfLines={1} style={styles.label}>
        {label}
      </Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  modeSwitch: {
    flexDirection: "row",
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing[0.5],
    gap: theme.spacing[0.5],
    backgroundColor: theme.colors.surface1,
  },
  segment: {
    width: 106,
    minHeight: 28,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  selected: { backgroundColor: theme.colors.surface3 },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));

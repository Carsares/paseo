import { Columns2, Quote } from "lucide-react-native";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { skipToken } from "@tanstack/react-query";
import type { TopicThreadEntry, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import {
  ComposerQuoteProvider,
  useComposerQuote,
  type ComposerQuoteTarget,
} from "@/assistant-selection-copy/composer-quote";
import { normalizeQuoteText } from "@/attachments/quote";
import { workspaceTasksQueryKey } from "@/composer/workspace-task-ledger/query";
import { queryClient } from "@/data/query-client";
import { useFetchQuery } from "@/data/query";
import { Button } from "@/components/ui/button";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useOptionalPaneContext } from "@/panels/pane-context";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import type { StreamItem } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useDisclosureHold } from "./disclosure";
import {
  agentSourceKey,
  type AgentSourceGroup,
  type AgentSourceInfo,
  type AgentSourceStatus,
} from "./agent-interactions";
import {
  extractSubagentPreviewText,
  isUuidLike,
  resolveSourceDisplayTitle,
  splitSourceReport,
  stripReplyTemplate,
} from "./reply-quote";
import { resolveCanonicalSubagentReportIdForStreamItem } from "./subagent-reports/model";

export const TimelineQuoteTargetContext = createContext<ComposerQuoteTarget | undefined>(undefined);

/** The timeline quote buttons append to Main. Selection actions follow the active composer. */
export function TimelineQuoteButtonScope({ children }: { children: ReactNode }) {
  const target = useContext(TimelineQuoteTargetContext);
  if (!target) return children;
  return <ComposerQuoteProvider target={target}>{children}</ComposerQuoteProvider>;
}

export function useTimelineQuoteSourceTitle(
  sender: AgentSourceInfo["sender"] | undefined,
  fallbackServerId: string | undefined,
): string | undefined {
  const host = sender?.serverId ?? fallbackServerId;
  const id = sender?.id;
  const liveTitle = useSessionStore((state) => {
    if (!host || !id) return;
    const session = state.sessions[host];
    return session?.agents.get(id)?.title ?? session?.agentDetails.get(id)?.title;
  });
  if (!id) return;
  for (const candidate of [liveTitle, sender?.title]) {
    const title = candidate?.trim();
    if (title && title !== id && !isUuidLike(title)) return title;
  }
}

const ThemedColumns2 = withUnistyles(Columns2);
const ThemedQuote = withUnistyles(Quote);
const mutedIconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const expandedAccessibilityState = { expanded: true };
const collapsedAccessibilityState = { expanded: false };

/**
 * The first item id of the newest source group while the viewed agent holds an unread
 * "finished" attention. The matching card paints a success stripe. A context keeps the rows
 * that do not match from re-rendering when it flips.
 */
export const UnreadAgentSourceContext = createContext<string | null>(null);

function sourceStatusLabel(status: AgentSourceStatus, t: (key: string) => string): string {
  switch (status) {
    case "message":
      return t("agentStream.source.status.message");
    case "finished":
      return t("agentStream.source.status.finished");
    case "completed":
      return t("agentStream.source.status.completed");
    case "blocked":
      return t("agentStream.source.status.blocked");
    case "error":
      return t("agentStream.source.status.error");
    case "permission-required":
      return t("agentStream.source.status.permission");
    case "closed":
      return t("agentStream.source.status.closed");
  }
}

const promptTitles = new WeakMap<readonly StreamItem[], ReadonlyMap<string, string>>();

function getPromptTitle(
  items: StreamItem[] | undefined,
  rootMessageId: string,
): string | undefined {
  if (!items) return undefined;
  let titles = promptTitles.get(items);
  if (!titles) {
    const byId = new Map<string, string>();
    for (const item of items) {
      if (item.kind !== "user_message" || item.sender) continue;
      const title = extractSubagentPreviewText(item.text, 80);
      if (!title) continue;
      byId.set(item.id, title);
      if (item.messageId) byId.set(item.messageId, title);
    }
    promptTitles.set(items, byId);
    titles = byId;
  }
  return titles.get(rootMessageId);
}

function SourceTopicLabel({
  serverId,
  mainAgentId,
  workspaceId,
  taskId,
  rootMessageId,
}: {
  serverId?: string;
  mainAgentId?: string;
  workspaceId?: string;
  taskId?: string;
  rootMessageId?: string;
}) {
  const source = useHostRuntimeSnapshot(serverId ?? "");
  const rootTitle = useSessionStore((state) => {
    if (!serverId || !mainAgentId || !rootMessageId) return undefined;
    const session = state.sessions[serverId];
    return (
      getPromptTitle(session?.agentStreamTail.get(mainAgentId), rootMessageId) ??
      getPromptTitle(session?.agentStreamHead.get(mainAgentId), rootMessageId)
    );
  });
  const select = useCallback(
    (tasks: WorkspaceTaskSummary[]) =>
      tasks.find((task) => task.taskId === taskId)?.title.trim() || null,
    [taskId],
  );
  const { data: taskTitle } = useFetchQuery(
    {
      queryKey: workspaceTasksQueryKey(
        serverId ?? "",
        workspaceId ?? "",
        source?.clientGeneration,
        source?.connectionEpoch,
      ),
      queryFn: skipToken,
      dataShape: "value",
      staleTimeMs: 0,
      select,
      enabled: false,
    },
    queryClient,
  );
  const scope = JSON.stringify([serverId, workspaceId, taskId, source?.clientGeneration]);
  const [lastTaskTitle, setLastTaskTitle] = useState<{ scope: string; title: string | null }>({
    scope,
    title: null,
  });
  // Only an observed list can confirm a missing task. Keep the previous title locally while
  // the new connection has no list, and reset it as soon as the task identity changes.
  const retainedTitle = lastTaskTitle.scope === scope ? lastTaskTitle.title : null;
  const displayTaskTitle = taskTitle === undefined ? retainedTitle : taskTitle;
  if (lastTaskTitle.scope !== scope || lastTaskTitle.title !== displayTaskTitle) {
    setLastTaskTitle({ scope, title: displayTaskTitle });
  }
  const title =
    displayTaskTitle || rootTitle || (taskId ? `task:${taskId}` : `msg:${rootMessageId}`);
  return (
    <Text style={styles.topic} numberOfLines={1} testID="agent-source-topic">
      · {title}
    </Text>
  );
}

function statusVariant(status: AgentSourceStatus): StatusBadgeVariant {
  switch (status) {
    case "completed":
    case "finished":
      return "success";
    case "blocked":
    case "permission-required":
      return "warning";
    case "error":
      return "error";
    case "closed":
    case "message":
      return "muted";
  }
}

interface SourceDetailsToggle {
  expanded: boolean;
  onToggle: () => void;
  originalReport?: boolean;
}

function resolveSourceTopicKey(source: AgentSourceInfo): string | undefined {
  if (source.taskId) return `task:${source.taskId}`;
  if (source.rootMessageId) return `msg:${source.rootMessageId}`;
  return undefined;
}

function resolveTimelineSourceQuoteReportId(input: {
  source: AgentSourceInfo;
  serverId: string | undefined;
  mainAgentId: string | undefined;
  workspaceId: string | undefined;
}): string | undefined {
  const { source, serverId, mainAgentId, workspaceId } = input;
  if (!source.reportKind || !source.streamItemId || !serverId || !mainAgentId) return undefined;
  const session = useSessionStore.getState().sessions[serverId];
  const tail = session?.agentStreamTail.get(mainAgentId);
  const head = session?.agentStreamHead.get(mainAgentId);
  const items = tail || head ? [...(tail ?? []), ...(head ?? [])] : [];
  if (items.length === 0) return undefined;
  const threadEntries = workspaceId
    ? queryClient.getQueryData<TopicThreadEntry[]>(
        workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId),
      )
    : undefined;
  return resolveCanonicalSubagentReportIdForStreamItem({
    serverId,
    items,
    threadEntries,
    streamItemId: source.streamItemId,
  });
}

function resolveSourceOpenParams(input: {
  source: AgentSourceInfo;
  host: string;
  fallbackServerId?: string;
  mainAgentId?: string;
  workspaceId?: string;
  parentTabId?: string | null;
  title: string;
  paneContext: ReturnType<typeof useOptionalPaneContext>;
}) {
  const {
    source,
    host,
    fallbackServerId,
    mainAgentId,
    workspaceId,
    parentTabId,
    title,
    paneContext,
  } = input;
  const session = useSessionStore.getState().sessions[host];
  const targetAgent =
    session?.agents.get(source.sender.id) ?? session?.agentDetails.get(source.sender.id);
  const resolvedWorkspaceId = workspaceId ?? targetAgent?.workspaceId ?? paneContext?.workspaceId;
  const paneAgentId = paneContext?.target.kind === "agent" ? paneContext.target.agentId : undefined;
  const resolvedMainAgentId = mainAgentId ?? paneAgentId ?? targetAgent?.parentAgentId ?? undefined;
  return {
    resolvedWorkspaceId,
    serverId: fallbackServerId ?? host,
    targetServerId: host,
    targetAgentId: source.sender.id,
    mainAgentId: resolvedMainAgentId,
    topicKey: resolveSourceTopicKey(source),
    promptPreview: extractSubagentPreviewText(source.text).slice(0, 60) || title,
    parentTabId: parentTabId ?? paneContext?.tabId ?? null,
  };
}

const SourceEntry = memo(function SourceEntry({
  source,
  fallbackServerId,
  mainAgentId,
  workspaceId,
  parentTabId,
  showPreview,
  details,
}: {
  source: AgentSourceInfo;
  fallbackServerId?: string;
  mainAgentId?: string;
  workspaceId?: string;
  parentTabId?: string | null;
  showPreview: boolean;
  details?: SourceDetailsToggle;
}) {
  const { t } = useTranslation();
  const composerQuote = useComposerQuote();
  const paneContext = useOptionalPaneContext();
  const host = source.sender.serverId ?? fallbackServerId;
  const id = source.sender.id;
  const sourceTitle = useTimelineQuoteSourceTitle(source.sender, fallbackServerId);
  const title = sourceTitle ?? resolveSourceDisplayTitle({ id });
  const status = sourceStatusLabel(source.status, t);
  let detailsLabel = t("agentStream.source.actions.viewDetails");
  if (details?.expanded) detailsLabel = t("agentStream.source.actions.collapse");
  else if (details?.originalReport) {
    detailsLabel = t("agentStream.source.actions.viewOriginalReport", {
      defaultValue: "View original report",
    });
  }
  const preview = useMemo(
    () => (showPreview ? extractSubagentPreviewText(source.text) : ""),
    [showPreview, source.text],
  );
  const quoteBody = useMemo(() => {
    const text = normalizeQuoteText(source.text);
    const report = splitSourceReport(text);
    if (report) return normalizeQuoteText(report.body);
    // Older lifecycle notifications can consist entirely of delivery metadata.
    // The preview also drops fences, so protect code when checking those notifications.
    const hasFence = /(?:^|\n)[ \t]*(?:`{3,}|~{3,})/.test(text);
    if (source.status !== "message" && !hasFence && !stripReplyTemplate(text)) return "";
    return text;
  }, [source.status, source.text]);
  const hasQuotableText = composerQuote !== null && quoteBody.length > 0;
  const openSource = useCallback(() => {
    if (!host) return;
    const params = resolveSourceOpenParams({
      source,
      host,
      fallbackServerId,
      mainAgentId,
      workspaceId,
      parentTabId,
      title,
      paneContext,
    });
    if (params.resolvedWorkspaceId) {
      openSubagentFromTopic({
        serverId: params.serverId,
        workspaceId: params.resolvedWorkspaceId,
        targetServerId: params.targetServerId,
        targetAgentId: params.targetAgentId,
        mainAgentId: params.mainAgentId,
        topicKey: params.topicKey,
        promptPreview: params.promptPreview,
        parentTabId: params.parentTabId,
        location: "side",
      });
      return;
    }
    navigateToAgent({ serverId: host, agentId: id });
  }, [
    fallbackServerId,
    host,
    id,
    mainAgentId,
    paneContext,
    parentTabId,
    source,
    title,
    workspaceId,
  ]);
  const quoteReply = useCallback(() => {
    if (!hasQuotableText) return;
    const topicKey = resolveSourceTopicKey(source);
    const effectiveServerId = fallbackServerId ?? host;
    const effectiveMainAgentId =
      mainAgentId ??
      (paneContext?.target.kind === "agent" ? paneContext.target.agentId : undefined);
    const effectiveWorkspaceId = workspaceId ?? paneContext?.workspaceId;
    const reportId = resolveTimelineSourceQuoteReportId({
      source,
      serverId: effectiveServerId,
      mainAgentId: effectiveMainAgentId,
      workspaceId: effectiveWorkspaceId,
    });
    const identity = topicKey
      ? {
          topicKey,
          ...(source.sourceMessageId ? { sourceMessageId: source.sourceMessageId } : {}),
        }
      : {
          ...(sourceTitle ? { sourceTitle } : { sourceAgentId: id }),
          sourceMessageId: source.sourceMessageId,
        };
    composerQuote?.addQuote({
      quote: quoteBody,
      label: title,
      ...identity,
      ...(reportId ? { reportId } : {}),
      ...(source.rootMessageId ? { rootMessageId: source.rootMessageId } : {}),
      ...(source.taskId ? { taskId: source.taskId } : {}),
    });
  }, [
    composerQuote,
    fallbackServerId,
    hasQuotableText,
    host,
    id,
    mainAgentId,
    paneContext,
    quoteBody,
    source,
    sourceTitle,
    title,
    workspaceId,
  ]);

  return (
    <View style={styles.entry} testID="agent-source-entry">
      <View style={styles.titleRow}>
        <StatusBadge size="xs" variant={statusVariant(source.status)} label={status} />
        <Text style={styles.title} numberOfLines={1} testID="agent-source-title">
          {title}
        </Text>
        {source.taskId || source.rootMessageId ? (
          <SourceTopicLabel
            serverId={fallbackServerId ?? host}
            mainAgentId={
              mainAgentId ??
              (paneContext?.target.kind === "agent" ? paneContext.target.agentId : undefined)
            }
            workspaceId={workspaceId ?? paneContext?.workspaceId}
            taskId={source.taskId}
            rootMessageId={source.rootMessageId}
          />
        ) : null}
        <View style={styles.actions}>
          {hasQuotableText ? (
            <ToolbarButton
              compact
              label={t("agentStream.source.actions.quoteReply")}
              onPress={quoteReply}
              testID="agent-source-quote"
            >
              <ThemedQuote size={ICON_SIZE.sm} uniProps={mutedIconProps} />
            </ToolbarButton>
          ) : null}
          <ToolbarButton
            compact
            label={t("agentStream.source.actions.openSubagent")}
            onPress={openSource}
            disabled={!host}
            testID="agent-source-tag"
          >
            <ThemedColumns2 size={ICON_SIZE.sm} uniProps={mutedIconProps} />
          </ToolbarButton>
          {details ? (
            <Button
              variant="ghost"
              size="sm"
              onPress={details.onToggle}
              accessibilityState={
                details.expanded ? expandedAccessibilityState : collapsedAccessibilityState
              }
              testID="agent-source-details"
            >
              {detailsLabel}
            </Button>
          ) : null}
        </View>
      </View>
      {preview ? (
        <Text
          style={styles.preview}
          numberOfLines={2}
          ellipsizeMode="tail"
          testID="agent-source-preview"
        >
          {preview}
        </Text>
      ) : null}
    </View>
  );
});

export function AgentSourceHeader({
  group,
  fallbackServerId,
  mainAgentId,
  workspaceId,
  parentTabId,
  expanded,
  onExpandedChange,
}: {
  group: AgentSourceGroup;
  fallbackServerId?: string;
  mainAgentId?: string;
  workspaceId?: string;
  parentTabId?: string | null;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const hold = useDisclosureHold();
  const unreadGroupId = useContext(UnreadAgentSourceContext);
  const unread = unreadGroupId !== null && unreadGroupId === group.firstItemId;
  const toggle = useCallback(() => {
    if (!onExpandedChange || expanded === undefined) return;
    hold(() => onExpandedChange(!expanded));
  }, [expanded, hold, onExpandedChange]);
  const details = useMemo<SourceDetailsToggle | undefined>(
    () =>
      onExpandedChange && expanded !== undefined
        ? { expanded, onToggle: toggle, originalReport: group.opensOriginalReport }
        : undefined,
    [expanded, group.opensOriginalReport, onExpandedChange, toggle],
  );
  // The expanded body, or the message an inline header sits above, already shows the text.
  const showPreview = details !== undefined && !details.expanded && !group.opensOriginalReport;

  return (
    <View style={styles.header} testID={onExpandedChange ? "turn-summary" : "agent-source-header"}>
      {unread ? <View style={styles.unreadBar} testID="agent-source-unread" /> : null}
      <TimelineQuoteButtonScope>
        {group.sources.map((source, index) => (
          <SourceEntry
            key={
              source.reportKind && source.streamItemId
                ? `${agentSourceKey(source)}:${source.streamItemId}`
                : agentSourceKey(source)
            }
            source={source}
            fallbackServerId={fallbackServerId}
            mainAgentId={mainAgentId}
            workspaceId={workspaceId}
            parentTabId={parentTabId}
            showPreview={showPreview}
            details={index === 0 ? details : undefined}
          />
        ))}
      </TimelineQuoteButtonScope>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    gap: theme.spacing[1],
    minWidth: 0,
    width: "100%",
  },
  unreadBar: {
    backgroundColor: theme.colors.statusSuccess,
    bottom: 0,
    left: -theme.spacing[1],
    position: "absolute",
    top: 0,
    width: theme.borderWidth[2],
  },
  entry: {
    gap: theme.spacing[1],
    minWidth: 0,
  },
  titleRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  title: {
    color: theme.colors.foreground,
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    minWidth: 0,
  },
  topic: {
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    minWidth: 0,
  },
  actions: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 0,
    marginLeft: "auto",
    gap: theme.spacing[1],
  },
  preview: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
}));

import type { WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { useCallback } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { ComposerTrackPill, ComposerTrackRow } from "@/composer/tracks";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { usePaneContext } from "@/panels/pane-context";
import { useHostFeature } from "@/runtime/host-features";
import { openSubagentFromTopic } from "@/subagents/open-from-topic";
import { useWorkspaceTasks } from "./query";

interface WorkspaceTaskLedgerProps {
  serverId: string;
  workspaceId: string;
  mainAgentId?: string | null;
}

const recentProgressKinds = [
  "created",
  "dispatched",
  "turn_completed",
  "turn_failed",
  "turn_canceled",
  "idle",
  "error",
  "closed",
  "reset",
  "reported_completed",
  "reported_blocked",
  "archived",
] as const;

export function WorkspaceTaskLedger({
  serverId,
  workspaceId,
  mainAgentId,
}: WorkspaceTaskLedgerProps) {
  // COMPAT(workspaceTaskLedger): added in v0.17.0, remove gate after 2027-05-24.
  const supported = useHostFeature(serverId, "workspaceTaskLedger");
  if (!supported || !workspaceId) return null;
  return (
    <WorkspaceTaskLedgerTrack
      serverId={serverId}
      workspaceId={workspaceId}
      mainAgentId={mainAgentId}
    />
  );
}

function WorkspaceTaskLedgerTrack({
  serverId,
  workspaceId,
  mainAgentId,
}: WorkspaceTaskLedgerProps) {
  const { t, i18n } = useTranslation();
  const active = useRetainedPanelActive();
  const { query, available } = useWorkspaceTasks(serverId, workspaceId, active);
  const { data: tasks, isError, isFetching, refetch } = query;
  const retry = useCallback(() => {
    if (active && available && !isFetching) void refetch();
  }, [active, available, isFetching, refetch]);
  const title = t("workspaceTaskLedger.title");
  const label = tasks?.length
    ? t("workspaceTaskLedger.count", {
        total: new Intl.NumberFormat(i18n.resolvedLanguage).format(tasks.length),
      })
    : title;
  const retryLabel = t("common.actions.retry");
  let notice: string | null = null;
  if (!available) {
    notice = t("workspace.terminal.hostDisconnected");
  } else if (isError) {
    notice = t("workspaceTaskLedger.loadFailed");
  } else if (!tasks) {
    notice = t("common.loading");
  } else if (tasks.length === 0) {
    notice = t("workspaceTaskLedger.empty");
  }

  return (
    <ComposerTrackPill
      key={JSON.stringify([serverId, workspaceId])}
      testID="workspace-task-ledger"
      segments={[{ bucket: null, text: label }]}
      panelTitle={title}
    >
      {notice ? (
        <ComposerTrackRow>
          <Text style={styles.detail}>{notice}</Text>
        </ComposerTrackRow>
      ) : null}
      {available && isError ? (
        <ComposerTrackRow
          accessibilityLabel={retryLabel}
          onPress={retry}
          closeOnSelect={false}
          disabled={isFetching}
        >
          <Text style={styles.title}>{retryLabel}</Text>
        </ComposerTrackRow>
      ) : null}
      {tasks?.map((task) => (
        <WorkspaceTaskRow
          key={task.taskId}
          serverId={serverId}
          workspaceId={workspaceId}
          mainAgentId={mainAgentId}
          task={task}
        />
      ))}
    </ComposerTrackPill>
  );
}

function WorkspaceTaskRow({
  serverId,
  workspaceId,
  mainAgentId,
  task,
}: {
  serverId: string;
  workspaceId: string;
  mainAgentId?: string | null;
  task: WorkspaceTaskSummary;
}) {
  const { tabId } = usePaneContext();
  const openLead = useTaskLead({ serverId, workspaceId, mainAgentId, task, tabId });
  return (
    <ComposerTrackRow onPress={openLead} accessibilityLabel={openLead ? task.title : undefined}>
      <WorkspaceTaskDetails task={task} />
    </ComposerTrackRow>
  );
}

interface TaskLeadProps extends WorkspaceTaskLedgerProps {
  task: WorkspaceTaskSummary;
  tabId?: string;
  onOpenLead?: () => void;
}

function useTaskLead({
  serverId,
  workspaceId,
  mainAgentId,
  task,
  tabId,
  onOpenLead,
}: TaskLeadProps) {
  const lead = task.leadAgentId
    ? { agentId: task.leadAgentId, serverId: task.leadServerId }
    : task.participants[0];
  const leadAgentId = lead?.agentId;
  const leadServerId = lead?.serverId;
  const { taskId, title } = task;
  const openLead = useCallback(() => {
    if (!leadAgentId) return;
    openSubagentFromTopic({
      serverId,
      workspaceId,
      targetServerId: leadServerId,
      targetAgentId: leadAgentId,
      mainAgentId,
      topicKey: `task:${taskId}`,
      promptPreview: title,
      parentTabId: tabId,
      location: "side",
    });
    onOpenLead?.();
  }, [
    leadAgentId,
    leadServerId,
    mainAgentId,
    onOpenLead,
    serverId,
    tabId,
    taskId,
    title,
    workspaceId,
  ]);
  return leadAgentId ? openLead : undefined;
}

interface TaskEntryProps extends WorkspaceTaskLedgerProps {
  taskId: string;
  onOpenLead(): void;
}

export function WorkspaceTaskLedgerEntry({ taskId, ...scope }: TaskEntryProps) {
  const { t } = useTranslation();
  const { serverId, workspaceId } = scope;
  const supported = useHostFeature(serverId, "workspaceTaskLedger");
  const { query, available } = useWorkspaceTasks(serverId, workspaceId, supported);
  if (!available) return <Text>{t("workspace.terminal.hostDisconnected")}</Text>;
  if (!supported || query.isError) {
    return <Text role="alert">{t("workspaceTaskLedger.loadFailed")}</Text>;
  }
  if (!query.data) return <Text>{t("common.loading")}</Text>;
  const task = query.data.find((entry) => entry.taskId === taskId);
  if (!task) return <Text role="alert">{t("workspaceTaskLedger.loadFailed")}</Text>;
  return <WorkspaceTaskEntry task={task} {...scope} />;
}

function WorkspaceTaskEntry(props: TaskLeadProps) {
  const openLead = useTaskLead(props);
  const details = <WorkspaceTaskDetails task={props.task} />;
  if (!openLead) return details;
  return (
    <PressHighlight
      accessibilityLabel={props.task.title}
      accessibilityRole="button"
      onPress={openLead}
    >
      {details}
    </PressHighlight>
  );
}

function WorkspaceTaskDetails({ task }: { task: WorkspaceTaskSummary }) {
  const { t, i18n } = useTranslation();
  const boundCount = new Intl.NumberFormat(i18n.resolvedLanguage).format(task.participants.length);
  // The progress event lacks a host ID and is displayed at task level.
  const recent = task.latestProgress;
  const progressKind = recentProgressKinds.find((kind) => kind === recent?.kind) ?? "updated";
  return (
    <View style={styles.row}>
      <Text style={styles.title}>{task.title}</Text>
      <Text style={styles.detail}>
        {t(`workspaceTaskLedger.status.${task.status}`)} · {task.tier}
        {task.participants.length > 0
          ? ` · ${t("workspaceTaskLedger.boundSessions", { total: boundCount })}`
          : ""}
      </Text>
      {recent ? (
        <Text style={styles.detail}>
          {t("workspaceTaskLedger.recentProgress", {
            event: t(`workspaceTaskLedger.progressKind.${progressKind}`),
          })}
        </Text>
      ) : null}
      {task.verificationState ? (
        <Text style={styles.detail}>
          {t("workspaceTaskLedger.verification", {
            state: t(`workspaceTaskLedger.verificationState.${task.verificationState}`),
          })}
        </Text>
      ) : null}
      {task.blockingQuestion ? (
        <Text style={styles.detail}>
          {t("workspaceTaskLedger.blockingQuestion", { question: task.blockingQuestion })}
        </Text>
      ) : null}
      {task.handoffSummary ? <Text style={styles.detail}>{task.handoffSummary}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexGrow: 1, flexShrink: 1, flexBasis: "auto", minWidth: 0, gap: theme.spacing[1] },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));

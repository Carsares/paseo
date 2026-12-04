import type { ScheduleWorkbenchRun } from "@getpaseo/protocol/schedule/types";
import { ArrowLeft, RotateCcw } from "lucide-react-native";
import { useCallback, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Alert, type AlertVariant } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  useScheduleArchivedSession,
  type ArchivedTimelineEntry,
  type UseScheduleArchivedSessionResult,
} from "@/hooks/use-schedule-archived-session";
import { formatShortTimestamp } from "@/schedules/schedule-workbench-route";

export interface ScheduleArchivedSessionViewProps {
  serverId: string;
  run: ScheduleWorkbenchRun;
  showInlineBack?: boolean;
  onBack: () => void;
}

function notificationAlertVariant(level: "info" | "warning" | "error"): AlertVariant {
  if (level === "error") {
    return "error";
  }
  if (level === "warning") {
    return "warning";
  }
  return "info";
}

function ArchivedEntryCard({ entry }: { entry: ArchivedTimelineEntry }): ReactElement | null {
  const { t } = useTranslation();
  const item = entry.item;
  const time = formatShortTimestamp(entry.timestamp);

  if (item.type === "user_message") {
    return (
      <View style={[styles.messageCard, styles.userCard]}>
        <View style={styles.messageHeader}>
          <Text style={styles.roleLabel}>{t("scheduleWorkbench.archive.roleUser")}</Text>
          {time ? <Text style={styles.timeText}>{time}</Text> : null}
        </View>
        <Text style={styles.messageBody} selectable>
          {item.text}
        </Text>
      </View>
    );
  }

  if (item.type === "assistant_message") {
    return (
      <View style={styles.messageCard}>
        <View style={styles.messageHeader}>
          <Text style={styles.roleLabel}>{t("scheduleWorkbench.archive.roleAssistant")}</Text>
          {time ? <Text style={styles.timeText}>{time}</Text> : null}
        </View>
        <MarkdownRenderer text={item.text} selectable />
      </View>
    );
  }

  if (item.type === "reasoning") {
    return (
      <View style={[styles.messageCard, styles.mutedCard]}>
        <View style={styles.messageHeader}>
          <Text style={styles.roleLabel}>{t("scheduleWorkbench.archive.roleThought")}</Text>
          {time ? <Text style={styles.timeText}>{time}</Text> : null}
        </View>
        <Text style={styles.mutedBody} selectable>
          {item.text}
        </Text>
      </View>
    );
  }

  if (item.type === "tool_call") {
    return (
      <View style={[styles.messageCard, styles.mutedCard]}>
        <View style={styles.messageHeader}>
          <Text style={styles.roleLabel}>{t("scheduleWorkbench.archive.roleTool")}</Text>
          <StatusBadge label={item.status} variant={item.status === "failed" ? "error" : "muted"} />
        </View>
        <Text style={styles.monoBody} numberOfLines={3} selectable>
          {item.name}
        </Text>
      </View>
    );
  }

  if (item.type === "error") {
    return <Alert variant="error" size="sm" description={item.message} />;
  }

  if (item.type === "notification") {
    return (
      <Alert variant={notificationAlertVariant(item.level)} size="sm" description={item.message} />
    );
  }

  return null;
}

function ArchivedTimelineBody({
  session,
  onLoadOlder,
  onReload,
}: {
  session: UseScheduleArchivedSessionResult;
  onLoadOlder: () => void;
  onReload: () => void;
}): ReactElement {
  const { t } = useTranslation();

  if (session.availability === "host-offline") {
    return (
      <Alert
        variant="warning"
        size="sm"
        description={t("scheduleWorkbench.archive.hostOffline")}
        testID="schedule-archive-offline"
      />
    );
  }
  if (session.availability === "missing-workspace") {
    return (
      <Alert
        variant="info"
        size="sm"
        description={t("scheduleWorkbench.archive.missingWorkspace")}
        testID="schedule-archive-missing"
      />
    );
  }
  if (session.availability === "no-agent") {
    return (
      <Alert
        variant="info"
        size="sm"
        description={t("scheduleWorkbench.archive.noAgent")}
        testID="schedule-archive-no-agent"
      />
    );
  }
  if (session.isLoading) {
    return (
      <View style={styles.centered} testID="schedule-archive-loading">
        <LoadingSpinner size="large" color={styles.spinner.color} />
      </View>
    );
  }
  if (session.timelineError) {
    return (
      <Alert
        variant="error"
        size="sm"
        title={t("scheduleWorkbench.archive.loadError")}
        description={session.timelineError}
        testID="schedule-archive-timeline-error"
      >
        <Button variant="outline" size="sm" onPress={onReload}>
          {t("scheduleWorkbench.actions.retry")}
        </Button>
      </Alert>
    );
  }

  return (
    <View style={styles.timelineStack}>
      {session.hasOlder ? (
        <View style={styles.loadOlderWrap}>
          <Button
            variant="ghost"
            size="sm"
            onPress={onLoadOlder}
            loading={session.isLoadingOlder}
            disabled={session.isLoadingOlder}
            testID="schedule-archive-load-older"
          >
            {session.isLoadingOlder
              ? t("scheduleWorkbench.actions.loadingOlderHistory")
              : t("scheduleWorkbench.actions.loadOlderHistory")}
          </Button>
        </View>
      ) : null}

      {session.entries.length === 0 ? (
        <View style={styles.centered} testID="schedule-archive-empty">
          <Text style={styles.emptyText}>{t("scheduleWorkbench.archive.emptyTimeline")}</Text>
        </View>
      ) : (
        session.entries.map((entry) => (
          <ArchivedEntryCard key={`${entry.seqStart}:${entry.seqEnd}`} entry={entry} />
        ))
      )}
    </View>
  );
}

export function ScheduleArchivedSessionView({
  serverId,
  run,
  showInlineBack = true,
  onBack,
}: ScheduleArchivedSessionViewProps): ReactElement {
  const { t } = useTranslation();
  const session = useScheduleArchivedSession({
    serverId,
    workspace: run.workspace,
    enabled: true,
  });

  const handleRestorePress = useCallback(() => {
    void session.restoreAndOpen();
  }, [session]);

  const handleLoadOlderPress = useCallback(() => {
    void session.loadOlder();
  }, [session]);

  const handleReloadPress = useCallback(() => {
    void session.reload();
  }, [session]);

  const recoveryState = session.recovery.state;

  return (
    <View style={styles.container} testID="schedule-archived-session-view">
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          {showInlineBack ? (
            <Button
              variant="ghost"
              size="sm"
              leftIcon={ArrowLeft}
              onPress={onBack}
              testID="schedule-archive-back"
            >
              {t("scheduleWorkbench.actions.backToRun")}
            </Button>
          ) : null}
          <StatusBadge label={t("scheduleWorkbench.archive.readOnlyBadge")} variant="muted" />
          <Text style={styles.headerMeta} numberOfLines={1}>
            {formatShortTimestamp(run.startedAt)}
          </Text>
        </View>

        {session.canRestore ? (
          <Button
            variant="outline"
            size="sm"
            leftIcon={RotateCcw}
            onPress={handleRestorePress}
            loading={session.isRestoring}
            disabled={session.isRestoring}
            testID="schedule-archive-restore"
          >
            {session.isRestoring
              ? t("scheduleWorkbench.actions.restoringWorkspace")
              : t("scheduleWorkbench.actions.restoreWorkspace")}
          </Button>
        ) : null}
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.description}>{t("scheduleWorkbench.archive.description")}</Text>

        {session.restoreError ? (
          <Alert
            variant="error"
            size="sm"
            title={t("scheduleWorkbench.archive.restoreError")}
            description={session.restoreError}
            testID="schedule-archive-restore-error"
          />
        ) : null}

        {recoveryState.kind === "inspectionFailed" ? (
          <Alert
            variant="error"
            size="sm"
            title={t("scheduleWorkbench.archive.inspectError")}
            description={recoveryState.error}
            testID="schedule-archive-inspect-error"
          >
            <Button variant="outline" size="sm" onPress={session.recovery.retryInspection}>
              {t("scheduleWorkbench.actions.retry")}
            </Button>
          </Alert>
        ) : null}

        {recoveryState.kind === "unavailable" ? (
          <Alert
            variant="warning"
            size="sm"
            description={recoveryState.recovery.message}
            testID="schedule-archive-recovery-unavailable"
          />
        ) : null}

        {recoveryState.kind === "recoverable" && recoveryState.recovery.action === "restore" ? (
          <Text style={styles.worktreeNote}>{t("scheduleWorkbench.archive.worktreeNotice")}</Text>
        ) : null}

        <ArchivedTimelineBody
          session={session}
          onLoadOlder={handleLoadOlderPress}
          onReload={handleReloadPress}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    flexWrap: "wrap",
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
  headerMeta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    flexGrow: 1,
    padding: theme.spacing[4],
    gap: theme.spacing[3],
    maxWidth: 780,
    width: "100%",
    alignSelf: "center",
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  worktreeNote: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  timelineStack: {
    gap: theme.spacing[3],
  },
  loadOlderWrap: {
    alignItems: "center",
  },
  messageCard: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  userCard: {
    backgroundColor: theme.colors.surface2,
  },
  mutedCard: {
    backgroundColor: theme.colors.surface0,
  },
  messageHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  roleLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  timeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  messageBody: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    fontWeight: theme.fontWeight.normal,
  },
  mutedBody: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  monoBody: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  centered: {
    paddingVertical: theme.spacing[6],
    alignItems: "center",
    justifyContent: "center",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  spinner: {
    color: theme.colors.foregroundMuted,
  },
}));

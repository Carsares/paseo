import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { StatusBadge } from "@/components/ui/status-badge";
import { formatMessageTimestamp } from "@/utils/time";
import type { WorkspaceBlocker } from "./model";

const previewLimit = 3;
const blockerKinds = ["permission", "authorization", "acceptance", "decision", "task"] as const;

export function workspaceBlockerKind(blocker: WorkspaceBlocker) {
  return blocker.kind === "decision" ? (blocker.decisionKind ?? "decision") : blocker.kind;
}

export function formatWorkspaceBlockerTime(timestamp: string | null): string | null {
  if (timestamp === null) return null;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? formatMessageTimestamp(date) : null;
}

export function WorkspaceBlockerPreview({ blockers }: { blockers: readonly WorkspaceBlocker[] }) {
  const { t } = useTranslation();
  if (blockers.length === 0) return null;

  const counts = { permission: 0, authorization: 0, acceptance: 0, decision: 0, task: 0 };
  for (const blocker of blockers) counts[workspaceBlockerKind(blocker)]++;
  const entries = blockers.slice(0, previewLimit);
  const remaining = blockers.length - entries.length;

  return (
    <View style={styles.preview} testID="workspace-blocker-preview">
      <Text style={styles.title}>{t("workspaceBlockers.title", { total: blockers.length })}</Text>
      <View style={styles.counts}>
        {blockerKinds
          .filter((kind) => counts[kind] > 0)
          .map((kind) => (
            <StatusBadge
              key={kind}
              label={`${t(`workspaceBlockers.kind.${kind}`)} · ${counts[kind]}`}
              variant="warning"
              size="xs"
            />
          ))}
      </View>
      {entries.map((blocker) => {
        const { id, title, summary, source, timestamp } = blocker;
        const kind = t(`workspaceBlockers.kind.${workspaceBlockerKind(blocker)}`);
        const time = formatWorkspaceBlockerTime(timestamp) ?? t("workspaceBlockers.timeUnknown");
        return (
          <View key={id} style={styles.entry}>
            <Text numberOfLines={1} style={styles.entryTitle}>
              {title}
            </Text>
            {summary ? (
              <Text numberOfLines={2} style={styles.detail}>
                {summary}
              </Text>
            ) : null}
            <Text numberOfLines={2} style={styles.detail}>
              {`${kind} · ${source} · ${time}`}
            </Text>
          </View>
        );
      })}
      {remaining > 0 ? (
        <Text style={styles.detail}>{t("workspaceBlockers.more", { total: remaining })}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  preview: {
    backgroundColor: theme.colors.statusWarningTint,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing[2],
    gap: theme.spacing[2],
  },
  title: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  counts: {
    alignItems: "flex-start",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1],
  },
  entry: {
    gap: theme.spacing[0.5],
  },
  entryTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

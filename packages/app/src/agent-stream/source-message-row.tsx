import { ChevronDown, ChevronRight } from "lucide-react-native";
import { createContext, memo, useCallback, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useUserMessageExpanded } from "@/components/user-message/expansion-context";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { UserMessageItem } from "@/types/stream";
import { getAgentSourcePresentation } from "./agent-interactions";
import { ConclusionPreview } from "./conclusion-preview";
import { useDisclosureHold } from "./disclosure";
import { splitSourceReport } from "./reply-quote";
import { AgentSourceHeader } from "./source-header";
import { useIsSubagentReportHighlighted } from "./subagent-reports/context";
import { ReportHighlights } from "./topic-card/report-highlights";
import { getTimelineSourceReportMode } from "./turn-collapse/model";

const Down = withUnistyles(ChevronDown);
const Right = withUnistyles(ChevronRight);
const iconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const bodyDataSet = { messageText: "true" };
const disclosureDataSet = { findSourceOriginal: "true" };
const originalTextDataSet = { messageText: "true", findTextBlock: "true" };
const highlightedDataSet = { subagentReportHighlighted: "true" };
const originalExpanded = { expanded: true };
const originalCollapsed = { expanded: false };

/** Chat find keeps the original visible only while its selected match needs it. */
export const FindSourceOriginalContext = createContext<string | null>(null);

export const AgentSourceMessageRow = memo(function AgentSourceMessageRow({
  item,
  serverId,
  agentId,
  workspaceId,
  showHeader,
}: {
  item: UserMessageItem;
  serverId: string;
  agentId: string;
  workspaceId?: string;
  showHeader: boolean;
}) {
  const { t } = useTranslation();
  const group = getAgentSourcePresentation(item)?.group;
  const source = group?.sourcesByItemId?.get(item.id);
  const report = useMemo(() => splitSourceReport(item.text), [item.text]);
  const reportMode = getTimelineSourceReportMode(item);
  const reportLabel =
    report || source?.reportStatus ? t("topicWorkbench.directory.reportCompletedTag") : null;
  const isHighlighted = useIsSubagentReportHighlighted([item.id, source?.sourceMessageId]);
  const rowStyle = isHighlighted ? [styles.row, styles.rowHighlighted] : styles.row;
  const rowDataSet = isHighlighted ? highlightedDataSet : undefined;

  if (reportMode === "original") {
    return (
      <View style={rowStyle} dataSet={rowDataSet} testID={`timeline-subagent-report-${item.id}`}>
        <ReportHighlights points={source?.reportSummary} />
        <SourceOriginalText original={item.text} />
      </View>
    );
  }
  const body = (
    <View dataSet={bodyDataSet}>
      <MarkdownRenderer text={report?.body ?? item.text} serverId={serverId} />
    </View>
  );
  const header =
    showHeader && group ? (
      <AgentSourceHeader
        group={group}
        fallbackServerId={serverId}
        mainAgentId={agentId}
        workspaceId={workspaceId}
      />
    ) : null;
  return (
    <View style={rowStyle} dataSet={rowDataSet} testID={`timeline-subagent-report-${item.id}`}>
      {header}
      {reportLabel ? <Text style={styles.metadata}>{reportLabel}</Text> : null}
      <ReportHighlights points={source?.reportSummary} />
      {report ? <ConclusionPreview itemId={item.id}>{body}</ConclusionPreview> : body}
      {report ? <SourceOriginal itemId={item.id} original={report.original} /> : null}
    </View>
  );
});

function SourceOriginal({ itemId, original }: { itemId: string; original: string }) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const { expanded, toggle } = useUserMessageExpanded(itemId);
  const forceOpen = useContext(FindSourceOriginalContext) === itemId;
  const open = expanded || forceOpen;
  const Icon = open ? Down : Right;
  const onPress = useCallback(() => hold(toggle), [hold, toggle]);
  const label = open
    ? t("turnSummary.showLess")
    : t("agentStream.source.actions.viewOriginalReport", { defaultValue: "View original report" });
  return (
    <View dataSet={disclosureDataSet}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityState={open ? originalExpanded : originalCollapsed}
        onPress={onPress}
        style={styles.disclosure}
        testID="agent-source-original-toggle"
      >
        <Icon size={ICON_SIZE.xs} uniProps={iconColor} />
        <Text style={styles.metadata}>{label}</Text>
      </PressHighlight>
      {open ? <SourceOriginalText original={original} /> : null}
    </View>
  );
}

function SourceOriginalText({ original }: { original: string }) {
  return (
    <Text
      selectable
      dataSet={originalTextDataSet}
      style={styles.original}
      testID="agent-source-original"
    >
      {original}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { minWidth: 0, width: "100%", gap: theme.spacing[2] },
  rowHighlighted: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  disclosure: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 28,
  },
  metadata: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  original: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    ...(isWeb ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : {}),
  },
}));

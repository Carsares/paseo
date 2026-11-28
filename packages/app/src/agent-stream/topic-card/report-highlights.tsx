import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useDisclosureHold } from "../disclosure";

type Point = NonNullable<AgentMessage["reportSummary"]>[number];

export function ReportHighlights({ points }: { points?: readonly Point[] }) {
  const { t } = useTranslation();
  if (!points?.length) return null;
  return (
    <View style={styles.highlights} testID="report-highlights">
      <Text style={styles.title}>{t("mainControlAuxiliary.highlights")}</Text>
      {[
        ...new Map(points.map((point) => [JSON.stringify([point.text, point.evidence]), point])),
      ].map(([key, point]) => (
        <ReportHighlight key={key} point={point} />
      ))}
    </View>
  );
}

const openState = { expanded: true };
const closedState = { expanded: false };

function ReportHighlight({ point }: { point: Point }) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => hold(() => setExpanded((value) => !value)), [hold]);
  return (
    <View style={styles.point}>
      <Text selectable style={styles.detail}>
        {point.text}
      </Text>
      <Button
        variant="ghost"
        size="sm"
        style={styles.evidenceButton}
        accessibilityState={expanded ? openState : closedState}
        onPress={toggle}
      >
        {t(expanded ? "mainControlAuxiliary.hideEvidence" : "mainControlAuxiliary.showEvidence")}
      </Button>
      {expanded ? (
        <Text selectable style={styles.evidence}>
          {point.evidence}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  highlights: {
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
    paddingLeft: theme.spacing[3],
    gap: theme.spacing[1],
  },
  title: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  point: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  detail: { flexShrink: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  evidenceButton: { flexShrink: 0 },
  evidence: {
    width: "100%",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

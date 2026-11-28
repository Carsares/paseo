import { ChevronDown, ChevronUp } from "lucide-react-native";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useDisclosureHold } from "../disclosure";

const collapsedState = { expanded: false };
const expandedState = { expanded: true };

export function MainHistoryFoldControl({
  count,
  collapsed,
  onToggle,
}: {
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const handlePress = useStableEvent(() => hold(onToggle));
  const label = collapsed
    ? t("topicWorkbench.topicStream.historyFold.expand", { count })
    : t("topicWorkbench.topicStream.historyFold.collapse", { count });

  return (
    <View style={styles.row}>
      <View style={styles.rule} />
      <Button
        variant="outline"
        leftIcon={collapsed ? ChevronDown : ChevronUp}
        accessibilityState={collapsed ? collapsedState : expandedState}
        onPress={handlePress}
        testID="main-history-fold"
      >
        {label}
      </Button>
      <View style={styles.rule} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[3],
  },
  rule: {
    height: StyleSheet.hairlineWidth,
    flex: 1,
    backgroundColor: theme.colors.border,
  },
}));

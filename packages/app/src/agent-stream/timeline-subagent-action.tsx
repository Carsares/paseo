import { Button } from "@/components/ui/button";
import { CONTROL_HEIGHTS, createControlGeometry } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useCallback, type ReactNode } from "react";
import { Network } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import {
  timelineSubagentKey,
  describeTimelineSubagentOptions,
  type TimelineSubagent,
  type TimelineSubagentActionTarget,
} from "./timeline-subagents";

const SubagentIcon = withUnistyles(Network, (theme) => ({ color: theme.colors.foregroundMuted }));

export function TimelineSubagentPrompt({
  children,
  itemId,
  action,
}: {
  children: ReactNode;
  itemId: string;
  action?: TimelineSubagentActionTarget;
}) {
  return (
    <View style={styles.prompt}>
      <View style={styles.actionSlot}>
        {action ? (
          <View style={styles.actionPosition}>
            <TimelineSubagentAction itemId={itemId} action={action} />
          </View>
        ) : null}
      </View>
      <View style={styles.message}>{children}</View>
    </View>
  );
}

function openSubagent({ serverId, agentId }: TimelineSubagent) {
  navigateToAgent({ serverId, agentId, asTab: true });
}

function TimelineSubagentAction({
  itemId,
  action,
}: {
  itemId: string;
  action: TimelineSubagentActionTarget;
}) {
  const { t } = useTranslation();
  const testID = `timeline-open-subagents-${itemId}`;
  const open = useCallback(() => {
    if (action.kind === "open") openSubagent(action.target);
  }, [action]);
  if (action.kind === "open") {
    return (
      <Button
        size="sm"
        variant="ghost"
        leftIcon={Network}
        accessibilityLabel={t("topicWorkbench.topicStream.openSubagent")}
        onPress={open}
        testID={testID}
      />
    );
  }
  return (
    <ChooseTimelineSubagent
      targets={action.targets}
      label={t("topicWorkbench.topicStream.chooseSubagent")}
      testID={testID}
    />
  );
}

function ChooseTimelineSubagent({
  targets,
  label,
  testID,
}: {
  targets: readonly TimelineSubagent[];
  label: string;
  testID: string;
}) {
  const hosts = useHosts();
  const titles = useSessionStore(
    useShallow((state) =>
      targets.map(({ serverId, agentId, title }) => {
        const session = state.sessions[serverId];
        return (
          session?.agents.get(agentId)?.title?.trim() ||
          session?.agentDetails.get(agentId)?.title?.trim() ||
          title?.trim() ||
          agentId
        );
      }),
    ),
  );
  const descriptions = describeTimelineSubagentOptions(
    targets,
    titles,
    new Map(hosts.map(({ serverId, label: name }) => [serverId, name])),
  );
  return (
    <DropdownMenu compactMode="sheet">
      <DropdownMenuTrigger
        accessibilityLabel={label}
        accessibilityRole="button"
        style={styles.trigger}
        testID={testID}
      >
        <SubagentIcon size={16} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" minWidth={200} sheetTitle={label}>
        {targets.map((target, index) => (
          <TimelineSubagentOption
            key={timelineSubagentKey(target)}
            target={target}
            title={titles[index]}
            description={descriptions[index]}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TimelineSubagentOption({
  target,
  title,
  description,
}: {
  target: TimelineSubagent;
  title: string;
  description?: string;
}) {
  const open = useCallback(() => openSubagent(target), [target]);
  return (
    <DropdownMenuItem
      description={description}
      onSelect={open}
      testID={`timeline-open-subagent-${target.agentId}`}
    >
      {title}
    </DropdownMenuItem>
  );
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  return {
    prompt: { flexDirection: "row", gap: theme.spacing[1] },
    message: { flex: 1, minWidth: 0 },
    // Keep the same row geometry before and after a receipt is loaded.
    actionSlot: { width: CONTROL_HEIGHTS.sm, justifyContent: "center" },
    actionPosition: { position: "absolute", start: 0, end: 0 },
    trigger: {
      ...geometry.buttonSm,
      ...geometry.buttonIconOnlySm,
      alignItems: "center",
      justifyContent: "center",
    },
  };
});

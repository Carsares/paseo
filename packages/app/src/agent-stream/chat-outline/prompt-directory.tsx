import { createElement, memo, useCallback, useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ActivePromptSource, ChatOutlinePrompt } from "./model";

const DirectoryChevron = withUnistyles(ChevronDown, (theme) => ({
  color: theme.colors.accentBright,
  size: theme.iconSize.xs,
}));

export interface PromptDirectoryProps {
  prompts: readonly ChatOutlinePrompt[];
  isPromptLoaded?: (seq: number) => boolean;
  onJumpToPrompt: (seq: number) => void;
}

export function PromptDirectory({
  prompts,
  isPromptLoaded,
  activeOrdinal,
  onJumpToPrompt,
}: PromptDirectoryProps & { activeOrdinal: number }) {
  const { t } = useTranslation();
  const count = t("agentStream.promptCount", { ordinal: activeOrdinal, total: prompts.length });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        style={styles.trigger}
        accessibilityLabel={t("agentStream.promptDirectoryLabel", { countLabel: count })}
        testID="prompt-directory-trigger"
      >
        <Text style={styles.count}>{count}</Text>
        <DirectoryChevron />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        testID="prompt-directory-menu"
        side="bottom"
        align="start"
        width={320}
        maxHeight={320}
        scrollable
      >
        <PromptDirectoryItems
          prompts={prompts}
          isPromptLoaded={isPromptLoaded}
          activeOrdinal={activeOrdinal}
          onJumpToPrompt={onJumpToPrompt}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// The menu surface mounts its children only while open.
function PromptDirectoryItems({
  prompts,
  isPromptLoaded,
  activeOrdinal,
  onJumpToPrompt,
}: PromptDirectoryProps & { activeOrdinal: number }) {
  return prompts.toReversed().map((prompt, index) => {
    const ordinal = prompts.length - index;
    return (
      <PromptDirectoryItem
        key={prompt.seq}
        prompt={prompt}
        ordinal={ordinal}
        selected={ordinal === activeOrdinal}
        unloaded={isPromptLoaded?.(prompt.seq) === false}
        onJumpToPrompt={onJumpToPrompt}
      />
    );
  });
}

function PromptDirectoryItem({
  prompt,
  ordinal,
  selected,
  unloaded,
  onJumpToPrompt,
}: {
  prompt: ChatOutlinePrompt;
  ordinal: number;
  selected: boolean;
  unloaded: boolean;
  onJumpToPrompt: (seq: number) => void;
}) {
  const { t } = useTranslation();
  const { seq, preview } = prompt;
  const onSelect = useCallback(() => onJumpToPrompt(seq), [onJumpToPrompt, seq]);
  const status = useMemo(
    () =>
      unloaded
        ? createElement(Text, { style: styles.status }, t("agentStream.promptNotLoaded"))
        : undefined,
    [t, unloaded],
  );
  return (
    <DropdownMenuItem
      testID={`prompt-directory-item-${seq}`}
      selected={selected}
      trailing={status}
      onSelect={onSelect}
    >
      {t("agentStream.promptDirectoryEntry", { ordinal, preview })}
    </DropdownMenuItem>
  );
}

// Subscribe only the matching row when the overlay gives way to the visible prompt.
export const InlinePromptDirectory = memo(function InlinePromptDirectory({
  activePrompt,
  seq,
  prompts,
  ...directory
}: PromptDirectoryProps & { activePrompt: ActivePromptSource; seq: number }) {
  const visible = useSyncExternalStore(activePrompt.subscribe, () => {
    const reading = activePrompt.getReadingState();
    return reading.activeSeq === seq && !reading.isPromptScrolledAbove;
  });
  if (!visible) return null;
  const index = prompts.findIndex((prompt) => prompt.seq === seq);
  if (index < 0) return null;
  return (
    <View style={styles.inline}>
      <PromptDirectory {...directory} prompts={prompts} activeOrdinal={index + 1} />
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 34,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[2],
    backgroundColor: theme.colors.interactionHighlight,
  },
  count: {
    color: theme.colors.accentBright,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  inline: {
    alignItems: "flex-end",
    paddingTop: theme.spacing[1],
  },
}));

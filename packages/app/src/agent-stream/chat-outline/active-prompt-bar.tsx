import { memo, useCallback, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, Undo2 } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { EdgeFade } from "@/components/ui/edge-fade";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { isWeb } from "@/constants/platform";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useStreamTopOverlayInset } from "../top-overlay";
import type { ActivePromptSource } from "./model";
import { PromptDirectory, type PromptDirectoryProps } from "./prompt-directory";

const ThemedChevronUp = withUnistyles(ChevronUp, (theme) => ({
  color: theme.colors.foreground,
  size: theme.iconSize.sm,
}));
const ThemedChevronDown = withUnistyles(ChevronDown, (theme) => ({
  color: theme.colors.foreground,
  size: theme.iconSize.sm,
}));

const ThemedUndo = withUnistyles(Undo2, (theme) => ({
  color: theme.colors.foreground,
  size: theme.iconSize.sm,
}));

const OVERLAY_DATASET = {
  activePromptOverlay: "true",
  ...CHAT_COLUMN_RAIL_DATASET,
};
// On web the prompt bar and the find widget share the same transcript wrapper.
const HIDE_DURING_CHAT_FIND =
  "[data-active-prompt-overlay]:has(~ [data-chat-find-widget]) { display: none; }";

interface ActivePromptBarProps extends PromptDirectoryProps {
  activePrompt: ActivePromptSource;
  contentMaxWidth: number | undefined;
  contentGutters?: { paddingLeft: number; paddingRight: number };
  backdropLeft?: number;
  canReturn?: boolean;
  returnPromptOrdinal?: number | null;
  onReturn?: () => void;
}

export const ActivePromptBar = memo(function ActivePromptBar({
  prompts,
  activePrompt,
  contentMaxWidth,
  contentGutters,
  backdropLeft = 0,
  onJumpToPrompt,
  isPromptLoaded,
  canReturn,
  returnPromptOrdinal,
  onReturn,
}: ActivePromptBarProps) {
  const readingState = useSyncExternalStore(activePrompt.subscribe, activePrompt.getReadingState);
  const topOverlayInset = useStreamTopOverlayInset();
  const { t } = useTranslation();

  const activeIndex = readingState.isPromptScrolledAbove
    ? prompts.findIndex((prompt) => prompt.seq === readingState.activeSeq)
    : -1;
  const currentPrompt = prompts[activeIndex];
  const currentSeq = currentPrompt?.seq;
  const previousSeq = prompts[activeIndex - 1]?.seq;
  const nextSeq = prompts[activeIndex + 1]?.seq;
  const jumpCurrent = useCallback(() => {
    if (currentSeq !== undefined) onJumpToPrompt(currentSeq);
  }, [currentSeq, onJumpToPrompt]);
  const jumpPrevious = useCallback(() => {
    if (previousSeq !== undefined) onJumpToPrompt(previousSeq);
  }, [previousSeq, onJumpToPrompt]);
  const jumpNext = useCallback(() => {
    if (nextSeq !== undefined) onJumpToPrompt(nextSeq);
  }, [nextSeq, onJumpToPrompt]);

  if (!currentPrompt && !canReturn) return null;
  const returnLabel =
    returnPromptOrdinal != null
      ? t("agentStream.returnToPrompt", { ordinal: returnPromptOrdinal })
      : t("agentStream.returnToReadingPosition");

  const overlayStyle = contentGutters
    ? inlineUnistylesStyle({
        top: topOverlayInset,
        paddingLeft: contentGutters.paddingLeft,
        paddingRight: contentGutters.paddingRight,
      })
    : inlineUnistylesStyle({ top: topOverlayInset });
  const backdropOffsetStyle =
    backdropLeft > 0 ? inlineUnistylesStyle({ left: backdropLeft }) : undefined;

  return (
    <View
      pointerEvents="box-none"
      dataSet={isWeb ? OVERLAY_DATASET : undefined}
      style={[styles.overlay, overlayStyle]}
    >
      {isWeb ? <style>{HIDE_DURING_CHAT_FIND}</style> : null}
      {isWeb && currentPrompt ? (
        <>
          <View pointerEvents="none" style={[styles.backdrop, backdropOffsetStyle]} />
          <EdgeFade
            edge="top"
            solidFraction={0}
            backdrop="surface0"
            style={[styles.backdropFade, backdropOffsetStyle]}
          />
        </>
      ) : null}
      {currentPrompt ? (
        <View
          testID="active-prompt-bar"
          style={[styles.card, inlineUnistylesStyle({ maxWidth: contentMaxWidth })]}
        >
          <PromptDirectory
            prompts={prompts}
            isPromptLoaded={isPromptLoaded}
            activeOrdinal={activeIndex + 1}
            onJumpToPrompt={onJumpToPrompt}
          />
          <PressHighlight
            testID="active-prompt-bar-jump-current"
            accessibilityRole="button"
            accessibilityLabel={currentPrompt.preview}
            accessibilityHint={t("agentStream.jumpToCurrentPrompt")}
            style={styles.jump}
            highlightStyle={styles.highlight}
            onPress={jumpCurrent}
          >
            <Text style={styles.preview} numberOfLines={1} ellipsizeMode="tail">
              {currentPrompt.preview}
            </Text>
          </PressHighlight>
          <ToolbarButton
            compact
            testID="active-prompt-bar-prev"
            label={t("agentStream.previousPrompt")}
            disabled={previousSeq === undefined}
            onPress={jumpPrevious}
          >
            <ThemedChevronUp />
          </ToolbarButton>
          <ToolbarButton
            compact
            testID="active-prompt-bar-next"
            label={t("agentStream.nextPrompt")}
            disabled={nextSeq === undefined}
            onPress={jumpNext}
          >
            <ThemedChevronDown />
          </ToolbarButton>
        </View>
      ) : null}
      {canReturn ? (
        <View
          style={[
            styles.returnRail,
            !currentPrompt && styles.returnRailWithoutBar,
            inlineUnistylesStyle({ maxWidth: contentMaxWidth }),
          ]}
          pointerEvents="box-none"
        >
          <PressHighlight
            style={styles.returnPill}
            highlightStyle={styles.highlight}
            accessibilityRole="button"
            accessibilityLabel={t("agentStream.returnToReadingPosition")}
            testID="prompt-directory-return"
            onPress={onReturn}
          >
            <ThemedUndo />
            <Text style={styles.returnLabel}>{returnLabel}</Text>
          </PressHighlight>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  overlay: {
    position: "absolute",
    left: 0,
    right: 0,
    minWidth: 0,
    alignItems: "center",
    paddingTop: theme.spacing[2],
    paddingBottom: isWeb ? theme.spacing[2] : 0,
    paddingHorizontal: theme.spacing[3],
    zIndex: 3,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: theme.colors.surface0,
  },
  backdropFade: {
    position: "absolute",
    top: "100%",
    left: 0,
    right: 0,
    height: theme.spacing[6],
  },
  card: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    minWidth: 0,
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderLeftWidth: 3,
    borderLeftColor: theme.colors.accentBright,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[1],
    ...theme.shadow.sm,
  },
  jump: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  highlight: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  returnRail: {
    width: "100%",
    minWidth: 0,
    alignItems: "flex-end",
    paddingTop: theme.spacing[1],
  },
  returnRailWithoutBar: {
    alignItems: "flex-start",
  },
  returnPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[3],
    minHeight: 34,
    ...theme.shadow.sm,
  },
  returnLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  preview: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    flex: 1,
    minWidth: 0,
  },
}));

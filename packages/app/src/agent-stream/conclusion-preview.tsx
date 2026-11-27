import {
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { EdgeFade } from "@/components/ui/edge-fade";
import { Button } from "@/components/ui/button";
import { useUserMessageExpanded } from "@/components/user-message/expansion-context";
import { FindUserMessageExpansionContext } from "@/components/user-message/quote-expansion-context";
import { isNative, isWeb } from "@/constants/platform";
import { useDisclosureHold } from "./disclosure";

export const CONCLUSION_PREVIEW_HEIGHT = 264;
const CLIPPED_FOR_FIND = { findMessageClipped: "true" };
const EXPANDED = { expanded: true };
const COLLAPSED = { expanded: false };
const BELOW_CONTENT = { triggerEdge: "bottom" } as const;
const clip: ViewStyle = {
  maxHeight: CONCLUSION_PREVIEW_HEIGHT,
  // Yoga must measure the full height of the inner body on native.
  overflow: isNative ? "scroll" : "hidden",
};

export const ConclusionPreview = memo(function ConclusionPreview({
  itemId,
  children,
  hasMore = false,
}: {
  itemId: string;
  children: ReactNode | ((expanded: boolean) => ReactNode);
  hasMore?: boolean;
}) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const { expanded, toggle } = useUserMessageExpanded(`${itemId}:conclusion-preview`);
  const find = useContext(FindUserMessageExpansionContext);
  const expandedForFind = find?.rowId === itemId;
  const clipped = !expanded && !expandedForFind;
  const body = useRef<View>(null);
  const [overflowing, setOverflowing] = useState(false);
  const canExpand = hasMore || overflowing;
  const applyHeight = useCallback((height: number) => {
    if (height > 0) setOverflowing(height > CONCLUSION_PREVIEW_HEIGHT);
  }, []);
  useLayoutEffect(() => {
    if (!isWeb) return;
    const rect = body.current?.getBoundingClientRect();
    if (rect) applyHeight(rect.height);
  }, [applyHeight, children]);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => applyHeight(event.nativeEvent.layout.height),
    [applyHeight],
  );
  const onToggle = useCallback(
    () => hold(toggle, expanded ? BELOW_CONTENT : undefined),
    [expanded, hold, toggle],
  );
  return (
    <>
      <View
        style={clipped && clip}
        dataSet={clipped ? CLIPPED_FOR_FIND : undefined}
        testID="conclusion-preview"
      >
        <View ref={body} onLayout={onLayout}>
          {typeof children === "function" ? children(!clipped) : children}
        </View>
        {canExpand && clipped ? (
          <EdgeFade edge="bottom" solidFraction={0} backdrop="surface0" style={styles.fade} />
        ) : null}
      </View>
      {canExpand && !expandedForFind ? (
        <Button
          variant="ghost"
          size="sm"
          style={styles.toggle}
          accessibilityState={expanded ? EXPANDED : COLLAPSED}
          onPress={onToggle}
          testID="conclusion-preview-toggle"
        >
          {expanded
            ? t("turnSummary.showLess")
            : t("agentStream.source.actions.expandFull", { defaultValue: "Expand full text" })}
        </Button>
      ) : null}
    </>
  );
});

const styles = StyleSheet.create((theme) => ({
  fade: { position: "absolute", left: 0, right: 0, bottom: 0, height: 48 },
  toggle: { alignSelf: "flex-start", marginTop: theme.spacing[1] },
}));

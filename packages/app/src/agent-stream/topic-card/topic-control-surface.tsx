import { useCallback, useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo, View, useWindowDimensions } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, SheetHeaderView } from "@/components/adaptive-modal-sheet";
import { DismissBackdrop } from "@/components/ui/dismiss-backdrop";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";

export function focusTopicControl(node: View | null) {
  if (!node) return;
  if (isWeb) {
    if (node instanceof HTMLElement && node.isConnected) node.focus({ preventScroll: true });
  } else {
    AccessibilityInfo.sendAccessibilityEvent(node, "focus");
  }
}

export function useTopicControlCompactLayout() {
  const compact = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  return compact || (isWeb && width > 0 && width < 600);
}

interface SurfaceProps {
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  drawer?: boolean;
  testID?: string;
  initialFocusRef?: RefObject<View | null>;
  restoreFocusRef?: RefObject<View | null>;
}

export function TopicControlSurface(props: SurfaceProps) {
  const { title, close, children, footer, testID, initialFocusRef } = props;
  const header = useMemo(() => ({ title }), [title]);
  const focusedNativeTarget = useRef<View | null>(null);
  const focusNativeTarget = useCallback(() => {
    const target = initialFocusRef?.current ?? null;
    if (target === focusedNativeTarget.current) return;
    focusedNativeTarget.current = target;
    focusTopicControl(target);
  }, [initialFocusRef]);
  if (isWeb) return <WebTopicControlSurface {...props} header={header} />;
  return (
    <AdaptiveModalSheet visible onClose={close} header={header} testID={testID} footer={footer}>
      <View onLayout={focusNativeTarget}>{children}</View>
    </AdaptiveModalSheet>
  );
}

function WebTopicControlSurface({
  header,
  title,
  close,
  children,
  footer,
  drawer,
  testID,
  initialFocusRef,
  restoreFocusRef,
}: SurfaceProps & { header: { title: string } }) {
  const { t } = useTranslation();
  const compact = useTopicControlCompactLayout();
  const layer = useGlobalOverlayLayer("modal", true);
  useDismissibleOverlay(true, close);
  const onKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      close();
      return true;
    },
    [close],
  );
  const register = useOverlayRegistration({
    keys: ["Escape"],
    active: true,
    layer,
    onKeyDown,
    restoreFocusRef,
  });
  useEffect(() => {
    if (!initialFocusRef) return;
    const frame = requestAnimationFrame(() => focusTopicControl(initialFocusRef.current));
    return () => cancelAnimationFrame(frame);
  }, [initialFocusRef, title]);

  return createPortal(
    <OverlayLayerProvider layer={layer}>
      <View
        style={[
          styles.backdrop,
          drawer && styles.drawerBackdrop,
          compact && styles.compactBackdrop,
          { zIndex: layer },
        ]}
      >
        <DismissBackdrop label={t("common.actions.dismiss")} onPress={close} />
        <View
          ref={register}
          tabIndex={-1}
          role="dialog"
          aria-modal
          aria-label={title}
          testID={testID}
          style={[
            styles.panel,
            drawer && styles.drawer,
            compact && styles.compactPanel,
            compact && drawer && styles.compactDrawer,
          ]}
        >
          <SheetHeaderView header={header} onClose={close} />
          <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
            <View style={compact ? styles.compactBody : styles.body}>{children}</View>
          </ScrollView>
          {footer ? <View style={styles.footer}>{footer}</View> : null}
        </View>
      </View>
    </OverlayLayerProvider>,
    getOverlayRoot(),
  );
}

const styles = StyleSheet.create((theme) => ({
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.35)",
    pointerEvents: "auto",
  },
  drawerBackdrop: {
    alignItems: "flex-end",
  },
  compactBackdrop: {
    alignItems: "center",
    justifyContent: "flex-end",
  },
  panel: {
    width: "100%",
    maxWidth: 480,
    maxHeight: "90%",
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    borderTopLeftRadius: theme.borderRadius.lg,
    borderTopRightRadius: theme.borderRadius.lg,
    borderBottomLeftRadius: theme.borderRadius.lg,
    borderBottomRightRadius: theme.borderRadius.lg,
  },
  drawer: {
    height: "100%",
    maxHeight: "100%",
    borderTopRightRadius: 0,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  },
  compactPanel: {
    borderTopRightRadius: theme.borderRadius.lg,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  },
  compactDrawer: { height: "75%", maxHeight: "90%" },
  scroll: { flexGrow: 0, flexShrink: 1 },
  body: { padding: theme.spacing[6] },
  compactBody: { padding: theme.spacing[4] },
  footer: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[4],
  },
}));

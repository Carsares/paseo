import { ComposerDockBackground } from "@/composer/dock";
import { useMemo, type ComponentProps, type ComponentPropsWithRef, type ReactNode } from "react";
import type { LayoutChangeEvent } from "react-native";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  HEADER_INNER_HEIGHT,
  HEADER_INNER_HEIGHT_MOBILE,
  HEADER_TOP_PADDING_MOBILE,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { WindowChromeSafeArea } from "@/utils/desktop-window";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import type { Theme } from "@/styles/theme";

type ScreenHeaderRowProps = Omit<
  ComponentProps<typeof WindowChromeSafeArea>,
  "style" | "placement"
> &
  Pick<ComponentPropsWithRef<typeof View>, "ref"> & { rowStyle: StyleProp<ViewStyle> };

// Keep the style array on the native row so the theme wrapper only maps padding.
function ScreenHeaderRow({ rowStyle, ...props }: ScreenHeaderRowProps) {
  return <WindowChromeSafeArea {...props} placement="inline" style={rowStyle} />;
}

const ThemedScreenHeaderRow = withUnistyles(ScreenHeaderRow);
const compactRowPadding = (theme: Theme) => ({ horizontalPadding: theme.spacing[2] });
const wideRowPadding = (theme: Theme) => ({ horizontalPadding: theme.spacing[3] });

interface ScreenHeaderProps {
  left?: ReactNode;
  right?: ReactNode;
  leftStyle?: StyleProp<ViewStyle>;
  rightStyle?: StyleProp<ViewStyle>;
  borderless?: boolean;
  testID?: string;
  onRowLayout?: (event: LayoutChangeEvent) => void;
  rowHeight?: number;
}

/**
 * Shared frame for the home/back headers so we only maintain padding, border,
 * and safe-area logic in one place.
 */
export function ScreenHeader({
  left,
  right,
  leftStyle,
  rightStyle,
  borderless,
  testID,
  onRowLayout,
  rowHeight,
}: ScreenHeaderProps) {
  const insets = useSafeAreaInsets();
  const isMobile = useIsCompactFormFactor();
  // Only add extra padding on mobile for better touch targets; on desktop, only use safe area insets
  const topPadding = isMobile ? HEADER_TOP_PADDING_MOBILE : 0;

  const innerStyle = useMemo(
    () => [styles.inner, { paddingTop: insets.top + topPadding }],
    [insets.top, topPadding],
  );
  const rowStyle = useMemo(
    () => [
      styles.row,
      borderless && styles.borderless,
      rowHeight === undefined ? null : { height: rowHeight },
    ],
    [borderless, rowHeight],
  );
  const leftCombinedStyle = useMemo(() => [styles.left, leftStyle], [leftStyle]);
  const rightCombinedStyle = useMemo(() => [styles.right, rightStyle], [rightStyle]);

  return (
    <ComposerDockBackground style={styles.header} testID="composer-dock-header">
      <View style={innerStyle} testID={testID}>
        <ThemedScreenHeaderRow
          uniProps={isMobile ? compactRowPadding : wideRowPadding}
          onLayout={onRowLayout}
          rowStyle={rowStyle}
        >
          <TitlebarDragRegion />
          <View style={leftCombinedStyle}>{left}</View>
          <View style={rightCombinedStyle}>{right}</View>
        </ThemedScreenHeaderRow>
      </View>
    </ComposerDockBackground>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    backgroundColor: theme.colors.surface0,
  },
  inner: {},
  row: {
    position: "relative",
    height: {
      xs: HEADER_INNER_HEIGHT_MOBILE,
      md: HEADER_INNER_HEIGHT,
    },
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    userSelect: "none",
  },
  left: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  right: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  borderless: {
    borderBottomColor: "transparent",
  },
}));

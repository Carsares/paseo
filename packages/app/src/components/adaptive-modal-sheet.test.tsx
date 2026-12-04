/**
 * @vitest-environment jsdom
 */
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Text } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdaptiveModalSheet,
  SheetBottomInset,
  type NativeSheetStageBounds,
} from "./adaptive-modal-sheet";

const { isolatedModalState } = vi.hoisted(() => ({
  isolatedModalState: {
    lastProps: null as Record<string, unknown> | null,
  },
}));

vi.mock("@/constants/platform", () => ({
  isWeb: false,
  isNative: true,
}));

vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => true,
}));

vi.mock("@/components/ui/isolated-bottom-sheet-modal", async () => {
  const ReactModule = await import("react");
  const IsolatedBottomSheetModal = ReactModule.forwardRef<unknown, Record<string, unknown>>(
    (props, _ref) => {
      isolatedModalState.lastProps = props;
      const children = props.children as React.ReactNode;
      const contextBridge = props.contextBridge as
        | ((content: React.ReactNode) => React.ReactNode)
        | null
        | undefined;
      return ReactModule.createElement(
        "div",
        { "data-testid": "mock-isolated-bottom-sheet-modal" },
        contextBridge ? contextBridge(children) : children,
      );
    },
  );
  return {
    IsolatedBottomSheetModal,
    SheetVisibleFrame: ({ children }: { children: React.ReactNode }) =>
      ReactModule.createElement("div", { "data-testid": "mock-sheet-visible-frame" }, children),
    useIsolatedBottomSheetVisibility: () => ({
      sheetRef: () => {},
      handleSheetChange: () => {},
      handleSheetDismiss: () => {},
    }),
  };
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  isolatedModalState.lastProps = null;
});

const SCREEN_INSETS = { top: 24, right: 0, bottom: 34, left: 0 };
const COMPACT_FLOATED_BOUNDS: NativeSheetStageBounds = {
  topInset: 59,
  bottomInset: 247,
  compact: true,
  compactPanelHeight: 464,
  safeAreaBottom: 34,
};
const COMPACT_BOTTOM_BOUNDS: NativeSheetStageBounds = {
  topInset: 59,
  bottomInset: 0,
  compact: true,
  compactPanelHeight: null,
  safeAreaBottom: 34,
};
const NO_BOTTOM_PADDING = { paddingBottom: 0 };
const TABLET_RIGHT_BOUNDS: NativeSheetStageBounds = {
  topInset: 24,
  bottomInset: 184,
  compact: false,
  compactPanelHeight: null,
  safeAreaBottom: 20,
};
const NOOP = () => {};

function BottomInsetProbe() {
  return <Text testID="content-bottom-inset">{String(useSafeAreaInsets().bottom)}</Text>;
}

describe("SheetBottomInset", () => {
  it("pads the bottom inset once and leaves none for its content", () => {
    render(
      <SafeAreaInsetsContext.Provider value={SCREEN_INSETS}>
        <SheetBottomInset testID="sheet-body">
          <BottomInsetProbe />
        </SheetBottomInset>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(screen.getByTestId("sheet-body").style.paddingBottom).toBe("34px");
    // Content that pads the inset itself, like the composer dock, must not pad it again.
    expect(screen.getByTestId("content-bottom-inset").textContent).toBe("0");
  });
});

describe("AdaptiveModalSheet nativeStageBounds", () => {
  it("keeps default compact bottom-sheet presentation untouched when nativeStageBounds is omitted", () => {
    render(
      <SafeAreaInsetsContext.Provider value={SCREEN_INSETS}>
        <AdaptiveModalSheet visible onClose={NOOP} testID="default-sheet">
          <Text>Default content</Text>
        </AdaptiveModalSheet>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(isolatedModalState.lastProps?.snapPoints).toEqual(["65%", "90%"]);
    expect(isolatedModalState.lastProps?.enablePanDownToClose).toBe(true);
    expect(screen.queryByTestId("default-sheet-stage")).toBeNull();
  });

  it("bounds native compact and tablet drawers strictly within top/bottom stage insets above the task bar", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <SafeAreaInsetsContext.Provider value={SCREEN_INSETS}>
        <AdaptiveModalSheet
          visible
          onClose={onClose}
          showCloseButton={false}
          scrollable={false}
          nativeStageBounds={COMPACT_FLOATED_BOUNDS}
          testID="bounded-drawer"
        >
          <Text>Directory content</Text>
        </AdaptiveModalSheet>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(isolatedModalState.lastProps?.snapPoints).toEqual(["100%"]);
    expect(isolatedModalState.lastProps?.handleComponent).toBeNull();
    expect(isolatedModalState.lastProps?.enablePanDownToClose).toBe(false);

    const stage = screen.getByTestId("bounded-drawer-stage");
    const panel = screen.getByTestId("bounded-drawer");
    expect(stage.style.top).toBe("59px");
    expect(stage.style.bottom).toBe("247px");
    expect(panel.style.height).toBe("464px");
    // Floated above task bar: do not double-pad home indicator inside the floated drawer.
    expect(panel.style.paddingBottom).not.toBe("34px");

    // Tapping the dismiss backdrop behind the bounded stage invokes onClose.
    fireEvent.click(screen.getByLabelText("common.actions.dismiss"));
    expect(onClose).toHaveBeenCalledTimes(1);

    // When bottomInset is 0 (no task bar / composer), apply safe-area bottom inset on compact.
    rerender(
      <SafeAreaInsetsContext.Provider value={SCREEN_INSETS}>
        <AdaptiveModalSheet
          visible
          onClose={onClose}
          showCloseButton={false}
          scrollable={false}
          nativeStageBounds={COMPACT_BOTTOM_BOUNDS}
          contentStyle={NO_BOTTOM_PADDING}
          testID="bounded-drawer"
        >
          <Text>Directory content</Text>
        </AdaptiveModalSheet>
      </SafeAreaInsetsContext.Provider>,
    );
    expect(screen.getByTestId("bounded-drawer-stage").style.bottom).toBe("0px");
    expect(screen.getByTestId("bounded-drawer").style.paddingBottom).toBe("34px");

    // Tablet right-side bounded drawer: respects status bar top inset & task bar bottom inset.
    rerender(
      <SafeAreaInsetsContext.Provider value={SCREEN_INSETS}>
        <AdaptiveModalSheet
          visible
          onClose={onClose}
          showCloseButton={false}
          scrollable={false}
          nativeStageBounds={TABLET_RIGHT_BOUNDS}
          testID="bounded-drawer"
        >
          <Text>Directory content</Text>
        </AdaptiveModalSheet>
      </SafeAreaInsetsContext.Provider>,
    );
    expect(screen.getByTestId("bounded-drawer-stage").style.top).toBe("24px");
    expect(screen.getByTestId("bounded-drawer-stage").style.bottom).toBe("184px");
  });
});

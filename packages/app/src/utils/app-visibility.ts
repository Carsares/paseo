import { AppState, Platform } from "react-native";
import { isNative } from "@/constants/platform";

interface AppVisibilityInput {
  appState: string;
  native: boolean;
  documentVisible: boolean;
}

interface ActiveAppVisibilityInput extends AppVisibilityInput {
  windowFocused: boolean;
}

export interface ActiveAppFocusInput extends ActiveAppVisibilityInput {
  nativeWindowFocused: boolean;
}

export function isAppVisible(input: AppVisibilityInput): boolean {
  return input.appState === "active" && (input.native || input.documentVisible);
}

export function isAppActivelyVisible(input: ActiveAppVisibilityInput): boolean {
  return isAppVisible(input) && (input.native || input.windowFocused);
}

/**
 * Stricter active-focus predicate scoped to interactive surfaces (e.g., report drawers and
 * animated jumps) that must react to Android foreground `AppState` "blur"/"focus" transitions
 * without altering global `isAppVisible` / `isAppActivelyVisible` semantics for other features.
 */
export function isAppActivelyFocused(input: ActiveAppFocusInput): boolean {
  return isAppVisible(input) && (input.native ? input.nativeWindowFocused : input.windowFocused);
}

function getDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function getWindowFocused(): boolean {
  return (
    typeof document === "undefined" ||
    typeof document.hasFocus !== "function" ||
    document.hasFocus()
  );
}

export function getIsAppVisible(appState: string = AppState.currentState): boolean {
  return isAppVisible({
    appState,
    native: isNative,
    documentVisible: getDocumentVisible(),
  });
}

export function getIsAppActivelyVisible(appState: string = AppState.currentState): boolean {
  return isAppActivelyVisible({
    appState,
    native: isNative,
    documentVisible: getDocumentVisible(),
    windowFocused: getWindowFocused(),
  });
}

export interface AppStateFocusAdapter {
  readonly currentState: string;
  addEventListener: (
    type: "change" | "focus" | "blur",
    listener: (nextState?: string) => void,
  ) => { remove: () => void };
}

export interface AppActiveFocusChannelOptions {
  appState: AppStateFocusAdapter;
  native: boolean;
  /** True on Android where AppState emits separate "focus"/"blur" events alongside "change". */
  android?: boolean;
  getDocumentVisible: () => boolean;
  getWindowFocused: () => boolean;
  subscribeWeb?: (handlers: {
    onBlur: () => void;
    onFocus: () => void;
    onVisibilityChange: () => void;
  }) => () => void;
}

export interface AppActiveFocusChannel {
  getFocused: () => boolean;
  subscribe: (listener: (focused: boolean) => void) => () => void;
  dispose: () => void;
}

export function createAppActiveFocusChannel(
  options: AppActiveFocusChannelOptions,
): AppActiveFocusChannel {
  const tracksNativeWindowFocus = options.native && (options.android ?? true);
  // Never assume "active" when AppState.currentState is empty/unknown on initial mount.
  let currentAppState = options.appState.currentState ?? "";
  let nativeBlurred = false;
  let webBlurredOverride = false;
  const listeners = new Set<(focused: boolean) => void>();

  const computeFocused = (): boolean =>
    isAppActivelyFocused({
      appState: currentAppState,
      native: options.native,
      documentVisible: options.getDocumentVisible(),
      windowFocused: !webBlurredOverride && options.getWindowFocused(),
      nativeWindowFocused:
        currentAppState === "active" && (!tracksNativeWindowFocus || !nativeBlurred),
    });

  let lastNotified = computeFocused();

  const notifyIfChanged = () => {
    const next = computeFocused();
    if (next === lastNotified) return;
    lastNotified = next;
    for (const listener of listeners) {
      listener(next);
    }
  };

  const subs: { remove: () => void }[] = [];
  if (typeof options.appState.addEventListener === "function") {
    subs.push(
      options.appState.addEventListener("change", (nextState) => {
        currentAppState = nextState ?? options.appState.currentState ?? "";
        // On Android, an AppState "active" change MUST NOT overwrite an already-received "blur";
        // only an explicit "focus" event restores window focus. iOS relies solely on "change".
        notifyIfChanged();
      }),
    );
    if (tracksNativeWindowFocus) {
      subs.push(
        options.appState.addEventListener("blur", () => {
          nativeBlurred = true;
          notifyIfChanged();
        }),
      );
      subs.push(
        options.appState.addEventListener("focus", () => {
          currentAppState = options.appState.currentState ?? currentAppState;
          nativeBlurred = false;
          notifyIfChanged();
        }),
      );
    }
  }

  const unsubscribeWeb =
    !options.native && options.subscribeWeb
      ? options.subscribeWeb({
          onBlur: () => {
            webBlurredOverride = true;
            notifyIfChanged();
          },
          onFocus: () => {
            webBlurredOverride = false;
            notifyIfChanged();
          },
          onVisibilityChange: () => {
            notifyIfChanged();
          },
        })
      : null;

  return {
    getFocused: () => computeFocused(),
    subscribe: (listener) => {
      if (listeners.size === 0) {
        lastNotified = computeFocused();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      for (const sub of subs) sub.remove();
      subs.length = 0;
      unsubscribeWeb?.();
      listeners.clear();
    },
  };
}

let defaultAppActiveFocusChannel: AppActiveFocusChannel | null = null;

function getDefaultAppActiveFocusChannel(): AppActiveFocusChannel {
  if (!defaultAppActiveFocusChannel) {
    defaultAppActiveFocusChannel = createAppActiveFocusChannel({
      appState: AppState as unknown as AppStateFocusAdapter,
      native: isNative,
      android: Platform.OS === "android",
      getDocumentVisible,
      getWindowFocused,
      subscribeWeb:
        typeof window !== "undefined" && typeof document !== "undefined"
          ? ({ onBlur, onFocus, onVisibilityChange }) => {
              window.addEventListener("blur", onBlur);
              window.addEventListener("focus", onFocus);
              document.addEventListener("visibilitychange", onVisibilityChange);
              return () => {
                window.removeEventListener("blur", onBlur);
                window.removeEventListener("focus", onFocus);
                document.removeEventListener("visibilitychange", onVisibilityChange);
              };
            }
          : undefined,
    });
  }
  return defaultAppActiveFocusChannel;
}

// Start tracking active focus eagerly at module load so blur transitions before first mount
// are never missed by drawers or jump controllers.
if (typeof AppState?.addEventListener === "function" || typeof window !== "undefined") {
  getDefaultAppActiveFocusChannel();
}

export function getIsAppActivelyFocused(): boolean {
  return getDefaultAppActiveFocusChannel().getFocused();
}

export function subscribeAppActiveFocus(listener: (focused: boolean) => void): () => void {
  return getDefaultAppActiveFocusChannel().subscribe(listener);
}

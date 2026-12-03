import { expect, test } from "vitest";
import {
  type AppStateFocusAdapter,
  createAppActiveFocusChannel,
  isAppActivelyFocused,
  isAppActivelyVisible,
  isAppVisible,
} from "./app-visibility";

test("a visible desktop app remains visible when another window has focus", () => {
  const input = {
    appState: "active",
    native: false,
    documentVisible: true,
    windowFocused: false,
  };

  expect(isAppVisible(input)).toBe(true);
  expect(isAppActivelyVisible(input)).toBe(false);
});

test("a hidden desktop page is neither visible nor actively visible", () => {
  const input = {
    appState: "active",
    native: false,
    documentVisible: false,
    windowFocused: true,
  };

  expect(isAppVisible(input)).toBe(false);
  expect(isAppActivelyVisible(input)).toBe(false);
});

test("Android foreground AppState blur/focus flips active focus without altering global isAppVisible/isAppActivelyVisible", () => {
  const listeners = new Map<string, Set<(nextState?: string) => void>>();
  let currentState = "active";
  const adapter: AppStateFocusAdapter = {
    get currentState() {
      return currentState;
    },
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
      return {
        remove: () => {
          set?.delete(listener);
        },
      };
    },
  };
  const emit = (type: "change" | "blur" | "focus", state?: string) => {
    if (type === "change" && state) currentState = state;
    for (const listener of listeners.get(type) ?? []) {
      listener(state);
    }
  };

  const channel = createAppActiveFocusChannel({
    appState: adapter,
    native: true,
    getDocumentVisible: () => true,
    getWindowFocused: () => true,
  });

  const observed: boolean[] = [];
  const unsubscribe = channel.subscribe((focused) => observed.push(focused));

  expect(channel.getFocused()).toBe(true);
  // Global visibility semantics remain unchanged for native foreground active state.
  expect(
    isAppActivelyVisible({
      appState: "active",
      native: true,
      documentVisible: true,
      windowFocused: false,
    }),
  ).toBe(true);
  expect(
    isAppActivelyFocused({
      appState: "active",
      native: true,
      documentVisible: true,
      windowFocused: true,
      nativeWindowFocused: false,
    }),
  ).toBe(false);

  // Android split-screen / system dialog blur while AppState.currentState stays "active".
  emit("blur");
  expect(channel.getFocused()).toBe(false);
  expect(observed).toEqual([false]);

  // Refocus in foreground restores active focus.
  emit("focus");
  expect(channel.getFocused()).toBe(true);
  expect(observed).toEqual([false, true]);

  // Backgrounding clears focus; spurious focus while backgrounded must NOT report focused.
  emit("change", "background");
  expect(channel.getFocused()).toBe(false);
  emit("focus");
  expect(channel.getFocused()).toBe(false);
  expect(observed).toEqual([false, true, false]);

  // Returning to active restores focus when no Android blur is pending.
  emit("change", "active");
  expect(channel.getFocused()).toBe(true);
  expect(observed).toEqual([false, true, false, true]);

  // Android "active" change MUST NOT overwrite an already-received "blur" (even across background->active).
  emit("blur");
  expect(channel.getFocused()).toBe(false);
  emit("change", "active");
  expect(channel.getFocused()).toBe(false);
  emit("change", "background");
  emit("change", "active");
  expect(channel.getFocused()).toBe(false);
  expect(observed).toEqual([false, true, false, true, false]);

  // Only an explicit "focus" event while active restores focus on Android.
  emit("focus");
  expect(channel.getFocused()).toBe(true);
  expect(observed).toEqual([false, true, false, true, false, true]);

  unsubscribe();
  channel.dispose();
  emit("blur");
  expect(observed).toEqual([false, true, false, true, false, true]);
});

test("initial mount never assumes focused on empty/unknown AppState or unfocused Web, and iOS follows change transitions", () => {
  const makeAdapter = (initialState: string) => {
    const listeners = new Map<string, Set<(nextState?: string) => void>>();
    let currentState = initialState;
    const adapter: AppStateFocusAdapter = {
      get currentState() {
        return currentState;
      },
      addEventListener(type, listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
        return {
          remove: () => {
            set?.delete(listener);
          },
        };
      },
    };
    const emit = (type: "change" | "blur" | "focus", state?: string) => {
      if (type === "change" && state !== undefined) currentState = state;
      for (const listener of listeners.get(type) ?? []) {
        listener(state);
      }
    };
    return { adapter, emit };
  };

  // Empty/unknown initial AppState on Android does NOT assume focused.
  {
    const { adapter, emit } = makeAdapter("");
    const channel = createAppActiveFocusChannel({
      appState: adapter,
      native: true,
      android: true,
      getDocumentVisible: () => true,
      getWindowFocused: () => true,
    });
    expect(channel.getFocused()).toBe(false);
    emit("change", "active");
    expect(channel.getFocused()).toBe(true);
    channel.dispose();
  }

  // Unfocused Web window on initial mount starts unfocused without waiting for a blur event.
  {
    const { adapter } = makeAdapter("active");
    let focused = false;
    let handlers: {
      onBlur: () => void;
      onFocus: () => void;
      onVisibilityChange: () => void;
    } | null = null;
    const channel = createAppActiveFocusChannel({
      appState: adapter,
      native: false,
      getDocumentVisible: () => true,
      getWindowFocused: () => focused,
      subscribeWeb: (next) => {
        handlers = next;
        return () => {
          handlers = null;
        };
      },
    });
    expect(channel.getFocused()).toBe(false);
    focused = true;
    handlers!.onFocus();
    expect(channel.getFocused()).toBe(true);
    channel.dispose();
  }

  // iOS (native without Android blur/focus events) tracks AppState "change" transitions cleanly.
  {
    const { adapter, emit } = makeAdapter("unknown");
    const channel = createAppActiveFocusChannel({
      appState: adapter,
      native: true,
      android: false,
      getDocumentVisible: () => true,
      getWindowFocused: () => true,
    });
    expect(channel.getFocused()).toBe(false);
    emit("change", "active");
    expect(channel.getFocused()).toBe(true);
    emit("change", "inactive");
    expect(channel.getFocused()).toBe(false);
    emit("change", "active");
    expect(channel.getFocused()).toBe(true);
    channel.dispose();
  }
});

test("web active focus channel reacts immediately to blur even before document.hasFocus updates", () => {
  const adapter: AppStateFocusAdapter = {
    currentState: "active",
    addEventListener: () => ({ remove: () => {} }),
  };
  let webHandlers: {
    onBlur: () => void;
    onFocus: () => void;
    onVisibilityChange: () => void;
  } | null = null;
  let documentVisible = true;
  let windowFocused = true;

  const channel = createAppActiveFocusChannel({
    appState: adapter,
    native: false,
    getDocumentVisible: () => documentVisible,
    getWindowFocused: () => windowFocused,
    subscribeWeb: (handlers) => {
      webHandlers = handlers;
      return () => {
        webHandlers = null;
      };
    },
  });

  const observed: boolean[] = [];
  channel.subscribe((focused) => observed.push(focused));

  // Even when document.hasFocus() has not flipped yet, blur immediately reports unfocused.
  webHandlers!.onBlur();
  expect(channel.getFocused()).toBe(false);
  expect(observed).toEqual([false]);

  // Returning focus restores active focus when document is visible and focused.
  webHandlers!.onFocus();
  expect(channel.getFocused()).toBe(true);
  expect(observed).toEqual([false, true]);

  // Hidden tab drops active focus and recovers on visible.
  documentVisible = false;
  webHandlers!.onVisibilityChange();
  expect(channel.getFocused()).toBe(false);
  documentVisible = true;
  windowFocused = false;
  webHandlers!.onVisibilityChange();
  expect(channel.getFocused()).toBe(false);
  windowFocused = true;
  webHandlers!.onFocus();
  expect(channel.getFocused()).toBe(true);
  expect(observed).toEqual([false, true, false, true]);

  channel.dispose();
});

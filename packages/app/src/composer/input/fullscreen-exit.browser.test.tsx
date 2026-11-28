import React, { useMemo, useRef, useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent, type Locator } from "vitest/browser";
import type { ComposerAttachment } from "@/attachments/types";
import type { ToastApi } from "@/components/toast-host";
import { Button } from "@/components/ui/button";
import { toolbarSlot } from "@/components/ui/control-geometry";
import { BurstToggle } from "@/composer/burst/tray";
import { ComposerEditingSession } from "@/composer/editing-session";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { MessagePayload, TextReplacement } from "@/composer/types";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { dispatchTopOverlayKeyDown } from "@/keyboard";
import { MessageInput, type AttachmentMenuItem, type MessageInputRef } from "./input";
import { useComposerFullscreenExit } from "./fullscreen-exit";

// The browser suite's Unistyles substitute does not expose an active breakpoint.
vi.mock("@/constants/layout", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...original,
    useIsCompactFormFactor: () => window.innerWidth < 600,
  };
});

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("the native entry claims Escape until fullscreen closes", () => {
  let exits = 0;
  function Harness({ active }: { active: boolean }) {
    useComposerFullscreenExit(active, () => exits++);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<Harness active />));
    expect(dispatchTopOverlayKeyDown(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(true);
    expect(exits).toBe(1);
    flushSync(() => root.render(<Harness active={false} />));
    expect(dispatchTopOverlayKeyDown(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
    expect(exits).toBe(1);
  } finally {
    root.unmount();
    container.remove();
  }
});

interface BurstInputHarnessProps {
  stop?: () => void;
  queue?: (payload: MessagePayload) => boolean | void;
  send: (payload: MessagePayload) => void;
  attachments?: ComposerAttachment[];
  blocked?: boolean;
  editingSession?: ComposerEditingSession;
  withLeadingControls?: boolean;
}

function noop() {}

const toast: ToastApi = { error: noop, show: () => noop, copied: noop };
const emptyAttachments: ComposerAttachment[] = [];
const attachmentMenuItems: AttachmentMenuItem[] = [];
const textReplacement: TextReplacement = { kind: "initial", key: "burst-input-test", text: "" };
const styles = StyleSheet.create({
  leadingControls: { width: 120 },
  toolbarSlot: { ...toolbarSlot(), padding: 0 },
});
const testLeadingControls = <View style={styles.leadingControls} />;
const testContextMeter = <View style={styles.toolbarSlot} testID="context-meter-slot" />;

function BurstInputHarness({
  stop,
  queue,
  send,
  attachments = emptyAttachments,
  blocked,
  editingSession,
  withLeadingControls = false,
}: BurstInputHarnessProps) {
  const editor = useRef<MessageInputRef>(null);
  const [parts, setParts] = useState<MessagePayload[]>([]);
  const [burstEnabled, setBurstEnabled] = useState(true);
  const tailAttachments = parts.length === 0 ? attachments : emptyAttachments;
  const burst = useMemo(
    () => ({
      segmentCount: parts.length,
      compact: window.innerWidth < 600,
      onStage: (text: string) => {
        setParts((previous) => [...previous, { text, attachments: tailAttachments, cwd: "/" }]);
        editor.current?.replaceText("");
      },
    }),
    [parts.length, tailAttachments],
  );
  const activeAction = useMemo(
    () =>
      stop && (
        <Button
          accessibilityLabel="Stop agent"
          size="sm"
          style={styles.toolbarSlot}
          onPress={stop}
        />
      ),
    [stop],
  );
  const burstToggle = useMemo(
    () => (
      <BurstToggle
        enabled={burstEnabled}
        disabled={Boolean(blocked)}
        onChange={setBurstEnabled}
        segmentCount={parts.length}
      />
    ),
    [blocked, burstEnabled, parts.length],
  );
  return (
    <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget={false}>
      <MessageInput
        ref={editor}
        editingSession={editingSession}
        value=""
        onChangeText={noop}
        onSubmit={send}
        burst={burstEnabled ? burst : undefined}
        burstToggle={burstToggle}
        leftContent={withLeadingControls ? testLeadingControls : null}
        beforeVoiceContent={withLeadingControls ? testContextMeter : null}
        activeActionContent={activeAction}
        isAgentRunning={Boolean(stop)}
        defaultSendBehavior={queue ? "queue" : "interrupt"}
        sendShortcut="mod-enter"
        onQueue={queue}
        isSubmitDisabled={blocked}
        attachments={tailAttachments}
        attachmentMenuItems={attachmentMenuItems}
        cwd="/"
        client={null}
        textReplacement={textReplacement}
      />
      <output aria-label="Stored parts">
        {parts.map((part) => part.text).join("\n")}
        {parts
          .flatMap((part) => part.attachments)
          .map((attachment) => {
            if (attachment.kind === "workspace_file") return attachment.path;
            return attachment.kind;
          })}
      </output>
    </ComposerKeyboardScopeProvider>
  );
}

function mountBurstInput(props: BurstInputHarnessProps) {
  const queryClient = new QueryClient();
  function tree(input: BurstInputHarnessProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <PortalProvider>
            <I18nextProvider i18n={i18n}>
              <BurstInputHarness {...input} />
            </I18nextProvider>
          </PortalProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    );
  }
  const view = render(tree(props));
  return (input: BurstInputHarnessProps) => view.rerender(tree(input));
}

it("keeps desktop Stop reachable with a staged part and a running queue action", async () => {
  await page.viewport(1024, 768);
  const stop = vi.fn();
  const queue = vi.fn();
  const send = vi.fn();
  mountBurstInput({ stop, queue, send });
  const editor = page.getByRole("textbox", { name: "Message agent..." });
  const stopButton = page.getByRole("button", { name: "Stop agent" });
  await expect.element(stopButton).toBeVisible();
  await editor.fill("first part");
  await userEvent.keyboard("{Enter}");
  await expect.element(editor).toHaveValue("");
  const sendButton = page.getByRole("button", { name: "Send 1 part" });
  await expect.element(sendButton).toBeVisible();
  await stopButton.click();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(queue).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  await editor.fill("second part");
  await page.getByRole("button", { name: "Send 2 parts" }).click();
  expect(queue).toHaveBeenCalledExactlyOnceWith({ text: "second part", attachments: [], cwd: "/" });
  expect(send).not.toHaveBeenCalled();
  await expect.element(stopButton).toBeVisible();

  await editor.fill("third part");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(queue).toHaveBeenNthCalledWith(2, { text: "third part", attachments: [], cwd: "/" });
  expect(send).not.toHaveBeenCalled();
});

it("keeps desktop Stop and Send available after entering fullscreen", async () => {
  await page.viewport(1024, 768);
  const stop = vi.fn();
  const send = vi.fn();
  const editingSession = new ComposerEditingSession();
  mountBurstInput({ stop, send, editingSession });
  const editor = page.getByRole("textbox", { name: "Message agent..." });
  const stopButton = page.getByRole("button", { name: "Stop agent" });
  await editor.fill("first part");
  await userEvent.keyboard("{Enter}");
  await expect.element(editor).toHaveValue("");
  await expect.element(stopButton).toBeEnabled();

  act(() => editingSession.setFullscreen(true));
  const fullscreen = page.getByTestId("composer-fullscreen");
  await expect.element(fullscreen).toBeVisible();
  await expect.element(fullscreen.getByTestId("composer-burst-toggle")).toBeVisible();
  expect(page.getByTestId("composer-burst-toggle").elements()).toHaveLength(1);
  await expect.element(fullscreen.getByRole("button", { name: "Send 1 part" })).toBeEnabled();
  const fullscreenStop = fullscreen.getByRole("button", { name: "Stop agent" });
  await expect.element(fullscreenStop).toBeVisible();
  await fullscreenStop.click();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  await expect.element(fullscreen).toBeVisible();

  await editor.fill("second part");
  await fullscreen.getByRole("button", { name: "Send 2 parts" }).click();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    text: "second part",
    attachments: [],
    cwd: "/",
    forceSend: true,
  });
  expect(stop).toHaveBeenCalledTimes(1);
  await expect.element(fullscreen).not.toBeInTheDocument();
  await expect.element(stopButton).toBeVisible();
});

it("shows the exact send count on mouse hover at 320px", async () => {
  await page.viewport(320, 720);
  expect(window.innerWidth).toBe(320);
  mountBurstInput({ send: vi.fn() });
  await page.getByRole("textbox", { name: "Message agent..." }).fill("One part");
  const send = page.getByRole("button", { name: "Send 1 part", exact: true });
  await expect.element(send).toBeEnabled();
  await send.hover();
  await expect
    .element(page.getByRole("tooltip").getByText("Send 1 part", { exact: true }))
    .toBeVisible();
});

async function tapActionEdge(
  control: Locator,
  edge: "left" | "right",
  whileTouching?: () => Promise<void>,
) {
  const element = control.element();
  const { left, right, top, height } = element.getBoundingClientRect();
  const frame = window.frameElement?.getBoundingClientRect();
  const x = (frame?.left ?? 0) + (edge === "left" ? left + 3 : right - 3);
  const y = (frame?.top ?? 0) + top + height / 2;
  const pointer = vi.fn();
  element.addEventListener("pointerdown", pointer, { once: true });
  try {
    await cdp().send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await whileTouching?.();
    await cdp().send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(pointer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pointerType: "touch", isTrusted: true }),
    );
  } finally {
    element.removeEventListener("pointerdown", pointer);
  }
}

it("wraps the compact actions together at 320px and accepts separate touches in fullscreen", async () => {
  await page.viewport(320, 720);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    await verifyCompactTouchActions();
  } finally {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});

async function verifyCompactTouchActions() {
  await vi.waitFor(() => expect(window.matchMedia("(pointer: coarse)").matches).toBe(true));
  const stop = vi.fn();
  const send = vi.fn();
  const editingSession = new ComposerEditingSession();
  mountBurstInput({ stop, send, editingSession, withLeadingControls: true });
  const editor = page.getByRole("textbox", { name: "Message agent..." });
  await editor.fill("Current part");

  const ring = page.getByTestId("context-meter-slot");
  const mic = page.getByRole("button", { name: "Start dictation" });
  const store = page.getByRole("button", { name: "Store one part" });
  const stopButton = page.getByRole("button", { name: "Stop agent" });
  const toggle = page.getByTestId("composer-burst-toggle");
  const sendButton = page.getByRole("button", { name: "Send 1 part" });
  await expect.element(sendButton).toBeVisible();
  const ringBounds = ring.element().getBoundingClientRect();
  const micBounds = mic.element().getBoundingClientRect();
  const storeBounds = store.element().getBoundingClientRect();
  expect(ringBounds.top).toBeCloseTo(micBounds.top);
  expect(micBounds.top).toBeLessThan(storeBounds.top);
  expect(micBounds.bottom).toBeLessThanOrEqual(storeBounds.top);
  expect(storeBounds.top - micBounds.top).toBeCloseTo(44);

  const verifyActionRow = () => {
    const [storeRect, stopRect, toggleRect, sendRect] = [store, stopButton, toggle, sendButton].map(
      (control) => control.element().getBoundingClientRect(),
    );
    expect(storeRect.top).toBeCloseTo(sendRect.top);
    expect(stopRect.top).toBeCloseTo(sendRect.top);
    expect(toggleRect.top).toBeCloseTo(sendRect.top);
    expect(storeRect.left).toBeGreaterThanOrEqual(0);
    expect(storeRect.right).toBeCloseTo(stopRect.left);
    expect(stopRect.right).toBeCloseTo(toggleRect.left);
    expect(toggleRect.width).toBe(36);
    expect(sendRect.width).toBe(36);
    expect(sendRect.left - toggleRect.right).toBeCloseTo(6);
    expect(sendRect.right).toBeLessThanOrEqual(320);
  };
  verifyActionRow();
  await tapActionEdge(toggle, "right");
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  await tapActionEdge(toggle, "right");
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");

  act(() => editingSession.setFullscreen(true));
  await expect
    .element(page.getByTestId("composer-fullscreen").getByTestId("composer-burst-toggle"))
    .toBeVisible();
  verifyActionRow();
  await tapActionEdge(store, "right");
  await expect.element(editor).toHaveValue("");
  await tapActionEdge(stopButton, "left");
  expect(stop).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  await tapActionEdge(toggle, "left");
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  await tapActionEdge(toggle, "right");
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  await tapActionEdge(sendButton, "left", async () => {
    await expect
      .element(page.getByRole("tooltip").getByText("Send 1 part", { exact: true }))
      .not.toBeInTheDocument();
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(1);
}

it("keeps Stop independent from ordinary Send and retains Stop with an empty inline draft", async () => {
  await page.viewport(1024, 768);
  const stop = vi.fn();
  const send = vi.fn();
  mountBurstInput({ stop, send });
  await page.getByTestId("composer-burst-toggle").click();
  const stopButton = page.getByRole("button", { name: "Stop agent" });
  await expect.element(stopButton).toBeEnabled();
  const sendButton = page.getByRole("button", { name: "Send and interrupt" });
  await expect.element(sendButton).not.toBeInTheDocument();

  await page.getByRole("textbox", { name: "Message agent..." }).fill("Ordinary draft");
  await expect.element(sendButton).toBeEnabled();
  await stopButton.click();
  expect(send).not.toHaveBeenCalled();
  await sendButton.click();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps the fullscreen draft and attachment when queueing fails and accepts a void retry", async () => {
  await page.viewport(390, 720);
  const text = "第一行\n保留待发送的内容";
  const attachments: ComposerAttachment[] = [
    { kind: "workspace_file", path: "src/keep.ts", selection: { kind: "whole_file" } },
  ];
  const queue = vi.fn<(payload: MessagePayload) => boolean | void>().mockReturnValueOnce(false);
  const send = vi.fn();
  const editingSession = new ComposerEditingSession();
  editingSession.setFullscreen(true);
  mountBurstInput({ stop: vi.fn(), queue, send, attachments, editingSession });
  const editor = page.getByRole("textbox", { name: "Message agent..." });
  const fullscreen = page.getByTestId("composer-fullscreen");
  await editor.fill(text);
  await fullscreen.getByRole("button", { name: "Send 1 part" }).click();
  expect(queue).toHaveBeenCalledExactlyOnceWith({ text, attachments, cwd: "/" });
  await expect.element(fullscreen).toBeVisible();
  await expect.element(editor).toHaveValue(text);

  await fullscreen.getByRole("button", { name: "Send 1 part" }).click();
  expect(queue).toHaveBeenNthCalledWith(2, { text, attachments, cwd: "/" });
  expect(send).not.toHaveBeenCalled();
  await expect.element(fullscreen).not.toBeInTheDocument();
  await expect.element(editor).toHaveValue("");
});

it("stores the fullscreen tail and its attachment without leaving the editor", async () => {
  await page.viewport(390, 720);
  const send = vi.fn();
  const editingSession = new ComposerEditingSession();
  editingSession.setFullscreen(true);
  const rerender = mountBurstInput({ send, editingSession });
  const editor = page.getByRole("textbox", { name: "Message agent..." });
  const fullscreen = page.getByTestId("composer-fullscreen");
  const store = fullscreen.getByRole("button", { name: "Store one part" });
  await expect.element(store).toBeDisabled();
  const text = "First line\nSecond line\nThird line";
  await editor.fill(text);
  const attachments: ComposerAttachment[] = [
    { kind: "workspace_file", path: "src/first.ts", selection: { kind: "whole_file" } },
  ];
  rerender({ send, editingSession, attachments, blocked: true });
  await expect.element(store).toBeDisabled();
  await expect.element(editor).toHaveValue(text);

  rerender({ send, editingSession, attachments });
  await expect.element(store).toBeEnabled();
  await expect.element(editor).toHaveFocus();
  await store.click();
  await expect.element(editor).toHaveValue("");
  await expect.element(editor).toHaveFocus();
  await expect.element(fullscreen).toBeVisible();
  await expect.element(store).toBeDisabled();
  const stored = page.getByLabelText("Stored parts");
  await expect.element(stored).toHaveTextContent("First line Second line Third line");
  await expect.element(stored).toHaveTextContent("src/first.ts");
  await expect.element(fullscreen.getByRole("button", { name: "Send 1 part" })).toBeEnabled();
  expect(send).not.toHaveBeenCalled();
});

import React, { useMemo, useRef, useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { ComposerAttachment } from "@/attachments/types";
import type { ToastApi } from "@/components/toast-host";
import { Button } from "@/components/ui/button";
import { ComposerEditingSession } from "@/composer/editing-session";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { MessagePayload, TextReplacement } from "@/composer/types";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { dispatchTopOverlayKeyDown } from "@/keyboard";
import { MessageInput, type AttachmentMenuItem, type MessageInputRef } from "./input";
import { useComposerFullscreenExit } from "./fullscreen-exit";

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
}

function noop() {}

const toast: ToastApi = { error: noop, show: () => noop, copied: noop };
const emptyAttachments: ComposerAttachment[] = [];
const attachmentMenuItems: AttachmentMenuItem[] = [];
const textReplacement: TextReplacement = { kind: "initial", key: "burst-input-test", text: "" };

function BurstInputHarness({
  stop,
  queue,
  send,
  attachments = emptyAttachments,
  blocked,
  editingSession,
}: BurstInputHarnessProps) {
  const editor = useRef<MessageInputRef>(null);
  const [parts, setParts] = useState<MessagePayload[]>([]);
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
  const activeAction = useMemo(() => stop && <Button onPress={stop}>Stop agent</Button>, [stop]);
  return (
    <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget={false}>
      <MessageInput
        ref={editor}
        editingSession={editingSession}
        value=""
        onChangeText={noop}
        onSubmit={send}
        burst={burst}
        showBurstStop={Boolean(stop)}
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
  await expect.element(page.getByRole("button", { name: "Send 1 part" })).toBeVisible();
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

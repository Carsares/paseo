import AsyncStorage from "@react-native-async-storage/async-storage";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import React, { useCallback, useMemo, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  ComposerQuoteProvider,
  type ComposerQuoteTarget,
} from "@/assistant-selection-copy/composer-quote";
import { createQuoteAttachment } from "@/attachments/quote";
import type {
  AttachmentMetadata,
  QuoteComposerAttachment,
  QuoteTopicSourceMetadata,
} from "@/attachments/types";
import { RetainedPanel } from "@/components/retained-panel";
import { dispatchComposerAgentMessage } from "@/composer/actions";
import { BurstToggle } from "@/composer/burst/tray";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem, ToolCallItem } from "@/types/stream";
import { encodeImages } from "@/utils/encode-images";
import { createAgentSourceGrouping } from "../agent-interactions";
import { AgentSourceHeader } from "../source-header";
import {
  SubagentReportDrawer,
  buildSubagentReportCanonicalIdLookup,
  buildSubagentReportScopeKey,
  createSubagentReportsStore,
  useSubagentReportsController,
  useSubagentReportsStore,
} from "../subagent-reports";
import { buildInlineTopicBurstScope, submitActiveTopicReply } from "./submit-topic-reply";
import type { ResolvedTopicRoute } from "./topic-control-actions";
import { TopicInlineComposer } from "./topic-inline-composer";
import { TopicReplyRow } from "./topic-reply-row";
import type { TopicReplyItem } from "./model";
import { buildTopicReplyDraftKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { filesToImageAttachments } from "@/utils/image-attachments-from-files";

// The test Unistyles adapter resolves responsive styles when their modules load.
await vi.hoisted(async () => {
  const { page: browserPage } = await import("vitest/browser");
  await browserPage.viewport(1000, 760);
});

vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));

vi.mock("@/utils/image-attachments-from-files", async (original) => ({
  ...(await original<typeof import("@/utils/image-attachments-from-files")>()),
  filesToImageAttachments: vi.fn(),
}));

vi.mock("@/attachments/use-attachment-preview-url", () => ({
  useAttachmentPreviewUrl: () => ({ status: "ready", url: "data:image/png;base64,AA==" }),
}));

vi.mock("@/utils/encode-images", () => ({ encodeImages: vi.fn() }));

vi.mock("lucide-react-native", async (original) => ({
  ...(await original<typeof import("lucide-react-native")>()),
  // The browser project's react-native-svg adapter renders nothing.
  Layers: ({ size, strokeWidth }: { size?: number; strokeWidth?: number }) => (
    <svg width={size} height={size} strokeWidth={strokeWidth} />
  ),
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  useTopicStreamViewStore.setState({ inlineReplyDrafts: {} });
  vi.mocked(filesToImageAttachments).mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const image: AttachmentMetadata = {
  id: "image-id",
  mimeType: "image/png",
  storageType: "web-indexeddb",
  storageKey: "image-id",
  fileName: "clip.png",
  createdAt: 0,
};

function clipboardPaste(editor: HTMLElement, clipboardData: DataTransfer) {
  const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
  fireEvent(editor, paste);
  return paste;
}

function imageClipboard(type = "image/png") {
  const clipboard = new DataTransfer();
  clipboard.items.add(new File(["png bytes"], "clip.png", { type }));
  return clipboard;
}

type TopicInlineSubmit = ComponentProps<typeof TopicInlineComposer>["onSubmitDesktopReply"];

function composer(
  topicKey: string,
  submit = vi.fn<TopicInlineSubmit>(() => true),
  settings = DEFAULT_CLIENT_SETTINGS,
) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, settings);
  const renderTopic = (
    key: string,
    route: ResolvedTopicRoute | null | undefined = settings.burstDraftEnabled ? null : undefined,
  ) => (
    <QueryClientProvider client={queryClient}>
      <TopicInlineComposer
        agentKey="controller"
        topicKey={key}
        hasLeadAgent={false}
        verifiedRecipient={route}
        onSubmitDesktopReply={submit}
        onActivateCompactReply={vi.fn()}
      />
    </QueryClientProvider>
  );
  const view = render(renderTopic(topicKey));
  const input = (key: string) =>
    view.getByTestId(`topic-inline-reply-input-${key}`) as HTMLInputElement;
  return {
    ...view,
    queryClient,
    submit,
    switchTopic: (key: string, route?: ResolvedTopicRoute | null) =>
      view.rerender(renderTopic(key, route)),
    open: (key: string) => {
      fireEvent.click(view.getByTestId(`topic-inline-reply-trigger-${key}`));
      return input(key);
    },
    openMain: (key: string) => {
      fireEvent.click(view.getByTestId(`topic-inline-reply-trigger-${key}`));
      fireEvent.click(view.getByTestId(`topic-inline-route-toggle-${key}`));
      return input(key);
    },
  };
}

it("lets text paste through and blocks button and Enter until an image is ready, including after blur", async () => {
  const conversion = Promise.withResolvers<AttachmentMetadata[]>();
  vi.mocked(filesToImageAttachments).mockReturnValueOnce(conversion.promise);
  const view = composer("first");
  const editor = view.open("first");
  const send = view.getByTestId("topic-inline-reply-send-first");
  act(() => editor.focus());
  const plain = new DataTransfer();
  plain.setData("text/plain", "keep this text");
  expect(clipboardPaste(editor, plain).defaultPrevented).toBe(false);
  expect(clipboardPaste(editor, imageClipboard("image/svg+xml")).defaultPrevented).toBe(false);
  expect(filesToImageAttachments).not.toHaveBeenCalled();

  fireEvent.change(editor, { target: { value: "keep this text" } });
  expect(clipboardPaste(editor, imageClipboard()).defaultPrevented).toBe(true);
  expect(send.getAttribute("aria-disabled")).toBe("true");
  fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
  act(() => editor.blur());
  fireEvent.click(send);
  expect(view.submit).not.toHaveBeenCalled();

  await act(async () => conversion.resolve([image]));
  expect(view.getByTestId("topic-inline-reply-image-preview")).toBeTruthy();
  expect(document.activeElement).not.toBe(editor);
  await act(async () => fireEvent.click(send));
  expect(view.submit).toHaveBeenCalledWith("keep this text", "auto", expect.any(String), [
    { kind: "image", metadata: image },
  ]);
});

it("uses the selected shortcut in single-send mode and ignores repeat and IME Enter", async () => {
  const view = composer("shortcut", undefined, {
    ...DEFAULT_CLIENT_SETTINGS,
    sendShortcut: "mod-enter",
  });
  const editor = view.open("shortcut");
  fireEvent.change(editor, { target: { value: "回车" } });
  expect(fireEvent.keyDown(editor, { key: "Enter" })).toBe(true);
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, repeat: true });
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, isComposing: true });
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, keyCode: 229 });
  expect(view.submit).not.toHaveBeenCalled();
  await act(async () => fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true }));
  expect(view.submit).toHaveBeenCalledExactlyOnceWith("回车", "auto", expect.any(String), []);
});

it("sends pasted and previously uploaded images in the numbered topic-thread order", async () => {
  const serverId = "topic-mixed-images-host";
  const workspaceId = "workspace";
  const agentId = "controller";
  const topicKey = "msg:mixed-images";
  const queryClient = new QueryClient();
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
  });
  const existingImage: UploadedFileAttachment = {
    type: "uploaded_file",
    id: "existing-image",
    fileName: "already-uploaded.png",
    mimeType: "image/png",
    path: "/tmp/already-uploaded.png",
    size: 1,
  };
  const uploadedImage: UploadedFileAttachment = {
    ...existingImage,
    id: "pasted-image",
    fileName: "clip.png",
    path: "/tmp/clip.png",
  };
  vi.mocked(encodeImages).mockResolvedValueOnce([{ data: "AA==", mimeType: "image/png" }]);
  const uploadFile = vi.fn().mockResolvedValue({ error: null, file: uploadedImage });
  const replyWorkspaceTopic = vi.fn<DaemonClient["replyWorkspaceTopic"]>(async (request) => ({
    requestId: "reply",
    workspaceId,
    topicKey,
    routedTo: "main",
    targetAgentId: agentId,
    error: null,
    entry: {
      entryId: "entry",
      workspaceId,
      mainAgentId: agentId,
      topicKey,
      routedAgentId: agentId,
      sourceMessageId: request.clientMessageId,
      text: request.text,
      role: "user_followup",
      status: "running",
      seq: 1,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z",
    },
  }));
  const snapshot = {
    connectionStatus: "online",
    client: { uploadFile, replyWorkspaceTopic },
  } as unknown as HostRuntimeSnapshot;
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? snapshot : getSnapshot(id),
  );
  const session = useSessionStore.getState();
  session.initializeSession(serverId, null);
  session.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: { workspaceTopicThreads: true, forgeSearch: true },
  });
  const submit = vi.fn<TopicInlineSubmit>(
    (
      text,
      routeMode,
      clientMessageId,
      attachments = [],
      expectedBurstRecipient,
      burstQuotesInlined,
    ) =>
      submitActiveTopicReply({
        queryClient,
        serverId,
        workspaceId,
        agentId,
        activeReplyTopic: { topicKey, promptPreview: "", routeMode },
        payload: { text, attachments, cwd: "" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Disconnected",
        control: { route: null, expectedBurstRecipient, burstQuotesInlined },
        clientMessageId,
      }),
  );

  try {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <TopicInlineComposer
          agentKey={agentId}
          serverId={serverId}
          workspaceId={workspaceId}
          topicKey={topicKey}
          hasLeadAgent={false}
          verifiedRecipient={null}
          onSubmitDesktopReply={submit}
          onActivateCompactReply={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(view.getByTestId(`topic-inline-reply-trigger-${topicKey}`));
    fireEvent.click(view.getByTestId(`topic-inline-route-toggle-${topicKey}`));
    const editor = view.getByTestId(`topic-inline-reply-input-${topicKey}`);
    fireEvent.change(editor, { target: { value: "Pasted first" } });
    vi.mocked(filesToImageAttachments).mockResolvedValueOnce([image]);
    clipboardPaste(editor, imageClipboard());
    await view.findByTestId("topic-inline-reply-image-preview");
    fireEvent.keyDown(editor, { key: "Enter" });

    const draftKey = buildTopicReplyDraftKey({ serverId, workspaceId, agentId, topicKey });
    const scope = buildInlineTopicBurstScope(draftKey, undefined, undefined, {
      kind: "main",
      agentId,
    });
    act(() => {
      useTopicStreamViewStore.getState().updateInlineReplyDraft(scope, (draft) => ({
        ...draft,
        attachments: [{ kind: "file", attachment: existingImage }],
      }));
    });
    fireEvent.change(editor, { target: { value: "Uploaded second" } });
    await act(async () => fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true }));
    expect(uploadFile).toHaveBeenCalledExactlyOnceWith({
      fileName: "clip.png",
      mimeType: "image/png",
      bytes: new Uint8Array([0]),
    });
    expect(replyWorkspaceTopic).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      mainAgentId: agentId,
      topicKey,
      clientMessageId: expect.any(String),
      routeMode: "main",
      text: 'Part 1:\nPasted first\n\n- Image #1: "clip.png"\n\nPart 2:\nUploaded second\n\n- Image #2: "already-uploaded.png"',
      attachments: [uploadedImage, existingImage],
    });
    expect(view.queryByText("Pasted first")).toBeNull();
  } finally {
    session.clearSession(serverId);
  }
});

it("keeps a failed group with its original recipient and retries it with the same ID", async () => {
  const submit = vi.fn<TopicInlineSubmit>().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const view = composer("burst-scope", submit, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
  });
  const route = (agentId: string): ResolvedTopicRoute => ({
    status: "resolved",
    scope: { workspaceId: "ws", mainAgentId: "controller", topicKey: "burst-scope" },
    recipient: { targetServerId: "host", targetAgentId: agentId },
    delegationId: "delegation-" + agentId,
    allowedIntents: ["queue"],
    routeRevision: "verified",
  });
  view.switchTopic("burst-scope", route("first"));
  const editor = view.open("burst-scope");
  fireEvent.change(editor, { target: { value: "First part" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  fireEvent.keyDown(editor, { key: "Enter", repeat: true });
  expect(editor.value).toBe("");
  expect(view.getByText("First part")).toBeInstanceOf(HTMLElement);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(editor, { target: { value: "Second part" } });
  await act(async () => fireEvent.keyDown(editor, { key: "Enter", metaKey: true }));
  const call = submit.mock.lastCall;
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/First part[\s\S]*Second part/),
    "auto",
    expect.any(String),
    [],
    expect.objectContaining({ kind: "verified" }),
    true,
  );
  expect(editor.value).toBe("Second part");
  expect(view.getByRole("alert")).toBeInstanceOf(HTMLElement);

  view.switchTopic("burst-scope", route("replacement"));
  expect(view.queryByText("First part")).toBeNull();
  const otherEditor = view.getByTestId("topic-inline-reply-input-burst-scope") as HTMLInputElement;
  expect(otherEditor.value).toBe("");
  fireEvent.keyDown(otherEditor, { key: "Enter" });
  expect(submit).toHaveBeenCalledTimes(1);
  view.switchTopic("other-topic");
  view.switchTopic("burst-scope", { ...route("first"), routeRevision: "verified-again" });
  expect(view.getByText("First part")).toBeInstanceOf(HTMLElement);
  await act(async () => fireEvent.click(view.getByTestId("topic-inline-reply-send-burst-scope")));
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.lastCall).toEqual(call);
  expect(view.queryByText("First part")).toBeNull();
});

it("keeps attachments with their edited part through removal and undo", async () => {
  vi.mocked(filesToImageAttachments).mockResolvedValueOnce([image]);
  const receipt = Promise.withResolvers<boolean>();
  const submit = vi.fn<TopicInlineSubmit>(() => receipt.promise);
  const view = composer("burst-attachments", submit, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
  });
  const editor = view.openMain("burst-attachments");
  fireEvent.change(editor, { target: { value: "Screenshot" } });
  clipboardPaste(editor, imageClipboard());
  await view.findByTestId("topic-inline-reply-image-preview");
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(view.queryByTestId("topic-inline-reply-image-preview")).toBeNull();
  expect(view.getByText("clip.png")).toBeInstanceOf(HTMLElement);
  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.edit") }));
  fireEvent.change(view.getByRole("textbox", { name: i18n.t("composer.burst.edit") }), {
    target: { value: "Edited screenshot" },
  });
  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.save") }));
  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.remove") }));
  expect(view.queryByText("clip.png")).toBeNull();
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  expect(view.getByTestId("composer-burst-tray")).toBeInstanceOf(HTMLElement);
  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.undo") }));
  expect(view.getByText("Edited screenshot")).toBeInstanceOf(HTMLElement);
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("1");
  fireEvent.keyDown(editor, { key: "Enter" });
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    "Edited screenshot",
    "main",
    expect.any(String),
    [{ kind: "image", metadata: image }],
    { kind: "main", agentId: "controller" },
    false,
  );
  await act(async () => receipt.resolve(true));
  expect(view.queryByText("clip.png")).toBeNull();
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();
});

it("reuses failed variants only until the current group is accepted", async () => {
  const submit = vi.fn<TopicInlineSubmit>(() => false);
  submit
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  const view = composer("burst-group-lifetime", submit, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
  });
  const editor = view.openMain("burst-group-lifetime");
  const stagePrefix = () => {
    fireEvent.change(editor, { target: { value: "Always include this" } });
    fireEvent.keyDown(editor, { key: "Enter" });
  };
  const sendVariant = async (value: string) => {
    fireEvent.change(editor, { target: { value } });
    await act(async () => fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true }));
  };

  stagePrefix();
  await sendVariant("Variant A");
  await sendVariant("Variant B");
  await sendVariant("Variant A");
  await sendVariant("Variant B");
  expect(view.queryByText("Always include this")).toBeNull();
  stagePrefix();
  await sendVariant("Variant A");

  expect(submit).toHaveBeenCalledTimes(5);
  const [a, b, retryA, retryB, nextA] = submit.mock.calls;
  expect(a?.[0]).toMatch(/Always include this[\s\S]*Variant A/);
  expect(b?.[0]).toMatch(/Always include this[\s\S]*Variant B/);
  expect(a?.[2]).not.toBe(b?.[2]);
  expect(retryA).toEqual(a);
  expect(retryB).toEqual(b);
  expect(nextA?.[0]).toEqual(a?.[0]);
  expect(nextA?.[2]).not.toBe(a?.[2]);
  expect(view.getByText("Always include this")).toBeInstanceOf(HTMLElement);
});

it("keeps hidden parts through a normal single send and restores them when reenabled", async () => {
  const view = composer("burst-toggle", undefined, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
  });
  const editor = view.openMain("burst-toggle");
  fireEvent.change(editor, { target: { value: "Keep staged" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("1");
  fireEvent.click(view.getByTestId("composer-burst-toggle"));
  await waitFor(() => expect(view.queryByText("Keep staged")).toBeNull());
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  const single = view.getByTestId("topic-inline-reply-input-burst-toggle");
  fireEvent.change(single, { target: { value: "Independent single reply" } });
  await act(async () => fireEvent.keyDown(single, { key: "Enter" }));
  expect(view.submit).toHaveBeenCalledExactlyOnceWith(
    "Independent single reply",
    "main",
    expect.any(String),
    [],
  );
  fireEvent.click(view.getByTestId("composer-burst-toggle"));
  await view.findByText("Keep staged");
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("1");
});

it("puts the only burst switch between attach and send and keeps the editor focused", async () => {
  expect(matchMedia("(pointer: fine)").matches).toBe(true);
  const key = "burst-toolbar";
  const view = composer(key, undefined, { ...DEFAULT_CLIENT_SETTINGS, burstDraftEnabled: false });
  view.switchTopic(key, null);
  const editor = view.openMain(key);
  const title = i18n.t("composer.burst.toggle");
  const toggle = view.getByRole("switch", { name: title });
  const toggleLocator = page.getByTestId("composer-burst-toggle");
  const attach = view.getByTestId(`topic-inline-reply-attach-${key}`);
  const send = view.getByTestId(`topic-inline-reply-send-${key}`);
  expect(view.getAllByRole("switch")).toEqual([toggle]);
  expect(view.queryByText(title)).toBeNull();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();

  const attachRect = attach.getBoundingClientRect();
  const toggleRect = toggle.getBoundingClientRect();
  const sendRect = send.getBoundingClientRect();
  expect(toggleRect.width).toBe(28);
  expect(toggleRect.height).toBe(28);
  expect(toggle.querySelector("svg")?.getAttribute("width")).toBe("16");
  expect(toggle.querySelector("svg")?.getAttribute("stroke-width")).toBe("1.5");
  expect(toggleRect.left - attachRect.right).toBeCloseTo(4);
  expect(sendRect.left - toggleRect.right).toBeCloseTo(4);
  expect(getComputedStyle(toggle).backgroundColor).toBe("rgba(0, 0, 0, 0)");

  await toggleLocator.hover();
  const description = i18n.t("composer.burst.settingDescription");
  await view.findByText(description);
  expect(view.getByRole("tooltip").textContent).toContain(title);

  act(() => editor.focus());
  await userEvent.click(toggleLocator);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(view.getByTestId(`topic-inline-reply-input-${key}`)).toBe(editor);
  expect(document.activeElement).toBe(editor);
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  expect(getComputedStyle(toggle).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  await waitFor(() => expect(view.queryByText(description)).toBeNull());
  expect(view.queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
    burstDraftEnabled: true,
  });

  fireEvent.change(editor, { target: { value: "First part" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  fireEvent.change(editor, { target: { value: "Still editing" } });
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("1");
  const count = i18n.t("composer.burst.unsentCount", { count: 1 });
  expect(view.getByRole("switch", { name: `${title}, ${count}` })).toBe(toggle);
  await toggleLocator.unhover();
  await toggleLocator.hover();
  await waitFor(() => expect(view.getByRole("tooltip").textContent).toContain(count));

  act(() => {
    view.queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);
  });
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();
  expect(document.activeElement).toBe(editor);
  expect(editor.value).toBe("Still editing");
  expect(view.submit).not.toHaveBeenCalled();
});

it("caps the burst badge at 99+ and announces the exact number of unsent parts", async () => {
  const title = i18n.t("composer.burst.toggle");
  const count = i18n.t("composer.burst.unsentCount", { count: 101 });
  const onChange = vi.fn();
  const view = render(
    <BurstToggle enabled disabled={false} onChange={onChange} segmentCount={101} />,
  );
  const toggle = view.getByRole("switch", { name: `${title}, ${count}` });
  expect(within(toggle).getByTestId("composer-burst-toggle-badge").textContent).toBe("99+");
  act(() => toggle.focus());
  await userEvent.keyboard("[Space]");
  expect(onChange).toHaveBeenCalledExactlyOnceWith(false);
  view.rerender(
    <BurstToggle enabled={false} disabled={false} onChange={onChange} segmentCount={101} />,
  );
  expect(view.getByRole("switch", { name: title })).toBe(toggle);
  expect(within(toggle).queryByTestId("composer-burst-toggle-badge")).toBeNull();
});

it.each([false, true])(
  "consumes a conclusion request after successful send when staged is %s",
  async (staged) => {
    const key = "conclusion-recipient-binding";
    const submit = vi.fn<TopicInlineSubmit>(() => true).mockReturnValueOnce(false);
    const acceptCorrection = vi.fn();
    const request = { text: "Conclude turn A", delegationId: "delegation-A" };
    const queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      burstDraftEnabled: true,
    });
    const route = (agentId: string): ResolvedTopicRoute => ({
      status: "resolved",
      scope: { workspaceId: "ws", mainAgentId: "controller", topicKey: key },
      recipient: { targetServerId: "host", targetAgentId: agentId },
      delegationId: `delegation-${agentId}`,
      allowedIntents: ["queue"],
      routeRevision: "verified",
    });
    const renderTopic = (recipient: ResolvedTopicRoute, topicKey = key) => (
      <QueryClientProvider client={queryClient}>
        <TopicInlineComposer
          agentKey="controller"
          topicKey={topicKey}
          hasLeadAgent
          leadAgentId="lead"
          verifiedRecipient={recipient}
          requestedCorrection={topicKey === key ? request : undefined}
          onCorrectionAccepted={acceptCorrection}
          onSubmitDesktopReply={submit}
          onActivateCompactReply={vi.fn()}
        />
      </QueryClientProvider>
    );
    const view = render(renderTopic(route("A")));
    const editor = view.getByTestId(`topic-inline-reply-input-${key}`) as HTMLInputElement;
    expect(editor.value).toBe("Conclude turn A");
    if (staged) {
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(editor.value).toBe("");
      expect(
        within(view.getByTestId("composer-burst-tray")).getByText(request.text),
      ).toBeInstanceOf(HTMLElement);
    }
    view.rerender(renderTopic(route("B")));
    expect((view.getByTestId(`topic-inline-reply-input-${key}`) as HTMLInputElement).value).toBe(
      "",
    );
    expect(submit).not.toHaveBeenCalled();
    view.rerender(renderTopic(route("A")));
    await act(async () => fireEvent.click(view.getByTestId(`topic-inline-reply-send-${key}`)));
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      "Conclude turn A",
      "auto",
      expect.any(String),
      [],
      expect.objectContaining({
        kind: "verified",
        identity: expect.stringContaining("delegation-A"),
      }),
      false,
    );
    expect((view.getByTestId(`topic-inline-reply-input-${key}`) as HTMLInputElement).value).toBe(
      staged ? "" : request.text,
    );
    expect(acceptCorrection).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(view.getByTestId(`topic-inline-reply-send-${key}`)));
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(acceptCorrection).toHaveBeenCalledExactlyOnceWith(request);

    view.rerender(renderTopic(route("B"), "other-conclusion-topic"));
    view.rerender(renderTopic(route("A")));
    const trigger = view.queryByTestId(`topic-inline-reply-trigger-${key}`);
    if (trigger) fireEvent.click(trigger);
    expect((view.getByTestId(`topic-inline-reply-input-${key}`) as HTMLInputElement).value).toBe(
      "",
    );
  },
);

it("keeps unstaged text and images with their recipients across burst toggles", async () => {
  vi.mocked(filesToImageAttachments).mockResolvedValueOnce([image]);
  const key = "tail-toggle";
  const view = composer(key, undefined, { ...DEFAULT_CLIENT_SETTINGS, burstDraftEnabled: true });
  const route = (agentId: string): ResolvedTopicRoute => ({
    status: "resolved",
    scope: { workspaceId: "ws", mainAgentId: "controller", topicKey: key },
    recipient: { targetServerId: "host", targetAgentId: agentId },
    delegationId: `delegation-${agentId}`,
    allowedIntents: ["queue"],
    routeRevision: "verified",
  });
  const input = () => view.getByTestId(`topic-inline-reply-input-${key}`) as HTMLInputElement;
  view.switchTopic(key, route("A"));
  const editor = view.open(key);
  fireEvent.change(editor, { target: { value: "Tail for A" } });
  clipboardPaste(editor, imageClipboard());
  await view.findByText("clip.png");

  fireEvent.click(view.getByTestId("composer-burst-toggle"));
  await waitFor(() =>
    expect(view.getByTestId("composer-burst-toggle").getAttribute("aria-checked")).toBe("false"),
  );
  view.switchTopic(key, route("B"));
  expect(input().value).toBe("");
  expect(view.queryByText("clip.png")).toBeNull();
  fireEvent.change(input(), { target: { value: "Tail for B" } });

  fireEvent.click(view.getByTestId("composer-burst-toggle"));
  await waitFor(() =>
    expect(view.getByTestId("composer-burst-toggle").getAttribute("aria-checked")).toBe("true"),
  );
  expect(input().value).toBe("Tail for B");
  expect(view.queryByText("clip.png")).toBeNull();
  view.switchTopic(key, route("A"));
  expect(input().value).toBe("Tail for A");
  expect(view.getByText("clip.png")).toBeInstanceOf(HTMLElement);
});

it("keeps the staged group's failed send ID when an unsent tail is deleted", async () => {
  const key = "burst-delete-tail";
  const submit = vi.fn<TopicInlineSubmit>().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const view = composer(key, submit, { ...DEFAULT_CLIENT_SETTINGS, burstDraftEnabled: true });
  const editor = view.openMain(key);
  const send = () => act(async () => fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true }));

  fireEvent.change(editor, { target: { value: "Staged message" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  await send();

  fireEvent.change(editor, { target: { value: "Discard this tail" } });
  fireEvent.change(editor, { target: { value: "" } });
  expect(view.getByText("Staged message")).toBeInstanceOf(HTMLElement);
  await send();

  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[0]?.[0]).toBe("Staged message");
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
  expect(view.queryByText("Staged message")).toBeNull();
});

it("allocates a new ID after clearing and recreating an identical inline tail", async () => {
  const submit = vi.fn<TopicInlineSubmit>(() => false);
  const view = composer("tail-lifetime", submit, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
  });
  const editor = view.openMain("tail-lifetime");
  const send = async () => {
    await act(async () => fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true }));
  };

  fireEvent.change(editor, { target: { value: "Same tail" } });
  await send();
  await send();
  const firstId = submit.mock.calls[0]?.[2];
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]?.[2]).toBe(firstId);

  fireEvent.change(editor, { target: { value: "" } });
  fireEvent.change(editor, { target: { value: "Same tail" } });
  await send();
  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.calls[2]?.[2]).not.toBe(firstId);
});

it.each([undefined, "legacy-lead-host"])(
  "sends legacy expert replies individually with lead host %s",
  async (leadServerId) => {
    const key = "legacy-recipient";
    const submit = vi.fn<TopicInlineSubmit>(() => true);
    const queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      burstDraftEnabled: true,
    });
    const mounted = render(
      <QueryClientProvider client={queryClient}>
        <TopicInlineComposer
          agentKey="controller"
          topicKey={key}
          hasLeadAgent
          leadAgentId="legacy-specialist"
          leadServerId={leadServerId}
          onSubmitDesktopReply={submit}
          onActivateCompactReply={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(mounted.getByTestId(`topic-inline-reply-trigger-${key}`));
    const editor = mounted.getByTestId(`topic-inline-reply-input-${key}`);
    expect(mounted.queryByTestId("composer-burst-toggle")).toBeNull();
    fireEvent.change(editor, { target: { value: "Specialist update" } });
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }));
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      "Specialist update",
      "auto",
      expect.any(String),
      [],
    );
    expect(mounted.queryByTestId("composer-burst-count")).toBeNull();
  },
);

it("routes raw main mentions and rejects rerouting a previously staged specialist part", async () => {
  const key = "burst-explicit-main";
  const view = composer(key, undefined, { ...DEFAULT_CLIENT_SETTINGS, burstDraftEnabled: true });
  view.switchTopic(key, {
    status: "resolved",
    scope: { workspaceId: "ws", mainAgentId: "controller", topicKey: key },
    recipient: { targetServerId: "host", targetAgentId: "specialist" },
    delegationId: "specialist-delegation",
    allowedIntents: ["queue"],
    routeRevision: "verified",
  });
  const editor = view.open(key);
  fireEvent.change(editor, { target: { value: "Specialist part" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  fireEvent.change(editor, { target: { value: "@main do not move the specialist part" } });
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(view.submit).not.toHaveBeenCalled();
  expect(view.getByRole("alert")).toBeInstanceOf(HTMLElement);
  expect(view.getByText("Specialist part")).toBeInstanceOf(HTMLElement);

  fireEvent.change(editor, { target: { value: "" } });
  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.edit") }));
  fireEvent.change(view.getByRole("textbox", { name: i18n.t("composer.burst.edit") }), {
    target: { value: "@main edited specialist part" },
  });
  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.save") }));
  fireEvent.change(editor, { target: { value: "Neutral specialist tail" } });
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(view.submit).not.toHaveBeenCalled();

  fireEvent.click(view.getByRole("button", { name: i18n.t("composer.burst.clear") }));
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  expect(view.getByRole("button", { name: i18n.t("composer.burst.undo") })).toBeInstanceOf(
    HTMLElement,
  );
  fireEvent.change(editor, { target: { value: "@主控 staged main part" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  const mainEditor = view.getByTestId(`topic-inline-reply-input-${key}`);
  expect(mainEditor).not.toBe(editor);
  expect(view.getByText("@主控 staged main part")).toBeInstanceOf(HTMLElement);
  fireEvent.change(mainEditor, { target: { value: "Plain tail" } });
  await act(async () => fireEvent.keyDown(mainEditor, { key: "Enter", ctrlKey: true }));
  expect(view.submit).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/@主控 staged main part[\s\S]*Plain tail/),
    "main",
    expect.any(String),
    [],
    { kind: "main", agentId: "controller" },
    true,
  );
});

it("drops conversions from a previous topic and removes quotes without removing images", async () => {
  const conversion = Promise.withResolvers<AttachmentMetadata[]>();
  vi.mocked(filesToImageAttachments).mockReturnValueOnce(conversion.promise);
  const view = composer("old");
  clipboardPaste(view.open("old"), imageClipboard());
  view.switchTopic("next");

  const draftKey = buildTopicReplyDraftKey({
    serverId: "",
    workspaceId: "",
    agentId: "controller",
    topicKey: "next",
  });
  const tailKey = buildInlineTopicBurstScope(draftKey, undefined, undefined, {
    kind: "main",
    agentId: "controller",
  });
  const quote = {
    kind: "quote" as const,
    id: "quote-id",
    text: "Quoted update",
    label: "Reviewer",
  };
  act(() => {
    useTopicStreamViewStore.getState().updateInlineReplyDraft(tailKey, (draft) => ({
      ...draft,
      attachments: [{ kind: "image", metadata: image }, quote],
    }));
  });
  expect(view.getByTestId("composer-quote-card").textContent).toContain("Reviewer");
  await act(async () => conversion.resolve([{ ...image, id: "old-image" }]));
  expect(view.getAllByTestId("topic-inline-reply-image-preview")).toHaveLength(1);
  fireEvent.click(view.getByTestId("composer-quote-card-remove"));
  expect(useTopicStreamViewStore.getState().inlineReplyDrafts[tailKey]?.attachments).toEqual([
    { kind: "image", metadata: image },
  ]);
  view.switchTopic("old");
  expect(view.queryByTestId("topic-inline-reply-image-preview")).toBeNull();
  expect(view.getByTestId("topic-inline-reply-trigger-old")).toBeTruthy();
});

it("rejects invalid sizes and reports a conversion failure without locking the draft", async () => {
  vi.mocked(filesToImageAttachments).mockResolvedValueOnce([]);
  const view = composer("failure");
  const editor = view.open("failure");
  const empty = new DataTransfer();
  empty.items.add(new File([], "empty.png", { type: "image/png" }));
  expect(clipboardPaste(editor, empty).defaultPrevented).toBe(true);
  expect(filesToImageAttachments).not.toHaveBeenCalled();
  expect(view.getByRole("alert")).toBeTruthy();
  fireEvent.change(editor, { target: { value: "draft" } });
  clipboardPaste(editor, imageClipboard());
  await waitFor(() => {
    expect(
      view.getByTestId("topic-inline-reply-send-failure").getAttribute("aria-disabled"),
    ).not.toBe("true");
  });
  expect(view.getByRole("alert")).toBeTruthy();
  expect(editor.value).toBe("draft");
});

it("retries each verified recipient's desktop draft with its own ID", async () => {
  const submit = vi.fn<TopicInlineSubmit>(() => false);
  submit.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true);
  const view = composer("retry-topic", submit);
  const route = (agentId: string): ResolvedTopicRoute => ({
    status: "resolved",
    scope: { workspaceId: "ws", mainAgentId: "main", topicKey: "retry-topic" },
    recipient: { targetServerId: "host", targetAgentId: agentId },
    delegationId: "delegation-" + agentId,
    allowedIntents: ["queue"],
    routeRevision: "verified",
  });
  const first = route("first");
  view.switchTopic("retry-topic", first);
  const input = () => view.getByTestId("topic-inline-reply-input-retry-topic") as HTMLInputElement;
  const send = () =>
    act(async () => fireEvent.click(view.getByTestId("topic-inline-reply-send-retry-topic")));
  view.open("retry-topic");
  const message = "Same text for both recipients";
  fireEvent.change(input(), { target: { value: message } });
  await send();
  expect(input().value).toBe(message);
  view.switchTopic("retry-topic", route("second"));
  expect(input().value).toBe("");
  fireEvent.change(input(), { target: { value: message } });
  await send();
  expect(input().value).toBe(message);
  view.switchTopic("retry-topic", { ...first, routeRevision: "verified-again" });
  expect(input().value).toBe(message);
  await send();
  expect(submit).toHaveBeenCalledTimes(3);
  const [initial, changed, retry] = submit.mock.calls.map((args) => args.at(2));
  expect(initial).toEqual(expect.any(String));
  expect(changed).not.toBe(initial);
  expect(retry).toBe(initial);
  expect(input().value).toBe("");
  fireEvent.change(input(), { target: { value: message } });
  await send();
  expect(submit.mock.lastCall?.at(2)).not.toBe(initial);
});

function makeBrowserReportToolCall(input: {
  id: string;
  sourceMessageId: string;
  senderId: string;
  senderServerId?: string;
  senderTitle?: string;
  text: string;
  timestampIso: string;
  topicKey?: string;
  taskId?: string;
  rootMessageId?: string;
}): ToolCallItem {
  return {
    kind: "tool_call",
    id: input.id,
    timestamp: new Date(input.timestampIso),
    ...(input.topicKey ? { topicKey: input.topicKey } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        name: "paseo_report_to_parent",
        callId: `paseo-agent-message:${input.sourceMessageId}`,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: {
          event: "message",
          sender: {
            id: input.senderId,
            ...(input.senderServerId ? { serverId: input.senderServerId } : {}),
            ...(input.senderTitle ? { title: input.senderTitle } : {}),
          },
          text: input.text,
          reportKind: "confirmation",
          reportCreatedAt: input.timestampIso,
          reportLastActiveAt: input.timestampIso,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
        },
      },
    },
  };
}

function createBrowserTestPane(input: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  agentId: string;
}): PaneContextValue {
  return {
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    tabId: input.tabId,
    host: "main",
    target: { kind: "agent", agentId: input.agentId },
    openTab: () => {},
    openPreferredTarget: () => {},
    closeCurrentTab: () => {},
    retargetCurrentTab: () => {},
    setCurrentTabState: () => {},
    openFileInWorkspace: () => {},
    openImportSheet: () => {},
  };
}

function createTopicSubagentReportReply(input: {
  id: string;
  serverId: string;
  reportMessageId: string;
  text: string;
  timestampIso: string;
}): TopicReplyItem {
  return {
    kind: "subagent_report",
    id: input.id,
    senderId: "sub-same",
    senderServerId: input.serverId,
    senderTitle: "Shared Worker",
    reportMessageId: input.reportMessageId,
    reportKind: "confirmation",
    status: "completed",
    text: input.text,
    taskId: "T-confirm",
    rootMessageId: "root-confirm",
    epoch: null,
    seq: null,
    timestampMs: Date.parse(input.timestampIso),
    isUnread: true,
  };
}

function createCapturingQuoteTarget(sink: QuoteComposerAttachment[]): ComposerQuoteTarget {
  return {
    addQuoteAttachment: (
      quoteText: string,
      label?: string,
      metadata?: QuoteTopicSourceMetadata,
    ) => {
      sink.push(createQuoteAttachment({ text: quoteText, label, ...metadata }));
    },
  };
}

const NOOP_FN = () => {};
const EMPTY_THREAD_ENTRIES = [] as const;

function TopicResolutionHarnessInner({
  queryClient,
  serverId,
  workspaceId,
  mainAgentId,
  topicKey,
  items,
  replyA,
  replyB,
  burstEnabled = false,
}: {
  queryClient: QueryClient;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  topicKey: string;
  items: readonly StreamItem[];
  replyA: TopicReplyItem;
  replyB: TopicReplyItem;
  burstEnabled?: boolean;
}) {
  const [pendingQuote, setPendingQuote] = useState<QuoteComposerAttachment | undefined>();
  const controller = useSubagentReportsController({
    enabled: true,
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic: true,
    isPaneFocused: true,
    items,
    threadEntries: EMPTY_THREAD_ENTRIES,
    onJumpToReport: NOOP_FN,
  });
  const lookup = useMemo(
    () => buildSubagentReportCanonicalIdLookup(controller.reports),
    [controller.reports],
  );
  const handleQuote = useCallback(
    (input: {
      quote: string;
      label?: string;
      topicKey?: string;
      rootMessageId?: string;
      taskId?: string;
      sourceMessageId?: string;
      reportId?: string;
    }) => {
      setPendingQuote(
        createQuoteAttachment({
          text: input.quote,
          label: input.label,
          topicKey: input.topicKey ?? topicKey,
          rootMessageId: input.rootMessageId ?? "root-confirm",
          taskId: input.taskId ?? "T-confirm",
          sourceMessageId: input.sourceMessageId,
          ...(input.reportId ? { reportId: input.reportId } : {}),
        }),
      );
    },
    [topicKey],
  );
  const submitDesktop = useCallback<TopicInlineSubmit>(
    async (
      text,
      routeMode,
      clientMessageId,
      attachments = [],
      expectedBurstRecipient,
      burstQuotesInlined,
      boundReportId,
    ) => {
      try {
        return await submitActiveTopicReply({
          queryClient,
          serverId,
          workspaceId,
          agentId: mainAgentId,
          activeReplyTopic: {
            topicKey,
            taskId: "T-confirm",
            rootMessageId: "root-confirm",
            promptPreview: "Confirm migrations",
            routeMode,
          },
          payload: { text, attachments, cwd: "/repo" },
          supportsTopicThreads: true,
          supportsForgeAttachments: true,
          disconnectedMessage: "Disconnected",
          clientMessageId,
          ...(expectedBurstRecipient
            ? {
                control: {
                  route: null,
                  expectedBurstRecipient,
                  burstQuotesInlined,
                  ...(boundReportId ? { boundReportId } : {}),
                },
              }
            : {}),
        });
      } catch {
        return false;
      }
    },
    [mainAgentId, queryClient, serverId, topicKey, workspaceId],
  );
  return (
    <>
      <SubagentReportDrawer
        open={controller.drawerOpen}
        onClose={controller.closeDrawer}
        groups={controller.groups}
        totalCount={controller.totalCount}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
      />
      <TopicReplyRow
        agentKey={`${serverId}:${mainAgentId}`}
        topicKey={topicKey}
        reply={replyA}
        canonicalReportId={lookup.byStreamItemId.get(replyA.id)}
        showFullReport
        onOpenAgentBeside={NOOP_FN}
        onQuote={handleQuote}
      />
      <TopicReplyRow
        agentKey={`${serverId}:${mainAgentId}`}
        topicKey={topicKey}
        reply={replyB}
        canonicalReportId={lookup.byStreamItemId.get(replyB.id)}
        showFullReport
        onOpenAgentBeside={NOOP_FN}
        onQuote={handleQuote}
      />
      <TopicInlineComposer
        serverId={serverId}
        workspaceId={workspaceId}
        mainAgentId={mainAgentId}
        agentKey={`${serverId}:${mainAgentId}`}
        topicKey={topicKey}
        taskId="T-confirm"
        rootMessageId="root-confirm"
        hasLeadAgent={false}
        verifiedRecipient={burstEnabled ? null : undefined}
        quoteToAppend={pendingQuote}
        onSubmitDesktopReply={submitDesktop}
        onActivateCompactReply={NOOP_FN}
      />
    </>
  );
}

function TopicResolutionHarness(
  props: ComponentProps<typeof TopicResolutionHarnessInner> & { pane: PaneContextValue },
) {
  const { pane, ...inner } = props;
  return (
    <QueryClientProvider client={inner.queryClient}>
      <KeyboardActionDispatcherProvider>
        <PortalProvider>
          <PaneProvider value={pane}>
            <RetainedPanel active>
              <TopicResolutionHarnessInner {...inner} />
            </RetainedPanel>
          </PaneProvider>
        </PortalProvider>
      </KeyboardActionDispatcherProvider>
    </QueryClientProvider>
  );
}

function LegacyTimelineResolutionHarnessInner({
  quoteTarget,
  serverId,
  workspaceId,
  mainAgentId,
  items,
  groupLeg1,
  groupDup1,
}: {
  quoteTarget: ComposerQuoteTarget;
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
  items: readonly StreamItem[];
  groupLeg1: ComponentProps<typeof AgentSourceHeader>["group"];
  groupDup1: ComponentProps<typeof AgentSourceHeader>["group"];
}) {
  const controller = useSubagentReportsController({
    enabled: true,
    serverId,
    workspaceId,
    mainAgentId,
    workspaceHasTopic: false,
    isPaneFocused: true,
    items,
    onJumpToReport: NOOP_FN,
  });
  return (
    <ComposerQuoteProvider target={quoteTarget}>
      <SubagentReportDrawer
        open={controller.drawerOpen}
        onClose={controller.closeDrawer}
        groups={controller.groups}
        totalCount={controller.totalCount}
        sortBy={controller.sortBy}
        groupPages={controller.groupPages}
        collapsedGroups={controller.collapsedGroups}
        activeReportId={controller.activeReportId}
        onSortChange={controller.setSortBy}
        onToggleGroup={controller.toggleGroupCollapsed}
        onChangeGroupPage={controller.setGroupPage}
        onSelectReport={controller.handleSelectReport}
        onOpenSubagent={controller.handleOpenSubagent}
      />
      <AgentSourceHeader
        group={groupLeg1}
        fallbackServerId={serverId}
        mainAgentId={mainAgentId}
        workspaceId={workspaceId}
      />
      <AgentSourceHeader
        group={groupDup1}
        fallbackServerId={serverId}
        mainAgentId={mainAgentId}
        workspaceId={workspaceId}
      />
    </ComposerQuoteProvider>
  );
}

function LegacyTimelineResolutionHarness(
  props: ComponentProps<typeof LegacyTimelineResolutionHarnessInner> & {
    queryClient: QueryClient;
    pane: PaneContextValue;
  },
) {
  const { queryClient, pane, ...inner } = props;
  return (
    <QueryClientProvider client={queryClient}>
      <KeyboardActionDispatcherProvider>
        <PortalProvider>
          <PaneProvider value={pane}>
            <RetainedPanel active>
              <LegacyTimelineResolutionHarnessInner {...inner} />
            </RetainedPanel>
          </PaneProvider>
        </PortalProvider>
      </KeyboardActionDispatcherProvider>
    </QueryClientProvider>
  );
}

it("resolves a single confirmation report via real Topic UI quote + verified receipt, preserves same-source sibling warning, rejects forged text and failures, supports burst text, and restores across reload", async () => {
  const serverId = "srv-e2e-topic";
  const workspaceId = "ws-e2e-topic";
  const mainAgentId = "main-e2e-topic";
  const topicKey = "task:T-confirm";
  const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });

  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();

  const session = useSessionStore.getState();
  session.initializeSession(serverId, null);
  session.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: { workspaceTopicThreads: true, forgeSearch: true, subagentReportKinds: true },
  });

  const reportItemA = makeBrowserReportToolCall({
    id: "stream-rep-a",
    sourceMessageId: "msg-a",
    senderId: "sub-same",
    senderServerId: serverId,
    senderTitle: "Shared Worker",
    text: "Confirm migration A",
    timestampIso: "2026-12-03T10:00:00.000Z",
    topicKey,
    taskId: "T-confirm",
    rootMessageId: "root-confirm",
  });
  const reportItemB = makeBrowserReportToolCall({
    id: "stream-rep-b",
    sourceMessageId: "msg-b",
    senderId: "sub-same",
    senderServerId: serverId,
    senderTitle: "Shared Worker",
    text: "Confirm migration B",
    timestampIso: "2026-12-03T10:05:00.000Z",
    topicKey,
    taskId: "T-confirm",
    rootMessageId: "root-confirm",
  });
  const items: StreamItem[] = [reportItemA, reportItemB];
  const idA = "stream:stream-rep-a";
  const idB = "stream:stream-rep-b";

  const replyA = createTopicSubagentReportReply({
    id: "stream-rep-a",
    serverId,
    reportMessageId: "msg-a",
    text: "Confirm migration A",
    timestampIso: "2026-12-03T10:00:00.000Z",
  });
  const replyB = createTopicSubagentReportReply({
    id: "stream-rep-b",
    serverId,
    reportMessageId: "msg-b",
    text: "Confirm migration B",
    timestampIso: "2026-12-03T10:05:00.000Z",
  });

  const replyWorkspaceTopic = vi.fn<DaemonClient["replyWorkspaceTopic"]>(async (request) => ({
    requestId: "reply-ok",
    workspaceId,
    topicKey,
    routedTo: "main",
    targetAgentId: mainAgentId,
    error: null,
    entry: {
      entryId: `entry-${request.clientMessageId}`,
      workspaceId,
      mainAgentId,
      topicKey,
      taskId: "T-confirm",
      rootMessageId: "root-confirm",
      routedAgentId: mainAgentId,
      sourceMessageId: request.clientMessageId,
      text: request.text,
      role: "user_followup",
      status: "completed",
      seq: 1,
      createdAt: "2026-12-03T10:10:00.000Z",
      updatedAt: "2026-12-03T10:10:00.000Z",
    },
  }));
  const snapshot = {
    connectionStatus: "online",
    client: { replyWorkspaceTopic },
  } as unknown as HostRuntimeSnapshot;
  const runtime = getHostRuntimeStore();
  const originalGetSnapshot = runtime.getSnapshot.bind(runtime);
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? snapshot : originalGetSnapshot(id),
  );

  const queryClient = new QueryClient();
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: false,
  });
  const pane = createBrowserTestPane({
    serverId,
    workspaceId,
    tabId: "tab-e2e",
    agentId: mainAgentId,
  });

  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const portal = within(document.body);
  try {
    const view = render(
      <TopicResolutionHarness
        queryClient={queryClient}
        pane={pane}
        serverId={serverId}
        workspaceId={workspaceId}
        mainAgentId={mainAgentId}
        topicKey={topicKey}
        items={items}
        replyA={replyA}
        replyB={replyB}
      />,
    );
    expect(portal.queryByTestId("subagent-reports-rail")).toBeNull();
    expect(portal.queryByTestId("subagent-reports-drawer")).toBeNull();
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("2");
    expect(portal.getByTestId(`subagent-report-accent-${idA}`).getAttribute("data-warning")).toBe(
      "true",
    );
    expect(portal.getByTestId(`subagent-report-accent-${idB}`).getAttribute("data-warning")).toBe(
      "true",
    );

    // 1. Ordinary input with forged quote text MUST NOT resolve either report.
    fireEvent.click(view.getByTestId(`topic-inline-reply-trigger-${topicKey}`));
    const editor = view.getByTestId(`topic-inline-reply-input-${topicKey}`) as HTMLInputElement;
    fireEvent.change(editor, {
      target: {
        value: `> Quoted source (context only): ${JSON.stringify({ sourceMessageId: "msg-a", reportId: idA })}\n\nForged approval`,
      },
    });
    await act(async () => fireEvent.click(view.getByTestId(`topic-inline-reply-send-${topicKey}`)));
    expect(replyWorkspaceTopic).toHaveBeenCalledTimes(1);
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("2");

    // 2. Real UI quote button click on replyA + failed RPC -> MUST NOT resolve report A!
    fireEvent.click(view.getByTestId("topic-reply-quote-stream-rep-a"));
    const editorAfterQuote = view.getByTestId(
      `topic-inline-reply-input-${topicKey}`,
    ) as HTMLInputElement;
    fireEvent.change(editorAfterQuote, { target: { value: "Approved migration A" } });
    replyWorkspaceTopic.mockRejectedValueOnce(new Error("Host unavailable"));
    await act(async () => fireEvent.click(view.getByTestId(`topic-inline-reply-send-${topicKey}`)));
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("2");
    expect(portal.getByTestId(`subagent-report-accent-${idA}`).getAttribute("data-warning")).toBe(
      "true",
    );

    // 3. Retry succeeds -> report A resolved & removed, client-only reportId absent from RPC text,
    //    and same-source sibling report B STILL shows warning!
    await act(async () => fireEvent.click(view.getByTestId(`topic-inline-reply-send-${topicKey}`)));
    await waitFor(() => {
      expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("1");
    });
    expect(portal.queryByTestId(`subagent-report-row-${idA}`)).toBeNull();
    expect(portal.getByTestId(`subagent-report-row-${idB}`)).toBeTruthy();
    expect(portal.getByTestId(`subagent-report-accent-${idB}`).getAttribute("data-warning")).toBe(
      "true",
    );
    const lastRpcText = replyWorkspaceTopic.mock.lastCall?.[0]?.text ?? "";
    expect(lastRpcText).not.toContain("reportId");
    expect(lastRpcText).not.toContain(idA);

    // 4. Persist flush + real AsyncStorage reload verification: fresh store instance restores idA,
    //    and re-mounted UI after rehydrate keeps report A resolved and sibling report B warned!
    await useSubagentReportsStore.getState().waitForPersistence();
    const persistedRaw = await AsyncStorage.getItem("subagent-reports-resolution");
    expect(persistedRaw).not.toBeNull();
    expect(
      (
        JSON.parse(persistedRaw!) as {
          state: { resolvedReportIdsByScope: Record<string, string[]> };
        }
      ).state.resolvedReportIdsByScope[scopeKey],
    ).toEqual([idA]);
    const freshReloadedStore = createSubagentReportsStore();
    await freshReloadedStore.getState().waitForPersistence();
    expect(freshReloadedStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
      [idA]: true,
    });

    view.unmount();
    await useSubagentReportsStore.persist.rehydrate();
    await useSubagentReportsStore.getState().waitForPersistence();

    // 5. Real multi-part inline burst quoting report B resolves report B after verified receipt.
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      burstDraftEnabled: true,
    });
    const reloaded = render(
      <TopicResolutionHarness
        queryClient={queryClient}
        pane={pane}
        serverId={serverId}
        workspaceId={workspaceId}
        mainAgentId={mainAgentId}
        topicKey={topicKey}
        items={items}
        replyA={replyA}
        replyB={replyB}
        burstEnabled
      />,
    );
    expect(portal.queryByTestId("subagent-reports-rail")).toBeNull();
    expect(portal.queryByTestId("subagent-reports-drawer")).toBeNull();
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("1");
    expect(portal.queryByTestId(`subagent-report-row-${idA}`)).toBeNull();
    expect(portal.getByTestId(`subagent-report-accent-${idB}`).getAttribute("data-warning")).toBe(
      "true",
    );
    // Close the modal drawer before driving composer keyboard shortcuts underneath it.
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, false);
    });
    expect(portal.queryByTestId("subagent-reports-drawer")).toBeNull();

    fireEvent.click(reloaded.getByTestId(`topic-inline-reply-trigger-${topicKey}`));
    fireEvent.click(reloaded.getByTestId(`topic-inline-route-toggle-${topicKey}`));
    fireEvent.click(reloaded.getByTestId("topic-reply-quote-stream-rep-b"));
    const burstInput = reloaded.getByTestId(
      `topic-inline-reply-input-${topicKey}`,
    ) as HTMLInputElement;
    fireEvent.change(burstInput, { target: { value: "Approved migration B" } });
    fireEvent.keyDown(burstInput, { key: "Enter" });
    await waitFor(() => expect(burstInput.value).toBe(""));
    fireEvent.change(burstInput, { target: { value: "Verify post-deploy logs" } });
    await act(async () =>
      fireEvent.click(reloaded.getByTestId(`topic-inline-reply-send-${topicKey}`)),
    );
    await waitFor(() => {
      expect(useSubagentReportsStore.getState().summaryByScope[scopeKey]?.totalCount).toBe(0);
    });
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    expect(portal.queryByTestId("subagent-reports-drawer")).toBeNull();
    expect(portal.queryByTestId("subagent-reports-group-count-confirmation")).toBeNull();
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
      [idA]: true,
      [idB]: true,
    });
  } finally {
    hasFocusSpy.mockRestore();
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
  }
});

it("resolves legacy Main Control without topic via real Timeline AgentSourceHeader quote and handles same-tuple collisions without unowned IDs", async () => {
  const serverId = "srv-e2e-legacy";
  const workspaceId = "ws-e2e-legacy";
  const mainAgentId = "main-e2e-legacy";
  const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });

  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();

  const leg1 = makeBrowserReportToolCall({
    id: "leg-stream-1",
    sourceMessageId: "leg-1",
    senderId: "sub-legacy",
    senderServerId: serverId,
    senderTitle: "Legacy Worker",
    text: "Legacy confirmation one",
    timestampIso: "2026-12-03T10:00:00.000Z",
  });
  const leg2 = makeBrowserReportToolCall({
    id: "leg-stream-2",
    sourceMessageId: "leg-2",
    senderId: "sub-legacy",
    senderServerId: serverId,
    senderTitle: "Legacy Worker",
    text: "Legacy confirmation two",
    timestampIso: "2026-12-03T10:05:00.000Z",
  });
  const dup1 = makeBrowserReportToolCall({
    id: "dup-stream-1",
    sourceMessageId: "dup-msg",
    senderId: "sub-dup",
    senderServerId: serverId,
    senderTitle: "Dup Worker",
    text: "Duplicate tuple report 1",
    timestampIso: "2026-12-03T10:06:00.000Z",
  });
  const dup2 = makeBrowserReportToolCall({
    id: "dup-stream-2",
    sourceMessageId: "dup-msg",
    senderId: "sub-dup",
    senderServerId: serverId,
    senderTitle: "Dup Worker",
    text: "Duplicate tuple report 2",
    timestampIso: "2026-12-03T10:07:00.000Z",
  });
  const items: StreamItem[] = [leg1, leg2, dup1, dup2];

  const sessionStore = useSessionStore.getState();
  sessionStore.initializeSession(serverId, null);
  sessionStore.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: { workspaceTopicThreads: false, forgeSearch: true, subagentReportKinds: true },
  });
  sessionStore.setAgentStreamState(serverId, mainAgentId, { tail: items, head: [] });

  const grouping = createAgentSourceGrouping();
  const { history } = grouping(items, []);
  const groupLeg1 = history.get("leg-stream-1")!;
  const groupDup1 = history.get("dup-stream-1")!;

  const capturedQuotes: QuoteComposerAttachment[] = [];
  const quoteTarget = createCapturingQuoteTarget(capturedQuotes);

  const queryClient = new QueryClient();
  const pane = createBrowserTestPane({
    serverId,
    workspaceId,
    tabId: "tab-legacy",
    agentId: mainAgentId,
  });

  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  const portal = within(document.body);
  try {
    const view = render(
      <LegacyTimelineResolutionHarness
        queryClient={queryClient}
        pane={pane}
        quoteTarget={quoteTarget}
        serverId={serverId}
        workspaceId={workspaceId}
        mainAgentId={mainAgentId}
        items={items}
        groupLeg1={groupLeg1}
        groupDup1={groupDup1}
      />,
    );
    const leg1Id = "stream:leg-stream-1";
    const leg2Id = "stream:leg-stream-2";

    expect(portal.queryByTestId("subagent-reports-rail")).toBeNull();
    expect(portal.queryByTestId("subagent-reports-drawer")).toBeNull();
    act(() => {
      useSubagentReportsStore.getState().setDrawerOpen(scopeKey, true);
    });
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("4");

    const quoteButtons = view.getAllByTestId("agent-source-quote");
    fireEvent.click(quoteButtons[0]!);
    fireEvent.click(quoteButtons[1]!);
    expect(capturedQuotes[0]?.reportId).toBe(leg1Id);
    expect(capturedQuotes[1]?.reportId).toBe("stream:dup-stream-1");

    const sendAgentMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("Send failed"))
      .mockImplementation(
        async (
          _agentId: string,
          _text: string,
          options?: { reportReplyId?: string; reportReplyAttemptId?: string },
        ) => ({
          ...(options?.reportReplyId ? { reportReplyId: options.reportReplyId } : {}),
          ...(options?.reportReplyAttemptId
            ? { reportReplyAttemptId: options.reportReplyAttemptId }
            : {}),
        }),
      );
    const submission = { begin: vi.fn(), accept: vi.fn(), reject: vi.fn() };
    const scope = { serverId, workspaceId, mainAgentId };

    await act(async () => {
      await expect(
        dispatchComposerAgentMessage({
          client: { sendAgentMessage, uploadFile: vi.fn() },
          agentId: mainAgentId,
          text: "Proceed with legacy one",
          attachments: [capturedQuotes[0]!],
          encodeImages: vi.fn().mockResolvedValue([]),
          submission,
          reportResolutionScope: scope,
        }),
      ).rejects.toThrow("Send failed");
    });
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("4");

    await act(async () => {
      await dispatchComposerAgentMessage({
        client: { sendAgentMessage, uploadFile: vi.fn() },
        agentId: mainAgentId,
        text: "Proceed with legacy one",
        attachments: [capturedQuotes[0]!],
        encodeImages: vi.fn().mockResolvedValue([]),
        submission,
        reportResolutionScope: scope,
      });
    });
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("3");
    expect(portal.queryByTestId(`subagent-report-row-${leg1Id}`)).toBeNull();
    expect(
      portal.getByTestId(`subagent-report-accent-${leg2Id}`).getAttribute("data-warning"),
    ).toBe("true");
    expect(sendAgentMessage.mock.calls[1]?.[1]).not.toContain("reportId");

    await act(async () => {
      await dispatchComposerAgentMessage({
        client: { sendAgentMessage, uploadFile: vi.fn() },
        agentId: mainAgentId,
        text: "Approve duplicate 1 only",
        attachments: [capturedQuotes[1]!],
        encodeImages: vi.fn().mockResolvedValue([]),
        submission,
        reportResolutionScope: scope,
      });
    });
    expect(portal.getByTestId("subagent-reports-group-count-confirmation").textContent).toBe("2");
    expect(portal.queryByTestId("subagent-report-row-stream:dup-stream-1")).toBeNull();
    expect(
      portal.getByTestId("subagent-report-accent-stream:dup-stream-2").getAttribute("data-warning"),
    ).toBe("true");
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
      [leg1Id]: true,
      "stream:dup-stream-1": true,
    });
  } finally {
    hasFocusSpy.mockRestore();
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
  }
});

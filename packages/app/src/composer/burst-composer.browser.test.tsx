import React from "react";
import { classifyMainControlRouteDraft } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { createMessageSubmissionWriter } from "./submission/writer";
import { dispatchComposerAgentMessage, type ComposerSendClient } from "./actions";
import type { MessagePayload, ResolveBurstTopicDelivery } from "./types";
import type { AttachmentMetadata, UserComposerAttachment } from "@/attachments/types";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { prepareTopicComposerSubmission, resolveCompactTopicDelivery } from "@/panels/agent-panel";
import { resolveQuotedTopicRoutingTarget } from "./actions";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { agentCommandsQueryKey } from "@/agent-commands/cache";
import { useSessionStore } from "@/stores/session-store";
import { createUserMessage } from "@/types/stream";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useAgentInputDraft } from "./draft/input-draft";
import { Composer } from "./index";
import type { MainControlRouteScope } from "./main-control-route";

const sendAgentMessage = vi.fn<ComposerSendClient["sendAgentMessage"]>();
const fakeClient: ComposerSendClient = { sendAgentMessage, uploadFile: vi.fn() };

beforeEach(() => {
  vi.stubGlobal("React", React);
  sendAgentMessage.mockReset();
});

afterEach(() => {
  cleanup();
  __setAttachmentStoreForTests(null);
  useSessionStore.getState().clearSession(serverId);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const serverId = "burst-browser-host";

interface ComposerTestOptions {
  mainControlRoute?: MainControlRouteScope;
  settings?: Partial<typeof DEFAULT_CLIENT_SETTINGS>;
  draftKey?: string;
  resolveBurstTopicDelivery?: ResolveBurstTopicDelivery;
  onSubmit?: (payload: MessagePayload) => Promise<void>;
  onSide?: () => Promise<void>;
}

function DraftComposer({
  agentId,
  compact,
  options,
}: {
  agentId: string;
  compact: boolean;
  options: ComposerTestOptions;
}) {
  const draft = useAgentInputDraft({
    draftKey: options.draftKey ?? buildDraftStoreKey({ serverId, agentId }),
  });
  const onSubmitMessage = React.useCallback(
    (payload: MessagePayload) =>
      dispatchComposerAgentMessage({
        client: fakeClient,
        agentId,
        submission: createMessageSubmissionWriter(serverId),
        ...payload,
        encodeImages: async () => [],
      }),
    [agentId],
  );
  if (!draft.isHydrated) return null;
  return (
    <Composer
      serverId={serverId}
      agentId={agentId}
      isPaneFocused
      cwd="/test"
      workspaceId={options.mainControlRoute ? "work" : undefined}
      mainControlRoute={options.mainControlRoute}
      textSource={draft.textSource}
      textReplacement={draft.textReplacement}
      onChangeText={draft.editText}
      clearDraft={draft.clear}
      attachments={draft.attachments}
      onChangeAttachments={draft.setAttachments}
      submitButtonTestID="burst-browser-send"
      supportsBurstSubmission
      isCompactLayout={compact}
      topicDraftKey={options.draftKey}
      resolveBurstTopicDelivery={options.resolveBurstTopicDelivery}
      onSubmitMessage={options.onSubmit ?? onSubmitMessage}
      allowSideChat={Boolean(options.onSide)}
      onClientSlashCommand={options.onSide}
    />
  );
}

function createToast() {
  return { success: vi.fn(), error: vi.fn(), show: vi.fn(), copied: vi.fn() };
}

function mount(agentId: string, compact = false, options: ComposerTestOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_CLIENT_SETTINGS,
    burstDraftEnabled: true,
    sendShortcut: "mod-enter",
    ...options.settings,
  });
  const toast = createToast();
  const tree = (target: string, nextOptions = options) => {
    if (nextOptions.onSide)
      queryClient.setQueryData(agentCommandsQueryKey({ serverId, agentId: target }), []);
    const editor = (
      <DraftComposer
        key={nextOptions.draftKey ?? target}
        agentId={target}
        compact={compact}
        options={nextOptions}
      />
    );
    const dropZone = <FileDropZone>{editor}</FileDropZone>;
    return (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <SafeAreaProvider>
            <KeyboardProvider>
              <KeyboardActionDispatcherProvider>
                <KeyboardShiftProvider>
                  <PortalProvider>{dropZone}</PortalProvider>
                </KeyboardShiftProvider>
              </KeyboardActionDispatcherProvider>
            </KeyboardProvider>
          </SafeAreaProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    );
  };
  const view = render(tree(agentId));
  return {
    ...view,
    switchTo: (target: string, nextOptions?: ComposerTestOptions) =>
      view.rerender(tree(target, nextOptions)),
    editor: () => view.container.querySelector("textarea")!,
  };
}

function type(editor: HTMLTextAreaElement, text: string) {
  fireEvent.change(editor, { target: { value: text } });
}

function enter(editor: HTMLTextAreaElement, init: KeyboardEventInit = {}) {
  fireEvent.keyDown(editor, { key: "Enter", code: "Enter", ...init });
}

it("stages three ordered parts without sending, isolates targets, and commits once on empty Enter", async () => {
  sendAgentMessage.mockResolvedValue({});
  const view = mount("controller");
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  for (const sentence of ["第一句", "第二句", "第三句"]) {
    type(view.editor(), sentence);
    enter(view.editor());
    expect(view.editor().value).toBe("");
  }
  await act(async () => {});
  expect(sendAgentMessage).not.toHaveBeenCalled();

  view.switchTo("another-target");
  await waitFor(() => expect(view.getByTestId("composer-burst-count").textContent).toContain("0"));
  expect(sendAgentMessage).not.toHaveBeenCalled();
  view.switchTo("controller");
  await waitFor(() => expect(view.getByTestId("composer-burst-count").textContent).toContain("3"));

  enter(view.editor());
  await waitFor(() => expect(view.getByTestId("composer-burst-count").textContent).toContain("0"));
  expect(sendAgentMessage).toHaveBeenCalledExactlyOnceWith(
    "controller",
    "Part 1:\n第一句\n\nPart 2:\n第二句\n\nPart 3:\n第三句",
    expect.objectContaining({ messageId: expect.any(String), attachments: [], images: [] }),
  );
});

it("ignores composing and repeated Enter, preserves a failed group and retries its message ID", async () => {
  const receipt = Promise.withResolvers<unknown>();
  sendAgentMessage.mockReturnValueOnce(receipt.promise).mockResolvedValueOnce({});
  const view = mount("retry-target");
  await waitFor(() => expect(view.editor().disabled).toBe(false));

  type(view.editor(), "candidate");
  enter(view.editor(), { isComposing: true });
  fireEvent.keyDown(view.editor(), { key: "Enter", keyCode: 229 });
  expect(view.editor().value).toBe("candidate");
  expect(view.getByTestId("composer-burst-count").textContent).toContain("0");

  enter(view.editor());
  enter(view.editor(), { repeat: true });
  expect(view.getByTestId("composer-burst-count").textContent).toContain("1");
  expect(sendAgentMessage).not.toHaveBeenCalled();
  type(view.editor(), "last part");
  enter(view.editor(), { ctrlKey: true });
  await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
  enter(view.editor(), { ctrlKey: true });
  expect(sendAgentMessage).toHaveBeenCalledTimes(1);

  await act(async () => receipt.reject(new Error("Host did not confirm the send")));
  expect(view.getByTestId("composer-error").textContent).toContain("Host did not confirm");
  expect(view.editor().value).toBe("last part");
  expect(view.getByTestId("composer-burst-count").textContent).toContain("1");

  fireEvent.click(view.getByTestId("burst-browser-send"));
  await waitFor(() => expect(view.getByTestId("composer-burst-count").textContent).toContain("0"));
  expect(view.editor().value).toBe("");
  expect(sendAgentMessage).toHaveBeenCalledTimes(2);
  expect(sendAgentMessage.mock.calls[1]).toEqual(sendAgentMessage.mock.calls[0]);
});

it("reuses the ID after undoing a clear and gives an identical rebuilt group a new ID", async () => {
  const submit = vi.fn<(payload: MessagePayload) => Promise<void>>();
  submit.mockRejectedValueOnce(new Error("First receipt failed"));
  submit.mockRejectedValueOnce(new Error("Second receipt failed"));
  submit.mockResolvedValue(undefined);
  const view = mount("group-identity", false, { onSubmit: submit });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  const stage = () => {
    type(view.editor(), "Repeat this draft");
    enter(view.editor());
  };
  const send = () => fireEvent.click(view.getByTestId("burst-browser-send"));
  const clear = () => fireEvent.click(view.getByRole("button", { name: "Clear" }));

  stage();
  send();
  await waitFor(() =>
    expect(view.getByTestId("composer-error").textContent).toBe("First receipt failed"),
  );
  const first = submit.mock.calls[0][0].clientMessageId;
  clear();
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  send();
  await waitFor(() =>
    expect(view.getByTestId("composer-error").textContent).toBe("Second receipt failed"),
  );
  expect(submit.mock.calls[1][0].clientMessageId).toBe(first);
  clear();
  stage();
  send();
  await waitFor(() =>
    expect(view.getByTestId("composer-burst-count").textContent).toBe("0 unsent parts"),
  );
  expect(submit.mock.calls[2][0].clientMessageId).not.toBe(first);
});

it("keeps a rewritten tail after a delayed receipt for the previous tail", async () => {
  const agentId = "tail-revision";
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const delayed = Promise.withResolvers<void>();
  const submit = vi
    .fn<(payload: MessagePayload) => Promise<void>>()
    .mockRejectedValueOnce(new Error("No receipt yet"))
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValue(undefined);
  const view = mount(agentId, false, { onSubmit: submit });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Tail only");
  const send = () => fireEvent.click(view.getByTestId("burst-browser-send"));
  send();
  await waitFor(() =>
    expect(view.getByTestId("composer-error").textContent).toBe("No receipt yet"),
  );
  send();
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  const first = submit.mock.calls[0][0].clientMessageId;
  expect(submit.mock.calls[1][0].clientMessageId).toBe(first);

  act(() => {
    const drafts = useDraftStore.getState();
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
    drafts.replaceDraftText({ draftKey, text: "Tail only" });
  });
  await act(async () => delayed.resolve());
  expect(view.editor().value).toBe("Tail only");
  expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("Tail only");
  send();
  await waitFor(() => expect(view.editor().value).toBe(""));
  expect(submit.mock.calls[2][0].clientMessageId).not.toBe(first);
});

it("stores attachments with their parts and keeps a second target's draft during a compact send", async () => {
  const receipt = Promise.withResolvers<unknown>();
  sendAgentMessage.mockReturnValueOnce(receipt.promise);
  const view = mount("compact-controller", true);
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  const draftKey = buildDraftStoreKey({ serverId, agentId: "compact-controller" });

  act(() =>
    useDraftStore.getState().updateDraftInput({
      draftKey,
      update: (draft) => ({
        ...draft,
        attachments: [
          { kind: "workspace_file", path: "src/first.ts", selection: { kind: "whole_file" } },
        ],
      }),
    }),
  );
  type(view.editor(), "Check the file");
  fireEvent.click(view.getByTestId("composer-burst-store"));
  expect(view.getByTestId("composer-burst-tray").textContent).toContain("src/first.ts");

  act(() =>
    useDraftStore.getState().updateDraftInput({
      draftKey,
      update: (draft) => ({
        ...draft,
        attachments: [
          {
            kind: "quote",
            id: "quote-2",
            label: "Reviewer",
            topicKey: "msg:review",
            rootMessageId: "review",
            sourceMessageId: "review-note",
            text: "Check edge cases\n\n保留原文末尾",
          },
          { kind: "quote", id: "quote-3", text: "Plain quote" },
        ],
      }),
    }),
  );
  type(view.editor(), "Then the note");
  fireEvent.click(view.getByTestId("burst-browser-send"));
  await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
  const call = sendAgentMessage.mock.calls[0];
  expect(call[0]).toBe("compact-controller");
  expect(call[1]).toContain('Part 1:\nCheck the file\n\n- Other attachment #1: "src/first.ts"');
  expect(call[1]).toContain(
    'Part 2:\n> Quoted source (context only): {"topicKey":"msg:review","rootMessageId":"review","sourceMessageId":"review-note","label":"Reviewer"}\n>\n> Check edge cases\n>\n> 保留原文末尾\n\n> Plain quote\n\nThen the note',
  );
  for (const text of ["Quoted source", "Check edge cases", "Plain quote"]) {
    expect(call[1].split(text)).toHaveLength(2);
  }
  expect(call[2]?.attachments).toEqual([
    expect.objectContaining({ text: "Workspace file: src/first.ts" }),
  ]);

  view.switchTo("compact-other");
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Separate draft");
  fireEvent.click(view.getByTestId("composer-burst-store"));
  await act(async () => receipt.resolve({}));
  expect(view.getByTestId("composer-burst-tray").textContent).toContain("Separate draft");
  expect(sendAgentMessage).toHaveBeenCalledTimes(1);

  view.switchTo("compact-controller");
  await waitFor(() => expect(view.getByTestId("composer-burst-count").textContent).toContain("0"));
  expect(view.editor().value).toBe("");
});

function setAttachments(draftKey: string, attachments: UserComposerAttachment[]) {
  act(() =>
    useDraftStore.getState().updateDraftInput({
      draftKey,
      update: (draft) => ({ ...draft, attachments }),
    }),
  );
}

const topic = {
  topicKey: "msg:topic-root",
  taskId: "topic-task",
  rootMessageId: "topic-root",
  promptPreview: "Topic",
  routeMode: "auto" as const,
  leadAgentId: "delegate",
};
const verifiedRoute = {
  status: "resolved" as const,
  scope: { ...topic, workspaceId: "ws", mainAgentId: "main" },
  recipient: { targetServerId: "lead-host", targetAgentId: "delegate" },
  delegationId: "delegation",
  routeRevision: "verified",
  allowedIntents: ["queue" as const],
};
const controlRoute = { route: verifiedRoute };
const topicDelivery = (text: string, supportsTopicThreads = true, control = controlRoute) =>
  resolveCompactTopicDelivery({
    serverId,
    workspaceId: "ws",
    agentId: "main",
    target: topic,
    text,
    supportsTopicThreads,
    control,
  });

function attachRuntimeClient(client: DaemonClient) {
  const runtime = getHostRuntimeStore();
  const getSnapshot = runtime.getSnapshot.bind(runtime);
  const snapshot: ReturnType<typeof getSnapshot> = {
    serverId,
    client,
    connectionStatus: "online",
    activeConnectionId: null,
    activeConnection: null,
    lastError: null,
    lastOnlineAt: null,
    agentDirectoryStatus: "ready",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: true,
    probeByConnectionId: new Map(),
    clientGeneration: 0,
    connectionEpoch: 0,
  };
  vi.spyOn(runtime, "getSnapshot").mockImplementation((id) =>
    id === serverId ? snapshot : getSnapshot(id),
  );
}

it("stores root text and routed quotes in separate boxes and sends both", async () => {
  const agentId = "root-quote-target";
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const ordinary = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({});
  attachRuntimeClient(client);
  const submit = vi.fn<(payload: MessagePayload) => Promise<void>>().mockResolvedValue(undefined);
  const resolveBurstTopicDelivery: ResolveBurstTopicDelivery = ({ text, attachments }) =>
    resolveQuotedTopicRoutingTarget({ attachments }) ? topicDelivery(text) : undefined;
  const view = mount(agentId, false, { onSubmit: submit, resolveBurstTopicDelivery });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Root draft");
  enter(view.editor());
  setAttachments(buildDraftStoreKey({ serverId, agentId }), [
    {
      kind: "quote",
      id: "topic-quote",
      text: "Reference for the delegate",
      topicKey: topic.topicKey,
      rootMessageId: topic.rootMessageId,
      taskId: topic.taskId,
    },
  ]);
  type(view.editor(), "Topic part");
  enter(view.editor());
  expect(view.editor().value).toBe("");
  expect(view.getByTestId("composer-burst-count").textContent).toBe("1 unsent part");
  expect(view.getAllByTestId("composer-burst-box").map((box) => box.textContent)).toEqual([
    "Root draft",
    "Topic part",
  ]);
  expect(submit).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Root draft" }));
  fireEvent.click(view.getByTestId("burst-browser-send"));
  await waitFor(() =>
    expect(ordinary).toHaveBeenCalledExactlyOnceWith(
      agentId,
      "Root draft",
      expect.objectContaining({ messageId: expect.any(String) }),
    ),
  );
  expect(submit).not.toHaveBeenCalled();
  await waitFor(() => expect(view.queryByTestId("composer-burst-box")).toBeNull());
  expect(view.getByTestId("composer-burst-tray").textContent).toContain("Topic part");
  fireEvent.click(view.getByTestId("burst-browser-send"));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: "Topic part",
        burstTopic: expect.objectContaining({ delivery: topicDelivery("Topic part") }),
      }),
    ),
  );
});

it("keeps the two compact recipient drafts separate and rechecks @main before packing images", async () => {
  const agentId = "main";
  const resolveBurstTopicDelivery: ResolveBurstTopicDelivery = ({ text }) => topicDelivery(text);
  const submit = vi.fn(async (payload: MessagePayload) => {
    prepareTopicComposerSubmission(
      topic,
      payload,
      controlRoute,
      resolveBurstTopicDelivery,
      "Target changed",
    );
  });
  const defaultDelivery = topicDelivery("")!;
  const mainDelivery = topicDelivery("@main")!;
  const a = { draftKey: defaultDelivery.scope, resolveBurstTopicDelivery, onSubmit: submit };
  const b = { ...a, draftKey: mainDelivery.scope };
  const view = mount(agentId, true, a);
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  const imageFile: UserComposerAttachment = {
    kind: "file",
    attachment: {
      type: "uploaded_file",
      id: "upload",
      mimeType: "image/png",
      fileName: "uploaded.png",
      size: 3,
      path: "uploaded.png",
    },
  };
  setAttachments(a.draftKey, [imageFile]);
  type(view.editor(), "Unstaged for the delegate");
  view.switchTo(agentId, b);
  await waitFor(() => expect(view.editor().value).toBe(""));
  expect(view.queryByText("uploaded.png")).toBeNull();
  view.switchTo(agentId, a);
  await waitFor(() => expect(view.editor().value).toBe("Unstaged for the delegate"));
  expect(view.getByText("uploaded.png")).toBeTruthy();

  fireEvent.click(view.getByTestId("composer-burst-store"));
  type(view.editor(), "@主控 for main");
  fireEvent.click(view.getByTestId("burst-browser-send"));
  expect(submit).not.toHaveBeenCalled();
  expect(view.getByTestId("composer-error")).toBeTruthy();
  expect(view.editor().value).toBe("@主控 for main");

  type(view.editor(), "@main first");
  setAttachments(a.draftKey, [imageFile]);
  fireEvent.click(view.getByTestId("composer-burst-store"));
  expect(view.getAllByTestId("composer-burst-box").map((box) => box.textContent)).toEqual([
    "Unstaged for the delegate",
    "@main first",
  ]);
  expect(view.getByTestId("composer-burst-count").textContent).toBe("1 unsent part");
  type(view.editor(), "@主控 second");
  enter(view.editor(), { ctrlKey: true });
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  const payload = submit.mock.calls[0][0];
  expect(payload.text).toContain('Part 1:\n@main first\n\n- Image #1: "uploaded.png"');
  expect(payload.burstTopic?.delivery).toEqual(mainDelivery);
  expect(
    prepareTopicComposerSubmission(
      topic,
      payload,
      controlRoute,
      resolveBurstTopicDelivery,
      "Target changed",
    ),
  ).toMatchObject({
    target: { routeMode: "main" },
    control: { expectedBurstRecipient: { kind: "main", agentId } },
  });
  expect(() =>
    prepareTopicComposerSubmission(
      topic,
      payload,
      controlRoute,
      () => defaultDelivery,
      "Target changed",
    ),
  ).toThrow("Target changed");
  await waitFor(() => expect(view.queryByTestId("composer-burst-box")).toBeNull());
  expect(view.getByTestId("composer-burst-tray").textContent).toContain(
    "Unstaged for the delegate",
  );
  type(view.editor(), "Delegate second");
  enter(view.editor(), { ctrlKey: true });
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1][0].text).toContain('Other attachment #1: "uploaded.png"');
  expect(submit.mock.calls[1][0].burstTopic?.delivery.attachmentProfile).toBeUndefined();
  expect(topicDelivery("@main", false)?.attachmentProfile).toBeUndefined();
});

it("sends only the current tail with the configured shortcut while the tray is off", async () => {
  sendAgentMessage.mockResolvedValue({});
  const view = mount("toggle-target");
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Keep me staged");
  enter(view.editor());
  const toggle = view.getByTestId("composer-burst-toggle");
  fireEvent.click(toggle);
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());

  type(view.editor(), "Fast send");
  enter(view.editor());
  expect(sendAgentMessage).not.toHaveBeenCalled();
  enter(view.editor(), { ctrlKey: true });
  await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
  expect(sendAgentMessage.mock.calls[0][1]).toBe("Fast send");

  await waitFor(() =>
    expect(view.getByTestId("composer-burst-toggle").getAttribute("aria-disabled")).not.toBe(
      "true",
    ),
  );
  fireEvent.click(view.getByTestId("composer-burst-toggle"));
  await waitFor(() =>
    expect(view.getByTestId("composer-burst-tray").textContent).toContain("Keep me staged"),
  );
});

it("runs the client slash action from both burst entry points and retains the staged group", async () => {
  const onSide = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const view = mount("slash-target", true, { onSide });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Retained part");
  fireEvent.click(view.getByTestId("composer-burst-store"));

  for (const submit of [
    () => fireEvent.click(view.getByTestId("composer-burst-store")),
    () => enter(view.editor(), { ctrlKey: true }),
  ]) {
    type(view.editor(), "/side");
    submit();
    await waitFor(() => expect(view.editor().value).toBe(""));
  }
  expect(onSide).toHaveBeenCalledTimes(2);
  expect(view.getByTestId("composer-burst-tray").textContent).toContain("Retained part");
  expect(sendAgentMessage).not.toHaveBeenCalled();
});

it("keeps compact Stop distinct from Send during an active turn with a staged part", async () => {
  const agentId = "stop-target";
  useSessionStore.getState().initializeSession(serverId, null);
  const view = mount(agentId, true);
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Part to send");
  fireEvent.click(view.getByTestId("composer-burst-store"));
  act(() =>
    useSessionStore.getState().beginAgentMessageSubmission(
      serverId,
      agentId,
      createUserMessage({
        clientMessageId: "active-turn",
        text: "Previous message",
        timestamp: new Date(),
      }),
    ),
  );
  const stop = view.getByRole("button", { name: "Stop agent" });
  expect(stop).not.toBe(view.getByTestId("burst-browser-send"));
  expect(view.getByRole("button", { name: "Send 1 part" })).toBe(
    view.getByTestId("burst-browser-send"),
  );
});

it("blocks both actions during image persistence and attaches to the initiating draft after switching", async () => {
  const saved = Promise.withResolvers<AttachmentMetadata>();
  const save = vi.fn(() => saved.promise);
  __setAttachmentStoreForTests({
    storageType: "web-indexeddb",
    save,
    encodeBase64: async () => "cG5n",
    resolvePreviewUrl: async () => "",
    delete: async () => {},
    garbageCollect: async () => {},
  });
  const agentId = "drop-owner";
  const a = { draftKey: "compact-drop-recipient-a" };
  const b = { draftKey: "compact-drop-recipient-b" };
  const view = mount(agentId, true, a);
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Keep for A");
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["png"], "held.png", { type: "image/png" }));
  const makeDragEvent = (eventName: string) =>
    new DragEvent(eventName, {
      bubbles: true,
      cancelable: true,
      dataTransfer,
    });
  await waitFor(() => expect(fireEvent(view.editor(), makeDragEvent("dragover"))).toBe(false));
  fireEvent(view.editor(), makeDragEvent("drop"));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  enter(view.editor());
  enter(view.editor(), { ctrlKey: true });
  fireEvent.click(view.getByTestId("composer-burst-store"));
  fireEvent.click(view.getByTestId("burst-browser-send"));
  expect(view.getByTestId("composer-burst-count").textContent).toContain("0");
  expect(view.editor().value).toBe("Keep for A");
  expect(sendAgentMessage).not.toHaveBeenCalled();

  view.switchTo(agentId, b);
  await waitFor(() => expect(view.editor().value).toBe(""));
  type(view.editor(), "Store to B while A is busy");
  fireEvent.click(view.getByTestId("composer-burst-store"));
  expect(view.getByTestId("composer-burst-count").textContent).toContain("1");
  const image: AttachmentMetadata = {
    id: "held",
    storageKey: "held",
    storageType: "web-indexeddb",
    fileName: "held.png",
    mimeType: "image/png",
    createdAt: 0,
  };
  await act(async () => saved.resolve(image));
  expect(useDraftStore.getState().drafts[a.draftKey]?.input.attachments).toEqual([
    { kind: "image", metadata: image },
  ]);
  expect(useDraftStore.getState().drafts[b.draftKey]?.input.attachments ?? []).toEqual([]);

  view.switchTo(agentId, a);
  await waitFor(() => expect(view.editor().value).toBe("Keep for A"));
  fireEvent.click(view.getByTestId("composer-burst-store"));
  expect(view.getByTestId("composer-burst-tray").textContent).toContain("held.png");
  expect(sendAgentMessage).not.toHaveBeenCalled();
});

const buildSpecialist = { kind: "agent", id: "99e2217a-475b-4ca0-97ba-814248465dee" } as const;
const buildRoute: MainControlRouteScope = {
  contextKey: "build-specialist",
  canRequest: () => true,
  classify: (parts, hasAttachments) =>
    classifyMainControlRouteDraft(
      parts,
      [{ title: "build", target: buildSpecialist }],
      hasAttachments,
    ),
  resolveTarget: (target) => ({ target, key: target.id, canWrite: () => true }),
};

const buildColonPrompts = ["@build：检查这个文件", "@build:检查这个文件"];

it.each(["@build review this", ...buildColonPrompts])(
  "sends %s with the matching file to Main Control and routes by title after removing it",
  async (text) => {
    const agentId = `file-route-controller-${text}`;
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const direct = vi.fn<DaemonClient["sendAgentMessage"]>().mockResolvedValue({});
    Object.assign(client, { sendAgentMessage: direct });
    attachRuntimeClient(client);
    useSessionStore.getState().initializeSession(serverId, client);
    sendAgentMessage.mockResolvedValue({});
    const view = mount(agentId, false, { mainControlRoute: buildRoute });
    await waitFor(() => expect(view.editor().disabled).toBe(false));
    const draftKey = buildDraftStoreKey({ serverId, agentId });

    const uploaded = {
      type: "uploaded_file",
      id: "upload-build",
      mimeType: "text/plain",
      fileName: "build",
      size: 8,
      path: "uploads/build",
    } as const;
    const notes = {
      ...uploaded,
      id: "upload-notes",
      fileName: "notes.txt",
      path: "uploads/notes.txt",
    } as const;
    const notesFile = { kind: "file", attachment: notes } satisfies UserComposerAttachment;
    const workspaceFile = {
      kind: "workspace_file",
      path: "build",
      selection: { kind: "line_range", startLine: 2, endLine: 5 },
    } satisfies UserComposerAttachment;
    const fileCases = [
      {
        file: workspaceFile,
        expected: {
          type: "text",
          mimeType: "text/plain",
          title: "build",
          text: "Workspace file: build\nLines: 2-5",
        },
      },
      {
        file: { kind: "file", attachment: uploaded } satisfies UserComposerAttachment,
        expected: uploaded,
      },
    ];
    for (const [index, { file, expected }] of fileCases.entries()) {
      setAttachments(draftKey, [file, notesFile]);
      type(view.editor(), text);
      fireEvent.click(view.getByTestId("burst-browser-send"));
      await waitFor(() => expect(view.editor().value).toBe(""));
      expect(direct).not.toHaveBeenCalled();
      expect(useSessionStore.getState().sessions[serverId]?.queuedMessages).toEqual(new Map());
      expect(sendAgentMessage).toHaveBeenNthCalledWith(
        index + 1,
        agentId,
        text,
        expect.objectContaining({ attachments: [expected, notes] }),
      );
    }

    setAttachments(draftKey, [workspaceFile, notesFile]);
    type(view.editor(), text);
    const buildPill = view.getByTestId("composer-workspace-file-attachment-pill");
    fireEvent.click(
      within(buildPill.parentElement!).getByRole("button", { name: "Remove file attachment" }),
    );
    expect(view.queryByTestId("composer-workspace-file-attachment-pill")).toBeNull();
    expect(view.getByTestId("composer-file-attachment-pill").textContent).toContain("notes.txt");
    expect(view.editor().value).toBe(text);
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() =>
      expect(direct).toHaveBeenCalledExactlyOnceWith(
        buildSpecialist.id,
        text,
        expect.objectContaining({ attachments: [notes] }),
      ),
    );
    expect(sendAgentMessage).toHaveBeenCalledTimes(2);
  },
);

it.each(buildColonPrompts)("sends %s to the specialist without attachments", async (text) => {
  const agentId = `no-attachment-route-controller-${text}`;
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const direct = vi.fn<DaemonClient["sendAgentMessage"]>().mockResolvedValue({});
  Object.assign(client, { sendAgentMessage: direct });
  attachRuntimeClient(client);
  sendAgentMessage.mockResolvedValue({});
  const view = mount(agentId, false, { mainControlRoute: buildRoute });
  await waitFor(() => expect(view.editor().disabled).toBe(false));

  type(view.editor(), text);
  fireEvent.click(view.getByTestId("burst-browser-send"));

  await waitFor(() => expect(view.editor().value).toBe(""));
  expect(direct).toHaveBeenCalledExactlyOnceWith(
    buildSpecialist.id,
    text,
    expect.objectContaining({ attachments: [], images: [] }),
  );
  expect(sendAgentMessage).not.toHaveBeenCalled();
});

it.each(["default queue", "alternate queue"] as const)(
  "puts an explicit specialist on the recipient queue through %s",
  async (action) => {
    const agentId = `queue-route-controller-${action}`;
    const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
    const direct = vi.fn<DaemonClient["sendAgentMessage"]>().mockResolvedValue({});
    Object.assign(client, { sendAgentMessage: direct });
    attachRuntimeClient(client);
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession(serverId, client);
    const alternate = action === "alternate queue";
    for (const recipientId of alternate ? [agentId, buildSpecialist.id] : [buildSpecialist.id]) {
      sessionStore.beginAgentMessageSubmission(
        serverId,
        recipientId,
        createUserMessage({
          clientMessageId: `active-${recipientId}`,
          text: "Previous message",
          timestamp: new Date(),
        }),
      );
    }
    const view = mount(agentId, false, {
      mainControlRoute: buildRoute,
      settings: {
        burstDraftEnabled: !alternate,
        sendBehavior: alternate ? "steer" : "queue",
        sendShortcut: alternate ? "enter" : "mod-enter",
      },
    });
    await waitFor(() => expect(view.editor().disabled).toBe(false));
    const text = "@build review this later";
    type(view.editor(), text);
    if (alternate) enter(view.editor(), { ctrlKey: true });
    else fireEvent.click(view.getByTestId("burst-browser-send"));

    await waitFor(() => expect(view.editor().value).toBe(""));
    const queue = useSessionStore.getState().sessions[serverId]?.queuedMessages;
    expect([...queue!.entries()]).toEqual([
      [buildSpecialist.id, [{ id: expect.any(String), text, attachments: [] }]],
    ]);
    expect(direct).not.toHaveBeenCalled();
    expect(sendAgentMessage).not.toHaveBeenCalled();
  },
);

it("cancels superseded previews and sends normally while a recommendation is pending", async () => {
  const agentId = "route-pending";
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  attachRuntimeClient(client);
  const stale =
    Promise.withResolvers<Awaited<ReturnType<typeof client.recommendMainControlRoute>>>();
  const later =
    Promise.withResolvers<Awaited<ReturnType<typeof client.recommendMainControlRoute>>>();
  const recommend = vi
    .fn<DaemonClient["recommendMainControlRoute"]>()
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(later.promise);
  Object.assign(client, { recommendMainControlRoute: recommend });
  const ordinary = vi.fn<(payload: MessagePayload) => Promise<void>>().mockResolvedValue(undefined);
  const direct = vi.fn<(payload: MessagePayload) => Promise<void>>();
  const view = mount(agentId, false, {
    onSubmit: ordinary,
    mainControlRoute: {
      modelKey: "configured",
      contextKey: "test-context",
      canRequest: () => true,
      classify: () => ({ kind: "unresolved" }),
      resolveTarget: (target) => ({ target, key: target.id, canWrite: () => true, submit: direct }),
    },
  });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "First version");
  await waitFor(() => expect(recommend).toHaveBeenCalledTimes(1));
  const [old, oldRequest] = recommend.mock.calls[0]!;
  type(view.editor(), "Latest version");
  expect(oldRequest?.signal?.aborted).toBe(true);
  await waitFor(() => expect(recommend).toHaveBeenCalledTimes(2));
  const [latest, pending] = recommend.mock.calls[1]!;
  expect(latest.draftVersion).not.toBe(old.draftVersion);
  const recommendations = [
    {
      target: { kind: "topic" as const, id: "stale" },
      title: "Stale topic",
      reason: "Late response",
    },
  ];
  await act(async () =>
    stale.resolve({ requestId: "old", draftVersion: old.draftVersion, recommendations }),
  );
  expect(view.queryByTestId("main-control-route-recommendations")).toBeNull();

  fireEvent.click(view.getByTestId("burst-browser-send"));
  await waitFor(() =>
    expect(ordinary).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "Latest version" }),
    ),
  );
  expect(pending?.signal?.aborted).toBe(true);
  await act(async () =>
    later.resolve({ requestId: "latest", draftVersion: latest.draftVersion, recommendations }),
  );
  expect(view.queryByTestId("main-control-route-recommendations")).toBeNull();
  expect(direct).not.toHaveBeenCalled();
});

it("keeps ranked suggestions in order, dismisses that version, and stays quiet for an empty result", async () => {
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  attachRuntimeClient(client);
  const recommend = vi.fn<DaemonClient["recommendMainControlRoute"]>(async (input) => ({
    requestId: input.draftVersion,
    draftVersion: input.draftVersion,
    recommendations:
      input.text === "Review the changes"
        ? [
            {
              target: { kind: "topic", id: "second" },
              title: "First choice",
              reason: "Owns review",
            },
            {
              target: { kind: "topic", id: "first" },
              title: "Second choice",
              reason: "Owns changes",
            },
          ]
        : [],
  }));
  Object.assign(client, { recommendMainControlRoute: recommend });
  const direct = vi.fn<(payload: MessagePayload) => Promise<void>>();
  const view = mount("route-rank", false, {
    mainControlRoute: {
      modelKey: "configured",
      contextKey: "test-context",
      canRequest: () => true,
      classify: () => ({ kind: "unresolved" }),
      resolveTarget: (target) => ({ target, key: target.id, canWrite: () => true, submit: direct }),
    },
  });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Review the changes");
  const bar = await view.findByTestId("main-control-route-recommendations");
  expect(
    Array.from(bar.querySelectorAll('[data-testid^="main-control-route-topic-"]')).map(
      (choice) => choice.textContent,
    ),
  ).toEqual(["First choice", "Second choice"]);
  fireEvent.click(view.getByRole("button", { name: "Dismiss recommendations" }));
  expect(view.queryByTestId("main-control-route-recommendations")).toBeNull();
  expect(view.editor().value).toBe("Review the changes");

  type(view.editor(), "Something else");
  await waitFor(() => expect(recommend).toHaveBeenCalledTimes(2));
  expect(view.queryByTestId("main-control-route-recommendations")).toBeNull();
  expect(direct).not.toHaveBeenCalled();
});

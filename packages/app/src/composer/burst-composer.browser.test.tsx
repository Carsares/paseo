import React from "react";
import { classifyMainControlRouteDraft } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { CommandCenterProvider } from "@/command-center/provider";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { createMessageSubmissionWriter } from "./submission/writer";
import {
  dispatchComposerAgentMessage,
  queueComposerMessage,
  type ComposerSendClient,
} from "./actions";
import type { MessagePayload, ResolveBurstTopicDelivery } from "./types";
import { createQuoteAttachment } from "@/attachments/quote";
import { createWorkspaceFileAttachment } from "@/attachments/workspace-file";
import type { AttachmentMetadata, UserComposerAttachment } from "@/attachments/types";
import {
  buildCanonicalSubagentReportId,
  buildSubagentReportScopeKey,
  useSubagentReportsController,
  useSubagentReportsStore,
} from "@/agent-stream/subagent-reports";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { prepareTopicComposerSubmission, resolveCompactTopicDelivery } from "@/panels/agent-panel";
import { resolveQuotedTopicRoutingTarget } from "./actions";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { agentCommandsQueryKey } from "@/agent-commands/cache";
import { useSessionStore } from "@/stores/session-store";
import { createUserMessage } from "@/types/stream";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import {
  buildDecisionRecoveryScope,
  buildLegacyDecisionRecoveryDraftKey,
  flushDraftPersistStorage,
  recoverPersistedDecisionDraftsForComposer,
  useDecisionRecoveryStore,
  useDraftStore,
  type RecoveredTopicReplyTarget,
} from "@/stores/draft-store";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { DirectorySync } from "@/runtime/directory-sync";
import { SendingSection } from "@/screens/settings/general/sending-section";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { useAgentInputDraft } from "./draft/input-draft";
import { Composer } from "./index";
import type { MainControlRouteScope } from "./main-control-route";

// The browser suite's Unistyles substitute does not report an active breakpoint.
vi.mock("@/constants/layout", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...original,
    useIsCompactFormFactor: () => {
      const compact = original.useIsCompactFormFactor();
      return compact || window.innerWidth <= 320;
    },
  };
});

const sendAgentMessage = vi.fn<ComposerSendClient["sendAgentMessage"]>();
const fakeClient: ComposerSendClient = { sendAgentMessage, uploadFile: vi.fn() };
const sendingSettings = (
  <section aria-label="Sending settings">
    <SendingSection />
  </section>
);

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
  workspaceId?: string;
  useDirectSubmit?: boolean;
  settings?: Partial<typeof DEFAULT_CLIENT_SETTINGS>;
  draftKey?: string;
  resolveBurstTopicDelivery?: ResolveBurstTopicDelivery;
  onSubmit?: (payload: MessagePayload) => Promise<void>;
  onSide?: () => Promise<void>;
  showSendingSettings?: boolean;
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
      workspaceId={options.workspaceId ?? (options.mainControlRoute ? "work" : undefined)}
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
      onSubmitMessage={options.useDirectSubmit ? undefined : (options.onSubmit ?? onSubmitMessage)}
      allowSideChat={Boolean(options.onSide)}
      onClientSlashCommand={options.onSide}
    />
  );
}

function createToast() {
  return { success: vi.fn(), error: vi.fn(), show: vi.fn(), copied: vi.fn() };
}

function ComposerTestProviders({ children }: React.PropsWithChildren) {
  return (
    <SafeAreaProvider>
      <KeyboardProvider>
        <KeyboardActionDispatcherProvider>
          <KeyboardShiftProvider>
            <CommandCenterProvider>
              <PortalProvider>{children}</PortalProvider>
            </CommandCenterProvider>
          </KeyboardShiftProvider>
        </KeyboardActionDispatcherProvider>
      </KeyboardProvider>
    </SafeAreaProvider>
  );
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
    return (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <ComposerTestProviders>
            <FileDropZone>{editor}</FileDropZone>
            {nextOptions.showSendingSettings && sendingSettings}
          </ComposerTestProviders>
        </ToastApiProvider>
      </QueryClientProvider>
    );
  };
  const view = render(tree(agentId));
  return {
    ...view,
    queryClient,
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
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());
  expect(sendAgentMessage).not.toHaveBeenCalled();
  view.switchTo("controller");
  await waitFor(() => expect(view.getByTestId("composer-burst-count").textContent).toContain("3"));

  enter(view.editor());
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());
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
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();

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
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());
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
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());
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
  await waitFor(() => expect(view.editor().value).toBe(""));
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());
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
  const view = mount("toggle-target", false, { showSendingSettings: true });
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Keep me staged");
  enter(view.editor());
  const toggle = page.getByTestId("composer-burst-toggle");
  const setting = page.getByRole("region", { name: "Sending settings" }).getByRole("switch");
  await toggle.click();
  await expect.element(setting).toHaveAttribute("aria-checked", "false");
  await waitFor(() => expect(view.queryByTestId("composer-burst-tray")).toBeNull());
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  expect(view.queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
    burstDraftEnabled: false,
  });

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
  await setting.click();
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  await waitFor(() =>
    expect(view.getByTestId("composer-burst-tray").textContent).toContain("Keep me staged"),
  );
});

it("keeps a single toolbar switch and counts only staged parts through edits and undo", async () => {
  await page.viewport(1024, 768);
  const view = mount("toolbar-badge");
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  const editor = view.editor();
  const toolbar = within(view.getByTestId("message-input-root"));
  const toggle = toolbar.getByRole("switch", { name: /Multi-part drafts/ });
  expect(view.getAllByRole("switch")).toEqual([toggle]);
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();
  expect(view.queryByTestId("composer-burst-toggle-badge")).toBeNull();
  expect(view.getByTestId("burst-browser-send").textContent).toBe("");

  for (const [sentence, count] of [
    ["First part", "1"],
    ["Second part", "2"],
  ]) {
    type(editor, sentence);
    enter(editor);
    expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe(count);
  }
  type(editor, "Unstaged tail");
  expect(view.getByRole("button", { name: "Send 3 parts" }).textContent).toBe("");
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("2");

  fireEvent.click(view.getAllByRole("button", { name: "Edit" })[0]);
  fireEvent.change(view.getByRole("textbox", { name: "Edit" }), {
    target: { value: "Revised first part" },
  });
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await expect.element(page.getByText("Revised first part", { exact: true })).toBeVisible();
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("2");
  fireEvent.click(view.getAllByRole("button", { name: "Remove" })[0]);
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("1");
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  expect(view.queryByText("Revised first part")).not.toBeNull();
  expect(view.getByTestId("composer-burst-toggle-badge").textContent).toBe("2");

  act(() => editor.focus());
  await page.getByTestId("composer-burst-toggle").click();
  expect(document.activeElement).toBe(editor);
  expect(view.editor()).toBe(editor);
  expect(toolbar.getByRole("switch", { name: /Multi-part drafts/ })).toBe(toggle);
  expect(editor.value).toBe("Unstaged tail");
  expect(sendAgentMessage).not.toHaveBeenCalled();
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

it("cancels and sends from separate controls during an active turn with a staged part", async () => {
  const agentId = "stop-target";
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const cancellation = Promise.withResolvers<void>();
  const cancel = vi.spyOn(client, "cancelAgent").mockReturnValue(cancellation.promise);
  attachRuntimeClient(client);
  useSessionStore.getState().initializeSession(serverId, client);
  const directory = new DirectorySync(serverId, {
    onAgentStoppedRunning: () => {},
    markAgentLoading: () => {},
    markAgentReady: () => {},
    markAgentError: () => {},
  });
  const runtime = getHostRuntimeStore();
  const forwardTransition = runtime.applyAgentTurnLiveness.bind(runtime);
  vi.spyOn(runtime, "applyAgentTurnLiveness").mockImplementation((host, target, transition) => {
    if (host === serverId) directory.applyAgentTurnLiveness(target, transition);
    else forwardTransition(host, target, transition);
  });
  const now = new Date().toISOString();
  directory.acceptAgent(
    normalizeAgentSnapshot(
      {
        id: agentId,
        provider: "codex",
        cwd: "/test",
        createdAt: now,
        updatedAt: now,
        lastUserMessageAt: null,
        status: "running",
        model: null,
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        title: null,
        labels: {},
      },
      serverId,
    ),
  );
  sendAgentMessage.mockResolvedValue({});
  const view = mount(agentId, true);
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  type(view.editor(), "Part to send");
  fireEvent.click(view.getByTestId("composer-burst-store"));
  expect(view.getAllByRole("button", { name: "Stop agent" })).toHaveLength(1);
  const send = view.getByRole("button", { name: "Send 1 part" });
  expect(send).toBe(view.getByTestId("burst-browser-send"));
  await page.getByRole("button", { name: "Stop agent" }).click();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(agentId);
  expect(sendAgentMessage).not.toHaveBeenCalled();
  const canceling = page.getByRole("button", { name: "Canceling agent" });
  await expect.element(canceling).toBeDisabled();
  await canceling.click({ force: true });
  expect(cancel).toHaveBeenCalledTimes(1);
  const sendButton = page.getByRole("button", { name: "Send 1 part" });
  await expect.element(sendButton).toBeEnabled();
  await sendButton.click();
  await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
  expect(sendAgentMessage.mock.calls[0].slice(0, 2)).toEqual([agentId, "Part to send"]);
  expect(cancel).toHaveBeenCalledTimes(1);
  await act(async () => cancellation.resolve());
  await expect.element(page.getByRole("button", { name: "Stop agent" })).toBeEnabled();
});

it.for([
  { name: "the mouse moved away", moveMouseAway: true },
  { name: "the mouse still hovers", moveMouseAway: false },
])(
  "hides the compact send tooltip during touch when $name",
  async ({ moveMouseAway }, { onTestFinished }) => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(320, 720);
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    expect(window.innerWidth).toBe(320);
    expect(finePointer.matches).toBe(true);

    mount("mixed-pointer-send", true);
    const editor = page.getByRole("textbox", { name: "Message agent..." });
    await editor.fill("One part");
    const send = page.getByRole("button", { name: "Send 1 part", exact: true });
    const tooltip = page.getByRole("tooltip").getByText("Send 1 part", { exact: true });
    await expect.element(send).toBeEnabled();
    await send.hover();
    await expect.element(tooltip).toBeVisible();
    if (moveMouseAway) {
      await editor.hover();
      await expect.element(tooltip).not.toBeInTheDocument();
    }

    const button = send.element();
    const { left, top, width, height } = button.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect();
    const x = (frame?.left ?? 0) + left + width / 2;
    const y = (frame?.top ?? 0) + top + height / 2;
    const pointerDown = vi.fn();
    const pointerEnd = vi.fn();
    button.addEventListener("pointerdown", pointerDown, { once: true });
    button.addEventListener("pointerup", pointerEnd, { once: true });
    button.addEventListener("pointercancel", pointerEnd, { once: true });
    try {
      // CDP dispatches a real touch without changing the primary pointer's media queries.
      await cdp().send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      expect(pointerDown).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pointerType: "touch", isTrusted: true }),
      );
      expect(finePointer.matches).toBe(true);
      expect(button).toBeInstanceOf(HTMLElement);
      (button as HTMLElement).focus();
      expect(button).toHaveFocus();
      // A compatibility mouse event has no pointerType and must not reopen the tooltip.
      button.dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true, relatedTarget: editor.element() }),
      );
      // Keep the finger down through tooltip layout and its 80ms enter animation.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(pointerEnd).not.toHaveBeenCalled();
      expect(tooltip.query()).toBeNull();
    } finally {
      await cdp().send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      button.removeEventListener("pointerdown", pointerDown);
      button.removeEventListener("pointerup", pointerEnd);
      button.removeEventListener("pointercancel", pointerEnd);
    }

    await editor.hover();
    await send.hover();
    await expect.element(tooltip).toBeVisible();
  },
);

it("shows the wide send tooltip on keyboard focus with a touch primary pointer", async ({
  onTestFinished,
}) => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(async () => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await page.viewport(innerWidth, innerHeight);
  });
  await page.viewport(1024, 768);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await vi.waitFor(() => expect(window.matchMedia("(pointer: coarse)").matches).toBe(true));
  expect(window.matchMedia("(hover: hover) and (pointer: fine)").matches).toBe(false);

  mount("touch-primary-keyboard-send");
  await page.getByRole("textbox", { name: "Message agent..." }).fill("One part");
  const send = page.getByRole("button", { name: "Send 1 part", exact: true });
  const tooltip = page.getByRole("tooltip").getByText("Send 1 part", { exact: true });
  await expect.element(send).toBeEnabled();
  for (let step = 0; step < 12 && document.activeElement !== send.element(); step++) {
    await userEvent.tab();
  }
  await expect.element(send).toHaveFocus();
  await expect.element(tooltip).toBeVisible();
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
  expect(view.queryByTestId("composer-burst-tray")).toBeNull();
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
  const direct = vi.fn<DaemonClient["sendAgentMessage"]>(async (_agentId, _text, options) => {
    const opts = options as { reportReplyId?: string; reportReplyAttemptId?: string } | undefined;
    return {
      ...(opts?.reportReplyId ? { reportReplyId: opts.reportReplyId } : {}),
      ...(opts?.reportReplyAttemptId ? { reportReplyAttemptId: opts.reportReplyAttemptId } : {}),
    } as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>;
  });
  Object.assign(client, {
    sendAgentMessage: direct,
    supportsAgentReportReplyReceipt: () => true,
  });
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

it("freezes originating Main Control reportResolutionScope when routing a quoted report to a specialist queue across auto-drain, edit/re-queue, manual send-now, and legacy queue entries", async () => {
  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();

  const mainAgentId = "main-control-frozen-scope";
  const workspaceId = "work";
  const mainScope = { serverId, workspaceId, mainAgentId };
  const specialistScope = { serverId, workspaceId, mainAgentId: buildSpecialist.id };
  const mainScopeKey = buildSubagentReportScopeKey(mainScope);
  const specialistScopeKey = buildSubagentReportScopeKey(specialistScope);

  const reportA = "stream:msg-routed-a";
  const reportB = "stream:msg-routed-b";
  const reportLegacy = "stream:msg-routed-legacy";

  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const direct = vi.fn<DaemonClient["sendAgentMessage"]>(async (_agentId, _text, options) => {
    const opts = options as { reportReplyId?: string; reportReplyAttemptId?: string } | undefined;
    return {
      ...(opts?.reportReplyId ? { reportReplyId: opts.reportReplyId } : {}),
      ...(opts?.reportReplyAttemptId ? { reportReplyAttemptId: opts.reportReplyAttemptId } : {}),
    } as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>;
  });
  Object.assign(client, {
    sendAgentMessage: direct,
    supportsAgentReportReplyReceipt: () => true,
  });
  attachRuntimeClient(client);
  const sessionStore = useSessionStore.getState();
  sessionStore.initializeSession(serverId, client);
  sessionStore.beginAgentMessageSubmission(
    serverId,
    buildSpecialist.id,
    createUserMessage({
      clientMessageId: "specialist-busy-turn",
      text: "Specialist busy",
      timestamp: new Date(),
    }),
  );

  // 1. Enqueue reportA from real Main Control UI onto specialist queue -> real auto-drain resolves ONLY Main Control scope.
  const mainDraftKey = buildDraftStoreKey({ serverId, agentId: mainAgentId });
  const mainView = mount(mainAgentId, false, {
    mainControlRoute: buildRoute,
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: true, sendBehavior: "queue", sendShortcut: "mod-enter" },
  });
  await waitFor(() => expect(mainView.editor().disabled).toBe(false));

  const quoteA = createQuoteAttachment({
    id: "quote-routed-a",
    text: "Confirm migration A",
    reportId: reportA,
  });
  setAttachments(mainDraftKey, [quoteA]);
  type(mainView.editor(), "@build verify migration A");
  fireEvent.click(mainView.getByTestId("burst-browser-send"));

  await waitFor(() => expect(mainView.editor().value).toBe(""));
  const queuedAfterA = useSessionStore
    .getState()
    .sessions[serverId]?.queuedMessages.get(buildSpecialist.id);
  expect(queuedAfterA).toHaveLength(1);
  expect(queuedAfterA?.[0]?.reportResolutionScope).toEqual(mainScope);
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[mainScopeKey]).toBeUndefined();
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[specialistScopeKey],
  ).toBeUndefined();

  // Real HostRuntimeStore.drainQueuedAgentMessage delivers to buildSpecialist.id and clears ONLY Main Control scope.
  getHostRuntimeStore().drainQueuedAgentMessage(serverId, buildSpecialist.id);
  await waitFor(() => expect(direct).toHaveBeenCalledTimes(1));
  const [drainedDest, drainedText, drainedOpts] = direct.mock.calls[0]!;
  expect(drainedDest).toBe(buildSpecialist.id);
  expect(drainedText).not.toContain("reportId");
  expect(drainedText).not.toContain(reportA);
  expect(JSON.stringify(drainedOpts)).not.toContain("reportResolutionScope");
  expect(JSON.stringify(drainedOpts)).not.toContain("boundReportId");
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[mainScopeKey]).toEqual({
    [reportA]: true,
  });
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[specialistScopeKey],
  ).toBeUndefined();

  // 2. Enqueue reportB from Main Control onto specialist queue, then edit + re-queue + manual "Send Now" inside specialist panel.
  const quoteB = createQuoteAttachment({
    id: "quote-routed-b",
    text: "Confirm migration B",
    reportId: reportB,
  });
  setAttachments(mainDraftKey, [quoteB]);
  type(mainView.editor(), "@build verify migration B");
  fireEvent.click(mainView.getByTestId("burst-browser-send"));
  await waitFor(() =>
    expect(
      useSessionStore.getState().sessions[serverId]?.queuedMessages.get(buildSpecialist.id),
    ).toHaveLength(1),
  );
  mainView.unmount();

  const specialistView = mount(buildSpecialist.id, false, {
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: false, sendBehavior: "queue", sendShortcut: "enter" },
  });
  await waitFor(() => expect(specialistView.editor().disabled).toBe(false));

  // Edit the queued entry inside the specialist composer and re-queue it: frozen Main Control scope MUST survive!
  fireEvent.click(specialistView.getByRole("button", { name: "Edit queued message" }));
  await waitFor(() => expect(specialistView.editor().value).toBe("@build verify migration B"));
  type(specialistView.editor(), "@build verify migration B revised");
  fireEvent.click(specialistView.getByTestId("burst-browser-send"));

  await waitFor(() => expect(specialistView.editor().value).toBe(""));
  const reQueuedB = useSessionStore
    .getState()
    .sessions[serverId]?.queuedMessages.get(buildSpecialist.id);
  expect(reQueuedB).toHaveLength(1);
  expect(reQueuedB?.[0]?.text).toBe("@build verify migration B revised");
  expect(reQueuedB?.[0]?.reportResolutionScope).toEqual(mainScope);

  // Manual "Send queued message now" inside specialist panel resolves ONLY Main Control scope, NOT specialist scope.
  fireEvent.click(specialistView.getByRole("button", { name: "Send queued message now" }));
  await waitFor(() => expect(direct).toHaveBeenCalledTimes(2));
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[mainScopeKey]).toEqual({
    [reportA]: true,
    [reportB]: true,
  });
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[specialistScopeKey],
  ).toBeUndefined();

  // 3. Legacy queue entry lacking reportResolutionScope sends normally via auto-drain and manual send-now
  //    without reconstructing ownership from destination specialist scope.
  const quoteLegacy = createQuoteAttachment({
    id: "quote-routed-legacy",
    text: "Confirm legacy",
    reportId: reportLegacy,
  });
  queueComposerMessage({
    agentId: buildSpecialist.id,
    text: "Legacy auto-drain",
    attachments: [quoteLegacy],
    queue: {
      read: (id) => useSessionStore.getState().sessions[serverId]?.queuedMessages.get(id) ?? [],
      write: (update) => useSessionStore.getState().setQueuedMessages(serverId, update),
    },
  });
  getHostRuntimeStore().drainQueuedAgentMessage(serverId, buildSpecialist.id);
  await waitFor(() => expect(direct).toHaveBeenCalledTimes(3));

  queueComposerMessage({
    agentId: buildSpecialist.id,
    text: "Legacy manual send",
    attachments: [quoteLegacy],
    queue: {
      read: (id) => useSessionStore.getState().sessions[serverId]?.queuedMessages.get(id) ?? [],
      write: (update) => useSessionStore.getState().setQueuedMessages(serverId, update),
    },
  });
  await waitFor(() =>
    expect(specialistView.getByRole("button", { name: "Send queued message now" })).toBeTruthy(),
  );
  fireEvent.click(specialistView.getByRole("button", { name: "Send queued message now" }));
  await waitFor(() => expect(direct).toHaveBeenCalledTimes(4));

  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[mainScopeKey]).toEqual({
    [reportA]: true,
    [reportB]: true,
  });
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[specialistScopeKey],
  ).toBeUndefined();

  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();
});

it("drops the report binding when a recalled merged queue message is replaced with ordinary text", async () => {
  const mainAgentId = "main-control-merged-recall";
  const workspaceId = "work";
  const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });
  const resolved = () => useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey];
  const reportId = "stream:msg-merged-recall";

  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const direct = vi.fn<DaemonClient["sendAgentMessage"]>(async (_agentId, _text, options) => {
    const opts = options as { reportReplyId?: string; reportReplyAttemptId?: string } | undefined;
    return {
      ...(opts?.reportReplyId ? { reportReplyId: opts.reportReplyId } : {}),
      ...(opts?.reportReplyAttemptId ? { reportReplyAttemptId: opts.reportReplyAttemptId } : {}),
    } as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>;
  });
  Object.assign(client, {
    sendAgentMessage: direct,
    supportsAgentReportReplyReceipt: () => true,
  });
  attachRuntimeClient(client);
  const sessionStore = useSessionStore.getState();
  sessionStore.initializeSession(serverId, client);
  sessionStore.beginAgentMessageSubmission(
    serverId,
    buildSpecialist.id,
    createUserMessage({ clientMessageId: "busy", text: "Busy", timestamp: new Date() }),
  );
  const queue = () =>
    useSessionStore.getState().sessions[serverId]?.queuedMessages.get(buildSpecialist.id);
  const quote = createQuoteAttachment({
    id: "quote-merged-recall",
    text: "Confirm the migration",
    reportId,
  });
  const mainDraftKey = buildDraftStoreKey({ serverId, agentId: mainAgentId });
  const mainView = mount(mainAgentId, false, {
    mainControlRoute: buildRoute,
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: true, sendBehavior: "queue", sendShortcut: "mod-enter" },
  });
  await waitFor(() => expect(mainView.editor().disabled).toBe(false));
  setAttachments(mainDraftKey, [quote]);
  type(mainView.editor(), "@build approve the migration");
  enter(mainView.editor());
  await waitFor(() =>
    expect(mainView.getByTestId("composer-burst-count").textContent).toContain("1"),
  );
  type(mainView.editor(), "@build also check logs");
  fireEvent.click(mainView.getByTestId("burst-browser-send"));
  await waitFor(() => expect(queue()).toHaveLength(1));
  const merged = queue()?.[0];
  expect(merged?.text).toContain("Part 2:");
  expect(merged?.attachments).toEqual([]);
  expect(merged?.boundReportId).toBeDefined();
  expect(resolved()).toBeUndefined();
  mainView.unmount();

  const specialist = mount(buildSpecialist.id, false, {
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: false, sendBehavior: "queue", sendShortcut: "enter" },
  });
  await waitFor(() => expect(specialist.editor().disabled).toBe(false));
  fireEvent.click(specialist.getByRole("button", { name: "Edit queued message" }));
  await waitFor(() => expect(specialist.editor().value).toBe(merged?.text));
  type(specialist.editor(), "Ordinary status update");
  fireEvent.click(specialist.getByTestId("burst-browser-send"));
  await waitFor(() => expect(queue()?.[0]?.text).toBe("Ordinary status update"));
  expect(queue()?.[0]?.boundReportId).toBeUndefined();
  expect(queue()?.[0]?.reportResolutionScope).toBeUndefined();
  fireEvent.click(specialist.getByRole("button", { name: "Send queued message now" }));
  await waitFor(() => expect(direct).toHaveBeenCalledTimes(1));
  expect(direct.mock.calls[0]?.[1]).toBe("Ordinary status update");
  expect(resolved()).toBeUndefined();
  specialist.unmount();

  const replyView = mount(mainAgentId, false, {
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: false, sendBehavior: "steer", sendShortcut: "enter" },
  });
  await waitFor(() => expect(replyView.editor().disabled).toBe(false));
  setAttachments(mainDraftKey, [quote]);
  type(replyView.editor(), "I approve the migration");
  direct.mockRejectedValueOnce(new Error("Temporary send failure"));
  const sendReply = () => fireEvent.click(replyView.getByTestId("burst-browser-send"));
  sendReply();
  await waitFor(() => expect(replyView.getByText("Temporary send failure")).toBeTruthy());
  expect(resolved()).toBeUndefined();
  expect(replyView.editor().value).toBe("I approve the migration");
  sendReply();
  await waitFor(() => expect(resolved()).toEqual({ [reportId]: true }));
  expect(direct.mock.calls[2]?.[1]).toContain("> Confirm the migration");
});

it("blocks recall of an unconfirmed report reply and advances the idle queue on its late receipt", async () => {
  const mainAgentId = "main-control-late-report-receipt";
  const workspaceId = "work-late-receipt";
  const scope = { serverId, workspaceId, mainAgentId };
  const scopeKey = buildSubagentReportScopeKey(scope);
  const reportId = "report:corr-late-receipt";
  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  const send = vi
    .spyOn(client, "sendAgentMessage")
    .mockRejectedValueOnce(new Error("Response lost"))
    .mockImplementation(async (_agentId, _text, options) => ({
      reportReplyId: options?.reportReplyId,
      reportReplyAttemptId: options?.reportReplyAttemptId,
    }));
  const outcome = vi
    .spyOn(client, "getAgentReportReplyOutcome")
    .mockResolvedValueOnce("unknown") // Idle drain
    .mockResolvedValueOnce("unknown") // Manual retry
    .mockResolvedValueOnce("unknown") // First page check
    .mockResolvedValue("accepted");
  vi.spyOn(client, "supportsAgentReportReplyReceipt").mockReturnValue(true);
  attachRuntimeClient(client);
  const session = useSessionStore.getState();
  session.initializeSession(serverId, client);
  session.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "0.17.4",
    features: { subagentReportKinds: true },
  });
  session.setAgents(
    serverId,
    new Map([
      [
        mainAgentId,
        normalizeAgentSnapshot(
          {
            id: mainAgentId,
            workspaceId,
            provider: "codex",
            cwd: "/test",
            createdAt: "2026-12-03T00:00:00.000Z",
            updatedAt: "2026-12-03T00:00:00.000Z",
            lastUserMessageAt: null,
            status: "idle",
            model: null,
            capabilities: {
              supportsStreaming: true,
              supportsSessionPersistence: true,
              supportsDynamicModes: true,
              supportsMcpServers: true,
              supportsReasoningStream: true,
              supportsToolInvocations: true,
            },
            currentModeId: null,
            availableModes: [],
            pendingPermissions: [],
            persistence: null,
            title: null,
            labels: {},
          },
          serverId,
        ),
      ],
    ]),
  );
  const queue = {
    read: (id: string) =>
      useSessionStore.getState().sessions[serverId]?.queuedMessages.get(id) ?? [],
    write: (update: Parameters<typeof session.setQueuedMessages>[1]) =>
      session.setQueuedMessages(serverId, update),
  };
  const { queued: reply } = queueComposerMessage({
    agentId: mainAgentId,
    text: "Approved",
    attachments: [
      createQuoteAttachment({ id: "quote-late-receipt", text: "Confirm rollout", reportId }),
    ],
    reportResolutionScope: scope,
    queue,
  });
  const view = mount(mainAgentId, false, { workspaceId, useDirectSubmit: true });
  const sendNow = () => view.getAllByRole("button", { name: "Send queued message now" })[0]!;
  await waitFor(() => expect(view.editor().disabled).toBe(false));
  fireEvent.click(sendNow());
  await waitFor(() => expect(view.getByText("Response lost")).toBeTruthy());
  const original = queue.read(mainAgentId)[0]!;
  expect(original.reportReplyUncertainty).toEqual({
    ...scope,
    targetAgentId: mainAgentId,
    clientMessageId: reply!.id,
    reportId,
    attemptId: expect.any(String),
  });
  const expectedQuery = [
    mainAgentId,
    reply!.id,
    reportId,
    original.reportReplyUncertainty!.attemptId,
  ];

  fireEvent.click(view.getByRole("button", { name: "Edit queued message" }));
  expect(view.getByTestId("composer-error").textContent).toBe(
    "Send not confirmed. Use Send now to check this reply.",
  );
  expect(view.editor().value).toBe("");
  await userEvent.click(view.editor());
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  expect(view.editor().value).toBe("");
  expect(queue.read(mainAgentId)).toEqual([original]);

  const queueOrdinary = (text: string) =>
    act(() => {
      queueComposerMessage({ agentId: mainAgentId, text, attachments: [], queue });
    });
  queueOrdinary("Editable ordinary message");
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  expect(view.editor().value).toBe("Editable ordinary message");
  expect(queue.read(mainAgentId)).toEqual([original]);
  type(view.editor(), "");
  queueOrdinary("Next queued message");

  const runtime = getHostRuntimeStore();
  runtime.drainQueuedAgentMessage(serverId, mainAgentId);
  await waitFor(() =>
    expect(runtime.isDrainingQueuedAgentMessage(serverId, mainAgentId)).toBe(false),
  );
  fireEvent.click(sendNow());
  await waitFor(() =>
    expect(view.getByText("Send not confirmed. Try checking again.")).toBeTruthy(),
  );
  expect(outcome.mock.calls).toEqual([expectedQuery, expectedQuery]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(queue.read(mainAgentId)[0]).toBe(original);

  await dispatchComposerAgentMessage({
    client,
    agentId: "other-report-recipient",
    text: "Confirmed in another reply",
    attachments: original.attachments,
    reportResolutionScope: scope,
    encodeImages: async () => [],
    submission: createMessageSubmissionWriter(serverId),
  });
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
    [reportId]: true,
  });
  expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey]).toEqual([
    original.reportReplyUncertainty,
  ]);

  function ReportsProbe() {
    useSubagentReportsController({
      enabled: true,
      serverId,
      workspaceId,
      mainAgentId,
      workspaceHasTopic: false,
      isPaneFocused: true,
      items: [],
      panelWidth: 1280,
      contentMaxWidth: 820,
      outlineInset: 0,
      onJumpToReport: () => {},
    });
    return null;
  }
  const probe = render(
    <QueryClientProvider client={view.queryClient}>
      <ReportsProbe />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(queue.read(mainAgentId)).toEqual([]));
  expect(view.queryByText("Send not confirmed. Try checking again.")).toBeNull();
  expect(outcome.mock.calls).toEqual([expectedQuery, expectedQuery, expectedQuery, expectedQuery]);
  expect(send.mock.calls.map(([, text]) => text)).toEqual([
    expect.stringContaining("Approved"),
    expect.stringContaining("Confirmed in another reply"),
    "Next queued message",
  ]);
  expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey]).toBeUndefined();
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
    [reportId]: true,
  });
  probe.unmount();
  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();
});

it("P1 #2/#4 (real Composer UI + old Host & storage failure): keeps old Host sends ordinary without clearing warning or polling, blocks wire send on storage failure, and resolves only on matching echo", async () => {
  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();

  const mainAgentId = "main-control-old-daemon-unknown";
  const workspaceId = "work-old";
  const scopeKey = buildSubagentReportScopeKey({ serverId, workspaceId, mainAgentId });
  const corrId = JSON.stringify([serverId, "sub-1", "corr-old-daemon"]);
  const reportId = buildCanonicalSubagentReportId({ reportCorrelationId: corrId })!;

  const client = new DaemonClient({ url: "ws://unused.test", clientId: serverId });
  let hostSupportsReceipt = false;
  const sendMock = vi.fn<DaemonClient["sendAgentMessage"]>(async (_agentId, _text, options) => {
    const opts = options as { reportReplyId?: string; reportReplyAttemptId?: string } | undefined;
    if (hostSupportsReceipt && opts?.reportReplyId && opts?.reportReplyAttemptId) {
      return {
        reportReplyId: opts.reportReplyId,
        reportReplyAttemptId: opts.reportReplyAttemptId,
      } as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>;
    }
    return {};
  });
  const outcomeMock = vi.fn<() => Promise<"accepted" | "unknown" | "absent">>(
    async () => "unknown",
  );
  Object.assign(client, {
    sendAgentMessage: sendMock,
    supportsAgentReportReplyReceipt: () => hostSupportsReceipt,
    getAgentReportReplyOutcome: outcomeMock,
  });
  attachRuntimeClient(client);
  const sessionStore = useSessionStore.getState();
  sessionStore.initializeSession(serverId, client);
  const existingSession = useSessionStore.getState().sessions[serverId]!;
  useSessionStore.setState({
    sessions: {
      ...useSessionStore.getState().sessions,
      [serverId]: {
        ...existingSession,
        serverInfo: {
          serverId,
          hostname: null,
          version: "0.17.4",
          ...existingSession.serverInfo,
          features: {
            ...existingSession.serverInfo?.features,
            subagentReportKinds: true,
          },
        },
      },
    },
  });

  const mainDraftKey = buildDraftStoreKey({ serverId, agentId: mainAgentId });
  const quote = createQuoteAttachment({
    id: "q-old-daemon",
    text: "Confirm schema update",
    reportId,
  });

  // 1. Old Host (supportsAgentReportReplyReceipt === false): ordinary send succeeds, does NOT clear warning,
  //    does NOT persist pending intent, and recovery does NOT poll old Host.
  const view = mount(mainAgentId, false, {
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: false, sendBehavior: "steer", sendShortcut: "enter" },
  });
  await waitFor(() => expect(view.editor().disabled).toBe(false));

  setAttachments(mainDraftKey, [quote]);
  type(view.editor(), "Approved on old daemon");
  fireEvent.click(view.getByTestId("burst-browser-send"));

  await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(1));
  expect(sendMock.mock.calls[0]?.[2]).not.toHaveProperty("reportReplyId");
  expect(sendMock.mock.calls[0]?.[2]).not.toHaveProperty("reportReplyAttemptId");
  await useSubagentReportsStore.getState().waitForPersistence();
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toBeUndefined();
  expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey]).toBeUndefined();
  view.unmount();

  function OldHostReportsProbe() {
    const controller = useSubagentReportsController({
      enabled: true,
      serverId,
      workspaceId,
      mainAgentId,
      workspaceHasTopic: false,
      isPaneFocused: true,
      items: [],
      panelWidth: 1280,
      contentMaxWidth: 820,
      outlineInset: 0,
      onJumpToReport: () => {},
    });
    return <div data-testid="probe-enabled">{String(controller.enabled)}</div>;
  }

  // Even if a persisted pending intent exists from before, an old Host skips recovery with 0 queries.
  useSubagentReportsStore.getState().recordPendingReportReply({
    serverId,
    workspaceId,
    mainAgentId,
    targetAgentId: mainAgentId,
    clientMessageId: "cmsg-old-skip",
    reportId,
    attemptId: "attempt-old-skip",
  });
  await useSubagentReportsStore.getState().waitForPersistence();
  const probe = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <OldHostReportsProbe />
    </QueryClientProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(outcomeMock).not.toHaveBeenCalled();
  probe.unmount();

  // 2. P1 #4 (supported Host + storage write failure): blocks sendAgentMessage (0 wire sends) and surfaces error in composer UI.
  hostSupportsReceipt = true;
  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();
  const storageErrorSpy = vi
    .spyOn(useSubagentReportsStore.getState(), "persistPendingReportReply")
    .mockRejectedValueOnce(new Error("Disk quota exceeded"));

  const retryView = mount(mainAgentId, false, {
    workspaceId,
    useDirectSubmit: true,
    settings: { burstDraftEnabled: false, sendBehavior: "steer", sendShortcut: "enter" },
  });
  await waitFor(() => expect(retryView.editor().disabled).toBe(false));
  setAttachments(mainDraftKey, [quote]);
  type(retryView.editor(), "Approved on new daemon");
  fireEvent.click(retryView.getByTestId("burst-browser-send"));

  await waitFor(() => expect(retryView.getByText("Disk quota exceeded")).toBeTruthy());
  storageErrorSpy.mockRestore();
  expect(sendMock).toHaveBeenCalledTimes(1); // zero wire sends on persistence failure!
  expect(retryView.editor().value).toBe("Approved on new daemon");
  expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toBeUndefined();

  // 3. Supported Host retry succeeds with echoed reportReplyId + reportReplyAttemptId -> clears warning cleanly.
  fireEvent.click(retryView.getByTestId("burst-browser-send"));
  await waitFor(() =>
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
      [reportId]: true,
    }),
  );
  expect(sendMock).toHaveBeenCalledTimes(2);
  expect(sendMock.mock.calls[1]?.[2]).toMatchObject({
    reportReplyId: reportId,
    reportReplyAttemptId: expect.any(String),
  });
  expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey]).toBeUndefined();

  retryView.unmount();
  useSubagentReportsStore.getState().resetAll();
  await useSubagentReportsStore.getState().waitForPersistence();
});

it("B2 (real Composer Web editor): preserves concurrent typing during async recovery migration, keeps persisted recovery record on storage failure, and merges cleanly on retry", async () => {
  const agentId = "b2-composer-editor-agent";
  const workspaceId = "b2-composer-editor-ws";
  const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
  const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
  const target: RecoveredTopicReplyTarget = {
    recoveryId: "rec-browser-1",
    topicKey: "task:browser-b2",
    taskId: "task-browser-1",
    promptPreview: "Confirm browser recovery",
    routeMode: "main",
    decisionContext: {
      kind: "task_blocking_question",
      question: "Proceed with browser migration?",
      blockingQuestionGeneration: "gen-browser-1",
    },
  };
  const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
    serverId,
    workspaceId,
    agentId,
    target,
  });
  const existingQuote = createQuoteAttachment({
    id: "q-browser-existing",
    text: "Existing composer quote",
  });
  const recoveredQuote = createQuoteAttachment({
    id: "q-browser-recovered",
    text: "Recovered legacy quote",
  });

  useDraftStore.getState().saveDraftInput({
    draftKey: ordinaryDraftKey,
    draft: { text: "Live draft", attachments: [existingQuote] },
  });
  useDraftStore.getState().saveDraftInput({
    draftKey: legacyDraftKey,
    draft: { text: "Recovered legacy reply", attachments: [recoveredQuote] },
  });
  useDecisionRecoveryStore.getState().add(scope, target);
  await flushDraftPersistStorage();
  await waitFor(async () => {
    const raw = await AsyncStorage.getItem("paseo-topic-decision-recovery");
    expect(raw ? JSON.parse(raw).state.byScope[scope] : undefined).toEqual([target]);
  });

  const view = mount(agentId, false, { workspaceId });
  try {
    await waitFor(() => expect(view.editor().value).toBe("Live draft"));

    // 1. Fail storage writes while user keeps typing in the real Web editor:
    //    live editor text + existing quote + persisted recovery record MUST stay intact.
    const originalSetItem = AsyncStorage.setItem.bind(AsyncStorage);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failSpy = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
      if (key === "paseo-drafts") {
        throw new Error("Simulated browser storage failure");
      }
      return originalSetItem(key, value);
    });

    type(view.editor(), "Live draft + typed before fail");
    const failed = await recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    expect(failed).toEqual({ recoveredCount: 0, remainingCount: 1, failed: true });
    failSpy.mockRestore();
    warnSpy.mockRestore();

    await waitFor(() => expect(view.editor().value).toBe("Live draft + typed before fail"));
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)?.attachments).toEqual([
      existingQuote,
    ]);
    const persistedRecoveryOnFailure = await AsyncStorage.getItem("paseo-topic-decision-recovery");
    expect(
      persistedRecoveryOnFailure ? JSON.parse(persistedRecoveryOnFailure).state.byScope[scope] : [],
    ).toEqual([target]);

    // 2. Gate the first persistence write on retry while user types again in the real Web editor.
    const firstWriteStarted = Promise.withResolvers<void>();
    const releaseFirstWrite = Promise.withResolvers<void>();
    let gatedOnce = false;
    const gateSpy = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
      if (key === "paseo-drafts" && !gatedOnce) {
        gatedOnce = true;
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
      return originalSetItem(key, value);
    });

    const retryPromise = recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    await firstWriteStarted.promise;

    // User keeps typing in the real DOM textarea while migration flush is paused.
    type(view.editor(), "Live draft + typed before fail + typed during retry");
    releaseFirstWrite.resolve();
    const retried = await retryPromise;
    gateSpy.mockRestore();

    expect(retried).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
    const expectedMerged =
      "Live draft + typed before fail + typed during retry\n\nRecovered legacy reply";
    await waitFor(() => expect(view.editor().value).toBe(expectedMerged));
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: expectedMerged,
      attachments: [existingQuote, recoveredQuote],
    });
    await waitFor(async () => {
      const raw = await AsyncStorage.getItem("paseo-topic-decision-recovery");
      expect(raw ? JSON.parse(raw).state.byScope[scope] : undefined).toBeUndefined();
    });
  } finally {
    view.unmount();
    useDecisionRecoveryStore.setState({ byScope: {} });
    useDraftStore
      .getState()
      .clearDraftInput({ draftKey: ordinaryDraftKey, lifecycle: "abandoned" });
    useDraftStore.getState().clearDraftInput({ draftKey: legacyDraftKey, lifecycle: "abandoned" });
    await flushDraftPersistStorage();
  }
});

it("B2 (real Composer Web editor readback barrier): prevents unconfirmed migrated attachments from leaking when Web typing publishes to store and user edits attachments before readback fails, then retries without duplication", async () => {
  const agentId = "b2-composer-barrier-agent";
  const workspaceId = "b2-composer-barrier-ws";
  const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
  const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
  const target: RecoveredTopicReplyTarget = {
    recoveryId: "rec-browser-barrier-1",
    topicKey: "task:browser-barrier",
    taskId: "task-browser-barrier-1",
    promptPreview: "Confirm browser readback barrier",
    routeMode: "main",
    decisionContext: {
      kind: "task_blocking_question",
      question: "Proceed only after readback?",
      blockingQuestionGeneration: "gen-browser-barrier-1",
    },
  };
  const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
    serverId,
    workspaceId,
    agentId,
    target,
  });
  const keepQuote = createQuoteAttachment({
    id: "q-browser-keep",
    text: "Original quote to keep",
  });
  const deletedQuote = createQuoteAttachment({
    id: "q-browser-deleted",
    text: "Original quote user deletes",
  });
  const userAddedQuote = createQuoteAttachment({
    id: "q-browser-added",
    text: "Quote added by user during readback",
  });
  const migratedQuote = createQuoteAttachment({
    id: "q-browser-migrated",
    text: "Unconfirmed migrated quote",
  });

  useDraftStore.getState().saveDraftInput({
    draftKey: ordinaryDraftKey,
    draft: { text: "Editor original", attachments: [keepQuote, deletedQuote] },
  });
  useDraftStore.getState().saveDraftInput({
    draftKey: legacyDraftKey,
    draft: { text: "Recovered browser reply", attachments: [migratedQuote] },
  });
  useDecisionRecoveryStore.getState().add(scope, target);
  await flushDraftPersistStorage();
  await waitFor(async () => {
    const raw = await AsyncStorage.getItem("paseo-topic-decision-recovery");
    expect(raw ? JSON.parse(raw).state.byScope[scope] : undefined).toEqual([target]);
  });

  const view = mount(agentId, false, { workspaceId });
  try {
    await waitFor(() => expect(view.editor().value).toBe("Editor original"));
    const initialStoreRecord = useDraftStore.getState().drafts[ordinaryDraftKey];

    const originalSetItem = AsyncStorage.setItem.bind(AsyncStorage);
    const originalGetItem = AsyncStorage.getItem.bind(AsyncStorage);
    const readbackReached = Promise.withResolvers<void>();
    const releaseReadback = Promise.withResolvers<void>();
    let candidateWritten = false;
    let barrierArmed = true;

    const setSpy = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
      if (key === "paseo-drafts" && value.includes("Recovered browser reply")) {
        candidateWritten = true;
      }
      return originalSetItem(key, value);
    });
    const getSpy = vi.spyOn(AsyncStorage, "getItem").mockImplementation(async (key) => {
      if (key === "paseo-drafts" && candidateWritten && barrierArmed) {
        barrierArmed = false;
        readbackReached.resolve();
        await releaseReadback.promise;
        throw new Error("Simulated browser readback failure");
      }
      return originalGetItem(key);
    });

    const migrationPromise = recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    await readbackReached.promise;

    // Unconfirmed migrated attachment is never exposed in live store or composer UI while readback is pending.
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Editor original",
      attachments: [keepQuote, deletedQuote],
    });
    expect(view.queryByText("Unconfirmed migrated quote")).toBeNull();

    // User types in the real DOM textarea and AfterPaintPublication genuinely publishes to store
    // (replacing the DraftRecord object), and user removes deletedQuote + adds userAddedQuote.
    type(view.editor(), "Editor original + published");
    await waitFor(() =>
      expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)?.text).toBe(
        "Editor original + published",
      ),
    );
    setAttachments(ordinaryDraftKey, [keepQuote, userAddedQuote]);
    expect(useDraftStore.getState().drafts[ordinaryDraftKey]).not.toBe(initialStoreRecord);

    // Fail readback now.
    releaseReadback.resolve();
    const failed = await migrationPromise;
    setSpy.mockRestore();
    getSpy.mockRestore();

    expect(failed).toEqual({ recoveredCount: 0, remainingCount: 1, failed: true });
    expect(view.editor().value).toBe("Editor original + published");
    expect(view.queryByText("Unconfirmed migrated quote")).toBeNull();
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Editor original + published",
      attachments: [keepQuote, userAddedQuote],
    });
    // Persisted recovery record remains durably readable on disk.
    const persistedRecovery = await AsyncStorage.getItem("paseo-topic-decision-recovery");
    expect(
      persistedRecovery ? JSON.parse(persistedRecovery).state.byScope[scope] : undefined,
    ).toEqual([target]);

    // Retry succeeds cleanly without duplicating text/attachments or resurrecting deletedQuote.
    const retried = await recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    expect(retried).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
    const expectedMerged = "Editor original + published\n\nRecovered browser reply";
    await waitFor(() => expect(view.editor().value).toBe(expectedMerged));
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: expectedMerged,
      attachments: [keepQuote, userAddedQuote, migratedQuote],
    });
    await waitFor(async () => {
      const raw = await AsyncStorage.getItem("paseo-topic-decision-recovery");
      expect(raw ? JSON.parse(raw).state.byScope[scope] : undefined).toBeUndefined();
    });
  } finally {
    view.unmount();
    useDecisionRecoveryStore.setState({ byScope: {} });
    useDraftStore
      .getState()
      .clearDraftInput({ draftKey: ordinaryDraftKey, lifecycle: "abandoned" });
    useDraftStore.getState().clearDraftInput({ draftKey: legacyDraftKey, lifecycle: "abandoned" });
    await flushDraftPersistStorage();
  }
});

it("B2 (real Composer delayed non-burst receipt): protects migrated draft B (with attachments) and unpublished Web typing across delayed success and failure receipts of A, keeping B sendable", async () => {
  const agentId = "b2-delayed-receipt-agent";
  const workspaceId = "b2-delayed-receipt-ws";
  const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
  const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
  const makeTarget = (recoveryId: string): RecoveredTopicReplyTarget => ({
    recoveryId,
    topicKey: `task:${recoveryId}`,
    taskId: `task-${recoveryId}`,
    promptPreview: `Recovered ${recoveryId}`,
    routeMode: "main",
    decisionContext: {
      kind: "task_blocking_question",
      question: "Proceed?",
      blockingQuestionGeneration: `gen-${recoveryId}`,
    },
  });

  const quoteA = createQuoteAttachment({ id: "q-receipt-a", text: "Quote from A" });
  const quoteB = createQuoteAttachment({ id: "q-receipt-b", text: "Quote from B" });
  const fileB = createWorkspaceFileAttachment({ path: "src/recovered-b.ts" });

  const submittedPayloads: MessagePayload[] = [];
  let nextSubmitDeferred: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const onSubmit = vi.fn(async (payload: MessagePayload) => {
    submittedPayloads.push(payload);
    if (nextSubmitDeferred) {
      const active = nextSubmitDeferred;
      nextSubmitDeferred = null;
      await active.promise;
    }
  });

  const view = mount(agentId, false, {
    workspaceId,
    onSubmit,
    settings: { burstDraftEnabled: false, sendBehavior: "steer", sendShortcut: "enter" },
  });
  const legacyKeysToClean: string[] = [];

  try {
    await waitFor(() => expect(view.editor().disabled).toBe(false));

    // --- 1. Delayed SUCCESS receipt of A while background migration B completes & deletes source ---
    const targetSuccess = makeTarget("rec-receipt-success");
    const legacySuccessKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target: targetSuccess,
    });
    legacyKeysToClean.push(legacySuccessKey);
    setAttachments(ordinaryDraftKey, [quoteA]);
    type(view.editor(), "Message A");
    useDraftStore.getState().saveDraftInput({
      draftKey: legacySuccessKey,
      draft: { text: "Recovered B", attachments: [quoteB, fileB] },
    });
    useDecisionRecoveryStore.getState().add(scope, targetSuccess);
    await flushDraftPersistStorage();
    await waitFor(() => expect(view.editor().value).toBe("Message A"));

    const sendADeferred = Promise.withResolvers<void>();
    nextSubmitDeferred = sendADeferred;
    fireEvent.click(view.getByTestId("burst-browser-send"));

    await waitFor(() => expect(submittedPayloads).toHaveLength(1));
    expect(submittedPayloads[0]).toMatchObject({ text: "Message A", attachments: [quoteA] });
    expect(view.editor().value).toBe("");

    // Background migration B completes and deletes its persisted source while A is still in flight.
    const migrated1 = await recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    expect(migrated1).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
    await waitFor(() => expect(view.editor().value).toBe("Recovered B"));
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Recovered B",
      attachments: [quoteB, fileB],
    });
    await waitFor(async () => {
      const raw = await AsyncStorage.getItem("paseo-topic-decision-recovery");
      expect(raw ? JSON.parse(raw).state.byScope[scope] : undefined).toBeUndefined();
    });

    // Now A's delayed SUCCESS receipt arrives: B must NOT be swallowed and A must NOT be re-attached!
    sendADeferred.resolve();
    await waitFor(() => expect(view.getByTestId("burst-browser-send")).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(view.editor().value).toBe("Recovered B");
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Recovered B",
      attachments: [quoteB, fileB],
    });

    // B is intact and directly sendable; after B sends cleanly, normal "sent" empty-draft semantics run.
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(2));
    expect(submittedPayloads[1]).toMatchObject({
      text: "Recovered B",
      attachments: [quoteB, fileB],
    });
    await waitFor(() => expect(view.editor().value).toBe(""));
    await waitFor(() =>
      expect(useDraftStore.getState().drafts[ordinaryDraftKey]?.lifecycle).toBe("sent"),
    );

    // --- 2. Delayed FAILURE receipt of A while background migration B completes & deletes source ---
    const targetFail = makeTarget("rec-receipt-fail");
    const legacyFailKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target: targetFail,
    });
    legacyKeysToClean.push(legacyFailKey);
    setAttachments(ordinaryDraftKey, [quoteA]);
    type(view.editor(), "Failed Message A");
    useDraftStore.getState().saveDraftInput({
      draftKey: legacyFailKey,
      draft: { text: "Recovered B on fail", attachments: [quoteB, fileB] },
    });
    useDecisionRecoveryStore.getState().add(scope, targetFail);
    await flushDraftPersistStorage();
    await waitFor(() => expect(view.editor().value).toBe("Failed Message A"));

    const failADeferred = Promise.withResolvers<void>();
    nextSubmitDeferred = failADeferred;
    fireEvent.click(view.getByTestId("burst-browser-send"));

    await waitFor(() => expect(submittedPayloads).toHaveLength(3));
    expect(submittedPayloads[2]).toMatchObject({
      text: "Failed Message A",
      attachments: [quoteA],
    });
    expect(view.editor().value).toBe("");

    // Background migration B completes and deletes its source while A is still in flight.
    const migrated2 = await recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    expect(migrated2).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
    await waitFor(() => expect(view.editor().value).toBe("Recovered B on fail"));

    // Now A's delayed FAILURE receipt arrives: BOTH B (with attachments) and failed A must survive!
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    failADeferred.reject(new Error("Delayed send failure"));
    try {
      await waitFor(() => expect(view.getByText("Delayed send failure")).toBeTruthy());
    } finally {
      errorSpy.mockRestore();
    }

    const expectedCombined = "Recovered B on fail\n\nFailed Message A";
    await waitFor(() => expect(view.editor().value).toBe(expectedCombined));
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: expectedCombined,
      attachments: [quoteB, fileB, quoteA],
    });

    // Sending the preserved combined draft succeeds cleanly with all attachments intact.
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(4));
    expect(submittedPayloads[3]).toMatchObject({
      text: expectedCombined,
      attachments: [quoteB, fileB, quoteA],
    });
    await waitFor(() => expect(view.editor().value).toBe(""));

    // --- 3. Delayed SUCCESS receipt does NOT swallow unpublished Web typing staged in flight ---
    type(view.editor(), "Quick first send");
    const stagedDeferred = Promise.withResolvers<void>();
    nextSubmitDeferred = stagedDeferred;
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(5));
    expect(view.editor().value).toBe("");

    // User immediately types new Web text (staged in AfterPaintPublication) right before A succeeds.
    type(view.editor(), "Staged follow-up text");
    stagedDeferred.resolve();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(view.editor().value).toBe("Staged follow-up text");
    await waitFor(() =>
      expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)?.text).toBe(
        "Staged follow-up text",
      ),
    );
  } finally {
    view.unmount();
    useDecisionRecoveryStore.setState({ byScope: {} });
    useDraftStore
      .getState()
      .clearDraftInput({ draftKey: ordinaryDraftKey, lifecycle: "abandoned" });
    for (const key of legacyKeysToClean) {
      useDraftStore.getState().clearDraftInput({ draftKey: key, lifecycle: "abandoned" });
    }
    await flushDraftPersistStorage();
  }
});

it("B2 (real Composer RED->GREEN): does not resurrect deleted text from delivered B when user edits B to C (still staged on Web) before A fails, while still preserving undelivered B without duplication", async () => {
  const agentId = "b2-edit-c-undelivered-b-agent";
  const workspaceId = "b2-edit-c-undelivered-b-ws";
  const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
  const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
  const makeTarget = (recoveryId: string): RecoveredTopicReplyTarget => ({
    recoveryId,
    topicKey: `task:${recoveryId}`,
    taskId: `task-${recoveryId}`,
    promptPreview: `Recovered ${recoveryId}`,
    routeMode: "main",
    decisionContext: {
      kind: "task_blocking_question",
      question: "Proceed?",
      blockingQuestionGeneration: `gen-${recoveryId}`,
    },
  });

  const quoteA = createQuoteAttachment({ id: "q-editc-a", text: "Quote A" });
  const quoteB = createQuoteAttachment({ id: "q-editc-b", text: "Quote B" });
  const fileB = createWorkspaceFileAttachment({ path: "src/editc-b.ts" });

  const submittedPayloads: MessagePayload[] = [];
  let nextSubmitDeferred: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const onSubmit = vi.fn(async (payload: MessagePayload) => {
    submittedPayloads.push(payload);
    if (nextSubmitDeferred) {
      const active = nextSubmitDeferred;
      nextSubmitDeferred = null;
      await active.promise;
    }
  });

  const view = mount(agentId, false, {
    workspaceId,
    onSubmit,
    settings: { burstDraftEnabled: false, sendBehavior: "steer", sendShortcut: "enter" },
  });
  const legacyKeysToClean: string[] = [];

  try {
    await waitFor(() => expect(view.editor().disabled).toBe(false));

    // === Case 1: B is delivered & shown -> user edits B into C (still staged in Web textPublication) -> A fails ===
    const targetDelivered = makeTarget("rec-delivered-b");
    const legacyDeliveredKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target: targetDelivered,
    });
    legacyKeysToClean.push(legacyDeliveredKey);

    setAttachments(ordinaryDraftKey, [quoteA]);
    type(view.editor(), "Message A");
    useDraftStore.getState().saveDraftInput({
      draftKey: legacyDeliveredKey,
      draft: { text: "Recovered B original", attachments: [quoteB, fileB] },
    });
    useDecisionRecoveryStore.getState().add(scope, targetDelivered);
    await flushDraftPersistStorage();
    await waitFor(() => expect(view.editor().value).toBe("Message A"));

    const failDeliveredDeferred = Promise.withResolvers<void>();
    nextSubmitDeferred = failDeliveredDeferred;
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(1));
    expect(view.editor().value).toBe("");

    // Background migration B completes and IS delivered to the DOM editor.
    const migratedDelivered = await recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    expect(migratedDelivered).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
    await waitFor(() => expect(view.editor().value).toBe("Recovered B original"));

    // User edits B into C (removing "Recovered B original"); C stays staged in Web textPublication
    // (store STILL holds stale "Recovered B original"!) when A fails.
    type(view.editor(), "Edited C");
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)?.text).toBe(
      "Recovered B original",
    );

    const errorSpy1 = vi.spyOn(console, "error").mockImplementation(() => {});
    failDeliveredDeferred.reject(new Error("Failure while C staged"));
    try {
      await waitFor(() => expect(view.getByText("Failure while C staged")).toBeTruthy());
    } finally {
      errorSpy1.mockRestore();
    }

    // Must keep ONLY Edited C + Message A (NEVER resurrect deleted "Recovered B original"!).
    await waitFor(() => expect(view.editor().value).toBe("Edited C\n\nMessage A"));
    expect(view.editor().value).not.toContain("Recovered B original");
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Edited C\n\nMessage A",
      attachments: [quoteB, fileB, quoteA],
    });

    // Clear by sending cleanly so we can run the undelivered control case on the same editor.
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(2));
    expect(submittedPayloads[1]).toMatchObject({
      text: "Edited C\n\nMessage A",
      attachments: [quoteB, fileB, quoteA],
    });
    await waitFor(() => expect(view.editor().value).toBe(""));

    // === Case 2 (Control): B commits to store, replacement has NOT yet reached the editor, user staged U -> A fails ===
    const targetUndelivered = makeTarget("rec-undelivered-b");
    const legacyUndeliveredKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target: targetUndelivered,
    });
    legacyKeysToClean.push(legacyUndeliveredKey);

    setAttachments(ordinaryDraftKey, [quoteA]);
    type(view.editor(), "Second Message A");
    useDraftStore.getState().saveDraftInput({
      draftKey: legacyUndeliveredKey,
      draft: { text: "Undelivered B body", attachments: [quoteB, fileB] },
    });
    useDecisionRecoveryStore.getState().add(scope, targetUndelivered);
    await flushDraftPersistStorage();
    await waitFor(() => expect(view.editor().value).toBe("Second Message A"));

    const failUndeliveredDeferred = Promise.withResolvers<void>();
    nextSubmitDeferred = failUndeliveredDeferred;
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(3));
    expect(view.editor().value).toBe("");

    // Synchronously stage pre-delivery typing U AND reject A the instant B bumps
    // textReplacementRequestByDraftKey — BEFORE React delivers B to the editor!
    let triggeredBeforeDelivery = false;
    const unsubscribe = useDraftStore.subscribe((state, previous) => {
      if (
        !triggeredBeforeDelivery &&
        (state.textReplacementRequestByDraftKey[ordinaryDraftKey] ?? 0) >
          (previous.textReplacementRequestByDraftKey[ordinaryDraftKey] ?? 0)
      ) {
        triggeredBeforeDelivery = true;
        // Editor still shows "" (B not delivered yet); user types U and A fails right away.
        type(view.editor(), "Typed U before delivery");
        failUndeliveredDeferred.reject(new Error("Failure before B delivered"));
      }
    });

    const errorSpy2 = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const migratedUndelivered = await recoverPersistedDecisionDraftsForComposer({
        serverId,
        workspaceId,
        agentId,
      });
      expect(migratedUndelivered).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
      await waitFor(() => expect(view.getByText("Failure before B delivered")).toBeTruthy());
    } finally {
      unsubscribe();
      errorSpy2.mockRestore();
    }

    expect(triggeredBeforeDelivery).toBe(true);
    // Let any queued React replacement effects settle to prove B is NOT duplicated.
    await new Promise((resolve) => setTimeout(resolve, 40));

    const expectedControlText = "Typed U before delivery\n\nUndelivered B body\n\nSecond Message A";
    expect(view.editor().value).toBe(expectedControlText);
    expect(view.editor().value.split("Undelivered B body")).toHaveLength(2);
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: expectedControlText,
      attachments: [quoteB, fileB, quoteA],
    });

    // Preserved combined draft is directly sendable.
    fireEvent.click(view.getByTestId("burst-browser-send"));
    await waitFor(() => expect(submittedPayloads).toHaveLength(4));
    expect(submittedPayloads[3]).toMatchObject({
      text: expectedControlText,
      attachments: [quoteB, fileB, quoteA],
    });
  } finally {
    view.unmount();
    useDecisionRecoveryStore.setState({ byScope: {} });
    useDraftStore
      .getState()
      .clearDraftInput({ draftKey: ordinaryDraftKey, lifecycle: "abandoned" });
    for (const key of legacyKeysToClean) {
      useDraftStore.getState().clearDraftInput({ draftKey: key, lifecycle: "abandoned" });
    }
    await flushDraftPersistStorage();
  }
});

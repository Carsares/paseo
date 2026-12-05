import { describe, expect, it, vi } from "vitest";
import type { AgentAttachment, ForgeSearchItem } from "@getpaseo/protocol/messages";
import {
  buildPendingReportReplyKey,
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "@/agent-stream/subagent-reports/store";
import { createQuoteAttachment } from "@/attachments/quote";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import {
  appendSubmittedUserMessage,
  removeSubmittedUserMessage,
  type StreamItem,
} from "@/types/stream";
import {
  acceptMessageSubmission,
  beginMessageSubmission,
  rejectMessageSubmission,
  type MessageSubmissionRecord,
} from "@/composer/submission/model";
import {
  uploadFileAttachments,
  cancelComposerAgent,
  checkUncertainReportReplyOutcome,
  dispatchComposerAgentMessage,
  editQueuedComposerMessage,
  findForgeItemByOption,
  isAttachmentSelectedForForgeItem,
  matchesUncertainQueuedReportReply,
  openComposerAttachment,
  pickAndPersistImages,
  queueComposerMessage,
  removeComposerAttachmentAtIndex,
  resolveQuotedTopicRoutingTarget,
  sendQueuedComposerMessageNow,
  toggleForgeAttachment,
  toggleForgeAttachmentFromPicker,
  upsertBoundSubagentReportQuote,
  type MessageSubmissionWriter,
  type AttachmentPersister,
  type ComposerCancelClient,
  type ComposerSendClient,
  type QueueWriter,
  type QueuedComposerMessage,
} from "./actions";

const imageMetadata: AttachmentMetadata = {
  id: "img-1",
  mimeType: "image/png",
  storageType: "web-indexeddb",
  storageKey: "img-1",
  fileName: "img-1.png",
  byteSize: 42,
  createdAt: 1,
};

const issueItem: ForgeSearchItem = {
  kind: "issue",
  number: 101,
  title: "Fix composer attachments",
  url: "https://github.com/acme/paseo/issues/101",
  state: "open",
  body: "Issue body",
  labels: ["composer"],
  baseRefName: null,
  headRefName: null,
};

const prItem: ForgeSearchItem = {
  kind: "change_request",
  number: 202,
  title: "Refactor composer attachments",
  url: "https://github.com/acme/paseo/pull/202",
  state: "open",
  body: "PR body",
  labels: ["composer"],
  baseRefName: "main",
  headRefName: "composer-attachments",
};

function imageWithId(id: string): AttachmentMetadata {
  return { ...imageMetadata, id, storageKey: id, fileName: `${id}.png` };
}

function reviewWorkspaceAttachment(
  body: string,
): Extract<WorkspaceComposerAttachment, { kind: "review" }> {
  const attachment: Extract<AgentAttachment, { type: "review" }> = {
    type: "review",
    mimeType: "application/paseo-review",
    cwd: "/repo",
    mode: "uncommitted",
    baseRef: null,
    comments: [
      {
        filePath: "src/example.ts",
        side: "new",
        lineNumber: 41,
        body,
        context: {
          hunkHeader: "@@ -40,2 +40,2 @@",
          targetLine: {
            oldLineNumber: null,
            newLineNumber: 41,
            type: "add",
            content: "const value = newValue;",
          },
          lines: [
            {
              oldLineNumber: null,
              newLineNumber: 41,
              type: "add",
              content: "const value = newValue;",
            },
          ],
        },
      },
    ],
  };
  return {
    kind: "review",
    reviewDraftKey: `review:${body}`,
    commentCount: 1,
    attachment,
  };
}

function browserElementWorkspaceAttachment(): Extract<
  WorkspaceComposerAttachment,
  { kind: "browser_element" }
> {
  return {
    kind: "browser_element",
    attachment: {
      url: "https://example.com/page",
      selector: "button.primary",
      tag: "button",
      text: "Save",
      outerHTML: '<button class="primary">Save</button>',
      computedStyles: { display: "flex" },
      boundingRect: { x: 1, y: 2, width: 80, height: 32 },
      reactSource: null,
      parentChain: ["form.settings"],
      children: [],
      formatted: '<browser-element url="https://example.com/page">button.primary</browser-element>',
    },
  };
}

function createFakePersister(): AttachmentPersister & {
  blobCalls: Array<{ blob: Blob; mimeType: string; fileName: string | null }>;
  dataUrlCalls: Array<{ dataUrl: string; mimeType: string; fileName: string | null }>;
  fileUriCalls: Array<{ uri: string; mimeType: string; fileName: string | null }>;
  deletedBatches: AttachmentMetadata[][];
} {
  const blobCalls: Array<{ blob: Blob; mimeType: string; fileName: string | null }> = [];
  const dataUrlCalls: Array<{ dataUrl: string; mimeType: string; fileName: string | null }> = [];
  const fileUriCalls: Array<{ uri: string; mimeType: string; fileName: string | null }> = [];
  const deletedBatches: AttachmentMetadata[][] = [];
  return {
    blobCalls,
    dataUrlCalls,
    fileUriCalls,
    deletedBatches,
    persistFromBlob: async ({ blob, mimeType, fileName }) => {
      blobCalls.push({ blob, mimeType, fileName });
      return { ...imageMetadata, id: `blob-${blobCalls.length}` };
    },
    persistFromDataUrl: async ({ dataUrl, mimeType, fileName }) => {
      dataUrlCalls.push({ dataUrl, mimeType, fileName });
      return { ...imageMetadata, id: `data-url-${dataUrlCalls.length}` };
    },
    persistFromFileUri: async ({ uri, mimeType, fileName }) => {
      fileUriCalls.push({ uri, mimeType, fileName });
      return { ...imageMetadata, id: `uri-${fileUriCalls.length}` };
    },
    deleteAttachments: (metadata) => {
      deletedBatches.push(metadata);
    },
  };
}

interface FakeSendCall {
  agentId: string;
  text: string;
  options: {
    messageId: string;
    activeTurnBehavior?: "interrupt" | "steer";
    images: Array<{ data: string; mimeType: string }>;
    attachments: AgentAttachment[];
  };
}

function createFakeSendClient(
  options: { rejection?: Error; beforeRejection?: (call: FakeSendCall) => void } = {},
): ComposerSendClient & { calls: FakeSendCall[] } {
  const calls: FakeSendCall[] = [];
  return {
    calls,
    sendAgentMessage: async (agentId, text, opts) => {
      const call = { agentId, text, options: opts };
      calls.push(call);
      if (options.rejection) {
        options.beforeRejection?.(call);
        throw options.rejection;
      }
    },
    uploadFile: async () => ({ requestId: "test", file: null, error: null }),
  };
}

interface FakeStream extends MessageSubmissionWriter {
  head: Map<string, StreamItem[]>;
  tail: Map<string, StreamItem[]>;
}

function createFakeStream(initialHead: Map<string, StreamItem[]> = new Map()): FakeStream {
  const fake: FakeStream = {
    head: new Map(initialHead),
    tail: new Map(),
    begin: (agentId, message) => {
      const current = readSubmission(fake, agentId);
      const stream = appendSubmittedUserMessage({
        tail: current.tail,
        head: current.head,
        message,
      });
      writeSubmission(fake, agentId, {
        ...stream,
        submissions: beginMessageSubmission(current.submissions, {
          clientMessageId: message.clientMessageId!,
        }),
      });
    },
    accept: (agentId, clientMessageId) => {
      const current = readSubmission(fake, agentId);
      writeSubmission(fake, agentId, {
        ...current,
        submissions: acceptMessageSubmission(current.submissions, clientMessageId),
      });
    },
    reject: (agentId, clientMessageId) => {
      const current = readSubmission(fake, agentId);
      const result = rejectMessageSubmission(current.submissions, clientMessageId);
      const stream =
        result.outcome === "rejected"
          ? removeSubmittedUserMessage({
              tail: current.tail,
              head: current.head,
              clientMessageId,
            })
          : current;
      writeSubmission(fake, agentId, { ...stream, submissions: result.submissions });
      return result.outcome;
    },
  };
  return fake;
}

const submissionsByFakeStream = new WeakMap<FakeStream, Map<string, MessageSubmissionRecord[]>>();

interface FakeSubmissionState {
  tail: StreamItem[];
  head: StreamItem[];
  submissions: MessageSubmissionRecord[];
}

function readSubmission(fake: FakeStream, agentId: string): FakeSubmissionState {
  return {
    tail: fake.tail.get(agentId) ?? [],
    head: fake.head.get(agentId) ?? [],
    submissions: submissionsByFakeStream.get(fake)?.get(agentId) ?? [],
  };
}

function writeSubmission(fake: FakeStream, agentId: string, state: FakeSubmissionState): void {
  fake.tail = new Map(fake.tail).set(agentId, state.tail);
  fake.head = new Map(fake.head).set(agentId, state.head);
  const submissions = submissionsByFakeStream.get(fake) ?? new Map();
  submissions.set(agentId, state.submissions);
  submissionsByFakeStream.set(fake, submissions);
}

function createFakeQueue(
  initial: Map<string, QueuedComposerMessage[]> = new Map(),
): QueueWriter & { state: Map<string, QueuedComposerMessage[]> } {
  const fake: QueueWriter & { state: Map<string, QueuedComposerMessage[]> } = {
    state: new Map(initial),
    read: (agentId) => fake.state.get(agentId) ?? [],
    write: (updater) => {
      fake.state = updater(fake.state);
    },
  };
  return fake;
}

const passthroughEncodeImages = async (images: AttachmentMetadata[]) =>
  images.map((image) => ({ data: image.id, mimeType: image.mimeType }));

describe("cancelComposerAgent", () => {
  function baseInput(): {
    client: ComposerCancelClient & { canceledIds: string[] };
    agentId: string;
    isAgentRunning: boolean;
    isCancellingAgent: boolean;
    isConnected: boolean;
  } {
    const canceledIds: string[] = [];
    return {
      client: {
        canceledIds,
        cancelAgent: async (id) => {
          canceledIds.push(id);
        },
      },
      agentId: "agent",
      isAgentRunning: true,
      isCancellingAgent: false,
      isConnected: true,
    };
  }

  it("returns the cancel request when the agent is running, connected, and not already canceling", async () => {
    const input = baseInput();
    const result = cancelComposerAgent(input);
    expect(result).not.toBeNull();
    await result;
    expect(input.client.canceledIds).toEqual(["agent"]);
  });

  it("returns a rejected cancel request to the composer", async () => {
    const cancellationError = new Error("Provider rejected the interrupt");
    const input = baseInput();
    input.client.cancelAgent = async () => {
      throw cancellationError;
    };

    await expect(cancelComposerAgent(input)).rejects.toBe(cancellationError);
  });

  it("does nothing when the agent is not running", () => {
    const input = baseInput();
    const result = cancelComposerAgent({ ...input, isAgentRunning: false });
    expect(result).toBeNull();
    expect(input.client.canceledIds).toEqual([]);
  });

  it("does nothing when the agent is already being canceled", () => {
    const input = baseInput();
    const result = cancelComposerAgent({ ...input, isCancellingAgent: true });
    expect(result).toBeNull();
    expect(input.client.canceledIds).toEqual([]);
  });

  it("does nothing when disconnected or the client is null", () => {
    const input = baseInput();
    expect(cancelComposerAgent({ ...input, isConnected: false })).toBeNull();
    expect(cancelComposerAgent({ ...input, client: null })).toBeNull();
    expect(input.client.canceledIds).toEqual([]);
  });
});

describe("pickAndPersistImages", () => {
  it("returns [] when the picker yields nothing", async () => {
    const persister = createFakePersister();
    const result = await pickAndPersistImages({
      pickImages: async () => null,
      persister,
    });
    expect(result).toEqual([]);
    expect(persister.blobCalls).toEqual([]);
    expect(persister.fileUriCalls).toEqual([]);
  });

  it("persists blob sources via persistFromBlob with the picked mime type and file name", async () => {
    const persister = createFakePersister();
    const blob = new Blob(["image"]);
    const result = await pickAndPersistImages({
      pickImages: async () => [
        { source: { kind: "blob", blob }, mimeType: "image/png", fileName: "img-1.png" },
      ],
      persister,
    });
    expect(persister.blobCalls).toEqual([{ blob, mimeType: "image/png", fileName: "img-1.png" }]);
    expect(result.map((m) => m.id)).toEqual(["blob-1"]);
  });

  it("persists file_uri sources via persistFromFileUri", async () => {
    const persister = createFakePersister();
    const result = await pickAndPersistImages({
      pickImages: async () => [
        {
          source: { kind: "file_uri", uri: "/tmp/x.jpg" },
          mimeType: "image/jpeg",
          fileName: null,
        },
      ],
      persister,
    });
    expect(persister.fileUriCalls).toEqual([
      { uri: "/tmp/x.jpg", mimeType: "image/jpeg", fileName: null },
    ]);
    expect(result).toHaveLength(1);
  });

  it("persists data_url sources via persistFromDataUrl", async () => {
    const persister = createFakePersister();
    const dataUrl = "data:image/png;base64,AAEC";
    const result = await pickAndPersistImages({
      pickImages: async () => [
        {
          source: { kind: "data_url", dataUrl },
          mimeType: "image/png",
          fileName: "clipboard.png",
        },
      ],
      persister,
    });
    expect(persister.dataUrlCalls).toEqual([
      { dataUrl, mimeType: "image/png", fileName: "clipboard.png" },
    ]);
    expect(result).toHaveLength(1);
  });
});

describe("dispatchComposerAgentMessage", () => {
  it("does not confirm a burst from local submission state when the host rejects it", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    const sendAgentMessage = vi
      .fn<ComposerSendClient["sendAgentMessage"]>()
      .mockRejectedValueOnce(new Error("Host did not confirm"))
      .mockResolvedValueOnce({});
    const reject = vi.fn(() => "accepted" as const);
    const submission = {
      agentId: "agent",
      client: { ...client, sendAgentMessage },
      submission: { ...stream, reject },
      text: "Part 1:\n/foo\n\nPart 2:\nFollow up",
      attachments: [
        { kind: "workspace_file", path: "src/a.ts", selection: { kind: "whole_file" } },
      ] as ComposerAttachment[],
      encodeImages: async () => [],
      clientMessageId: "burst-id",
    };
    await expect(dispatchComposerAgentMessage(submission)).rejects.toThrow("Host did not confirm");
    expect(reject).toHaveBeenCalledExactlyOnceWith("agent", "burst-id");
    // Start the retry against the same ID after the failed optimistic row is settled.
    await dispatchComposerAgentMessage({ ...submission, submission: createFakeStream() });
    expect(sendAgentMessage.mock.calls).toEqual([
      [
        "agent",
        submission.text,
        {
          messageId: "burst-id",
          images: [],
          attachments: [
            {
              type: "text",
              text: "Workspace file: src/a.ts",
              title: "a.ts",
              mimeType: "text/plain",
            },
          ],
        },
      ],
      [
        "agent",
        submission.text,
        {
          messageId: "burst-id",
          images: [],
          attachments: [
            {
              type: "text",
              text: "Workspace file: src/a.ts",
              title: "a.ts",
              mimeType: "text/plain",
            },
          ],
        },
      ],
    ]);
  });

  it("keeps a quoted Claude command off the wire and sends it unchanged after removing the quote", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    const submission = {
      client,
      agentId: "agent",
      provider: "claude",
      text: "/review changes",
      encodeImages: async () => [],
      submission: stream,
    };
    await expect(
      dispatchComposerAgentMessage({
        ...submission,
        attachments: [{ kind: "quote", id: "q1", text: "Selected text" }],
      }),
    ).rejects.toThrow("Remove the quotes");
    expect(client.calls).toHaveLength(0);
    expect(stream.tail.get("agent")).toBeUndefined();

    await dispatchComposerAgentMessage({ ...submission, attachments: [] });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].text).toBe("/review changes");
  });

  it.each([
    { provider: "custom-claude", derivedFromProviderId: "claude", blocked: true },
    { provider: "custom-codex", derivedFromProviderId: "codex", blocked: true },
    { provider: "codex", blocked: true },
    { provider: "opencode", blocked: true },
    { provider: "pi", blocked: true },
    { provider: "copilot", blocked: false },
  ])(
    "checks the command boundary for $provider",
    async ({ provider, derivedFromProviderId, blocked }) => {
      const client = createFakeSendClient();
      const getProvidersSnapshot = vi.fn(async () => ({
        generatedAt: "2026-01-01T00:00:00.000Z",
        requestId: "snapshot",
        entries: [{ provider, derivedFromProviderId, status: "ready" as const, enabled: true }],
      }));
      const send = dispatchComposerAgentMessage({
        client,
        agentId: "agent",
        provider,
        providerSnapshot: { client: { getProvidersSnapshot }, serverId: provider },
        text: "/review changes",
        attachments: [{ kind: "quote", id: "q1", text: "Selected text" }],
        encodeImages: async () => [],
        submission: createFakeStream(),
      });
      if (blocked) {
        await expect(send).rejects.toThrow("Remove the quotes");
        expect(client.calls).toHaveLength(0);
      } else {
        await send;
        expect(client.calls[0]?.text).toBe("> Selected text\n\n/review changes");
      }
      expect(getProvidersSnapshot).toHaveBeenCalledTimes(derivedFromProviderId ? 1 : 0);
    },
  );

  it("sends quotes in the same body as the optimistic message and keeps file attachments separate", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      provider: "claude",
      text: "  Explain this.  ",
      attachments: [
        { kind: "quote", id: "q1", text: "First\r\n\r\n  snippet" },
        { kind: "workspace_file", path: "src/app.ts", selection: { kind: "whole_file" } },
        { kind: "quote", id: "q2", text: "Second" },
      ],
      encodeImages: async () => [],
      submission: stream,
    });

    const text = "> First\n>\n>   snippet\n\n> Second\n\nExplain this.";
    expect(client.calls[0]).toMatchObject({
      agentId: "agent",
      text,
      options: { attachments: [{ type: "text", text: "Workspace file: src/app.ts" }] },
    });
    expect(stream.tail.get("agent")?.[0]).toMatchObject({
      text,
      attachments: client.calls[0]?.options.attachments,
    });
  });

  it("forwards the configured active-turn intent without provider capability checks", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "steer this turn",
      attachments: [],
      encodeImages: async () => [],
      submission: stream,
      activeTurnBehavior: "steer",
    });

    expect(client.calls[0]?.options.activeTurnBehavior).toBe("steer");
  });

  it("stamps only a steer optimistic row with the daemon active turn ID", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "hello",
      attachments: [],
      encodeImages: async () => [],
      submission: stream,
      activeTurnBehavior: "steer",
      activeTurnId: "turn-1",
    });
    expect(stream.tail.get("agent")?.[0]).toMatchObject({ turnId: "turn-1" });
    const legacy = createFakeStream();
    await dispatchComposerAgentMessage({
      client,
      agentId: "legacy",
      text: "hello",
      attachments: [],
      encodeImages: async () => [],
      submission: legacy,
      activeTurnBehavior: "steer",
    });
    expect(legacy.tail.get("legacy")?.[0]?.turnId).toBeUndefined();
  });

  it("removes the submitted prompt when the host rejects it", async () => {
    const rejection = new Error("Host rejected prompt");
    const client = createFakeSendClient({ rejection });
    const stream = createFakeStream();

    await expect(
      dispatchComposerAgentMessage({
        client,
        agentId: "agent",
        text: "rejected prompt",
        attachments: [],
        encodeImages: passthroughEncodeImages,
        submission: stream,
      }),
    ).rejects.toBe(rejection);

    expect(stream.head.get("agent")).toEqual([]);
    expect(stream.tail.get("agent") ?? []).toEqual([]);
  });

  it("rolls back an already-running force send when its RPC fails", async () => {
    const stream = createFakeStream();
    const transportError = new Error("Force send failed while the prior turn was running");
    const client = createFakeSendClient({ rejection: transportError });

    await expect(
      dispatchComposerAgentMessage({
        client,
        agentId: "agent",
        text: "force send",
        attachments: [],
        encodeImages: passthroughEncodeImages,
        submission: stream,
      }),
    ).rejects.toBe(transportError);

    expect(stream.tail.get("agent") ?? []).toEqual([]);
  });

  it("does not swallow a transport error when submission state is missing", async () => {
    const transportError = new Error("Connection lost with unknown submission state");
    const client = createFakeSendClient({ rejection: transportError });
    const submission: MessageSubmissionWriter = {
      begin: () => {},
      accept: () => {},
      reject: () => "unknown",
    };

    await expect(
      dispatchComposerAgentMessage({
        client,
        agentId: "agent",
        text: "unknown state",
        attachments: [],
        encodeImages: passthroughEncodeImages,
        submission,
      }),
    ).rejects.toBe(transportError);
  });

  it("surfaces an ambiguous failure even when a concurrent canonical echo was observed", async () => {
    const transportError = new Error("Connection lost after delivery may have occurred");
    const client = createFakeSendClient({ rejection: transportError });
    const submission: MessageSubmissionWriter = {
      begin: () => {},
      accept: () => {},
      reject: () => "accepted",
    };

    await expect(
      dispatchComposerAgentMessage({
        client,
        agentId: "agent",
        text: "ambiguous steer",
        attachments: [],
        encodeImages: passthroughEncodeImages,
        submission,
        activeTurnBehavior: "steer",
      }),
    ).rejects.toBe(transportError);
  });

  it("sends text + image data + structured attachments and appends user_message to the tail when head is empty", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    const image = imageWithId("img-2");

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "send attachments",
      attachments: [
        { kind: "image", metadata: image },
        { kind: "github_pr", item: prItem },
      ],
      encodeImages: passthroughEncodeImages,
      submission: stream,
    });

    expect(client.calls).toHaveLength(1);
    const [call] = client.calls;
    expect(call.agentId).toBe("agent");
    expect(call.text).toBe("send attachments");
    expect(call.options.images).toEqual([{ data: image.id, mimeType: image.mimeType }]);
    expect(call.options.attachments).toEqual([
      {
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge: "github",
        number: 202,
        title: "Refactor composer attachments",
        url: "https://github.com/acme/paseo/pull/202",
        body: "PR body",
        baseRefName: "main",
        headRefName: "composer-attachments",
      },
    ]);

    expect(stream.head.get("agent")).toEqual([]);
    const tail = stream.tail.get("agent");
    expect(tail).toHaveLength(1);
    const userMessage = tail?.[0] as Extract<StreamItem, { kind: "user_message" }>;
    expect(userMessage.kind).toBe("user_message");
    expect(userMessage.text).toBe("send attachments");
    expect(userMessage.images).toEqual([image]);
    expect(userMessage.attachments).toEqual(call.options.attachments);
    expect(userMessage.id).toBe(call.options.messageId);
    expect(userMessage.clientMessageId).toBe(call.options.messageId);
    expect(userMessage.messageId).toBeUndefined();
  });

  it("can send legacy GitHub attachment payloads for old daemons", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "send old attachment",
      attachments: [{ kind: "forge_change_request", item: prItem }],
      attachmentSubmitFormat: "legacy-github",
      encodeImages: passthroughEncodeImages,
      submission: stream,
    });

    expect(client.calls[0].options.attachments).toEqual([
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 202,
        title: "Refactor composer attachments",
        url: "https://github.com/acme/paseo/pull/202",
        body: "PR body",
        baseRefName: "main",
        headRefName: "composer-attachments",
      },
    ]);
  });

  it("appends to the existing head when one is present", async () => {
    const existingItem: StreamItem = {
      kind: "user_message",
      id: "prior",
      text: "prior",
      timestamp: new Date(0),
    };
    const stream = createFakeStream(new Map([["agent", [existingItem]]]));
    const client = createFakeSendClient();

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "next message",
      attachments: [],
      encodeImages: passthroughEncodeImages,
      submission: stream,
    });

    expect(stream.head.get("agent")).toHaveLength(2);
    expect(stream.tail.get("agent")).toEqual([]);
  });

  it("submits empty wire arrays when no attachments are provided", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "plain message",
      attachments: [],
      encodeImages: passthroughEncodeImages,
      submission: stream,
    });

    expect(client.calls[0]?.options).toMatchObject({
      images: [],
      attachments: [],
    });
  });

  it("serializes workspace review attachments through the structured attachment path", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    const review = reviewWorkspaceAttachment("Please simplify this.");

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "review this",
      attachments: [review],
      encodeImages: passthroughEncodeImages,
      submission: stream,
    });

    expect(client.calls[0]?.options.attachments).toEqual([review.attachment]);
    expect(client.calls[0]?.options.images).toEqual([]);
  });

  it("serializes browser_element workspace attachments as text attachments at the wire boundary", async () => {
    const client = createFakeSendClient();
    const stream = createFakeStream();
    const browserElement = browserElementWorkspaceAttachment();

    await dispatchComposerAgentMessage({
      client,
      agentId: "agent",
      text: "inspect element",
      attachments: [browserElement],
      encodeImages: passthroughEncodeImages,
      submission: stream,
    });

    expect(client.calls[0]?.options.attachments).toEqual([
      {
        type: "text",
        mimeType: "text/plain",
        title: "Browser element · button",
        text: browserElement.attachment.formatted,
      },
    ]);
  });

  it("persists trusted report reply intent with independent attemptId BEFORE sendAgentMessage, requires exact receipt echo to resolve, respects old Host semantics, and blocks wire send on storage failure", async () => {
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();

    const scope = { serverId: "srv-p12", workspaceId: "ws-p12", mainAgentId: "main-p12" };
    const scopeKey = buildSubagentReportScopeKey(scope);
    const reportId = 'report:["srv-remote","sub-1","corr-p12"]';
    const quote = createQuoteAttachment({
      id: "q-p12",
      text: "Approve release?",
      reportId,
    });

    // 1. Live accepted send: pending intent (including independent attemptId) is durably persisted + marked in-flight BEFORE sendAgentMessage runs.
    let pendingSeenBeforeWire: unknown;
    let inFlightSeenBeforeWire: number | undefined;
    let observedAttemptId: string | undefined;
    const sendAccepted = vi.fn<ComposerSendClient["sendAgentMessage"]>(
      async (_agentId, _text, options) => {
        observedAttemptId = options.reportReplyAttemptId;
        const state = useSubagentReportsStore.getState();
        pendingSeenBeforeWire = state.pendingReportRepliesByScope[scopeKey];
        inFlightSeenBeforeWire =
          state.inFlightReportReplies[
            buildPendingReportReplyKey(scopeKey, {
              targetAgentId: "main-p12",
              clientMessageId: "cmsg-ok",
              reportId,
              attemptId: options.reportReplyAttemptId!,
            })
          ];
        return {
          reportReplyId: options.reportReplyId,
          reportReplyAttemptId: options.reportReplyAttemptId,
        };
      },
    );

    await dispatchComposerAgentMessage({
      client: {
        sendAgentMessage: sendAccepted,
        supportsAgentReportReplyReceipt: () => true,
        uploadFile: vi.fn(),
      },
      agentId: "main-p12",
      text: "Approved",
      attachments: [quote],
      clientMessageId: "cmsg-ok",
      reportResolutionScope: scope,
      encodeImages: async () => [],
      submission: createFakeStream(),
    });

    expect(observedAttemptId).toBeTruthy();
    expect(pendingSeenBeforeWire).toEqual([
      {
        ...scope,
        targetAgentId: "main-p12",
        clientMessageId: "cmsg-ok",
        reportId,
        attemptId: observedAttemptId,
      },
    ]);
    expect(inFlightSeenBeforeWire).toBe(1);
    expect(sendAccepted).toHaveBeenCalledWith(
      "main-p12",
      expect.any(String),
      expect.objectContaining({
        messageId: "cmsg-ok",
        reportReplyId: reportId,
        reportReplyAttemptId: observedAttemptId,
      }),
    );
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
      [reportId]: true,
    });
    expect(
      useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey],
    ).toBeUndefined();
    expect(useSubagentReportsStore.getState().inFlightReportReplies).toEqual({});

    // 2. Unconfirmed / mismatched receipt echo MUST NOT clear warning (and clears unconfirmed live attempt).
    const reportUnconfirmed = "report:corr-unconfirmed";
    const quoteUnconfirmed = createQuoteAttachment({
      id: "q-unconfirmed",
      text: "Confirm unconfirmed?",
      reportId: reportUnconfirmed,
    });
    const sendMismatch = vi.fn<ComposerSendClient["sendAgentMessage"]>(
      async (_agentId, _text, options) => ({
        reportReplyId: options.reportReplyId,
        reportReplyAttemptId: "wrong-attempt-id",
      }),
    );
    await dispatchComposerAgentMessage({
      client: {
        sendAgentMessage: sendMismatch,
        supportsAgentReportReplyReceipt: () => true,
        uploadFile: vi.fn(),
      },
      agentId: "main-p12",
      text: "Approved?",
      attachments: [quoteUnconfirmed],
      clientMessageId: "cmsg-mismatch",
      reportResolutionScope: scope,
      encodeImages: async () => [],
      submission: createFakeStream(),
    });
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]?.[reportUnconfirmed],
    ).toBeUndefined();
    expect(
      useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey],
    ).toBeUndefined();

    // 3. Old Host (supportsAgentReportReplyReceipt === false): ordinary send succeeds, does NOT clear warning, does NOT persist pending intent.
    const sendOldHost = vi.fn<ComposerSendClient["sendAgentMessage"]>().mockResolvedValue({});
    await dispatchComposerAgentMessage({
      client: {
        sendAgentMessage: sendOldHost,
        supportsAgentReportReplyReceipt: () => false,
        uploadFile: vi.fn(),
      },
      agentId: "main-p12",
      text: "Approved on old host",
      attachments: [quoteUnconfirmed],
      clientMessageId: "cmsg-old-host",
      reportResolutionScope: scope,
      encodeImages: async () => [],
      submission: createFakeStream(),
    });
    expect(sendOldHost).toHaveBeenCalledTimes(1);
    expect(sendOldHost.mock.calls[0]?.[2]).not.toHaveProperty("reportReplyId");
    expect(sendOldHost.mock.calls[0]?.[2]).not.toHaveProperty("reportReplyAttemptId");
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]?.[reportUnconfirmed],
    ).toBeUndefined();
    expect(
      useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey],
    ).toBeUndefined();

    // 4. P1 #4: storage write failure blocks sendAgentMessage (0 calls) and propagates error.
    const sendBlockedByStorage = vi.fn<ComposerSendClient["sendAgentMessage"]>();
    const persistSpy = vi
      .spyOn(useSubagentReportsStore.getState(), "persistPendingReportReply")
      .mockRejectedValueOnce(new Error("Storage write failed"));
    const blockedSubmission = createFakeStream();
    await expect(
      dispatchComposerAgentMessage({
        client: {
          sendAgentMessage: sendBlockedByStorage,
          supportsAgentReportReplyReceipt: () => true,
          uploadFile: vi.fn(),
        },
        agentId: "main-p12",
        text: "Proceed",
        attachments: [quoteUnconfirmed],
        clientMessageId: "cmsg-storage-fail",
        reportResolutionScope: scope,
        encodeImages: async () => [],
        submission: blockedSubmission,
      }),
    ).rejects.toThrow("Storage write failed");
    persistSpy.mockRestore();
    expect(sendBlockedByStorage).not.toHaveBeenCalled();
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]?.[reportUnconfirmed],
    ).toBeUndefined();
    expect(
      useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey],
    ).toBeUndefined();

    // 5. Lost / failed send: retains pending intent with attemptId for reload recovery, keeps unresolved, clears in-flight.
    const reportLost = "report:corr-lost";
    const quoteLost = createQuoteAttachment({
      id: "q-lost",
      text: "Approve migration?",
      reportId: reportLost,
    });
    const sendLost = vi
      .fn<ComposerSendClient["sendAgentMessage"]>()
      .mockRejectedValueOnce(new Error("WebSocket closed before receipt"));

    await expect(
      dispatchComposerAgentMessage({
        client: {
          sendAgentMessage: sendLost,
          supportsAgentReportReplyReceipt: () => true,
          uploadFile: vi.fn(),
        },
        agentId: "expert-p12",
        text: "Proceed",
        attachments: [quoteLost],
        clientMessageId: "cmsg-lost",
        reportResolutionScope: scope,
        encodeImages: async () => [],
        submission: createFakeStream(),
      }),
    ).rejects.toThrow("WebSocket closed before receipt");

    const lostAttemptId = sendLost.mock.calls[0]?.[2]?.reportReplyAttemptId;
    expect(lostAttemptId).toBeTruthy();
    expect(lostAttemptId).not.toBe(observedAttemptId);
    expect(sendLost).toHaveBeenCalledWith(
      "expert-p12",
      expect.any(String),
      expect.objectContaining({
        messageId: "cmsg-lost",
        reportReplyId: reportLost,
        reportReplyAttemptId: lostAttemptId,
      }),
    );
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]?.[reportLost],
    ).toBeUndefined();
    expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey]).toEqual([
      {
        ...scope,
        targetAgentId: "expert-p12",
        clientMessageId: "cmsg-lost",
        reportId: reportLost,
        attemptId: lostAttemptId,
      },
    ]);
    expect(useSubagentReportsStore.getState().inFlightReportReplies).toEqual({});

    // 6. Untrusted / plain / unbound quote never passes reportReplyId and never persists pending intent.
    const sendPlain = vi.fn<ComposerSendClient["sendAgentMessage"]>().mockResolvedValue({});
    await dispatchComposerAgentMessage({
      client: {
        sendAgentMessage: sendPlain,
        supportsAgentReportReplyReceipt: () => true,
        uploadFile: vi.fn(),
      },
      agentId: "main-p12",
      text: "Regular reply",
      attachments: [
        { kind: "quote", id: "q-unbound", text: "Unbound quote", sourceMessageId: "m-1" },
      ],
      clientMessageId: "cmsg-plain",
      reportResolutionScope: scope,
      encodeImages: async () => [],
      submission: createFakeStream(),
    });
    expect(sendPlain.mock.calls[0]?.[2]).not.toHaveProperty("reportReplyId");
    expect(sendPlain.mock.calls[0]?.[2]).not.toHaveProperty("reportReplyAttemptId");
    expect(useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey]).toHaveLength(
      1,
    );

    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
  });

  it("sends wire reportReplyId and attemptId for server-backed main-output:* confirmations without writing local resolution or pending store bypasses", async () => {
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();

    const scope = { serverId: "srv-mo", workspaceId: "ws-mo", mainAgentId: "main-mo" };
    const scopeKey = buildSubagentReportScopeKey(scope);
    const mainOutputId = "main-output:message:msg-confirm-1";
    const quote = createQuoteAttachment({
      id: "q-mo",
      text: "Confirmation: Ship v1?",
      reportId: mainOutputId,
    });

    const dispatchedIntents: unknown[] = [];
    const sendAccepted = vi.fn<ComposerSendClient["sendAgentMessage"]>(
      async (_agentId, _text, options) => ({
        reportReplyId: options.reportReplyId,
        reportReplyAttemptId: options.reportReplyAttemptId,
      }),
    );

    await dispatchComposerAgentMessage({
      client: {
        sendAgentMessage: sendAccepted,
        supportsAgentReportReplyReceipt: () => true,
        uploadFile: vi.fn(),
      },
      agentId: "main-mo",
      text: "Approved",
      attachments: [quote],
      clientMessageId: "cmsg-mo-1",
      reportResolutionScope: scope,
      onReportReplyDispatched: (intent) => {
        dispatchedIntents.push(intent);
      },
      encodeImages: async () => [],
      submission: createFakeStream(),
    });

    const attemptId = sendAccepted.mock.calls[0]?.[2]?.reportReplyAttemptId;
    expect(attemptId).toBeTruthy();
    expect(sendAccepted).toHaveBeenCalledWith(
      "main-mo",
      expect.any(String),
      expect.objectContaining({
        messageId: "cmsg-mo-1",
        reportReplyId: mainOutputId,
        reportReplyAttemptId: attemptId,
      }),
    );
    expect(dispatchedIntents).toEqual([
      {
        ...scope,
        targetAgentId: "main-mo",
        clientMessageId: "cmsg-mo-1",
        reportId: mainOutputId,
        attemptId,
      },
    ]);
    // Must NEVER write local client-only resolution or pending state for main-output:*.
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toBeUndefined();
    expect(
      useSubagentReportsStore.getState().pendingReportRepliesByScope[scopeKey],
    ).toBeUndefined();

    // Queued uncertainty recovery still checks server outcome without writing local resolution.
    const outcome = await checkUncertainReportReplyOutcome({
      client: {
        supportsAgentReportReplyReceipt: () => true,
        getAgentReportReplyOutcome: vi.fn(async () => "accepted" as const),
      },
      intent: {
        ...scope,
        targetAgentId: "main-mo",
        clientMessageId: "cmsg-mo-1",
        reportId: mainOutputId,
        attemptId: attemptId!,
      },
    });
    expect(outcome).toBe("accepted");
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[scopeKey]).toBeUndefined();

    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
  });
});

describe("queueComposerMessage", () => {
  it("queues a trimmed message under the agent id and returns the new entry", () => {
    const queue = createFakeQueue();
    const result = queueComposerMessage({
      agentId: "agent",
      text: "  draft  ",
      attachments: [],
      queue,
    });

    expect(result.queued?.text).toBe("draft");
    expect(queue.state.get("agent")).toEqual([
      { id: result.queued?.id, text: "draft", attachments: [] },
    ]);
  });

  it("does not queue an empty message with no attachments", () => {
    const queue = createFakeQueue();
    const result = queueComposerMessage({
      agentId: "agent",
      text: "   ",
      attachments: [],
      queue,
    });
    expect(result.queued).toBeNull();
    expect(queue.state.get("agent")).toBeUndefined();
  });

  it("captures workspace review attachments at queue time alongside user attachments", () => {
    const queue = createFakeQueue();
    const review = reviewWorkspaceAttachment("Initial queued review.");
    const image = imageWithId("img-queue");
    queueComposerMessage({
      agentId: "agent",
      text: "queue this",
      attachments: [{ kind: "image", metadata: image }, review],
      queue,
    });

    expect(queue.state.get("agent")?.[0]?.attachments).toEqual([
      { kind: "image", metadata: image },
      review,
    ]);
  });
});

describe("editQueuedComposerMessage", () => {
  it("keeps an unconfirmed report reply and its original IDs queued without restoring a draft", () => {
    const item: QueuedComposerMessage = {
      id: "msg-unconfirmed",
      text: "Approved",
      attachments: [],
      reportReplyUncertainty: {
        serverId: "host",
        workspaceId: "workspace",
        mainAgentId: "main",
        targetAgentId: "main",
        clientMessageId: "msg-unconfirmed",
        reportId: "report:approval",
        attemptId: "original-attempt",
      },
    };
    const queue = createFakeQueue(new Map([["main", [item]]]));
    const acceptDraft = vi.fn(() => true);

    expect(
      editQueuedComposerMessage({ agentId: "main", messageId: item.id, queue, acceptDraft }),
    ).toBe(false);
    expect(acceptDraft).not.toHaveBeenCalled();
    expect(queue.read("main")[0]).toBe(item);
  });

  it("restores a queued quote as an attachment even without typed text", () => {
    const queue = createFakeQueue();
    const quote = { kind: "quote", id: "q1", text: "Selected text" } as const;
    const { queued } = queueComposerMessage({
      agentId: "agent",
      text: "  ",
      attachments: [quote],
      queue,
    });
    if (!queued) throw new Error("Expected a quote-only message to be queued");

    const acceptDraft = vi.fn(() => true);
    expect(
      editQueuedComposerMessage({ agentId: "agent", messageId: queued.id, queue, acceptDraft }),
    ).toBe(true);
    expect(acceptDraft).toHaveBeenCalledWith(queued);
    expect(queue.state.get("agent")).toEqual([]);
  });

  it("leaves the queue untouched when the message id is missing", () => {
    const queue = createFakeQueue(
      new Map([["agent", [{ id: "other", text: "other", attachments: [] }]]]),
    );
    const acceptDraft = vi.fn(() => true);
    expect(
      editQueuedComposerMessage({ agentId: "agent", messageId: "missing", queue, acceptDraft }),
    ).toBe(false);
    expect(acceptDraft).not.toHaveBeenCalled();
    expect(queue.state.get("agent")).toHaveLength(1);
  });

  it("keeps the full item queued until the draft accepts the review and user attachments", () => {
    const review = reviewWorkspaceAttachment("Queued snapshot.");
    const image = imageWithId("img-queued-edit");
    const item: QueuedComposerMessage = {
      id: "msg-1",
      text: "queued draft",
      attachments: [{ kind: "image", metadata: image }, review],
    };
    const queue = createFakeQueue(
      new Map([
        ["agent", [item]],
        ["other", [item]],
      ]),
    );

    expect(
      editQueuedComposerMessage({
        agentId: "agent",
        messageId: item.id,
        queue,
        acceptDraft: () => false,
      }),
    ).toBe(false);
    expect(queue.state.get("agent")).toEqual([item]);

    expect(
      editQueuedComposerMessage({
        agentId: "agent",
        messageId: item.id,
        queue,
        acceptDraft: (draft) => {
          expect(queue.state.get("agent")).toEqual([item]);
          expect(draft).toBe(item);
          return true;
        },
      }),
    ).toBe(true);
    expect(queue.state.get("agent")).toEqual([]);
    expect(queue.state.get("other")).toEqual([item]);
  });
});

describe("sendQueuedComposerMessageNow", () => {
  it.each(["during retry", "after retry fails"])(
    "lets the original report reply confirmation remove the queue head %s",
    async (arrival) => {
      const agentId = "main";
      const original = {
        serverId: "host",
        workspaceId: "workspace",
        mainAgentId: agentId,
        targetAgentId: agentId,
        clientMessageId: "queued-reply",
        reportId: "report:approval",
        attemptId: "original",
      };
      const retry = { ...original, attemptId: "retry" };
      const reply = {
        id: original.clientMessageId,
        text: "Approved",
        attachments: [],
        reportReplyUncertainty: original,
      };
      const next = { id: "next", text: "Next message", attachments: [] };
      const queue = createFakeQueue(new Map([[agentId, [reply, next]]]));
      const dispatched = Promise.withResolvers<void>();
      const send = Promise.withResolvers<void>();
      const result = sendQueuedComposerMessageNow({
        agentId,
        messageId: reply.id,
        queue,
        reportReplyOutcome: {
          serverId: original.serverId,
          client: { getAgentReportReplyOutcome: async () => "absent" },
        },
        submitMessage: (_, meta) => {
          expect(meta.messageId).toBe(reply.id);
          meta.markReportReplyDispatched(retry);
          dispatched.resolve();
          return send.promise;
        },
      });
      await dispatched.promise;

      if (arrival === "after retry fails") {
        send.reject(new Error("Retry response lost"));
        await expect(result).resolves.toEqual({
          status: "failed",
          errorMessage: "Retry response lost",
        });
        expect(queue.read(agentId)[0]?.reportReplyUncertainty).toEqual(retry);
        expect(matchesUncertainQueuedReportReply(queue.read(agentId)[0]!, retry)).toBe(true);
      }
      const remaining = queue
        .read(agentId)
        .filter((item) => !matchesUncertainQueuedReportReply(item, original));
      queue.write((entries) => new Map(entries).set(agentId, remaining));
      expect(queue.read(agentId)).toEqual([next]);
      if (arrival === "during retry") {
        send.reject(new Error("Retry response lost"));
        await expect(result).resolves.toEqual({ status: "recovered" });
        expect(queue.read(agentId)).toEqual([next]);
      }
    },
  );

  it("keeps the queued topic target, decision generation and transmission ID on manual resend", async () => {
    const queue = createFakeQueue();
    const topicReply = {
      workspaceId: "workspace-a",
      target: {
        topicKey: "task:A",
        taskId: "A",
        rootMessageId: "root-a",
        promptPreview: "A",
        routeMode: "main" as const,
        decisionContext: {
          kind: "task_blocking_question" as const,
          question: "Choose",
          blockingQuestionGeneration: "gen-a",
        },
      },
      clientMessageId: "stable-topic-attempt",
    };
    const { queued } = queueComposerMessage({
      agentId: "agent",
      text: "Use A",
      attachments: [],
      queue,
      topicReply,
    });
    const submitMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce(undefined);
    const input = { agentId: "agent", messageId: queued!.id, queue, submitMessage };
    expect((await sendQueuedComposerMessageNow(input)).status).toBe("failed");
    expect((await sendQueuedComposerMessageNow(input)).status).toBe("submitted");
    expect(submitMessage.mock.calls.map(([payload]) => payload)).toEqual([
      { text: "Use A", attachments: [], topicReply },
      { text: "Use A", attachments: [], topicReply },
    ]);
    expect(submitMessage.mock.calls.map(([, meta]) => meta.messageId)).toEqual([
      queued!.id,
      queued!.id,
    ]);
  });

  it("returns missing without submitting when the message id is gone", async () => {
    const queue = createFakeQueue();
    const submitted: Array<{ text: string; attachments: ComposerAttachment[] }> = [];
    const result = await sendQueuedComposerMessageNow({
      agentId: "agent",
      messageId: "msg-1",
      queue,
      submitMessage: async (input) => {
        submitted.push(input);
      },
    });
    expect(result).toEqual({ status: "missing" });
    expect(submitted).toEqual([]);
  });

  it("removes the queued entry and submits its text + attachments", async () => {
    const review = reviewWorkspaceAttachment("Queued for send.");
    const queue = createFakeQueue(
      new Map([["agent", [{ id: "msg-1", text: "send me", attachments: [review] }]]]),
    );
    const submitted: Array<{ text: string; attachments: ComposerAttachment[] }> = [];
    const result = await sendQueuedComposerMessageNow({
      agentId: "agent",
      messageId: "msg-1",
      queue,
      submitMessage: async (input) => {
        submitted.push(input);
      },
    });
    expect(result).toEqual({ status: "submitted" });
    expect(queue.state.get("agent")).toEqual([]);
    expect(submitted).toEqual([{ text: "send me", attachments: [review] }]);
  });

  it("freezes originating reportResolutionScope separately from destination agentId and never reconstructs scope for legacy queue entries", async () => {
    useSubagentReportsStore.getState().resetAll();
    const reportA = "stream:msg-a";
    const reportLegacy = "stream:msg-legacy";
    const mainScope = { serverId: "srv-queue", workspaceId: "ws-queue", mainAgentId: "main-1" };
    const expertScope = { serverId: "srv-queue", workspaceId: "ws-queue", mainAgentId: "expert-1" };
    const quoteA = createQuoteAttachment({
      id: "q-a",
      text: "Confirm A",
      reportId: reportA,
    });
    const quoteLegacy = createQuoteAttachment({
      id: "q-legacy",
      text: "Confirm Legacy",
      reportId: reportLegacy,
    });

    const queue = createFakeQueue();
    const mutableScope = { ...mainScope };
    const { queued } = queueComposerMessage({
      agentId: "expert-1",
      text: "Verify A",
      attachments: [quoteA],
      queue,
      reportResolutionScope: mutableScope,
    });
    // Mutating caller scope object later must not mutate the frozen queue entry.
    mutableScope.mainAgentId = "expert-1";
    expect(queued?.reportResolutionScope).toEqual(mainScope);

    // Legacy queue entry without frozen reportResolutionScope.
    const { queued: legacyQueued } = queueComposerMessage({
      agentId: "expert-1",
      text: "Legacy verify",
      attachments: [quoteLegacy],
      queue,
    });
    expect(legacyQueued?.reportResolutionScope).toBeUndefined();

    const sendAgentMessage = vi.fn<ComposerSendClient["sendAgentMessage"]>(
      async (_agentId, _text, opts) => ({
        ...(opts.reportReplyId ? { reportReplyId: opts.reportReplyId } : {}),
        ...(opts.reportReplyAttemptId ? { reportReplyAttemptId: opts.reportReplyAttemptId } : {}),
      }),
    );
    const client: ComposerSendClient = {
      sendAgentMessage,
      supportsAgentReportReplyReceipt: () => true,
      uploadFile: vi.fn(),
    };
    const submission: MessageSubmissionWriter = {
      begin: vi.fn(),
      accept: vi.fn(),
      reject: vi.fn<MessageSubmissionWriter["reject"]>(() => "unknown"),
    };

    const resA = await sendQueuedComposerMessageNow({
      agentId: "expert-1",
      messageId: queued!.id,
      queue,
      submitMessage: ({ text, attachments, boundReportId, reportResolutionScope }) =>
        dispatchComposerAgentMessage({
          client,
          agentId: "expert-1",
          text,
          attachments,
          boundReportId,
          reportResolutionScope,
          encodeImages: async () => [],
          submission,
        }),
    });
    expect(resA).toEqual({ status: "submitted" });
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const [destAgentId, sentText, sentOpts] = sendAgentMessage.mock.calls[0]!;
    expect(destAgentId).toBe("expert-1");
    expect(sentText).not.toContain("reportId");
    expect(sentText).not.toContain(reportA);
    expect(JSON.stringify(sentOpts)).not.toContain("reportResolutionScope");
    expect(JSON.stringify(sentOpts)).not.toContain("boundReportId");

    // Resolves ONLY originating Main Control scope, NOT destination expert scope.
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[
        buildSubagentReportScopeKey(mainScope)
      ],
    ).toEqual({ [reportA]: true });
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[
        buildSubagentReportScopeKey(expertScope)
      ],
    ).toBeUndefined();

    // Legacy queue entry sends normally to expert-1 without resolving any scope.
    const resLegacy = await sendQueuedComposerMessageNow({
      agentId: "expert-1",
      messageId: legacyQueued!.id,
      queue,
      submitMessage: ({ text, attachments, boundReportId, reportResolutionScope }) =>
        dispatchComposerAgentMessage({
          client,
          agentId: "expert-1",
          text,
          attachments,
          boundReportId,
          reportResolutionScope,
          encodeImages: async () => [],
          submission,
        }),
    });
    expect(resLegacy).toEqual({ status: "submitted" });
    expect(sendAgentMessage).toHaveBeenCalledTimes(2);
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[
        buildSubagentReportScopeKey(mainScope)
      ],
    ).toEqual({ [reportA]: true });
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[
        buildSubagentReportScopeKey(expertScope)
      ],
    ).toBeUndefined();
    useSubagentReportsStore.getState().resetAll();
  });

  it("restores the queued entry to the front and surfaces the error message on failure", async () => {
    const queue = createFakeQueue(
      new Map([
        [
          "agent",
          [
            { id: "msg-1", text: "first", attachments: [] },
            { id: "msg-2", text: "second", attachments: [] },
          ],
        ],
      ]),
    );
    const result = await sendQueuedComposerMessageNow({
      agentId: "agent",
      messageId: "msg-1",
      queue,
      submitMessage: async () => {
        throw new Error("network down");
      },
    });
    expect(result).toEqual({ status: "failed", errorMessage: "network down" });
    const state = queue.state.get("agent");
    expect(state?.map((m) => m.id)).toEqual(["msg-1", "msg-2"]);
  });

  it("P1 #6: marks reportReplyUncertainty ONLY after wire send starts and reuses queue item id as idempotent clientMessageId", async () => {
    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
    const scope = { serverId: "srv-q6", workspaceId: "ws-q6", mainAgentId: "main-q6" };
    const reportId = "report:corr-q6";
    const quote = createQuoteAttachment({ id: "q-q6", text: "Confirm Q6", reportId });
    const queue = createFakeQueue();
    const { queued } = queueComposerMessage({
      agentId: "main-q6",
      text: "Proceed Q6",
      attachments: [quote],
      reportResolutionScope: scope,
      queue,
    });
    expect(queued).not.toBeNull();

    const submission = createFakeStream();
    const sendAgentMessage = vi
      .fn<ComposerSendClient["sendAgentMessage"]>()
      .mockRejectedValueOnce(new Error("Socket dropped mid-flight"));
    const client: ComposerSendClient = {
      sendAgentMessage,
      supportsAgentReportReplyReceipt: () => true,
      uploadFile: vi.fn(),
    };

    // 1. Pre-send persistence failure (#4) -> 0 wire sends, re-queued WITHOUT reportReplyUncertainty.
    const persistSpy = vi
      .spyOn(useSubagentReportsStore.getState(), "persistPendingReportReply")
      .mockRejectedValueOnce(new Error("Storage offline"));
    const preSendFail = await sendQueuedComposerMessageNow({
      agentId: "main-q6",
      messageId: queued!.id,
      queue,
      submitMessage: ({ text, attachments, boundReportId, reportResolutionScope }, meta) =>
        dispatchComposerAgentMessage({
          client,
          agentId: "main-q6",
          text,
          attachments,
          boundReportId,
          reportResolutionScope,
          clientMessageId: meta.messageId,
          onReportReplyDispatched: meta.markReportReplyDispatched,
          encodeImages: async () => [],
          submission,
        }),
    });
    persistSpy.mockRestore();
    expect(preSendFail).toEqual({ status: "failed", errorMessage: "Storage offline" });
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(queue.state.get("main-q6")?.[0]?.reportReplyUncertainty).toBeUndefined();

    // 2. Wire send starts and loses response -> re-queued WITH reportReplyUncertainty bound to queued.id.
    const wireFail = await sendQueuedComposerMessageNow({
      agentId: "main-q6",
      messageId: queued!.id,
      queue,
      submitMessage: ({ text, attachments, boundReportId, reportResolutionScope }, meta) =>
        dispatchComposerAgentMessage({
          client,
          agentId: "main-q6",
          text,
          attachments,
          boundReportId,
          reportResolutionScope,
          clientMessageId: meta.messageId,
          onReportReplyDispatched: meta.markReportReplyDispatched,
          encodeImages: async () => [],
          submission,
        }),
    });
    expect(wireFail).toEqual({ status: "failed", errorMessage: "Socket dropped mid-flight" });
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const wireOpts = sendAgentMessage.mock.calls[0]?.[2];
    expect(wireOpts?.messageId).toBe(queued!.id);
    expect(wireOpts?.reportReplyId).toBe(reportId);
    expect(wireOpts?.reportReplyAttemptId).toBeTruthy();

    const requeued = queue.state.get("main-q6")?.[0];
    expect(requeued?.id).toBe(queued!.id);
    expect(requeued?.reportReplyUncertainty).toEqual({
      ...scope,
      targetAgentId: "main-q6",
      clientMessageId: queued!.id,
      reportId,
      attemptId: wireOpts?.reportReplyAttemptId,
    });

    const readOutcome = vi.fn().mockResolvedValue("absent");
    sendAgentMessage.mockImplementationOnce(async (_agentId, _text, opts) => ({
      reportReplyId: opts.reportReplyId,
      reportReplyAttemptId: opts.reportReplyAttemptId,
    }));
    const retry = await sendQueuedComposerMessageNow({
      agentId: "main-q6",
      messageId: queued!.id,
      queue,
      reportReplyOutcome: {
        serverId: scope.serverId,
        client: { getAgentReportReplyOutcome: readOutcome },
      },
      submitMessage: ({ text, attachments, reportResolutionScope }, meta) =>
        dispatchComposerAgentMessage({
          client,
          agentId: "main-q6",
          text,
          attachments,
          reportResolutionScope,
          clientMessageId: meta.messageId,
          onReportReplyDispatched: meta.markReportReplyDispatched,
          encodeImages: async () => [],
          submission,
        }),
    });
    expect(readOutcome).toHaveBeenCalledExactlyOnceWith(
      "main-q6",
      queued!.id,
      reportId,
      wireOpts?.reportReplyAttemptId,
    );
    expect(retry).toEqual({ status: "submitted" });
    expect(queue.read("main-q6")).toEqual([]);
    expect(sendAgentMessage.mock.calls[1]?.[2]).toMatchObject({
      messageId: queued!.id,
      reportReplyId: reportId,
      reportReplyAttemptId: expect.any(String),
    });
    expect(sendAgentMessage.mock.calls[1]?.[2].reportReplyAttemptId).not.toBe(
      wireOpts?.reportReplyAttemptId,
    );

    useSubagentReportsStore.getState().resetAll();
    await useSubagentReportsStore.getState().waitForPersistence();
  });
});

describe("removeComposerAttachmentAtIndex", () => {
  it("removes an image attachment and asks the persister to delete the underlying metadata", () => {
    const image = imageWithId("img-remove");
    const persister = createFakePersister();
    const next = removeComposerAttachmentAtIndex({
      attachments: [{ kind: "image", metadata: image }] satisfies UserComposerAttachment[],
      index: 0,
      deleteAttachments: persister.deleteAttachments,
    });
    expect(next).toEqual([]);
    expect(persister.deletedBatches).toEqual([[image]]);
  });

  it("removes a github attachment without scheduling any storage deletes", () => {
    const persister = createFakePersister();
    const next = removeComposerAttachmentAtIndex({
      attachments: [
        { kind: "github_issue", item: issueItem },
        { kind: "github_pr", item: prItem },
      ] satisfies UserComposerAttachment[],
      index: 0,
      deleteAttachments: persister.deleteAttachments,
    });
    expect(next).toEqual([{ kind: "github_pr", item: prItem }]);
    expect(persister.deletedBatches).toEqual([]);
  });
});

describe("openComposerAttachment", () => {
  it("ignores quote attachments without opening lightbox, workspace, or external url", () => {
    openComposerAttachment({
      attachment: { kind: "quote", id: "q1", text: "Selected text" },
      setLightboxMetadata: () => {
        throw new Error("unexpected lightbox call");
      },
      openWorkspaceAttachment: () => {
        throw new Error("unexpected workspace opener call");
      },
      openExternalUrl: () => {
        throw new Error("unexpected external url call");
      },
    });
  });

  it("opens the lightbox for image attachments", () => {
    const image = imageWithId("img-body");
    const lightboxCalls: AttachmentMetadata[] = [];
    const externalUrlCalls: string[] = [];
    openComposerAttachment({
      attachment: { kind: "image", metadata: image },
      setLightboxMetadata: (metadata) => {
        lightboxCalls.push(metadata);
      },
      openWorkspaceAttachment: () => false,
      openExternalUrl: (url) => {
        externalUrlCalls.push(url);
      },
    });
    expect(lightboxCalls).toEqual([image]);
    expect(externalUrlCalls).toEqual([]);
  });

  it("delegates workspace review attachments to the workspace opener", () => {
    const review = reviewWorkspaceAttachment("Open me.");
    const workspaceCalls: ComposerAttachment[] = [];
    openComposerAttachment({
      attachment: review,
      setLightboxMetadata: () => {
        throw new Error("unexpected lightbox call");
      },
      openWorkspaceAttachment: ({ attachment }) => {
        workspaceCalls.push(attachment);
        return true;
      },
      openExternalUrl: () => {
        throw new Error("unexpected external url call");
      },
    });
    expect(workspaceCalls).toEqual([review]);
  });

  it("opens GitHub item URLs through the external url opener", () => {
    const externalUrlCalls: string[] = [];
    openComposerAttachment({
      attachment: { kind: "github_issue", item: issueItem },
      setLightboxMetadata: () => {
        throw new Error("unexpected lightbox call");
      },
      openWorkspaceAttachment: () => false,
      openExternalUrl: (url) => {
        externalUrlCalls.push(url);
      },
    });
    expect(externalUrlCalls).toEqual([issueItem.url]);
  });

  it("opens plugin resource URLs through the external url opener", () => {
    const externalUrlCalls: string[] = [];
    openComposerAttachment({
      attachment: {
        kind: "plugin_resource",
        pluginId: "linear",
        sourceId: "issues",
        sourceTitle: "Linear issue",
        sourceIcon: "CircleDot",
        item: {
          id: "issue-uuid",
          identifier: "ENG-123",
          title: "Plugin attachments",
          url: "https://linear.app/acme/issue/ENG-123/plugin-attachments",
          text: "Linear issue ENG-123: Plugin attachments",
          resourceType: "issue",
        },
      },
      setLightboxMetadata: () => {
        throw new Error("unexpected lightbox call");
      },
      openWorkspaceAttachment: () => false,
      openExternalUrl: (url) => {
        externalUrlCalls.push(url);
      },
    });
    expect(externalUrlCalls).toEqual(["https://linear.app/acme/issue/ENG-123/plugin-attachments"]);
  });
});

describe("toggleForgeAttachment", () => {
  it("appends a GitHub issue when not already attached", () => {
    const next = toggleForgeAttachment([], issueItem);
    expect(next).toEqual([{ kind: "forge_issue", item: issueItem }]);
  });

  it("appends a GitHub PR when not already attached", () => {
    const next = toggleForgeAttachment([], prItem);
    expect(next).toEqual([{ kind: "forge_change_request", item: prItem }]);
  });

  it("removes an existing GitHub item with the same kind+number", () => {
    const next = toggleForgeAttachment([{ kind: "github_issue", item: issueItem }], issueItem);
    expect(next).toEqual([]);
  });

  it("does not affect other items with different kind or number", () => {
    const start: UserComposerAttachment[] = [
      { kind: "github_issue", item: issueItem },
      { kind: "github_pr", item: prItem },
    ];
    const otherIssue: ForgeSearchItem = { ...issueItem, number: 999 };
    const next = toggleForgeAttachment(start, otherIssue);
    expect(next).toEqual([
      { kind: "github_issue", item: issueItem },
      { kind: "github_pr", item: prItem },
      { kind: "forge_issue", item: otherIssue },
    ]);
  });
});

describe("toggleForgeAttachmentFromPicker", () => {
  it("marks an existing GitHub item as removed when picker toggle removes it", () => {
    const markForgeAttachmentRemoved = vi.fn();
    const attachment: UserComposerAttachment = { kind: "github_pr", item: prItem };

    const next = toggleForgeAttachmentFromPicker({
      current: [attachment],
      item: prItem,
      markForgeAttachmentRemoved,
    });

    expect(next).toEqual([]);
    expect(markForgeAttachmentRemoved).toHaveBeenCalledTimes(1);
    expect(markForgeAttachmentRemoved).toHaveBeenCalledWith(attachment);
  });

  it("does not mark a GitHub item removed when picker toggle adds it", () => {
    const markForgeAttachmentRemoved = vi.fn();

    const next = toggleForgeAttachmentFromPicker({
      current: [],
      item: issueItem,
      markForgeAttachmentRemoved,
    });

    expect(next).toEqual([{ kind: "forge_issue", item: issueItem }]);
    expect(markForgeAttachmentRemoved).not.toHaveBeenCalled();
  });
});

describe("findForgeItemByOption / isAttachmentSelectedForForgeItem", () => {
  it("locates items via their composite kind:number id", () => {
    expect(findForgeItemByOption([issueItem, prItem], "issue:101")).toBe(issueItem);
    expect(findForgeItemByOption([issueItem, prItem], "change_request:202")).toBe(prItem);
    expect(findForgeItemByOption([issueItem], "change_request:404")).toBeUndefined();
  });

  it("recognizes when an attachment list already contains a matching GitHub item", () => {
    const attachments: ComposerAttachment[] = [
      { kind: "image", metadata: imageWithId("img-x") },
      { kind: "github_issue", item: issueItem },
      reviewWorkspaceAttachment("ignored"),
    ];
    expect(isAttachmentSelectedForForgeItem(attachments, issueItem)).toBe(true);
    expect(isAttachmentSelectedForForgeItem(attachments, prItem)).toBe(false);
  });
});

describe("file upload preparation", () => {
  it("waits for file bytes and daemon acknowledgement before returning the attachment", async () => {
    let resolveRead!: (bytes: Uint8Array) => void;
    const read = new Promise<Uint8Array>((resolve) => {
      resolveRead = resolve;
    });
    let acknowledge!: (result: Awaited<ReturnType<ComposerSendClient["uploadFile"]>>) => void;
    const response = new Promise<Awaited<ReturnType<ComposerSendClient["uploadFile"]>>>(
      (resolve) => {
        acknowledge = resolve;
      },
    );
    const sent: string[] = [];
    const upload = uploadFileAttachments({
      client: {
        sendAgentMessage: async () => {},
        uploadFile: async (file) => {
          sent.push(file.fileName);
          expect(file.bytes).toEqual(new Uint8Array([1, 2]));
          return response;
        },
      },
      files: [
        { fileName: "sample.bin", mimeType: "application/octet-stream", readBytes: () => read },
      ],
    });
    let completed = false;
    void upload.then(() => {
      completed = true;
      return undefined;
    });
    expect(sent).toEqual([]);
    resolveRead(new Uint8Array([1, 2]));
    await Promise.resolve();
    expect(sent).toEqual(["sample.bin"]);
    expect(completed).toBe(false);
    const file = {
      type: "uploaded_file" as const,
      id: "file-1",
      fileName: "sample.bin",
      mimeType: "application/octet-stream",
      size: 2,
      path: "/uploads/sample.bin",
    };
    acknowledge({ requestId: "req-1", file, error: null });
    await expect(upload).resolves.toEqual([{ kind: "file", attachment: file }]);
  });

  it.each(["unreadable", "oversized"])(
    "does not upload a batch containing a later %s file",
    async (failure) => {
      let sends = 0;
      await expect(
        uploadFileAttachments({
          client: {
            sendAgentMessage: async () => {},
            uploadFile: async () => {
              sends++;
              throw new Error("unexpected send");
            },
          },
          files: [
            {
              fileName: "valid.bin",
              mimeType: "application/octet-stream",
              readBytes: async () => new Uint8Array([1]),
            },
            {
              fileName: "missing.bin",
              mimeType: "application/octet-stream",
              readBytes: async () => {
                if (failure === "oversized") return new Uint8Array(50 * 1024 * 1024 + 1);
                throw new Error("read failed");
              },
            },
          ],
        }),
      ).rejects.toThrow(failure === "unreadable" ? "read failed" : "too large");
      expect(sends).toBe(0);
    },
  );
});

describe("resolveQuotedTopicRoutingTarget", () => {
  it("routes a single-topic quote back to its original topic while preserving topic metadata", () => {
    expect(
      resolveQuotedTopicRoutingTarget({
        attachments: [
          {
            kind: "quote",
            id: "q1",
            text: "Found missing jitter in reconnect backoff.",
            label: "Network Lead",
            topicKey: "task:T-100",
            taskId: "T-100",
            rootMessageId: "m-100",
            sourceMessageId: "rep-1",
          },
          { kind: "image", metadata: imageMetadata },
        ],
      }),
    ).toEqual({
      topicKey: "task:T-100",
      taskId: "T-100",
      rootMessageId: "m-100",
      promptPreview: "Found missing jitter in reconnect backoff.",
      routeMode: "auto",
    });
  });

  const topicA = {
    kind: "quote" as const,
    id: "q1",
    text: "First clue",
    topicKey: "task:T-100",
    taskId: "T-100",
    rootMessageId: "m-100",
  };
  const unknown = { kind: "quote" as const, id: "q-plain", text: "Plain selection without topic" };

  it("deduplicates confirmed quotes from the same topic and ignores whitespace-only entries", () => {
    expect(
      resolveQuotedTopicRoutingTarget({
        attachments: [
          topicA,
          { ...unknown, text: " \n\t " },
          { ...topicA, id: "q2", text: "Second clue", topicKey: " task:T-100 " },
        ],
      }),
    ).toEqual({
      topicKey: "task:T-100",
      taskId: "T-100",
      rootMessageId: "m-100",
      promptPreview: "First clue",
      routeMode: "auto",
    });
  });

  it.each([
    [topicA, unknown],
    [unknown, topicA],
    [topicA, { ...unknown, topicKey: " " }],
    [topicA, { ...topicA, rootMessageId: undefined }],
    [topicA, { ...topicA, rootMessageId: "other-root" }],
    [topicA, { ...topicA, taskId: "other-task" }],
    [{ ...topicA, topicKey: "msg:other-root" }],
    [{ ...topicA, topicKey: "selection:multiple-topics" }],
  ])(
    "uses the ordinary composer when any excerpt has unconfirmed identity (%#)",
    (...attachments) => {
      expect(resolveQuotedTopicRoutingTarget({ attachments })).toBeNull();
    },
  );

  it("returns null when quotes reference two or more distinct topics (cross-topic coordination)", () => {
    expect(
      resolveQuotedTopicRoutingTarget({
        attachments: [
          {
            kind: "quote",
            id: "q1",
            text: "Topic A detail",
            topicKey: "task:T-1",
            taskId: "T-1",
            rootMessageId: "m-1",
          },
          {
            kind: "quote",
            id: "q2",
            text: "Topic B detail",
            topicKey: "task:T-2",
            taskId: "T-2",
            rootMessageId: "m-2",
          },
        ],
      }),
    ).toBeNull();
  });

  it("returns null for plain quotes without valid topicKey metadata", () => {
    expect(
      resolveQuotedTopicRoutingTarget({
        attachments: [
          { kind: "quote", id: "q1", text: "Plain quote" },
          { kind: "quote", id: "q2", text: "Blank topic", topicKey: "   " },
        ],
      }),
    ).toBeNull();
  });

  it("returns null when an explicit activeReplyTopic is already active", () => {
    expect(
      resolveQuotedTopicRoutingTarget({
        activeReplyTopic: {
          topicKey: "task:T-active",
          taskId: "T-active",
          promptPreview: "Active card",
          routeMode: "auto",
        },
        attachments: [
          {
            kind: "quote",
            id: "q1",
            text: "From another topic",
            topicKey: "task:T-100",
            taskId: "T-100",
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("upsertBoundSubagentReportQuote", () => {
  it("replaces an existing bound report quote while keeping non-report attachments and plain quotes", () => {
    const plainQuote = createQuoteAttachment({ text: "Plain quote", label: "User" });
    const firstReportQuote = createQuoteAttachment({
      text: "Confirm migration plan",
      label: "Worker A",
      reportId: "report:c1",
      sourceAgentId: "worker-a",
      topicKey: "task:T-1",
      taskId: "T-1",
    });
    const secondReportQuote = createQuoteAttachment({
      text: "Confirm rollout window",
      label: "Worker B",
      reportId: "report:c2",
      sourceAgentId: "worker-b",
      topicKey: "task:T-2",
      taskId: "T-2",
    });

    const withFirst = upsertBoundSubagentReportQuote([plainQuote], firstReportQuote);
    expect(withFirst).toEqual([plainQuote, firstReportQuote]);

    const switched = upsertBoundSubagentReportQuote(withFirst, secondReportQuote);
    expect(switched).toEqual([plainQuote, secondReportQuote]);

    const plainQuoteTwo = createQuoteAttachment({ text: "Another plain quote" });
    expect(upsertBoundSubagentReportQuote(switched, plainQuoteTwo)).toEqual([
      plainQuote,
      secondReportQuote,
      plainQuoteTwo,
    ]);
  });
});

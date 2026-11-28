import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuoteAttachment } from "@/attachments/quote";
import type { ComposerAttachment } from "@/attachments/types";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { encodeImages } from "@/utils/encode-images";
import { submitAgentInput } from "@/composer/submit";
import {
  clearInlineTopicTailSubmission,
  deliverQueuedTopicReply,
  finishTopicSubmission,
  rememberTopicSubmission,
  resolveTopicBurstRecipient,
  submitActiveTopicReply,
  submitQuotedTopicReplyIfMatched,
  usesHostTopicQueue,
} from "./submit-topic-reply";

vi.mock("@/utils/encode-images", () => ({
  encodeImages: vi.fn(),
}));

const SERVER_ID = "srv-1";
const WORKSPACE_ID = "ws-1";
const MAIN_AGENT_ID = "main-1";

describe("submitQuotedTopicReplyIfMatched", () => {
  const replyWorkspaceTopic = vi.fn();
  const sendAgentMessage = vi.fn();
  const uploadFile = vi.fn();

  beforeEach(() => {
    replyWorkspaceTopic.mockReset().mockResolvedValue({
      routedTo: "lead",
      targetAgentId: "lead-1",
      entry: null,
      error: null,
    });
    sendAgentMessage.mockReset().mockResolvedValue(undefined);
    uploadFile.mockReset().mockResolvedValue({
      requestId: "upload-req-1",
      file: {
        type: "uploaded_file",
        id: "uploaded-img-1",
        path: "/tmp/screenshot.png",
        fileName: "screenshot.png",
        mimeType: "image/png",
        size: 64,
      },
      error: null,
    });
    vi.mocked(encodeImages)
      .mockReset()
      .mockResolvedValue([{ data: "AA==", mimeType: "image/png" }]);
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { replyWorkspaceTopic, sendAgentMessage, uploadFile },
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires a receipt for the full main-controller submission", async () => {
    const topic = { topicKey: "msg:root", rootMessageId: "root" };
    const quote = createQuoteAttachment({ id: "part-quote", text: "Only inside first part" });
    const text = "Part 1:\nFirst\n> Only inside first part\n\nPart 2:\nSecond";
    const receipt = {
      workspaceId: WORKSPACE_ID,
      topicKey: topic.topicKey,
      routedTo: "main",
      targetAgentId: MAIN_AGENT_ID,
      error: null,
    };
    const entry = {
      ...topic,
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      routedAgentId: MAIN_AGENT_ID,
      sourceMessageId: "burst-message",
      role: "user_followup",
      status: "queued",
      text,
    };
    replyWorkspaceTopic
      .mockResolvedValueOnce({ ...receipt, entry: null })
      .mockResolvedValueOnce({ ...receipt, entry: { ...entry, text: "First" } })
      .mockResolvedValueOnce({
        ...receipt,
        entry: { ...entry, sourceMessageId: "old-single", text: "First" },
      })
      .mockResolvedValueOnce({ ...receipt, entry });
    const submit = () =>
      submitActiveTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        activeReplyTopic: { ...topic, promptPreview: "", routeMode: "main" },
        payload: { text, attachments: [quote], cwd: "" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
        clientMessageId: "burst-message",
        control: {
          route: null,
          expectedBurstRecipient: { kind: "main", agentId: MAIN_AGENT_ID },
          burstQuotesInlined: true,
        },
      });
    await expect(submit()).rejects.toThrow();
    await expect(submit()).rejects.toThrow();
    await expect(submit()).rejects.toThrow();
    await expect(submit()).resolves.toBe(true);
    expect(replyWorkspaceTopic).toHaveBeenCalledTimes(4);
    expect(replyWorkspaceTopic.mock.calls.map(([request]) => request.text)).toEqual(
      Array.from({ length: 4 }, () => text),
    );
  });

  it("routes a single-topic main composer quote (with files and images) directly into the original topic", async () => {
    const fileAttachment: Extract<ComposerAttachment, { kind: "file" }> = {
      kind: "file",
      attachment: {
        type: "uploaded_file",
        id: "file-1",
        path: "/tmp/logs.txt",
        fileName: "logs.txt",
        mimeType: "text/plain",
        size: 120,
      },
    };
    const imageAttachment: Extract<ComposerAttachment, { kind: "image" }> = {
      kind: "image",
      metadata: {
        id: "img-1",
        mimeType: "image/png",
        fileName: "screenshot.png",
        storageType: "web-indexeddb",
        storageKey: "img-1",
        createdAt: 1,
      },
    };
    const quote1 = createQuoteAttachment({
      id: "q-1",
      text: "First clue from topic A",
      label: "Lead A",
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "m-1",
    });
    const quote2 = createQuoteAttachment({
      id: "q-2",
      text: "Second clue from same topic A",
      topicKey: "task:T-1",
      rootMessageId: "m-1",
    });

    const result = await submitQuotedTopicReplyIfMatched({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      isMainControlStream: true,
      activeReplyTopic: null,
      payload: {
        text: "Please check these logs too",
        attachments: [quote1, fileAttachment, quote2, imageAttachment],
        cwd: "/repo",
      },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });

    expect(result).toEqual({
      routed: true,
      sent: true,
      target: expect.objectContaining({
        topicKey: "task:T-1",
        taskId: "T-1",
        rootMessageId: "m-1",
        routeMode: "auto",
      }),
    });
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(replyWorkspaceTopic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: "task:T-1",
        taskId: "T-1",
        rootMessageId: "m-1",
        routeMode: "auto",
        text: "> First clue from topic A\n\n> Second clue from same topic A\n\nPlease check these logs too",
        attachments: [
          fileAttachment.attachment,
          expect.objectContaining({ id: "uploaded-img-1", fileName: "screenshot.png" }),
        ],
      }),
    );
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it("does not hard-route when two or more distinct topics are quoted (cross-topic coordination)", async () => {
    const quoteA = createQuoteAttachment({
      id: "q-a",
      text: "From topic A",
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "m-1",
    });
    const quoteB = createQuoteAttachment({
      id: "q-b",
      text: "From topic B",
      topicKey: "task:T-2",
      taskId: "T-2",
      rootMessageId: "m-2",
    });

    const result = await submitQuotedTopicReplyIfMatched({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      isMainControlStream: true,
      activeReplyTopic: null,
      payload: {
        text: "Coordinate T-1 and T-2 together",
        attachments: [quoteA, quoteB],
        cwd: "/repo",
      },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });

    expect(result).toEqual({ routed: false });
    expect(replyWorkspaceTopic).not.toHaveBeenCalled();
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it("preserves explicit activeReplyTopic card replies without interference", async () => {
    const explicitTarget = {
      topicKey: "task:T-active",
      taskId: "T-active",
      rootMessageId: "m-active",
      promptPreview: "Active topic",
      routeMode: "main" as const,
    };
    const quoteOther = createQuoteAttachment({
      id: "q-other",
      text: "Referenced from another topic",
      topicKey: "task:T-other",
      taskId: "T-other",
    });

    const matchResult = await submitQuotedTopicReplyIfMatched({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      isMainControlStream: true,
      activeReplyTopic: explicitTarget,
      payload: {
        text: "Reply inside active card",
        attachments: [quoteOther],
        cwd: "/repo",
      },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });
    expect(matchResult).toEqual({ routed: false });

    const sent = await submitActiveTopicReply({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      agentId: MAIN_AGENT_ID,
      activeReplyTopic: explicitTarget,
      payload: {
        text: "Reply inside active card",
        attachments: [quoteOther],
        cwd: "/repo",
      },
      supportsTopicThreads: true,
      supportsForgeAttachments: true,
      disconnectedMessage: "Host disconnected",
    });

    expect(sent).toBe(true);
    expect(replyWorkspaceTopic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey: "task:T-active",
        taskId: "T-active",
        rootMessageId: "m-active",
        routeMode: "main",
        text: "> Referenced from another topic\n\nReply inside active card",
      }),
    );
  });

  it("skips quoted routing for plain quotes, non-main streams, or legacy hosts", async () => {
    const plainQuote = createQuoteAttachment({ id: "q-plain", text: "Unattributed quote" });
    const topicQuote = createQuoteAttachment({
      id: "q-topic",
      text: "Topic quote",
      topicKey: "msg:m-9",
      rootMessageId: "m-9",
    });

    expect(
      await submitQuotedTopicReplyIfMatched({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        isMainControlStream: true,
        payload: { text: "Hello", attachments: [plainQuote], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
      }),
    ).toEqual({ routed: false });

    expect(
      await submitQuotedTopicReplyIfMatched({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        isMainControlStream: false,
        payload: { text: "Hello", attachments: [topicQuote], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
      }),
    ).toEqual({ routed: false });

    expect(
      await submitQuotedTopicReplyIfMatched({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        isMainControlStream: true,
        payload: { text: "Hello", attachments: [topicQuote], cwd: "/repo" },
        supportsTopicThreads: false,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
      }),
    ).toEqual({ routed: false });

    expect(replyWorkspaceTopic).not.toHaveBeenCalled();
  });

  it("keeps a legacy expert destination frozen for burst topic replies", async () => {
    const target = {
      topicKey: "msg:legacy",
      rootMessageId: "legacy-root",
      leadAgentId: "legacy-specialist",
      leadServerId: "legacy-host",
      promptPreview: "Legacy topic",
      routeMode: "auto" as const,
    };
    const expectedBurstRecipient = resolveTopicBurstRecipient({
      routeMode: "auto",
      mainAgentId: MAIN_AGENT_ID,
      hasLeadAgent: true,
      leadAgentId: target.leadAgentId,
      leadServerId: target.leadServerId,
      verifiedRecipient: undefined,
    });
    expect(expectedBurstRecipient).toEqual({
      kind: "legacy",
      identity: JSON.stringify(["legacy", "legacy-host", "legacy-specialist"]),
    });
    expect(
      resolveTopicBurstRecipient({
        routeMode: "auto",
        mainAgentId: MAIN_AGENT_ID,
        hasLeadAgent: true,
        leadAgentId: target.leadAgentId,
        leadServerId: target.leadServerId,
        verifiedRecipient: null,
      }),
    ).toBeNull();

    await expect(
      submitActiveTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        activeReplyTopic: target,
        payload: { text: "Legacy follow-up", attachments: [], cwd: "" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
        control: { route: null, expectedBurstRecipient: expectedBurstRecipient! },
      }),
    ).resolves.toBe(true);
    expect(replyWorkspaceTopic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey: target.topicKey,
        rootMessageId: target.rootMessageId,
        routeMode: "auto",
        text: "Legacy follow-up",
      }),
    );
  });
});

it("binds a topic reply intent to content, attachment order and recipient", () => {
  const draftKey = "topic-intent-test";
  const target = { topicKey: "msg:root", promptPreview: "", routeMode: "main" as const };
  const quote = createQuoteAttachment({ id: "same-quote", text: "Before" });
  const extra = createQuoteAttachment({ id: "other-quote", text: "Other" });
  const payload = {
    text: "Part 1:\nFirst\n\nPart 2:\nSecond",
    attachments: [quote, extra],
    cwd: "",
  };
  const id = rememberTopicSubmission(draftKey, target, payload);
  expect(rememberTopicSubmission(draftKey, target, payload)).toBe(id);
  expect(
    rememberTopicSubmission(draftKey, target, { ...payload, attachments: [extra, quote] }),
  ).not.toBe(id);
  expect(
    rememberTopicSubmission(draftKey, target, {
      ...payload,
      attachments: [{ ...quote, text: "After" }, extra],
    }),
  ).not.toBe(id);
  finishTopicSubmission(draftKey, id);
  expect(rememberTopicSubmission(draftKey, target, payload)).not.toBe(id);
});

it("separates group and normal submission IDs for a shared draft key", () => {
  const key = "shared-intent-key";
  const target = { topicKey: "msg:root", promptPreview: "", routeMode: "main" as const };
  const payloadA = { text: "Variant A", attachments: [], cwd: "" };
  const payloadB = { ...payloadA, text: "Variant B" };
  const options = { burstGroup: true };
  const ordinary = rememberTopicSubmission(key, target, payloadA);
  const groupA = rememberTopicSubmission(key, target, payloadA, options);
  const groupB = rememberTopicSubmission(key, target, payloadB, options);
  expect(groupA).not.toBe(ordinary);
  expect(groupB).not.toBe(groupA);
  finishTopicSubmission(key, ordinary, options);
  expect(rememberTopicSubmission(key, target, payloadA, options)).toBe(groupA);
  finishTopicSubmission(key, groupB, options);
  const nextGroupA = rememberTopicSubmission(key, target, payloadA, options);
  expect(nextGroupA).not.toBe(groupA);
  finishTopicSubmission(key, groupA, options);
  expect(rememberTopicSubmission(key, target, payloadA, options)).toBe(nextGroupA);
  expect(rememberTopicSubmission(key, target, payloadA)).toBe(ordinary);
  finishTopicSubmission(key, nextGroupA, options);
  finishTopicSubmission(key, ordinary);
});

it("invalidates the deleted tail without forgetting the staged group's send", () => {
  const key = "inline-tail-scope";
  const target = { topicKey: "msg:root", promptPreview: "", routeMode: "main" as const };
  const group = { burstGroup: true, groupId: "staged-group" };
  const withTail = { ...group, includesInlineTail: true };
  const staged = { text: "Staged", attachments: [], cwd: "" };
  const combined = { ...staged, text: "Part 1:\nStaged\n\nPart 2:\nTail" };
  const groupId = rememberTopicSubmission(key, target, staged, group);
  const combinedId = rememberTopicSubmission(key, target, combined, withTail);
  expect(rememberTopicSubmission(key, target, combined, withTail)).toBe(combinedId);

  clearInlineTopicTailSubmission(key, group.groupId);

  expect(rememberTopicSubmission(key, target, staged, group)).toBe(groupId);
  expect(rememberTopicSubmission(key, target, combined, withTail)).not.toBe(combinedId);
  finishTopicSubmission(key, groupId, group);
});

it("submits a busy topic follow-up to the host queue and keeps an unconfirmed draft", async () => {
  const scope = {
    workspaceId: WORKSPACE_ID,
    mainAgentId: MAIN_AGENT_ID,
    topicKey: "msg:root",
    rootMessageId: "root",
  };
  const recipient = { targetServerId: SERVER_ID, targetAgentId: "specialist" };
  const route = {
    status: "resolved" as const,
    scope,
    recipient,
    delegationId: "delegation",
    routeRevision: "route-5",
    allowedIntents: ["queue" as const],
  };
  const resolveWorkspaceTopicControlTarget = vi.fn().mockResolvedValue({ result: route });
  const sendWorkspaceTopicControlInput = vi
    .fn()
    .mockRejectedValueOnce(new Error("No acknowledgement"))
    .mockResolvedValueOnce({
      result: {
        status: "accepted",
        receipt: {
          clientMessageId: "same-id",
          delegationId: route.delegationId,
          recipient,
          deliveryState: "queued",
        },
      },
    });
  const host = vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
    connectionStatus: "online",
    client: { resolveWorkspaceTopicControlTarget, sendWorkspaceTopicControlInput },
  } as never);
  try {
    const quote = createQuoteAttachment({
      id: "q",
      text: "Earlier context",
      topicKey: scope.topicKey,
    });
    const target = {
      ...scope,
      promptPreview: "Original question",
      routeMode: "auto" as const,
      control: { route },
    };
    const expectedBurstRecipient =
      resolveTopicBurstRecipient({
        routeMode: "auto",
        mainAgentId: MAIN_AGENT_ID,
        hasLeadAgent: true,
        verifiedRecipient: route,
      }) ?? undefined;
    const message = "Follow up";
    const attachments = [quote];
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const queueMessage = vi.fn();
    const setSendError = vi.fn();
    const hostQueues = usesHostTopicQueue(target, message, attachments);
    expect(hostQueues).toBe(true);
    expect(usesHostTopicQueue(target, "@main Follow up", attachments)).toBe(false);
    expect(usesHostTopicQueue({ ...target, control: undefined }, message, attachments)).toBe(false);
    const submit = () =>
      submitAgentInput({
        message,
        attachments,
        isAgentRunning: true,
        forceSend: hostQueues,
        submitBehavior: "preserve-and-lock",
        canSubmit: true,
        queueMessage,
        submitMessage: async ({ message: text, attachments: selected }) => {
          await submitActiveTopicReply({
            queryClient: new QueryClient(),
            serverId: SERVER_ID,
            workspaceId: WORKSPACE_ID,
            agentId: MAIN_AGENT_ID,
            activeReplyTopic: target,
            payload: { text, attachments: selected, cwd: "/repo" },
            supportsTopicThreads: true,
            supportsForgeAttachments: true,
            disconnectedMessage: "Host disconnected",
            control: { ...target.control, expectedBurstRecipient },
            clientMessageId: "same-id",
          });
        },
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing: vi.fn(),
        onSubmitError: vi.fn(),
      });
    await expect(submit()).resolves.toBe("failed");
    expect(setSendError).toHaveBeenLastCalledWith(expect.any(String));
    expect(clearDraft).not.toHaveBeenCalled();
    expect(setUserInput).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
    await expect(submit()).resolves.toBe("submitted");
    expect(queueMessage).not.toHaveBeenCalled();
    expect(clearDraft).toHaveBeenCalledExactlyOnceWith("sent");
    expect(sendWorkspaceTopicControlInput).toHaveBeenCalledTimes(2);
    expect(sendWorkspaceTopicControlInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ...scope,
        delegationId: route.delegationId,
        intent: "queue",
        clientMessageId: "same-id",
        text: expect.stringContaining("Earlier context"),
      }),
    );
    expect(sendWorkspaceTopicControlInput.mock.calls[0]).toEqual(
      sendWorkspaceTopicControlInput.mock.calls[1],
    );
  } finally {
    host.mockRestore();
  }
});

it("sends an ordinary workspace's queued reply without subscribing to topic control", async () => {
  const scope = { workspaceId: WORKSPACE_ID, mainAgentId: MAIN_AGENT_ID };
  const topic = { topicKey: "msg:root", rootMessageId: "root" };
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "legacy-queue" });
  const runtime = vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
    connectionStatus: "online",
    client,
  } as never);
  const previousSessions = useSessionStore.getState().sessions;
  const supportsControl = vi.spyOn(client, "supportsWorkspaceTopicControl").mockReturnValue(true);
  const subscribe = vi.spyOn(client, "subscribeWorkspaceTopicControl");
  const reply = vi.spyOn(client, "replyWorkspaceTopic").mockResolvedValue({
    ...scope,
    topicKey: topic.topicKey,
    requestId: "reply",
    routedTo: "main",
    targetAgentId: MAIN_AGENT_ID,
    entry: null,
    error: null,
  });
  try {
    const store = useSessionStore.getState();
    store.initializeSession(SERVER_ID, client);
    store.mergeWorkspaces(SERVER_ID, [
      {
        id: WORKSPACE_ID,
        projectId: "project",
        projectDisplayName: "Repo",
        projectRootPath: "/repo",
        workspaceDirectory: "/repo",
        projectKind: "directory",
        workspaceKind: "directory",
        name: "Workspace",
        createdAt: null,
        lastUserMessageAt: null,
        status: "done",
        statusEnteredAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      },
    ]);
    await deliverQueuedTopicReply({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      agentId: MAIN_AGENT_ID,
      topicReply: {
        workspaceId: WORKSPACE_ID,
        clientMessageId: "legacy-id",
        target: { ...topic, promptPreview: "Original", routeMode: "main" },
      },
      payload: { text: "Keep me", attachments: [], cwd: "/repo" },
      supportsTopicThreads: true,
      supportsButlerV1: false,
      supportsForgeAttachments: false,
    });
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...scope,
        topicKey: topic.topicKey,
        routeMode: "main",
        clientMessageId: "legacy-id",
      }),
    );
    expect(supportsControl).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  } finally {
    useSessionStore.setState({ sessions: previousSessions });
    runtime.mockRestore();
    vi.restoreAllMocks();
  }
});

it("keeps a queued @main reply from sending without current write access", async () => {
  const scope = { workspaceId: WORKSPACE_ID, mainAgentId: MAIN_AGENT_ID };
  const topic = { topicKey: "msg:root", rootMessageId: "root" };
  const client = new DaemonClient({ url: "ws://unused.test", clientId: "queued-topic-test" });
  const host = vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
    connectionStatus: "online",
    client,
  } as never);
  let access: "read_only" | "write" = "read_only";
  const release = vi.fn(async () => {});
  vi.spyOn(client, "subscribeWorkspaceTopicControl").mockImplementation(() => {
    const ack = {
      ...scope,
      subscriptionId: "sub",
      snapshotEpoch: "epoch",
      revision: 1,
      active: true,
      status: "ok" as const,
      access,
    };
    return {
      subscriptionId: ack.subscriptionId,
      ready: Promise.resolve(ack),
      subscribe(listener) {
        listener.snapshot(ack);
        return () => {};
      },
      release,
    };
  });
  vi.spyOn(client, "listWorkspaceTopicControl").mockResolvedValue({
    requestId: "list",
    result: {
      status: "ok",
      snapshot: {
        ...scope,
        snapshotEpoch: "epoch",
        revision: 1,
        nextCursor: null,
        topics: [
          {
            scope: { ...scope, ...topic },
            revision: 1,
            delegations: [],
            inputs: [],
            permissions: [],
            milestones: [],
            reportCoverage: { revision: 1, required: 0, received: 0, reports: [] },
            acceptance: { state: "not_requested" },
          },
        ],
      },
    },
  });
  const reply = vi.spyOn(client, "replyWorkspaceTopic").mockResolvedValue({
    ...scope,
    topicKey: topic.topicKey,
    requestId: "reply",
    routedTo: "main",
    targetAgentId: MAIN_AGENT_ID,
    entry: null,
    error: null,
  });
  const send = () =>
    deliverQueuedTopicReply({
      queryClient: new QueryClient(),
      serverId: SERVER_ID,
      agentId: MAIN_AGENT_ID,
      topicReply: {
        workspaceId: WORKSPACE_ID,
        clientMessageId: "queued-id",
        target: {
          ...topic,
          promptPreview: "Original",
          routeMode: "auto",
          control: { route: null },
        },
      },
      payload: { text: "@main Keep me", attachments: [], cwd: "/repo" },
      supportsTopicThreads: true,
      supportsButlerV1: false,
      supportsForgeAttachments: false,
    });
  try {
    await expect(send()).rejects.toThrow();
    expect(reply).not.toHaveBeenCalled();
    access = "write";
    await expect(send()).resolves.toBeUndefined();
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicKey: topic.topicKey,
        clientMessageId: "queued-id",
        routeMode: "main",
      }),
    );
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    host.mockRestore();
    vi.restoreAllMocks();
  }
});

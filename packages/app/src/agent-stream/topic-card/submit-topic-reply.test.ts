import AsyncStorage from "@react-native-async-storage/async-storage";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuoteAttachment } from "@/attachments/quote";
import type { ComposerAttachment } from "@/attachments/types";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { flushDraftPersistStorage, useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import { encodeImages } from "@/utils/encode-images";
import {
  dispatchComposerAgentMessage,
  queueComposerMessage,
  sendQueuedComposerMessageNow,
} from "@/composer/actions";
import { submitAgentInput } from "@/composer/submit";
import {
  buildSubagentReportCanonicalIdLookup,
  createInlinedReportReplyBinding,
  projectSubagentReports,
  resolveCanonicalSubagentReportIdForStreamItem,
} from "../subagent-reports/model";
import { buildSubagentReportScopeKey, useSubagentReportsStore } from "../subagent-reports/store";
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

it("reuses a merged reply ID only for the same report when two quotes render identically", () => {
  const key = "identical-rendered-report-intents";
  const target = { topicKey: "msg:root", promptPreview: "", routeMode: "main" as const };
  const text = "Part 1:\n> Confirm\n\nProceed\n\nPart 2:\nCheck logs";
  const payloadFor = (reportId: string) => ({
    text,
    attachments: [],
    cwd: "",
    boundReportId: createInlinedReportReplyBinding(text, [
      { text: "Proceed", attachments: [{ kind: "quote", reportId }] },
      { text: "Check logs" },
    ]),
  });
  const a = payloadFor("stream:report-a");
  const b = payloadFor("stream:report-b");
  const first = rememberTopicSubmission(key, target, a);
  expect(rememberTopicSubmission(key, target, a)).toBe(first);
  expect(rememberTopicSubmission(key, target, b)).not.toBe(first);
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

describe("subagent confirmation report resolution on verified reply receipt", () => {
  const SCOPE_KEY = buildSubagentReportScopeKey({
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    mainAgentId: MAIN_AGENT_ID,
  });
  const OTHER_SCOPE_KEY = buildSubagentReportScopeKey({
    serverId: SERVER_ID,
    workspaceId: "ws-other",
    mainAgentId: MAIN_AGENT_ID,
  });
  const REPORT_A = "stream:shared-msg";
  const REPORT_B = "stream:other-report";

  beforeEach(() => {
    useSubagentReportsStore.getState().resetAll();
  });

  afterEach(() => {
    useSubagentReportsStore.getState().resetAll();
    vi.restoreAllMocks();
  });

  it("records a single exact canonical reportId only after replyWorkspaceTopic succeeds without error, rejecting failures, forged text, quote-only, ambiguous, and combined quotes", async () => {
    const replyWorkspaceTopic = vi.fn();
    const sendAgentMessage = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { replyWorkspaceTopic, sendAgentMessage },
    } as never);

    const topic = {
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      promptPreview: "Deploy change",
      routeMode: "auto" as const,
    };
    const quoteA = createQuoteAttachment({
      id: "qa",
      text: "Approve worker A",
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      sourceMessageId: "shared-msg",
      reportId: REPORT_A,
    });
    const quoteB = createQuoteAttachment({
      id: "qb",
      text: "Approve worker B",
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      sourceMessageId: "shared-msg",
      reportId: REPORT_B,
    });
    const sourceOnlyQuote = createQuoteAttachment({
      id: "q-src-only",
      text: "Missing canonical reportId",
      topicKey: "task:T-1",
      taskId: "T-1",
      rootMessageId: "root-1",
      sourceMessageId: "shared-msg",
    });

    const sendWith = (payload: {
      text: string;
      attachments: ComposerAttachment[];
      boundReportId?: string;
      burstTopic?: Parameters<typeof submitActiveTopicReply>[0]["payload"]["burstTopic"];
    }) =>
      submitActiveTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        activeReplyTopic: topic,
        payload: { cwd: "/repo", ...payload },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
      });

    // 1. RPC rejection must NOT resolve REPORT_A.
    replyWorkspaceTopic.mockRejectedValueOnce(new Error("Host rejected"));
    await expect(sendWith({ text: "Approved", attachments: [quoteA] })).rejects.toThrow(
      "Host rejected",
    );
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    const receipt = (
      request: { text: string; clientMessageId: string },
      status: "queued" | "error" | "completed",
      mismatch = {},
    ) => ({
      requestId: "topic-reply",
      workspaceId: WORKSPACE_ID,
      topicKey: topic.topicKey,
      routedTo: "lead" as const,
      targetAgentId: "sub-a",
      error: null,
      entry: {
        entryId: `e-${request.clientMessageId}`,
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: topic.topicKey,
        taskId: topic.taskId,
        rootMessageId: topic.rootMessageId,
        sourceMessageId: request.clientMessageId,
        seq: 1,
        role: "user_followup",
        routedAgentId: "sub-a",
        text: request.text,
        status,
        createdAt: "2026-12-03T10:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
        ...mismatch,
      },
    });
    // Empty, pending, failed or unrelated entries never acknowledge the report.
    replyWorkspaceTopic.mockImplementationOnce(async (request) => ({
      ...receipt(request, "completed"),
      entry: null,
    }));
    replyWorkspaceTopic.mockImplementationOnce(async (request) => receipt(request, "queued"));
    replyWorkspaceTopic.mockImplementationOnce(async (request) => receipt(request, "error"));
    replyWorkspaceTopic.mockImplementationOnce(async (request) =>
      receipt(request, "completed", { mainAgentId: "other-main" }),
    );
    for (const text of ["Empty", "Queued", "Failed", "Wrong main"]) {
      await expect(sendWith({ text, attachments: [quoteA] })).resolves.toBe(true);
    }
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    // 3. Successful receipts for invalid bindings MUST NOT resolve anything:
    //    - forged plain text, quote-only empty body, sourceMessageId-only quote, combined multi-report quotes.
    replyWorkspaceTopic.mockImplementation(async (request) => receipt(request, "completed"));
    await expect(
      sendWith({
        text: `> Quoted source (context only): ${JSON.stringify({ sourceMessageId: "shared-msg", reportId: REPORT_A })}\n>\n> snippet\n\nApproved`,
        attachments: [],
        boundReportId: REPORT_A,
      }),
    ).resolves.toBe(true);
    await expect(sendWith({ text: "   ", attachments: [quoteA] })).resolves.toBe(true);
    await expect(sendWith({ text: "Approved", attachments: [sourceOnlyQuote] })).resolves.toBe(
      true,
    );
    await expect(sendWith({ text: "Approved both", attachments: [quoteA, quoteB] })).resolves.toBe(
      true,
    );
    await expect(
      sendWith({
        text: "Part 1:\nApproved A\n\nPart 2:\nApproved B",
        attachments: [],
        burstTopic: {
          delivery: { scope: "s", recipient: { kind: "main", agentId: MAIN_AGENT_ID } },
          quotesInlined: true,
          parts: [
            { text: "Approved A", attachments: [quoteA] },
            { text: "Approved B", attachments: [quoteB] },
          ],
        },
      }),
    ).resolves.toBe(true);
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    // 4. Verified success with single canonical reportId resolves ONLY REPORT_A in SCOPE_KEY (not REPORT_B or other scope).
    await expect(sendWith({ text: "Approved worker A", attachments: [quoteA] })).resolves.toBe(
      true,
    );
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [REPORT_A]: true,
    });
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[OTHER_SCOPE_KEY],
    ).toBeUndefined();

    // 5. Verified multi-part burst targeting ONLY REPORT_B resolves REPORT_B.
    await expect(
      sendWith({
        text: "Part 1:\nApproved B\n\nPart 2:\nDouble check metrics",
        attachments: [],
        burstTopic: {
          delivery: { scope: "s", recipient: { kind: "main", agentId: MAIN_AGENT_ID } },
          quotesInlined: true,
          parts: [
            { text: "Approved B", attachments: [quoteB] },
            { text: "Double check metrics", attachments: [] },
          ],
        },
      }),
    ).resolves.toBe(true);
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [REPORT_A]: true,
      [REPORT_B]: true,
    });
  });

  it("records resolution after verified host queue receipt and never on stale decision recovery", async () => {
    const scope = {
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
      topicKey: "msg:root-q",
      rootMessageId: "root-q",
    };
    const recipient = { targetServerId: SERVER_ID, targetAgentId: "specialist" };
    const route = {
      status: "resolved" as const,
      scope,
      recipient,
      delegationId: "del-1",
      routeRevision: "rev-1",
      allowedIntents: ["queue" as const],
    };
    const resolveWorkspaceTopicControlTarget = vi.fn().mockResolvedValue({ result: route });
    const sendWorkspaceTopicControlInput = vi
      .fn()
      .mockResolvedValueOnce({ result: { status: "unknown" } })
      .mockResolvedValueOnce({
        result: {
          status: "accepted",
          receipt: {
            clientMessageId: "queue-msg-1",
            delegationId: route.delegationId,
            recipient,
            deliveryState: "queued",
          },
        },
      });
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { resolveWorkspaceTopicControlTarget, sendWorkspaceTopicControlInput },
    } as never);

    const quoteA = createQuoteAttachment({
      id: "q-queued",
      text: "Approve worker A",
      topicKey: scope.topicKey,
      rootMessageId: scope.rootMessageId,
      reportId: REPORT_A,
    });

    // Stale queued decision retirement ("recovered") migrates content into the ordinary composer
    // draft without resolving the bound report, and rejects if durable write verification fails.
    const ordinaryDraftKey = buildDraftStoreKey({ serverId: SERVER_ID, agentId: MAIN_AGENT_ID });
    const originalSetItem = AsyncStorage.setItem.bind(AsyncStorage);
    let failQuoteWrite = true;
    const setItemSpy = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (name, value) => {
      if (failQuoteWrite && name === "paseo-drafts-quotes") {
        throw new Error("Quote journal unavailable");
      }
      return originalSetItem(name, value);
    });
    const deliverRetiredDecision = () =>
      deliverQueuedTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        agentId: MAIN_AGENT_ID,
        topicReply: {
          workspaceId: WORKSPACE_ID,
          clientMessageId: "stale-decision",
          target: {
            ...scope,
            promptPreview: "Old decision",
            routeMode: "auto",
            decisionContext: {
              kind: "task_blocking_question",
              taskId: "T-old",
              question: "Old question?",
              blockingQuestionGeneration: "1",
            },
          },
        },
        payload: { text: "Approved", attachments: [quoteA], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsButlerV1: false,
        supportsForgeAttachments: true,
      });
    try {
      await expect(deliverRetiredDecision()).rejects.toThrow();
      expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toBeUndefined();

      failQuoteWrite = false;
      await expect(deliverRetiredDecision()).resolves.toBe("recovered");
      expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
        text: "Approved",
        attachments: [quoteA],
      });
      expect(
        useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY],
      ).toBeUndefined();
    } finally {
      setItemSpy.mockRestore();
      useDraftStore.getState().clearDraftInput({
        draftKey: ordinaryDraftKey,
        lifecycle: "abandoned",
      });
      await flushDraftPersistStorage();
    }

    // Host queue unknown receipt rejects and MUST NOT record resolution; retry acceptance records REPORT_A.
    const submitQueued = () =>
      submitActiveTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        agentId: MAIN_AGENT_ID,
        activeReplyTopic: {
          ...scope,
          promptPreview: "Original",
          routeMode: "auto",
          control: { route },
        },
        payload: { text: "Proceed", attachments: [quoteA], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsForgeAttachments: true,
        disconnectedMessage: "Host disconnected",
        control: { route },
        clientMessageId: "queue-msg-1",
      });

    await expect(submitQueued()).rejects.toThrow();
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    await expect(submitQueued()).resolves.toBe(true);
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [REPORT_A]: true,
    });
  });

  it("honors frozen reportResolutionScope on queued topic replies and sends legacy queued topic replies without reconstructing scope", async () => {
    const scope = {
      topicKey: "task:T-queued-scope",
      taskId: "T-queued-scope",
      rootMessageId: "root-queued-scope",
    };
    const replyWorkspaceTopic = vi.fn().mockImplementation(async (request) => ({
      requestId: "reply-ok",
      workspaceId: WORKSPACE_ID,
      topicKey: scope.topicKey,
      routedTo: "main",
      targetAgentId: MAIN_AGENT_ID,
      error: null,
      entry: {
        entryId: `entry-${request.clientMessageId}`,
        workspaceId: WORKSPACE_ID,
        mainAgentId: MAIN_AGENT_ID,
        topicKey: scope.topicKey,
        taskId: scope.taskId,
        rootMessageId: scope.rootMessageId,
        routedAgentId: MAIN_AGENT_ID,
        sourceMessageId: request.clientMessageId,
        text: request.text,
        role: "user_followup",
        status: "completed",
        seq: 1,
        createdAt: "2026-12-03T10:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
      },
    }));
    vi.spyOn(getHostRuntimeStore(), "getSnapshot").mockReturnValue({
      connectionStatus: "online",
      client: { replyWorkspaceTopic },
    } as never);

    const quoteA = createQuoteAttachment({
      id: "q-frozen-topic",
      text: "Confirm topic A",
      topicKey: scope.topicKey,
      rootMessageId: scope.rootMessageId,
      reportId: REPORT_A,
    });
    const quoteB = createQuoteAttachment({
      id: "q-legacy-topic",
      text: "Confirm topic B",
      topicKey: scope.topicKey,
      rootMessageId: scope.rootMessageId,
      reportId: REPORT_B,
    });

    // 1. Legacy queued topic reply lacking frozen reportResolutionScope still delivers normally
    //    without reconstructing report ownership from destination `(SERVER_ID, WORKSPACE_ID, MAIN_AGENT_ID)`.
    await expect(
      deliverQueuedTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        agentId: MAIN_AGENT_ID,
        topicReply: {
          workspaceId: WORKSPACE_ID,
          clientMessageId: "legacy-queued-topic-1",
          target: { ...scope, promptPreview: "Legacy", routeMode: "main" },
        },
        payload: { text: "Legacy reply", attachments: [quoteB], cwd: "/repo" },
        supportsTopicThreads: true,
        supportsButlerV1: false,
        supportsForgeAttachments: true,
      }),
    ).resolves.toBeUndefined();
    expect(replyWorkspaceTopic).toHaveBeenCalledTimes(1);
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    // 2. Queued topic reply carrying frozen originating scope resolves ONLY that frozen scope
    //    and never leaks reportResolutionScope or reportId onto wire payloads.
    const originatingScope = {
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      mainAgentId: "originating-main-agent",
    };
    const originatingScopeKey = buildSubagentReportScopeKey(originatingScope);
    await expect(
      deliverQueuedTopicReply({
        queryClient: new QueryClient(),
        serverId: SERVER_ID,
        agentId: MAIN_AGENT_ID,
        topicReply: {
          workspaceId: WORKSPACE_ID,
          clientMessageId: "frozen-queued-topic-1",
          target: { ...scope, promptPreview: "Frozen", routeMode: "main" },
        },
        payload: {
          text: "Approved with frozen scope",
          attachments: [quoteA],
          cwd: "/repo",
          reportResolutionScope: originatingScope,
        },
        supportsTopicThreads: true,
        supportsButlerV1: false,
        supportsForgeAttachments: true,
      }),
    ).resolves.toBeUndefined();
    expect(replyWorkspaceTopic).toHaveBeenCalledTimes(2);
    const wireArg = replyWorkspaceTopic.mock.calls[1]?.[0];
    expect(JSON.stringify(wireArg)).not.toContain("reportResolutionScope");
    expect(JSON.stringify(wireArg)).not.toContain(REPORT_A);
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[originatingScopeKey],
    ).toEqual({
      [REPORT_A]: true,
    });
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();
  });

  it("supports legacy Main Control without topic (direct and queued sendAgentMessage) without leaking client-only reportId onto wire text", async () => {
    const sendAgentMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("Disconnected"))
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
    const submission = {
      begin: vi.fn(),
      accept: vi.fn(),
      reject: vi.fn(),
    };
    const quoteA = createQuoteAttachment({
      id: "legacy-q-a",
      text: "Confirm rollback",
      sourceTitle: "Worker A",
      sourceMessageId: "shared-msg",
      reportId: REPORT_A,
    });
    const quoteB = createQuoteAttachment({
      id: "legacy-q-b",
      text: "Confirm deploy",
      sourceTitle: "Worker B",
      sourceMessageId: "shared-msg",
      reportId: REPORT_B,
    });

    const scope = {
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      mainAgentId: MAIN_AGENT_ID,
    };

    // Direct legacy Main Control send failure MUST NOT resolve REPORT_A.
    await expect(
      dispatchComposerAgentMessage({
        client: { sendAgentMessage, uploadFile: vi.fn() },
        agentId: MAIN_AGENT_ID,
        text: "Proceed with rollback",
        attachments: [quoteA],
        encodeImages: vi.fn().mockResolvedValue([]),
        submission,
        reportResolutionScope: scope,
      }),
    ).rejects.toThrow("Disconnected");
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toBeUndefined();

    // Direct legacy Main Control send success resolves ONLY REPORT_A and keeps reportId off the wire text.
    await dispatchComposerAgentMessage({
      client: { sendAgentMessage, uploadFile: vi.fn() },
      agentId: MAIN_AGENT_ID,
      text: "Proceed with rollback",
      attachments: [quoteA],
      encodeImages: vi.fn().mockResolvedValue([]),
      submission,
      reportResolutionScope: scope,
    });
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [REPORT_A]: true,
    });
    const sentPromptText = sendAgentMessage.mock.calls[1]?.[1] as string;
    expect(sentPromptText).not.toContain("reportId");
    expect(sentPromptText).not.toContain(REPORT_A);

    // Combined multi-report quote in legacy Main Control MUST NOT resolve REPORT_B.
    await dispatchComposerAgentMessage({
      client: { sendAgentMessage, uploadFile: vi.fn() },
      agentId: MAIN_AGENT_ID,
      text: "Approve both",
      attachments: [quoteA, quoteB],
      encodeImages: vi.fn().mockResolvedValue([]),
      submission,
      reportResolutionScope: scope,
    });
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [REPORT_A]: true,
    });

    // Queued multi-part burst preserves boundReportId and resolves REPORT_B only when drained successfully.
    let queuedMap = new Map<string, ReturnType<typeof queueComposerMessage>["queued"][]>();
    const queue = {
      read: (id: string) =>
        (queuedMap.get(id) ?? []).filter((item): item is NonNullable<typeof item> => item !== null),
      write: (
        updater: (
          prev: Map<string, NonNullable<ReturnType<typeof queueComposerMessage>["queued"]>[]>,
        ) => Map<string, NonNullable<ReturnType<typeof queueComposerMessage>["queued"]>[]>,
      ) => {
        queuedMap = updater(
          queuedMap as Map<
            string,
            NonNullable<ReturnType<typeof queueComposerMessage>["queued"]>[]
          >,
        );
      },
    };
    const mergedText = "Part 1:\nApproved B\n\nPart 2:\nCheck logs";
    const binding = createInlinedReportReplyBinding(mergedText, [
      { text: "Approved B", attachments: [quoteB] },
      { text: "Check logs" },
    ]);
    const { queued } = queueComposerMessage({
      agentId: MAIN_AGENT_ID,
      text: mergedText,
      attachments: [],
      boundReportId: binding,
      reportResolutionScope: scope,
      queue,
    });
    expect(binding).toBeDefined();
    expect(queued?.boundReportId).toBe(binding);

    const drainResult = await sendQueuedComposerMessageNow({
      agentId: MAIN_AGENT_ID,
      messageId: queued!.id,
      queue,
      submitMessage: async ({ text, attachments, boundReportId, reportResolutionScope }) => {
        await dispatchComposerAgentMessage({
          client: { sendAgentMessage, uploadFile: vi.fn() },
          agentId: MAIN_AGENT_ID,
          text,
          attachments,
          boundReportId,
          encodeImages: vi.fn().mockResolvedValue([]),
          submission,
          reportResolutionScope,
        });
      },
    });
    expect(drainResult).toEqual({ status: "submitted" });
    expect(useSubagentReportsStore.getState().resolvedReportIdsByScope[SCOPE_KEY]).toEqual({
      [REPORT_A]: true,
      [REPORT_B]: true,
    });
  });

  it("resolves exact stream/thread report IDs under full-tuple collisions without inventing unowned IDs", () => {
    const makeStreamReport = (id: string, callId: string, senderId: string) => ({
      kind: "tool_call" as const,
      id,
      timestamp: new Date("2026-12-03T10:00:00.000Z"),
      payload: {
        source: "agent" as const,
        data: {
          provider: "claude" as const,
          name: "paseo_report_to_parent",
          callId,
          status: "completed" as const,
          error: null,
          detail: { type: "unknown" as const, input: null, output: null },
          agentMessage: {
            event: "message" as const,
            sender: { id: senderId, serverId: SERVER_ID },
            text: `Report ${id}`,
            reportKind: "confirmation" as const,
          },
        },
      },
    });

    const uniqueItem = makeStreamReport("item-unique", "paseo-agent-message:u-1", "sub-u");
    const dup1 = makeStreamReport("item-dup-1", "paseo-agent-message:dup-1", "sub-dup");
    const dup2 = makeStreamReport("item-dup-2", "paseo-agent-message:dup-1", "sub-dup");
    const items = [uniqueItem, dup1, dup2];

    const projected = projectSubagentReports({ serverId: SERVER_ID, items });
    const lookup = buildSubagentReportCanonicalIdLookup(projected);

    const uniqueCanonical = "stream:item-unique";
    expect(
      resolveCanonicalSubagentReportIdForStreamItem({
        serverId: SERVER_ID,
        items,
        streamItemId: "item-unique",
      }),
    ).toBe(uniqueCanonical);
    expect(lookup.byStreamItemId.get("item-unique")).toBe(uniqueCanonical);

    // Colliding tuple MUST degrade to exact stream:<id> matching projectSubagentReports — never orphan tuple ID!
    expect(
      resolveCanonicalSubagentReportIdForStreamItem({
        serverId: SERVER_ID,
        items,
        streamItemId: "item-dup-1",
      }),
    ).toBe("stream:item-dup-1");
    expect(
      resolveCanonicalSubagentReportIdForStreamItem({
        serverId: SERVER_ID,
        items,
        streamItemId: "item-dup-2",
      }),
    ).toBe("stream:item-dup-2");
    expect(lookup.byStreamItemId.get("item-dup-1")).toBe("stream:item-dup-1");
    expect(lookup.byStreamItemId.get("item-dup-2")).toBe("stream:item-dup-2");

    // Unknown or non-report stream item safely returns undefined.
    expect(
      resolveCanonicalSubagentReportIdForStreamItem({
        serverId: SERVER_ID,
        items,
        streamItemId: "non-existent",
      }),
    ).toBeUndefined();
  });
});

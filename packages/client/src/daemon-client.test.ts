import { classifyMainControlRouteDraft } from "./main-control-route-draft.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { z } from "zod";
import {
  DaemonClient,
  DaemonConnectionError,
  MainControlAutopilotRequestError,
  supportsUsageReports,
  type DaemonClientTrace,
  type CreateAgentRequestOptions,
  type DaemonTransport,
  type Logger,
  type PluginClientBundle,
  type PluginClientBundleStore,
} from "./daemon-client";
import { createHostChannelTransport } from "./hosts/index.js";
import {
  createPaseoApi,
  type TopicAnchorSummary,
  type WorkspaceTopicDecideRequest,
} from "./index.js";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { ChunkedTransport } from "@getpaseo/protocol/chunked-transport";
import { BROWSER_AUTOMATION_COMMAND_NAMES } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import {
  decodeFileTransferFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import {
  encodeTerminalSnapshotPayload,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/terminal-stream-protocol";

expectTypeOf<"getGitDiff" extends keyof DaemonClient ? true : false>().toEqualTypeOf<false>();
expectTypeOf<
  "getHighlightedDiff" extends keyof DaemonClient ? true : false
>().toEqualTypeOf<false>();
expectTypeOf<
  "exploreFileSystem" extends keyof DaemonClient ? true : false
>().toEqualTypeOf<false>();

function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

interface TraceRecord {
  phase: "begin" | "end";
  name?: string;
  args?: Record<string, string>;
}

function createTraceRecorder(): { trace: DaemonClientTrace; records: TraceRecord[] } {
  const records: TraceRecord[] = [];
  return {
    trace: {
      isEnabled: () => true,
      beginSection: (name, args) => records.push({ phase: "begin", name, args }),
      endSection: () => records.push({ phase: "end" }),
    },
    records,
  };
}

function createMockTransport() {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];

  let onMessage: (data: unknown) => void = () => {};
  let onOpen: () => void = () => {};
  let onClose: (_event?: unknown) => void = () => {};
  let onError: (_event?: unknown) => void = () => {};
  let serverInfoOrdinal = 1;

  const transport: DaemonTransport = {
    send: (data) => {
      sent.push(data);
      if (typeof data !== "string") {
        return;
      }
      const frame = JSON.parse(data) as { type?: string };
      if (frame.type === "ping") {
        onMessage(JSON.stringify({ type: "pong" }));
      }
    },
    close: () => {},
    onMessage: (handler) => {
      onMessage = (data) => handler(data, typeof data !== "string");
      return () => {};
    },
    onOpen: (handler) => {
      onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      onClose = handler;
      return () => {};
    },
    onError: (handler) => {
      onError = handler;
      return () => {};
    },
  };

  return {
    transport,
    sent,
    triggerOpen: (options?: { preserveSent?: boolean; features?: Record<string, boolean> }) => {
      onOpen();
      if (!options?.preserveSent) {
        // Ignore HELLO handshake payloads in assertions.
        sent.length = 0;
      }
      onMessage(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: `srv_test_${serverInfoOrdinal++}`,
              hostname: null,
              version: null,
              features: options?.features ?? { ownedSubscriptions: true },
            },
          },
        }),
      );
    },
    triggerClose: (event?: unknown) => onClose(event),
    triggerError: (event?: unknown) => onError(event),
    triggerMessage: (data: unknown) => onMessage(data),
  };
}

function wrapSessionMessage(message: unknown): string {
  return JSON.stringify({
    type: "session",
    message,
  });
}

test("classifies staged route drafts without treating ambiguous addresses as delivery", () => {
  const build = { kind: "topic", id: "task:build" } as const;
  const agent = { kind: "agent", id: "reviewer-1" } as const;
  const directory = [
    { title: "Build checks", target: build },
    { title: "Reviewer", target: agent },
  ];
  expect(classifyMainControlRouteDraft(["resume work", "review the changes"], directory)).toEqual({
    kind: "unresolved",
  });
  expect(classifyMainControlRouteDraft(["@主控 resume"], directory, true)).toEqual({
    kind: "main",
  });
  expect(
    classifyMainControlRouteDraft(["@Build checks resume", "@task:build review"], directory),
  ).toEqual({ kind: "target", target: build });
  expect(classifyMainControlRouteDraft(["@reviewer-1 take this"], directory, true)).toEqual({
    kind: "target",
    target: agent,
  });
  for (const parts of [
    ["@Build checks", "@Reviewer review"],
    ["@Reviewer do this", "ordinary text"],
    ["ordinary text", "/resume"],
    ["ordinary text", "status?"],
    ["@missing do this"],
    ["@main:@Reviewer inspect"],
    ["please read @Reviewer"],
  ])
    expect(classifyMainControlRouteDraft(parts, directory)).toEqual({ kind: "deterministic" });
  expect(classifyMainControlRouteDraft(["@Reviewer review"], directory, true)).toEqual({
    kind: "deterministic",
  });
  expect(
    classifyMainControlRouteDraft(
      ["@Reviewer review"],
      [...directory, { title: "Reviewer", target: build }],
    ),
  ).toEqual({ kind: "deterministic" });
  for (const filename of ["report.md", "notes/readme", "Makefile"]) {
    expect(
      classifyMainControlRouteDraft([`@${filename} review`], [{ title: filename, target: agent }]),
    ).toEqual({ kind: "deterministic" });
  }
});

test("Main Control recommendation correlates both the request and the draft and sends cancellation", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "main-control-route",
    transportFactory: () => mock.transport,
  });
  try {
    const connecting = client.connect();
    mock.triggerOpen({ features: { mainControlAuxiliaryModel: true } });
    await connecting;
    const draft = {
      workspaceId: "workspace",
      mainAgentId: "main",
      draftVersion: "draft-1",
      text: "Resume build work",
      parts: ["Resume build work"],
    };
    const controller = new AbortController();
    const pending = client.recommendMainControlRoute(draft, { signal: controller.signal });
    const aborted = expect(pending).rejects.toThrow();
    const first = JSON.parse(assertStr(mock.sent[0])).message;
    expect(first).toMatchObject({
      ...draft,
      type: "workspace.main_control.recommend_route.request",
    });
    controller.abort();
    await aborted;
    expect(JSON.parse(assertStr(mock.sent[1])).message).toEqual({
      type: "workspace.main_control.recommend_route.cancel",
      requestId: first.requestId,
    });
    const latest = client.recommendMainControlRoute({ ...draft, draftVersion: "draft-2" });
    const { requestId } = JSON.parse(assertStr(mock.sent[2])).message;
    const emit = (id: string, draftVersion: string) =>
      mock.triggerMessage(
        wrapSessionMessage({
          type: "workspace.main_control.recommend_route.response",
          payload: { requestId: id, draftVersion, recommendations: [] },
        }),
      );
    emit(first.requestId, "draft-2");
    emit(requestId, "draft-1");
    emit(requestId, "draft-2");
    await expect(latest).resolves.toEqual({
      requestId,
      draftVersion: "draft-2",
      recommendations: [],
    });
  } finally {
    await client.close();
  }
});

test.each([
  ["locateCustomProviderCli", "locate", { status: "ok", path: "/bin/my-cli" }],
  ["testCustomProviderCli", "test", { status: "unsupported" }],
  ["saveCustomProviderCli", "save", null],
] as const)("%s correlates its custom CLI reply", async (method, operation, result) => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "custom-cli",
    transportFactory: () => mock.transport,
  });
  try {
    const connecting = client.connect();
    mock.triggerOpen({ features: { providerCustomCli: true } });
    await connecting;
    expect(client.getLastServerInfoMessage()?.features?.providerCustomCli).toBe(true);
    const draft = {
      mode: "create",
      providerId: "example-cli",
      extends: "acp",
      command: ["my-cli", "two words"],
      env: { FLAG: "1" },
    } as const;
    const pending = client[method]({ ...draft, command: [...draft.command] });
    const outbound = JSON.parse(assertStr(mock.sent[0]));
    const requestId = outbound.message.requestId as string;
    expect(requestId).toEqual(expect.any(String));
    expect(outbound).toEqual({
      type: "session",
      message: { type: `provider.custom_cli.${operation}.request`, draft, requestId },
    });
    const type = `provider.custom_cli.${operation}.response`;
    mock.triggerMessage(
      wrapSessionMessage({ type, payload: { requestId: "other-request", result: null } }),
    );
    mock.triggerMessage(wrapSessionMessage({ type, payload: { requestId, result } }));
    await expect(pending).resolves.toEqual({ requestId, result });
  } finally {
    await client.close();
  }
});

function assertStr(data: string | Uint8Array | ArrayBuffer | undefined): string {
  if (typeof data !== "string") throw new Error("Expected string frame");
  return data;
}

function assertUint8Array(data: string | Uint8Array | ArrayBuffer | undefined): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error("Expected binary frame");
}

function parseSentFrame(
  data: string | Uint8Array | ArrayBuffer | undefined,
): Record<string, unknown> {
  return z
    .object({
      type: z.literal("session"),
      message: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(data))).message;
}

function respondToScheduleRequest(
  mock: ReturnType<typeof createMockTransport>,
  request: Record<string, unknown>,
): void {
  const responseType =
    request.type === "schedule/create" ? "schedule/create/response" : "schedule/update/response";

  mock.triggerMessage(
    wrapSessionMessage({
      type: responseType,
      payload: {
        requestId: request.requestId,
        schedule: null,
        error: null,
      },
    }),
  );
}

const clients: DaemonClient[] = [];

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("workspace topics and todos", () => {
  const workspaceId = "workspace-1";
  const mainAgentId = "agent-1";
  const topicKey = "topic-1";
  const todoId = "todo-1";
  const scope = { workspaceId, mainAgentId };
  const topic = { ...scope, topicKey };
  const todo = { workspaceId, todoId };
  const reply = { ...topic, taskId: "task-1", clientMessageId: "reply-1", text: "Follow up" };
  const decision = {
    ...topic,
    taskId: "task-1",
    clientMessageId: "decision-1",
    resolutionKind: "durable_item",
    durableItemRequestId: "acceptance-1",
    expectedRevision: 2,
    decision: "approve",
    dispatchFollowup: false,
  } satisfies Omit<WorkspaceTopicDecideRequest, "type" | "requestId">;
  const now = "2026-11-26T09:00:00.000Z";
  const anchor: TopicAnchorSummary = {
    ...topic,
    taskId: "task-1",
    rootPromptText: "Original topic prompt",
    createdAt: now,
    updatedAt: now,
  };
  const mark = { ...topic, mode: "read", seq: 5 } as const;
  const confirmation = { ...scope, entryId: "main-output:message:output-1" };
  const upsert = { ...todo, title: "Follow up", dueAt: null };
  const setStatus = { ...todo, expectedRevision: 2, status: "completed" } as const;

  async function connect(features?: Record<string, boolean>) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "workspace-topics-and-todos",
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: features ?? {
        workspaceTopicThreads: true,
        workspaceTopicReadState: true,
        workspaceTopicResolveConfirmation: true,
        workspaceTodos: true,
        workspaceButlerV1: true,
      },
    });
    await connecting;
    return { client, mock };
  }

  test.each([
    {
      operation: "workspace.topic.reply",
      send: (client: DaemonClient) => client.replyWorkspaceTopic(reply),
      input: reply,
      result: { workspaceId, topicKey, routedTo: "main", targetAgentId: mainAgentId, entry: null },
    },
    {
      operation: "workspace.topic.list_entries",
      send: (client: DaemonClient) => client.listWorkspaceTopicEntries(topic),
      input: topic,
      result: { workspaceId, entries: [], anchors: [anchor] },
    },
    {
      operation: "workspace.topic.decide",
      send: (client: DaemonClient) => client.decideWorkspaceTopic(decision),
      input: decision,
      result: {
        workspaceId,
        topicKey,
        durableItem: null,
        task: null,
        routedTo: "none",
        targetAgentId: null,
        entry: null,
      },
    },
    {
      operation: "workspace.topic_read.get_state",
      send: (client: DaemonClient) => client.getWorkspaceTopicReadState(scope),
      input: scope,
      result: { snapshot: null },
    },
    {
      operation: "workspace.topic_read.mark",
      send: (client: DaemonClient) => client.markWorkspaceTopicRead(mark),
      input: mark,
      result: { snapshot: null },
    },
    {
      operation: "workspace.topic_read.mark_all",
      send: (client: DaemonClient) => client.markAllWorkspaceTopicsRead(),
      input: {},
      result: { snapshots: [] },
    },
    {
      operation: "workspace.topic_read.resolve_confirmation",
      send: (client: DaemonClient) => client.resolveWorkspaceTopicConfirmation(confirmation),
      input: confirmation,
      result: { snapshot: null, applied: false },
    },
    {
      operation: "workspace.todo.list",
      send: (client: DaemonClient) => client.listWorkspaceTodos(),
      input: {},
      result: { items: [] },
    },
    {
      operation: "workspace.todo.upsert",
      send: (client: DaemonClient) => client.upsertWorkspaceTodo(upsert),
      input: upsert,
      result: { item: null },
    },
    {
      operation: "workspace.todo.set_status",
      send: (client: DaemonClient) => client.setWorkspaceTodoStatus(setStatus),
      input: setStatus,
      result: { item: null },
    },
    {
      operation: "workspace.todo.delete",
      send: (client: DaemonClient) => client.deleteWorkspaceTodo(todo),
      input: todo,
      result: { todoId, deleted: true },
    },
  ])("serializes and correlates $operation", async ({ operation, send, input, result }) => {
    const { client, mock } = await connect();
    const pending = send(client);
    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: `${operation}.request`,
      ...input,
      requestId: expect.any(String),
    });
    const type = `${operation}.response`;
    const payload = { requestId: request.requestId, ...result, error: null };
    mock.triggerMessage(wrapSessionMessage({ type, payload: { ...payload, requestId: "other" } }));
    mock.triggerMessage(wrapSessionMessage({ type, payload }));
    await expect(pending).resolves.toEqual(payload);
  });

  test.each([undefined, false])(
    "rejects topic decisions without sending when workspaceButlerV1=%s",
    async (workspaceButlerV1) => {
      const features = { workspaceTopicThreads: true };
      const { client, mock } = await connect(
        workspaceButlerV1 === undefined ? features : { ...features, workspaceButlerV1 },
      );
      await expect(client.decideWorkspaceTopic(decision)).rejects.toThrow(
        "Update the host to use workspaceButlerV1.",
      );
      expect(mock.sent).toHaveLength(0);
    },
  );

  test("uses the latest workspace butler flag from a server_info update", async () => {
    const { client, mock } = await connect({ workspaceButlerV1: true });
    const info = client.getLastServerInfoMessage();
    expect(info?.features?.workspaceButlerV1).toBe(true);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: { ...info, features: { workspaceButlerV1: false } },
      }),
    );
    expect(client.getLastServerInfoMessage()?.features?.workspaceButlerV1).toBe(false);
    await expect(client.decideWorkspaceTopic(decision)).rejects.toThrow(
      "Update the host to use workspaceButlerV1.",
    );
    expect(mock.sent).toHaveLength(0);
  });

  test("correlates out-of-order topic decisions across pushes and listener removal", async () => {
    const { client, mock } = await connect();
    const removed = vi.fn();
    const remaining = vi.fn();
    const unsubscribe = client.onWorkspaceTopicAnchorUpdated(removed);
    client.onWorkspaceTopicAnchorUpdated(remaining);
    const first = client.decideWorkspaceTopic(decision);
    const second = client.decideWorkspaceTopic({ ...decision, clientMessageId: "decision-2" });
    const firstId = parseSentFrame(mock.sent[0]).requestId;
    const secondId = parseSentFrame(mock.sent[1]).requestId;
    expect(firstId).not.toBe(secondId);

    const push = { type: "workspace.topic.anchor.updated", payload: { ...scope, anchor } };
    mock.triggerMessage(wrapSessionMessage(push));
    unsubscribe();

    const response = {
      type: "workspace.topic.decide.response",
      payload: {
        requestId: secondId,
        workspaceId,
        topicKey,
        durableItem: null,
        task: null,
        routedTo: "none",
        targetAgentId: null,
        entry: null,
        error: null,
      },
    };
    mock.triggerMessage(wrapSessionMessage(response));
    mock.triggerMessage(wrapSessionMessage(push));
    const firstPayload = { ...response.payload, requestId: firstId, error: "Revision changed." };
    mock.triggerMessage(wrapSessionMessage({ ...response, payload: firstPayload }));

    await expect(Promise.all([first, second])).resolves.toEqual([firstPayload, response.payload]);
    expect(removed.mock.calls).toEqual([[push.payload]]);
    expect(remaining.mock.calls).toEqual([[push.payload], [push.payload]]);
  });

  test("sends the observed blocking question generation and returns the newest task on conflict", async () => {
    const { client, mock } = await connect();
    const expectedBlockingQuestionGeneration = "7e36bce6-a062-45cf-97f2-20de0c6591ad";
    const answer = {
      ...topic,
      clientMessageId: "answer-1",
      resolutionKind: "task_blocking_question",
      expectedBlockingQuestionGeneration,
      note: "Friday",
    } as const;
    const pending = client.decideWorkspaceTopic(answer);
    const sent = parseSentFrame(mock.sent[0]);
    expect(sent).toEqual({
      ...answer,
      type: "workspace.topic.decide.request",
      requestId: expect.any(String),
    });
    const payload = {
      requestId: sent.requestId,
      workspaceId,
      topicKey,
      durableItem: null,
      task: {
        taskId: "task-1",
        title: "Schedule",
        status: "awaiting_decision",
        tier: "T1",
        participants: [],
        createdAt: now,
        updatedAt: now,
        blockingQuestion: "Which owner?",
        blockingQuestionGeneration: "31952c69-ce68-49f4-87a6-b36647a83eca",
      },
      routedTo: "none",
      targetAgentId: null,
      entry: null,
      accepted: false,
      error: "The blocking question changed.",
      errorCode: "stale_blocking_question",
    };
    mock.triggerMessage(wrapSessionMessage({ type: "workspace.topic.decide.response", payload }));
    await expect(pending).resolves.toEqual(payload);
  });

  test.each([undefined, false, true])(
    "negotiates the reply preview with workspaceButlerV1=%s",
    async (workspaceButlerV1) => {
      const features = { workspaceTopicThreads: true };
      const { client, mock } = await connect(
        workspaceButlerV1 === undefined ? features : { ...features, workspaceButlerV1 },
      );
      const rootPromptPreview = anchor.rootPromptText;
      const pending = client.replyWorkspaceTopic({ ...reply, rootPromptPreview });
      const request = parseSentFrame(mock.sent[0]);
      expect(request).toEqual({
        ...reply,
        type: "workspace.topic.reply.request",
        requestId: expect.any(String),
        ...(workspaceButlerV1 === true ? { rootPromptPreview } : {}),
      });
      const payload = {
        requestId: request.requestId,
        workspaceId,
        topicKey,
        routedTo: "main",
        targetAgentId: mainAgentId,
        entry: null,
        error: null,
      };
      mock.triggerMessage(wrapSessionMessage({ type: "workspace.topic.reply.response", payload }));
      await expect(pending).resolves.toEqual(payload);
    },
  );

  test("only sends retry IDs after the host advertises retry support", async () => {
    const older = await connect({ workspaceTopicThreads: true });
    expect(() =>
      older.client.replyWorkspaceTopic({ ...reply, retryOfEntryId: "original" }),
    ).toThrow("Update the host to use workspaceTopicReplyRetry.");
    expect(older.mock.sent).toHaveLength(0);

    const { client, mock } = await connect({
      workspaceTopicThreads: true,
      workspaceTopicReplyRetry: true,
    });
    const pending = client.replyWorkspaceTopic({ ...reply, retryOfEntryId: "original" });
    const sent = parseSentFrame(mock.sent[0]);
    expect(sent).toMatchObject({
      ...reply,
      type: "workspace.topic.reply.request",
      retryOfEntryId: "original",
    });
    const payload = {
      requestId: sent.requestId,
      workspaceId,
      topicKey,
      routedTo: "main" as const,
      targetAgentId: mainAgentId,
      entry: null,
      error: null,
    };
    mock.triggerMessage(wrapSessionMessage({ type: "workspace.topic.reply.response", payload }));
    await expect(pending).resolves.toEqual(payload);
  });

  test("passes through an older host's list response without anchors", async () => {
    const { client, mock } = await connect({ workspaceTopicThreads: true });
    const pending = client.listWorkspaceTopicEntries(topic);
    const request = parseSentFrame(mock.sent[0]);
    const payload = { requestId: request.requestId, workspaceId, entries: [], error: null };
    mock.triggerMessage(
      wrapSessionMessage({ type: "workspace.topic.list_entries.response", payload }),
    );
    await expect(pending).resolves.toEqual(payload);
  });

  test("still requires the thread capability to send a reply preview", async () => {
    const { client, mock } = await connect({ workspaceButlerV1: true });
    expect(() =>
      client.replyWorkspaceTopic({ ...reply, rootPromptPreview: anchor.rootPromptText }),
    ).toThrow("Update the host to use workspaceTopicThreads.");
    expect(mock.sent).toHaveLength(0);
  });

  test.each([undefined, "task-1"])("flushes the agent inbox with task %s", async (taskId) => {
    const { client, mock } = await connect({ subagentInbox: true });
    const pending =
      taskId === undefined
        ? client.flushAgentInbox(mainAgentId)
        : client.flushAgentInbox(mainAgentId, { taskId });
    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: "agent.inbox.flush.request",
      agentId: mainAgentId,
      requestId: expect.any(String),
      ...(taskId === undefined ? {} : { taskId }),
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent.inbox.flush.response",
        payload: { requestId: request.requestId, agentId: mainAgentId, success: true, error: null },
      }),
    );
    await expect(pending).resolves.toBeUndefined();
  });

  test.each([
    {
      feature: "workspaceTopicThreads",
      send: (client: DaemonClient) => client.listWorkspaceTopicEntries(topic),
    },
    {
      feature: "workspaceTopicReadState",
      send: (client: DaemonClient) => client.getWorkspaceTopicReadState(scope),
    },
    {
      feature: "workspaceTodos",
      send: (client: DaemonClient) => client.listWorkspaceTodos(),
    },
  ])("gates $feature RPCs on the host feature", async ({ feature, send }) => {
    const { client, mock } = await connect({});
    await expect(Promise.resolve().then(() => send(client))).rejects.toThrow(
      `Update the host to use ${feature}.`,
    );
    expect(mock.sent).toHaveLength(0);
  });

  test("gates confirmation resolution on its own host feature", async () => {
    const { client, mock } = await connect({
      workspaceTopicReadState: true,
      workspaceTopicReadEntries: true,
    });
    expect(() => client.resolveWorkspaceTopicConfirmation(confirmation)).toThrow(
      "Update the host to use workspaceTopicResolveConfirmation.",
    );
    expect(mock.sent).toHaveLength(0);
  });

  test("dispatches topic and todo event payloads until unsubscribed", async () => {
    const { client, mock } = await connect();
    const entry = {
      ...topic,
      entryId: "entry-1",
      role: "agent_reply",
      routedAgentId: mainAgentId,
      text: "Done",
      status: "completed",
      seq: 5,
      createdAt: now,
      updatedAt: now,
    };
    const snapshot = {
      ...scope,
      watermarkEpoch: null,
      watermarkSeq: 5,
      watermarkTimestampMs: Date.parse(now),
      topics: [],
      revision: 1,
    };
    const item = {
      ...todo,
      title: upsert.title,
      status: "pending",
      checklist: [],
      dueAt: now,
      remindBeforeMinutes: null,
      snoozedUntil: null,
      lastDueNotifiedAt: now,
      source: null,
      assignedAgentId: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    const threadUpdated = vi.fn();
    const readUpdated = vi.fn();
    const todoUpdated = vi.fn();
    const todoDue = vi.fn();
    const events = [
      {
        message: { type: "workspace.topic.thread.updated", payload: { ...scope, entry } },
        handler: threadUpdated,
        unsubscribe: client.onWorkspaceTopicThreadUpdated(threadUpdated),
      },
      {
        message: { type: "workspace.topic_read.updated", payload: { snapshot } },
        handler: readUpdated,
        unsubscribe: client.onWorkspaceTopicReadUpdated(readUpdated),
      },
      {
        message: { type: "workspace.todo.updated", payload: { workspaceId, item } },
        handler: todoUpdated,
        unsubscribe: client.onWorkspaceTodoUpdated(todoUpdated),
      },
      {
        message: {
          type: "workspace.todo.due_triggered",
          payload: { workspaceId, kind: "due", item, shouldNotify: true },
        },
        handler: todoDue,
        unsubscribe: client.onWorkspaceTodoDueTriggered(todoDue),
      },
    ];
    for (const { message } of events) mock.triggerMessage(wrapSessionMessage(message));
    for (const { message, handler, unsubscribe } of events) {
      unsubscribe();
      mock.triggerMessage(wrapSessionMessage(message));
      expect(handler.mock.calls).toEqual([[message.payload]]);
    }
  });

  test("dispatches butler event payloads until unsubscribed", async () => {
    const { client, mock } = await connect({ workspaceButlerV1: true });
    const task = {
      taskId: "task-1",
      title: "Update client",
      status: "in_progress",
      tier: "T1",
      participants: [],
      touchedFiles: ["packages/client/src/index.ts"],
      createdAt: now,
      updatedAt: now,
    };
    const item = {
      workspaceId,
      requestId: decision.durableItemRequestId,
      sourceAgentId: mainAgentId,
      sourceTurnId: "turn-1",
      kind: "acceptance",
      title: "Verify results",
      status: "pending",
      evidence: [],
      revision: 2,
      createdAt: now,
      topicKey,
    };
    const anchorUpdated = vi.fn();
    const tasksUpdated = vi.fn();
    const durableItemUpdated = vi.fn();
    const events = [
      {
        message: { type: "workspace.topic.anchor.updated", payload: { ...scope, anchor } },
        handler: anchorUpdated,
        unsubscribe: client.onWorkspaceTopicAnchorUpdated(anchorUpdated),
      },
      {
        message: { type: "workspace.tasks.updated", payload: { workspaceId, tasks: [task] } },
        handler: tasksUpdated,
        unsubscribe: client.onWorkspaceTasksUpdated(tasksUpdated),
      },
      {
        message: { type: "workspace.durable_item.updated", payload: { workspaceId, item } },
        handler: durableItemUpdated,
        unsubscribe: client.onWorkspaceDurableItemUpdated(durableItemUpdated),
      },
    ];
    expect(mock.sent).toHaveLength(0);
    for (const { message } of events) mock.triggerMessage(wrapSessionMessage(message));
    for (const { message, handler, unsubscribe } of events) {
      unsubscribe();
      mock.triggerMessage(wrapSessionMessage(message));
      expect(handler.mock.calls).toEqual([[message.payload]]);
    }
    expect(mock.sent).toHaveLength(0);
  });
});

test.each([undefined, true])(
  "idle archive uses the wire guard only on a supported host (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "idle-archive",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { agentIdleArchiveV1: supported } });
    await connecting;

    const before = mock.sent.length;
    await expect(client.archiveAgent("agent-1", undefined, { onlyIfIdle: true })).rejects.toThrow(
      "Idle archive requires a workspace ID.",
    );
    expect(mock.sent).toHaveLength(before);

    if (!supported) {
      await expect(
        client.archiveAgent("agent-1", "workspace-1", { onlyIfIdle: true }),
      ).rejects.toThrow("Update the host");
      expect(mock.sent).toHaveLength(before);
    }

    const result = supported
      ? client.archiveAgent("agent-1", "workspace-1", { onlyIfIdle: true })
      : client.archiveAgent("agent-1", "workspace-1");
    const request = parseSentFrame(mock.sent.at(-1));
    expect(request).toEqual({
      type: "archive_agent_request",
      agentId: "agent-1",
      expectedWorkspaceId: "workspace-1",
      requestId: expect.any(String),
      ...(supported ? { onlyIfIdle: true } : {}),
    });
    const archivedAt = "2026-11-24T00:00:00Z";
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_archived",
        payload: { requestId: request.requestId, agentId: "agent-1", archivedAt },
      }),
    );
    await expect(result).resolves.toEqual({ archivedAt });
  },
);

test("durable item decisions correlate by RPC ID while preserving the item ID", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "durable-item",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { workspaceDurableItemsV1: true } });
  await connecting;

  const options = {
    workspaceId: "workspace-1",
    durableItemRequestId: "item-1",
    expectedRevision: 4,
    decision: "approve",
  } as const;
  const first = client.decideWorkspaceDurableItem({ ...options, requestId: "call-1" });
  expect(parseSentFrame(mock.sent.at(-1))).toEqual({
    type: "workspace.durable_item.decide.request",
    ...options,
    requestId: "call-1",
  });
  const second = client.decideWorkspaceDurableItem({ ...options, requestId: "call-2" });
  const conflict = {
    workspaceId: options.workspaceId,
    durableItemRequestId: options.durableItemRequestId,
    requestId: "call-2",
    item: null,
    error: "Evidence changed",
    errorCode: "DURABLE_ITEM_STALE_EVIDENCE",
  };
  mock.triggerMessage(
    wrapSessionMessage({ type: "workspace.durable_item.decide.response", payload: conflict }),
  );
  const accepted = {
    ...conflict,
    requestId: "call-1",
    error: null,
    errorCode: undefined,
    item: {
      workspaceId: options.workspaceId,
      requestId: options.durableItemRequestId,
      sourceAgentId: "main-1",
      sourceTurnId: "turn-1",
      kind: "decision",
      title: "Proceed?",
      status: "decided",
      decision: "approve",
      revision: 5,
      createdAt: "2026-11-24T00:00:00Z",
      decidedAt: "2026-11-24T01:00:00Z",
      evidence: [],
    },
  };
  mock.triggerMessage(
    wrapSessionMessage({ type: "workspace.durable_item.decide.response", payload: accepted }),
  );
  await expect(first).resolves.toMatchObject({ requestId: "call-1", item: accepted.item });
  await expect(second).resolves.toEqual(conflict);
});

test("Git workbench methods require the advertised feature and count patch bytes", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "git-workbench",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { checkoutGitStagingV1: true } });
  await connecting;

  const sentBefore = mock.sent.length;
  await expect(client.checkoutGitLogQuery({ cwd: "/repo", repoRoots: ["/repo"] })).rejects.toThrow(
    "Update the host",
  );
  await expect(
    client.checkoutGitStageApply({
      cwd: "/repo",
      targetRepoRoot: "/repo",
      scope: "hunk",
      patch: "变".repeat(200_000),
    }),
  ).rejects.toThrow("512 KiB");
  await expect(
    client.createWorkspace({
      source: { kind: "directory", path: "/repo" },
      title: "Topic",
      topic: {},
    }),
  ).rejects.toThrow("Update the host");
  expect(mock.sent).toHaveLength(sentBefore);

  const result = client.checkoutGitStageApply({
    cwd: "/repo",
    targetRepoRoot: "/repo",
    requestId: "stage-1",
    scope: "paths",
    paths: ["boot.ts"],
  });
  expect(parseSentFrame(mock.sent.at(-1))).toEqual({
    type: "checkout.git.stage.apply.request",
    requestId: "stage-1",
    cwd: "/repo",
    targetRepoRoot: "/repo",
    scope: "paths",
    paths: ["boot.ts"],
  });
  const payload = {
    cwd: "/repo",
    repoRoot: "/repo",
    requestId: "stage-1",
    success: true,
    error: null,
  };
  mock.triggerMessage(wrapSessionMessage({ type: "checkout.git.stage.apply.response", payload }));
  await expect(result).resolves.toEqual(payload);
});

test("Git workbench sends the inspected conflict and rebase identifiers unchanged", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "git-workbench-snapshots",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { checkoutGitRebaseV1: true } });
  await connecting;

  const target = { cwd: "/repo", targetRepoRoot: "/repo" };
  const result = { cwd: "/repo", repoRoot: "/repo" };
  const resolveOptions = { ...target, path: "boot.ts", strategy: "ours", hunkIndex: 0 } as const;
  const actOptions = { ...target, action: "continue" } as const;
  const sentBefore = mock.sent.length;
  await expect(
    // @ts-expect-error Simulate a caller without the required conflict fingerprint.
    client.checkoutGitConflictResolve(resolveOptions),
  ).rejects.toThrow("expectedConflictFingerprint");
  await expect(
    // @ts-expect-error Simulate a caller without the required rebase ID.
    client.checkoutGitRebaseAct(actOptions),
  ).rejects.toThrow("expectedRebaseId");
  expect(mock.sent).toHaveLength(sentBefore);

  const inspect = client.checkoutGitConflictInspect({ ...target, requestId: "inspect-1" });
  const fingerprint = "snapshot:v1/a+=";
  mock.triggerMessage(
    wrapSessionMessage({
      type: "checkout.git.conflict.inspect.response",
      payload: {
        ...result,
        requestId: "inspect-1",
        error: null,
        conflicts: [
          {
            path: "boot.ts",
            status: "UU",
            conflictFingerprint: fingerprint,
            base: null,
            ours: null,
            theirs: null,
            hunks: [],
          },
        ],
      },
    }),
  );
  const {
    conflicts: [file],
  } = await inspect;
  const resolve = client.checkoutGitConflictResolve({
    ...resolveOptions,
    expectedConflictFingerprint: file!.conflictFingerprint,
    requestId: "resolve-1",
  });
  expect(parseSentFrame(mock.sent.at(-1))).toMatchObject({
    type: "checkout.git.conflict.resolve.request",
    hunkIndex: 0,
    expectedConflictFingerprint: fingerprint,
  });
  const staleConflict = {
    ...result,
    requestId: "resolve-1",
    success: false,
    error: "Conflict changed",
    errorCode: "STALE_CONFLICT_SNAPSHOT",
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "checkout.git.conflict.resolve.response",
      payload: staleConflict,
    }),
  );
  await expect(resolve).resolves.toEqual(staleConflict);

  const execute = client.checkoutGitRebaseExecute({
    ...target,
    ontoRef: "main",
    expectedHeadSha: "a".repeat(40),
    requestId: "execute-1",
    steps: [{ type: "pick", sha: "b".repeat(40) }],
  });
  const originalRebaseId = "rebase:v1/b+=";
  mock.triggerMessage(
    wrapSessionMessage({
      type: "checkout.git.rebase.execute.response",
      payload: {
        ...result,
        requestId: "execute-1",
        success: true,
        error: null,
        rebaseId: originalRebaseId,
      },
    }),
  );
  const { rebaseId } = await execute;
  if (!rebaseId) throw new Error("Expected the new rebase ID");
  const act = client.checkoutGitRebaseAct({
    ...actOptions,
    expectedRebaseId: rebaseId,
    requestId: "act-1",
  });
  expect(parseSentFrame(mock.sent.at(-1))).toMatchObject({
    type: "checkout.git.rebase.act.request",
    expectedRebaseId: originalRebaseId,
  });
  const staleRebase = {
    ...result,
    requestId: "act-1",
    success: false,
    rebaseId: "rebase-2",
    error: "Rebase changed",
    errorCode: "STALE_REBASE_INSTANCE",
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "checkout.git.rebase.act.response",
      payload: staleRebase,
    }),
  );
  await expect(act).resolves.toEqual(staleRebase);
});

test("workspace deferral sends correlated writes and preserves recovery conflicts", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "deferral-unit",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { workspaceDeferral: true } });
  await connecting;

  const snoozedUntil = "2030-01-01T01:00:00.000Z";
  const workspace = client.setWorkspaceDeferral({
    workspaceId: "workspace",
    action: "snooze",
    snoozedUntil,
  });
  const workspaceRequest = parseSentFrame(mock.sent.at(-1));
  expect(workspaceRequest).toEqual({
    type: "workspace.deferral.set.request",
    requestId: expect.any(String),
    workspaceId: "workspace",
    action: "snooze",
    snoozedUntil,
  });
  const recovery = client.setAgentLimitRecovery({
    workspaceId: "workspace",
    agentId: "agent",
    turnId: "failed-turn",
    action: "continue",
  });
  const recoveryRequest = parseSentFrame(mock.sent.at(-1));
  expect(recoveryRequest).toEqual({
    type: "agent.limit.recovery.request",
    requestId: expect.any(String),
    workspaceId: "workspace",
    agentId: "agent",
    turnId: "failed-turn",
    action: "continue",
  });
  expect(recoveryRequest.requestId).not.toEqual(workspaceRequest.requestId);
  const rejection = expect(recovery).rejects.toThrow("The failed turn changed.");
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.limit.recovery.response",
      payload: {
        requestId: recoveryRequest.requestId,
        success: false,
        error: "The failed turn changed.",
      },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.deferral.set.response",
      payload: { requestId: workspaceRequest.requestId, success: true, error: null },
    }),
  );
  await rejection;
  await expect(workspace).resolves.toBeUndefined();
});

test("workspace deferral and recovery do not send requests to an old host", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "deferral-old-host",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  const sentBefore = mock.sent.length;

  await expect(
    client.setWorkspaceDeferral({ workspaceId: "workspace", action: "restore" }),
  ).rejects.toThrow("Update the host");
  await expect(
    client.setAgentLimitRecovery({
      workspaceId: "workspace",
      agentId: "agent",
      turnId: "turn",
      action: "cancel",
    }),
  ).rejects.toThrow("Update the host");
  expect(mock.sent).toHaveLength(sentBefore);
});

test("traces WebSocket frames, message types, and JSON parse duration", async () => {
  const mock = createMockTransport();
  const recorder = createTraceRecorder();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "trace_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
    trace: recorder.trace,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const response = client.fetchAgents({ requestId: "diagnostic-request", scope: "active" });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fetch_agents_response",
      payload: {
        requestId: "diagnostic-request",
        entries: [],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      },
    }),
  );
  await response;
  const spans = recorder.records.filter((record) => record.phase === "begin");
  expect(spans).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "paseo.ws.frame.inbound",
        args: {
          kind: "text",
          size: expect.any(String),
          sizeUnit: "utf16-code-units",
          connectionAttempt: "1",
        },
      }),
      expect.objectContaining({ name: "paseo.ws.json.parse" }),
      expect.objectContaining({ name: "paseo.ws.validate" }),
      expect.objectContaining({
        name: "paseo.ws.message.outbound",
        args: {
          envelopeType: "session",
          messageType: "fetch_agents_request",
          requestId: "diagnostic-request",
          connectionAttempt: "1",
        },
      }),
      expect.objectContaining({
        name: "paseo.ws.message.inbound",
        args: {
          envelopeType: "session",
          messageType: "fetch_agents_response",
          requestId: "diagnostic-request",
          connectionAttempt: "1",
        },
      }),
      expect.objectContaining({
        name: "paseo.ws.dispatch",
        args: {
          messageType: "fetch_agents_response",
          requestId: "diagnostic-request",
          connectionAttempt: "1",
        },
      }),
    ]),
  );
  const stack: string[] = [];
  const parentage: [string, string | undefined][] = [];
  for (const record of recorder.records) {
    if (record.phase === "begin") {
      parentage.push([record.name, stack.at(-1)]);
      stack.push(record.name);
    } else {
      expect(stack.length).toBeGreaterThan(0);
      stack.pop();
    }
  }
  expect(stack).toEqual([]);
  expect(parentage).toContainEqual(["paseo.ws.frame.outbound", "paseo.ws.message.outbound"]);
  expect(parentage).toContainEqual(["paseo.ws.dispatch", "paseo.ws.frame.inbound"]);
  expect(JSON.stringify(recorder.records)).not.toContain("trace_unit_test");
});

test("does not infer browser automation capabilities from Electron runtime", async () => {
  vi.stubGlobal("navigator", {
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Paseo/0.1.89 Chrome/146 Electron/41.2.0 Safari/537.36",
  });
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "electron_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const hello = z
    .object({
      type: z.literal("hello"),
      capabilities: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(hello.capabilities[CLIENT_CAPS.browserHost]).toBeUndefined();
  expect(hello.capabilities[CLIENT_CAPS.selectiveAgentTimeline]).toBe(true);
});

test("advertises consumer-provided browser automation capabilities", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "browser_capability_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
    capabilities: {
      [CLIENT_CAPS.browserHost]: {
        supportedCommands: [...BROWSER_AUTOMATION_COMMAND_NAMES],
        hostKind: "desktop app",
      },
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const hello = z
    .object({
      type: z.literal("hello"),
      capabilities: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(hello.capabilities[CLIENT_CAPS.browserHost]).toEqual({
    supportedCommands: [...BROWSER_AUTOMATION_COMMAND_NAMES],
    hostKind: "desktop app",
  });
});

test("pushes explicit parent reports only after capability negotiation", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "parent-report-push",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({
    features: {
      agentExplicitParentReports: true,
      agentDirectParentQueuedDelivery: true,
    },
  });
  await connected;

  const pushing = client.pushAgentFinishReport("child", "parent", {
    id: "report-1",
    title: "Task",
    prompt: "Report to parent (completed):\n\nDone",
    event: "finished",
    parentReportStatus: "completed",
  });
  await expect.poll(() => mock.sent.length).toBe(1);
  const request = parseSentFrame(mock.sent.at(-1));
  expect(request).toMatchObject({
    type: "agent.finish_reports.push.request",
    childAgentId: "child",
    parentAgentId: "parent",
    report: { id: "report-1", parentReportStatus: "completed" },
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.finish_reports.push.response",
      payload: { requestId: request.requestId, accepted: true, error: null },
    }),
  );
  await expect(pushing).resolves.toEqual({ accepted: true, error: null });
});

test("answers a parent report confirmation through the authenticated client route", async () => {
  const mock = createMockTransport();
  const confirm = vi.fn(async () => ({ accepted: true, error: null }));
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "parent-report-confirm",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
    onAgentFinishReportConfirm: confirm,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({
    features: {
      agentExplicitParentReports: true,
      agentDirectParentQueuedDelivery: true,
    },
  });
  await connected;

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.finish_reports.confirm.request",
      requestId: "confirm-1",
      childAgentId: "child",
      parentAgentId: "parent",
      parentServerId: "parent-host",
      reportId: "report-1",
    }),
  );
  await expect.poll(() => confirm).toHaveBeenCalledTimes(1);
  expect(parseSentFrame(mock.sent.at(-1))).toEqual({
    type: "agent.finish_reports.confirm.response",
    payload: {
      requestId: "confirm-1",
      childAgentId: "child",
      parentAgentId: "parent",
      reportId: "report-1",
      accepted: true,
      error: null,
    },
  });
});

test.each([
  { receipts: false, structured: false },
  { receipts: true, structured: false },
  { receipts: false, structured: true },
  { receipts: true, structured: true },
])(
  "legacy creation preserves the original payload with receipts=$receipts, structured=$structured",
  async ({ receipts, structured }) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "receipt-gate",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { agentRequestReceipts: receipts } });
    await connecting;
    const input: CreateAgentRequestOptions = {
      config: {
        provider: "codex",
        cwd: "/project",
        title: "Explicit title",
        model: "gpt-5",
        modeId: "full-access",
      },
      workspaceId: "workspace",
      callerAgentId: "parent",
      env: { CREATION_CONTEXT: "preserved" },
      labels: { source: "test" },
      idempotencyKey: "creation",
      clientMessageId: "first-message",
      initialPrompt: "Start this agent",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
      attachments: [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 123,
          title: "Review this PR",
          url: "https://github.com/getpaseo/paseo/pull/123",
        },
      ],
      ...(structured ? { outputSchema: { type: "object" } } : {}),
    };
    const created = client.createAgent(input);
    void created.catch(() => {});
    const duplicate = client.createAgent(input);
    void duplicate.catch(() => {});
    expect(transport.sent).toHaveLength(1);
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "create_agent_request",
      config: input.config,
      workspaceId: input.workspaceId,
      callerAgentId: input.callerAgentId,
      env: input.env,
      labels: input.labels,
      clientMessageId: input.clientMessageId,
      initialPrompt: input.initialPrompt,
      images: input.images,
      attachments: input.attachments,
      ...(structured ? { outputSchema: input.outputSchema } : {}),
    });
    expect(request).not.toHaveProperty("idempotencyKey");
    transport.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: request.requestId,
          error: "Provider failed",
        },
      }),
    );
    await expect(created).rejects.toThrow("Provider failed");
    await expect(duplicate).rejects.toThrow("Provider failed");
  },
);

test.each([false, true])(
  "legacy workspace creation preserves availability with receipt support=%s",
  async (receipts) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "legacy-workspace",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { workspaceRequestReceipts: receipts } });
    await connecting;
    const input = {
      source: { kind: "directory" as const, path: "/project" },
      idempotencyKey: "workspace",
    };
    const created = client.createWorkspace(input);
    void created.catch(() => {});
    const duplicate = client.createWorkspace(input);
    void duplicate.catch(() => {});
    expect(transport.sent).toHaveLength(1);
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({ type: "workspace.create.request", source: input.source });
    expect(request.idempotencyKey).toBe(receipts ? input.idempotencyKey : undefined);
    transport.triggerMessage(
      wrapSessionMessage({
        type: "workspace.create.response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: "Directory unavailable",
          setupTerminalId: null,
        },
      }),
    );
    await expect(created).resolves.toMatchObject({ error: "Directory unavailable" });
    await expect(duplicate).resolves.toMatchObject({ error: "Directory unavailable" });
  },
);

test("rejects workspace summary and filtered history before sending to older hosts", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "workspace-summary-old-host",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  transport.triggerOpen({ features: {} });
  await connecting;
  await expect(client.summarizeWorkspaceAgents({ workspaceId: "workspace" })).rejects.toThrow(
    "Update the host to summarize workspace sessions.",
  );
  await expect(client.fetchAgentHistory({ filter: { workspaceIds: [] } })).rejects.toThrow(
    "Update the host to filter agent history by workspace.",
  );
  expect(transport.sent).toEqual([]);
});

test.each(["agent", "workspace"] as const)(
  "a lost legacy %s response is not automatically replayed on reconnect",
  async (kind) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "legacy-disconnect",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: {} });
    await connecting;
    const creation =
      kind === "agent"
        ? client.createAgent({
            provider: "codex",
            cwd: "/project",
            initialPrompt: "Start once",
            idempotencyKey: "intent",
          })
        : client.createWorkspace({
            source: { kind: "directory", path: "/project" },
            idempotencyKey: "intent",
          });
    void creation.catch(() => {});
    expect(transport.sent).toHaveLength(1);
    transport.triggerClose({ code: 1006, reason: "Connection lost after dispatch" });
    await expect(creation).rejects.toThrow();
    const reconnecting = client.connect();
    transport.triggerOpen({ features: {} });
    await reconnecting;
    expect(transport.sent).toEqual([]);
  },
);

test("Hub management requires daemon support before dispatching requests", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "hub_feature_gate_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;

  await expect(client.getHubStatus()).rejects.toThrow(
    "Update the host to use Hub relationship management.",
  );
  expect(mock.sent).toEqual([]);
});

test("timeline observation consumes broadcasts from a host without selective delivery", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "timeline_legacy",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: {} });
  await connecting;
  const observation = client.observeTimeline(["agent"]);
  await expect(observation.ready).resolves.toMatchObject({ agentIds: ["agent"] });
  const updates: unknown[] = [];
  observation.subscribe({ snapshot: () => {}, update: (message) => updates.push(message) });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent",
        timestamp: "2026-09-11T00:00:00Z",
        event: { type: "turn_completed", provider: "codex" },
      },
    }),
  );
  expect(updates).toEqual([expect.objectContaining({ type: "agent_stream" })]);
  await observation.release();
  expect(mock.sent).toEqual([]);
});

test("normalizes legacy and dedicated agent attention notifications", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "attention_normalization",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connect = client.connect();
  mock.triggerOpen();
  await connect;
  const notifications: unknown[] = [];
  client.onAgentAttentionRequired((notification) => notifications.push(notification));
  const payload = {
    agentId: "agent-a",
    reason: "finished",
    timestamp: "2026-07-12T00:00:00.000Z",
    shouldNotify: true,
  } as const;

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: payload.agentId,
        timestamp: payload.timestamp,
        event: { type: "attention_required", provider: "codex", ...payload },
      },
    }),
  );
  mock.triggerMessage(wrapSessionMessage({ type: "agent_attention_required", payload }));

  expect(notifications).toEqual([payload, payload]);
});

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

type PongMode = { kind: "answer"; delayMs: number } | { kind: "silent" };

class FakeDaemon {
  private onMessage: (data: unknown) => void = () => {};
  private onOpen: () => void = () => {};
  private onClose: (event?: unknown) => void = () => {};
  private onError: (event?: unknown) => void = () => {};
  private pongMode: PongMode = { kind: "answer", delayMs: 0 };
  private withheldPongs = 0;
  private pingsSentAt: number[] = [];
  private closeEvents: Array<{ code?: number; reason?: string }> = [];

  readonly transport: DaemonTransport = {
    send: (data) => {
      if (typeof data !== "string") {
        return;
      }
      const frame = JSON.parse(data) as {
        type?: string;
        message?: { type?: string; requestId: string; clientSentAt: number };
      };
      const sessionPing =
        frame.type === "session" && frame.message?.type === "ping" ? frame.message : null;
      if (frame.type !== "ping" && !sessionPing) {
        return;
      }
      this.pingsSentAt.push(performance.now());
      if (this.withheldPongs > 0) {
        this.withheldPongs -= 1;
        return;
      }
      if (this.pongMode.kind === "silent") {
        return;
      }
      const pong = sessionPing
        ? wrapSessionMessage({
            type: "pong",
            payload: { ...sessionPing, serverReceivedAt: Date.now(), serverSentAt: Date.now() },
          })
        : JSON.stringify({ type: "pong" });
      if (this.pongMode.delayMs === 0) {
        this.onMessage(pong);
        return;
      }
      setTimeout(() => {
        this.onMessage(pong);
      }, this.pongMode.delayMs);
    },
    close: (code?: number, reason?: string) => {
      this.closeEvents.push({ code, reason });
    },
    onMessage: (handler) => {
      this.onMessage = (data) => handler(data, typeof data !== "string");
      return () => {};
    },
    onOpen: (handler) => {
      this.onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      this.onClose = handler;
      return () => {};
    },
    onError: (handler) => {
      this.onError = handler;
      return () => {};
    },
  };

  finishTransfer(): void {
    // Four MiB of JSON whitespace precedes this valid application message.
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_heartbeat_test",
            hostname: null,
            version: null,
            features: { binaryChunkingV1: true },
          },
        },
      }),
    );
    const frame = new Uint8Array(bytes.length + 4);
    frame.set([0x31, 1, 0, 2]);
    frame.set(bytes, 4);
    this.onMessage(frame);
    this.onMessage(JSON.stringify({ type: "pong" }));
    this.daemonAnswersPingsAfter("fast");
  }

  receiveChunk(start: boolean): void {
    const frame = new Uint8Array(1024 * 1024 + 4);
    frame.set([0x31, 1, 0, start ? 1 : 0]);
    frame.fill(32, 4);
    this.onMessage(frame);
  }

  openConnection(): void {
    this.onOpen();
    this.onMessage(
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_heartbeat_test",
            features: { binaryChunkingV1: true },
            hostname: null,
            version: null,
          },
        },
      }),
    );
  }

  daemonAnswersPingsAfter(delay: "fast" | `${number}s`): void {
    this.pongMode = {
      kind: "answer",
      delayMs: delay === "fast" ? 0 : Number.parseFloat(delay) * 1000,
    };
  }

  daemonGoesSilent(): void {
    this.pongMode = { kind: "silent" };
  }

  daemonWithholdsNextPongThenAnswersFast(): void {
    this.withheldPongs += 1;
    this.daemonAnswersPingsAfter("fast");
  }

  daemonClosesWith(reason: string): void {
    this.onClose({ reason });
  }

  daemonSendsPong(): void {
    this.onMessage(JSON.stringify({ type: "pong" }));
  }

  triggerError(event?: unknown): void {
    this.onError(event);
  }

  pingTimestamps(): string[] {
    return this.pingsSentAt.map((timestamp) => `${timestamp / 1000}s`);
  }

  teardownCount(): number {
    return this.closeEvents.filter((event) => event.reason === "Liveness check timed out").length;
  }

  closesFromClient(): Array<{ code?: number; reason?: string }> {
    return this.closeEvents;
  }
}

class DaemonClientSession {
  private readonly daemon = new FakeDaemon();
  private readonly client: DaemonClient;

  constructor(options: { livenessHeartbeat?: boolean } = {}) {
    this.client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_heartbeat_test",
      logger: noopLogger,
      reconnect: { enabled: false },
      transportFactory: () => this.daemon.transport,
      ...options,
    });
    clients.push(this.client);
  }

  async connect(): Promise<void> {
    const connection = this.client.connect();
    this.daemon.openConnection();
    await connection;
  }

  async advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }

  daemonAnswersPingsAfter(delay: "fast" | `${number}s`): void {
    this.daemon.daemonAnswersPingsAfter(delay);
  }

  daemonGoesSilent(): void {
    this.daemon.daemonGoesSilent();
  }

  daemonWithholdsNextPongThenAnswersFast(): void {
    this.daemon.daemonWithholdsNextPongThenAnswersFast();
  }

  daemonClosesWith(reason: string): void {
    this.daemon.daemonClosesWith(reason);
  }

  pingTimestamps(): string[] {
    return this.daemon.pingTimestamps();
  }

  state(): ReturnType<DaemonClient["getConnectionState"]> {
    return this.client.getConnectionState();
  }

  lastError(): string | null {
    return this.client.lastError;
  }

  teardownCount(): number {
    return this.daemon.teardownCount();
  }

  closesFromClient(): Array<{ code?: number; reason?: string }> {
    return this.daemon.closesFromClient();
  }

  lastLivenessRttMs(): number | null {
    return this.client.getLastLivenessRttMs();
  }

  measureLatency(input: { timeoutMs: number }): Promise<number> {
    return this.client.measureLatency(input);
  }
}

function useHeartbeatClock(): void {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
}

test("dedupes in-flight checkout status requests per agentId", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const p1 = client.getCheckoutStatus("/tmp/project");
  const p2 = client.getCheckoutStatus("/tmp/project");

  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);

  const response = {
    type: "session",
    message: {
      type: "checkout_status_response",
      payload: {
        cwd: "/tmp/project",
        error: null,
        requestId: request.requestId,
        isGit: false,
        isPaseoOwnedWorktree: false,
        repoRoot: null,
        currentBranch: null,
        isDirty: null,
        baseRef: null,
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        hasRemote: false,
        remoteUrl: null,
      },
    },
  };

  mock.triggerMessage(JSON.stringify(response));
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toMatchObject({
    cwd: "/tmp/project",
    requestId: request.requestId,
    isGit: false,
  });
  expect(r2).toMatchObject({
    cwd: "/tmp/project",
    requestId: request.requestId,
    isGit: false,
  });

  // After completion, a new call should issue a new request.
  const p3 = client.getCheckoutStatus("/tmp/project");
  expect(mock.sent).toHaveLength(2);

  const request2 = parseSentFrame(mock.sent[1]);

  mock.triggerMessage(
    JSON.stringify({
      ...response,
      message: {
        ...response.message,
        payload: { ...response.message.payload, requestId: request2.requestId },
      },
    }),
  );

  await expect(p3).resolves.toMatchObject({
    cwd: "/tmp/project",
    requestId: request2.requestId,
    isGit: false,
  });
});

test("passes password as HTTP bearer header and WebSocket subprotocol", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    password: "shared-secret",
    logger,
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  expect(transportFactory).toHaveBeenCalledWith({
    url: "ws://test",
    headers: { Authorization: "Bearer shared-secret" },
    protocols: ["paseo.bearer.shared-secret"],
  });
});

test("keeps relay upgrade credentials out of the socket request", async () => {
  const mock = createMockTransport();
  const requests: Array<{ url: string; headers?: Record<string, string>; protocols?: string[] }> =
    [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_relay_auth_test",
    password: "shared-secret",
    authHeader: "Bearer shared-secret",
    e2ee: { enabled: true, daemonPublicKeyB64: "daemon-public-key" },
    reconnect: { enabled: false },
    transportFactory: (request) => {
      requests.push(request);
      return mock.transport;
    },
  });
  clients.push(client);
  const connecting = client.connect();
  void connecting.catch(() => {});
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({ url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2" });
  await client.close();
  await expect(connecting).rejects.toThrow("Daemon client closed");
});

test("keeps relay upgrade credentials out of the socket request without E2EE", async () => {
  const mock = createMockTransport();
  const requests: Array<{ url: string; headers?: Record<string, string>; protocols?: string[] }> =
    [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_relay_header_test",
    authHeader: "Bearer synthetic-review-token",
    reconnect: { enabled: false },
    transportFactory: (request) => {
      requests.push(request);
      return mock.transport;
    },
  });
  clients.push(client);
  const connecting = client.connect();
  void connecting.catch(() => {});
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({ url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2" });
  await client.close();
  await expect(connecting).rejects.toThrow("Daemon client closed");
});

test("refuses relay password auth without an encrypted hello", async () => {
  const requests: unknown[] = [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_unencrypted_relay_test",
    password: "shared-secret",
    connectTimeoutMs: 50,
    reconnect: { enabled: false },
    transportFactory: (request) => {
      requests.push(request);
      return createMockTransport().transport;
    },
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow("Relay credentials require E2EE");
  expect(requests).toEqual([]);
});

test("stops reconnecting after a password rejection on an established connection", async () => {
  const socket = createMockTransport();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_reconnect_auth_test",
    password: "old-secret",
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      attempts += 1;
      return socket.transport;
    },
  });
  clients.push(client);
  const connected = client.connect();
  socket.triggerOpen();
  await connected;
  socket.triggerMessage(JSON.stringify({ type: "hello.rejected", reason: "incorrect_password" }));
  socket.triggerClose({ code: 4003, reason: "Incorrect password" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(client.authFailureReason).toBe("incorrect_password");
  expect(attempts).toBe(1);
});

test("sends a password containing spaces in hello without an invalid WebSocket subprotocol", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    password: "two words",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(transportFactory).toHaveBeenCalledWith({
    url: "ws://test",
    headers: {},
  });
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "password", password: "two words" },
  });
});

test("uses a local credential over a saved password when the desktop bridge provides one", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "desktop-managed",
    password: "stale-password",
    localCredential: async () => "current-local-token",
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  await vi.waitFor(() => expect(transportFactory).toHaveBeenCalled());
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(transportFactory).toHaveBeenCalledWith({ url: "ws://test", headers: {} });
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "localCredential", token: "current-local-token" },
  });
});

test("uses the saved host password when the desktop bridge has no credential for the target", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const localCredential = vi.fn(async () => undefined);
  const client = new DaemonClient({
    url: "ws://remote-host",
    clientId: "remote-saved-host",
    password: "saved-password",
    localCredential,
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  await vi.waitFor(() => expect(transportFactory).toHaveBeenCalled());
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(localCredential).toHaveBeenCalledOnce();
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "password", password: "saved-password" },
  });
});

test("advertises client capabilities in hello", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
    capabilities: {
      browser_host: {
        supportedCommands: ["list_tabs"],
        hostKind: "desktop app",
      },
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  expect(mock.sent).toHaveLength(1);
  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "hello",
    clientId: "clsk_unit_test",
    clientType: "cli",
    protocolVersion: 1,
    capabilities: {
      agent_active_turn_behaviors: true,
      all_providers: true,
      selective_agent_timeline: true,
      timeline_replacement_invalidation: true,
      provider_snapshot_references: true,
      explicit_event_subscriptions: true,
      owned_subscriptions: true,
      binary_chunking_v1: true,
      compact_provider_snapshots: true,
      custom_mode_icons: true,
      project_updates: true,
      provider_subagents: true,
      projected_subagent_timeline: true,
      reasoning_merge_enum: true,
      terminal_reflowable_snapshot: true,
      terminal_chunked_replay: true,
      timeline_notifications: true,
      plugin_timeline_items: true,
      plugin_binary_payloads: true,
      workspace_setup_blocked: true,
      workspace_setup_observation: true,
      workspace_topic_threads: true,
      workspace_topic_control_v1: true,
      workspace_topic_read_state: true,
      workspace_todos: true,
      main_control_autopilot: true,
      workspace_butler_v1: true,
      hello_rejection: true,
      background_agents: true,
      browser_host: {
        supportedCommands: ["list_tabs"],
        hostKind: "desktop app",
      },
    },
  });
});

test("allows callers to disable default client capabilities", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_capability_override_test",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
    capabilities: {
      [CLIENT_CAPS.projectUpdates]: false,
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const hello = z
    .object({
      type: z.literal("hello"),
      capabilities: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(hello.capabilities[CLIENT_CAPS.projectUpdates]).toBe(false);
});

test("sends new-agent run options when creating schedules", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.scheduleCreate({
    requestId: "request-1",
    prompt: "Run the task",
    cadence: { type: "cron", expression: "* * * * *" },
    target: {
      type: "new-agent",
      config: {
        provider: "claude",
        cwd: "/tmp/project",
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
  });

  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "schedule/create",
    requestId: "request-1",
    prompt: "Run the task",
    cadence: { type: "cron", expression: "* * * * *" },
    target: {
      type: "new-agent",
      config: {
        provider: "claude",
        cwd: "/tmp/project",
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
  });

  respondToScheduleRequest(mock, request);
  await expect(createPromise).resolves.toEqual({
    requestId: "request-1",
    schedule: null,
    error: null,
  });
});

test("sends new-agent run options when updating schedules", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const updatePromise = client.scheduleUpdate({
    id: "schedule-1",
    requestId: "request-1",
    newAgentConfig: {
      thinkingOptionId: "think-hard",
      archiveOnFinish: false,
      isolation: "worktree",
    },
  });

  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "schedule/update",
    requestId: "request-1",
    scheduleId: "schedule-1",
    newAgentConfig: {
      thinkingOptionId: "think-hard",
      archiveOnFinish: false,
      isolation: "worktree",
    },
  });

  respondToScheduleRequest(mock, request);
  await expect(updatePromise).resolves.toEqual({
    requestId: "request-1",
    schedule: null,
    error: null,
  });
});

test("sends typed browser automation execute responses", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  client.sendBrowserAutomationExecuteResponse({
    type: "browser.automation.execute.response",
    payload: {
      requestId: "req-1",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    },
  });

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "browser.automation.execute.response",
    payload: {
      requestId: "req-1",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    },
  });
});

test("does not reconnect after close when ensureConnected is called", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  expect(client.getConnectionState().status).toBe("connected");

  await client.close();
  expect(client.getConnectionState().status).toBe("disposed");

  client.ensureConnected();
  expect(client.getConnectionState().status).toBe("disposed");
});

test("ensureConnected reconnects immediately without leaving the scheduled retry armed", async () => {
  useHeartbeatClock();
  try {
    const first = createMockTransport();
    const second = createMockTransport();
    const third = createMockTransport();
    const transports = [first, second, third];
    let transportIndex = 0;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_immediate_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 1_500 },
      transportFactory: () => {
        const transport = transports[transportIndex];
        if (!transport) throw new Error("unexpected extra reconnect");
        transportIndex += 1;
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    first.triggerOpen();
    await initialConnect;
    first.triggerClose({ code: 1001, reason: "app resumed" });
    expect(client.getConnectionState().status).toBe("disconnected");

    client.ensureConnected();
    expect(client.getConnectionState().status).toBe("connecting");
    expect(transportIndex).toBe(2);

    second.triggerOpen();
    expect(client.getConnectionState().status).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_500);

    expect(client.getConnectionState().status).toBe("connected");
    expect(transportIndex).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("connect during a scheduled retry reconnects immediately without leaving the retry armed", async () => {
  useHeartbeatClock();
  try {
    const first = createMockTransport();
    const second = createMockTransport();
    const third = createMockTransport();
    const transports = [first, second, third];
    let transportIndex = 0;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_explicit_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 1_500 },
      transportFactory: () => {
        const transport = transports[transportIndex];
        if (!transport) throw new Error("unexpected extra reconnect");
        transportIndex += 1;
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    first.triggerOpen();
    await initialConnect;
    first.triggerClose({ code: 1001, reason: "daemon restarted" });
    expect(client.getConnectionState().status).toBe("disconnected");

    const reconnect = client.connect();
    expect(client.getConnectionState().status).toBe("connecting");
    expect(transportIndex).toBe(2);

    second.triggerOpen();
    await reconnect;
    expect(client.getConnectionState().status).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_500);

    expect(client.getConnectionState().status).toBe("connected");
    expect(transportIndex).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("disabling reconnect cancels a pending retry until explicitly resumed", async () => {
  useHeartbeatClock();
  try {
    const first = createMockTransport();
    const second = createMockTransport();
    const transports = [first, second];
    let transportIndex = 0;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_paused_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 1_500 },
      transportFactory: () => {
        const transport = transports[transportIndex];
        if (!transport) throw new Error("unexpected extra reconnect");
        transportIndex += 1;
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    first.triggerOpen();
    await initialConnect;
    first.triggerClose({ code: 1001, reason: "app backgrounded" });

    client.setReconnectEnabled(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(client.getConnectionState().status).toBe("disconnected");
    expect(transportIndex).toBe(1);

    client.setReconnectEnabled(true);
    client.ensureConnected();
    expect(client.getConnectionState().status).toBe("connecting");
    expect(transportIndex).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("keeps the transport connected when a session RPC ping times out", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  expect(client.getConnectionState().status).toBe("connected");

  await expect(client.ping({ timeoutMs: 1 })).rejects.toThrow("No response to ping after");

  expect(client.getConnectionState().status).toBe("connected");
});

test("waits for the daemon to acknowledge push token revocation", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_push_revocation",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pushTokenRevocation: true } });
  await connectPromise;

  const revocation = client.unregisterPushToken("ExponentPushToken[test-device]");
  const request = parseSentFrame(mock.sent.at(-1));
  expect(request).toMatchObject({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "push.unregister.response",
      payload: { requestId: request.requestId },
    }),
  );

  await revocation;
});

test("bounds the wait for push token revocation", async () => {
  useHeartbeatClock();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_push_revocation_timeout",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pushTokenRevocation: true } });
  await connectPromise;

  const revocation = client.unregisterPushToken("ExponentPushToken[test-device]");
  const rejection = expect(revocation).rejects.toThrow(
    "No response to push.unregister.request after 2000ms",
  );
  await vi.advanceTimersByTimeAsync(1_999);
  expect(client.getConnectionState().status).toBe("connected");

  await vi.advanceTimersByTimeAsync(1);
  await rejection;
  expect(client.getConnectionState().status).toBe("connected");
});

test.each([false, true])(
  "only sends a team conclusion receipt to a capable host (%s)",
  async (capable) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_team_conclusion",
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({ features: capable ? { teamConclusionAttention: true } : {} });
    await connected;

    const teamConclusion = {
      workspaceId: "workspace-1",
      attentionTimestamp: "2026-11-25T10:00:00.000Z",
    };
    const frameCount = transport.sent.length;
    const clearing = client.clearTeamConclusionAttention("main-1", teamConclusion);
    if (capable) {
      const request = parseSentFrame(transport.sent.at(-1));
      expect(request).toMatchObject({
        type: "clear_agent_attention",
        agentId: "main-1",
        teamConclusion,
      });
      transport.triggerMessage(
        wrapSessionMessage({
          type: "clear_agent_attention_response",
          payload: { requestId: request.requestId, agentId: "main-1", agents: [] },
        }),
      );
    } else {
      expect(transport.sent).toHaveLength(frameCount);
    }
    await clearing;
  },
);

test("autopilot distinguishes business refusals on old and new daemons from transport errors", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "autopilot-error-test",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { mainControlAutopilot: true } });
  await connected;
  const scope = { workspaceId: "workspace-1", topicKey: "task:task-1" };
  const legacy = client.getMainControlAutopilot(scope).catch((err: unknown) => err);
  const get = parseSentFrame(transport.sent.at(-1));
  expect(get).toMatchObject({ ...scope, type: "main_control.get_autopilot.request" });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "main_control.get_autopilot.response",
      payload: { requestId: get.requestId, state: null, error: "Old rejection" },
    }),
  );
  expect(await legacy).toBeInstanceOf(MainControlAutopilotRequestError);
  expect(await legacy).toMatchObject({ reason: undefined, message: "Old rejection" });

  const structured = client
    .updateMainControlAutopilot({ ...scope, action: "enable" })
    .catch((err: unknown) => err);
  const update = parseSentFrame(transport.sent.at(-1));
  expect(update).toMatchObject({
    ...scope,
    type: "main_control.update_autopilot.request",
    action: "enable",
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "main_control.update_autopilot.response",
      payload: {
        requestId: update.requestId,
        state: null,
        error: "Provider rejected autopilot",
        unavailableReason: "main_control_unsupported",
      },
    }),
  );
  expect(await structured).toBeInstanceOf(MainControlAutopilotRequestError);
  expect(await structured).toMatchObject({
    reason: "main_control_unsupported",
    message: "Provider rejected autopilot",
  });

  for (const request of [
    () => client.getMainControlAutopilot(scope),
    () => client.updateMainControlAutopilot({ ...scope, action: "enable" }),
  ]) {
    const result = request().catch((error: unknown) => error);
    const wire = parseSentFrame(transport.sent.at(-1));
    transport.triggerMessage(
      wrapSessionMessage({
        type: "rpc_error",
        payload: {
          requestId: wire.requestId,
          requestType: wire.type,
          code: "access_denied",
          error: "Workspace access revoked",
        },
      }),
    );
    expect(await result).toBeInstanceOf(MainControlAutopilotRequestError);
    expect(await result).toMatchObject({
      reason: "access_denied",
      message: "Workspace access revoked",
    });
  }

  const unrelated = client.getMainControlAutopilot(scope).catch((error: unknown) => error);
  const unknownRequest = parseSentFrame(transport.sent.at(-1));
  transport.triggerMessage(
    wrapSessionMessage({
      type: "rpc_error",
      payload: {
        requestId: unknownRequest.requestId,
        code: "invalid_request",
        error: "Bad request",
      },
    }),
  );
  expect(await unrelated).toMatchObject({ name: "DaemonRpcError", code: "invalid_request" });

  const disconnected = client.getMainControlAutopilot(scope).catch((err: unknown) => err);
  transport.triggerClose();
  expect(await disconnected).toBeInstanceOf(DaemonConnectionError);
});

test("autopilot prepares through the existing update request after an advertised state", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "autopilot-prepare-test",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { mainControlAutopilot: true } });
  await connected;

  const scope = { workspaceId: "workspace-1" };
  const state = { ...scope, status: "off", canPrepare: true, topicStopKeys: ["task:stop"] };
  const read = client.getMainControlAutopilot(scope);
  const get = parseSentFrame(transport.sent.at(-1));
  transport.triggerMessage(
    wrapSessionMessage({
      type: "main_control.get_autopilot.response",
      payload: { requestId: get.requestId, state, error: null },
    }),
  );
  await expect(read).resolves.toEqual(state);

  const prepare = client.updateMainControlAutopilot({ ...scope, action: "prepare" });
  const update = parseSentFrame(transport.sent.at(-1));
  expect(update).toMatchObject({
    ...scope,
    type: "main_control.update_autopilot.request",
    action: "prepare",
  });
  const prepared = { ...state, canPrepare: false };
  transport.triggerMessage(
    wrapSessionMessage({
      type: "main_control.update_autopilot.response",
      payload: { requestId: update.requestId, state: prepared, error: null },
    }),
  );
  await expect(prepare).resolves.toEqual(prepared);
});

test.each([
  {
    features: { mainControlAutopilot: true, mainControlAutopilotRevision: true },
    fields: { expectedRevision: 0 },
  },
  { features: { mainControlAutopilot: true }, fields: {} },
])(
  "autopilot sends the observed revision only to a capable host ($features)",
  async ({ features, fields }) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "autopilot-revision-test",
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({ features });
    await connected;

    const scope = { workspaceId: "workspace-1", topicKey: "task:topic" };
    const pause = client.updateMainControlAutopilot({
      ...scope,
      action: "pause",
      expectedRevision: 0,
    });
    const update = parseSentFrame(transport.sent.at(-1));
    expect(update).toEqual({
      ...scope,
      type: "main_control.update_autopilot.request",
      requestId: expect.any(String),
      action: "pause",
      ...fields,
    });
    const state = { ...scope, status: "paused" };
    transport.triggerMessage(
      wrapSessionMessage({
        type: "main_control.update_autopilot.response",
        payload: { requestId: update.requestId, state, error: null },
      }),
    );
    await expect(pause).resolves.toEqual(state);
  },
);

test("identifies the request when marking an agent as read times out", async () => {
  useHeartbeatClock();
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_attention_timeout",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen();
  await connected;

  const outcome = client.clearAgentAttention("agent-1").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await outcome).toMatchObject({
    name: "DaemonConnectionError",
    code: "DAEMON_REQUEST_TIMEOUT",
    message: "No response to clear_agent_attention after 60000ms",
  });
  expect(client.isConnected).toBe(true);
});

test("defaults session RPC waiters to sixty seconds", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgent({
    agentId: "agent-1",
    requestId: "req-agent-1",
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: "req-agent-1",
    agentId: "agent-1",
  });

  await vi.advanceTimersByTimeAsync(59_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("No response to fetch_agent_request after 60000ms");
});

test.each([
  [
    "archive_workspace_request",
    (client: DaemonClient) => client.archiveWorkspace("workspace-1"),
    (requestId: string) => ({
      type: "archive_workspace_response" as const,
      payload: {
        requestId,
        workspaceId: "workspace-1",
        archivedAt: "2026-01-01T00:00:00.000Z",
        error: null,
      },
    }),
  ],
  [
    "paseo_worktree_archive_request",
    (client: DaemonClient) => client.archivePaseoWorktree({ worktreePath: "/repo/worktree" }),
    (requestId: string) => ({
      type: "paseo_worktree_archive_response" as const,
      payload: { requestId, success: true, removedAgents: [], error: null },
    }),
  ],
  [
    "workspace.recovery.restore.request",
    (client: DaemonClient) => client.restoreWorkspace("workspace-1"),
    (requestId: string) => ({
      type: "workspace.recovery.restore.response" as const,
      payload: { requestId, workspaceId: "workspace-1", accepted: true, error: null },
    }),
  ],
  [
    "workspace.archive.undo.request",
    (client: DaemonClient) => client.undoWorkspaceArchive("workspace-1"),
    (requestId: string) => ({
      type: "workspace.archive.undo.response" as const,
      payload: { requestId, workspaceId: "workspace-1", accepted: true, error: null },
    }),
  ],
  [
    "open_project_request",
    (client: DaemonClient) => client.openProject("/repo/worktree"),
    (requestId: string) => ({
      type: "open_project_response" as const,
      payload: { requestId, workspace: null, error: null },
    }),
  ],
  [
    "create_paseo_worktree_request",
    (client: DaemonClient) => client.createPaseoWorktree({ cwd: "/repo", worktreeSlug: "topic" }),
    (requestId: string) => ({
      type: "create_paseo_worktree_response" as const,
      payload: { requestId, workspace: null, error: null, setupTerminalId: null },
    }),
  ],
] as const)(
  "waits on %s across queued and bounded daemon stages until response or disconnect",
  async (_type, run, buildResponse) => {
    useHeartbeatClock();
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "worktree-lifecycle-wait-test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);

    const connecting = client.connect();
    transport.triggerOpen();
    await connecting;

    const pending = run(client);
    const sentFrame = JSON.parse(assertStr(transport.sent.at(-1))) as {
      message: { requestId: string };
    };
    let settled = false;
    void pending.then(
      () => {
        settled = true;
        return undefined;
      },
      () => {
        settled = true;
        return undefined;
      },
    );
    await vi.advanceTimersByTimeAsync(200_000);
    await Promise.resolve();
    expect(settled).toBe(false);

    transport.triggerMessage(wrapSessionMessage(buildResponse(sentFrame.message.requestId)));
    await expect(pending).resolves.not.toThrow();

    const disconnected = run(client);
    transport.triggerClose({ code: 1006, reason: "gone" });
    await expect(disconnected).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST" });
  },
);

test("honors explicit fetchAgent timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgent({
    agentId: "agent-1",
    requestId: "req-agent-1",
    timeout: 5_000,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: "req-agent-1",
    agentId: "agent-1",
  });

  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("No response to fetch_agent_request after 5000ms");
});

test("preserves legacy fetchAgent id overload", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgent("agent-1", "req-agent-legacy");

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: "req-agent-legacy",
    agentId: "agent-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "fetch_agent_response",
      payload: {
        requestId: "req-agent-legacy",
        agent: null,
        project: null,
        error: "legacy fetch sentinel",
      },
    }),
  );

  await expect(responsePromise).rejects.toThrow("legacy fetch sentinel");
});

test.each([undefined, false, true])(
  "loads history with whole-turn support advertised as %s",
  async (wholeTurnTimeline) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "history-compatibility",
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({
      features: wholeTurnTimeline === undefined ? {} : { wholeTurnTimeline },
    });
    await connected;

    const requests = [
      { direction: "tail" as const },
      { direction: "before" as const, cursor: { epoch: "epoch-1", seq: 50 } },
      { direction: "after" as const, cursor: { epoch: "epoch-1", seq: 50 } },
      { direction: "before" as const, cursor: { epoch: "epoch-1", seq: 80 }, mergeWindow: true },
    ];
    for (const [index, request] of requests.entries()) {
      const requestId = `history-${index}`;
      const result = client.fetchAgentTimeline("agent-1", {
        ...request,
        requestId,
        wholeTurns: true,
        limit: 40,
        projection: "projected",
      });
      // Attach immediately so the old rejection is captured by the regression.
      const completed = expect(result).resolves.toMatchObject({ requestId, entries: [] });
      expect(parseSentFrame(transport.sent.at(-1))).toEqual({
        type: "fetch_agent_timeline_request",
        agentId: "agent-1",
        requestId,
        ...request,
        limit: 40,
        projection: "projected",
        ...(wholeTurnTimeline === true ? { wholeTurns: true } : {}),
      });
      transport.triggerMessage(
        wrapSessionMessage({
          type: "fetch_agent_timeline_response",
          payload: {
            requestId,
            agentId: "agent-1",
            agent: null,
            direction: request.direction,
            projection: "projected",
            epoch: "epoch-1",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            entries: [],
            error: null,
          },
        }),
      );
      await completed;
    }
  },
);

test("honors explicit fetchAgentTimeline timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgentTimeline("agent-1", {
    requestId: "req-timeline-1",
    direction: "tail",
    limit: 0,
    projection: "projected",
    timeout: 2_000,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_timeline_request",
    requestId: "req-timeline-1",
    agentId: "agent-1",
    direction: "tail",
    limit: 0,
    projection: "projected",
  });

  await vi.advanceTimersByTimeAsync(1_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow(
    "No response to fetch_agent_timeline_request after 2000ms",
  );
});

test("lists the full agent prompt index", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.listAgentTimelinePrompts("agent-1", {
    requestId: "req-prompts-1",
  });

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "agent.timeline.list_prompts.request",
    requestId: "req-prompts-1",
    agentId: "agent-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.timeline.list_prompts.response",
      payload: {
        requestId: "req-prompts-1",
        agentId: "agent-1",
        epoch: "epoch-1",
        prompts: [{ seq: 1, timestamp: "2026-01-01T00:00:00.000Z", preview: "First prompt" }],
        error: null,
      },
    }),
  );

  await expect(responsePromise).resolves.toMatchObject({
    epoch: "epoch-1",
    prompts: [{ seq: 1, preview: "First prompt" }],
  });
});

test("honors explicit fetchAgents timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgents({
    requestId: "req-agents-1",
    scope: "active",
    timeout: 1_200,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agents_request",
    requestId: "req-agents-1",
    scope: "active",
  });

  await vi.advanceTimersByTimeAsync(1_199);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("No response to fetch_agents_request after 1200ms");
});

test("honors explicit shutdownServer timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.shutdownServer({
    requestId: "req-shutdown-1",
    timeout: 1_500,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "shutdown_server_request",
    requestId: "req-shutdown-1",
  });

  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow(
    "No response to shutdown_server_request after 1500ms",
  );
});

test("honors explicit getDaemonStatus timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { daemonStatusRpc: true } });
  await connectPromise;

  const responsePromise = client.getDaemonStatus({
    requestId: "req-daemon-status-1",
    timeout: 1_500,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.get_status.request",
    requestId: "req-daemon-status-1",
  });

  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow(
    "No response to daemon.get_status.request after 1500ms",
  );
});

test("honors explicit getDaemonPairingOffer timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.getDaemonPairingOffer({
    requestId: "req-pairing-offer-1",
    timeout: 1_500,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.get_pairing_offer.request",
    requestId: "req-pairing-offer-1",
  });

  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow(
    "No response to daemon.get_pairing_offer.request after 1500ms",
  );
});

test("gates config reload on the daemon capability", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  await expect(client.reloadDaemonConfig("reload-old-host")).rejects.toThrow(
    "Update the host to reload daemon configuration.",
  );
  expect(mock.sent).toEqual([]);
});

test("sends and parses daemon config reload", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { daemonConfigReload: true } });
  await connectPromise;

  const response = client.reloadDaemonConfig("reload-new-host");
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.config.reload.request",
    requestId: "reload-new-host",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.config.reload.response",
      payload: {
        requestId: "reload-new-host",
        appliedPaths: ["daemon.browserTools.enabled"],
        restartRequiredPaths: ["daemon.listen"],
        overrideControlledPaths: [],
      },
    }),
  );

  await expect(response).resolves.toEqual({
    requestId: "reload-new-host",
    appliedPaths: ["daemon.browserTools.enabled"],
    restartRequiredPaths: ["daemon.listen"],
    overrideControlledPaths: [],
  });
});

test("correlates outbound proxy replies and sends only the verification receipt on save", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "wss://test",
    clientId: "proxy-settings",
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { outboundProxy: true } });
  await connecting;
  expect(client.getLastServerInfoMessage()?.features?.outboundProxy).toBe(true);

  const snapshot = {
    access: "edit",
    revision: 2,
    settings: { mode: "inherit" },
    credentialSlots: [],
    supportsBypass: true,
    supportsCredentialReplacement: true,
  };
  const get = client.getOutboundProxy({ requestId: "read-proxy" });
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.network.get_proxy.request",
    requestId: "read-proxy",
  });
  const loaded = { status: "loaded", snapshot };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.network.get_proxy.response",
      payload: { requestId: "read-proxy", result: loaded },
    }),
  );
  await expect(get).resolves.toEqual(loaded);

  const change = {
    expectedRevision: 2,
    settings: { mode: "manual", proxy: { kind: "unified", url: "http://proxy.test:3128" } },
    credentials: { unified: { action: "replace", credential: { username: "u", password: "p" } } },
  } as const;
  const validation = client.testOutboundProxy({ requestId: "test-proxy", ...change });
  const preflight = parseSentFrame(mock.sent[1]);
  expect(preflight).toEqual({
    type: "daemon.network.get_proxy.request",
    requestId: expect.any(String),
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.network.get_proxy.response",
      payload: { requestId: preflight.requestId, result: loaded },
    }),
  );
  await vi.waitFor(() => expect(mock.sent).toHaveLength(3));
  expect(parseSentFrame(mock.sent[2])).toEqual({
    type: "daemon.network.test_proxy.request",
    requestId: "test-proxy",
    ...change,
  });
  const verificationId = "df44d848-43df-4c02-acb9-a49fd09fd9e8";
  const tested = {
    status: "passed",
    receipt: { verificationId, revision: 2, expiresInMs: 60_000 },
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.network.test_proxy.response",
      payload: { requestId: "test-proxy", result: tested },
    }),
  );
  await expect(validation).resolves.toEqual(tested);

  const set = client.setOutboundProxy({ requestId: "save-proxy", verificationId, revision: 2 });
  expect(parseSentFrame(mock.sent[3])).toEqual({
    type: "daemon.network.set_proxy.request",
    requestId: "save-proxy",
    verificationId,
    revision: 2,
  });
  const saved = {
    status: "saved",
    snapshot: { ...snapshot, revision: 3, settings: change.settings, credentialSlots: ["unified"] },
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.network.set_proxy.response",
      payload: { requestId: "save-proxy", result: saved },
    }),
  );
  await expect(set).resolves.toEqual(saved);

  const retry = client.setOutboundProxy({ requestId: "retry-proxy", verificationId, revision: 2 });
  const unavailable = { status: "unavailable" };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.network.set_proxy.response",
      payload: { requestId: "retry-proxy", result: unavailable },
    }),
  );
  await expect(retry).resolves.toEqual(unavailable);
});

test("does not send replacement proxy credentials over a plain WebSocket", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://host.test/ws",
    clientId: "proxy-settings",
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { outboundProxy: true } });
  await connecting;
  await expect(
    client.testOutboundProxy({
      settings: { mode: "manual", proxy: { kind: "unified", url: "http://proxy.test" } },
      credentials: { unified: { action: "replace", credential: { username: "u", password: "p" } } },
      expectedRevision: 0,
    }),
  ).resolves.toEqual({ status: "denied" });
  expect(mock.sent).toHaveLength(0);
});

test("does not send replacement proxy credentials when the daemon behind TLS cannot accept them", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "wss://host.test/ws",
    clientId: "proxy-settings",
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { outboundProxy: true } });
  await connecting;
  const result = client.testOutboundProxy({
    settings: { mode: "manual", proxy: { kind: "unified", url: "http://proxy.test" } },
    credentials: { unified: { action: "replace", credential: { username: "u", password: "p" } } },
    expectedRevision: 1,
  });
  const preflight = parseSentFrame(mock.sent[0]);
  expect(preflight.type).toBe("daemon.network.get_proxy.request");
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.network.get_proxy.response",
      payload: {
        requestId: preflight.requestId,
        result: {
          status: "loaded",
          snapshot: {
            access: "edit",
            revision: 1,
            settings: { mode: "inherit" },
            credentialSlots: [],
            supportsBypass: true,
            supportsCredentialReplacement: false,
          },
        },
      },
    }),
  );
  await expect(result).resolves.toEqual({ status: "denied" });
  expect(mock.sent).toHaveLength(1);
});

test("gets a structured plugin log snapshot", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pluginLogs: true } });
  await connectPromise;

  const response = client.getPluginLogs("example");
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({ type: "plugin.logs.get.request", pluginId: "example" });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "plugin.logs.get.response",
      payload: {
        requestId: request.requestId,
        pluginId: "example",
        entries: [
          {
            sequence: 3,
            timestamp: "2026-08-16T12:00:00.000Z",
            stream: "stdout",
            message: "ready",
          },
        ],
      },
    }),
  );

  await expect(response).resolves.toEqual([
    {
      sequence: 3,
      timestamp: "2026-08-16T12:00:00.000Z",
      stream: "stdout",
      message: "ready",
    },
  ]);
});

describe("plugin catalog", () => {
  async function connectedClient(createStore?: (serverId: string) => PluginClientBundleStore) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      createPluginClientBundleStore: createStore,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connectPromise = client.connect();
    mock.triggerOpen({ features: { plugins: true } });
    await connectPromise;
    return { client, mock };
  }

  async function fetchCatalog(
    harness: Awaited<ReturnType<typeof connectedClient>>,
    respond: (request: Record<string, unknown>) => Array<Record<string, unknown>>,
  ) {
    const before = harness.mock.sent.length;
    const response = harness.client.getPluginCatalog();
    await vi.waitFor(() => expect(harness.mock.sent.length).toBeGreaterThan(before));
    const request = parseSentFrame(harness.mock.sent.at(-1));
    harness.mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.catalog.get.response",
        payload: { requestId: request.requestId, plugins: respond(request) },
      }),
    );
    return { request, plugins: await response };
  }

  test("reuses retained client bundles the daemon leaves out", async () => {
    const harness = await connectedClient();
    const first = await fetchCatalog(harness, () => [
      { id: "kept", clientBundle: "kept bundle", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundle: "old bundle", clientBundleHash: "hash-old" },
    ]);
    expect(first.request).not.toHaveProperty("cachedClientBundles");

    const second = await fetchCatalog(harness, () => [
      { id: "kept", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
    ]);

    expect(second.request.cachedClientBundles).toEqual([
      { id: "kept", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundleHash: "hash-old" },
    ]);
    expect(second.plugins).toEqual([
      { id: "kept", clientBundle: "kept bundle", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
    ]);
    const third = await fetchCatalog(harness, () => []);
    expect(third.request.cachedClientBundles).toEqual([
      { id: "kept", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundleHash: "hash-new" },
    ]);
    const fourth = await fetchCatalog(harness, () => []);
    expect(fourth.request).not.toHaveProperty("cachedClientBundles");
  });

  test("keeps fetching every bundle from a daemon that sends no bundle hashes", async () => {
    const harness = await connectedClient();
    const legacyCatalog = () => [{ id: "legacy", clientBundle: "legacy bundle" }];
    await fetchCatalog(harness, legacyCatalog);

    const second = await fetchCatalog(harness, legacyCatalog);

    expect(second.request).not.toHaveProperty("cachedClientBundles");
    expect(second.plugins).toEqual([{ id: "legacy", clientBundle: "legacy bundle" }]);
  });

  test("a fresh client advertises persisted bundles on its first fetch and expands omitted code", async () => {
    let persisted: PluginClientBundle[] = [];
    let loads = 0;
    const store: PluginClientBundleStore = {
      async load() {
        loads++;
        return persisted;
      },
      async replace(bundles) {
        persisted = bundles;
      },
    };
    const createdFor: string[] = [];
    const createStore = (serverId: string) => {
      createdFor.push(serverId);
      return store;
    };
    const bundle = { id: "kept", clientBundleHash: "hash-kept", clientBundle: "stored code" };
    const warm = await connectedClient(createStore);
    await fetchCatalog(warm, () => [bundle]);
    const cold = await connectedClient(createStore);
    const first = await fetchCatalog(cold, () => [{ id: "kept", clientBundleHash: "hash-kept" }]);
    expect(first.request.cachedClientBundles).toEqual([
      { id: "kept", clientBundleHash: "hash-kept" },
    ]);
    expect(first.plugins).toEqual([bundle]);
    expect(loads).toBe(2);
    await fetchCatalog(cold, () => []);
    expect(loads).toBe(2);
    expect(createdFor).toEqual([
      warm.client.getLastServerInfoMessage()!.serverId,
      cold.client.getLastServerInfoMessage()!.serverId,
    ]);
    expect(persisted).toEqual([]);
  });

  test.each(["missing", "unreadable"])(
    "a %s persistent cache requests full bundles",
    async (state) => {
      const store: PluginClientBundleStore = {
        async load() {
          if (state === "unreadable") throw new Error("Storage unavailable");
          return [];
        },
        async replace() {},
      };
      const bundle = { id: "full", clientBundleHash: "hash-full", clientBundle: "full code" };
      const result = await fetchCatalog(await connectedClient(() => store), () => [bundle]);
      expect(result.request).not.toHaveProperty("cachedClientBundles");
      expect(result.plugins).toEqual([bundle]);
    },
  );

  test("failed cache writes never fail plugin loading", async () => {
    const store: PluginClientBundleStore = {
      async load() {
        return [];
      },
      async replace() {
        throw new Error("Disk full");
      },
    };
    const bundle = { id: "full", clientBundleHash: "hash-full", clientBundle: "full code" };
    expect(
      (await fetchCatalog(await connectedClient(() => store), () => [bundle])).plugins,
    ).toEqual([bundle]);
  });

  test.each([false, true])(
    "usable catalogs do not wait for storage; latest write survives a failed first write: %s",
    async (failFirstWrite) => {
      const writes: PluginClientBundle[][] = [];
      let finishWrite = () => {};
      const blockedWrite = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const store: PluginClientBundleStore = {
        async load() {
          return [];
        },
        async replace(bundles) {
          writes.push(bundles);
          if (writes.length === 1) {
            await blockedWrite;
            if (failFirstWrite) throw new Error("Disk full");
          }
        },
      };
      const harness = await connectedClient(() => store);
      const first = { id: "plugin", clientBundle: "old", clientBundleHash: "hash-old" };
      const changed = { id: "plugin", clientBundle: "new", clientBundleHash: "hash-new" };
      try {
        expect((await fetchCatalog(harness, () => [first])).plugins).toEqual([first]);
        await vi.waitFor(() => expect(writes).toEqual([[first]]));
        expect((await fetchCatalog(harness, () => [changed])).plugins).toEqual([changed]);
        expect((await fetchCatalog(harness, () => [])).plugins).toEqual([]);
        expect(writes).toEqual([[first]]);
        finishWrite();
        await vi.waitFor(() => expect(writes).toEqual([[first], []]));
      } finally {
        finishWrite();
      }
    },
  );
});

test("keeps a plugin reload pending past the session RPC deadline", async () => {
  useHeartbeatClock();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const reload = client.reloadPlugin("example");
    let settled: "pending" | "resolved" | "rejected" = "pending";
    void reload.then(
      () => {
        settled = "resolved";
        return null;
      },
      () => {
        settled = "rejected";
        return null;
      },
    );

    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: "plugin.reload.request",
      requestId: expect.any(String),
      pluginId: "example",
    });

    // A daemon that reloads for almost two minutes is still reloading, not a failed request.
    await vi.advanceTimersByTimeAsync(114_034);
    expect(settled).toBe("pending");

    // Another plugin's reload finishing early must not settle this request.
    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.reload.response",
        payload: {
          requestId: "req-other-plugin",
          plugin: { id: "other", path: "/plugins/other", enabled: true, status: "running" },
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe("pending");

    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.reload.response",
        payload: {
          requestId: request.requestId,
          plugin: { id: "example", path: "/plugins/example", enabled: true, status: "running" },
        },
      }),
    );

    await expect(reload).resolves.toEqual({
      id: "example",
      path: "/plugins/example",
      enabled: true,
      status: "running",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("keeps enable and disable inside the session RPC deadline", async () => {
  useHeartbeatClock();
  try {
    for (const action of ["enable", "disable"] as const) {
      const mock = createMockTransport();
      const client = new DaemonClient({
        url: "ws://test",
        clientId: "clsk_unit_test",
        logger: createMockLogger(),
        reconnect: { enabled: false },
        transportFactory: () => mock.transport,
      });
      clients.push(client);

      const connectPromise = client.connect();
      mock.triggerOpen();
      await connectPromise;

      const pending =
        action === "enable" ? client.enablePlugin("example") : client.disablePlugin("example");
      let settled = false;
      void pending.then(
        () => {
          settled = true;
          return null;
        },
        () => {
          settled = true;
          return null;
        },
      );

      expect(parseSentFrame(mock.sent[0])).toEqual({
        type: `plugin.${action}.request`,
        requestId: expect.any(String),
        pluginId: "example",
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).rejects.toThrow(
        `No response to plugin.${action}.request after 60000ms`,
      );
    }
  } finally {
    vi.useRealTimers();
  }
});

test("reports a plugin reload failure that arrives after the session RPC deadline", async () => {
  useHeartbeatClock();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const reload = client.reloadPlugin("example");
    const request = parseSentFrame(mock.sent[0]);

    await vi.advanceTimersByTimeAsync(114_034);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: "plugin.reload.request",
          error: "Request failed: Plugin failed to start: example",
          code: "handler_error",
        },
      }),
    );

    await expect(reload).rejects.toThrow(
      "Request failed: Plugin failed to start: example requestType=plugin.reload.request code=handler_error",
    );
  } finally {
    vi.useRealTimers();
  }
});

test("rejects a pending plugin reload when the connection closes", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const reload = client.reloadPlugin("example");
  expect(parseSentFrame(mock.sent[0])).toMatchObject({ type: "plugin.reload.request" });

  mock.triggerClose({ code: 1006, reason: "network lost" });

  await expect(reload).rejects.toThrow(/network lost|disconnected|closed/i);

  // Reconnecting must not resend the lost reload: only the caller decides to reload again.
  const reconnecting = client.connect();
  mock.triggerOpen();
  await reconnecting;
  expect(mock.sent).toEqual([]);
});

test("keeps waitForAgentUpsert initial fetch inside the requested deadline", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const waitPromise = client.waitForAgentUpsert("agent-1", () => false, 5_000);
  let settled = false;
  void waitPromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: expect.any(String),
    agentId: "agent-1",
  });

  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(waitPromise).rejects.toThrow("Timed out waiting for agent agent-1");
});

test("keeps default connect timeout shorter than session RPC waiters", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    let settled = false;
    const pendingConnect = client.connect().then(
      () => {
        settled = true;
        return { ok: true as const };
      },
      (error) => {
        settled = true;
        return { ok: false as const, error };
      },
    );

    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    expect(client.getConnectionState().status).toBe("connecting");

    await vi.advanceTimersByTimeAsync(1);
    const result = await pendingConnect;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      if (result.error instanceof Error) {
        expect(result.error.message).toContain("Connection timed out");
      }
    }
    expect(client.getConnectionState().status).toBe("disconnected");
  } finally {
    vi.useRealTimers();
  }
});

test("foreground tears down a silently dead socket after two fresh five-second windows and reconnects at once", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "foreground-recovery",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  first.openConnection();
  await connection;

  client.ensureConnected({ verify: true });
  expect(first.pingTimestamps()).toEqual(["0s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  // The first silent window is followed by a second check at once, not ten seconds later.
  expect(first.closesFromClient()).toEqual([]);
  expect(first.pingTimestamps()).toEqual(["0s", "5s"]);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(first.closesFromClient()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  // The reconnect is immediate: no 1.5s backoff after a foreground liveness teardown.
  expect(attempts).toBe(2);
  second.openConnection();
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  // The replacement runs the normal heartbeat cadence.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(second.pingTimestamps()).toEqual(["20s"]);
  expect(second.closesFromClient()).toEqual([]);
});

test("foreground verification preserves a healthy socket and deduplicates simultaneous checks", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonAnswersPingsAfter("0.1s");
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "healthy-resume",
    logger: noopLogger,
    transportFactory: () => daemon.transport,
  });
  clients.push(client);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.pingTimestamps()).toEqual(["0s"]);
  expect(daemon.closesFromClient()).toEqual([]);
});

test("chunks prevent heartbeat misses until silence causes two misses", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "bulk-resume",
    logger: noopLogger,
    reconnect: { enabled: false },
    transportFactory: () => daemon.transport,
  });
  clients.push(client);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  let measurementError: unknown;
  void client.measureLatency({ timeoutMs: 5_000 }).catch((error: unknown) => {
    measurementError = error;
  });
  // Chunks complete every four seconds for the first 36 seconds; no pong ever arrives.
  for (let index = 0; index < 9; index++) {
    await vi.advanceTimersByTimeAsync(4_000);
    daemon.receiveChunk(index === 0);
    expect(daemon.closesFromClient()).toEqual([]);
  }
  expect(measurementError).toEqual(
    expect.objectContaining({
      message: "Latency measurement timed out (5000ms)",
    }),
  );
  // Progress inside the foreground window returned the heartbeat to its normal cadence.
  expect(daemon.pingTimestamps()).toEqual(["0s", "15s"]);
  await vi.advanceTimersByTimeAsync(19_000);
  expect(daemon.closesFromClient()).toEqual([]);
  expect(daemon.pingTimestamps()).toEqual(["0s", "15s", "40s"]);
  await vi.advanceTimersByTimeAsync(24_999);
  expect(daemon.closesFromClient()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(daemon.pingTimestamps()).toEqual(["0s", "15s", "40s", "65s"]);
  expect(daemon.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
});

test("foreground preserves a multi-MB transfer with its pong queued behind chunks", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "bulk-resume",
    logger: noopLogger,
    reconnect: { enabled: false },
    transportFactory: () => daemon.transport,
  });
  clients.push(client);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(3_001);
  expect(daemon.closesFromClient()).toEqual([]);
  for (let index = 0; index < 5; index++) {
    await vi.advanceTimersByTimeAsync(4_000);
    daemon.receiveChunk(index === 0);
    expect(daemon.closesFromClient()).toEqual([]);
  }
  // The first chunk landed seven seconds after foreground: the first window was silent, the
  // second saw progress, so the cycle ended without a teardown and the cadence is normal again.
  expect(daemon.pingTimestamps()).toEqual(["0s", "5s", "20s"]);
  daemon.finishTransfer();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.closesFromClient()).toEqual([]);
});

test("chunk progress beyond the daemon lease keeps sending heartbeat pings", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "long-download",
    logger: noopLogger,
    reconnect: { enabled: false },
    transportFactory: () => daemon.transport,
  });
  clients.push(client);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  for (let index = 0; index < 12; index++) {
    await vi.advanceTimersByTimeAsync(4_000);
    daemon.receiveChunk(index === 0);
    // Each completed window starts the next ping ten seconds later,
    // even though the response and all queued pongs are still in flight.
    const now = (index + 1) * 4;
    const expected = ["0s"];
    if (now >= 15) expected.push("15s");
    if (now >= 40) expected.push("40s");
    expect(daemon.pingTimestamps()).toEqual(expected);
    expect(daemon.closesFromClient()).toEqual([]);
  }
  daemon.finishTransfer();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.closesFromClient()).toEqual([]);
});

function connectThroughReplacements(
  clientId: string,
  daemons: FakeDaemon[],
  options?: { reconnect?: { enabled: boolean } },
): { client: DaemonClient; attempts: () => number } {
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId,
    logger: noopLogger,
    ...(options?.reconnect ? { reconnect: options.reconnect } : {}),
    transportFactory: () => {
      const daemon = daemons[Math.min(attempts, daemons.length - 1)]!;
      attempts += 1;
      return daemon.transport;
    },
  });
  clients.push(client);
  return { client, attempts: () => attempts };
}

test("foreground supersedes a heartbeat that straddled the suspension without counting a miss", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  const { client, attempts } = connectThroughReplacements("resume-before-expiry", [first, second]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  first.daemonGoesSilent();
  await vi.advanceTimersByTimeAsync(10_000); // heartbeat ping outstanding when the OS suspends JS
  await vi.advanceTimersByTimeAsync(14_990); // resume: AppState lands before the stale timer
  client.ensureConnected({ verify: true });
  expect(first.pingTimestamps()).toEqual(["10s", "24.99s"]);
  await vi.advanceTimersByTimeAsync(10); // the stale deadline passes without a miss
  await vi.advanceTimersByTimeAsync(4_990);
  expect(first.closesFromClient()).toEqual([]);
  expect(first.pingTimestamps()).toEqual(["10s", "24.99s", "29.99s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(attempts()).toBe(2);
});

test("foreground does not inherit a miss recorded before the app was suspended", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  const { client, attempts } = connectThroughReplacements("resume-after-expiry", [first, second]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  first.daemonGoesSilent();
  await vi.advanceTimersByTimeAsync(25_000); // ping at 10s missed at 25s, before or during suspension
  client.ensureConnected({ verify: true });
  expect(first.pingTimestamps()).toEqual(["10s", "25s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  // Two fresh windows: the old miss would have torn down here.
  expect(first.closesFromClient()).toEqual([]);
  expect(first.pingTimestamps()).toEqual(["10s", "25s", "30s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(attempts()).toBe(2);
});

test("a slow but healthy socket survives foreground after a miss before the suspension", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  const { client, attempts } = connectThroughReplacements("resume-slow-pong", [daemon]);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  daemon.daemonGoesSilent();
  await vi.advanceTimersByTimeAsync(25_000); // one miss
  daemon.daemonAnswersPingsAfter("5.5s");
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(daemon.closesFromClient()).toEqual([]);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(attempts()).toBe(1);
});

test("a pong that arrives after the first foreground window keeps the connection and restores the cadence", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonAnswersPingsAfter("5.5s");
  const { client, attempts } = connectThroughReplacements("slow-pong", [daemon]);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(daemon.pingTimestamps()).toEqual(["0s", "5s"]);
  await vi.advanceTimersByTimeAsync(55_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.closesFromClient()).toEqual([]);
  expect(attempts()).toBe(1);
  // After the late pong the heartbeat runs ten seconds after each settled probe again.
  expect(daemon.pingTimestamps()).toEqual(["0s", "5s", "15.5s", "31s", "46.5s"]);
});

test("a latency measurement outstanding at foreground keeps its own deadline, then the cycle runs", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("latency-then-foreground", [
    first,
    second,
  ]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  const measurement = client.measureLatency({ timeoutMs: 1_000 });
  const measurementError = measurement.then(
    () => null,
    (error: unknown) => error,
  );
  client.ensureConnected({ verify: true });
  expect(first.pingTimestamps()).toEqual(["0s"]);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(measurementError).resolves.toEqual(
    expect.objectContaining({ message: "Latency measurement timed out (1000ms)" }),
  );
  expect(first.closesFromClient()).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.pingTimestamps()).toEqual(["0s", "1s", "6s"]);
  expect(first.closesFromClient()).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(attempts()).toBe(2);
});

test("a shared latency probe's activity from before foreground does not satisfy the fresh check", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("stale-activity", [first, second]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  void client.measureLatency({ timeoutMs: 5_000 }).catch(() => {});
  first.receiveChunk(true); // a frame arrived while the measurement was outstanding, then the socket died
  client.ensureConnected({ verify: true });
  expect(first.pingTimestamps()).toEqual(["0s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  // The measurement's own deadline passed; the foreground cycle starts its first fresh window now.
  expect(first.closesFromClient()).toEqual([]);
  expect(first.pingTimestamps()).toEqual(["0s", "5s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.pingTimestamps()).toEqual(["0s", "5s", "10s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(attempts()).toBe(2);
});

test("a latency measurement that joined a heartbeat probe survives the foreground check", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonAnswersPingsAfter("2s");
  const { client, attempts } = connectThroughReplacements("latency-joins-heartbeat", [daemon]);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  await vi.advanceTimersByTimeAsync(10_000); // the first heartbeat ping is outstanding
  const measurement = client.measureLatency({ timeoutMs: 5_000 });
  await vi.advanceTimersByTimeAsync(1_000);
  client.ensureConnected({ verify: true });
  expect(daemon.pingTimestamps()).toEqual(["10s", "11s"]);
  // The heartbeat's pong lands at 12s and answers the measurement that joined it.
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(measurement).resolves.toBe(2000);
  await vi.advanceTimersByTimeAsync(19_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.closesFromClient()).toEqual([]);
  expect(attempts()).toBe(1);
  expect(daemon.pingTimestamps()).toEqual(["10s", "11s", "22s"]);
});

test("a joined latency measurement outlives a silent foreground window until its own deadline", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonAnswersPingsAfter("7s");
  const { client, attempts } = connectThroughReplacements("latency-outlives-window", [daemon]);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  await vi.advanceTimersByTimeAsync(10_000); // the first heartbeat ping is outstanding
  const measurement = client.measureLatency({ timeoutMs: 10_000 });
  await vi.advanceTimersByTimeAsync(1_000);
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000); // the first window closes silent at 16s
  expect(daemon.pingTimestamps()).toEqual(["10s", "11s", "16s"]);
  // The heartbeat's pong lands at 17s, inside the second window and before the 20s deadline.
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(measurement).resolves.toBe(7000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.closesFromClient()).toEqual([]);
  expect(attempts()).toBe(1);
  expect(daemon.pingTimestamps()).toEqual(["10s", "11s", "16s", "27s"]);
});

// Fake timers cannot suspend: a suspension is modelled as the wall clock jumping forward while
// the pending window timer stays queued, then firing late on resume.
async function suspendFor(ms: number): Promise<void> {
  vi.setSystemTime(Date.now() + ms);
}

test("a foreground window that spanned a second suspension is discarded when the timer fires first", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("suspended-mid-cycle-timer", [daemon]);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000); // window 1 silent, window 2 outstanding
  expect(daemon.pingTimestamps()).toEqual(["0s", "5s"]);
  await suspendFor(60_000);
  daemon.daemonAnswersPingsAfter("fast"); // the socket is healthy on resume
  await vi.advanceTimersByTimeAsync(5_000); // window 2's timer fires late
  client.ensureConnected({ verify: true }); // then AppState lands
  await vi.advanceTimersByTimeAsync(1_000);
  expect(daemon.closesFromClient()).toEqual([]);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(attempts()).toBe(1);
});

test("a foreground window that spanned a second suspension is discarded when AppState fires first", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("suspended-mid-cycle-appstate", [daemon]);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(daemon.pingTimestamps()).toEqual(["0s", "5s"]);
  await suspendFor(60_000);
  daemon.daemonAnswersPingsAfter("fast");
  client.ensureConnected({ verify: true }); // AppState lands before the queued timer
  await vi.advanceTimersByTimeAsync(5_000); // window 2's timer fires late
  await vi.advanceTimersByTimeAsync(1_000);
  expect(daemon.closesFromClient()).toEqual([]);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(attempts()).toBe(1);
});

test("a dead socket after a second suspension mid-cycle still gets two fresh windows", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("suspended-mid-cycle-dead", [
    first,
    second,
  ]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000);
  first.receiveChunk(true); // a frame before the second suspension is not evidence after it
  await suspendFor(60_000);
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000); // the late timer discards window 2 and starts over
  expect(first.pingTimestamps()).toEqual(["0s", "5s", "10s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.closesFromClient()).toEqual([]);
  expect(first.pingTimestamps()).toEqual(["0s", "5s", "10s", "15s"]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(attempts()).toBe(2);
});

test("repeated foreground events share one cycle and do not restart its windows", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("repeated-foreground", [first, second]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  for (let elapsedSeconds = 1; elapsedSeconds <= 9; elapsedSeconds++) {
    await vi.advanceTimersByTimeAsync(1_000);
    client.ensureConnected({ verify: true });
    expect(first.closesFromClient()).toEqual([]);
  }
  expect(first.pingTimestamps()).toEqual(["0s", "5s"]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(attempts()).toBe(2);
  second.openConnection();
  expect(client.getConnectionState()).toEqual({ status: "connected" });
});

test("a late pong from the replaced socket does not count for the replacement", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  second.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("late-pong", [first, second]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(attempts()).toBe(2);
  second.openConnection();
  client.ensureConnected({ verify: true });
  expect(second.pingTimestamps()).toEqual(["10s"]);
  await vi.advanceTimersByTimeAsync(2_000);
  first.daemonSendsPong();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(second.pingTimestamps()).toEqual(["10s", "15s"]);
  expect(second.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Liveness check timed out" }]);
});

test("closing the client in the middle of a foreground cycle stops it", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("close-mid-cycle", [first, second]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.pingTimestamps()).toEqual(["0s", "5s"]);
  await client.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(first.pingTimestamps()).toEqual(["0s", "5s"]);
  expect(first.closesFromClient()).toEqual([{ code: 1000, reason: "Client closed" }]);
  expect(attempts()).toBe(1);
  expect(client.getConnectionState()).toEqual({ status: "disposed" });
});

test("a foreground teardown with reconnect disabled reports the timeout and stays down", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("no-reconnect", [daemon], {
    reconnect: { enabled: false },
  });
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(client.getConnectionState()).toEqual({
    status: "disconnected",
    reason: "Liveness check timed out (5000ms)",
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(attempts()).toBe(1);
});

test("the immediate reconnect after a foreground teardown backs off normally if it fails", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  const third = new FakeDaemon();
  first.daemonGoesSilent();
  const { client, attempts } = connectThroughReplacements("no-storm", [first, second, third]);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(attempts()).toBe(2);
  second.daemonClosesWith("connection refused");
  await vi.advanceTimersByTimeAsync(1_499);
  expect(attempts()).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(attempts()).toBe(3);
  third.openConnection();
  expect(client.getConnectionState()).toEqual({ status: "connected" });
});

test("an obsolete heartbeat cannot close a replacement connection", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "resume-race",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  first.daemonClosesWith("network changed");
  client.ensureConnected();
  second.openConnection();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(attempts).toBe(2);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(second.closesFromClient()).toEqual([]);
});

test("stays online through ten minutes of pongs that arrive five seconds late", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("5.5s");

  await session.connect();
  await session.advance(10 * 60 * 1000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
  expect(session.lastError()).toBeNull();
  expect(session.pingTimestamps().length).toBeGreaterThan(0);
  expect(session.lastLivenessRttMs()).toBe(5500);
});

test("tears down and reports a liveness timeout after the daemon goes silent for two cycles", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonGoesSilent();

  await session.connect();
  await session.advance(51_000);

  expect(session.state()).toEqual({
    status: "disconnected",
    reason: "Liveness check timed out (15000ms)",
  });
  expect(session.teardownCount()).toBe(1);
});

test("survives a single missed pong when answers resume", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonWithholdsNextPongThenAnswersFast();

  await session.connect();
  await session.advance(40_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
});

test("keeps the connection proven online from heartbeats alone when no other traffic flows", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(35_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.pingTimestamps()).toEqual(["10s", "20s", "30s"]);
});

test("starts pinging one interval after connecting and holds the cadence", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(9_999);
  expect(session.pingTimestamps()).toEqual([]);

  await session.advance(20_001);
  expect(session.pingTimestamps()).toEqual(["10s", "20s", "30s"]);
});

test("a client with the liveness heartbeat off never pings on its own", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession({ livenessHeartbeat: false });
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(60_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.pingTimestamps()).toEqual([]);
});

test("stops pinging once the connection is gone", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(10_000);
  session.daemonClosesWith("daemon shutting down");
  await session.advance(30_000);

  expect(session.pingTimestamps()).toEqual(["10s"]);
});

test("sends only one ping while a slow pong is still outstanding", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("15.1s");

  await session.connect();
  await session.advance(20_000);

  expect(session.pingTimestamps()).toEqual(["10s"]);
});

test("a heartbeat sharing a latency measurement still saves the RTT", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("2s");
  await session.connect();
  await session.advance(9_000);
  const measurement = session.measureLatency({ timeoutMs: 5_000 });
  await session.advance(2_000);
  await expect(measurement).resolves.toBe(2000);
  expect(session.lastLivenessRttMs()).toBe(2000);
});

test("a measurement that joins an in-flight ping reports that ping's round trip", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("2s");
  await session.connect();
  await session.advance(11_000); // the heartbeat ping sent at 10s is still outstanding
  const measurement = session.measureLatency({ timeoutMs: 5_000 });
  await session.advance(1_000);
  await expect(measurement).resolves.toBe(2000);
  expect(session.lastLivenessRttMs()).toBe(2000);
});

test("reports the round-trip time of the last successful heartbeat", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("2.3s");

  await session.connect();
  await session.advance(12_300);

  expect(session.lastLivenessRttMs()).toBe(2300);
});

test("treats a pong just under the timeout as alive and just over as a miss", async () => {
  useHeartbeatClock();
  const alive = new DaemonClientSession();
  alive.daemonAnswersPingsAfter("14.9s");

  await alive.connect();
  await alive.advance(24_900);

  expect(alive.state()).toEqual({ status: "connected" });

  const missed = new DaemonClientSession();
  missed.daemonAnswersPingsAfter("15.1s");

  await missed.connect();
  await missed.advance(25_000);

  expect(missed.state()).toEqual({ status: "connected" });
  expect(missed.lastLivenessRttMs()).toBeNull();
});

test("goes red with the daemon's reason when the connection is closed", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();

  await session.connect();
  session.daemonClosesWith("Control unresponsive");

  expect(session.state()).toEqual({
    status: "disconnected",
    reason: "Control unresponsive",
  });
  expect(session.lastError()).toBe("Control unresponsive");
  expect(session.closesFromClient()).toEqual([]);
});

test("two candidate latency timeouts do not tear down the live connection", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonGoesSilent();

  await session.connect();
  const firstMeasurement = session.measureLatency({ timeoutMs: 1000 });
  const firstMeasurementError = firstMeasurement.then(
    () => null,
    (error) => error,
  );
  await session.advance(1000);

  await expect(firstMeasurementError).resolves.toEqual(
    expect.objectContaining({
      message: "Latency measurement timed out (1000ms)",
    }),
  );

  const secondMeasurement = session.measureLatency({ timeoutMs: 1000 });
  const secondMeasurementError = secondMeasurement.then(
    () => null,
    (error) => error,
  );
  await session.advance(1000);

  await expect(secondMeasurementError).resolves.toEqual(
    expect.objectContaining({
      message: "Latency measurement timed out (1000ms)",
    }),
  );
  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
  expect(session.pingTimestamps()).toEqual(["0s", "1s"]);
});

test("a candidate measurement that times out under a heartbeat tick does not count toward teardown", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonGoesSilent();

  await session.connect();

  // A candidate measurement is still in flight when the +10s heartbeat tick lands,
  // so the heartbeat shares the in-flight ping. Let the measurement time out.
  await session.advance(9_000);
  const measurement = session.measureLatency({ timeoutMs: 5_000 });
  const measurementError = measurement.then(
    () => null,
    (error) => error,
  );
  await session.advance(5_500);
  await expect(measurementError).resolves.toEqual(
    expect.objectContaining({ message: "Latency measurement timed out (5000ms)" }),
  );

  // The measurement timeout must not have been recorded as a liveness failure: a
  // single genuine heartbeat miss after it must still leave the connection up.
  await session.advance(25_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
});

test("file context action RPCs correlate success and error responses", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_context_actions",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createFileEntry({
    cwd: "/tmp/project",
    parentPath: "src",
    name: "new.ts",
    kind: "file",
  });
  const createRequest = parseSentFrame(mock.sent.at(-1));
  expect(createRequest).toEqual({
    type: "fs.entry.create.request",
    cwd: "/tmp/project",
    parentPath: "src",
    name: "new.ts",
    kind: "file",
    requestId: expect.any(String),
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.create.response",
      payload: {
        cwd: "/tmp/project",
        parentPath: "src",
        path: "src/new.ts",
        success: true,
        error: null,
        requestId: createRequest.requestId,
      },
    }),
  );
  await expect(createPromise).resolves.toMatchObject({
    path: "src/new.ts",
    success: true,
    error: null,
  });

  const renamePromise = client.renameFileEntry({
    cwd: "/tmp/project",
    path: "src/new.ts",
    name: "existing.ts",
  });
  const renameRequest = parseSentFrame(mock.sent.at(-1));
  expect(renameRequest).toMatchObject({
    type: "fs.entry.rename.request",
    cwd: "/tmp/project",
    path: "src/new.ts",
    name: "existing.ts",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.rename.response",
      payload: {
        cwd: "/tmp/project",
        path: "src/new.ts",
        renamedPath: null,
        success: false,
        error: '"existing.ts" already exists',
        requestId: renameRequest.requestId,
      },
    }),
  );
  await expect(renamePromise).resolves.toMatchObject({
    renamedPath: null,
    success: false,
    error: '"existing.ts" already exists',
  });

  const duplicatePromise = client.duplicateFileEntry({
    cwd: "/tmp/project",
    path: "src/new.ts",
  });
  const duplicateRequest = parseSentFrame(mock.sent.at(-1));
  expect(duplicateRequest).toMatchObject({
    type: "fs.entry.duplicate.request",
    cwd: "/tmp/project",
    path: "src/new.ts",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.duplicate.response",
      payload: {
        cwd: "/tmp/project",
        path: "src/new.ts",
        duplicatedPath: "src/new copy.ts",
        success: true,
        error: null,
        requestId: duplicateRequest.requestId,
      },
    }),
  );
  await expect(duplicatePromise).resolves.toMatchObject({
    duplicatedPath: "src/new copy.ts",
    success: true,
    error: null,
  });

  const deletePromise = client.deleteFileEntry({ cwd: "/tmp/project", path: "src/new.ts" });
  const deleteRequest = parseSentFrame(mock.sent.at(-1));
  expect(deleteRequest).toMatchObject({
    type: "fs.entry.delete.request",
    cwd: "/tmp/project",
    path: "src/new.ts",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.delete.response",
      payload: {
        cwd: "/tmp/project",
        path: "src/new.ts",
        success: true,
        error: null,
        requestId: deleteRequest.requestId,
      },
    }),
  );
  await expect(deletePromise).resolves.toMatchObject({ success: true, error: null });

  const discardPromise = client.checkoutDiscardChanges("/tmp/project", { paths: ["src"] });
  const discardRequest = parseSentFrame(mock.sent.at(-1));
  expect(discardRequest).toMatchObject({
    type: "checkout.discard_changes.request",
    cwd: "/tmp/project",
    paths: ["src"],
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "checkout.discard_changes.response",
      payload: {
        cwd: "/tmp/project",
        success: false,
        error: { code: "NOT_GIT_REPO", message: "Not a git repository" },
        requestId: discardRequest.requestId,
      },
    }),
  );
  await expect(discardPromise).resolves.toMatchObject({
    success: false,
    error: { code: "NOT_GIT_REPO", message: "Not a git repository" },
  });
});

test("sends plugin source identifiers unchanged for daemon-host resolution", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_plugin_source",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pluginSourceInstallation: true } });
  await connectPromise;

  const installPromise = client.installPluginSource({
    source: "owner/repository:plugins/review",
  });
  const request = parseSentFrame(mock.sent.at(-1));
  expect(request).toEqual({
    type: "plugin.source.install.request",
    requestId: expect.any(String),
    source: "owner/repository:plugins/review",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "plugin.source.install.response",
      payload: {
        requestId: request.requestId,
        plugin: {
          id: "review",
          path: "/plugins/review",
          enabled: true,
          status: "running",
        },
      },
    }),
  );

  await expect(installPromise).resolves.toMatchObject({ id: "review", status: "running" });
});

test("a connection loss rejects an in-flight file context action", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_context_disconnect",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const pending = client.deleteFileEntry({ cwd: "/tmp/project", path: "src/file.ts" });
  mock.triggerClose({ code: 1006, reason: "network lost" });

  await expect(pending).rejects.toThrow(/network lost|disconnected|closed/i);
});

test("listDirectory sends a list file explorer request and returns directory entries", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.listDirectory("/tmp/project", "src", "req-list");

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "src",
      mode: "list",
      requestId: "req-list",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "file_explorer_response",
      payload: {
        cwd: "/tmp/project",
        path: "src",
        mode: "list",
        directory: {
          path: "src",
          entries: [
            {
              name: "index.ts",
              path: "src/index.ts",
              kind: "file",
              size: 12,
              modifiedAt: "2026-05-02T00:00:00.000Z",
            },
          ],
        },
        file: null,
        error: null,
        requestId: "req-list",
      },
    }),
  );

  await expect(responsePromise).resolves.toEqual({
    path: "src",
    entries: [
      {
        name: "index.ts",
        path: "src/index.ts",
        kind: "file",
        size: 12,
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    ],
  });
});

test("readFile hides legacy base64 behind bytes", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.readFile("/tmp/project", "logo.png", "req-file");

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "logo.png",
      mode: "file",
      acceptBinary: true,
      requestId: "req-file",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "file_explorer_response",
      payload: {
        cwd: "/tmp/project",
        path: "logo.png",
        mode: "file",
        directory: null,
        file: {
          path: "logo.png",
          kind: "image",
          encoding: "base64",
          content: "aGVsbG8=",
          mimeType: "image/png",
          size: 5,
          modifiedAt: "2026-05-02T00:00:00.000Z",
        },
        error: null,
        requestId: "req-file",
      },
    }),
  );

  const result = await responsePromise;
  expect(result).toMatchObject({
    mime: "image/png",
    size: 5,
    path: "logo.png",
    kind: "image",
    modifiedAt: "2026-05-02T00:00:00.000Z",
  });
  expect(new TextDecoder().decode(result.bytes)).toBe("hello");
});

test("readFile resolves from binary file frames when the daemon supports them", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.readFile("/tmp/project", "logo.png", "req-binary");

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "logo.png",
      mode: "file",
      acceptBinary: true,
      requestId: "req-binary",
    },
  });

  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-binary",
      metadata: {
        mime: "image/png",
        size: 5,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-binary",
      payload: new TextEncoder().encode("hello"),
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-binary",
    }),
  );

  const result = await responsePromise;
  expect(result).toMatchObject({
    mime: "image/png",
    size: 5,
    path: "logo.png",
    kind: "image",
    modifiedAt: "2026-05-02T00:00:00.000Z",
  });
  expect(new TextDecoder().decode(result.bytes)).toBe("hello");
});

test("readFile drops an old daemon's over-budget binary chunks and reports the refusal", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_file_budget_compat",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.readFile("/tmp/project", "large.txt", "req-budget", 10);
  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "large.txt",
      mode: "file",
      acceptBinary: true,
      maxBytes: 10,
      requestId: "req-budget",
    },
  });

  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-budget",
      metadata: {
        mime: "text/plain",
        size: 100,
        encoding: "utf-8",
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-budget",
      payload: new Uint8Array(100),
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-budget" }),
  );

  await expect(responsePromise).rejects.toThrow("File is too large to display");
});

async function connectFileClient(clientId: string) {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId,
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  return { mock, client };
}

function sendBinaryFile(
  mock: ReturnType<typeof createMockTransport>,
  requestId: string,
  announcedSize: number,
  chunks: string[],
) {
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId,
      metadata: {
        mime: "application/octet-stream",
        size: announcedSize,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    }),
  );
  for (const chunk of chunks) {
    mock.triggerMessage(
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileChunk,
        requestId,
        payload: new TextEncoder().encode(chunk),
      }),
    );
  }
}

test("readFile with timeout 0 outlives the default request timeout", async () => {
  useHeartbeatClock();
  const { mock, client } = await connectFileClient("clsk_file_no_timeout");

  const responsePromise = client.readFile("/tmp/project", "slow.bin", "req-slow", undefined, 0);
  await vi.advanceTimersByTimeAsync(60_001);

  sendBinaryFile(mock, "req-slow", 5, ["hello"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-slow" }),
  );

  const result = await responsePromise;
  expect(result.size).toBe(5);
  expect(new TextDecoder().decode(result.bytes)).toBe("hello");
});

test("readFile rejects a binary transfer that ends before the announced size", async () => {
  const { mock, client } = await connectFileClient("clsk_file_short");

  const responsePromise = client.readFile("/tmp/project", "short.bin", "req-short");
  sendBinaryFile(mock, "req-short", 10, ["hello"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-short" }),
  );

  await expect(responsePromise).rejects.toThrow(
    "File transfer incomplete: expected 10 bytes, received 5.",
  );
});

test("readFile rejects a binary transfer that exceeds the announced size", async () => {
  const { mock, client } = await connectFileClient("clsk_file_long");

  const responsePromise = client.readFile("/tmp/project", "long.bin", "req-long");
  const settled = responsePromise.then(
    () => null,
    (error: unknown) => error,
  );
  sendBinaryFile(mock, "req-long", 4, ["hello!"]);

  expect(() =>
    mock.triggerMessage(
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-long" }),
    ),
  ).not.toThrow();
  expect(await settled).toMatchObject({
    message: "File transfer incomplete: expected 4 bytes, received 6.",
  });
});

test("uploadFile sends metadata request and file bytes as binary chunks", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.uploadFile({
    fileName: "notes.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("hello world"),
    modifiedAt: "2026-05-02T00:00:00.000Z",
    requestId: "req-upload",
    chunkSize: 5,
  });

  // Other tasks must run before a multi-chunk upload has queued all its bytes.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const framesDuringUpload = mock.sent.slice(1).map(assertUint8Array).map(decodeFileTransferFrame);
  expect(framesDuringUpload.some((frame) => frame.opcode === FileTransferOpcode.FileEnd)).toBe(
    false,
  );
  await vi.waitFor(() => {
    const frames = mock.sent.slice(1).map(assertUint8Array).map(decodeFileTransferFrame);
    expect(frames.at(-1)?.opcode).toBe(FileTransferOpcode.FileEnd);
  });

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-upload",
    },
  });
  expect(mock.sent.slice(1).map(assertUint8Array).map(decodeFileTransferFrame)).toEqual([
    {
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-upload",
      metadata: {
        mime: "text/plain",
        size: 11,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
        fileName: "notes.txt",
      },
      payload: new Uint8Array(),
    },
    {
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-upload",
      payload: new TextEncoder().encode("hello"),
    },
    {
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-upload",
      payload: new TextEncoder().encode(" worl"),
    },
    {
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-upload",
      payload: new TextEncoder().encode("d"),
    },
    {
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-upload",
      payload: new Uint8Array(),
    },
  ]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "file.upload.response",
      payload: {
        requestId: "req-upload",
        file: {
          type: "uploaded_file",
          id: "upload_req-upload",
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          path: "/tmp/paseo-uploads/upload_req-upload/notes.txt",
        },
        error: null,
      },
    }),
  );

  await expect(responsePromise).resolves.toEqual({
    requestId: "req-upload",
    file: {
      type: "uploaded_file",
      id: "upload_req-upload",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      path: "/tmp/paseo-uploads/upload_req-upload/notes.txt",
    },
    error: null,
  });
});

test("normalizes workspace_setup_progress into a workspace-scoped daemon event", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const events: Array<Parameters<Parameters<typeof client.subscribe>[0]>[0]> = [];
  client.subscribe((event) => {
    events.push(event);
  });

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace_setup_progress",
      payload: {
        workspaceId: "ws-feature-a",
        status: "running",
        detail: {
          type: "worktree_setup",
          worktreePath: "/tmp/project/.paseo/worktrees/feature-a",
          branchName: "feature-a",
          log: "phase-one\n",
          commands: [
            {
              index: 1,
              command: "npm install",
              cwd: "/tmp/project/.paseo/worktrees/feature-a",
              log: "phase-one\n",
              status: "running",
              exitCode: null,
            },
          ],
        },
        error: null,
      },
    }),
  );

  expect(events).toContainEqual({
    type: "workspace_setup_progress",
    workspaceId: "ws-feature-a",
    payload: {
      workspaceId: "ws-feature-a",
      status: "running",
      detail: {
        type: "worktree_setup",
        worktreePath: "/tmp/project/.paseo/worktrees/feature-a",
        branchName: "feature-a",
        log: "phase-one\n",
        commands: [
          {
            index: 1,
            command: "npm install",
            cwd: "/tmp/project/.paseo/worktrees/feature-a",
            log: "phase-one\n",
            status: "running",
            exitCode: null,
          },
        ],
      },
      error: null,
    },
  });
});

test("sends create_agent_request with workspace, caller identity, and fork source", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { agentRequestReceipts: true, agentSeamlessContextSwitch: true } });
  await connectPromise;

  const forkFrom = { sourceAgentId: "source-agent", boundaryMessageId: "message-1" };
  const createPromise = client.createAgent({
    idempotencyKey: "one-creation",
    provider: "codex",
    cwd: "/tmp/project/.paseo/worktrees/feature-a",
    workspaceId: "ws-feature-a",
    callerAgentId: "parent-agent",
    forkFrom,
    title: "Compat agent",
    modeId: "default",
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual(
    expect.objectContaining({
      type: "create_agent_request",
      idempotencyKey: "one-creation",
      workspaceId: "ws-feature-a",
      callerAgentId: "parent-agent",
      forkFrom,
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "compat test sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("compat test sentinel");
});

test("sends internal in create_agent_request when the host advertises internal agents", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { backgroundWorkspaces: true } });
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    background: true,
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual(
    expect.objectContaining({
      type: "create_agent_request",
      config: { provider: "codex", cwd: "/tmp/project" },
      background: true,
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "internal agent sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("internal agent sentinel");
});

test("rejects an internal create before sending when the host predates internal agents", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: {} });
  await connectPromise;

  await expect(
    client.createAgent({ provider: "codex", cwd: "/tmp/project", background: true }),
  ).rejects.toThrow("Update the host to use background workspaces.");
  expect(mock.sent).toHaveLength(0);
});

test("metadata needs a host that advertises entityMetadata and sends nothing to one that does not", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: {} });
  await connectPromise;

  const update = "Update the host to use metadata.";
  await expect(
    client.createAgent({ provider: "codex", cwd: "/tmp/project", metadata: { key: "value" } }),
  ).rejects.toThrow(update);
  await expect(
    client.createWorkspace({
      source: { kind: "directory", path: "/tmp/project" },
      metadata: { key: "value" },
    }),
  ).rejects.toThrow(update);
  await expect(client.setAgentMetadata("agent-1", { key: null })).rejects.toThrow(update);
  await expect(client.setWorkspaceMetadata("workspace-1", { key: null })).rejects.toThrow(update);
  expect(mock.sent).toHaveLength(0);
});

describe("workspace task ledger", () => {
  async function connect(features: Record<string, boolean>) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "workspace-task-ledger-test",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features });
    await connected;
    return { client, mock };
  }

  test.each([{}, { workspaceTaskLedger: false }])(
    "sends nothing unless the host advertises support (%j)",
    async (features) => {
      const { client, mock } = await connect(features);
      expect(client.supportsWorkspaceTaskLedger()).toBe(false);
      await expect(client.listWorkspaceTasks("workspace-1")).rejects.toThrow("Update the host");
      expect(mock.sent).toHaveLength(0);
    },
  );

  test("returns tasks from the correlated workspace reply", async () => {
    const { client, mock } = await connect({ workspaceTaskLedger: true });
    expect(client.supportsWorkspaceTaskLedger()).toBe(true);
    const result = client.listWorkspaceTasks("workspace-1");
    expect(mock.sent).toHaveLength(1);
    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: "workspace.tasks.list.request",
      workspaceId: "workspace-1",
      requestId: expect.any(String),
    });
    const tasks = [
      {
        taskId: "task-1",
        title: "Review startup changes",
        status: "in_progress",
        tier: "T2",
        participants: [{ agentId: "main-1" }],
        createdAt: "2026-11-24T00:00:00.000Z",
        updatedAt: "2026-11-24T00:00:00.000Z",
      },
    ];
    mock.triggerMessage(
      wrapSessionMessage({
        type: "workspace.tasks.list.response",
        payload: { workspaceId: "workspace-1", requestId: request.requestId, tasks, error: null },
      }),
    );
    await expect(result).resolves.toEqual(tasks);
  });

  test("requires a separate host capability for both blocker dispositions", async () => {
    const { client, mock } = await connect({
      workspaceTaskLedger: true,
      workspaceDurableItemsV1: true,
    });
    expect(client.supportsWorkspaceBlockerDispositions()).toBe(false);
    await expect(
      client.dismissWorkspaceDurableItem({
        workspaceId: "workspace-1",
        durableItemRequestId: "item-1",
        expectedRevision: 0,
      }),
    ).rejects.toThrow("Update the host");
    await expect(
      client.setWorkspaceTaskStatus({
        workspaceId: "workspace-1",
        taskId: "task-1",
        status: "canceled",
        expectedUpdatedAt: "2026-11-24T00:00:00.000Z",
      }),
    ).rejects.toThrow("Update the host");
    expect(mock.sent).toHaveLength(0);
  });

  test("throws the error from the correlated workspace reply", async () => {
    const { client, mock } = await connect({ workspaceTaskLedger: true });
    const result = client.listWorkspaceTasks("workspace-1");
    const request = parseSentFrame(mock.sent[0]);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "workspace.tasks.list.response",
        payload: {
          workspaceId: "workspace-1",
          requestId: request.requestId,
          tasks: [],
          error: "Workspace not found",
        },
      }),
    );
    await expect(result).rejects.toThrow("Workspace not found");
  });
});

test("workspace start point resolution and pinned creates send nothing to older hosts", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "worktree-pin-old-host",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { creationLifecycle: true } });
  await connected;

  expect(client.supportsWorkspaceFixedStartPoint()).toBe(false);
  await expect(client.resolveWorkspaceWorktreeStartPoint({ cwd: "/repo" })).rejects.toThrow(
    "Update the host",
  );
  await expect(
    client.createWorkspace({
      source: { kind: "worktree", cwd: "/repo", action: "branch-off", startPoint: "a".repeat(40) },
    }),
  ).rejects.toThrow("Update the host");
  expect(mock.sent).toHaveLength(0);

  const creation = client.createWorkspace({ source: { kind: "worktree", cwd: "/repo" } });
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({ type: "workspace.create.request", source: { kind: "worktree" } });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.create.response",
      payload: {
        requestId: request.requestId,
        workspace: null,
        setupTerminalId: null,
        error: "test response",
      },
    }),
  );
  await expect(creation).resolves.toMatchObject({ error: "test response" });
});

test("sends internal workspace creation and internal listings only to hosts that support them", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  // workspaceMultiplicity keeps the fetch on the real workspace directory RPC.
  mock.triggerOpen({
    features: { workspaceMultiplicity: true, backgroundWorkspaces: true },
  });
  await connectPromise;

  void client
    .createWorkspace({ source: { kind: "directory", path: "/tmp/project" }, background: true })
    .catch(() => undefined);
  void client.fetchWorkspaces({ filter: { includeBackground: true } }).catch(() => undefined);
  void client.fetchAgents({ filter: { includeBackground: true } }).catch(() => undefined);

  expect(mock.sent.map((frame) => parseSentFrame(frame))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "workspace.create.request", background: true }),
      expect.objectContaining({
        type: "fetch_workspaces_request",
        filter: { includeBackground: true },
      }),
      expect.objectContaining({
        type: "fetch_agents_request",
        filter: { includeBackground: true },
      }),
    ]),
  );
});

test("rejects internal workspace creation and internal listings before sending on older hosts", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: {} });
  await connectPromise;

  await expect(
    client.createWorkspace({
      source: { kind: "directory", path: "/tmp/project" },
      background: true,
    }),
  ).rejects.toThrow("Update the host to use background workspaces.");
  await expect(client.fetchWorkspaces({ filter: { includeBackground: true } })).rejects.toThrow(
    "Update the host to use background workspaces.",
  );
  expect(mock.sent).toHaveLength(0);

  // Agent listings gate on the older internalAgents feature.
  const olderMock = createMockTransport();
  const olderClient = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => olderMock.transport,
  });
  clients.push(olderClient);
  const olderConnect = olderClient.connect();
  olderMock.triggerOpen({ features: {} });
  await olderConnect;
  await expect(olderClient.fetchAgents({ filter: { includeBackground: true } })).rejects.toThrow(
    "Update the host to use background workspaces.",
  );
  expect(olderMock.sent).toHaveLength(0);
});

test("sends structured attachments with create_agent_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    initialPrompt: "Review this PR",
    attachments: [
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 123,
        title: "Fix race in worktree setup",
        url: "https://github.com/getpaseo/paseo/pull/123",
        baseRefName: "main",
        headRefName: "fix/worktree-race",
      },
    ],
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.attachments).toEqual([
    {
      type: "github_pr",
      mimeType: "application/github-pr",
      number: 123,
      title: "Fix race in worktree setup",
      url: "https://github.com/getpaseo/paseo/pull/123",
      baseRefName: "main",
      headRefName: "fix/worktree-race",
    },
  ]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "attachment test sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("attachment test sentinel");
});

test("sends structured first-agent context attachments with create_paseo_worktree_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createPaseoWorktree({
    cwd: "/tmp/project",
    worktreeSlug: "review-pr-123",
    firstAgentContext: {
      attachments: [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 123,
          title: "Fix race in worktree setup",
          url: "https://github.com/getpaseo/paseo/pull/123",
        },
      ],
    },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  const firstAgentContext = z
    .object({ attachments: z.array(z.unknown()) })
    .parse(request.firstAgentContext);
  expect(firstAgentContext.attachments).toEqual([
    {
      type: "github_pr",
      mimeType: "application/github-pr",
      number: 123,
      title: "Fix race in worktree setup",
      url: "https://github.com/getpaseo/paseo/pull/123",
    },
  ]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "create_paseo_worktree_response",
      payload: {
        requestId: request.requestId,
        workspace: null,
        error: "worktree attachment sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: request.requestId,
    workspace: null,
    error: "worktree attachment sentinel",
    setupTerminalId: null,
  });
});

test("sends project.add.request without creating a workspace", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const addPromise = client.addProject("/tmp/project", "req-add-project");

  expect(mock.sent).toHaveLength(1);
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "project.add.request",
    requestId: "req-add-project",
    cwd: "/tmp/project",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "project.add.response",
      payload: {
        requestId: "req-add-project",
        project: {
          projectId: "/tmp/project",
          projectDisplayName: "project",
          projectCustomName: null,
          projectRootPath: "/tmp/project",
          projectKind: "git",
        },
        error: null,
      },
    }),
  );

  await expect(addPromise).resolves.toEqual({
    requestId: "req-add-project",
    project: {
      projectId: "/tmp/project",
      projectDisplayName: "project",
      projectCustomName: null,
      projectRootPath: "/tmp/project",
      projectKind: "git",
    },
    error: null,
  });
});

test("marks a workspace unread through the dotted RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const markPromise = client.markWorkspaceUnread("workspace-1", "req-mark-unread");
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.mark_unread.request",
    workspaceId: "workspace-1",
    requestId: "req-mark-unread",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.mark_unread.response",
      payload: {
        requestId: "req-mark-unread",
        workspaceId: "workspace-1",
        markedAgentId: "agent-1",
        success: true,
        error: null,
      },
    }),
  );

  await expect(markPromise).resolves.toBeUndefined();
});

test("searches GitHub repositories through the dotted RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const searchPromise = client.searchGithubRepositories(
    { query: "paseo", limit: 10 },
    "req-repositories",
  );
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.github.search_repositories.request",
    query: "paseo",
    limit: 10,
    requestId: "req-repositories",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.github.search_repositories.response",
      payload: {
        status: "success",
        requestId: "req-repositories",
        repositories: [
          {
            id: "R_paseo",
            name: "paseo",
            nameWithOwner: "getpaseo/paseo",
            description: "Development environment in your pocket",
            visibility: "public",
            updatedAt: "2026-07-15T10:00:00Z",
            cloneUrl: "git@github.com:getpaseo/paseo.git",
          },
        ],
        available: true,
        error: null,
      },
    }),
  );

  await expect(searchPromise).resolves.toEqual({
    status: "success",
    requestId: "req-repositories",
    repositories: [
      {
        id: "R_paseo",
        name: "paseo",
        nameWithOwner: "getpaseo/paseo",
        description: "Development environment in your pocket",
        visibility: "public",
        updatedAt: "2026-07-15T10:00:00Z",
        cloneUrl: "git@github.com:getpaseo/paseo.git",
      },
    ],
    available: true,
    error: null,
  });
});

test("creates and registers a project directory through the dotted RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createProjectDirectory(
    { parentPath: "/tmp/projects", name: "new-project" },
    "req-create-project-directory",
  );
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "project.create_directory.request",
    parentPath: "/tmp/projects",
    name: "new-project",
    requestId: "req-create-project-directory",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "project.create_directory.response",
      payload: {
        requestId: "req-create-project-directory",
        directoryPath: "/tmp/projects/new-project",
        project: {
          projectId: "directory:/tmp/projects/new-project",
          projectDisplayName: "new-project",
          projectCustomName: null,
          projectRootPath: "/tmp/projects/new-project",
          projectKind: "non_git",
        },
        error: null,
        errorCode: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: "req-create-project-directory",
    directoryPath: "/tmp/projects/new-project",
    project: {
      projectId: "directory:/tmp/projects/new-project",
      projectDisplayName: "new-project",
      projectCustomName: null,
      projectRootPath: "/tmp/projects/new-project",
      projectKind: "non_git",
    },
    error: null,
    errorCode: null,
  });
});

test("sends first-agent prompt context with workspace.create.request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createWorkspace(
    {
      source: {
        kind: "directory",
        path: "/tmp/project",
        projectId: "local:/tmp/project",
      },
      firstAgentContext: {
        prompt: "Fix login bug",
        attachments: [],
      },
    },
    "req-local-title",
  );

  expect(mock.sent).toHaveLength(1);
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.create.request",
    requestId: "req-local-title",
    source: {
      kind: "directory",
      path: "/tmp/project",
      projectId: "local:/tmp/project",
    },
    firstAgentContext: {
      prompt: "Fix login bug",
      attachments: [],
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.create.response",
      payload: {
        requestId: "req-local-title",
        workspace: null,
        error: "local title sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: "req-local-title",
    workspace: null,
    error: "local title sentinel",
    setupTerminalId: null,
  });
});

test("sends project.remove.request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const removePromise = client.removeProject("remote:github.com/acme/app", "req-remove-project");

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "project.remove.request",
    requestId: "req-remove-project",
    projectId: "remote:github.com/acme/app",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "project.remove.response",
      payload: {
        requestId: "req-remove-project",
        projectId: "remote:github.com/acme/app",
        accepted: true,
        removedWorkspaceIds: ["ws-main"],
        error: null,
      },
    }),
  );

  await expect(removePromise).resolves.toEqual({ removedWorkspaceIds: ["ws-main"] });
});

test("sends worktree base-ref fields in create_paseo_worktree_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createPaseoWorktree(
    {
      cwd: "/tmp/project",
      projectId: "remote:github.com/acme/project",
      worktreeSlug: "review-pr-123",
      refName: "feature/worktree-base-ref",
      action: "checkout",
      githubPrNumber: 123,
    },
    "req-worktree-ref",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "create_paseo_worktree_request",
    cwd: "/tmp/project",
    projectId: "remote:github.com/acme/project",
    worktreeSlug: "review-pr-123",
    refName: "feature/worktree-base-ref",
    action: "checkout",
    githubPrNumber: 123,
    requestId: "req-worktree-ref",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "create_paseo_worktree_response",
      payload: {
        requestId: request.requestId,
        workspace: null,
        error: "worktree ref fields sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: request.requestId,
    workspace: null,
    error: "worktree ref fields sentinel",
    setupTerminalId: null,
  });
});

test("omitting create_paseo_worktree_request worktree base-ref fields preserves legacy wire shape", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createPaseoWorktree(
    {
      cwd: "/tmp/project",
      worktreeSlug: "feature-a",
    },
    "req-worktree-legacy",
  );

  expect(assertStr(mock.sent[0])).toBe(
    JSON.stringify({
      type: "session",
      message: {
        type: "create_paseo_worktree_request",
        cwd: "/tmp/project",
        worktreeSlug: "feature-a",
        requestId: "req-worktree-legacy",
      },
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "create_paseo_worktree_response",
      payload: {
        requestId: "req-worktree-legacy",
        workspace: null,
        error: "legacy worktree shape sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: "req-worktree-legacy",
    workspace: null,
    error: "legacy worktree shape sentinel",
    setupTerminalId: null,
  });
});

test("sends explicit shutdown_server_request via shutdownServer", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  expect(typeof client.shutdownServer).toBe("function");
  const promise = client.shutdownServer({ requestId: "req-shutdown-1" });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "shutdown_server_request",
    requestId: "req-shutdown-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "shutdown_requested",
        clientId: "clsk_unit_test",
        requestId: "req-shutdown-1",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    status: "shutdown_requested",
    clientId: "clsk_unit_test",
    requestId: "req-shutdown-1",
  });
});

test("restartServer rejects agent resume when the daemon lacks support", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  await expect(
    client.restartServer(undefined, "req-restart-resume", { resumeAgents: true }),
  ).rejects.toThrow("cannot save running agents");
  expect(mock.sent).toHaveLength(0);
});

test("restartServer remains restart-only and sends restart_server_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.restartServer("settings_update", "req-restart-1");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "restart_server_request",
    reason: "settings_update",
    requestId: "req-restart-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "restart_requested",
        clientId: "clsk_unit_test",
        reason: "settings_update",
        requestId: "req-restart-1",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    status: "restart_requested",
    clientId: "clsk_unit_test",
    reason: "settings_update",
    requestId: "req-restart-1",
  });
});

test("transitions out of connecting when connect timeout elapses", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      connectTimeoutMs: 100,
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const pendingConnect = client.connect().then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error }),
    );
    expect(client.getConnectionState().status).toBe("connecting");

    await vi.advanceTimersByTimeAsync(120);
    const result = await pendingConnect;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      if (result.error instanceof Error) {
        expect(result.error.message).toContain("Connection timed out");
      }
    }
    expect(client.getConnectionState().status).toBe("disconnected");
  } finally {
    vi.useRealTimers();
  }
});

test("reconnects after relay close with replaced-by-new-connection reason", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const first = createMockTransport();
    const second = createMockTransport();
    const transports = [first, second];
    let transportIndex = 0;

    const client = new DaemonClient({
      url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
      clientId: "clsk_test",
      logger,
      reconnect: {
        enabled: true,
        baseDelayMs: 5,
        maxDelayMs: 5,
      },
      transportFactory: () => {
        const next = transports[Math.min(transportIndex, transports.length - 1)];
        transportIndex += 1;
        return next.transport;
      },
    });
    clients.push(client);

    const connectPromise = client.connect();
    first.triggerOpen();
    await connectPromise;
    expect(client.getConnectionState().status).toBe("connected");

    first.triggerClose({ code: 1008, reason: "Replaced by new connection" });
    expect(client.getConnectionState().status).toBe("disconnected");

    await vi.advanceTimersByTimeAsync(10);
    expect(client.getConnectionState().status).toBe("connecting");

    second.triggerOpen();
    expect(client.getConnectionState().status).toBe("connected");
  } finally {
    vi.useRealTimers();
  }
});

test("stops reconnecting after the transport closes for an endpoint security failure", async () => {
  const close = { code: 4002, reason: "legacy security below required minimum" };
  const error = "Endpoint security handshake failed: legacy security below required minimum";
  useHeartbeatClock();
  try {
    let attempts = 0;
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
      clientId: "clsk_security_close_test",
      e2ee: { enabled: true, daemonPublicKeyB64: "daemon-public-key" },
      reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
      transportFactory: () => {
        attempts += 1;
        return mock.transport;
      },
    });
    clients.push(client);

    const connecting = client.connect();
    void connecting.catch(() => {});
    await vi.waitFor(() => expect(attempts).toBe(1));
    mock.triggerClose(close);

    await expect(connecting).rejects.toThrow(error);
    await vi.advanceTimersByTimeAsync(50);
    expect(attempts).toBe(1);
    expect(client.getConnectionState().status).toBe("disconnected");
    expect(client.lastError).toContain(error);
  } finally {
    vi.useRealTimers();
  }
});

test("requires non-empty clientId", () => {
  expect(() => {
    const _client = new DaemonClient({
      url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
      clientId: "",
      reconnect: { enabled: false },
    });
    void _client;
  }).toThrow("Daemon client requires a non-empty clientId");
});

test("requires non-empty clientId for direct connections", () => {
  expect(() => {
    const _client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "   ",
      reconnect: { enabled: false },
    });
    void _client;
  }).toThrow("Daemon client requires a non-empty clientId");
});

test("logs configured runtime generation in connection transition events", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    runtimeGeneration: 7,
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const transitionPayloads = logger.debug.mock.calls.filter(
    ([, message]) => message === "DaemonClientTransition",
  );
  expect(transitionPayloads.length).toBeGreaterThan(0);
  for (const [payload] of transitionPayloads) {
    expect(
      z.object({ generation: z.number().nullable().optional() }).parse(payload).generation,
    ).toBe(7);
  }
});

test("closing a client while subscription releases are in flight reports only the disposal", async () => {
  const mock = createMockTransport();
  let transportsCreated = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      transportsCreated += 1;
      return mock.transport;
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const subscriptions = ["/tmp/one", "/tmp/two"].map((cwd) =>
    client.observeCheckoutDiff(cwd, { mode: "uncommitted" }),
  );
  await vi.waitFor(() => expect(mock.sent).toHaveLength(2));
  for (const [index, frame] of [...mock.sent].entries()) {
    const request = parseSentFrame(frame);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: `checkout-sub-${index}`,
          cwd: request.cwd,
          files: [],
          error: null,
          requestId: request.requestId,
        },
      }),
    );
  }
  await Promise.all(subscriptions.map((subscription) => subscription.ready));

  // The host runtime releases its handlers and closes the previous client without waiting.
  const releases = subscriptions.map((subscription) =>
    subscription.release().catch(() => undefined),
  );
  await vi.waitFor(() => expect(mock.sent).toHaveLength(4));

  const statuses: string[] = [];
  client.subscribeConnectionStatus((state) => statuses.push(state.status));
  statuses.length = 0;

  await client.close();
  await Promise.all(releases);
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(statuses).toEqual(["disposed"]);
  expect(client.lastError).toBeNull();
  expect(transportsCreated).toBe(1);
});

test("subscribes to checkout diff updates via RPC handshake", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const subscription = client.observeCheckoutDiff("/tmp/project", { mode: "uncommitted" });
  const promise = subscription.ready;
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("subscribe_checkout_diff_request");
  expect(request.subscriptionId).toBeUndefined();
  expect(request.cwd).toBe("/tmp/project");
  expect(request.compare).toEqual({ mode: "uncommitted" });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: "checkout-sub-1",
          cwd: "/tmp/project",
          files: [],
          error: null,
          requestId: request.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    subscriptionId: "checkout-sub-1",
    cwd: "/tmp/project",
    files: [],
    error: null,
    requestId: request.requestId,
  });
});

test("getCheckoutDiff reads a snapshot without creating a subscription", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getCheckoutDiff("/tmp/project", { mode: "base", baseRef: "main" });

  expect(mock.sent).toHaveLength(1);
  const subscribeRequest = parseSentFrame(mock.sent[0]);
  expect(subscribeRequest.type).toBe("checkout.diff.get.request");
  expect(subscribeRequest.cwd).toBe("/tmp/project");
  expect(subscribeRequest.compare).toEqual({
    mode: "base",
    baseRef: "main",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.diff.get.response",
        payload: {
          cwd: "/tmp/project",
          files: [],
          error: null,
          requestId: subscribeRequest.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    files: [],
    error: null,
    requestId: subscribeRequest.requestId,
  });

  expect(mock.sent).toHaveLength(1);
});

test("requests branch suggestions via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getBranchSuggestions(
    { cwd: "/tmp/project", query: "mai", limit: 5 },
    "req-branches",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("branch_suggestions_request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.query).toBe("mai");
  expect(request.limit).toBe(5);
  expect(request.requestId).toBe("req-branches");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "branch_suggestions_response",
        payload: {
          branches: ["main"],
          error: null,
          requestId: "req-branches",
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    branches: ["main"],
    error: null,
    requestId: "req-branches",
  });
});

test("reads project config via correlated RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.readProjectConfig("/repo/app", "read-project-config-1");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "read_project_config_request",
    requestId: "read-project-config-1",
    repoRoot: "/repo/app",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "read_project_config_response",
      payload: {
        requestId: "read-project-config-1",
        repoRoot: "/repo/app",
        ok: true,
        config: { worktree: { setup: "npm install" } },
        revision: { mtimeMs: 10, size: 20 },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "read-project-config-1",
    repoRoot: "/repo/app",
    ok: true,
    config: { worktree: { setup: "npm install" } },
    revision: { mtimeMs: 10, size: 20 },
  });
});

test("writes project config via correlated RPC and returns inline failures", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.writeProjectConfig({
    requestId: "write-project-config-1",
    repoRoot: "/repo/app",
    config: { worktree: { setup: ["npm install"] } },
    expectedRevision: { mtimeMs: 10, size: 20 },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "write_project_config_request",
    requestId: "write-project-config-1",
    repoRoot: "/repo/app",
    config: { worktree: { setup: ["npm install"] } },
    expectedRevision: { mtimeMs: 10, size: 20 },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "write_project_config_response",
      payload: {
        requestId: "write-project-config-1",
        repoRoot: "/repo/app",
        ok: false,
        error: {
          code: "stale_project_config",
          currentRevision: { mtimeMs: 11, size: 21 },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "write-project-config-1",
    repoRoot: "/repo/app",
    ok: false,
    error: {
      code: "stale_project_config",
      currentRevision: { mtimeMs: 11, size: 21 },
    },
  });
});

test("requests directory suggestions via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getDirectorySuggestions(
    {
      query: "proj",
      limit: 10,
      cwd: "/tmp/project",
      includeFiles: true,
      includeDirectories: true,
      matchMode: "suffix",
    },
    "req-directories",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("directory_suggestions_request");
  expect(request.query).toBe("proj");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.includeFiles).toBe(true);
  expect(request.includeDirectories).toBe(true);
  expect(request.matchMode).toBe("suffix");
  expect(request.limit).toBe(10);
  expect(request.requestId).toBe("req-directories");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "directory_suggestions_response",
        payload: {
          directories: ["/Users/test/projects/paseo"],
          entries: [{ path: "README.md", kind: "file" }],
          error: null,
          requestId: "req-directories",
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    directories: ["/Users/test/projects/paseo"],
    entries: [{ path: "README.md", kind: "file" }],
    error: null,
    requestId: "req-directories",
  });
});

test("requests checkout merge from base via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutMergeFromBase(
    "/tmp/project",
    { baseRef: "main", requireCleanTarget: true },
    "req-merge-from-base",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout_merge_from_base_request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.baseRef).toBe("main");
  expect(request.requireCleanTarget).toBe(true);
  expect(request.requestId).toBe("req-merge-from-base");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout_merge_from_base_response",
        payload: {
          cwd: "/tmp/project",
          requestId: "req-merge-from-base",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    requestId: "req-merge-from-base",
    success: true,
    error: null,
  });
});

test("requests GitHub auto-merge enable via namespaced RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutGithubSetAutoMerge(
    "/tmp/project",
    { enabled: true, method: "squash" },
    "req-enable-auto-merge",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout.github.set_auto_merge.request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.enabled).toBe(true);
  expect(request.mergeMethod).toBe("squash");
  expect(request.requestId).toBe("req-enable-auto-merge");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.github.set_auto_merge.response",
        payload: {
          cwd: "/tmp/project",
          enabled: true,
          requestId: "req-enable-auto-merge",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    enabled: true,
    requestId: "req-enable-auto-merge",
    success: true,
    error: null,
  });
});

test("requests GitHub auto-merge disable via namespaced RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutGithubSetAutoMerge(
    "/tmp/project",
    { enabled: false },
    "req-disable-auto-merge",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout.github.set_auto_merge.request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.enabled).toBe(false);
  expect(request.mergeMethod).toBeUndefined();
  expect(request.requestId).toBe("req-disable-auto-merge");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.github.set_auto_merge.response",
        payload: {
          cwd: "/tmp/project",
          enabled: false,
          requestId: "req-disable-auto-merge",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    enabled: false,
    requestId: "req-disable-auto-merge",
    success: true,
    error: null,
  });
});

test("requests GitHub check details via namespaced RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutGithubGetCheckDetails(
    {
      cwd: "/tmp/project",
      repoOwner: "getpaseo",
      repoName: "paseo",
      checkRunId: 12345,
      workflowRunId: 456,
    },
    "req-check-details",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "checkout.github.get_check_details.request",
    cwd: "/tmp/project",
    repoOwner: "getpaseo",
    repoName: "paseo",
    checkRunId: 12345,
    workflowRunId: 456,
    requestId: "req-check-details",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.github.get_check_details.response",
        payload: {
          cwd: "/tmp/project",
          requestId: "req-check-details",
          success: true,
          details: {
            checkRunId: 12345,
            workflowRunId: 456,
            name: "server-tests",
            status: "completed",
            conclusion: "failure",
            annotations: [],
            failedJobs: [],
            truncated: false,
          },
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    requestId: "req-check-details",
    success: true,
    details: {
      checkRunId: 12345,
      workflowRunId: 456,
      name: "server-tests",
      status: "completed",
      conclusion: "failure",
      annotations: [],
      failedJobs: [],
      truncated: false,
    },
    error: null,
  });
});

test("requests checkout pull via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutPull("/tmp/project", "req-pull");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout_pull_request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.requestId).toBe("req-pull");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout_pull_response",
        payload: {
          cwd: "/tmp/project",
          requestId: "req-pull",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    requestId: "req-pull",
    success: true,
    error: null,
  });
});

test("renames a branch via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.renameBranch({
    cwd: "/tmp/project",
    branch: "feature/new-name",
    requestId: "req-rename-branch",
  });

  expect(mock.sent).toHaveLength(1);
  const request = JSON.parse(assertStr(mock.sent[0])) as {
    type: "session";
    message: {
      type: "checkout.rename_branch.request";
      cwd: string;
      branch: string;
      requestId: string;
    };
  };
  expect(request.message.type).toBe("checkout.rename_branch.request");
  expect(request.message.cwd).toBe("/tmp/project");
  expect(request.message.branch).toBe("feature/new-name");
  expect(request.message.requestId).toBe("req-rename-branch");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.rename_branch.response",
        payload: {
          requestId: "req-rename-branch",
          success: true,
          cwd: "/tmp/project",
          currentBranch: "feature/new-name",
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "req-rename-branch",
    success: true,
    cwd: "/tmp/project",
    currentBranch: "feature/new-name",
    error: null,
  });
});

test("returns renameBranch business failures", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.renameBranch({
    cwd: "/tmp/project",
    branch: "already-exists",
    requestId: "req-rename-branch-fail",
  });

  expect(mock.sent).toHaveLength(1);

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.rename_branch.response",
        payload: {
          requestId: "req-rename-branch-fail",
          success: false,
          cwd: "/tmp/project",
          currentBranch: null,
          error: { code: "NOT_ALLOWED", message: "Branch already exists" },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "req-rename-branch-fail",
    success: false,
    cwd: "/tmp/project",
    currentBranch: null,
    error: { code: "NOT_ALLOWED", message: "Branch already exists" },
  });
});

test("resubscribes checkout diff streams after reconnect", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const observation = client.observeCheckoutDiff("/tmp/project", { mode: "base", baseRef: "main" });
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const first = parseSentFrame(mock.sent[0]);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_checkout_diff_response",
      payload: {
        requestId: first.requestId,
        subscriptionId: "server-first",
        cwd: "/tmp/project",
        files: [],
        error: null,
      },
    }),
  );
  await observation.ready;
  mock.triggerClose();
  const reconnect = client.connect();
  mock.triggerOpen();
  await reconnect;
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "subscribe_checkout_diff_request",
    cwd: "/tmp/project",
    compare: { mode: "base", baseRef: "main" },
  });
  expect(request.subscriptionId).toBeUndefined();
  expect(request.requestId).not.toBe(first.requestId);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_checkout_diff_response",
      payload: {
        requestId: request.requestId,
        subscriptionId: "server-second",
        cwd: "/tmp/project",
        files: [],
        error: null,
      },
    }),
  );
  await vi.waitFor(() => expect(observation.subscriptionId).toBe("server-second"));
});

test("fetches agents via RPC with filters, sort, and pagination", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchAgents({
    filter: { labels: { surface: "workspace" } },
    sort: [
      { key: "status_priority", direction: "asc" },
      { key: "created_at", direction: "desc" },
    ],
    page: { limit: 25, cursor: "cursor-1" },
    subscribe: {},
  });

  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("fetch_agents_request");
  expect(request.sort).toEqual([
    { key: "status_priority", direction: "asc" },
    { key: "created_at", direction: "desc" },
  ]);
  expect(request.page).toEqual({ limit: 25, cursor: "cursor-1" });
  expect(request.subscribe).toEqual({});

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          subscriptionId: "sub-1",
          entries: [],
          pageInfo: {
            nextCursor: null,
            prevCursor: "cursor-1",
            hasMore: false,
          },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: request.requestId,
    subscriptionId: "sub-1",
    subscription: expect.objectContaining({
      subscriptionId: "sub-1",
      release: expect.any(Function),
    }),
    entries: [],
    pageInfo: {
      nextCursor: null,
      prevCursor: "cursor-1",
      hasMore: false,
    },
  });
});

test("detaches an agent through the namespaced detach RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.detachAgent("child-agent");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "agent.detach.request",
    agentId: "child-agent",
  });
  expect(typeof request.requestId).toBe("string");

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.detach.response",
      payload: {
        requestId: request.requestId,
        agentId: "child-agent",
        accepted: true,
        error: null,
      },
    }),
  );

  await expect(promise).resolves.toBeUndefined();
});

describe("moving an agent to a workspace", () => {
  function createMoveClient() {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    return { client, mock };
  }

  test("sends the trimmed idempotency key and returns the workspace ID", async () => {
    const { client, mock } = createMoveClient();
    const connecting = client.connect();
    mock.triggerOpen({ features: { agentMoveToWorkspace: true } });
    await connecting;

    const move = client.moveAgentToWorkspace("child-agent", { idempotencyKey: "  move-1  " });

    expect(mock.sent).toHaveLength(1);
    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: "agent.move_to_workspace.request",
      agentId: "child-agent",
      idempotencyKey: "move-1",
      requestId: expect.any(String),
    });

    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent.move_to_workspace.response",
        payload: {
          requestId: request.requestId,
          agentId: "child-agent",
          accepted: true,
          workspaceId: "ws-1",
          error: null,
        },
      }),
    );

    await expect(move).resolves.toEqual({ workspaceId: "ws-1" });
  });

  test.each([
    {
      accepted: false,
      workspaceId: "ws-1",
      error: "Agent cannot move",
      expectedError: "Agent cannot move",
    },
    {
      accepted: true,
      workspaceId: null,
      error: null,
      expectedError: "moveAgentToWorkspace rejected",
    },
  ])(
    "throws when accepted=$accepted and workspaceId=$workspaceId",
    async ({ accepted, workspaceId, error, expectedError }) => {
      const { client, mock } = createMoveClient();
      const connecting = client.connect();
      mock.triggerOpen({ features: { agentMoveToWorkspace: true } });
      await connecting;

      const move = client.moveAgentToWorkspace("child-agent", { idempotencyKey: "   " });
      const request = parseSentFrame(mock.sent[0]);
      expect(request).not.toHaveProperty("idempotencyKey");

      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.move_to_workspace.response",
          payload: {
            requestId: request.requestId,
            agentId: "child-agent",
            accepted,
            workspaceId,
            error,
          },
        }),
      );

      await expect(move).rejects.toThrow(expectedError);
    },
  );
});

describe("resident specialists and session reset", () => {
  async function connectClient(features: Record<string, boolean> = {}) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features });
    await connecting;
    return { client, mock };
  }

  test("does not send requests to a host that has not advertised the capability", async () => {
    const { client, mock } = await connectClient();
    await expect(client.setAgentResident("child", true)).rejects.toThrow("Update the host");
    await expect(client.createResidentAgent("parent", "review")).rejects.toThrow("Update the host");
    await expect(client.resetAgentSession("child")).rejects.toThrow("Update the host");
    expect(mock.sent).toHaveLength(0);
  });

  test("unbinds an existing specialist and returns a reused specialist from its matching reply", async () => {
    const { client, mock } = await connectClient({ agentResidentSpecialists: true });
    const { agents } = createPaseoApi(client);
    const unset = agents.ref("child").setResident(false, { requestId: "unset" });
    const create = agents.createResident({
      parentAgentId: "parent",
      profileId: "review-profile",
      requestId: "create",
      roleSlug: "code-review",
      urgentReport: false,
      keepAlive: true,
    });
    expect(mock.sent.map(parseSentFrame)).toEqual([
      { type: "agent.resident.set.request", agentId: "child", resident: false, requestId: "unset" },
      {
        type: "agent.resident.create.request",
        parentAgentId: "parent",
        profileId: "review-profile",
        roleSlug: "code-review",
        urgentReport: false,
        keepAlive: true,
        requestId: "create",
      },
    ]);

    const reply = (type: string, payload: Record<string, unknown>) =>
      mock.triggerMessage(wrapSessionMessage({ type, payload }));
    reply("agent.resident.create.response", {
      agentId: "other-child",
      accepted: true,
      created: true,
      error: null,
      requestId: "unset",
    });
    reply("agent.resident.create.response", {
      agentId: "existing-child",
      accepted: true,
      created: false,
      error: null,
      requestId: "create",
    });
    reply("agent.resident.set.response", {
      agentId: "child",
      accepted: true,
      error: null,
      requestId: "unset",
    });
    await expect(unset).resolves.toBeUndefined();
    await expect(create).resolves.toEqual({ agentId: "existing-child", created: false });
  });

  test("forwards reset flags and surfaces the host's error", async () => {
    const { client, mock } = await connectClient({ agentSessionReset: true });
    const result = createPaseoApi(client).agents.ref("agent").resetSession({
      interrupt: false,
      clearVisibleTimeline: true,
    });
    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: "agent.session.reset.request",
      agentId: "agent",
      interrupt: false,
      clearVisibleTimeline: true,
      requestId: expect.any(String),
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent.session.reset.response",
        payload: {
          requestId: request.requestId,
          agentId: "agent",
          accepted: false,
          error: "Agent is running",
        },
      }),
    );
    await expect(result).rejects.toThrow("Agent is running");
  });
});

describe("agent hierarchy control", () => {
  async function connectHierarchyClient() {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { agentHierarchyControl: true } });
    await connecting;
    return { client, mock };
  }

  test.each([
    { accepted: true, enabled: true, workspaceId: "ws-1", error: null, expectedError: null },
    { accepted: true, enabled: false, workspaceId: null, error: null, expectedError: null },
    {
      accepted: false,
      enabled: false,
      workspaceId: null,
      error: "Main control already assigned",
      expectedError: "Main control already assigned",
    },
    {
      accepted: false,
      enabled: false,
      workspaceId: null,
      error: null,
      expectedError: "setAgentMainControl rejected",
    },
  ])(
    "sets main control with accepted=$accepted, enabled=$enabled, error=$error",
    async ({ accepted, enabled, workspaceId, error, expectedError }) => {
      const { client, mock } = await connectHierarchyClient();
      const requestedEnabled = !accepted || enabled;
      const result = client.setAgentMainControl("agent-1", requestedEnabled);

      expect(mock.sent).toHaveLength(1);
      const request = parseSentFrame(mock.sent[0]);
      expect(request).toEqual({
        type: "agent.set_main.request",
        agentId: "agent-1",
        enabled: requestedEnabled,
        requestId: expect.any(String),
      });

      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.set_main.response",
          payload: {
            requestId: request.requestId,
            agentId: "agent-1",
            accepted,
            enabled,
            workspaceId,
            error,
          },
        }),
      );

      if (expectedError === null) {
        await expect(result).resolves.toEqual({ enabled, workspaceId });
      } else {
        await expect(result).rejects.toThrow(expectedError);
      }
    },
  );

  test.each([true, undefined])(
    "requests a Main Control handoff and accepts archivedSource=%s",
    async (archivedSource) => {
      const { client, mock } = await connectHierarchyClient();
      const result = client.setAgentMainControl("target", true, {
        handoffFromAgentId: "source",
        archiveSource: true,
      });
      const request = parseSentFrame(mock.sent[0]);
      expect(request).toEqual({
        type: "agent.set_main.request",
        requestId: expect.any(String),
        agentId: "target",
        enabled: true,
        handoffFromAgentId: "source",
        archiveSource: true,
      });
      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.set_main.response",
          payload: {
            requestId: request.requestId,
            agentId: "target",
            accepted: true,
            enabled: true,
            workspaceId: "workspace",
            error: null,
            ...(archivedSource === undefined ? {} : { archivedSource }),
          },
        }),
      );
      await expect(result).resolves.toStrictEqual({
        enabled: true,
        workspaceId: "workspace",
        ...(archivedSource === undefined ? {} : { archivedSource }),
      });
    },
  );

  test.each([
    { accepted: true, parentAgentId: "parent-agent", error: null, expectedError: null },
    {
      accepted: false,
      parentAgentId: "old-parent",
      error: "Parent unavailable",
      expectedError: "Parent unavailable",
    },
    {
      accepted: true,
      parentAgentId: null,
      error: null,
      expectedError: "setAgentParent rejected",
    },
  ])(
    "sets the parent with accepted=$accepted and parentAgentId=$parentAgentId",
    async ({ accepted, parentAgentId, error, expectedError }) => {
      const { client, mock } = await connectHierarchyClient();
      const result = client.setAgentParent("agent-1", "parent-agent");

      expect(mock.sent).toHaveLength(1);
      const request = parseSentFrame(mock.sent[0]);
      expect(request).toEqual({
        type: "agent.set_parent.request",
        agentId: "agent-1",
        parentAgentId: "parent-agent",
        requestId: expect.any(String),
      });

      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.set_parent.response",
          payload: {
            requestId: request.requestId,
            agentId: "agent-1",
            accepted,
            parentAgentId,
            error,
          },
        }),
      );

      if (expectedError === null) {
        await expect(result).resolves.toEqual({ parentAgentId });
      } else {
        await expect(result).rejects.toThrow(expectedError);
      }
    },
  );
});

test("sends active-scoped fetch_agents_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchAgents({
    scope: "active",
    page: { limit: 50 },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "fetch_agents_request",
    scope: "active",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          entries: [],
          pageInfo: {
            nextCursor: null,
            prevCursor: null,
            hasMore: false,
          },
        },
      },
    }),
  );

  await expect(promise).resolves.toMatchObject({
    requestId: request.requestId,
    entries: [],
  });
});

test("fetches paginated agent history separately from active agents", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchAgentHistory({
    page: { limit: 25, cursor: "cursor-1" },
    sort: [{ key: "updated_at", direction: "desc" }],
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("fetch_agent_history_request");
  expect(request.page).toEqual({ limit: 25, cursor: "cursor-1" });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_agent_history_response",
        payload: {
          requestId: request.requestId,
          entries: [],
          pageInfo: {
            nextCursor: null,
            prevCursor: "cursor-1",
            hasMore: false,
          },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: request.requestId,
    entries: [],
    pageInfo: {
      nextCursor: null,
      prevCursor: "cursor-1",
      hasMore: false,
    },
  });
});

test("fetches scoped recent provider sessions", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchRecentProviderSessions({
    cwd: "/tmp/repo",
    providers: ["my-claude"],
    since: "2026-04-30T00:00:00.000Z",
    limit: 25,
    query: "invoice",
  });

  expect(mock.sent).toHaveLength(1);
  const request = JSON.parse(String(mock.sent[0])) as {
    type: "session";
    message: {
      type: "fetch_recent_provider_sessions_request";
      requestId: string;
      cwd?: string;
      providers?: string[];
      since?: string;
      limit?: number;
      query?: string;
    };
  };
  expect(request.message).toMatchObject({
    type: "fetch_recent_provider_sessions_request",
    cwd: "/tmp/repo",
    providers: ["my-claude"],
    since: "2026-04-30T00:00:00.000Z",
    limit: 25,
    query: "invoice",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_recent_provider_sessions_response",
        payload: {
          requestId: request.message.requestId,
          entries: [
            {
              providerId: "codex",
              providerLabel: "Codex",
              providerHandleId: "thread-1",
              cwd: "/tmp/repo",
              title: "Import me",
              firstPromptPreview: "first prompt",
              lastPromptPreview: "last prompt",
              lastActivityAt: "2026-04-30T12:34:56.000Z",
            },
          ],
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: request.message.requestId,
    entries: [
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "thread-1",
        cwd: "/tmp/repo",
        title: "Import me",
        firstPromptPreview: "first prompt",
        lastPromptPreview: "last prompt",
        lastActivityAt: "2026-04-30T12:34:56.000Z",
      },
    ],
  });
});

test("imports an agent by provider handle id", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.importAgent({
    providerId: "custom-codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
  });

  expect(mock.sent).toHaveLength(1);
  const request = JSON.parse(String(mock.sent[0])) as {
    type: "session";
    message: {
      type: "import_agent_request";
      requestId: string;
      providerId?: string;
      providerHandleId?: string;
      sessionId?: string;
      cwd?: string;
    };
  };
  expect(request.message).toMatchObject({
    type: "import_agent_request",
    providerId: "custom-codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
  });
  expect(request.message).not.toHaveProperty("sessionId");

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_resumed",
        requestId: request.message.requestId,
        agentId: "agent-1",
        timelineSize: 0,
        agent: {
          id: "agent-1",
          provider: "custom-codex",
          cwd: "/tmp/repo",
          model: null,
          features: [],
          thinkingOptionId: null,
          effectiveThinkingOptionId: null,
          createdAt: "2026-04-30T00:00:00.000Z",
          updatedAt: "2026-04-30T00:00:00.000Z",
          lastUserMessageAt: null,
          status: "idle",
          capabilities: {
            supportsStreaming: false,
            supportsSessionPersistence: false,
            supportsDynamicModes: false,
            supportsMcpServers: false,
            supportsReasoningStream: false,
            supportsToolInvocations: false,
          },
          currentModeId: null,
          availableModes: [],
          pendingPermissions: [],
          persistence: {
            provider: "custom-codex",
            sessionId: "thread-1",
            nativeHandle: "thread-1",
          },
          title: null,
          labels: {},
          requiresAttention: false,
          attentionReason: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toMatchObject({
    id: "agent-1",
    provider: "custom-codex",
  });
});

test("uses server-provided dictation finish timeout budget", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const finishPromise = client.finishDictationStream("dict-1", 0);
  const finishError = finishPromise.then(
    () => null,
    (error) => error,
  );

  expect(mock.sent).toHaveLength(1);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId: "dict-1",
        timeoutMs: 100,
      },
    }),
  );

  await vi.advanceTimersByTimeAsync(5_101);
  const error = await finishError;
  expect(error).toBeInstanceOf(Error);
  if (error instanceof Error) {
    expect(error.message).toContain("Timeout waiting for dictation finalization (5100ms)");
  }

  vi.useRealTimers();
});

test("resolves dictation finish when final arrives after finish accepted", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const finishPromise = client.finishDictationStream("dict-2", 1);
  expect(mock.sent).toHaveLength(1);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId: "dict-2",
        timeoutMs: 1000,
      },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_final",
      payload: {
        dictationId: "dict-2",
        text: "hello",
      },
    }),
  );

  await expect(finishPromise).resolves.toEqual({
    dictationId: "dict-2",
    text: "hello",
  });
});

test("cancels waiters when send fails (no leaked timeouts)", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();
  let sendCount = 0;

  const transportFactory = () => ({
    ...mock.transport,
    send: () => {
      sendCount += 1;
      if (sendCount > 1) {
        throw new Error("boom");
      }
    },
  });

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getCheckoutStatus("/tmp/project");
  await expect(promise).rejects.toThrow("boom");

  // Ensure we didn't leave a waiter behind that will reject later.
  const internal = client as unknown as { waiters: Set<unknown> };
  expect(internal.waiters.size).toBe(0);

  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
});

test("lists available providers via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listAvailableProviders();
  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("list_available_providers_request");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "list_available_providers_response",
        payload: {
          providers: [
            { provider: "claude", available: true, error: null },
            { provider: "codex", available: false, error: "Missing binary" },
          ],
          error: null,
          fetchedAt: "2026-02-12T00:00:00.000Z",
          requestId: request.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    providers: [
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: false, error: "Missing binary" },
    ],
    error: null,
    fetchedAt: "2026-02-12T00:00:00.000Z",
    requestId: request.requestId,
  });
});

test("requests provider snapshots conditionally and expands the compact response", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_provider_snapshot_test",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getProvidersSnapshot({ cwd: "/repo", ifNoneMatch: "previous-hash" });
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "get_providers_snapshot_request",
    cwd: "/repo",
    ifNoneMatch: "previous-hash",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "get_providers_snapshot_response",
      payload: {
        entries: [],
        compactSnapshot: {
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [
                { id: "model-a", label: "Model A", thinkingSet: 0 },
                { id: "model-b", label: "Model B", thinkingSet: 0 },
              ],
            },
          ],
          thinkingSets: [
            {
              options: [{ id: "high", label: "High", isDefault: true }],
              defaultOptionId: "high",
            },
          ],
        },
        snapshotHash: "next-hash",
        generatedAt: "2026-08-04T00:00:00.000Z",
        requestId: request.requestId,
      },
    }),
  );

  const response = await promise;
  expect(response.entries[0]?.models).toEqual([
    {
      provider: "pi",
      id: "model-a",
      label: "Model A",
      thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
      defaultThinkingOptionId: "high",
    },
    {
      provider: "pi",
      id: "model-b",
      label: "Model B",
      thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
      defaultThinkingOptionId: "high",
    },
  ]);
  expect(response.entries[0]?.models?.[0]?.thinkingOptions).toBe(
    response.entries[0]?.models?.[1]?.thinkingOptions,
  );
});

test("lists commands with draft config via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands({
    agentId: "__new_agent__",
    draftConfig: {
      provider: "codex",
      cwd: "/tmp/project",
      modeId: "bypassPermissions",
      model: "gpt-5",
      thinkingOptionId: "off",
    },
  });
  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("list_commands_request");
  expect(request.agentId).toBe("__new_agent__");
  expect(request.draftConfig).toEqual({
    provider: "codex",
    cwd: "/tmp/project",
    modeId: "bypassPermissions",
    model: "gpt-5",
    thinkingOptionId: "off",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "list_commands_response",
        payload: {
          agentId: "__new_agent__",
          commands: [{ name: "help", description: "Show help", argumentHint: "" }],
          error: null,
          requestId: request.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "__new_agent__",
    commands: [{ name: "help", description: "Show help", argumentHint: "" }],
    error: null,
    requestId: request.requestId,
  });
});

test("lists commands with explicit requestId via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands({
    agentId: "agent-1",
    requestId: "req-commands",
  });
  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("list_commands_request");
  expect(request.agentId).toBe("agent-1");
  expect(request.requestId).toBe("req-commands");
  expect(request.draftConfig).toBeUndefined();

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "list_commands_response",
        payload: {
          agentId: "agent-1",
          commands: [],
          error: null,
          requestId: "req-commands",
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "agent-1",
    commands: [],
    error: null,
    requestId: "req-commands",
  });
});

test("preserves legacy listCommands id overload", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands("agent-1", "req-commands-legacy");

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "list_commands_request",
    requestId: "req-commands-legacy",
    agentId: "agent-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "list_commands_response",
      payload: {
        agentId: "agent-1",
        commands: [],
        error: null,
        requestId: "req-commands-legacy",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "agent-1",
    commands: [],
    error: null,
    requestId: "req-commands-legacy",
  });
});

test("preserves legacy listCommands options overload", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands("__new_agent__", {
    requestId: "req-commands-draft-legacy",
    draftConfig: {
      provider: "codex",
      cwd: "/tmp/project",
      modeId: "bypassPermissions",
      model: "gpt-5",
      thinkingOptionId: "off",
    },
  });

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "list_commands_request",
    requestId: "req-commands-draft-legacy",
    agentId: "__new_agent__",
    draftConfig: {
      provider: "codex",
      cwd: "/tmp/project",
      modeId: "bypassPermissions",
      model: "gpt-5",
      thinkingOptionId: "off",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "list_commands_response",
      payload: {
        agentId: "__new_agent__",
        commands: [{ name: "help", description: "Show help", argumentHint: "" }],
        error: null,
        requestId: "req-commands-draft-legacy",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "__new_agent__",
    commands: [{ name: "help", description: "Show help", argumentHint: "" }],
    error: null,
    requestId: "req-commands-draft-legacy",
  });
});

test("emits output events for the active terminal stream", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const seen: string[] = [];
  const unsubscribe = client.onTerminalStreamEvent((event) => {
    if (event.type !== "output") {
      return;
    }
    seen.push(new TextDecoder().decode(event.data));
  });

  const subscribePromise = client.subscribeTerminal("term-1", { requestId: "sub-1" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 11,
        error: null,
        requestId: "sub-1",
      },
    }),
  );
  await subscribePromise;

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 11,
      payload: new TextEncoder().encode("hello"),
    }),
  );

  expect(seen).toEqual(["hello"]);
  expect(mock.sent).toHaveLength(1);
  unsubscribe();
});

test.each([5, 500, 10000])(
  "preserves explicit %s history demand on an old ANSI host and normalizes restore",
  async (history) => {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const events: unknown[] = [];
    const replayEvents: unknown[] = [];
    client.onTerminalStreamEvent((event) => {
      if (event.type === "replay") replayEvents.push(event.replay);
      events.push(event);
    });

    const subscribePromise = client.subscribeTerminal("term-1", {
      requestId: "sub-2",
      restore: { mode: "visible-snapshot", scrollbackLines: history },
    });
    await vi.waitFor(() =>
      expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
    );
    expect(parseSentFrame(mock.sent.at(-1)).restore).toEqual({
      mode: "visible-snapshot",
      scrollbackLines: history,
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "subscribe_terminal_response",
        payload: {
          subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
          terminalId: "term-1",
          slot: 12,
          error: null,
          requestId: "sub-2",
        },
      }),
    );
    await subscribePromise;

    const state = {
      rows: 1,
      cols: 5,
      grid: [[{ char: "h" }, { char: "e" }, { char: "l" }, { char: "l" }, { char: "o" }]],
      scrollback: [],
      cursor: { row: 0, col: 5 },
    };
    mock.triggerMessage(
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Snapshot,
        slot: 12,
        payload: encodeTerminalSnapshotPayload(state),
      }),
    );

    expect(events).toEqual([]);
    const data = new TextEncoder().encode("\x1b[31mold ANSI host界🙂");
    mock.triggerMessage(
      encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Restore, slot: 12, payload: data }),
    );
    expect(replayEvents).toEqual([{ type: "begin" }, { type: "data", data }, { type: "end" }]);
  },
);

test("sends explicit terminal input and resize commands", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const subscribePromise = client.subscribeTerminal("term-1", { requestId: "sub-3" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 13,
        error: null,
        requestId: "sub-3",
      },
    }),
  );
  await subscribePromise;
  mock.sent.length = 0;

  client.sendTerminalInput("term-1", {
    type: "input",
    data: "echo hello\r",
  });
  client.sendTerminalInput("term-1", {
    type: "resize",
    rows: 24,
    cols: 80,
    intent: "update",
  });

  expect(mock.sent.map(parseSentFrame)).toEqual([
    {
      type: "terminal_input",
      terminalId: "term-1",
      message: { type: "input", data: "echo hello\r" },
    },
    {
      type: "terminal_input",
      terminalId: "term-1",
      message: { type: "resize", rows: 24, cols: 80, intent: "update" },
    },
  ]);
});

test("routes concurrent terminal stream frames by slot", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const seen: string[] = [];
  client.onTerminalStreamEvent((event) => {
    if (event.type !== "output") {
      return;
    }
    seen.push(`${event.terminalId}:${new TextDecoder().decode(event.data)}`);
  });

  const subscribeFirstPromise = client.subscribeTerminal("term-1", { requestId: "sub-multi-1" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 21,
        error: null,
        requestId: "sub-multi-1",
      },
    }),
  );
  await subscribeFirstPromise;

  const subscribeSecondPromise = client.subscribeTerminal("term-2", { requestId: "sub-multi-2" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-2",
        slot: 22,
        error: null,
        requestId: "sub-multi-2",
      },
    }),
  );
  await subscribeSecondPromise;
  mock.sent.length = 0;

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 22,
      payload: new TextEncoder().encode("beta"),
    }),
  );
  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 21,
      payload: new TextEncoder().encode("alpha"),
    }),
  );

  client.sendTerminalInput("term-2", {
    type: "input",
    data: "echo beta\r",
  });
  client.sendTerminalInput("term-1", {
    type: "resize",
    rows: 10,
    cols: 20,
  });

  expect(seen).toEqual(["term-2:beta", "term-1:alpha"]);
  expect(mock.sent.map(parseSentFrame)).toEqual([
    {
      type: "terminal_input",
      terminalId: "term-2",
      message: { type: "input", data: "echo beta\r" },
    },
    {
      type: "terminal_input",
      terminalId: "term-1",
      message: { type: "resize", rows: 10, cols: 20 },
    },
  ]);
});

test("ignores terminal stream frames after terminal_stream_exit", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const seen: string[] = [];
  const unsubscribe = client.onTerminalStreamEvent((event) => {
    if (event.type !== "output") {
      return;
    }
    seen.push(new TextDecoder().decode(event.data));
  });

  const subscribePromise = client.subscribeTerminal("term-1", { requestId: "sub-4" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 14,
        error: null,
        requestId: "sub-4",
      },
    }),
  );
  await subscribePromise;

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 14,
      payload: new TextEncoder().encode("before-exit"),
    }),
  );
  expect(seen).toEqual(["before-exit"]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "terminal_stream_exit",
      payload: {
        subscriptionId: "server-sub-4",
        terminalId: "term-1",
      },
    }),
  );

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 14,
      payload: new TextEncoder().encode("after-exit"),
    }),
  );

  expect(seen).toEqual(["before-exit"]);
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscription.release.request"),
  );
  const release = parseSentFrame(mock.sent.at(-1));
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscription.release.response",
      payload: {
        requestId: release.requestId,
        subscriptionId: "server-sub-4",
        released: true,
      },
    }),
  );
  await Promise.resolve();
  unsubscribe();
});

test("parses canonical agent_stream tool_call payloads without crashing", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const received: unknown[] = [];
  const unsubscribe = client.on("agent_stream", (msg) => {
    received.push(msg);
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent_cli",
        timestamp: "2026-02-08T20:20:00.000Z",
        event: {
          type: "timeline",
          provider: "codex",
          item: {
            type: "tool_call",
            callId: "call_cli_stream",
            name: "shell",
            status: "running",
            detail: {
              type: "shell",
              command: "pwd",
            },
            error: null,
          },
        },
      },
    }),
  );

  unsubscribe();

  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    payload: {
      event: {
        item: {
          status: "running",
          error: null,
          detail: { type: "shell" },
        },
      },
    },
  });
  expect(logger.warn).not.toHaveBeenCalled();
});

test("drops legacy agent_stream tool_call payloads and logs validation warning", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const received: unknown[] = [];
  const unsubscribe = client.on("agent_stream", (msg) => {
    received.push(msg);
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent_cli",
        timestamp: "2026-02-08T20:20:00.000Z",
        event: {
          type: "timeline",
          provider: "codex",
          item: {
            type: "tool_call",
            callId: "call_cli_stream_legacy",
            name: "shell",
            status: "inProgress",
            detail: {
              type: "unknown",
              input: { command: "pwd" },
              output: null,
            },
          },
        },
      },
    }),
  );

  unsubscribe();

  expect(received).toHaveLength(0);
  expect(logger.warn).toHaveBeenCalled();
});

test.each([false, true])(
  "parses canonical timeline responses with chunking=%s",
  async (chunked) => {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen({ features: { ownedSubscriptions: true, binaryChunkingV1: chunked } });
    await connectPromise;

    const received: unknown[] = [];
    const unsubscribe = client.on("fetch_agent_timeline_response", (msg) => {
      received.push(msg);
    });

    const command = chunked ? "x".repeat(50 * 1024 * 1024) : "pwd";
    const sender = new ChunkedTransport({
      frameBytes: 24 * 1024 * 1024,
      send: (frame) => mock.triggerMessage(frame),
      deliver: () => {},
    });
    sender.enabled = chunked;
    await sender.send(
      wrapSessionMessage({
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: "req-1",
          agentId: "agent_cli",
          agent: null,
          direction: "tail",
          projection: "projected",
          epoch: "epoch-1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: { epoch: "epoch-1", seq: 1 },
          endCursor: { epoch: "epoch-1", seq: 1 },
          hasOlder: false,
          hasNewer: false,
          entries: [
            {
              timestamp: "2026-02-08T20:20:00.000Z",
              provider: "codex",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
              collapsed: [],
              item: {
                type: "tool_call",
                callId: "call_cli_snapshot",
                name: "shell",
                status: "running",
                detail: {
                  type: "shell",
                  command,
                },
                error: null,
              },
            },
          ],
          error: null,
        },
      }),
    );

    unsubscribe();

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      payload: {
        entries: [
          {
            item: {
              type: "tool_call",
              status: "running",
              error: null,
              detail: { type: "shell", command },
            },
          },
        ],
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  },
);

test("rejects and logs a correlated response that violates the protocol schema", async () => {
  const mock = createMockTransport();
  const warnings: string[] = [];
  const logger: Logger = {
    ...noopLogger,
    warn: (_fields, message) => warnings.push(message ?? ""),
  };

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const response = client.fetchAgentTimeline("agent_cli", {
    requestId: "req-invalid",
    timeout: 1,
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: "req-invalid",
        agentId: "agent_cli",
        agent: null,
        direction: "tail",
        projection: "projected",
        epoch: "epoch-1",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        startCursor: { epoch: "epoch-1", seq: 1 },
        endCursor: { epoch: "epoch-1", seq: 1 },
        hasOlder: false,
        hasNewer: false,
        entries: [
          {
            timestamp: "2026-02-08T20:20:00.000Z",
            provider: "codex",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
            collapsed: [],
            item: {
              type: "tool_call",
              callId: "call_cli_invalid",
              name: "shell",
              status: "inProgress",
              detail: {
                type: "unknown",
                input: { command: "pwd" },
                output: null,
              },
            },
          },
        ],
        error: null,
      },
    }),
  );

  await expect(response).rejects.toMatchObject({
    requestId: "req-invalid",
    message: expect.stringMatching(/validation/i),
  });
  expect(warnings).toEqual(["Message validation failed"]);
});

test("does not reject a request for an invalid correlated progress event", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: noopLogger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const response = client.updateDaemon("req-update");

  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.update.progress",
      payload: {
        requestId: "req-update",
        phase: "verifying",
      },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.update.response",
      payload: {
        requestId: "req-update",
        success: true,
        error: null,
        previousVersion: "0.1.106",
        newVersion: "0.1.107",
      },
    }),
  );

  await expect(response).resolves.toMatchObject({
    requestId: "req-update",
    success: true,
  });
});

test("sends subscribe/unsubscribe terminals messages", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const observation = client.observeTerminals({ cwd: "/tmp/project" });
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({ type: "subscribe_terminals_request", cwd: "/tmp/project" });
  expect(request.subscriptionId).toBeUndefined();
  mock.triggerMessage(
    wrapSessionMessage({
      type: "terminals_changed",
      payload: {
        requestId: request.requestId,
        subscriptionId: "server-terminals",
        cwd: "/tmp/project",
        terminals: [],
      },
    }),
  );
  await observation.ready;
  const release = observation.release();
  await vi.waitFor(() => expect(mock.sent).toHaveLength(2));
  const requestRelease = parseSentFrame(mock.sent[1]);
  expect(requestRelease).toMatchObject({
    type: "subscription.release.request",
    subscriptionId: "server-terminals",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscription.release.response",
      payload: {
        requestId: requestRelease.requestId,
        subscriptionId: "server-terminals",
        released: true,
      },
    }),
  );
  await release;
});

test("dispatches terminals_changed events to typed listeners", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const received: Array<{ cwd: string; names: string[] }> = [];
  const unsubscribe = client.on("terminals_changed", (message) => {
    received.push({
      cwd: message.payload.cwd,
      names: message.payload.terminals.map((terminal) => terminal.name),
    });
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "terminals_changed",
      payload: {
        cwd: "/tmp/project",
        terminals: [
          {
            id: "term-1",
            name: "Dev Server",
          },
        ],
      },
    }),
  );

  unsubscribe();

  expect(received).toEqual([
    {
      cwd: "/tmp/project",
      names: ["Dev Server"],
    },
  ]);
});

test("sends provider.usage.list.request and resolves provider.usage.list.response", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const usagePromise = client.listProviderUsage({ requestId: "usage-1" });

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "provider.usage.list.request",
      requestId: "usage-1",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "provider.usage.list.response",
      payload: {
        requestId: "usage-1",
        fetchedAt: "2026-06-19T00:00:00.000Z",
        providers: [
          {
            providerId: "glm",
            displayName: "GLM coding plan",
            status: "available",
            planLabel: "GLM coding plan",
            windows: [
              {
                id: "biweekly",
                label: "Biweekly",
                usedPct: 23,
                remainingPct: 77,
              },
            ],
          },
        ],
      },
    }),
  );

  await expect(usagePromise).resolves.toEqual({
    requestId: "usage-1",
    fetchedAt: "2026-06-19T00:00:00.000Z",
    providers: [
      {
        providerId: "glm",
        displayName: "GLM coding plan",
        status: "available",
        planLabel: "GLM coding plan",
        windows: [
          {
            id: "biweekly",
            label: "Biweekly",
            usedPct: 23,
            remainingPct: 77,
          },
        ],
      },
    ],
  });
});

test.each([
  {
    status: "available",
    report: {
      status: "available",
      windows: [],
      balances: undefined,
      details: undefined,
      planLabel: undefined,
    },
  },
  { status: "error", report: { status: "error", error: "" } },
  {
    status: "unavailable",
    report: { status: "unavailable", problem: { kind: "no_quota", detail: "" } },
  },
] as const)(
  "maps released-host $status usage and filters report IDs",
  async ({ status, report }) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features: { providerUsageList: true } });
    await connected;
    const result = client.listUsageReports({
      requestId: "legacy-usage",
      reportIds: ["claude"],
      forceRefresh: true,
    });
    expect(parseSentFrame(mock.sent[0])).toEqual({
      type: "provider.usage.list.request",
      requestId: "legacy-usage",
    });
    const provider = {
      providerId: "claude",
      displayName: "Claude",
      status,
      windows: [],
      planLabel: null,
      fetchedAt: null,
      error: null,
    };
    mock.triggerMessage(
      wrapSessionMessage({
        type: "provider.usage.list.response",
        payload: {
          requestId: "legacy-usage",
          fetchedAt: "2026-09-30T00:00:00.000Z",
          providers: [provider, { ...provider, providerId: "codex" }],
        },
      }),
    );
    expect(await result).toStrictEqual({
      requestId: "legacy-usage",
      reports: [
        {
          id: "claude",
          sourceId: "claude",
          sourceLabel: "Claude",
          icon: readFileSync(
            new URL("../../../plugins/claude-usage-source/icon.svg", import.meta.url),
            "utf8",
          ),
          account: {},
          fetchedAt: "2026-09-30T00:00:00.000Z",
          report,
        },
      ],
    });
  },
);

test("sends close_items_request and resolves close_items_response", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.closeItems(
    {
      agentIds: ["agent-1"],
      terminalIds: ["term-1"],
    },
    "req-close-items",
  );

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "close_items_request",
      agentIds: ["agent-1"],
      terminalIds: ["term-1"],
      requestId: "req-close-items",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "close_items_response",
      payload: {
        agents: [{ agentId: "agent-1", archivedAt: "2026-04-01T00:00:00.000Z" }],
        terminals: [{ terminalId: "term-1", success: true }],
        requestId: "req-close-items",
      },
    }),
  );

  await expect(responsePromise).resolves.toEqual({
    agents: [{ agentId: "agent-1", archivedAt: "2026-04-01T00:00:00.000Z" }],
    terminals: [{ terminalId: "term-1", success: true }],
    requestId: "req-close-items",
  });
});

test("waitForFinish with timeout=0 omits timeoutMs and has no client deadline", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const waitPromise = client.waitForFinish("agent-wait-zero-timeout", 0);

    expect(mock.sent).toHaveLength(1);
    const request = parseSentFrame(mock.sent[0]);
    expect(request.type).toBe("wait_for_finish_request");
    expect(request.agentId).toBe("agent-wait-zero-timeout");
    expect(request).not.toHaveProperty("timeoutMs");

    let settled: "pending" | "resolved" | "rejected" = "pending";
    void waitPromise.then(
      () => {
        settled = "resolved";
        return null;
      },
      () => {
        settled = "rejected";
        return null;
      },
    );

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(settled).toBe("pending");

    mock.triggerMessage(
      wrapSessionMessage({
        type: "wait_for_finish_response",
        payload: {
          requestId: request.requestId,
          status: "idle",
          final: null,
          error: null,
          lastMessage: null,
        },
      }),
    );

    await expect(waitPromise).resolves.toEqual({
      status: "idle",
      final: null,
      error: null,
      lastMessage: null,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("wire snapshot callers own expansion and receive hash references unchanged", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "wire-catalog",
    providerSnapshots: "wire",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ preserveSent: true });
  await connected;
  expect(JSON.parse(assertStr(transport.sent[0])).capabilities.provider_snapshot_references).toBe(
    true,
  );
  const received: unknown[] = [];
  client.on("providers_snapshot_update", (message) => received.push(message.payload));
  const payload = {
    entries: [],
    snapshotHash: "content",
    fetchedAt: { codex: "2026-09-06T12:00:00.000Z" },
    generatedAt: "2026-09-06T12:00:00.000Z",
  };
  transport.triggerMessage(wrapSessionMessage({ type: "providers_snapshot_update", payload }));
  expect(received).toEqual([payload]);
  const request = client.getProvidersSnapshot();
  const sent = parseSentFrame(transport.sent.at(-1)!);
  const body = {
    ...payload,
    compactSnapshot: {
      entries: [
        {
          provider: "codex",
          enabled: true,
          status: "ready",
          models: [{ id: "astra", label: "Astra" }],
        },
      ],
      thinkingSets: [],
    },
    requestId: sent.requestId,
  };
  transport.triggerMessage(
    wrapSessionMessage({ type: "get_providers_snapshot_response", payload: body }),
  );
  expect(await request).toEqual(body);
});

test("creation lifecycle sends the keyed agent, fork source, and initial prompt as one intent", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-contract",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({
    features: {
      creationLifecycle: true,
      agentRequestReceipts: true,
      agentSeamlessContextSwitch: true,
    },
  });
  await connected;
  const forkFrom = { sourceAgentId: "source-agent", boundaryCursor: { epoch: "epoch-1", seq: 4 } };
  const creation = client.createAgent({
    idempotencyKey: "draft-one",
    provider: "codex",
    cwd: "/project",
    workspaceId: "wks_0123456789abcdef",
    forkFrom,
    initialPrompt: "Start once",
    clientMessageId: "first-message",
  });
  void creation.catch(() => undefined);
  const request = parseSentFrame(transport.sent[0]);
  expect(request).toMatchObject({
    type: "agent.create.request",
    idempotencyKey: "draft-one",
    forkFrom,
    initialPrompt: "Start once",
    clientMessageId: "first-message",
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.response",
      payload: { requestId: request.requestId, agent: null, error: "provider unavailable" },
    }),
  );
  await expect(creation).rejects.toThrow("provider unavailable");
  expect(transport.sent).toHaveLength(1);
});

test.each([false, true])(
  "side chat creation and cleanup require host support (%s)",
  async (capable) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "side-chat",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        agentSeamlessContextSwitch: true,
        creationLifecycle: true,
        agentSideChat: capable,
      },
    });
    await connecting;

    const forkFrom = { sourceAgentId: "main", boundaryCursor: { epoch: "", seq: 0 } };
    const creation = client.createAgent({
      provider: "codex",
      cwd: "/repo",
      workspaceId: "workspace",
      forkFrom,
      sideChatFromAgentId: "main",
    });
    void creation.catch(() => undefined);
    if (!capable) {
      await expect(creation).rejects.toThrow("Update the host to use side chats.");
      await expect(client.deleteAgent("side", { onlyIfEmptySideChat: true })).rejects.toThrow(
        "Update the host to use side chats.",
      );
      expect(mock.sent).toHaveLength(0);
      return;
    }
    const request = parseSentFrame(mock.sent[0]);
    expect(request).toMatchObject({
      type: "agent.create.request",
      forkFrom,
      sideChatFromAgentId: "main",
    });
    expect(request.labels).toEqual({});
    expect(request).not.toHaveProperty("callerAgentId");
    const agentSnapshot = {
      id: "side",
      provider: "codex",
      cwd: "/repo",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-04-30T00:00:00.000Z",
      updatedAt: "2026-04-30T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: false,
        supportsSessionPersistence: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: { "paseo.side-chat": "true", "paseo.side-of": "main" },
      requiresAttention: false,
      attentionReason: null,
    };
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent.create.response",
        payload: { requestId: request.requestId, agent: agentSnapshot, error: null },
      }),
    );
    await expect(creation).resolves.toMatchObject({ id: agentSnapshot.id });

    const deleting = client.deleteAgent(agentSnapshot.id, { onlyIfEmptySideChat: true });
    const deletion = parseSentFrame(mock.sent.at(-1)!);
    expect(deletion).toMatchObject({
      type: "delete_agent_request",
      agentId: agentSnapshot.id,
      onlyIfEmptySideChat: true,
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_deleted",
        payload: { requestId: deletion.requestId, agentId: agentSnapshot.id },
      }),
    );
    await deleting;

    const closingDuringPrompt = client.deleteAgent(agentSnapshot.id, { onlyIfEmptySideChat: true });
    const concurrentDeletion = parseSentFrame(mock.sent.at(-1)!);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "rpc_error",
        payload: {
          requestId: concurrentDeletion.requestId,
          requestType: "delete_agent_request",
          code: "side_chat_not_empty",
          error: "This side chat cannot be discarded.",
        },
      }),
    );
    await expect(closingDuringPrompt).rejects.toMatchObject({ code: "side_chat_not_empty" });
  },
);

test("explicit main creation uses its independent capability and preserves the conflict code", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-main-role",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { agentCreateAsMain: true } });
  await connected;

  const agentCreation = client.createAgent({
    provider: "codex",
    cwd: "/project",
    workspaceId: "workspace-main",
    workspaceRole: "main",
  });
  void agentCreation.catch(() => undefined);
  const agentRequest = parseSentFrame(transport.sent[0]);
  expect(agentRequest).toMatchObject({
    type: "agent.create.request",
    workspaceId: "workspace-main",
    workspaceRole: "main",
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.response",
      payload: {
        requestId: agentRequest.requestId,
        agent: null,
        error: "This workspace already has an active Main Session.",
        errorCode: "workspace_main_exists",
      },
    }),
  );
  await expect(agentCreation).rejects.toMatchObject({ code: "workspace_main_exists" });

  const workspaceCreation = client.createWorkspace({
    source: { kind: "directory", path: "/project" },
    agent: {
      provider: "codex",
      cwd: "/project",
      workspaceRole: "main",
    },
  });
  const workspaceRequest = parseSentFrame(transport.sent[1]);
  expect(workspaceRequest).toMatchObject({
    type: "workspace.create.request",
    agent: { workspaceRole: "main" },
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "workspace.create.response",
      payload: {
        requestId: workspaceRequest.requestId,
        workspace: null,
        setupTerminalId: null,
        error: "This workspace already has an active Main Session.",
        errorCode: "workspace_main_exists",
      },
    }),
  );
  await expect(workspaceCreation).resolves.toMatchObject({
    error: "This workspace already has an active Main Session.",
    errorCode: "workspace_main_exists",
  });
});

test.each([
  {},
  { creationLifecycle: true, workspaceMainAgentDefault: true },
  { creationLifecycle: true, agentCreateAsMain: false },
] as Record<string, boolean>[])(
  "explicit main creation rejects unsupported host features %j",
  async (features) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "creation-main-role-old",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({ features });
    await connected;

    await expect(
      client.createAgent({ provider: "codex", cwd: "/project", workspaceRole: "main" }),
    ).rejects.toMatchObject({ code: "AGENT_CREATE_AS_MAIN_UNSUPPORTED" });
    await expect(
      client.createWorkspace({
        source: { kind: "directory", path: "/project" },
        agent: { provider: "codex", cwd: "/project", workspaceRole: "main" },
      }),
    ).rejects.toMatchObject({ code: "AGENT_CREATE_AS_MAIN_UNSUPPORTED" });
    expect(transport.sent).toHaveLength(0);
  },
);

test("reading a creation receipt after reopening a draft does not subscribe or create", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-receipt-once",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { creationLifecycle: true } });
  await connected;
  const receipt = client.getCreationSnapshot("workspace", "reopened-workspace");
  const request = parseSentFrame(transport.sent[0]);
  expect(request).toMatchObject({
    type: "creation.subscribe.request",
    kind: "workspace",
    idempotencyKey: "reopened-workspace",
    subscribe: false,
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "creation.subscribe.response",
      payload: { requestId: request.requestId, snapshot: null, error: null },
    }),
  );
  await expect(receipt).resolves.toBeNull();
  expect(transport.sent).toHaveLength(1);
});

test.each(["member", false, null])(
  "invalid workspace role %j is rejected before a legacy create can discard it",
  async (role) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "creation-invalid-workspace-role",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({ features: {} });
    await connected;

    // Untyped SDK callers can pass values TypeScript rejects.
    const agent = { provider: "codex", cwd: "/project", workspaceRole: role as unknown as "main" };
    const agentCreation = client.createAgent(agent);
    const workspaceCreation = client.createWorkspace({
      source: { kind: "directory", path: "/project" },
      agent,
    });
    void agentCreation.catch(() => undefined);
    void workspaceCreation.catch(() => undefined);

    expect(transport.sent).toHaveLength(0);
    await expect(agentCreation).rejects.toMatchObject({ code: "INVALID_WORKSPACE_ROLE" });
    await expect(workspaceCreation).rejects.toMatchObject({ code: "INVALID_WORKSPACE_ROLE" });
  },
);

test.each([
  ["agent", "receipt"],
  ["agent", "retry"],
  ["workspace", "receipt"],
  ["workspace", "retry"],
] as const)(
  "explicit main %s creation preserves the conflict code after reconnect by %s",
  async (kind, recovery) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "creation-main-role-reconnect",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const features = { agentCreateAsMain: true, ownedSubscriptions: true };
    const connected = client.connect();
    transport.triggerOpen({ features });
    await connected;

    const idempotencyKey = "explicit-main-reconnect";
    const agent = { provider: "codex", cwd: "/project", workspaceRole: "main" as const };
    const creation =
      kind === "agent"
        ? client.createAgent({ ...agent, idempotencyKey })
        : client.createWorkspace({
            source: { kind: "directory", path: "/project" },
            agent,
            idempotencyKey,
          });
    void creation.catch(() => undefined);
    const original = parseSentFrame(transport.sent[0]);
    expect(original).toMatchObject({ type: `${kind}.create.request`, idempotencyKey });

    transport.triggerClose();
    const reconnected = client.connect();
    transport.triggerOpen({ features });
    await reconnected;
    await expect.poll(() => transport.sent.length).toBe(1);
    const subscription = parseSentFrame(transport.sent[0]);
    expect(subscription).toMatchObject({
      type: "creation.subscribe.request",
      kind,
      idempotencyKey,
    });

    const error = "This workspace already has an active Main Session.";
    const errorCode = "workspace_main_exists";
    const snapshot = {
      kind,
      idempotencyKey,
      phase: "failed",
      revision: 1,
      workspaceId: null,
      agentId: null,
      error,
      errorCode,
      outcomeUnknown: false,
    };
    transport.triggerMessage(
      wrapSessionMessage({
        type: "creation.subscribe.response",
        payload: {
          requestId: subscription.requestId,
          subscriptionId: "main-creation-observation",
          snapshot: recovery === "receipt" ? snapshot : null,
          error: null,
        },
      }),
    );
    if (recovery === "retry") {
      await expect.poll(() => transport.sent.length).toBe(2);
      const replay = parseSentFrame(transport.sent[1]);
      expect({ ...replay, requestId: original.requestId }).toEqual(original);
      transport.triggerMessage(
        wrapSessionMessage({
          type: `${kind}.create.response`,
          payload: {
            requestId: replay.requestId,
            ...(kind === "agent"
              ? { agent: null }
              : { workspace: null, setupTerminalId: null, errorCode }),
            error,
            creation: snapshot,
          },
        }),
      );
    }

    if (kind === "agent") {
      await expect(creation).rejects.toMatchObject({ code: errorCode, outcome: "rejected" });
    } else {
      await expect(creation).resolves.toMatchObject({ error, errorCode, creation: { errorCode } });
    }
    await expect.poll(() => transport.sent.length).toBe(recovery === "receipt" ? 2 : 3);
    const release = parseSentFrame(transport.sent.at(-1));
    expect(release).toMatchObject({
      type: "subscription.release.request",
      subscriptionId: "main-creation-observation",
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "subscription.release.response",
        payload: { requestId: release.requestId, subscriptionId: "main-creation-observation" },
      }),
    );
  },
);

test("creation lifecycle acknowledgement reaches the observer before the final response", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-progress",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { creationLifecycle: true } });
  await connected;
  const phases: string[] = [];
  const creation = client.createAgent({
    provider: "codex",
    cwd: "/project",
    idempotencyKey: "observe-one",
    onEvent: (snapshot) => phases.push(snapshot.phase),
  });
  void creation.catch(() => undefined);
  const request = parseSentFrame(transport.sent[0]);
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.update",
      payload: {
        kind: "agent",
        idempotencyKey: "observe-one",
        revision: 0,
        phase: "accepted",
        workspaceId: null,
        agentId: "00000000-0000-4000-8000-000000000001",
        error: null,
      },
    }),
  );
  expect(phases).toEqual(["accepted"]);
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.response",
      payload: { requestId: request.requestId, agent: null, error: "provider unavailable" },
    }),
  );
  await expect(creation).rejects.toThrow("provider unavailable");
});

test("creation reconnect observation uses connection-owned subscriptions and releases on completion", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-reconnect",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const features = {
    creationLifecycle: true,
    ownedSubscriptions: true,
    agentSeamlessContextSwitch: true,
  };
  const connect = client.connect();
  transport.triggerOpen({ features });
  await connect;
  const phases: string[] = [];
  const forkFrom = { sourceAgentId: "source-agent" };
  const creation = client.createWorkspace({
    idempotencyKey: "reconnect-one",
    source: { kind: "directory", path: "/project" },
    agent: { provider: "codex", cwd: "/project", forkFrom },
    onEvent: (snapshot) => phases.push(snapshot.phase),
  });
  void creation.catch(() => undefined);
  expect(parseSentFrame(transport.sent[0])).toMatchObject({
    type: "workspace.create.request",
    agent: { forkFrom },
  });
  const snapshot = {
    kind: "workspace",
    idempotencyKey: "reconnect-one",
    phase: "accepted",
    revision: 0,
    workspaceId: "wks_0123456789abcdef",
    agentId: null,
    error: null,
  };
  for (const subscriptionId of ["first-connection", "second-connection"]) {
    transport.triggerClose();
    const reconnected = client.connect();
    transport.triggerOpen({ features });
    await reconnected;
    await expect.poll(() => transport.sent.length).toBe(1);
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "creation.subscribe.request",
      idempotencyKey: "reconnect-one",
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "creation.subscribe.response",
        payload: {
          requestId: request.requestId,
          subscriptionId,
          snapshot,
          error: null,
        },
      }),
    );
  }
  transport.triggerMessage(
    wrapSessionMessage({
      type: "workspace.create.update",
      payload: {
        ...snapshot,
        subscriptionId: "second-connection",
        revision: 1,
        phase: "failed",
        error: "Provisioning failed",
      },
    }),
  );
  expect(await creation).toMatchObject({ error: "Provisioning failed" });
  await expect.poll(() => transport.sent.length).toBe(2);
  const release = parseSentFrame(transport.sent.at(-1));
  expect(release).toMatchObject({
    type: "subscription.release.request",
    subscriptionId: "second-connection",
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "subscription.release.response",
      payload: {
        requestId: release.requestId,
        subscriptionId: "second-connection",
      },
    }),
  );
  expect(phases).toEqual(["accepted", "failed"]);
});

test("uploadFile started while connecting waits for the connection and uploads", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "upload-while-connecting",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    suppressSendErrors: true,
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connection = client.connect();
  expect(client.getConnectionState().status).toBe("connecting");

  const upload = client.uploadFile({
    fileName: "notes.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("hello world"),
    modifiedAt: "2026-05-02T00:00:00.000Z",
    requestId: "req-upload-connecting",
    chunkSize: 5,
  });
  void upload.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  mock.triggerOpen();
  await connection;

  await vi.waitFor(() => {
    const frames = mock.sent
      .filter((frame) => typeof frame !== "string")
      .map(assertUint8Array)
      .map(decodeFileTransferFrame);
    expect(frames.map((frame) => frame.opcode)).toEqual([
      FileTransferOpcode.FileBegin,
      FileTransferOpcode.FileChunk,
      FileTransferOpcode.FileChunk,
      FileTransferOpcode.FileChunk,
      FileTransferOpcode.FileEnd,
    ]);
  });
  const requestIndex = mock.sent.findIndex(
    (frame) =>
      typeof frame === "string" && parseSentFrame(frame).requestId === "req-upload-connecting",
  );
  expect(parseSentFrame(mock.sent[requestIndex])).toMatchObject({ type: "file.upload.request" });
  expect(requestIndex).toBeLessThan(mock.sent.findIndex((frame) => typeof frame !== "string"));

  const file = {
    type: "uploaded_file" as const,
    id: "upload_req-upload-connecting",
    fileName: "notes.txt",
    mimeType: "text/plain",
    size: 11,
    path: "/tmp/paseo-uploads/upload_req-upload-connecting/notes.txt",
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "file.upload.response",
      payload: { requestId: "req-upload-connecting", file, error: null },
    }),
  );
  await expect(upload).resolves.toEqual({ requestId: "req-upload-connecting", file, error: null });
});

test("uploadFile stops sending chunks when the connection closes between sends", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "upload-interrupted",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connection = client.connect();
  mock.triggerOpen();
  await connection;
  const upload = client.uploadFile({
    fileName: "test.bin",
    mimeType: "application/octet-stream",
    bytes: new Uint8Array(1024 * 1024),
  });
  const rejection = expect(upload).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const beforeClose = mock.sent.length;
  mock.triggerClose();
  await rejection;
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(mock.sent).toHaveLength(beforeClose);
  expect(
    mock.sent
      .filter((frame) => typeof frame !== "string")
      .map(assertUint8Array)
      .map(decodeFileTransferFrame)
      .some((frame) => frame.opcode === FileTransferOpcode.FileEnd),
  ).toBe(false);
});

test("rejects source installation on an older host before sending a request", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "source-gate",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  transport.triggerOpen({ features: { pluginGitManagement: true } });
  await connecting;
  const sentBefore = transport.sent.length;
  await expect(client.installPluginSource({ source: "npm:review" })).rejects.toThrow(
    "Update the host",
  );
  expect(transport.sent.length).toBe(sentBefore);
});

test("reviewed plugin updates gate before requests and preserve exact proposal data", async () => {
  for (const supported of [false, true]) {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "reviewed-updates",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({
      features: {
        pluginGitManagement: true,
        pluginSourceInstallation: true,
        pluginSourceUpdates: supported,
      },
    });
    await connecting;
    const proposal = {
      id: "review",
      expected: {
        identity: { kind: "npm" as const, packageName: "review", pluginPath: "." },
        installationRoot: "/plugins/review/version-root",
        revision: "1.0.0",
      },
      target: {
        kind: "npm" as const,
        version: "1.1.0",
        resolved: "https://registry.npmjs.org/review/-/review-1.1.0.tgz",
        integrity: "sha512-test",
      },
    };
    if (!supported) {
      const sent = transport.sent.length;
      await expect(client.previewPluginUpdates()).rejects.toThrow("Update the host");
      await expect(client.applyPluginUpdates([proposal])).rejects.toThrow("Update the host");
      expect(transport.sent.length).toBe(sent);
      continue;
    }
    const checking = client.previewPluginUpdates({ pluginId: "review" });
    const check = parseSentFrame(transport.sent.at(-1));
    expect(check).toMatchObject({
      type: "plugin.source.update.preview.request",
      pluginId: "review",
    });
    const preview = { id: "review", outcome: "update", links: [], proposal };
    transport.triggerMessage(
      wrapSessionMessage({
        type: "plugin.source.update.preview.response",
        payload: { requestId: check.requestId, plugins: [preview] },
      }),
    );
    await expect(checking).resolves.toEqual([preview]);
    const applying = client.applyPluginUpdates([proposal]);
    const apply = parseSentFrame(transport.sent.at(-1));
    expect(apply).toEqual({
      type: "plugin.source.update.apply.request",
      requestId: expect.any(String),
      proposals: [proposal],
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "plugin.source.update.apply.response",
        payload: {
          requestId: apply.requestId,
          plugins: [{ id: "review", outcome: "error", error: "changed since review" }],
        },
      }),
    );
    await expect(applying).resolves.toEqual([
      { id: "review", outcome: "error", error: "changed since review" },
    ]);
  }
});

test.each([
  [undefined, false],
  [{}, false],
  [{ usageSources: false, providerUsageList: false }, false],
  [{ usageSources: true }, true],
  [{ providerUsageList: true }, true],
  [{ usageSources: true, providerUsageList: true }, true],
] as const)("usage support for features %j is %s", (features, expected) => {
  expect(supportsUsageReports(features)).toBe(expected);
});

test("uses modern usage RPC when both capabilities are advertised", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { usageSources: true, providerUsageList: true } });
  await connected;
  const updates: unknown[] = [];
  const result = client.listUsageReports(
    {
      requestId: "modern-usage",
      reportIds: ["claude:work"],
      forceRefresh: true,
    },
    (report) => updates.push(report),
  );
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "usage.list_reports.request",
    requestId: "modern-usage",
    reportIds: ["claude:work"],
    forceRefresh: true,
  });
  const payload = {
    requestId: "modern-usage",
    reports: [
      {
        id: "claude:work",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "Work" },
        fetchedAt: "2026-09-30T00:00:00.000Z",
        report: { status: "available", windows: [] },
      },
    ],
  };
  const report = payload.reports[0];
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.update",
      payload: { requestId: "foreign", report },
    }),
  );
  expect(updates).toEqual([]);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.update",
      payload: { requestId: payload.requestId, report },
    }),
  );
  expect(updates).toEqual([report]);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.response",
      payload: { requestId: payload.requestId, error: null },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.update",
      payload: { requestId: payload.requestId, report },
    }),
  );
  expect(await result).toStrictEqual(payload);
  expect(updates).toEqual([report]);
});

test("rejects usage requests when the host has neither capability", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: {} });
  await connected;
  await expect(client.listUsageReports()).rejects.toThrow("Update the host to see usage.");
  expect(mock.sent).toEqual([]);
});

test("usage request timeout detaches its update listener", async () => {
  vi.useFakeTimers();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features: { usageSources: true } });
    await connected;
    const updates: unknown[] = [];
    const result = client.listUsageReports({ requestId: "timeout-usage" }, (report) =>
      updates.push(report),
    );
    const rejected = expect(result).rejects.toThrow(
      "No response to usage.list_reports.request after 60000ms",
    );
    await vi.advanceTimersByTimeAsync(60_001);
    await rejected;
    mock.triggerMessage(
      wrapSessionMessage({
        type: "usage.list_reports.update",
        payload: {
          requestId: "timeout-usage",
          report: {
            id: "source:late",
            account: {},
            sourceId: "source",
            sourceLabel: "Source",
            fetchedAt: "2026-01-01T00:00:00.000Z",
            report: { status: "available", windows: [] },
          },
        },
      }),
    );
    expect(updates).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test.each([false, true])(
  "agent provenance requires host support=%s while human sends remain compatible",
  async (supported) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "provenance",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { agentMessageProvenance: supported } });
    await connecting;
    if (!supported) {
      await expect(
        client.sendAgentMessage("recipient", "review", { sourceAgentId: "server::sender" }),
      ).rejects.toThrow("Update the Paseo host");
      expect(transport.sent).toHaveLength(0);
    }
    const send = client.sendAgentMessage("recipient", "review", {
      messageId: "delivery",
      ...(supported ? { sourceAgentId: "server::sender" } : {}),
    });
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "send_agent_message_request",
      text: "review",
      messageId: "delivery",
    });
    expect(request.sourceAgentId).toBe(supported ? "server::sender" : undefined);
    transport.triggerMessage(
      wrapSessionMessage({
        type: "send_agent_message_response",
        payload: {
          requestId: request.requestId,
          agentId: "recipient",
          accepted: true,
          error: null,
        },
      }),
    );
    await send;
  },
);

test.each([false, true])(
  "structured agent notification events require host support=%s",
  async (supported) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "notification-events",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({
      features: {
        agentMessageProvenance: true,
        agentMessageBatching: true,
        agentMessageDispatchConfirmation: true,
        agentNotificationEvents: supported,
      },
    });
    await connecting;
    const options = {
      sourceAgentId: "server::sender",
      sourceAgentServerId: "source-server",
      waitForDispatch: true,
    };
    if (!supported) {
      await expect(
        client.sendAgentMessage("recipient", "finished", {
          ...options,
          sourceAgentEvent: "finished",
        }),
      ).rejects.toMatchObject({ code: "AGENT_NOTIFICATION_EVENTS_UNSUPPORTED" });
      expect(transport.sent).toHaveLength(0);
    }
    const send = client.sendAgentMessage("recipient", "finished", {
      ...options,
      ...(supported ? { sourceAgentEvent: "finished" } : {}),
    });
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "send_agent_message_request",
      text: "finished",
      sourceAgentId: "server::sender",
      sourceAgentServerId: "source-server",
      waitForDispatch: true,
    });
    expect(request.sourceAgentEvent).toBe(supported ? "finished" : undefined);
    transport.triggerMessage(
      wrapSessionMessage({
        type: "send_agent_message_response",
        payload: {
          requestId: request.requestId,
          agentId: "recipient",
          accepted: true,
          error: null,
        },
      }),
    );
    await send;
  },
);

test("reports missing dispatch confirmation only after the host handshake", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "notification-dispatch",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const send = () =>
    client.sendAgentMessage("recipient", "finished", {
      sourceAgentId: "server::sender",
      sourceAgentServerId: "source-server",
      waitForDispatch: true,
    });

  const connecting = client.connect();
  void connecting.catch(() => undefined);
  await expect(send()).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST" });
  expect(transport.sent).toHaveLength(0);

  transport.triggerOpen({ features: {} });
  await connecting;
  await expect(send()).rejects.toMatchObject({
    code: "AGENT_MESSAGE_DISPATCH_CONFIRMATION_UNSUPPORTED",
  });
  expect(transport.sent).toHaveLength(0);

  transport.triggerClose({ code: 1006, reason: "network lost" });
  await expect(send()).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST" });
  expect(transport.sent).toHaveLength(0);
});

describe("agent sender active-turn behaviors", () => {
  async function connect(features: Record<string, boolean>) {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "agent-behaviors",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { agentMessageProvenance: true, ...features } });
    await connecting;
    return { client, transport };
  }

  function respond(
    transport: ReturnType<typeof createMockTransport>,
    payload: Record<string, unknown> = {},
  ) {
    const request = parseSentFrame(transport.sent.at(-1));
    transport.triggerMessage(
      wrapSessionMessage({
        type: "send_agent_message_response",
        payload: {
          requestId: request.requestId,
          agentId: "recipient",
          accepted: true,
          error: null,
          ...payload,
        },
      }),
    );
    return request;
  }

  test("a capable host gets the behavior as asked and returns the applied behavior with guidance", async () => {
    const { client, transport } = await connect({ agentActiveTurnBehaviors: true });
    const send = client.sendAgentMessage("recipient", "review", {
      sourceAgentId: "sender",
      activeTurnBehavior: "steer",
    });
    const request = respond(transport, {
      deliveryStatus: "queued",
      activeTurnBehavior: "steer",
      guidance: "Steering the running turn.",
    });
    expect(request.activeTurnBehavior).toBe("steer");
    await expect(send).resolves.toEqual({
      deliveryStatus: "queued",
      activeTurnBehavior: "steer",
      guidance: "Steering the running turn.",
    });
  });

  test("an older host gets its own agent default for queue and refuses a steer", async () => {
    const { client, transport } = await connect({});
    const queued = client.sendAgentMessage("recipient", "review", {
      sourceAgentId: "sender",
      activeTurnBehavior: "queue",
    });
    const request = respond(transport, { deliveryStatus: "queued" });
    expect("activeTurnBehavior" in request).toBe(false);
    await expect(queued).resolves.toEqual({ deliveryStatus: "queued" });

    const interrupt = client.sendAgentMessage("recipient", "stop", {
      sourceAgentId: "sender",
      activeTurnBehavior: "interrupt",
    });
    expect(respond(transport, { deliveryStatus: "queued" }).activeTurnBehavior).toBe("interrupt");
    await interrupt;

    const sentBefore = transport.sent.length;
    await expect(
      client.sendAgentMessage("recipient", "now", {
        sourceAgentId: "sender",
        activeTurnBehavior: "steer",
      }),
    ).rejects.toThrow("Update the Paseo host to steer a running turn from an agent");
    expect(transport.sent).toHaveLength(sentBefore);
  });

  test("queue needs an agent sender", async () => {
    const { client, transport } = await connect({ agentActiveTurnBehaviors: true });
    await expect(
      client.sendAgentMessage("recipient", "review", { activeTurnBehavior: "queue" }),
    ).rejects.toThrow('activeTurnBehavior "queue" needs an agent sender');
    expect(transport.sent).toHaveLength(0);
  });

  test("an older host never receives an idle-only send", async () => {
    const { client, transport } = await connect({});
    await expect(
      client.sendAgentMessage("recipient", "review", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_IDLE_ONLY_UNSUPPORTED" });
    expect(transport.sent).toHaveLength(0);

    const send = client.sendAgentMessage("recipient", "review");
    expect(respond(transport)).not.toHaveProperty("idleOnly");
    await expect(send).resolves.toEqual({});
  });

  test("an idle-only send preserves the daemon's refusal code", async () => {
    const { client, transport } = await connect({ agentMessageIdleOnly: true });
    await expect(
      client.sendAgentMessage("recipient", "review", {
        expectedMainControlWorkspaceId: "workspace-1",
      }),
    ).rejects.toThrow("requires idleOnly");
    expect(transport.sent).toHaveLength(0);
    const send = client.sendAgentMessage("recipient", "review", {
      idleOnly: true,
      expectedMainControlWorkspaceId: "workspace-1",
    });
    expect(
      respond(transport, {
        accepted: false,
        error: "The session must be idle to send this message.",
        errorCode: "AGENT_MESSAGE_NOT_IDLE",
      }),
    ).toMatchObject({ idleOnly: true, expectedMainControlWorkspaceId: "workspace-1" });
    await expect(send).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });
  });
});

test("measures an outbound message in UTF-8 bytes against the daemon's message limit", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "message_limit_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  const mib = 1024 * 1024;

  // "é" is one UTF-16 unit but two UTF-8 bytes, so this text is ~98 MiB on the wire.
  void client.sendMessage("agent-1", "é".repeat(49 * mib)).catch(() => undefined);
  expect(mock.sent).toHaveLength(1);

  // ~60M characters is under the 100 MiB limit; ~120 MiB of UTF-8 is over it.
  await expect(client.sendMessage("agent-1", "é".repeat(60 * mib))).rejects.toThrow(
    "Message is too large to send (120.0 MiB). The limit is 100.0 MiB",
  );
  expect(mock.sent).toHaveLength(1);
  expect(client.getConnectionState().status).toBe("connected");
});

test("sends worktree target and autoArchive in create_agent_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    worktree: {
      mode: "branch-off",
      newBranch: "agent-lifecycle-dispatch",
      base: "main",
    },
    autoArchive: true,
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual(
    expect.objectContaining({
      type: "create_agent_request",
      worktree: {
        mode: "branch-off",
        newBranch: "agent-lifecycle-dispatch",
        base: "main",
      },
      autoArchive: true,
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "worktree auto archive sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("worktree auto archive sentinel");
});

test("ordinary lifecycle queues new calls, distinguishes submitted outcomes, and never resends lost requests", async () => {
  const transports = [createMockTransport(), createMockTransport(), createMockTransport()];
  let attempt = 0;
  const client = new DaemonClient({
    url: "ws://transport",
    clientId: "ordinary-lifecycle",
    reconnect: { enabled: false },
    transportFactory: () => transports[attempt++]!.transport,
  });
  clients.push(client);
  const first = transports[0]!;
  const connecting = client.connect();
  const initial = client.getDaemonConfig("initial").catch((error: unknown) => error);
  expect(first.sent).toEqual([]);
  first.triggerOpen();
  await connecting;
  expect(parseSentFrame(first.sent[0]).requestId).toBe("initial");
  first.triggerMessage(
    wrapSessionMessage({
      type: "rpc_error",
      payload: { requestId: "initial", error: "Denied", code: "access_denied" },
    }),
  );
  expect(await initial).toMatchObject({ code: "access_denied", serverId: "srv_test_1" });
  const submitted = client
    .patchDaemonConfig({ pluginsEnabled: false }, "submitted")
    .catch((error: unknown) => error);
  first.triggerClose({ code: 1001, reason: "physical loss" });
  const unknown = await submitted;
  expect(unknown).toBeInstanceOf(DaemonConnectionError);
  expect(unknown).toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    outcome: "unknown",
    serverId: "srv_test_1",
  });

  expect(() => client.ensureConnected()).not.toThrow();
  const second = transports[1]!;
  const neverSent = client
    .patchDaemonConfig({ pluginsEnabled: true }, "never-sent")
    .catch((error: unknown) => error);
  expect(second.sent).toEqual([]);
  second.triggerClose({ code: 1001, reason: "handshake lost" });
  const unavailable = await neverSent;
  expect(unavailable).toBeInstanceOf(DaemonConnectionError);
  expect(unavailable).toMatchObject({ code: "DAEMON_CONNECTION_LOST", serverId: "srv_test_1" });
  expect((unavailable as DaemonConnectionError).outcome).toBeUndefined();

  client.ensureConnected();
  const third = transports[2]!;
  const recovery = client.getDaemonConfig("recovery").catch((error: unknown) => error);
  expect(third.sent).toEqual([]);
  third.triggerOpen();
  expect(third.sent.map(parseSentFrame).map((frame) => frame.requestId)).toEqual(["recovery"]);
  third.triggerMessage(
    wrapSessionMessage({
      type: "rpc_error",
      payload: { requestId: "recovery", error: "Denied", code: "access_denied" },
    }),
  );
  expect(await recovery).toMatchObject({ code: "access_denied" });
});

test.each([false, true])(
  "synchronous send rejection leaves no unknown outcome after close (close during handoff: %s)",
  async (closeDuringSend) => {
    const first = createMockTransport();
    const second = createMockTransport();
    const rejected = Object.assign(new Error("Transport rejected this send"), {
      code: "resource_limit",
    });
    const originalSend = first.transport.send;
    first.transport.send = (data) => {
      if (typeof data === "string" && data.includes("set_daemon_config_request")) {
        if (closeDuringSend) first.triggerClose({ code: 1001, reason: "closed during send" });
        throw rejected;
      }
      originalSend(data);
    };
    let attempt = 0;
    const client = new DaemonClient({
      url: "ws://transport",
      clientId: "rejected-send",
      reconnect: { enabled: false },
      transportFactory: () => [first, second][attempt++]!.transport,
    });
    clients.push(client);
    const connected = client.connect();
    first.triggerOpen();
    await connected;
    await expect(client.patchDaemonConfig({ pluginsEnabled: false }, "rejected")).rejects.toBe(
      rejected,
    );
    first.triggerClose({ code: 1001, reason: "lost connection" });
    client.ensureConnected();
    const queued = client.getDaemonConfig("not-submitted").catch((error: unknown) => error);
    second.triggerClose({ code: 1001, reason: "lost handshake" });
    const failure = (await queued) as DaemonConnectionError;
    expect(failure).toBeInstanceOf(DaemonConnectionError);
    expect(failure.outcome).toBeUndefined();
    expect((rejected as Error & { outcome?: string }).outcome).toBeUndefined();
  },
);

test("initial acquisition preserves structured transport failures and ordinary offline errors retain their cause", async () => {
  const transport = createMockTransport();
  const failure = Object.assign(new Error("Destination identity changed"), {
    code: "server_id_mismatch",
    serverId: "srv_expected",
  });
  const client = new DaemonClient({
    url: "ws://transport",
    clientId: "structured-acquisition",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  const rejected = expect(connecting).rejects.toBe(failure);
  transport.triggerError(failure);
  await rejected;
  await expect(client.getDaemonConfig()).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    cause: failure,
  });
});

// ---------------------------------------------------------------------------
// Relay endpoint security through the real secure channel
// ---------------------------------------------------------------------------

import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type SecureChannel,
  type Transport as RelayWire,
} from "@getpaseo/relay/e2ee";

/**
 * An in-memory socket pair: the client side is a DaemonTransport, the daemon
 * side is the relay Transport the daemon's secure channel runs over. Frames
 * are delivered asynchronously like a real socket, and a close from either
 * side reaches the other with its code, as the browser WebSocket does.
 */
function createRelayLink(options?: { toDaemon?: (text: string) => string }) {
  const clientOpen = new Set<() => void>();
  const clientClose = new Set<(event?: unknown) => void>();
  const clientError = new Set<(event?: unknown) => void>();
  const clientMessage = new Set<(data: unknown, isBinary: boolean) => void>();
  let closed = false;
  const wire: RelayWire = {
    send: (data) => {
      if (closed) throw new Error("socket closed");
      const isBinary = typeof data !== "string";
      setTimeout(() => {
        for (const handler of clientMessage) handler(data, isBinary);
      }, 0);
    },
    close: (code = 1005, reason = "") => shutdown(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const shutdown = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    setTimeout(() => {
      wire.onclose?.(code, reason);
      for (const handler of clientClose) handler({ code, reason });
    }, 0);
  };
  const transport: DaemonTransport = {
    send: (data) => {
      if (closed) throw new Error("socket closed");
      if (typeof data === "string") {
        const text = options?.toDaemon ? options.toDaemon(data) : data;
        setTimeout(() => wire.onmessage?.({ data: text, isBinary: false }), 0);
        return;
      }
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      const copy = bytes.slice().buffer as ArrayBuffer;
      setTimeout(() => wire.onmessage?.({ data: copy, isBinary: true }), 0);
    },
    close: (code = 1005, reason = "") => shutdown(code, reason),
    onOpen: (handler) => {
      clientOpen.add(handler);
      return () => clientOpen.delete(handler);
    },
    onClose: (handler) => {
      clientClose.add(handler);
      return () => clientClose.delete(handler);
    },
    onError: (handler) => {
      clientError.add(handler);
      return () => clientError.delete(handler);
    },
    onMessage: (handler) => {
      clientMessage.add(handler);
      return () => clientMessage.delete(handler);
    },
  };
  return {
    transport,
    wire,
    open: () => {
      for (const handler of clientOpen) handler();
    },
    isClosed: () => closed,
  };
}

function serverInfoFrame(features: Record<string, boolean>): string {
  return wrapSessionMessage({
    type: "status",
    payload: {
      status: "server_info",
      serverId: "srv_test",
      hostname: null,
      version: null,
      features,
    },
  });
}

/** Opens the daemon side of a link and answers the application hello with the daemon's feature flags. */
function serveProtectedDaemon(
  link: ReturnType<typeof createRelayLink>,
  keys: ReturnType<typeof generateKeyPair>,
  features: Record<string, boolean>,
  received: unknown[] = [],
): void {
  let channel: SecureChannel | null = null;
  const pendingAnswers: string[] = [];
  const opened = openDaemonSecureChannel(link.wire, {
    daemonKeyPair: keys,
    events: {
      onmessage: (data) => {
        received.push(data);
        if (typeof data !== "string") return;
        const frame = JSON.parse(data) as { type?: string };
        if (frame.type !== "hello") return;
        const answer = serverInfoFrame(features);
        if (channel) void channel.send(answer);
        else pendingAnswers.push(answer);
      },
    },
  });
  void (async () => {
    try {
      channel = await opened;
      for (const answer of pendingAnswers.splice(0)) void channel.send(answer);
    } catch {
      // the test asserts on the client side
    }
  })();
}

test("connects in legacy mode to a daemon that only speaks the legacy construction", async () => {
  const keys = generateKeyPair();
  const modes: string[] = [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_security_legacy_daemon",
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: exportPublicKey(keys.publicKey),
      onSecurityMode: (mode) => modes.push(mode),
    },
    reconnect: { enabled: false },
    transportFactory: () => {
      const link = createRelayLink();
      const opened = createDaemonChannel(link.wire, keys, {
        onmessage: (data) => {
          if (typeof data !== "string") return;
          if ((JSON.parse(data) as { type?: string }).type !== "hello") return;
          void opened.then((ch) => ch.send(serverInfoFrame({ ownedSubscriptions: true })));
        },
      });
      void opened.catch(() => {});
      setTimeout(() => link.open(), 0);
      return link.transport;
    },
  });
  clients.push(client);

  await client.connect();
  expect(client.getConnectionState().status).toBe("connected");
  expect(modes).toEqual(["legacy"]);
});

test("refuses legacy endpoint security on reconnect once the daemon negotiated protected", async () => {
  const keys = generateKeyPair();
  const modes: string[] = [];
  const links: ReturnType<typeof createRelayLink>[] = [];
  const legacyReceived: unknown[] = [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_security_latch",
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: exportPublicKey(keys.publicKey),
      onSecurityMode: (mode) => modes.push(mode),
    },
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      const link = createRelayLink();
      links.push(link);
      if (links.length === 1) {
        serveProtectedDaemon(link, keys, { relayProtectedSecurity: true });
      } else {
        // A daemon that only speaks the legacy construction (older release).
        void createDaemonChannel(link.wire, keys, {
          onmessage: (data) => legacyReceived.push(data),
        }).catch(() => {});
      }
      setTimeout(() => link.open(), 0);
      return link.transport;
    },
  });
  clients.push(client);

  await client.connect();
  expect(client.getConnectionState().status).toBe("connected");
  expect(modes).toEqual(["protected"]);

  // The relay drops the session; the client reconnects to a legacy-only daemon.
  links[0].wire.close(1012, "Server disconnected");
  await vi.waitFor(() => expect(links).toHaveLength(2));
  await vi.waitFor(() => expect(links[1].isClosed()).toBe(true));
  await vi.waitFor(() => expect(client.getConnectionState().status).toBe("disconnected"));
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(links).toHaveLength(2);
  expect(modes).toEqual(["protected"]);
  expect(legacyReceived).toEqual([]);
  expect(client.lastError).toContain(
    "Endpoint security handshake failed: daemon offered only legacy endpoint security",
  );
});

test("closes before admission when a protected-capable daemon is reached in legacy mode", async () => {
  const keys = generateKeyPair();
  const daemonReceived: unknown[] = [];
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_security_downgrade",
    e2ee: { enabled: true, daemonPublicKeyB64: exportPublicKey(keys.publicKey) },
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      attempts += 1;
      // A relay in the middle strips the protected offer from the client hello.
      const link = createRelayLink({
        toDaemon: (text) => {
          if (!text.startsWith("{")) return text;
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed.type !== "e2ee_hello") return text;
          const { protected: _dropped, ...legacyHello } = parsed;
          return JSON.stringify(legacyHello);
        },
      });
      serveProtectedDaemon(link, keys, { relayProtectedSecurity: true }, daemonReceived);
      setTimeout(() => link.open(), 0);
      return link.transport;
    },
  });
  clients.push(client);

  const connecting = client.connect();
  void connecting.catch(() => {});
  const queued = client.ping({ timeoutMs: 10_000 });
  void queued.catch(() => {});

  await expect(connecting).rejects.toThrow(
    "Endpoint security handshake failed: daemon requires protected endpoint security",
  );
  await expect(queued).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(attempts).toBe(1);
  expect(client.getConnectionState().status).toBe("disconnected");
  // Only the application hello reached the daemon; the queued command never did.
  expect(daemonReceived).toHaveLength(1);
  expect(JSON.parse(daemonReceived[0] as string)).toMatchObject({ type: "hello" });
});

test.each([
  { chunked: false, transportChunked: false },
  { chunked: true, transportChunked: false },
  { chunked: false, transportChunked: true },
  { chunked: true, transportChunked: true },
])(
  "default terminal observation requests ANSI replay (replay=$chunked, transport=$transportChunked)",
  async ({ chunked, transportChunked }) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({
      preserveSent: true,
      features: {
        ownedSubscriptions: true,
        "terminal-restore-modes": true,
        binaryChunkingV1: transportChunked,
      },
    });
    await connecting;
    const hello = JSON.parse(transport.sent[0] as string);
    expect(hello.capabilities[CLIENT_CAPS.terminalChunkedReplay]).toBe(true);
    expect(hello.capabilities[CLIENT_CAPS.binaryChunkingV1]).toBe(true);
    const wire: Uint8Array[] = [];
    const sender = new ChunkedTransport({
      frameBytes: 17,
      send: (frame) => {
        if (typeof frame === "string") throw new Error("Expected binary terminal frame");
        wire.push(frame);
        transport.triggerMessage(frame);
      },
      deliver: () => {},
    });
    sender.enabled = transportChunked;
    const events: import("./terminal-stream-router").TerminalStreamEvent[] = [];
    const observation = client.observeTerminal("default-terminal", (event) => events.push(event));
    await vi.waitFor(() =>
      expect(parseSentFrame(transport.sent.at(-1)).type).toBe("subscribe_terminal_request"),
    );
    const request = parseSentFrame(transport.sent.at(-1));
    expect(request.restore).toEqual({ mode: "full-snapshot" });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "subscribe_terminal_response",
        payload: {
          terminalId: "default-terminal",
          requestId: request.requestId,
          subscriptionId: "default-subscription",
          slot: 2,
          error: null,
        },
      }),
    );
    await observation.ready;
    const data = new TextEncoder().encode("\x1b[31mretained 界🙂\x1b[0m");
    const metadata = { rows: 24, cols: 80, retainedHistoryLines: 1000 };
    if (chunked) {
      await sender.send(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.ReplayBegin,
          slot: 2,
          payload: JSON.stringify(metadata),
        }),
      );
      await sender.send(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.ReplayData,
          slot: 2,
          payload: data,
        }),
      );
      await sender.send(
        encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.ReplayEnd, slot: 2 }),
      );
    } else {
      // An ANSI-era host selects its existing Restore path for this explicit request.
      await sender.send(
        encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Restore, slot: 2, payload: data }),
      );
    }
    if (transportChunked) {
      expect(wire.length).toBeGreaterThan(chunked ? 3 : 1);
      expect(wire.some((frame) => frame[0] === 0x31)).toBe(true);
      expect(wire.every((frame) => frame.length <= 17)).toBe(true);
    } else {
      expect(wire.map((frame) => frame[0])).toEqual(chunked ? [6, 7, 8] : [5]);
    }
    expect(events).toEqual([
      {
        terminalId: "default-terminal",
        subscriptionId: "default-subscription",
        type: "replay",
        replay: chunked ? { type: "begin", ...metadata } : { type: "begin" },
      },
      {
        terminalId: "default-terminal",
        subscriptionId: "default-subscription",
        type: "replay",
        replay: { type: "data", data },
      },
      {
        terminalId: "default-terminal",
        subscriptionId: "default-subscription",
        type: "replay",
        replay: { type: "end" },
      },
    ]);
    const live = new TextEncoder().encode("live after replay 界🙂");
    await sender.send(
      encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Output, slot: 2, payload: live }),
    );
    expect(events.at(-1)).toEqual({
      terminalId: "default-terminal",
      subscriptionId: "default-subscription",
      type: "output",
      data: live,
    });
  },
);

test("uses the frame budget selected by an asynchronously opened transport", async () => {
  const mock = createMockTransport();
  mock.transport.maxFrameBytes = 1024;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "dynamic-budget",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.transport.maxFrameBytes = 16;
  mock.triggerOpen({ features: { binaryChunkingV1: true } });
  await connecting;
  client.sendHostFrame("route", new Uint8Array(100));
  await vi.waitFor(() => expect(mock.sent.length).toBeGreaterThan(1));
  expect(mock.sent.every((frame) => typeof frame !== "string" && frame.byteLength <= 16)).toBe(
    true,
  );
});

test.each([false, true])("routed sends wait for origin drain (binary=%s)", async (binary) => {
  const mock = createMockTransport();
  let drain!: () => void;
  let blocked = false;
  const send = mock.transport.send;
  mock.transport.send = (frame) => {
    send(frame);
    if (blocked)
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
  };
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "routed-drain",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { binaryChunkingV1: true } });
  await connecting;
  blocked = true;
  let finished = false;
  const write = Promise.resolve(
    client.sendHostFrame("route", binary ? new Uint8Array([1]) : "hello"),
  ).then(() => {
    finished = true;
    return undefined;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  drain();
  await write;
  expect(finished).toBe(true);
});

test("a queued admission failure rejects its RPC without closing the client", async () => {
  const mock = createMockTransport();
  const send = mock.transport.send;
  let block = false;
  let drain!: () => void;
  mock.transport.send = (frame) => {
    if (!block) return send(frame);
    if (typeof frame !== "string")
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
    throw new Error("capacity");
  };
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "queued-admission",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  block = true;
  const first = client.sendHostFrame("route", new Uint8Array([1]));
  const ping = client.ping({ timeoutMs: 1000 });
  void ping.catch(() => {});
  drain();
  await first;
  await expect(ping).rejects.toThrow("capacity");
  expect(client.isConnected).toBe(true);
});

test("RPC deadlines remain active while a preceding frame waits for drain", async () => {
  const mock = createMockTransport();
  const send = mock.transport.send;
  let blocked = false;
  let drain!: () => void;
  mock.transport.send = (frame) => {
    if (!blocked) return send(frame);
    if (typeof frame !== "string")
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
  };
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "drain-deadline",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  blocked = true;
  const first = client.sendHostFrame("route", new Uint8Array([1]));
  try {
    await expect(client.ping({ timeoutMs: 20 })).rejects.toThrow("No response to ping after");
    expect(client.isConnected).toBe(true);
  } finally {
    drain();
    await first;
  }
});

test.each([false, true])(
  "event listener errors do not close the transport (chunked=%s)",
  async (chunked) => {
    const mock = createMockTransport();
    const closed = vi.fn();
    mock.transport.close = closed;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "listener-error",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { binaryChunkingV1: chunked } });
    await connecting;
    const unsubscribe = client.subscribe(() => {
      throw new Error("listener failed");
    });
    const text = wrapSessionMessage({
      type: "agent_deleted",
      payload: { agentId: "agent-test", requestId: "listener-test" },
    });
    const payload = new TextEncoder().encode(text);
    const frame = chunked ? new Uint8Array([0x31, 1, 0, 3, ...payload]) : text;
    expect(() => mock.triggerMessage(frame)).toThrow("listener failed");
    expect(closed).not.toHaveBeenCalled();
    unsubscribe();
    const events: string[] = [];
    client.subscribe((event) => {
      events.push(event.type);
    });
    mock.triggerMessage(frame);
    expect(events).toEqual(["agent_deleted"]);
    await client.sendHostFrame("route", "still connected");
    expect(client.isConnected).toBe(true);
  },
);

test("malformed chunk metadata still closes the client transport", async () => {
  const mock = createMockTransport();
  const closed = vi.fn();
  mock.transport.close = closed;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "malformed-chunk",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { binaryChunkingV1: true } });
  await connecting;
  mock.triggerMessage(new Uint8Array([0x31, 2, 0, 3, 65]));
  expect(closed).toHaveBeenCalledWith(4003, "Invalid chunked transport");
});

test.each([FileTransferOpcode.FileBegin, FileTransferOpcode.FileChunk, FileTransferOpcode.FileEnd])(
  "upload stops at a queued pre-write rejection (opcode=%s)",
  async (opcode) => {
    const mock = createMockTransport();
    const send = mock.transport.send;
    let drain!: () => void;
    let blocked = false;
    const attempts: number[] = [];
    mock.transport.send = (frame) => {
      if (typeof frame !== "string") {
        const decoded = decodeFileTransferFrame(assertUint8Array(frame));
        if (decoded) {
          attempts.push(decoded.opcode);
          if (decoded.opcode === opcode) throw new Error("upload capacity");
        } else if (blocked)
          return new Promise<void>((resolve) => {
            drain = resolve;
          });
      }
      return send(frame);
    };
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "upload-admission",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen();
    await connecting;
    blocked = true;
    const first = client.sendHostFrame("route", new Uint8Array([1]));
    const upload = client.uploadFile({
      fileName: "file.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([1, 2]),
      chunkSize: 1,
    });
    let rejected: unknown;
    void upload.catch((error) => {
      rejected = error;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    drain();
    await first;
    await vi.waitFor(() => expect(rejected).toMatchObject({ message: "upload capacity" }), {
      timeout: 500,
    });
    expect(attempts.at(-1)).toBe(opcode);
    expect(client.isConnected).toBe(true);
  },
);

test.each(["latency", "dictation start", "dictation finish"])(
  "queued control send rejection reaches its caller (%s)",
  async (operation) => {
    const mock = createMockTransport();
    const send = mock.transport.send;
    let blocked = false;
    let drain!: () => void;
    mock.transport.send = (frame) => {
      if (!blocked) return send(frame);
      if (typeof frame !== "string")
        return new Promise<void>((resolve) => {
          drain = resolve;
        });
      throw new Error("control capacity");
    };
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "control-admission",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen();
    await connecting;
    blocked = true;
    const first = client.sendHostFrame("route", new Uint8Array([1]));
    let result: Promise<unknown>;
    if (operation === "latency") result = client.measureLatency({ timeoutMs: 1000 });
    else if (operation === "dictation start")
      result = client.startDictationStream("dictation", "pcm");
    else result = client.finishDictationStream("dictation", 0);
    const rejected = expect(result).rejects.toThrow("control capacity");
    drain();
    await first;
    await rejected;
    expect(client.isConnected).toBe(true);
  },
);

test("routed channels inherit an origin without drain support", async () => {
  const mock = createMockTransport();
  mock.transport.supportsDrain = false;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "unpaced-route",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  const route = createHostChannelTransport(
    client,
    "srv_destination",
    "scope",
    "route",
  )({ url: "ws://route" });
  expect(route.supportsDrain).toBe(false);
  route.close();
});

describe("provider options across daemon versions", () => {
  const agentSnapshot = {
    id: "agent-1",
    provider: "codex",
    cwd: "/repo",
    model: null,
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-04-30T00:00:00.000Z",
    updatedAt: "2026-04-30T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
    requiresAttention: false,
    attentionReason: null,
  };
  const speedFeature = {
    type: "select",
    id: "service_tier",
    label: "Speed",
    value: "priority",
    options: [
      { id: "default", label: "Normal", isDefault: true },
      { id: "priority", label: "Fast" },
    ],
  };

  async function connect(features: Record<string, boolean>) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "provider_options",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features });
    await connecting;
    const sentMessages = () =>
      mock.sent.map(
        (frame) => (JSON.parse(frame as string) as { message: Record<string, unknown> }).message,
      );
    return { mock, client, sentMessages };
  }

  test.each([false, true])(
    "an old host rejects fork creation before sending (workspace: %s)",
    async (workspace) => {
      const { client, sentMessages } = await connect({ creationLifecycle: true });
      const before = sentMessages().length;
      const agent = {
        provider: "codex",
        cwd: "/repo",
        initialPrompt: "Continue work",
        forkFrom: { sourceAgentId: "source-agent", boundaryCursor: { epoch: "e1", seq: 10 } },
      };
      const creation = workspace
        ? client.createWorkspace({ source: { kind: "directory", path: "/repo" }, agent })
        : client.createAgent(agent);
      await expect(creation).rejects.toThrow("Update the host to fork an agent's conversation.");
      expect(sentMessages()).toHaveLength(before);
    },
  );

  test("preserves the initial agent's fork source when workspace creation uses two requests", async () => {
    const { client, mock, sentMessages } = await connect({ agentSeamlessContextSwitch: true });
    const forkFrom = { sourceAgentId: "source-agent", boundaryMessageId: "message-1" };
    const workspace = {
      id: "wks_0123456789abcdef",
      projectId: "project",
      projectDisplayName: "Project",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "non_git",
      workspaceKind: "directory",
      name: "Project",
      status: "running",
      activityAt: null,
    };
    const creating = client.createWorkspace({
      source: { kind: "directory", path: "/repo" },
      agent: { provider: "codex", cwd: "/repo", forkFrom },
    });
    const [workspaceRequest] = sentMessages();
    expect(workspaceRequest.type).toBe("workspace.create.request");
    expect(workspaceRequest).not.toHaveProperty("agent");
    mock.triggerMessage(
      wrapSessionMessage({
        type: "workspace.create.response",
        payload: {
          requestId: workspaceRequest.requestId,
          workspace,
          setupTerminalId: null,
          error: null,
        },
      }),
    );

    await expect
      .poll(() => sentMessages()[1])
      .toMatchObject({
        type: "create_agent_request",
        workspaceId: workspace.id,
        forkFrom,
      });
    const agent = { ...agentSnapshot, workspaceId: workspace.id };
    mock.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "agent_created",
          requestId: sentMessages()[1].requestId,
          agentId: agent.id,
          agent,
        },
      }),
    );
    await expect(creating).resolves.toMatchObject({ workspace, agent });
  });

  test.each([
    { context: undefined, notice: undefined, onlyIfSilent: undefined },
    {
      context: "blank",
      notice: { type: "warning", message: "Model adjusted" },
      onlyIfSilent: undefined,
    },
    { context: "blank", notice: undefined, onlyIfSilent: true },
  ] as const)(
    "matches the provider-switch response (context=$context, silent-only=$onlyIfSilent)",
    async ({ context, notice, onlyIfSilent }) => {
      const { client, mock, sentMessages } = await connect({
        agentSeamlessContextSwitch: true,
        ...(context && { agentProviderSwitchBlankContext: true }),
      });
      const input = {
        provider: "claude",
        model: null,
        modeId: "plan",
        thinkingOptionId: null,
        options: { speed: 1 },
        ...(context && { context }),
        ...(onlyIfSilent && { onlyIfSilent }),
      } as const;
      const switching = client.switchAgentProvider("agent-1", input);
      const [request] = sentMessages();
      expect(request).toEqual({
        type: "agent.provider.switch.request",
        requestId: expect.any(String),
        agentId: "agent-1",
        ...input,
      });

      const agent = { ...agentSnapshot, provider: "claude", currentModeId: "plan" };
      const reply = (requestId: unknown, snapshot: typeof agent) =>
        mock.triggerMessage(
          wrapSessionMessage({
            type: "agent.provider.switch.response",
            payload: {
              requestId,
              agentId: "agent-1",
              accepted: true,
              agent: snapshot,
              error: null,
              notice,
            },
          }),
        );
      reply("unrelated-request", { ...agent, model: "unrelated-model" });
      reply(request.requestId, agent);

      await expect(switching).resolves.toEqual({
        agent: {
          ...agent,
          capabilities: {
            ...agent.capabilities,
            supportsRewindConversation: false,
            supportsRewindFiles: false,
            supportsRewindBoth: false,
          },
        },
        notice: notice ?? null,
      });
    },
  );

  test.each([undefined, false])(
    "rejects a blank provider switch before sending when host support is %s",
    async (agentProviderSwitchBlankContext) => {
      const { client, sentMessages } = await connect({
        agentSeamlessContextSwitch: true,
        ...(agentProviderSwitchBlankContext === undefined
          ? {}
          : { agentProviderSwitchBlankContext }),
      });
      const before = sentMessages().length;
      await expect(
        client.switchAgentProvider("agent-1", {
          provider: "claude",
          context: "blank",
          onlyIfSilent: true,
        }),
      ).rejects.toThrow(
        "Update the host to switch providers without handing off conversation context.",
      );
      expect(sentMessages()).toHaveLength(before);
    },
  );

  test.each([
    {
      accepted: false,
      agent: agentSnapshot,
      error: "Provider unavailable",
      expected: "Provider unavailable",
    },
    { accepted: true, agent: null, error: null, expected: "Failed to switch agent provider" },
  ])(
    "rejects a provider switch without a successful snapshot ($expected)",
    async ({ expected, ...result }) => {
      const { client, mock, sentMessages } = await connect({ agentSeamlessContextSwitch: true });
      const switching = client.switchAgentProvider("agent-1", { provider: "claude" });
      const [request] = sentMessages();
      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.provider.switch.response",
          payload: { requestId: request.requestId, agentId: "agent-1", ...result },
        }),
      );

      await expect(switching).rejects.toThrow(expected);
    },
  );

  test("a legacy create and a timeline read return the agent with controls over options", async () => {
    const { mock, client, sentMessages } = await connect({});
    const legacyAgent = { ...agentSnapshot, features: [speedFeature] };
    const answerLast = (reply: (requestId: string) => Record<string, unknown>) => {
      const sent = sentMessages();
      const requestId = String(sent[sent.length - 1].requestId);
      mock.triggerMessage(wrapSessionMessage(reply(requestId) as never));
    };

    const creating = client.createAgent({ provider: "codex", cwd: "/repo" });
    answerLast((requestId) => ({
      type: "status",
      payload: { status: "agent_created", requestId, agentId: "agent-1", agent: legacyAgent },
    }));
    const created = await creating;

    const reading = client.fetchAgentTimeline("agent-1");
    answerLast((requestId) => ({
      type: "fetch_agent_timeline_response",
      payload: {
        requestId,
        agentId: "agent-1",
        agent: legacyAgent,
        direction: "tail",
        projection: "projected",
        epoch: "epoch-1",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
        entries: [],
        error: null,
      },
    }));
    const timeline = await reading;

    expect(created.options).toEqual({ service_tier: "priority" });
    expect(created.controls).toEqual([expect.objectContaining({ key: "service_tier" })]);
    expect(timeline.agent?.options).toEqual({ service_tier: "priority" });
    expect(timeline.agent?.controls).toEqual([expect.objectContaining({ key: "service_tier" })]);
  });

  test("a legacy daemon's features arrive as controls over options", async () => {
    const { mock, client } = await connect({});
    const received: Array<{ controls?: unknown; options?: unknown }> = [];
    client.on("agent_update", (message) => {
      if (message.payload.kind === "upsert") received.push(message.payload.agent);
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_update",
        payload: { kind: "upsert", agent: { ...agentSnapshot, features: [speedFeature] } },
      }),
    );
    expect(received).toEqual([
      expect.objectContaining({
        options: { service_tier: "priority" },
        controls: [
          expect.objectContaining({
            type: "select",
            key: "service_tier",
            defaultValue: "default",
            choices: [
              { value: "default", label: "Normal" },
              { value: "priority", label: "Fast" },
            ],
          }),
        ],
      }),
    ]);
  });

  test("a legacy daemon takes option writes as feature writes", async () => {
    const { client, sentMessages, mock } = await connect({});
    const write = client.setAgentOptions("agent-1", { service_tier: "default" });
    const [request] = sentMessages();
    expect(request).toMatchObject({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "service_tier",
      value: "default",
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "set_agent_feature_response",
        payload: { requestId: request.requestId, agentId: "agent-1", accepted: true, error: null },
      }),
    );
    await write;
  });

  // The old Codex setter rejects a non-string `service_tier` and the old Claude setter reads
  // `null` as off, so a reset is sent as the value the old API can represent.
  async function resetOnLegacyDaemon(agent: Record<string, unknown>, patch: Record<string, null>) {
    const { client, sentMessages, mock } = await connect({});
    const reply = (message: Record<string, unknown>) =>
      mock.triggerMessage(wrapSessionMessage(message as never));
    const writing = client.setAgentOptions("agent-1", patch);
    const [fetch] = sentMessages();
    expect(fetch).toMatchObject({ type: "fetch_agent_request", agentId: "agent-1" });
    reply({
      type: "fetch_agent_response",
      payload: { requestId: fetch.requestId, agent, project: null, error: null },
    });
    return { writing, sentMessages, reply };
  }

  test("a legacy daemon resets a choice to the default the old API names", async () => {
    const { writing, sentMessages, reply } = await resetOnLegacyDaemon(
      { ...agentSnapshot, provider: "codex", features: [speedFeature] },
      { service_tier: null },
    );
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
    const write = sentMessages()[1];
    expect(write).toMatchObject({
      type: "set_agent_feature_request",
      featureId: "service_tier",
      value: "default",
    });
    reply({
      type: "set_agent_feature_response",
      payload: { requestId: write.requestId, agentId: "agent-1", accepted: true, error: null },
    });
    await writing;
  });

  test("a legacy daemon resets a toggle to off", async () => {
    const { writing, sentMessages, reply } = await resetOnLegacyDaemon(
      {
        ...agentSnapshot,
        features: [{ type: "toggle", id: "fast_mode", label: "Fast", value: true }],
      },
      { fast_mode: null },
    );
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
    const write = sentMessages()[1];
    expect(write).toMatchObject({ featureId: "fast_mode", value: false });
    reply({
      type: "set_agent_feature_response",
      payload: { requestId: write.requestId, agentId: "agent-1", accepted: true, error: null },
    });
    await writing;
  });

  test("a legacy daemon cannot reset an option no control draws, and writes nothing", async () => {
    const { writing, sentMessages } = await resetOnLegacyDaemon(
      { ...agentSnapshot, features: [speedFeature] },
      { token_budget: null },
    );
    await expect(writing).rejects.toThrow("Update the host to reset token_budget.");
    expect(sentMessages()).toHaveLength(1);
  });

  test("a legacy daemon applies a config reset as the default the old API names", async () => {
    const { client, sentMessages, mock } = await connect({});
    const reply = (message: Record<string, unknown>) =>
      mock.triggerMessage(wrapSessionMessage(message as never));
    const applying = client.applyAgentConfig("agent-1", {
      modeId: "plan",
      options: { service_tier: null, sandbox_mode: "read-only" },
    });
    const [fetch] = sentMessages();
    expect(fetch).toMatchObject({ type: "fetch_agent_request", agentId: "agent-1" });
    reply({
      type: "fetch_agent_response",
      payload: {
        requestId: fetch.requestId,
        agent: { ...agentSnapshot, provider: "codex", features: [speedFeature] },
        project: null,
        error: null,
      },
    });
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
    const apply = sentMessages()[1];
    expect(apply).toMatchObject({
      type: "agent.config.apply.request",
      config: {
        modeId: "plan",
        featureValues: { service_tier: "default", sandbox_mode: "read-only" },
      },
    });
    expect(apply.config).not.toHaveProperty("options");
    reply({
      type: "agent.config.apply.response",
      payload: { requestId: apply.requestId, agentId: "agent-1", accepted: true, error: null },
    });
    await applying;
  });

  test("a legacy daemon cannot apply a config reset it cannot name, and applies nothing", async () => {
    const { client, sentMessages, mock } = await connect({});
    const applying = client.applyAgentConfig("agent-1", { options: { token_budget: null } });
    const [fetch] = sentMessages();
    mock.triggerMessage(
      wrapSessionMessage({
        type: "fetch_agent_response",
        payload: {
          requestId: fetch.requestId,
          agent: { ...agentSnapshot, features: [speedFeature] },
          project: null,
          error: null,
        },
      } as never),
    );
    await expect(applying).rejects.toThrow("Update the host to reset token_budget.");
    expect(sentMessages()).toHaveLength(1);
  });

  test("a current daemon takes option writes as one options patch", async () => {
    const { client, sentMessages, mock } = await connect({ providerOptionControls: true });
    const write = client.setAgentOptions("agent-1", { service_tier: null, sandbox_mode: "x" });
    const [request] = sentMessages();
    expect(request).toMatchObject({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { options: { service_tier: null, sandbox_mode: "x" } },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent.config.apply.response",
        payload: { requestId: request.requestId, agentId: "agent-1", accepted: true, error: null },
      }),
    );
    await write;
  });

  test("a legacy draft listing answers with controls and options", async () => {
    const { client, sentMessages, mock } = await connect({});
    const listing = client.listProviderControls({
      provider: "codex",
      cwd: "/repo",
      providerOptions: { service_tier: "default" },
    });
    const [request] = sentMessages();
    expect(request).toMatchObject({
      type: "list_provider_features_request",
      draftConfig: { provider: "codex", featureValues: { service_tier: "default" } },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "list_provider_features_response",
        payload: {
          provider: "codex",
          features: [{ ...speedFeature, value: "default" }],
          error: null,
          fetchedAt: "2026-04-30T00:00:00.000Z",
          requestId: request.requestId,
        },
      }),
    );
    await expect(listing).resolves.toMatchObject({
      provider: "codex",
      options: { service_tier: "default" },
      controls: [expect.objectContaining({ key: "service_tier" })],
    });
  });

  test("a legacy daemon's profiles are read and saved by their options", async () => {
    const { client, sentMessages, mock } = await connect({});
    const reading = client.getDaemonConfig();
    const [read] = sentMessages();
    mock.triggerMessage(
      wrapSessionMessage({
        type: "get_daemon_config_response",
        payload: {
          requestId: read.requestId,
          config: {
            mcp: { injectIntoAgents: true },
            agentProfiles: [
              {
                id: "p1",
                name: "Fast",
                provider: "codex",
                featureValues: { service_tier: "fast" },
              },
            ],
          },
        },
      }),
    );
    const { config } = await reading;
    expect(config.agentProfiles?.[0]).toMatchObject({ options: { service_tier: "fast" } });
    expect(config.agentProfiles?.[0]).not.toHaveProperty("featureValues");

    void client.patchDaemonConfig({ agentProfiles: config.agentProfiles }).catch(() => {});
    const written = sentMessages().find((message) => message.type === "set_daemon_config_request");
    expect(written).toMatchObject({
      config: { agentProfiles: [{ featureValues: { service_tier: "fast" } }] },
    });
    expect(written).not.toMatchObject({ config: { agentProfiles: [{ options: {} }] } });
  });

  test("a legacy daemon's profile with both featureValues and options keeps both when saved", async () => {
    // `options` survives on a legacy daemon's passthrough profile after a downgrade, while its
    // own app keeps editing `featureValues`.
    const { client, sentMessages, mock } = await connect({});
    const reading = client.getDaemonConfig();
    const [read] = sentMessages();
    mock.triggerMessage(
      wrapSessionMessage({
        type: "get_daemon_config_response",
        payload: {
          requestId: read.requestId,
          config: {
            mcp: { injectIntoAgents: true },
            agentProfiles: [
              {
                id: "p1",
                name: "Mixed",
                provider: "codex",
                featureValues: { service_tier: "fast", sandbox_mode: "workspace-write" },
                options: { sandbox_mode: "read-only" },
              },
            ],
          },
        },
      }),
    );
    const { config } = await reading;
    expect(config.agentProfiles?.[0]).toMatchObject({
      options: { service_tier: "fast", sandbox_mode: "read-only" },
    });
    expect(config.agentProfiles?.[0]).not.toHaveProperty("featureValues");

    void client.patchDaemonConfig({ agentProfiles: config.agentProfiles }).catch(() => {});
    const written = sentMessages().find((message) => message.type === "set_daemon_config_request");
    expect(written).toMatchObject({
      config: {
        agentProfiles: [{ featureValues: { service_tier: "fast", sandbox_mode: "read-only" } }],
      },
    });
  });

  test("a legacy daemon applies a profile's options as feature values", async () => {
    const { client, sentMessages } = await connect({});
    void client.applyAgentConfig("agent-1", { options: { service_tier: "fast" } }).catch(() => {});
    const [request] = sentMessages();
    expect(request).toMatchObject({
      type: "agent.config.apply.request",
      config: { featureValues: { service_tier: "fast" } },
    });
  });

  test("a cold legacy create lists the provider's features before routing its options", async () => {
    const { client, sentMessages, mock } = await connect({});
    void client
      .createAgent({
        config: {
          provider: "claude",
          cwd: "/repo",
          providerOptions: { fast_mode: true, sandbox_mode: "read-only" },
        },
      })
      .catch(() => {});
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
    const [listing] = sentMessages();
    expect(listing).toMatchObject({
      type: "list_provider_features_request",
      draftConfig: { provider: "claude", cwd: "/repo" },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "list_provider_features_response",
        payload: {
          provider: "claude",
          features: [{ type: "toggle", id: "fast_mode", label: "Fast", value: false }],
          error: null,
          fetchedAt: "2026-04-30T00:00:00.000Z",
          requestId: listing.requestId,
        },
      }),
    );
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
    expect(sentMessages()[1].config).toMatchObject({
      featureValues: { fast_mode: true },
      providerOptions: { sandbox_mode: "read-only" },
    });
  });

  test("a legacy workspace create routes its agent's options from its own model's controls", async () => {
    const { client, sentMessages, mock } = await connect({ creationLifecycle: true });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { ...agentSnapshot, provider: "codex", model: "mini", features: [] },
        },
      }),
    );
    void client
      .createWorkspace({
        source: { kind: "directory", path: "/repo" },
        agent: {
          config: {
            provider: "codex",
            cwd: "/repo",
            model: "gpt-5.5",
            providerOptions: { service_tier: "fast" },
          },
        },
      } as never)
      .catch(() => {});
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
    const [listing] = sentMessages();
    expect(listing).toMatchObject({
      type: "list_provider_features_request",
      draftConfig: { provider: "codex", cwd: "/repo", model: "gpt-5.5" },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "list_provider_features_response",
        payload: {
          provider: "codex",
          features: [speedFeature],
          error: null,
          fetchedAt: "2026-04-30T00:00:00.000Z",
          requestId: listing.requestId,
        },
      }),
    );
    const sentTypes = () => sentMessages().map((message) => message.type);
    await vi.waitFor(() => expect(sentTypes()).toContain("workspace.create.request"));
    const created = sentMessages()[sentTypes().indexOf("workspace.create.request")];
    expect(created).toMatchObject({
      agent: { config: { featureValues: { service_tier: "fast" } } },
    });
  });

  test("a legacy create lists the controls of its own model, whatever a snapshot showed", async () => {
    const { client, sentMessages, mock } = await connect({});
    // A Haiku agent has no Fast control; that says nothing about Opus.
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { ...agentSnapshot, provider: "claude", model: "haiku", features: [] },
        },
      }),
    );
    void client
      .createAgent({
        config: {
          provider: "claude",
          cwd: "/repo",
          model: "opus",
          modeId: "plan",
          thinkingOptionId: "high",
          providerOptions: { fast_mode: true, sandbox_mode: "read-only" },
        },
      })
      .catch(() => {});
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
    const [listing] = sentMessages();
    expect(listing).toMatchObject({
      type: "list_provider_features_request",
      draftConfig: {
        provider: "claude",
        cwd: "/repo",
        model: "opus",
        modeId: "plan",
        thinkingOptionId: "high",
      },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "list_provider_features_response",
        payload: {
          provider: "claude",
          features: [{ type: "toggle", id: "fast_mode", label: "Fast", value: false }],
          error: null,
          fetchedAt: "2026-04-30T00:00:00.000Z",
          requestId: listing.requestId,
        },
      }),
    );
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
    expect(sentMessages()[1].config).toMatchObject({
      model: "opus",
      featureValues: { fast_mode: true },
      providerOptions: { sandbox_mode: "read-only" },
    });
  });
});

test.each([
  { name: "route", initialRouteId: null, link: false },
  { name: "link", initialRouteId: null, link: true },
  { name: "initial route", initialRouteId: "route", link: false },
])(
  "$name fails promptly when its origin is offline during initialization",
  async ({ initialRouteId, link }) => {
    vi.useFakeTimers();
    const origin = new DaemonClient({
      url: "ws://origin",
      clientId: "offline-origin",
      transportFactory: () => createMockTransport().transport,
      reconnect: { enabled: false },
      logger: createMockLogger(),
    });
    clients.push(origin);
    const unsubscribe = vi.fn();
    const subscribe = origin.subscribeConnectionStatus.bind(origin);
    vi.spyOn(origin, "subscribeConnectionStatus").mockImplementation((listener) => {
      const release = subscribe(listener);
      return () => {
        release();
        unsubscribe();
      };
    });
    const child = new DaemonClient({
      url: "ws://routed-host/ws",
      clientId: "offline-origin-child",
      transportFactory: createHostChannelTransport(origin, "child", "scope", initialRouteId, link),
      reconnect: { enabled: false },
      logger: createMockLogger(),
    });
    clients.push(child);
    const rejected = expect(child.connect()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(child.getConnectionState().status).toBe("disconnected");
    await rejected;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  },
);

test("disposing a route before its deferred close does not reopen it on origin recovery", async () => {
  vi.useFakeTimers();
  const mock = createMockTransport();
  const origin = new DaemonClient({
    url: "ws://origin",
    clientId: "disposed-route-origin",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
    logger: createMockLogger(),
  });
  clients.push(origin);
  const route = createHostChannelTransport(origin, "child", "scope", null)({ url: "ws://route" });
  const opened = vi.fn();
  const closed = vi.fn();
  route.onOpen(opened);
  route.onClose(closed);
  route.close();
  const connecting = origin.connect();
  mock.triggerOpen({ features: { ownedSubscriptions: true, connectedHosts: true } });
  await connecting;
  await vi.advanceTimersByTimeAsync(0);
  expect(opened).not.toHaveBeenCalled();
  expect(closed).toHaveBeenCalledTimes(1);
});

describe("workspace topic control SDK", () => {
  const features = { ownedSubscriptions: true, workspaceTopicControlV1: true };
  const scope = { workspaceId: "workspace", mainAgentId: "main" };
  const topic = { ...scope, topicKey: "task:b", delegationId: "delegation-b" };
  const address = {
    targetServerId: "srv_test_1",
    targetAgentId: "specialist",
    sourceRequestId: "original-permission",
  };
  const approval = {
    ...topic,
    ...address,
    turnId: "turn-b",
    sessionGeneration: "generation-b",
    expectedRevision: 1,
    clientMessageId: "approve-b",
    actionId: "approve-once",
  };
  const instant = "2026-11-27T00:00:00.000Z";

  async function connect(options?: {
    hostFeatures?: Record<string, boolean>;
    disableCapability?: boolean;
  }) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://topic-control-test",
      clientId: "topic-control-client",
      transportFactory: () => mock.transport,
      capabilities: options?.disableCapability
        ? { [CLIENT_CAPS.workspaceTopicControlV1]: false }
        : undefined,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ preserveSent: true, features: options?.hostFeatures ?? features });
    await connecting;
    const hello = JSON.parse(assertStr(mock.sent.shift()));
    return { client, mock, hello };
  }

  function respond(
    mock: ReturnType<typeof createMockTransport>,
    request: Record<string, unknown>,
    result: unknown,
  ) {
    mock.triggerMessage(
      wrapSessionMessage({
        type: String(request.type).replace(/\.request$/, ".response"),
        payload: { requestId: request.requestId, result },
      }),
    );
  }

  function acknowledge(
    mock: ReturnType<typeof createMockTransport>,
    request: Record<string, unknown>,
    snapshotEpoch = "epoch",
  ) {
    respond(mock, request, {
      status: "ok",
      ...scope,
      subscriptionId: request.subscriptionId,
      active: request.active,
      snapshotEpoch,
      revision: 1,
      access: "write",
    });
  }

  test.each([false, true])(
    "reports physical disconnect once even with immediate reconnect (acknowledged: %s)",
    async (acknowledged) => {
      const { client, mock } = await connect();
      const events: string[] = [];
      const onTransportFailure = vi.fn((error: DaemonConnectionError) => {
        events.push(error.code);
        throw new Error("Observer failed");
      });
      const handle = client.subscribeWorkspaceTopicControl(scope, { onTransportFailure });
      handle.subscribe({ snapshot: (s) => events.push(s.snapshotEpoch), update() {} });
      const old = parseSentFrame(mock.sent[0]);
      if (acknowledged) {
        acknowledge(mock, old, "old");
        await handle.ready;
      }
      mock.triggerClose({ code: 1006 });
      const reconnect = client.connect();
      mock.triggerOpen({ features });
      await reconnect;
      await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
      const fresh = parseSentFrame(mock.sent[0]);
      expect(fresh.subscriptionId).not.toBe(old.subscriptionId);
      acknowledge(mock, old, "stale");
      acknowledge(mock, fresh, "fresh");
      await handle.ready;
      expect(events).toEqual([...(acknowledged ? ["old"] : []), "DAEMON_CONNECTION_LOST", "fresh"]);
      expect(onTransportFailure).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "DaemonConnectionError", serverId: "srv_test_1" }),
      );
    },
  );

  test.each(["release", "abort"] as const)(
    "suppresses a queued physical disconnect notification after %s",
    async (method) => {
      const { client, mock } = await connect();
      const controller = new AbortController();
      const onTransportFailure = vi.fn();
      const handle = client.subscribeWorkspaceTopicControl(scope, {
        signal: controller.signal,
        onTransportFailure,
      });
      mock.triggerClose({ code: 1006 });
      if (method === "abort") controller.abort(new DaemonConnectionError("User canceled"));
      else await handle.release();
      await expect(handle.ready).rejects.toThrow("Subscription released");
      expect(onTransportFailure).not.toHaveBeenCalled();
      await handle.release();
    },
  );

  test("reports an actual registration send failure", async () => {
    const { client, mock } = await connect();
    const cause = new Error("Socket write failed");
    mock.transport.send = () => {
      throw cause;
    };
    const onTransportFailure = vi.fn();
    const handle = client.subscribeWorkspaceTopicControl(scope, { onTransportFailure });
    const error = await handle.ready.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect(error).toMatchObject({ code: "DAEMON_CONNECTION_LOST", cause });
    expect(onTransportFailure).toHaveBeenCalledExactlyOnceWith(error);
  });

  test("classifies a synchronous topic snapshot send failure and cleans up before retry", async () => {
    useHeartbeatClock();
    const { client, mock } = await connect();
    const cause = new Error("Socket write failed");
    const send = vi.spyOn(mock.transport, "send").mockImplementationOnce(() => {
      throw cause;
    });
    const options = { ...scope, requestId: "snapshot-request" };
    const timers = vi.getTimerCount();
    const error = await client
      .listWorkspaceTopicControl(options)
      .catch((failure: unknown) => failure);
    expect(parseSentFrame(send.mock.calls[0]?.[0])).toMatchObject({
      ...options,
      type: "workspace.topic.control.list.request",
    });
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect(error).toMatchObject({ code: "DAEMON_CONNECTION_LOST", serverId: "srv_test_1" });
    expect(error instanceof Error && error.cause).toBe(cause);
    expect(vi.getTimerCount()).toBe(timers);
    expect(client.isConnected).toBe(true);

    const retry = client.listWorkspaceTopicControl(options);
    const snapshot = {
      ...scope,
      snapshotEpoch: "epoch",
      revision: 1,
      nextCursor: null,
      topics: [],
    };
    respond(mock, parseSentFrame(mock.sent[0]), { status: "ok", snapshot });
    await expect(retry).resolves.toEqual({
      requestId: options.requestId,
      result: { status: "ok", snapshot },
    });
  });

  test("classifies a topic snapshot network failure after the request is sent", async () => {
    const { client, mock } = await connect();
    const cause = new Error("Socket closed while reading the snapshot");
    const read = client.listWorkspaceTopicControl(scope).catch((failure: unknown) => failure);
    expect(parseSentFrame(mock.sent[0])).toMatchObject({
      ...scope,
      type: "workspace.topic.control.list.request",
    });
    mock.triggerError(cause);
    const error = await read;
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect(error).toMatchObject({ code: "DAEMON_CONNECTION_LOST", serverId: "srv_test_1" });
    expect(error instanceof Error && error.cause).toBe(cause);
  });

  test("topic snapshot requests preserve validation and daemon refusal errors", async () => {
    const { client, mock } = await connect();
    await expect(
      client.listWorkspaceTopicControl({ ...scope, workspaceId: "" }),
    ).rejects.toMatchObject({
      name: "ZodError",
    });
    expect(mock.sent).toHaveLength(0);

    const read = client.listWorkspaceTopicControl(scope);
    const request = parseSentFrame(mock.sent[0]);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "rpc_error",
        payload: { requestId: request.requestId, code: "access_denied", error: "Denied" },
      }),
    );
    await expect(read).rejects.toMatchObject({ name: "DaemonRpcError", code: "access_denied" });
  });

  test.each(["initial", "restore"] as const)(
    "reports a registration timeout during %s without granting new access",
    async (phase) => {
      useHeartbeatClock();
      const { client, mock } = await connect();
      const onTransportFailure = vi.fn();
      const snapshots = vi.fn();
      const handle = client.subscribeWorkspaceTopicControl(scope, { onTransportFailure });
      handle.subscribe({ snapshot: snapshots, update() {} });
      const first = parseSentFrame(mock.sent[0]);
      if (phase === "restore") {
        acknowledge(mock, first);
        await handle.ready;
        for (const access of ["none", "write"]) {
          mock.triggerMessage(
            wrapSessionMessage({
              type: "workspace.topic.control.updated",
              payload: {
                ...scope,
                subscriptionId: first.subscriptionId,
                snapshotEpoch: "epoch",
                revision: 2,
                topicKey: "*",
                change: { kind: "access_changed", access },
              },
            }),
          );
        }
        expect(parseSentFrame(mock.sent.at(-1))).toMatchObject({ ...scope, active: true });
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onTransportFailure).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "DaemonConnectionError", code: "DAEMON_REQUEST_TIMEOUT" }),
      );
      if (phase === "restore") {
        expect(snapshots).toHaveBeenCalledTimes(1);
        await expect(client.respondToWorkspaceTopicPermission(approval)).rejects.toMatchObject({
          code: "access_denied",
        });
      } else {
        await expect(handle.ready).rejects.toBeInstanceOf(DaemonConnectionError);
        expect(snapshots).not.toHaveBeenCalled();
      }
    },
  );

  function rejectPermission(
    mock: ReturnType<typeof createMockTransport>,
    request: Record<string, unknown>,
    code: "permission_response_rejected" | "permission_response_expired",
  ) {
    mock.triggerMessage(
      wrapSessionMessage({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          code,
          error: "Provider did not accept that response",
        },
      }),
    );
  }

  test.each([{ hostFeatures: { ownedSubscriptions: true } }, { disableCapability: true }])(
    "rejects topic requests when either side lacks the extension",
    async (options) => {
      const { client, mock } = await connect(options);
      expect(client.supportsWorkspaceTopicControl()).toBe(false);
      await expect(client.listWorkspaceTopicControl(scope)).rejects.toThrow("Update the host");
      await expect(client.respondToWorkspaceTopicPermission(approval)).rejects.toThrow(
        "Update the host",
      );
      const observation = client.subscribeWorkspaceTopicControl(scope);
      await expect(observation.ready).rejects.toThrow("Update the host");
      expect(mock.sent).toEqual([]);
      await client.respondToPermission(address.targetAgentId, address.sourceRequestId, {
        behavior: "deny",
      });
      expect(parseSentFrame(mock.sent[0])).toMatchObject({ type: "agent_permission_response" });
    },
  );

  test("associates success, stale targets and unknown outcomes with their own transport requests", async () => {
    const { client, mock, hello } = await connect();
    expect(hello.capabilities[CLIENT_CAPS.workspaceTopicControlV1]).toBe(true);
    const first = client.resolveWorkspaceTopicControlTarget({
      ...topic,
      intent: "queue",
      explicitDelegationId: topic.delegationId,
    });
    const second = client.resolveWorkspaceTopicControlTarget({
      ...topic,
      intent: "steer",
      explicitDelegationId: topic.delegationId,
    });
    const a = parseSentFrame(mock.sent[0]);
    const b = parseSentFrame(mock.sent[1]);
    const target = {
      status: "resolved",
      scope: { ...scope, topicKey: topic.topicKey },
      delegationId: topic.delegationId,
      recipient: { targetServerId: address.targetServerId, targetAgentId: address.targetAgentId },
      routeRevision: "route-b",
      allowedIntents: ["queue"],
    };
    respond(mock, { ...a, requestId: "foreign" }, { status: "denied" });
    respond(mock, b, { status: "target_changed" });
    respond(mock, a, target);
    await expect(first).resolves.toEqual({ requestId: a.requestId, result: target });
    await expect(second).resolves.toEqual({
      requestId: b.requestId,
      result: { status: "target_changed" },
    });
    const stop = client.stopWorkspaceTopicControl({
      ...topic,
      clientMessageId: "stop-b",
      expectedTurnId: "turn-b",
      expectedSessionGeneration: "generation-b",
      confirmed: true,
    });
    const c = parseSentFrame(mock.sent[2]);
    respond(mock, c, { status: "unknown" });
    await expect(stop).resolves.toMatchObject({ result: { status: "unknown" } });
  });

  test("restores a subscription with a new ID and filters foreign updates before delivery", async () => {
    const { client, mock } = await connect();
    const handle = client.subscribeWorkspaceTopicControl(scope);
    const snapshots = vi.fn();
    const updates = vi.fn();
    handle.subscribe({ snapshot: snapshots, update: updates });
    const ack = (request: Record<string, unknown>, revision: number) =>
      respond(mock, request, {
        status: "ok",
        ...scope,
        subscriptionId: request.subscriptionId,
        active: request.active,
        snapshotEpoch: "epoch",
        revision,
      });
    const emit = (request: Record<string, unknown>, workspaceId = scope.workspaceId) =>
      mock.triggerMessage(
        wrapSessionMessage({
          type: "workspace.topic.control.updated",
          payload: {
            ...scope,
            workspaceId,
            subscriptionId: request.subscriptionId,
            snapshotEpoch: "epoch",
            topicKey: topic.topicKey,
            revision: 3,
            change: { kind: "refresh" },
          },
        }),
      );
    const first = parseSentFrame(mock.sent[0]);
    expect(first).toMatchObject({
      ...scope,
      type: "workspace.topic.control.subscription.set.request",
      active: true,
    });
    emit(first);
    ack(first, 1);
    emit(first, "foreign-workspace");
    emit(first);
    await handle.ready;
    expect(snapshots).toHaveBeenCalledTimes(1);
    expect(updates).toHaveBeenCalledTimes(1);

    mock.triggerClose({ code: 1006 });
    const reconnect = client.connect();
    mock.triggerOpen({ features });
    await reconnect;
    const second = parseSentFrame(mock.sent[0]);
    expect(second.subscriptionId).not.toBe(first.subscriptionId);
    ack(second, 2);
    emit(first);
    emit(second);
    expect(snapshots).toHaveBeenCalledTimes(2);
    expect(updates).toHaveBeenCalledTimes(2);
    const release = handle.release();
    await vi.waitFor(() => expect(mock.sent).toHaveLength(2));
    const stop = parseSentFrame(mock.sent[1]);
    expect(stop).toMatchObject({ ...scope, subscriptionId: second.subscriptionId, active: false });
    ack(stop, 3);
    await release;
    emit(second);
    expect(updates).toHaveBeenCalledTimes(2);
  });

  test.each([undefined, "read_only"])("honors initial read-only access (%s)", async (access) => {
    const { client, mock } = await connect();
    const handle = client.subscribeWorkspaceTopicControl(scope);
    const request = parseSentFrame(mock.sent[0]);
    respond(mock, request, {
      status: "ok",
      ...scope,
      subscriptionId: request.subscriptionId,
      active: true,
      snapshotEpoch: "epoch",
      revision: 1,
      ...(access ? { access } : {}),
    });
    await expect(handle.ready).resolves.toMatchObject({ access: "read_only" });
    await expect(client.respondToWorkspaceTopicPermission(approval)).rejects.toMatchObject({
      code: "access_denied",
    });
    expect(mock.sent).toHaveLength(1);
    const list = client.listWorkspaceTopicControl(scope);
    respond(mock, parseSentFrame(mock.sent[1]), { status: "denied" });
    await expect(list).resolves.toMatchObject({ result: { status: "denied" } });
  });

  test("keeps the subscription isolated until the latest same-source registration is acknowledged", async () => {
    const { client, mock } = await connect();
    const onTransportFailure = vi.fn();
    const handle = client.subscribeWorkspaceTopicControl(scope, { onTransportFailure });
    const first = parseSentFrame(mock.sent[0]);
    const snapshots = vi.fn();
    const updates = vi.fn();
    handle.subscribe({ snapshot: snapshots, update: updates });
    const ack = {
      status: "ok",
      ...scope,
      subscriptionId: first.subscriptionId,
      active: true,
      snapshotEpoch: "epoch",
      revision: 1,
      access: "read_only",
    };
    const emit = (access?: string, override: object = {}) => {
      mock.triggerMessage(
        wrapSessionMessage({
          type: "workspace.topic.control.updated",
          payload: {
            ...scope,
            subscriptionId: first.subscriptionId,
            snapshotEpoch: "epoch",
            revision: 2,
            topicKey: access ? "*" : topic.topicKey,
            change: access ? { kind: "access_changed", access } : { kind: "refresh" },
            ...override,
          },
        }),
      );
    };
    respond(mock, first, ack);
    await handle.ready;
    emit("none");
    emit();
    emit("write", { mainAgentId: "wrong-main" });
    emit("write", { snapshotEpoch: "wrong-epoch" });
    expect(mock.sent).toHaveLength(1);
    expect(updates).toHaveBeenCalledTimes(1);
    const lateSnapshot = vi.fn();
    handle.subscribe({ snapshot: lateSnapshot, update() {} });
    expect(lateSnapshot).not.toHaveBeenCalled();

    emit("write");
    const second = parseSentFrame(mock.sent[1]);
    expect(second).toEqual({ ...first, requestId: expect.any(String) });
    expect(second.requestId).not.toBe(first.requestId);
    emit("write");
    expect(mock.sent).toHaveLength(2);
    emit("none");
    emit("write");
    respond(mock, second, { ...ack, access: "write" });
    await vi.waitFor(() => expect(mock.sent).toHaveLength(3));
    const third = parseSentFrame(mock.sent[2]);
    expect(third.subscriptionId).toBe(first.subscriptionId);
    respond(mock, third, { ...ack, access: "write", workspaceId: "wrong-workspace" });
    respond(mock, second, { ...ack, access: "write" });
    emit();
    await expect(client.listWorkspaceTopicControl(scope)).rejects.toMatchObject({
      code: "access_denied",
    });
    expect(snapshots).toHaveBeenCalledTimes(1);
    expect(lateSnapshot).not.toHaveBeenCalled();

    respond(mock, third, { status: "denied" });
    // Let the rejected request settle, then repeat the valid recovery signal.
    await vi.waitFor(() => {
      emit("write");
      expect(mock.sent).toHaveLength(4);
    });
    const fourth = parseSentFrame(mock.sent[3]);
    respond(mock, fourth, { status: "unavailable" });
    await vi.waitFor(() => expect(mock.sent).toHaveLength(5));
    respond(mock, parseSentFrame(mock.sent[4]), { ...ack, access: "write", revision: 3 });
    expect(snapshots).toHaveBeenLastCalledWith({ ...ack, access: "write", revision: 3 });
    expect(lateSnapshot).toHaveBeenCalledTimes(1);
    const approve = client.respondToWorkspaceTopicPermission(approval);
    respond(mock, parseSentFrame(mock.sent[5]), { status: "denied" });
    await expect(approve).resolves.toMatchObject({ result: { status: "denied" } });

    emit("none");
    emit("write");
    const inFlight = parseSentFrame(mock.sent[6]);
    const release = handle.release();
    respond(mock, inFlight, { ...ack, access: "write", revision: 4 });
    await vi.waitFor(() => expect(mock.sent).toHaveLength(8));
    const stop = parseSentFrame(mock.sent[7]);
    expect(stop).toMatchObject({ subscriptionId: first.subscriptionId, active: false });
    respond(mock, stop, { ...ack, active: false });
    await release;
    expect(snapshots).toHaveBeenCalledTimes(2);
    expect(onTransportFailure).not.toHaveBeenCalled();
  });

  test("a sibling's late initial acknowledgement cannot restore revoked scope access", async () => {
    const { client, mock } = await connect();
    const first = client.subscribeWorkspaceTopicControl(scope);
    const firstRequest = parseSentFrame(mock.sent[0]);
    const ack = {
      status: "ok",
      ...scope,
      active: true,
      snapshotEpoch: "epoch",
      revision: 1,
      access: "write",
    };
    respond(mock, firstRequest, { ...ack, subscriptionId: firstRequest.subscriptionId });
    await first.ready;
    const sibling = client.subscribeWorkspaceTopicControl(scope);
    const siblingRequest = parseSentFrame(mock.sent[1]);
    const snapshots = vi.fn();
    sibling.subscribe({ snapshot: snapshots, update() {} });
    const emit = (access: string) =>
      mock.triggerMessage(
        wrapSessionMessage({
          type: "workspace.topic.control.updated",
          payload: {
            ...scope,
            subscriptionId: firstRequest.subscriptionId,
            snapshotEpoch: "epoch",
            topicKey: "*",
            revision: 1,
            change: { kind: "access_changed", access },
          },
        }),
      );
    emit("none");
    emit("write");
    respond(mock, siblingRequest, { ...ack, subscriptionId: siblingRequest.subscriptionId });
    expect(snapshots).not.toHaveBeenCalled();
    const siblingRestore = parseSentFrame(mock.sent[3]);
    expect(siblingRestore).toMatchObject({
      subscriptionId: siblingRequest.subscriptionId,
      active: true,
    });
    await expect(client.respondToWorkspaceTopicPermission(approval)).rejects.toMatchObject({
      code: "access_denied",
    });

    mock.triggerClose({ code: 1006 });
    const reconnect = client.connect();
    mock.triggerOpen({ features });
    await reconnect;
    await vi.waitFor(() => expect(mock.sent).toHaveLength(2));
    const newSibling = parseSentFrame(mock.sent[1]);
    expect(newSibling.subscriptionId).not.toBe(siblingRequest.subscriptionId);
    respond(mock, siblingRestore, { ...ack, subscriptionId: siblingRequest.subscriptionId });
    expect(snapshots).not.toHaveBeenCalled();
    respond(mock, newSibling, {
      ...ack,
      subscriptionId: newSibling.subscriptionId,
      access: "read_only",
    });
    await expect(sibling.ready).resolves.toMatchObject({
      subscriptionId: newSibling.subscriptionId,
      access: "read_only",
    });
    expect(snapshots).toHaveBeenCalledTimes(1);
  });

  test("uses the active source to invalidate pending reads and permission responses before notifying observers", async () => {
    const { client, mock } = await connect();
    const observation = client.subscribeWorkspaceTopicControl(scope);
    const sub = parseSentFrame(mock.sent.at(-1));
    const updates = vi.fn();
    observation.subscribe({
      snapshot() {},
      update: (message) =>
        updates(message, client.getWorkspaceTopicPermissionResponseState(address)),
    });
    const ack = {
      status: "ok",
      ...scope,
      subscriptionId: sub.subscriptionId,
      active: true,
      snapshotEpoch: "epoch",
      revision: 20,
      access: "write",
    };
    respond(mock, sub, ack);
    await observation.ready;

    const permissionUpdates = vi.fn();
    client.observeWorkspaceTopicPermissionResponse(address, permissionUpdates);
    const submit = client.respondToWorkspaceTopicPermission(approval);
    const submitRequest = parseSentFrame(mock.sent.at(-1));
    const previouslySettled = {
      ...approval,
      sourceRequestId: "settled",
      clientMessageId: "settled-action",
    };
    const settlement = client.respondToWorkspaceTopicPermission(previouslySettled);
    respond(mock, parseSentFrame(mock.sent.at(-1)), {
      status: "applied",
      decision: "allow",
      revision: 2,
      resolvedAt: instant,
    });
    await settlement;
    const other = {
      ...approval,
      workspaceId: "other-workspace",
      sourceRequestId: "other-permission",
      clientMessageId: "other-action",
    };
    const otherSettlement = client.respondToWorkspaceTopicPermission(other);
    respond(mock, parseSentFrame(mock.sent.at(-1)), {
      status: "applied",
      decision: "deny",
      revision: 2,
      resolvedAt: instant,
    });
    await otherSettlement;

    const directAddress = {
      ...approval,
      sourceRequestId: "direct-permission",
      clientMessageId: "direct-action",
    };
    const locate = client.respondToWorkspaceTopicPermission(directAddress);
    respond(mock, parseSentFrame(mock.sent.at(-1)), { status: "denied" });
    await locate;
    const direct = client.respondToPermissionAndWait(
      directAddress.targetAgentId,
      directAddress.sourceRequestId,
      { behavior: "deny" },
    );

    const evidence = {
      ...topic,
      targetServerId: address.targetServerId,
      targetAgentId: address.targetAgentId,
      turnId: approval.turnId,
      sessionGeneration: approval.sessionGeneration,
      evidenceId: "evidence-b",
      evidenceRevision: 1,
    };
    const read = client.getWorkspaceTopicControlEvidence(evidence);
    const readRequest = parseSentFrame(mock.sent.at(-1));
    const list = client.listWorkspaceTopicControl(scope);
    const listRequest = parseSentFrame(mock.sent.at(-1));
    const emit = (access: string, override: object = {}) => {
      mock.triggerMessage(
        wrapSessionMessage({
          type: "workspace.topic.control.updated",
          payload: {
            ...scope,
            subscriptionId: sub.subscriptionId,
            snapshotEpoch: "epoch",
            revision: 1,
            topicKey: "*",
            change: { kind: "access_changed", access },
            ...override,
          },
        }),
      );
    };

    emit("none", { subscriptionId: "other-source" });
    emit("none", { workspaceId: "other-workspace" });
    emit("none", { mainAgentId: "other-main" });
    emit("invalid");
    expect(updates).not.toHaveBeenCalled();
    expect(client.getWorkspaceTopicPermissionResponseState(address)?.status).toBe("submitting");

    const aborted = Promise.all(
      [submit, direct, read, list].map((pending) =>
        expect(pending).rejects.toMatchObject({ code: "access_denied" }),
      ),
    );
    emit("read_only"); // Revision 1 must be accepted after acknowledgement at 20.
    expect(updates).toHaveBeenCalledTimes(1);
    expect(updates.mock.calls[0]?.[1]).toBeNull();
    expect(permissionUpdates).toHaveBeenLastCalledWith(null);
    expect(client.getWorkspaceTopicPermissionResponseState(previouslySettled)).toBeNull();
    expect(client.getWorkspaceTopicPermissionResponseState(other)).toEqual({
      status: "resolved",
      decision: "deny",
    });
    await aborted;

    respond(mock, submitRequest, {
      status: "applied",
      decision: "allow",
      revision: 2,
      resolvedAt: instant,
    });
    respond(mock, readRequest, { status: "denied" });
    respond(mock, listRequest, {
      status: "ok",
      snapshot: { ...scope, snapshotEpoch: "epoch", revision: 20, nextCursor: null, topics: [] },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_permission_resolved",
        payload: {
          requestId: address.sourceRequestId,
          agentId: address.targetAgentId,
          resolution: { behavior: "allow" },
        },
      }),
    );
    expect(client.getWorkspaceTopicPermissionResponseState(address)).toBeNull();
    const sent = mock.sent.length;
    await expect(
      client.respondToPermissionAndWait(address.targetAgentId, address.sourceRequestId, {
        behavior: "deny",
      }),
    ).rejects.toMatchObject({ code: "access_denied" });
    expect(mock.sent).toHaveLength(sent);

    const allowedRead = client.getWorkspaceTopicControlEvidence(evidence);
    respond(mock, parseSentFrame(mock.sent.at(-1)), { status: "unavailable" });
    await expect(allowedRead).resolves.toMatchObject({ result: { status: "unavailable" } });

    const nextRead = client.listWorkspaceTopicControl(scope);
    const invalidated = expect(nextRead).rejects.toMatchObject({ code: "access_denied" });
    emit("none");
    await invalidated;
    await expect(client.listWorkspaceTopicControl(scope)).rejects.toMatchObject({
      code: "access_denied",
    });

    emit("write");
    respond(mock, parseSentFrame(mock.sent.at(-1)), ack);
    const retry = client.respondToWorkspaceTopicPermission(approval);
    respond(mock, parseSentFrame(mock.sent.at(-1)), {
      status: "already_resolved",
      decision: "allow",
      revision: 2,
      resolvedAt: instant,
    });
    await expect(retry).resolves.toMatchObject({ result: { status: "already_resolved" } });
    expect(updates).toHaveBeenCalledTimes(2);

    const sentBeforeRelease = mock.sent.length;
    const release = observation.release();
    await vi.waitFor(() => expect(mock.sent).toHaveLength(sentBeforeRelease + 1));
    respond(mock, parseSentFrame(mock.sent.at(-1)), { ...ack, active: false });
    await release;
  });

  test("uses the direct entry's request lock after unmount and accepts its authoritative settlement", async () => {
    const { client, mock } = await connect();
    const seen = vi.fn();
    const unsubscribe = client.observeWorkspaceTopicPermissionResponse(address, seen);
    await client.respondToPermission(address.targetAgentId, address.sourceRequestId, {
      behavior: "deny",
    });
    unsubscribe();
    expect(client.getWorkspaceTopicPermissionResponseState(address)?.status).toBe("submitting");
    await expect(client.respondToWorkspaceTopicPermission(approval)).rejects.toMatchObject({
      code: "permission_response_in_progress",
    });
    expect(mock.sent).toHaveLength(1);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_permission_resolved",
        payload: {
          requestId: address.sourceRequestId,
          agentId: "different-specialist",
          resolution: { behavior: "allow" },
        },
      }),
    );
    expect(client.getWorkspaceTopicPermissionResponseState(address)?.status).toBe("submitting");
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent_permission_resolved",
        payload: {
          requestId: address.sourceRequestId,
          agentId: address.targetAgentId,
          resolution: { behavior: "deny" },
        },
      }),
    );
    expect(client.getWorkspaceTopicPermissionResponseState(address)).toEqual({
      status: "resolved",
      decision: "deny",
    });
    expect(seen).toHaveBeenCalledTimes(2);
  });

  test("protects an uncertain permission across both entrances and only replays the same topic action", async () => {
    const { client, mock } = await connect();
    const pending = client.respondToWorkspaceTopicPermission(approval);
    await expect(
      client.respondToPermissionAndWait(address.targetAgentId, address.sourceRequestId, {
        behavior: "deny",
      }),
    ).rejects.toMatchObject({
      code: "permission_response_in_progress",
    });
    const first = parseSentFrame(mock.sent[0]);
    respond(mock, first, { status: "unknown" });
    await pending;
    expect(client.getWorkspaceTopicPermissionResponseState(address)).toEqual({
      status: "unknown",
      clientMessageId: approval.clientMessageId,
    });
    await expect(
      client.respondToWorkspaceTopicPermission({ ...approval, actionId: "deny" }),
    ).rejects.toMatchObject({
      code: "permission_response_unknown",
    });
    const retry = client.respondToWorkspaceTopicPermission(approval);
    const second = parseSentFrame(mock.sent[1]);
    expect(second).toEqual({ ...first, requestId: expect.any(String) });
    expect(second.requestId).not.toBe(first.requestId);
    respond(mock, second, {
      status: "already_resolved",
      decision: "allow",
      revision: 2,
      resolvedAt: instant,
    });
    await retry;
    expect(client.getWorkspaceTopicPermissionResponseState(address)).toEqual({
      status: "resolved",
      decision: "allow",
    });
  });

  test("shares a definite direct rejection with the card and accepts a different published action", async () => {
    const { client, mock } = await connect();
    const seen = vi.fn();
    client.observeWorkspaceTopicPermissionResponse(address, seen);
    const direct = client.respondToPermissionAndWait(
      address.targetAgentId,
      address.sourceRequestId,
      { behavior: "allow" },
    );
    rejectPermission(mock, parseSentFrame(mock.sent[0]), "permission_response_rejected");
    await expect(direct).rejects.toMatchObject({ code: "permission_response_rejected" });
    expect(seen).toHaveBeenLastCalledWith({
      status: "rejected",
      error: expect.stringContaining("Provider did not accept that response"),
    });
    const retry = client.respondToWorkspaceTopicPermission({
      ...approval,
      clientMessageId: "deny-b",
      actionId: "deny",
    });
    const request = parseSentFrame(mock.sent[1]);
    expect(request).toMatchObject({ actionId: "deny" });
    respond(mock, request, {
      status: "applied",
      decision: "deny",
      revision: 2,
      resolvedAt: instant,
    });
    await retry;
    expect(seen).toHaveBeenLastCalledWith({ status: "resolved", decision: "deny" });
  });

  test("settles an explicitly expired request at both entrances", async () => {
    const { client, mock } = await connect();
    const pending = client.respondToWorkspaceTopicPermission(approval);
    rejectPermission(mock, parseSentFrame(mock.sent[0]), "permission_response_expired");
    await expect(pending).rejects.toMatchObject({ code: "permission_response_expired" });
    expect(client.getWorkspaceTopicPermissionResponseState(address)).toEqual({ status: "expired" });
    await expect(
      client.respondToPermissionAndWait(address.targetAgentId, address.sourceRequestId, {
        behavior: "deny",
      }),
    ).rejects.toMatchObject({ code: "permission_response_expired" });
    expect(mock.sent).toHaveLength(1);
  });
});

describe("provider failover SDK", () => {
  const sampleStatus = {
    enabled: true,
    windowMs: 3_600_000,
    manualOverride: {
      enabled: false,
      active: false,
      scope: "main_control_dispatches" as const,
      target: { kind: "profile" as const, profileId: "profile-fallback-1" },
      updatedAt: "2026-12-10T12:00:00.000Z",
    },
    circuits: [
      {
        key: "route:rule-codex-fast",
        scope: "route" as const,
        provider: "codex",
        model: "gpt-5.4",
        serviceTier: "fast",
        ruleId: "rule-codex-fast",
        state: "OPEN" as const,
        score: 5,
        threshold: 5,
        eventCount: 5,
        reconnectCount: 3,
        lastEventAt: "2026-12-10T12:00:00.000Z",
        openedAt: "2026-12-10T12:00:00.000Z",
        cooldownUntil: "2026-12-10T12:30:00.000Z",
        escalationCount: 1,
        activeTarget: {
          kind: "model" as const,
          provider: "claude",
          model: "claude-sonnet-4-5",
          thinkingOptionId: "high",
        },
      },
    ],
    affectedAgents: [
      {
        agentId: "agent-1",
        trigger: "auto_failover" as const,
        phase: "switched" as const,
        switchedAt: "2026-12-10T12:00:00.000Z",
        from: { provider: "codex", model: "gpt-5.4", serviceTier: "fast" },
        to: { provider: "claude", model: "claude-sonnet-4-5", thinkingOptionId: "high" },
        ruleId: "rule-codex-fast",
        circuitKey: "route:rule-codex-fast",
        reasonCode: "circuit_open",
      },
    ],
    updatedAt: "2026-12-10T12:00:00.000Z",
  };

  async function connectFailoverClient(features: Record<string, boolean>) {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "provider-failover-test",
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({ features });
    await connected;
    transport.sent.length = 0;
    return { client, transport };
  }

  test("gates failover RPCs and event subscriptions on server_info.features.providerFailover", async () => {
    const { client, transport } = await connectFailoverClient({ ownedSubscriptions: true });
    expect(client.supportsProviderFailover()).toBe(false);

    await expect(client.getProviderFailoverStatus()).rejects.toThrow("Update the host");
    await expect(client.resetProviderFailoverCircuit()).rejects.toThrow("Update the host");
    await expect(
      client.setProviderFailoverManualOverride({
        enabled: true,
        target: { kind: "profile", profileId: "profile-fallback-1" },
      }),
    ).rejects.toThrow("Update the host");
    await expect(client.clearProviderFailoverManualOverride()).rejects.toThrow("Update the host");
    expect(() => client.observeProviderFailoverStatus()).toThrow("Update the host");

    const unsubscribe = client.onProviderFailoverStatusChanged(() => {});
    await Promise.resolve();
    unsubscribe();

    expect(transport.sent).toHaveLength(0);
  });

  test("gets failover status, resets circuits with explicit scope/manual-override opt-in, and updates manual override", async () => {
    const { client, transport } = await connectFailoverClient({
      providerFailover: true,
      ownedSubscriptions: true,
    });
    expect(client.supportsProviderFailover()).toBe(true);

    const statusPromise = client.getProviderFailoverStatus({ requestId: "pf-get-1" });
    expect(parseSentFrame(transport.sent.at(-1))).toEqual({
      type: "provider.failover.get_status.request",
      requestId: "pf-get-1",
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.get_status.response",
        payload: { requestId: "pf-get-1", status: sampleStatus, error: null },
      }),
    );
    expect(await statusPromise).toEqual(sampleStatus);

    // Default reset_circuit omits clearManualOverride so it resets circuits independently.
    const defaultResetPromise = client.resetProviderFailoverCircuit({
      scope: "route",
      key: "route:rule-codex-fast",
      requestId: "pf-reset-1",
    });
    const defaultResetWire = parseSentFrame(transport.sent.at(-1));
    expect(defaultResetWire).toEqual({
      type: "provider.failover.reset_circuit.request",
      requestId: "pf-reset-1",
      scope: "route",
      key: "route:rule-codex-fast",
    });
    expect(defaultResetWire).not.toHaveProperty("clearManualOverride");
    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.reset_circuit.response",
        payload: {
          requestId: "pf-reset-1",
          resetKeys: ["route:rule-codex-fast"],
          status: { ...sampleStatus, circuits: [] },
          error: null,
        },
      }),
    );
    expect(await defaultResetPromise).toEqual({
      resetKeys: ["route:rule-codex-fast"],
      status: { ...sampleStatus, circuits: [] },
    });

    // Explicit combined opt-in passes clearManualOverride: true.
    const combinedResetPromise = client.resetProviderFailoverCircuit({
      scope: "all",
      clearManualOverride: true,
      requestId: "pf-reset-2",
    });
    expect(parseSentFrame(transport.sent.at(-1))).toEqual({
      type: "provider.failover.reset_circuit.request",
      requestId: "pf-reset-2",
      scope: "all",
      clearManualOverride: true,
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.reset_circuit.response",
        payload: {
          requestId: "pf-reset-2",
          resetKeys: ["route:rule-codex-fast"],
          status: { ...sampleStatus, circuits: [] },
          error: null,
        },
      }),
    );
    await combinedResetPromise;

    // Set manual override target & enable.
    const activeManualStatus = {
      ...sampleStatus,
      manualOverride: {
        enabled: true,
        active: true,
        scope: "all" as const,
        target: { kind: "model" as const, provider: "claude", model: "claude-sonnet-4-5" },
        updatedAt: "2026-12-10T12:05:00.000Z",
      },
    };
    const enablePromise = client.setProviderFailoverManualOverride({
      enabled: true,
      scope: "all",
      target: { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
      requestId: "pf-override-1",
    });
    expect(parseSentFrame(transport.sent.at(-1))).toEqual({
      type: "provider.failover.set_manual_override.request",
      requestId: "pf-override-1",
      enabled: true,
      scope: "all",
      target: { kind: "model", provider: "claude", model: "claude-sonnet-4-5" },
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: "pf-override-1",
          manualOverride: activeManualStatus.manualOverride,
          status: activeManualStatus,
          error: null,
        },
      }),
    );
    expect(await enablePromise).toEqual({
      manualOverride: activeManualStatus.manualOverride,
      status: activeManualStatus,
    });

    // Clear manual override disables it while omitting target so the stored target is preserved.
    const clearPromise = client.clearProviderFailoverManualOverride({ requestId: "pf-override-2" });
    const clearWire = parseSentFrame(transport.sent.at(-1));
    expect(clearWire).toEqual({
      type: "provider.failover.set_manual_override.request",
      requestId: "pf-override-2",
      enabled: false,
    });
    expect(clearWire).not.toHaveProperty("target");
    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: "pf-override-2",
          manualOverride: sampleStatus.manualOverride,
          status: sampleStatus,
          error: null,
        },
      }),
    );
    expect(await clearPromise).toEqual({
      manualOverride: sampleStatus.manualOverride,
      status: sampleStatus,
    });

    // Explicitly clearing target sends target: null.
    const nullTargetPromise = client.setProviderFailoverManualOverride({
      enabled: false,
      target: null,
      requestId: "pf-override-3",
    });
    expect(parseSentFrame(transport.sent.at(-1))).toEqual({
      type: "provider.failover.set_manual_override.request",
      requestId: "pf-override-3",
      enabled: false,
      target: null,
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.set_manual_override.response",
        payload: {
          requestId: "pf-override-3",
          manualOverride: { ...sampleStatus.manualOverride, target: null },
          status: {
            ...sampleStatus,
            manualOverride: { ...sampleStatus.manualOverride, target: null },
          },
          error: null,
        },
      }),
    );
    expect((await nullTargetPromise).manualOverride.target).toBeNull();
  });

  test("subscribes to provider.failover.status_changed via explicit event subscription and releases on unsubscribe", async () => {
    const { client, transport } = await connectFailoverClient({
      providerFailover: true,
      ownedSubscriptions: true,
    });

    const received: unknown[] = [];
    const unsubscribe = client.onProviderFailoverStatusChanged((status) => {
      received.push(status);
    });

    const subRequest = parseSentFrame(transport.sent.at(-1));
    expect(subRequest).toMatchObject({
      type: "session.events.set_subscription.request",
      events: ["provider.failover.status_changed"],
    });

    transport.triggerMessage(
      wrapSessionMessage({
        type: "session.events.set_subscription.response",
        payload: { requestId: subRequest.requestId, subscriptionId: "sub-failover-1" },
      }),
    );

    transport.triggerMessage(
      wrapSessionMessage({
        type: "provider.failover.status_changed",
        payload: { subscriptionId: "sub-failover-1", status: sampleStatus },
      }),
    );
    expect(received).toEqual([sampleStatus]);

    unsubscribe();
    await vi.waitFor(() => {
      expect(parseSentFrame(transport.sent.at(-1))).toMatchObject({
        type: "subscription.release.request",
        subscriptionId: "sub-failover-1",
      });
    });
  });

  test("preserves getDaemonConfig and patchDaemonConfig for agents.failover updates", async () => {
    const { client, transport } = await connectFailoverClient({
      providerFailover: true,
      ownedSubscriptions: true,
    });

    const failover = {
      enabled: true,
      windowMs: 3_600_000,
      tripThreshold: 5,
      manualOverride: {
        enabled: true,
        scope: "main_control_dispatches" as const,
        target: { kind: "profile" as const, profileId: "profile-fallback-1" },
      },
    };

    const patchPromise = client.patchDaemonConfig({ failover }, "cfg-failover-1");
    expect(parseSentFrame(transport.sent.at(-1))).toEqual({
      type: "set_daemon_config_request",
      requestId: "cfg-failover-1",
      config: { failover },
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "set_daemon_config_response",
        payload: {
          requestId: "cfg-failover-1",
          config: {
            mcp: { injectIntoAgents: true },
            failover,
          },
        },
      }),
    );
    const updated = await patchPromise;
    expect(updated.config.failover).toEqual(failover);
  });
});

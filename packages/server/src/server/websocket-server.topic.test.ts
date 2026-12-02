import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { FileTransferOpcode } from "@getpaseo/protocol/binary-frames/index";
import type { TopicControlEvidenceRef } from "@getpaseo/protocol/topic-control";
import {
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  WSOutboundMessageSchema,
  type SessionOutboundMessage,
  type WorkspaceCreateRequest,
} from "@getpaseo/protocol/messages";
import { expect, test, vi, type TestContext } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { WebSocket, type RawData } from "ws";
import type { AgentPromptInput, AgentStreamEvent, SteerResult } from "./agent/agent-sdk-types.js";
import { AgentManager } from "./agent/agent-manager.js";
import { ensureAgentLoaded } from "./agent/agent-loading.js";
import { QueuedPromptLoadError, startAgentRun } from "./agent/agent-prompt.js";
import { createJsonFinishSubscriptionStore } from "./agent/finish-subscriptions/index.js";
import {
  REMOTE_HIERARCHY_DEPTH_LABEL,
  TASK_ID_LABEL,
  TOPIC_ROOT_MESSAGE_ID_LABEL,
} from "./agent/hierarchy-policy.js";
import { autopilotGateId, classifyAutopilotBlocker } from "./agent/main-control-autopilot.js";
import { mapClaudeRunningToolCall } from "./agent/providers/claude/tool-call-mapper.js";
import { WorkspaceTaskLedgerStore } from "./agent/task-ledger/index.js";
import { parentReportDispatchSchema } from "./agent/tools/topic-delegation.js";
import * as durableEvidence from "./durable-items/evidence.js";
import { openDurableItemStore } from "./durable-items/requests.js";
import { resetInMemoryPeerDispatchStateForTest } from "./agent/agent-messages/envelope.js";
import { AgentRequestOutcomeUnknownError, MessageReceipts } from "./message-receipts/index.js";
import { Session } from "./session.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { TopicThreadStore } from "./topic-threads/store.js";
import { FileUploadStore } from "./file-upload/index.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { FileBackedWorkspaceRegistry } from "./workspace-registry.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import { TopicControlStore } from "./topic-control/store.js";
import { TopicControlService } from "./topic-control/service.js";

const LEGACY_CLIENT = "topic-tests-legacy";
const CURRENT_CLIENT = "topic-tests-current";
const CURRENT_APP_VERSION = "0.18.0";
const TEST_TIMEOUT = 25_000;

type Response<T extends SessionOutboundMessage["type"]> = Extract<
  SessionOutboundMessage,
  { type: T }
>;

test(
  "keeps image-only topic questions and replies readable from a cold WebSocket timeline",
  async (context) => {
    const onStartTurn = vi.fn();
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({ onStartTurn }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Topic image upload",
        topic: { summary: "Topic image upload" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const mainAgentId = workspace.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    const mimeType = "image/png";
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const bytes = Buffer.from(data, "base64");
    const rootMessageId = randomUUID();
    const root = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        messageId: rootMessageId,
        text: "",
        images: [{ data, mimeType }],
      },
      "send_agent_message_response",
    );
    expect(root.payload.accepted).toBe(true);
    await vi.waitFor(() =>
      expect(daemon.daemon.agentManager.hasInFlightRun(mainAgentId)).toBe(false),
    );

    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      clientId: "topic-image-upload",
      appVersion: CURRENT_APP_VERSION,
    });
    context.onTestFinished(() => client.close());
    await client.connect();
    const uploaded = await client.uploadFile({
      fileName: "build-output.png",
      mimeType,
      bytes,
    });
    if (!uploaded.file) throw new Error(uploaded.error ?? "Expected a completed upload");
    const followupId = randomUUID();
    const address = {
      workspaceId: workspace.workspace.id,
      mainAgentId,
      topicKey: `msg:${rootMessageId}`,
    };
    await expect(
      client.replyWorkspaceTopic({
        ...address,
        rootMessageId,
        clientMessageId: followupId,
        text: " ",
        attachments: [uploaded.file],
      }),
    ).resolves.toMatchObject({ entry: { text: " " }, error: null });
    await vi.waitFor(() => {
      expect(onStartTurn).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining(`root-message-id="${rootMessageId}"`),
          }),
          { type: "image", data, mimeType },
        ]),
        expect.anything(),
        expect.objectContaining({ clientMessageId: followupId }),
      );
    });
    await vi.waitFor(async () => {
      const list = await client.listWorkspaceTopicEntries(address);
      expect(list.entries[0]?.status).toBe("completed");
    });
    await daemon.daemon.agentManager.closeAgent(mainAgentId);
    await client.close();
    const cold = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      clientId: "topic-image-cold",
      appVersion: CURRENT_APP_VERSION,
    });
    context.onTestFinished(() => cold.close());
    await cold.connect();

    const list = await cold.listWorkspaceTopicEntries(address);
    const rootImage = list.anchors[0]?.imageAttachments?.[0];
    const { id, fileName, size } = uploaded.file;
    const replyImage = { id, fileName, mimeType, size };
    expect(rootImage).toEqual({
      id: expect.stringMatching(/^upload_/),
      fileName: "image.png",
      mimeType,
      size: bytes.length,
    });
    expect(list.entries[0]?.imageAttachments).toEqual([replyImage]);
    expect(JSON.stringify(list)).not.toContain(daemon.paseoHome);
    expect(JSON.stringify(list)).not.toContain('"delivery"');

    const timeline = await cold.fetchAgentTimeline(mainAgentId, { direction: "tail" });
    expect(timeline.entries.map(({ item }) => item)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "user_message",
          messageId: rootMessageId,
          imageAttachments: [rootImage],
        }),
        expect.objectContaining({
          type: "user_message",
          messageId: followupId,
          imageAttachments: [replyImage],
        }),
      ]),
    );
    for (const reference of [rootImage!, replyImage]) {
      const path = `paseo-attachment:${reference.id}`;
      const file = await cold.readFile(daemon.staticDir, path);
      expect(file).toMatchObject({
        kind: "image",
        mime: mimeType,
        path,
        bytes: new Uint8Array(bytes),
      });
    }
    const foreignImage = await new FileUploadStore({
      paseoHome: daemon.paseoHome,
    }).persistMessageImage({
      owner: "different-principal",
      bytes,
      mimeType,
    });
    await expect(
      cold.readFile(daemon.staticDir, `paseo-attachment:${foreignImage.id}`),
    ).rejects.toThrow("Image attachment is unavailable.");
    const reset = await request(
      socket,
      { type: "agent.session.reset.request", agentId: mainAgentId, clearVisibleTimeline: true },
      "agent.session.reset.response",
    );
    expect(reset.payload.accepted).toBe(true);
    const refreshed = await cold.listWorkspaceTopicEntries(address);
    expect(refreshed.anchors[0]?.imageAttachments).toEqual([rootImage]);
    expect(refreshed.entries[0]?.imageAttachments).toEqual([replyImage]);
  },
  TEST_TIMEOUT,
);

test.for(["disconnect", "revoke and restore"] as const)(
  "does not publish an attachment if its upload authorization changes at registration (%s)",
  async (condition, context) => {
    const daemon = await startDaemon(context);
    const connect = async (clientId: string) => {
      const client = new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        clientId,
        appVersion: CURRENT_APP_VERSION,
      });
      context.onTestFinished(() => client.close());
      await client.connect();
      return client;
    };
    const client = await connect("pending-attachment");
    const peer = await connect("independent-attachment");
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const requestId = randomUUID();
    let route: { session: Session; source: object } | undefined;
    const handleBinary = Session.prototype.handleBinaryFrame;
    const clearSource = Session.prototype.clearAgentTimelineSubscription;
    const frames = vi
      .spyOn(Session.prototype, "handleBinaryFrame")
      .mockImplementation(async function (this: Session, frame, from) {
        if (
          frame.kind !== "file_transfer" ||
          frame.frame.opcode !== FileTransferOpcode.FileEnd ||
          frame.frame.requestId !== requestId
        )
          return handleBinary.call(this, frame, from);
        route = { session: this, source: from };
        try {
          await handleBinary.call(this, frame, from);
        } finally {
          finished.resolve();
        }
      });
    const closes = vi
      .spyOn(Session.prototype, "clearAgentTimelineSubscription")
      .mockImplementation(function (this: Session, from) {
        clearSource.call(this, from);
        if (this === route?.session && from === route.source) disconnected.resolve();
      });
    const writeRegistration = fs.writeFile;
    const receiptsDir = join(daemon.paseoHome, "upload-receipts");
    const uploadsDir = join(daemon.paseoHome, "uploads");
    const hold = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      await writeRegistration(...args);
      if (dirname(String(args[0])) !== receiptsDir || !String(args[1]).includes("pending.txt"))
        return;
      ready.resolve();
      await release.promise;
    });
    try {
      const upload = {
        fileName: "pending.txt",
        mimeType: "text/plain",
        bytes: Buffer.from("attachment"),
      };
      const pending = client.uploadFile({ ...upload, requestId }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      await Promise.race([
        ready.promise,
        pending.then(() => {
          throw new Error("Upload finished before preparing the registration");
        }),
      ]);
      if (!route) throw new Error("Upload did not enter the session's file transfer handler");
      const [pendingId] = await readdir(uploadsDir);
      expect(pendingId).toBeDefined();
      const independent = await peer.uploadFile({ ...upload, fileName: "independent.txt" });
      expect(independent.file?.id).toBeDefined();

      if (condition === "disconnect") {
        await client.close();
        await disconnected.promise;
      } else {
        const { session: sender } = route;
        const permissions = sender.getPermissions();
        expect(permissions).toContain("workspace.write");
        sender.setPermissions(permissions.filter((permission) => permission !== "workspace.write"));
        sender.setPermissions(permissions);
      }
      release.resolve();
      await finished.promise;
      if (condition === "disconnect") {
        expect(await pending).toHaveProperty("error");
      } else {
        expect(await pending).toMatchObject({
          result: { file: null, error: expect.stringContaining("Workspace write access changed") },
        });
      }
      expect(await readdir(uploadsDir)).toEqual([independent.file!.id]);
      expect(await readdir(receiptsDir)).toEqual([independent.file!.id + ".json"]);
      expect(await readFile(independent.file!.path)).toEqual(upload.bytes);
    } finally {
      release.resolve();
      frames.mockRestore();
      closes.mockRestore();
      hold.mockRestore();
    }
  },
  TEST_TIMEOUT,
);

test(
  "rejects an old blocking question version over WebSocket without starting Main Control",
  async (context) => {
    const start = vi.fn();
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({ onStartTurn: start }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Blocking question",
        topic: { summary: "Blocking question" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const mainAgentId = topic.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    const workspaceId = topic.workspace.id;
    const taskId = "blocked-task";
    const blockingQuestion = "Which day?";
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const first = await ledger.upsert(workspaceId, {
      taskId,
      title: "Pick a date",
      status: "awaiting_decision",
      blockingQuestion,
    });
    await ledger.syncFromTurnOutcome(workspaceId, taskId, { blockingQuestion });
    const [current] = await ledger.list(workspaceId);
    expect(current?.decisionRef?.requestId).toEqual(expect.any(String));
    expect(current?.blockingQuestionGeneration).not.toBe(first.blockingQuestionGeneration);
    const result = await request(
      socket,
      {
        type: "workspace.topic.decide.request",
        workspaceId,
        mainAgentId,
        topicKey: `task:${taskId}`,
        taskId,
        resolutionKind: "task_blocking_question",
        expectedBlockingQuestionGeneration: first.blockingQuestionGeneration,
        clientMessageId: randomUUID(),
        note: "Friday",
      },
      "workspace.topic.decide.response",
    );
    expect(result.payload).toMatchObject({
      accepted: false,
      errorCode: "stale_blocking_question",
      task: {
        blockingQuestion,
        blockingQuestionGeneration: current?.blockingQuestionGeneration,
      },
      routedTo: "none",
      entry: null,
    });
    expect(await ledger.list(workspaceId)).toEqual([current]);
    expect(await new TopicThreadStore(daemon.paseoHome).list({ workspaceId, mainAgentId })).toEqual(
      [],
    );
    expect(start).not.toHaveBeenCalled();
  },
  TEST_TIMEOUT,
);

for (const closed of [false, true]) {
  test(
    `preserves legacy topic questions through WebSocket reset (closed=${closed})`,
    async (context) => {
      const daemon = await startDaemon(context);
      const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
        [CLIENT_CAPS.workspaceButlerV1]: true,
      });
      const topic = await createWorkspace(
        socket,
        directoryWorkspace(daemon, {
          title: "Legacy topic history",
          topic: { summary: "Legacy topic history" },
          mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
        }),
      );
      const agentId = topic.mainAgent?.id;
      if (!agentId) throw new Error("Expected a Main Control agent");
      const workspaceId = topic.workspace.id;
      const scope = { workspaceId, mainAgentId: agentId };
      const manager = daemon.daemon.agentManager;
      await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: daemon.daemon.agentStorage,
        logger: createTestLogger(),
      });
      const boundRoot = randomUUID();
      const boundProviderId = randomUUID();
      const unboundRoot = randomUUID();
      const followupId = randomUUID();
      await manager.appendTimelineItem(agentId, {
        type: "user_message",
        text: "Original bound question",
        messageId: boundProviderId,
        clientMessageId: boundRoot,
      });
      await manager.appendTimelineItem(agentId, {
        type: "user_message",
        text: "Original unbound question",
        messageId: unboundRoot,
      });
      await manager.appendTimelineItem(agentId, {
        type: "user_message",
        text: "Follow-up already on the topic",
        messageId: followupId,
      });
      const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
      await ledger.upsert(workspaceId, {
        taskId: "historic",
        rootMessageId: boundRoot,
        title: "Task title",
        leadAgentId: "lead",
      });
      if (closed) await manager.closeAgent(agentId);
      const list = async () =>
        (
          await request(
            socket,
            { type: "workspace.topic.list_entries.request", ...scope },
            "workspace.topic.list_entries.response",
          )
        ).payload;
      const reset = async () =>
        (
          await request(
            socket,
            { type: "agent.session.reset.request", agentId, clearVisibleTimeline: true },
            "agent.session.reset.response",
          )
        ).payload;
      const visibleRootIds = async () =>
        (closed
          ? (
              await manager.readStoredTimeline((await daemon.daemon.agentStorage.get(agentId))!, {
                limit: 0,
              })
            ).rows
          : manager.fetchTimeline(agentId, { limit: 0 }).rows
        ).flatMap(({ item }) => (item.type === "user_message" ? [item.messageId] : []));
      expect((await list()).anchors).toEqual([]);
      expect(await visibleRootIds()).toEqual([boundProviderId, unboundRoot, followupId]);

      const path = join(daemon.paseoHome, "topic-threads", `${workspaceId}.json`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "{invalid");
      expect(await reset()).toMatchObject({ accepted: false });
      expect(await visibleRootIds()).toEqual([boundProviderId, unboundRoot, followupId]);
      await rm(path);

      const followup = await new TopicThreadStore(daemon.paseoHome).begin({
        ...scope,
        topicKey: `msg:${boundRoot}`,
        rootMessageId: boundRoot,
        routedAgentId: agentId,
        sourceMessageId: followupId,
        text: "Follow-up already on the topic",
      });
      followup.release?.();

      const deletion = vi
        .spyOn(manager, "deleteCommittedTimeline")
        .mockRejectedValueOnce(new Error("Timeline delete failed"));
      try {
        expect(await reset()).toMatchObject({ accepted: false, error: "Timeline delete failed" });
        expect(await visibleRootIds()).toEqual([boundProviderId, unboundRoot, followupId]);
      } finally {
        deletion.mockRestore();
      }
      const anchors = (await list()).anchors;
      expect(anchors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            topicKey: "task:historic",
            rootMessageId: boundRoot,
            rootPromptText: "Original bound question",
            title: "Task title",
            leadAgentId: "lead",
          }),
          expect.objectContaining({
            topicKey: `msg:${unboundRoot}`,
            rootMessageId: unboundRoot,
            rootPromptText: "Original unbound question",
          }),
        ]),
      );
      expect(anchors).toHaveLength(2);
      expect(await reset()).toMatchObject({ accepted: true, error: null });
      expect(await visibleRootIds()).toEqual([]);
      expect(await list()).toMatchObject({
        anchors,
        entries: [{ topicKey: "task:historic", sourceMessageId: followupId }],
      });
    },
    TEST_TIMEOUT,
  );
}

test(
  "preserves legacy topics before conversation rewind removes their visible messages",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Rewindable topic",
        topic: { summary: "Rewindable topic" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const agentId = topic.mainAgent?.id;
    if (!agentId) throw new Error("Expected a Main Control agent");
    const workspaceId = topic.workspace.id;
    const manager = daemon.daemon.agentManager;
    await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: daemon.daemon.agentStorage,
      logger: createTestLogger(),
    });
    const session = manager.getAgent(agentId)?.session;
    if (!session) throw new Error("Expected an interactive provider session");
    session.capabilities.supportsRewindConversation = true;
    session.revertConversation = vi.fn(async () => {});
    vi.spyOn(session, "streamHistory").mockImplementation(async function* () {});
    const root = randomUUID();
    await manager.appendTimelineItem(agentId, {
      type: "user_message",
      text: "A question that predates topic anchors",
      messageId: root,
    });
    const rewind = async () =>
      (
        await request(
          socket,
          {
            type: "agent.rewind.request",
            agentId,
            messageId: root,
            mode: "conversation",
          },
          "agent.rewind.response",
        )
      ).payload;
    const path = join(daemon.paseoHome, "topic-threads", `${workspaceId}.json`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{invalid");
    expect(await rewind()).toMatchObject({ ok: false });
    expect(session.revertConversation).not.toHaveBeenCalled();
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ messageId: root }),
    );
    await rm(path);
    expect(await rewind()).toMatchObject({ ok: true });
    expect(session.revertConversation).toHaveBeenCalledTimes(1);
    expect(manager.getTimeline(agentId)).not.toContainEqual(
      expect.objectContaining({ messageId: root }),
    );
    expect(
      (
        await new TopicThreadStore(daemon.paseoHome).listWithAnchors({
          workspaceId,
          mainAgentId: agentId,
        })
      ).anchors,
    ).toMatchObject([
      {
        topicKey: `msg:${root}`,
        rootMessageId: root,
        rootPromptText: "A question that predates topic anchors",
      },
    ]);
  },
  TEST_TIMEOUT,
);

function send(socket: WebSocket, message: object): void {
  socket.send(JSON.stringify({ type: "session", message }));
}

function waitForSession<T>(
  socket: WebSocket,
  description: string,
  select: (message: SessionOutboundMessage) => T | undefined,
  timeoutMs = 6_000,
): Promise<T> {
  return waitForJsonFrame(
    socket,
    description,
    (frame) => {
      const parsed = WSOutboundMessageSchema.safeParse(frame);
      if (parsed.success && parsed.data.type === "session") return select(parsed.data.message);
    },
    timeoutMs,
  );
}

function waitForJsonFrame<T>(
  socket: WebSocket,
  description: string,
  select: (frame: ReturnType<typeof JSON.parse>) => T | undefined,
  timeoutMs = 6_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${description}`));
    }, timeoutMs);
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const selected = select(JSON.parse(data.toString()));
      if (selected === undefined) return;
      cleanup();
      resolve(selected);
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`WebSocket closed while waiting for ${description}`));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
  });
}

function request<T extends SessionOutboundMessage["type"]>(
  socket: WebSocket,
  message: { type: string; requestId?: string } & Record<string, unknown>,
  responseType: T,
): Promise<Response<T>> {
  const requestId = message.requestId ?? randomUUID();
  const response = waitForSession<Response<T> | Response<"rpc_error">>(
    socket,
    `${responseType} for ${message.type}`,
    (candidate) => {
      if (!("payload" in candidate)) return;
      const { payload } = candidate;
      if (!payload || typeof payload !== "object" || !("requestId" in payload)) return;
      if (payload.requestId !== requestId) return;
      if (candidate.type === responseType) return candidate as Response<T>;
      if (candidate.type === "rpc_error") return candidate;
    },
  ).then((candidate) => {
    if (candidate.type !== responseType) {
      throw new Error(
        `Unexpected RPC error for ${message.type}: ${JSON.stringify(candidate.payload)}`,
      );
    }
    return candidate as Response<T>;
  });
  send(socket, { ...message, requestId });
  return response;
}

async function startDaemon(
  context: TestContext,
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
) {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false, ...options });
  const sockets = new Set<WebSocket>();
  context.onTestFinished(async () => {
    for (const socket of sockets) socket.terminate();
    await daemon.close();
  });
  return {
    ...daemon,
    async connect(clientId: string, appVersion?: string, capabilities?: Record<string, boolean>) {
      const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      await once(socket, "open");
      const info = waitForSession(socket, "server_info", (message) =>
        message.type === "status" && message.payload.status === "server_info"
          ? message.payload
          : undefined,
      );
      socket.send(
        JSON.stringify({
          type: "hello",
          clientId,
          clientType: "browser",
          protocolVersion: 1,
          ...(appVersion ? { appVersion } : {}),
          ...(capabilities ? { capabilities } : {}),
        }),
      );
      return { socket, info: await info };
    },
  };
}

function directoryWorkspace(
  daemon: TestPaseoDaemon,
  options: Omit<WorkspaceCreateRequest, "type" | "source" | "requestId"> = {},
): WorkspaceCreateRequest {
  return {
    type: "workspace.create.request",
    requestId: randomUUID(),
    source: { kind: "directory", path: daemon.staticDir },
    ...options,
  };
}

async function createWorkspace(socket: WebSocket, input: WorkspaceCreateRequest) {
  const { payload } = await request(socket, input, "workspace.create.response");
  expect(payload.error).toBeNull();
  if (!payload.workspace) throw new Error("The daemon returned no workspace");
  return { ...payload, workspace: payload.workspace };
}

async function fetchDirectory(socket: WebSocket) {
  const { payload } = await request(
    socket,
    { type: "fetch_workspaces_request" },
    "fetch_workspaces_response",
  );
  return payload.entries;
}

async function openInteractiveAgent(socket: WebSocket, agentId: string): Promise<void> {
  const requestId = randomUUID();
  const refreshed = waitForSession(socket, "agent_refreshed", (event) =>
    event.type === "status" &&
    event.payload.status === "agent_refreshed" &&
    event.payload.requestId === requestId
      ? event.payload
      : undefined,
  );
  send(socket, { type: "refresh_agent_request", agentId, requestId });
  await refreshed;
}

async function connectTopicTaskTools(
  context: TestContext,
  daemon: TestPaseoDaemon,
  mainAgentId: string,
) {
  await ensureAgentLoaded(mainAgentId, {
    agentManager: daemon.daemon.agentManager,
    agentStorage: daemon.daemon.agentStorage,
    logger: createTestLogger(),
  });
  const tools = new Client({ name: "topic-task-verification", version: "1" });
  context.onTestFinished(() => tools.close());
  await tools.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${mainAgentId}`),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${daemon.daemon.agentManager.getMcpAuthToken(mainAgentId)}`,
          },
        },
      },
    ),
  );
  return tools;
}

async function createEmptySideChat(
  daemon: Awaited<ReturnType<typeof startDaemon>>,
  socket: WebSocket,
) {
  const config = { provider: "codex", cwd: daemon.staticDir };
  const { mainAgent, workspace } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, { mainAgent: { config } }),
  );
  if (!mainAgent) throw new Error("Expected a main control agent");
  await openInteractiveAgent(socket, mainAgent.id);
  const manager = daemon.daemon.agentManager;
  await manager.appendTimelineItem(mainAgent.id, {
    type: "user_message",
    text: "Fork from this turn",
  });
  const timeline = manager.fetchTimeline(mainAgent.id);
  const { payload } = await request(
    socket,
    {
      type: "agent.create.request",
      config,
      workspaceId: workspace.id,
      sideChatFromAgentId: mainAgent.id,
      forkFrom: {
        sourceAgentId: mainAgent.id,
        boundaryCursor: { epoch: timeline.epoch, seq: 1 },
      },
    },
    "agent.create.response",
  );
  expect(payload.error).toBeNull();
  const side = payload.agent;
  if (!side) throw new Error("Expected a side chat");
  return side;
}

test(
  "an empty side chat can be discarded in the same daemon after a delete write fails",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const side = await createEmptySideChat(daemon, socket);
    const storage = daemon.daemon.agentStorage;
    const prefix = await storage.timelinePrefixes.load(side.id);
    expect(prefix?.rows).toHaveLength(1);
    const digest = createHash("sha256").update(side.id).digest("hex");
    const intentPath = join(daemon.paseoHome, "agents", `.delete-${digest}.intent`);
    await mkdir(intentPath);
    const discard = { type: "delete_agent_request", agentId: side.id, onlyIfEmptySideChat: true };
    expect((await request(socket, discard, "rpc_error")).payload.code).toBe("agent_delete_failed");
    expect(await storage.timelinePrefixes.load(side.id)).toEqual(prefix);
    await rm(intentPath, { recursive: true });
    const record = await storage.get(side.id);
    if (!record) throw new Error("The side chat snapshot was lost");
    await storage.setTitle(side.id, "Still available");
    expect((await storage.get(side.id))?.title).toBe("Still available");
    expect((await request(socket, discard, "agent_deleted")).payload.agentId).toBe(side.id);
    await storage.upsert(record);
    expect(await storage.get(side.id)).toBeNull();
    expect(await storage.timelinePrefixes.load(side.id)).toBeNull();
    expect(await storage.hasDeletedAgent(side.id)).toBe(true);
  },
  TEST_TIMEOUT,
);

test(
  "a side chat archive protects its snapshot from a later discard after an unreadable delete",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const side = await createEmptySideChat(daemon, socket);
    const storage = daemon.daemon.agentStorage;
    const prefix = await storage.timelinePrefixes.load(side.id);
    expect(prefix?.rows).toHaveLength(1);
    const isSnapshot = (file: unknown) =>
      typeof file === "string" && basename(file) === `${side.id}.json`;
    const inaccessible = Object.assign(new Error("Snapshot temporarily inaccessible"), {
      code: "EACCES",
    });
    const originalUnlink = fs.unlink;
    const originalRead = fs.readFile;
    const unlink = vi
      .spyOn(fs, "unlink")
      .mockImplementation((...args) =>
        isSnapshot(args[0]) ? Promise.reject(inaccessible) : originalUnlink(...args),
      );
    const read = vi
      .spyOn(fs, "readFile")
      .mockImplementation((...args) =>
        isSnapshot(args[0]) ? Promise.reject(inaccessible) : originalRead(...args),
      );
    const discard = { type: "delete_agent_request", agentId: side.id, onlyIfEmptySideChat: true };
    const archive = {
      type: "archive_agent_request",
      agentId: side.id,
      explicitSideChatArchive: true,
    };
    const update = { type: "update_agent_request", agentId: side.id, labels: { color: "blue" } };
    try {
      expect((await request(socket, discard, "rpc_error")).payload.code).toBe(
        "agent_delete_failed",
      );
      expect((await request(socket, archive, "rpc_error")).payload.error).toContain(
        "Refresh and retry",
      );
      expect((await request(socket, update, "update_agent_response")).payload.accepted).toBe(false);
      expect((await storage.get(side.id))?.labels.color).toBeUndefined();
    } finally {
      read.mockRestore();
      unlink.mockRestore();
    }

    const { payload } = await request(socket, archive, "agent_archived");
    expect((await request(socket, update, "update_agent_response")).payload.accepted).toBe(true);
    expect((await request(socket, discard, "rpc_error")).payload.code).toBe("side_chat_not_empty");
    const archived = await storage.get(side.id);
    expect(archived).toMatchObject({ archivedAt: payload.archivedAt, labels: { color: "blue" } });
    expect(await storage.timelinePrefixes.load(side.id)).toEqual(prefix);
    expect(await storage.hasDeletedAgent(side.id)).toBe(false);
  },
  TEST_TIMEOUT,
);

test.for(["archive", "delete", "interrupted delete", "missing delete evidence", "active"] as const)(
  "Stop preserves a durable peer message until recipient disposition is known (%s)",
  async (scenario, context) => {
    const factorySpy = vi.spyOn(AgentManager.prototype, "setPaseoToolCatalogFactory");
    context.onTestFinished(() => factorySpy.mockRestore());
    const firstTurn = vi.fn();
    let finishFirstTurn!: () => void;
    const unfinished = new Promise<void>((resolve) => {
      finishFirstTurn = resolve;
    });
    context.onTestFinished(finishFirstTurn);
    const first = await startDaemon(context, {
      cleanup: false,
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: firstTurn,
        beforeTurnComplete: (prompt) =>
          prompt === "Start a human turn" ? unfinished : Promise.resolve(),
      }),
    });
    const { socket } = await first.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const makeWorkspaceWithAgent = async (name: string) => {
      const cwd = join(first.staticDir, name);
      await mkdir(cwd);
      return createWorkspace(socket, {
        ...directoryWorkspace(first, { mainAgent: { config: { provider: "codex", cwd } } }),
        source: { kind: "directory", path: cwd },
      });
    };
    const { mainAgent: sender } = await makeWorkspaceWithAgent("sender");
    const { mainAgent: recipient, workspace } = await makeWorkspaceWithAgent("recipient");
    if (!sender || !recipient) throw new Error("Expected main control agents");
    await openInteractiveAgent(socket, recipient.id);
    const humanPrompt = (client: WebSocket, prompt: string) =>
      request(
        client,
        {
          type: "send_agent_message_request",
          agentId: recipient.id,
          text: prompt,
          messageId: randomUUID(),
          activeTurnBehavior: "steer",
        },
        "send_agent_message_response",
      );
    expect((await humanPrompt(socket, "Start a human turn")).payload.accepted).toBe(true);
    await vi.waitFor(() => expect(firstTurn).toHaveBeenCalledOnce());
    const factory = factorySpy.mock.lastCall?.[0];
    if (!factory) throw new Error("Daemon did not install its tool catalog");
    const catalog = await factory({ callerAgentId: sender.id, verifiedCallerAgentId: sender.id });
    const sent = await catalog.executeTool("send_peer_message", {
      targetWorkspaceId: workspace.id,
      intent: "query",
      message: "Inspect the current design",
    });
    expect(sent.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      messageId: expect.any(String),
    });
    const { messageId } = sent.structuredContent as { messageId: string };
    const { payload: stop } = await request(
      socket,
      { type: "cancel_agent_request", agentId: recipient.id },
      "cancel_agent_response",
    );
    expect(stop.error).toBeNull();
    finishFirstTurn();

    const directory = join(first.paseoHome, "agent-requests");
    let receipts = new MessageReceipts(directory);
    let statePath = join(first.paseoHome, "agents", "peer-workspace-state.json");
    const checkHeld = async () =>
      expect(await receipts.queuedMessages()).toMatchObject([
        {
          agentId: recipient.id,
          queued: { message: { messageId, heldAfterStop: true } },
        },
      ]);
    const checkRejected = async () => {
      expect(await receipts.queuedMessages()).toEqual([]);
      const state = JSON.parse(await readFile(statePath, "utf8"));
      expect(state.messages).toEqual([]);
      expect(state.threads).toEqual([]);
    };
    await vi.waitFor(checkHeld);
    // Preserve the exact queue bytes to simulate a daemon stopping after the archive write.
    const savedReceipts = await Promise.all(
      (await readdir(directory))
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => {
          const path = join(directory, name);
          return [path, await readFile(path)] as const;
        }),
    );
    const savedState = await readFile(statePath);
    let restartRoot = dirname(first.paseoHome);
    if (scenario === "archive") {
      await request(
        socket,
        { type: "archive_agent_request", agentId: recipient.id },
        "agent_archived",
      );
      expect((await first.daemon.agentStorage.get(recipient.id))?.archivedAt).toEqual(
        expect.any(String),
      );
    } else if (scenario === "delete") {
      await request(
        socket,
        { type: "delete_agent_request", agentId: recipient.id },
        "agent_deleted",
      );
      expect(await first.daemon.agentStorage.get(recipient.id)).toBeNull();
    } else if (scenario === "interrupted delete" || scenario === "missing delete evidence") {
      let reachedHistoryCleanup!: () => void;
      let failHistoryCleanup!: () => void;
      const deletingHistory = new Promise<void>((resolve) => {
        reachedHistoryCleanup = resolve;
      });
      const completeDelete = new Promise<void>((resolve) => {
        failHistoryCleanup = resolve;
      });
      const notify = vi.spyOn(first.daemon.agentManager, "notifyAgentRemoved");
      const deleteState = vi
        .spyOn(first.daemon.agentManager, "deleteAgentState")
        .mockImplementationOnce(async () => {
          reachedHistoryCleanup();
          await completeDelete;
          throw new Error("Simulated history cleanup failure");
        });
      const deletion = request(
        socket,
        { type: "delete_agent_request", agentId: recipient.id },
        "agent_deleted",
      );
      try {
        await Promise.race([
          deletingHistory,
          deletion.then(() => {
            throw new Error("Request completed before history cleanup");
          }),
        ]);
        expect(deleteState).toHaveBeenCalledExactlyOnceWith(recipient.id);
        expect(notify).not.toHaveBeenCalled();
        expect(await first.daemon.agentStorage.get(recipient.id)).toBeNull();
        await checkHeld();
        expect(await readFile(statePath)).toEqual(savedState);
        restartRoot = await mkdtemp(join(tmpdir(), "paseo-delete-restart-"));
        const copiedHome = join(restartRoot, ".paseo");
        await cp(first.paseoHome, copiedHome, { recursive: true });
        if (scenario === "missing delete evidence") {
          const agents = join(copiedHome, "agents");
          const intent = (await readdir(agents)).find((name) => name.endsWith(".intent"));
          if (!intent) throw new Error("The interrupted deletion did not leave a marker");
          await rm(join(agents, intent));
        }
      } finally {
        failHistoryCleanup();
        await deletion;
        deleteState.mockRestore();
        notify.mockRestore();
      }
    }
    if (scenario !== "active") await vi.waitFor(checkRejected);
    expect(firstTurn).toHaveBeenCalledOnce();
    await first.close();
    if (scenario === "archive") {
      await writeFile(statePath, savedState);
      for (const [path, bytes] of savedReceipts) await writeFile(path, bytes);
      await checkHeld();
    }
    if (restartRoot !== dirname(first.paseoHome)) {
      receipts = new MessageReceipts(join(restartRoot, ".paseo", "agent-requests"));
      statePath = join(restartRoot, ".paseo", "agents", "peer-workspace-state.json");
    }
    resetInMemoryPeerDispatchStateForTest();

    const resume = vi.fn(async () => {});
    const starts = vi.fn();
    const agentClients = createTestAgentClients({
      beforeResumeSession: resume,
      onStartTurn: starts,
    });
    const codex = agentClients.codex!;
    const resumeSession = codex.resumeSession.bind(codex);
    const handoff = vi.fn();
    codex.resumeSession = async (...args) => {
      const session = await resumeSession(...args);
      const start = session.startTurn.bind(session);
      return Object.assign(session, {
        capabilities: {
          ...session.capabilities,
          supportsPeerReadOnlyTurn: true as const,
          defersPromptHandoff: true,
        },
        async startTurn(...[prompt, options]: Parameters<typeof session.startTurn>) {
          await options?.beforeProviderDispatch?.();
          options?.assertProviderDispatchAllowed?.();
          if (options?.turnAuthorization) handoff(options.clientMessageId);
          options?.onPeerPromptSubmitting?.();
          const turn = await start(prompt, options);
          await options?.onPeerPromptAccepted?.();
          return turn;
        },
      });
    };
    const restarted = await startDaemon(context, {
      mcpEnabled: true,
      paseoHomeRoot: restartRoot,
      staticDir: first.staticDir,
      resumeOnStartup: false,
      agentClients,
    });
    if (scenario === "missing delete evidence") {
      expect(await restarted.daemon.agentStorage.get(recipient.id)).toBeNull();
      expect(await restarted.daemon.agentStorage.hasDeletedAgent(recipient.id)).toBe(false);
      await checkHeld();
      expect(await readFile(statePath)).toEqual(savedState);
    } else if (scenario === "active") await checkHeld();
    else await vi.waitFor(checkRejected);
    expect(resume).not.toHaveBeenCalled();
    expect(starts).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    if (scenario === "active") {
      const { socket: client } = await restarted.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
      await openInteractiveAgent(client, recipient.id);
      await checkHeld();
      expect(starts).not.toHaveBeenCalled();
      expect((await humanPrompt(client, "Continue after Stop")).payload.accepted).toBe(true);
      await vi.waitFor(
        async () => expect(await receipts.outcome(recipient.id, messageId)).toBe("accepted"),
        { timeout: 6_000 },
      );
      expect(handoff.mock.calls).toEqual([[messageId]]);
      expect(starts).toHaveBeenCalledTimes(2);
    }
  },
  TEST_TIMEOUT,
);

test.for(["deliver", "sender archived", "recipient archived", "unsupported provider"] as const)(
  "durable peer messages resume after the recipient is opened (%s)",
  async (scenario, context) => {
    const factorySpy = vi.spyOn(AgentManager.prototype, "setPaseoToolCatalogFactory");
    context.onTestFinished(() => factorySpy.mockRestore());
    const first = await startDaemon(context, { cleanup: false, mcpEnabled: true });
    const { socket } = await first.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const senderDir = join(first.staticDir, "sender");
    const recipientDir = join(first.staticDir, "recipient");
    await Promise.all([mkdir(senderDir), mkdir(recipientDir)]);
    const makeWorkspaceWithAgent = (cwd: string) =>
      createWorkspace(socket, {
        ...directoryWorkspace(first, { mainAgent: { config: { provider: "codex", cwd } } }),
        source: { kind: "directory", path: cwd },
      });
    const { mainAgent: sender } = await makeWorkspaceWithAgent(senderDir);
    const { mainAgent: recipient, workspace } = await makeWorkspaceWithAgent(recipientDir);
    if (!sender || !recipient) throw new Error("Expected main control agents");
    await openInteractiveAgent(socket, recipient.id);
    await first.daemon.agentManager.closeAgent(recipient.id);
    expect((await first.daemon.agentStorage.get(recipient.id))?.persistence?.sessionId).toEqual(
      expect.any(String),
    );

    const factory = factorySpy.mock.lastCall?.[0];
    if (!factory) throw new Error("Daemon did not install its tool catalog");
    const catalog = await factory({ callerAgentId: sender.id, verifiedCallerAgentId: sender.id });
    const sent = await catalog.executeTool("send_peer_message", {
      targetWorkspaceId: workspace.id,
      intent: "query",
      expectReply: false,
      message: "Inspect the current design",
    });
    expect(sent.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      messageId: expect.any(String),
    });
    const messageId = (sent.structuredContent as { messageId: string }).messageId;
    const receipts = new MessageReceipts(join(first.paseoHome, "agent-requests"));
    const statePath = join(first.paseoHome, "agents", "peer-workspace-state.json");
    const readReservation = async () => {
      const { messages } = JSON.parse(await readFile(statePath, "utf8")) as {
        messages: Array<
          [string, { recipientAgentId: string; activeAttemptId?: string; lastAttemptId?: string }]
        >;
      };
      return messages.find(([, entry]) => entry.recipientAgentId === recipient.id);
    };
    await first.close();
    resetInMemoryPeerDispatchStateForTest();
    const queued = await receipts.queuedMessages();
    expect(queued.map((entry) => entry.queued.message.messageId)).toEqual([messageId]);
    const beforeRestart = await readReservation();
    expect(beforeRestart).toBeDefined();

    const resume = vi.fn(async () => {});
    const handoff = vi.fn();
    const nativeTurns = vi.fn();
    const agentClients = createTestAgentClients({
      beforeResumeSession: resume,
      onStartTurn: nativeTurns,
    });
    const codex = agentClients.codex!;
    const resumeSession = codex.resumeSession.bind(codex);
    codex.resumeSession = async (...args) => {
      const session = await resumeSession(...args);
      if (scenario === "unsupported provider") return session;
      const start = session.startTurn.bind(session);
      return Object.assign(session, {
        capabilities: {
          ...session.capabilities,
          supportsPeerReadOnlyTurn: true as const,
          defersPromptHandoff: true,
        },
        async startTurn(...[prompt, options]: Parameters<typeof session.startTurn>) {
          await options?.beforeProviderDispatch?.();
          options?.assertProviderDispatchAllowed?.();
          handoff(options?.clientMessageId, options?.turnAuthorization);
          options?.onPeerPromptSubmitting?.();
          const run = await start(prompt, options);
          await options?.onPeerPromptAccepted?.();
          return run;
        },
      });
    };
    const restarted = await startDaemon(context, {
      mcpEnabled: true,
      paseoHomeRoot: dirname(first.paseoHome),
      staticDir: first.staticDir,
      resumeOnStartup: false,
      agentClients,
    });
    await vi.waitFor(
      async () => {
        const current = await readReservation();
        expect(current?.[0]).toBe(beforeRestart?.[0]);
        expect(current?.[1].lastAttemptId).toEqual(expect.any(String));
        expect(current?.[1].lastAttemptId).not.toBe(beforeRestart?.[1].lastAttemptId);
        expect(current?.[1].activeAttemptId).toBeUndefined();
      },
      { timeout: 6_000 },
    );
    expect(restarted.daemon.agentManager.getAgent(recipient.id)).toBeNull();
    expect(resume).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(nativeTurns).not.toHaveBeenCalled();
    expect(await receipts.queuedMessages()).toEqual(queued);

    if (scenario === "sender archived") {
      await restarted.daemon.agentManager.archiveSnapshot(sender.id, new Date().toISOString());
    }
    if (scenario === "recipient archived") {
      await restarted.daemon.agentManager.archiveSnapshot(recipient.id, new Date().toISOString());
      expect(resume).not.toHaveBeenCalled();
    } else {
      const { socket: client } = await restarted.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
      await openInteractiveAgent(client, recipient.id);
      expect(resume).toHaveBeenCalledOnce();
    }
    if (scenario === "deliver") {
      await vi.waitFor(async () => {
        expect(await receipts.outcome(recipient.id, messageId)).toBe("accepted");
      });
      expect(handoff.mock.calls).toEqual([[messageId, "peer-read-only"]]);
      expect(nativeTurns).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(async () => {
        expect(await receipts.queuedMessages()).toEqual([]);
        expect(await readReservation()).toBeUndefined();
      });
      expect(handoff).not.toHaveBeenCalled();
      expect(nativeTurns).not.toHaveBeenCalled();
    }
    expect(await receipts.queuedMessages()).toEqual([]);
  },
  TEST_TIMEOUT,
);

test(
  "legacy and current sockets see the directory while legacy closes respect topic protection",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket: current } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const { socket: legacy } = await daemon.connect(LEGACY_CLIENT);
    const mainAgent = { config: { provider: "codex", cwd: daemon.staticDir } };
    const topic = await createWorkspace(
      current,
      directoryWorkspace(daemon, {
        title: "Startup topic",
        topic: { summary: "Check the startup trace" },
        mainAgent,
      }),
    );
    const ordinary = await createWorkspace(
      legacy,
      directoryWorkspace(daemon, {
        title: "Traditional workspace",
        mainAgent,
      }),
    );
    const topicMain = topic.mainAgent?.id;
    const ordinaryMain = ordinary.mainAgent?.id;
    if (!topicMain || !ordinaryMain) throw new Error("The test needs both silent main agents");

    for (const socket of [legacy, current]) {
      const workspaces = await fetchDirectory(socket);
      expect(workspaces.find(({ id }) => id === ordinary.workspace.id)?.topic).toBeUndefined();
      expect(workspaces.find(({ id }) => id === topic.workspace.id)).toMatchObject({
        title: "Startup topic",
        hasActiveMainAgent: true,
        topic: { mainAgentId: topicMain, revision: 1 },
      });
    }

    const rejected = await request(
      legacy,
      { type: "archive_agent_request", agentId: topicMain },
      "rpc_error",
    );
    expect(rejected.payload).toMatchObject({
      requestType: "archive_agent_request",
      code: "TOPIC_MAIN_ARCHIVE_PROTECTED",
    });
    const storage = daemon.daemon.agentStorage;
    const stored = await storage.get(topicMain);
    if (!stored) throw new Error("The topic main was not saved");
    const oldTab = getOpenAgentTabLabel(LEGACY_CLIENT);
    const newTab = getOpenAgentTabLabel(CURRENT_CLIENT);
    await storage.upsert({
      ...stored,
      labels: { ...stored.labels, [oldTab]: "true", [newTab]: "true" },
    });
    const closed = await request(
      legacy,
      {
        type: "close_items_request",
        agentIds: [topicMain, ordinaryMain],
        terminalIds: [],
      },
      "close_items_response",
    );
    expect(closed.payload.agents).toEqual([
      { agentId: ordinaryMain, archivedAt: expect.any(String) },
    ]);
    const protectedMain = await storage.get(topicMain);
    expect(protectedMain).toMatchObject({ lastStatus: "closed", labels: { [newTab]: "true" } });
    expect(protectedMain?.labels).not.toHaveProperty([oldTab]);
    expect(protectedMain?.archivedAt ?? null).toBeNull();
    expect((await storage.get(ordinaryMain))?.archivedAt).toBe(
      closed.payload.agents[0]?.archivedAt,
    );
  },
  TEST_TIMEOUT,
);

test(
  "creating and reading quiet topics with and without a preset makes zero model calls",
  async (context) => {
    const createSession = vi.fn(async () => {});
    const resumeSession = vi.fn(async () => {});
    const startTurn = vi.fn();
    const autoName = vi.spyOn(WorkspaceAutoName.prototype, "scheduleForDirectory");
    context.onTestFinished(() => {
      autoName.mockRestore();
    });
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({
        beforeCreateSession: createSession,
        beforeResumeSession: resumeSession,
        onStartTurn: startTurn,
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const quiet = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Quiet topic with preset",
        topic: { summary: "Check plans", hideFromModel: true },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const unbound = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Quiet topic without preset",
        topic: {},
      }),
    );
    const agentId = quiet.mainAgent?.id;
    if (!agentId) throw new Error("The preset did not register a main agent");
    expect(quiet.mainAgent).toMatchObject({ status: "closed" });
    expect(unbound.mainAgent ?? null).toBeNull();
    expect(quiet.workspace.id).not.toBe(unbound.workspace.id);
    expect(unbound.workspace.topic?.mainAgentId).toBeNull();
    const { payload: updated } = await request(
      socket,
      {
        type: "workspace.topic.update.request",
        workspaceId: quiet.workspace.id,
        summary: "Updated direction",
        hideFromModel: true,
      },
      "workspace.topic.update.response",
    );
    expect(updated).toMatchObject({
      error: null,
      topic: {
        summary: "Updated direction",
        revision: 2,
        hideFromModel: true,
        mainAgentId: agentId,
      },
    });
    const listed = await fetchDirectory(socket);
    expect(listed.find(({ id }) => id === quiet.workspace.id)?.topic).toEqual(updated.topic);
    const { payload: timeline } = await request(
      socket,
      {
        type: "fetch_agent_timeline_request",
        agentId,
        direction: "tail",
      },
      "fetch_agent_timeline_response",
    );
    expect(timeline).toMatchObject({ error: null, entries: [], agent: { status: "closed" } });
    expect(createSession).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
    expect(autoName).not.toHaveBeenCalled();
  },
  TEST_TIMEOUT,
);

test.for(["workspace", "agent"] as const)(
  "a new WebSocket reconciles an interrupted topic first question (%s creation)",
  async (kind, context) => {
    const release = Promise.withResolvers<void>();
    let providerOpening = false;
    const prompts: AgentPromptInput[] = [];
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({
        async beforeCreateSession() {
          providerOpening = true;
          await release.promise;
        },
        onStartTurn(prompt) {
          prompts.push(prompt);
        },
      }),
    });
    const idempotencyKey = randomUUID();
    const clientMessageId = randomUUID();
    const question = "Where should we start?";
    const image = {
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
    };
    const title = "Private startup topic";
    const summary = "Review the private notes";
    const agent = {
      config: { provider: "codex" as const, cwd: daemon.staticDir },
      workspaceRole: "main" as const,
      initialPrompt: question,
      images: [image],
      clientMessageId,
    };
    const topic = { summary, hideFromModel: true };
    let delayedWorkspaceId: string | undefined;
    try {
      const { socket: original } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
      if (kind === "workspace") {
        send(original, directoryWorkspace(daemon, { idempotencyKey, title, topic, agent }));
      } else {
        const unbound = await createWorkspace(
          original,
          directoryWorkspace(daemon, { title, topic }),
        );
        delayedWorkspaceId = unbound.workspace.id;
        send(original, {
          type: "agent.create.request",
          requestId: randomUUID(),
          idempotencyKey,
          workspaceId: unbound.workspace.id,
          ...agent,
        });
      }
      await expect.poll(() => providerOpening, { timeout: 5500 }).toBe(true);
      const disconnected = once(original, "close");
      original.terminate();
      await disconnected;

      const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
      const snapshot = async () =>
        (
          await request(
            socket,
            {
              type: "creation.subscribe.request",
              kind,
              idempotencyKey,
              subscribe: false,
            },
            "creation.subscribe.response",
          )
        ).payload.snapshot;
      const pending = await snapshot();
      expect(pending).toMatchObject({
        kind,
        idempotencyKey,
        error: null,
        workspaceId: expect.any(String),
      });
      expect(pending?.phase).not.toBe("completed");
      expect(prompts).toEqual([]);
      if (delayedWorkspaceId) {
        const { payload: competing } = await request(
          socket,
          {
            ...agent,
            type: "agent.create.request",
            workspaceId: delayedWorkspaceId,
            idempotencyKey: randomUUID(),
            clientMessageId: randomUUID(),
            initialPrompt: "A second question from another client",
          },
          "agent.create.response",
        );
        expect(competing).toMatchObject({
          errorCode: "workspace_main_exists",
          agent: null,
          creation: { phase: "failed", failedStage: "agent", outcomeUnknown: false },
        });
      }
      release.resolve();
      await expect.poll(snapshot, { timeout: 6500 }).toMatchObject({
        phase: "completed",
        initialPromptStarted: true,
        error: null,
        workspaceId: pending?.workspaceId,
      });
      const settled = await snapshot();
      const agentId = settled?.agentId;
      if (!settled?.workspaceId || !agentId)
        throw new Error("Creation did not retain its workspace and agent IDs");
      expect(
        (await fetchDirectory(socket)).find(({ id }) => id === settled.workspaceId)?.topic,
      ).toEqual({
        summary,
        hideFromModel: true,
        mainAgentId: agentId,
        revision: 1,
      });
      const { payload: timeline } = await request(
        socket,
        {
          type: "fetch_agent_timeline_request",
          agentId,
          direction: "tail",
        },
        "fetch_agent_timeline_response",
      );
      expect(timeline.error).toBeNull();
      expect(
        timeline.entries.flatMap(({ item }) => (item.type === "user_message" ? [item] : [])),
      ).toEqual([
        expect.objectContaining({
          text: question,
          clientMessageId,
          imageAttachments: [
            {
              id: expect.stringMatching(/^upload_/),
              fileName: "image.png",
              mimeType: image.mimeType,
              size: Buffer.from(image.data, "base64").byteLength,
            },
          ],
        }),
      ]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContainEqual({ type: "image", ...image });
      const providerPrompt = JSON.stringify(prompts[0]);
      expect(providerPrompt).toContain(question);
      expect(providerPrompt).not.toContain(title);
      expect(providerPrompt).not.toContain(summary);
    } finally {
      release.resolve();
    }
  },
  TEST_TIMEOUT,
);

test(
  "advertises the topic workbench capability in the real WebSocket handshake",
  async (context) => {
    const daemon = await startDaemon(context);
    const { info } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    expect(info.features?.topicWorkbenchV1).toBe(true);
    expect(info.features?.workspaceButlerV1).toBe(true);
  },
  TEST_TIMEOUT,
);

test(
  "persists the first question and only pushes its anchor to capable connections",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const { socket: legacy } = await daemon.connect(LEGACY_CLIENT);
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Self-contained question",
        topic: { summary: "Self-contained question" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const mainAgentId = topic.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    const workspaceId = topic.workspace.id;
    const messageId = randomUUID();
    const rootPromptText = "What can we finish this week?";
    const onLegacyMessage = vi.fn((data: RawData, isBinary: boolean) => {
      if (isBinary) return undefined;
      const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
      return parsed.success && parsed.data.type === "session"
        ? parsed.data.message.type
        : undefined;
    });
    legacy.on("message", onLegacyMessage);
    const anchorUpdate = waitForSession(socket, "workspace.topic.anchor.updated", (message) =>
      message.type === "workspace.topic.anchor.updated" &&
      message.payload.anchor.rootMessageId === messageId
        ? message.payload.anchor
        : undefined,
    );
    const sent = await request(
      socket,
      { type: "send_agent_message_request", agentId: mainAgentId, messageId, text: rootPromptText },
      "send_agent_message_response",
    );
    expect(sent.payload.accepted).toBe(true);
    const anchor = await anchorUpdate;
    expect(anchor).toMatchObject({
      workspaceId,
      mainAgentId,
      rootPromptText,
      topicKey: `msg:${messageId}`,
    });
    const list = await request(
      legacy,
      { type: "workspace.topic.list_entries.request", workspaceId, mainAgentId },
      "workspace.topic.list_entries.response",
    );
    expect(list.payload.anchors).toContainEqual(anchor);
    expect(onLegacyMessage.mock.results.map((result) => result.value)).not.toContain(
      "workspace.topic.anchor.updated",
    );

    const taskId = "direct-topic-decision";
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const observedTask = await ledger.upsert(workspaceId, {
      taskId,
      title: "Choose a deadline",
      status: "awaiting_decision",
      blockingQuestion: "Which day?",
      rootMessageId: messageId,
    });
    const decision = {
      type: "workspace.topic.decide.request",
      workspaceId,
      mainAgentId,
      topicKey: `task:${taskId}`,
      taskId,
      rootMessageId: messageId,
      clientMessageId: randomUUID(),
      resolutionKind: "task_blocking_question",
      note: "Friday",
      expectedBlockingQuestionGeneration: observedTask.blockingQuestionGeneration,
      dispatchFollowup: false,
    };
    const denied = await request(legacy, decision, "workspace.topic.decide.response");
    expect(denied.payload).toMatchObject({
      accepted: false,
      error: expect.stringContaining("unavailable on this connection"),
    });
    const result = await request(socket, decision, "workspace.topic.decide.response");
    expect(result.payload).toMatchObject({
      accepted: true,
      error: null,
      routedTo: "none",
      task: { taskId, status: "in_progress" },
      entry: { origin: "decision_reply", text: "Friday" },
    });
    expect(result.payload.task?.blockingQuestion).toBeUndefined();
    expect(onLegacyMessage.mock.results.map((item) => item.value)).not.toContain(
      "workspace.tasks.updated",
    );
  },
  TEST_TIMEOUT,
);

test(
  "keeps Main Control attention until both topic cards have been read over WebSocket",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Read both conclusions",
        topic: { summary: "Read both conclusions" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const mainAgentId = topic.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    await openInteractiveAgent(socket, mainAgentId);
    const manager = daemon.daemon.agentManager;
    const mark = async (messageId: string, turnId: string, reportCallId?: string) => {
      const { rows, epoch } = manager.fetchTimeline(mainAgentId, { limit: 0 });
      const reply = rows.findLast((row) =>
        reportCallId
          ? row.item.type === "tool_call" && row.item.callId === reportCallId
          : row.turnId === turnId && row.item.type === "assistant_message",
      );
      if (!reply) throw new Error(`No assistant reply for ${messageId}`);
      const { payload } = await request(
        socket,
        {
          type: "workspace.topic_read.mark.request",
          workspaceId: topic.workspace.id,
          mainAgentId,
          topicKey: `msg:${messageId}`,
          mode: "read",
          epoch,
          seq: reply.seqEnd,
          timestampMs: Date.parse(reply.timestamp),
        },
        "workspace.topic_read.mark.response",
      );
      expect(payload.error).toBeNull();
    };
    const run = async (clientMessageId: string, reportFor?: string) => {
      for await (const event of manager.streamAgent(mainAgentId, clientMessageId, {
        clientMessageId,
      })) {
        if (reportFor && event.type === "turn_started") {
          await manager.appendTimelineItem(mainAgentId, {
            type: "tool_call",
            callId: "cross-turn-report-a",
            name: "agent_message",
            status: "completed",
            error: null,
            detail: { type: "plain_text", text: "A's specialist report" },
            agentMessage: {
              event: "message",
              sender: { id: "specialist-a" },
              rootMessageId: reportFor,
              text: "A's specialist report",
            },
          });
        }
      }
      const user = manager
        .fetchTimeline(mainAgentId, { limit: 0 })
        .rows.find(
          ({ item }) => item.type === "user_message" && item.clientMessageId === clientMessageId,
        );
      if (!user?.turnId || user.item.type !== "user_message") throw new Error("Missing turn ID");
      return { root: user.item.messageId ?? clientMessageId, turnId: user.turnId };
    };
    const a = await run("read-a");
    const b = await run("read-b", a.root);
    expect(manager.getAgent(mainAgentId)?.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "finished",
    });
    await mark(b.root, b.turnId);
    expect(manager.getAgent(mainAgentId)?.attention.requiresAttention).toBe(true);
    await mark(a.root, a.turnId);
    expect(manager.getAgent(mainAgentId)?.attention.requiresAttention).toBe(true);
    await mark(a.root, a.turnId, "cross-turn-report-a");
    expect(manager.getAgent(mainAgentId)?.attention).toEqual({ requiresAttention: false });
  },
  TEST_TIMEOUT,
);

const completedReportCases = [
  "sole lead",
  "multiple tracks",
  "new blocker",
  "existing blocker",
  "pending acceptance",
  "unbound follow-up",
  "bound recovery",
  "interrupted card write",
  "terminal retention during interrupted card write",
  "interruption after the report receipt commits",
] as const;
const wakeupCases = new Set<string>([
  "multiple tracks",
  "new blocker",
  "existing blocker",
  "pending acceptance",
  "unbound follow-up",
]);

async function prepareCompletedReport(
  scenario: (typeof completedReportCases)[number],
  context: TestContext,
) {
  const multiTrack = scenario === "multiple tracks";
  const newBlocker = scenario === "new blocker";
  const existingBlocker = scenario === "existing blocker";
  const pendingAcceptance = scenario === "pending acceptance";
  const unbound = scenario === "unbound follow-up";
  const boundRecovery = scenario === "bound recovery";
  const needsWakeup = wakeupCases.has(scenario);
  const childTurnEnd = Promise.withResolvers<void>();
  const originalDispatchEnd = Promise.withResolvers<void>();
  context.onTestFinished(() => originalDispatchEnd.resolve());
  context.onTestFinished(() => childTurnEnd.resolve());
  const push = vi.fn(async () => {});
  const daemon = await startDaemon(context, {
    mcpEnabled: true,
    pushNotificationSender: { send: push },
    agentClients: createTestAgentClients({
      beforeTurnComplete: async (prompt) => {
        const text = JSON.stringify(prompt);
        if (text.includes("Establish the original assignment")) await originalDispatchEnd.promise;
        if (text.includes("Continue the selected work")) await childTurnEnd.promise;
      },
    }),
  });
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
    [CLIENT_CAPS.workspaceButlerV1]: true,
    [CLIENT_CAPS.workspaceTopicThreads]: true,
  });
  const config = { provider: "codex" as const, cwd: daemon.staticDir };
  const topic = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Report progress",
      topic: { summary: "Report progress" },
      mainAgent: { config },
    }),
  );
  const mainAgentId = topic.mainAgent?.id;
  if (!mainAgentId) throw new Error("Expected a Main Control agent");
  const workspaceId = topic.workspace.id;
  const taskId = "sole-lead-report";
  if (needsWakeup) {
    await openInteractiveAgent(socket, mainAgentId);
    const started = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        text: "Coordinate both tracks.",
        messageId: randomUUID(),
      },
      "send_agent_message_response",
    );
    expect(started.payload.accepted).toBe(true);
    await vi.waitFor(() =>
      expect(daemon.daemon.agentManager.getAgent(mainAgentId)?.lifecycle).toBe("idle"),
    );
  }
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  const child = await daemon.daemon.agentManager.createAgent(config, undefined, {
    workspaceId,
    labels: {
      [PARENT_AGENT_ID_LABEL]: mainAgentId,
      [PARENT_REPORTING_LABEL]: "explicit",
      [TASK_ID_LABEL]: taskId,
    },
  });
  const sibling = multiTrack
    ? await daemon.daemon.agentManager.createAgent(config, undefined, {
        workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId, [TASK_ID_LABEL]: taskId },
      })
    : null;
  await ledger.upsert(workspaceId, {
    taskId,
    title: "Publish the sole lead's report",
    status: existingBlocker ? "awaiting_decision" : "in_progress",
    blockingQuestion: existingBlocker ? "Review the existing risk?" : undefined,
    leadAgentId: child.id,
    participants: [
      { agentId: child.id, boundBy: mainAgentId },
      ...(sibling ? [{ agentId: sibling.id, boundBy: mainAgentId }] : []),
    ],
  });
  if (pendingAcceptance) {
    const serverId = daemon.daemon.getServerId();
    const items = openDurableItemStore({
      paseoHome: daemon.paseoHome,
      serverId,
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: daemon.daemon.agentStorage,
    });
    await items.create({
      serverId,
      workspaceId,
      requestId: "awaiting-acceptance",
      sourceAgentId: child.id,
      sourceTurnId: "acceptance-source",
      kind: "acceptance",
      title: "Review output",
      taskId,
      topicKey: `task:${taskId}`,
      evidence: [],
    });
  }
  async function startChildTurn() {
    const stream = daemon.daemon.agentManager.streamAgent(
      child.id,
      "Continue the selected work",
      boundRecovery ? { recoveryIntent: "automatic" } : undefined,
    );
    const completed = (async () => {
      for await (const event of stream) {
        if (event.type === "turn_failed") throw new Error("Expected a child turn");
      }
    })();
    context.onTestFinished(async () => {
      childTurnEnd.resolve();
      await completed;
    });
    await vi.waitFor(() =>
      expect(daemon.daemon.agentManager.getAgent(child.id)?.activeForegroundTurnId).toBeTruthy(),
    );
    expect(daemon.daemon.agentManager.captureTaskReport(child.id)?.explicitlyUnbound === true).toBe(
      unbound,
    );
  }
  let dispatch: ReturnType<typeof parentReportDispatchSchema.parse> | undefined;
  if (!unbound) {
    const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
    const sent = await mainTools.callTool({
      name: "send_agent_prompt",
      arguments: {
        agentId: child.id,
        prompt: boundRecovery ? "Establish the original assignment" : "Continue the selected work",
        notifyOnFinish: false,
        taskBinding: { taskId },
      },
    });
    expect(sent.structuredContent).toMatchObject({ taskId });
    const assignment = await vi.waitFor(() => {
      const identity = daemon.daemon.agentManager.captureDelegationReport(child.id);
      expect(identity).toBeDefined();
      return identity;
    });
    dispatch = parentReportDispatchSchema.parse(assignment);
    if (boundRecovery) {
      originalDispatchEnd.resolve();
      await vi.waitFor(() =>
        expect(daemon.daemon.agentManager.hasInFlightRun(child.id)).toBe(false),
      );
    }
  }
  if (unbound || boundRecovery) await startChildTurn();
  const tools = await connectTopicTaskTools(context, daemon, child.id);
  const summary = "Sole lead finished the requested work.";
  const report = (
    status: "completed" | "blocked" = "completed",
    text = summary,
    escalateToParent?: boolean,
  ) =>
    tools.callTool({
      name: "report_to_parent",
      arguments: {
        status,
        summary: text,
        ...(dispatch ? { dispatch } : {}),
        ...(escalateToParent !== undefined ? { escalateToParent } : {}),
      },
    });
  const manager = daemon.daemon.agentManager;
  return {
    daemon,
    socket,
    push,
    mainAgentId,
    workspaceId,
    taskId,
    ledger,
    sibling,
    manager,
    report,
    summary,
    needsWakeup,
    newBlocker,
    existingBlocker,
  };
}

async function expectCompletedReportWakeup(
  setup: Awaited<ReturnType<typeof prepareCompletedReport>>,
  context: TestContext,
) {
  const {
    daemon,
    mainAgentId,
    workspaceId,
    taskId,
    ledger,
    sibling,
    manager,
    report,
    newBlocker,
    existingBlocker,
  } = setup;
  if (sibling) expect(manager.hasInFlightRun(sibling.id)).toBe(false);
  if (newBlocker) {
    const original = WorkspaceTaskLedgerStore.prototype.syncFromTurnOutcome;
    const beforeCommit = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "syncFromTurnOutcome");
    context.onTestFinished(() => beforeCommit.mockRestore());
    beforeCommit.mockImplementationOnce(
      async function (this: WorkspaceTaskLedgerStore, id, task, patch, coordination) {
        expect({ id, task }).toEqual({ id: workspaceId, task: taskId });
        await original.call(this, id, task, {
          status: "awaiting_decision",
          blockingQuestion: "Who should review the newly discovered risk?",
        });
        return original.call(this, id, task, patch, coordination);
      },
    );
  }
  expect((await report()).isError).not.toBe(true);
  await vi.waitFor(
    async () => {
      const stored = await daemon.daemon.agentStorage.get(mainAgentId);
      const timeline = manager.getAgent(mainAgentId)
        ? manager.getTimeline(mainAgentId)
        : stored &&
          (await manager.readStoredTimeline(stored, { limit: 0 })).rows.map(({ item }) => item);
      expect(timeline).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          agentMessage: expect.objectContaining({ reportStatus: "completed" }),
        }),
      );
    },
    { timeout: 8_000 },
  );
  let question: string | undefined;
  if (newBlocker) question = "Who should review the newly discovered risk?";
  if (existingBlocker) question = "Review the existing risk?";
  const expected = question
    ? { taskId, status: "awaiting_decision", blockingQuestion: question }
    : { taskId, status: "in_progress" };
  expect(await ledger.list(workspaceId)).toContainEqual(expect.objectContaining(expected));
}

test.for(completedReportCases)(
  "routes a completed topic report with %s",
  async (scenario, context) => {
    const setup = await prepareCompletedReport(scenario, context);
    if (setup.needsWakeup) return expectCompletedReportWakeup(setup, context);
    const {
      daemon,
      socket,
      push,
      mainAgentId,
      workspaceId,
      taskId,
      ledger,
      manager,
      report,
      summary,
    } = setup;
    const terminalChurn = scenario === "terminal retention during interrupted card write";
    const newBlockerAfterCompletion = scenario === "interrupted card write";
    const interruptedCardWrite = terminalChurn || newBlockerAfterCompletion;
    const interruptedAfterReceipt = scenario === "interruption after the report receipt commits";
    if (terminalChurn) {
      const acknowledge = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "acknowledgeSilentReport");
      context.onTestFinished(() => acknowledge.mockRestore());
      acknowledge.mockRejectedValueOnce(new Error("The first marker cleanup did not reach disk."));
    }
    if (interruptedAfterReceipt) {
      const sendReceipt = MessageReceipts.prototype.send;
      const sendSpy = vi.spyOn(MessageReceipts.prototype, "send");
      context.onTestFinished(() => sendSpy.mockRestore());
      let interrupted = false;
      sendSpy.mockImplementation(async function (this: MessageReceipts, input) {
        await sendReceipt.call(this, input);
        if (interrupted || input.agentId !== mainAgentId || !input.confirmPendingSilentDelivery)
          return;
        interrupted = true;
        expect(push).not.toHaveBeenCalled();
        expect(await this.outcome(input.agentId, input.messageId)).toBe("accepted");
        throw new Error("Interrupted after committing the report receipt.");
      });
    }
    if (interruptedCardWrite) {
      const append = vi.spyOn(TopicThreadStore.prototype, "appendReportEntry");
      context.onTestFinished(() => append.mockRestore());
      append.mockImplementationOnce(async () => {
        expect(await ledger.list(workspaceId)).toContainEqual(
          expect.objectContaining({ taskId, status: "completed" }),
        );
        if (terminalChurn) {
          for (let index = 0; index < 50; index++) {
            await ledger.upsert(workspaceId, {
              taskId: `completed-${index}`,
              title: `Completed ${index}`,
              status: "completed",
            });
          }
          expect(await ledger.list(workspaceId)).toContainEqual(
            expect.objectContaining({
              taskId,
              silentReportIds: expect.arrayContaining([expect.any(String)]),
            }),
          );
        } else {
          await ledger.syncFromTurnOutcome(workspaceId, taskId, {
            status: "awaiting_decision",
            blockingQuestion: "Is the follow-up required?",
          });
        }
        throw new Error("The first card write did not reach disk.");
      });
    }
    const thread = waitForSession(
      socket,
      "silent report",
      (message) =>
        message.type === "workspace.topic.thread.updated" && message.payload.entry.taskId === taskId
          ? message.payload.entry
          : undefined,
      // The report handler backs off for five seconds after an interrupted write.
      interruptedCardWrite ? 12_000 : undefined,
    );
    const taskUpdate = waitForSession(socket, "completed task", (message) =>
      message.type === "workspace.tasks.updated" && message.payload.workspaceId === workspaceId
        ? message.payload.tasks.find(
            (task) =>
              task.taskId === taskId &&
              task.status === (newBlockerAfterCompletion ? "awaiting_decision" : "completed"),
          )
        : undefined,
    );
    const result = await report();
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const [entry, task] = await Promise.all([thread, taskUpdate]);
    expect(entry).toMatchObject({
      role: "agent_reply",
      origin: "subagent_report",
      reportStatus: "completed",
      text: summary,
    });
    expect(task).toMatchObject(
      newBlockerAfterCompletion
        ? { status: "awaiting_decision", blockingQuestion: "Is the follow-up required?" }
        : { status: "completed", handoffSummary: summary },
    );
    expect(manager.hasInFlightRun(mainAgentId)).toBe(false);
    await vi.waitFor(
      () =>
        expect(push).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            body: summary,
            data: expect.objectContaining({
              agentId: mainAgentId,
              workspaceId,
              reason: "finished",
              topicKey: `task:${taskId}`,
            }),
          }),
        ),
      { timeout: 8_000 },
    );
    const stored = await daemon.daemon.agentStorage.get(mainAgentId);
    expect(stored).toMatchObject({ requiresAttention: true, attentionReason: "finished" });
    expect(stored && (await manager.readStoredTimeline(stored, { limit: 0 })).rows).toEqual([]);
    const { sourceMessageId } = entry;
    if (!sourceMessageId) throw new Error("Missing report message ID");
    const receipts = new MessageReceipts(join(daemon.paseoHome, "parent-report-receipts"));
    await expect(receipts.outcome(mainAgentId, sourceMessageId)).resolves.toBe("accepted");
    const savedEntries = await new TopicThreadStore(daemon.paseoHome).list(
      { workspaceId, mainAgentId },
      `task:${taskId}`,
    );
    expect(
      savedEntries.filter((candidate) => candidate.sourceMessageId === sourceMessageId),
    ).toHaveLength(1);
    await vi.waitFor(
      async () => {
        const savedTask = (await ledger.list(workspaceId)).find(
          (candidate) => candidate.taskId === taskId,
        );
        if (terminalChurn) expect(savedTask).toBeUndefined();
        else expect(savedTask?.silentReportIds).toBeUndefined();
        if (newBlockerAfterCompletion) {
          expect(savedTask).toMatchObject({
            status: "awaiting_decision",
            blockingQuestion: "Is the follow-up required?",
          });
        }
      },
      { timeout: 8_000 },
    );
    expect(push).toHaveBeenCalledTimes(1);
  },
  TEST_TIMEOUT,
);

test(
  "retries delivery of a blocked report without reapplying an answered question",
  async (context) => {
    const { ledger, manager, socket, mainAgentId, workspaceId, report } =
      await prepareCompletedReport("existing blocker", context);
    const applied = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const original = WorkspaceTaskLedgerStore.prototype.syncFromTurnOutcome;
    const sync = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "syncFromTurnOutcome");
    context.onTestFinished(() => {
      release.resolve();
      sync.mockRestore();
    });
    let failed = false;
    sync.mockImplementation(
      async function (this: WorkspaceTaskLedgerStore, id, task, patch, coordination) {
        const updated = await original.call(this, id, task, patch, coordination);
        if (!failed && coordination?.reportId && updated?.blockingQuestionGeneration) {
          failed = true;
          applied.resolve(updated.blockingQuestionGeneration);
          await release.promise;
          throw new QueuedPromptLoadError("Main Control could not open before handoff");
        }
        return updated;
      },
    );
    const question = "Which rollout should we use?";
    expect((await report("blocked", question, true)).isError).not.toBe(true);
    const generation = await applied.promise;
    const decision = await request(
      socket,
      {
        type: "workspace.durable_item.decide.request",
        workspaceId,
        durableItemRequestId: generation,
        expectedRevision: 0,
        decision: "approve",
      },
      "workspace.durable_item.decide.response",
    );
    expect(decision.payload).toMatchObject({ item: { status: "decided" }, error: null });
    const [cleared] = await ledger.list(workspaceId);
    release.resolve();
    await vi.waitFor(
      () =>
        expect(manager.getTimeline(mainAgentId)).toContainEqual(
          expect.objectContaining({
            type: "tool_call",
            agentMessage: expect.objectContaining({
              reportStatus: "blocked",
              text: expect.stringContaining(question),
            }),
          }),
        ),
      { timeout: 12_000 },
    );
    const [saved] = await ledger.list(workspaceId);
    expect(saved.status).toBe("in_progress");
    expect(saved.blockingQuestion).toBeUndefined();
    expect(saved.blockingQuestionGeneration).toBe(cleared?.blockingQuestionGeneration);
    expect(saved.blockingQuestionGeneration).not.toBe(generation);
  },
  TEST_TIMEOUT,
);

test.for(["card", "butler"] as const)(
  "publishes pending and accepted durable items only to compatible connections via %s",
  async (channel, context) => {
    const humanPrompt = "Please approve the verified result.";
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const daemon = await startDaemon(context, {
      mcpEnabled: channel === "butler",
      agentClients: createTestAgentClients({
        async beforeTurnComplete(prompt) {
          if (
            typeof prompt === "string"
              ? prompt.includes(humanPrompt)
              : JSON.stringify(prompt).includes(humanPrompt)
          ) {
            started.resolve();
            await finish.promise;
          }
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const { socket: legacy } = await daemon.connect(LEGACY_CLIENT);
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Acceptance",
        topic: { summary: "Acceptance" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const mainAgentId = topic.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    const workspaceId = topic.workspace.id;
    const taskId = "workspace-acceptance";
    const topicKey = `task:${taskId}`;
    await new WorkspaceTaskLedgerStore(daemon.paseoHome).upsert(workspaceId, {
      taskId,
      title: "Accept the result",
      status: "verifying",
    });
    const serverId = daemon.daemon.getServerId();
    const store = openDurableItemStore({
      paseoHome: daemon.paseoHome,
      serverId,
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: daemon.daemon.agentStorage,
    });
    await writeFile(join(daemon.staticDir, "accepted-result.txt"), "Verified output\n");
    const legacyMessages: string[] = [];
    legacy.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
      if (parsed.success && parsed.data.type === "session")
        legacyMessages.push(parsed.data.message.type);
    });
    const pendingUpdate = waitForSession(socket, "pending durable item", (message) =>
      message.type === "workspace.durable_item.updated" &&
      message.payload.item.requestId === "workspace-acceptance-item" &&
      message.payload.item.status === "pending"
        ? message.payload.item
        : undefined,
    );
    const pending = await store.create({
      serverId,
      workspaceId,
      taskId,
      topicKey,
      requestId: "workspace-acceptance-item",
      sourceAgentId: mainAgentId,
      sourceTurnId: "acceptance-turn",
      kind: "acceptance",
      title: "Accept the result",
      evidence: [{ type: "file", path: "accepted-result.txt" }],
    });
    expect(await pendingUpdate).toEqual(pending);
    const updated = waitForSession(socket, "workspace.durable_item.updated", (message) =>
      message.type === "workspace.durable_item.updated" &&
      message.payload.item.requestId === pending.requestId &&
      message.payload.item.status === "decided"
        ? message.payload.item
        : undefined,
    );
    const decision = {
      workspaceId,
      topicKey,
      taskId,
      clientMessageId: randomUUID(),
      resolutionKind: "durable_item",
      decision: "approve",
      durableItemRequestId: pending.requestId,
      expectedRevision: pending.revision,
    };
    const manager = daemon.daemon.agentManager;
    async function decide() {
      if (channel === "card") {
        const response = await request(
          socket,
          { type: "workspace.topic.decide.request", mainAgentId, ...decision },
          "workspace.topic.decide.response",
        );
        return response.payload;
      }
      const tools = new Client({ name: "butler", version: "1" });
      try {
        const sent = await request(
          socket,
          {
            type: "send_agent_message_request",
            agentId: mainAgentId,
            messageId: randomUUID(),
            text: humanPrompt,
          },
          "send_agent_message_response",
        );
        expect(sent.payload.accepted).toBe(true);
        await started.promise;
        await tools.connect(
          new StreamableHTTPClientTransport(
            new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${mainAgentId}`),
            {
              requestInit: {
                headers: { Authorization: `Bearer ${manager.getMcpAuthToken(mainAgentId)}` },
              },
            },
          ),
        );
        const call = () => tools.callTool({ name: "dispatch_topic_decision", arguments: decision });
        const result = await call();
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        finish.resolve();
        await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgentId)).toBe(false));
        const idle = await call();
        expect(idle.isError).toBe(true);
        expect(JSON.stringify(idle)).toContain("direct human turn");
        return result.structuredContent;
      } finally {
        finish.resolve();
        await tools.close();
      }
    }
    const [payload, item] = await Promise.all([decide(), updated]);
    expect(payload).toMatchObject({
      error: null,
      routedTo: "none",
      task: { status: "completed" },
      durableItem: item,
    });
    expect(item).toMatchObject({ status: "decided", decision: "approve" });
    const list = await request(
      legacy,
      { type: "workspace.durable_item.list.request", workspaceId },
      "workspace.durable_item.list.response",
    );
    expect(list.payload.items).toContainEqual(item);
    expect(legacyMessages).not.toContain("workspace.durable_item.updated");
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgentId)).toBe(false));
  },
  TEST_TIMEOUT,
);

test.for([
  {
    tool: "send_agent_prompt",
    intent: undefined,
    task: false,
    topic: true,
    replay: true,
    wakes: 1,
  },
  {
    tool: "send_agent_prompt",
    intent: "silent",
    task: false,
    topic: true,
    replay: false,
    wakes: 0,
  },
  { tool: "create_agent", intent: undefined, task: false, topic: true, replay: false, wakes: 1 },
  { tool: "create_agent", intent: "silent", task: false, topic: true, replay: false, wakes: 0 },
  {
    tool: "send_agent_prompt",
    intent: undefined,
    task: true,
    topic: true,
    replay: false,
    wakes: 1,
  },
  {
    tool: "send_agent_prompt",
    intent: undefined,
    task: false,
    topic: false,
    replay: false,
    wakes: 1,
  },
  { tool: "legacy dispatch", intent: undefined, task: false, topic: true, replay: false, wakes: 1 },
] as const)(
  "delivers an actual Main Control completion according to its dispatch ($tool, $intent, task $task, topic $topic)",
  async ({ tool, intent, task, topic, replay, wakes }, context) => {
    const requestText = "Please have a specialist verify this result";
    const delegatedText = "Verify the exact result";
    const summary = "The specialist verified the result.";
    const mainReady = Promise.withResolvers<void>();
    const childReady = Promise.withResolvers<void>();
    const nextChildReady = Promise.withResolvers<void>();
    const releaseMain = Promise.withResolvers<void>();
    const releaseChild = Promise.withResolvers<void>();
    const releaseNextChild = Promise.withResolvers<void>();
    const nextAssignment = "Check one more result";
    const wake = vi.fn();
    const missingReport = vi.fn();
    context.onTestFinished(() => {
      releaseMain.resolve();
      releaseChild.resolve();
      releaseNextChild.resolve();
    });
    const agentClients = () =>
      createTestAgentClients({
        beforeTurnComplete: async (prompt) => {
          const text = JSON.stringify(prompt);
          if (text.includes(requestText)) {
            mainReady.resolve();
            await releaseMain.promise;
          }
          if (text.includes(delegatedText)) {
            childReady.resolve();
            await releaseChild.promise;
          }
          if (text.includes(nextAssignment)) {
            nextChildReady.resolve();
            await releaseNextChild.promise;
          }
        },
        onStartTurn: (prompt) => {
          if (JSON.stringify(prompt).includes(summary)) wake();
          if (JSON.stringify(prompt).includes("Missing parent report:")) missingReport(prompt);
        },
      });
    const daemon = await startDaemon(context, { mcpEnabled: true, agentClients: agentClients() });
    const { socket } = await daemon.connect(
      topic ? CURRENT_CLIENT : LEGACY_CLIENT,
      CURRENT_APP_VERSION,
      {
        [CLIENT_CAPS.workspaceButlerV1]: topic,
        [CLIENT_CAPS.workspaceTopicThreads]: topic,
      },
    );
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Dispatch delivery intent",
        ...(topic ? { topic: { summary: requestText } } : {}),
        mainAgent: { config },
      }),
    );
    const mainAgentId = mainAgent!.id;
    const scope = { workspaceId: workspace.id, mainAgentId };
    const manager = daemon.daemon.agentManager;
    const serverId = daemon.daemon.getServerId();
    const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
    await openInteractiveAgent(socket, mainAgentId);
    const rootMessageId = randomUUID();
    const taskId = task ? randomUUID() : undefined;
    const sent = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        messageId: rootMessageId,
        text: requestText,
      },
      "send_agent_message_response",
    );
    expect(sent.payload.accepted).toBe(true);
    await mainReady.promise;
    const agentId =
      tool !== "create_agent"
        ? (
            await manager.createAgent(config, undefined, {
              workspaceId: scope.workspaceId,
              labels: {
                [PARENT_AGENT_ID_LABEL]: mainAgentId,
                [PARENT_REPORTING_LABEL]: "explicit",
              },
            })
          ).id
        : undefined;
    const childId = await (async () => {
      if (tool === "legacy dispatch") {
        if (!agentId) throw new Error("Missing specialist");
        const messageId = randomUUID();
        await manager.topicDelegations!.admit({
          ...scope,
          rootMessageId,
          rootPromptText: requestText,
          agentId,
          serverId,
          messageId,
        });
        const run = (async () => {
          for await (const _ of manager.streamAgent(agentId, delegatedText, {
            clientMessageId: messageId,
          })) {
            // Run a dispatch saved before delivery intent was introduced.
          }
        })();
        context.onTestFinished(() => run);
        return agentId;
      }
      const dispatch = await mainTools.callTool({
        name: tool,
        arguments: {
          ...(tool === "create_agent"
            ? { provider: "codex/gpt-5.4", title: "Specialist", initialPrompt: delegatedText }
            : { agentId, prompt: delegatedText }),
          notifyOnFinish: false,
          ...(intent ? { deliveryIntent: intent } : {}),
          ...(taskId ? { taskBinding: { taskId, title: "Verify result" } } : {}),
        },
      });
      expect(dispatch.isError, JSON.stringify(dispatch)).not.toBe(true);
      if (taskId) expect(dispatch.structuredContent).toMatchObject({ taskId });
      return agentId ?? dispatch.structuredContent?.agentId;
    })();
    if (typeof childId !== "string") throw new Error("Missing specialist");
    await childReady.promise;
    const childTools = await connectTopicTaskTools(context, daemon, childId);
    const topicReport = replay
      ? waitForSession(socket, "completion topic copy", (message) =>
          message.type === "workspace.topic.thread.updated" &&
          message.payload.entry.authorAgentId === childId &&
          message.payload.entry.text === summary
            ? message.payload.entry
            : undefined,
        )
      : undefined;
    const report = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary },
    });
    expect(report.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    const reportId = report.structuredContent?.messageId;
    if (typeof reportId !== "string") throw new Error("Missing report ID");
    const savedReports = () =>
      createJsonFinishSubscriptionStore(daemon.paseoHome, "finish-followup-reports.json");
    const readReport = async () => (await savedReports().list()).find(({ id }) => id === reportId);
    const saved = replay ? await readReport() : undefined;
    const sourceMessageId = JSON.stringify([serverId, childId, reportId]);
    const thread = new TopicThreadStore(daemon.paseoHome);
    if (topicReport) {
      expect(saved?.report).toMatchObject({ id: reportId });
      expect(await topicReport).toMatchObject({ sourceMessageId });
      const stop = await request(
        socket,
        {
          type: "cancel_agent_request",
          agentId: mainAgentId,
        },
        "cancel_agent_response",
      );
      expect(stop.payload.error).toBeNull();
      releaseMain.resolve();
      const checkpoint = await request(
        socket,
        {
          type: "wait_for_finish_request",
          agentId: mainAgentId,
          timeoutMs: 4000,
        },
        "wait_for_finish_response",
      );
      expect(checkpoint.payload.status).toBe("idle");
      expect(wake).not.toHaveBeenCalled();
      const resumed = await request(
        socket,
        {
          type: "send_agent_message_request",
          agentId: mainAgentId,
          messageId: randomUUID(),
          text: "Continue after Stop",
        },
        "send_agent_message_response",
      );
      expect(resumed.payload.accepted).toBe(true);
    }
    releaseChild.resolve();
    releaseMain.resolve();
    const checkDelivery = async () => {
      expect(await readReport()).toBeUndefined();
      expect(wake).toHaveBeenCalledTimes(wakes);
      const entries = (await thread.list(scope)).filter(
        ({ origin }) => origin === "subagent_report",
      );
      expect(entries).toEqual(
        topic
          ? [
              expect.objectContaining({
                sourceMessageId,
                topicKey: taskId ? `task:${taskId}` : `msg:${rootMessageId}`,
                reportStatus: "completed",
                text: summary,
              }),
            ]
          : [],
      );
    };
    await vi.waitFor(checkDelivery, { timeout: 8000 });
    if (!topic) {
      const unreported = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: childId, prompt: nextAssignment, notifyOnFinish: false },
      });
      expect(unreported.isError, JSON.stringify(unreported.content)).not.toBe(true);
      const unreportedId = unreported.structuredContent?.messageId;
      expect(unreportedId).toEqual(expect.any(String));
      await nextChildReady.promise;
      const late = await childTools.callTool({
        name: "report_to_parent",
        arguments: { summary: summary + " This is a late retry." },
      });
      expect(late.isError).toBe(true);
      expect(JSON.stringify(late.content)).toContain("Pass the exact dispatch receipt");
      expect(await savedReports().list()).toEqual([]);
      releaseNextChild.resolve();
      // The later unreported assignment exercises the same reminder queue.
      await vi.waitFor(
        () =>
          expect(missingReport).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(
              `without calling report_to_parent for dispatch ${unreportedId}`,
            ),
          ),
        { timeout: 9000 },
      );
      expect(wake).toHaveBeenCalledTimes(wakes);
    }
    if (saved) {
      const firstHome = daemon.paseoHome;
      await childTools.close();
      await mainTools.close();
      socket.terminate();
      await daemon.daemon.stop();
      await savedReports().put(saved);
      const restarted = await startDaemon(context, {
        mcpEnabled: true,
        paseoHomeRoot: dirname(firstHome),
        staticDir: daemon.staticDir,
        resumeOnStartup: false,
        agentClients: agentClients(),
      });
      expect(restarted.paseoHome).toBe(firstHome);
      await vi.waitFor(checkDelivery, { timeout: 8000 });
    }
  },
  TEST_TIMEOUT,
);

test.for([
  "single dispatch",
  "distinct turns",
  "reused turn",
  "reused turn after restart",
] as const)(
  "requires exact parent report receipts only when the dispatch history is ambiguous (%s)",
  async (scenario, context) => {
    const hasHistory = scenario !== "single dispatch";
    const reusesTurnId = scenario === "reused turn" || scenario === "reused turn after restart";
    const replaysReport = scenario === "reused turn after restart";
    const roots = ["First topic assignment", "Second topic assignment"];
    const assignments = ["Inspect the first result", "Inspect the second result"];
    const mainGates = roots.map(() => Promise.withResolvers<void>());
    const mainStarted = roots.map(() => Promise.withResolvers<void>());
    const childGates = assignments.map(() => Promise.withResolvers<void>());
    const started = assignments.map(() => Promise.withResolvers<string>());
    context.onTestFinished(() => {
      for (const gate of [...mainGates, ...childGates]) gate.resolve();
    });
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        async beforeTurnComplete(prompt) {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          const rootIndex = roots.findIndex((root) => text.includes(root));
          if (rootIndex >= 0) {
            mainStarted[rootIndex]!.resolve();
            return mainGates[rootIndex]!.promise;
          }
          const childIndex = assignments.findIndex((assignment) => text.includes(assignment));
          if (childIndex < 0) return;
          started[childIndex]!.resolve(text);
          await childGates[childIndex]!.promise;
        },
      }),
    });
    const capabilities = {
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.workspaceTopicThreads]: true,
    };
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, capabilities);
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Reassigned specialist",
        topic: {},
        mainAgent: { config },
      }),
    );
    const mainAgentId = mainAgent!.id;
    const scope = { workspaceId: workspace.id, mainAgentId };
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
    const childTools = await connectTopicTaskTools(context, daemon, child.id);
    const rootIds = roots.map(() => randomUUID());
    const dispatch = async (index: number) => {
      const root = await request(
        socket,
        {
          type: "send_agent_message_request",
          agentId: mainAgentId,
          messageId: rootIds[index],
          text: roots[index]!,
        },
        "send_agent_message_response",
      );
      expect(root.payload.accepted).toBe(true);
      await mainStarted[index]!.promise;
      const sent = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: child.id, prompt: assignments[index], notifyOnFinish: false },
      });
      expect(sent.isError, JSON.stringify(sent.content)).not.toBe(true);
      expect(sent.structuredContent).toMatchObject({
        topicDelegation: { rootMessageId: rootIds[index] },
      });
      const prompt = await started[index]!.promise;
      const prefix =
        "For report_to_parent on this assignment, pass this dispatch argument exactly: ";
      const suffix = ". Keep this receipt with this assignment if you report after the turn ends.";
      const line = prompt.split("\n").find((item) => item.startsWith(prefix));
      if (!line?.endsWith(suffix)) throw new Error("Missing assignment receipt");
      return parentReportDispatchSchema.parse(
        JSON.parse(line.slice(prefix.length, -suffix.length)),
      );
    };
    const first = hasHistory ? await dispatch(0) : undefined;
    mainGates[0]!.resolve();
    childGates[0]!.resolve();
    await vi.waitFor(() => {
      expect(manager.hasInFlightRun(mainAgentId)).toBe(false);
      expect(manager.hasInFlightRun(child.id)).toBe(false);
    });
    if (reusesTurnId && first) {
      const reset = await mainTools.callTool({
        name: "reset_agent_session",
        arguments: { agentId: child.id },
      });
      expect(reset.structuredContent).toMatchObject({ success: true });
    }
    const second = await dispatch(1);
    const delegations = manager.topicDelegations!;
    if (first) {
      await vi.waitFor(async () => {
        expect(
          (await delegations.anchors(scope)).flatMap((anchor) => anchor.delegations ?? []),
        ).toEqual([
          expect.objectContaining({ messageId: first.messageId, turnId: "fake-turn-0" }),
          expect.objectContaining({
            messageId: second.messageId,
            turnId: reusesTurnId ? "fake-turn-0" : "fake-turn-1",
            status: "running",
          }),
        ]);
      });
    }
    const submit = async (args: Record<string, unknown>) => {
      const result = await childTools.callTool({ name: "report_to_parent", arguments: args });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued" });
      return result.structuredContent?.messageId;
    };
    const oldSummary = "The first inspection is complete.";
    const forgedSummary = "Mismatched assignment and run.";
    const redline = "A human must authorize this action.";
    const thread = new TopicThreadStore(daemon.paseoHome);
    const readQueued = () =>
      createJsonFinishSubscriptionStore(daemon.paseoHome, "finish-followup-reports.json").list();
    if (first) {
      const before = await delegations.anchors(scope);
      const late = await childTools.callTool({
        name: "report_to_parent",
        arguments: { summary: oldSummary },
      });
      expect(late.isError).toBe(true);
      expect(JSON.stringify(late.content)).toContain("Pass the exact dispatch receipt");
      expect(await readQueued()).toEqual([]);
      expect(await delegations.anchors(scope)).toEqual(before);
      expect(await thread.list(scope)).not.toContainEqual(
        expect.objectContaining({ origin: "subagent_report" }),
      );
    }
    const oldReport = first ? await submit({ summary: oldSummary, dispatch: first }) : undefined;
    if (first) {
      const forged = await childTools.callTool({
        name: "report_to_parent",
        arguments: {
          summary: forgedSummary,
          dispatch: { messageId: second.messageId, runToken: first.runToken },
        },
      });
      expect(forged.isError).toBe(true);
      expect(JSON.stringify(forged.content)).toContain("assignment receipt could not be verified");
    }
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let restoreReportHooks: (() => void) | undefined;
    if (replaysReport) {
      const dispatchReport = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
      const delivery = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
      delivery.mockImplementation(async function (this: VoiceAssistantWebSocketServer, ...args) {
        if (!args[1].prompt.includes(redline)) return dispatchReport.apply(this, args);
        held.resolve();
        await release.promise;
      });
      const recordReport = delegations.recordReport.bind(delegations);
      const complete = vi.spyOn(delegations, "recordReport").mockImplementation(async (...args) => {
        if (args[0].messageId === second.messageId && args[2] === "blocked") {
          throw new Error("Interrupted before completing the recorded report association");
        }
        await recordReport(...args);
      });
      restoreReportHooks = () => {
        delivery.mockRestore();
        complete.mockRestore();
        release.resolve();
      };
      context.onTestFinished(restoreReportHooks);
    }
    const currentReport = await submit({
      status: "blocked",
      blockerCategory: "redline",
      summary: redline,
      ...(first ? { dispatch: second } : {}),
    });
    let reader = socket;
    let reportStore = delegations;
    if (replaysReport) {
      await held.promise;
      expect(await readQueued()).toContainEqual(
        expect.objectContaining({
          id: currentReport,
          rootMessageId: rootIds[1],
          reportTurnId: "fake-turn-0",
        }),
      );
      const secondDispatch = (await delegations.anchors(scope))
        .flatMap((anchor) => anchor.delegations ?? [])
        .find(({ messageId }) => messageId === second.messageId);
      expect(secondDispatch?.reportIds ?? []).toEqual([]);
      mainGates[1]!.resolve();
      childGates[1]!.resolve();
      await daemon.daemon.stop();
      restoreReportHooks?.();
      const restarted = await startDaemon(context, {
        paseoHomeRoot: dirname(daemon.paseoHome),
        staticDir: daemon.staticDir,
        resumeOnStartup: false,
        agentClients: createTestAgentClients(),
      });
      ({ socket: reader } = await restarted.connect(
        CURRENT_CLIENT,
        CURRENT_APP_VERSION,
        capabilities,
      ));
      reportStore = restarted.daemon.agentManager.topicDelegations!;
    }
    await vi.waitFor(
      async () => {
        expect(
          (await reportStore.anchors(scope)).flatMap((anchor) => anchor.delegations ?? []),
        ).toEqual([
          ...(first
            ? [expect.objectContaining({ messageId: first.messageId, reportIds: [oldReport] })]
            : []),
          expect.objectContaining({ messageId: second.messageId, reportIds: [currentReport] }),
        ]);
        const entries = (await thread.list(scope)).filter(
          ({ origin }) => origin === "subagent_report",
        );
        expect(entries).toEqual(
          expect.arrayContaining([
            ...(first
              ? [expect.objectContaining({ text: oldSummary, rootMessageId: rootIds[0] })]
              : []),
            expect.objectContaining({
              text: redline,
              rootMessageId: rootIds[1],
              reportStatus: "blocked",
              blockerCategory: "redline",
            }),
          ]),
        );
        expect(entries.find(({ text }) => text === redline)?.taskId).toBeUndefined();
        expect(entries.map(({ text }) => text)).not.toContain(forgedSummary);
      },
      { timeout: 8000 },
    );
    const { payload } = await request(
      reader,
      {
        type: "workspace.durable_item.list.request",
        workspaceId: workspace.id,
        statusFilter: "pending",
      },
      "workspace.durable_item.list.response",
    );
    expect(payload.items).toContainEqual(
      expect.objectContaining({
        kind: "decision",
        summary: redline,
        rootMessageId: rootIds[1],
        sourceAgentId: child.id,
      }),
    );
  },
  TEST_TIMEOUT,
);

test(
  "preserves report bypass for lightweight topics and bound tasks with archived collaborators, verification, or blockers",
  async (context) => {
    const push = vi.fn(async () => {});
    const lightRequest = "Research the lightweight topic";
    const lightAssignment = "Run the lightweight report scenario";
    const lightMainReady = Promise.withResolvers<void>();
    const lightChildReady = Promise.withResolvers<string>();
    const releaseLightMain = Promise.withResolvers<void>();
    const childTurns = Promise.withResolvers<void>();
    context.onTestFinished(() => {
      releaseLightMain.resolve();
      childTurns.resolve();
    });
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        async beforeTurnComplete(prompt) {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (text.includes(lightAssignment)) {
            lightChildReady.resolve(text);
            await childTurns.promise;
            return;
          }
          if (text.includes(lightRequest)) {
            lightMainReady.resolve();
            await releaseLightMain.promise;
          }
          if (text.includes("Run the bound report scenario")) await childTurns.promise;
        },
      }),
      pushNotificationSender: { send: push },
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.workspaceTopicThreads]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Four bypass cases",
        topic: { summary: "Four bypass cases" },
        mainAgent: { config },
      }),
    );
    const mainAgentId = topic.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    const workspaceId = topic.workspace.id;
    const manager = daemon.daemon.agentManager;
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const threadStore = new TopicThreadStore(daemon.paseoHome);

    const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
    async function bindLead(agentId: string, taskId: string) {
      const dispatched = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: {
          agentId,
          prompt: "Run the bound report scenario",
          notifyOnFinish: false,
          taskBinding: { taskId },
        },
      });
      expect(dispatched.structuredContent).toMatchObject({ taskId });
      return vi.waitFor(() =>
        parentReportDispatchSchema.parse(manager.captureDelegationReport(agentId)),
      );
    }

    // Case 1: Lightweight untasked msg:<root> completion ensures anchor and lands silently.
    const lightRootId = randomUUID();
    const lightChild = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
      },
    });
    const lightTools = await connectTopicTaskTools(context, daemon, lightChild.id);
    const lightAnchorUpdated = waitForSession(socket, "light anchor", (message) =>
      message.type === "workspace.topic.anchor.updated" &&
      message.payload.anchor.topicKey === `msg:${lightRootId}`
        ? message.payload.anchor
        : undefined,
    );
    const root = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        messageId: lightRootId,
        text: lightRequest,
      },
      "send_agent_message_response",
    );
    expect(root.payload.accepted).toBe(true);
    const lightAnchor = await lightAnchorUpdated;
    await lightMainReady.promise;
    const lightDispatch = await mainTools.callTool({
      name: "send_agent_prompt",
      arguments: {
        agentId: lightChild.id,
        prompt: lightAssignment,
        notifyOnFinish: false,
        deliveryIntent: "silent",
      },
    });
    expect(lightDispatch.structuredContent).toMatchObject({
      topicDelegation: { rootMessageId: lightRootId },
    });
    releaseLightMain.resolve();
    const lightPrompt = await lightChildReady.promise;
    const receiptPrefix =
      "For report_to_parent on this assignment, pass this dispatch argument exactly: ";
    const receiptSuffix =
      ". Keep this receipt with this assignment if you report after the turn ends.";
    const receiptLine = lightPrompt.split("\n").find((line) => line.startsWith(receiptPrefix));
    if (!receiptLine?.endsWith(receiptSuffix)) throw new Error("Missing assignment receipt");
    const lightReceipt = parentReportDispatchSchema.parse(
      JSON.parse(receiptLine.slice(receiptPrefix.length, -receiptSuffix.length)),
    );
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgentId)).toBe(false));
    await manager.flush();
    const readMainTimeline = async () => {
      const stored = await daemon.daemon.agentStorage.get(mainAgentId);
      if (!stored) throw new Error("Missing stored Main Control");
      return (await manager.readStoredTimeline(stored, { limit: 0 })).rows;
    };
    const mainTimelineBeforeReports = await readMainTimeline();
    const lightThreadUpdated = waitForSession(socket, "light thread", (message) =>
      message.type === "workspace.topic.thread.updated" &&
      message.payload.entry.topicKey === `msg:${lightRootId}`
        ? message.payload.entry
        : undefined,
    );
    const lightResult = await lightTools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "completed",
        summary: "Lightweight research complete.",
        dispatch: lightReceipt,
      },
    });
    expect(lightResult.isError, JSON.stringify(lightResult)).not.toBe(true);
    const lightEntry = await lightThreadUpdated;
    expect(lightAnchor.rootMessageId).toBe(lightRootId);
    expect(lightEntry).toMatchObject({
      topicKey: `msg:${lightRootId}`,
      rootMessageId: lightRootId,
      origin: "subagent_report",
      reportStatus: "completed",
      text: "Lightweight research complete.",
    });
    expect(manager.hasInFlightRun(mainAgentId)).toBe(false);

    // Case 2: Archived old collaborator does not block sole active lead completion.
    const archivedTaskId = "archived-collab-task";
    const oldCollab = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [TASK_ID_LABEL]: archivedTaskId,
      },
    });
    const oldCollabStored = await daemon.daemon.agentStorage.get(oldCollab.id);
    if (!oldCollabStored) throw new Error("Expected stored collaborator record");
    await daemon.daemon.agentStorage.upsert({
      ...oldCollabStored,
      archivedAt: new Date().toISOString(),
    });
    const activeLead = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TASK_ID_LABEL]: archivedTaskId,
      },
    });
    await ledger.upsert(workspaceId, {
      taskId: archivedTaskId,
      title: "Archived collaborator task",
      status: "in_progress",
      leadAgentId: activeLead.id,
      participants: [
        { agentId: oldCollab.id, boundBy: mainAgentId },
        { agentId: activeLead.id, boundBy: mainAgentId },
      ],
    });
    const archivedDispatch = await bindLead(activeLead.id, archivedTaskId);
    const activeLeadTools = await connectTopicTaskTools(context, daemon, activeLead.id);
    const archivedThreadUpdated = waitForSession(socket, "archived collab thread", (message) =>
      message.type === "workspace.topic.thread.updated" &&
      message.payload.entry.taskId === archivedTaskId
        ? message.payload.entry
        : undefined,
    );
    const archivedResult = await activeLeadTools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "completed",
        summary: "Sole active lead finished.",
        dispatch: archivedDispatch,
      },
    });
    expect(archivedResult.isError, JSON.stringify(archivedResult)).not.toBe(true);
    expect(await archivedThreadUpdated).toMatchObject({
      taskId: archivedTaskId,
      reportStatus: "completed",
      text: "Sole active lead finished.",
    });
    expect(await ledger.list(workspaceId)).toContainEqual(
      expect.objectContaining({ taskId: archivedTaskId, status: "completed" }),
    );
    expect(manager.hasInFlightRun(mainAgentId)).toBe(false);

    // Case 3: Verifying task single-lead completion bypasses Main Control wakeup.
    const verifyingTaskId = "verifying-task";
    const verifyingLead = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TASK_ID_LABEL]: verifyingTaskId,
      },
    });
    await ledger.upsert(workspaceId, {
      taskId: verifyingTaskId,
      title: "Verifying task",
      status: "verifying",
      leadAgentId: verifyingLead.id,
      participants: [{ agentId: verifyingLead.id, boundBy: mainAgentId }],
    });
    const verifyingDispatch = await bindLead(verifyingLead.id, verifyingTaskId);
    const verifyingTools = await connectTopicTaskTools(context, daemon, verifyingLead.id);
    const verifyingThreadUpdated = waitForSession(socket, "verifying thread", (message) =>
      message.type === "workspace.topic.thread.updated" &&
      message.payload.entry.taskId === verifyingTaskId
        ? message.payload.entry
        : undefined,
    );
    const verifyingResult = await verifyingTools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "completed",
        summary: "Verification passed.",
        dispatch: verifyingDispatch,
      },
    });
    expect(verifyingResult.isError, JSON.stringify(verifyingResult)).not.toBe(true);
    expect(await verifyingThreadUpdated).toMatchObject({
      taskId: verifyingTaskId,
      reportStatus: "completed",
    });
    expect(await ledger.list(workspaceId)).toContainEqual(
      expect.objectContaining({ taskId: verifyingTaskId, status: "completed" }),
    );
    expect(manager.hasInFlightRun(mainAgentId)).toBe(false);

    // Case 4: Routine single-lead blocked question lands on topic card without waking Main Control,
    // while keeping notifyPersistedBlockedSubagentReport and blockingQuestionGeneration.
    const blockedTaskId = "routine-blocked-task";
    const blockedLead = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TASK_ID_LABEL]: blockedTaskId,
      },
    });
    await ledger.upsert(workspaceId, {
      taskId: blockedTaskId,
      title: "Routine blocked task",
      status: "in_progress",
      leadAgentId: blockedLead.id,
      participants: [{ agentId: blockedLead.id, boundBy: mainAgentId }],
    });
    const blockedNotifySpy = vi.spyOn(manager, "notifyPersistedBlockedSubagentReport");
    context.onTestFinished(() => blockedNotifySpy.mockRestore());
    const blockedDispatch = await bindLead(blockedLead.id, blockedTaskId);
    const blockedTools = await connectTopicTaskTools(context, daemon, blockedLead.id);
    const blockedThreadUpdated = waitForSession(socket, "blocked thread", (message) =>
      message.type === "workspace.topic.thread.updated" &&
      message.payload.entry.taskId === blockedTaskId
        ? message.payload.entry
        : undefined,
    );
    const blockedResult = await blockedTools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "blocked",
        summary: "Should we keep backward compat flag?",
        dispatch: blockedDispatch,
      },
    });
    expect(blockedResult.isError, JSON.stringify(blockedResult)).not.toBe(true);
    expect(await blockedThreadUpdated).toMatchObject({
      taskId: blockedTaskId,
      origin: "subagent_report",
      reportStatus: "blocked",
      text: "Should we keep backward compat flag?",
    });
    const blockedTask = (await ledger.list(workspaceId)).find((t) => t.taskId === blockedTaskId);
    expect(blockedTask).toMatchObject({
      status: "awaiting_decision",
      blockingQuestion: "Should we keep backward compat flag?",
      blockingQuestionGeneration: expect.any(String),
    });
    expect(blockedNotifySpy).toHaveBeenCalledTimes(1);
    expect(manager.hasInFlightRun(mainAgentId)).toBe(false);
    await expect(readMainTimeline()).resolves.toEqual(mainTimelineBeforeReports);
    expect(await threadStore.list({ workspaceId, mainAgentId }, `task:${blockedTaskId}`)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reportStatus: "blocked", origin: "subagent_report" }),
      ]),
    );

    // Escalated blocked report (escalateToParent: true) DOES wake Main Control.
    await openInteractiveAgent(socket, mainAgentId);
    const escalatedResult = await blockedTools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "blocked",
        summary: "Need cross-track reprioritization.",
        escalateToParent: true,
        dispatch: blockedDispatch,
      },
    });
    expect(escalatedResult.isError, JSON.stringify(escalatedResult)).not.toBe(true);
    await vi.waitFor(
      () =>
        expect(manager.getTimeline(mainAgentId)).toContainEqual(
          expect.objectContaining({
            type: "tool_call",
            agentMessage: expect.objectContaining({
              reportStatus: "blocked",
              escalateToParent: true,
              text: expect.stringContaining("Need cross-track reprioritization."),
            }),
          }),
        ),
      { timeout: 8_000 },
    );
  },
  TEST_TIMEOUT,
);

test(
  "stamps authoritative turn topic attribution on live stream and timeline fetch and updates mid-turn via assign_topic_attribution",
  async (context) => {
    const turnReady = Promise.withResolvers<void>();
    const releaseReply = Promise.withResolvers<void>();
    let turnNumber = 0;
    const baseClients = createTestAgentClients();
    const baseCodex = baseClients.codex;
    if (!baseCodex) throw new Error("Expected fake codex client");
    const wrapSession = (
      session: Awaited<ReturnType<typeof baseCodex.createSession>>,
    ): typeof session => {
      const listeners = new Set<
        (event: import("./agent/agent-sdk-types.js").AgentStreamEvent) => void
      >();
      const baseSubscribe = session.subscribe.bind(session);
      return Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
        subscribe(
          listener: (event: import("./agent/agent-sdk-types.js").AgentStreamEvent) => void,
        ) {
          listeners.add(listener);
          const unsub = baseSubscribe(listener);
          return () => {
            listeners.delete(listener);
            unsub();
          };
        },
        async startTurn(
          prompt: AgentPromptInput,
          options?: import("./agent/agent-sdk-types.js").AgentRunOptions,
        ) {
          turnNumber += 1;
          const currentTurn = turnNumber;
          const turnId = `custom-turn-${currentTurn}`;
          const emit = (event: import("./agent/agent-sdk-types.js").AgentStreamEvent) => {
            for (const listener of listeners) listener(event);
          };
          void (async () => {
            emit({ type: "turn_started", provider: "codex", turnId });
            if (currentTurn === 1) {
              emit({
                type: "timeline",
                provider: "codex",
                turnId,
                item: { type: "assistant_message", text: "Topic A opened." },
              });
              emit({ type: "turn_completed", provider: "codex", turnId });
              return;
            }
            turnReady.resolve();
            await releaseReply.promise;
            emit({
              type: "timeline",
              provider: "codex",
              turnId,
              item: { type: "assistant_message", text: "Reply routed to topic A." },
            });
            emit({ type: "turn_completed", provider: "codex", turnId });
          })();
          void prompt;
          void options;
          return { turnId };
        },
      });
    };
    const customCodex: typeof baseCodex = Object.assign(
      Object.create(Object.getPrototypeOf(baseCodex)),
      baseCodex,
      {
        createSession: async (...args: Parameters<typeof baseCodex.createSession>) =>
          wrapSession(await baseCodex.createSession(...args)),
        resumeSession: async (...args: Parameters<typeof baseCodex.resumeSession>) =>
          wrapSession(await baseCodex.resumeSession(...args)),
      },
    );
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: { ...baseClients, codex: customCodex },
    });
    context.onTestFinished(() => releaseReply.resolve());
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.workspaceTopicThreads]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const topic = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Attribution workspace",
        topic: { summary: "Attribution workspace" },
        mainAgent: { config },
      }),
    );
    const mainAgentId = topic.mainAgent?.id;
    if (!mainAgentId) throw new Error("Expected a Main Control agent");
    const workspaceId = topic.workspace.id;
    const manager = daemon.daemon.agentManager;
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    await openInteractiveAgent(socket, mainAgentId);

    const streamEvents: Array<Response<"agent_stream">["payload"]["event"]> = [];
    const onMessage = (raw: RawData) => {
      const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(raw.toString()));
      if (!parsed.success || parsed.data.type !== "session") return;
      const msg = parsed.data.message;
      if (msg.type === "agent_stream" && msg.payload.agentId === mainAgentId) {
        streamEvents.push(msg.payload.event);
      }
    };
    socket.on("message", onMessage);
    context.onTestFinished(() => socket.off("message", onMessage));

    const firstMsgId = "msg-topic-a";
    const firstResp = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        messageId: firstMsgId,
        text: "Start topic A",
      },
      "send_agent_message_response",
    );
    expect(firstResp.payload.accepted).toBe(true);
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgentId)).toBe(false));
    await ledger.upsert(workspaceId, {
      taskId: "task-a",
      title: "Topic A",
      status: "in_progress",
      rootMessageId: firstMsgId,
    });
    await new TopicThreadStore(daemon.paseoHome).upsertAnchor({
      workspaceId,
      mainAgentId,
      topicKey: "task:task-a",
      taskId: "task-a",
      rootMessageId: firstMsgId,
      rootPromptText: "Start topic A",
      title: "Topic A",
    });

    // Send an unscoped second user message; during its turn, Main Control attributes it to task:task-a.
    const secondMsgId = "msg-followup-a";
    const secondResp = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        messageId: secondMsgId,
        text: "Continue topic A with one more detail",
      },
      "send_agent_message_response",
    );
    expect(secondResp.payload.accepted).toBe(true);
    await turnReady.promise;

    const mainTools = new Client({ name: "main", version: "1" });
    context.onTestFinished(() => mainTools.close());
    await mainTools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${mainAgentId}`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${manager.getMcpAuthToken(mainAgentId)}` },
          },
        },
      ),
    );
    const anchorUpdated = waitForSession(socket, "attributed anchor", (message) =>
      message.type === "workspace.topic.anchor.updated" &&
      message.payload.anchor.topicKey === "task:task-a" &&
      message.payload.anchor.attributedMessages?.some(
        (entry) => entry.sourceMessageId === secondMsgId,
      )
        ? message.payload.anchor
        : undefined,
    );
    const assignResult = await mainTools.callTool({
      name: "assign_topic_attribution",
      arguments: {
        sourceMessageIds: [secondMsgId],
        targetTopicKey: "task:task-a",
      },
    });
    expect(assignResult.isError, JSON.stringify(assignResult)).not.toBe(true);
    expect(assignResult.structuredContent).toEqual({
      topicKey: "task:task-a",
      taskId: "task-a",
      rootMessageId: firstMsgId,
      attributedMessageIds: [secondMsgId],
      mode: "attach",
    });
    const updatedAnchor = await anchorUpdated;
    expect(updatedAnchor.attributedMessages).toEqual([
      { sourceMessageId: secondMsgId, mode: "attach", attributedAt: expect.any(String) },
    ]);

    releaseReply.resolve();
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgentId)).toBe(false));

    // Verify live agent_stream carried authoritative topic stamps.
    expect(streamEvents).toContainEqual(
      expect.objectContaining({
        type: "turn_started",
        topicKey: `msg:${firstMsgId}`,
        rootMessageId: firstMsgId,
      }),
    );
    expect(streamEvents).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        topicKey: "task:task-a",
        taskId: "task-a",
        rootMessageId: firstMsgId,
        item: expect.objectContaining({
          type: "assistant_message",
          text: "Reply routed to topic A.",
        }),
      }),
    );

    // Verify fetch_agent_timeline_response carries the same authoritative topic stamps.
    const timelineResp = await request(
      socket,
      { type: "fetch_agent_timeline_request", agentId: mainAgentId },
      "fetch_agent_timeline_response",
    );
    expect(timelineResp.payload.entries).toContainEqual(
      expect.objectContaining({
        topicKey: `msg:${firstMsgId}`,
        rootMessageId: firstMsgId,
        item: expect.objectContaining({ type: "assistant_message", text: "Topic A opened." }),
      }),
    );
    expect(timelineResp.payload.entries).toContainEqual(
      expect.objectContaining({
        topicKey: "task:task-a",
        taskId: "task-a",
        rootMessageId: firstMsgId,
        item: expect.objectContaining({
          type: "assistant_message",
          text: "Reply routed to topic A.",
        }),
      }),
    );
  },
  TEST_TIMEOUT,
);

test(
  "clears only the specialist finish covered by its source topic through the read RPC",
  async (context) => {
    const gates = new Map(
      ["A", "B", "C"].map((topic) => [`Delegate read ${topic}`, Promise.withResolvers<void>()]),
    );
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        beforeTurnComplete: async (prompt) => {
          const rendered = JSON.stringify(prompt);
          for (const [text, gate] of gates) {
            if (rendered.includes(text)) await gate.promise;
          }
        },
      }),
    });
    context.onTestFinished(() => {
      for (const gate of gates.values()) gate.resolve();
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir, modeId: "default" };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Read specialist conclusions",
        topic: {},
        mainAgent: { config },
      }),
    );
    const scope = { workspaceId: workspace.id, mainAgentId: mainAgent!.id };
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: scope.mainAgentId, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const tools = new Client({ name: "read-specialist", version: "1" });
    context.onTestFinished(() => tools.close());
    await tools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${child.id}`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${manager.getMcpAuthToken(child.id)}` },
          },
        },
      ),
    );
    const delegation = manager.topicDelegations!;
    async function reportAndFinish(
      topic: string,
      beforeFinish?: (target: { topicKey: string; timestampMs: number }) => Promise<void>,
    ) {
      const messageId = randomUUID();
      const rootMessageId = `root-${topic}`;
      const topicKey = `msg:${rootMessageId}`;
      const prompt = `Delegate read ${topic}`;
      await delegation.admit({
        ...scope,
        rootMessageId,
        rootPromptText: prompt,
        messageId,
        agentId: child.id,
        serverId: daemon.daemon.getServerId(),
        explicitlyAssigned: true,
        reportRequired: true,
      });
      const sent = Promise.withResolvers<void>();
      const run = (async () => {
        for await (const event of manager.streamAgent(child.id, prompt, {
          clientMessageId: messageId,
        })) {
          if (event.type === "turn_started") sent.resolve();
        }
      })();
      await sent.promise;
      const dispatch = parentReportDispatchSchema.parse(manager.captureDelegationReport(child.id));
      expect(dispatch.messageId).toBe(messageId);
      const report = await tools.callTool({
        name: "report_to_parent",
        arguments: { status: "completed", summary: `Finished ${topic}`, dispatch },
      });
      expect(report.isError).toBeFalsy();
      if (!beforeFinish) {
        gates.get(prompt)!.resolve();
        await run;
      }
      let timestampMs = 0;
      await vi.waitFor(async () => {
        const { payload } = await request(
          socket,
          { type: "workspace.topic.list_entries.request", ...scope },
          "workspace.topic.list_entries.response",
        );
        const entry = payload.entries.find(
          (candidate) => candidate.topicKey === topicKey && candidate.origin === "subagent_report",
        );
        expect(entry).toMatchObject({ authorAgentId: child.id, reportStatus: "completed" });
        timestampMs = Date.parse(entry!.updatedAt);
      });
      const target = { topicKey, timestampMs };
      if (beforeFinish) {
        await beforeFinish(target);
        gates.get(prompt)!.resolve();
        await run;
      }
      return target;
    }
    const mark = async (target: { topicKey: string; timestampMs: number }) => {
      const { payload } = await request(
        socket,
        { type: "workspace.topic_read.mark.request", ...scope, ...target, mode: "read" },
        "workspace.topic_read.mark.response",
      );
      expect(payload.error).toBeNull();
    };

    const a = await reportAndFinish("A");
    const firstAttention = manager.getAgent(child.id)?.attention;
    expect(firstAttention).toMatchObject({ requiresAttention: true, attentionReason: "finished" });
    const b = await reportAndFinish("B");
    const secondAttention = manager.getAgent(child.id)?.attention;
    expect(secondAttention).toMatchObject({ requiresAttention: true, attentionReason: "finished" });
    expect(secondAttention).not.toEqual(firstAttention);
    await mark(a);
    expect(manager.getAgent(child.id)?.attention).toEqual(secondAttention);
    const live = manager.getAgent(child.id)!;
    live.pendingPermissions.set("pending-approval", {} as never);
    await mark(b);
    expect(manager.getAgent(child.id)?.attention).toEqual(secondAttention);
    live.pendingPermissions.clear();
    await mark(b);
    expect(manager.getAgent(child.id)?.attention).toEqual({ requiresAttention: false });

    await reportAndFinish("C", async (target) => {
      expect(manager.getAgent(child.id)?.lifecycle).toBe("running");
      await mark(target);
    });
    await vi.waitFor(() => {
      expect(manager.getAgent(child.id)?.lifecycle).toBe("idle");
      expect(manager.getAgent(child.id)?.attention).toEqual({ requiresAttention: false });
    });
  },
  TEST_TIMEOUT,
);

test(
  "isolates two delegations of one specialist across topic control and direct approvals",
  async (context) => {
    const reportTurn = Promise.withResolvers<void>();
    const finishReportTurn = Promise.withResolvers<void>();
    const reportDispatch = Promise.withResolvers<string>();
    const deliverReport = Promise.withResolvers<void>();
    const steer = vi.fn(async (): Promise<SteerResult> => ({ status: "unavailable" }));
    const followupGate = Promise.withResolvers<void>();
    const interruptedTurn = Promise.withResolvers<void>();
    const approvedTurn = Promise.withResolvers<void>();
    const finishQuickSteer = Promise.withResolvers<void>();
    const finishUncertainSteer = Promise.withResolvers<void>();
    const finishAcceptanceTurn = Promise.withResolvers<void>();
    const finishUnreviewableTurn = Promise.withResolvers<void>();
    const startTurn = vi.fn();
    const interrupt = vi.fn(() => interruptedTurn.resolve());
    context.onTestFinished(() => {
      finishReportTurn.resolve();
      deliverReport.resolve();
      followupGate.resolve();
      interruptedTurn.resolve();
      approvedTurn.resolve();
      finishQuickSteer.resolve();
      finishUncertainSteer.resolve();
      finishAcceptanceTurn.resolve();
      finishUnreviewableTurn.resolve();
    });
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onInterrupt: interrupt,
        onStartTurn: startTurn,
        steerActiveTurn: steer,
        beforeTurnComplete: async (prompt) => {
          if (typeof prompt !== "string") return;
          if (prompt.includes("Please say timeline test")) {
            reportTurn.resolve();
            await finishReportTurn.promise;
          }
          if (prompt.includes("Keep the receipt delivered")) await followupGate.promise;
          if (prompt.includes("Turn awaiting confirmed interruption"))
            await interruptedTurn.promise;
          if (prompt.includes("resume-proof.txt")) await approvedTurn.promise;
          if (prompt === "Quick steer target") await finishQuickSteer.promise;
          if (prompt === "Uncertain steer target") await finishUncertainSteer.promise;
          if (prompt === "Respond with exactly: Initial same-turn delivery")
            await finishAcceptanceTurn.promise;
          if (prompt === "Respond with exactly: File output") await finishUnreviewableTurn.promise;
        },
      }),
    });
    const capabilities = {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
      [CLIENT_CAPS.ownedSubscriptions]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
    };
    const { socket, info } = await daemon.connect(
      CURRENT_CLIENT,
      CURRENT_APP_VERSION,
      capabilities,
    );
    expect(info.features?.workspaceTopicControlV1).toBe(true);
    const { socket: second } = await daemon.connect(
      CURRENT_CLIENT,
      CURRENT_APP_VERSION,
      capabilities,
    );
    const { socket: legacy } = await daemon.connect(LEGACY_CLIENT);
    const config = { provider: "codex" as const, cwd: daemon.staticDir, modeId: "default" };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Topic control isolation",
        topic: { summary: "Keep the specialist's deliveries separate" },
        mainAgent: { config },
      }),
    );
    const mainAgentId = workspace.mainAgent!.id;
    const workspaceId = workspace.workspace.id;
    const scope = { workspaceId, mainAgentId };
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const delegationStore = manager.topicDelegations!;
    const topicAddress = (rootMessageId: string) => ({
      ...scope,
      rootMessageId,
      topicKey: `msg:${rootMessageId}`,
    });
    const a = topicAddress("control-root-a");
    const b = topicAddress("control-root-b");
    const start = async (address: typeof a, text: string) => {
      const messageId = randomUUID();
      await delegationStore.admit({
        ...scope,
        rootMessageId: address.rootMessageId,
        rootPromptText: text,
        messageId,
        agentId: child.id,
        serverId: daemon.daemon.getServerId(),
        explicitlyAssigned: true,
        reportRequired: true,
      });
      // Use the same admitted message ID and manager stream used by peer delivery.
      const iterator = manager.streamAgent(child.id, text, { clientMessageId: messageId });
      return (async () => {
        for await (const _event of iterator) {
          /* drain */
        }
      })();
    };
    const list = async (address: typeof a, client = socket) => {
      const {
        payload: { result },
      } = await request(
        client,
        {
          type: "workspace.topic.control.list.request",
          ...address,
        },
        "workspace.topic.control.list.response",
      );
      if (result.status !== "ok") throw new Error(`List failed: ${result.status}`);
      return result.snapshot.topics[0]!;
    };
    const legacyUpdates: string[] = [];
    legacy.on("message", (raw: RawData, binary) => {
      if (binary) return;
      const message = JSON.parse(raw.toString()).message;
      if (message?.type === "workspace.topic.control.updated") legacyUpdates.push(message.type);
    });
    const subscriptionId = randomUUID();
    const {
      payload: { result: subscription },
    } = await request(
      socket,
      {
        type: "workspace.topic.control.subscription.set.request",
        ...scope,
        subscriptionId,
        active: true,
      },
      "workspace.topic.control.subscription.set.response",
    );
    expect(subscription).toMatchObject({ status: "ok", subscriptionId, access: "write" });
    // A sibling source knows the client-selected ID and still cannot release it.
    await request(
      second,
      {
        type: "workspace.topic.control.subscription.set.request",
        ...scope,
        subscriptionId,
        active: false,
      },
      "workspace.topic.control.subscription.set.response",
    );
    const event = waitForSession(socket, "topic A control event", (message) =>
      message.type === "workspace.topic.control.updated" && message.payload.topicKey === a.topicKey
        ? message.payload
        : undefined,
    );
    const originalDispatch = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    const lateSummary = "A report persisted before B and delivered late. All checks passed.";
    const attachments = [
      { kind: "file", label: "a.txt", text: "Versioned file A" },
      {
        kind: "diff",
        label: "a.patch",
        text: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old A\n+new A\n",
      },
      {
        kind: "screenshot",
        label: "a.png",
        image: {
          mimeType: "image/png",
          dataBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNglzcGAACKAFokgK/UAAAAAElFTkSuQmCC",
        },
      },
    ] as const;
    dispatch.mockImplementation(async function (this: VoiceAssistantWebSocketServer, ...args) {
      if (args[1].prompt.includes(lateSummary)) {
        reportDispatch.resolve(args[1].id);
        await deliverReport.promise;
      }
      return originalDispatch.apply(this, args);
    });
    context.onTestFinished(() => dispatch.mockRestore());
    const aRun = start(a, "Please say timeline test");
    await reportTurn.promise;
    const childTools = new Client({ name: "topic-control-reporter", version: "1" });
    context.onTestFinished(() => childTools.close());
    await childTools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${child.id}`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${manager.getMcpAuthToken(child.id)}` },
          },
        },
      ),
    );
    for (const invalid of [
      { kind: "file", label: "oversized.txt", text: "测".repeat(1366) },
      { kind: "file", label: "path.txt", path: "a.txt" },
      {
        kind: "screenshot",
        label: "oversized.png",
        image: { mimeType: "image/png", dataBase64: "AAAA".repeat(21847) },
      },
      { ...attachments[2], image: { ...attachments[2].image, mimeType: "image/jpeg" } },
    ]) {
      const rejected = await childTools.callTool({
        name: "report_to_parent",
        arguments: { summary: "Invalid evidence", artifacts: [invalid] },
      });
      expect(rejected.isError).toBe(true);
    }
    const reportResult = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary: lateSummary, artifacts: attachments },
    });
    expect(reportResult.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
    });
    const reportId = await reportDispatch.promise;
    finishReportTurn.resolve();
    await aRun;
    expect(await event).toMatchObject({ subscriptionId, ...scope });
    const first = await list(a);
    const done = first.delegations[0]!;
    expect(done).toMatchObject({ state: "completed", conclusion: { resultKind: "final_body" } });
    if (!done.conclusion || !("evidenceRef" in done.conclusion))
      throw new Error("Missing A evidence");
    const evidence = done.conclusion.evidenceRef;

    const running = start(
      b,
      'Create a file named "topic-permission.txt" with the content "B only"',
    );
    let permission: Awaited<ReturnType<typeof list>>["permissions"][number] | undefined;
    await vi.waitFor(async () => {
      permission = (await list(b)).permissions[0];
      expect(permission).toMatchObject({ visibility: "actionable", state: "pending" });
    });
    if (!permission || permission.visibility !== "actionable")
      throw new Error("Missing B permission");
    const bPermission = permission;
    const unchanged = await list(a);
    expect(unchanged.permissions).toEqual([]);
    expect(unchanged.delegations).toEqual(first.delegations);
    expect(unchanged.reportCoverage.received).toBe(0);
    deliverReport.resolve();
    await vi.waitFor(async () => {
      expect(await list(a)).toMatchObject({
        reportCoverage: { required: 1, received: 1, reports: [{ state: "received" }] },
        acceptance: { state: "not_requested" },
      });
    });
    const reported = (await list(a)).reportCoverage.reports[0]!.evidenceRef!;
    async function topicWireResult(messageType: string, address: Record<string, unknown>) {
      const requestId = randomUUID();
      const result = waitForJsonFrame(socket, messageType, (frame) => {
        const message = frame.message;
        return message?.type === `${messageType}.response` &&
          message.payload.requestId === requestId
          ? message.payload.result
          : undefined;
      });
      send(socket, { type: `${messageType}.request`, ...address, requestId });
      return result;
    }
    const wireSnapshot = await topicWireResult("workspace.topic.control.list", a);
    expect(wireSnapshot).toMatchObject({
      status: "ok",
      snapshot: {
        topics: [
          {
            reportCoverage: {
              reports: [
                {
                  sourceMessageId: JSON.stringify([
                    daemon.daemon.getServerId(),
                    child.id,
                    reportId,
                  ]),
                  artifacts: attachments.map(({ kind, label }) => ({
                    kind,
                    label,
                    evidenceRef: {
                      ...done.turn,
                      evidenceId: expect.any(String),
                      evidenceRevision: reported.evidenceRevision,
                    },
                  })),
                },
              ],
            },
            milestones: [
              { phase: "report_received", evidenceRef: reported },
              { phase: "completed", evidenceRef: evidence },
              { phase: "started", turn: done.turn },
              { phase: "dispatched", turn: done.turn },
            ],
          },
        ],
      },
    });
    const artifactRefs: TopicControlEvidenceRef[] =
      wireSnapshot.snapshot.topics[0].reportCoverage.reports[0].artifacts.map(
        ({ evidenceRef }: { evidenceRef: TopicControlEvidenceRef }) => evidenceRef,
      );
    expect(new Set(artifactRefs.map(({ evidenceId }) => evidenceId)).size).toBe(3);
    expect(JSON.stringify(wireSnapshot)).not.toContain(attachments[0].text);
    expect(JSON.stringify(wireSnapshot)).not.toContain(attachments[2].image.dataBase64);
    for (const [index, artifact] of attachments.entries()) {
      const ref = artifactRefs[index]!;
      const requestEvidence = { ...ref, delegationId: done.delegationId };
      expect(
        await topicWireResult("workspace.topic.control.evidence.get", { ...a, ...requestEvidence }),
      ).toMatchObject({
        status: "ok",
        evidenceRef: ref,
        content: { kind: "entries", entries: [{ text: "", ...artifact }] },
      });
      expect(
        await topicWireResult("workspace.topic.control.evidence.get", { ...b, ...requestEvidence }),
      ).toEqual({ status: "unavailable" });
    }
    const reportedEvidence = await request(
      socket,
      {
        type: "workspace.topic.control.evidence.get.request",
        ...a,
        ...reported,
        delegationId: done.delegationId,
      },
      "workspace.topic.control.evidence.get.response",
    );
    expect(reportedEvidence.payload.result).toMatchObject({
      status: "ok",
      content: { kind: "summary", verificationGaps: ["未记录验证证据"] },
    });
    expect(first.delegations[0]?.conclusion?.verificationGaps).toEqual(["未记录验证证据"]);
    expect((await list(b)).reportCoverage.received).toBe(0);
    const getEvidence = (address: typeof a, evidenceRevision = evidence.evidenceRevision) =>
      request(
        socket,
        {
          type: "workspace.topic.control.evidence.get.request",
          ...address,
          ...evidence,
          evidenceRevision,
          delegationId: done.delegationId,
        },
        "workspace.topic.control.evidence.get.response",
      );
    expect((await getEvidence(a)).payload.result).toMatchObject({
      status: "ok",
      evidenceRef: evidence,
      content: { kind: "body", text: "timeline test" },
    });
    expect((await getEvidence(b)).payload.result).toMatchObject({ status: "unavailable" });
    expect((await getEvidence(a, evidence.evidenceRevision + 1)).payload.result).toMatchObject({
      status: "unavailable",
    });

    const routeResult = (
      await request(
        socket,
        {
          type: "workspace.topic.control.target.resolve.request",
          ...a,
          intent: "queue",
          explicitDelegationId: done.delegationId,
        },
        "workspace.topic.control.target.resolve.response",
      )
    ).payload.result;
    if (routeResult.status !== "resolved")
      throw new Error(`Queue route failed: ${routeResult.status}`);
    expect(routeResult).toMatchObject({
      recipient: { targetAgentId: child.id },
      allowedIntents: ["queue"],
    });
    const followup = {
      type: "workspace.topic.control.input.request",
      ...a,
      delegationId: done.delegationId,
      clientMessageId: randomUUID(),
      intent: "queue",
      text: "A follow-up waits for the specialist",
      routeRevision: routeResult.routeRevision,
    };
    expect(
      (await request(second, followup, "workspace.topic.control.input.response")).payload.result,
    ).toMatchObject({ status: "target_changed" });
    const queued = (await request(socket, followup, "workspace.topic.control.input.response"))
      .payload.result;
    if (queued.status !== "accepted") throw new Error(`Queue failed: ${queued.status}`);
    expect(queued.receipt.deliveryState).toBe("queued");
    expect((await list(b)).inputs).toEqual([]);
    const staleStop = (
      await request(
        socket,
        {
          type: "workspace.topic.control.stop.request",
          ...a,
          delegationId: done.delegationId,
          clientMessageId: randomUUID(),
          confirmed: true,
          expectedTurnId: evidence.turnId,
          expectedSessionGeneration: evidence.sessionGeneration,
        },
        "workspace.topic.control.stop.response",
      )
    ).payload.result;
    expect(staleStop).toEqual({ status: "stale" });
    const withdrawn = (
      await request(
        socket,
        {
          type: "workspace.topic.control.withdraw.request",
          ...a,
          delegationId: done.delegationId,
          clientMessageId: randomUUID(),
          queuedOperationId: queued.receipt.operationId,
          expectedRevision: queued.receipt.revision,
        },
        "workspace.topic.control.withdraw.response",
      )
    ).payload.result;
    expect(withdrawn).toMatchObject({
      status: "withdrawn",
      receipt: { deliveryState: "withdrawn" },
    });
    expect(steer).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
    const direct = vi.spyOn(manager, "respondToPermission");
    context.onTestFinished(() => direct.mockRestore());
    const session = manager.getAgent(child.id)?.session;
    expect(session).toBeDefined();
    const testProvider = session!;
    const respond = testProvider.respondToPermission.bind(testProvider);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    context.onTestFinished(() => release());
    const providerResponse = vi
      .spyOn(testProvider, "respondToPermission")
      .mockImplementation(async (...args) => {
        await gate;
        return respond(...args);
      });
    const decision = {
      type: "workspace.topic.control.permission.respond.request",
      ...b,
      ...bPermission.turn,
      delegationId: bPermission.delegationId,
      sourceRequestId: bPermission.sourceRequestId,
      expectedRevision: bPermission.revision,
      clientMessageId: randomUUID(),
      actionId: "deny",
    };
    const card = request(socket, decision, "workspace.topic.control.permission.respond.response");
    await vi.waitFor(() => expect(providerResponse).toHaveBeenCalledOnce());
    send(legacy, {
      type: "agent_permission_response",
      agentId: child.id,
      requestId: bPermission.sourceRequestId,
      response: { behavior: "allow", selectedActionId: "accept" },
    });
    await vi.waitFor(() => expect(direct).toHaveBeenCalledTimes(2));
    expect(providerResponse).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ behavior: "deny" }),
    );
    release();
    expect((await card).payload.result).toMatchObject({ status: "applied", decision: "deny" });
    await running;
    expect((await list(b)).permissions[0]).toMatchObject({
      state: "resolved",
      visibility: "decision",
      decision: "deny",
    });
    expect((await list(a)).permissions).toEqual([]);
    const route = async (intent: "queue" | "steer" | "interrupt_confirmed") => {
      const {
        payload: { result },
      } = await request(
        socket,
        {
          type: "workspace.topic.control.target.resolve.request",
          ...b,
          intent,
          explicitDelegationId: bPermission.delegationId,
        },
        "workspace.topic.control.target.resolve.response",
      );
      if (result.status !== "resolved")
        throw new Error(`Expected ${intent} route: ${result.status}`);
      return result;
    };
    const next = await route("queue");
    const nextInput = {
      ...followup,
      ...b,
      delegationId: bPermission.delegationId,
      routeRevision: next.routeRevision,
      clientMessageId: randomUUID(),
      text: "Keep the receipt delivered",
    };
    const newReceipt = (await request(socket, nextInput, "workspace.topic.control.input.response"))
      .payload.result;
    expect(newReceipt).toMatchObject({ status: "accepted", receipt: { deliveryState: "queued" } });
    await vi.waitFor(async () => {
      expect((await list(b)).inputs[0]).toMatchObject({ deliveryState: "delivered" });
    });
    const steering = await route("steer");
    expect(steering.turn?.turnId).not.toBe(bPermission.turn.turnId);
    const declined = (
      await request(
        socket,
        {
          ...nextInput,
          intent: "steer",
          text: "Steer the running B turn",
          routeRevision: steering.routeRevision,
          clientMessageId: randomUUID(),
          expectedTurnId: steering.turn!.turnId,
          expectedSessionGeneration: steering.turn!.sessionGeneration,
        },
        "workspace.topic.control.input.response",
      )
    ).payload.result;
    expect(declined).toEqual({ status: "steer_unavailable" });
    expect(steer).toHaveBeenCalledOnce();
    expect(interrupt).not.toHaveBeenCalled();
    const oldConfirmation = await route("interrupt_confirmed");
    followupGate.resolve();
    await vi.waitFor(async () => {
      expect(
        (await list(b)).inputs.find((input) => input.clientMessageId === nextInput.clientMessageId),
      ).toMatchObject({ deliveryState: "effective", evidence: { turnId: steering.turn!.turnId } });
    });
    const replay = (await request(socket, nextInput, "workspace.topic.control.input.response"))
      .payload.result;
    expect(replay).toMatchObject({ status: "accepted", receipt: { deliveryState: "effective" } });
    const taskId = "control-b-acceptance";
    const topicKey = `task:${taskId}`;
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    await ledger.upsert(workspaceId, {
      taskId,
      title: "Accept B delivery",
      status: "verifying",
      rootMessageId: b.rootMessageId,
      leadAgentId: child.id,
      participants: [{ agentId: child.id, boundBy: mainAgentId }],
    });
    const serverId = daemon.daemon.getServerId();
    const items = openDurableItemStore({
      paseoHome: daemon.paseoHome,
      serverId,
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: daemon.daemon.agentStorage,
    });
    await writeFile(join(daemon.staticDir, "b-delivery.txt"), "B's original delivery");
    const pending = await items.create({
      serverId,
      workspaceId,
      topicKey,
      taskId,
      rootMessageId: b.rootMessageId,
      requestId: randomUUID(),
      sourceAgentId: child.id,
      sourceTurnId: steering.turn!.turnId,
      kind: "acceptance",
      title: "Accept B delivery",
      evidence: [{ type: "file", path: "b-delivery.txt" }],
    });
    expect(await list(b)).toMatchObject({
      scope: { topicKey, taskId },
      acceptance: {
        state: "awaiting_acceptance",
        decisionItemId: pending.requestId,
        delivery: { turnId: steering.turn!.turnId },
      },
    });
    await request(
      second,
      { type: "session.events.set_subscription.request", events: [], workspaceBlockers: true },
      "session.events.set_subscription.response",
    );
    const supersededUpdate = waitForSession(second, "superseded B acceptance", (message) =>
      message.type === "workspace.durable_item.updated" &&
      message.payload.item.requestId === pending.requestId &&
      message.payload.item.status === "expired"
        ? message.payload.item
        : undefined,
    );
    void supersededUpdate.catch(() => {});
    const queueB = async (text: string) => {
      const input = {
        ...nextInput,
        clientMessageId: randomUUID(),
        routeRevision: (await route("queue")).routeRevision,
        text,
      };
      const { payload } = await request(socket, input, "workspace.topic.control.input.response");
      if (payload.result.status !== "accepted") throw new Error("Expected an accepted input");
      return payload.result.receipt;
    };
    const activeInput = await queueB("Turn awaiting confirmed interruption");
    await vi.waitFor(async () => {
      expect((await list(b)).inputs).toContainEqual(
        expect.objectContaining({
          operationId: activeInput.operationId,
          deliveryState: "delivered",
        }),
      );
    });
    const replacement = await queueB("Send this saved text after interruption");
    const confirm = (target: Awaited<ReturnType<typeof route>>, clientMessageId: string) =>
      request(
        socket,
        {
          type: "workspace.topic.control.input.request",
          ...b,
          delegationId: bPermission.delegationId,
          clientMessageId,
          intent: "interrupt_confirmed",
          routeRevision: target.routeRevision,
          expectedTurnId: target.turn!.turnId,
          expectedSessionGeneration: target.turn!.sessionGeneration,
          queuedOperationId: replacement.operationId,
        },
        "workspace.topic.control.input.response",
      );
    expect((await confirm(oldConfirmation, randomUUID())).payload.result).toEqual({
      status: "target_changed",
    });
    expect(interrupt).not.toHaveBeenCalled();
    const currentConfirmation = await route("interrupt_confirmed");
    const confirmationId = randomUUID();
    expect((await confirm(currentConfirmation, confirmationId)).payload.result).toMatchObject({
      status: "accepted",
      receipt: { operationId: replacement.operationId },
    });
    // Require a live update before any listing can recover the stale item.
    const expired = await supersededUpdate;
    await vi.waitFor(async () => {
      const receipt = (await list(b)).inputs.find(
        ({ operationId }) => operationId === replacement.operationId,
      );
      expect(receipt).toMatchObject({ deliveryState: "effective" });
      expect(receipt?.turn?.turnId).not.toBe(currentConfirmation.turn?.turnId);
    });
    expect((await confirm(currentConfirmation, confirmationId)).payload.result).toMatchObject({
      status: "accepted",
      receipt: { operationId: replacement.operationId, deliveryState: "effective" },
    });
    expect(interrupt).toHaveBeenCalledOnce();
    expect((await list(b)).acceptance).toEqual({ state: "not_requested" });
    expect(expired).toMatchObject({
      status: "expired",
      revision: pending.revision + 1,
      resolutionReason: "superseded",
    });
    const staleDecision = {
      workspaceId,
      durableItemRequestId: pending.requestId,
      expectedRevision: pending.revision,
      decision: "approve",
    };
    const cardAcceptance = await request(
      socket,
      {
        type: "workspace.topic.decide.request",
        ...staleDecision,
        mainAgentId,
        topicKey,
        taskId,
        rootMessageId: b.rootMessageId,
        resolutionKind: "durable_item",
        clientMessageId: randomUUID(),
      },
      "workspace.topic.decide.response",
    );
    expect(cardAcceptance.payload).toMatchObject({
      accepted: false,
      error: expect.any(String),
    });
    const directAcceptance = await request(
      second,
      { type: "workspace.durable_item.decide.request", ...staleDecision },
      "workspace.durable_item.decide.response",
    );
    expect(directAcceptance.payload).toMatchObject({
      item: expired,
      error: expect.any(String),
    });
    expect(await items.get({ serverId, workspaceId, requestId: pending.requestId })).toEqual(
      expired,
    );
    expect(await ledger.list(workspaceId)).toContainEqual(
      expect.objectContaining({ taskId, status: "verifying" }),
    );
    const resumedBody = "B resumed after approval";
    const resumeText = `Respond with exactly: ${resumedBody}`;
    providerResponse.mockImplementationOnce(async (...args) => {
      await respond(...args);
      return { followUpPrompt: resumeText };
    });
    await queueB('Create a file named "resume-proof.txt" with the content "approved"');
    let resumedPermission: Awaited<ReturnType<typeof list>>["permissions"][number] | undefined;
    await vi.waitFor(async () => {
      resumedPermission = (await list(b)).permissions.find(({ state }) => state === "pending");
      expect(resumedPermission).toMatchObject({ visibility: "actionable" });
    });
    if (!resumedPermission || resumedPermission.visibility !== "actionable")
      throw new Error("Missing B approval request");
    send(legacy, {
      type: "agent_permission_response",
      agentId: child.id,
      requestId: resumedPermission.sourceRequestId,
      response: {
        behavior: "allow",
        selectedActionId: "accept",
        updatedInput: { file: "unapproved-input" },
      },
    });
    await vi.waitFor(async () => {
      expect((await list(b)).permissions).toContainEqual(
        expect.objectContaining({
          sourceRequestId: resumedPermission!.sourceRequestId,
          state: "resolved",
          decision: "allow",
        }),
      );
    });
    expect(providerResponse.mock.calls.at(-1)?.[1]).toEqual({
      behavior: "allow",
      selectedActionId: undefined,
    });
    expect(manager.hasInFlightRun(child.id)).toBe(true);
    expect(startTurn.mock.calls.some(([prompt]) => prompt === resumeText)).toBe(false);
    expect(interrupt).toHaveBeenCalledOnce();
    approvedTurn.resolve();
    await vi.waitFor(async () => {
      expect(startTurn.mock.calls.filter(([prompt]) => prompt === resumeText)).toHaveLength(1);
      expect((await list(b)).delegations[0]?.conclusion).toMatchObject({
        resultKind: "final_body",
        preview: resumedBody,
      });
    });
    expect(interrupt).toHaveBeenCalledOnce();
    await queueB('Create a file named "legacy-rejected.txt" with the content "denied"');
    const legacyReject = await vi.waitFor(async () => {
      const openRequest = (await list(b)).permissions.find(({ state }) => state === "pending");
      if (!openRequest || openRequest.visibility !== "actionable")
        throw new Error("Missing B request");
      return openRequest;
    });
    send(legacy, {
      type: "agent_permission_response",
      agentId: child.id,
      requestId: legacyReject.sourceRequestId,
      response: { behavior: "deny", selectedActionId: "reject" },
    });
    await vi.waitFor(async () => {
      expect((await list(b)).permissions).toContainEqual(
        expect.objectContaining({
          sourceRequestId: legacyReject.sourceRequestId,
          state: "resolved",
          decision: "deny",
        }),
      );
      expect(manager.hasInFlightRun(child.id)).toBe(false);
    });
    expect(providerResponse.mock.calls.at(-1)?.[1]).toMatchObject({ behavior: "deny" });
    await expect(fs.stat(join(daemon.staticDir, "legacy-rejected.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await queueB('Create a file named "stopped-before-approval.txt" with the content "stop"');
    await vi.waitFor(async () => {
      expect((await list(b)).permissions).toContainEqual(
        expect.objectContaining({ visibility: "actionable", state: "pending" }),
      );
    });
    const stoppable = await route("interrupt_confirmed");
    const stopped = await request(
      socket,
      {
        type: "workspace.topic.control.stop.request",
        ...b,
        delegationId: bPermission.delegationId,
        clientMessageId: randomUUID(),
        confirmed: true,
        expectedTurnId: stoppable.turn!.turnId,
        expectedSessionGeneration: stoppable.turn!.sessionGeneration,
      },
      "workspace.topic.control.stop.response",
    );
    expect(stopped.payload.result).toMatchObject({
      status: "stopped",
      turn: stoppable.turn,
      evidence: { turnId: stoppable.turn!.turnId },
    });
    expect((await list(b)).delegations[0]).toMatchObject({ state: "stopped" });
    expect(interrupt).toHaveBeenCalledTimes(2);
    await expect(
      fs.stat(join(daemon.staticDir, "stopped-before-approval.txt")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(legacyUpdates).toEqual([]);
    await expect(fs.stat(join(daemon.staticDir, "topic-permission.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await queueB("Respond with exactly: Initial same-turn delivery");
    const acceptanceRoute = await vi.waitFor(() => route("steer"));
    const emitProviderEvent: (event: unknown) => void = Reflect.get(
      testProvider,
      "notifySubscribers",
    ).bind(testProvider);
    emitProviderEvent({
      type: "permission_requested",
      provider: "codex",
      turnId: acceptanceRoute.turn!.turnId,
      request: {
        id: randomUUID(),
        kind: "question",
        provider: "codex",
        name: "request_user_input",
        input: {
          questions: [
            { id: "choice", header: "Choice", question: "Choose", options: [{ label: "Safe" }] },
            {
              id: "details",
              header: "Details",
              question: "Explain",
              isOther: true,
              options: [{ label: "Standard" }],
            },
          ],
        },
      },
    });
    const question = await vi.waitFor(async () => {
      const current = (await list(b)).permissions.find(({ state }) => state === "pending");
      if (current?.visibility !== "actionable") throw new Error("Missing question");
      return current;
    });
    const answerQuestion = (answers: Record<string, string>) =>
      request(
        second,
        {
          type: "agent_permission_response",
          agentId: child.id,
          requestId: question.sourceRequestId,
          response: { behavior: "allow", updatedInput: { answers, unrelated: true } },
        },
        "agent_permission_resolved",
      );
    const beforeQuestion = providerResponse.mock.calls.length;
    await expect(answerQuestion({ Choice: "Unpublished", Details: "My answer" })).rejects.toThrow(
      /permission_response_rejected/,
    );
    await expect(
      answerQuestion({ Choice: "Safe", Details: "My answer", Extra: "Injected" }),
    ).rejects.toThrow(/rpc error/i);
    expect(providerResponse).toHaveBeenCalledTimes(beforeQuestion);
    providerResponse.mockResolvedValueOnce(undefined);
    await answerQuestion({ Choice: "Safe", Details: "My answer" });
    expect(providerResponse.mock.calls.at(-1)?.[1]).toEqual({
      behavior: "allow",
      selectedActionId: undefined,
      updatedInput: { answers: { Choice: "Safe", Details: "My answer" } },
    });
    await vi.waitFor(() => {
      const active = manager.getActiveTopicControlTurn(child.id);
      expect(active?.turn).toEqual(acceptanceRoute.turn);
      expect(active && manager.getCurrentTopicControlBody(active)?.text).toContain(
        "Initial same-turn delivery",
      );
    });
    const pinned = await childTools.callTool({
      name: "request_human_decision",
      arguments: {
        kind: "acceptance",
        title: "Same-turn acceptance",
        evidence: [{ type: "file", path: "b-delivery.txt" }],
      },
    });
    expect(pinned.isError, JSON.stringify(pinned)).not.toBe(true);
    const sameTurnItem = (await items.list({ serverId, workspaceId })).items.find(
      ({ title }) => title === "Same-turn acceptance",
    );
    expect(sameTurnItem).toMatchObject({ sourceTurnId: acceptanceRoute.turn!.turnId });
    expect(sameTurnItem).toBeDefined();
    async function checkAcceptanceRaces() {
      const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
      const verificationDeliveries = await mainTools.callTool({
        name: "list_workspace_tasks",
        arguments: {},
      });
      const deliveries = verificationDeliveries.structuredContent?.topicVerificationDeliveries as
        | { taskId: string; evidenceId: string; preview: string }[]
        | undefined;
      const originalDelivery = deliveries?.find(
        ({ taskId: id, preview }) =>
          id === taskId && preview.includes("Initial same-turn delivery"),
      );
      expect(originalDelivery).toBeDefined();
      const verifyOriginal = (state: "passed" | "failed") =>
        mainTools.callTool({
          name: "upsert_workspace_task",
          arguments: {
            taskId,
            topicEvidenceId: originalDelivery!.evidenceId,
            closure: { verification: { state } },
          },
        });
      const verifiedOriginal = await verifyOriginal("passed");
      expect(verifiedOriginal.isError, JSON.stringify(verifiedOriginal)).not.toBe(true);
      const decisionItem = {
        ...staleDecision,
        durableItemRequestId: sameTurnItem!.requestId,
        expectedRevision: sameTurnItem!.revision,
      };
      const decisionMessage = (entry: "direct" | "topic") =>
        entry === "direct"
          ? { type: "workspace.durable_item.decide.request" as const, ...decisionItem }
          : {
              type: "workspace.topic.decide.request",
              ...decisionItem,
              mainAgentId,
              topicKey,
              taskId,
              rootMessageId: b.rootMessageId,
              resolutionKind: "durable_item",
              clientMessageId: randomUUID(),
            };
      const decide = (entry: "direct" | "topic") =>
        entry === "direct"
          ? request(socket, decisionMessage(entry), "workspace.durable_item.decide.response")
          : request(socket, decisionMessage(entry), "workspace.topic.decide.response");
      const dispatchServer = dispatch.mock.contexts.find(
        (candidate) => candidate instanceof VoiceAssistantWebSocketServer,
      );
      expect(dispatchServer).toBeDefined();
      const updates: SessionOutboundMessage[] = [];
      const recordUpdates = (raw: RawData, binary: boolean) => {
        if (binary) return;
        const message = JSON.parse(raw.toString()).message;
        if (
          message?.type === "workspace.durable_item.updated" ||
          message?.type === "workspace.topic.thread.updated"
        )
          updates.push(message);
      };
      socket.on("message", recordUpdates);
      const originalCapture = durableEvidence.captureDurableItemEvidence;
      const capture = vi.spyOn(durableEvidence, "captureDurableItemEvidence");
      context.onTestFinished(() => capture.mockRestore());
      const reopenItems = () =>
        openDurableItemStore({
          paseoHome: daemon.paseoHome,
          serverId,
          workspaceRegistry: new FileBackedWorkspaceRegistry(
            join(daemon.paseoHome, "projects", "workspaces.json"),
            createTestLogger(),
          ),
          agentStorage: daemon.daemon.agentStorage,
        });
      async function duringEvidence(
        entry: "direct" | "topic",
        act: () => void | Promise<void>,
        error: string,
        expected = sameTurnItem!,
      ) {
        const readStarted = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        capture.mockImplementationOnce(async (...args) => {
          const result = await originalCapture(...args);
          readStarted.resolve();
          await resume.promise;
          return result;
        });
        const result = decide(entry);
        try {
          await Promise.race([
            readStarted.promise,
            result.then(() => {
              throw new Error("Decision returned before reading evidence");
            }),
          ]);
          await act();
        } finally {
          resume.resolve();
        }
        expect((await result).payload).toMatchObject(
          entry === "direct"
            ? { item: null, error }
            : { accepted: false, durableItem: null, entry: null, error },
        );
        expect(
          await reopenItems().get({ serverId, workspaceId, requestId: expected.requestId }),
        ).toEqual(expected);
        expect(updates).toEqual([]);
      }
      for (const entry of ["direct", "topic"] as const) {
        await duringEvidence(
          entry,
          () => {
            dispatchServer!.updatePrincipalPermissions("owner", ["workspace.read"]);
            dispatchServer!.updatePrincipalPermissions("owner", [
              "workspace.read",
              "workspace.write",
            ]);
          },
          "Workspace write access changed. Retry with a fresh request.",
        );
      }
      async function checkDisconnectedAcceptance(entry: "direct" | "topic") {
        const { socket: original } = await daemon.connect(
          randomUUID(),
          CURRENT_APP_VERSION,
          capabilities,
        );
        const requestId = randomUUID();
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const detached = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        let originalSource: object | undefined;
        const handle = Session.prototype.handleMessage;
        const onRequest = vi
          .spyOn(Session.prototype, "handleMessage")
          .mockImplementation(async function (this: Session, msg, source) {
            if (!("requestId" in msg) || msg.requestId !== requestId)
              return handle.call(this, msg, source);
            originalSource = source;
            try {
              await handle.call(this, msg, source);
            } finally {
              finished.resolve();
            }
          });
        const clear = Session.prototype.clearAgentTimelineSubscription;
        const onDetach = vi
          .spyOn(Session.prototype, "clearAgentTimelineSubscription")
          .mockImplementation(function (this: Session, source) {
            clear.call(this, source);
            if (originalSource && source === originalSource) detached.resolve();
          });
        capture.mockImplementationOnce(async (...args) => {
          const result = await originalCapture(...args);
          entered.resolve();
          await resume.promise;
          return result;
        });
        second.on("message", recordUpdates);
        try {
          send(original, { ...decisionMessage(entry), requestId });
          await Promise.race([
            entered.promise,
            finished.promise.then(() => {
              throw new Error("Decision finished before reading evidence");
            }),
          ]);
          original.close();
          await detached.promise;
          resume.resolve();
          await finished.promise;
          await list(b, second);
          expect(
            await reopenItems().get({ serverId, workspaceId, requestId: sameTurnItem!.requestId }),
          ).toEqual(sameTurnItem);
          expect(updates).toEqual([]);
        } finally {
          resume.resolve();
          onRequest.mockRestore();
          onDetach.mockRestore();
          second.off("message", recordUpdates);
        }
      }
      await checkDisconnectedAcceptance("direct");
      await checkDisconnectedAcceptance("topic");
      for (const entry of ["direct", "topic"] as const) {
        let expected = sameTurnItem;
        if (entry === "topic") {
          const created = await childTools.callTool({
            name: "request_human_decision",
            arguments: {
              kind: "acceptance",
              title: "Second same-turn acceptance",
              evidence: [{ type: "file", path: "b-delivery.txt" }],
            },
          });
          expect(created.isError, JSON.stringify(created)).not.toBe(true);
          expected = (await items.list({ serverId, workspaceId })).items.find(
            ({ title }) => title === "Second same-turn acceptance",
          );
          expect(expected).toBeDefined();
          decisionItem.durableItemRequestId = expected!.requestId;
          decisionItem.expectedRevision = expected!.revision;
          updates.length = 0;
        }
        await duringEvidence(
          entry,
          async () => {
            const text = "New text in the same turn for " + entry;
            emitProviderEvent({
              type: "timeline",
              provider: "codex",
              item: { type: "assistant_message", text, messageId: randomUUID() },
            });
            await vi.waitFor(() => {
              const active = manager.getActiveTopicControlTurn(child.id);
              expect(active && manager.getCurrentTopicControlBody(active)?.text).toContain(text);
            });
          },
          "The delivery changed. Refresh it before deciding.",
          expected,
        );
      }
      capture.mockRestore();
      socket.off("message", recordUpdates);
      expect((await verifyOriginal("failed")).isError).toBe(true);
      expect(
        (await ledger.list(workspaceId)).find((task) => task.taskId === taskId)?.closure
          ?.verification,
      ).toMatchObject({ state: "passed" });
      finishAcceptanceTurn.resolve();
      await vi.waitFor(async () => {
        expect((await list(b)).delegations[0]?.conclusion).toMatchObject({
          resultKind: "final_body",
          preview: expect.stringContaining("New text in the same turn"),
          turn: { turnId: sameTurnItem!.sourceTurnId },
          verificationGaps: ["未记录验证证据"],
        });
      });
    }
    await checkAcceptanceRaces();

    await queueB("Respond with exactly: File output");
    const fileTurn = (await vi.waitFor(() => route("steer"))).turn!;
    async function checkFilePermissions() {
      emitProviderEvent({
        type: "permission_requested",
        provider: "codex",
        turnId: fileTurn.turnId,
        request: {
          id: randomUUID(),
          provider: "codex",
          name: "CodexFileChange",
          kind: "tool",
          title: "Apply file changes",
          detail: { type: "unknown", input: { reason: null }, output: null },
        },
      });
      const fileRequest = await vi.waitFor(async () => {
        const openFileRequest = (await list(b)).permissions.find(
          ({ state }) => state === "pending",
        );
        expect(openFileRequest).toMatchObject({ visibility: "status_only", turn: fileTurn });
        return openFileRequest!;
      });
      const cardFileAction = (sourceRequest: typeof fileRequest, actionId: string) =>
        request(
          socket,
          {
            ...b,
            ...sourceRequest.turn,
            type: "workspace.topic.control.permission.respond.request",
            delegationId: sourceRequest.delegationId,
            sourceRequestId: sourceRequest.sourceRequestId,
            expectedRevision: sourceRequest.revision,
            clientMessageId: randomUUID(),
            actionId,
          },
          "workspace.topic.control.permission.respond.response",
        );
      expect((await cardFileAction(fileRequest, "allow")).payload.result).toEqual({
        status: "denied",
      });
      const attemptsBeforeFile = providerResponse.mock.calls.length;
      await expect(
        request(
          socket,
          {
            type: "agent_permission_response",
            agentId: child.id,
            requestId: fileRequest.sourceRequestId,
            response: { behavior: "allow", selectedActionId: "accept" },
          },
          "agent_permission_resolved",
        ),
      ).rejects.toThrow(/permission_response_rejected/);
      expect(providerResponse).toHaveBeenCalledTimes(attemptsBeforeFile);
      expect((await list(b)).permissions).toContainEqual(
        expect.objectContaining({
          sourceRequestId: fileRequest.sourceRequestId,
          state: "pending",
          visibility: "status_only",
        }),
      );
      const unreviewable = await childTools.callTool({
        name: "request_human_decision",
        arguments: {
          kind: "acceptance",
          title: "File change with no summary",
          evidence: [{ type: "file", path: "b-delivery.txt" }],
        },
      });
      expect(unreviewable.isError, JSON.stringify(unreviewable)).not.toBe(true);
      const unreviewableItem = (await items.list({ serverId, workspaceId })).items.find(
        ({ title }) => title === "File change with no summary",
      )!;
      const fileApproval = await request(
        socket,
        {
          type: "workspace.durable_item.decide.request",
          workspaceId,
          durableItemRequestId: unreviewableItem.requestId,
          expectedRevision: unreviewableItem.revision,
          decision: "approve",
        },
        "workspace.durable_item.decide.response",
      );
      expect(fileApproval.payload).toMatchObject({
        item: null,
        errorCode: "DURABLE_ITEM_STALE_EVIDENCE",
      });
      providerResponse.mockResolvedValueOnce(undefined);
      await request(
        socket,
        {
          type: "agent_permission_response",
          agentId: child.id,
          requestId: fileRequest.sourceRequestId,
          response: { behavior: "deny", selectedActionId: "reject" },
        },
        "agent_permission_resolved",
      );
      const openCodeActions = [
        { id: "once", label: "Allow once", behavior: "allow" },
        { id: "always", label: "Always allow", behavior: "allow" },
        { id: "reject", label: "Deny", behavior: "deny" },
      ];
      // OpenCode v2 permission.list projects action and resources, without edit contents.
      emitProviderEvent({
        type: "permission_requested",
        provider: "opencode",
        turnId: fileTurn.turnId,
        request: {
          id: randomUUID(),
          provider: "opencode",
          name: "edit",
          kind: "tool",
          description: "b-delivery.txt",
          actions: openCodeActions,
        },
      });
      const openCode = await vi.waitFor(async () => {
        const openPermission = (await list(b)).permissions.find(({ state }) => state === "pending");
        expect(openPermission).toMatchObject({ visibility: "status_only", turn: fileTurn });
        return openPermission!;
      });
      const beforeOpenCode = providerResponse.mock.calls.length;
      expect((await cardFileAction(openCode, "once")).payload.result).toEqual({ status: "denied" });
      expect(providerResponse).toHaveBeenCalledTimes(beforeOpenCode);
      providerResponse.mockResolvedValueOnce(undefined);
      await request(
        socket,
        {
          type: "agent_permission_response",
          agentId: child.id,
          requestId: openCode.sourceRequestId,
          response: { behavior: "deny", selectedActionId: "reject" },
        },
        "agent_permission_resolved",
      );
      expect(providerResponse).toHaveBeenCalledTimes(beforeOpenCode + 1);
      expect(providerResponse.mock.calls.at(-1)?.[1]).toMatchObject({
        behavior: "deny",
        selectedActionId: "reject",
      });
      const writeInput = { file_path: "b-delivery.txt", content: "Complete new contents" };
      const writeId = randomUUID();
      emitProviderEvent({
        type: "permission_requested",
        provider: "claude",
        turnId: fileTurn.turnId,
        request: {
          id: writeId,
          provider: "claude",
          name: "Write",
          kind: "tool",
          input: writeInput,
          detail: mapClaudeRunningToolCall({
            name: "Write",
            callId: writeId,
            input: writeInput,
            output: null,
          })?.detail,
        },
      });
      const completeWrite = await vi.waitFor(async () => {
        const openPermission = (await list(b)).permissions.find(({ state }) => state === "pending");
        expect(openPermission).toMatchObject({
          visibility: "actionable",
          request: {
            description: "File changes:\nb-delivery.txt\n\nNew contents:\nComplete new contents",
          },
          actions: expect.arrayContaining([expect.objectContaining({ id: "allow" })]),
        });
        return openPermission!;
      });
      providerResponse.mockResolvedValueOnce(undefined);
      expect((await cardFileAction(completeWrite, "allow")).payload.result).toMatchObject({
        status: "applied",
        decision: "allow",
      });
      const codexDiff = "@@ -1 +1 @@\n-before\n+after\n";
      emitProviderEvent({
        type: "permission_requested",
        provider: "codex",
        turnId: fileTurn.turnId,
        request: {
          id: randomUUID(),
          provider: "codex",
          name: "CodexFileChange",
          kind: "tool",
          title: "Apply file changes: b-delivery.txt",
          detail: { type: "edit", filePath: "b-delivery.txt", unifiedDiff: codexDiff },
        },
      });
      const completePatch = await vi.waitFor(async () => {
        const openPermission = (await list(b)).permissions.find(({ state }) => state === "pending");
        expect(openPermission).toMatchObject({
          visibility: "actionable",
          request: { description: "File changes:\nb-delivery.txt\n\n" + codexDiff },
        });
        return openPermission!;
      });
      providerResponse.mockResolvedValueOnce(undefined);
      expect((await cardFileAction(completePatch, "allow")).payload.result).toMatchObject({
        status: "applied",
        decision: "allow",
      });
    }
    await checkFilePermissions();
    finishUnreviewableTurn.resolve();
    await vi.waitFor(async () =>
      expect((await list(b)).delegations[0]).toMatchObject({
        state: "completed",
        turn: fileTurn,
      }),
    );

    await queueB("Quick steer target");
    const quickRoute = await vi.waitFor(() => route("steer"));
    const steerRequest = {
      ...nextInput,
      intent: "steer",
      text: "A quick correction",
      clientMessageId: randomUUID(),
      routeRevision: quickRoute.routeRevision,
      expectedTurnId: quickRoute.turn!.turnId,
      expectedSessionGeneration: quickRoute.turn!.sessionGeneration,
    };
    steer.mockImplementationOnce(async () => {
      const terminal = Promise.withResolvers<void>();
      const unsubscribe = testProvider.subscribe((providerEvent) => {
        if (providerEvent.type === "turn_completed") terminal.resolve();
      });
      try {
        finishQuickSteer.resolve();
        await terminal.promise;
        return { status: "accepted" };
      } finally {
        unsubscribe();
      }
    });
    const quick = await request(socket, steerRequest, "workspace.topic.control.input.response");
    expect(quick.payload.result).toMatchObject({
      status: "unknown",
      receipt: { deliveryState: "unknown", turn: quickRoute.turn },
    });
    expect(
      (await request(socket, steerRequest, "workspace.topic.control.input.response")).payload
        .result,
    ).toEqual(quick.payload.result);

    const uncertainOriginal = await queueB("Uncertain steer target");
    const uncertainRoute = await vi.waitFor(() => route("steer"));
    const uncertainRequest = {
      ...steerRequest,
      text: "A correction with an uncertain handoff",
      clientMessageId: randomUUID(),
      routeRevision: uncertainRoute.routeRevision,
      expectedTurnId: uncertainRoute.turn!.turnId,
      expectedSessionGeneration: uncertainRoute.turn!.sessionGeneration,
    };
    steer.mockRejectedValueOnce(new Error("Provider stopped responding after handoff"));
    const attempts = steer.mock.calls.length;
    const uncertain = await request(
      socket,
      uncertainRequest,
      "workspace.topic.control.input.response",
    );
    expect(uncertain.payload.result).toMatchObject({
      status: "unknown",
      receipt: { deliveryState: "unknown", turn: uncertainRoute.turn },
    });
    expect(
      (await request(socket, uncertainRequest, "workspace.topic.control.input.response")).payload
        .result,
    ).toEqual(uncertain.payload.result);
    expect(steer).toHaveBeenCalledTimes(attempts + 1);
    expect(interrupt).toHaveBeenCalledTimes(2);
    finishUncertainSteer.resolve();
    await vi.waitFor(async () => {
      expect((await list(b)).inputs).toContainEqual(
        expect.objectContaining({
          operationId: uncertainOriginal.operationId,
          deliveryState: "unknown",
        }),
      );
    });

    await queueB('Create a file named "recovery-blocker.txt" with the content "blocked"');
    await vi.waitFor(async () => {
      expect((await list(b)).permissions).toContainEqual(
        expect.objectContaining({ state: "pending" }),
      );
    });
    const oldGeneration = manager.getTopicSessionGeneration(child.id);
    const recover = await queueB("Respond with exactly: Recovered after provider reset");
    await manager.resetAgentSession(child.id, { interrupt: true });
    await vi.waitFor(
      async () => {
        const receipt = (await list(b)).inputs.find(
          ({ operationId }) => operationId === recover.operationId,
        );
        expect(receipt).toMatchObject({ deliveryState: "effective" });
        expect(receipt?.turn?.sessionGeneration).not.toBe(oldGeneration);
      },
      { timeout: 3000 },
    );

    const server = dispatch.mock.contexts.find(
      (candidate) => candidate instanceof VoiceAssistantWebSocketServer,
    );
    expect(server).toBeDefined();
    const {
      payload: { routeId },
    } = await request(
      second,
      { type: "hosts.link.open.request", channelId: randomUUID() },
      "hosts.link.open.response",
    );
    const sendRouted = (envelope: object) =>
      send(second, {
        type: "hosts.route.frame.request",
        routeId,
        binary: false,
        data: JSON.stringify(envelope),
      });
    const waitRouted = <T>(
      description: string,
      select: (message: ReturnType<typeof JSON.parse>) => T | undefined,
    ) =>
      waitForSession(second, description, (message) => {
        if (message.type !== "hosts.route.frame" || message.payload.subscriptionId !== routeId)
          return;
        const frame = JSON.parse(message.payload.data);
        if (frame.type === "session") return select(frame.message);
      });
    const routedReady = waitRouted("routed server info", (message) =>
      message.type === "status" && message.payload.status === "server_info"
        ? message.payload
        : undefined,
    );
    sendRouted({
      type: "hello",
      clientId: randomUUID(),
      clientType: "browser",
      protocolVersion: 1,
      appVersion: CURRENT_APP_VERSION,
      capabilities,
    });
    expect(await routedReady).toMatchObject({ features: { workspaceTopicControlV1: true } });
    const routedSubscriptionId = randomUUID();
    const routedSubscribed = waitRouted("routed topic control subscription", (message) =>
      message.type === "workspace.topic.control.subscription.set.response"
        ? message.payload.result
        : undefined,
    );
    sendRouted({
      type: "session",
      message: {
        type: "workspace.topic.control.subscription.set.request",
        ...scope,
        requestId: randomUUID(),
        subscriptionId: routedSubscriptionId,
        active: true,
      },
    });
    expect(await routedSubscribed).toMatchObject({
      status: "ok",
      subscriptionId: routedSubscriptionId,
      access: "read_only",
    });
    const processed = Promise.withResolvers<void>();
    const replyAfterRevocation = Promise.withResolvers<void>();
    context.onTestFinished(() => replyAfterRevocation.resolve());
    const originalHandle = TopicControlService.prototype.handle;
    const handle = vi
      .spyOn(TopicControlService.prototype, "handle")
      .mockImplementationOnce(async function (this: TopicControlService, ...args) {
        const result = await originalHandle.apply(this, args);
        processed.resolve();
        await replyAfterRevocation.promise;
        return result;
      });
    context.onTestFinished(() => handle.mockRestore());
    const readRequestId = randomUUID();
    send(socket, { type: "workspace.topic.control.list.request", ...b, requestId: readRequestId });
    await processed.promise;
    const accessChanged = (client: WebSocket, access: "none" | "read_only" | "write") =>
      waitForJsonFrame(client, `topic control access ${access}`, (frame) => {
        const message = frame.type === "session" ? frame.message : undefined;
        if (
          message?.type === "workspace.topic.control.updated" &&
          message.payload.change.kind === "access_changed" &&
          message.payload.change.access === access
        )
          return message.payload;
      });
    const readOnly = accessChanged(socket, "read_only");
    const unrelated: string[] = [];
    second.on("message", (raw: RawData, binary) => {
      if (binary) return;
      const message = JSON.parse(raw.toString()).message;
      if (message?.payload?.topicKey === "*") unrelated.push(message.payload.subscriptionId);
    });
    const routedClosed = waitForSession(second, "routed authority lost", (message) =>
      message.type === "hosts.route.closed" && message.payload.subscriptionId === routeId
        ? message.payload
        : undefined,
    );
    server!.updatePrincipalPermissions("owner", ["workspace.read"]);
    expect(await readOnly).toEqual({
      ...scope,
      subscriptionId,
      topicKey: "*",
      snapshotEpoch: subscription.snapshotEpoch,
      revision: expect.any(Number),
      change: { kind: "access_changed", access: "read_only" },
    });
    expect(await routedClosed).toMatchObject({ code: "permission_denied" });
    const rejectedRead = waitForSession(socket, "old read rejected", (message) =>
      message.type === "rpc_error" && message.payload.requestId === readRequestId
        ? message.payload
        : undefined,
    );
    replyAfterRevocation.resolve();
    expect(await rejectedRead).toMatchObject({ code: "access_denied" });
    const canReadAgain = await list(b);
    expect(canReadAgain.permissions.every((record) => record.visibility === "status_only")).toBe(
      true,
    );
    expect(canReadAgain.inputs).toEqual([]);
    const write = accessChanged(socket, "write");
    server!.updatePrincipalPermissions("owner", ["workspace.read", "workspace.write"]);
    expect(await write).toMatchObject({ ...scope, subscriptionId, topicKey: "*" });
    const revoked = accessChanged(socket, "none");
    server!.updatePrincipalPermissions("owner", ["daemon.read"]);
    expect(await revoked).toMatchObject({ ...scope, subscriptionId, topicKey: "*" });
    await expect(list(b)).rejects.toThrow(/access_denied/);
    const restored = accessChanged(socket, "write");
    server!.updatePrincipalPermissions("owner", ["workspace.read", "workspace.write"]);
    expect(await restored).toMatchObject({ ...scope, subscriptionId, topicKey: "*" });
    const refreshed = await request(
      socket,
      {
        type: "workspace.topic.control.subscription.set.request",
        ...scope,
        subscriptionId,
        active: true,
      },
      "workspace.topic.control.subscription.set.response",
    );
    expect(refreshed.payload.result).toMatchObject({
      status: "ok",
      subscriptionId,
      access: "write",
    });
    expect((await list(b)).delegations).not.toHaveLength(0);
    expect(unrelated).toEqual([]);
  },
  TEST_TIMEOUT,
);

test(
  "counts only required reports and explicitly replaces a dispatch through Main Control tools",
  async (context) => {
    const mainActive = Promise.withResolvers<void>();
    const releaseMain = Promise.withResolvers<void>();
    const humanPrompt = "Please coordinate the report requirements";
    context.onTestFinished(() => releaseMain.resolve());
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        beforeTurnComplete: async (prompt) => {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (!text.includes(humanPrompt)) return;
          mainActive.resolve();
          await releaseMain.promise;
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Required reports",
        topic: { summary: "Required reports" },
        mainAgent: { config },
      }),
    );
    const mainAgentId = workspace.mainAgent!.id;
    const workspaceId = workspace.workspace.id;
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const rootMessageId = randomUUID();
    const sent = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgentId,
        messageId: rootMessageId,
        text: humanPrompt,
      },
      "send_agent_message_response",
    );
    expect(sent.payload.accepted).toBe(true);
    await mainActive.promise;
    const mainTools = new Client({ name: "report-requirements", version: "1" });
    context.onTestFinished(() => mainTools.close());
    await mainTools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${mainAgentId}`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${manager.getMcpAuthToken(mainAgentId)}` },
          },
        },
      ),
    );
    const dispatch = async (
      prompt: string,
      fields: { reportRequired?: boolean; replacesDelegationMessageId?: string } = {},
    ) => {
      const result = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: child.id, prompt, ...fields },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const messageId = result.structuredContent?.messageId;
      if (typeof messageId !== "string") throw new Error("Missing delegation message ID");
      return messageId;
    };
    const original = await dispatch("Original result required", { reportRequired: true });
    await dispatch("Auxiliary read only lookup");
    const observe = async () => {
      const { payload } = await request(
        socket,
        {
          type: "workspace.topic.control.list.request",
          workspaceId,
          mainAgentId,
          topicKey: `msg:${rootMessageId}`,
        },
        "workspace.topic.control.list.response",
      );
      if (payload.result.status !== "ok")
        throw new Error(`Unexpected snapshot: ${payload.result.status}`);
      return payload.result.snapshot.topics[0];
    };
    const initial = await observe();
    expect(initial?.reportCoverage).toMatchObject({
      required: 1,
      reports: [
        {
          delegationId: expect.any(String),
          recipient: {
            targetAgentId: child.id,
            targetServerId: daemon.daemon.getServerId(),
          },
        },
      ],
    });
    const replacement = await dispatch("Replacement result required", {
      replacesDelegationMessageId: original,
    });
    expect(replacement).not.toBe(original);
    const updated = await observe();
    expect(updated?.reportCoverage.required).toBe(1);
    expect(updated?.reportCoverage.reports[0]?.delegationId).not.toBe(
      initial?.reportCoverage.reports[0]?.delegationId,
    );
    expect(updated?.delegations.length).toBeGreaterThanOrEqual(3);
    releaseMain.resolve();
  },
  TEST_TIMEOUT,
);

test(
  "keeps exact task tracks with one root and counts reports beyond the visible delegations",
  async (context) => {
    const daemon = await startDaemon(context, { mcpEnabled: true });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Same root task projections",
        topic: { summary: "Track verification" },
        mainAgent: { config },
      }),
    );
    const scope = { workspaceId: workspace.workspace.id, mainAgentId: workspace.mainAgent!.id };
    const rootMessageId = randomUUID();
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId: scope.workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: scope.mainAgentId },
    });
    for (const taskId of ["a", "b"]) {
      await ledger.upsert(scope.workspaceId, {
        taskId,
        rootMessageId,
        title: taskId,
        status: "verifying",
        leadAgentId: child.id,
        participants: [{ agentId: child.id, boundBy: scope.mainAgentId }],
        closure: { verification: { state: taskId === "a" ? "failed" : "passed" } },
      });
    }
    const serverId = daemon.daemon.getServerId();
    const dispatches = manager.topicDelegations!;
    const admit = (messageId: string, taskId: string | undefined, reportRequired: boolean) =>
      dispatches.admit({
        ...scope,
        taskId,
        rootMessageId,
        rootPromptText: "Shared root",
        messageId,
        agentId: child.id,
        serverId,
        explicitlyAssigned: true,
        reportRequired,
      });
    for (let i = 0; i < 33; i++) await admit("aux-" + i, "a", false);
    for (let i = 0; i < 33; i++) await admit("required-" + i, "a", true);
    await admit("for-b", "b", true);
    await admit("unattributed", undefined, true);
    const iterator = manager.streamAgent(child.id, "Respond with exactly: All checks passed", {
      clientMessageId: "required-32",
    });
    for await (const _event of iterator) {
      // Drain the production run.
    }
    const read = async () => {
      const {
        payload: { result },
      } = await request(
        socket,
        {
          type: "workspace.topic.control.list.request",
          ...scope,
        },
        "workspace.topic.control.list.response",
      );
      if (result.status !== "ok") throw new Error(result.status);
      return result.snapshot.topics;
    };
    const runB = manager.streamAgent(child.id, "Respond with exactly: Checks failed", {
      clientMessageId: "for-b",
    });
    for await (const _event of runB) {
      // Drain the production run.
    }
    const topics = await vi.waitFor(async () => {
      const views = await read();
      expect(views[1]?.delegations[0]?.conclusion).toMatchObject({
        resultKind: "final_body",
        preview: "Checks failed",
        verificationGaps: ["未记录验证证据"],
      });
      return views;
    });
    expect(topics.map((topic) => topic.scope.topicKey)).toEqual(["task:a", "task:b"]);
    const trackA = topics[0]!;
    const trackB = topics[1]!;
    expect(trackA.reportCoverage).toMatchObject({ required: 33, received: 0 });
    expect(trackA.reportCoverage.reports).toHaveLength(32);
    expect(trackA.delegations).toHaveLength(32);
    expect(
      trackA.reportCoverage.reports.every(
        (report) =>
          report.recipient?.targetAgentId === child.id &&
          report.recipient.targetServerId === serverId,
      ),
    ).toBe(true);
    expect(
      trackA.reportCoverage.reports.some(
        ({ delegationId }) =>
          !trackA.delegations.some((entry) => entry.delegationId === delegationId),
      ),
    ).toBe(true);
    expect(trackB).toMatchObject({
      scope: { taskId: "b", rootMessageId },
      reportCoverage: { required: 1, received: 0 },
    });
    const selected = await request(
      socket,
      {
        type: "workspace.topic.control.list.request",
        ...scope,
        topicKey: "msg:" + rootMessageId,
      },
      "workspace.topic.control.list.response",
    );
    expect(selected.payload.result).toMatchObject({ status: "ok", snapshot: { topics: [] } });
    // The same recipient and first question do not give track B track A's results.
    expect(
      trackA.delegations.every(
        ({ conclusion }) =>
          !conclusion || !("preview" in conclusion) || conclusion.preview !== "Checks failed",
      ),
    ).toBe(true);
    const evidence = trackB.delegations[0]?.conclusion;
    if (!evidence || evidence.resultKind !== "final_body") throw new Error("Missing B delivery");
    const tools = await connectTopicTaskTools(context, daemon, scope.mainAgentId);
    const verify = await tools.callTool({
      name: "upsert_workspace_task",
      arguments: {
        taskId: "b",
        topicEvidenceId: evidence.evidenceRef.evidenceId,
        closure: { verification: { state: "passed" } },
      },
    });
    expect(verify.isError, JSON.stringify(verify)).not.toBe(true);
    expect((await read())[1]?.delegations[0]?.conclusion).toMatchObject({
      preview: "Checks failed",
      verificationGaps: [],
    });
    const nextDispatch = "for-b-next";
    await admit(nextDispatch, "b", true);
    const next = manager.streamAgent(child.id, "Respond with exactly: New delivery", {
      clientMessageId: nextDispatch,
    });
    for await (const _event of next) {
      // Drain the later turn under the same task and root.
    }
    await vi.waitFor(async () => {
      const revised = (await read())[1]?.delegations.find(
        ({ conclusion }) =>
          conclusion?.resultKind === "final_body" && conclusion.preview === "New delivery",
      )?.conclusion;
      expect(revised).toMatchObject({
        verificationGaps: ["未记录验证证据"],
        evidenceRef: { turnId: expect.not.stringMatching(evidence.turn.turnId) },
      });
    });
  },
  TEST_TIMEOUT,
);

test(
  "shows the latest verified specialist delivery from the current Main Control turn",
  async (context) => {
    const first = "Coordinate first specialist result";
    const next = "Coordinate next specialist result";
    const old = "Hold the prior specialist report";
    const lateSummary = "A late report from the first dispatch";
    const firstMain = Promise.withResolvers<void>();
    const nextMain = Promise.withResolvers<void>();
    const oldChild = Promise.withResolvers<void>();
    const releases = [firstMain, nextMain, oldChild].map(() => Promise.withResolvers<void>());
    const reportWaiting = Promise.withResolvers<void>();
    const deliverReport = Promise.withResolvers<void>();
    context.onTestFinished(() => {
      for (const gate of releases) gate.resolve();
      deliverReport.resolve();
    });
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        beforeTurnComplete: async (prompt) => {
          const value = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          const index = [first, next, old].findIndex((marker) => value.includes(marker));
          if (index < 0) return;
          [firstMain, nextMain, oldChild][index]!.resolve();
          await releases[index]!.promise;
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.workspaceTopicThreads]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Current Main Control delivery",
        topic: { summary: "Match Main Control rounds" },
        mainAgent: { config },
      }),
    );
    const manager = daemon.daemon.agentManager;
    const serverId = daemon.daemon.getServerId();
    const rootMessageId = randomUUID();
    const scope = { workspaceId: workspace.workspace.id, mainAgentId: workspace.mainAgent!.id };
    const topicKey = "msg:" + rootMessageId;
    const createChild = () =>
      manager.createAgent(config, undefined, {
        workspaceId: scope.workspaceId,
        labels: {
          [PARENT_AGENT_ID_LABEL]: scope.mainAgentId,
          [PARENT_REPORTING_LABEL]: "explicit",
        },
      });
    const child = await createChild();
    const otherChild = await createChild();
    const reporter = await createChild();
    const mainTools = await connectTopicTaskTools(context, daemon, scope.mainAgentId);
    const reporterTools = await connectTopicTaskTools(context, daemon, reporter.id);
    const read = async () => {
      const {
        payload: { result },
      } = await request(
        socket,
        { type: "workspace.topic.control.list.request", ...scope, topicKey },
        "workspace.topic.control.list.response",
      );
      if (result.status !== "ok") throw new Error(result.status);
      return result.snapshot.topics[0];
    };
    const dispatch = async (agentId: string, prompt: string) => {
      const result = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: { agentId, prompt, reportRequired: true },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    };
    const direct = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: scope.mainAgentId,
        messageId: rootMessageId,
        text: first,
      },
      "send_agent_message_response",
    );
    expect(direct.payload.accepted).toBe(true);
    await firstMain.promise;
    const firstTurn = manager.getActiveTopicControlTurn(scope.mainAgentId)?.turn;
    expect(firstTurn).toBeDefined();
    const legacyMessageId = randomUUID();
    await manager.topicDelegations!.admit({
      ...scope,
      rootMessageId,
      rootPromptText: first,
      messageId: legacyMessageId,
      agentId: child.id,
      serverId,
      explicitlyAssigned: true,
    });
    for await (const _event of manager.streamAgent(
      child.id,
      "Respond with exactly: Legacy delivery",
      { clientMessageId: legacyMessageId },
    )) {
      // Drain the historical shape through the real manager.
    }
    const legacy = await read();
    expect(
      legacy?.delegations.some(({ conclusion }) => conclusion?.resultKind === "final_body"),
    ).toBe(true);
    expect(legacy?.currentSpecialistDelivery).toBeUndefined();

    await dispatch(child.id, "Respond with exactly: First specialist delivery");
    await vi.waitFor(
      async () => {
        expect(await manager.topicDelegations!.specialistDeliveryOrigins(scope)).toContainEqual(
          expect.objectContaining({ mainTurn: firstTurn, agentId: child.id, rootMessageId }),
        );
        expect((await read())?.currentSpecialistDelivery).toMatchObject({
          mainTurn: firstTurn,
          turn: { targetAgentId: child.id, targetServerId: serverId },
          conclusion: {
            resultKind: "final_body",
            preview: "First specialist delivery",
            evidenceRef: { targetAgentId: child.id },
            verificationGaps: ["未记录验证证据"],
          },
        });
      },
      { timeout: 8000 },
    );
    await dispatch(otherChild.id, "Respond with exactly: Second specialist delivery");
    await vi.waitFor(
      async () => {
        expect(await manager.topicDelegations!.specialistDeliveryOrigins(scope)).toContainEqual(
          expect.objectContaining({ mainTurn: firstTurn, agentId: otherChild.id, rootMessageId }),
        );
        const view = await read();
        expect(view?.delegations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              conclusion: expect.objectContaining({
                resultKind: "final_body",
                preview: "First specialist delivery",
              }),
            }),
            expect.objectContaining({
              conclusion: expect.objectContaining({
                resultKind: "final_body",
                preview: "Second specialist delivery",
              }),
            }),
          ]),
        );
        expect(view?.currentSpecialistDelivery).toMatchObject({
          mainTurn: firstTurn,
          turn: { targetAgentId: otherChild.id, targetServerId: serverId },
          conclusion: {
            resultKind: "final_body",
            preview: "Second specialist delivery",
            evidenceRef: { targetAgentId: otherChild.id },
          },
        });
      },
      { timeout: 8000 },
    );
    const originalDispatch = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
    const hold = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    hold.mockImplementation(async function (this: VoiceAssistantWebSocketServer, ...args) {
      if (args[1].prompt.includes(lateSummary)) {
        reportWaiting.resolve();
        await deliverReport.promise;
      }
      return originalDispatch.apply(this, args);
    });
    context.onTestFinished(() => hold.mockRestore());
    await dispatch(reporter.id, old);
    await oldChild.promise;
    const report = await reporterTools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary: lateSummary },
    });
    expect(report.isError, JSON.stringify(report)).not.toBe(true);
    await reportWaiting.promise;
    releases[0]!.resolve();
    await vi.waitFor(async () => {
      const result = await read();
      expect(result?.delegations[0]?.conclusion).toMatchObject({
        resultKind: "final_body",
        turn: firstTurn,
      });
      expect(result?.currentSpecialistDelivery).toBeUndefined();
    });
    const followUp = await request(
      socket,
      {
        type: "workspace.topic.reply.request",
        ...scope,
        rootMessageId,
        topicKey,
        clientMessageId: randomUUID(),
        text: next,
        routeMode: "main",
      },
      "workspace.topic.reply.response",
    );
    expect(followUp.payload.error).toBeNull();
    await nextMain.promise;
    const nextTurn = manager.getActiveTopicControlTurn(scope.mainAgentId)?.turn;
    expect(nextTurn?.turnId).toBeDefined();
    expect(nextTurn?.turnId).not.toBe(firstTurn?.turnId);
    deliverReport.resolve();
    await vi.waitFor(async () => {
      const result = await read();
      expect(result?.reportCoverage.received).toBe(1);
      expect(result?.currentSpecialistDelivery).toBeUndefined();
    });
    await dispatch(child.id, "Respond with exactly: Current specialist delivery");
    await vi.waitFor(
      async () =>
        expect((await read())?.currentSpecialistDelivery).toMatchObject({
          mainTurn: nextTurn,
          conclusion: { resultKind: "final_body", preview: "Current specialist delivery" },
        }),
      { timeout: 8000 },
    );
    releases[1]!.resolve();
    releases[2]!.resolve();
    await vi.waitFor(async () => {
      const result = await read();
      expect(result?.delegations[0]?.conclusion).toMatchObject({
        resultKind: "final_body",
        turn: nextTurn,
      });
      expect(result?.currentSpecialistDelivery).toBeUndefined();
    });
  },
  TEST_TIMEOUT,
);

test(
  "keeps the first Main Control turn with its confirmed task binding among sibling tasks",
  async (context) => {
    const mainPrompt = "Respond with exactly: Main Control accepted the promoted task";
    const mainReady = Promise.withResolvers<void>();
    const finishMain = Promise.withResolvers<void>();
    context.onTestFinished(() => finishMain.resolve());
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        beforeTurnComplete: async (prompt) => {
          if (!JSON.stringify(prompt).includes(mainPrompt)) return;
          mainReady.resolve();
          await finishMain.promise;
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.workspaceTopicThreads]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "First question promotion",
        topic: { summary: "Bind the initial Main Control turn" },
        mainAgent: { config },
      }),
    );
    const scope = { workspaceId: workspace.workspace.id, mainAgentId: workspace.mainAgent!.id };
    const manager = daemon.daemon.agentManager;
    const rootMessageId = randomUUID();
    const mainTools = await connectTopicTaskTools(context, daemon, scope.mainAgentId);
    const dispatch = async (taskId: string, text: string) => {
      const agent = await manager.createAgent(config, undefined, {
        workspaceId: scope.workspaceId,
        labels: {
          [PARENT_AGENT_ID_LABEL]: scope.mainAgentId,
          [PARENT_REPORTING_LABEL]: "explicit",
        },
      });
      const result = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: {
          agentId: agent.id,
          prompt: "Respond with exactly: " + text,
          requireParentOwnership: true,
          taskBinding: { taskId, title: taskId },
        },
      });
      expect(result.structuredContent).toMatchObject({ success: true, taskId });
      expect(result.structuredContent).not.toHaveProperty("taskBindingError");
      return agent.id;
    };
    const read = async (taskId: string) => {
      const {
        payload: { result },
      } = await request(
        socket,
        { type: "workspace.topic.control.list.request", ...scope, topicKey: `task:${taskId}` },
        "workspace.topic.control.list.response",
      );
      if (result.status !== "ok" || !result.snapshot.topics[0]) throw new Error("Missing task");
      return result.snapshot.topics[0];
    };
    const sent = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: scope.mainAgentId,
        messageId: rootMessageId,
        text: mainPrompt,
      },
      "send_agent_message_response",
    );
    expect(sent.payload.accepted).toBe(true);
    await mainReady.promise;
    const origin = manager.getActiveTopicControlTurn(scope.mainAgentId);
    expect(origin?.scope).toMatchObject({ rootMessageId });
    expect(origin?.scope.taskId).toBeUndefined();
    const leadA = await dispatch("task-a", "Promoted task delivery");
    const leadB = await dispatch("task-b", "Sibling task delivery");
    await vi.waitFor(async () => {
      const a = await read("task-a");
      const b = await read("task-b");
      expect(a.scope.rootMessageId).toBe(rootMessageId);
      expect(b.scope.rootMessageId).toBe(rootMessageId);
      expect(a.currentSpecialistDelivery).toMatchObject({
        mainTurn: origin!.turn,
        turn: { targetAgentId: leadA },
        conclusion: {
          resultKind: "final_body",
          preview: "Promoted task delivery",
          evidenceRef: { targetAgentId: leadA },
          verificationGaps: ["未记录验证证据"],
        },
      });
      expect(a.delegations.some(({ recipient }) => recipient.targetAgentId === leadB)).toBe(false);
      expect(b.delegations).toMatchObject([
        { recipient: { targetAgentId: leadB }, conclusion: { preview: "Sibling task delivery" } },
      ]);
      expect(b.currentSpecialistDelivery).toBeUndefined();
    });
    finishMain.resolve();
    await vi.waitFor(async () => {
      const a = await read("task-a");
      const b = await read("task-b");
      expect(a.delegations[0]).toMatchObject({
        turn: origin!.turn,
        conclusion: {
          resultKind: "final_body",
          preview: "Main Control accepted the promoted task",
        },
      });
      expect(a.currentSpecialistDelivery).toBeUndefined();
      expect(
        b.delegations.some(({ recipient }) => recipient.targetAgentId === scope.mainAgentId),
      ).toBe(false);
    });
    const main = (await read("task-a")).delegations[0]!;
    if (!main.conclusion || !("evidenceRef" in main.conclusion))
      throw new Error("Missing evidence");
    const { evidenceRef } = main.conclusion;
    const getEvidence = (taskId: string) =>
      request(
        socket,
        {
          type: "workspace.topic.control.evidence.get.request",
          ...scope,
          topicKey: `task:${taskId}`,
          delegationId: main.delegationId,
          ...evidenceRef,
        },
        "workspace.topic.control.evidence.get.response",
      );
    expect((await getEvidence("task-a")).payload.result.status).toBe("ok");
    expect((await getEvidence("task-b")).payload.result.status).toBe("unavailable");
  },
  TEST_TIMEOUT,
);

test(
  "refreshes source-only unlocated approvals without attaching them to another topic or main",
  async (context) => {
    const daemon = await startDaemon(context);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
      [CLIENT_CAPS.ownedSubscriptions]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir, modeId: "default" };
    const createMain = (title: string) =>
      createWorkspace(
        socket,
        directoryWorkspace(daemon, { title, topic: { summary: title }, mainAgent: { config } }),
      );
    const workspace = await createMain("Unlocated approvals");
    const other = await createMain("Separate Main Control");
    const scope = { workspaceId: workspace.workspace.id, mainAgentId: workspace.mainAgent!.id };
    const manager = daemon.daemon.agentManager;
    const serverId = daemon.daemon.getServerId();
    const createChild = (workspaceId: string, parentId: string) =>
      manager.createAgent(config, undefined, {
        workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: parentId },
      });
    const specialist = await createChild(scope.workspaceId, scope.mainAgentId);
    const unrelated = await createChild(other.workspace.id, other.mainAgent!.id);
    const roots = ["approval-a", ...Array.from({ length: 32 }, (_, i) => `approval-b-${i}`)];
    const dispatchIds = roots.map(() => randomUUID());
    const refresh = vi.spyOn(TopicControlService.prototype, "refresh");
    try {
      for (const [i, rootMessageId] of roots.entries()) {
        await manager.topicDelegations!.admit({
          ...scope,
          rootMessageId,
          rootPromptText: rootMessageId,
          messageId: dispatchIds[i]!,
          agentId: specialist.id,
          serverId,
          explicitlyAssigned: true,
        });
      }
      // Admission persists the delegation before its background refresh updates the cursor revision.
      await Promise.all(refresh.mock.results.map(({ value }) => value));
    } finally {
      refresh.mockRestore();
    }
    const list = (fields: { topicKey?: string; cursor?: string; mainAgentId?: string } = {}) =>
      request(
        socket,
        { type: "workspace.topic.control.list.request", ...scope, ...fields },
        "workspace.topic.control.list.response",
      ).then(({ payload }) => payload.result);
    const snapshot = async (fields?: Parameters<typeof list>[0]) => {
      const result = await list(fields);
      if (result.status !== "ok") throw new Error(result.status);
      return result.snapshot;
    };
    const start = (agentId: string, messageId: string = randomUUID()) =>
      (async () => {
        for await (const _event of manager.streamAgent(
          agentId,
          'Create a file named "approval.txt" with the content "example"',
          { clientMessageId: messageId },
        )) {
          // Drain the production fake provider.
        }
      })();
    const pending = (id: string) =>
      vi.waitFor(() => {
        const [permission] = manager.getPendingPermissions(id);
        if (!permission) throw new Error("Waiting for current permission");
        return permission.id;
      });
    const deny = (agentId: string, requestId: string) =>
      request(
        socket,
        {
          type: "agent_permission_response",
          agentId,
          requestId,
          response: { behavior: "deny" },
        },
        "agent_permission_resolved",
      );
    const subscriptionId = randomUUID();
    await request(
      socket,
      {
        type: "workspace.topic.control.subscription.set.request",
        ...scope,
        subscriptionId,
        active: true,
      },
      "workspace.topic.control.subscription.set.response",
    );
    const nextScopeRefresh = () =>
      waitForSession(socket, "unlocated approval scope refresh", (message) =>
        message.type === "workspace.topic.control.updated" &&
        message.payload.subscriptionId === subscriptionId &&
        message.payload.topicKey === "scope:unlocated-permissions" &&
        message.payload.change.kind === "refresh"
          ? message.payload
          : undefined,
      );
    const bound = async (index: number) => {
      const running = start(specialist.id, dispatchIds[index]);
      const id = await pending(specialist.id);
      await vi.waitFor(async () => {
        const view = await snapshot({ topicKey: "msg:" + roots[index] });
        expect(view.topics[0]?.permissions).toContainEqual(
          expect.objectContaining({ sourceRequestId: id, state: "pending" }),
        );
        expect(view.unlocatedPermissions).toEqual([]);
      });
      expect((await snapshot()).unlocatedPermissions).toEqual([]);
      await deny(specialist.id, id);
      await running;
      return id;
    };
    const approvalA = await bound(0);
    const approvalB = await bound(32);
    expect(approvalB).not.toBe(approvalA);
    const otherRun = start(unrelated.id);
    const otherId = await pending(unrelated.id);
    const before = await snapshot();
    expect(before.nextCursor).not.toBeNull();
    expect(before.unlocatedPermissions).toEqual([]);
    expect((await list({ mainAgentId: other.mainAgent!.id })).status).toBe("denied");

    const added = nextScopeRefresh();
    const activeRun = start(specialist.id);
    const id = await pending(specialist.id);
    const expected = [
      { targetServerId: serverId, targetAgentId: specialist.id, sourceRequestId: id },
    ];
    await added;
    expect((await list({ cursor: before.nextCursor! })).status).toBe("stale_cursor");
    const [first, last] = await (async () => {
      // A background refresh can invalidate either page. Restart from page one like the client.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const firstPage = await snapshot();
        expect(firstPage.nextCursor).not.toBeNull();
        const next = await list({ cursor: firstPage.nextCursor! });
        if (next.status === "stale_cursor") continue;
        if (next.status !== "ok") throw new Error(next.status);
        return [firstPage, next.snapshot];
      }
      throw new Error("Could not read both approval pages at the same revision");
    })();
    expect(last.revision).toBe(first.revision);
    expect(first.topics).toHaveLength(32);
    expect(last.topics).toHaveLength(1);
    expect(last.unlocatedPermissions).toEqual([]);
    for (const page of [first, await snapshot({ topicKey: "msg:" + roots[0] })]) {
      expect(page.unlocatedPermissions).toEqual(expected);
      expect(
        page.topics
          .flatMap(({ permissions }) => permissions)
          .map(({ sourceRequestId }) => sourceRequestId),
      ).not.toContain(id);
    }
    const removed = nextScopeRefresh();
    await deny(specialist.id, id);
    await removed;
    expect((await snapshot()).unlocatedPermissions).toEqual([]);
    await deny(unrelated.id, otherId);
    await Promise.all([activeRun, otherRun]);
  },
  TEST_TIMEOUT,
);

test(
  "paginates source-only approvals past page one even when the last page has no topics",
  async (context) => {
    const daemon = await startDaemon(context);
    const caps = { [CLIENT_CAPS.workspaceTopicControlV1]: true };
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, caps);
    const config = { provider: "codex" as const, cwd: daemon.staticDir, modeId: "default" };
    const createMain = (title: string) =>
      createWorkspace(
        socket,
        directoryWorkspace(daemon, { title, topic: { summary: title }, mainAgent: { config } }),
      );
    const workspace = await createMain("Paginate approvals");
    const other = await createMain("Separate approvals");
    const scope = { workspaceId: workspace.workspace.id, mainAgentId: workspace.mainAgent!.id };
    const manager = daemon.daemon.agentManager;
    const targetServerId = daemon.daemon.getServerId();
    const startApproval = async (workspaceId: string, parentId: string) => {
      const agent = await manager.createAgent(config, undefined, {
        workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: parentId },
      });
      const done = (async () => {
        for await (const _event of manager.streamAgent(
          agent.id,
          'Create a file named "approval.txt" with the content "example"',
          { clientMessageId: randomUUID() },
        )) {
          // Drain the normal provider turn after it receives a decision.
        }
      })();
      const sourceRequestId = await vi.waitFor(
        () => {
          const [permission] = manager.getPendingPermissions(agent.id);
          if (!permission) throw new Error("Waiting for current permission");
          return permission.id;
        },
        { timeout: 5000 },
      );
      return { done, source: { targetServerId, targetAgentId: agent.id, sourceRequestId } };
    };
    const pending = await Promise.all(
      Array.from({ length: 33 }, () => startApproval(scope.workspaceId, scope.mainAgentId)),
    );
    pending.sort((a, b) => a.source.targetAgentId.localeCompare(b.source.targetAgentId));
    const foreign = await startApproval(other.workspace.id, other.mainAgent!.id);
    const expected = pending.map(({ source }) => source);
    const list = (cursor?: string, from = socket, mainAgentId = scope.mainAgentId) =>
      request(
        from,
        {
          type: "workspace.topic.control.list.request",
          ...scope,
          mainAgentId,
          ...(cursor ? { cursor } : {}),
        },
        "workspace.topic.control.list.response",
      ).then(({ payload }) => payload.result);
    const snapshot = async (cursor?: string) => {
      const result = await list(cursor);
      if (result.status !== "ok") throw new Error(result.status);
      return result.snapshot;
    };
    const empty = await snapshot();
    expect(empty.topics).toEqual([]);
    expect(empty.unlocatedPermissions).toEqual(expected.slice(0, 32));
    expect(empty.nextCursor).not.toBeNull();
    const tail = await snapshot(empty.nextCursor!);
    expect(tail).toMatchObject({
      topics: [],
      unlocatedPermissions: [expected[32]],
      nextCursor: null,
      revision: empty.revision,
      snapshotEpoch: empty.snapshotEpoch,
    });
    expect((await list(undefined, socket, other.mainAgent!.id)).status).toBe("denied");
    const peer = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, caps);
    expect((await list(empty.nextCursor!, peer.socket)).status).toBe("stale_cursor");

    await manager.topicDelegations!.admit({
      ...scope,
      rootMessageId: "one-topic",
      rootPromptText: "One topic",
      messageId: randomUUID(),
      agentId: expected[0]!.targetAgentId,
      serverId: targetServerId,
      explicitlyAssigned: true,
    });
    const one = await snapshot();
    expect(one.topics).toHaveLength(1);
    expect(one.unlocatedPermissions).toEqual(expected.slice(0, 32));
    expect(one.nextCursor).not.toBeNull();
    expect(await snapshot(one.nextCursor!)).toMatchObject({
      topics: [],
      unlocatedPermissions: [expected[32]],
      nextCursor: null,
    });
    const settle = async ({ source, done }: (typeof pending)[number]) => {
      await manager.respondToPermission(source.targetAgentId, source.sourceRequestId, {
        behavior: "deny",
      });
      await done;
    };
    // Settle the last entry so validating only the first page cannot detect the change.
    await settle(pending[32]!);
    expect((await list(one.nextCursor!)).status).toBe("stale_cursor");
    expect(await snapshot()).toMatchObject({
      topics: [expect.anything()],
      unlocatedPermissions: expected.slice(0, 32),
      nextCursor: null,
    });
    await Promise.all([...pending.slice(0, 32), foreign].map(settle));
  },
  TEST_TIMEOUT,
);

test(
  "reconciles delivered topic input against a restarted daemon's persisted timeline",
  async (context) => {
    const followupPrompt = "Respond with exactly: Stored reply";
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const initial = await startDaemon(context, {
      agentClients: createTestAgentClients({
        beforeTurnComplete: async (prompt) => {
          // Delegated turns append parent-report instructions after the user prompt.
          if (typeof prompt === "string" && prompt.split("\n", 1)[0] === followupPrompt) {
            blocked.resolve();
            await release.promise;
          }
        },
      }),
    });
    context.onTestFinished(() => release.resolve());
    const capabilities = {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
      [CLIENT_CAPS.ownedSubscriptions]: true,
    };
    const { socket } = await initial.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, capabilities);
    const config = { provider: "codex" as const, cwd: initial.staticDir };
    const created = await createWorkspace(
      socket,
      directoryWorkspace(initial, {
        title: "Durable delivered input",
        topic: { summary: "Recover receipts" },
        mainAgent: { config },
      }),
    );
    const rootMessageId = randomUUID();
    const scope = {
      workspaceId: created.workspace.id,
      mainAgentId: created.mainAgent!.id,
      rootMessageId,
      topicKey: "msg:" + rootMessageId,
    };
    const manager = initial.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId: scope.workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: scope.mainAgentId },
    });
    const messageId = randomUUID();
    await manager.topicDelegations!.admit({
      ...scope,
      rootPromptText: "Initial handoff",
      messageId,
      agentId: child.id,
      serverId: initial.daemon.getServerId(),
      explicitlyAssigned: true,
    });
    const run = manager.streamAgent(child.id, "Initial handoff", { clientMessageId: messageId });
    for await (const _event of run) {
      // Drain the initial dispatch.
    }
    const list = async (client: WebSocket) => {
      const {
        payload: { result },
      } = await request(
        client,
        {
          type: "workspace.topic.control.list.request",
          ...scope,
        },
        "workspace.topic.control.list.response",
      );
      if (result.status !== "ok") throw new Error(result.status);
      return result.snapshot.topics[0]!;
    };
    const explicitDelegationId = (await list(socket)).delegations[0]!.delegationId;
    const {
      payload: { result: route },
    } = await request(
      socket,
      {
        type: "workspace.topic.control.target.resolve.request",
        ...scope,
        explicitDelegationId,
        intent: "queue",
      },
      "workspace.topic.control.target.resolve.response",
    );
    if (route.status !== "resolved") throw new Error(route.status);
    const {
      payload: { result: input },
    } = await request(
      socket,
      {
        type: "workspace.topic.control.input.request",
        ...scope,
        ...route.recipient,
        delegationId: explicitDelegationId,
        clientMessageId: randomUUID(),
        routeRevision: route.routeRevision,
        intent: "queue",
        text: followupPrompt,
      },
      "workspace.topic.control.input.response",
    );
    if (input.status !== "accepted") throw new Error(input.status);
    await blocked.promise;
    const delivered = await vi.waitFor(async () => {
      const observed = (await list(socket)).inputs.find(
        ({ operationId }) => operationId === input.receipt.operationId,
      );
      if (observed?.deliveryState !== "delivered") throw new Error("Missing delivered receipt");
      return observed;
    });
    await vi.waitFor(async () =>
      expect(await manager.getTimelineRows(child.id)).toContainEqual(
        expect.objectContaining({
          turnId: delivered.turn!.turnId,
          item: expect.objectContaining({
            type: "assistant_message",
            text: expect.stringContaining("Stored reply"),
          }),
        }),
      ),
    );
    const initialStore = new TopicControlStore(initial.paseoHome);
    const findInput = (turn: { operationId?: string }) =>
      turn.operationId === delivered.operationId;
    await vi.waitFor(async () => {
      const binding = await initialStore.run(scope.workspaceId, ({ turns }) =>
        turns.find(findInput),
      );
      expect(binding?.inputReply).toMatchObject({ sourceMessageId: expect.any(String) });
    });
    const restartRoot = await mkdtemp(join(tmpdir(), "paseo-topic-receipt-restart-"));
    context.onTestFinished(() => rm(restartRoot, { recursive: true, force: true }));
    await cp(initial.paseoHome, join(restartRoot, ".paseo"), { recursive: true });
    const recoveredStore = new TopicControlStore(join(restartRoot, ".paseo"));
    const unverifiedId = randomUUID();
    await recoveredStore.run(scope.workspaceId, async (data, write) => {
      const existing = data.inputs.find(
        ({ receipt }) => receipt.operationId === delivered.operationId,
      )!;
      // Simulate a second delivered handoff with the same turn ID but no matching user message.
      data.inputs.push({
        ...existing,
        receipt: { ...existing.receipt, operationId: unverifiedId },
      });
      await write();
    });
    const started = vi.fn();
    const restarted = await startDaemon(context, {
      paseoHomeRoot: restartRoot,
      staticDir: initial.staticDir,
      resumeOnStartup: false,
      agentClients: createTestAgentClients({ onStartTurn: started }),
    });
    const { socket: recovered } = await restarted.connect(
      CURRENT_CLIENT,
      CURRENT_APP_VERSION,
      capabilities,
    );
    const view = await list(recovered);
    expect(view.inputs).toContainEqual(
      expect.objectContaining({
        operationId: delivered.operationId,
        deliveryState: "effective",
        evidence: expect.objectContaining({ turnId: delivered.turn!.turnId }),
      }),
    );
    expect(view.inputs).toContainEqual(
      expect.objectContaining({
        operationId: unverifiedId,
        deliveryState: "delivered",
        reason: "Input was delivered. Effectiveness could not be confirmed.",
      }),
    );
    expect(started).not.toHaveBeenCalled();
    const items = await recoveredStore.run(scope.workspaceId, (data) =>
      data.inputs.map(({ receipt }) => receipt),
    );
    expect(items).toEqual(expect.arrayContaining(view.inputs));
    release.resolve();
  },
  TEST_TIMEOUT,
);

test.for(["live", "restart"] as const)(
  "autopilot refuses an ordinary local checkout and delivers an unverified redline (%s)",
  async (delivery, context) => {
    const policies = vi.fn();
    const agentClients = () =>
      createTestAgentClients({
        onStartTurn: (_prompt, _config, options) =>
          policies(options?.getMainControlAutopilotInstructions?.()),
        assistantText: () => "Should I continue?",
      });
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: agentClients(),
    });
    execFileSync("git", ["init", "--quiet", daemon.staticDir]);
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
    });
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Legacy checkout",
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    if (!mainAgent) throw new Error("Expected the persisted Main Control agent");
    expect(workspace).toMatchObject({ workspaceKind: "local_checkout", hasActiveMainAgent: true });
    expect(workspace.topic).toBeUndefined();
    await openInteractiveAgent(socket, mainAgent.id);
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      clientId: "autopilot-legacy-checkout",
      appVersion: CURRENT_APP_VERSION,
    });
    context.onTestFinished(() => client.close());
    await client.connect();
    const scope = { workspaceId: workspace.id };
    const topic = { ...scope, topicKey: "msg:legacy-root" };
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(
      { provider: "codex", cwd: daemon.staticDir },
      undefined,
      {
        workspaceId: workspace.id,
        labels: {
          [PARENT_AGENT_ID_LABEL]: mainAgent.id,
          [PARENT_REPORTING_LABEL]: "explicit",
          [TASK_ID_LABEL]: "legacy-task",
          [TOPIC_ROOT_MESSAGE_ID_LABEL]: "legacy-root",
        },
      },
    );
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const originalTask = await ledger.upsert(workspace.id, {
      taskId: "legacy-task",
      title: "Legacy task",
      rootMessageId: "legacy-root",
      leadAgentId: child.id,
    });

    const unsupportedLegacy = {
      status: "off",
      supported: false,
      unavailableReason: "workspace_not_topic",
    };
    await expect(client.getMainControlAutopilot(scope)).resolves.toMatchObject({
      ...scope,
      ...unsupportedLegacy,
    });
    await expect(client.getMainControlAutopilot(topic)).resolves.toMatchObject({
      ...topic,
      ...unsupportedLegacy,
    });
    for (const action of ["enable", "resume", "pause", "disable", "inherit"] as const) {
      await expect(client.updateMainControlAutopilot({ ...topic, action })).rejects.toMatchObject({
        reason: "workspace_not_topic",
      });
    }
    const store = daemon.daemon.agentManager.mainControlAutopilot!;
    expect(store.canonicalScope(topic)).toEqual(topic);
    expect(store.get(topic).status).toBe("off");

    const observed = vi.fn();
    context.onTestFinished(client.onMainControlAutopilotChanged(observed));
    await client.getMainControlAutopilot(scope);
    // Simulate a change from an older host path that wrote state for this checkout.
    await store.update(scope, "enable");
    await vi.waitFor(() =>
      expect(observed).toHaveBeenCalledWith({ ...scope, ...unsupportedLegacy }),
    );
    await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgent.id,
        text: "An ordinary prompt",
        messageId: randomUUID(),
      },
      "send_agent_message_response",
    );
    await vi.waitFor(() =>
      expect(daemon.daemon.agentManager.hasInFlightRun(mainAgent.id)).toBe(false),
    );
    expect(policies.mock.calls).toEqual([[undefined]]);
    const reporter = new Client({ name: "legacy-autopilot-report", version: "1" });
    context.onTestFinished(() => reporter.close());
    await reporter.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${child.id}`),
      ),
    );
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    if (delivery === "restart") dispatch.mockImplementationOnce(() => new Promise(() => {}));
    const summary = "Approval is required for this change.";
    expect(
      (
        await reporter.callTool({
          name: "report_to_parent",
          arguments: { status: "blocked", blockerCategory: "redline", summary },
        })
      ).isError,
    ).not.toBe(true);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    const [record, report] = dispatch.mock.calls[0]!;
    expect(record).toMatchObject({
      taskId: "legacy-task",
      rootMessageId: "legacy-root",
      localReportSource: "unverified_task_labels",
    });
    let recipient = daemon;
    let reader = socket;
    if (delivery === "restart") {
      await reporter.close();
      await client.close();
      socket.terminate();
      await daemon.daemon.stop();
      const saved = createJsonFinishSubscriptionStore(
        daemon.paseoHome,
        "finish-followup-reports.json",
      );
      await expect(saved.list()).resolves.toMatchObject([
        {
          id: record.id,
          localReportSource: "unverified_task_labels",
        },
      ]);
      recipient = await startDaemon(context, {
        cleanup: false,
        paseoHomeRoot: dirname(daemon.paseoHome),
        staticDir: daemon.staticDir,
        agentClients: agentClients(),
      });
      reader = (
        await recipient.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
          [CLIENT_CAPS.workspaceTopicControlV1]: true,
        })
      ).socket;
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
      expect(dispatch.mock.calls[1]?.[0]).toMatchObject({
        id: record.id,
        localReportSource: "unverified_task_labels",
      });
    }
    await expect(
      dispatch.mock.results[delivery === "restart" ? 1 : 0]?.value,
    ).resolves.toBeUndefined();
    const messageId = JSON.stringify([recipient.daemon.getServerId(), child.id, report.id]);
    const receipts = new MessageReceipts(join(recipient.paseoHome, "parent-report-receipts"));
    await expect(receipts.outcome(mainAgent.id, messageId)).resolves.toBe("accepted");
    const row = recipient.daemon.agentManager
      .fetchTimeline(mainAgent.id, { limit: 0 })
      .rows.find(
        ({ item }) =>
          item.type === "tool_call" && item.callId === `paseo-agent-message:${messageId}`,
      );
    expect(row?.item).toMatchObject({
      agentMessage: {
        text: `Report to parent (blocked):\n\n${summary}`,
        reportStatus: "blocked",
        blockerCategory: "redline",
      },
    });
    expect(row?.topicKey).toBeUndefined();
    const thread = new TopicThreadStore(daemon.paseoHome);
    expect(await thread.list({ ...scope, mainAgentId: mainAgent.id }, "task:legacy-task")).toEqual(
      [],
    );
    expect(await ledger.list(workspace.id)).toEqual([originalTask]);
    expect(policies.mock.calls).toEqual([[undefined], [undefined]]);
    const items = await request(
      reader,
      { type: "workspace.durable_item.list.request", ...scope },
      "workspace.durable_item.list.response",
    );
    expect(items.payload.items).toEqual([]);
    const { payload } = await request(
      reader,
      { type: "workspace.topic.control.list.request", ...scope, mainAgentId: mainAgent.id },
      "workspace.topic.control.list.response",
    );
    expect(payload.result.status).toBe("denied");
  },
  TEST_TIMEOUT,
);

test("retains an unverified redline in a topic workspace without applying its task labels", async (context) => {
  const turns = vi.fn();
  const daemon = await startDaemon(context, {
    mcpEnabled: true,
    agentClients: createTestAgentClients({ onStartTurn: turns }),
  });
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
  const config = { provider: "codex" as const, cwd: daemon.staticDir };
  const { workspace, mainAgent } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Unverified report",
      topic: { summary: "Unverified report" },
      mainAgent: { config },
    }),
  );
  if (!mainAgent) throw new Error("Missing Main Control");
  const manager = daemon.daemon.agentManager;
  const taskId = "unverified-topic-task";
  const child = await manager.createAgent(config, undefined, {
    workspaceId: workspace.id,
    labels: {
      [PARENT_AGENT_ID_LABEL]: mainAgent.id,
      [PARENT_REPORTING_LABEL]: "explicit",
      [TASK_ID_LABEL]: taskId,
    },
  });
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  const task = await ledger.upsert(workspace.id, {
    taskId,
    title: "Protected task",
    leadAgentId: child.id,
    status: "in_progress",
  });
  const scope = { workspaceId: workspace.id, topicKey: `task:${taskId}` };
  const store = manager.mainControlAutopilot!;
  await store.update(scope, "enable");
  const reporter = new Client({ name: "unverified-topic-report", version: "1" });
  context.onTestFinished(() => reporter.close());
  await reporter.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${child.id}`),
    ),
  );
  const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
  context.onTestFinished(() => dispatch.mockRestore());
  const summary = "Approval is required for this change.";
  const result = await reporter.callTool({
    name: "report_to_parent",
    arguments: { status: "blocked", blockerCategory: "redline", summary },
  });
  expect(result.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
  await expect(dispatch.mock.results[0]?.value).rejects.toThrow("verified workspace decision");
  const reports = createJsonFinishSubscriptionStore(
    daemon.paseoHome,
    "finish-followup-reports.json",
  );
  await expect(reports.list()).resolves.toMatchObject([
    {
      localReportSource: "unverified_task_labels",
      report: { parentReportStatus: "blocked", blockerCategory: "redline" },
    },
  ]);
  expect(turns).not.toHaveBeenCalled();
  await expect(ledger.list(workspace.id)).resolves.toEqual([task]);
  const { payload } = await request(
    socket,
    { type: "workspace.durable_item.list.request", workspaceId: workspace.id },
    "workspace.durable_item.list.response",
  );
  expect(payload.items).toEqual([]);
  expect(store.get(scope).status).toBe("active");
});

test.for([
  { label: "Main Control with a topic", topic: true },
  { label: "legacy Main Control without a topic", topic: false },
] as const)(
  "delivers a completion with only an unverified root label unscoped to $label",
  async ({ topic }, context) => {
    const daemon = await startDaemon(context, { mcpEnabled: true });
    const { socket } = topic
      ? await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
          [CLIENT_CAPS.workspaceButlerV1]: true,
          [CLIENT_CAPS.workspaceTopicThreads]: true,
        })
      : await daemon.connect(LEGACY_CLIENT);
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(
        daemon,
        topic ? { title: "Unverified completion", topic: {}, mainAgent: { config } } : {},
      ),
    );
    const manager = daemon.daemon.agentManager;
    const main = topic
      ? mainAgent
      : await manager.withWorkspaceMainCreation({ workspaceId: workspace.id }, (create) =>
          create(config, {}),
        );
    if (!main) throw new Error("Missing Main Control");
    const rootMessageId = randomUUID();
    await openInteractiveAgent(socket, main.id);
    if (topic) {
      const root = await request(
        socket,
        {
          type: "send_agent_message_request",
          agentId: main.id,
          messageId: rootMessageId,
          text: "Track a separate request",
        },
        "send_agent_message_response",
      );
      expect(root.payload.accepted).toBe(true);
      await vi.waitFor(() => expect(manager.hasInFlightRun(main.id)).toBe(false));
    }
    const threads = new TopicThreadStore(daemon.paseoHome);
    const readTopic = () =>
      threads.listWithAnchors(
        { workspaceId: workspace.id, mainAgentId: main.id },
        `msg:${rootMessageId}`,
      );
    const before = await readTopic();
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: {
        [PARENT_AGENT_ID_LABEL]: main.id,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TOPIC_ROOT_MESSAGE_ID_LABEL]: rootMessageId,
      },
    });
    const reporter = new Client({ name: "unverified-root-report", version: "1" });
    context.onTestFinished(() => reporter.close());
    await reporter.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${child.id}`),
      ),
    );

    const summary = "The unscoped work is complete.";
    const result = await reporter.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary },
    });
    expect(result.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
    const delivered = await vi.waitFor(
      () => {
        const item = manager
          .getTimeline(main.id)
          .find(
            (entry) => entry.type === "tool_call" && entry.agentMessage?.sender?.id === child.id,
          );
        if (item?.type !== "tool_call") throw new Error("Missing delivered Main Control report");
        return item.agentMessage;
      },
      { timeout: 8000 },
    );
    await expect(readTopic()).resolves.toEqual(before);
    expect(delivered).toMatchObject({
      reportStatus: "completed",
      text: expect.stringContaining(summary),
    });
    expect(delivered?.rootMessageId).toBeUndefined();
    expect(delivered?.taskId).toBeUndefined();
  },
);

test.for(["unrelated", "reserved", "recorded"] as const)(
  "recovers a saved root-only completion with a %s report binding",
  async (binding, context) => {
    const first = await startDaemon(context);
    const { socket } = await first.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.workspaceTopicThreads]: true,
    });
    const config = { provider: "codex" as const, cwd: first.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(first, {
        title: "Saved root-only completion",
        topic: {},
        mainAgent: { config },
      }),
    );
    if (!mainAgent) throw new Error("Missing Main Control");
    const scope = { workspaceId: workspace.id, mainAgentId: mainAgent.id };
    await openInteractiveAgent(socket, mainAgent.id);
    const rootMessageId = randomUUID();
    const rootPromptText = "Track a saved assignment";
    const sent = await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgent.id,
        messageId: rootMessageId,
        text: rootPromptText,
      },
      "send_agent_message_response",
    );
    expect(sent.payload.accepted).toBe(true);
    const manager = first.daemon.agentManager;
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgent.id)).toBe(false));
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgent.id,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TOPIC_ROOT_MESSAGE_ID_LABEL]: rootMessageId,
      },
    });
    const serverId = first.daemon.getServerId();
    const delegation = {
      ...scope,
      agentId: child.id,
      serverId,
      messageId: randomUUID(),
      turnId: "saved-child-turn",
      rootMessageId,
      rootPromptText,
      deliveryIntent: "silent" as const,
    };
    const delegations = manager.topicDelegations!;
    const runToken = randomUUID();
    await delegations.admit(delegation);
    await delegations.associateRun(delegation, runToken);
    await delegations.start(delegation);
    const id = randomUUID();
    if (binding === "reserved") {
      await delegations.reserveReportRun(delegation, id, runToken);
    } else {
      await delegations.recordReport(
        delegation,
        binding === "recorded" ? id : randomUUID(),
        "completed",
      );
    }

    socket.terminate();
    await first.daemon.stop();
    const summary = "The saved assignment is complete.";
    const saved = createJsonFinishSubscriptionStore(
      first.paseoHome,
      "finish-followup-reports.json",
    );
    await saved.put({
      id,
      callerAgentId: mainAgent.id,
      childAgentId: child.id,
      reportTurnId: delegation.turnId,
      rootMessageId,
      report: {
        id,
        title: "Specialist",
        event: "finished",
        prompt: `Report to parent (completed):\n\n${summary}`,
        parentReportStatus: "completed",
      },
    });
    const restarted = await startDaemon(context, {
      cleanup: false,
      paseoHomeRoot: dirname(first.paseoHome),
      staticDir: first.staticDir,
      resumeOnStartup: false,
    });
    expect(restarted.daemon.getServerId()).toBe(serverId);
    const thread = new TopicThreadStore(restarted.paseoHome);
    const topicKey = `msg:${rootMessageId}`;
    const outcome = await vi.waitFor(
      async () => {
        const entries = await thread.list(scope, topicKey);
        const recipient = await restarted.daemon.agentStorage.get(mainAgent.id);
        if (!recipient) throw new Error("Missing report recipient");
        const rows = (
          await restarted.daemon.agentManager.readStoredTimeline(recipient, { limit: 0 })
        ).rows;
        const delivered = rows.flatMap(({ item }) =>
          item.type === "tool_call" && item.agentMessage?.sender?.id === child.id
            ? [item.agentMessage]
            : [],
        );
        expect(entries.length + delivered.length).toBeGreaterThan(0);
        return { entries, delivered };
      },
      { timeout: 8000 },
    );
    if (binding === "unrelated") {
      expect(outcome.entries).toEqual([]);
      expect(outcome.delivered).toEqual([
        expect.objectContaining({
          reportStatus: "completed",
          text: expect.stringContaining(summary),
        }),
      ]);
      expect(outcome.delivered[0]?.rootMessageId).toBeUndefined();
      expect(outcome.delivered[0]?.taskId).toBeUndefined();
    } else {
      expect(outcome.entries).toEqual([
        expect.objectContaining({
          sourceMessageId: JSON.stringify([serverId, child.id, id]),
          origin: "subagent_report",
          reportStatus: "completed",
          rootMessageId,
          text: summary,
        }),
      ]);
      expect(outcome.delivered).toEqual([]);
    }
  },
  TEST_TIMEOUT,
);

test("autopilot distinguishes a missing or unopenable Main Control from an unsupported mode", async (context) => {
  const daemon = await startDaemon(context);
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "autopilot-topic-capability",
    appVersion: CURRENT_APP_VERSION,
  });
  context.onTestFinished(() => client.close());
  await client.connect();
  const missing = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Topic without Main Control",
      topic: { summary: "No Main Control" },
    }),
  );
  const missingScope = { workspaceId: missing.workspace.id };
  await expect(client.getMainControlAutopilot(missingScope)).resolves.toMatchObject({
    ...missingScope,
    status: "off",
    supported: false,
    unavailableReason: "main_control_unavailable",
  });
  await expect(
    client.updateMainControlAutopilot({ ...missingScope, action: "enable" }),
  ).rejects.toMatchObject({
    reason: "main_control_unavailable",
  });
  await expect(
    client.getMainControlAutopilot({ workspaceId: "missing-workspace" }),
  ).rejects.toMatchObject({
    reason: "workspace_unavailable",
  });

  const { workspace, mainAgent } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Topic with Main Control",
      topic: { summary: "Main Control capability" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  if (!mainAgent) throw new Error("Expected Main Control");
  const scope = { workspaceId: workspace.id };
  const manager = daemon.daemon.agentManager;
  const open = vi
    .spyOn(manager, "createAgentFromRecord")
    .mockRejectedValueOnce(new Error("Provider is offline"));
  context.onTestFinished(() => open.mockRestore());
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "enable" }),
  ).rejects.toMatchObject({
    reason: "main_control_unavailable",
  });
  expect(open).toHaveBeenCalledWith(mainAgent.id, expect.any(Function));
  const observed = vi.fn();
  context.onTestFinished(client.onMainControlAutopilotChanged(observed));
  await expect(client.getMainControlAutopilot(scope)).resolves.toMatchObject({
    status: "off",
    supported: false,
    canPrepare: true,
  });
  expect(open).toHaveBeenCalledOnce();
  const store = manager.mainControlAutopilot!;
  const prepareUpdate = vi.spyOn(store, "update");
  context.onTestFinished(() => prepareUpdate.mockRestore());
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "prepare" }),
  ).resolves.toMatchObject({
    status: "off",
    supported: true,
    topicStopKeys: [],
  });
  expect(prepareUpdate).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({ ...scope, status: "off", supported: true }),
    ),
  );
  observed.mockClear();
  await manager.closeAgent(mainAgent.id);
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({ ...scope, status: "off", supported: false, canPrepare: true }),
    ),
  );
  prepareUpdate.mockRestore();
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "enable" }),
  ).resolves.toMatchObject({
    status: "active",
    supported: true,
  });
  const agent = manager.getAgent(mainAgent.id);
  if (!agent?.session?.supportsMainControlAutopilot)
    throw new Error("Expected a live fake provider");
  const support = vi
    .spyOn(agent.session, "supportsMainControlAutopilot")
    .mockImplementation(() => manager.getAgent(mainAgent.id)?.currentModeId !== "always-ask");
  context.onTestFinished(() => support.mockRestore());
  const unsupported = { supported: false, unavailableReason: "main_control_unsupported" };
  await manager.setAgentMode(mainAgent.id, "always-ask");
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({ ...scope, status: "active", ...unsupported }),
    ),
  );
  await expect(client.getMainControlAutopilot(scope)).resolves.toMatchObject({
    status: "active",
    ...unsupported,
  });
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "pause" }),
  ).resolves.toMatchObject({ status: "paused", ...unsupported });
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({ ...scope, status: "paused", ...unsupported }),
    ),
  );
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "resume" }),
  ).rejects.toMatchObject({
    reason: "main_control_unsupported",
  });
  const update = store.update.bind(store);
  support.mockReturnValue(true);
  const changeModeBeforeUpdate = vi.spyOn(store, "update").mockImplementationOnce((...args) => {
    support.mockReturnValue(false);
    return update(...args);
  });
  context.onTestFinished(() => changeModeBeforeUpdate.mockRestore());
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "resume" }),
  ).rejects.toMatchObject({ reason: "main_control_unsupported" });
  expect(changeModeBeforeUpdate).toHaveBeenCalledOnce();
  expect(store.get(scope).status).toBe("paused");
  const task = { ...scope, topicKey: "task:missing" };
  await expect(
    client.updateMainControlAutopilot({ ...task, action: "disable" }),
  ).rejects.toMatchObject({
    reason: "topic_unavailable",
  });
});

test("autopilot reports access_denied when write access changes during prepare", async (context) => {
  const daemon = await startDaemon(context);
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
    [CLIENT_CAPS.mainControlAutopilot]: true,
  });
  const { workspace, mainAgent } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Autopilot permission",
      topic: { summary: "Autopilot permission" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  const manager = daemon.daemon.agentManager;
  const received = vi.spyOn(Session.prototype, "handleMessage");
  const requireSupport = manager.requireMainControlAutopilotSupport.bind(manager);
  const prepare = vi
    .spyOn(manager, "requireMainControlAutopilotSupport")
    .mockImplementationOnce((...args) => {
      const index = received.mock.calls.findIndex(
        ([msg]) => msg.type === "main_control.update_autopilot.request",
      );
      const session = received.mock.contexts[index];
      if (!session) throw new Error("Expected the requesting session");
      session.setPermissions(["workspace.read"]);
      return requireSupport(...args);
    });
  context.onTestFinished(() => {
    received.mockRestore();
    prepare.mockRestore();
  });
  const scope = { workspaceId: workspace.id };
  const { payload } = await request(
    socket,
    {
      type: "main_control.update_autopilot.request",
      ...scope,
      action: "prepare",
    },
    "rpc_error",
  );
  expect(payload).toMatchObject({
    code: "access_denied",
    requestType: "main_control.update_autopilot.request",
  });
  expect(prepare).toHaveBeenCalledOnce();
  expect(manager.getAgent(mainAgent!.id)?.session).toBeFalsy();
  expect(manager.mainControlAutopilot?.get(scope).status).toBe("off");
});

test.for(["create", "resume", "upgrade history", "join history load"] as const)(
  "autopilot prepare cannot launch the provider after write access is revoked (%s)",
  async (path, context) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const wait = async () => {
      entered.resolve();
      await release.promise;
    };
    const clients = createTestAgentClients();
    const codex = clients.codex!;
    const existingResume = codex.resumeSession.bind(codex);
    const create = vi.spyOn(codex, "createSession");
    const resume = vi.spyOn(codex, "resumeSession");
    const daemon = await startDaemon(context, { agentClients: clients });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
    });
    const cwd = join(daemon.staticDir, "cold-main");
    const moved = cwd + "-offline";
    await mkdir(cwd);
    const { workspace, mainAgent } = await createWorkspace(socket, {
      ...directoryWorkspace(daemon, {
        title: "Cold prepare authorization",
        topic: { summary: "Cold prepare authorization" },
        mainAgent: { config: { provider: "codex", cwd } },
      }),
      source: { kind: "directory", path: cwd },
    });
    if (!mainAgent) throw new Error("Expected Main Control");
    const agentId = mainAgent.id;
    const { agentManager: manager, agentStorage: storage } = daemon.daemon;
    if (path !== "create") {
      await openInteractiveAgent(socket, agentId);
      await manager.closeAgent(agentId);
      expect((await storage.get(agentId))?.persistence).toBeTruthy();
    }
    const loadHistory = () =>
      ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger: createTestLogger(),
        purpose: "history",
      });
    if (path === "upgrade history") {
      await rename(cwd, moved);
      const history = await loadHistory();
      await rename(moved, cwd);
      if (!history.session) throw new Error("Expected history session");
      const close = history.session.close.bind(history.session);
      vi.spyOn(history.session, "close").mockImplementationOnce(async () => {
        await wait();
        await close();
      });
    }
    create.mockClear();
    resume.mockClear();
    const enteredSupport = Promise.withResolvers<void>();
    const requireSupport = manager.requireMainControlAutopilotSupport.bind(manager);
    const support = vi.spyOn(manager, "requireMainControlAutopilotSupport");
    support.mockImplementationOnce((...args) => {
      enteredSupport.resolve();
      return requireSupport(...args);
    });
    const received = vi.spyOn(Session.prototype, "handleMessage");
    const available = vi.spyOn(codex, "isAvailable");
    const loaderWaiting = Promise.withResolvers<void>();
    const waitForClose = manager.waitForAgentClose.bind(manager);
    let historyLoad: ReturnType<typeof loadHistory> | undefined;
    if (path === "join history load") {
      await rename(cwd, moved);
      resume.mockImplementationOnce(async (...args) => {
        await wait();
        return existingResume(...args);
      });
      historyLoad = loadHistory();
    } else if (path !== "upgrade history") {
      available.mockImplementationOnce(async () => {
        await wait();
        return true;
      });
    }
    try {
      if (historyLoad) {
        await Promise.race([entered.promise, historyLoad]);
        await rename(moved, cwd);
        vi.spyOn(manager, "waitForAgentClose").mockImplementationOnce((...args) => {
          loaderWaiting.resolve();
          return waitForClose(...args);
        });
      }
      const preparing = request(
        socket,
        {
          type: "main_control.update_autopilot.request",
          workspaceId: workspace.id,
          action: "prepare",
        },
        "rpc_error",
      );
      const settledEarly = preparing.then(() => {
        throw new Error("Prepare replied before the authorization checkpoint");
      });
      await Promise.race([enteredSupport.promise, settledEarly]);
      const index = received.mock.calls.findIndex(
        ([msg]) => msg.type === "main_control.update_autopilot.request",
      );
      const session = received.mock.contexts[index];
      if (!session) throw new Error("Expected requesting session");
      await Promise.race([entered.promise, settledEarly]);
      if (historyLoad) await Promise.race([loaderWaiting.promise, settledEarly]);
      session.setPermissions(["workspace.read"]);
      release.resolve();
      await expect(preparing).resolves.toMatchObject({ payload: { code: "access_denied" } });
      await historyLoad;
      expect(create).not.toHaveBeenCalled();
      expect(resume).toHaveBeenCalledTimes(path === "join history load" ? 1 : 0);
      expect(manager.mainControlAutopilot?.get({ workspaceId: workspace.id }).status).toBe("off");
    } finally {
      release.resolve();
      received.mockRestore();
      available.mockRestore();
    }
  },
);

test("autopilot gets and retries pause for an independent task evicted from the ledger", async (context) => {
  const daemon = await startDaemon(context);
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
    [CLIENT_CAPS.mainControlAutopilot]: true,
  });
  const { workspace } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Retained automatic advancement",
      topic: { summary: "Retained automatic advancement" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  const workspaceId = workspace.id;
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "autopilot-evicted-task",
    appVersion: CURRENT_APP_VERSION,
  });
  context.onTestFinished(() => client.close());
  await client.connect();
  const manager = daemon.daemon.agentManager;
  const store = manager.mainControlAutopilot!;
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  const scope = { workspaceId, topicKey: "task:retired" };
  await ledger.upsert(workspaceId, { taskId: "retired", title: "Retired", status: "completed" });
  await expect(
    client.updateMainControlAutopilot({ ...scope, action: "enable" }),
  ).resolves.toMatchObject({
    status: "active",
  });
  for (let i = 0; i < 50; i++) {
    await ledger.upsert(workspaceId, {
      taskId: `newer-${i}`,
      title: "Newer terminal task",
      status: "completed",
    });
  }
  expect(await ledger.list(workspaceId)).not.toContainEqual(
    expect.objectContaining({ taskId: "retired" }),
  );
  await expect(client.getMainControlAutopilot(scope)).resolves.toMatchObject({ status: "active" });
  for (const action of ["enable", "resume"] as const) {
    await expect(client.updateMainControlAutopilot({ ...scope, action })).rejects.toMatchObject({
      reason: "topic_unavailable",
    });
  }
  await store.update({ workspaceId }, "enable");
  await store.update({ workspaceId, topicKey: "task:off" }, "disable");
  await store.update({ workspaceId: "different-workspace", topicKey: "task:foreign" }, "enable");
  await store.registerGate({ workspaceId, topicKey: "task:gate" }, "unrelated-gate");
  for (const topicKey of ["task:missing", "task:off", "task:gate", "task:foreign"]) {
    const other = { workspaceId, topicKey };
    await expect(client.getMainControlAutopilot(other)).rejects.toMatchObject({
      reason: "topic_unavailable",
    });
    await expect(
      client.updateMainControlAutopilot({ ...other, action: "pause" }),
    ).rejects.toMatchObject({
      reason: "topic_unavailable",
    });
  }
  const stop = vi.spyOn(manager, "stopMainControlAutopilot").mockResolvedValueOnce(false);
  const pause = () => client.updateMainControlAutopilot({ ...scope, action: "pause" });
  await expect(pause()).resolves.toMatchObject({ status: "paused", pausePending: true });
  await expect(client.getMainControlAutopilot(scope)).resolves.toMatchObject({
    status: "paused",
    pausePending: true,
  });
  const retried = await pause();
  expect(retried.status).toBe("paused");
  expect(retried.pausePending).toBeUndefined();
  expect(stop).toHaveBeenCalledTimes(2);
  await expect(client.getMainControlAutopilot(scope)).rejects.toMatchObject({
    reason: "topic_unavailable",
  });
});

test("autopilot observes only its capable authenticated source and preserves topic overrides", async (context) => {
  const daemon = await startDaemon(context);
  const { socket: legacy, info } = await daemon.connect(LEGACY_CLIENT);
  expect(info.features?.mainControlAutopilotRevision).toBe(true);
  const workspace = await createWorkspace(
    legacy,
    directoryWorkspace(daemon, {
      title: "Autopilot observation",
      topic: { summary: "Autopilot observation" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  const workspaceId = workspace.workspace.id;
  const mainAgentId = workspace.mainAgent?.id;
  if (!mainAgentId) throw new Error("Missing Main Control");
  await openInteractiveAgent(legacy, mainAgentId);
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "autopilot-observer",
    appVersion: CURRENT_APP_VERSION,
  });
  context.onTestFinished(() => client.close());
  await client.connect();
  const observed = vi.fn();
  const done = client.onMainControlAutopilotChanged(observed);
  context.onTestFinished(done);
  const unsolicited = vi.fn();
  legacy.on("message", (wire) => {
    const frame = WSOutboundMessageSchema.safeParse(JSON.parse(wire.toString()));
    if (
      frame.success &&
      frame.data.type === "session" &&
      frame.data.message.type === "main_control.autopilot.changed"
    )
      unsolicited();
  });
  await expect(client.getMainControlAutopilot({ workspaceId })).resolves.toEqual({
    workspaceId,
    status: "off",
    revision: expect.any(Number),
    supported: true,
    topicStopKeys: [],
  });
  const writer = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "autopilot-writer",
    appVersion: CURRENT_APP_VERSION,
  });
  context.onTestFinished(() => writer.close());
  await writer.connect();
  const other = await createWorkspace(
    legacy,
    directoryWorkspace(daemon, {
      title: "Unobserved autopilot workspace",
      topic: { summary: "Outside the observer's scope" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  await writer.updateMainControlAutopilot({ workspaceId: other.workspace.id, action: "enable" });
  await expect(
    client.updateMainControlAutopilot({ workspaceId, action: "enable" }),
  ).resolves.toEqual({
    workspaceId,
    status: "active",
    revision: expect.any(Number),
    supported: true,
    topicStopKeys: [],
  });
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith({
      workspaceId,
      status: "active",
      revision: expect.any(Number),
      supported: true,
      topicStopKeys: [],
    }),
  );
  const messageId = randomUUID();
  await request(
    legacy,
    {
      type: "send_agent_message_request",
      agentId: mainAgentId,
      messageId,
      text: "Start a topic",
    },
    "send_agent_message_response",
  );
  const topic = { workspaceId, topicKey: `msg:${messageId}` };
  const active = await client.getMainControlAutopilot(topic);
  expect(active).toMatchObject({
    ...topic,
    status: "active",
    inherited: true,
    revision: expect.any(Number),
  });
  const paused = await client.updateMainControlAutopilot({
    ...topic,
    action: "pause",
    expectedRevision: active.revision,
  });
  expect(paused).toEqual({
    ...topic,
    status: "paused",
    revision: expect.any(Number),
    pauseReason: "manual_pause",
    supported: true,
    topicStopKeys: [],
  });
  expect(paused.revision).toBeGreaterThan(active.revision ?? Number.NaN);
  await expect(client.getMainControlAutopilot({ workspaceId })).resolves.toMatchObject({
    status: "active",
  });
  await expect(
    client.getMainControlAutopilot({ workspaceId, topicKey: "msg:unknown" }),
  ).rejects.toMatchObject({ message: "Topic is unavailable.", reason: "topic_unavailable" });
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  await ledger.upsert(workspaceId, {
    taskId: "bound-topic",
    title: "Bound topic",
    rootMessageId: messageId,
  });
  await expect(client.getMainControlAutopilot(topic)).resolves.toMatchObject({
    topicKey: "task:bound-topic",
    requestedTopicKey: topic.topicKey,
    status: "paused",
  });
  await expect(
    client.updateMainControlAutopilot({ ...topic, action: "inherit" }),
  ).resolves.toMatchObject({
    topicKey: "task:bound-topic",
    requestedTopicKey: topic.topicKey,
    inherited: true,
  });
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({
        topicKey: "task:bound-topic",
        status: "active",
      }),
    ),
  );
  const store = daemon.daemon.agentManager.mainControlAutopilot!;
  await store.update(topic, "enable");
  await vi.waitFor(() =>
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId,
        topicKey: "task:bound-topic",
        topicStopKeys: ["task:bound-topic"],
      }),
    ),
  );
  await expect(client.getMainControlAutopilot({ workspaceId })).resolves.toMatchObject({
    topicStopKeys: ["task:bound-topic"],
  });
  expect(observed.mock.calls.filter(([state]) => state.requestedTopicKey)).toHaveLength(0);
  expect(observed).not.toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: other.workspace.id }),
  );
  expect(unsolicited).not.toHaveBeenCalled();
});

test("autopilot sends one scoped correction for an unambiguous punt, then pauses", async (context) => {
  const policies: Array<string | undefined> = [];
  const daemon = await startDaemon(context, {
    agentClients: createTestAgentClients({
      assistantText: () =>
        policies.length < 2 ? "Should I continue?" : "I have no further findings to share.",
      onStartTurn: (_prompt, _configuration, options) => {
        policies.push(options?.getMainControlAutopilotInstructions?.());
      },
    }),
  });
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
    [CLIENT_CAPS.mainControlAutopilot]: true,
  });
  const workspace = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Autopilot correction",
      topic: { summary: "Autopilot correction" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  const workspaceId = workspace.workspace.id;
  const agentId = workspace.mainAgent?.id;
  if (!agentId) throw new Error("Missing Main Control");
  await request(
    socket,
    { type: "main_control.update_autopilot.request", workspaceId, action: "enable" },
    "main_control.update_autopilot.response",
  );
  const messageId = randomUUID();
  await request(
    socket,
    {
      type: "send_agent_message_request",
      agentId,
      messageId,
      text: "Check the local build",
    },
    "send_agent_message_response",
  );
  const scope = { workspaceId, topicKey: `msg:${messageId}` };
  await vi.waitFor(() => {
    expect(daemon.daemon.agentManager.mainControlAutopilot?.get(scope)).toMatchObject({
      status: "paused",
      pauseReason: "autopilot_budget_exhausted",
    });
  });
  expect(policies).toHaveLength(2);
  expect(policies[0]).toContain("active for this turn only");
  expect(policies[1]).toContain("only internal correction");
  expect(daemon.daemon.agentManager.mainControlAutopilot?.get({ workspaceId }).status).toBe(
    "active",
  );
});

function holdWorkspaceArchive(socket: WebSocket, workspaceId: string, fail: boolean) {
  const entered = Promise.withResolvers<FileBackedWorkspaceRegistry>();
  const release = Promise.withResolvers<void>();
  const get = FileBackedWorkspaceRegistry.prototype.get;
  let held = false;
  const read = vi
    .spyOn(FileBackedWorkspaceRegistry.prototype, "get")
    .mockImplementation(async function (this: FileBackedWorkspaceRegistry, id) {
      if (!held && id === workspaceId) {
        held = true;
        entered.resolve(this);
        await release.promise;
        if (fail) throw new Error("Archive could not read the workspace");
      }
      return get.call(this, id);
    });
  const outcome = request(
    socket,
    { type: "archive_workspace_request", workspaceId },
    "archive_workspace_response",
  ).finally(() => read.mockRestore());
  const checkpoint = Promise.race([
    entered.promise,
    outcome.then(() => {
      throw new Error("Archive replied before reaching its first workspace read");
    }),
  ]);
  return { checkpoint, release: release.resolve, outcome };
}

test.for(["provider handoff", "correction"] as const)(
  "autopilot stops %s at workspace archive start before archivedAt is saved",
  async (path, context) => {
    const reached = Promise.withResolvers<void>();
    const continueTurn = Promise.withResolvers<void>();
    const policies: Array<string | undefined> = [];
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({
        onStartTurn: (_prompt, _config, options) => {
          policies.push(options?.getMainControlAutopilotInstructions?.());
        },
        assistantText: () => "Should I continue?",
        beforeTurnComplete:
          path === "correction"
            ? async () => {
                reached.resolve();
                await continueTurn.promise;
              }
            : undefined,
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
    });
    const { socket: archiveSocket } = await daemon.connect("archive-control", CURRENT_APP_VERSION);
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Autopilot during workspace archive",
        topic: { summary: "Archive takes effect before the record changes" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    if (!mainAgent) throw new Error("Expected Main Control");
    const workspaceId = workspace.id;
    const manager = daemon.daemon.agentManager;
    const enabled = await request(
      socket,
      { type: "main_control.update_autopilot.request", workspaceId, action: "enable" },
      "main_control.update_autopilot.response",
    );
    expect(enabled.payload.state).toMatchObject({ status: "active" });
    const providerSession = manager.getAgent(mainAgent.id)?.session;
    if (!providerSession) throw new Error("Expected an interactive provider session");
    if (path === "provider handoff") {
      const start = providerSession.startTurn.bind(providerSession);
      vi.spyOn(providerSession, "startTurn").mockImplementationOnce(async (...args) => {
        reached.resolve();
        await continueTurn.promise;
        return start(...args);
      });
    }
    const oldPermit = await manager.authorizeWorkspaceAutopilot(workspaceId, mainAgent.id);
    expect(oldPermit()).toBe(true);
    const submitted = request(
      socket,
      {
        type: "send_agent_message_request",
        agentId: mainAgent.id,
        messageId: randomUUID(),
        text: "Check the build",
      },
      "send_agent_message_response",
    );
    const failArchive = path === "provider handoff";
    let archive: ReturnType<typeof holdWorkspaceArchive> | undefined;
    try {
      await Promise.race([
        submitted.then(({ payload }) => {
          if (!payload.accepted) throw new Error(payload.error ?? "Prompt was not accepted");
          return reached.promise;
        }),
        reached.promise,
      ]);
      archive = holdWorkspaceArchive(archiveSocket, workspaceId, failArchive);
      const registry = await archive.checkpoint;
      expect(registry.getCommitted(workspaceId)?.archivedAt).toBeNull();
      expect(oldPermit()).toBe(false);
      const duringArchive = await manager.authorizeWorkspaceAutopilot(workspaceId, mainAgent.id);
      expect(duringArchive()).toBe(false);
      continueTurn.resolve();
      await expect(submitted).resolves.toMatchObject({ payload: { accepted: true } });
      await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgent.id)).toBe(false));
      await manager.flush();
      expect(policies).toEqual([
        path === "correction" ? expect.stringContaining("active for this turn only") : undefined,
      ]);
      archive.release();
      const { payload } = await archive.outcome;
      if (failArchive) {
        expect(payload.error).toBe("Archive could not read the workspace");
      } else {
        expect(payload.archivedAt).toEqual(expect.any(String));
        const restored = await request(
          archiveSocket,
          { type: "workspace.archive.undo.request", workspaceId },
          "workspace.archive.undo.response",
        );
        expect(restored.payload.accepted).toBe(true);
      }
      expect(registry.getCommitted(workspaceId)?.archivedAt).toBeNull();
      expect(oldPermit()).toBe(false);
      expect(duringArchive()).toBe(false);
      expect((await manager.authorizeWorkspaceAutopilot(workspaceId, mainAgent.id))()).toBe(true);
    } finally {
      continueTurn.resolve();
      archive?.release();
    }
  },
);

test.for(["before selection", "during handoff"] as const)(
  "missing parent report respects a topic redline %s",
  async (checkpoint, context) => {
    const providerStarts = vi.fn();
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({ onStartTurn: providerStarts }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceTopicControlV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Missing parent report redline",
        topic: {},
        mainAgent: { config },
      }),
    );
    const rootMessageId = randomUUID();
    const scope = { workspaceId: workspace.id, topicKey: `msg:${rootMessageId}` };
    const mainAgentId = mainAgent!.id;
    const manager = daemon.daemon.agentManager;
    const autopilot = manager.mainControlAutopilot!;
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const messageId = randomUUID();
    const childPrompt = "Inspect the issue and report";
    const gateId = "missing-report-redline";
    await manager.topicDelegations!.admit({
      ...scope,
      rootMessageId,
      mainAgentId,
      rootPromptText: childPrompt,
      messageId,
      agentId: child.id,
      serverId: daemon.daemon.getServerId(),
      explicitlyAssigned: true,
      reportRequired: true,
    });
    const reminderPrompt = expect.stringContaining(
      `without calling report_to_parent for dispatch ${messageId}`,
    );
    const blockedWake = Promise.withResolvers<void>();
    const mayWake = autopilot.mayWake.bind(autopilot);
    const wake = vi.spyOn(autopilot, "mayWake").mockImplementation((target) => {
      const allowed = mayWake(target);
      if (
        !allowed &&
        target.workspaceId === scope.workspaceId &&
        target.topicKey === scope.topicKey
      )
        blockedWake.resolve();
      return allowed;
    });
    context.onTestFinished(() => wake.mockRestore());
    if (checkpoint === "before selection") {
      await autopilot.registerGate(scope, gateId);
    } else {
      // The queue has prepared the dispatch, but the provider handoff has not run yet.
      const streamAgent = manager.streamAgent.bind(manager);
      let inserted = false;
      const stream = vi.spyOn(manager, "streamAgent").mockImplementation(async function* (...args) {
        if (
          !inserted &&
          args[0] === mainAgentId &&
          String(args[1]).includes("Missing parent report:")
        ) {
          inserted = true;
          await autopilot.registerGate(scope, gateId);
        }
        yield* streamAgent(...args);
      });
      context.onTestFinished(() => stream.mockRestore());
    }
    for await (const _ of manager.streamAgent(child.id, childPrompt, {
      clientMessageId: messageId,
    })) {
      // Drain the child turn without a report.
    }
    await blockedWake.promise;
    expect(autopilot.get(scope)).toMatchObject({ status: "paused", pauseReason: "redline_gate" });
    const submittedPrompts = () => providerStarts.mock.calls.map(([prompt]) => prompt);
    const { payload } = await request(
      socket,
      { type: "workspace.topic.control.list.request", ...scope, mainAgentId },
      "workspace.topic.control.list.response",
    );
    expect(payload.result).toMatchObject({
      status: "ok",
      snapshot: {
        topics: [
          {
            scope,
            reportCoverage: {
              required: 1,
              received: 0,
              reports: [{ state: "ended_without_report" }],
            },
          },
        ],
      },
    });
    expect(submittedPrompts()).not.toContainEqual(reminderPrompt);
    await autopilot.resolveGate(gateId);
    await vi.waitFor(() => {
      expect(submittedPrompts()).toContainEqual(reminderPrompt);
    });
  },
  TEST_TIMEOUT,
);

test(
  "autopilot pauses a running correction while leaving a manual turn and its approval intact",
  async (context) => {
    const correctionRunning = vi.fn();
    const providerStarts = vi.fn();
    const finishCorrection = Promise.withResolvers<void>();
    const interrupt = vi.fn(() => finishCorrection.resolve());
    context.onTestFinished(() => finishCorrection.resolve());
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, _config, options) => {
          options?.getMainControlAutopilotInstructions?.();
          providerStarts(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
        },
        assistantText: (prompt) =>
          prompt.includes("Check the local build") ? "Should I continue?" : "Checked.",
        beforeTurnComplete: async (prompt) => {
          if (
            (typeof prompt === "string" ? prompt : JSON.stringify(prompt)).includes(
              "Reassess the preceding turn",
            )
          ) {
            correctionRunning();
            await finishCorrection.promise;
          }
        },
        onInterrupt: interrupt,
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
    });
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Pause scope",
        topic: { summary: "Pause scope" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir, modeId: "default" } },
      }),
    );
    const workspaceId = workspace.workspace.id;
    const agentId = workspace.mainAgent!.id;
    const manager = daemon.daemon.agentManager;
    const store = manager.mainControlAutopilot!;
    const update = (action: "enable" | "pause" | "resume", topicKey?: string) =>
      request(
        socket,
        { type: "main_control.update_autopilot.request", workspaceId, topicKey, action },
        "main_control.update_autopilot.response",
      ).then(({ payload }) => payload);
    const submit = (messageId: string, text: string) =>
      request(
        socket,
        { type: "send_agent_message_request", agentId, messageId, text },
        "send_agent_message_response",
      );

    await update("enable");
    const first = randomUUID();
    await submit(first, "Check the local build");
    await vi.waitFor(() => {
      expect(providerStarts).toHaveBeenCalledWith(
        expect.stringContaining("Reassess the preceding turn"),
      );
      expect(correctionRunning).toHaveBeenCalledTimes(1);
    });
    await expect(update("pause", `msg:${first}`)).resolves.toMatchObject({
      state: { status: "paused", pauseReason: "manual_pause" },
      error: null,
    });
    expect(interrupt).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(manager.hasInFlightRun(agentId)).toBe(false));

    const second = randomUUID();
    const secondTopic = `msg:${second}`;
    await submit(second, "Run echo hello");
    await vi.waitFor(() => {
      expect(store.get({ workspaceId, topicKey: secondTopic }).pauseReason).toBe("redline_gate");
      expect(manager.getPendingPermissions(agentId)).toHaveLength(1);
    });
    await expect(update("pause", secondTopic)).resolves.toMatchObject({
      state: { status: "paused", pauseReason: "redline_gate" },
      error: null,
    });
    await expect(update("resume", secondTopic)).resolves.toMatchObject({ state: null });
    expect(interrupt).toHaveBeenCalledTimes(1);
    const [approval] = manager.getPendingPermissions(agentId);
    await request(
      socket,
      {
        type: "agent_permission_response",
        agentId,
        requestId: approval!.id,
        response: { behavior: "deny" },
      },
      "agent_permission_resolved",
    );
    await vi.waitFor(() =>
      expect(store.get({ workspaceId, topicKey: secondTopic }).pauseReason).toBe("manual_pause"),
    );
    await expect(update("resume", secondTopic)).resolves.toMatchObject({
      state: { status: "active" },
      error: null,
    });
    expect(store.get({ workspaceId, topicKey: `msg:${first}` }).status).toBe("paused");
  },
  TEST_TIMEOUT,
);

test(
  "autopilot ignores a stale permission resolution and isolates a reused provider request ID",
  async (context) => {
    const clients = createTestAgentClients();
    const codex = clients.codex!;
    const create = codex.createSession.bind(codex);
    const release = Promise.withResolvers<void>();
    context.onTestFinished(() => release.resolve());
    let emit: ((event: AgentStreamEvent) => void) | undefined;
    vi.spyOn(codex, "createSession").mockImplementation(async (...args) => {
      const session = await create(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (listener) => {
        emit = listener;
        return subscribe(listener);
      };
      session.startTurn = async (_prompt, options) => {
        options?.getMainControlAutopilotInstructions?.();
        void release.promise.then(() =>
          emit?.({ type: "turn_completed", provider: "codex", turnId: "current-turn" }),
        );
        return { turnId: "current-turn" };
      };
      return session;
    });
    const daemon = await startDaemon(context, { agentClients: clients });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Permission identity",
        topic: { summary: "Permission identity" },
        mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
      }),
    );
    const workspaceId = workspace.workspace.id;
    const agentId = workspace.mainAgent!.id;
    const requestId = "provider-request-1";
    const old = { workspaceId, topicKey: "msg:previous-topic" };
    const manager = daemon.daemon.agentManager;
    const store = manager.mainControlAutopilot!;
    await store.update({ workspaceId }, "enable");
    await store.registerGate(old, autopilotGateId("permission", agentId, requestId));
    const messageId = randomUUID();
    const current = { workspaceId, topicKey: `msg:${messageId}` };
    await request(
      socket,
      {
        type: "send_agent_message_request",
        agentId,
        messageId,
        text: "Check the permission identity",
      },
      "send_agent_message_response",
    );
    await vi.waitFor(() => expect(manager.getAgent(agentId)?.activeTurnId).toBe("current-turn"));
    if (!emit) throw new Error("Missing provider event subscription");
    emit({
      type: "permission_requested",
      provider: "codex",
      turnId: "current-turn",
      request: {
        id: requestId,
        provider: "codex",
        name: "shell",
        kind: "tool",
        title: "Run check",
      },
    });
    const resolved = (turnId: string): AgentStreamEvent => ({
      type: "permission_resolved",
      provider: "codex",
      turnId,
      requestId,
      resolution: { behavior: "deny" },
    });
    emit(resolved("previous-turn"));
    await vi.waitFor(() => {
      expect(store.get(current).pauseReason).toBe("redline_gate");
      expect(manager.getPendingPermissions(agentId)).toHaveLength(1);
    });
    await expect(store.update(current, "resume")).rejects.toThrow("pending authorization");
    emit(resolved("current-turn"));
    await vi.waitFor(() => expect(store.get(current).pauseReason).toBe("manual_pause"));
    expect(store.get(old).pauseReason).toBe("redline_gate");
    release.resolve();
  },
  TEST_TIMEOUT,
);

test.for([
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout \".\"",
  },
  {
    checkpoint: "queued",
    technical: "TS2322: Type '1' is not assignable to type '\"git checkout src/index.ts\"'.",
    redline:
      "TS2322: Type '1' is not assignable to type '\"git checkout src/index.ts\"'. git checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: "TS2322: Type '1' is not assignable to type '\"git checkout 'src/index.ts'\"'.",
    redline:
      "TS2322: Type '1' is not assignable to type '\"git checkout 'src/index.ts'\"'. git checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: String.raw`TS2322: Type '1' is not assignable to type '"git checkout \"src/index.ts\"; 'label'"'.`,
    redline:
      String.raw`TS2322: Type '1' is not assignable to type '"git checkout \"src/index.ts\"; 'label'"'.` +
      "\ngit checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: "TS2322: Type '1' is not assignable to type '\"git checkout 'src/index.ts'\"'.",
    redline:
      "TS2322: Type '1' is not assignable to type '\"unfinished. git checkout src/index.ts'.",
  },
  {
    checkpoint: "queued",
    technical: "TS2322: Type '1' is not assignable to type '`git checkout '${string}.ts'`'.",
    redline:
      "TS2322: Type '1' is not assignable to type '`git checkout '${string}.ts'`'. git checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical:
      "TS2322: Type '1' is not assignable to type '`git checkout '${{ readonly kind: \"'}\"; tag: `src/${T}\\`.ts`; } & string}.ts'`'.",
    redline:
      "TS2322: Type '1' is not assignable to type '`git checkout '${{ readonly kind: \"'}\"; tag: `src/${T}\\`.ts`; } & string}.ts'`'.\ngit checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical:
      "TS2322: Type '1' is not assignable to type '`git checkout '${{ readonly kind: \"'}\"; tag: `src/${T}\\`.ts`; } & string}.ts'`'.",
    redline:
      "TS2322: Type '1' is not assignable to type '`unfinished ${string. git checkout src/index.ts`'.",
  },
  {
    checkpoint: "queued",
    technical: "src/index.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.",
    redline:
      "src/index.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\ngit checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout HEAD -- src/index.ts",
  },
  {
    checkpoint: "before queueing",
    technical: "tsc failed.",
    redline: "TS2307: Cannot find module 'missing'; PM to pick option A/B",
  },
  {
    checkpoint: "during handoff",
    technical: "vitest failed.",
    redline: "TS2307: Cannot find module 'missing'; UPDATE prod.users SET active = false",
  },
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout -f main",
  },
  {
    checkpoint: "before queueing",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout HEAD src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout .",
  },
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git checkout -- src/index.ts",
  },
  {
    checkpoint: "queued",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; git restore --source=HEAD src/index.ts",
  },
  {
    checkpoint: "during handoff",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; PM must make the final call",
  },
  {
    checkpoint: "during workspace archive",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; PM must make the final call",
  },
  {
    checkpoint: "queued when workspace archive fails",
    technical: "TS2307: Cannot find module 'missing'.",
    redline: "TS2307: Cannot find module 'missing'; PM must make the final call",
  },
] as const)(
  "autopilot retires the old wake $checkpoint ($redline)",
  async ({ checkpoint, technical, redline }, context) => {
    const seenReports = vi.fn();
    const childTurnEnd = Promise.withResolvers<void>();
    context.onTestFinished(() => childTurnEnd.resolve());
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        async beforeTurnComplete(prompt) {
          if (JSON.stringify(prompt).includes("Run autopilot report assignment"))
            await childTurnEnd.promise;
        },
        onStartTurn: (prompt, _config, options) => {
          if (JSON.stringify(prompt).includes("Run autopilot report assignment")) return;
          const policy = options?.getMainControlAutopilotInstructions?.();
          seenReports(typeof prompt === "string" ? prompt : JSON.stringify(prompt), policy);
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Report policy",
        topic: { summary: "Report policy" },
        mainAgent: { config },
      }),
    );
    const workspaceId = workspace.workspace.id;
    const mainAgentId = workspace.mainAgent!.id;
    const manager = daemon.daemon.agentManager;
    const notify = vi.spyOn(manager, "notifyPersistedBlockedSubagentReport");
    context.onTestFinished(() => notify.mockRestore());
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const taskId = randomUUID();
    const scope = { workspaceId, topicKey: `task:${taskId}` };
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TASK_ID_LABEL]: taskId,
      },
    });
    await ledger.upsert(workspaceId, {
      taskId,
      title: "Report policy task",
      status: "in_progress",
      leadAgentId: child.id,
      participants: [{ agentId: child.id, boundBy: mainAgentId }],
    });
    const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
    const sent = await mainTools.callTool({
      name: "send_agent_prompt",
      arguments: {
        agentId: child.id,
        prompt: "Run autopilot report assignment",
        taskBinding: { taskId },
        notifyOnFinish: false,
      },
    });
    expect(sent.structuredContent).toMatchObject({ taskId });
    const assignment = await vi.waitFor(() =>
      parentReportDispatchSchema.parse(manager.captureDelegationReport(child.id)),
    );
    const tools = await connectTopicTaskTools(context, daemon, child.id);
    await openInteractiveAgent(socket, mainAgentId);
    const store = manager.mainControlAutopilot!;
    await store.update(scope, "enable");
    const submitReport = (summary: string) =>
      tools.callTool({
        name: "report_to_parent",
        arguments: { status: "blocked", summary, dispatch: assignment },
      });
    const oldReport = "Build failed with a TypeScript diagnostic.";
    expect(classifyAutopilotBlocker(oldReport, false)).toBe("technical");
    const archivesBeforeLedgerWrite = checkpoint === "during workspace archive";
    const archivesQueuedReport = checkpoint === "queued when workspace archive fails";
    const archives = archivesBeforeLedgerWrite || archivesQueuedReport;
    const queued = checkpoint === "queued" || archivesQueuedReport;
    const interrupted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    context.onTestFinished(() => release.resolve());
    if (archivesBeforeLedgerWrite) {
      const sync = WorkspaceTaskLedgerStore.prototype.syncFromTurnOutcome;
      const write = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "syncFromTurnOutcome");
      context.onTestFinished(() => write.mockRestore());
      let holdFirstReport = true;
      write.mockImplementation(async function (this: WorkspaceTaskLedgerStore, ...args) {
        if (holdFirstReport && args[0] === workspaceId && args[1] === taskId && args[3]?.reportId) {
          holdFirstReport = false;
          interrupted.resolve();
          await release.promise;
        }
        return sync.apply(this, args);
      });
    }
    const dispatch = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
    const intercept = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => intercept.mockRestore());
    intercept.mockImplementation(
      function (this: VoiceAssistantWebSocketServer, record, report, options) {
        if (queued || archivesBeforeLedgerWrite || !report.prompt.includes(oldReport))
          return dispatch.call(this, record, report, options);
        let calls = 0;
        return dispatch.call(this, record, report, {
          ...options,
          async confirmBeforeDispatch() {
            if (++calls === (checkpoint === "during handoff" ? 2 : 1)) {
              interrupted.resolve();
              await release.promise;
            }
            return options?.confirmBeforeDispatch?.();
          },
        });
      },
    );
    const reportIsQueued = () =>
      intercept.mock.contexts.some(
        (server) =>
          server instanceof VoiceAssistantWebSocketServer &&
          server.hasPendingAutopilotReport(mainAgentId, scope.topicKey),
      );
    expect((await submitReport(oldReport)).isError).not.toBe(true);
    if (queued) await vi.waitFor(() => expect(reportIsQueued()).toBe(true));
    else await interrupted.promise;

    const thread = new TopicThreadStore(daemon.paseoHome);
    const oldPermit = await manager.authorizeWorkspaceAutopilot(workspaceId, mainAgentId);
    expect(oldPermit()).toBe(true);
    let archive: ReturnType<typeof holdWorkspaceArchive> | undefined;
    try {
      if (archives) {
        const { socket: archiveSocket } = await daemon.connect(
          "archive-control",
          CURRENT_APP_VERSION,
        );
        archive = holdWorkspaceArchive(archiveSocket, workspaceId, true);
        expect((await archive.checkpoint).getCommitted(workspaceId)?.archivedAt).toBeNull();
        expect(oldPermit()).toBe(false);
        if (archivesQueuedReport) {
          archive.release();
          expect((await archive.outcome).payload.error).toBe(
            "Archive could not read the workspace",
          );
        }
      } else {
        // Resume may finish while a pre-pause dispatch is still awaiting confirmation.
        const [paused, resumed] = await Promise.all([
          store.update(scope, "pause"),
          store.update(scope, "resume"),
        ]);
        expect(paused.status).toBe("paused");
        expect(resumed.status).toBe("active");
      }
      release.resolve();
      await vi.waitFor(async () => {
        expect(await thread.list({ workspaceId, mainAgentId }, scope.topicKey)).toContainEqual(
          expect.objectContaining({
            text: oldReport,
            reportStatus: "blocked",
            authorAgentId: child.id,
          }),
        );
        expect(reportIsQueued()).toBe(false);
      });
    } finally {
      archive?.release();
    }
    if (archive) {
      expect((await archive.outcome).payload.error).toBe("Archive could not read the workspace");
      expect(oldPermit()).toBe(false);
      expect((await manager.authorizeWorkspaceAutopilot(workspaceId, mainAgentId))()).toBe(true);
      const entries = await thread.list({ workspaceId, mainAgentId }, scope.topicKey);
      expect(entries.filter(({ text }) => text === oldReport)).toHaveLength(1);
      const task = (await ledger.list(workspaceId)).find((item) => item.taskId === taskId);
      expect(task?.status).toBe("in_progress");
      expect(task?.blockingQuestion).toBeUndefined();
    }
    expect(seenReports).not.toHaveBeenCalled();
    expect((await submitReport(technical)).isError).not.toBe(true);
    await vi.waitFor(
      () =>
        expect(seenReports).toHaveBeenCalledWith(
          expect.stringContaining(
            technical.replaceAll("&", "&amp;").replaceAll("'", "&apos;").replaceAll('"', "&quot;"),
          ),
          expect.stringContaining("active for this turn only"),
        ),
      { timeout: 7_000 },
    );
    expect(seenReports.mock.calls.every(([prompt]) => !prompt.includes(oldReport))).toBe(true);
    if (archives) {
      const reportIds = (summary: string) =>
        new Set(
          intercept.mock.calls
            .filter(([, report]) => report.prompt.includes(summary))
            .map(([, report]) => report.id),
        );
      const oldIds = reportIds(oldReport);
      const newIds = reportIds(technical);
      expect(oldIds.size).toBe(1);
      expect(newIds.size).toBe(1);
      expect([...newIds].every((id) => !oldIds.has(id))).toBe(true);
    }
    await vi.waitFor(() => expect(manager.hasInFlightRun(mainAgentId)).toBe(false));
    expect(seenReports).toHaveBeenCalledTimes(1);
    const task = (await ledger.list(workspaceId)).find((item) => item.taskId === taskId);
    expect(task?.status).toBe("in_progress");
    expect(task?.blockingQuestion).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();

    // Another participant prevents the ordinary silent task report shortcut.
    const teammate = await manager.createAgent(config, undefined, { workspaceId });
    await ledger.upsert(workspaceId, {
      ...task!,
      participants: [
        { agentId: child.id, boundBy: mainAgentId },
        { agentId: teammate.id, boundBy: mainAgentId },
      ],
    });
    expect((await submitReport(redline)).isError).not.toBe(true);
    await vi.waitFor(async () => {
      const blocked = (await ledger.list(workspaceId)).find((item) => item.taskId === taskId);
      expect(blocked).toMatchObject({ status: "awaiting_decision", blockingQuestion: redline });
      expect(store.get(scope).pauseReason).toBe("redline_gate");
      expect(notify).toHaveBeenCalledTimes(1);
      expect(await thread.list({ workspaceId, mainAgentId }, scope.topicKey)).toContainEqual(
        expect.objectContaining({
          text: redline,
          reportStatus: "blocked",
          authorAgentId: child.id,
        }),
      );
    });
    expect(seenReports).toHaveBeenCalledTimes(1);
  },
  TEST_TIMEOUT,
);

// From tsc 5.9.3 --noEmit --pretty false on an object with an optional template-literal property.
const optionalPropertyDiagnostic =
  "optional-property.ts(1,7): error TS2322: Type 'number' is not assignable to type '{ required: number; path?: `git checkout '${string}.ts'`; }'.";

test.for([false, true])(
  "protects an unscoped report_to_parent redline (verified workspace: %s)",
  async (verifiedWorkspace, context) => {
    const childPrompt = "Keep the reporting turn open";
    const childStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    context.onTestFinished(() => release.resolve());
    const mainTurns = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, _config, options) => {
          if (prompt === childPrompt) childStarted.resolve();
          else mainTurns(prompt, options?.getMainControlAutopilotInstructions?.());
        },
        async beforeTurnComplete(prompt) {
          if (prompt === childPrompt) await release.promise;
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspaceWrites = vi.spyOn(FileBackedWorkspaceRegistry.prototype, "upsert");
    context.onTestFinished(() => workspaceWrites.mockRestore());
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Unscoped redline",
        mainAgent: { config },
        ...(verifiedWorkspace ? { topic: { summary: "Workspace decisions" } } : {}),
      }),
    );
    const scope = { workspaceId: workspace.id };
    const manager = daemon.daemon.agentManager;
    if (!mainAgent) throw new Error("Missing Main Control");
    await openInteractiveAgent(socket, mainAgent.id);
    const child = await manager.createAgent(config, undefined, {
      ...scope,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgent.id,
        [PARENT_REPORTING_LABEL]: "explicit",
      },
    });
    const tools = new Client({ name: "unscoped-redline-child", version: "1" });
    context.onTestFinished(() => tools.close());
    await tools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${child.id}`),
      ),
    );
    const updateAutopilot = (action: "enable" | "resume") =>
      request(
        socket,
        { type: "main_control.update_autopilot.request", ...scope, action },
        "main_control.update_autopilot.response",
      ).then(({ payload }) => payload);
    if (verifiedWorkspace)
      await expect(updateAutopilot("enable")).resolves.toMatchObject({
        state: { status: "active" },
        error: null,
      });
    await request(
      socket,
      { type: "send_agent_message_request", agentId: child.id, text: childPrompt },
      "send_agent_message_response",
    );
    await childStarted.promise;
    if (!verifiedWorkspace) {
      const write = workspaceWrites.mock.calls.findIndex(
        ([entry]) => entry.workspaceId === workspace.id,
      );
      const registry = workspaceWrites.mock.contexts[write] as FileBackedWorkspaceRegistry;
      await registry.remove(workspace.id);
      await expect(registry.get(workspace.id)).resolves.toBeNull();
    }
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    const summary = "A human must authorize this action.";
    const result = await tools.callTool({
      name: "report_to_parent",
      arguments: { status: "blocked", blockerCategory: "redline", summary },
    });
    if (!verifiedWorkspace) {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("verified workspace decision");
      const classified = await tools.callTool({
        name: "report_to_parent",
        arguments: {
          status: "blocked",
          summary: "Please approve restarting the production service.\nThe change is pending.",
        },
      });
      expect(classified.isError).toBe(true);
      expect(JSON.stringify(classified.content)).toContain("verified workspace decision");
      expect(dispatch).not.toHaveBeenCalled();
      expect(
        await createJsonFinishSubscriptionStore(
          daemon.paseoHome,
          "finish-followup-reports.json",
        ).list(),
      ).toEqual([]);
      const ordinary = await tools.callTool({
        name: "report_to_parent",
        arguments: {
          status: "blocked",
          summary: "Please approve the button label used on the permissions page.",
        },
      });
      expect(ordinary.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
      release.resolve();
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
      await expect(dispatch.mock.results[0]?.value).resolves.toBeUndefined();
      await vi.waitFor(() =>
        expect(mainTurns).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("Please approve the button label used on the permissions page."),
          undefined,
        ),
      );
      return;
    }
    expect(result.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    const [record] = dispatch.mock.calls[0]!;
    expect(record.taskId).toBeUndefined();
    expect(record.rootMessageId).toBeUndefined();
    expect(record.reportTurnId).toEqual(expect.any(String));
    const list = () =>
      request(
        socket,
        { type: "workspace.durable_item.list.request", ...scope, statusFilter: "pending" },
        "workspace.durable_item.list.response",
      ).then(({ payload }) => payload);

    await expect(dispatch.mock.results[0]?.value).resolves.toBeUndefined();
    const { items, error } = await list();
    expect(error).toBeNull();
    expect(items).toMatchObject([
      { kind: "decision", sourceAgentId: child.id, sourceTurnId: record.reportTurnId, summary },
    ]);
    const [item] = items;
    expect(item?.topicKey).toBeUndefined();
    await expect(updateAutopilot("resume")).resolves.toMatchObject({
      state: null,
      error: expect.stringContaining("pending authorization"),
    });
    expect(mainTurns).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(summary), undefined);
    const { payload: decision } = await request(
      socket,
      {
        type: "workspace.durable_item.decide.request",
        ...scope,
        durableItemRequestId: item!.requestId,
        expectedRevision: item!.revision,
        decision: "approve",
      },
      "workspace.durable_item.decide.response",
    );
    expect(decision).toMatchObject({
      item: { status: "decided", decision: "approve" },
      error: null,
    });
    await vi.waitFor(async () =>
      expect(await updateAutopilot("resume")).toMatchObject({
        state: { status: "active" },
        error: null,
      }),
    );
  },
  TEST_TIMEOUT,
);

async function prepareTaskRedlineDispatch(context: TestContext) {
  const servers = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "beginAcceptingConnections");
  context.onTestFinished(() => servers.mockRestore());
  const mainTurns = vi.fn();
  const daemon = await startDaemon(context, {
    agentClients: createTestAgentClients({ onStartTurn: mainTurns }),
  });
  const server = servers.mock.contexts[0] as VoiceAssistantWebSocketServer;
  const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
  const config = { provider: "codex" as const, cwd: daemon.staticDir };
  const { workspace, mainAgent } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Task redline",
      topic: { summary: "Task redline" },
      mainAgent: { config },
    }),
  );
  const workspaceId = workspace.id;
  const mainAgentId = mainAgent!.id;
  const taskId = randomUUID();
  const topicKey = `task:${taskId}`;
  const scope = { workspaceId, topicKey };
  const manager = daemon.daemon.agentManager;
  const child = await manager.createAgent(config, undefined, {
    workspaceId,
    labels: {
      [PARENT_AGENT_ID_LABEL]: mainAgentId,
      [PARENT_REPORTING_LABEL]: "explicit",
      [TASK_ID_LABEL]: taskId,
    },
  });
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  const assignment = { messageId: randomUUID(), agentId: child.id, mainAgentId };
  const task = await ledger.upsert(
    workspaceId,
    {
      taskId,
      title: "Report task",
      status: "in_progress",
      leadAgentId: child.id,
    },
    [],
    { ...assignment, expectedTaskCreatedAt: null },
  );
  const store = manager.mainControlAutopilot!;
  await store.update(scope, "enable");
  const summary = "Approval is required for this change.";
  const messageId = (id: string) => JSON.stringify([daemon.daemon.getServerId(), child.id, id]);
  const reserve = (id: string) =>
    ledger.reserveLocalTaskReport(workspaceId, taskId, assignment, id);
  const dispatchSaved = (id: string) =>
    server.dispatchFinishReport(
      { id, taskId, callerAgentId: mainAgentId, childAgentId: child.id },
      {
        id,
        title: "Task redline",
        event: "finished",
        parentReportStatus: "blocked",
        blockerCategory: "redline",
        prompt: `Report to parent (blocked):\n\n${summary}`,
      },
    );
  const dispatch = async (id: string) => {
    expect(await reserve(id)).toBe(true);
    return dispatchSaved(id);
  };
  const thread = new TopicThreadStore(daemon.paseoHome);
  const receipts = new MessageReceipts(join(daemon.paseoHome, "parent-report-receipts"));
  return {
    daemon,
    ledger,
    store,
    scope,
    taskId,
    summary,
    dispatch,
    dispatchSaved,
    reserve,
    task,
    mainAgentId,
    childId: child.id,
    readCommitted: async () => (await ledger.readCommitted(workspaceId))[0]!,
    messageId,
    mainTurns,
    readTask: async () => (await ledger.list(workspaceId))[0]!,
    readEntries: async () =>
      (await thread.list({ workspaceId, mainAgentId }, topicKey)).filter(
        (entry) => entry.origin === "subagent_report",
      ),
    readGates: async () =>
      JSON.parse(await readFile(join(daemon.paseoHome, "main-control-autopilot.json"), "utf8"))
        .gates,
    receiptOutcome: (id: string) => receipts.outcome(mainAgentId, messageId(id)),
  };
}

test(
  "interleaves same-task redline reports and a duplicate without borrowing the new gate",
  async (context) => {
    const testReport = await prepareTaskRedlineDispatch(context);
    const { ledger, store, scope, dispatch, messageId, mainTurns } = testReport;
    const applied = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const interrupted = new Error("Interrupted after committing the first report");
    const sync = ledger.syncFromTurnOutcome;
    const write = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "syncFromTurnOutcome");
    const firstMessageId = messageId(firstId);
    let held = false;
    write.mockImplementation(async function (this: WorkspaceTaskLedgerStore, ...args) {
      const task = await sync.apply(this, args);
      if (!held && args[3]?.reportId && task?.blockingQuestionGeneration) {
        const [, reportMessageId] = JSON.parse(args[3].reportId);
        if (reportMessageId === firstMessageId) {
          held = true;
          applied.resolve(task.blockingQuestionGeneration);
          await release.promise;
          throw interrupted;
        }
      }
      return task;
    });
    context.onTestFinished(() => {
      release.resolve();
      write.mockRestore();
    });
    const first = expect(dispatch(firstId)).rejects.toBe(interrupted);
    const firstGeneration = await applied.promise;
    const retry = expect(dispatch(firstId)).resolves.toBeUndefined();
    const registerGate = vi.spyOn(store, "registerGate");
    context.onTestFinished(() => registerGate.mockRestore());
    try {
      await dispatch(secondId);
      const current = await testReport.readTask();
      expect(current.decisionRef).toEqual({ requestId: current.blockingQuestionGeneration });
      const gates = [firstGeneration, current.decisionRef!.requestId].map((id) => ({
        workspaceId: scope.workspaceId,
        topicKey: scope.topicKey,
        id: autopilotGateId("durable", scope.workspaceId, id),
      }));
      expect(current.blockingQuestionGeneration).not.toBe(firstGeneration);
      expect(await testReport.readGates()).toEqual(gates);
      registerGate.mockClear();
      release.resolve();
      await first;
      await retry;
      expect(
        registerGate.mock.calls.every(
          ([, id]) => id === autopilotGateId("durable", scope.workspaceId, firstGeneration),
        ),
      ).toBe(true);
      expect(await testReport.readTask()).toEqual(current);
      expect(await testReport.readGates()).toEqual(gates);
      expect((await testReport.readEntries()).map((entry) => entry.sourceMessageId)).toEqual([
        messageId(secondId),
        firstMessageId,
      ]);
      await expect(testReport.receiptOutcome(firstId)).resolves.toBe("accepted");
      expect(mainTurns).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
  },
  TEST_TIMEOUT,
);

test.for(["gate", "topic entry"] as const)(
  "retries the same task redline after a failed %s write",
  async (stage, context) => {
    const testReport = await prepareTaskRedlineDispatch(context);
    const { store, scope, summary, dispatch, messageId, mainTurns } = testReport;
    const failedWrite = new Error(`Could not persist the ${stage}`);
    const registerGate = vi.spyOn(store, "registerGate");
    const append = vi.spyOn(TopicThreadStore.prototype, "appendReportEntry");
    context.onTestFinished(() => {
      registerGate.mockRestore();
      append.mockRestore();
    });
    const id = randomUUID();
    if (stage === "gate") registerGate.mockRejectedValue(failedWrite);
    else append.mockRejectedValueOnce(failedWrite);
    await expect(dispatch(id)).rejects.toBe(failedWrite);
    await expect(testReport.receiptOutcome(id)).resolves.toBe("absent");
    const written = await testReport.readTask();
    expect(written).toMatchObject({
      blockingQuestion: summary,
      blockingQuestionGeneration: expect.any(String),
    });
    await expect(testReport.readEntries()).resolves.toEqual([]);
    registerGate.mockRestore();
    await expect(dispatch(id)).resolves.toBeUndefined();
    await expect(testReport.readTask()).resolves.toEqual(written);
    await expect(testReport.readGates()).resolves.toEqual([
      {
        ...scope,
        id: autopilotGateId("durable", scope.workspaceId, written.decisionRef!.requestId),
      },
    ]);
    await expect(testReport.readEntries()).resolves.toMatchObject([
      { sourceMessageId: messageId(id), text: summary, blockerCategory: "redline" },
    ]);
    await expect(testReport.receiptOutcome(id)).resolves.toBe("accepted");
    expect(mainTurns).not.toHaveBeenCalled();
  },
  TEST_TIMEOUT,
);

test(
  "recovers the first report receipt atomically and leaves a newer blocker current on replay",
  async (context) => {
    const { ledger, scope, taskId, reserve, dispatchSaved, dispatch, readCommitted, readTask } =
      await prepareTaskRedlineDispatch(context);
    const first = randomUUID();
    const second = randomUUID();
    expect(await reserve(first)).toBe(true);
    const before = await readCommitted();
    const originalWrite = fs.writeFile;
    const ledgerFile = `.${scope.workspaceId}.json.`;
    const fault = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (basename(String(args[0])).startsWith(ledgerFile)) throw new Error("Lost task write");
      await originalWrite(...args);
    });
    try {
      await expect(dispatchSaved(first)).rejects.toThrow("Lost task write");
      expect(await readCommitted()).toEqual(before);
    } finally {
      fault.mockRestore();
    }
    await dispatch(second);
    const current = await readCommitted();
    expect(current.appliedReportIds).toHaveLength(2);
    expect(current.appliedReportIds?.map((token) => JSON.parse(token)[1])).toEqual([
      expect.stringContaining(first),
      expect.stringContaining(second),
    ]);
    await expect(dispatchSaved(first)).resolves.toBeUndefined();
    await expect(readCommitted()).resolves.toEqual(current);
    await expect(readTask()).resolves.toEqual(current);
    await ledger.upsert(scope.workspaceId, { taskId, status: "canceled" });
    await expect(dispatchSaved(first)).resolves.toBeUndefined();
    expect((await readCommitted()).status).toBe("canceled");
  },
  TEST_TIMEOUT,
);

test(
  "a late local report cannot bind to a rebuilt rootless task with the same lead and ID",
  async (context) => {
    const {
      daemon,
      ledger,
      scope,
      taskId,
      reserve,
      dispatchSaved,
      childId,
      readCommitted,
      readGates,
      mainTurns,
      receiptOutcome,
    } = await prepareTaskRedlineDispatch(context);
    const first = randomUUID();
    expect(await reserve(first)).toBe(true);
    const original = await readCommitted();
    const file = join(daemon.paseoHome, "tasks", `${scope.workspaceId}.json`);
    await writeFile(file, "[]");
    const recreated = await ledger.upsert(scope.workspaceId, {
      taskId,
      title: "New task",
      status: "in_progress",
      leadAgentId: childId,
    });
    expect(recreated.createdAt).not.toBe(original.createdAt);
    expect(recreated.rootMessageId).toBeUndefined();
    await dispatchSaved(first);
    expect(mainTurns.mock.calls.map(([prompt]) => JSON.stringify(prompt))).toEqual([
      expect.stringContaining("The task was not updated."),
    ]);
    await expect(receiptOutcome(first)).resolves.toBe("accepted");
    await expect(readCommitted()).resolves.toEqual(recreated);
    await expect(readGates()).resolves.toEqual([]);
  },
  TEST_TIMEOUT,
);

test.for([
  { label: "legacy Main Control without a topic", topic: false, status: "completed" },
  { label: "legacy Main Control without a topic and a redline", topic: false, status: "blocked" },
  { label: "Main Control with a topic and a redline", topic: true, status: "blocked" },
] as const)(
  "delivers a saved local report without a task binding to $label",
  async ({ topic, status }, context) => {
    const first = await startDaemon(context);
    const { socket } = topic
      ? await first.connect(CURRENT_CLIENT, CURRENT_APP_VERSION)
      : await first.connect(LEGACY_CLIENT);
    const config = { provider: "codex" as const, cwd: first.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(
        first,
        topic
          ? { title: "Saved report", topic: { summary: "Saved report" }, mainAgent: { config } }
          : {},
      ),
    );
    const manager = first.daemon.agentManager;
    const main = topic
      ? mainAgent
      : await manager.withWorkspaceMainCreation({ workspaceId: workspace.id }, (create) =>
          create(config, {}),
        );
    if (!main) throw new Error("Missing workspace Main Control");
    const taskId = "saved-task";
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: {
        [PARENT_AGENT_ID_LABEL]: main.id,
        [PARENT_REPORTING_LABEL]: "explicit",
        [TASK_ID_LABEL]: taskId,
      },
    });
    const ledger = new WorkspaceTaskLedgerStore(first.paseoHome);
    const task = await ledger.upsert(workspace.id, {
      taskId,
      title: "Saved task",
      status: "in_progress",
      leadAgentId: child.id,
      participants: [{ agentId: child.id, boundBy: main.id }],
    });
    const id = randomUUID();
    const original = `Report to parent (${status}):\n\nOriginal saved report from the prior assignment.`;
    const saved = () =>
      createJsonFinishSubscriptionStore(first.paseoHome, "finish-followup-reports.json");
    socket.terminate();
    await first.daemon.stop();
    const before = await ledger.readCommittedRecords(workspace.id);
    await saved().put({
      id,
      taskId,
      callerAgentId: main.id,
      childAgentId: child.id,
      reportTurnId: "prior-turn",
      report: {
        id,
        title: "Older child",
        event: "finished",
        prompt: original,
        parentReportStatus: status,
        ...(status === "blocked" ? { blockerCategory: "redline" } : {}),
      },
    });
    const turns = vi.fn();
    const restarted = await startDaemon(context, {
      cleanup: false,
      paseoHomeRoot: dirname(first.paseoHome),
      staticDir: first.staticDir,
      agentClients: createTestAgentClients({ onStartTurn: turns }),
    });
    const { socket: reader } = await restarted.connect(LEGACY_CLIENT);
    await vi.waitFor(async () => expect(await saved().list()).toEqual([]), { timeout: 8000 });
    expect(turns).toHaveBeenCalledTimes(1);
    const stored = await restarted.daemon.agentStorage.get(main.id);
    if (!stored) throw new Error("Missing delivered report recipient");
    const rows = (await restarted.daemon.agentManager.readStoredTimeline(stored, { limit: 0 }))
      .rows;
    const delivered = rows.find(
      ({ item }) => item.type === "tool_call" && item.agentMessage?.text?.startsWith(original),
    );
    if (delivered?.item.type !== "tool_call") throw new Error("Missing original report");
    expect(delivered.item.agentMessage?.reportStatus).toBeUndefined();
    expect(delivered.item.agentMessage?.text).toContain(
      "The task was not updated. Reassign it with send_agent_prompt and taskBinding",
    );
    expect(delivered.item.agentMessage?.text).toContain("the new dispatch receipt");
    const tasks = await request(
      reader,
      { type: "workspace.tasks.list.request", workspaceId: workspace.id },
      "workspace.tasks.list.response",
    );
    expect(tasks.payload.tasks).toMatchObject([
      { taskId, status: "in_progress", updatedAt: task.updatedAt },
    ]);
    await expect(ledger.readCommittedRecords(workspace.id)).resolves.toEqual(before);
    const pending = await request(
      reader,
      { type: "workspace.durable_item.list.request", workspaceId: workspace.id },
      "workspace.durable_item.list.response",
    );
    expect(pending.payload.items).toEqual([]);
    await expect(
      new TopicThreadStore(first.paseoHome).list({
        workspaceId: workspace.id,
        mainAgentId: main.id,
      }),
    ).resolves.toEqual([]);
  },
  TEST_TIMEOUT,
);

test.for(["ledger", "gate"] as const)(
  "rejects a task redline revoked after preparing the %s file",
  async (stage, context) => {
    const report = await prepareTaskRedlineDispatch(context);
    const { daemon, scope, store } = report;
    const id = randomUUID();
    expect(await report.reserve(id)).toBe(true);
    const initialTask = await report.readCommitted();
    const { socket } = await daemon.connect("redline-archive", CURRENT_APP_VERSION);
    const prepared = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const originalWrite = fs.writeFile;
    const file = stage === "ledger" ? `${scope.workspaceId}.json` : "main-control-autopilot.json";
    const write = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      await originalWrite(...args);
      if (!basename(String(args[0])).startsWith(`.${file}.`)) return;
      prepared.resolve();
      await releaseWrite.promise;
    });
    context.onTestFinished(() => {
      releaseWrite.resolve();
      write.mockRestore();
    });
    const dispatch = expect(report.dispatchSaved(id)).rejects.toThrow(
      "verified workspace decision",
    );
    await prepared.promise;
    const archive = holdWorkspaceArchive(socket, scope.workspaceId, true);
    try {
      await archive.checkpoint;
      releaseWrite.resolve();
      await dispatch;
      const committed = await report.readCommitted();
      if (stage === "ledger") expect(committed).toEqual(initialTask);
      else expect(committed).toMatchObject({ decisionRef: { requestId: expect.any(String) } });
      expect(await report.readGates()).toEqual([]);
      expect(store.get(scope)).toMatchObject({ status: "active" });
      await expect(report.readEntries()).resolves.toEqual([]);
      await expect(report.receiptOutcome(id)).resolves.toBe("absent");
    } finally {
      releaseWrite.resolve();
      archive.release();
    }
    await archive.outcome;
    write.mockRestore();
    const task = await report.readTask();
    expect(task).toMatchObject({
      blockingQuestion: report.summary,
      decisionRef: { requestId: expect.any(String) },
    });
    expect(task.decisionRef).not.toEqual(initialTask.decisionRef);
    await expect(report.dispatch(id)).resolves.toBeUndefined();
    if (stage === "gate") await expect(report.readTask()).resolves.toEqual(task);
    await expect(report.receiptOutcome(id)).resolves.toBe("accepted");
  },
  TEST_TIMEOUT,
);

test.for(["with task", "without task"] as const)(
  "delivers a structured redline to a valid ordinary direct parent %s",
  async (scenario, context) => {
    const turns = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({ onStartTurn: turns }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Ordinary report recipient",
        topic: { summary: "Ordinary parent" },
        mainAgent: { config },
      }),
    );
    const workspaceId = workspace.id;
    const manager = daemon.daemon.agentManager;
    const parent = await manager.createAgent(config, undefined, { workspaceId });
    const taskId = randomUUID();
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [PARENT_REPORTING_LABEL]: "explicit",
        ...(scenario === "with task" ? { [TASK_ID_LABEL]: taskId } : {}),
      },
    });
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    await ledger.upsert(workspaceId, {
      taskId,
      title: "Main Control's task",
      status: "in_progress",
      participants: [{ agentId: parent.id, boundBy: mainAgent!.id }],
    });
    const store = manager.mainControlAutopilot!;
    await store.update({ workspaceId }, "enable");
    await openInteractiveAgent(socket, parent.id);
    const tools = await connectTopicTaskTools(context, daemon, child.id);
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    const summary = "Approval is required for this change.";
    const result = await tools.callTool({
      name: "report_to_parent",
      arguments: { status: "blocked", blockerCategory: "redline", summary },
    });
    expect(result.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(dispatch.mock.calls[0]?.[0].taskId).toBe(scenario === "with task" ? taskId : undefined);
    await expect(dispatch.mock.results[0]?.value).resolves.toBeUndefined();
    expect(turns).toHaveBeenCalledTimes(1);
    expect(manager.getTimeline(parent.id)).toContainEqual(
      expect.objectContaining({
        agentMessage: expect.objectContaining({
          reportStatus: "blocked",
          blockerCategory: "redline",
          text: `Report to parent (blocked):\n\n${summary}`,
        }),
      }),
    );
    const [task] = await ledger.list(workspaceId);
    expect(task?.status).toBe("in_progress");
    expect(task?.blockingQuestionGeneration).toBeUndefined();
    expect(task?.appliedReportIds).toBeUndefined();
    expect(store.get({ workspaceId, topicKey: `task:${taskId}` }).status).toBe("active");
  },
  TEST_TIMEOUT,
);

test(
  "delivers an untasked redline to legacy Main Control in a workspace without a topic",
  async (context) => {
    const mainTurns = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({ onStartTurn: mainTurns }),
    });
    const { socket } = await daemon.connect(LEGACY_CLIENT);
    const { workspace } = await createWorkspace(socket, directoryWorkspace(daemon));
    const manager = daemon.daemon.agentManager;
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const main = await manager.withWorkspaceMainCreation({ workspaceId: workspace.id }, (create) =>
      create(config, {}),
    );
    await openInteractiveAgent(socket, main.id);
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const timestamp = new Date().toISOString();
    await fs.mkdir(join(daemon.paseoHome, "tasks"), { recursive: true });
    const ledgerFile = join(daemon.paseoHome, "tasks", `${workspace.id}.json`);
    await fs.writeFile(
      ledgerFile,
      JSON.stringify([
        {
          taskId: "legacy-task",
          title: "Legacy task",
          blockingQuestion: "Which scope?",
          status: "awaiting_decision",
          tier: "T1",
          participants: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ]),
    );
    const [migrated] = await ledger.list(workspace.id);
    const [reloaded] = await new WorkspaceTaskLedgerStore(daemon.paseoHome).list(workspace.id);
    expect(reloaded).toEqual(migrated);
    const durable = openDurableItemStore({
      paseoHome: daemon.paseoHome,
      serverId: daemon.daemon.getServerId(),
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: daemon.daemon.agentStorage,
    });
    const item = await durable.get({
      workspaceId: workspace.id,
      serverId: daemon.daemon.getServerId(),
      requestId: migrated!.decisionRef!.requestId,
    });
    expect(item).toMatchObject({
      status: "pending",
      sourceAgentId: main.id,
      source: {
        type: "legacy_task_question",
        token: migrated!.blockingQuestionGeneration,
        protection: "human",
      },
    });
    expect(item?.topicKey).toBeUndefined();
    const tasksResponse = await request(
      socket,
      { type: "workspace.tasks.list.request", workspaceId: workspace.id },
      "workspace.tasks.list.response",
    );
    expect(tasksResponse.payload.tasks).toMatchObject([
      {
        decisionRef: migrated!.decisionRef,
        blockingQuestion: "Which scope?",
        blockingQuestionGeneration: migrated!.blockingQuestionGeneration,
      },
    ]);
    const itemsResponse = await request(
      socket,
      { type: "workspace.durable_item.list.request", workspaceId: workspace.id },
      "workspace.durable_item.list.response",
    );
    expect(itemsResponse.payload.items).toEqual([item]);
    const decision = {
      type: "workspace.durable_item.decide.request",
      workspaceId: workspace.id,
      durableItemRequestId: migrated!.decisionRef!.requestId,
      decision: "reject",
    } as const;
    const stale = await request(
      socket,
      { ...decision, expectedRevision: 1 },
      "workspace.durable_item.decide.response",
    );
    expect(stale.payload.item).toMatchObject({ status: "pending", revision: 0 });
    const accepted = await request(
      socket,
      { ...decision, expectedRevision: 0 },
      "workspace.durable_item.decide.response",
    );
    expect(accepted.payload.item).toMatchObject({
      status: "decided",
      revision: 1,
      decision: "reject",
    });
    const [settled] = await ledger.list(workspace.id);
    expect(settled).toMatchObject({ status: "in_progress" });
    expect(settled?.decisionRef).toBeUndefined();
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const tools = await connectTopicTaskTools(context, daemon, child.id);
    const summary = "Approval is required for this change.";
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    const result = await tools.callTool({
      name: "report_to_parent",
      arguments: { status: "blocked", blockerCategory: "redline", summary },
    });
    expect(result.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    await expect(dispatch.mock.results[0]?.value).resolves.toBeUndefined();
    expect(mainTurns.mock.calls.map(([prompt]) => JSON.stringify(prompt))).toEqual([
      expect.stringContaining(summary),
    ]);
  },
  TEST_TIMEOUT,
);

test.for([
  { status: "completed", first: "report" },
  { status: "completed", first: "notification" },
  { status: "blocked", first: "report" },
  { status: "blocked", first: "notification" },
] as const)(
  "batches a receipt-bound $status report with an automatic finish ($first first) without waking a stale legacy topic",
  async ({ status, first }, context) => {
    const servers = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "beginAcceptingConnections");
    context.onTestFinished(() => servers.mockRestore());
    const assigned = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    context.onTestFinished(() => release.resolve());
    const turns = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: turns,
        async beforeTurnComplete(prompt) {
          if (JSON.stringify(prompt).includes("Run rootless assignment")) {
            assigned.resolve();
            await release.promise;
          }
        },
      }),
    });
    const { socket } = await daemon.connect(LEGACY_CLIENT);
    const server = servers.mock.contexts[0] as VoiceAssistantWebSocketServer;
    const { workspace } = await createWorkspace(socket, directoryWorkspace(daemon));
    const { agentManager: manager } = daemon.daemon;
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const main = await manager.withWorkspaceMainCreation({ workspaceId: workspace.id }, (create) =>
      create(config, {}),
    );
    await openInteractiveAgent(socket, main.id);
    const releaseDelivery = server.agentMessages.holdBackgroundDelivery!(main.id);
    context.onTestFinished(releaseDelivery);
    const enqueue = vi.spyOn(server.agentMessages, "enqueue");
    context.onTestFinished(() => enqueue.mockRestore());
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const automatic = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: main.id },
    });
    const mainTools = await connectTopicTaskTools(context, daemon, main.id);
    const childTools = await connectTopicTaskTools(context, daemon, child.id);
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const task = { taskId: "rootless-task", title: "Rootless task", status: "in_progress" };
    const store = manager.mainControlAutopilot!;
    const scope = { workspaceId: workspace.id };
    const staleTopic = { ...scope, topicKey: `task:${task.taskId}` };
    const mainEvents: AgentStreamEvent[] = [];
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type === "agent_stream") mainEvents.push(event.event);
      },
      { agentId: main.id, replayState: false },
    );
    context.onTestFinished(() => unsubscribe());
    expect(workspace.topic).toBeUndefined();
    await store.update(scope, "enable");
    await store.update(staleTopic, "enable");
    expect(store.setting(staleTopic).status).toBe("active");
    const rejected = await mainTools.callTool({
      name: "upsert_workspace_task",
      arguments: { ...task, blockingQuestion: "Should this run?" },
    });
    expect(rejected.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining("request_human_decision") }),
      ]),
    );
    expect(await ledger.readCommitted(workspace.id)).toEqual([]);
    const dispatched = await mainTools.callTool({
      name: "send_agent_prompt",
      arguments: { agentId: child.id, prompt: "Run rootless assignment", taskBinding: task },
    });
    expect(dispatched.structuredContent).toMatchObject({ taskId: task.taskId });
    await assigned.promise;
    const identity = parentReportDispatchSchema.parse(manager.captureDelegationReport(child.id));
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    const blockerCategory = status === "blocked" ? "redline" : undefined;
    const summary = status === "blocked" ? "The assignment requires approval." : "Assignment done.";
    const parentMessages = () =>
      enqueue.mock.calls
        .map(([message]) => message)
        .filter(({ recipientId }) => recipientId === main.id);
    const queueByKind = {
      report: async () => {
        const reported = await childTools.callTool({
          name: "report_to_parent",
          arguments: { status, blockerCategory, summary, dispatch: identity },
        });
        expect(reported.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
        });
        await vi.waitFor(() =>
          expect(parentMessages()).toContainEqual(
            expect.objectContaining({ source: expect.objectContaining({ agentId: child.id }) }),
          ),
        );
      },
      notification: async () => {
        const registration = await server["finishSubscriptions"]!.register(
          {
            callerAgentId: main.id,
            childAgentId: automatic.id,
            automaticParent: true,
            requireParentOwnership: true,
          },
          true,
        );
        const running = await startAgentRun(
          manager,
          automatic.id,
          "Run automatic child to completion",
          createTestLogger(),
        );
        await running.started;
        registration.accept();
        await vi.waitFor(() =>
          expect(parentMessages()).toContainEqual(
            expect.objectContaining({
              source: expect.objectContaining({
                kind: "agent-notification",
                agentId: automatic.id,
                event: "finished",
              }),
            }),
          ),
        );
      },
    };
    await queueByKind[first]();
    await queueByKind[first === "report" ? "notification" : "report"]();
    expect(parentMessages().map(({ source }) => source.kind)).toEqual(
      first === "report"
        ? ["agent-message", "agent-notification"]
        : ["agent-notification", "agent-message"],
    );
    const reportAttempt = dispatch.mock.calls.findIndex(
      ([record]) => record.childAgentId === child.id,
    );
    const attempt = dispatch.mock.calls[reportAttempt];
    if (!attempt) throw new Error("Missing explicit report dispatch");
    const [record, report] = attempt;
    expect(record.taskId).toBe(task.taskId);
    release.resolve();
    releaseDelivery();
    await expect(dispatch.mock.results[reportAttempt]?.value).resolves.toBeUndefined();
    const serverId = daemon.daemon.getServerId();
    const reportMessageId = JSON.stringify([serverId, child.id, report.id]);
    const receipts = new MessageReceipts(join(daemon.paseoHome, "parent-report-receipts"));
    await expect(receipts.outcome(main.id, reportMessageId)).resolves.toBe("accepted");
    const parentTurns = turns.mock.calls.filter(([prompt]) =>
      JSON.stringify(prompt).includes(summary),
    );
    expect(parentTurns).toHaveLength(1);
    const parentPrompt = JSON.stringify(parentTurns[0]?.[0]);
    const automaticSource = `source-agent-id=\\"${automatic.id}\\"`;
    const reportSource = `source-agent-id=\\"${child.id}\\"`;
    expect(parentPrompt).toContain(automaticSource);
    expect(parentPrompt).toContain(reportSource);
    expect(parentPrompt.indexOf(reportSource) < parentPrompt.indexOf(automaticSource)).toBe(
      first === "report",
    );
    const delivered = manager
      .fetchTimeline(main.id, { limit: 0 })
      .rows.find(
        ({ item }) =>
          item.type === "tool_call" && item.callId === `paseo-agent-message:${reportMessageId}`,
      );
    expect(delivered?.item).toMatchObject({
      agentMessage: {
        reportStatus: status,
        text: `Report to parent (${status}):\n\n${summary}`,
      },
    });
    if (delivered?.item.type !== "tool_call") throw new Error("Missing Main Control report");
    expect(delivered.item.agentMessage?.blockerCategory).toBe(blockerCategory);
    expect(delivered?.topicKey).toBeUndefined();
    expect(mainEvents.filter(({ type }) => type === "turn_canceled")).toEqual([]);
    expect(manager.getAgent(main.id)?.activeMainControlTopic).toBeUndefined();
    expect(store.setting(staleTopic).status).toBe("active");
    await expect(
      new TopicThreadStore(daemon.paseoHome).list(
        { ...scope, mainAgentId: main.id },
        staleTopic.topicKey,
      ),
    ).resolves.toEqual([]);
    const [current] = await ledger.readCommitted(workspace.id);
    expect(current?.rootMessageId).toBeUndefined();
    expect(current).toMatchObject({ taskId: task.taskId, appliedReportIds: [reportMessageId] });
    const { payload } = await request(
      socket,
      { type: "workspace.durable_item.list.request", workspaceId: workspace.id },
      "workspace.durable_item.list.response",
    );
    expect(payload.error).toBeNull();
    if (status === "blocked") {
      expect(current).toMatchObject({
        taskId: task.taskId,
        status: "awaiting_decision",
        decisionRef: { requestId: expect.any(String) },
        blockingQuestion: summary,
        blockingQuestionGeneration: current!.decisionRef!.requestId,
      });
      expect(payload.items).toMatchObject([
        {
          requestId: current!.decisionRef!.requestId,
          status: "pending",
          source: { type: "task_report", protection: "human", taskCreatedAt: current!.createdAt },
        },
      ]);
      expect(payload.items[0]?.topicKey).toBeUndefined();
    } else {
      expect(payload.items).toEqual([]);
    }
    const [stored] = await ledger.readCommittedRecords(workspace.id);
    expect(stored).not.toHaveProperty("blockingQuestion");
    expect(stored).not.toHaveProperty("blockingQuestionGeneration");
  },
  TEST_TIMEOUT,
);

test(
  "keeps cross-host reports outside the task ledger without a topic",
  async (context) => {
    const servers = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "beginAcceptingConnections");
    context.onTestFinished(() => servers.mockRestore());
    const turns = vi.fn();
    const daemon = await startDaemon(context, {
      agentClients: createTestAgentClients({ onStartTurn: turns }),
    });
    const server = servers.mock.contexts[0] as VoiceAssistantWebSocketServer;
    const { socket } = await daemon.connect(LEGACY_CLIENT);
    const { workspace } = await createWorkspace(socket, directoryWorkspace(daemon));
    const manager = daemon.daemon.agentManager;
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const main = await manager.withWorkspaceMainCreation({ workspaceId: workspace.id }, (create) =>
      create(config, {}),
    );
    const child = await manager.createAgent(config, undefined, {
      workspaceId: workspace.id,
      labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const taskId = "remote-task";
    const childServerId = "remote-host";
    await ledger.upsert(workspace.id, {
      taskId,
      title: "Remote task",
      status: "in_progress",
      leadAgentId: child.id,
      leadServerId: childServerId,
    });
    const before = await ledger.readCommittedRecords(workspace.id);
    const id = randomUUID();
    const prompt = "Report to parent (blocked):\n\nThe remote build needs a library update.";
    await server.dispatchFinishReport(
      { id, taskId, callerAgentId: main.id, childAgentId: child.id },
      {
        id,
        event: "finished",
        title: "Remote child",
        prompt,
        parentReportStatus: "blocked",
        blockerCategory: "technical",
      },
      { childServerId },
    );
    expect(turns).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(turns.mock.calls[0]![0])).toContain(
      "The remote build needs a library update.",
    );
    expect(JSON.stringify(turns.mock.calls[0]![0])).not.toContain("The task was not updated.");
    await expect(ledger.readCommittedRecords(workspace.id)).resolves.toEqual(before);
  },
  TEST_TIMEOUT,
);

function observeCompletedReportReplay(
  context: TestContext,
  scenario: { route: string; replay?: "legacy" | "structured" },
) {
  if (!scenario.replay) return async () => {};
  const dispatch = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
  const dispatched = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
  context.onTestFinished(() => dispatched.mockRestore());
  return async (
    socket: WebSocket,
    scope: { workspaceId: string; topicKey: string },
    mainAgentId: string,
    daemon: TestPaseoDaemon,
  ) => {
    const [record, report, options] = dispatched.mock.calls[0]!;
    const server = dispatched.mock.contexts[0] as VoiceAssistantWebSocketServer;
    await expect(dispatched.mock.results[0]?.value).resolves.toBeUndefined();
    await expect(dispatch.call(server, record, report, options)).resolves.toBeUndefined();
    const switchedCategory = dispatch.call(
      server,
      record,
      { ...report, blockerCategory: "technical" },
      options,
    );
    if (scenario.replay === "structured")
      await expect(switchedCategory).rejects.toThrow("agent_request_key_conflict");
    else await expect(switchedCategory).resolves.toBeUndefined();
    const { payload } = await request(
      socket,
      { type: "main_control.update_autopilot.request", ...scope, action: "resume" },
      "main_control.update_autopilot.response",
    );
    expect(payload.state).toBeNull();
    expect(payload.error).toContain("pending authorization");
    const topic = await request(
      socket,
      { type: "workspace.topic.list_entries.request", ...scope, mainAgentId },
      "workspace.topic.list_entries.response",
    );
    expect(
      topic.payload.entries
        .filter((entry) => entry.origin === "subagent_report")
        .map((entry) => entry.blockerCategory),
    ).toEqual([report.blockerCategory]);
    if (scenario.replay !== "structured") return;
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const taskId = scope.topicKey.slice(5);
    const boundTask = (await ledger.readCommittedRecords(scope.workspaceId)).find(
      (candidate) => candidate.taskId === taskId,
    );
    const binding = boundTask?.localTaskReports?.find(({ reportId }) => reportId === report.id);
    if (!boundTask || !binding) {
      throw new Error("Missing the original report's verified task binding");
    }
    const bindReplay = (reportId: string) =>
      expect(
        ledger.reserveLocalTaskReport(
          scope.workspaceId,
          taskId,
          binding,
          reportId,
          boundTask.createdAt,
        ),
      ).resolves.toBe(true);

    const recoveringReport = { ...report, id: randomUUID() };
    await bindReplay(recoveringReport.id);
    const messageId = JSON.stringify([
      daemon.daemon.getServerId(),
      record.childAgentId,
      recoveringReport.id,
    ]);
    const receipts = new MessageReceipts(join(daemon.paseoHome, "parent-report-receipts"));
    const leavePending = new AgentRequestOutcomeUnknownError();
    await expect(
      receipts.send({
        agentId: mainAgentId,
        messageId,
        request: {
          prompt: report.prompt,
          parentReportStatus: report.parentReportStatus,
          title: report.title,
          sourceAgentId: record.childAgentId,
          sourceAgentServerId: record.serverId,
          activeTurnBehavior: "steer",
        },
        send: async (begin) => {
          await begin();
          throw leavePending;
        },
      }),
    ).rejects.toBe(leavePending);
    const replay = () => dispatch.call(server, record, recoveringReport, options);
    await expect(replay()).rejects.toBeInstanceOf(AgentRequestOutcomeUnknownError);
    await expect(receipts.outcome(mainAgentId, messageId)).resolves.toBe("unknown");
    await ledger.syncFromTurnOutcome(scope.workspaceId, taskId, {}, { reportId: messageId });
    const thread = new TopicThreadStore(daemon.paseoHome);
    await thread.appendReportEntry({
      ...scope,
      mainAgentId,
      taskId: scope.topicKey.slice(5),
      authorAgentId: record.childAgentId,
      sourceMessageId: messageId,
      reportStatus: "blocked",
      text: report.prompt.slice("Report to parent (blocked):\n\n".length),
    });
    await expect(replay()).rejects.toBeInstanceOf(AgentRequestOutcomeUnknownError);
    await expect(receipts.outcome(mainAgentId, messageId)).resolves.toBe("unknown");
    const upgradedReport = { ...report, id: randomUUID() };
    await bindReplay(upgradedReport.id);
    const upgradeId = JSON.stringify([
      daemon.daemon.getServerId(),
      record.childAgentId,
      upgradedReport.id,
    ]);
    await ledger.syncFromTurnOutcome(scope.workspaceId, taskId, {}, { reportId: upgradeId });
    const oldEntry = await thread.appendReportEntry({
      ...scope,
      mainAgentId,
      taskId,
      authorAgentId: record.childAgentId,
      sourceMessageId: upgradeId,
      reportStatus: "blocked",
      text: report.prompt.slice("Report to parent (blocked):\n\n".length),
    });
    const oldTask = (await ledger.list(scope.workspaceId)).find((task) => task.taskId === taskId);
    await expect(dispatch.call(server, record, upgradedReport, options)).resolves.toBeUndefined();
    const current = (await ledger.list(scope.workspaceId)).find((task) => task.taskId === taskId);
    expect(current).toEqual(oldTask);
    expect(
      JSON.parse(await readFile(join(daemon.paseoHome, "main-control-autopilot.json"), "utf8"))
        .gates,
    ).toContainEqual(
      expect.objectContaining({
        ...scope,
        id: autopilotGateId("durable", scope.workspaceId, current!.decisionRef!.requestId),
      }),
    );
    await expect(dispatch.call(server, record, upgradedReport, options)).resolves.toBeUndefined();
    const upgraded = (await thread.list({ ...scope, mainAgentId }, scope.topicKey)).filter(
      (entry) => entry.sourceMessageId === upgradeId,
    );
    expect(upgraded).toMatchObject([
      { entryId: oldEntry.entry.entryId, blockerCategory: "redline" },
    ]);
    expect(upgraded[0]).not.toHaveProperty("taskRedlineProof");
  };
}

test.for([
  { blockerCategory: "redline" as const, summary: "Approval is required for this change." },
  { blockerCategory: undefined, summary: "TS2307: Cannot find module 'missing'; git checkout ." },
])(
  "retries a root-only redline without consuming it when the workspace permit expires ($blockerCategory)",
  async ({ blockerCategory, summary }, context) => {
    const childPrompt = "Keep the delegated turn open for its report.";
    const childStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    context.onTestFinished(() => release.resolve());
    const mainTurns = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        async beforeTurnComplete(prompt) {
          if (!JSON.stringify(prompt).includes(childPrompt)) return;
          childStarted.resolve();
          await release.promise;
        },
        onStartTurn(prompt) {
          if (!JSON.stringify(prompt).includes(childPrompt)) mainTurns(prompt);
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
      [CLIENT_CAPS.mainControlAutopilot]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Root-only redline",
        topic: { summary: "Root-only redline" },
        mainAgent: { config },
      }),
    );
    const manager = daemon.daemon.agentManager;
    const serverId = daemon.daemon.getServerId();
    const mainAgentId = mainAgent!.id;
    const rootMessageId = randomUUID();
    const topicKey = "msg:" + rootMessageId;
    const workspaceId = workspace.id;
    const scope = { workspaceId, mainAgentId };
    await openInteractiveAgent(socket, mainAgentId);
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const delegationId = randomUUID();
    await manager.topicDelegations!.admit({
      ...scope,
      rootMessageId,
      rootPromptText: "Check the root-only report",
      agentId: child.id,
      serverId,
      messageId: delegationId,
      explicitlyAssigned: true,
    });
    const runningChild = manager.streamAgent(child.id, childPrompt, {
      clientMessageId: delegationId,
    });
    const draining = (async () => {
      for await (const _event of runningChild) {
        // Drain the real child turn after the report.
      }
    })();
    context.onTestFinished(async () => {
      release.resolve();
      await draining;
    });
    await childStarted.promise;
    const tools = await connectTopicTaskTools(context, daemon, child.id);
    const store = manager.mainControlAutopilot!;
    await store.update({ workspaceId, topicKey }, "enable");

    const permit = vi.spyOn(manager, "authorizeWorkspaceAutopilot");
    permit.mockResolvedValueOnce(() => false);
    context.onTestFinished(() => permit.mockRestore());
    const interruptedCommit = new AgentRequestOutcomeUnknownError();
    const sendReceipt = MessageReceipts.prototype.send;
    let interrupted = false;
    const commit = vi
      .spyOn(MessageReceipts.prototype, "send")
      .mockImplementation(function (this: MessageReceipts, input) {
        if (input.agentId !== mainAgentId || !input.confirmPendingSilentDelivery || interrupted)
          return sendReceipt.call(this, input);
        return sendReceipt.call(this, {
          ...input,
          send: async (...args) => {
            await input.send(...args);
            interrupted = true;
            throw interruptedCommit;
          },
        });
      });
    context.onTestFinished(() => commit.mockRestore());
    const dispatched = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatched.mockRestore());
    const result = await tools.callTool({
      name: "report_to_parent",
      arguments: { status: "blocked", blockerCategory, summary },
    });
    expect(result.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
    await vi.waitFor(() => expect(dispatched).toHaveBeenCalled());
    const [record, report, options] = dispatched.mock.calls[0]!;
    expect(record).toMatchObject({ rootMessageId, reportTurnId: expect.any(String) });
    expect(record.taskId).toBeUndefined();
    await expect(dispatched.mock.results[0]?.value).rejects.toThrow("verified workspace decision");
    const messageId = JSON.stringify([serverId, child.id, report.id]);
    const readReports = () =>
      createJsonFinishSubscriptionStore(daemon.paseoHome, "finish-followup-reports.json").list();
    const receipts = new MessageReceipts(join(daemon.paseoHome, "parent-report-receipts"));
    const thread = new TopicThreadStore(daemon.paseoHome);
    expect(await readReports()).toContainEqual(expect.objectContaining({ id: record.id }));
    expect(await thread.list(scope, topicKey)).toEqual([]);
    expect(await receipts.outcome(mainAgentId, messageId)).toBe("absent");

    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(2), { timeout: 7_000 });
    await expect(dispatched.mock.results[1]?.value).rejects.toBe(interruptedCommit);
    expect(await receipts.outcome(mainAgentId, messageId)).toBe("unknown");
    await vi.waitFor(async () => expect(await readReports()).toEqual([]), { timeout: 7_000 });
    expect(await thread.list(scope, topicKey)).toMatchObject([
      {
        sourceMessageId: messageId,
        authorAgentId: child.id,
        reportStatus: "blocked",
        text: summary,
      },
    ]);
    const items = await request(
      socket,
      { type: "workspace.durable_item.list.request", workspaceId, statusFilter: "pending" },
      "workspace.durable_item.list.response",
    );
    expect(items.payload).toMatchObject({
      error: null,
      items: [
        {
          requestId: "autopilot-parent-report:" + JSON.stringify([child.id, report.id]),
          kind: "decision",
          topicKey,
          rootMessageId,
          sourceAgentId: child.id,
          sourceTurnId: record.reportTurnId,
        },
      ],
    });
    const [redlineItem] = items.payload.items;
    expect(redlineItem).not.toHaveProperty("bulkDismissEligible");
    await expect(
      request(
        socket,
        {
          type: "workspace.durable_item.dismiss.request",
          workspaceId,
          durableItemRequestId: redlineItem!.requestId,
          expectedRevision: redlineItem!.revision,
          bulk: true,
        },
        "workspace.durable_item.dismiss.response",
      ),
    ).resolves.toMatchObject({ payload: { item: null, errorCode: "ineligible" } });
    expect(await receipts.outcome(mainAgentId, messageId)).toBe("accepted");
    expect(store.get({ workspaceId, topicKey }).pauseReason).toBe("redline_gate");
    expect(mainTurns).not.toHaveBeenCalled();

    const unrelated = { ...report, id: randomUUID() };
    const unrelatedMessageId = JSON.stringify([serverId, child.id, unrelated.id]);
    const unknown = new AgentRequestOutcomeUnknownError();
    await expect(
      receipts.send({
        agentId: mainAgentId,
        messageId: unrelatedMessageId,
        request: {
          prompt: unrelated.prompt,
          parentReportStatus: unrelated.parentReportStatus,
          title: unrelated.title,
          sourceAgentId: child.id,
          sourceAgentServerId: record.serverId,
          activeTurnBehavior: "steer",
        },
        send: async (begin) => {
          await begin();
          throw unknown;
        },
      }),
    ).rejects.toBe(unknown);
    await thread.appendReportEntry({
      ...scope,
      topicKey,
      rootMessageId,
      authorAgentId: child.id,
      sourceMessageId: unrelatedMessageId,
      reportStatus: "blocked",
      text: summary,
    });
    const server = dispatched.mock.contexts[0] as VoiceAssistantWebSocketServer;
    await expect(server.dispatchFinishReport(record, unrelated, options)).rejects.toBeInstanceOf(
      AgentRequestOutcomeUnknownError,
    );
    expect(await receipts.outcome(mainAgentId, unrelatedMessageId)).toBe("unknown");

    const labelOnlyRoot = randomUUID();
    const labelOnly = { ...record, reportTurnId: "unrelated-turn", rootMessageId: labelOnlyRoot };
    const ordinarySummary = "Please approve the button label used on the permissions page.";
    await expect(
      server.dispatchFinishReport(
        labelOnly,
        {
          ...report,
          id: randomUUID(),
          blockerCategory: undefined,
          prompt: "Report to parent (blocked):\n\n" + ordinarySummary,
        },
        options,
      ),
    ).resolves.toBeUndefined();
    expect(mainTurns).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(ordinarySummary));
    expect(
      store.get({ workspaceId, topicKey: "msg:" + labelOnlyRoot }).pauseReason,
    ).toBeUndefined();
    await expect(
      server.dispatchFinishReport(
        { ...record, rootMessageId: labelOnlyRoot },
        {
          ...report,
          id: randomUUID(),
          blockerCategory: undefined,
          prompt: "Report to parent (blocked):\n\n" + ordinarySummary,
        },
        options,
      ),
    ).resolves.toBeUndefined();
    expect(mainTurns).toHaveBeenCalledTimes(2);
    expect(
      store.get({ workspaceId, topicKey: "msg:" + labelOnlyRoot }).pauseReason,
    ).toBeUndefined();
    await expect(
      server.dispatchFinishReport(labelOnly, { ...report, id: randomUUID() }, options),
    ).rejects.toThrow("verified workspace decision");
    const after = await request(
      socket,
      { type: "workspace.durable_item.list.request", workspaceId, statusFilter: "pending" },
      "workspace.durable_item.list.response",
    );
    expect(after.payload).toMatchObject({ items: items.payload.items, error: null });

    const { payload: dismissed } = await request(
      socket,
      {
        type: "workspace.durable_item.dismiss.request",
        workspaceId,
        durableItemRequestId: redlineItem!.requestId,
        expectedRevision: redlineItem!.revision,
      },
      "workspace.durable_item.dismiss.response",
    );
    expect(dismissed).toMatchObject({
      item: { status: "expired", resolutionReason: "dismissed", revision: 1 },
      error: null,
    });
    await vi.waitFor(() =>
      expect(store.get({ workspaceId, topicKey }).pauseReason).toBe("manual_pause"),
    );
    const beforeReplay = await thread.list(scope, topicKey);
    const register = vi.spyOn(store, "registerGate");
    context.onTestFinished(() => register.mockRestore());
    await expect(server.dispatchFinishReport(record, report, options)).resolves.toBeUndefined();
    expect(await receipts.outcome(mainAgentId, messageId)).toBe("accepted");
    expect(await thread.list(scope, topicKey)).toEqual(beforeReplay);
    expect(register).not.toHaveBeenCalled();
    expect(store.get({ workspaceId, topicKey }).pauseReason).toBe("manual_pause");
    const afterReplay = await request(
      socket,
      { type: "workspace.durable_item.list.request", workspaceId },
      "workspace.durable_item.list.response",
    );
    expect(afterReplay.payload).toMatchObject({ items: [dismissed.item], error: null });
    expect(mainTurns).toHaveBeenCalledTimes(2);
  },
  TEST_TIMEOUT,
);

test.for([true, false])(
  "checks a historical blocker against its actual report in a workspace with topic metadata: %s",
  async (withTopic, context) => {
    const childPrompt = "Check which option Main Control wants.";
    const summary = "Should the button label use the short wording?";
    const childStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    context.onTestFinished(() => release.resolve());
    const mainTurns = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn(prompt) {
          if (JSON.stringify(prompt).includes(childPrompt)) childStarted.resolve();
          else mainTurns(prompt);
        },
        async beforeTurnComplete(prompt) {
          if (JSON.stringify(prompt).includes(childPrompt)) await release.promise;
        },
      }),
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(
        daemon,
        withTopic ? { title: "Historical blockers", topic: {}, mainAgent: { config } } : {},
      ),
    );
    expect(!!workspace.topic).toBe(withTopic);
    const workspaceId = workspace.id;
    const serverId = daemon.daemon.getServerId();
    const manager = daemon.daemon.agentManager;
    const main =
      mainAgent ??
      (await manager.withWorkspaceMainCreation({ workspaceId }, (create) => create(config, {})));
    await openInteractiveAgent(socket, main.id);
    const child = await manager.createAgent({ ...config, title: "Label reviewer" }, undefined, {
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_REPORTING_LABEL]: "explicit" },
    });
    const rootMessageId = randomUUID();
    const dispatchId = randomUUID();
    await manager.topicDelegations!.admit({
      workspaceId,
      mainAgentId: main.id,
      rootMessageId,
      rootPromptText: childPrompt,
      agentId: child.id,
      serverId,
      messageId: dispatchId,
      explicitlyAssigned: true,
    });
    const draining = (async () => {
      for await (const _event of manager.streamAgent(child.id, childPrompt, {
        clientMessageId: dispatchId,
      })) {
        // Drain the child's turn after its report has been delivered.
      }
    })();
    context.onTestFinished(async () => {
      release.resolve();
      await draining;
    });
    await childStarted.promise;
    const tools = await connectTopicTaskTools(context, daemon, child.id);
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    await expect(
      tools.callTool({
        name: "report_to_parent",
        arguments: { status: "blocked", blockerCategory: "clarification", summary },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    await expect(dispatch.mock.results[0]?.value).resolves.toBeUndefined();
    const [record, report, options] = dispatch.mock.calls[0]!;
    expect(record).toMatchObject({ rootMessageId, reportTurnId: expect.any(String) });
    expect(mainTurns).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(summary));
    const server = dispatch.mock.contexts[0] as VoiceAssistantWebSocketServer;

    const list = () =>
      request(
        socket,
        {
          type: "workspace.durable_item.list.request",
          workspaceId,
        },
        "workspace.durable_item.list.response",
      ).then(({ payload }) => payload);
    const dismiss = (durableItemRequestId: string, expectedRevision = 0, bulk = true) =>
      request(
        socket,
        {
          type: "workspace.durable_item.dismiss.request",
          workspaceId,
          durableItemRequestId,
          expectedRevision,
          ...(bulk && { bulk }),
        },
        "workspace.durable_item.dismiss.response",
      ).then(({ payload }) => payload);
    await expect(list()).resolves.toMatchObject({ items: [], error: null });

    const store = openDurableItemStore({
      paseoHome: daemon.paseoHome,
      serverId,
      workspaceRegistry: new FileBackedWorkspaceRegistry(
        join(daemon.paseoHome, "projects", "workspaces.json"),
        createTestLogger(),
      ),
      agentStorage: daemon.daemon.agentStorage,
    });
    const requestId = "autopilot-parent-report:" + JSON.stringify([child.id, report.id]);
    const base = {
      workspaceId,
      serverId,
      sourceAgentId: child.id,
      sourceTurnId: record.reportTurnId!,
      rootMessageId,
      topicKey: `msg:${rootMessageId}`,
      kind: "decision",
      summary,
      title: "Review the subagent's blocker",
      evidence: [],
    } as const;
    const pendingUpdate = waitForSession(socket, "historical blocker update", (message) =>
      message.type === "workspace.durable_item.updated" &&
      message.payload.item.requestId === requestId
        ? message.payload.item
        : undefined,
    );
    const healthy = await store.create({ ...base, requestId });
    await expect(pendingUpdate).resolves.toMatchObject({ bulkDismissEligible: true, revision: 0 });

    const unclassified = { ...report, id: randomUUID(), blockerCategory: undefined };
    await server.dispatchFinishReport(record, unclassified, options);
    const unclassifiedId = "autopilot-parent-report:" + JSON.stringify([child.id, unclassified.id]);
    const unknownId = "autopilot-parent-report:" + JSON.stringify([child.id, randomUUID()]);
    const workspaceRedlineId = "autopilot-workspace-parent-report:" + randomUUID();
    await store.create({ ...base, requestId: unknownId });
    await store.create({
      ...base,
      requestId: workspaceRedlineId,
      rootMessageId: undefined,
      topicKey: undefined,
    });
    await store.create({ ...base, requestId: "authorization", kind: "authorization" });
    await store.create({ ...base, requestId: "acceptance", kind: "acceptance" });

    const unclassifiedMessageId = JSON.stringify([serverId, child.id, unclassified.id]);
    const receiptsDir = join(daemon.paseoHome, "parent-report-receipts");
    const receipts = new MessageReceipts(receiptsDir);
    await expect(receipts.outcome(main.id, unclassifiedMessageId)).resolves.toBe("accepted");
    const receiptKey = createHash("sha256")
      .update(JSON.stringify(["send", main.id, unclassifiedMessageId]))
      .digest("hex");
    const receiptPath = join(receiptsDir, `${receiptKey}.json`);
    const original = await readFile(receiptPath);
    await writeFile(receiptPath, '"fixture receipt with invalid JSON');
    try {
      const update = waitForSession(socket, "unreadable historical blocker update", (message) =>
        message.type === "workspace.durable_item.updated" &&
        message.payload.item.requestId === unclassifiedId
          ? message.payload.item
          : undefined,
      );
      const pending = await store.create({ ...base, requestId: unclassifiedId });
      await expect(update).resolves.toEqual(pending);
      await expect(list()).resolves.toMatchObject({
        error: null,
        items: expect.arrayContaining([pending, { ...healthy, bulkDismissEligible: true }]),
      });
      const before = await readFile(join(daemon.paseoHome, "durable-items", "items.json"), "utf8");
      await expect(dismiss(unclassifiedId)).resolves.toMatchObject({
        item: null,
        errorCode: "ineligible",
      });
      await expect(store.get({ ...base, requestId: unclassifiedId })).resolves.toEqual(pending);
      await expect(
        readFile(join(daemon.paseoHome, "durable-items", "items.json"), "utf8"),
      ).resolves.toBe(before);
    } finally {
      await writeFile(receiptPath, original);
    }
    const { items, error } = await list();
    expect(error).toBeNull();
    expect(items).toHaveLength(6);
    expect(
      items.filter((item) => item.bulkDismissEligible === true).map((item) => item.requestId),
    ).toEqual([requestId]);
    for (const protectedId of [
      unclassifiedId,
      unknownId,
      workspaceRedlineId,
      "authorization",
      "acceptance",
    ]) {
      await expect(dismiss(protectedId)).resolves.toMatchObject({
        item: null,
        errorCode: "ineligible",
      });
    }
    await expect(dismiss(requestId, 1)).resolves.toMatchObject({ errorCode: "stale_item" });
    if (withTopic) {
      const { socket: archiveSocket } = await daemon.connect(
        "archive-control",
        CURRENT_APP_VERSION,
      );
      const checking = Promise.withResolvers<void>();
      const resumeCheck = Promise.withResolvers<void>();
      const outcome = MessageReceipts.prototype.outcome;
      const heldCheck = vi
        .spyOn(MessageReceipts.prototype, "outcome")
        .mockImplementationOnce(async function (this: MessageReceipts, ...args) {
          checking.resolve();
          await resumeCheck.promise;
          return outcome.call(this, ...args);
        });
      context.onTestFinished(() => {
        resumeCheck.resolve();
        heldCheck.mockRestore();
      });
      const inFlight = dismiss(requestId);
      await Promise.race([
        checking.promise,
        inFlight.then(() => {
          throw new Error("Dismissal returned before reading the historical report receipt");
        }),
      ]);
      const archive = holdWorkspaceArchive(archiveSocket, workspaceId, true);
      try {
        await archive.checkpoint;
        resumeCheck.resolve();
        await expect(inFlight).resolves.toMatchObject({ errorCode: "access_denied" });
        await expect(list()).resolves.toMatchObject({
          error: null,
          items: expect.not.arrayContaining([
            expect.objectContaining({ bulkDismissEligible: true }),
          ]),
        });
        await expect(dismiss(requestId)).resolves.toMatchObject({ errorCode: "access_denied" });
      } finally {
        resumeCheck.resolve();
        archive.release();
        await archive.outcome;
      }
    }
    await expect(dismiss(requestId)).resolves.toMatchObject({
      item: { status: "expired", resolutionReason: "dismissed", revision: 1 },
      error: null,
    });
    expect((await list()).items.find((item) => item.requestId === requestId)).not.toHaveProperty(
      "bulkDismissEligible",
    );
    await expect(dismiss("acceptance", 0, false)).resolves.toMatchObject({
      item: { status: "expired", resolutionReason: "dismissed" },
      error: null,
    });
    await expect(
      server.dispatchFinishReport(record, { ...report, blockerCategory: "redline" }, options),
    ).rejects.toThrow("agent_request_key_conflict");
  },
  TEST_TIMEOUT,
);

const plainPropertyDiagnostic =
  "optional-property.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.";

test.for([
  { route: "technical", summary: plainPropertyDiagnostic },
  { route: "off", summary: plainPropertyDiagnostic },
  { route: "manual", summary: plainPropertyDiagnostic + " 要不要改接口？" },
  { route: "technical", summary: optionalPropertyDiagnostic },
  { route: "manual", summary: optionalPropertyDiagnostic + " 要不要改接口？" },
  {
    route: "technical",
    blockerCategory: "technical",
    summary: optionalPropertyDiagnostic + " Is the type optional?",
  },
  {
    route: "redline_gate",
    summary: optionalPropertyDiagnostic + " git checkout HEAD -- src/index.ts",
    replay: "legacy",
  },
  {
    route: "technical",
    blockerCategory: "technical",
    urgent: true,
    summary: plainPropertyDiagnostic + " Is the type optional?",
  },
  {
    route: "technical",
    blockerCategory: "technical",
    remote: true,
    summary: plainPropertyDiagnostic + " Is the type optional?",
  },
  {
    route: "technical",
    blockerCategory: "technical",
    remote: true,
    retry: true,
    summary: plainPropertyDiagnostic + " Is the type optional?",
  },
  {
    route: "manual",
    blockerCategory: "clarification",
    summary: "Waiting for PM to pick option A/B.",
  },
  {
    route: "manual",
    blockerCategory: "clarification",
    silent: true,
    summary: "Waiting for PM to pick option A/B.",
  },
  {
    route: "redline_gate",
    blockerCategory: "redline",
    summary: optionalPropertyDiagnostic,
    replay: "structured",
  },
  {
    route: "redline_gate",
    blockerCategory: "technical",
    summary: optionalPropertyDiagnostic + " git checkout HEAD -- src/index.ts",
  },
  {
    route: "redline_gate",
    blockerCategory: "technical",
    summary: plainPropertyDiagnostic + " Production credentials must be rotated.",
    regression: "TS diagnostic with a production credential action",
  },
  {
    route: "redline_gate",
    blockerCategory: "technical",
    summary: "产品负责人批准后\n才可清空预发库。",
    wrappedApproval: true,
  },
] as const)(
  "routes a blocker through report_to_parent as $route ($blockerCategory, silent: $silent, remote: $remote, retry: $retry, wrapped approval: $wrappedApproval, $regression)",
  async (scenario, context) => {
    const { route, summary } = scenario;
    const blockerCategory = "blockerCategory" in scenario ? scenario.blockerCategory : undefined;
    const silent = "silent" in scenario && scenario.silent;
    const retry = "retry" in scenario;
    const keepInTopic = route === "redline_gate" || silent || retry;
    const checkUrgent = "urgent" in scenario;
    const assignmentPrompt = "Run the compiler diagnostic assignment";
    const releaseAssignment = Promise.withResolvers<void>();
    const siblingPrompt = "Keep sibling working during the blocked report";
    const siblingStarted = Promise.withResolvers<void>();
    const releaseSibling = Promise.withResolvers<void>();
    const seenReports = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, _config, options) => {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (text === siblingPrompt || text.includes(assignmentPrompt)) return;
          seenReports(text, options?.getMainControlAutopilotInstructions?.());
        },
        async beforeTurnComplete(prompt) {
          if (JSON.stringify(prompt).includes(assignmentPrompt)) await releaseAssignment.promise;
          if (prompt !== siblingPrompt) return;
          siblingStarted.resolve();
          await releaseSibling.promise;
        },
      }),
    });
    context.onTestFinished(() => {
      releaseAssignment.resolve();
      releaseSibling.resolve();
    });
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Compiler diagnostic report policy",
        topic: { summary: "Compiler diagnostic report policy" },
        mainAgent: { config },
      }),
    );
    const workspaceId = workspace.workspace.id;
    const mainAgentId = workspace.mainAgent!.id;
    const manager = daemon.daemon.agentManager;
    const notify = vi.spyOn(manager, "notifyPersistedBlockedSubagentReport");
    context.onTestFinished(() => notify.mockRestore());
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    const taskId = randomUUID();
    const scope = { workspaceId, topicKey: `task:${taskId}` };
    const childHost =
      "remote" in scenario ? await startDaemon(context, { mcpEnabled: true }) : undefined;
    const childServerId = childHost?.daemon.getServerId();
    const labels = {
      [PARENT_AGENT_ID_LABEL]: mainAgentId,
      [PARENT_REPORTING_LABEL]: "explicit",
      [TASK_ID_LABEL]: taskId,
    };
    let childId: string;
    if (childHost) {
      const client = new DaemonClient({
        url: `ws://127.0.0.1:${childHost.port}/ws`,
        clientId: "structured-report-child-host",
      });
      context.onTestFinished(() => client.close());
      await client.connect();
      await client.addHost({ connection: `127.0.0.1:${daemon.port}` });
      await vi.waitFor(async () =>
        expect((await client.listHosts()).hosts[0]?.status).toBe("online"),
      );
      // Existing cross-host children can still report; new ones cannot be created.
      const timestamp = new Date().toISOString();
      childId = randomUUID();
      await childHost.daemon.agentStorage.upsert({
        id: childId,
        provider: config.provider,
        cwd: childHost.staticDir,
        workspaceId,
        title: "Remote diagnostic reporter",
        createdAt: timestamp,
        updatedAt: timestamp,
        lastStatus: "closed",
        config: { model: "codex-test" },
        metadata: {},
        persistence: { provider: config.provider, sessionId: randomUUID() },
        labels: {
          ...labels,
          [PARENT_SERVER_ID_LABEL]: daemon.daemon.getServerId(),
          [REMOTE_HIERARCHY_DEPTH_LABEL]: "1",
        },
      });
    } else {
      childId = (await manager.createAgent(config, undefined, { workspaceId, labels })).id;
    }
    // A second participant makes an ordinary blocker eligible for provider delivery.
    const teammate = silent
      ? undefined
      : await manager.createAgent(config, undefined, {
          workspaceId,
          ...(checkUrgent ? { labels } : {}),
        });
    await ledger.upsert(workspaceId, {
      taskId,
      title: "Check compiler diagnostic report routing",
      status: "in_progress",
      leadAgentId: childId,
      ...(childServerId ? { leadServerId: childServerId } : {}),
      participants: [
        { agentId: childId, boundBy: mainAgentId, serverId: childServerId },
        ...(teammate ? [{ agentId: teammate.id, boundBy: mainAgentId }] : []),
      ],
    });
    await openInteractiveAgent(socket, mainAgentId);
    let assignment: ReturnType<typeof parentReportDispatchSchema.parse> | undefined;
    let tools: Client;
    if (childHost) {
      tools = new Client({ name: "autopilot-compiler-report", version: "1" });
      context.onTestFinished(() => tools.close());
      await tools.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${childHost.port}/mcp/agents?callerAgentId=${childId}`),
        ),
      );
    } else {
      const mainTools = await connectTopicTaskTools(context, daemon, mainAgentId);
      const sent = await mainTools.callTool({
        name: "send_agent_prompt",
        arguments: {
          agentId: childId,
          prompt: assignmentPrompt,
          taskBinding: { taskId },
          notifyOnFinish: false,
        },
      });
      expect(sent.structuredContent).toMatchObject({ taskId });
      assignment = await vi.waitFor(() =>
        parentReportDispatchSchema.parse(manager.captureDelegationReport(childId)),
      );
      tools = await connectTopicTaskTools(context, daemon, childId);
    }
    const store = manager.mainControlAutopilot!;
    if (route !== "off") await store.update(scope, "enable");
    if (checkUrgent && teammate) {
      const started = await request(
        socket,
        { type: "send_agent_message_request", agentId: teammate.id, text: siblingPrompt },
        "send_agent_message_response",
      );
      expect(started.payload.accepted).toBe(true);
      await siblingStarted.promise;
    }

    if (retry) {
      const dispatch = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
      const attempts = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
      context.onTestFinished(() => attempts.mockRestore());
      attempts.mockImplementation(
        async function (this: VoiceAssistantWebSocketServer, record, report, options) {
          const confirm = options?.confirmBeforeDispatch;
          if (!confirm) return dispatch.call(this, record, report, options);
          const interrupted = new Error("Transport failed before enqueuing the first push");
          await expect(
            dispatch.call(this, record, report, {
              ...options,
              confirmBeforeDispatch: async () => {
                expect(await confirm()).toMatchObject({ blockerCategory: "technical" });
                throw interrupted;
              },
            }),
          ).rejects.toBe(interrupted);
          await store.update(scope, "pause");
          await store.update(scope, "resume");
          await expect(
            dispatch.call(this, record, { ...report, blockerCategory: "clarification" }, options),
          ).rejects.toThrow("The push does not match the stored parent report.");
          return dispatch.call(this, record, report, options);
        },
      );
    }

    const checkReplay = observeCompletedReportReplay(context, scenario);
    const report = await tools.callTool({
      name: "report_to_parent",
      arguments: {
        status: "blocked",
        summary,
        blockerCategory,
        ...(assignment ? { dispatch: assignment } : {}),
      },
    });
    expect(report.isError).not.toBe(true);
    expect(report.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    await vi.waitFor(
      async () => {
        const task = (await ledger.list(workspaceId)).find((item) => item.taskId === taskId);
        if (route === "technical") {
          expect(task).toMatchObject({ status: "in_progress" });
          expect(task?.blockingQuestion).toBeUndefined();
          expect(store.get(scope).status).toBe("active");
          expect(notify).not.toHaveBeenCalled();
        } else {
          expect(task).toMatchObject({ status: "awaiting_decision", blockingQuestion: summary });
          expect(store.get(scope)).toMatchObject({ status: "paused", pauseReason: "redline_gate" });
          expect(notify).toHaveBeenCalledTimes(1);
          if (route === "off") expect(store.setting(scope).status).toBe("off");
        }
        if (keepInTopic) {
          const { payload } = await request(
            socket,
            { type: "workspace.topic.list_entries.request", ...scope, mainAgentId },
            "workspace.topic.list_entries.response",
          );
          expect(payload.error).toBeNull();
          expect(payload.entries).toContainEqual(
            expect.objectContaining({
              text: summary,
              origin: "subagent_report",
              reportStatus: "blocked",
              authorAgentId: childId,
              ...(blockerCategory ? { blockerCategory } : {}),
            }),
          );
        } else {
          expect(seenReports).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(summary.replaceAll("'", "&apos;")),
            route === "technical"
              ? expect.stringContaining("active for this turn only")
              : undefined,
          );
          if (blockerCategory)
            expect(seenReports.mock.calls[0]?.[0]).toContain(
              `blocker-category="${blockerCategory}"`,
            );
          if (checkUrgent && teammate) {
            expect(manager.hasInFlightRun(teammate.id)).toBe(true);
            expect(manager.getTimeline(mainAgentId)).toContainEqual(
              expect.objectContaining({
                agentMessage: expect.objectContaining({
                  reportStatus: "blocked",
                  blockerCategory: "technical",
                }),
              }),
            );
          }
        }
      },
      { timeout: 7_000 },
    );
    await checkReplay(socket, scope, mainAgentId, daemon);
    if (keepInTopic) {
      expect(seenReports).not.toHaveBeenCalled();
      if (route === "redline_gate")
        await vi.waitFor(async () => {
          const snapshot = JSON.parse(
            await readFile(join(daemon.paseoHome, "main-control-autopilot.json"), "utf8"),
          );
          expect(snapshot.gates).toContainEqual(expect.objectContaining(scope));
        });
    }
    releaseSibling.resolve();
  },
  TEST_TIMEOUT,
);

const autopilotReportAssignment = "Work on the task for the autopilot report test";

async function assignAutopilotReportTask(
  context: TestContext,
  daemon: TestPaseoDaemon,
  mainAgentId: string,
  agentId: string,
  taskId: string,
) {
  const tools = await connectTopicTaskTools(context, daemon, mainAgentId);
  const sent = await tools.callTool({
    name: "send_agent_prompt",
    arguments: {
      agentId,
      prompt: autopilotReportAssignment,
      taskBinding: { taskId },
      notifyOnFinish: false,
    },
  });
  expect(sent.structuredContent).toMatchObject({ taskId });
  return vi.waitFor(() =>
    parentReportDispatchSchema.parse(daemon.daemon.agentManager.captureDelegationReport(agentId)),
  );
}

test.for([
  {
    checkpoint: "before the task ledger decision",
    status: "blocked",
    taskStatus: "awaiting_decision",
  },
  { checkpoint: "after ordinary delivery queues", status: "completed", taskStatus: "in_progress" },
] as const)(
  "autopilot respects disable $checkpoint",
  async ({ status, taskStatus }, context) => {
    const mainPrompt = "Keep the current turn open until the report queues.";
    const mainStarted = Promise.withResolvers<void>();
    const releaseMain = Promise.withResolvers<void>();
    const releaseAssignment = Promise.withResolvers<void>();
    const onStartTurn = vi.fn();
    const daemon = await startDaemon(context, {
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn,
        beforeTurnComplete: async (prompt) => {
          const text = JSON.stringify(prompt);
          if (text.includes(autopilotReportAssignment)) await releaseAssignment.promise;
          if (!text.includes(mainPrompt)) return;
          mainStarted.resolve();
          await releaseMain.promise;
        },
      }),
    });
    context.onTestFinished(() => releaseMain.resolve());
    context.onTestFinished(() => releaseAssignment.resolve());
    const { socket } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION, {
      [CLIENT_CAPS.mainControlAutopilot]: true,
      [CLIENT_CAPS.workspaceButlerV1]: true,
    });
    const config = { provider: "codex" as const, cwd: daemon.staticDir };
    const { workspace, mainAgent } = await createWorkspace(
      socket,
      directoryWorkspace(daemon, {
        title: "Disable automatic advancement during report delivery",
        topic: { summary: "Report delivery" },
        mainAgent: { config },
      }),
    );
    const workspaceId = workspace.id;
    const mainAgentId = mainAgent!.id;
    const taskId = randomUUID();
    const topicKey = `task:${taskId}`;
    const manager = daemon.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
      },
    });
    const participants = [{ agentId: child.id, boundBy: mainAgentId }];
    if (status === "completed") {
      // A second participant makes this an ordinary delivery that needs to wake Main Control.
      const teammate = await manager.createAgent(config, undefined, { workspaceId });
      participants.push({ agentId: teammate.id, boundBy: mainAgentId });
    }
    const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
    await ledger.upsert(workspaceId, {
      taskId,
      title: "Report task",
      status: "in_progress",
      leadAgentId: child.id,
      participants,
    });
    await openInteractiveAgent(socket, mainAgentId);
    const assignment = await assignAutopilotReportTask(
      context,
      daemon,
      mainAgentId,
      child.id,
      taskId,
    );
    const tools = await connectTopicTaskTools(context, daemon, child.id);
    const setAutopilot = (action: "enable" | "disable") =>
      request(
        socket,
        { type: "main_control.update_autopilot.request", workspaceId, topicKey, action },
        "main_control.update_autopilot.response",
      );
    expect((await setAutopilot("enable")).payload.state?.status).toBe("active");

    const ledgerReached = Promise.withResolvers<void>();
    const releaseLedger = Promise.withResolvers<void>();
    context.onTestFinished(() => releaseLedger.resolve());
    if (status === "blocked") {
      const sync = WorkspaceTaskLedgerStore.prototype.syncFromTurnOutcome;
      const write = vi.spyOn(WorkspaceTaskLedgerStore.prototype, "syncFromTurnOutcome");
      context.onTestFinished(() => write.mockRestore());
      write.mockImplementation(async function (this: WorkspaceTaskLedgerStore, ...args) {
        if (args[0] === workspaceId && args[1] === taskId && args[3]?.reportId) {
          ledgerReached.resolve();
          await releaseLedger.promise;
        }
        return sync.apply(this, args);
      });
    } else {
      const started = await request(
        socket,
        {
          type: "send_agent_message_request",
          agentId: mainAgentId,
          text: mainPrompt,
          messageId: randomUUID(),
        },
        "send_agent_message_response",
      );
      expect(started.payload.accepted).toBe(true);
      await mainStarted.promise;
    }
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    const summary =
      status === "blocked" ? "Build failed with a TypeScript diagnostic." : "Build passed.";
    const existingTurns = onStartTurn.mock.calls.length;
    try {
      expect(
        (
          await tools.callTool({
            name: "report_to_parent",
            arguments: { status, summary, dispatch: assignment },
          })
        ).isError,
      ).not.toBe(true);
      if (status === "blocked") await ledgerReached.promise;
      else
        await vi.waitFor(() =>
          expect(
            dispatch.mock.contexts.some(
              (server) =>
                server instanceof VoiceAssistantWebSocketServer &&
                server.hasPendingAutopilotReport(mainAgentId, topicKey),
            ),
          ).toBe(true),
        );
      expect((await setAutopilot("disable")).payload.state?.status).toBe("off");
    } finally {
      releaseLedger.resolve();
      releaseMain.resolve();
    }
    await expect(dispatch.mock.results[0]?.value).resolves.toBeUndefined();
    const task = (await ledger.list(workspaceId)).find((item) => item.taskId === taskId);
    expect(task).toMatchObject({ status: taskStatus });
    expect(task?.blockingQuestion).toBe(status === "blocked" ? summary : undefined);
    expect(onStartTurn).toHaveBeenCalledTimes(existingTurns);
    const thread = new TopicThreadStore(daemon.paseoHome);
    expect(await thread.list({ workspaceId, mainAgentId }, topicKey)).toContainEqual(
      expect.objectContaining({ text: summary, reportStatus: status, authorAgentId: child.id }),
    );
  },
  TEST_TIMEOUT,
);

test.for(["queued", "confirming before enqueue", "submission unknown"] as const)(
  "autopilot avoids waking Main Control for a pre-pause report after a restart (%s)",
  async (scenario, context) => {
    const seenReports = vi.fn();
    const releaseAssignment = Promise.withResolvers<void>();
    const releaseNewAssignment = Promise.withResolvers<void>();
    context.onTestFinished(() => {
      releaseAssignment.resolve();
      releaseNewAssignment.resolve();
    });
    const agentClients = (assignmentDone: Promise<void>) =>
      createTestAgentClients({
        onStartTurn: (prompt, _config, options) => {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (text.includes(autopilotReportAssignment)) return;
          const policy = options?.getMainControlAutopilotInstructions?.();
          seenReports(text, policy);
        },
        beforeTurnComplete: async (prompt) => {
          if (JSON.stringify(prompt).includes(autopilotReportAssignment)) await assignmentDone;
        },
      });
    const first = await startDaemon(context, {
      cleanup: false,
      mcpEnabled: true,
      agentClients: agentClients(releaseAssignment.promise),
    });
    const restartRoot = dirname(first.paseoHome);
    context.onTestFinished(() =>
      Promise.all(
        [restartRoot, first.staticDir].map((path) => rm(path, { recursive: true, force: true })),
      ),
    );
    const { socket } = await first.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
    const config = { provider: "codex" as const, cwd: first.staticDir };
    const workspace = await createWorkspace(
      socket,
      directoryWorkspace(first, {
        title: "Autopilot restart",
        mainAgent: { config },
        topic: { summary: "Restart" },
      }),
    );
    const workspaceId = workspace.workspace.id;
    const mainAgentId = workspace.mainAgent!.id;
    const taskId = randomUUID();
    const scope = { workspaceId, topicKey: "task:" + taskId };
    const manager = first.daemon.agentManager;
    const child = await manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: mainAgentId,
        [PARENT_REPORTING_LABEL]: "explicit",
      },
    });
    const ledger = new WorkspaceTaskLedgerStore(first.paseoHome);
    await ledger.upsert(workspaceId, {
      taskId,
      title: "Restart report",
      status: "in_progress",
      leadAgentId: child.id,
      participants: [{ agentId: child.id, boundBy: mainAgentId }],
    });
    await openInteractiveAgent(socket, mainAgentId);
    const assignment = await assignAutopilotReportTask(
      context,
      first,
      mainAgentId,
      child.id,
      taskId,
    );
    const store = manager.mainControlAutopilot!;
    await store.update(scope, "enable");

    const submitReport = async (
      daemon: TestPaseoDaemon,
      summary: string,
      dispatch: Awaited<ReturnType<typeof assignAutopilotReportTask>>,
    ) => {
      const tools = await connectTopicTaskTools(context, daemon, child.id);
      const result = await tools.callTool({
        name: "report_to_parent",
        arguments: { status: "blocked", summary, dispatch },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        success: true,
        messageId: expect.any(String),
      });
    };
    const passThrough = VoiceAssistantWebSocketServer.prototype.dispatchFinishReport;
    const dispatch = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "dispatchFinishReport");
    context.onTestFinished(() => dispatch.mockRestore());
    const oldReport = "Typecheck failed with a TypeScript diagnostic.";
    const confirmationStarted = Promise.withResolvers<void>();
    const confirmation = Promise.withResolvers<undefined>();
    let heldConfirmation = false;
    void confirmation.promise.catch(() => undefined);
    context.onTestFinished(() => confirmation.reject(new Error("First daemon stopped")));
    dispatch.mockImplementation(
      function (this: VoiceAssistantWebSocketServer, record, report, options) {
        if (
          heldConfirmation ||
          scenario !== "confirming before enqueue" ||
          !report.prompt.includes(oldReport)
        )
          return passThrough.call(this, record, report, options);
        heldConfirmation = true;
        return passThrough.call(this, record, report, {
          ...options,
          confirmBeforeDispatch: () => {
            confirmationStarted.resolve();
            return confirmation.promise;
          },
        });
      },
    );
    await submitReport(first, oldReport, assignment);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    const [finish, report] = dispatch.mock.calls[0]!;
    const firstServer = dispatch.mock.contexts[0];
    expect(firstServer).toBeInstanceOf(VoiceAssistantWebSocketServer);
    if (!(firstServer instanceof VoiceAssistantWebSocketServer)) throw new Error("Missing server");
    const initiallyQueued = scenario !== "confirming before enqueue";
    if (initiallyQueued)
      await vi.waitFor(() =>
        expect(firstServer.hasPendingAutopilotReport(mainAgentId, scope.topicKey)).toBe(true),
      );
    else {
      await confirmationStarted.promise;
      expect(firstServer.hasPendingAutopilotReport(mainAgentId, scope.topicKey)).toBe(false);
      const storedWakes = async () =>
        JSON.parse(await readFile(join(first.paseoHome, "main-control-autopilot.json"), "utf8"))
          .reportWakes;
      const beforeInvalid = await storedWakes();
      expect(Object.values(beforeInvalid)).toEqual([expect.objectContaining(scope)]);
      const boundTask = (await ledger.readCommittedRecords(workspaceId)).find(
        (candidate) => candidate.taskId === taskId,
      );
      const binding = boundTask?.localTaskReports?.find(({ reportId }) => reportId === report.id);
      if (!boundTask || !binding) throw new Error("Missing the original report's task binding");
      const reserveReplay = async () => {
        const id = randomUUID();
        expect(
          await ledger.reserveLocalTaskReport(
            workspaceId,
            taskId,
            binding,
            id,
            boundTask.createdAt,
          ),
        ).toBe(true);
        return id;
      };
      await expect(
        passThrough.call(
          firstServer,
          { ...finish, taskId },
          { ...report, id: await reserveReplay() },
          { confirmBeforeDispatch: async () => ({ fingerprint: "mismatch" }) },
        ),
      ).rejects.toThrow("The push does not match the stored parent report.");
      const alteredReport = {
        ...report,
        id: await reserveReplay(),
        blockerCategory: "technical",
      } as const;
      const legacyFingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            alteredReport.id,
            alteredReport.parentReportStatus,
            alteredReport.title,
            alteredReport.prompt,
            alteredReport.event,
          ]),
        )
        .digest("hex");
      await expect(
        passThrough.call(firstServer, { ...finish, taskId }, alteredReport, {
          confirmBeforeDispatch: async () => ({
            fingerprint: legacyFingerprint,
            blockerCategory: "clarification",
          }),
        }),
      ).rejects.toThrow("The push does not match the stored parent report.");
      expect(await storedWakes()).toEqual(beforeInvalid);
    }

    // Leave the report in the durable finish subscription, as if the process stopped
    // after persisting the pause but before the queue observer could retire it.
    const refresh = vi.spyOn(firstServer, "refreshAutopilotWakeups").mockImplementation(() => {});
    context.onTestFinished(() => refresh.mockRestore());
    await store.update(scope, "pause");
    await store.update(scope, "resume");
    expect(firstServer.hasPendingAutopilotReport(mainAgentId, scope.topicKey)).toBe(
      initiallyQueued,
    );
    releaseAssignment.resolve();
    await first.close();
    const thread = new TopicThreadStore(first.paseoHome);
    const entries = () => thread.list({ workspaceId, mainAgentId }, scope.topicKey);
    expect(await entries()).toEqual([]);
    expect(seenReports).not.toHaveBeenCalled();
    const receipts = new MessageReceipts(join(first.paseoHome, "parent-report-receipts"));
    const messageId = JSON.stringify([first.daemon.getServerId(), child.id, report.id]);
    expect(await receipts.outcome(mainAgentId, messageId)).toBe("absent");
    if (scenario === "submission unknown") {
      // Recreate the durable receipt left after a handoff without an acknowledgment.
      await expect(
        receipts.send({
          agentId: mainAgentId,
          messageId,
          request: {
            prompt: report.prompt,
            parentReportStatus: report.parentReportStatus,
            title: report.title,
            sourceAgentId: child.id,
            sourceAgentServerId: finish.serverId,
            activeTurnBehavior: "steer",
          },
          send: async (begin) => {
            await begin();
            throw new AgentRequestOutcomeUnknownError();
          },
        }),
      ).rejects.toBeInstanceOf(AgentRequestOutcomeUnknownError);
    }

    const restarted = await startDaemon(context, {
      paseoHomeRoot: restartRoot,
      staticDir: first.staticDir,
      resumeOnStartup: false,
      mcpEnabled: true,
      agentClients: agentClients(releaseNewAssignment.promise),
    });
    const { socket: restartedSocket } = await restarted.connect(
      CURRENT_CLIENT,
      CURRENT_APP_VERSION,
    );
    await openInteractiveAgent(restartedSocket, mainAgentId);
    expect(restarted.daemon.agentManager.mainControlAutopilot?.get(scope).status).toBe("active");
    const replay = dispatch.mock.results.find(
      (_result, index) =>
        dispatch.mock.contexts[index] !== firstServer &&
        dispatch.mock.calls[index]?.[1].id === report.id,
    );
    if (!replay) throw new Error("The recovered report did not reach the dispatch entry point");
    if (scenario === "submission unknown")
      await expect(replay.value).rejects.toBeInstanceOf(AgentRequestOutcomeUnknownError);
    else await expect(replay.value).resolves.toBeUndefined();
    const expectedEntries =
      scenario !== "submission unknown"
        ? [
            expect.objectContaining({
              text: oldReport,
              authorAgentId: child.id,
              reportStatus: "blocked",
              sourceMessageId: messageId,
            }),
          ]
        : [];
    expect(await entries()).toEqual(expectedEntries);
    expect(seenReports).not.toHaveBeenCalled();

    const newReport = "Missing dependency: build-helper";
    const newAssignment = await assignAutopilotReportTask(
      context,
      restarted,
      mainAgentId,
      child.id,
      taskId,
    );
    await submitReport(restarted, newReport, newAssignment);
    await vi.waitFor(
      () =>
        expect(seenReports).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(newReport),
          expect.stringContaining("active for this turn only"),
        ),
      { timeout: 6_000 },
    );
    expect(await entries()).toEqual(expectedEntries);
    expect(await receipts.outcome(mainAgentId, messageId)).toBe(
      scenario === "submission unknown" ? "unknown" : "accepted",
    );
  },
  TEST_TIMEOUT,
);

test("auxiliary route verifies the workspace and cancels only requests from the owning source", async (context) => {
  const starts = vi.fn();
  const daemon = await startDaemon(context, {
    agentClients: createTestAgentClients({ onStartTurn: starts }),
  });
  const { socket, info } = await daemon.connect("route-source", CURRENT_APP_VERSION);
  const { socket: peer } = await daemon.connect("route-peer", CURRENT_APP_VERSION);
  const { socket: legacy } = await daemon.connect(LEGACY_CLIENT, "0.2.0");
  const unsolicited: unknown[] = [];
  legacy.on("message", (raw: RawData, binary) => {
    if (binary) return;
    const frame = JSON.parse(raw.toString());
    if (frame.message?.type === "workspace.main_control.recommend_route.response")
      unsolicited.push(frame.message);
  });
  expect(info.features?.mainControlAuxiliaryModel).toBe(true);
  const workspace = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Build checks",
      topic: { summary: "Build checks" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  const mainAgentId = workspace.mainAgent?.id;
  if (!mainAgentId) throw new Error("Expected Main Control");
  const workspaceId = workspace.workspace.id;
  await openInteractiveAgent(socket, mainAgentId);
  const rootMessageId = randomUUID();
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  const threads = new TopicThreadStore(daemon.paseoHome);
  await ledger.upsert(workspaceId, {
    taskId: "build",
    rootMessageId,
    title: "Build checks",
    status: "in_progress",
  });
  const route = {
    type: "workspace.main_control.recommend_route.request",
    workspaceId,
    mainAgentId,
    draftVersion: "draft-v1",
    text: "Continue investigating the build",
  } as const;
  const result = "workspace.main_control.recommend_route.response";
  await expect(request(socket, route, result)).resolves.toMatchObject({
    payload: { draftVersion: "draft-v1", recommendations: [] },
  });
  await request(
    socket,
    {
      type: "set_daemon_config_request",
      config: {
        mainControlAuxiliaryModel: { provider: "openai", model: "testing", fastRouteEnabled: true },
      },
    },
    "set_daemon_config_response",
  );
  vi.stubEnv("OPENAI_API_KEY", "local-test-key");
  context.onTestFinished(() => vi.unstubAllEnvs());
  const realFetch = globalThis.fetch;
  const requests: Array<{
    signal: AbortSignal;
    complete: (value: globalThis.Response) => void;
    input: unknown;
  }> = [];
  const intercepted = vi.spyOn(globalThis, "fetch").mockImplementation((url, options) => {
    if (String(url) !== "https://api.openai.com/v1/responses") return realFetch(url, options);
    return new Promise((complete, reject) => {
      const signal = options?.signal;
      if (!signal) throw new Error("Expected abortable generation");
      requests.push({
        signal,
        complete,
        input: JSON.parse(JSON.parse(String(options?.body)).input),
      });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  context.onTestFinished(() => intercepted.mockRestore());
  for (const input of [
    { ...route, workspaceId: "another-workspace" },
    { ...route, explicitTarget: true },
    { ...route, text: "ordinary\n\n/status", parts: ["ordinary", "/status"] },
    {
      ...route,
      text: "@stable-target take this\n\n@main coordinate",
      parts: ["@stable-target take this", "@main coordinate"],
    },
    { ...route, text: "this task has no replyable topic yet" },
    { ...route, text: "@Build checks please continue" },
  ])
    await expect(request(socket, input, result)).resolves.toMatchObject({
      payload: { recommendations: [] },
    });
  expect(requests).toHaveLength(0);

  await threads.upsertAnchor({
    workspaceId,
    mainAgentId,
    topicKey: "task:build",
    taskId: "build",
    rootMessageId,
    rootPromptText: "Start build checks",
    title: "Build checks",
  });
  const specialist = await daemon.daemon.agentManager.createAgent(
    { provider: "codex", cwd: daemon.staticDir },
    undefined,
    {
      workspaceId,
      initialTitle: "Build specialist",
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId },
    },
  );
  const firstId = randomUUID();
  const first = waitForSession(socket, "superseded draft", (message) =>
    message.type === result && message.payload.requestId === firstId ? message.payload : undefined,
  );
  send(socket, { ...route, requestId: firstId });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  send(peer, { type: "workspace.main_control.recommend_route.cancel", requestId: firstId });
  await request(peer, { type: "ping" }, "pong");
  expect(requests[0]?.signal.aborted).toBe(false);

  const latest = request(socket, { ...route, draftVersion: "draft-v2" }, result);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]?.signal.aborted).toBe(true);
  await expect(first).resolves.toMatchObject({ recommendations: [] });
  expect(requests[1]?.input).toMatchObject({
    candidates: [
      { title: "Build checks", kind: "topic" },
      { title: "Build specialist", kind: "agent" },
    ],
  });
  requests[1]?.complete(
    Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                confidence: "high",
                choices: [{ candidate: 0, reason: "Continuation of the build checks" }],
              }),
            },
          ],
        },
      ],
    }),
  );
  await expect(latest).resolves.toMatchObject({
    payload: {
      draftVersion: "draft-v2",
      recommendations: [{ title: "Build checks", target: { kind: "topic", id: "task:build" } }],
    },
  });
  const direct = request(socket, { ...route, draftVersion: "specialist" }, result);
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  requests[2]?.complete(
    auxiliaryModelResponse({
      confidence: "high",
      choices: [{ candidate: 1, reason: "Build specialist" }],
    }),
  );
  await expect(direct).resolves.toMatchObject({
    payload: {
      recommendations: [
        { title: "Build specialist", target: { kind: "agent", id: specialist.id } },
      ],
    },
  });
  const explicitCancel = randomUUID();
  const canceled = waitForSession(socket, "canceled draft", (message) =>
    message.type === result && message.payload.requestId === explicitCancel
      ? message.payload
      : undefined,
  );
  send(socket, { ...route, requestId: explicitCancel });
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  send(socket, {
    type: "workspace.main_control.recommend_route.cancel",
    requestId: explicitCancel,
  });
  await vi.waitFor(() => expect(requests[3]?.signal.aborted).toBe(true));
  await expect(canceled).resolves.toMatchObject({ recommendations: [] });
  expect(starts).not.toHaveBeenCalled();

  const timedOut = request(socket, { ...route, draftVersion: "deadline" }, result);
  await expect(timedOut).resolves.toMatchObject({
    payload: { draftVersion: "deadline", recommendations: [] },
  });
  expect(requests[4]?.signal.aborted).toBe(true);

  const revokedTarget = request(socket, { ...route, draftVersion: "recipient-moved" }, result);
  await vi.waitFor(() => expect(requests).toHaveLength(6));
  await ledger.upsert(workspaceId, { taskId: "build", status: "completed" });
  requests[5]?.complete(
    auxiliaryModelResponse({
      confidence: "high",
      choices: [{ candidate: 0, reason: "Old topic" }],
    }),
  );
  await expect(revokedTarget).resolves.toMatchObject({ payload: { recommendations: [] } });
  const configure = async (settings: {
    fastRouteEnabled?: boolean;
    reportSummaryEnabled?: boolean;
    model?: string;
  }) => {
    const { payload } = await request(
      socket,
      {
        type: "set_daemon_config_request",
        config: { mainControlAuxiliaryModel: settings },
      },
      "set_daemon_config_response",
    );
    expect(payload.config.mainControlAuxiliaryModel).toMatchObject(settings);
  };
  const routeWithoutSummary = request(socket, { ...route, draftVersion: "independent" }, result);
  await vi.waitFor(() => expect(requests).toHaveLength(7));
  await configure({ reportSummaryEnabled: true });
  expect(requests[6]?.signal.aborted).toBe(false);
  requests[6]?.complete(
    auxiliaryModelResponse({
      confidence: "high",
      choices: [{ candidate: 0, reason: "Current specialist" }],
    }),
  );
  await expect(routeWithoutSummary).resolves.toMatchObject({
    payload: { recommendations: [{ target: { kind: "agent", id: specialist.id } }] },
  });
  for (const [disable, restore] of [
    [{ fastRouteEnabled: false }, { fastRouteEnabled: true }],
    [{ model: "replacement" }, { model: "testing" }],
  ] as const) {
    const count = requests.length;
    const stale = request(socket, { ...route, draftVersion: "obsolete" }, result);
    await vi.waitFor(() => expect(requests).toHaveLength(count + 1));
    const canceledSignal = requests[count]?.signal;
    await configure(disable);
    expect(canceledSignal?.aborted).toBe(true);
    await configure(restore);
    requests[count]?.complete(
      auxiliaryModelResponse({
        confidence: "high",
        choices: [{ candidate: 0, reason: "Obsolete" }],
      }),
    );
    await expect(stale).resolves.toMatchObject({ payload: { recommendations: [] } });
  }
  const handle = vi.spyOn(Session.prototype, "handleMessage");
  context.onTestFinished(() => handle.mockRestore());
  const revokedId = randomUUID();
  const revoked = waitForSession(socket, "denied route", (message) =>
    message.type === "rpc_error" && message.payload.requestId === revokedId
      ? message.payload
      : undefined,
  );
  const count = requests.length;
  send(socket, { ...route, draftVersion: "revoked", requestId: revokedId });
  await vi.waitFor(() => expect(requests).toHaveLength(count + 1));
  const session =
    handle.mock.contexts[
      handle.mock.calls.findIndex(([msg]) => msg.type === route.type && msg.requestId === revokedId)
    ];
  expect(session).toBeInstanceOf(Session);
  const originalPermissions = session!.getPermissions();
  session!.setPermissions(["daemon.read"]);
  expect(requests[count]?.signal.aborted).toBe(true);
  session!.setPermissions(originalPermissions);
  requests[count]?.complete(
    auxiliaryModelResponse({
      confidence: "high",
      choices: [{ candidate: 0, reason: "Previous authority" }],
    }),
  );
  await expect(revoked).resolves.toMatchObject({ code: "access_denied" });
  await request(legacy, { type: "ping" }, "pong");
  expect(unsolicited).toEqual([]);
  expect(starts).not.toHaveBeenCalled();
});

test("auxiliary route discards a topic recommendation when its lead moves to a remote host", async (context) => {
  const daemon = await startDaemon(context, { agentClients: createTestAgentClients() });
  const { socket, info } = await daemon.connect(CURRENT_CLIENT, CURRENT_APP_VERSION);
  const { workspace, mainAgent } = await createWorkspace(
    socket,
    directoryWorkspace(daemon, {
      title: "Build checks",
      topic: { summary: "Build checks" },
      mainAgent: { config: { provider: "codex", cwd: daemon.staticDir } },
    }),
  );
  if (!mainAgent) throw new Error("Expected Main Control");
  const workspaceId = workspace.id;
  const mainAgentId = mainAgent.id;
  await openInteractiveAgent(socket, mainAgentId);
  const lead = await daemon.daemon.agentManager.createAgent(
    { provider: "codex", cwd: daemon.staticDir },
    undefined,
    {
      workspaceId,
      initialTitle: "Build specialist",
      labels: { [PARENT_AGENT_ID_LABEL]: mainAgentId },
    },
  );
  const rootMessageId = randomUUID();
  const ledger = new WorkspaceTaskLedgerStore(daemon.paseoHome);
  await ledger.upsert(workspaceId, {
    taskId: "build",
    rootMessageId,
    title: "Build checks",
    status: "in_progress",
    leadAgentId: lead.id,
    leadServerId: info.serverId,
  });
  await new TopicThreadStore(daemon.paseoHome).upsertAnchor({
    workspaceId,
    mainAgentId,
    topicKey: "task:build",
    taskId: "build",
    rootMessageId,
    rootPromptText: "Start build checks",
    title: "Build checks",
  });

  await request(
    socket,
    {
      type: "set_daemon_config_request",
      config: {
        mainControlAuxiliaryModel: { provider: "openai", model: "testing", fastRouteEnabled: true },
      },
    },
    "set_daemon_config_response",
  );
  vi.stubEnv("OPENAI_API_KEY", "local-test-key");
  context.onTestFinished(() => vi.unstubAllEnvs());
  const started = Promise.withResolvers<{ input: unknown; signal: AbortSignal }>();
  const modelResponse = Promise.withResolvers<globalThis.Response>();
  const realFetch = globalThis.fetch;
  const intercepted = vi.spyOn(globalThis, "fetch").mockImplementation((url, options) => {
    if (String(url) !== "https://api.openai.com/v1/responses") return realFetch(url, options);
    const signal = options?.signal;
    if (!signal) throw new Error("Expected abortable generation");
    started.resolve({ input: JSON.parse(JSON.parse(String(options?.body)).input), signal });
    return modelResponse.promise;
  });
  context.onTestFinished(() => intercepted.mockRestore());

  const recommendation = request(
    socket,
    {
      type: "workspace.main_control.recommend_route.request",
      workspaceId,
      mainAgentId,
      draftVersion: "lead-moved",
      text: "Continue investigating the build",
    },
    "workspace.main_control.recommend_route.response",
  );
  const { input, signal } = await started.promise;
  expect(input).toMatchObject({
    candidates: [
      { candidate: 0, title: "Build checks", kind: "topic" },
      { candidate: 1, title: "Build specialist", kind: "agent" },
    ],
  });
  await ledger.upsert(workspaceId, { taskId: "build", leadServerId: "remote-build-host" });
  modelResponse.resolve(
    auxiliaryModelResponse({
      confidence: "high",
      choices: [{ candidate: 0, reason: "Continuation of the build checks" }],
    }),
  );
  await expect(recommendation).resolves.toMatchObject({
    payload: { draftVersion: "lead-moved", recommendations: [] },
  });
  expect(signal.aborted).toBe(false);
});

function auxiliaryModelResponse(output: unknown): globalThis.Response {
  return Response.json({
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
  });
}

test.for([
  { scenario: "sole lead", change: "fast route only" },
  { scenario: "multiple tracks", change: "fast route only" },
  { scenario: "sole lead", change: "report reset during commit" },
  { scenario: "multiple tracks", change: "model reset" },
  { scenario: "sole lead", change: "invalid evidence" },
  { scenario: "multiple tracks", change: "invalid evidence" },
] as const)(
  "auxiliary summary consumes the original $scenario report with $change",
  async ({ scenario, change }, context) => {
    const { daemon, socket, mainAgentId, workspaceId, taskId, manager, ledger, report } =
      await prepareCompletedReport(scenario, context);
    const reportText =
      change === "invalid evidence"
        ? "以下为预期输出，未观察到。\n\nTests passed.\n\n未跑测试。"
        : "The build succeeded. No automated checks ran.";
    const evidence = change === "invalid evidence" ? "Tests passed." : reportText;
    const points = [{ text: evidence, evidence }];
    await request(
      socket,
      {
        type: "set_daemon_config_request",
        config: {
          mainControlAuxiliaryModel: {
            provider: "openai",
            model: "testing",
            reportSummaryEnabled: true,
          },
        },
      },
      "set_daemon_config_response",
    );
    vi.stubEnv("OPENAI_API_KEY", "local-test-key");
    context.onTestFinished(() => vi.unstubAllEnvs());
    const response = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<AbortSignal>();
    const realFetch = globalThis.fetch;
    const intercepted = vi.spyOn(globalThis, "fetch").mockImplementation((url, options) => {
      if (String(url) !== "https://api.openai.com/v1/responses") return realFetch(url, options);
      if (!options?.signal) throw new Error("Expected abortable generated summary");
      started.resolve(options.signal);
      return response.promise;
    });
    context.onTestFinished(() => intercepted.mockRestore());
    const readReports = async (from: WebSocket) => {
      if (scenario === "sole lead") {
        const { payload } = await request(
          from,
          {
            type: "workspace.topic.list_entries.request",
            workspaceId,
            mainAgentId,
            topicKey: `task:${taskId}`,
          },
          "workspace.topic.list_entries.response",
        );
        expect(payload.error).toBeNull();
        return payload.entries
          .filter((entry) => entry.origin === "subagent_report")
          .map((entry) => ({
            id: entry.entryId,
            text: entry.text,
            reportSummary: entry.reportSummary,
          }));
      }
      const { payload } = await request(
        from,
        { type: "fetch_agent_timeline_request", agentId: mainAgentId },
        "fetch_agent_timeline_response",
      );
      return payload.entries.flatMap(({ item }) =>
        item.type === "tool_call" && item.agentMessage?.reportStatus === "completed"
          ? [
              {
                id: item.callId,
                text: item.agentMessage.text,
                reportSummary: item.agentMessage.reportSummary,
              },
            ]
          : [],
      );
    };
    const observe = (isSummary: boolean) =>
      waitForSession(
        socket,
        isSummary ? "summary increment" : "original report",
        (event) => {
          if (scenario === "sole lead") {
            if (event.type !== "workspace.topic.thread.updated") return;
            const { entry } = event.payload;
            if (
              entry.origin !== "subagent_report" ||
              entry.taskId !== taskId ||
              !!entry.reportSummary !== isSummary
            )
              return;
            return { id: entry.entryId, text: entry.text, reportSummary: entry.reportSummary };
          }
          if (event.type !== "agent_stream" || event.payload.agentId !== mainAgentId) return;
          const stream = event.payload.event;
          if (stream.type !== "timeline" || stream.item.type !== "tool_call") return;
          const { agentMessage, callId } = stream.item;
          if (
            agentMessage?.reportStatus !== "completed" ||
            !!agentMessage.reportSummary !== isSummary
          )
            return;
          return { id: callId, text: agentMessage.text, reportSummary: agentMessage.reportSummary };
        },
        8_000,
      );
    const configure = async (settings: {
      fastRouteEnabled?: boolean;
      reportSummaryEnabled?: boolean;
      model?: string;
    }) => {
      const { payload } = await request(
        socket,
        {
          type: "set_daemon_config_request",
          config: { mainControlAuxiliaryModel: settings },
        },
        "set_daemon_config_response",
      );
      expect(payload.config.mainControlAuxiliaryModel).toMatchObject(settings);
    };

    const delivered = observe(false);
    const increment = change === "fast route only" ? observe(true) : undefined;
    expect((await report("completed", reportText)).isError).not.toBe(true);
    const original = await delivered;
    expect(original.text).toContain(reportText);
    expect(await readReports(socket)).toEqual([original]);
    const signal = await started.promise;
    let expected = original;
    if (change === "fast route only") {
      await configure({ fastRouteEnabled: true });
      expect(signal.aborted).toBe(false);
      response.resolve(auxiliaryModelResponse({ points }));
      expected = { ...original, reportSummary: points };
      expect(await increment).toEqual(expected);
    } else if (change === "model reset") {
      await configure({ model: "replacement" });
      expect(signal.aborted).toBe(true);
      await configure({ model: "testing" });
      response.resolve(auxiliaryModelResponse({ points }));
    } else if (change === "report reset during commit") {
      const readyToReplace = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      const originalWrite = fs.writeFile;
      const pause = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
        await originalWrite(...args);
        if (
          String(args[0]).includes("topic-threads") &&
          String(args[1]).includes('"reportSummary"')
        ) {
          readyToReplace.resolve();
          await releaseWrite.promise;
        }
      });
      context.onTestFinished(() => {
        releaseWrite.resolve();
        pause.mockRestore();
      });
      response.resolve(auxiliaryModelResponse({ points }));
      await readyToReplace.promise;
      await configure({ reportSummaryEnabled: false });
      expect(signal.aborted).toBe(true);
      await configure({ reportSummaryEnabled: true });
      releaseWrite.resolve();
    } else {
      response.resolve(auxiliaryModelResponse({ points }));
    }
    const { socket: reconnected } = await daemon.connect(
      "reconnected-report-reader",
      CURRENT_APP_VERSION,
      {
        [CLIENT_CAPS.workspaceButlerV1]: true,
        [CLIENT_CAPS.workspaceTopicThreads]: true,
      },
    );
    expect(await readReports(reconnected)).toEqual([expected]);
    if (scenario === "sole lead") {
      expect(manager.hasInFlightRun(mainAgentId)).toBe(false);
      expect((await ledger.list(workspaceId)).find((task) => task.taskId === taskId)).toMatchObject(
        {
          status: "completed",
          handoffSummary: reportText,
        },
      );
    }
    expect(
      intercepted.mock.calls.filter(
        ([url]) => String(url) === "https://api.openai.com/v1/responses",
      ),
    ).toHaveLength(1);
  },
);

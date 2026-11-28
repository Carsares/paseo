import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { MessageReceipts } from "../message-receipts/index.js";
import type { SessionInboundMessage, WSOutboundMessage } from "../messages.js";
import { createDaemonTestContext } from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

test("workspace deferral RPC publishes durable state through the workspace directory", async () => {
  const ctx = await createDaemonTestContext({
    mcpEnabled: false,
    agentClients: {},
  });
  try {
    const workspace = await ctx.client.createWorkspace({
      source: { kind: "directory", path: ctx.daemon.staticDir },
    });
    if (!workspace.workspace) throw new Error(workspace.error ?? "Missing workspace");
    const { id: workspaceId } = workspace.workspace;
    const socket = new WebSocket(`ws://127.0.0.1:${ctx.daemon.port}/ws`);
    try {
      const frames: WSOutboundMessage[] = [];
      socket.on("message", (data, binary) => {
        if (!binary) frames.push(JSON.parse(data.toString()));
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify({
          type: "hello",
          clientId: "workspace-deferral-peer",
          clientType: "browser",
          appVersion: "0.17.0",
          protocolVersion: 1,
          capabilities: { owned_subscriptions: true },
        }),
      );
      await expect
        .poll(() =>
          frames.some(
            (frame) =>
              frame.type === "session" &&
              frame.message.type === "status" &&
              frame.message.payload.status === "server_info",
          ),
        )
        .toBe(true);

      async function request(message: SessionInboundMessage) {
        socket.send(JSON.stringify({ type: "session", message }));
        if (!("requestId" in message)) throw new Error("A request ID is required");
        const reply = () =>
          frames.find(
            (frame) =>
              frame.type === "session" &&
              "payload" in frame.message &&
              "requestId" in frame.message.payload &&
              frame.message.payload.requestId === message.requestId,
          );
        await expect.poll(reply).toBeTruthy();
        const frame = reply();
        return frame?.type === "session" ? frame.message : undefined;
      }

      const listing = await request({
        type: "fetch_workspaces_request",
        requestId: "subscribe",
        subscribe: {},
      });
      expect(listing).toMatchObject({
        type: "fetch_workspaces_response",
        payload: { entries: [expect.objectContaining({ id: workspaceId })] },
      });

      expect(
        await request({
          type: "workspace.deferral.set.request",
          workspaceId,
          action: "park",
          requestId: "park",
        }),
      ).toEqual({
        type: "workspace.deferral.set.response",
        payload: { requestId: "park", success: true, error: null },
      });
      const latest = () =>
        frames
          .flatMap((frame) =>
            frame.type === "session" &&
            frame.message.type === "workspace_update" &&
            frame.message.payload.kind === "upsert" &&
            frame.message.payload.workspace.id === workspaceId
              ? [frame.message.payload.workspace]
              : [],
          )
          .at(-1);
      await expect.poll(() => latest()?.parkedAt).toBeTruthy();
      expect(latest()).not.toHaveProperty("snoozedUntil");

      expect(
        await request({
          type: "workspace.deferral.set.request",
          workspaceId,
          action: "restore",
          requestId: "restore",
        }),
      ).toMatchObject({ payload: { requestId: "restore", success: true } });
      await expect.poll(() => latest()?.parkedAt).toBeUndefined();
      expect(latest()).not.toHaveProperty("parkedAt");

      expect(
        await request({
          type: "agent.limit.recovery.request",
          workspaceId,
          agentId: "missing-agent",
          turnId: "old-turn",
          action: "continue",
          requestId: "missing",
        }),
      ).toMatchObject({
        type: "agent.limit.recovery.response",
        payload: { requestId: "missing", success: false },
      });
    } finally {
      socket.terminate();
    }
  } finally {
    await ctx.cleanup();
  }
});

test.each(["manual send", "topic pause and resume"])(
  "a %s withdraws a delayed continuation before provider handoff",
  async (scenario) => {
    const resetsAt = new Date(Date.now() + 60_000).toISOString();
    const originalPrompt = "Emit a turn failure";
    const automaticPrompt = "Continue from where you left off.";
    const manualPrompt = "Continue manually from the client";
    const manualMessageId = "manual-message";
    const model = "test-quota-model";
    const reachedHandoff = Promise.withResolvers<void>();
    const releaseHandoff = Promise.withResolvers<void>();
    const received: string[] = [];
    const clients = createTestAgentClients({
      onStartTurn: (prompt) => received.push(String(prompt)),
    });
    const provider = clients.codex!;
    const createSession = provider.createSession.bind(provider);
    vi.spyOn(provider, "createSession").mockImplementation(async (...args) => {
      const session = await createSession(...args);
      Object.defineProperty(session, "capabilities", {
        value: { ...session.capabilities, defersPromptHandoff: true },
      });
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) =>
        subscribe((event) => {
          if (event.type !== "turn_failed") return callback(event);
          callback({
            ...event,
            conversationLimit: {
              limitId: "conversation",
              providerTurnId: event.turnId,
              model,
              resetsAt,
            },
          });
        });
      const startTurn = session.startTurn.bind(session);
      session.startTurn = async (prompt, options) => {
        if (prompt === automaticPrompt) {
          reachedHandoff.resolve();
          await releaseHandoff.promise;
        }
        await options?.beforeProviderDispatch?.();
        return startTurn(prompt, options);
      };
      return session;
    });
    const ctx = await createDaemonTestContext({ mcpEnabled: false, agentClients: clients });
    try {
      const main = scenario === "topic pause and resume";
      const workspace = await ctx.client.createWorkspace({
        source: { kind: "directory", path: ctx.daemon.staticDir },
        ...(main
          ? {
              title: "Scheduled Main Control",
              topic: { summary: "Scheduled Main Control topic" },
              mainAgent: { config: { provider: "codex", cwd: ctx.daemon.staticDir, model } },
            }
          : {}),
      });
      if (!workspace.workspace) throw new Error(workspace.error ?? "Missing workspace");
      const workspaceId = workspace.workspace.id;
      const agent =
        workspace.mainAgent ??
        (await ctx.client.createAgent({
          provider: "codex",
          cwd: ctx.daemon.staticDir,
          model,
          workspaceId,
        }));
      const scope = { workspaceId, topicKey: "msg:original-message" };
      if (main) await ctx.client.updateMainControlAutopilot({ workspaceId, action: "enable" });
      await ctx.client.sendMessage(agent.id, originalPrompt, { messageId: "original-message" });
      const { agentStorage, agentManager } = ctx.daemon.daemon;
      const failureTurnId = async () =>
        (await agentStorage.get(agent.id))?.failedConversationLimit?.turnId;
      await expect.poll(failureTurnId).toEqual(expect.any(String));
      const turnId = (await failureTurnId())!;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(Date.parse(resetsAt) - 100);
      await ctx.client.setAgentLimitRecovery({
        agentId: agent.id,
        workspaceId,
        turnId,
        action: "continue",
      });
      const scheduled = (await agentStorage.get(agent.id))?.limitContinuation;
      expect(scheduled).toMatchObject({ status: "scheduled", turnId, runAt: resetsAt });
      if (main) {
        expect(scheduled?.topic?.topicKey).toBe(scope.topicKey);
        await agentManager.mainControlAutopilot?.update(scope, "pause");
        await agentManager.mainControlAutopilot?.update(scope, "resume");
        await vi.advanceTimersByTimeAsync(101);
        await vi.waitFor(async () => {
          expect((await agentStorage.get(agent.id))?.limitContinuation?.status).toBe("failed");
        });
        expect(received).toEqual([expect.stringContaining(originalPrompt)]);
        return;
      }
      await vi.advanceTimersByTimeAsync(101);
      await reachedHandoff.promise;
      const manual = ctx.client.sendMessage(agent.id, manualPrompt, { messageId: manualMessageId });
      void manual.catch(() => undefined);
      await expect
        .poll(async () => (await agentStorage.get(agent.id))?.limitContinuation?.status)
        .toBe("cancelled");
      releaseHandoff.resolve();
      await manual;
      expect(received).toEqual([originalPrompt, manualPrompt]);
      const messages = agentManager
        .getTimeline(agent.id)
        .filter((entry) => entry.type === "user_message")
        .map((entry) => entry.messageId);
      expect(messages).toContain(manualMessageId);
      expect(messages).not.toContain(scheduled?.messageId);
    } finally {
      releaseHandoff.resolve();
      vi.useRealTimers();
      await ctx.cleanup();
    }
  },
  20_000,
);

test.each([
  ["absent", "accepted"],
  ["pending", "unknown"],
  ["accepted", "accepted"],
  ["revoked", "cancelled"],
] as const)(
  "restores a delayed continuation after startup with a %s receipt or workspace",
  async (checkpoint, finalStatus) => {
    const resetsAt = new Date(Date.now() + 60_000).toISOString();
    const originalPrompt = "Emit a turn failure";
    const continuation = "Continue from where you left off.";
    const model = "test-quota-model";
    const received: string[] = [];
    const clients = createTestAgentClients({
      onStartTurn: (prompt) => received.push(String(prompt)),
    });
    const provider = clients.codex!;
    const createSession = provider.createSession.bind(provider);
    vi.spyOn(provider, "createSession").mockImplementation(async (...args) => {
      const session = await createSession(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (callback) =>
        subscribe((event) => {
          if (event.type !== "turn_failed") return callback(event);
          callback({
            ...event,
            conversationLimit: {
              limitId: "conversation",
              providerTurnId: event.turnId,
              model,
              resetsAt,
            },
          });
        });
      return session;
    });
    const ctx = await createDaemonTestContext({ mcpEnabled: false, agentClients: clients });
    let restarted: Awaited<ReturnType<typeof createDaemonTestContext>> | undefined;
    try {
      const result = await ctx.client.createWorkspace({
        source: { kind: "directory", path: ctx.daemon.staticDir },
      });
      if (!result.workspace) throw new Error(result.error ?? "Missing workspace");
      const workspaceId = result.workspace.id;
      const agent = await ctx.client.createAgent({
        provider: "codex",
        cwd: ctx.daemon.staticDir,
        model,
        workspaceId,
      });
      const { agentStorage, agentManager } = ctx.daemon.daemon;
      const recovery = agentManager.limitRecovery!;
      const receipts = new MessageReceipts(join(ctx.daemon.paseoHome, "agent-requests"));
      await ctx.client.sendMessage(agent.id, originalPrompt, { messageId: "original-message" });
      const readRecord = () => agentStorage.get(agent.id);
      await expect
        .poll(async () => (await readRecord())?.failedConversationLimit?.turnId)
        .toEqual(expect.any(String));
      const turnId = (await readRecord())!.failedConversationLimit!.turnId;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.parse(resetsAt) - 100);
      await ctx.client.setAgentLimitRecovery({
        agentId: agent.id,
        workspaceId,
        turnId,
        action: "continue",
      });
      recovery.stop();
      // Recreate the checkpoint between the durable task update and provider handoff.
      const task = (await readRecord())!.limitContinuation!;
      await agentStorage.updateLimitContinuation(agent.id, () => ({ ...task, status: "unknown" }));
      if (checkpoint === "pending" || checkpoint === "accepted") {
        await receipts.send({
          agentId: agent.id,
          messageId: task.messageId,
          request: { prompt: continuation, workspaceId, turnId },
          send: async (begin, _discard, providerOutcome) => {
            await begin();
            await providerOutcome(checkpoint === "pending" ? "unknown" : "accepted");
          },
        });
      } else if (checkpoint === "revoked") {
        await ctx.client.setWorkspaceDeferral({ workspaceId, action: "restore" });
      }
      const originalSessionId = (await readRecord())?.persistence?.sessionId;
      expect(originalSessionId).toEqual(expect.any(String));
      await ctx.client.close();
      await ctx.daemon.daemon.stop();
      vi.setSystemTime(Date.parse(resetsAt) + 100);
      restarted = await createDaemonTestContext({
        mcpEnabled: false,
        agentClients: clients,
        paseoHomeRoot: dirname(ctx.daemon.paseoHome),
        staticDir: ctx.daemon.staticDir,
        cleanup: false,
      });
      const restoredStorage = restarted.daemon.daemon.agentStorage;
      const restoredRecord = () => restoredStorage.get(agent.id);
      await expect
        .poll(async () => (await restoredRecord())?.limitContinuation?.status)
        .toBe(finalStatus);
      expect((await restoredRecord())?.limitContinuation?.messageId).toBe(task.messageId);
      expect((await restoredRecord())?.persistence?.sessionId).toBe(originalSessionId);
      expect(received).toEqual(
        checkpoint === "absent" ? [originalPrompt, continuation] : [originalPrompt],
      );
      expect(await receipts.outcome(agent.id, task.messageId)).toBe(
        checkpoint === "revoked" ? "absent" : finalStatus,
      );
    } finally {
      vi.useRealTimers();
      await restarted?.cleanup();
      await ctx.cleanup();
    }
  },
  20_000,
);

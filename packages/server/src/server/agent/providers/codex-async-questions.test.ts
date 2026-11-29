import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import {
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  waitForNextEvent,
  waitForTimelineToolCall,
} from "./codex/test-utils/fake-app-server.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { AgentManager } from "../agent-manager.js";
import { formatAgentMessage } from "../agent-messages/index.js";
import { startAgentRun } from "../agent-prompt.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";

const questionItem = {
  type: "agentMessage",
  id: "async-question-1",
  text: "Which color?\n- Blue\n- Green",
  phase: "final_answer",
  delivery: "async",
  questions: [{ title: "Which color?", options: ["Blue", "Green"] }],
};

async function setup(metadata?: Record<string, unknown>, rejectSteer = false) {
  const appServer = createFakeCodexAppServer({
    "turn/interrupt": () => ({}),
    "turn/steer": () => {
      if (rejectSteer) return { __jsonRpcError: { code: -32000, message: "Delivery failed" } };
      return { turnId: "native-turn" };
    },
    "thread/read": () => ({ thread: { id: "thread-1", turns: [] } }),
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4", modeId: "full-access" },
    metadata ? { sessionId: "thread-1", metadata } : null,
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.startTurn("Help me choose a color while you inspect the project.");
  const started = waitForNextEvent(session, "turn_started");
  appServer.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
  await started;
  async function ask() {
    const shown = waitForTimelineToolCall(session, questionItem.id);
    appServer.child.stdout.write(
      JSON.stringify({
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "native-turn", item: questionItem },
      }) + "\n",
    );
    await shown;
  }
  async function say(text: string) {
    const shown = waitForNextEvent(
      session,
      "timeline",
      (event) => event.item.type === "assistant_message" && event.item.text.includes(text),
    );
    appServer.says({ threadId: "thread-1", text });
    await shown;
  }
  async function finish(status: "completed" | "interrupted" = "completed") {
    const finished = waitForNextEvent(
      session,
      status === "completed" ? "turn_completed" : "turn_canceled",
    );
    appServer.completeTurn({ status });
    await finished;
  }
  function allowAnswers() {
    rejectSteer = false;
  }
  return { session, appServer, events, ask, say, finish, allowAnswers };
}

const answer = { behavior: "allow" as const, updatedInput: { answers: { "Question 1": "Green" } } };

async function setupRewind(fail = false) {
  const records = [
    { item: { ...questionItem, id: "earlier-pending" } },
    { item: { ...questionItem, id: "earlier-answered" }, resolution: ["Blue"] },
    { item: { ...questionItem, id: "removed-pending" } },
    { item: { ...questionItem, id: "removed-answered" }, resolution: ["Green"] },
  ];
  function userMessage(id: string) {
    return { type: "userMessage", id, content: [{ type: "text", text: id }] };
  }
  const turns = [
    {
      id: "earlier-turn",
      items: [userMessage("earlier"), ...records.slice(0, 2).map((r) => r.item)],
    },
    {
      id: "removed-turn",
      items: [userMessage("rewind-here"), ...records.slice(2).map((r) => r.item)],
    },
  ];
  const appServer = createFakeCodexAppServer({
    "thread/read": (params) => {
      const { threadId } = params as { threadId: string };
      return {
        thread: { id: threadId, turns: threadId === "thread-1" ? turns : turns.slice(0, 1) },
      };
    },
    ...(fail
      ? {
          "thread/rollback": () => ({ __jsonRpcError: { code: -32000, message: "Rewind failed" } }),
        }
      : {}),
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4", modeId: "full-access" },
    { sessionId: "thread-1", metadata: { asyncQuestions: records } },
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.connect();
  return { session, events, records };
}

test("rewind removes only questions outside the remaining history, including after resume", async () => {
  const { session, events, records } = await setupRewind();
  let metadata: Record<string, unknown> | undefined;
  try {
    await session.revertConversation({ messageId: "rewind-here" });
    expect(session.getPendingPermissions().map((p) => p.id)).toEqual([
      "permission-earlier-pending",
    ]);
    metadata = session.describePersistence()!.metadata;
    expect(metadata.asyncQuestions).toEqual(
      records.slice(0, 2).map((record) => ({
        resolution: record.resolution,
        item: {
          type: "agentMessage",
          id: record.item.id,
          delivery: "async",
          questions: questionItem.questions,
        },
      })),
    );
    expect(events.filter((e) => e.type === "permission_resolved")).toEqual([
      expect.objectContaining({ requestId: "permission-removed-pending" }),
    ]);
    const history = [];
    for await (const event of session.streamHistory()) history.push(event);
    expect(
      history.some(
        (e) =>
          e.type === "timeline" &&
          e.item.type === "tool_call" &&
          e.item.callId === "removed-pending",
      ),
    ).toBe(false);
  } finally {
    await session.close();
  }
  const resumed = await setup(metadata);
  try {
    expect(resumed.session.getPendingPermissions().map((p) => p.id)).toEqual([
      "permission-earlier-pending",
    ]);
  } finally {
    await resumed.session.close();
  }
});

test("failed rewind preserves question state", async () => {
  const { session, events } = await setupRewind(true);
  try {
    const before = session.describePersistence();
    await expect(session.revertConversation({ messageId: "rewind-here" })).rejects.toThrow(
      "Rewind failed",
    );
    expect(session.describePersistence()).toEqual(before);
    expect(session.getPendingPermissions().map((p) => p.id)).toEqual([
      "permission-earlier-pending",
      "permission-removed-pending",
    ]);
    expect(events.some((e) => e.type === "permission_resolved")).toBe(false);
  } finally {
    await session.close();
  }
});

async function manage(session: CodexAppServerAgentSession) {
  const manager = new AgentManager({
    clients: {
      codex: {
        provider: "codex",
        capabilities: session.capabilities,
        createSession: async () => session,
        resumeSession: async () => session,
        isAvailable: async () => true,
        fetchCatalog: async () => ({ models: [], modes: [] }),
      },
    },
    logger: createTestLogger(),
  });
  const agent = await manager.createAgent(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4" },
    undefined,
    { workspaceId: undefined },
  );
  return { manager, agent };
}

test("manager publishes and saves the provider state after rewind", async () => {
  const { session } = await setupRewind();
  const { manager, agent } = await manage(session);
  try {
    await manager.rewind(agent.id, "rewind-here", "conversation");
    const snapshot = manager.getAgent(agent.id)!;
    expect(Array.from(snapshot.pendingPermissions.keys())).toEqual(["permission-earlier-pending"]);
    expect(snapshot.persistence).toEqual(session.describePersistence());
    expect(snapshot.persistence?.sessionId).toBe("forked-thread");
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("manager snapshots capture pending and answered question state before the turn ends", async () => {
  const { session, ask } = await setup();
  const { manager, agent } = await manage(session);
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    expect(manager.getAgent(agent.id)?.persistence?.metadata?.asyncQuestions).toEqual([
      {
        item: {
          type: "agentMessage",
          id: questionItem.id,
          delivery: "async",
          questions: questionItem.questions,
        },
      },
    ]);
    await manager.respondToPermission(agent.id, permission.id, answer);
    expect(manager.getAgent(agent.id)?.persistence?.metadata?.asyncQuestions).toEqual([
      {
        item: {
          type: "agentMessage",
          id: questionItem.id,
          delivery: "async",
          questions: questionItem.questions,
        },
        resolution: ["Green"],
      },
    ]);
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("concurrent answers deliver only one response to the active Codex turn", async () => {
  const { session, appServer, ask } = await setup();
  const { manager, agent } = await manage(session);
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    const results = await Promise.allSettled([
      manager.respondToPermission(agent.id, permission.id, answer),
      manager.respondToPermission(agent.id, permission.id, answer),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(appServer.requests().filter((request) => request.method === "turn/steer")).toHaveLength(
      1,
    );
    expect(session.getPendingPermissions()).toEqual([]);
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("a failed submission releases the request so the user can retry", async () => {
  const { session, ask, allowAnswers } = await setup(undefined, true);
  const { manager, agent } = await manage(session);
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    await expect(manager.respondToPermission(agent.id, permission.id, answer)).rejects.toThrow(
      "Delivery failed",
    );
    expect(session.getPendingPermissions().map((request) => request.id)).toEqual([permission.id]);
    allowAnswers();
    await manager.respondToPermission(agent.id, permission.id, answer);
    expect(session.getPendingPermissions()).toEqual([]);
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("shows an async question, keeps streaming, and delivers its answer without interrupting", async () => {
  const { session, appServer, events, ask, say } = await setup();
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    expect(permission).toMatchObject({
      kind: "question",
      input: {
        questions: [
          {
            header: "Question 1",
            question: "Which color?",
            isOther: true,
            options: [{ label: "Blue" }, { label: "Green" }],
          },
        ],
      },
    });
    await say("I am still inspecting the project.");
    expect(
      events.some(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "assistant_message" &&
          event.item.text.includes("still inspecting"),
      ),
    ).toBe(true);
    await session.respondToPermission(permission.id, answer);
    expect(session.getPendingPermissions()).toEqual([]);
    expect(appServer.requests().filter((request) => request.method === "turn/steer")).toMatchObject(
      [
        {
          params: {
            expectedTurnId: "native-turn",
            clientUserMessageId: expect.any(String),
            input: [{ type: "text", text: expect.stringContaining("Which color?\nGreen") }],
          },
        },
      ],
    );
    expect(appServer.requests().filter((request) => request.method === "turn/interrupt")).toEqual(
      [],
    );
    expect(
      events.some(
        (event) => event.type === "permission_resolved" && event.requestId === permission.id,
      ),
    ).toBe(true);
  } finally {
    await session.close();
  }
});

test("keeps a failed answer pending for retry", async () => {
  const { session, ask } = await setup(undefined, true);
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    expect(permission).toBeDefined();
    await expect(session.respondToPermission(permission.id, answer)).rejects.toThrow();
    expect(session.getPendingPermissions()).toHaveLength(1);
  } finally {
    await session.close();
  }
});

test("Stop dismisses async questions before cancellation and keeps them dismissed after resume", async () => {
  const first = await setup();
  let metadata: Record<string, unknown> | undefined;
  try {
    await first.ask();
    expect(first.session.getPendingPermissions()).toHaveLength(1);
    first.session.subscribe((event) => {
      if (event.type === "turn_canceled") {
        metadata = first.session.describePersistence()!.metadata;
      }
    });
    await first.session.interrupt();
    await first.finish("interrupted");
    expect(first.session.getPendingPermissions()).toEqual([]);
    expect(metadata?.asyncQuestions).toEqual([
      expect.objectContaining({ resolution: "dismissed" }),
    ]);
    expect(first.events).toContainEqual(
      expect.objectContaining({
        type: "permission_resolved",
        requestId: "permission-async-question-1",
        resolution: { behavior: "deny", message: "Interrupted" },
      }),
    );
  } finally {
    await first.session.close();
  }
  const resumed = await setup(metadata);
  try {
    await resumed.ask();
    expect(resumed.session.getPendingPermissions()).toEqual([]);
  } finally {
    await resumed.session.close();
  }
});

test("late answers use the existing follow-up prompt and dismissal does not interrupt", async () => {
  const { session, appServer, ask, finish } = await setup();
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    expect(permission).toBeDefined();
    await finish();
    expect(session.getPendingPermissions()).toHaveLength(1);
    expect(await session.respondToPermission(permission.id, answer)).toEqual({
      followUpPrompt: "Answers to your questions:\n\nWhich color?\nGreen",
    });
    expect(appServer.requests().some((request) => request.method === "turn/interrupt")).toBe(false);
  } finally {
    await session.close();
  }
});

test("Codex does not submit steer when its durable handoff fails", async () => {
  const { session, appServer, events } = await setup();
  const event = events.find((item) => item.type === "turn_started");
  const submitted = vi.fn();
  const error = new Error("Could not persist submission");
  try {
    await expect(
      session.steerActiveTurn("follow up", {
        expectedTurnId: event!.turnId!,
        beforeProviderDispatch: async () => {
          throw error;
        },
        onSteerSubmitting: submitted,
      }),
    ).rejects.toBe(error);
    expect(submitted).not.toHaveBeenCalled();
    expect(appServer.requests().some(({ method }) => method === "turn/steer")).toBe(false);
  } finally {
    await session.close();
  }
});

test.each(["answer", "dismiss", "stop", "answer after dismissing another question"] as const)(
  "the manager keeps a Codex assignment through a late async-question %s",
  async (decision) => {
    const logger = createTestLogger();
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: tmpdir(), model: "gpt-5.4", modeId: "full-access" },
      null,
      logger,
      async () => appServer.child,
    );
    const manager = new AgentManager({
      clients: {
        antigravity: createTestAgentClient("antigravity"),
        codex: {
          provider: "codex",
          capabilities: session.capabilities,
          createSession: async () => session,
          resumeSession: async () => session,
          isAvailable: async () => true,
          fetchCatalog: async () => ({ models: [], modes: [] }),
        },
      },
      logger,
    });
    const main = await manager.createAgent({ provider: "antigravity", cwd: tmpdir() }, undefined, {
      workspaceId: "legacy-workspace",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const child = await manager.createAgent(
      { provider: "codex", cwd: tmpdir(), model: "gpt-5.4" },
      undefined,
      {
        labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_REPORTING_LABEL]: "explicit" },
      },
    );
    const dispatch = {
      messageId: "assignment",
      source: { kind: "agent-message", agentId: main.id } as const,
      text: "Pick a color",
    };
    const observe = manager.observeMissingParentReports();
    const terminal = vi.fn();
    const unsubscribe = observe.subscribe(terminal);
    try {
      const start = await startAgentRun(
        manager,
        child.id,
        formatAgentMessage({ ...dispatch, id: dispatch.messageId }),
        logger,
        {
          runOptions: { clientMessageId: dispatch.messageId },
        },
      );
      await start.started;
      const initialTurn = manager.getAgent(child.id)?.activeForegroundTurnId;
      const original = manager.captureDelegationReport(child.id);
      expect(original).toEqual({ messageId: dispatch.messageId, runToken: expect.any(String) });
      const started = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-assignment" });
      await started;
      const ask = (id: string) =>
        appServer.child.stdout.write(
          JSON.stringify({
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "native-assignment",
              item: { ...questionItem, id },
            },
          }) + "\n",
        );
      const multiple = decision === "answer after dismissing another question";
      ask(questionItem.id);
      if (multiple) ask("second-question");
      await vi.waitFor(() =>
        expect(manager.getPendingPermissions(child.id)).toHaveLength(multiple ? 2 : 1),
      );
      appServer.completeTurn();
      await vi.waitFor(() => expect(manager.getAgent(child.id)?.lifecycle).toBe("idle"));
      expect(terminal).not.toHaveBeenCalled();
      expect(observe.active(child.id)).toHaveLength(1);
      const [permission, second] = manager.getPendingPermissions(child.id);
      if (multiple) {
        await manager.respondToPermission(child.id, permission!.id, { behavior: "deny" });
        expect(manager.getPendingPermissions(child.id).map(({ id }) => id)).toEqual([second!.id]);
        expect(terminal).not.toHaveBeenCalled();
        expect(observe.active(child.id)).toHaveLength(1);
      }
      const shouldResume = decision === "answer" || multiple;
      if (decision === "stop") {
        await manager.cancelAgentRun(child.id);
        await expect(manager.respondToPermission(child.id, permission!.id, answer)).rejects.toThrow(
          "previous turn",
        );
        await manager.respondToPermission(child.id, permission!.id, { behavior: "deny" });
        expect(manager.getPendingPermissions(child.id)).toEqual([]);
      } else {
        await manager.respondToPermission(
          child.id,
          (multiple ? second : permission)!.id,
          shouldResume ? answer : { behavior: "deny" },
        );
      }
      if (!shouldResume) {
        expect(terminal).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ...original, turnId: initialTurn }),
          "ended",
        );
        expect(appServer.requests().filter(({ method }) => method === "turn/start")).toHaveLength(
          1,
        );
        return;
      }
      await vi.waitFor(() =>
        expect(appServer.requests().filter(({ method }) => method === "turn/start")).toHaveLength(
          2,
        ),
      );
      const resumed = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-answer" });
      await resumed;
      await vi.waitFor(() =>
        expect(manager.captureDelegationReport(child.id)?.runToken).not.toBe(original?.runToken),
      );
      const followup = manager.captureDelegationReport(child.id);
      expect(followup).toEqual({ messageId: dispatch.messageId, runToken: expect.any(String) });
      expect(terminal).not.toHaveBeenCalled();
      appServer.completeTurn();
      await vi.waitFor(() =>
        expect(terminal).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining(followup!),
          "ended",
        ),
      );
    } finally {
      unsubscribe();
      await manager.closeAgent(child.id);
      await manager.closeAgent(main.id);
    }
  },
);

test("restores unanswered questions and does not reopen answered questions on duplicate events", async () => {
  const first = await setup();
  let metadata: Record<string, unknown> | undefined;
  try {
    await first.ask();
    expect(first.session.getPendingPermissions()).toHaveLength(1);
    metadata = first.session.describePersistence()!.metadata;
  } finally {
    await first.session.close();
  }
  const resumed = await setup(metadata);
  try {
    const [permission] = resumed.session.getPendingPermissions();
    expect(permission).toBeDefined();
    await resumed.session.respondToPermission(permission.id, { behavior: "deny" });
    await resumed.ask();
    expect(resumed.session.getPendingPermissions()).toEqual([]);
    expect(
      resumed.appServer.requests().some((request) => request.method === "turn/interrupt"),
    ).toBe(false);
  } finally {
    await resumed.session.close();
  }
});

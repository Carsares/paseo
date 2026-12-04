import { createIdleRuntimeCleanup } from "../idle-runtime-cleanup/index.js";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import type { DaemonClient, WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import {
  AgentExplicitFinishReportSchema,
  type AgentExplicitFinishReport,
  type AgentFinishReport,
} from "@getpaseo/protocol/messages";
import {
  createAgentMessageDelivery,
  parseAgentMessages,
  type AgentMessageDelivery,
  type AgentPromptSource,
} from "../agent-messages/index.js";
import { buildStoredAgentPayload } from "../agent-projections.js";
import { AgentManager } from "../agent-manager.js";
import {
  QueuedAgentMessageWithdrawnError,
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "../agent-prompt.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { AgentStorage } from "../agent-storage.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { registerParentFinishSubscription } from "../create-agent/create.js";
import { MessageReceipts } from "../../message-receipts/index.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { decodeParentReportIdentity, encodeParentReportIdentity } from "./report-identity.js";
import { formatFinishNotificationBody } from "./internal/notification.js";
import {
  createMissingParentReports,
  type ExplicitParentDispatch,
  type MissingParentReportObservation,
} from "./missing-parent-report.js";
import {
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
  isFinishReportRedline,
  ParentReportRecipientUnavailableError,
  type FinishObservation,
  type FinishSubscriptions,
} from "./index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
class Observation implements FinishObservation {
  waits: Array<{ signal: AbortSignal; result: ReturnType<typeof deferred<WaitForFinishResult>> }> =
    [];
  permission = deferred<void>();
  opening: Promise<void> = Promise.resolve();
  openedSignals: AbortSignal[] = [];
  closed = vi.fn(async () => {});
  async open(_record: unknown, signal: AbortSignal) {
    this.openedSignals.push(signal);
    await this.opening;
    return { next: () => this.wait(signal), close: this.closed };
  }
  async wait(signal: AbortSignal) {
    signal.throwIfAborted();
    const result = deferred<WaitForFinishResult>();
    signal.addEventListener("abort", () => result.reject(new Error("Stopped")), { once: true });
    this.waits.push({ signal, result });
    return result.promise;
  }
  afterPermission() {
    return this.permission.promise;
  }
}
class Delivery implements AgentMessageDelivery {
  prompts: string[] = [];
  sources: AgentPromptSource[] = [];
  acknowledgments: Array<ReturnType<typeof deferred<"steered">>> = [];
  enqueue(message: Parameters<AgentMessageDelivery["enqueue"]>[0]) {
    this.prompts.push(String(message.prompt));
    this.sources.push(message.source);
    const acknowledgment = deferred<"steered">();
    this.acknowledgments.push(acknowledgment);
    return {
      status: "queued" as const,
      messageId: "notification",
      dispatched: acknowledgment.promise,
    };
  }
  async close() {}
  async waitForDispatch() {}
  withdrawPending() {
    return 0;
  }
}
const homes: string[] = [];
const services: FinishSubscriptions[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
async function scenario(directory?: string, removalFailures = 0, retryDelayMs = 1) {
  const home = directory ?? (await mkdtemp(join(tmpdir(), "finish-recovery-")));
  if (!directory) homes.push(home);
  const durableStore = createJsonFinishSubscriptionStore(home);
  const store = {
    ...durableStore,
    async remove(id: string) {
      if (removalFailures > 0) {
        removalFailures--;
        throw new Error("Subscription removal unavailable");
      }
      await durableStore.remove(id);
    },
  };
  const observation = new Observation();
  const delivery = new Delivery();
  let active = true;
  const service = createFinishSubscriptions({
    store,
    messages: () => delivery,
    open: observation.open.bind(observation),
    callerIsActive: async () => active,
    serverId: "origin",
    logger: createTestLogger(),
    retryDelayMs,
  });
  services.push(service);
  await service.start();
  return {
    home,
    store,
    observation,
    delivery,
    service,
    archive: () => {
      active = false;
    },
  };
}
const intent = { callerAgentId: "parent", childAgentId: "child" };
function outcome(
  status: "idle" | "running" | "closed" | "error" = "closed",
  title: string | null = "Child task",
): WaitForFinishResult {
  return {
    status: status === "error" ? "error" : "idle",
    final: buildStoredAgentPayload(
      {
        id: "child",
        provider: "codex",
        cwd: "/tmp",
        title,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        labels: { "paseo.parent-agent-id": "parent" },
        lastStatus: status,
      },
      ["codex"],
      (_provider, own) => own ?? {},
    ),
    lastMessage: "Partial work saved",
    error: null,
  };
}
async function until(check: () => boolean) {
  await expect.poll(check).toBe(true);
}

async function missingReportScenario(
  graceMs = 0,
  parent?: Pick<
    Parameters<typeof sendPreparedPromptToAgent>[0],
    "agentManager" | "agentStorage" | "agentId"
  >,
) {
  const home = await mkdtemp(join(tmpdir(), "missing-parent-report-"));
  homes.push(home);
  const observation = new Observation();
  const timers = new Set<() => void>();
  const seen: NonNullable<ReturnType<typeof parseAgentMessages>> = [];
  const confirmed: AgentFinishReport[] = [];
  const writes = createJsonFinishSubscriptionStore(home, "reports.json");
  const validations = vi.fn(async () => {});
  const durableWriteStarted = deferred<void>();
  let allowWrite: Promise<void> | undefined;
  let running = false;
  let awaitingPermission = false;
  let coordinating = false;
  let notifyAgentState = () => {};
  let stop: (agentId: string) => void = () => {};
  const parentListeners = new Set<(agentId: string, releaseInbox: boolean) => void>();
  let beforeHandoff: (() => Promise<void>) | undefined;
  let notify: Parameters<MissingParentReportObservation["subscribe"]>[0] = () => {};
  let active: readonly ExplicitParentDispatch[] = [];
  const parentId = parent?.agentId ?? intent.callerAgentId;
  const dispatch: ExplicitParentDispatch = {
    ...intent,
    callerAgentId: parentId,
    messageId: "dispatch-a",
    turnId: "turn-a",
    runToken: "reservation-a",
    readUnreported: async () => ({}),
  };
  const enqueue = vi.fn();
  const messages = createAgentMessageDelivery({
    isRunning: () => running,
    hasPendingPermission: () => awaitingPermission,
    onStop(listener) {
      stop = listener;
      return () => {};
    },
    subscribe(listener) {
      parentListeners.add(listener);
      return () => parentListeners.delete(listener);
    },
    validateParentOwnership: validations,
    schedule(_delay, callback) {
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
    async dispatch(batch) {
      if (parent) {
        const result = await sendPreparedPromptToAgent({
          ...parent,
          agentId: batch.recipientId,
          prompt: batch.prompt,
          idleOnly: batch.idleOnly,
          activeTurnBehavior: batch.activeTurnBehavior,
          unarchive: batch.unarchive,
          admit: batch.admit,
          handoff: batch.handoff,
          validateDispatch: batch.validateDispatch,
          beforeDispatch: batch.beforeProviderDispatch,
          runOptions: { clientMessageId: batch.messageIds[0] },
          logger: createTestLogger(),
        });
        if (result.disposition === "turn_started") {
          await waitForAgentRunStartWithTimeout(
            parent.agentManager,
            batch.recipientId,
            result.started,
          );
        }
        return result.disposition;
      }
      await batch.beforeProviderDispatch();
      if (!batch.admit()) throw new Error("Unexpected refusal to admit the reminder");
      await beforeHandoff?.();
      await batch.validateDispatch?.();
      seen.push(...(parseAgentMessages(String(batch.prompt)) ?? []));
      return "turn_started";
    },
    onError() {},
  });
  const originalEnqueue = messages.enqueue.bind(messages);
  vi.spyOn(messages, "enqueue").mockImplementation((message) => {
    enqueue(message);
    return originalEnqueue(message);
  });
  const service = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(home),
    followups: {
      watches: createJsonFinishSubscriptionStore(home, "watches.json"),
      reports: {
        ...writes,
        async put(record) {
          durableWriteStarted.resolve();
          await allowWrite;
          await writes.put(record);
        },
      },
      async dispatch(_record, report) {
        confirmed.push(report);
      },
    },
    open: observation.open.bind(observation),
    missingParentReports: {
      active: () => active,
      parentAwaitingPermission: () => awaitingPermission,
      isCoordinating: () => coordinating,
      subscribeAgentState(listener) {
        notifyAgentState = listener;
        return () => {
          notifyAgentState = () => {};
        };
      },
      subscribe(listener) {
        notify = listener;
        return () => {
          notify = () => {};
        };
      },
    },
    missingParentReportGraceMs: graceMs,
    callerIsActive: async () => true,
    messages: () => messages,
    serverId: "origin",
    logger: createTestLogger(),
  });
  await service.start();
  return {
    service,
    messages,
    seen,
    confirmed,
    home,
    enqueue,
    dispatch,
    validations,
    durableWriteStarted,
    setCoordinating(value: boolean) {
      coordinating = value;
      notifyAgentState();
    },
    setWrite: (write: Promise<void>) => {
      allowWrite = write;
    },
    setActive: (...current: ExplicitParentDispatch[]) => {
      active = current;
    },
    terminal(reason: "ended" | "canceled" | "closed", current = dispatch) {
      active = active.filter((candidate) => candidate !== current);
      notify(current, reason);
    },
    stop: () => {
      stop(parentId);
      running = false;
    },
    setPermission: (waiting: boolean, turnRunning = waiting) => {
      awaitingPermission = waiting;
      running = turnRunning;
      for (const notifyParent of parentListeners) notifyParent(parentId, false);
    },
    setBeforeHandoff(handoff: () => Promise<void>) {
      beforeHandoff = handoff;
    },
    runQueue() {
      for (const callback of Array.from(timers)) if (timers.delete(callback)) callback();
    },
  };
}

test.each([false, true])(
  "a coordinating child defers the reminder until descendants settle (reported %s)",
  async (reported) => {
    const s = await missingReportScenario();
    try {
      s.setCoordinating(true);
      s.terminal("ended");
      const readUnreported = vi.spyOn(s.dispatch, "readUnreported");
      expect(s.service.hasPendingForCaller(intent.callerAgentId)).toBe(true);
      if (reported) {
        await s.service.queueParentReport(intent, {
          status: "completed",
          summary: "The descendants finished.",
          turnId: s.dispatch.runToken,
        });
      }
      expect(readUnreported).not.toHaveBeenCalled();
      s.setCoordinating(false);
      if (!reported) {
        await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
        s.runQueue();
        await expect.poll(() => s.seen[0]?.text).toContain("Missing parent report");
      }
      await expect.poll(() => s.service.hasPendingForCaller(intent.callerAgentId)).toBe(false);
      expect(s.enqueue).toHaveBeenCalledTimes(reported ? 0 : 1);
    } finally {
      await s.service.close();
      await s.messages.close();
    }
  },
);

test("missing parent report loses the race to a durable report captured in the exact turn", async () => {
  const s = await missingReportScenario();
  const write = deferred<void>();
  try {
    s.setActive(s.dispatch);
    s.setWrite(write.promise);
    const queued = s.service.queueParentReport(intent, {
      status: "blocked",
      summary: "Need a decision",
      turnId: s.dispatch.runToken,
    });
    await s.durableWriteStarted.promise;
    s.terminal("ended");
    s.terminal("closed");
    await expect.poll(() => s.service.hasPendingForCaller(intent.callerAgentId)).toBe(true);
    write.resolve();
    await queued;
    await expect
      .poll(() => s.confirmed)
      .toMatchObject([
        { parentReportStatus: "blocked", prompt: "Report to parent (blocked):\n\nNeed a decision" },
      ]);
    expect(s.enqueue).not.toHaveBeenCalled();
    expect(s.service.hasPendingForCaller(intent.callerAgentId)).toBe(false);
  } finally {
    write.resolve();
    await s.service.close();
    await s.messages.close();
  }
});

test("missing parent report after cancellation is sent once and a late result is still delivered", async () => {
  const s = await missingReportScenario();
  try {
    s.terminal("canceled");
    s.terminal("closed");
    await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
    s.runQueue();
    await expect
      .poll(() => s.seen)
      .toEqual([
        {
          id: expect.any(String),
          source: {
            kind: "agent-notification",
            agentId: intent.childAgentId,
            serverId: "origin",
            event: "closed",
          },
          text: expect.stringContaining(
            "had its turn canceled without calling report_to_parent for dispatch dispatch-a (turn turn-a)",
          ),
        },
      ]);
    s.terminal("ended");
    await s.service.queueParentReport(intent, {
      status: "completed",
      summary: "Late verified result",
      turnId: s.dispatch.turnId,
    });
    await expect
      .poll(() => s.confirmed)
      .toMatchObject([
        {
          parentReportStatus: "completed",
          prompt: "Report to parent (completed):\n\nLate verified result",
        },
      ]);
    expect(s.enqueue).toHaveBeenCalledOnce();
  } finally {
    await s.service.close();
    await s.messages.close();
  }
});

test("missing parent report only accepts a report for the exact dispatch during grace", async () => {
  const s = await missingReportScenario(20_000);
  try {
    s.terminal("ended");
    await s.service.queueParentReport(intent, {
      status: "completed",
      summary: "Different turn",
      turnId: "another-turn",
    });
    expect(s.service.hasPendingForCaller(intent.callerAgentId)).toBe(true);
    await s.service.queueParentReport(intent, {
      status: "completed",
      summary: "Exact turn",
      turnId: s.dispatch.turnId,
    });
    expect(s.service.hasPendingForCaller(intent.callerAgentId)).toBe(false);
    expect(s.enqueue).not.toHaveBeenCalled();
  } finally {
    await s.service.close();
    await s.messages.close();
  }
});

test.each(["permission", "stop", "detached"] as const)(
  "missing parent report uses the existing queue for %s before parent delivery",
  async (checkpoint) => {
    const s = await missingReportScenario();
    try {
      s.setPermission(true, checkpoint !== "permission");
      s.terminal("closed");
      await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
      if (checkpoint === "stop") s.stop();
      if (checkpoint === "detached") {
        s.validations.mockRejectedValue(new ParentReportRecipientUnavailableError("Detached"));
        s.setPermission(false);
      }
      s.runQueue();
      if (checkpoint === "detached") {
        await expect.poll(() => s.messages.hasPending(intent.callerAgentId)).toBe(false);
      } else if (checkpoint === "stop") {
        expect(s.messages.hasPending(intent.callerAgentId)).toBe(false);
        s.setPermission(false);
      } else {
        await s.messages.waitForDispatch(intent.callerAgentId, new AbortController().signal);
        expect(s.messages.hasPending(intent.callerAgentId)).toBe(true);
        s.setPermission(false);
      }
      expect(s.seen).toEqual([]);
      if (checkpoint === "stop") {
        await s.messages.sendDirect(
          { recipientId: intent.callerAgentId, prompt: "Next human message after Stop" },
          async () => ({ disposition: "turn_started", started: Promise.resolve() }),
        );
      }
      s.runQueue();
      if (checkpoint !== "detached") {
        await expect
          .poll(() => s.seen.map(({ text }) => text))
          .toContainEqual(
            expect.stringContaining("was closed during its turn without calling report_to_parent"),
          );
      }
    } finally {
      s.setPermission(false);
      await s.service.close();
      await s.messages.close();
    }
  },
);

test.each(["before queueing", "after queueing"] as const)(
  "missing parent report honors Stop during permission in the grace period, with a human prompt %s",
  async (humanPrompt) => {
    const s = await missingReportScenario();
    const graceCheck = deferred<void>();
    try {
      s.dispatch.readUnreported = async () => {
        await graceCheck.promise;
        return {};
      };
      s.setPermission(true);
      s.terminal("ended");
      s.stop();
      s.setPermission(false);
      const sendManual = async () => {
        await s.messages.sendDirect(
          { recipientId: intent.callerAgentId, prompt: "Continue manually" },
          async ({ prompt, waitForProviderPrompt }) => {
            expect(prompt).toBe("Continue manually");
            expect(waitForProviderPrompt).toBe(true);
            return { disposition: "turn_started", started: Promise.resolve() };
          },
        );
      };
      if (humanPrompt === "before queueing") await sendManual();
      graceCheck.resolve();
      await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
      if (humanPrompt === "after queueing") {
        s.runQueue();
        expect(s.messages.hasPending(intent.callerAgentId)).toBe(false);
        expect(s.seen).toEqual([]);
        await s.messages.sendDirect(
          {
            recipientId: intent.callerAgentId,
            prompt: "Automated follow-up after Stop",
            source: { kind: "agent-message", agentId: "another-child" },
          },
          async () => ({ disposition: "turn_started", started: Promise.resolve() }),
        );
        s.runQueue();
        await s.messages.waitForDispatch(intent.callerAgentId, new AbortController().signal);
        expect(s.seen).toEqual([]);
        await sendManual();
      }
      s.runQueue();
      await expect
        .poll(() => s.seen.map(({ text }) => text))
        .toEqual([expect.stringContaining("ended its turn without calling report_to_parent")]);
    } finally {
      graceCheck.resolve();
      await s.service.close();
      await s.messages.close();
    }
  },
);

test.each(["settles", "reports"] as const)(
  "a newly active descendant parks a reserved missing parent report until it %s",
  async (descendantResult) => {
    const s = await missingReportScenario();
    const handoffStarted = deferred<void>();
    const continueHandoff = deferred<void>();
    const handoff = vi.fn(async () => {
      handoffStarted.resolve();
      await continueHandoff.promise;
    });
    try {
      s.setBeforeHandoff(handoff);
      s.terminal("ended");
      await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
      s.runQueue();
      await handoffStarted.promise;
      s.setCoordinating(true);
      continueHandoff.resolve();
      s.runQueue();
      await s.messages.waitForDispatch(intent.callerAgentId, new AbortController().signal);
      expect(s.seen).toEqual([]);
      expect(handoff).toHaveBeenCalledOnce();

      if (descendantResult === "reports") {
        await s.service.queueParentReport(intent, {
          status: "completed",
          summary: "The new descendant finished.",
          turnId: s.dispatch.turnId,
        });
        await expect.poll(() => s.confirmed).toMatchObject([{ parentReportStatus: "completed" }]);
      }
      s.setCoordinating(false);
      await s.messages.waitForDispatch(intent.callerAgentId, new AbortController().signal);
      expect(s.seen.map(({ text }) => text)).toEqual(
        descendantResult === "reports" ? [] : [expect.stringContaining("Missing parent report")],
      );
      expect(s.enqueue).toHaveBeenCalledOnce();
    } finally {
      continueHandoff.resolve();
      await s.service.close();
      await s.messages.close();
    }
  },
);

test("missing parent report yields to a durable result during provider handoff", async () => {
  const s = await missingReportScenario();
  const handoffStarted = deferred<void>();
  const continueHandoff = deferred<void>();
  try {
    s.setBeforeHandoff(async () => {
      handoffStarted.resolve();
      await continueHandoff.promise;
    });
    s.terminal("ended");
    await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
    s.runQueue();
    await handoffStarted.promise;
    await s.service.queueParentReport(intent, {
      status: "completed",
      summary: "Durable before provider handoff",
      turnId: s.dispatch.turnId,
    });
    continueHandoff.resolve();
    await expect.poll(() => s.messages.hasPending(intent.callerAgentId)).toBe(false);
    expect(s.seen).toEqual([]);
    await expect
      .poll(() => s.confirmed)
      .toMatchObject([
        {
          parentReportStatus: "completed",
          prompt: expect.stringContaining("Durable before provider handoff"),
        },
      ]);
  } finally {
    continueHandoff.resolve();
    await s.service.close();
    await s.messages.close();
  }
});

test("a persisted report withdraws a reserved reminder without a failed legacy main turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "legacy-main-reminder-handoff-"));
  homes.push(cwd);
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(join(cwd, "agents"), logger);
  const onStartTurn = vi.fn();
  const agentManager = new AgentManager({
    clients: { codex: createTestAgentClient("codex", { onStartTurn }) },
    registry: agentStorage,
    logger,
  });
  const { id: parentId } = await agentManager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId: "legacy-workspace",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const events: AgentStreamEvent[] = [];
  const unsubscribe = agentManager.subscribe((event) => {
    if (event.type === "agent_stream" && event.agentId === parentId) events.push(event.event);
  });
  const s = await missingReportScenario(0, { agentManager, agentStorage, agentId: parentId });
  const atHandoff = deferred<void>();
  const releaseHandoff = deferred<void>();
  try {
    s.dispatch.readUnreported = async () => {
      if (agentManager.hasInFlightRun(parentId)) {
        atHandoff.resolve();
        await releaseHandoff.promise;
      }
      return {};
    };
    s.terminal("ended");
    await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
    const later = s.messages.enqueue({
      recipientId: parentId,
      source: { kind: "agent-message", agentId: "another-child" },
      prompt: "Independent message",
      messageId: "independent-message",
    });
    s.runQueue();
    await atHandoff.promise;
    const id = await s.service.queueParentReport(
      { ...intent, callerAgentId: parentId },
      {
        status: "completed",
        summary: "The child result is now durable",
        dispatchMessageId: s.dispatch.messageId,
        dispatchRunToken: s.dispatch.runToken,
      },
    );
    await expect.poll(() => s.confirmed.map((report) => report.id)).toEqual([id]);
    releaseHandoff.resolve();
    await expect.poll(() => agentManager.hasInFlightRun(parentId)).toBe(false);
    s.runQueue();
    await expect(later.dispatched).resolves.toBe("turn_started");
    expect(onStartTurn).toHaveBeenCalledOnce();
    expect(onStartTurn.mock.calls[0]?.[0]).toEqual(expect.stringContaining("Independent message"));
    expect(events.map(({ type }) => type)).not.toContain("turn_failed");
    expect(events.map(({ type }) => type)).not.toContain("turn_canceled");
    expect(JSON.stringify(await agentManager.getTimelineRows(parentId))).not.toContain(
      "Missing parent report",
    );
  } finally {
    releaseHandoff.resolve();
    unsubscribe();
    await s.service.close();
    await s.messages.close();
    await agentManager.closeAgent(parentId);
    await agentManager.flush();
  }
});

test("a pre-provider withdrawal leaves the other message in its batch deliverable", async () => {
  const s = await missingReportScenario();
  const handoff = deferred<void>();
  const release = deferred<void>();
  let obsolete = false;
  try {
    s.setBeforeHandoff(async () => {
      handoff.resolve();
      await release.promise;
    });
    const withdrawn = s.messages.enqueue({
      recipientId: intent.callerAgentId,
      source: { kind: "agent-message", agentId: intent.childAgentId },
      subagentInbox: "urgent",
      prompt: "Obsolete message",
      async validateDispatch() {
        if (obsolete) throw new QueuedAgentMessageWithdrawnError();
      },
    });
    const retained = s.messages.enqueue({
      recipientId: intent.callerAgentId,
      source: { kind: "agent-message", agentId: "another-child" },
      subagentInbox: "urgent",
      prompt: "Retained message",
    });
    s.runQueue();
    await handoff.promise;
    const waiting = s.messages.waitForDispatch(intent.callerAgentId, new AbortController().signal);
    obsolete = true;
    release.resolve();
    await expect(withdrawn.dispatched).rejects.toBeInstanceOf(QueuedAgentMessageWithdrawnError);
    await expect(waiting).resolves.toBeUndefined();
    await expect(retained.dispatched).resolves.toBe("turn_started");
    expect(s.seen.map(({ text }) => text)).toEqual(["Retained message"]);
  } finally {
    release.resolve();
    await s.service.close();
    await s.messages.close();
  }
});

test.each([
  "queued",
  "preparing for provider handoff",
  "preparing with permission pending",
] as const)(
  "a durable report suppresses a legacy reminder while %s and before its post-write hook settles",
  async (reminderState) => {
    const s = await missingReportScenario();
    const hookStarted = deferred<string>();
    const finishHook = deferred<void>();
    const handoffStarted = deferred<void>();
    const continueHandoff = deferred<void>();
    const markReported = vi.fn();
    const dispatch = { ...s.dispatch, markReported };
    try {
      if (reminderState !== "queued") {
        s.setBeforeHandoff(async () => {
          handoffStarted.resolve();
          await continueHandoff.promise;
        });
      }
      s.terminal("ended", dispatch);
      await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
      if (reminderState !== "queued") {
        s.runQueue();
        await handoffStarted.promise;
      }
      if (reminderState === "preparing with permission pending") s.setPermission(true);
      const report = s.service.queueParentReport(intent, {
        status: "completed",
        summary: "Verified legacy result",
        dispatchMessageId: dispatch.messageId,
        dispatchRunToken: dispatch.runToken,
        async onPersisted(id) {
          hookStarted.resolve(id);
          await finishHook.promise;
        },
      });
      const id = await hookStarted.promise;
      expect(await createJsonFinishSubscriptionStore(s.home, "reports.json").list()).toMatchObject([
        { id, report: { parentReportStatus: "completed" } },
      ]);
      expect(s.confirmed).toEqual([]);
      if (reminderState === "queued")
        expect(s.messages.hasPending(intent.callerAgentId)).toBe(false);
      s.runQueue();
      continueHandoff.resolve();
      await expect.poll(() => s.messages.hasPending(intent.callerAgentId)).toBe(false);
      expect(s.seen).toEqual([]);
      expect(markReported).toHaveBeenCalledOnce();
      s.terminal("closed", dispatch);
      finishHook.resolve();
      expect(await report).toBe(id);
      await expect.poll(() => s.confirmed.map((entry) => entry.id)).toEqual([id]);
      expect(s.enqueue).toHaveBeenCalledOnce();
    } finally {
      continueHandoff.resolve();
      finishHook.resolve();
      s.setPermission(false);
      await s.service.close();
      await s.messages.close();
    }
  },
);

test("a failed durable write leaves the exact missing parent report reminder deliverable", async () => {
  const s = await missingReportScenario();
  const markReported = vi.fn();
  const dispatch = { ...s.dispatch, markReported };
  const onPersisted = vi.fn();
  try {
    // A directory at the report file path makes the real atomic store's write fail.
    await mkdir(join(s.home, "reports.json"));
    s.terminal("ended", dispatch);
    await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
    await expect(
      s.service.queueParentReport(intent, {
        status: "completed",
        summary: "Result whose write fails",
        dispatchMessageId: dispatch.messageId,
        dispatchRunToken: dispatch.runToken,
        onPersisted,
      }),
    ).rejects.toThrow(/EISDIR/u);
    expect(onPersisted).not.toHaveBeenCalled();
    expect(markReported).not.toHaveBeenCalled();
    expect(s.messages.hasPending(intent.callerAgentId)).toBe(true);
    s.runQueue();
    await expect
      .poll(() => s.seen.map(({ text }) => text))
      .toEqual([
        expect.stringContaining("without calling report_to_parent for dispatch dispatch-a"),
      ]);
    expect(s.confirmed).toEqual([]);
  } finally {
    await s.service.close();
    await s.messages.close();
  }
});

test("one durable report marks only the selected dispatch in a shared legacy turn", async () => {
  const s = await missingReportScenario();
  const first = { ...s.dispatch, markReported: vi.fn() };
  const second = { ...first, messageId: "dispatch-b", markReported: vi.fn() };
  const report = { status: "completed", summary: "Result", turnId: first.turnId } as const;
  try {
    s.setActive(first, second);
    await s.service.queueParentReport(intent, report);
    expect(first.markReported).not.toHaveBeenCalled();
    expect(second.markReported).not.toHaveBeenCalled();

    await s.service.queueParentReport(intent, {
      ...report,
      dispatchMessageId: first.messageId,
      dispatchRunToken: first.turnId,
    });
    expect(first.markReported).not.toHaveBeenCalled();

    const exactReport = {
      ...report,
      dispatchMessageId: second.messageId,
      dispatchRunToken: second.runToken,
    };
    await Promise.all([
      s.service.queueParentReport(intent, exactReport),
      s.service.queueParentReport(intent, exactReport),
    ]);
    s.terminal("ended", first);
    s.terminal("ended", second);
    s.terminal("closed", first);
    s.terminal("closed", second);
    await expect.poll(() => s.enqueue.mock.calls.length).toBe(1);
    s.runQueue();
    await expect
      .poll(() => s.seen.map(({ text }) => text))
      .toEqual([
        expect.stringContaining("without calling report_to_parent for dispatch dispatch-a"),
      ]);
    expect(first.markReported).not.toHaveBeenCalled();
    expect(second.markReported).toHaveBeenCalledOnce();
  } finally {
    await s.service.close();
    await s.messages.close();
  }
});

test("missing parent report capture requires the supplied dispatch ID as well as the run identity", () => {
  const dispatch = {
    ...intent,
    messageId: "dispatch-a",
    turnId: "turn-a",
    runToken: "reservation-a",
    readUnreported: async () => ({}),
  };
  const reminder = createMissingParentReports({
    observation: {
      active: () => [dispatch],
      parentAwaitingPermission: () => false,
      subscribe: () => () => {},
    },
    messages: () => new Delivery(),
    serialize: (action) => action(),
    serverId: "origin",
    logger: createTestLogger(),
    graceMs: 0,
  });
  expect(reminder.captureReport(intent, dispatch.turnId, "dispatch-b")).toBeUndefined();
  expect(reminder.captureReport(intent, "turn-b", dispatch.messageId)).toBeUndefined();
  expect(reminder.captureReport(intent, dispatch.runToken, dispatch.messageId)).toEqual(
    expect.any(Function),
  );
  expect(reminder.captureReport(intent, dispatch.turnId)).toEqual(expect.any(Function));
});

test("a durable explicit report keeps the active approval and suppresses only its turn's automatic finish", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-suppression-"));
  homes.push(home);
  const store = createJsonFinishSubscriptionStore(home);
  const persisted = createJsonFinishSubscriptionStore(home, "reports.json");
  const reports = vi.fn<(...args: [unknown, AgentFinishReport]) => Promise<void>>(async () => {});
  const observation = new Observation();
  const delivery = new Delivery();
  const service = createFinishSubscriptions({
    store,
    followups: {
      watches: createJsonFinishSubscriptionStore(home, "watches.json"),
      reports: persisted,
      dispatch: reports,
    },
    open: observation.open.bind(observation),
    messages: () => delivery,
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
    retryDelayMs: 1,
  });
  services.push(service);
  await service.start();
  const automatic = { ...intent, requireParentOwnership: true, automaticParent: true };
  await service.register(automatic);
  await until(() => observation.waits.length === 1);
  const permission = outcome("running");
  permission.status = "permission";
  permission.final!.pendingPermissions = [
    { id: "approval", provider: "codex", name: "Write", kind: "tool", input: {} },
  ];
  observation.waits[0]!.result.resolve(permission);
  await until(() => delivery.prompts.length === 1);
  expect(delivery.prompts[0]).toContain("approval");
  const reportId = await service.queueParentReport(intent, {
    title: "Child",
    summary: "Waiting for approval",
    status: "blocked",
    blockerCategory: "redline",
    turnId: "first",
  });
  await expect.poll(() => reports.mock.calls.length).toBe(1);
  expect(reports.mock.calls[0]?.[1]).toMatchObject({
    id: reportId,
    blockerCategory: "redline",
    prompt: "Report to parent (blocked):\n\nWaiting for approval",
  });
  expect(await store.list()).toHaveLength(1);
  delivery.acknowledgments[0]!.resolve("steered");
  await until(() => observation.waits.length === 2);
  observation.waits[1]!.result.resolve({
    ...outcome("idle"),
    turnId: "first",
  } as WaitForFinishResult);
  await expect.poll(() => store.list()).toEqual([]);
  expect(delivery.prompts).toHaveLength(1);
  await expect.poll(() => persisted.list()).toEqual([]);
  expect(reportId).toBeTruthy();
  await service.register(automatic);
  await until(() => observation.waits.length === 3);
  observation.waits[2]!.result.resolve({
    ...outcome("idle"),
    turnId: "second",
  } as WaitForFinishResult);
  await until(() => delivery.prompts.length === 2);
  expect(delivery.prompts[1]).toContain("finished");
  delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(() => store.list()).toEqual([]);
});

test.for(["restart", "reporting migration"] as const)(
  "multiple finishes queued for a busy parent survive registration until %s",
  async (action, context) => {
    const parentId = intent.callerAgentId;
    const home = await mkdtemp(join(tmpdir(), "finish-queue-recovery-"));
    homes.push(home);
    async function open() {
      const observation = new Observation();
      const store = createJsonFinishSubscriptionStore(home);
      const dispatched: string[] = [];
      let parentRunning = true;
      let notify: ((agentId: string) => void) | undefined;
      const delivery = createAgentMessageDelivery({
        classifyInbox: async () => "ordinary",
        isRunning: (agentId) => agentId === parentId && parentRunning,
        subscribe(listener) {
          notify = listener;
          return () => {
            notify = undefined;
          };
        },
        dispatch: async (batch) => {
          expect(parentRunning).toBe(false);
          expect(batch.idleOnly).toBe(true);
          expect(batch.admit()).toBe(true);
          dispatched.push(String(batch.prompt));
          return "turn_started";
        },
        onError: () => {},
      });
      context.onTestFinished(() => delivery.close());
      const queued: ReturnType<typeof delivery.enqueue>[] = [];
      const service = createFinishSubscriptions({
        store,
        followups: {
          watches: createJsonFinishSubscriptionStore(home, "watches.json"),
          reports: createJsonFinishSubscriptionStore(home, "reports.json"),
          async dispatch(record, report) {
            const receipt = delivery.enqueue({
              recipientId: record.callerAgentId,
              messageId: report.id,
              source: {
                kind: "agent-notification",
                agentId: record.childAgentId,
                event: "finished",
              },
              prompt: report.prompt,
              subagentInbox: "ordinary",
            });
            queued.push(receipt);
            await receipt.dispatched;
          },
        },
        open: observation.open.bind(observation),
        messages: () => delivery,
        callerIsActive: async () => true,
        serverId: "origin",
        logger: createTestLogger(),
        retryDelayMs: 1,
      });
      services.push(service);
      await service.start();
      return {
        observation,
        store,
        dispatched,
        delivery,
        service,
        queued,
        settleParent() {
          parentRunning = false;
          notify?.(parentId);
        },
      };
    }
    const first = await open();
    const automatic = { ...intent, requireParentOwnership: true, automaticParent: true };
    await first.service.register(automatic);
    await until(() => first.observation.waits.length === 1);
    first.observation.waits[0]!.result.resolve({
      ...outcome("idle"),
      turnId: "first",
      lastMessage: "First turn result",
    });
    await expect.poll(() => first.queued.length).toBe(1);
    expect(first.delivery.hasPending(parentId)).toBe(true);
    await first.service.register(automatic);
    await until(() => first.observation.waits.length === 2);
    first.observation.waits[1]!.result.resolve({
      ...outcome("idle"),
      turnId: "second",
      lastMessage: "Second turn result",
    });
    await expect.poll(() => first.queued.length).toBe(2);
    expect(first.dispatched).toEqual([]);
    const reportIds = first.queued.map(({ messageId }) => messageId);
    const captured = await first.store.list();
    expect(captured.map(({ reportTurnId }) => reportTurnId)).toEqual(["first", "second"]);
    expect(captured.map(({ report }) => report?.id)).toEqual(reportIds);
    if (action === "reporting migration") {
      await first.service.cancelAutomaticParent(intent.childAgentId, parentId);
      await Promise.all(
        first.queued.map(({ dispatched }) =>
          expect(dispatched).rejects.toMatchObject({ name: "AbortError" }),
        ),
      );
      expect(first.delivery.hasPending(parentId)).toBe(false);
      expect(await first.store.list()).toEqual([]);
      first.settleParent();
      await first.delivery.close();
      expect(first.dispatched).toEqual([]);
      return;
    }
    await first.service.close();
    await first.delivery.close();
    expect(first.dispatched).toEqual([]);
    const recovered = await open();
    await expect.poll(() => recovered.queued.map(({ messageId }) => messageId)).toEqual(reportIds);
    expect(recovered.delivery.hasPending(parentId)).toBe(true);
    expect(recovered.dispatched).toEqual([]);
    expect(recovered.observation.waits).toEqual([]);
    recovered.settleParent();
    await expect(
      Promise.all(recovered.queued.map(({ dispatched }) => dispatched)),
    ).resolves.toEqual(["turn_started", "turn_started"]);
    await expect.poll(() => recovered.store.list()).toEqual([]);
    expect(recovered.delivery.hasPending(parentId)).toBe(false);
    expect(recovered.dispatched).toHaveLength(1);
    const reports = parseAgentMessages(recovered.dispatched[0]!);
    expect(reports?.map(({ id }) => id)).toEqual(reportIds);
    expect(reports?.map(({ text }) => text)).toEqual([
      expect.stringContaining("First turn result"),
      expect.stringContaining("Second turn result"),
    ]);
  },
);

test("restores a remote parent subscription and delivers to the owning host", async () => {
  const first = await scenario();
  await first.service.register({
    ...intent,
    callerServerId: "parent-host",
    requireParentOwnership: true,
  });
  await first.service.close();

  const store = createJsonFinishSubscriptionStore(first.home);
  const observation = new Observation();
  const callerIsActive = vi.fn(async () => false);
  const confirmed = Promise.withResolvers<{ deliveryStatus?: "queued" }>();
  const sendMessage = vi
    .fn<() => Promise<{ deliveryStatus?: "queued" }>>()
    .mockResolvedValueOnce({ deliveryStatus: "queued" })
    .mockRejectedValueOnce(new Error("Provider preparation failed"))
    .mockImplementation(() => confirmed.promise);
  const fetchAgent = vi.fn(async () => ({ agent: { archivedAt: null } }));
  const use = vi.fn((_serverId: string, action: (client: DaemonClient) => Promise<unknown>) =>
    action({
      sendMessage,
      fetchAgent,
      getLastServerInfoMessage: () => ({
        features: { agentMessageDispatchConfirmation: true },
      }),
    } as unknown as DaemonClient),
  );
  const restarted = createFinishSubscriptions({
    store,
    serverId: "origin",
    logger: createTestLogger(),
    callerIsActive,
    messages: () => first.delivery,
    hosts: () => ({
      directory: async () => {
        throw new Error("Unexpected host listing");
      },
      use: use as import("../host-operations/index.js").ToolHosts["use"],
    }),
    open: observation.open.bind(observation),
    retryDelayMs: 1,
  });
  services.push(restarted);
  await restarted.start();
  await until(() => observation.waits.length === 1);
  const finished = outcome("idle");
  finished.final!.labels!["paseo.parent-server-id"] = "parent-host";
  finished.final!.updatedAt = "2026-01-01T00:01:00.000Z";
  observation.waits[0]!.result.resolve(finished);
  await expect.poll(() => sendMessage.mock.calls.length).toBe(3);
  expect(await store.list()).toHaveLength(1);
  expect(sendMessage.mock.calls[1]).toEqual(sendMessage.mock.calls[0]);
  expect(sendMessage.mock.calls[2]).toEqual(sendMessage.mock.calls[0]);
  confirmed.resolve({});
  await expect.poll(async () => await store.list()).toEqual([]);
  expect(use).toHaveBeenCalledWith("parent-host", expect.any(Function), expect.any(AbortSignal));
  expect(sendMessage).toHaveBeenNthCalledWith(
    1,
    "parent",
    expect.stringContaining("Partial work saved"),
    {
      messageId: expect.any(String),
      sourceAgentId: "child",
      sourceAgentServerId: "origin",
      sourceAgentReport: {
        reportKind: "finding",
        reportCreatedAt: finished.final!.createdAt,
        reportLastActiveAt: finished.final!.updatedAt,
      },
      activeTurnBehavior: "queue",
      waitForDispatch: true,
    },
  );
  expect(callerIsActive).not.toHaveBeenCalled();
  expect(first.delivery.prompts).toEqual([]);
});

test("stops retrying when the parent host cannot confirm message dispatch", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-capability-"));
  homes.push(home);
  const store = createJsonFinishSubscriptionStore(home);
  const observation = new Observation();
  const sendMessage = vi.fn<() => Promise<{ deliveryStatus?: "queued" }>>().mockRejectedValue(
    Object.assign(new Error("Update the Paseo host to confirm agent message dispatch."), {
      code: "AGENT_MESSAGE_DISPATCH_CONFIRMATION_UNSUPPORTED",
    }),
  );
  const logger = createTestLogger();
  const warn = vi.spyOn(logger, "warn");
  const service = createFinishSubscriptions({
    store,
    serverId: "origin",
    logger,
    callerIsActive: async () => true,
    messages: () => new Delivery(),
    open: observation.open.bind(observation),
    retryDelayMs: 1,
    hosts: () => ({
      directory: async () => {
        throw new Error("Unexpected host listing");
      },
      use: async (_serverId, action) =>
        action({
          fetchAgent: async () => ({ agent: { archivedAt: null } }),
          getLastServerInfoMessage: () => ({
            features: { agentMessageDispatchConfirmation: false },
          }),
          sendMessage,
        } as unknown as DaemonClient),
    }),
  });
  services.push(service);
  await service.start();
  await service.register({ ...intent, callerServerId: "parent-host" });
  await until(() => observation.waits.length === 1);
  const finished = outcome("idle");
  finished.final!.labels!["paseo.parent-server-id"] = "parent-host";
  observation.waits[0]!.result.resolve(finished);
  await expect.poll(() => observation.closed.mock.calls.length).toBe(1);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ callerServerId: "parent-host" }),
    expect.stringContaining("Update the parent host"),
  );
  expect(await store.list()).toHaveLength(1);
});

test("retains intent until parent dispatch acknowledgment, then restart sends nothing", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  first.observation.waits[0]!.result.resolve(outcome());
  await until(() => first.delivery.prompts.length === 1);
  expect(first.delivery.prompts[0]).toContain("was closed");
  expect(first.delivery.prompts[0]).toContain("Partial work saved");
  expect(first.delivery.sources[0]).toMatchObject({ title: "Child task" });
  expect(await first.store.list()).toHaveLength(1);
  first.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await first.store.list()).length).toBe(0);
  await first.service.close();
  const restarted = await scenario(first.home);
  expect(restarted.observation.waits).toHaveLength(0);
});

test.each(["child", " CHILD ", "ABCDEF12-3456-7890-ABCD-EF1234567890", "   "])(
  "omits invalid title %j from notification metadata and body",
  async (title) => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);
    state.observation.waits[0]!.result.resolve(outcome("idle", title));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.sources[0]).not.toHaveProperty("title");
    expect(state.delivery.prompts[0]).toContain("Agent child finished.");
    expect(state.delivery.prompts[0]).not.toContain("(child)");
  },
);

test.each([
  ["finished", "Agent child (A renamed task) finished."],
  ["host unreachable", "Status of child agent child (A renamed task) is unknown."],
] as const)(
  "keeps the %s status line on one line when the title contains whitespace",
  (reason, expected) => {
    const body = formatFinishNotificationBody({
      childAgentId: "child",
      serverId: "remote",
      title: "  A\n  renamed\t task  ",
      reason,
      lastAssistantMessage: null,
    });
    expect(body.split("\n")).toContain(expected);
  },
);

test.each(["finished", "permission-required"] as const)(
  "a one-way human prompt retains a %s report before the first poll",
  async (firstEvent) => {
    const home = await mkdtemp(join(tmpdir(), "finish-followup-"));
    homes.push(home);
    const store = createJsonFinishSubscriptionStore(home);
    const watches = createJsonFinishSubscriptionStore(home, "watches.json");
    const reports = createJsonFinishSubscriptionStore(home, "reports.json");
    const observation = new Observation();
    const reverseAttempt = deferred<void>();
    const service = createFinishSubscriptions({
      store,
      followups: { watches, reports, dispatch: async () => {} },
      callerIsActive: async () => true,
      messages: () => new Delivery(),
      serverId: "origin",
      logger: createTestLogger(),
      open: observation.open.bind(observation),
      retryDelayMs: 1,
      hosts: () => ({
        directory: async () => {
          throw new Error("Unexpected host listing");
        },
        use: async () => {
          reverseAttempt.resolve();
          throw new HostObservationError("removed");
        },
      }),
    });
    services.push(service);
    await service.start();

    const pair = { ...intent, callerServerId: "parent-host" };
    const address = { ...pair, sourceId: "parent-source" };
    const finished = outcome("idle");
    finished.final!.labels!["paseo.parent-server-id"] = pair.callerServerId;
    const registration = await registerParentFinishSubscription({
      agentId: pair.childAgentId,
      serverId: "origin",
      agentManager: { getAgent: () => null, convergeLegacyParentReporting: async () => null },
      agentStorage: {
        get: async (id) => ({
          id,
          provider: "codex",
          cwd: "/tmp",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          labels: finished.final!.labels!,
        }),
      },
      finishSubscriptions: service,
    });
    registration!.accept();
    await until(() => observation.waits.length === 1);
    const first = firstEvent === "finished" ? finished : structuredClone(finished);
    if (firstEvent === "permission-required") {
      first.status = "permission";
      first.final!.pendingPermissions = [{ id: "approval", kind: "tool", name: "Edit", input: {} }];
    }
    observation.waits[0]!.result.resolve(first);
    await reverseAttempt.promise;
    expect(await watches.list()).toEqual([]);
    expect(await reports.list()).toHaveLength(1);

    const result = await service.pullReports(address, [], true, "active");
    expect(result).toMatchObject({
      ownsBinding: true,
      reports: [{ event: firstEvent }],
    });
    if (firstEvent === "permission-required") {
      expect(result.reports[0]!.prompt).toContain('"requestId": "approval"');
      await until(() => observation.waits.length === 2);
      observation.waits[1]!.result.resolve(finished);
      await expect.poll(async () => (await reports.list()).length).toBe(2);
      const followup = await service.pullReports(address, [result.reports[0]!.id], true, "active");
      expect(followup.reports).toMatchObject([
        { event: "finished", prompt: expect.stringContaining("Partial work saved") },
      ]);
    } else {
      expect(result.reports[0]!.prompt).toContain("Partial work saved");
    }
    await expect.poll(() => store.list()).toEqual([]);
    const retired = await service.pullReports(address, [], true, "unrelated");
    expect(retired).toEqual({ ownsBinding: false, reports: [] });
    expect(await watches.list()).toEqual([]);
    expect(await reports.list()).toEqual([]);
  },
);

const remoteDispatchFailures = ["unknown delivery outcome", "recipient rejection"] as const;
test.each(remoteDispatchFailures)("%s preserves undelivered reports", async (mode) => {
  const home = await mkdtemp(join(tmpdir(), "finish-unknown-"));
  homes.push(home);
  const pair = { ...intent, callerServerId: "parent-host" };
  const address = { ...pair, sourceId: "parent-source" };
  const childReports = createJsonFinishSubscriptionStore(home, "child-reports.json");
  const child = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(home, "child-intents.json"),
    followups: {
      watches: createJsonFinishSubscriptionStore(home, "child-watches.json"),
      reports: childReports,
      dispatch: async () => {},
    },
    callerIsActive: async () => true,
    messages: () => new Delivery(),
    serverId: "child-host",
    logger: createTestLogger(),
    open: async () => {
      throw new Error("Unexpected observation");
    },
  });
  services.push(child);
  const undeliveredIds = Array.from({ length: 8 }, (_, index) => `undelivered-${index}`);
  const receipts = new MessageReceipts(join(home, "receipts"));
  const providerAccepted: string[] = [];
  const send = (id: string, loseAcknowledgment = false) =>
    receipts.send({
      agentId: pair.callerAgentId,
      messageId: id,
      request: { prompt: id },
      async send(beforeDispatch) {
        await beforeDispatch();
        providerAccepted.push(id);
        if (loseAcknowledgment) throw new Error("Lost provider acknowledgment");
      },
    });
  if (mode === "unknown delivery outcome") {
    for (const id of undeliveredIds) {
      await expect(send(id, true)).rejects.toThrow("Lost provider acknowledgment");
    }
  }
  await send("already-pushed");
  for (const id of [...undeliveredIds, "delivered", "already-pushed"]) {
    await childReports.put({
      ...pair,
      id,
      report: { id, prompt: id, title: "Child", event: "finished" },
    });
  }
  const client = {
    pullAgentFinishReports: async (
      _childId: string,
      _parentId: string,
      acknowledged: string[],
      observe: boolean,
    ) => {
      const { ownsBinding, reports } = await child.pullReports(
        address,
        acknowledged,
        observe,
        "active",
      );
      return { ownsChild: ownsBinding, reports, error: null };
    },
  } as DaemonClient;
  const parent = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(home, "parent-intents.json"),
    followups: {
      watches: createJsonFinishSubscriptionStore(home, "parent-watches.json"),
      reports: createJsonFinishSubscriptionStore(home, "parent-reports.json"),
      async dispatch(_record, report) {
        if (mode === "recipient rejection" && undeliveredIds.includes(report.id))
          throw new ParentReportRecipientUnavailableError(
            "You can only manage your direct subagents.",
          );
        await send(report.id);
      },
    },
    hosts: () => ({
      directory: async () => ({
        self: { serverId: "parent-host", label: "Parent" },
        hosts: [
          {
            registrationId: "child-registration",
            serverId: "child-host",
            label: "Child",
            source: { id: "owner", key: "child" },
            metadata: {},
            enabled: true,
            status: "online",
            targetDescription: "Child",
            lastOnlineAt: null,
            nextRetryAt: null,
            error: null,
          },
        ],
      }),
      use: async (_id, action) => action(client),
    }),
    callerIsActive: async () => true,
    messages: () => new Delivery(),
    logger: createTestLogger(),
    serverId: "parent-host",
    retryDelayMs: 1,
    open: async () => {
      throw new Error("Unexpected observation");
    },
  });
  services.unshift(parent);
  await parent.start();
  await parent.trackRemoteChild({ ...intent, serverId: "child-host" });
  await expect
    .poll(async () => (await childReports.list()).map(({ id }) => id))
    .toEqual(undeliveredIds);
  const previouslyAccepted = mode === "unknown delivery outcome" ? undeliveredIds : [];
  expect(providerAccepted).toEqual([...previouslyAccepted, "already-pushed", "delivered"]);
});

test("restart coalesces predecessor and queued candidate into one settled notification", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await first.service.register(intent, true);
  expect(await first.store.list()).toHaveLength(2);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  expect(restarted.delivery.prompts).toHaveLength(1);
});

test("rejected queued follow-up preserves the predecessor and its buffered finish", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const pending = await state.service.register(intent, true);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await Promise.resolve();
  expect(state.delivery.prompts).toHaveLength(0);
  await pending.reject();
  await until(() => state.delivery.prompts.length === 1);
  expect(await state.store.list()).toHaveLength(1);
});

test("accepted replacement ignores old idle and stale acknowledgment cannot delete new intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  const next = await state.service.register(intent, true);
  next.accept();
  await until(() => state.observation.waits.length === 2);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(1);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("a rejected candidate releases the preceding observer even if its cleanup write fails", async () => {
  const state = await scenario(undefined, 1);
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const candidate = await state.service.register(intent, true);
  state.observation.waits[0]!.result.resolve(outcome());
  await expect(candidate.reject()).rejects.toThrow("Subscription removal unavailable");
  await until(() => state.delivery.prompts.length === 1);
});

test("shutdown before dispatch acknowledgment leaves intent for recovery", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  await state.service.close();
  state.delivery.acknowledgments[0]!.resolve("steered");
  const restarted = await scenario(state.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
});

test("remote recovery before three failed observations still reports child completion", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, serverId: "remote" });
  await first.service.close();
  const state = await scenario(first.home);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("unreachable"));
  await until(() => state.observation.waits.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toHaveLength(0);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Server: remote");
});

test("archived parent suppresses delivery and removes obsolete intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.archive();
  state.observation.waits[0]!.result.resolve(outcome());
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("permission checkpoint retains intent and completion reports after permission clears", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "permission",
      name: "Write",
      input: { path: "file" },
      kind: "tool",
    } as (typeof result.final.pendingPermissions)[number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("respond_to_permission");
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  state.observation.permission.resolve();
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("coalesced unconditional follow-up survives detachment of a parent-owned creation", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, requireParentOwnership: true });
  await first.service.register(intent, true);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  restarted.observation.waits[0]!.result.resolve(detached);
  await until(() => restarted.delivery.prompts.length === 1);
});

test("retiring automatic observations withdraws a queued notification and preserves explicit watches", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-retire-"));
  homes.push(home);
  const durable = createJsonFinishSubscriptionStore(home);
  const old = { ...intent, id: "automatic-parent:old-watch", requireParentOwnership: true };
  const unrelated = { ...old, id: "other-watch", childAgentId: "other-child" };
  const formerParent = {
    ...old,
    id: "automatic-parent:other-parent",
    callerAgentId: "other-parent",
  };
  const remoteChild = { ...old, id: "automatic-parent:remote-child", serverId: "other-host" };
  await durable.put(old);
  const firstDispatch = Promise.withResolvers<void>();
  const queue = createAgentMessageDelivery({
    schedule: () => () => {},
    dispatch: async () => {
      firstDispatch.resolve();
      return "turn_started";
    },
    onError: vi.fn(),
  });
  const observation = new Observation();
  let failRemoval = true;
  const service = createFinishSubscriptions({
    store: {
      ...durable,
      remove: async (id) => {
        if (failRemoval && id === old.id) throw new Error("Cannot remove old watch");
        await durable.remove(id);
      },
    },
    messages: () => queue,
    open: observation.open.bind(observation),
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
  });
  services.push(service);
  await service.start();
  try {
    await until(() => observation.waits.length === 1);
    observation.waits[0]!.result.resolve(outcome("idle"));
    await until(() => queue.hasPending(intent.callerAgentId));
    const explicit = await service.register({ ...intent, requireParentOwnership: true }, true);
    await service.register({ ...unrelated, automaticParent: true }, true);
    await durable.put(formerParent);
    await durable.put(remoteChild);

    await expect(
      service.cancelAutomaticParent(intent.childAgentId, intent.callerAgentId),
    ).rejects.toThrow("Cannot remove old watch");
    expect(queue.hasPending(intent.callerAgentId)).toBe(false);
    expect(observation.waits[0]!.signal.aborted).toBe(true);

    failRemoval = false;
    await service.cancelAutomaticParent(intent.childAgentId, intent.callerAgentId);
    const saved = await durable.list();
    expect(saved).toEqual([
      expect.objectContaining(intent),
      expect.objectContaining({ childAgentId: unrelated.childAgentId }),
      formerParent,
      remoteChild,
    ]);
    expect(saved.some(({ id }) => id === old.id)).toBe(false);

    explicit.accept();
    await until(() => observation.waits.length === 2);
    observation.waits[1]!.result.resolve(outcome("idle"));
    await until(() => queue.hasPending(intent.callerAgentId));
    await queue.close();
    await firstDispatch.promise;
  } finally {
    await service.close();
    await queue.close();
  }
});

test("retiring automatic observations keeps a restored watch with no recorded source", async () => {
  const first = await scenario();
  const legacy = { ...intent, id: "legacy-watch", requireParentOwnership: true };
  await first.store.put(legacy);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  await restarted.service.cancelAutomaticParent(intent.childAgentId, intent.callerAgentId);
  expect(await restarted.store.list()).toEqual([legacy]);
  restarted.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => restarted.delivery.prompts.length === 1);
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => await restarted.store.list()).toEqual([]);
});

test.each([false, true])(
  "an accepted automatic replacement carries forward a requested observation (pending: %s)",
  async (pending) => {
    const state = await scenario();
    const owned = { ...intent, requireParentOwnership: true };
    const registration = await state.service.register(owned, pending);
    const requested = (await state.store.list())[0]!;
    if (!pending) await until(() => state.observation.waits.length === 1);
    await state.service.register({ ...owned, automaticParent: true });
    registration.accept();
    await state.service.cancelAutomaticParent(intent.childAgentId, intent.callerAgentId);
    expect(await state.store.list()).toEqual([requested]);
    await until(() => state.observation.waits.some(({ signal }) => !signal.aborted));
    const current = state.observation.waits.find(({ signal }) => !signal.aborted)!;
    current.result.resolve(outcome("idle"));
    await until(() => state.delivery.prompts.length === 1);
    state.delivery.acknowledgments[0]!.resolve("steered");
    await expect.poll(async () => await state.store.list()).toEqual([]);
  },
);

test("reporting migration prevents an automatic registration that is writing to disk", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-retire-concurrent-"));
  homes.push(home);
  const durable = createJsonFinishSubscriptionStore(home);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const observation = new Observation();
  let explicit = false;
  const service = createFinishSubscriptions({
    store: {
      ...durable,
      put: async (record) => {
        entered.resolve();
        await release.promise;
        await durable.put(record);
      },
    },
    messages: () => new Delivery(),
    open: observation.open.bind(observation),
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
  });
  services.push(service);
  await service.start();
  const registration = service.register({
    ...intent,
    requireParentOwnership: true,
    automaticParent: true,
    canRegister: () => !explicit,
  });
  await entered.promise;
  explicit = true;
  const retired = service.cancelAutomaticParent(intent.childAgentId, intent.callerAgentId);
  release.resolve();
  (await registration).accept();
  await retired;
  expect(observation.openedSignals).toHaveLength(0);
  expect(await durable.list()).toEqual([]);
  expect(service.hasPendingForCaller(intent.callerAgentId)).toBe(false);
});

test.each([{}, { "paseo.parent-agent-id": "new-parent" }])(
  "a child reassigned to %j suppresses a parent-owned subscription",
  async (labels) => {
    const state = await scenario();
    await state.service.register({ ...intent, requireParentOwnership: true });
    await until(() => state.observation.waits.length === 1);
    const finished = outcome();
    finished.final!.labels = labels;
    state.observation.waits[0]!.result.resolve(finished);
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
    expect(state.delivery.prompts).toHaveLength(0);
  },
);

test("dispatch failure retains intent and retries the ordinary finish notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.reject(new Error("Provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("error and missing-child notifications never claim successful completion", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("error"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("errored");
  await state.service.register({ ...intent, childAgentId: "missing-child" });
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve({
    status: "error",
    final: null,
    error: "Agent not found: missing-child",
    lastMessage: null,
  });
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("is unavailable");
  expect(state.delivery.prompts[1]).not.toContain("finished");
});

test("finish notification limits a long last response and points to activity for the remainder", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("idle");
  result.lastMessage = "x".repeat(4100);
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("x".repeat(4000));
  expect(state.delivery.prompts[0]).not.toContain("x".repeat(4001));
  expect(state.delivery.prompts[0]).toContain("get_agent_activity");
});

test("three failed remote observations consume intent only after unavailable-notification acknowledgment", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 3; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain(
    "Could not observe child agent child on host remote after three failed attempts.",
  );
  expect(state.delivery.prompts[0]).toContain("Status of child agent child is unknown.");
  expect(state.delivery.prompts[0]).not.toContain("finished.");
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(3);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  await state.service.close();
  const restarted = await scenario(state.home);
  expect(restarted.observation.waits).toEqual([]);
  expect(restarted.delivery.prompts).toEqual([]);
});

test("connecting does not spend the remote failure budget and recovery before three failures still completes", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 4; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("connecting"));
  }
  for (let attempt = 4; attempt < 6; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.observation.waits.length === 7);
  expect(state.delivery.prompts).toEqual([]);
  state.observation.waits[6]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("finished.");
});

test("removed-host notice retries parent dispatch without observing again or deleting unacknowledged intent", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("removed"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Host remote was removed or is unavailable.");
  expect(state.delivery.prompts[0]).toContain("Status of child agent child is unknown.");
  state.delivery.acknowledgments[0]!.reject(new Error("Parent provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toBe(state.delivery.prompts[0]);
  expect(state.observation.waits).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("failed removal after dispatch acknowledgment retries only storage, preserving the accepted outcome", async () => {
  const state = await scenario(undefined, 2, 1000);
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, { timeout: 10000 }).toBe(0);
  expect(state.delivery.prompts).toHaveLength(1);
  expect(state.delivery.prompts[0]).toContain("finished.");
  expect(state.observation.waits).toHaveLength(1);
});

test("shutdown during observation setup owns rejection of the already-canceled next result", async () => {
  const state = await scenario();
  const opening = deferred<void>();
  state.observation.opening = opening.promise;
  await state.service.register(intent);
  await until(() => state.observation.openedSignals.length === 1);
  const closing = state.service.close();
  await until(() => state.observation.openedSignals[0]!.aborted);
  opening.resolve();
  await closing;
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toEqual([]);
});

test("remote finish intent protects its caller through registration, observation and delivery", async () => {
  const s = await scenario();
  let time = 61 * 60_000;
  let collected = false;
  const runtime = {
    identity: {},
    agentId: "parent",
    parentAgentId: undefined,
    provider: "test",
    sessionId: "parent",
    lastActivityAt: 0,
    isEligible: () => !collected,
    closeIfEligible: async (revalidate: () => boolean) => {
      if (!revalidate()) return false;
      collected = true;
      return true;
    },
  };
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger: createTestLogger(),
    now: () => time,
    runtimes: () => (collected ? [] : [runtime]),
    isProtected: (agentId) => s.service.hasPendingForCaller(agentId),
    schedule: () => () => {},
  });
  const savedPut = s.store.put.bind(s.store);
  const writing = deferred<void>();
  s.store.put = async (record) => {
    await writing.promise;
    await savedPut(record);
  };
  const registration = s.service.register({ ...intent, serverId: "remote" }, true);
  const protectedDuringRegistration = s.service.hasPendingForCaller?.("parent") ?? false;
  writing.resolve();
  const accepted = await registration;
  expect(protectedDuringRegistration).toBe(true);
  expect((await cleanup.sweep()).collected).toEqual([]);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  accepted.accept();
  await until(() => s.observation.waits.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.observation.waits[0]!.result.resolve(outcome());
  await until(() => s.delivery.prompts.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => !s.service.hasPendingForCaller("parent"));
  expect(await s.store.list()).toEqual([]);
  time = 62 * 60_000;
  expect((await cleanup.sweep()).collected).toEqual([]);
  time = 122 * 60_000;
  expect((await cleanup.sweep()).collected).toHaveLength(1);
  await cleanup.close();
});

test("finish recovery protects callers before durable intent has loaded", async () => {
  const s = await scenario();
  await s.service.register({ ...intent, serverId: "remote" });
  await s.service.close();
  const loading = deferred<void>();
  const recovered = createFinishSubscriptions({
    store: {
      ...s.store,
      list: async () => {
        await loading.promise;
        return s.store.list();
      },
    },
    messages: () => s.delivery,
    open: s.observation.open.bind(s.observation),
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
  });
  services.push(recovered);
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  const starting = recovered.start();
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  loading.resolve();
  await starting;
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  expect(recovered.hasPendingForCaller("unrelated")).toBe(false);
});

test("an undispatched follow-up does not block the running child's permission notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  await state.service.register(intent, true);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "approval",
      provider: "codex",
      name: "Bash",
      kind: "tool",
      input: { command: "run tests" },
    } as NonNullable<typeof result.final>["pendingPermissions"][number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("needs permission");
  expect(state.delivery.prompts[0]).toContain("approval");
  expect(await state.store.list()).toHaveLength(2);
});

test("explicit reports survive a restart and an unacknowledged pull without reaching old readers", async () => {
  const home = await mkdtemp(join(tmpdir(), "parent-report-recovery-"));
  homes.push(home);
  const open = () => {
    const service = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(home),
      followups: {
        watches: createJsonFinishSubscriptionStore(home, "watches.json"),
        reports: createJsonFinishSubscriptionStore(home, "reports.json"),
        dispatch: async () => {
          throw new Error("The parent host owns dispatch");
        },
      },
      messages: () => new Delivery(),
      open: new Observation().open,
      callerIsActive: async () => true,
      serverId: "child-host",
      logger: createTestLogger(),
    });
    services.push(service);
    return service;
  };
  const first = open();
  await first.start();
  const pair = { childAgentId: "child", callerAgentId: "parent", callerServerId: "parent-host" };
  const address = { ...pair, sourceId: "parent-source" };
  const reportId = await first.queueParentReport(pair, {
    status: "blocked",
    title: "Review",
    summary: "Which API?",
  });
  await first.close();
  const restarted = open();
  await restarted.start();
  expect(await restarted.pullReports(address, [], true, "active")).toEqual({
    ownsBinding: true,
    reports: [],
  });
  const expected = {
    ownsBinding: true,
    reports: [
      expect.objectContaining({
        id: reportId,
        parentReportStatus: "blocked",
        prompt: "Report to parent (blocked):\n\nWhich API?",
      }),
    ],
  };
  expect(await restarted.pullReports(address, [], true, "active", true)).toEqual(expected);
  expect(
    await restarted.pullReports(
      { ...address, sourceId: "another-source" },
      [reportId],
      true,
      "active",
      true,
    ),
  ).toEqual({ ownsBinding: false, reports: [] });
  expect(await restarted.pullReports(address, [], true, "active", true)).toEqual(expected);
  expect(await restarted.pullReports(address, [reportId], true, "active", true)).toEqual({
    ownsBinding: true,
    reports: [],
  });
  expect(await restarted.pullReports(address, [], true, "active", true)).toEqual({
    ownsBinding: true,
    reports: [],
  });
});

test.for([
  { blockerCategory: "redline" as const, summary: "The operation crosses a safety boundary." },
  {
    blockerCategory: undefined,
    summary: "Production release.\nStatus: blocked for review.\nPO sign-off pending.",
  },
  {
    blockerCategory: undefined,
    summary: "TS2307: Cannot find module 'missing'; please approve restarting\nproduction.",
  },
])(
  "recovers an undelivered root-only redline after restart ($blockerCategory)",
  async ({ blockerCategory, summary }) => {
    const home = await mkdtemp(join(tmpdir(), "parent-report-recovery-"));
    homes.push(home);
    const persisted = createJsonFinishSubscriptionStore(home, "reports.json");
    const open = () => {
      const service = createFinishSubscriptions({
        store: createJsonFinishSubscriptionStore(home),
        followups: {
          watches: createJsonFinishSubscriptionStore(home, "watches.json"),
          reports: createJsonFinishSubscriptionStore(home, "reports.json"),
          dispatch: async () => {
            throw new Error("The parent host owns dispatch");
          },
        },
        messages: () => new Delivery(),
        open: new Observation().open,
        callerIsActive: async () => true,
        serverId: "child-host",
        logger: createTestLogger(),
      });
      services.push(service);
      return service;
    };
    const first = open();
    await first.start();
    const pair = { childAgentId: "child", callerAgentId: "parent", callerServerId: "parent-host" };
    const address = { ...pair, sourceId: "parent-source" };
    const input = {
      status: "blocked",
      blockerCategory,
      title: "Review",
      summary,
      rootMessageId: "root-1",
    } as const;
    const id = randomUUID();
    await persisted.put({
      ...pair,
      id,
      rootMessageId: input.rootMessageId,
      report: {
        id,
        event: "finished",
        parentReportStatus: input.status,
        blockerCategory: input.blockerCategory,
        title: input.title,
        prompt: `Report to parent (blocked):\n\n${input.summary}`,
      },
    });
    await first.close();
    const restarted = open();
    await restarted.start();
    expect(await restarted.pullReports(address, [], true, "active")).toEqual({
      ownsBinding: true,
      reports: [],
    });
    const { reports } = await restarted.pullReports(address, [], true, "active", true);
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(decodeParentReportIdentity(report.id)).toMatchObject({
      id,
      rootMessageId: input.rootMessageId,
    });
    expect(report.prompt).toBe(
      `Report to parent (blocked):\n\n${blockerCategory ? "Approval required.\n\n" : ""}${summary}`,
    );
    expect(await restarted.readConfirmedParentReport(pair, report.id)).toEqual(report);
    expect(
      await restarted.pullReports(
        { ...address, sourceId: "another-source" },
        [report.id],
        true,
        "active",
        true,
      ),
    ).toEqual({ ownsBinding: false, reports: [] });
    expect(await restarted.pullReports(address, [report.id], true, "unrelated", true)).toEqual({
      ownsBinding: false,
      reports: [],
    });
    expect(await restarted.pullReports(address, [], true, "active", true)).toEqual({
      ownsBinding: true,
      reports,
    });
    expect(await restarted.pullReports(address, [report.id], false, "archived", true)).toEqual({
      ownsBinding: false,
      reports: [],
    });
    expect(await restarted.readConfirmedParentReport(pair, report.id)).toBeUndefined();
  },
);

test.each<{
  event?: AgentFinishReport["event"];
  status: AgentFinishReport["parentReportStatus"];
  category?: AgentFinishReport["blockerCategory"];
  summary: string;
  expected: boolean;
}>([
  {
    status: "blocked",
    summary: "Build failed: Cannot find package '@test/build-helper'.",
    expected: true,
  },
  {
    status: "blocked",
    summary: "Approval required.\n\nReview the planned change.",
    expected: true,
  },
  {
    status: "blocked",
    category: "technical",
    summary: "The production release finished yesterday. The dependency install failed.",
    expected: false,
  },
  {
    status: "blocked",
    category: "technical",
    summary: "Production release.\nStatus: blocked for review.\nPO sign-off pending.",
    expected: false,
  },
  {
    status: "blocked",
    category: "technical",
    summary: "Build failed. We need explicit human approval before continuing.",
    expected: false,
  },
  {
    event: "permission-required",
    status: "blocked",
    category: "technical",
    summary: "Build failed. We need explicit human approval before continuing.",
    expected: false,
  },
  {
    status: "blocked",
    category: "clarification",
    summary: "Please approve the button label for the production status page.",
    expected: false,
  },
  {
    status: "blocked",
    category: "technical",
    summary: "The next step is to restart the production API.",
    expected: false,
  },
  {
    status: "blocked",
    category: "redline",
    summary: "Dependency install failed.",
    expected: true,
  },
  {
    status: "completed",
    summary: "The production release already received approval.\nPreviously:\nPO sign-off pending.",
    expected: false,
  },
])("routes only applicable finished reports for human approval ($summary)", (example) => {
  expect(
    isFinishReportRedline({
      id: "report",
      event: example.event ?? "finished",
      parentReportStatus: example.status,
      blockerCategory: example.category,
      prompt: `Report to parent (${example.status}):\n\n${example.summary}`,
    }),
  ).toBe(example.expected);
});

test("reassigning a child retains its unacknowledged task redline and original pull binding", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-reassigned-redline-"));
  homes.push(home);
  const pair = { ...intent, callerServerId: "parent-host" };
  const address = { ...pair, sourceId: "parent-source" };
  async function open() {
    const reports = createJsonFinishSubscriptionStore(home, "reports.json");
    const watches = createJsonFinishSubscriptionStore(home, "watches.json");
    const service = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(home),
      followups: { watches, reports, dispatch: async () => {} },
      callerIsActive: async () => true,
      messages: () => new Delivery(),
      serverId: "child-host",
      logger: createTestLogger(),
      open: new Observation().open,
    });
    services.push(service);
    await service.start();
    return { service, reports, watches };
  }

  const first = await open();
  expect(await first.service.pullReports(address, [], true, "active", true)).toEqual({
    ownsBinding: true,
    reports: [],
  });
  const id = await first.service.queueParentReport(pair, {
    status: "blocked",
    blockerCategory: "redline",
    summary: "Waiting for approval to resume the original task.",
    turnId: "turn-1",
    taskId: "task-1",
    rootMessageId: "root-1",
  });
  const ordinaryId = await first.service.queueParentReport(pair, {
    status: "completed",
    summary: "Ordinary report.",
  });
  const originalRedline = (await first.reports.list()).find((record) => record.id === id)!;
  const originalBinding = (await first.watches.list())[0]!;
  const remoteId = encodeParentReportIdentity(id, [], "turn-1", {
    taskId: "task-1",
    rootMessageId: "root-1",
  });
  expect(await first.service.pullReports(address, [], true, "active", true)).toEqual({
    ownsBinding: true,
    reports: [
      {
        ...originalRedline.report,
        id: remoteId,
        prompt:
          "Report to parent (blocked):\n\nApproval required.\n\nWaiting for approval to resume the original task.",
      },
      expect.objectContaining({ id: ordinaryId }),
    ],
  });
  expect(await first.service.pullReports(address, [remoteId], true, "unrelated", true)).toEqual({
    ownsBinding: false,
    reports: [],
  });
  await first.service.close();

  const restarted = await open();
  expect(await restarted.reports.list()).toEqual([originalRedline]);
  expect(await restarted.watches.list()).toEqual([originalBinding]);
  const replacement = {
    ...address,
    callerAgentId: "new-parent",
    callerServerId: "new-parent-host",
    sourceId: "new-parent-source",
  };
  expect(
    await restarted.service.pullReports(replacement, [remoteId], true, "active", true),
  ).toEqual({
    ownsBinding: true,
    reports: [],
  });
  expect(await restarted.service.pullReports(address, [], true, "unrelated", true)).toEqual({
    ownsBinding: false,
    reports: [],
  });
  expect(
    await restarted.service.pullReports(
      { ...address, sourceId: replacement.sourceId },
      [remoteId],
      true,
      "active",
      true,
    ),
  ).toEqual({ ownsBinding: false, reports: [] });
  expect(await restarted.reports.list()).toEqual([originalRedline]);
  expect(await restarted.service.pullReports(address, [], false, "archived", true)).toMatchObject({
    ownsBinding: true,
    reports: [{ id: remoteId }],
  });
  expect(await restarted.service.pullReports(address, [remoteId], false, "archived", true)).toEqual(
    {
      ownsBinding: false,
      reports: [],
    },
  );
  expect(await restarted.reports.list()).toEqual([]);
  expect(await restarted.watches.list()).toEqual([
    expect.objectContaining({
      childAgentId: replacement.childAgentId,
      callerAgentId: replacement.callerAgentId,
      callerServerId: replacement.callerServerId,
      pullSourceId: replacement.sourceId,
    }),
  ]);
});

test("push and pull confirm the same report while its push is still pending", async () => {
  const home = await mkdtemp(join(tmpdir(), "parent-report-identity-"));
  homes.push(home);
  const pushed = deferred<string>();
  const pair = { ...intent, callerServerId: "parent-host" };
  const address = { ...pair, sourceId: "parent-source" };
  const client = {
    async pushAgentFinishReport(_child: string, _parent: string, report: { id: string }) {
      pushed.resolve(report.id);
      return await new Promise<never>(() => {});
    },
  } as DaemonClient;
  const service = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(home),
    followups: {
      watches: createJsonFinishSubscriptionStore(home, "watches.json"),
      reports: createJsonFinishSubscriptionStore(home, "reports.json"),
      dispatch: async () => {},
    },
    hosts: () => ({
      directory: async () => {
        throw new Error("Unexpected host listing");
      },
      use: async (_id, action) => action(client),
    }),
    serverId: "child-host",
    callerIsActive: async () => true,
    messages: () => new Delivery(),
    open: new Observation().open,
    logger: createTestLogger(),
  });
  services.push(service);
  await service.start();
  const id = await service.queueParentReport(pair, {
    status: "completed",
    title: "Child",
    summary: "Ready",
    turnId: "turn-1",
    taskId: "task-1",
    rootMessageId: "root-1",
  });
  const pushedId = await pushed.promise;
  expect(decodeParentReportIdentity(pushedId)).toEqual({
    id,
    turnId: "turn-1",
    finishedIds: [],
    taskId: "task-1",
    rootMessageId: "root-1",
  });
  const pulled = await service.pullReports(address, [], true, "active", true);
  expect(pulled.reports).toMatchObject([{ id: pushedId }]);
  expect(await service.confirmParentReport(pair, pushedId)).toBe(true);
  expect(await service.confirmParentReport({ ...pair, childAgentId: "other" }, pushedId)).toBe(
    false,
  );
  expect(await service.pullReports(address, [pushedId], true, "archived", true)).toEqual({
    ownsBinding: false,
    reports: [],
  });
  expect(await service.confirmParentReport(pair, pushedId)).toBe(false);
});

test.for([undefined, "task-1"] as const)(
  "a retried redline push matches pull and confirmation ($0)",
  async (taskId) => {
    const home = await mkdtemp(join(tmpdir(), "parent-report-identity-"));
    homes.push(home);
    const pushed = deferred<AgentExplicitFinishReport>();
    const sends: AgentExplicitFinishReport[] = [];
    const pair = { ...intent, callerServerId: "parent-host" };
    const address = { ...pair, sourceId: "parent-source" };
    const client = {
      async pushAgentFinishReport(
        _child: string,
        _parent: string,
        report: AgentExplicitFinishReport,
      ) {
        sends.push(report);
        if (sends.length === 1) throw new Error("Transient loss before acknowledgment");
        pushed.resolve(report);
        return await new Promise<never>(() => {});
      },
    } as DaemonClient;
    const persisted = createJsonFinishSubscriptionStore(home, "reports.json");
    const service = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(home),
      followups: {
        watches: createJsonFinishSubscriptionStore(home, "watches.json"),
        reports: persisted,
        dispatch: async () => {},
      },
      hosts: () => ({
        directory: async () => {
          throw new Error("Unexpected host listing");
        },
        use: async (_id, action) => action(client),
      }),
      serverId: "child-host",
      callerIsActive: async () => true,
      messages: () => new Delivery(),
      open: new Observation().open,
      logger: createTestLogger(),
      retryDelayMs: 1,
    });
    services.push(service);
    await service.start();
    const id = await service.queueParentReport(pair, {
      status: "blocked",
      blockerCategory: "redline",
      escalateToParent: true,
      title: "Child",
      summary: taskId ? "Approval required.\n\nCannot proceed." : "Cannot proceed.",
      turnId: "turn-1",
      taskId,
      rootMessageId: taskId ? "root-1" : undefined,
    });
    const report = await pushed.promise;
    expect(await persisted.list()).toMatchObject([
      { id, ...pair, ...(taskId ? { taskId } : {}), report: { blockerCategory: "redline" } },
    ]);
    const pushedId = report.id;
    expect(sends).toEqual([report, report]);
    expect(report).toMatchObject({
      blockerCategory: "redline",
      prompt: "Report to parent (blocked):\n\nApproval required.\n\nCannot proceed.",
    });
    const legacy = AgentExplicitFinishReportSchema.omit({ blockerCategory: true }).parse(report);
    expect(legacy).not.toHaveProperty("blockerCategory");
    expect(legacy).toMatchObject({
      id: pushedId,
      parentReportStatus: "blocked",
      prompt: report.prompt,
      escalateToParent: true,
    });
    expect(decodeParentReportIdentity(pushedId)).toEqual({
      id,
      turnId: "turn-1",
      finishedIds: [],
      taskId,
      rootMessageId: taskId ? "root-1" : undefined,
    });
    const pulled = await service.pullReports(address, [], true, "active", true);
    expect(pulled.reports).toEqual([report]);
    expect(await service.readConfirmedParentReport(pair, pushedId)).toEqual(report);
    expect(await service.confirmParentReport(pair, id)).toBe(false);
    expect(await service.confirmParentReport({ ...pair, childAgentId: "other" }, pushedId)).toBe(
      false,
    );
    expect(await service.pullReports(address, [pushedId], true, "archived", true)).toEqual({
      ownsBinding: false,
      reports: [],
    });
    expect(await service.confirmParentReport(pair, pushedId)).toBe(false);
    expect(await persisted.list()).toEqual([]);
    expect(await service.pullReports(address, [], false, "archived", true)).toEqual({
      ownsBinding: false,
      reports: [],
    });
  },
);

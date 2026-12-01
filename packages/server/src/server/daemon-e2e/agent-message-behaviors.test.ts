import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  PARENT_AGENT_ID_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { asInternals } from "../test-utils/class-mocks.js";
import { OpenCodeBridge } from "../agent/providers/opencode/bridge.js";
import { OpenCodeV2AgentClient } from "../agent/providers/opencode/v2/agent.js";
import { V2Harness } from "../agent/providers/opencode/test-utils/v2-harness.js";
import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
import { FakePi } from "../agent/providers/pi/test-utils/fake-pi.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

/** A recipient whose first turn keeps running until the test ends it. Its provider can steer. */
async function createWorkingRecipient(options: { olderClient?: boolean; empty?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-message-behaviors-"));
  const runtime = new V2Harness();
  const pi = new FakePi();
  const piClient = new PiRpcAgentClient({ logger: createTestLogger(), runtime: pi });
  piClient.isAvailable = async () => true;
  runtime.autoComplete = false;
  runtime.api.model.list = async () => ({ location: runtime.info.location, data: [] });
  runtime.api.provider.list = async () => ({
    location: runtime.info.location,
    data: [{ id: "test", name: "Test", activation: "enabled", package: "test" }],
  });
  // A steer is admitted to the running execution, rather than starting another one.
  runtime.prompt = async (input) => {
    runtime.prompts.push(input.text);
    if (runtime.prompts.length === 1) runtime.startExecution();
  };
  // The daemon always runs the bridge, which gives OpenCode agents their Paseo tools.
  const bridge = new OpenCodeBridge({
    paseoHome: path.join(root, "bridge"),
    logger: createTestLogger(),
  });
  await bridge.start();
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      ...createTestAgentClients(),
      opencode: new OpenCodeV2AgentClient({
        logger: createTestLogger(),
        runtime: runtime.runtime,
        bridge,
      }),
      pi: piClient,
    },
    paseoHomeRoot: path.join(root, "daemon"),
    staticDir: path.join(root, "static"),
    cleanup: false,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    // An older CLI or connected host does not advertise the capability.
    ...(options.olderClient
      ? { capabilities: { [CLIENT_CAPS.agentActiveTurnBehaviors]: false } }
      : {}),
  });
  const close = async () => {
    await client.close();
    await daemon.close();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const recipient = await client.createAgent({
      provider: "opencode",
      cwd: root,
      ...(options.empty ? {} : { title: "Worker" }),
    });
    const sender = await client.createAgent({ provider: "claude", cwd: root });
    if (!options.empty) {
      await client.sendMessage(recipient.id, "Long work", { messageId: "ordinary-first-turn" });
      await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "running");
    }
    return {
      client,
      runtime,
      pi,
      recipient,
      sender,
      port: daemon.port,
      manager: daemon.daemon.agentManager,
      storage: daemon.daemon.agentStorage,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test("an agent's message without a behavior waits for the running turn and says how to deliver it now", async () => {
  const { client, runtime, recipient, sender, close } = await createWorkingRecipient();
  try {
    const receipt = await client.sendAgentMessage(recipient.id, "Report when done", {
      sourceAgentId: sender.id,
    });
    expect(receipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    expect(receipt.guidance).toContain("Queued, not delivered yet.");
    expect(receipt.guidance).toContain('"steer" (it joins the running turn)');
    expect(runtime.prompts).toHaveLength(1);

    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(2);
    expect(runtime.prompts[1]).toContain("Report when done");
  } finally {
    await close();
  }
});

test("an agent's steer joins the running turn at once", async () => {
  const { client, runtime, recipient, sender, close } = await createWorkingRecipient();
  try {
    const receipt = await client.sendAgentMessage(recipient.id, "Use the other API", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "steer",
    });
    expect(receipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "steer" });
    expect(receipt.guidance).toBe(
      "Steering the running turn. The agent reads your message at its next step and keeps working.",
    );
    await expect.poll(() => runtime.prompts.length).toBe(2);
    expect(runtime.prompts[1]).toContain("Use the other API");
  } finally {
    await close();
  }
});

test("an older client's agent steer still waits for the running turn to end", async () => {
  const { client, runtime, recipient, sender, close } = await createWorkingRecipient({
    olderClient: true,
  });
  try {
    // Older CLIs and connected hosts send steer for every default agent send.
    const receipt = await client.sendAgentMessage(recipient.id, "Report when done", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "steer",
    });
    expect(receipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    expect(runtime.prompts).toHaveLength(1);
    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(2);
  } finally {
    await close();
  }
});

test("idle-only sends reject busy and archived recipients without interrupting or reopening them", async () => {
  const { client, runtime, recipient, close } = await createWorkingRecipient();
  try {
    let interrupts = 0;
    const originalInterrupt = runtime.interrupt;
    runtime.interrupt = async (...args) => {
      interrupts++;
      return originalInterrupt(...args);
    };
    const options = { idleOnly: true, messageId: "retry-when-idle" } as const;
    await expect(client.sendAgentMessage(recipient.id, "Summarize", options)).rejects.toMatchObject(
      {
        code: "AGENT_MESSAGE_NOT_IDLE",
      },
    );
    expect(runtime.active).toBe(true);
    expect(runtime.prompts).toHaveLength(1);
    expect(interrupts).toBe(0);

    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
    // A refused attempt with the same message ID did not create a receipt or queue entry.
    runtime.prompt = async (input) => {
      runtime.prompts.push(input.text);
      runtime.startExecution();
    };
    await expect(client.sendAgentMessage(recipient.id, "Summarize", options)).resolves.toEqual({});
    expect(runtime.prompts).toHaveLength(2);
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");

    const { archivedAt } = await client.archiveAgent(recipient.id);
    await expect(
      client.sendAgentMessage(recipient.id, "Summarize", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });
    expect((await client.fetchAgent({ agentId: recipient.id }))?.agent?.archivedAt).toBe(
      archivedAt,
    );
    expect(runtime.prompts).toHaveLength(2);
    expect(interrupts).toBe(0);
  } finally {
    await close();
  }
});

test("idle-only sends can start a turn without a provider idle-only capability", async () => {
  const heldTurn = Promise.withResolvers<void>();
  const submitted = vi.fn();
  const interrupted = vi.fn();
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      ...createTestAgentClients(),
      claude: createTestAgentClient("claude", {
        onStartTurn: submitted,
        onInterrupt: interrupted,
        beforeTurnComplete: () => heldTurn.promise,
      }),
    },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const recipient = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
    const session = daemon.daemon.agentManager.getAgent(recipient.id)?.session;
    expect(session?.capabilities).toMatchObject({ supportsStreaming: true });
    expect(session?.capabilities.supportsIdleOnlyPrompt).toBeUndefined();

    await expect(
      client.sendAgentMessage(recipient.id, "Summarize", { idleOnly: true }),
    ).resolves.toEqual({});
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "running");
    await expect(
      client.sendAgentMessage(recipient.id, "Do not interrupt", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });
    expect(submitted).toHaveBeenCalledExactlyOnceWith(
      "Summarize",
      expect.anything(),
      expect.objectContaining({ idleOnly: true }),
    );
    expect(interrupted).not.toHaveBeenCalled();
    heldTurn.resolve();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
  } finally {
    heldTurn.resolve();
    await client.close();
    await daemon.close();
  }
});

test("idle-only sends leave pending permissions untouched even if the recipient is idle", async () => {
  const { client, runtime, recipient, close } = await createWorkingRecipient();
  try {
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
    const permission = {
      id: "approval",
      sessionID: runtime.info.id,
      action: "shell",
      resources: ["read approval test"],
    };
    let replies = 0;
    runtime.api.permission.list = async () => [permission];
    runtime.api.permission.reply = async () => {
      replies++;
    };
    runtime.push({ id: "asked", created: 3, type: "permission.asked", data: permission });
    await client.waitForAgentUpsert(
      recipient.id,
      (agent) => agent.status === "idle" && agent.pendingPermissions.length === 1,
      4000,
    );

    await expect(
      client.sendAgentMessage(recipient.id, "Summarize", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });
    expect(
      (await client.fetchAgent({ agentId: recipient.id }))?.agent?.pendingPermissions,
    ).toHaveLength(1);
    expect(replies).toBe(0);
    expect(runtime.prompts).toHaveLength(1);
  } finally {
    await close();
  }
});

test("idle-only sends reserve one foreground turn and replay its receipt while busy", async () => {
  const { client, runtime, recipient, port, close } = await createWorkingRecipient();
  const competitor = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws` });
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  try {
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
    await competitor.connect();
    let reachedProvider!: () => void;
    const providerEntered = new Promise<void>((resolve) => {
      reachedProvider = resolve;
    });
    runtime.prompt = async (input) => {
      runtime.prompts.push(input.text);
      reachedProvider();
      await providerGate;
      runtime.startExecution();
    };
    const options = { idleOnly: true, messageId: "summary-once" } as const;
    let accepted = false;
    const sending = client.sendAgentMessage(recipient.id, "Summarize", options).then((receipt) => {
      accepted = true;
      return receipt;
    });
    void sending.catch(() => undefined);
    await Promise.race([providerEntered, sending]);
    expect(accepted).toBe(false);
    await expect(
      competitor.sendAgentMessage(recipient.id, "Second message", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });

    const replay = competitor.sendAgentMessage(recipient.id, "Summarize", options);
    void replay.catch(() => undefined);
    releaseProvider();
    await expect(sending).resolves.toEqual({});
    await expect(replay).resolves.toEqual({});
    expect(runtime.prompts).toHaveLength(2);
    expect(runtime.active).toBe(true);

    await expect(
      competitor.sendAgentMessage(recipient.id, "Summarize", { messageId: options.messageId }),
    ).rejects.toThrow("agent_request_key_conflict");
    await expect(
      client.sendAgentMessage(recipient.id, "Long work", { messageId: "ordinary-first-turn" }),
    ).resolves.toEqual({});
    await expect(
      client.sendAgentMessage(recipient.id, "Long work", {
        idleOnly: true,
        messageId: "ordinary-first-turn",
      }),
    ).rejects.toThrow("agent_request_key_conflict");
    expect(runtime.prompts).toHaveLength(2);
  } finally {
    releaseProvider();
    await competitor.close();
    await close();
  }
});

test("idle-only sends recheck the live Main Session before provider submission", async () => {
  const { client, runtime, recipient, manager, close } = await createWorkingRecipient();
  try {
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
    const { workspaceId } = recipient;
    expect(workspaceId).toEqual(expect.any(String));
    await manager.setLabels(recipient.id, { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE });

    const send = (expectedMainControlWorkspaceId: string) =>
      client.sendAgentMessage(recipient.id, "Summarize", {
        idleOnly: true,
        expectedMainControlWorkspaceId,
      });
    await expect(send("missing-workspace")).rejects.toMatchObject({
      code: "AGENT_MESSAGE_MAIN_CONTROL_CHANGED",
    });
    expect(runtime.prompts).toHaveLength(1);

    // Pause in the provider's final permission refresh, after the foreground slot is reserved.
    const permissionList = runtime.api.permission.list;
    runtime.api.permission.list = async (...args) => {
      runtime.api.permission.list = permissionList;
      // Use the manager's label writer to exercise the last check even when a simulated
      // role change bypasses the normal busy-agent protection in setAgentMainControl.
      await manager.setLabels(recipient.id, { [PARENT_AGENT_ID_LABEL]: "another-main" });
      return permissionList(...args);
    };
    await expect(send(workspaceId!)).rejects.toMatchObject({
      code: "AGENT_MESSAGE_MAIN_CONTROL_CHANGED",
    });
    expect(runtime.prompts).toHaveLength(1);
  } finally {
    await close();
  }
});

test("idle-only sends refresh OpenCode approvals immediately before submitting", async () => {
  const { client, runtime, recipient, close } = await createWorkingRecipient();
  try {
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
    runtime.api.permission.list = async () => [
      {
        id: "late-approval",
        sessionID: runtime.info.id,
        action: "shell",
        resources: ["read approval test"],
      },
    ];
    let replies = 0;
    runtime.api.permission.reply = async () => {
      replies++;
    };
    const options = { idleOnly: true, messageId: "late-approval-retry" } as const;
    await expect(client.sendAgentMessage(recipient.id, "Summarize", options)).rejects.toMatchObject(
      { code: "AGENT_MESSAGE_NOT_IDLE" },
    );
    expect(replies).toBe(0);
    expect(runtime.prompts).toHaveLength(1);

    runtime.api.permission.list = async () => [];
    runtime.prompt = async (input) => {
      runtime.prompts.push(input.text);
      runtime.startExecution();
    };
    await expect(client.sendAgentMessage(recipient.id, "Summarize", options)).resolves.toEqual({});
    expect(runtime.prompts).toHaveLength(2);
  } finally {
    await close();
  }
});

test("idle-only sends preserve raw permission events staged during foreground startup", async () => {
  const { client, runtime, recipient, manager, close } = await createWorkingRecipient();
  try {
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");
    const permissionList = runtime.api.permission.list;
    runtime.api.permission.list = async (...args) => {
      runtime.api.permission.list = permissionList;
      const ingress = asInternals<{
        enqueueSessionEvent(agentId: string, event: AgentStreamEvent): void;
      }>(manager);
      ingress.enqueueSessionEvent(recipient.id, {
        type: "permission_requested",
        provider: "opencode",
        request: { id: "raw-approval", provider: "opencode", kind: "tool", name: "shell" },
      });
      return permissionList(...args);
    };
    await expect(
      client.sendAgentMessage(recipient.id, "Summarize", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });
    expect(runtime.prompts).toHaveLength(1);
    await client.waitForAgentUpsert(
      recipient.id,
      (agent) => agent.pendingPermissions.some(({ id }) => id === "raw-approval"),
      4000,
    );
  } finally {
    await close();
  }
});

test("idle-only OpenCode refusal leaves an empty session untitled", async () => {
  const { client, runtime, recipient, storage, close } = await createWorkingRecipient({
    empty: true,
  });
  try {
    expect((await storage.get(recipient.id))?.title).toBeNull();
    runtime.api.permission.list = async () => [
      {
        id: "first-message-approval",
        sessionID: runtime.info.id,
        action: "shell",
        resources: ["read approval test"],
      },
    ];
    await expect(
      client.sendAgentMessage(recipient.id, "Rejected title", { idleOnly: true }),
    ).rejects.toMatchObject({ code: "AGENT_MESSAGE_NOT_IDLE" });
    expect(runtime.prompts).toEqual([]);
    expect((await storage.get(recipient.id))?.title).toBeNull();

    runtime.api.permission.list = async () => [];
    await client.sendAgentMessage(recipient.id, "Accepted title", { idleOnly: true });
    await expect.poll(async () => (await storage.get(recipient.id))?.title).toBe("Accepted title");
  } finally {
    await close();
  }
});

test("idle-only Pi local commands never record a foreground turn", async () => {
  const { client, pi, manager, storage, recipient, close } = await createWorkingRecipient({
    empty: true,
  });
  try {
    const agent = await client.createAgent({ provider: "pi", cwd: recipient.cwd });
    const session = pi.latestSession();
    session.promptAck = { agentInvoked: false };
    const options = { idleOnly: true, messageId: "pi-local-command" } as const;
    await expect(client.sendAgentMessage(agent.id, "/usage", options)).rejects.toThrow(
      "Pi handled this prompt locally without starting a turn.",
    );
    expect(session.prompts.map(({ message }) => message)).toEqual(["/usage"]);
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
      lastUserMessageAt: null,
    });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect((await storage.get(agent.id))?.title).toBeNull();

    // The same receipt can be retried if the runtime now opens a foreground turn.
    session.promptAck = { agentInvoked: true };
    await expect(client.sendAgentMessage(agent.id, "/usage", options)).resolves.toEqual({});
    expect(session.prompts.map(({ message }) => message)).toEqual(["/usage", "/usage"]);
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toEqual(expect.any(String));
  } finally {
    await close();
  }
});

test("idle-only OpenCode preflight cannot submit after the run-start deadline", async () => {
  const { client, runtime, recipient, manager, storage, close } = await createWorkingRecipient({
    empty: true,
  });
  const approvalRequested = Promise.withResolvers<AbortSignal | undefined>();
  const approval = Promise.withResolvers<Awaited<ReturnType<typeof runtime.api.permission.list>>>();
  const deadline = Promise.withResolvers<() => void>();
  const setTimer = globalThis.setTimeout;
  const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    callback,
    delay,
    ...args
  ) => {
    if (
      delay === 60_000 &&
      new Error().stack?.replaceAll("\\", "/").includes("/agent/agent-prompt.ts")
    ) {
      deadline.resolve(() => callback(...args));
    }
    return setTimer(callback, delay, ...args);
  }) as typeof globalThis.setTimeout);
  try {
    // The provider ignores the abort and returns an empty approval list late.
    runtime.api.permission.list = async (_input, options) => {
      approvalRequested.resolve(options?.signal);
      return approval.promise;
    };
    const options = { idleOnly: true, messageId: "late-open-code-approval" } as const;
    const rejected = expect(
      client.sendAgentMessage(recipient.id, "Do not send this late", options),
    ).rejects.toThrow("run did not start within 60 seconds");
    const signal = await approvalRequested.promise;
    (await deadline.promise)();
    await rejected;
    expect(signal?.aborted).toBe(true);
    await expect.poll(() => manager.hasInFlightRun(recipient.id)).toBe(false);

    approval.resolve([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.prompts).toEqual([]);
    expect((await storage.get(recipient.id))?.title).toBeNull();
    expect(manager.getAgent(recipient.id)?.lifecycle).toBe("idle");

    await expect(
      client.sendAgentMessage(recipient.id, "Do not send this late", options),
    ).resolves.toEqual({});
    expect(runtime.prompts).toEqual(["Do not send this late"]);
  } finally {
    timers.mockRestore();
    approval.resolve([]);
    await close();
  }
});

test("idle-only OpenCode retries the same message after approval lookup fails", async () => {
  const { client, runtime, recipient, manager, storage, close } = await createWorkingRecipient({
    empty: true,
  });
  try {
    runtime.api.permission.list = async () => {
      throw new Error("OpenCode approval transport unavailable");
    };
    const options = { idleOnly: true, messageId: "approval-transport-retry" } as const;
    await expect(
      client.sendAgentMessage(recipient.id, "Retry after lookup", options),
    ).rejects.toThrow("Could not check for pending OpenCode approvals.");
    expect(runtime.prompts).toEqual([]);
    expect((await storage.get(recipient.id))?.title).toBeNull();
    expect(manager.getAgent(recipient.id)?.lifecycle).toBe("idle");

    runtime.api.permission.list = async () => [];
    await expect(
      client.sendAgentMessage(recipient.id, "Retry after lookup", options),
    ).resolves.toEqual({});
    expect(runtime.prompts).toEqual(["Retry after lookup"]);
  } finally {
    await close();
  }
});

import {
  getResidentRoleFromLabels,
  hasResidentInboxBypass,
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { createPaseoApi } from "@getpaseo/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { parseAgentMessages } from "./agent/agent-messages/index.js";
import { REMOTE_HIERARCHY_DEPTH_LABEL } from "./agent/hierarchy-policy.js";
import { createJsonFinishSubscriptionStore } from "./agent/finish-subscriptions/internal/json-store.js";
import { parentReportDispatchSchema } from "./agent/tools/topic-delegation.js";
import { MessageReceipts } from "./message-receipts/index.js";
import { DaemonClient, createTestPaseoDaemon } from "./test-utils/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import { FileBackedWorkspaceRegistry } from "./workspace-registry.js";

test("explicit MCP children wake their direct parent once for an error or approval", async () => {
  const followupPrompt = "Complete this turn without reporting";
  const approvalPrompt = "Approval child should run echo hello";
  const assignments = new Map<string, string>();
  const reminderDeliveries: string[] = [];
  const handle = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn(prompt) {
        const text = JSON.stringify(prompt);
        if (text.includes("Fail explicit first turn") && !text.includes("agent-notification")) {
          throw new Error("Synthetic provider start failure");
        }
        const promptText =
          typeof prompt === "string"
            ? prompt
            : prompt
                .flatMap((block) =>
                  block.type === "text" && !("mimeType" in block) ? [block.text] : [],
                )
                .join("\n");
        for (const assignment of [followupPrompt, approvalPrompt]) {
          if (promptText.includes(assignment)) assignments.set(assignment, promptText);
        }
        for (const message of parseAgentMessages(promptText) ?? []) {
          if (message.text.startsWith("Missing parent report:"))
            reminderDeliveries.push(message.id);
        }
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  const tool = new Client({ name: "explicit-parent", version: "1" });
  const manager = handle.daemon.agentManager;
  try {
    await client.connect();
    const parent = await client.createAgent({
      provider: "codex",
      cwd: handle.staticDir,
      modeId: "bypassPermissions",
    });
    await manager.setAgentMainControl(parent.id, true);
    await tool.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${handle.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const createChild = async (title: string, initialPrompt: string) => {
      const result = await tool.callTool({
        name: "create_agent",
        arguments: {
          provider: "codex/gpt-5.4",
          title,
          initialPrompt,
          parentReporting: "explicit",
          notifyOnFinish: false,
          settings: { modeId: "default" },
        },
      });
      // A provider startup failure can return a tool error after registering the child.
      const child = manager.listAgents().find((agent) => agent.config.title === title);
      if (!child) throw new Error(`MCP did not register ${title}: ${JSON.stringify(result)}`);
      expect(child.labels?.[PARENT_AGENT_ID_LABEL]).toBe(parent.id);
      return child.id;
    };
    const delivered = () =>
      manager.getTimeline(parent.id).flatMap((item) =>
        item.type === "tool_call" && item.agentMessage
          ? [
              {
                childId: item.agentMessage.sender.id,
                serverId: item.agentMessage.sender.serverId,
                event: item.agentMessage.event,
                text: item.agentMessage.text,
                callId: item.callId,
              },
            ]
          : [],
      );
    const watches = () => createJsonFinishSubscriptionStore(handle.paseoHome).list();
    const reminder = (childId: string, prompt: string) => {
      const prefix =
        "For report_to_parent on this assignment, pass this dispatch argument exactly: ";
      const line = assignments
        .get(prompt)
        ?.split("\n")
        .find((candidate) => candidate.startsWith(prefix));
      const receipt = line?.slice(prefix.length).split(". Keep this receipt", 1)[0];
      if (!receipt) throw new Error(`Missing provider dispatch receipt for ${prompt}`);
      const { messageId } = parentReportDispatchSchema.parse(JSON.parse(receipt));
      const turn = manager.getAgent(childId)?.lastTurnCompletion?.event;
      expect(turn).toMatchObject({ type: "turn_completed", turnId: expect.any(String) });
      return expect.objectContaining({
        childId,
        serverId: handle.daemon.getServerId(),
        event: "finished",
        text: expect.stringContaining(
          `Missing parent report: child ${childId} ended its turn without calling report_to_parent for dispatch ${messageId} (turn ${turn?.turnId}).`,
        ),
      });
    };
    const first = await createChild("First failure", "Fail explicit first turn");
    const firstError = expect.objectContaining({ childId: first, event: "errored" });
    await expect.poll(delivered, { timeout: 8000 }).toEqual([firstError]);
    const child = await createChild("Followup child", followupPrompt);
    await expect
      .poll(async () => [
        manager.getAgent(child)?.lifecycle,
        (await watches()).filter((record) => record.childAgentId === child).length,
      ])
      .toEqual(["idle", 0]);
    const firstReminder = reminder(child, followupPrompt);
    await expect.poll(delivered, { timeout: 8000 }).toEqual([firstError, firstReminder]);
    const followup = await tool.callTool({
      name: "send_agent_prompt",
      arguments: { agentId: child, prompt: "Emit a turn failure" },
    });
    expect(followup.isError, JSON.stringify(followup)).not.toBe(true);
    const failure = [
      firstError,
      firstReminder,
      expect.objectContaining({ childId: child, event: "errored" }),
    ];
    await expect.poll(delivered, { timeout: 8000 }).toEqual(failure);
    const approvalChild = await createChild("Approver", approvalPrompt);
    await expect.poll(() => manager.getPendingPermissions(approvalChild)).toHaveLength(1);
    const approved = [
      ...failure,
      expect.objectContaining({ childId: approvalChild, event: "permission-required" }),
    ];
    await expect.poll(delivered, { timeout: 8000 }).toEqual(approved);
    await manager.respondToPermission(
      approvalChild,
      manager.getPendingPermissions(approvalChild)[0]!.id,
      {
        behavior: "allow",
      },
    );
    await expect
      .poll(
        async () => ({
          lifecycle: manager.getAgent(approvalChild)?.lifecycle,
          pending: manager.getPendingPermissions(approvalChild).map(({ id }) => id),
          watches: (await watches()).map(({ childAgentId }) => childAgentId),
        }),
        { timeout: 6000 },
      )
      .toEqual({ lifecycle: "idle", pending: [], watches: [] });
    const approvalReminder = reminder(approvalChild, approvalPrompt);
    await expect.poll(delivered, { timeout: 8000 }).toEqual([...approved, approvalReminder]);
    const notifications = delivered();
    expect(reminderDeliveries.map((id) => `paseo-agent-message:${id}`)).toEqual([
      notifications[1]!.callId,
      notifications[4]!.callId,
    ]);
  } finally {
    await tool.close();
    await client.close();
    await handle.close();
  }
}, 30_000);

test("replays a persisted exceptional report after restart without waking its parent twice", async (context) => {
  const paseoHomeRoot = await mkdtemp(join(tmpdir(), "paseo-finish-restart-"));
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const first = await createTestPaseoDaemon({
    paseoHomeRoot,
    cleanup: false,
    agentClients: createTestAgentClients({
      onStartTurn(prompt) {
        if (JSON.stringify(prompt).includes("Fail restart test")) {
          throw new Error("Synthetic provider failure");
        }
      },
      async beforeTurnComplete(prompt) {
        if (!JSON.stringify(prompt).includes("Hold parent during capture")) return;
        started.resolve();
        await release.promise;
      },
    }),
  });
  context.onTestFinished(async () => {
    await rm(paseoHomeRoot, { recursive: true, force: true });
    await rm(first.staticDir, { recursive: true, force: true });
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
  const tool = new Client({ name: "restart-parent", version: "1" });
  const watches = () => createJsonFinishSubscriptionStore(first.paseoHome);
  let parentId: string;
  let notificationId: string;
  try {
    await client.connect();
    const parent = await client.createAgent({ provider: "codex", cwd: first.staticDir });
    parentId = parent.id;
    await client.sendMessage(parentId, "Hold parent during capture");
    await started.promise;
    await tool.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${first.port}/mcp/agents?callerAgentId=${parentId}`),
      ),
    );
    await tool.callTool({
      name: "create_agent",
      arguments: {
        provider: "codex/gpt-5.4",
        title: "Restart test child",
        initialPrompt: "Fail restart test",
        parentReporting: "explicit",
        notifyOnFinish: false,
      },
    });
    const captured = async () =>
      (await watches().list()).find((record) => record.report?.event === "errored");
    await expect.poll(captured).toMatchObject({
      callerAgentId: parentId,
      exceptionalOnly: true,
      report: { event: "errored" },
    });
    const saved = await captured();
    if (!saved?.report) throw new Error("Expected a persisted exceptional report");
    notificationId = saved.report.id;
    release.resolve();
    const receipts = new MessageReceipts(join(first.paseoHome, "agent-requests"));
    await expect
      .poll(() => receipts.outcome(parentId, notificationId), { timeout: 8_000 })
      .toBe("accepted");
    await expect.poll(() => watches().list()).toEqual([]);
    // Recreate the durable state left when the parent accepts just before the watch is removed.
    await watches().put(saved);
  } finally {
    release.resolve();
    await tool.close();
    await client.close();
    await first.close();
  }
  const resumedProvider = vi.fn();
  const second = await createTestPaseoDaemon({
    paseoHomeRoot,
    staticDir: first.staticDir,
    cleanup: false,
    agentClients: createTestAgentClients({ onStartTurn: resumedProvider }),
  });
  try {
    await expect.poll(() => watches().list()).toEqual([]);
    await expect(
      new MessageReceipts(join(second.paseoHome, "agent-requests")).outcome(
        parentId,
        notificationId,
      ),
    ).resolves.toBe("accepted");
    expect(resumedProvider).not.toHaveBeenCalled();
  } finally {
    await second.close();
  }
}, 30_000);

test("legacy Main Control receives a queued finish when it settles while a sibling is still running", async () => {
  const releaseChild = Promise.withResolvers<void>();
  const releaseParent = Promise.withResolvers<void>();
  const heldTurns = new Set<string>();
  const handle = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      async beforeTurnComplete(prompt) {
        const text = JSON.stringify(prompt);
        if (text.includes("Hold child")) {
          heldTurns.add("child");
          await releaseChild.promise;
        } else if (text.includes("Hold Main Control")) {
          heldTurns.add("parent");
          await releaseParent.promise;
        }
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  try {
    await client.connect();
    expect(client.getLastServerInfoMessage()?.features?.subagentInbox).toBe(true);
    const { agentManager, agentStorage } = handle.daemon;
    const config = { provider: "codex" as const, cwd: handle.staticDir };
    const parent = await client.createAgent(config);
    const workspaceId = (await agentStorage.get(parent.id))!.workspaceId;
    await agentManager.setAgentMainControl(parent.id, true);
    const createChild = (parentReporting: "explicit" | "auto") =>
      agentManager.createAgent(config, undefined, {
        workspaceId,
        labels: {
          [PARENT_AGENT_ID_LABEL]: parent.id,
          [PARENT_REPORTING_LABEL]: parentReporting,
        },
      });
    const busy = await createChild("explicit");
    const reporter = await createChild("auto");
    await client.sendMessage(busy.id, "Hold child");
    await client.sendMessage(parent.id, "Hold Main Control");
    await expect.poll(() => [...heldTurns].sort()).toEqual(["child", "parent"]);
    await client.sendMessage(reporter.id, "Finish now");
    await expect
      .poll(async () => {
        const captured = await createJsonFinishSubscriptionStore(handle.paseoHome).list();
        return captured.filter(({ childAgentId }) => childAgentId === reporter.id);
      })
      .toMatchObject([{ callerAgentId: parent.id, report: { event: "finished" } }]);
    const delivered = () =>
      agentManager
        .getTimeline(parent.id)
        .flatMap((item) =>
          item.type === "tool_call" && item.agentMessage ? [item.agentMessage.sender.id] : [],
        );

    expect((await client.fetchAgent(parent.id))?.agent.pendingSubagentInbox).toBeUndefined();
    await expect(client.flushAgentInbox(reporter.id)).rejects.toThrow(
      "Main Control inbox is unavailable",
    );
    await client.flushAgentInbox(parent.id, { taskId: "old-task" });
    await client.flushAgentInbox(parent.id);
    expect(delivered()).toEqual([]);

    releaseParent.resolve();
    await expect.poll(delivered, { timeout: 8_000 }).toEqual([reporter.id]);
    expect(agentManager.hasInFlightRun(busy.id)).toBe(true);
    await client.flushAgentInbox(parent.id);
    expect(delivered()).toEqual([reporter.id]);
  } finally {
    releaseParent.resolve();
    releaseChild.resolve();
    await client.close();
    await handle.close();
  }
}, 15_000);

test("a child finish reopens a stopped legacy Main Control queue in admission order", async (context) => {
  const release = Promise.withResolvers<void>();
  const heldTurns = new Set<string>();
  const parentPrompt = "Hold Main Control until Stop";
  const childPrompt = "Hold child until Main Control stops";
  const handle = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      async beforeTurnComplete(prompt) {
        const text = JSON.stringify(prompt);
        if (text.includes(parentPrompt)) {
          heldTurns.add("parent");
          await release.promise;
        } else if (text.includes(childPrompt)) {
          heldTurns.add("child");
          await release.promise;
        }
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  try {
    await client.connect();
    const { agentManager, agentStorage } = handle.daemon;
    const offer = vi.spyOn(agentManager, "tryRunOutOfBand");
    context.onTestFinished(() => offer.mockRestore());
    const config = { provider: "codex" as const, cwd: handle.staticDir };
    const parent = await client.createAgent(config);
    await agentManager.setAgentMainControl(parent.id, true);
    const sender = await client.createAgent(config);
    const child = await agentManager.createAgent(config, undefined, {
      workspaceId: (await agentStorage.get(parent.id))!.workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [PARENT_REPORTING_LABEL]: "auto",
      },
    });
    await client.sendMessage(parent.id, parentPrompt);
    await client.sendMessage(child.id, childPrompt);
    await expect.poll(() => [...heldTurns].sort()).toEqual(["child", "parent"]);
    const delivered = () =>
      agentManager
        .getTimeline(parent.id)
        .flatMap((item) =>
          item.type === "tool_call" && item.agentMessage
            ? [[item.agentMessage.sender.id, item.agentMessage.event]]
            : [],
        );
    const messageId = "queued-before-stop";
    const receipt = await client.sendAgentMessage(parent.id, "Ordinary update", {
      messageId,
      sourceAgentId: sender.id,
      activeTurnBehavior: "queue",
    });
    expect(receipt.deliveryStatus).toBe("queued");
    // The ordinary message has passed its quiet window and is waiting on the busy parent.
    await expect
      .poll(
        () =>
          offer.mock.calls.some(
            ([id, , options]) => id === parent.id && options?.clientMessageId === messageId,
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
    expect(delivered()).toEqual([]);
    await client.cancelAgent(parent.id);
    await expect.poll(() => agentManager.hasInFlightRun(parent.id)).toBe(false);
    expect(delivered()).toEqual([]);

    release.resolve();
    const expected = [
      [sender.id, "message"],
      [child.id, "finished"],
    ];
    await expect.poll(delivered, { timeout: 7_000 }).toEqual(expected);
    await expect.poll(() => agentManager.hasInFlightRun(parent.id)).toBe(false);
    expect(delivered()).toEqual(expected);
  } finally {
    release.resolve();
    await client.close();
    await handle.close();
  }
}, 20_000);

test.each(["reparent", "handoff", "resident conversion"] as const)(
  "retires the parent's automatic completion subscription after %s",
  async (operation) => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const handle = await createTestPaseoDaemon({
      agentClients: createTestAgentClients({
        async beforeTurnComplete(prompt) {
          if (prompt !== "Keep running") return;
          started.resolve();
          await release.promise;
        },
      }),
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
    try {
      await client.connect();
      const manager = handle.daemon.agentManager;
      const previous = await client.createAgent({ provider: "codex", cwd: handle.staticDir });
      const workspaceId = (await handle.daemon.agentStorage.get(previous.id))!.workspaceId;
      await manager.setAgentMainControl(previous.id, true);
      const config = { provider: "codex", cwd: previous.cwd };
      const next = await manager.createAgent(config, undefined, { workspaceId });
      const child = await manager.createAgent(config, undefined, {
        workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: previous.id, [PARENT_REPORTING_LABEL]: "auto" },
      });
      const previousSubscriptions = async () =>
        (await createJsonFinishSubscriptionStore(handle.paseoHome).list()).filter(
          (record) => record.childAgentId === child.id && record.callerAgentId === previous.id,
        );
      await client.sendMessage(child.id, "Keep running");
      await started.promise;
      await expect.poll(previousSubscriptions).toHaveLength(1);
      if (operation === "reparent") {
        await client.setAgentParent(child.id, next.id);
      } else if (operation === "handoff") {
        await client.setAgentMainControl(next.id, true, { handoffFromAgentId: previous.id });
      } else {
        await client.setAgentResident(child.id, true, { role: "Build specialist" });
      }
      expect(await previousSubscriptions()).toEqual([]);
      expect(manager.hasInFlightRun(child.id)).toBe(true);
    } finally {
      release.resolve();
      await client.close();
      await handle.close();
    }
  },
);

test("a resident specialist can report urgently and does not hold sibling results", async () => {
  const release = Promise.withResolvers<void>();
  const holding = new Map([
    ["Hold specialist open", Promise.withResolvers<void>()],
    ["Hold sibling open", Promise.withResolvers<void>()],
  ]);
  const handle = await createTestPaseoDaemon({
    mcpEnabled: true,
    agentProfiles: [
      {
        id: "build",
        name: "Build specialist",
        provider: "codex",
        model: "codex-test",
        roleSlug: "build",
        defaultResident: true,
        residentUrgentReport: true,
      },
    ],
    agentClients: createTestAgentClients({
      async beforeTurnComplete(prompt) {
        if (typeof prompt !== "string") return;
        const started = [...holding].find(([text]) => prompt.includes(text))?.[1];
        if (started) {
          started.resolve();
          await release.promise;
        }
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  const parentTools = new Client({ name: "parent", version: "1" });
  const specialistTools = new Client({ name: "specialist", version: "1" });
  const connectTools = (tools: Client, agentId: string) =>
    tools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${handle.port}/mcp/agents?callerAgentId=${agentId}`),
      ),
    );
  try {
    await client.connect();
    const manager = handle.daemon.agentManager;
    const main = await client.createAgent({ provider: "codex", cwd: handle.staticDir });
    const workspaceId = (await handle.daemon.agentStorage.get(main.id))!.workspaceId;
    await manager.setAgentMainControl(main.id, true);
    await connectTools(parentTools, main.id);
    const create = () =>
      parentTools.callTool({
        name: "create_agent",
        arguments: {
          profileId: "build",
          title: "Build helper",
          residentRole: "Build lead",
          initialPrompt: "Hold specialist open",
        },
      });
    const result = await create();
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const specialist = (result.structuredContent as { agentId: string }).agentId;
    await holding.get("Hold specialist open")!.promise;
    const labels = (await handle.daemon.agentStorage.get(specialist))?.labels;
    expect(getResidentRoleFromLabels(labels)).toBe("Build lead");
    expect(hasResidentInboxBypass(labels)).toBe(true);
    expect(await create()).toMatchObject({
      isError: true,
      structuredContent: { error: expect.stringContaining("send_agent_prompt") },
    });
    const createChild = () =>
      manager.createAgent({ provider: "codex", cwd: main.cwd }, undefined, {
        workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_REPORTING_LABEL]: "auto" },
      });
    const finisher = await createChild();
    const delivered = () =>
      manager
        .getTimeline(main.id)
        .flatMap((item) =>
          item.type === "tool_call" && item.agentMessage ? [item.agentMessage] : [],
        );
    await client.sendMessage(finisher.id, "Finish while the specialist runs");
    await expect.poll(delivered, { timeout: 8000 }).toEqual([
      expect.objectContaining({
        sender: expect.objectContaining({ id: finisher.id }),
        event: "finished",
      }),
    ]);
    expect(manager.hasInFlightRun(specialist)).toBe(true);

    const sibling = await createChild();
    await client.sendMessage(sibling.id, "Hold sibling open");
    await holding.get("Hold sibling open")!.promise;
    await connectTools(specialistTools, specialist);
    const report = await specialistTools.callTool({
      name: "report_to_parent",
      arguments: { summary: "Build checks passed" },
    });
    expect(report.isError, JSON.stringify(report)).not.toBe(true);
    await expect.poll(delivered, { timeout: 8000 }).toContainEqual(
      expect.objectContaining({
        sender: expect.objectContaining({ id: specialist }),
        reportStatus: "completed",
      }),
    );
    expect(manager.hasInFlightRun(sibling.id)).toBe(true);

    const denied = await specialistTools.callTool({
      name: "reset_agent_session",
      arguments: { agentId: sibling.id, interrupt: true },
    });
    expect(denied.isError).toBe(true);
    expect(manager.hasInFlightRun(sibling.id)).toBe(true);

    release.resolve();
    await expect.poll(() => manager.hasInFlightRun(specialist)).toBe(false);
    const reset = await parentTools.callTool({
      name: "reset_agent_session",
      arguments: { agentId: specialist },
    });
    expect(reset.structuredContent).toEqual({ success: true });
  } finally {
    release.resolve();
    await Promise.allSettled([specialistTools.close(), parentTools.close(), client.close()]);
    await handle.close();
  }
}, 30_000);

test("a one-way child report replaces its queued automatic finish and preserves the next turn", async (context) => {
  const servers = vi.spyOn(VoiceAssistantWebSocketServer.prototype, "beginAcceptingConnections");
  context.onTestFinished(() => servers.mockRestore());
  const release = Promise.withResolvers<void>();
  const siblingStarted = Promise.withResolvers<void>();
  const releaseParent = Promise.withResolvers<void>();
  const parentStarted = Promise.withResolvers<void>();
  const origin = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      async beforeTurnComplete(prompt) {
        if (prompt === "Hold sibling open") {
          siblingStarted.resolve();
          await release.promise;
        } else if (JSON.stringify(prompt).includes("Hold parent open")) {
          parentStarted.resolve();
          await releaseParent.promise;
        }
      },
    }),
  });
  const server = servers.mock.contexts[0] as VoiceAssistantWebSocketServer;
  const enqueue = vi.spyOn(server.agentMessages, "enqueue");
  context.onTestFinished(() => enqueue.mockRestore());
  const destination = await createTestPaseoDaemon({ agentClients: createTestAgentClients() });
  const parentClient = new DaemonClient({ url: `ws://127.0.0.1:${origin.port}/ws` });
  const childClient = new DaemonClient({ url: `ws://127.0.0.1:${destination.port}/ws` });
  const originApi = createPaseoApi(parentClient);
  const destinationApi = createPaseoApi(childClient);
  const parentTools = new Client({ name: "test-parent", version: "1" });
  const childTools = new Client({ name: "test-child", version: "1" });
  try {
    await Promise.all([parentClient.connect(), childClient.connect()]);
    const childHostId = destination.daemon.getServerId();
    await originApi.hosts.add({ connection: `127.0.0.1:${destination.port}` });
    await expect.poll(async () => (await originApi.hosts.list()).hosts[0]?.status).toBe("online");
    expect((await destinationApi.hosts.list()).hosts).toEqual([]);
    const workspace = await originApi.workspaces.create({
      source: { kind: "directory", path: origin.staticDir },
    });
    const remoteWorkspace = await destinationApi.workspaces.create({
      source: { kind: "directory", path: destination.staticDir },
    });
    const remoteRegistry = new FileBackedWorkspaceRegistry(
      join(destination.paseoHome, "projects", "workspaces.json"),
      createTestLogger(),
    );
    const remotePlacement = await remoteRegistry.get(remoteWorkspace.id);
    if (!remotePlacement) throw new Error("Missing remote workspace fixture");
    // A legacy remote child now needs matching workspace identity to receive a scoped prompt.
    await remoteRegistry.upsert({ ...remotePlacement, workspaceId: workspace.id });
    const parent = await workspace.agents.create({ config: { provider: "codex/codex-test" } });
    const manager = origin.daemon.agentManager;
    await manager.setAgentMainControl(parent.id, true);
    await parentClient.sendMessage(parent.id, "Hold parent open");
    await parentStarted.promise;
    const sibling = await manager.createAgent(
      { provider: "codex", cwd: origin.staticDir },
      undefined,
      {
        workspaceId: workspace.id,
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [PARENT_REPORTING_LABEL]: "auto" },
      },
    );
    await parentClient.sendMessage(sibling.id, "Hold sibling open");
    await siblingStarted.promise;
    const transport = (port: number, agentId: string) =>
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port}/mcp/agents?callerAgentId=${agentId}`),
      );
    await parentTools.connect(transport(origin.port, parent.id));
    // Model a child persisted before cross-host creation was disabled.
    const childId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    await destination.daemon.agentStorage.upsert({
      id: childId,
      provider: "codex",
      cwd: destination.staticDir,
      workspaceId: workspace.id,
      title: "Remote child",
      createdAt: timestamp,
      updatedAt: timestamp,
      lastStatus: "closed",
      config: { model: "codex-test" },
      metadata: {},
      persistence: { provider: "codex", sessionId: crypto.randomUUID() },
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [PARENT_SERVER_ID_LABEL]: origin.daemon.getServerId(),
        [REMOTE_HIERARCHY_DEPTH_LABEL]: "1",
        [PARENT_REPORTING_LABEL]: "auto",
      },
    });
    const started = await parentTools.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: childHostId,
        agentId: childId,
        prompt: "Finish first turn",
      },
    });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const captured = () =>
      enqueue.mock.calls.flatMap(([message]) =>
        message.recipientId === parent.id &&
        (message.source.kind === "agent-notification" || message.source.kind === "agent-message") &&
        message.source.agentId === childId
          ? [message.source]
          : [],
      );
    await expect
      .poll(captured, { timeout: 8000 })
      .toMatchObject([{ kind: "agent-notification", event: "finished" }]);
    await childTools.connect(transport(destination.port, childId));
    const report = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary: "Explicit result replaces the first finish" },
    });
    expect(report.isError, JSON.stringify(report)).not.toBe(true);
    await expect.poll(captured, { timeout: 8000 }).toMatchObject([
      { kind: "agent-notification", event: "finished" },
      { kind: "agent-message", reportStatus: "completed" },
    ]);
    await childClient.sendMessage(childId, "Finish next turn");
    await expect.poll(captured, { timeout: 8000 }).toHaveLength(3);
    await childClient.archiveAgent(childId);
    expect((await parentClient.fetchAgent(parent.id))?.agent.pendingSubagentInbox).toBeUndefined();
    releaseParent.resolve();
    const messages = () =>
      manager
        .getTimeline(parent.id)
        .flatMap((item) =>
          item.type === "tool_call" && item.agentMessage?.sender.id === childId
            ? [item.agentMessage]
            : [],
        );
    await expect.poll(messages, { timeout: 8000 }).toHaveLength(2);
    expect(messages()[0]).toMatchObject({ reportStatus: "completed" });
    expect(messages()[1]).toMatchObject({ event: "finished" });
    expect(manager.hasInFlightRun(sibling.id)).toBe(true);
  } finally {
    releaseParent.resolve();
    release.resolve();
    await Promise.allSettled([
      parentTools.close(),
      childTools.close(),
      originApi.dispose(),
      destinationApi.dispose(),
    ]);
    await Promise.allSettled([parentClient.close(), childClient.close()]);
    await Promise.allSettled([origin.close(), destination.close()]);
  }
}, 45_000);

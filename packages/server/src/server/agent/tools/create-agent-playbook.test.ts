import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXPLICIT_PARENT_REPORTING,
  isExplicitParentReportingLabels,
  isResidentAgent,
  LEAD_COMMIT_POLICY_LABEL,
  LEAD_PLAYBOOK_LABEL,
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  RESIDENT_AGENT_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import { AgentManager, directHumanPromptRunOptions } from "../agent-manager.js";
import { sendPromptToAgent } from "../agent-prompt.js";
import { AgentStorage } from "../agent-storage.js";
import {
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
} from "../finish-subscriptions/index.js";
import { TASK_ID_LABEL, TOPIC_ROOT_MESSAGE_ID_LABEL } from "../hierarchy-policy.js";
import { createAgentMcpServer } from "../mcp-server.js";
import { taskEvent } from "../task-ledger/events.js";
import { WorkspaceTaskLedgerStore } from "../task-ledger/index.js";
import { createPaseoToolCatalog } from "./paseo-tools.js";
import { TopicDelegationStore } from "./topic-delegation.js";
import { PaseoToolInputError } from "./types.js";

const logger = createTestLogger();

function createWorkspaceRegistry(
  cwd: string,
): Pick<WorkspaceRegistry, "get" | "listActive" | "update"> {
  const makeRecord = (workspaceId: string) => ({
    workspaceId,
    projectId: "test-project",
    cwd,
    kind: "directory" as const,
    displayName: workspaceId,
    title: null,
    branch: null,
    worktreeRoot: null,
    baseBranch: null,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
    createdAt: "",
    updatedAt: "",
    archivedAt: null,
    metadata: {},
    background: false,
  });
  return {
    get: async (workspaceId) => makeRecord(workspaceId),
    listActive: async () => [makeRecord("ws-playbook")],
    update: async (workspaceId) => makeRecord(workspaceId),
  };
}

async function cleanupWorkdir(params: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  workdir: string;
}) {
  params.agentManager.prepareForShutdown();
  await Promise.all(
    params.agentManager.listAgents().map((agent) => params.agentManager.closeAgent(agent.id)),
  );
  await params.agentManager.flushForShutdown();
  await params.agentStorage.flush();
  rmSync(params.workdir, { recursive: true, force: true });
}

describe("create_agent orchestration playbooks", () => {
  test("returns the main turn's topic and dispatch identity for create and send without a task", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "create-agent-topic-"));
    const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
    const workspaceRegistry = createWorkspaceRegistry(workdir);
    const release = Promise.withResolvers<void>();
    const humanPrompt = "Delegate work about this topic";
    const clients = createTestAgentClients({
      async beforeTurnComplete(prompt) {
        const mainPrompt =
          typeof prompt === "string"
            ? prompt.includes(humanPrompt)
            : prompt.some((part) => part.type === "text" && part.text.includes(humanPrompt));
        if (!mainPrompt) return;
        await release.promise;
      },
    });
    const agentManager = new AgentManager({
      clients,
      registry: agentStorage,
      workspaceRegistry,
      logger,
    });
    try {
      const main = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: "ws-playbook",
      });
      await agentManager.setAgentMainControl(main.id, true);
      const catalog = createPaseoToolCatalog({
        serverId: "self",
        callerAgentId: main.id,
        verifiedCallerAgentId: main.id,
        paseoHome: workdir,
        agentManager,
        agentStorage,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        workspaceRegistry,
        queueAgentPrompt: async () => "queued-dispatch",
        logger,
      });
      const mainTurn = await sendPromptToAgent({
        agentManager,
        agentStorage,
        logger,
        agentId: main.id,
        prompt: humanPrompt,
        messageId: "human-topic",
        runOptions: directHumanPromptRunOptions(),
      });
      if (mainTurn.disposition !== "turn_started") throw new Error("Expected the main turn");
      await mainTurn.started;
      expect(agentManager.isActiveTurnHumanInitiated(main.id)).toBe(true);
      const root = (await agentManager.getTimelineRows(main.id)).find(
        ({ item }) => item.type === "user_message",
      )?.item;
      if (root?.type !== "user_message") throw new Error("Expected the main turn's human prompt");
      const rootMessageId = root.messageId ?? root.clientMessageId;
      expect(rootMessageId).toEqual(expect.any(String));

      const created = await catalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Specialist",
        initialPrompt: "Work on the first step",
        notifyOnFinish: false,
      });
      expect(created.isError).toBeFalsy();
      const { agentId, topicDelegation } = created.structuredContent as {
        agentId: string;
        topicDelegation: { messageId: string };
      };
      expect(topicDelegation).toEqual({
        agentId,
        serverId: "self",
        rootMessageId,
        messageId: expect.any(String),
      });
      const childRows = await agentManager.getTimelineRows(agentId);
      expect(childRows.map(({ item }) => item)).toContainEqual(
        expect.objectContaining({ callId: `paseo-agent-message:${topicDelegation.messageId}` }),
      );

      const sent = await catalog.executeTool("send_agent_prompt", {
        agentId,
        prompt: "Work on the second step",
        notifyOnFinish: false,
      });
      expect(sent.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
        messageId: "queued-dispatch",
        topicDelegation: { agentId, serverId: "self", rootMessageId, messageId: "queued-dispatch" },
      });
    } finally {
      release.resolve();
      await cleanupWorkdir({ agentManager, agentStorage, workdir });
    }
  });

  test("stamps playbook labels, forces explicit reporting without finish notifications, and skips defaultResident", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "create-agent-playbook-"));
    const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
    const workspaceRegistry = createWorkspaceRegistry(workdir);
    const launchedConfigs: Array<{ daemonAppendSystemPrompt?: string }> = [];
    const clients = createTestAgentClients();
    const origCreate = clients.codex!.createSession.bind(clients.codex);
    clients.codex!.createSession = async (config, context, options) => {
      launchedConfigs.push(config);
      return origCreate(config, context, options);
    };
    const agentManager = new AgentManager({
      clients,
      registry: agentStorage,
      workspaceRegistry,
      logger,
    });
    const finishSubscriptions = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(workdir),
      serverId: "self",
      logger,
      messages: () => {
        throw new Error("Unexpected finish notification");
      },
      callerIsActive: async () => true,
      open: async (_record, signal) => ({
        next: () =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
        close: async () => {},
      }),
    });
    await finishSubscriptions.start();

    try {
      const main = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: "ws-playbook",
      });
      await agentManager.setAgentMainControl(main.id, true);

      const catalog = createPaseoToolCatalog({
        serverId: "self",
        callerAgentId: main.id,
        verifiedCallerAgentId: main.id,
        paseoHome: workdir,
        agentManager,
        agentStorage,
        finishSubscriptions: () => finishSubscriptions,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        workspaceRegistry,
        daemonConfigStore: {
          get: () => ({
            agentProfiles: [
              {
                id: "profile-default-resident",
                name: "Lead Profile",
                provider: "codex",
                model: "gpt-5.4",
                defaultResident: true,
              },
            ],
          }),
        } as never,
        logger,
      });

      const batchCreated = await catalog.executeTool("create_agent", {
        profileId: "profile-default-resident",
        title: "Batch implementation lead",
        labels: { orchestrationPhase: "impl" },
        initialPrompt: "Implement approved multi-track batch",
        playbook: "batch_implement",
      });
      expect(batchCreated.isError).toBeFalsy();
      const batchId = (batchCreated.structuredContent as { agentId: string }).agentId;
      const storedBatch = await agentStorage.get(batchId);
      expect(storedBatch?.labels).toMatchObject({
        [PARENT_AGENT_ID_LABEL]: main.id,
        [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
        [LEAD_PLAYBOOK_LABEL]: "batch_implement",
        [LEAD_COMMIT_POLICY_LABEL]: "none",
      });
      expect(isExplicitParentReportingLabels(storedBatch?.labels)).toBe(true);
      expect(isResidentAgent({ labels: storedBatch?.labels })).toBe(false);
      expect(finishSubscriptions.hasPendingForCaller(main.id)).toBe(false);
      const batchLaunchPrompt = launchedConfigs.at(-1)?.daemonAppendSystemPrompt;
      expect(batchLaunchPrompt).toContain(
        `Level-1 Batch Implementation Lead under Main Control Agent ${main.id}`,
      );
      expect(batchLaunchPrompt).toContain("do not run git commit or git push");
      expect(batchLaunchPrompt).toContain('Set blockerCategory to "technical"');
      expect(batchLaunchPrompt).not.toContain("Flexible Mode");

      const updated = await catalog.executeTool("update_agent", {
        agentId: batchId,
        labels: { orchestrationPhase: "gate" },
        commitPolicy: "scoped_only",
      });
      expect(updated.structuredContent).toMatchObject({ success: true });
      expect((await agentStorage.get(batchId))?.labels[LEAD_COMMIT_POLICY_LABEL]).toBe(
        "scoped_only",
      );
      expect(storedBatch?.labels.orchestrationPhase).toBe("impl");
      expect((await agentStorage.get(batchId))?.labels).toMatchObject({
        orchestrationPhase: "gate",
        [LEAD_PLAYBOOK_LABEL]: "batch_implement",
      });
      const unverified = createPaseoToolCatalog({
        callerAgentId: main.id,
        agentManager,
        agentStorage,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        logger,
      });
      await expect(
        unverified.executeTool("update_agent", {
          agentId: batchId,
          commitPolicy: "none",
        }),
      ).rejects.toThrow("verified Main Control");
      const crCreated = await catalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "CR loop lead",
        initialPrompt: "Run convergent review and fix loop",
        playbook: "cr_fix_loop",
        commitPolicy: "scoped_only",
      });
      expect(crCreated.isError).toBeFalsy();
      const crId = (crCreated.structuredContent as { agentId: string }).agentId;
      const storedCr = await agentStorage.get(crId);
      expect(storedCr?.labels).toMatchObject({
        [LEAD_PLAYBOOK_LABEL]: "cr_fix_loop",
        [LEAD_COMMIT_POLICY_LABEL]: "scoped_only",
      });

      const invalidReadonly = await catalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Invalid readonly commit lead",
        initialPrompt: "Run read-only review",
        playbook: "readonly_cr",
        commitPolicy: "scoped_only",
      });
      expect(invalidReadonly).toMatchObject({
        isError: true,
        structuredContent: {
          error: 'commitPolicy "scoped_only" cannot be used with playbook "readonly_cr".',
        },
      });

      await expect(
        catalog.executeTool("update_agent", {
          agentId: batchId,
          labels: { [LEAD_PLAYBOOK_LABEL]: "readonly_cr" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
    } finally {
      await finishSubscriptions.close();
      await cleanupWorkdir({ agentManager, agentStorage, workdir });
    }
  });

  test("rejects playbook dispatch from non-Main-Control callers and strips forged playbook labels", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "create-agent-playbook-non-main-"));
    const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
    const workspaceRegistry = createWorkspaceRegistry(workdir);
    const launchedConfigs: Array<{ daemonAppendSystemPrompt?: string }> = [];
    const clients = createTestAgentClients();
    const origCreate = clients.codex!.createSession.bind(clients.codex);
    clients.codex!.createSession = async (config, context, options) => {
      launchedConfigs.push(config);
      return origCreate(config, context, options);
    };
    const agentManager = new AgentManager({
      clients,
      registry: agentStorage,
      workspaceRegistry,
      logger,
    });
    const finishSubscriptions = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(workdir),
      serverId: "self",
      logger,
      messages: () => ({ enqueue: () => ({ messageId: "m1" }) }) as never,
      callerIsActive: async () => true,
      open: async (_record, signal) => ({
        next: () =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
        close: async () => {},
      }),
    });
    await finishSubscriptions.start();

    try {
      const regularParent = await agentManager.createAgent(
        { provider: "codex", cwd: workdir },
        undefined,
        { workspaceId: "ws-playbook" },
      );

      const catalog = createPaseoToolCatalog({
        serverId: "self",
        callerAgentId: regularParent.id,
        verifiedCallerAgentId: regularParent.id,
        paseoHome: workdir,
        agentManager,
        agentStorage,
        finishSubscriptions: () => finishSubscriptions,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        workspaceRegistry,
        logger,
      });

      const unauthorized = await catalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Unauthorized playbook",
        initialPrompt: "Try playbook without Main Control",
        playbook: "batch_implement",
      });
      expect(unauthorized).toMatchObject({
        isError: true,
        structuredContent: {
          error: expect.stringMatching(/Main Control/),
        },
      });

      const forged = await catalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Forged labels child",
        initialPrompt: "Ordinary work",
        notifyOnFinish: false,
        labels: {
          [LEAD_PLAYBOOK_LABEL]: "batch_implement",
          [LEAD_COMMIT_POLICY_LABEL]: "scoped_only",
          team: "core",
        },
      });
      const forgedId = (forged.structuredContent as { agentId: string }).agentId;
      const storedForged = await agentStorage.get(forgedId);
      expect(storedForged?.labels).not.toHaveProperty(LEAD_PLAYBOOK_LABEL);
      expect(storedForged?.labels).not.toHaveProperty(LEAD_COMMIT_POLICY_LABEL);
      expect(storedForged?.labels?.team).toBe("core");
    } finally {
      await finishSubscriptions.close();
      await cleanupWorkdir({ agentManager, agentStorage, workdir });
    }
  });

  test("preserves existing TASK_ID_LABEL and original topic attribution on non-resident follow-up without taskBinding", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "send-prompt-inherit-task-"));
    const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
    const workspaceRegistry = createWorkspaceRegistry(workdir);
    const releaseMain = Promise.withResolvers<void>();
    const releaseChild = Promise.withResolvers<void>();
    const mainFollowupPrompt = "Check progress on the payment task";
    const childFollowupPrompt = "Report current status";
    const clients = createTestAgentClients({
      async beforeTurnComplete(prompt) {
        const text =
          typeof prompt === "string"
            ? prompt
            : prompt.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        if (text.includes(mainFollowupPrompt)) await releaseMain.promise;
        if (text.includes(childFollowupPrompt)) await releaseChild.promise;
      },
    });
    const agentManager = new AgentManager({
      serverId: "self",
      clients,
      registry: agentStorage,
      workspaceRegistry,
      topicDelegations: new TopicDelegationStore(workdir),
      logger,
    });
    const reportsStore = createJsonFinishSubscriptionStore(workdir, "reports.json");
    const dispatchedReports: Array<{
      childAgentId: string;
      callerAgentId: string;
      taskId?: string;
      rootMessageId?: string;
    }> = [];
    const finishSubscriptions = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(workdir),
      followups: {
        watches: createJsonFinishSubscriptionStore(workdir, "watches.json"),
        reports: reportsStore,
        dispatch: async (record) => {
          dispatchedReports.push({
            childAgentId: record.childAgentId,
            callerAgentId: record.callerAgentId,
            taskId: record.taskId,
            rootMessageId: record.rootMessageId,
          });
        },
      },
      serverId: "self",
      logger,
      messages: () => ({ enqueue: () => ({ messageId: "m1" }) }) as never,
      callerIsActive: async () => true,
      open: async () => {
        throw new Error("Explicit reports do not observe turns");
      },
    });
    await finishSubscriptions.start();

    try {
      const main = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: "ws-playbook",
      });
      await agentManager.setAgentMainControl(main.id, true);

      const nonResidentLead = await agentManager.createAgent(
        { provider: "codex", cwd: workdir, title: "Payment lead" },
        undefined,
        {
          workspaceId: "ws-playbook",
          labels: {
            [PARENT_AGENT_ID_LABEL]: main.id,
            [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
            [TASK_ID_LABEL]: "task-payment",
            [TOPIC_ROOT_MESSAGE_ID_LABEL]: "root-payment",
          },
        },
      );
      const residentSpecialist = await agentManager.createAgent(
        { provider: "codex", cwd: workdir, title: "Resident reviewer" },
        undefined,
        {
          workspaceId: "ws-playbook",
          labels: {
            [PARENT_AGENT_ID_LABEL]: main.id,
            [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
            [RESIDENT_AGENT_LABEL]: "true",
            [TASK_ID_LABEL]: "task-old-resident",
            [TOPIC_ROOT_MESSAGE_ID_LABEL]: "root-old-resident",
          },
        },
      );

      // The inherited topic predates this follow-up. Give the original assignment
      // a durable receipt, independently of the ordinary message queued below.
      const taskLedger = new WorkspaceTaskLedgerStore(workdir);
      const originalReceipt = { messageId: "payment-assignment", runToken: "payment-run" };
      const originalDispatch = {
        workspaceId: "ws-playbook",
        mainAgentId: main.id,
        agentId: nonResidentLead.id,
        serverId: "self",
        messageId: originalReceipt.messageId,
        rootMessageId: "root-payment",
        rootPromptText: "Refactor payments",
        taskId: "task-payment",
        turnId: "payment-turn",
      };
      const delegations = agentManager.topicDelegations!;
      await delegations.admit(originalDispatch);
      await delegations.associateRun(originalDispatch, originalReceipt.runToken);
      await delegations.start(originalDispatch);
      await delegations.finish(originalDispatch, "ended");
      await taskLedger.upsert(
        originalDispatch.workspaceId,
        {
          taskId: originalDispatch.taskId,
          title: "Payment refactor",
          rootMessageId: originalDispatch.rootMessageId,
          leadAgentId: nonResidentLead.id,
          participants: [{ agentId: nonResidentLead.id, boundBy: main.id }],
        },
        [taskEvent(nonResidentLead.id, "dispatched", 0, "running", originalReceipt.messageId)],
        {
          messageId: originalReceipt.messageId,
          agentId: nonResidentLead.id,
          mainAgentId: main.id,
          expectedTaskCreatedAt: null,
        },
      );

      const queuedMessages: Array<{
        agentId: string;
        messageId: string;
        topicDelegation?: {
          workspaceId: string;
          mainAgentId: string;
          rootMessageId: string;
          rootPromptText: string;
          taskId?: string;
        };
      }> = [];
      let seq = 0;
      const mainCatalog = createPaseoToolCatalog({
        serverId: "self",
        callerAgentId: main.id,
        verifiedCallerAgentId: main.id,
        paseoHome: workdir,
        agentManager,
        agentStorage,
        finishSubscriptions: () => finishSubscriptions,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        workspaceRegistry,
        queueAgentPrompt: async (agentId, message) => {
          const messageId = `queued-${++seq}`;
          queuedMessages.push({
            agentId,
            messageId,
            topicDelegation: message.topicDelegation,
          });
          if (message.topicDelegation && agentManager.topicDelegations) {
            await agentManager.topicDelegations.admit({
              ...message.topicDelegation,
              agentId,
              serverId: "self",
              messageId,
            });
          }
          return messageId;
        },
        logger,
      });

      const mainTurn = await sendPromptToAgent({
        agentManager,
        agentStorage,
        logger,
        agentId: main.id,
        prompt: mainFollowupPrompt,
        messageId: "root-new-nudge",
        runOptions: directHumanPromptRunOptions(),
      });
      if (mainTurn.disposition !== "turn_started") throw new Error("Expected the main turn");
      await mainTurn.started;

      const sentLead = await mainCatalog.executeTool("send_agent_prompt", {
        agentId: nonResidentLead.id,
        prompt: childFollowupPrompt,
        notifyOnFinish: false,
      });
      expect(sentLead.isError).toBeFalsy();
      expect(sentLead.structuredContent).toMatchObject({
        deliveryStatus: "queued",
        topicDelegation: {
          agentId: nonResidentLead.id,
          serverId: "self",
          rootMessageId: "root-payment",
          taskId: "task-payment",
        },
      });
      expect(queuedMessages[0]?.topicDelegation).toMatchObject({
        rootMessageId: "root-payment",
        taskId: "task-payment",
      });

      // Resident specialists are shared across topics, so a new unbound prompt uses the current turn's topic.
      const sentResident = await mainCatalog.executeTool("send_agent_prompt", {
        agentId: residentSpecialist.id,
        prompt: "Review something unrelated",
        notifyOnFinish: false,
      });
      expect(sentResident.isError).toBeFalsy();
      expect(sentResident.structuredContent).toMatchObject({
        deliveryStatus: "queued",
        topicDelegation: {
          agentId: residentSpecialist.id,
          serverId: "self",
          rootMessageId: "root-new-nudge",
        },
      });
      expect(
        (sentResident.structuredContent as { topicDelegation?: { taskId?: string } })
          .topicDelegation?.taskId,
      ).toBeUndefined();

      // Simulate executing the ordinary follow-up while the original assignment can still report.
      const leadDispatchId = queuedMessages[0]!.messageId;
      await agentManager.topicDelegations?.submitting({
        workspaceId: "ws-playbook",
        agentId: nonResidentLead.id,
        serverId: "self",
        messageId: leadDispatchId,
      });
      const childTurn = await sendPromptToAgent({
        agentManager,
        agentStorage,
        logger,
        agentId: nonResidentLead.id,
        prompt: childFollowupPrompt,
        source: { kind: "agent-message", agentId: main.id },
        messageId: leadDispatchId,
      });
      if (childTurn.disposition !== "turn_started") throw new Error("Expected the child turn");
      await childTurn.started;

      const leadCatalog = createPaseoToolCatalog({
        serverId: "self",
        callerAgentId: nonResidentLead.id,
        verifiedCallerAgentId: nonResidentLead.id,
        paseoHome: workdir,
        agentManager,
        agentStorage,
        finishSubscriptions: () => finishSubscriptions,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        workspaceRegistry,
        taskLedger,
        logger,
      });
      const followupReceipt = agentManager.captureDelegationReport(nonResidentLead.id);
      expect(followupReceipt).toMatchObject({ messageId: leadDispatchId });
      await expect(
        leadCatalog.executeTool("report_to_parent", {
          status: "completed",
          summary: "Use the ordinary follow-up as a task receipt",
          dispatch: followupReceipt,
        }),
      ).rejects.toThrow("assignment receipt could not be verified");
      expect(dispatchedReports).toEqual([]);
      const reportResult = await leadCatalog.executeTool("report_to_parent", {
        status: "completed",
        summary: "Payment refactor is 80% complete",
        dispatch: originalReceipt,
      });
      expect(reportResult.isError).toBeFalsy();
      expect(dispatchedReports).toContainEqual({
        childAgentId: nonResidentLead.id,
        callerAgentId: main.id,
        taskId: "task-payment",
        rootMessageId: "root-payment",
      });
    } finally {
      releaseChild.resolve();
      releaseMain.resolve();
      await finishSubscriptions.close();
      await cleanupWorkdir({ agentManager, agentStorage, workdir });
    }
  });
});

test("report_to_parent validates and persists report kinds and blocker categories", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "report-to-parent-category-"));
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const workspaceRegistry = createWorkspaceRegistry(workdir);
  const agentManager = new AgentManager({
    clients: createTestAgentClients(),
    registry: agentStorage,
    workspaceRegistry,
    logger,
  });
  const reports = createJsonFinishSubscriptionStore(workdir, "reports.json");
  const dispatch = Promise.withResolvers<void>();
  const finishSubscriptions = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(workdir),
    followups: {
      watches: createJsonFinishSubscriptionStore(workdir, "watches.json"),
      reports,
      dispatch: () => dispatch.promise,
    },
    messages: () => {
      throw new Error("Unexpected automatic finish notification");
    },
    open: async () => {
      throw new Error("Explicit reports do not observe turns");
    },
    callerIsActive: async () => true,
    serverId: "self",
    logger,
  });
  const client = new Client({ name: "report-to-parent-test", version: "0.0.0" });
  try {
    await finishSubscriptions.start();
    const parent = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-playbook",
    });
    const child = await agentManager.createAgent(
      { provider: "codex", cwd: workdir, title: "Child" },
      undefined,
      { labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
    );
    const server = await createAgentMcpServer({
      serverId: "self",
      callerAgentId: child.id,
      verifiedCallerAgentId: child.id,
      paseoHome: workdir,
      agentManager,
      agentStorage,
      finishSubscriptions: () => finishSubscriptions,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      workspaceRegistry,
      logger,
    });
    try {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const report = (args: Record<string, string>) =>
        client.request(
          { method: "tools/call", params: { name: "report_to_parent", arguments: args } },
          CallToolResultSchema,
        );

      const invalid = await report({
        status: "blocked",
        summary: "Invalid",
        blockerCategory: "other",
      });
      expect(invalid).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: expect.stringContaining("Invalid arguments for tool report_to_parent"),
          },
        ],
      });
      await expect(report({ summary: "Invalid kind", kind: "other" })).resolves.toMatchObject({
        isError: true,
      });
      expect(await reports.list()).toEqual([]);

      const cases = [
        {
          args: {
            status: "blocked",
            kind: "proposal",
            summary: "Needs a decision",
            blockerCategory: "clarification",
          },
          status: "blocked",
          fields: { blockerCategory: "clarification", reportKind: "confirmation" },
        },
        {
          args: { status: "blocked", summary: "Legacy blocked report" },
          status: "blocked",
          fields: { reportKind: "confirmation" },
        },
        {
          args: { summary: "Legacy completion\n\nProposal: body headings do not count" },
          status: "completed",
          fields: { reportKind: "finding" },
        },
        {
          args: { summary: "## 设计建议：复用现有队列" },
          status: "completed",
          fields: { reportKind: "proposal" },
        },
        {
          args: { summary: "请确认是否继续" },
          status: "completed",
          fields: { reportKind: "confirmation" },
        },
        {
          args: {
            status: "completed",
            summary: "Confirmation: this would be a question without the explicit kind",
            kind: "finding",
            blockerCategory: "technical",
          },
          status: "completed",
          fields: { reportKind: "finding" },
        },
        {
          args: { summary: "Default completion", blockerCategory: "redline" },
          status: "completed",
          fields: { reportKind: "finding" },
        },
      ] as const;
      const expected = [];
      for (const { args, status, fields } of cases) {
        const result = await report(args);
        expect(result).toMatchObject({
          structuredContent: {
            success: true,
            deliveryStatus: "queued",
            messageId: expect.any(String),
          },
        });
        expected.push({
          id: result.structuredContent?.messageId,
          title: "Child",
          prompt: `Report to parent (${status}):\n\n${args.summary}`,
          event: "finished",
          parentReportStatus: status,
          reportCreatedAt: child.createdAt.toISOString(),
          reportedAt: expect.any(String),
          ...fields,
        });
      }
      const saved = await createJsonFinishSubscriptionStore(workdir, "reports.json").list();
      expect(saved.map((record) => record.report)).toEqual(expected);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await finishSubscriptions.close();
    dispatch.resolve();
    await cleanupWorkdir({ agentManager, agentStorage, workdir });
  }
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { describe, expect, test, vi } from "vitest";
import { createHostClient } from "@getpaseo/client/node";
import {
  PARENT_AGENT_ID_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { ProviderFailoverStatus } from "@getpaseo/protocol/provider-failover";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createTestAgentClient,
  createTestAgentClients,
} from "../../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import { BuiltinPluginLoader } from "../../plugins/builtin/index.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import { AgentManager } from "../agent-manager.js";
import { startAgentRun } from "../agent-prompt.js";
import { AgentStorage } from "../agent-storage.js";
import { createAgentCommand } from "../create-agent/create.js";
import { PROJECT_MAIN_ROLE_LABEL } from "../hierarchy-policy.js";
import { WorkspaceTaskLedgerStore } from "../task-ledger/index.js";
import type { PaseoToolCatalog } from "../tools/types.js";
import { ScheduleService } from "../../schedule/service.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import { buildRouteCircuitKey } from "./failover-engine.js";
import { ProviderFailoverService } from "./failover-service.js";

const logger = createTestLogger();

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createAntigravityTestPluginRoot(): string {
  const pluginRoot = makeTempDir("paseo-failover-agy-plugin-");
  const pluginDir = path.join(pluginRoot, "antigravity-test-provider");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path.join(pluginDir, "paseo-plugin.json"),
    JSON.stringify({ id: "antigravity-test-provider", requirements: { paseo: ">=0.16.2" } }),
    "utf8",
  );
  writeFileSync(
    path.join(pluginDir, "index.server.ts"),
    `
export default function contribute(server) {
  const modes = [
    { id: "default", label: "Default" },
    { id: "accept-edits", label: "Accept edits" },
    { id: "plan", label: "Plan" },
    { id: "full-access", label: "Full access", isUnattended: true },
  ];
  const models = [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }];
  const capabilities = ["session.persistence", "session.configure", "prompt.message"];
  let turnSeq = 0;
  server.registerProvider({
    id: "antigravity",
    label: "Antigravity",
    async connect() {
      let listener = null;
      const sessionModes = new Map();
      const emit = (event) => listener?.(event);
      return {
        version: 1,
        capabilities: [...capabilities],
        async send(input) {
          if (input.type === "catalog") {
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models,
                modes,
                thinkingOptions: [],
                defaultModel: "gemini-4-neon",
                defaultMode: "full-access",
              },
            });
            return;
          }
          if (input.type === "session.open") {
            const mode = input.config.mode ?? "full-access";
            sessionModes.set(input.sessionId, mode);
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities: [...capabilities],
              restoration: "core",
              persistence: { version: 1, data: { conversationId: "agy-" + input.sessionId } },
              cwd: input.config.cwd,
            });
            emit({
              type: "session.config",
              sessionId: input.sessionId,
              config: {
                model: input.config.model ?? "gemini-4-neon",
                mode,
                models,
                modes,
                thinkingOptions: [],
                settings: [],
              },
            });
            emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
            return;
          }
          if (input.type === "session.configure") {
            const mode = input.changes.mode ?? sessionModes.get(input.sessionId) ?? "full-access";
            sessionModes.set(input.sessionId, mode);
            emit({
              type: "session.config",
              sessionId: input.sessionId,
              config: {
                model: input.changes.model ?? "gemini-4-neon",
                mode,
                models,
                modes,
                thinkingOptions: [],
                settings: [],
              },
            });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          if (input.type === "session.prompt") {
            turnSeq += 1;
            const turnId = "agy-turn-" + turnSeq;
            emit({
              type: "session.prompt_result",
              sessionId: input.sessionId,
              clientMessageId: input.prompt.clientMessageId,
              result: { type: "turn", turnId },
            });
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });
            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              item: { type: "assistant_message", id: "msg-" + turnSeq, text: "Done" },
            });
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
            return;
          }
          if (input.type === "session.close") {
            emit({ type: "session.closed", sessionId: input.sessionId });
          }
          if ("requestId" in input) {
            emit({ type: "request.completed", requestId: input.requestId });
          }
        },
        onEvent(next) {
          listener = next;
          return () => {
            if (listener === next) listener = null;
          };
        },
        async close() {},
      };
    },
  });
  return () => {};
}
`,
    "utf8",
  );
  return pluginRoot;
}

function createCodexToolsCaptureClient(catalogs: Map<string, PaseoToolCatalog>) {
  const codex = createTestAgentClient("codex");
  codex.capabilities = { ...codex.capabilities, supportsNativePaseoTools: true };
  const origFetchCodexCatalog = codex.fetchCatalog.bind(codex);
  codex.fetchCatalog = async (options, context) => {
    const catalog = await origFetchCodexCatalog(options, context);
    return {
      ...catalog,
      modes: [...(catalog.modes ?? []), { id: "read-only", label: "Read Only" }],
    };
  };
  const origCreateCodex = codex.createSession.bind(codex);
  codex.createSession = (config, context, options) => {
    if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
    return origCreateCodex(config, context, options);
  };
  return codex;
}

function expectAgentRoute(
  manager: AgentManager,
  agentId: string,
  expected: { provider: string; modeId: string },
) {
  const agent = manager.getAgent(agentId);
  expect(agent).toBeDefined();
  expect(agent!.provider).toBe(expected.provider);
  expect(agent!.config.modeId).toBe(expected.modeId);
}

function expectBoundToolResult(
  result: { isError?: boolean; content?: unknown; structuredContent?: Record<string, unknown> },
  expected: Record<string, unknown>,
) {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(result.structuredContent).toMatchObject(expected);
  expect(result.structuredContent?.taskBindingError).toBeUndefined();
}

function makeWorkspaceRegistry(cwd: string): Pick<WorkspaceRegistry, "get"> {
  return {
    get: async (workspaceId) => ({
      workspaceId,
      projectId: "proj-failover",
      cwd,
      kind: "directory",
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
    }),
  };
}

describe("Provider failover server integration", () => {
  test("routes idle same-provider via setModel, cross-provider via switchAgentProvider, defers in-flight, and never misclassifies direct user send to a former subagent", async () => {
    const workdir = makeTempDir("paseo-failover-am-");
    const storagePath = path.join(workdir, "agents.json");
    const repoDir = path.join(workdir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const storage = new AgentStorage(storagePath, logger);

    const holdTurn = Promise.withResolvers<void>();
    const clients = createTestAgentClients({
      beforeTurnComplete: (prompt) =>
        String(prompt).includes("HOLD_IN_FLIGHT") ? holdTurn.promise : undefined,
    });
    const baseCodex = clients.codex!;
    const origCreateCodexSession = baseCodex.createSession.bind(baseCodex);
    baseCodex.createSession = async (config, context) => {
      const session = await origCreateCodexSession(config, context);
      let currentModel = config.model ?? "gpt-5.4";
      const baseGetRuntimeInfo = session.getRuntimeInfo.bind(session);
      return Object.assign(session, {
        setModel: async (modelId: string | null) => {
          currentModel = modelId ?? "gpt-5.4";
          return null;
        },
        getRuntimeInfo: async () => {
          const info = await baseGetRuntimeInfo();
          return { ...info, model: currentModel };
        },
      });
    };
    const failover = new ProviderFailoverService({
      initialConfig: {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 6,
        rules: [
          {
            id: "codex-tiered",
            enabled: true,
            source: { provider: "codex" },
            targets: [
              { kind: "model", provider: "codex", model: "gpt-5.4-mini" },
              { kind: "model", provider: "claude", model: "sonnet" },
            ],
          },
        ],
      },
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      logger,
    });

    const agentManager = new AgentManager({
      clients,
      registry: storage,
      workspaceRegistry: makeWorkspaceRegistry(repoDir) as WorkspaceRegistry,
      providerFailover: failover,
      logger,
    });

    try {
      const main = await agentManager.createAgent(
        { provider: "codex", model: "gpt-5.4", modeId: "full-access", cwd: repoDir },
        undefined,
        {
          workspaceId: "ws-1",
          labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
        },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", model: "gpt-5.4", modeId: "full-access", cwd: repoDir },
        undefined,
        {
          workspaceId: "ws-1",
          labels: { [PARENT_AGENT_ID_LABEL]: main.id },
        },
      );

      // 1) Same-provider route circuit OPEN -> idle dispatch switches model in-place keeping provider codex
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "t1",
        eligible: true,
      });
      const sameProviderRes = await agentManager.applyFailoverRoutingForDispatch(child.id);
      expect(sameProviderRes.switched).toBe(true);
      expect(agentManager.getAgent(child.id)?.provider).toBe("codex");
      expect(agentManager.getAgent(child.id)?.config.model).toBe("gpt-5.4-mini");
      expect(failover.getAgentFailoverState(child.id)).toMatchObject({
        trigger: "auto_failover",
        phase: "switched",
        to: { provider: "codex", model: "gpt-5.4-mini" },
      });

      // Manual setAgentModel clears failover warning state
      await agentManager.setAgentModel(child.id, "gpt-5.4");
      expect(failover.getAgentFailoverState(child.id)).toBeUndefined();

      // 2) Provider circuit OPEN -> idle dispatch skips same provider and switches to claude via switchAgentProvider
      failover.ingestHealthSignal({
        kind: "stream_reconnect",
        provider: "codex",
        model: "gpt-5.4-mini",
        turnId: "t2",
        stepKey: "s2",
        retryCount: 1,
        eligible: true,
      });
      const crossProviderRes = await agentManager.applyFailoverRoutingForDispatch(child.id);
      expect(crossProviderRes.switched).toBe(true);
      expect(agentManager.getAgent(child.id)?.provider).toBe("claude");
      expect(agentManager.getAgent(child.id)?.config.model).toBe("sonnet");
      expect(failover.getAgentFailoverState(child.id)).toMatchObject({
        trigger: "auto_failover",
        phase: "switched",
        to: { provider: "claude", model: "sonnet" },
      });

      // 3) Reset auto circuits, enable manual override (scope: main_control_dispatches) targeting claude/haiku
      await failover.resetCircuit({ scope: "all" });
      await agentManager.switchAgentProvider(child.id, {
        provider: "codex",
        model: "gpt-5.4",
        modeId: "full-access",
      });
      expect(failover.getAgentFailoverState(child.id)).toBeUndefined();

      await failover.setManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "model", provider: "claude", model: "haiku" },
      });

      // Direct user send to former subagent (no isMainControlDispatch) MUST NOT trigger main_control_dispatches override
      const userTurnEvents = [];
      for await (const event of agentManager.streamAgent(child.id, "direct user message")) {
        userTurnEvents.push(event);
      }
      expect(userTurnEvents.some((event) => event.type === "turn_completed")).toBe(true);
      expect(agentManager.getAgent(child.id)?.provider).toBe("codex");
      expect(failover.getAgentFailoverState(child.id)).toBeUndefined();

      // 4) P1-4: In-flight turn + trusted Main Control dispatch defers until idle WITHOUT writing
      //    pendingProviderSwitch, then re-evaluates ONCE against latest rules on the next business turn
      const activeStream = (async () => {
        for await (const _event of agentManager.streamAgent(child.id, "HOLD_IN_FLIGHT", {
          skipFailoverRouting: true,
        })) {
          // consume
        }
      })();
      await vi.waitFor(() => expect(agentManager.hasInFlightRun(child.id)).toBe(true));

      const deferredRes = await agentManager.applyFailoverRoutingForDispatch(child.id, {
        failoverDispatchContext: { isMainControlDispatch: true },
      });
      expect(deferredRes.deferred).toBe(true);
      expect(failover.getAgentFailoverState(child.id)).toMatchObject({
        trigger: "manual_override",
        phase: "deferred_until_idle",
      });
      // Must NOT persist pendingProviderSwitch while in-flight
      expect((await storage.get(child.id))?.pendingProviderSwitch).toBeUndefined();

      holdTurn.resolve();
      await activeStream;

      // Still on codex until the next real business turn arrives
      expect(agentManager.getAgent(child.id)?.provider).toBe("codex");

      // Hot-update manualOverride target while deferred -> next business turn MUST use the NEW target (sonnet)
      await failover.setManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "model", provider: "claude", model: "sonnet" },
      });
      const nextDispatchEvents = [];
      for await (const event of agentManager.streamAgent(child.id, "next mc dispatch", {
        failoverDispatchContext: { isMainControlDispatch: true },
      })) {
        nextDispatchEvents.push(event);
      }
      expect(nextDispatchEvents.some((event) => event.type === "turn_completed")).toBe(true);
      expect(agentManager.getAgent(child.id)?.provider).toBe("claude");
      expect(agentManager.getAgent(child.id)?.config.model).toBe("sonnet");
      expect(failover.getAgentFailoverState(child.id)?.phase).toBe("switched");
    } finally {
      holdTurn.resolve();
      failover.dispose();
      agentManager.prepareForShutdown();
      await Promise.all(agentManager.listAgents().map((a) => agentManager.closeAgent(a.id)));
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  test("reusable schedule switches Codex -> Claude via switchAgentProvider preserving awaitingClaudeFirstPrompt and requiring session persistence", async () => {
    const workdir = makeTempDir("paseo-failover-sched-");
    const repoDir = path.join(workdir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const storage = new AgentStorage(path.join(workdir, "agents.json"), logger);
    const clients = createTestAgentClients();
    // Mark opencode as non-persistent to verify reusable schedules skip non-persistent targets
    const opencodeClient = clients.opencode!;
    Object.defineProperty(opencodeClient, "capabilities", {
      value: { ...opencodeClient.capabilities, supportsSessionPersistence: false },
      configurable: true,
    });

    const failover = new ProviderFailoverService({
      initialConfig: {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 2,
        rules: [
          {
            id: "sched-codex-fallback",
            enabled: true,
            source: { provider: "codex" },
            targets: [
              // Must be skipped because opencode does not support session persistence
              { kind: "model", provider: "opencode", model: "test-model" },
              { kind: "model", provider: "claude", model: "sonnet" },
            ],
          },
        ],
      },
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: (provider) => provider !== "opencode",
      },
      logger,
    });

    const agentManager = new AgentManager({
      clients,
      registry: storage,
      workspaceRegistry: makeWorkspaceRegistry(repoDir) as WorkspaceRegistry,
      providerFailover: failover,
      logger,
    });

    const workspaceRegistry = {
      get: async (workspaceId: string) => ({
        workspaceId,
        projectId: "proj-sched",
        cwd: repoDir,
        kind: "directory" as const,
        displayName: "Sched WS",
        title: null,
        branch: null,
        worktreeRoot: null,
        baseBranch: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
        createdAt: "",
        updatedAt: "",
        archivedAt: null,
        metadata: { "paseo.schedule-id": scheduleId },
        background: false,
      }),
    };
    let scheduleId = "";
    const providerSnapshotManager = createProviderSnapshotManagerStub().manager;

    const scheduleService = new ScheduleService({
      paseoHome: workdir,
      agentManager,
      agentStorage: storage,
      getWorkspace: (id) => workspaceRegistry.get(id),
      createDirectoryWorkspace: async ({ schedule }) =>
        workspaceRegistry.get(schedule?.workspaceId ?? "ws-sched"),
      createAgent: (input) =>
        createAgentCommand(
          {
            agentManager,
            agentStorage: storage,
            providerSnapshotManager,
            workspaceRegistry: workspaceRegistry as unknown as WorkspaceRegistry,
            logger,
          },
          input,
        ),
      logger,
    });

    try {
      const createdSchedule = await scheduleService.create({
        name: "Reusable Failover Plan",
        cadence: { type: "cron", expression: "0 0 1 1 *" },
        prompt: "Run periodic check",
        target: {
          type: "new-agent",
          config: {
            executionMode: "reuse-session",
            provider: "codex",
            model: "gpt-5.4",
            cwd: repoDir,
          },
        },
      });
      scheduleId = createdSchedule.id;

      // Run 1: healthy codex creates reusable codex session
      await scheduleService.runOnce(scheduleId);
      const runsAfter1 = await scheduleService.logs(scheduleId);
      expect(runsAfter1[0]?.error).toBeNull();
      expect(runsAfter1[0]?.status).toBe("succeeded");
      const reusableAgentId = runsAfter1[0]?.agentId ?? agentManager.listAgents()[0]?.id;
      expect(reusableAgentId).toBeTruthy();
      expect(agentManager.getAgent(reusableAgentId!)?.provider).toBe("codex");

      // Trip codex provider circuit -> opencode skipped (no persistence), claude selected
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "sched-fail-1",
        eligible: true,
      });

      // Run 2: reusable schedule switches Codex -> Claude via switchAgentProvider and completes cleanly
      await scheduleService.runOnce(scheduleId);
      const runsAfter2 = await scheduleService.logs(scheduleId);
      expect(runsAfter2[0]?.status).toBe("succeeded");
      expect(agentManager.getAgent(reusableAgentId!)?.provider).toBe("claude");
      expect(agentManager.getAgent(reusableAgentId!)?.config.model).toBe("sonnet");
      expect(failover.getAgentFailoverState(reusableAgentId!)).toMatchObject({
        trigger: "auto_failover",
        phase: "switched",
        to: { provider: "claude", model: "sonnet" },
      });
    } finally {
      await scheduleService.stop();
      failover.dispose();
      agentManager.prepareForShutdown();
      await Promise.all(agentManager.listAgents().map((a) => agentManager.closeAgent(a.id)));
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  test("exposes failover RPCs, gates status_changed pushes to explicit subscribers, and projects/clears AgentSnapshotPayload.providerFailover", async () => {
    const instance = await createTestPaseoDaemon({
      agentProfiles: [
        {
          id: "claude-override",
          name: "Claude Override",
          provider: "claude",
          model: "sonnet",
          thinkingOptionId: "high",
        },
      ],
    });
    const client = createHostClient(`127.0.0.1:${instance.port}`, {
      clientId: "failover-modern-client",
      reconnect: { enabled: false },
    });

    // Legacy raw WS socket without explicitEventSubscriptions
    const legacyReceivedTypes: string[] = [];
    const legacyWs = new WebSocket(`ws://127.0.0.1:${instance.port}/ws?clientSessionKey=legacy-1`);

    try {
      await new Promise<void>((resolve, reject) => {
        legacyWs.once("open", () => resolve());
        legacyWs.once("error", reject);
      });
      legacyWs.on("message", (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as { type?: string; message?: { type?: string } };
          const innerType = parsed.type === "session" ? parsed.message?.type : parsed.type;
          if (innerType) legacyReceivedTypes.push(innerType);
        } catch {
          // ignore
        }
      });

      await client.connect();
      expect(client.supportsProviderFailover()).toBe(true);
      expect(client.getLastServerInfoMessage()?.features?.providerFailover).toBe(true);

      const pushedStatuses: ProviderFailoverStatus[] = [];
      const unsubscribeStatus = client.onProviderFailoverStatusChanged((status) => {
        pushedStatuses.push(status);
      });

      const initialStatus = await client.getProviderFailoverStatus();
      expect(initialStatus.enabled).toBe(false);
      expect(initialStatus.manualOverride).toMatchObject({
        enabled: false,
        active: false,
        scope: "main_control_dispatches",
        target: null,
      });

      // Enable manual override (scope: all) -> triggers status_changed push to subscribed modern client
      const updatedOverride = await client.setProviderFailoverManualOverride({
        enabled: true,
        scope: "all",
        target: { kind: "profile", profileId: "claude-override" },
      });
      expect(updatedOverride.manualOverride).toMatchObject({
        enabled: true,
        active: true,
        scope: "all",
        target: { kind: "profile", profileId: "claude-override" },
      });
      const hasEnabledOverridePush = () =>
        pushedStatuses.some((entry) => entry.manualOverride.enabled === true);
      await vi.waitFor(() => {
        expect(hasEnabledOverridePush()).toBe(true);
      });

      // Create an agent requesting codex -> routed to claude/sonnet with providerFailover on snapshot
      const ws = await client.createWorkspace({
        source: { kind: "directory", path: instance.staticDir },
      });
      const created = await client.createAgent({
        config: { provider: "codex", model: "gpt-5.4", cwd: instance.staticDir },
        workspaceId: ws.workspace.workspaceId,
      });
      expect(created.provider).toBe("claude");
      expect(created.model).toBe("sonnet");
      expect(created.providerFailover).toMatchObject({
        trigger: "manual_override",
        phase: "switched",
        from: { provider: "codex", model: "gpt-5.4" },
        to: { provider: "claude", model: "sonnet", profileId: "claude-override" },
      });

      // Cancel manual override -> clears warning on snapshot without reverting agent's provider
      await client.setProviderFailoverManualOverride({ enabled: false });
      await vi.waitFor(async () => {
        const fetched = await client.fetchAgent(created.id);
        expect(fetched?.agent.provider).toBe("claude");
        expect(fetched?.agent.providerFailover).toBeUndefined();
      });

      // Reset circuit works cleanly over WS
      const resetRes = await client.resetProviderFailoverCircuit({ scope: "all" });
      expect(Array.isArray(resetRes.resetKeys)).toBe(true);
      expect(resetRes.status.manualOverride.enabled).toBe(false);

      // P2: Hot-updating failover thresholds while circuits are CLOSED still pushes status_changed
      const pushCountBeforeThreshold = pushedStatuses.length;
      await client.patchDaemonConfig({ failover: { tripThreshold: 9 } });
      await vi.waitFor(() => {
        expect(pushedStatuses.length).toBeGreaterThan(pushCountBeforeThreshold);
      });

      // Legacy socket MUST NEVER have received provider.failover.status_changed
      expect(legacyReceivedTypes).not.toContain("provider.failover.status_changed");

      unsubscribeStatus();
    } finally {
      legacyWs.close();
      await client.close();
      await instance.close();
    }
  }, 20_000);

  test("reusable schedule preserves HALF_OPEN probe on run 1 and switches closed Codex session before ensureAgentLoaded on run 2", async () => {
    const workdir = makeTempDir("paseo-failover-sched-closed-");
    const repoDir = path.join(workdir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const storage = new AgentStorage(path.join(workdir, "agents.json"), logger);
    const clients = createTestAgentClients();
    let now = 20_000_000;

    const failover = new ProviderFailoverService({
      initialConfig: {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 4,
        cooldownMs: 60_000,
        maxCooldownMs: 240_000,
        rules: [
          {
            id: "sched-closed-fallback",
            enabled: true,
            source: { provider: "codex" },
            targets: [{ kind: "model", provider: "claude", model: "sonnet" }],
          },
        ],
      },
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      now: () => now,
      logger,
    });

    const agentManager = new AgentManager({
      clients,
      registry: storage,
      workspaceRegistry: makeWorkspaceRegistry(repoDir) as WorkspaceRegistry,
      providerFailover: failover,
      logger,
    });

    let scheduleId = "";
    const workspaceRegistry = {
      get: async (workspaceId: string) => ({
        workspaceId,
        projectId: "proj-sched-closed",
        cwd: repoDir,
        kind: "directory" as const,
        displayName: "Sched Closed WS",
        title: null,
        branch: null,
        worktreeRoot: null,
        baseBranch: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
        createdAt: "",
        updatedAt: "",
        archivedAt: null,
        metadata: { "paseo.schedule-id": scheduleId },
        background: false,
      }),
    };
    const providerSnapshotManager = createProviderSnapshotManagerStub().manager;

    const scheduleService = new ScheduleService({
      paseoHome: workdir,
      agentManager,
      agentStorage: storage,
      getWorkspace: (id) => workspaceRegistry.get(id),
      createDirectoryWorkspace: async ({ schedule }) =>
        workspaceRegistry.get(schedule?.workspaceId ?? "ws-sched-closed"),
      createAgent: (input) =>
        createAgentCommand(
          {
            agentManager,
            agentStorage: storage,
            providerSnapshotManager,
            workspaceRegistry: workspaceRegistry as unknown as WorkspaceRegistry,
            logger,
          },
          input,
        ),
      logger,
    });

    try {
      const createdSchedule = await scheduleService.create({
        name: "Reusable Probe & Closed Failover Plan",
        cadence: { type: "cron", expression: "0 0 1 1 *" },
        prompt: "Check service health",
        target: {
          type: "new-agent",
          config: {
            executionMode: "reuse-session",
            provider: "codex",
            model: "gpt-5.4",
            cwd: repoDir,
          },
        },
      });
      scheduleId = createdSchedule.id;

      // Trip route codex:gpt-5.4 OPEN then advance past cooldown so it enters HALF_OPEN
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "pre-run1-fail",
        eligible: true,
      });
      const routeKey = buildRouteCircuitKey("codex", "gpt-5.4");
      expect(failover.getStatus().circuits.find((c) => c.key === routeKey)?.state).toBe("OPEN");
      now += 61_000;

      // Run 1: HALF_OPEN probe acquired during createAgent MUST survive into the actual first turn and recover circuit
      await scheduleService.runOnce(scheduleId);
      const runsAfter1 = await scheduleService.logs(scheduleId);
      expect(runsAfter1[0]?.error).toBeNull();
      expect(runsAfter1[0]?.status).toBe("succeeded");
      const reusableAgentId = runsAfter1[0]?.agentId ?? "";
      expect(reusableAgentId).toBeTruthy();
      expect(agentManager.getAgent(reusableAgentId)?.provider).toBe("codex");
      expect(failover.getStatus().circuits.find((c) => c.key === routeKey)?.state).toBe("CLOSED");

      // Close the reusable Codex agent AND simulate Codex resumeSession failing
      await agentManager.closeAgent(reusableAgentId);
      expect(agentManager.getAgent(reusableAgentId)).toBeNull();
      const resumeSpy = vi
        .spyOn(clients.codex!, "resumeSession")
        .mockRejectedValue(new Error("Codex app-server dead"));

      // Trip codex OPEN -> Run 2 MUST evaluate failover BEFORE ensureAgentLoaded and switch to Claude unattended
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "pre-run2-fail",
        eligible: true,
      });
      await scheduleService.runOnce(scheduleId);
      const runsAfter2 = await scheduleService.logs(scheduleId);
      expect(runsAfter2[0]?.status).toBe("succeeded");
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(agentManager.getAgent(reusableAgentId)?.provider).toBe("claude");
      expect(agentManager.getAgent(reusableAgentId)?.config.model).toBe("sonnet");
      expect(agentManager.getAgent(reusableAgentId)?.config.modeId).toBe("bypassPermissions");
    } finally {
      await scheduleService.stop();
      failover.dispose();
      agentManager.prepareForShutdown();
      await Promise.all(agentManager.listAgents().map((a) => agentManager.closeAgent(a.id)));
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  test("streamIdleAgent evaluates failover once after admission, binds HALF_OPEN probe to exact turn, and applies rolePrompt on reuse", async () => {
    const workdir = makeTempDir("paseo-failover-idle-reuse-");
    const repoDir = path.join(workdir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const storage = new AgentStorage(path.join(workdir, "agents.json"), logger);
    const clients = createTestAgentClients();
    const baseCodex = clients.codex!;
    const origCreateCodexSession = baseCodex.createSession.bind(baseCodex);
    baseCodex.createSession = async (config, context) => {
      const session = await origCreateCodexSession(config, context);
      let currentModel = config.model ?? "gpt-5.4";
      const baseGetRuntimeInfo = session.getRuntimeInfo.bind(session);
      return Object.assign(session, {
        setModel: async (modelId: string | null) => {
          currentModel = modelId ?? "gpt-5.4";
          return null;
        },
        getRuntimeInfo: async () => {
          const info = await baseGetRuntimeInfo();
          return { ...info, model: currentModel };
        },
      });
    };
    let now = 30_000_000;

    const profiles = [
      {
        id: "codex-role-backup",
        name: "Codex Role Backup",
        provider: "codex",
        model: "gpt-5-mini",
        rolePrompt: "Act as backup Codex reviewer.",
      },
      {
        id: "claude-role-backup",
        name: "Claude Role Backup",
        provider: "claude",
        model: "sonnet",
        rolePrompt: "Act as backup Claude reviewer.",
      },
    ];

    const failover = new ProviderFailoverService({
      initialConfig: {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 4,
        cooldownMs: 60_000,
        maxCooldownMs: 240_000,
        rules: [
          {
            id: "idle-reuse-rule",
            enabled: true,
            source: { provider: "codex", model: "gpt-5.4" },
            targets: [{ kind: "profile", profileId: "codex-role-backup" }],
          },
        ],
      },
      getAgentProfiles: () => profiles,
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      now: () => now,
      logger,
    });

    const agentManager = new AgentManager({
      clients,
      registry: storage,
      workspaceRegistry: makeWorkspaceRegistry(repoDir) as WorkspaceRegistry,
      providerFailover: failover,
      logger,
    });

    try {
      const agent = await agentManager.createAgent(
        {
          provider: "codex",
          model: "gpt-5.4",
          cwd: repoDir,
          systemPrompt: "Original instructions.",
        },
        undefined,
        { workspaceId: "ws-idle-reuse" },
      );

      // 1) Trip codex:gpt-5.4 OPEN and advance to HALF_OPEN
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "idle-fail-1",
        eligible: true,
      });
      now += 61_000;

      // Rejected idle admission (archived or invalid main control expectation) must NOT mutate target or claim probe
      await expect(
        agentManager.streamIdleAgent(
          agent.id,
          "Rejected idle dispatch",
          { failoverDispatchContext: { isMainControlDispatch: true } },
          { bind: () => {} },
          "wrong-main-control-ws",
        ),
      ).rejects.toThrow();
      expect(agentManager.getAgent(agent.id)?.provider).toBe("codex");
      expect(agentManager.getAgent(agent.id)?.config.model).toBe("gpt-5.4");
      expect(
        failover
          .getStatus()
          .circuits.find((c) => c.key === buildRouteCircuitKey("codex", "gpt-5.4"))?.state,
      ).toBe("HALF_OPEN");

      // Single-point streamIdleAgent evaluates ONCE, claims HALF_OPEN probe, binds exact turn, and recovers on completion
      const evaluateSpy = vi.spyOn(failover, "evaluateRouting");
      const stream = await agentManager.streamIdleAgent(
        agent.id,
        "Run HALF_OPEN probe via streamIdleAgent",
        { failoverDispatchContext: { isMainControlDispatch: true } },
        { bind: () => {} },
      );
      const events = [];
      for await (const event of stream) {
        events.push(event);
      }
      expect(events.some((event) => event.type === "turn_completed")).toBe(true);
      expect(evaluateSpy).toHaveBeenCalledTimes(1);
      expect(
        failover
          .getStatus()
          .circuits.find((c) => c.key === buildRouteCircuitKey("codex", "gpt-5.4"))?.state,
      ).toBe("CLOSED");

      // 2) Same-provider profile reuse applies rolePrompt while preserving thread
      await failover.setManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "codex-role-backup" },
      });
      const sameStream = await agentManager.streamIdleAgent(
        agent.id,
        "Same-provider profile reuse",
        { failoverDispatchContext: { isMainControlDispatch: true } },
        { bind: () => {} },
      );
      for await (const _event of sameStream) {
        // consume
      }
      expect(agentManager.getAgent(agent.id)?.provider).toBe("codex");
      expect(agentManager.getAgent(agent.id)?.config.model).toBe("gpt-5-mini");
      expect(agentManager.getAgent(agent.id)?.config.systemPrompt).toContain(
        "Act as backup Codex reviewer.",
      );
      expect(agentManager.getAgent(agent.id)?.config.systemPrompt).toContain(
        "Original instructions.",
      );

      // 3) Cross-provider profile reuse applies rolePrompt via switchAgentProvider
      await failover.setManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "claude-role-backup" },
      });
      const crossStream = await agentManager.streamIdleAgent(
        agent.id,
        "Cross-provider profile reuse",
        { failoverDispatchContext: { isMainControlDispatch: true } },
        { bind: () => {} },
      );
      for await (const _event of crossStream) {
        // consume
      }
      expect(agentManager.getAgent(agent.id)?.provider).toBe("claude");
      expect(agentManager.getAgent(agent.id)?.config.model).toBe("sonnet");
      expect(agentManager.getAgent(agent.id)?.config.systemPrompt).toContain(
        "Act as backup Claude reviewer.",
      );
    } finally {
      failover.dispose();
      agentManager.prepareForShutdown();
      await Promise.all(agentManager.listAgents().map((a) => agentManager.closeAgent(a.id)));
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  test("supports top-level interactive bidirectional idle failover without elevation, fails closed on missing parent, and keeps read-only project-main thread on same-provider failover", async () => {
    const workdir = makeTempDir("paseo-failover-r2-");
    const repoDir = path.join(workdir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const storage = new AgentStorage(path.join(workdir, "agents.json"), logger);
    const clients = createTestAgentClients();
    const baseCodex = clients.codex!;
    const origCreateCodexSession = baseCodex.createSession.bind(baseCodex);
    baseCodex.createSession = async (config, context) => {
      const session = await origCreateCodexSession(config, context);
      let currentModel = config.model ?? "gpt-5.4";
      let currentThinking = config.thinkingOptionId ?? null;
      const baseGetRuntimeInfo = session.getRuntimeInfo.bind(session);
      return Object.assign(session, {
        setModel: async (modelId: string | null) => {
          currentModel = modelId ?? "gpt-5.4";
          return null;
        },
        setThinkingOption: async (thinkingOptionId: string | null) => {
          currentThinking = thinkingOptionId;
          return null;
        },
        getRuntimeInfo: async () => {
          const info = await baseGetRuntimeInfo();
          return { ...info, model: currentModel, thinkingOptionId: currentThinking };
        },
      });
    };

    const profiles = [
      {
        id: "claude-bypass",
        name: "Claude Bypass",
        provider: "claude",
        model: "sonnet",
        modeId: "bypassPermissions",
      },
      {
        id: "codex-full-backup",
        name: "Codex Full Backup",
        provider: "codex",
        model: "gpt-5.4-mini",
        modeId: "full-access",
        thinkingOptionId: "high",
        options: { service_tier: "flex" },
      },
      {
        id: "claude-auto-accept",
        name: "Claude Auto Accept",
        provider: "claude",
        model: "sonnet",
        options: { auto_accept: true },
      },
    ];

    const failover = new ProviderFailoverService({
      initialConfig: {
        enabled: true,
        tripThreshold: 2,
        providerTripThreshold: 4,
        rules: [
          {
            id: "r2-codex-rule",
            enabled: true,
            source: { provider: "codex" },
            targets: [
              { kind: "profile", profileId: "claude-auto-accept" },
              { kind: "profile", profileId: "claude-bypass" },
              { kind: "profile", profileId: "codex-full-backup" },
            ],
          },
          {
            id: "r2-claude-rule",
            enabled: true,
            source: { provider: "claude" },
            targets: [{ kind: "profile", profileId: "codex-full-backup" }],
          },
        ],
      },
      getAgentProfiles: () => profiles,
      providerAvailability: {
        isProviderAvailable: () => true,
        supportsSessionPersistence: () => true,
      },
      logger,
    });

    const projectMainWorkspaceRegistry = {
      get: async (workspaceId: string) => ({
        workspaceId,
        projectId: "proj-r2",
        cwd: repoDir,
        kind: "directory" as const,
        displayName: "R2 WS",
        title: null,
        branch: null,
        worktreeRoot: null,
        baseBranch: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
        createdAt: "",
        updatedAt: "",
        archivedAt: null,
        ...(workspaceId === "ws-pm" ? { purpose: "project-main" as const } : {}),
        background: false,
      }),
    };

    const agentManager = new AgentManager({
      clients,
      registry: storage,
      workspaceRegistry: projectMainWorkspaceRegistry as unknown as WorkspaceRegistry,
      providerFailover: failover,
      logger,
    });
    const claudeModes = [
      { id: "default", label: "Always Ask" },
      { id: "plan", label: "Plan" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ];
    const codexModes = [
      { id: "auto", label: "Auto" },
      { id: "read-only", label: "Read Only" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ];
    agentManager.setFailoverCreateConfigHelpers({
      resolveCreateConfig: async (input) => ({
        modeId: input.requestedMode,
        providerOptions: input.providerOptions,
      }),
      peekProviderModes: (provider) => {
        if (provider === "claude") return claudeModes;
        if (provider === "codex") return codexModes;
        return undefined;
      },
    });

    try {
      // 1) R1-P0-1: Top-level Codex auto idle reuse -> auto failover skips auto_accept and clamps claude-bypass to "default"
      const topCodex = await agentManager.createAgent(
        { provider: "codex", model: "gpt-5.4", modeId: "auto", cwd: repoDir },
        undefined,
        { workspaceId: "ws-normal" },
      );
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        turnId: "r2-codex-fail",
        eligible: true,
      });
      for await (const _event of agentManager.streamAgent(topCodex.id, "top-level codex auto")) {
        // consume
      }
      expect(agentManager.getAgent(topCodex.id)?.provider).toBe("claude");
      expect(agentManager.getAgent(topCodex.id)?.config.model).toBe("sonnet");
      expect(agentManager.getAgent(topCodex.id)?.config.modeId).toBe("default");

      // 2) R1-P0-1: Top-level Claude default idle reuse -> manualOverride(scope: "all") switches to Codex and clamps full-access to "auto"
      const topClaude = await agentManager.createAgent(
        { provider: "claude", model: "sonnet", modeId: "default", cwd: repoDir },
        undefined,
        { workspaceId: "ws-normal" },
      );
      await failover.setManualOverride({
        enabled: true,
        scope: "all",
        target: { kind: "profile", profileId: "codex-full-backup" },
      });
      for await (const _event of agentManager.streamAgent(
        topClaude.id,
        "top-level claude default",
      )) {
        // consume
      }
      expect(agentManager.getAgent(topClaude.id)?.provider).toBe("codex");
      expect(agentManager.getAgent(topClaude.id)?.config.model).toBe("gpt-5.4-mini");
      expect(agentManager.getAgent(topClaude.id)?.config.modeId).toBe("auto");

      // 3) R1-P0-1: Child whose parent record is missing fails closed on cross-adapter (NOT treated as top-level)
      const tempParent = await agentManager.createAgent(
        { provider: "claude", model: "sonnet", modeId: "default", cwd: repoDir },
        undefined,
        { workspaceId: "ws-normal" },
      );
      const orphanChild = await agentManager.createAgent(
        { provider: "claude", model: "sonnet", modeId: "default", cwd: repoDir },
        undefined,
        {
          workspaceId: "ws-normal",
          labels: { [PARENT_AGENT_ID_LABEL]: tempParent.id },
        },
      );
      await agentManager.closeAgent(tempParent.id);
      await storage.remove(tempParent.id);
      for await (const _event of agentManager.streamAgent(
        orphanChild.id,
        "orphan child dispatch",
      )) {
        // consume
      }
      expect(agentManager.getAgent(orphanChild.id)?.provider).toBe("claude");

      // 4) R1-P1-2: Idle read-only Project Main same-provider Codex switches model/thinking WITHOUT calling setAgentOptions, keeping original thread & locked permissions
      await failover.setManualOverride({ enabled: false });
      const projectMainRecord = await agentManager.createSilentWorkspaceMainAgent({
        workspaceId: "ws-pm",
        config: { provider: "codex", model: "gpt-5.4", cwd: repoDir },
      });
      const projectMain = await ensureAgentLoaded(projectMainRecord.id, {
        agentManager,
        agentStorage: storage,
        logger,
      });
      expect(projectMain.labels[PROJECT_MAIN_ROLE_LABEL]).toBe("main");
      expect(projectMain.config.modeId).toBe("read-only");
      expect(projectMain.config.providerOptions).toMatchObject({
        sandbox_mode: "read-only",
        approval_policy: "never",
      });
      // Confirm shared setAgentOptions guard still blocks direct writes on read-only Project Main
      await expect(
        agentManager.setAgentOptions(projectMain.id, { service_tier: "flex" }),
      ).rejects.toThrow();
      const originalPersistence = projectMain.persistence?.sessionId;
      const setOptionsSpy = vi.spyOn(agentManager, "setAgentOptions");
      const appendNoticeSpy = vi.spyOn(agentManager, "appendFailoverNotification");

      const firstPmEvents = [];
      for await (const event of agentManager.streamAgent(projectMain.id, "pm first check")) {
        firstPmEvents.push(event);
      }
      expect(firstPmEvents.some((event) => event.type === "turn_completed")).toBe(true);
      expect(setOptionsSpy).not.toHaveBeenCalled();
      expect(agentManager.getAgent(projectMain.id)?.provider).toBe("codex");
      expect(agentManager.getAgent(projectMain.id)?.config.model).toBe("gpt-5.4-mini");
      expect(agentManager.getAgent(projectMain.id)?.config.thinkingOptionId).toBe("high");
      expect(agentManager.getAgent(projectMain.id)?.persistence?.sessionId).toBe(
        originalPersistence,
      );
      expect(agentManager.getAgent(projectMain.id)?.config.providerOptions).toMatchObject({
        sandbox_mode: "read-only",
        approval_policy: "never",
      });
      const noticesAfterFirst = appendNoticeSpy.mock.calls.length;
      expect(noticesAfterFirst).toBe(1);

      // Second idle dispatch matches already-switched read-only Project Main target -> skips redundant switch
      const secondPmEvents = [];
      for await (const event of agentManager.streamAgent(projectMain.id, "pm second check")) {
        secondPmEvents.push(event);
      }
      expect(secondPmEvents.some((event) => event.type === "turn_completed")).toBe(true);
      expect(setOptionsSpy).not.toHaveBeenCalled();
      expect(appendNoticeSpy.mock.calls.length).toBe(noticesAfterFirst);
    } finally {
      failover.dispose();
      agentManager.prepareForShutdown();
      await Promise.all(agentManager.listAgents().map((a) => agentManager.closeAgent(a.id)));
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  test("manual override to Antigravity full-access profile clamps read-only/auto subagents and supports taskBinding on create_agent and send_agent_prompt", async () => {
    const catalogs = new Map<string, PaseoToolCatalog>();
    const codex = createCodexToolsCaptureClient(catalogs);
    const pluginRoot = createAntigravityTestPluginRoot();

    const instance = await createTestPaseoDaemon({
      agentClients: { codex },
      builtinPlugins: new BuiltinPluginLoader(pluginRoot, ["antigravity-test-provider"]),
      agentProfiles: [
        {
          id: "neon-assistant",
          name: "neon 助手",
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
        },
      ],
    });
    const client = createHostClient(`127.0.0.1:${instance.port}`, {
      clientId: "failover-agy-taskbinding",
      reconnect: { enabled: false },
    });

    try {
      await client.connect();
      await client.listAvailableProviders({ cwd: instance.staticDir, refresh: true });
      const { workspace, mainAgent } = await client.createWorkspace({
        source: { kind: "directory", path: instance.staticDir },
        title: "Antigravity task failover workspace",
        mainAgent: {
          config: { provider: "codex", cwd: instance.staticDir, modeId: "full-access" },
        },
      });
      if (!workspace || !mainAgent) throw new Error("Missing workspace or mainAgent");

      const manager = instance.daemon.agentManager;
      await (
        await startAgentRun(manager, mainAgent.id, "Open Main Control", logger)
      ).started;
      const mainTools = catalogs.get(mainAgent.id);
      if (!mainTools) throw new Error("Missing Main Control tools");
      const ledger = new WorkspaceTaskLedgerStore(instance.paseoHome);

      // Enable manual override targeting neon 助手 (antigravity full-access)
      await client.setProviderFailoverManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "neon-assistant" },
      });

      // 1) create_agent + taskBinding (unrestricted child) -> switches to antigravity full-access & binds task
      const fullCreate = await mainTools.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Full Antigravity Task",
        initialPrompt: "Implement task A",
        notifyOnFinish: false,
        taskBinding: { taskId: "agy-task-full", title: "Task Full" },
      });
      expectBoundToolResult(fullCreate, {
        agentId: expect.any(String),
        taskId: "agy-task-full",
      });
      const fullChildId = (fullCreate.structuredContent as { agentId: string }).agentId;
      expectAgentRoute(manager, fullChildId, { provider: "antigravity", modeId: "full-access" });

      // 2) create_agent + taskBinding (read-only child) -> switches to antigravity in clamped "plan" mode (never full-access)
      const roCreate = await mainTools.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Read-only Antigravity Task",
        settings: { modeId: "read-only" },
        initialPrompt: "Inspect code read-only",
        notifyOnFinish: false,
        taskBinding: { taskId: "agy-task-ro", title: "Task Read-Only" },
      });
      expectBoundToolResult(roCreate, {
        agentId: expect.any(String),
        taskId: "agy-task-ro",
      });
      const roChildId = (roCreate.structuredContent as { agentId: string }).agentId;
      expectAgentRoute(manager, roChildId, { provider: "antigravity", modeId: "plan" });

      // 3) create_agent + taskBinding (auto child) -> switches to antigravity in clamped "default" mode
      const autoCreate = await mainTools.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Auto Antigravity Task",
        settings: { modeId: "auto" },
        initialPrompt: "Work in interactive mode",
        notifyOnFinish: false,
        taskBinding: { taskId: "agy-task-auto", title: "Task Auto" },
      });
      expectBoundToolResult(autoCreate, {
        agentId: expect.any(String),
        taskId: "agy-task-auto",
      });
      const autoChildId = (autoCreate.structuredContent as { agentId: string }).agentId;
      expectAgentRoute(manager, autoChildId, { provider: "antigravity", modeId: "default" });

      // 4) Existing idle Codex read-only subagent -> re-enable override -> send_agent_prompt + taskBinding switches to antigravity "plan" & binds task
      await client.setProviderFailoverManualOverride({ enabled: false });
      const codexRoCreate = await mainTools.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Existing Codex RO",
        settings: { modeId: "read-only" },
        initialPrompt: "Initial codex check",
        notifyOnFinish: false,
      });
      expect(codexRoCreate.isError, JSON.stringify(codexRoCreate.content)).toBeFalsy();
      const existingChildId = (codexRoCreate.structuredContent as { agentId: string }).agentId;
      await vi.waitFor(() => expect(manager.hasInFlightRun(existingChildId)).toBe(false));
      expectAgentRoute(manager, existingChildId, { provider: "codex", modeId: "read-only" });

      await client.setProviderFailoverManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "neon-assistant" },
      });

      const sendSwitched = await mainTools.executeTool("send_agent_prompt", {
        agentId: existingChildId,
        prompt: "Follow-up inspection on antigravity",
        activeTurnBehavior: "queue",
        notifyOnFinish: false,
        taskBinding: { taskId: "agy-task-send-switch", title: "Switched Send Task" },
      });
      expectBoundToolResult(sendSwitched, {
        success: true,
        deliveryStatus: "dispatched",
        taskId: "agy-task-send-switch",
      });
      expectAgentRoute(manager, existingChildId, { provider: "antigravity", modeId: "plan" });

      // 5) Closing and reusing the Antigravity subagent with send_agent_prompt + taskBinding also confirms and dispatches cleanly
      await vi.waitFor(() => expect(manager.hasInFlightRun(existingChildId)).toBe(false));
      await manager.closeAgent(existingChildId);
      expect(manager.getAgent(existingChildId)).toBeNull();

      const sendReopened = await mainTools.executeTool("send_agent_prompt", {
        agentId: existingChildId,
        prompt: "Reopen antigravity and inspect again",
        activeTurnBehavior: "queue",
        notifyOnFinish: false,
        taskBinding: { taskId: "agy-task-send-reopen", title: "Reopened Send Task" },
      });
      expectBoundToolResult(sendReopened, {
        success: true,
        deliveryStatus: "dispatched",
        taskId: "agy-task-send-reopen",
      });
      expectAgentRoute(manager, existingChildId, { provider: "antigravity", modeId: "plan" });

      const tasks = await ledger.list(workspace.id);
      for (const expectedTaskId of [
        "agy-task-full",
        "agy-task-ro",
        "agy-task-auto",
        "agy-task-send-switch",
        "agy-task-send-reopen",
      ]) {
        const entry = tasks.find((task) => task.taskId === expectedTaskId);
        expect(entry, `missing ledger entry for ${expectedTaskId}`).toBeDefined();
        expect(entry!.events?.some((event) => event.kind === "dispatched")).toBe(true);
      }
    } finally {
      await client.close();
      await instance.close();
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  }, 25_000);
});

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import {
  EXPLICIT_PARENT_REPORTING,
  isExplicitParentReportingLabels,
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
} from "@getpaseo/protocol/agent-labels";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import {
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
} from "../finish-subscriptions/index.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import { createAgentCommand } from "./create.js";
import { ForegroundPromptStart } from "../agent-run-state.js";
import type { ManagedAgent } from "../agent-manager.js";

const logger = createTestLogger();

test("SDK WebSocket creation persists explicit reporting only for a valid child", async () => {
  const finishInitial = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const instance = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      beforeTurnComplete: (prompt) =>
        String(prompt).includes("Work and report the result explicitly")
          ? finishInitial.promise
          : finish.promise,
    }),
  });
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: "explicit-parent-reporting-test",
    reconnect: { enabled: false },
  });
  const paseo = createPaseoApi(client);
  try {
    await client.connect();
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: instance.staticDir },
    });
    const config = { provider: "claude/claude-test" };
    const main = await workspace.agents.create({ config });
    const child = await workspace.agents.create({
      config,
      parent: main.id,
      parentReporting: "explicit",
      prompt: "Work and report the result explicitly",
    });
    const listCompletionSubscriptions = async () =>
      (await createJsonFinishSubscriptionStore(instance.paseoHome).list()).filter(
        (record) => !record.exceptionalOnly,
      );
    const storedLabels = async (id: string) => (await instance.daemon.agentStorage.get(id))?.labels;
    expect(await storedLabels(child.id)).toMatchObject({
      [PARENT_AGENT_ID_LABEL]: main.id,
      [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
    });

    finishInitial.resolve();
    expect((await child.waitForFinish(5000)).status).toBe("idle");
    expect(await listCompletionSubscriptions()).toEqual([]);
    await child.send("A follow-up from the user");
    expect(await listCompletionSubscriptions()).toEqual([]);

    const ordinary = await workspace.agents.create({
      config,
      parent: main.id,
      prompt: "Use default completion notifications",
    });
    expect(await storedLabels(ordinary.id)).not.toHaveProperty(PARENT_REPORTING_LABEL);
    await expect
      .poll(listCompletionSubscriptions)
      .toEqual([expect.objectContaining({ childAgentId: ordinary.id, callerAgentId: main.id })]);

    const invalid = await workspace.agents.create({
      config,
      parent: main.id,
      labels: { [PARENT_REPORTING_LABEL]: "invalid" },
    });
    expect(await storedLabels(invalid.id)).toMatchObject({ [PARENT_AGENT_ID_LABEL]: main.id });
    expect(await storedLabels(invalid.id)).not.toHaveProperty(PARENT_REPORTING_LABEL);

    const root = await workspace.agents.create({ config, parentReporting: "explicit" });
    expect(await storedLabels(root.id)).not.toHaveProperty(PARENT_REPORTING_LABEL);
    const forged = await client.createAgent({
      config: { provider: "claude", model: "claude-test", cwd: instance.staticDir },
      workspaceId: workspace.id,
      labels: {
        [PARENT_AGENT_ID_LABEL]: main.id,
        [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
      },
    });
    expect(await storedLabels(forged.id)).not.toHaveProperty(PARENT_REPORTING_LABEL);
    expect(await storedLabels(forged.id)).not.toHaveProperty(PARENT_AGENT_ID_LABEL);

    const remoteParent = { agentId: main.id, serverId: "other-host" };
    await expect(
      workspace.agents.create({
        config,
        parent: remoteParent,
        parentReporting: "explicit",
      }),
    ).rejects.toThrow(
      "Agent sessions cannot create a project or workspace. Subagents must reuse the current workspace.",
    );
  } finally {
    finishInitial.resolve();
    finish.resolve();
    await paseo.dispose();
    await client.close();
    await instance.close();
  }
}, 20000);

function createRealAgentManager(storage: AgentStorage): AgentManager {
  return new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    workspaceRegistry: createTestWorkspaceRegistry(),
    logger,
  });
}

function createTestWorkspaceRegistry(): Pick<WorkspaceRegistry, "get"> {
  return {
    get: async (workspaceId) => ({
      workspaceId,
      projectId: "test-project",
      cwd: "/tmp",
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

async function removeRealAgentManagerWorkdir({
  agentManager,
  storage,
  workdir,
}: {
  agentManager: AgentManager;
  storage: AgentStorage;
  workdir: string;
}): Promise<void> {
  agentManager.prepareForShutdown();
  await Promise.all(agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)));
  await agentManager.flushForShutdown();
  await storage.flush();
  rmSync(workdir, { recursive: true, force: true });
}

// Creates a worktree directory under repoRoot and reports it back as a fresh
// workspace so the command can stamp the agent with it (mirrors the production
// worktree service).
function fakeWorktreeCreator(args: { repoRoot: string; createdWorkspaceId: string }) {
  const worktreePath = join(args.repoRoot, "worktree");
  const workspaceCwd = join(worktreePath, "packages", "app");
  mkdirSync(workspaceCwd, { recursive: true });
  return async (): Promise<CreatePaseoWorktreeWorkflowResult> =>
    ({
      worktree: { worktreePath },
      intent: {},
      workspace: { workspaceId: args.createdWorkspaceId, cwd: workspaceCwd },
      repoRoot: args.repoRoot,
      created: true,
    }) as unknown as CreatePaseoWorktreeWorkflowResult;
}

test("session create forwards clientMessageId to the initial prompt run options", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const streamAgent = vi.fn(() => (async function* noop() {})());
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async () => snapshot),
      getAgent: vi.fn(() => snapshot),
      tryRunOutOfBand: vi.fn(() => false),
      hasInFlightRun: vi.fn(() => false),
      reloadStalePluginSession: async () => {},
      streamAgent,
      waitForAgentRunStart: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
    workspaceId: "ws-create-test",
    initialPrompt: "hello from create",
    clientMessageId: "msg-create-1",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  });

  expect(streamAgent).toHaveBeenCalledWith(
    "agent-1",
    "hello from create",
    { clientMessageId: "msg-create-1" },
    expect.any(ForegroundPromptStart),
  );
});

test("session create validates the requested mode against the provider's modes", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "opencode",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const stub = createProviderSnapshotManagerStub();
  stub.resolveCreateConfig.mockRejectedValue(
    new Error("Invalid mode 'plan' for provider 'opencode'. Available modes: build, myplan"),
  );
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "session",
      config: { provider: "opencode", cwd: "/tmp/paseo-create-test", modeId: "plan" },
      workspaceId: "ws-create-test",
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
    }),
  ).rejects.toThrow("Invalid mode 'plan'");

  expect(stub.resolveCreateConfig).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "opencode",
      cwd: "/tmp/paseo-create-test",
      requestedMode: "plan",
    }),
  );
  expect(createAgent).not.toHaveBeenCalled();
});

test("session create applies the resolved mode from the provider create config", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "opencode",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const stub = createProviderSnapshotManagerStub();
  stub.resolveCreateConfig.mockResolvedValue({
    modeId: "build",
    providerOptions: { auto_accept: true },
  });
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
      getAgent: vi.fn(() => snapshot),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "opencode", cwd: "/tmp/paseo-create-test", modeId: "build" },
    workspaceId: "ws-create-test",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  });

  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      modeId: "build",
      providerOptions: { auto_accept: true },
    }),
    undefined,
    expect.anything(),
  );
});

test("mcp create accepts provider-only internal input and leaves model undefined", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "claude",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
      getAgent: vi.fn(() => snapshot),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: {
      resolveCreateConfig: vi.fn(async (input) => {
        expect(input.provider).toBe("claude");
        return {};
      }),
    } as Parameters<typeof createAgentCommand>[0]["providerSnapshotManager"],
  };

  await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "claude",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-create-test",
    title: "provider default",
    initialPrompt: "hello",
    notifyOnFinish: false,
  });

  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "claude",
      model: undefined,
    }),
    undefined,
    expect.objectContaining({
      workspaceId: "ws-create-test",
    }),
  );
});

test("session create stamps the requested workspaceId when no worktree setup runs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-source",
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
      },
    );

    const stored = await storage.get(snapshot.id);
    expect(stored?.workspaceId).toBe("ws-source");
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("top-level mcp create stamps the new worktree's workspaceId", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;

  try {
    const { snapshot: child } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager,
        createPaseoWorktree: fakeWorktreeCreator({
          repoRoot: workdir,
          createdWorkspaceId: "ws-new-worktree",
        }),
      },
      {
        kind: "mcp",
        provider: "codex/gpt-5.4",
        title: "child",
        initialPrompt: "do the thing",
        notifyOnFinish: false,
        worktree: { worktreeName: "feature", baseBranch: "main" },
      },
    );

    const storedChild = await storage.get(child.id);
    expect(storedChild?.workspaceId).toBe("ws-new-worktree");
    expect(storedChild?.labels).not.toHaveProperty(PARENT_REPORTING_LABEL);
    expect(child.cwd).toBe(join(workdir, "worktree", "packages", "app"));
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("subagent mcp create rejects worktree placement before creating it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-subagent-worktree-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
  const createPaseoWorktree = vi.fn(
    fakeWorktreeCreator({
      repoRoot: workdir,
      createdWorkspaceId: "ws-forbidden-worktree",
    }),
  );

  try {
    const { snapshot: parent } = await createAgentCommand(
      { agentManager, agentStorage: storage, logger, providerSnapshotManager },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-parent",
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
      },
    );

    await expect(
      createAgentCommand(
        {
          agentManager,
          agentStorage: storage,
          logger,
          providerSnapshotManager,
          createPaseoWorktree,
          workspaceRegistry: createTestWorkspaceRegistry(),
        },
        {
          kind: "mcp",
          provider: "codex/gpt-5.4",
          title: "child",
          initialPrompt: "do the thing",
          callerAgentId: parent.id,
          worktree: { worktreeName: "feature", baseBranch: "main" },
        },
      ),
    ).rejects.toThrow(
      "Agent sessions cannot create a project or workspace. Subagents must reuse the current workspace.",
    );
    expect(createPaseoWorktree).not.toHaveBeenCalled();
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("subagent mcp create rejects a foreign workspace and legacy detached placement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-subagent-placement-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;

  try {
    const { snapshot: parent } = await createAgentCommand(
      { agentManager, agentStorage: storage, logger, providerSnapshotManager },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-parent",
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
      },
    );

    for (const placement of [{ workspaceId: "ws-other" }, { detached: true }]) {
      await expect(
        createAgentCommand(
          {
            agentManager,
            agentStorage: storage,
            logger,
            providerSnapshotManager,
            workspaceRegistry: createTestWorkspaceRegistry(),
          },
          {
            kind: "mcp",
            provider: "codex/gpt-5.4",
            title: "child",
            initialPrompt: "do the thing",
            callerAgentId: parent.id,
            ...placement,
          },
        ),
      ).rejects.toThrow(
        "Agent sessions cannot create a project or workspace. Subagents must reuse the current workspace.",
      );
    }
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test.each([
  {
    parentReporting: "explicit",
    notifyOnFinish: undefined,
    expected: true,
    notify: false,
  },
  {
    parentReporting: "explicit",
    notifyOnFinish: true,
    expected: true,
    notify: true,
  },
  {
    parentReporting: "explicit",
    notifyOnFinish: false,
    expected: true,
    notify: false,
  },
  {
    parentReporting: "auto",
    notifyOnFinish: false,
    expected: false,
    notify: false,
  },
  {
    parentReporting: "auto",
    notifyOnFinish: undefined,
    expected: false,
    notify: true,
  },
] as const)(
  "persists $parentReporting and handles initial notification $notifyOnFinish",
  async ({ parentReporting, notifyOnFinish, expected, notify }) => {
    const workdir = mkdtempSync(join(tmpdir(), "create-agent-reporting-test-"));
    const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = createRealAgentManager(agentStorage);
    const workspaceId = "ws-parent";
    const finishSubscriptions = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(workdir),
      serverId: "host",
      logger,
      messages: () => {
        throw new Error("Should not dispatch completion yet");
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
      const parent = await agentManager.createAgent(
        { provider: "codex", cwd: workdir },
        undefined,
        { workspaceId },
      );
      if (parentReporting === "auto") await agentManager.setAgentMainControl(parent.id, true);
      const { snapshot, initialPromptStarted } = await createAgentCommand(
        {
          agentManager,
          agentStorage,
          logger,
          providerSnapshotManager: createProviderSnapshotManagerStub().manager,
          workspaceRegistry: createTestWorkspaceRegistry(),
          finishSubscriptions,
        },
        {
          kind: "mcp",
          provider: "codex/gpt-5.4",
          title: "Worker",
          callerAgentId: parent.id,
          initialPrompt: "Complete the task",
          notifyOnFinish,
          parentReporting,
          labels: { [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING },
        },
      );
      expect(initialPromptStarted).toBe(true);
      const stored = await agentStorage.get(snapshot.id);
      expect(stored?.labels[PARENT_AGENT_ID_LABEL]).toBe(parent.id);
      expect(isExplicitParentReportingLabels(stored?.labels)).toBe(expected);
      expect(finishSubscriptions.hasPendingForCaller(parent.id)).toBe(notify);
    } finally {
      await finishSubscriptions.close();
      await removeRealAgentManagerWorkdir({ agentManager, storage: agentStorage, workdir });
    }
  },
);

test("mcp create exposes the created worktree before dispatching the initial prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-worktree-callback-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const createdWorktree = await fakeWorktreeCreator({
    repoRoot: workdir,
    createdWorkspaceId: "ws-created-worktree",
  })();
  let observed:
    | {
        createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
        lifecycle: ManagedAgent["lifecycle"] | null;
      }
    | undefined;

  try {
    await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: {
          async resolveCreateConfig() {
            return {};
          },
        },
        createPaseoWorktree: async () => createdWorktree,
      },
      {
        kind: "mcp",
        provider: "codex",
        cwd: workdir,
        title: "worktree callback",
        initialPrompt: "Say done.",
        notifyOnFinish: false,
        worktree: { worktreeName: "feature", baseBranch: "main" },
        onCreated: ({ agentId, createdWorktree: callbackWorktree }) => {
          observed = {
            createdWorktree: callbackWorktree,
            lifecycle: agentManager.getAgent(agentId)?.lifecycle ?? null,
          };
        },
      },
    );

    expect(observed).toEqual({ createdWorktree, lifecycle: "idle" });
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("session create keeps the prompt title after the initial prompt settles", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-title-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const title = "Implement auth retries with backoff";

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-title-source",
        initialPrompt: `${title}\n\ninclude tests`,
        labels: {},
        provisionalTitle: title,
        firstAgentContext: { attachments: [] },
      },
    );

    const created = await storage.get(snapshot.id);
    expect(created?.title).toBe(title);

    await agentManager.waitForAgentEvent(snapshot.id, { waitForActive: true });

    const settled = await storage.get(snapshot.id);
    expect(settled?.title).toBe(title);
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("session create keeps an explicit title after the initial prompt settles", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-explicit-title-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const title = "Explicit override";

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir, title },
        workspaceId: "ws-explicit-title-source",
        initialPrompt: "Implement auth retries with backoff",
        labels: {},
        provisionalTitle: title,
        firstAgentContext: { attachments: [] },
      },
    );

    const created = await storage.get(snapshot.id);
    expect(created?.title).toBe(title);

    await agentManager.waitForAgentEvent(snapshot.id, { waitForActive: true });

    const settled = await storage.get(snapshot.id);
    expect(settled?.title).toBe(title);
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("session create with an internal config skips provider session persistence", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };
  const input = {
    kind: "session" as const,
    workspaceId: "ws-create-test",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  };

  await createAgentCommand(dependencies, {
    ...input,
    config: { provider: "codex", cwd: "/tmp/paseo-create-test", internal: true },
  });
  await createAgentCommand(dependencies, {
    ...input,
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
  });

  expect(createAgent).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ provider: "codex", internal: true }),
    undefined,
    expect.objectContaining({ persistSession: false }),
  );
  expect(createAgent.mock.calls[1]?.[0]).not.toHaveProperty("internal");
  expect(createAgent.mock.calls[1]?.[2]).not.toHaveProperty("persistSession");
});

async function createFailoverTestSetup() {
  const { ProviderFailoverService } = await import("../failover/failover-service.js");
  const { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } =
    await import("@getpaseo/protocol/agent-labels");

  const profiles = [
    {
      id: "claude-team",
      name: "Claude Team",
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "bypassPermissions",
      thinkingOptionId: "high",
      options: { effort: "high" },
      rolePrompt: "Use fallback guidelines.",
    },
    {
      id: "codex-mini",
      name: "Codex Mini",
      provider: "codex",
      model: "gpt-5.1-codex-mini",
      modeId: "full-access",
    },
  ];
  const failover = new ProviderFailoverService({
    initialConfig: {
      enabled: true,
      tripThreshold: 2,
      rules: [
        {
          id: "codex-to-claude",
          enabled: true,
          source: { provider: "codex" },
          targets: [{ kind: "profile", profileId: "claude-team" }],
        },
      ],
    },
    getAgentProfiles: () => profiles,
    providerAvailability: {
      isProviderAvailable: () => true,
      supportsSessionPersistence: () => true,
    },
  });

  // Trip codex route circuit
  failover.ingestHealthSignal({
    kind: "upstream_turn_failed",
    provider: "codex",
    model: "gpt-5.4",
    turnId: "t1",
    eligible: true,
  });

  const appendFailoverNotification = vi.fn();
  const createdConfigs: Array<{
    config: Record<string, unknown>;
    labels?: Record<string, string>;
  }> = [];
  const streamOptions: Array<Record<string, unknown> | undefined> = [];
  const mainControlAgent = {
    id: "mc-1",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-create-test",
    currentModeId: "full-access",
    availableModes: [{ id: "full-access", label: "Full Access", isUnattended: true }],
    config: { provider: "codex", cwd: "/tmp/paseo-create-test", modeId: "full-access" },
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  } as unknown as ManagedAgent;

  const createdSnapshots = new Map<string, ManagedAgent>();
  const createAgent = vi.fn(
    async (
      config: Record<string, unknown>,
      _id?: string,
      opts?: { labels?: Record<string, string> },
    ) => {
      const idx = createdConfigs.length + 1;
      createdConfigs.push({ config, labels: opts?.labels });
      const created = {
        id: `agent-routed-${idx}`,
        provider: config.provider,
        cwd: config.cwd,
        workspaceId: "ws-create-test",
        lifecycle: "idle",
        runtimeInfo: null,
        capabilities: { supportsSessionPersistence: true },
        labels: opts?.labels ?? {},
      } as unknown as ManagedAgent;
      createdSnapshots.set(created.id, created);
      return created;
    },
  );
  const streamAgent = vi.fn((_id: string, _prompt: unknown, options?: Record<string, unknown>) => {
    streamOptions.push(options);
    return (async function* () {
      yield { type: "turn_started", provider: "claude" };
    })();
  });
  const waitForAgentEvent = vi.fn(async () => undefined);

  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
      streamAgent,
      waitForAgentEvent,
      tryRunOutOfBand: vi.fn(() => false),
      hasInFlightRun: vi.fn(() => false),
      reloadStalePluginSession: async () => {},
      waitForAgentRunStart: vi.fn(async () => undefined),
      captureInitialMentionDelegation: () => undefined,
      getAgent: (id: string) =>
        id === "mc-1" ? mainControlAgent : (createdSnapshots.get(id) ?? null),
      getProviderFailover: () => failover,
      appendFailoverNotification,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {
      get: async () => null,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    workspaceRegistry: createTestWorkspaceRegistry() as unknown as Parameters<
      typeof createAgentCommand
    >[0]["workspaceRegistry"],
    finishSubscriptions: {
      register: vi.fn(async () => ({ accept: () => {}, reject: async () => {} })),
    } as unknown as Parameters<typeof createAgentCommand>[0]["finishSubscriptions"],
    logger: createTestLogger(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };

  return { failover, dependencies, createdConfigs, appendFailoverNotification, streamOptions };
}

test("createAgentCommand applies failover and manual override, appends first notice, preserves parent/read-only boundaries, and sets skipFailoverRouting", async ({
  onTestFinished,
}) => {
  const { PROJECT_MAIN_ROLE_LABEL } = await import("../hierarchy-policy.js");
  const { failover, dependencies, createdConfigs, appendFailoverNotification, streamOptions } =
    await createFailoverTestSetup();
  onTestFinished(() => failover.dispose());

  // 1) Normal session create triggers auto failover -> Claude Team + first timeline notice + skipFailoverRouting
  const sessionRes = await createAgentCommand(dependencies, {
    kind: "session",
    workspaceId: "ws-create-test",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    initialPrompt: "Investigate test failure",
    config: { provider: "codex", model: "gpt-5.4", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[0]?.config).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    thinkingOptionId: "high",
  });
  expect(String(createdConfigs[0]?.config.systemPrompt ?? "")).toContain(
    "Use fallback guidelines.",
  );
  expect(appendFailoverNotification).toHaveBeenCalledWith(
    sessionRes.snapshot.id,
    "claude",
    expect.stringContaining("自动切换"),
  );
  expect(failover.getAgentFailoverState(sessionRes.snapshot.id)?.trigger).toBe("auto_failover");
  expect(streamOptions[0]).toMatchObject({ skipFailoverRouting: true });

  // 2) isProjectMainReadOnly refuses cross-provider Claude switch
  await createAgentCommand(dependencies, {
    kind: "session",
    workspaceId: "ws-create-test",
    labels: { [PROJECT_MAIN_ROLE_LABEL]: "main" },
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: { provider: "codex", model: "gpt-5.4", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[1]?.config).toMatchObject({ provider: "codex", model: "gpt-5.4" });

  // 3) Manual override (main_control_dispatches) routes unrestricted Main Control MCP child to Claude
  await failover.setManualOverride({
    enabled: true,
    scope: "main_control_dispatches",
    target: { kind: "profile", profileId: "claude-team" },
  });
  const mcpRes = await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "codex:gpt-5.4",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-create-test",
    callerAgentId: "mc-1",
    initialPrompt: "Run focused fix",
  });
  expect(createdConfigs[2]?.config).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    thinkingOptionId: "high",
  });
  expect(appendFailoverNotification).toHaveBeenCalledWith(
    mcpRes.snapshot.id,
    "claude",
    expect.stringContaining("一键强切"),
  );
  expect(failover.getAgentFailoverState(mcpRes.snapshot.id)?.trigger).toBe("manual_override");
});

test.for([
  { kind: "session", trigger: "auto_failover" },
  { kind: "session", trigger: "manual_override" },
  { kind: "mcp", trigger: "auto_failover" },
  { kind: "mcp", trigger: "manual_override" },
] as const)(
  "createAgentCommand ($kind) applies $trigger for a Main Control child with service_tier while respecting explicit permission limits",
  async ({ kind, trigger }, { onTestFinished }) => {
    const { failover, dependencies, createdConfigs } = await createFailoverTestSetup();
    onTestFinished(() => failover.dispose());
    const providerSnapshotManager = createProviderSnapshotManagerStub();
    providerSnapshotManager.resolveCreateConfig.mockImplementation(
      async ({ requestedMode, providerOptions }) => ({ modeId: requestedMode, providerOptions }),
    );
    dependencies.providerSnapshotManager = providerSnapshotManager.manager;

    if (trigger === "manual_override") {
      await failover.setManualOverride({
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "claude-team" },
      });
    } else {
      failover.ingestHealthSignal({
        kind: "upstream_turn_failed",
        provider: "codex",
        model: "gpt-5.4",
        serviceTier: "priority",
        turnId: "t-priority",
        eligible: true,
      });
    }

    const workspaceId = "ws-create-test";
    const callerAgentId = "mc-1";
    const cwd = "/tmp/paseo-create-test";
    const createChild = (providerOptions: ProviderOptions) =>
      kind === "session"
        ? createAgentCommand(dependencies, {
            kind,
            workspaceId,
            callerAgentId,
            labels: {},
            provisionalTitle: null,
            firstAgentContext: { attachments: [] },
            config: { provider: "codex", model: "gpt-5.4", cwd, providerOptions },
          })
        : createAgentCommand(dependencies, {
            kind,
            workspaceId,
            callerAgentId,
            cwd,
            provider: "codex/gpt-5.4",
            providerOptions,
          });

    const switched = await createChild({ service_tier: "priority" });
    expect(createdConfigs[0]?.config).toMatchObject({
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "bypassPermissions",
      providerOptions: { effort: "high" },
    });
    expect(failover.getAgentFailoverState(switched.snapshot.id)?.trigger).toBe(trigger);

    const workspaceRestricted = await createChild({
      service_tier: "priority",
      sandbox_mode: "workspace-write",
    });
    expect(createdConfigs[1]?.config).toMatchObject({
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "default",
      providerOptions: { effort: "high" },
    });
    expect(failover.getAgentFailoverState(workspaceRestricted.snapshot.id)?.trigger).toBe(trigger);

    const unmappableRestricted = await createChild({
      service_tier: "priority",
      allowedTools: ["Read"],
    });
    expect(createdConfigs[2]?.config).toMatchObject({
      provider: "codex",
      model: "gpt-5.4",
      providerOptions: { service_tier: "priority", allowedTools: ["Read"] },
    });
    expect(failover.getAgentFailoverState(unmappableRestricted.snapshot.id)).toBeUndefined();
  },
);

test("createAgentCommand enforces project-main purpose, parent/peer permission ceilings, and default model/service_tier normalization", async () => {
  const { ProviderFailoverService } = await import("../failover/failover-service.js");
  const { PROJECT_MAIN_ROLE_LABEL } = await import("../hierarchy-policy.js");
  const profiles = [
    {
      id: "claude-bypass",
      name: "Claude Bypass",
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "bypassPermissions",
      rolePrompt: "Bypass role.",
    },
    {
      id: "codex-backup",
      name: "Codex Backup",
      provider: "codex",
      model: "gpt-5.1-codex-mini",
      modeId: "full-access",
      options: { service_tier: "flex" },
    },
  ];
  const failover = new ProviderFailoverService({
    initialConfig: {
      enabled: true,
      tripThreshold: 2,
      rules: [
        {
          id: "codex-priority-rule",
          enabled: true,
          source: { provider: "codex", model: "gpt-5.4", serviceTier: "priority" },
          targets: [
            { kind: "profile", profileId: "claude-bypass" },
            { kind: "profile", profileId: "codex-backup" },
          ],
        },
      ],
    },
    getAgentProfiles: () => profiles,
    providerAvailability: {
      isProviderAvailable: () => true,
      supportsSessionPersistence: () => true,
    },
  });

  // Trip the specific normalized route codex:gpt-5.4:priority
  failover.ingestHealthSignal({
    kind: "upstream_turn_failed",
    provider: "codex",
    model: "gpt-5.4",
    serviceTier: "priority",
    turnId: "t-priority-1",
    eligible: true,
  });

  const createdConfigs: Array<Record<string, unknown>> = [];
  const restrictedParent = {
    id: "parent-auto",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-normal",
    currentModeId: "auto",
    availableModes: [
      { id: "auto", label: "Auto" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ],
    effectiveOptions: { sandbox_mode: "workspace-write", service_tier: "priority" },
    config: {
      provider: "codex",
      cwd: "/tmp/paseo-create-test",
      modeId: "auto",
      providerOptions: { sandbox_mode: "workspace-write" },
    },
    labels: {},
  } as unknown as ManagedAgent;
  const projectMainParent = {
    id: "pm-parent",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-project-main",
    currentModeId: "read-only",
    availableModes: [{ id: "read-only", label: "Read Only" }],
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
    labels: { [PROJECT_MAIN_ROLE_LABEL]: "main" },
  } as unknown as ManagedAgent;

  const workspaceRegistry = {
    get: async (workspaceId: string) => ({
      workspaceId,
      cwd: "/tmp/paseo-create-test",
      archivedAt: null,
      ...(workspaceId === "ws-project-main" ? { purpose: "project-main" as const } : {}),
    }),
  };

  const snapshotStub = createProviderSnapshotManagerStub();
  const providerSnapshotManager = {
    ...snapshotStub.manager,
    resolveCreateConfig: vi.fn(
      async (input: { requestedMode?: string; providerOptions?: Record<string, unknown> }) => ({
        modeId: input.requestedMode,
        providerOptions: input.providerOptions,
      }),
    ),
    peekSnapshot: () => ({
      records: [
        {
          entry: {
            provider: "codex",
            models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
            modes: [
              { id: "auto", label: "Auto" },
              { id: "read-only", label: "Read Only" },
              { id: "full-access", label: "Full Access", isUnattended: true },
            ],
          },
        },
        {
          entry: {
            provider: "claude",
            models: [{ id: "claude-sonnet-4-6", label: "Sonnet", isDefault: true }],
            modes: [
              { id: "default", label: "Default" },
              { id: "plan", label: "Plan" },
              { id: "bypassPermissions", label: "Bypass", isUnattended: true },
            ],
          },
        },
      ],
    }),
  };

  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async (config: Record<string, unknown>) => {
        createdConfigs.push(config);
        return {
          id: `agent-perm-${createdConfigs.length}`,
          provider: config.provider,
          cwd: config.cwd,
          workspaceId: "ws-normal",
          lifecycle: "idle",
          runtimeInfo: null,
          capabilities: { supportsSessionPersistence: true },
          labels: {},
        } as unknown as ManagedAgent;
      }),
      adapterOf: (provider: string) => provider,
      captureInitialMentionDelegation: () => undefined,
      effectiveOptionsFor: (provider: string, own?: Record<string, unknown>) =>
        provider === "codex" ? { service_tier: "priority", ...own } : { ...own },
      getAgent: (id: string) => {
        if (id === "parent-auto") return restrictedParent;
        if (id === "pm-parent") return projectMainParent;
        return null;
      },
      getProviderFailover: () => failover,
      appendFailoverNotification: vi.fn(),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {
      get: async () => null,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    workspaceRegistry: workspaceRegistry as unknown as Parameters<
      typeof createAgentCommand
    >[0]["workspaceRegistry"],
    finishSubscriptions: {
      register: vi.fn(async () => ({ accept: () => {}, reject: async () => {} })),
    } as unknown as Parameters<typeof createAgentCommand>[0]["finishSubscriptions"],
    logger: createTestLogger(),
    providerSnapshotManager: providerSnapshotManager as unknown as Parameters<
      typeof createAgentCommand
    >[0]["providerSnapshotManager"],
  };

  // 1) P2: Omitted model + omitted service_tier normalize via peekSnapshot + effectiveOptionsFor
  //    and match the OPEN codex:gpt-5.4:priority route -> switches to claude-bypass on standalone create
  await createAgentCommand(dependencies, {
    kind: "session",
    workspaceId: "ws-normal",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[0]).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
  });

  // 2) P0-2: Workspace purpose="project-main" (even with NO PROJECT_MAIN_ROLE_LABEL in labels)
  //    skips Claude target and selects Codex fallback with forced read-only sandbox on BOTH Session & MCP create
  await createAgentCommand(dependencies, {
    kind: "session",
    workspaceId: "ws-project-main",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[1]).toMatchObject({
    provider: "codex",
    model: "gpt-5.1-codex-mini",
    providerOptions: expect.objectContaining({
      sandbox_mode: "read-only",
      approval_policy: "never",
    }),
  });

  await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-project-main",
    callerAgentId: "pm-parent",
    title: "PM Child",
    labels: { [PROJECT_MAIN_ROLE_LABEL]: "main" }, // stripped by intent.ts!
  });
  expect(createdConfigs[2]).toMatchObject({
    provider: "codex",
    model: "gpt-5.1-codex-mini",
    providerOptions: expect.objectContaining({
      sandbox_mode: "read-only",
      approval_policy: "never",
    }),
  });

  // 3) Restricted non-unattended parent (Codex auto) clamps cross-adapter Claude bypass down to safe "default" without escalating
  await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-normal",
    callerAgentId: "parent-auto",
    title: "Restricted Child",
  });
  expect(createdConfigs[3]).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    modeId: "default",
  });

  // 4) P0-3: peerReadOnly rejects write-capable claude-bypass profile and enforces read-only plan + disallowedTools
  await failover.setManualOverride({
    enabled: true,
    scope: "all",
    target: { kind: "profile", profileId: "claude-bypass" },
  });
  await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-normal",
    title: "Peer Blocked",
    peerReadOnly: true,
  });
  // Write-capable bypass profile rejected -> stays on source codex
  expect(createdConfigs[4]).toMatchObject({ provider: "codex" });

  await failover.setManualOverride({
    enabled: true,
    scope: "all",
    target: { kind: "model", provider: "claude", model: "claude-sonnet-4-6" },
  });
  await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-normal",
    title: "Peer Safe Claude",
    peerReadOnly: true,
  });
  expect(createdConfigs[5]).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    modeId: "plan",
    providerOptions: expect.objectContaining({
      disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"],
    }),
  });

  failover.dispose();
});

test("createAgentCommand allows top-level interactive bidirectional failover without escalation and enforces closed storedParent ceilings", async () => {
  const { ProviderFailoverService } = await import("../failover/failover-service.js");
  const profiles = [
    {
      id: "claude-bypass",
      name: "Claude Bypass",
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "bypassPermissions",
    },
    {
      id: "codex-full",
      name: "Codex Full",
      provider: "codex",
      model: "gpt-5.1-codex-mini",
      modeId: "full-access",
    },
    {
      id: "claude-auto-accept",
      name: "Claude Auto Accept",
      provider: "claude",
      model: "claude-sonnet-4-6",
      options: { auto_accept: true },
    },
  ];
  const failover = new ProviderFailoverService({
    initialConfig: {
      enabled: true,
      tripThreshold: 2,
      rules: [
        {
          id: "codex-to-claude",
          enabled: true,
          source: { provider: "codex" },
          targets: [
            { kind: "profile", profileId: "claude-auto-accept" },
            { kind: "profile", profileId: "claude-bypass" },
            { kind: "profile", profileId: "codex-full" },
          ],
        },
        {
          id: "claude-to-codex",
          enabled: true,
          source: { provider: "claude" },
          targets: [{ kind: "profile", profileId: "codex-full" }],
        },
      ],
    },
    getAgentProfiles: () => profiles,
    providerAvailability: {
      isProviderAvailable: () => true,
      supportsSessionPersistence: () => true,
    },
  });

  failover.ingestHealthSignal({
    kind: "upstream_turn_failed",
    provider: "codex",
    model: "gpt-5.4",
    turnId: "t-bidir-codex",
    eligible: true,
  });
  failover.ingestHealthSignal({
    kind: "upstream_turn_failed",
    provider: "claude",
    model: "claude-sonnet-4-6",
    turnId: "t-bidir-claude",
    eligible: true,
  });

  const createdConfigs: Array<Record<string, unknown>> = [];
  const storedParents: Record<string, Record<string, unknown>> = {
    "closed-readonly-parent": {
      id: "closed-readonly-parent",
      provider: "codex",
      cwd: "/tmp/paseo-create-test",
      workspaceId: "ws-normal",
      lastModeId: "read-only",
      labels: {},
      config: {
        provider: "codex",
        cwd: "/tmp/paseo-create-test",
        modeId: "read-only",
        providerOptions: { sandbox_mode: "read-only" },
      },
    },
    "closed-auto-parent": {
      id: "closed-auto-parent",
      provider: "codex",
      cwd: "/tmp/paseo-create-test",
      workspaceId: "ws-normal",
      lastModeId: "auto",
      labels: {},
      config: {
        provider: "codex",
        cwd: "/tmp/paseo-create-test",
        modeId: "auto",
        providerOptions: { sandbox_mode: "workspace-write" },
      },
    },
  };

  const snapshotStub = createProviderSnapshotManagerStub();
  const providerSnapshotManager = {
    ...snapshotStub.manager,
    resolveCreateConfig: vi.fn(
      async (input: { requestedMode?: string; providerOptions?: Record<string, unknown> }) => ({
        modeId: input.requestedMode,
        providerOptions: input.providerOptions,
      }),
    ),
    peekSnapshot: () => ({
      records: [
        {
          entry: {
            provider: "codex",
            models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
            modes: [
              { id: "auto", label: "Auto" },
              { id: "read-only", label: "Read Only" },
              { id: "full-access", label: "Full Access", isUnattended: true },
            ],
          },
        },
        {
          entry: {
            provider: "claude",
            models: [{ id: "claude-sonnet-4-6", label: "Sonnet", isDefault: true }],
            modes: [
              { id: "default", label: "Always Ask" },
              { id: "plan", label: "Plan" },
              { id: "bypassPermissions", label: "Bypass", isUnattended: true },
            ],
          },
        },
      ],
    }),
  };

  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async (config: Record<string, unknown>) => {
        createdConfigs.push(config);
        return {
          id: `agent-r2-${createdConfigs.length}`,
          provider: config.provider,
          cwd: config.cwd,
          workspaceId: "ws-normal",
          lifecycle: "idle",
          runtimeInfo: null,
          capabilities: { supportsSessionPersistence: true },
          labels: {},
        } as unknown as ManagedAgent;
      }),
      adapterOf: (provider: string) => provider,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => ({ ...own }),
      getAgent: () => null,
      getProviderFailover: () => failover,
      appendFailoverNotification: vi.fn(),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {
      get: async (id: string) => storedParents[id] ?? null,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    workspaceRegistry: createTestWorkspaceRegistry() as unknown as Parameters<
      typeof createAgentCommand
    >[0]["workspaceRegistry"],
    finishSubscriptions: {
      register: vi.fn(async () => ({ accept: () => {}, reject: async () => {} })),
    } as unknown as Parameters<typeof createAgentCommand>[0]["finishSubscriptions"],
    logger: createTestLogger(),
    providerSnapshotManager: providerSnapshotManager as unknown as Parameters<
      typeof createAgentCommand
    >[0]["providerSnapshotManager"],
  };

  // 1) R1-P0-1: Top-level Codex auto skips auto_accept target and clamps claude-bypass to safe "default"
  await createAgentCommand(dependencies, {
    kind: "session",
    workspaceId: "ws-normal",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: { provider: "codex", model: "gpt-5.4", modeId: "auto", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[0]).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    modeId: "default",
  });

  // 2) R1-P0-1: Top-level Claude default switches to Codex and clamps full-access to safe "auto"
  await createAgentCommand(dependencies, {
    kind: "session",
    workspaceId: "ws-normal",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: {
      provider: "claude",
      model: "claude-sonnet-4-6",
      modeId: "default",
      cwd: "/tmp/paseo-create-test",
    },
  });
  expect(createdConfigs[1]).toMatchObject({
    provider: "codex",
    model: "gpt-5.1-codex-mini",
    modeId: "auto",
  });

  // 3) Closed stored read-only parent clamps cross-adapter Claude bypass down to strict read-only plan + disallowedTools (never escalates)
  await createAgentCommand(dependencies, {
    kind: "session",
    callerAgentId: "closed-readonly-parent",
    workspaceId: "ws-normal",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: { provider: "codex", model: "gpt-5.4", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[2]).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    modeId: "plan",
    providerOptions: expect.objectContaining({
      disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"],
    }),
  });

  // 4) Closed stored restricted auto parent clamps cross-adapter Claude bypass down to safe "default" (never escalates)
  await createAgentCommand(dependencies, {
    kind: "session",
    callerAgentId: "closed-auto-parent",
    workspaceId: "ws-normal",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    config: { provider: "codex", model: "gpt-5.4", cwd: "/tmp/paseo-create-test" },
  });
  expect(createdConfigs[3]).toMatchObject({
    provider: "claude",
    model: "claude-sonnet-4-6",
    modeId: "default",
  });

  failover.dispose();
});

test("createAgentCommand clamps read-only and restricted MCP subagents on manual override to Antigravity full-access and skips when no safe read-only mode exists", async () => {
  const { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } =
    await import("@getpaseo/protocol/agent-labels");
  const { ProviderFailoverService } = await import("../failover/failover-service.js");
  const failover = new ProviderFailoverService({
    initialConfig: {
      enabled: false,
      manualOverride: {
        enabled: true,
        scope: "main_control_dispatches",
        target: { kind: "profile", profileId: "neon-assistant" },
      },
    },
    getAgentProfiles: () => [
      {
        id: "neon-assistant",
        name: "neon 助手",
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
      },
    ],
    providerAvailability: {
      isProviderAvailable: () => true,
      supportsSessionPersistence: () => true,
    },
  });

  let antigravityModes = [
    { id: "default", label: "Default" },
    { id: "accept-edits", label: "Accept edits" },
    { id: "plan", label: "Plan" },
    { id: "full-access", label: "Full access", isUnattended: true },
  ];

  const createdConfigs: Array<Record<string, unknown>> = [];
  const mainControlAgent = {
    id: "mc-parent",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-normal",
    currentModeId: "full-access",
    availableModes: [
      { id: "auto", label: "Auto" },
      { id: "read-only", label: "Read Only" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ],
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    config: { provider: "codex", cwd: "/tmp/paseo-create-test", modeId: "full-access" },
  } as unknown as ManagedAgent;

  const snapshotStub = createProviderSnapshotManagerStub();
  const providerSnapshotManager = {
    ...snapshotStub.manager,
    resolveCreateConfig: vi.fn(
      async (input: { requestedMode?: string; providerOptions?: Record<string, unknown> }) => ({
        modeId: input.requestedMode,
        providerOptions: input.providerOptions,
      }),
    ),
    peekSnapshot: () => ({
      records: [
        {
          entry: {
            provider: "codex",
            defaultModeId: "auto",
            models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
            modes: [
              { id: "auto", label: "Auto" },
              { id: "read-only", label: "Read Only" },
              { id: "full-access", label: "Full Access", isUnattended: true },
            ],
          },
        },
        {
          entry: {
            provider: "antigravity",
            defaultModeId: "full-access",
            models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
            modes: antigravityModes,
          },
        },
      ],
    }),
  };

  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async (config: Record<string, unknown>) => {
        createdConfigs.push(config);
        return {
          id: `sub-${createdConfigs.length}`,
          provider: config.provider,
          cwd: config.cwd,
          workspaceId: "ws-normal",
          lifecycle: "idle",
          runtimeInfo: null,
          capabilities: { supportsSessionPersistence: true },
          labels: {},
        } as unknown as ManagedAgent;
      }),
      captureInitialMentionDelegation: () => undefined,
      adapterOf: (provider: string) => provider,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => ({ ...own }),
      getAgent: (id: string) => (id === "mc-parent" ? mainControlAgent : null),
      getProviderFailover: () => failover,
      appendFailoverNotification: vi.fn(),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {
      get: async (id: string) => (id === "mc-parent" ? mainControlAgent : null),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    workspaceRegistry: createTestWorkspaceRegistry() as unknown as Parameters<
      typeof createAgentCommand
    >[0]["workspaceRegistry"],
    finishSubscriptions: {
      register: vi.fn(async () => ({ accept: () => {}, reject: async () => {} })),
    } as unknown as Parameters<typeof createAgentCommand>[0]["finishSubscriptions"],
    logger: createTestLogger(),
    providerSnapshotManager: providerSnapshotManager as unknown as Parameters<
      typeof createAgentCommand
    >[0]["providerSnapshotManager"],
  };

  // 1) Read-only MCP subagent switches to Antigravity in clamped "plan" mode (never full-access)
  await createAgentCommand(dependencies, {
    kind: "mcp",
    callerAgentId: "mc-parent",
    provider: "codex/gpt-5.4",
    title: "Read-only reviewer",
    mode: "read-only",
  });
  expect(createdConfigs[0]).toMatchObject({
    provider: "antigravity",
    model: "gemini-4-neon",
    modeId: "plan",
  });

  // 2) Auto / workspace-write MCP subagent switches to Antigravity in clamped "default" mode
  await createAgentCommand(dependencies, {
    kind: "mcp",
    callerAgentId: "mc-parent",
    provider: "codex/gpt-5.4",
    title: "Workspace worker",
    mode: "auto",
    providerOptions: { sandbox_mode: "workspace-write" },
  });
  expect(createdConfigs[1]).toMatchObject({
    provider: "antigravity",
    model: "gemini-4-neon",
    modeId: "default",
  });

  // 3) Read-only MCP subagent skips override when Antigravity exposes no strict read-only mode
  antigravityModes = [
    { id: "default", label: "Default" },
    { id: "full-access", label: "Full access", isUnattended: true },
  ];
  await createAgentCommand(dependencies, {
    kind: "mcp",
    callerAgentId: "mc-parent",
    provider: "codex/gpt-5.4",
    title: "Read-only without plan",
    mode: "read-only",
  });
  expect(createdConfigs[2]).toMatchObject({
    provider: "codex",
    model: "gpt-5.4",
    modeId: "read-only",
  });

  failover.dispose();
});

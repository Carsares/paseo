import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import { Session as InspectorSession } from "node:inspector/promises";
import type { HeapProfiler } from "node:inspector";
import { SIDE_CHAT_LABEL } from "@getpaseo/protocol/agent-labels";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentStorage } from "./agent-storage.js";
import { buildConfigOverrides, buildSessionConfig } from "../persistence-hooks.js";
import type { ManagedAgent } from "./agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentProvider,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";

type ManagedAgentOverrides = Omit<
  Partial<ManagedAgent>,
  "config" | "pendingPermissions" | "session" | "activeForegroundTurnId"
> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
  session?: AgentSession | null;
  activeForegroundTurnId?: string | null;
  runtimeInfo?: ManagedAgent["runtimeInfo"];
  attention?: ManagedAgent["attention"];
};

function buildManagedAgentConfig(
  provider: AgentProvider,
  cwd: string,
  configOverrides: Partial<AgentSessionConfig>,
): AgentSessionConfig {
  const config: AgentSessionConfig = {
    provider,
    cwd,
    title: configOverrides.title,
    modeId: configOverrides.modeId ?? "plan",
    model: configOverrides.model ?? "gpt-5.1",
    thinkingOptionId: configOverrides.thinkingOptionId,
    providerOptions: configOverrides.providerOptions,
    toolPolicy: configOverrides.toolPolicy,
    systemPrompt: configOverrides.systemPrompt,
    mcpServers: configOverrides.mcpServers,
  };
  return config;
}

function buildDefaultCapabilities() {
  return {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  };
}

function buildDefaultRuntimeInfo(params: {
  provider: AgentProvider;
  config: AgentSessionConfig;
  sessionId: string;
}) {
  return {
    provider: params.provider,
    sessionId: params.sessionId,
    model: params.config.model ?? null,
    modeId: params.config.modeId ?? null,
  };
}

interface ManagedAgentCore {
  provider: AgentProvider;
  cwd: string;
  lifecycle: ManagedAgent["lifecycle"];
  config: AgentSessionConfig;
  session: AgentSession | null;
  activeForegroundTurnId: string | null;
  now: Date;
}

function resolveManagedAgentCore(overrides: ManagedAgentOverrides): ManagedAgentCore {
  const now = overrides.updatedAt ?? new Date("2025-01-01T00:00:00.000Z");
  const provider = overrides.provider ?? "claude";
  const cwd = overrides.cwd ?? "/tmp/project";
  const lifecycle = overrides.lifecycle ?? "idle";
  const config = buildManagedAgentConfig(provider, cwd, overrides.config ?? {});
  const session = lifecycle === "closed" ? null : (overrides.session ?? ({} as AgentSession));
  const activeForegroundTurnId =
    overrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  return { provider, cwd, lifecycle, config, session, activeForegroundTurnId, now };
}

function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const core = resolveManagedAgentCore(overrides);
  return {
    id: overrides.id ?? "agent-test",
    provider: core.provider,
    cwd: core.cwd,
    workspaceId: overrides.workspaceId,
    session: core.session,
    capabilities: overrides.capabilities ?? buildDefaultCapabilities(),
    config: core.config,
    lifecycle: core.lifecycle,
    createdAt: overrides.createdAt ?? core.now,
    updatedAt: overrides.updatedAt ?? core.now,
    availableModes: overrides.availableModes ?? [],
    currentModeId: overrides.currentModeId ?? core.config.modeId ?? null,
    pendingPermissions: overrides.pendingPermissions ?? new Map<string, AgentPermissionRequest>(),
    activeForegroundTurnId: core.activeForegroundTurnId,
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: overrides.timeline ?? [],
    attention: overrides.attention ?? { requiresAttention: false },
    runtimeInfo:
      overrides.runtimeInfo ??
      buildDefaultRuntimeInfo({
        provider: core.provider,
        config: core.config,
        sessionId: overrides.sessionId ?? "session-123",
      }),
    persistence: overrides.persistence ?? null,
    historyPrimed: overrides.historyPrimed ?? true,
    lastUserMessageAt: overrides.lastUserMessageAt ?? core.now,
    lastUsage: overrides.lastUsage,
    sessionMetrics: overrides.sessionMetrics,
    lastError: overrides.lastError,
  };
}

function findRecordFile(baseDir: string, agentId: string): string {
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const candidate = path.join(baseDir, entry.name, `${agentId}.json`);
    if (entry.isDirectory() && existsSync(candidate)) return candidate;
  }
  throw new Error(`No stored record for ${agentId}`);
}

describe("AgentStorage", () => {
  let tmpDir: string;
  let storagePath: string;
  let storage: AgentStorage;
  const logger = createTestLogger();

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agent-registry-"));
    storagePath = path.join(tmpDir, "agents");
    storage = new AgentStorage(storagePath, logger);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("preserves records after saving and reloading a directory with different capitalization", async () => {
    const cwd = path.join(tmpDir, "Work");
    const alternateCwd = path.join(tmpDir, "work");
    await fs.mkdir(cwd);
    const needsAlias = !existsSync(alternateCwd);
    if (needsAlias) await fs.symlink(cwd, alternateCwd, "junction");
    const timestamp = "2026-01-01T00:00:00.000Z";
    const first = {
      id: "first",
      provider: "codex",
      cwd,
      workspaceId: "one",
      createdAt: timestamp,
      updatedAt: timestamp,
      labels: {},
    };
    const second = { ...first, id: "second", workspaceId: "two" };
    await storage.upsert(first);
    await storage.upsert(second);

    // An existing record can use one cwd spelling in JSON and another in its path.
    const recordPath = findRecordFile(storagePath, first.id);
    if (needsAlias) {
      // Exercise the same on-disk alias on case-sensitive CI filesystems.
      const recordDir = path.dirname(recordPath);
      await fs.symlink(recordDir, recordDir.replace(/Work$/, "work"), "junction");
    }
    await fs.writeFile(recordPath, JSON.stringify({ ...first, cwd: alternateCwd }));
    const loaded = new AgentStorage(storagePath, logger);
    const saved = { ...first, cwd: alternateCwd, title: "Updated conversation" };
    await loaded.upsert(saved);

    const restarted = new AgentStorage(storagePath, logger);
    await expect(restarted.listByWorkspace("one")).resolves.toMatchObject([saved]);
    await expect(restarted.listByWorkspace("two")).resolves.toMatchObject([second]);
    expect((await fs.readdir(path.dirname(recordPath))).sort()).toEqual([
      `${first.id}.json`,
      `${second.id}.json`,
    ]);
  });

  test("reloads turn usage and reset counters alongside legacy agent records", async () => {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const base = {
      provider: "codex",
      cwd: tmpDir,
      createdAt: timestamp,
      updatedAt: timestamp,
      labels: {},
    };
    const turnState = {
      lastUsage: { contextWindowUsedTokens: 17_000, contextWindowMaxTokens: 100_000 },
      lastTurnCompletedAt: timestamp,
      resetEpoch: 2,
      consecutiveErrors: 0,
    };
    await storage.upsert({ ...base, id: "existing" });
    await storage.upsert({ ...base, id: "tracked", ...turnState, lastStatus: "closed" });

    const reloaded = new AgentStorage(storagePath, logger);
    expect(await reloaded.get("tracked")).toMatchObject({ lastStatus: "closed", ...turnState });
    const legacy = await reloaded.get("existing");
    expect(legacy?.id).toBe("existing");
    for (const field of Object.keys(turnState)) {
      expect(legacy).not.toHaveProperty(field);
    }
  });

  test("workspace and active queries follow updates, removal, and reload", async () => {
    const base = {
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    await storage.upsert({
      ...base,
      id: "a",
      workspaceId: "one",
      lastUserMessageAt: base.createdAt,
    });
    await storage.upsert({ ...base, id: "b", workspaceId: "two", archivedAt: base.createdAt });
    expect((await storage.listActive()).map((r) => r.id)).toEqual(["a"]);
    await storage.upsert({
      ...base,
      id: "a",
      workspaceId: "two",
      lastUserMessageAt: base.updatedAt,
    });
    expect(await storage.listByWorkspaces(["one"])).toEqual([]);
    expect((await storage.listByWorkspaces(["two"])).map((r) => r.id)).toEqual(["a"]);
    expect(
      (await storage.listByWorkspaces(["two"], { includeArchived: true })).map((r) => r.id).sort(),
    ).toEqual(["a", "b"]);
    expect(await storage.lastUserMessageAtByWorkspace(["one", "two"])).toEqual(
      new Map([["two", base.createdAt]]),
    );
    await storage.flush();
    const reloaded = new AgentStorage(storagePath, createTestLogger());
    expect((await reloaded.listActive()).map((r) => r.id)).toEqual(["a"]);
    expect(
      await reloaded.lastUserMessageAtByWorkspace(["two"], { excludeAgentIds: ["a"] }),
    ).toEqual(new Map());
    await reloaded.remove("a");
    expect(await reloaded.listActive()).toEqual([]);
    expect(await reloaded.lastUserMessageAtByWorkspace(["two"])).toEqual(new Map());
  });

  test("single-agent lookups keep allocations bounded with a large stored history", async () => {
    await fs.mkdir(storagePath, { recursive: true });
    const record = {
      id: "history-0",
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
      lastStatus: "idle",
    };
    for (let offset = 0; offset < 2048; offset += 64) {
      await Promise.all(
        Array.from({ length: 64 }, (_, index) => {
          const id = `history-${offset + index}`;
          return fs.writeFile(
            path.join(storagePath, `${id}.json`),
            JSON.stringify({ ...record, id }),
          );
        }),
      );
    }
    await storage.initialize();
    expect(await storage.listAll()).toHaveLength(2048);
    const expected = await storage.get(record.id);
    expect(expected).toMatchObject(record);

    const inspector = new InspectorSession();
    inspector.connect();
    let allocatedBytes = 0;
    let matches = 0;
    try {
      await inspector.post("HeapProfiler.startSampling", {
        samplingInterval: 16384,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      for (let index = 0; index < 1000; index++) {
        if ((await storage.get(record.id)) === expected) matches++;
      }
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      const sum = (node: HeapProfiler.SamplingHeapProfileNode): number =>
        node.selfSize + node.children.reduce((bytes, child) => bytes + sum(child), 0);
      allocatedBytes = sum(profile.head);
    } finally {
      inspector.disconnect();
    }

    expect(matches).toBe(1000);
    // Copying this history on every lookup allocates >16 MiB. Allow generous
    // sampling/runtime overhead without relying on the host's execution speed.
    expect(allocatedBytes).toBeLessThan(4 * 1024 * 1024);
  });

  test("applySnapshot persists configs and snapshot metadata", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-1",
        cwd: "/tmp/project",
        currentModeId: "coding",
        lifecycle: "idle",
        config: {
          title: "Initial title",
          modeId: "coding",
          model: "gpt-5.1",
          systemPrompt: "Be terse and explicit.",
          providerOptions: { allowedTools: ["Read"] },
          mcpServers: {
            paseo: {
              type: "stdio",
              command: "node",
              args: ["/tmp/mcp-stdio-socket-bridge-cli.mjs", "--socket", "/tmp/test.sock"],
            },
          },
        },
      }),
    );

    const records = await storage.listAll();
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record.provider).toBe("claude");
    expect(record.config?.modeId).toBe("coding");
    expect(record.config?.model).toBe("gpt-5.1");
    expect(record.config?.systemPrompt).toBe("Be terse and explicit.");
    expect(record.config?.mcpServers).toEqual({
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-stdio-socket-bridge-cli.mjs", "--socket", "/tmp/test.sock"],
      },
    });
    expect(record.lastModeId).toBe("coding");
    expect(record.lastStatus).toBe("idle");

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const [persisted] = await reloaded.listAll();
    expect(persisted.cwd).toBe("/tmp/project");
    expect(persisted.config?.providerOptions).toEqual({ allowedTools: ["Read"] });
  });

  test("persists a Claude CLI switch until its provider handle is saved", async () => {
    const id = "claude-switch";
    const waiting = createManagedAgent({
      id,
      runtimeInfo: { provider: "claude", sessionId: null },
    });
    await storage.applySnapshot(createManagedAgent({ id, provider: "codex" }));
    await storage.applySnapshot(waiting, {
      timelinePrefixSwitchId: "switch",
      claudeCliSwitch: true,
    });
    await storage.applySnapshot(waiting);

    const reopened = new AgentStorage(storagePath, logger);
    await expect(reopened.get(id)).resolves.toMatchObject({
      timelinePrefixSwitchId: "switch",
      awaitingClaudeFirstPrompt: true,
      persistence: null,
    });
    const handle = { provider: "claude", sessionId: "native-session" };
    await reopened.applySnapshot(createManagedAgent({ id, persistence: handle }));
    const persisted = new AgentStorage(storagePath, logger);
    await expect(persisted.get(id)).resolves.toMatchObject({
      awaitingClaudeFirstPrompt: false,
      persistence: handle,
    });
    await persisted.applySnapshot(waiting);
    await expect(persisted.get(id)).resolves.toMatchObject({
      awaitingClaudeFirstPrompt: false,
      persistence: null,
    });
  });

  test("applySnapshot stores and reloads composer values as providerOptions", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-provider-options",
        config: { providerOptions: { fast_mode: true } },
      }),
    );

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const persisted = await reloaded.get("agent-provider-options");
    expect(persisted?.config?.providerOptions).toEqual({ fast_mode: true });
    expect(buildSessionConfig(persisted!).providerOptions).toEqual({ fast_mode: true });
    expect(buildConfigOverrides(persisted!)).toMatchObject({
      cwd: "/tmp/project",
      providerOptions: { fast_mode: true },
    });
  });

  test("session metrics survive a daemon restart and follow the latest snapshot", async () => {
    const sessionMetrics = [
      { label: "Cost", value: "$1.23" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    await storage.applySnapshot(createManagedAgent({ id: "agent-metrics", sessionMetrics }));

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    expect((await reloaded.get("agent-metrics"))?.sessionMetrics).toEqual(sessionMetrics);

    await reloaded.applySnapshot(createManagedAgent({ id: "agent-metrics" }));
    const cleared = new AgentStorage(storagePath, createTestLogger());
    expect(await cleared.get("agent-metrics")).not.toHaveProperty("sessionMetrics");
  });

  test("a record stored with featureValues loads them in providerOptions", async () => {
    await storage.applySnapshot(createManagedAgent({ id: "agent-legacy" }));
    const file = findRecordFile(storagePath, "agent-legacy");
    const stored = JSON.parse(await fs.readFile(file, "utf8"));
    stored.config.providerOptions = { allowedTools: ["Read"], fast_mode: false };
    stored.config.featureValues = { fast_mode: true, service_tier: "fast" };
    delete stored.controls;
    stored.features = [
      { type: "toggle", id: "fast_mode", label: "Fast mode", value: true },
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "fast",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "fast", label: "Fast" },
        ],
      },
    ];
    await fs.writeFile(file, JSON.stringify(stored));

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const persisted = await reloaded.get("agent-legacy");

    // An explicit providerOptions key wins over the same featureValues key.
    expect(persisted?.config?.providerOptions).toEqual({
      allowedTools: ["Read"],
      fast_mode: false,
      service_tier: "fast",
    });
    expect(persisted?.config).not.toHaveProperty("featureValues");
    expect(persisted).not.toHaveProperty("features");
    expect(persisted?.controls).toEqual([
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "fast", label: "Fast" },
        ],
      },
    ]);

    await reloaded.applySnapshot(createManagedAgent({ id: "agent-legacy" }));
    const rewritten = JSON.parse(await fs.readFile(file, "utf8"));
    expect(rewritten.config).not.toHaveProperty("featureValues");
    expect(rewritten).not.toHaveProperty("features");
  });

  test("applySnapshot preserves original createdAt timestamp", async () => {
    const agentId = "agent-created-at";
    const firstTimestamp = new Date("2025-01-01T00:00:00.000Z");
    await storage.applySnapshot(createManagedAgent({ id: agentId, createdAt: firstTimestamp }));

    const initialRecord = await storage.get(agentId);
    expect(initialRecord?.createdAt).toBe(firstTimestamp.toISOString());

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        createdAt: new Date("2025-02-01T00:00:00.000Z"),
        updatedAt: new Date("2025-02-01T00:00:00.000Z"),
        lifecycle: "running",
      }),
    );

    const updatedRecord = await storage.get(agentId);
    expect(updatedRecord?.createdAt).toBe(firstTimestamp.toISOString());
    expect(updatedRecord?.lastStatus).toBe("running");
  });

  test("applySnapshot preserves archivedAt (soft-delete) status", async () => {
    const agentId = "agent-archived";
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "idle",
      }),
    );

    const archivedAt = "2025-01-03T00:00:00.000Z";
    const recordBeforeArchive = await storage.get(agentId);
    expect(recordBeforeArchive).not.toBeNull();
    await storage.upsert({ ...recordBeforeArchive!, archivedAt });

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-04T00:00:00.000Z"),
      }),
    );

    const recordAfterSnapshot = await storage.get(agentId);
    expect(recordAfterSnapshot?.archivedAt).toBe(archivedAt);
  });

  test("stores titles independently of snapshots", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-2",
        provider: "codex",
        cwd: "/tmp/second",
      }),
    );
    await storage.setTitle("agent-2", "Fix Login Bug");

    const current = await storage.get("agent-2");
    expect(current?.title).toBe("Fix Login Bug");

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const persisted = await reloaded.get("agent-2");
    expect(persisted?.title).toBe("Fix Login Bug");
  });

  test("setTitle throws when the agent record does not exist", async () => {
    await expect(storage.setTitle("missing-agent", "Impossible")).rejects.toThrow(
      "Agent missing-agent not found",
    );
  });

  test("applySnapshot accepts explicit title overrides", async () => {
    const agentId = "agent-override";
    await storage.applySnapshot(createManagedAgent({ id: agentId }), { title: "Provided Title" });

    const record = await storage.get(agentId);
    expect(record?.title).toBe("Provided Title");
  });

  test("applySnapshot preserves custom titles while updating metadata", async () => {
    const agentId = "agent-3";
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "idle",
        currentModeId: "plan",
      }),
    );
    await storage.setTitle(agentId, "Important Bug Fix");

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        currentModeId: "build",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    const record = await storage.get(agentId);
    expect(record?.title).toBe("Important Bug Fix");
    expect(record?.lastModeId).toBe("build");
    expect(record?.lastStatus).toBe("running");
  });

  test("applySnapshot projects metadata after in-flight archival writes", async () => {
    const agentId = "agent-pending-write";
    await storage.applySnapshot(createManagedAgent({ id: agentId }));
    const initialRecord = await storage.get(agentId);
    expect(initialRecord).not.toBeNull();

    let releasePendingWrite: (() => void) | null = null;
    const pendingWrite = new Promise<void>((resolve) => {
      releasePendingWrite = resolve;
    });

    const storageInternals = storage as unknown as {
      pendingWrites: Map<string, Promise<void>>;
      cache: Map<string, unknown>;
    };
    storageInternals.pendingWrites.set(agentId, pendingWrite);

    const applySnapshotPromise = storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    storageInternals.cache.set(agentId, {
      ...initialRecord!,
      title: "Generated title",
      archivedAt: "2025-01-03T00:00:00.000Z",
    });
    releasePendingWrite?.();

    await applySnapshotPromise;
    const record = await storage.get(agentId);
    expect(record?.title).toBe("Generated title");
    expect(record?.archivedAt).toBe("2025-01-03T00:00:00.000Z");
  });

  test("list returns all agents including internal ones", async () => {
    // Create a normal agent
    await storage.applySnapshot(
      createManagedAgent({
        id: "normal-agent",
        cwd: "/tmp/project",
      }),
    );

    // Create an internal agent
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    // Registry should return all agents - filtering is done at the manager level
    const records = await storage.listAll();
    expect(records).toHaveLength(2);
  });

  test("get returns internal agents by ID", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    const record = await storage.get("internal-agent");
    expect(record).not.toBeNull();
    expect(record?.internal).toBe(true);
  });

  test("queries agents by provider session and native handle", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "matching-session",
        provider: "codex",
        persistence: {
          provider: "codex",
          sessionId: "session-1",
          nativeHandle: "thread-1",
        },
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "other-session",
        provider: "codex",
        persistence: { provider: "codex", sessionId: "session-2" },
      }),
    );

    await expect(storage.listByProviderSession("codex", "session-1")).resolves.toMatchObject([
      { id: "matching-session" },
    ]);
    await expect(storage.listByProviderSession("codex", "thread-1")).resolves.toMatchObject([
      { id: "matching-session" },
    ]);
  });

  test("queries agents by workspace", async () => {
    await storage.applySnapshot(
      createManagedAgent({ id: "workspace-agent", workspaceId: "workspace-1" }),
    );
    await storage.applySnapshot(
      createManagedAgent({ id: "other-workspace-agent", workspaceId: "workspace-2" }),
    );

    await expect(storage.listByWorkspace("workspace-1")).resolves.toMatchObject([
      { id: "workspace-agent" },
    ]);
  });

  test("internal flag is persisted and reloaded", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    // Reload the registry from disk
    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const record = await reloaded.get("internal-agent");
    expect(record?.internal).toBe(true);

    // Registry returns all agents - filtering happens at manager level
    const records = await reloaded.listAll();
    expect(records).toHaveLength(1);
    expect(records[0]?.internal).toBe(true);
  });

  test("Windows drive-letter paths produce valid directory names", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "win-agent",
        cwd: "D:\\Users\\dev\\MyProject",
      }),
    );

    const record = await storage.get("win-agent");
    expect(record).not.toBeNull();

    // The persisted directory must not contain a colon (invalid on Windows)
    const dirs = readdirSync(storagePath);
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).not.toContain(":");
    expect(dirs[0]).toBe("D-Users-dev-MyProject");
  });

  test("remove deletes all duplicate record files across project directories", async () => {
    const agentId = "agent-duplicate";

    // Create a valid record file in two different project directories to simulate
    // storage migrations/duplication. Only one copy will be referenced in-memory,
    // but deletion should remove *all* copies on disk.
    const recordA = await (async () => {
      await storage.applySnapshot(
        createManagedAgent({
          id: agentId,
          cwd: "/tmp/project-a",
          provider: "codex",
        }),
      );
      const record = await storage.get(agentId);
      expect(record).not.toBeNull();
      return record!;
    })();

    const projectDirB = path.join(storagePath, "tmp-project-b");
    await fs.mkdir(projectDirB, { recursive: true });
    const duplicatePathB = path.join(projectDirB, `${agentId}.json`);
    await fs.writeFile(
      duplicatePathB,
      JSON.stringify({ ...recordA, cwd: "/tmp/project-b" }, null, 2),
      "utf8",
    );

    // Force a reload so the registry has to discover from disk (and may choose either copy).
    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const before = await reloaded.listAll();
    expect(before.map((r) => r.id)).toContain(agentId);

    await reloaded.remove(agentId);

    const hasAnyRecordFile = async () => {
      const projects = await fs
        .readdir(storagePath, { withFileTypes: true })
        .catch(() => [] as Awaited<ReturnType<typeof fs.readdir>>);
      const exists = await Promise.all(
        projects
          .filter((project) => project.isDirectory())
          .map(async (project) => {
            const candidate = path.join(storagePath, project.name, `${agentId}.json`);
            try {
              await fs.access(candidate);
              return true;
            } catch {
              return false;
            }
          }),
      );
      return exists.some((present) => present);
    };

    expect(await hasAnyRecordFile()).toBe(false);

    const afterReload = new AgentStorage(storagePath, createTestLogger());
    const after = await afterReload.listAll();
    expect(after.some((r) => r.id === agentId)).toBe(false);
    expect(await afterReload.hasDeletedAgent(agentId)).toBe(true);
    expect(await afterReload.hasDeletedAgent("unrecorded-id")).toBe(false);

    await afterReload.upsert(recordA);
    expect(await afterReload.hasDeletedAgent(agentId)).toBe(false);
    expect((await fs.readdir(storagePath)).some((name) => name.endsWith(".intent"))).toBe(false);
  });

  test("does not prove deletion while a remaining snapshot is readable or failed to load", async () => {
    const agentId = "partly-removed";
    await storage.applySnapshot(createManagedAgent({ id: agentId }));
    const record = await storage.get(agentId);
    const firstPath = findRecordFile(storagePath, agentId);
    const historicalPath = path.join(storagePath, "legacy-record.json");
    await fs.writeFile(historicalPath, JSON.stringify(record));
    const reloaded = new AgentStorage(storagePath, logger);
    const originalUnlink = fs.unlink;
    const failure = Object.assign(new Error("Simulated unlink failure"), { code: "EACCES" });
    const prefix = {
      version: 1 as const,
      rows: [],
      pendingContextHandoff: { olderSummary: "Saved context" },
    };
    await reloaded.timelinePrefixes.save(agentId, prefix);
    const unlink = vi.spyOn(fs, "unlink").mockImplementation((filePath) => {
      if (filePath === firstPath) return Promise.reject(failure);
      return originalUnlink(filePath);
    });
    try {
      await expect(reloaded.remove(agentId)).rejects.toBe(failure);
    } finally {
      unlink.mockRestore();
    }
    expect(existsSync(historicalPath)).toBe(false);
    expect(existsSync(firstPath)).toBe(true);
    expect(await reloaded.timelinePrefixes.load(agentId)).toEqual(prefix);
    expect(await reloaded.get(agentId)).toMatchObject({ id: agentId });
    expect(await reloaded.hasDeletedAgent(agentId)).toBe(false);
    expect((await fs.readdir(storagePath)).some((name) => name.endsWith(".intent"))).toBe(false);
    const partial = new AgentStorage(storagePath, logger);
    expect(await partial.get(agentId)).toMatchObject({ id: agentId });
    expect(await partial.hasDeletedAgent(agentId)).toBe(false);

    const originalRead = fs.readFile;
    const read = vi.spyOn(fs, "readFile").mockImplementation((...args) => {
      if (args[0] === firstPath) return Promise.reject(failure);
      return originalRead(...args);
    });
    try {
      const incomplete = new AgentStorage(storagePath, logger);
      expect(await incomplete.get(agentId)).toBeNull();
      expect(await incomplete.hasDeletedAgent(agentId)).toBe(false);
    } finally {
      read.mockRestore();
    }
    await reloaded.setTitle(agentId, "Updated after incomplete delete");
    expect(await partial.get(agentId)).toMatchObject({ id: agentId });
    expect(await new AgentStorage(storagePath, logger).get(agentId)).toMatchObject({
      title: "Updated after incomplete delete",
    });
    await reloaded.remove(agentId);
    await reloaded.applySnapshot(createManagedAgent({ id: agentId }));
    expect(await reloaded.get(agentId)).toBeNull();
    expect(await reloaded.timelinePrefixes.load(agentId)).toBeNull();
    expect(await new AgentStorage(storagePath, logger).hasDeletedAgent(agentId)).toBe(true);
  });

  test.for(["write", "sync"] as const)(
    "keeps the snapshot when the delete intent fails to %s",
    async (phase) => {
      const agentId = "delete-intent-write-fails";
      await storage.applySnapshot(createManagedAgent({ id: agentId }));
      const digest = createHash("sha256").update(agentId).digest("hex");
      const intentPath = path.join(storagePath, `.delete-${digest}.intent`);
      if (phase === "write") await fs.mkdir(intentPath);
      const open = fs.open;
      const syncFailure = new Error("Simulated marker sync failure");
      const spy = vi.spyOn(fs, "open").mockImplementation((...args) => {
        if (phase === "sync" && args[0] === intentPath) return Promise.reject(syncFailure);
        return open(...args);
      });
      try {
        await expect(storage.remove(agentId)).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      if (phase === "write") await fs.rmdir(intentPath);
      expect(existsSync(intentPath)).toBe(false);
      const reloaded = new AgentStorage(storagePath, logger);
      expect(await reloaded.get(agentId)).toMatchObject({ id: agentId });
      expect(await reloaded.hasDeletedAgent(agentId)).toBe(false);
      await storage.setTitle(agentId, "Saved after marker failure");
      expect((await storage.get(agentId))?.title).toBe("Saved after marker failure");
      await storage.remove(agentId);
      expect(await new AgentStorage(storagePath, logger).hasDeletedAgent(agentId)).toBe(true);
    },
  );

  test("serializes a delete after a failed preparation and keeps the fence after commit", async () => {
    const agentId = "concurrent-delete";
    await storage.applySnapshot(createManagedAgent({ id: agentId }));
    const entered = Promise.withResolvers<void>();
    const allowFailure = Promise.withResolvers<void>();
    const preparationFailure = new Error("Simulated persistence flush failure");
    const first = storage.remove(agentId, {
      prepare: async () => {
        entered.resolve();
        await allowFailure.promise;
        throw preparationFailure;
      },
    });
    const firstResult = expect(first).rejects.toBe(preparationFailure);
    await entered.promise;
    const prepareRetry = vi.fn(async () => {
      expect(await storage.get(agentId)).toMatchObject({ id: agentId });
    });
    const cleanup = vi
      .spyOn(storage.timelinePrefixes, "delete")
      .mockRejectedValueOnce(new Error("Simulated prefix cleanup failure"));
    const second = storage.remove(agentId, { prepare: prepareRetry });
    await Promise.resolve();
    expect(prepareRetry).not.toHaveBeenCalled();
    allowFailure.resolve();
    try {
      await firstResult;
      await second;
      expect(prepareRetry).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(agentId);
    } finally {
      cleanup.mockRestore();
    }
    await storage.applySnapshot(createManagedAgent({ id: agentId }));
    expect(await storage.get(agentId)).toBeNull();
    expect(await new AgentStorage(storagePath, logger).hasDeletedAgent(agentId)).toBe(true);
  });

  test("rechecks an empty side chat on retry after its snapshot becomes readable", async () => {
    const agentId = "unreadable-side-chat";
    const agent = {
      ...createManagedAgent({ id: agentId }),
      labels: { [SIDE_CHAT_LABEL]: "true" },
      lastUserMessageAt: null,
    };
    await storage.applySnapshot(agent);
    const file = findRecordFile(storagePath, agentId);
    const inaccessible = Object.assign(new Error("Snapshot temporarily inaccessible"), {
      code: "EACCES",
    });
    const originalUnlink = fs.unlink;
    const originalRead = fs.readFile;
    const unlink = vi
      .spyOn(fs, "unlink")
      .mockImplementation((...args) =>
        args[0] === file ? Promise.reject(inaccessible) : originalUnlink(...args),
      );
    const read = vi
      .spyOn(fs, "readFile")
      .mockImplementation((...args) =>
        args[0] === file ? Promise.reject(inaccessible) : originalRead(...args),
      );
    const options = { onlyIfEmptySideChat: vi.fn(() => false) };
    try {
      await expect(storage.remove(agentId, options)).rejects.toBe(inaccessible);
      await expect(storage.remove(agentId, options)).rejects.toThrow(
        "Could not verify the stored side chat after an incomplete delete",
      );
      expect(options.onlyIfEmptySideChat).toHaveBeenCalledOnce();
      await expect(storage.hasDeletedAgent(agentId)).resolves.toBe(false);
    } finally {
      read.mockRestore();
      unlink.mockRestore();
    }

    options.onlyIfEmptySideChat.mockReturnValueOnce(true);
    await expect(storage.remove(agentId, options)).rejects.toThrow("cannot be discarded");
    await storage.remove(agentId, options);
    expect(options.onlyIfEmptySideChat).toHaveBeenCalledTimes(3);
    await storage.applySnapshot(agent);
    await expect(storage.get(agentId)).resolves.toBeNull();
    await expect(new AgentStorage(storagePath, logger).hasDeletedAgent(agentId)).resolves.toBe(
      true,
    );
  });

  test("keeps deletion evidence and blocks late snapshots when no copy survives a failure", async () => {
    const agentId = "failed-after-last-unlink";
    const agent = createManagedAgent({ id: agentId });
    await storage.applySnapshot(agent);
    const recordFile = findRecordFile(storagePath, agentId);
    const originalUnlink = fs.unlink;
    const failure = new Error("Simulated failure after removing the last copy");
    const unlink = vi.spyOn(fs, "unlink").mockImplementation(async (filePath) => {
      await originalUnlink(filePath);
      if (filePath === recordFile) throw failure;
    });
    try {
      await expect(storage.remove(agentId)).rejects.toBe(failure);
    } finally {
      unlink.mockRestore();
    }
    await storage.applySnapshot(agent);
    expect(existsSync(recordFile)).toBe(false);
    expect(await storage.get(agentId)).toBeNull();
    expect(await storage.hasDeletedAgent(agentId)).toBe(true);
    await storage.remove(agentId);
    expect(await new AgentStorage(storagePath, logger).hasDeletedAgent(agentId)).toBe(true);
  });

  test("round-trips pendingMainControlDowngrade and keeps legacy records without it valid", async () => {
    const agentId = "pending-downgrade-roundtrip";
    await storage.applySnapshot({
      ...createManagedAgent({ id: agentId }),
      pendingMainControlDowngrade: true,
    });

    const reloaded = new AgentStorage(storagePath, logger);
    expect((await reloaded.get(agentId))?.pendingMainControlDowngrade).toBe(true);

    await storage.applySnapshot({
      ...createManagedAgent({ id: agentId }),
      pendingMainControlDowngrade: undefined,
    });
    const cleared = new AgentStorage(storagePath, logger);
    expect((await cleared.get(agentId))?.pendingMainControlDowngrade).toBeUndefined();
  });
});
